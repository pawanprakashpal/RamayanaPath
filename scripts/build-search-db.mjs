#!/usr/bin/env node
/**
 * Writes the search database as one SQL file, ready to load into Cloudflare
 * D1, and proves it against a local SQLite before anything is uploaded.
 *
 *   node scripts/build-search-db.mjs            -> search-db/search.sql
 *   npm run search:import                       -> loads it into D1 (remote)
 *
 * Why D1: the Vercel search held 26,301 verses in server memory and scanned
 * them on every query. A Cloudflare Worker has 10 ms of CPU per request on
 * the free plan, and parsing the index alone costs far more than that. In D1
 * the matching happens inside SQLite's FTS5 and the Worker only issues the
 * query and formats the answer. At this size D1's free allowance covers it
 * many times over.
 *
 * Two tables:
 *
 *   verses      - one row per verse: what a result shows (the text as
 *                 written) and three search-only columns: the Latin fields
 *                 with IAST diacritics folded away, and a plain-ASCII reading
 *                 of the original (s_roman) so a search typed in Latin
 *                 letters can find a Sanskrit word. See search-text.mjs.
 *   verses_fts  - an FTS5 index over the Devanagari columns and the search
 *                 columns. External content: it stores the index only and
 *                 reads the text back from verses, which halves what is
 *                 written (D1's free plan allows 100,000 row writes a day,
 *                 and a full load is well under that).
 *
 * The file is a complete replacement: it drops and recreates both tables, so
 * loading it twice is harmless. No BEGIN/COMMIT - wrangler wraps the load in
 * its own transaction and refuses a file that carries one.
 *
 * The same text preparation and the same tokenizer are used at query time,
 * from scripts/search-text.mjs.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { collectSearchRecords, readManifest } from "./build-cf-assets.mjs";
import { foldLatin, matchExpressions, normaliseDeva, romaniseDeva, tokenizerSpec } from "./search-text.mjs";

const OUT_DIR = path.join(process.cwd(), "search-db");
const OUT_FILE = path.join(OUT_DIR, "search.sql");

/** D1 refuses a statement over 100 KB; stay well inside it. */
const MAX_STATEMENT_BYTES = 60_000;

