/**
 * Search, as a Cloudflare Pages Function over a D1 database.
 *
 * On Vercel the search built an index of 26,301 verses in server memory and
 * scanned it on every query. A Worker has 10 ms of CPU per request on the
 * free plan, so the matching moved into the database: D1 is SQLite, and its
 * FTS5 index does the work. This Function turns the query into a MATCH
 * expression, runs two statements in one round trip (the top hits and the
 * total), and shapes the answer exactly as the Next route did, so the search
 * page did not change.
 *
 * The database is written by scripts/build-search-db.mjs and loaded with
 * `npm run search:import`. It is bound to this project as DB (Pages project
 * -> Settings -> Bindings -> D1 database). Until that binding exists this
 * answers 503 with a plain sentence, as it did before search was built, and
 * the page shows it.
 *
 * Query preparation (folding IAST diacritics, keeping Devanagari words whole,
 * quoting tokens for FTS5) is shared with the build in
 * scripts/search-text.mjs, so the index and the query always agree.
 *
 * Answers are cached at the edge for a day: the verses never change between
 * deploys, and a popular search costs D1 one query instead of thousands.
 * There is no rate limiter here, for the reason given in tts.js.
 */

import manifest from "../../data/kands.json";
import { foldLatin, matchExpressions } from "../../scripts/search-text.mjs";

const VALID_VERSIONS = new Set(["all", "tulsidas", "valmiki"]);
const LIMIT = 40;
const CACHE_CONTROL = "public, max-age=300, s-maxage=86400";

const NOT_READY =
  "Search is not available on this deployment yet. Every verse is still " +
  "reachable by browsing a Kand.";

/**
 * Column weights follow the order the FTS table was created with: original,
 * transliteration, romanised original, Hindi meaning, English translation.
 * A hit in the verse itself outranks one in a translation, as before.
 *
 * `exact` is whether the verse contains the words in the order typed: those
 * come first, then everything else by relevance. bm25() is lower for a
 * better match, so plain ascending order.
 */
const SELECT = `
  SELECT v.verse_id, v.version, v.kand_name, v.unit_label, v.href, v.type,
         v.original, v.transliteration, v.translation, v.hindi_translation,
         (verses_fts.rowid IN (SELECT rowid FROM verses_fts WHERE verses_fts MATCH ?3)) AS exact,
         bm25(verses_fts, 3.0, 3.0, 2.0, 1.0, 1.0) AS score
  FROM verses_fts JOIN verses v ON v.id = verses_fts.rowid
  WHERE verses_fts MATCH ?1 AND (?2 = 'all' OR v.version = ?2)
  ORDER BY exact DESC, score
  LIMIT ${LIMIT}`;

const COUNT = `
  SELECT count(*) AS n FROM verses_fts
  WHERE verses_fts MATCH ?1 AND (?2 = 'all' OR version = ?2)`;

function json(body, status = 200, cacheControl = "no-store") {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
    },
  });
}

export async function onRequestGet({ request, env, waitUntil }) {
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") ?? "").slice(0, 120);
  const requested = url.searchParams.get("version") ?? "all";
  const version = VALID_VERSIONS.has(requested) ? requested : "all";

  if (q.trim().length < 2) {
    return json({ hits: [], total: 0, query: q });
  }
  if (!env.DB) {
    return json({ hits: [], total: 0, error: NOT_READY }, 503);
  }

  const match = matchExpressions(q);
  if (!match) {
    return json({ hits: [], total: 0, query: q }, 200, CACHE_CONTROL);
  }
  // The query as the index sees it: "Hanuman", "hanuman " and "hanumān" are
  // one search, so they share one cache entry and one database query.
  const text = match.tokens.join(" ");
  const reference = matchReference(text);

  const cache = caches.default;
  const cacheKey = new Request(
    `${url.origin}/api/search?q=${encodeURIComponent(text)}&version=${version}`
  );
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  try {
    const [top, count] = await env.DB.batch([
      env.DB.prepare(SELECT).bind(match.terms, version, match.phrase),
      env.DB.prepare(COUNT).bind(match.terms, version),
    ]);

    const hits = top.results.map((r) => ({
      id: r.verse_id,
      version: r.version,
      kandName: r.kand_name,
      unitLabel: r.unit_label,
      href: r.href,
      type: r.type,
      original: r.original,
      transliteration: r.transliteration,
      translation: r.translation,
      hindiTranslation: r.hindi_translation,
      score: r.score,
    }));

    const response = json(
      { hits, total: count.results[0]?.n ?? hits.length, query: text, reference },
      200,
      CACHE_CONTROL
    );
    waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  } catch (err) {
    const message = String(err?.message ?? err);
    if (/no such table/i.test(message)) {
      // Bound, but the database is empty: the import has not been run.
      return json({ hits: [], total: 0, error: NOT_READY }, 503);
    }
    console.error("search failed:", message);
    return json({ error: "Search failed" }, 500);
  }
}

/** Mirrors dohaTitle in src/lib/seo.ts. */
function dohaTitle(dohaNumber) {
  return dohaNumber === 0 ? "Mangalacharan" : `Doha ${dohaNumber}`;
}

/** Recognises "sundar kand doha 5", "bal kand sarga 12". As on Vercel. */
function matchReference(query) {
  const m = /(doha|sarga|shloka|chaupai)\s*(\d{1,3})/i.exec(query);
  if (!m) return undefined;

  const unitWord = m[1].toLowerCase();
  const unit = parseInt(m[2], 10);
  const isSarga = unitWord === "sarga" || unitWord === "shloka";

  const folded = foldLatin(query);
  const kands = manifest.kands;
  const kand =
    kands.find((k) => folded.includes(foldLatin(k.slug.replace(/-/g, " ")))) ??
    kands.find((k) => folded.includes(foldLatin(k.tulsidas.name))) ??
    kands.find((k) => folded.includes(foldLatin(k.valmiki.name)));
  if (!kand) return undefined;

  if (isSarga) {
    if (unit < 1 || unit > kand.valmiki.totalUnits) return undefined;
    return {
      label: `${kand.valmiki.name} — Sarga ${unit}`,
      href: `/${kand.slug}/sarga/${unit}`,
    };
  }

  if (unit < 0 || unit > kand.tulsidas.totalUnits) return undefined;
  return {
    label: `${kand.tulsidas.name} — ${dohaTitle(unit)}`,
    href: `/${kand.slug}/doha/${unit}`,
  };
}