const sqlString = (text) => "'" + String(text ?? "").replace(/'/g, "''") + "'";

function schema() {
  return [
    "DROP TABLE IF EXISTS verses_fts;",
    "DROP TABLE IF EXISTS verses;",
    `CREATE TABLE verses (
  id INTEGER PRIMARY KEY,
  verse_id TEXT NOT NULL,
  version TEXT NOT NULL,
  kand_name TEXT NOT NULL,
  unit_label TEXT NOT NULL,
  href TEXT NOT NULL,
  type TEXT NOT NULL,
  original TEXT NOT NULL,
  transliteration TEXT NOT NULL,
  translation TEXT NOT NULL,
  hindi_translation TEXT NOT NULL,
  s_transliteration TEXT NOT NULL,
  s_roman TEXT NOT NULL,
  s_translation TEXT NOT NULL
);`,
    // Column order matters: bm25() weights are given in this order in the
    // search Function, original and transliteration first.
    `CREATE VIRTUAL TABLE verses_fts USING fts5(
  original,
  s_transliteration,
  s_roman,
  hindi_translation,
  s_translation,
  version UNINDEXED,
  content='verses',
  content_rowid='id',
  tokenize="${tokenizerSpec()}"
);`,
  ];
}

function* insertStatements(records) {
  const head =
    "INSERT INTO verses (id, verse_id, version, kand_name, unit_label, href, type, original, transliteration, translation, hindi_translation, s_transliteration, s_roman, s_translation) VALUES\n";
  let rows = [];
  let bytes = head.length;
  let id = 0;
  for (const r of records) {
    id++;
    const row =
      "(" +
      [
        id,
        sqlString(r.id),
        sqlString(r.version),
        sqlString(r.kandName),
        sqlString(r.unitLabel),
        sqlString(r.href),
        sqlString(r.type),
        sqlString(normaliseDeva(r.original)),
        sqlString(r.transliteration.trim()),
        sqlString(r.translation.trim()),
        sqlString(normaliseDeva(r.hindiTranslation)),
        sqlString(foldLatin(r.transliteration)),
        // The Hindi meaning too: a name a verse only alludes to is often
        // spelled out there, and a Latin query should reach it.
        sqlString(romaniseDeva(`${r.original} ${r.hindiTranslation}`)),
        sqlString(foldLatin(r.translation)),
      ].join(",") +
      ")";
    const rowBytes = Buffer.byteLength(row, "utf-8") + 2;
    if (rows.length > 0 && bytes + rowBytes > MAX_STATEMENT_BYTES) {
      yield head + rows.join(",\n") + ";";
      rows = [];
      bytes = head.length;
    }
    rows.push(row);
    bytes += rowBytes;
  }
  if (rows.length > 0) yield head + rows.join(",\n") + ";";
}

async function main() {
  const manifest = await readManifest();
  const records = await collectSearchRecords(manifest);
  if (records.length === 0) throw new Error("no verses collected");

  const statements = [
    ...schema(),
    ...insertStatements(records),
    // Build the index from the content table, then merge its segments so
    // every query reads one b-tree instead of many.
    "INSERT INTO verses_fts(verses_fts) VALUES('rebuild');",
    "INSERT INTO verses_fts(verses_fts) VALUES('optimize');",
  ];
  const sql = statements.join("\n") + "\n";

  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(OUT_FILE, sql, "utf-8");
  const mb = (Buffer.byteLength(sql, "utf-8") / 1024 / 1024).toFixed(1);
  console.log(
    `  ${records.length.toLocaleString()} verses, ${statements.length} statements, ${mb} MB -> ${path.relative(process.cwd(), OUT_FILE)}`
  );

  await verify(sql);
}

/**
 * Loads the file into Node's own SQLite - the same engine D1 runs - and
 * runs the searches the page offers as examples, so a tokenizer or schema
 * mistake is caught here and not after an upload.
 */
async function verify(sql) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const t0 = Date.now();
  db.exec(sql);
  console.log(`  loaded into local SQLite in ${Date.now() - t0} ms`);

  const samples = [
    "Hanuman", "Sanjivani", "मंगल भवन", "Jatayu", "sañjīvanī", "राम", "sita ram", "Lanka burn",
    "ravan", "lakshman", "mangal bhavan",
  ];
  const stmt = db.prepare(`
    SELECT v.kand_name, v.unit_label, v.version,
           (verses_fts.rowid IN (SELECT rowid FROM verses_fts WHERE verses_fts MATCH ?)) AS exact,
           bm25(verses_fts, 3.0, 3.0, 2.0, 1.0, 1.0) AS score
    FROM verses_fts JOIN verses v ON v.id = verses_fts.rowid
    WHERE verses_fts MATCH ?
    ORDER BY exact DESC, score LIMIT 3`);
  const count = db.prepare("SELECT count(*) AS n FROM verses_fts WHERE verses_fts MATCH ?");
  let failed = false;
  for (const q of samples) {
    const m = matchExpressions(q);
    const t1 = Date.now();
    const n = count.get(m.terms).n;
    // Plain placeholders bind in textual order: the phrase comes first.
    const top = stmt.all(m.phrase, m.terms);
    const ms = Date.now() - t1;
    const where = top.map((r) => `${r.kand_name} ${r.unit_label}${r.exact ? "*" : ""}`).join("; ");
    console.log(`  ${q.padEnd(12)} ${String(n).padStart(5)} hits  ${String(ms).padStart(3)} ms  ${where}`);
    if (n === 0) failed = true;
  }
  if (failed) throw new Error("a sample search found nothing - the index is wrong");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
