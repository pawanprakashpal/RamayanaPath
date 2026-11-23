/**
 * How verse text is prepared for the search index, and how a query is turned
 * into an FTS5 MATCH expression. Used on both sides - by build-search-db.mjs
 * when the D1 database is written, and by functions/api/search.js when a
 * reader searches - so the two can never disagree about what "the same word"
 * means. No Node imports here: this file is bundled into the Worker.
 */

export const DEVANAGARI = /\p{Script=Devanagari}/u;

/** Zero-width joiners appear inside some Hindi words; they must not split or
 *  distinguish a token. */
const ZERO_WIDTH = /[​‌‍﻿]/g;

/**
 * "sañjīvanī" and "Sanjivani" must match each other, so IAST diacritics are
 * folded away on both the index and the query side. Devanagari never goes
 * through here: \p{Diacritic} includes the virama and the nukta, and
 * stripping those would turn द्रवउ into दरवउ.
 */
export function foldLatin(text) {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

/**
 * Devanagari is only normalised, never folded. NFC so that a nukta letter
 * written as one code point and one written as two index the same way.
 */
export function normaliseDeva(text) {
  return text.normalize("NFC").replace(ZERO_WIDTH, "").replace(/\s+/g, " ").trim();
}

/**
 * The tokenizer the FTS table is created with.
 *
 * unicode61 splits on anything Unicode calls a space or punctuation and
 * keeps letters and numbers, but it also splits on combining marks - and in
 * Devanagari every vowel sign, the anusvara and the virama are combining
 * marks, so by default मंगल becomes "म" and "गल" and a search for a Hindi
 * word matches almost every verse. Listing the marks as token characters
 * keeps each word whole: मंगल, संजीवनी, रामचन्द्र are single tokens.
 *
 * remove_diacritics is off because Latin text is folded by foldLatin before
 * it is stored, and the built-in folding does not reach every IAST letter.
 */
export function tokenizerSpec() {
  const marks = [];
  const ranges = [
    [0x0900, 0x0903], // candrabindu, anusvara, visarga
    [0x093a, 0x093c], // vowel signs oe/ooe, nukta
    [0x093e, 0x094f], // vowel signs and virama
    [0x0951, 0x0957], // vedic tone marks and rare vowel signs
    [0x0962, 0x0963], // vocalic l signs
  ];
  for (const [from, to] of ranges) {
    for (let cp = from; cp <= to; cp++) marks.push(String.fromCodePoint(cp));
  }
  return `unicode61 remove_diacritics 0 tokenchars '${marks.join("")}'`;
}

/** One query token, prepared the way the matching column was. */
function prepareToken(token) {
  return DEVANAGARI.test(token) ? normaliseDeva(token) : foldLatin(token);
}

/**
 * Splits a query into the tokens the tokenizer would see, so the MATCH
 * expression can quote each one safely. Anything that is not a letter,
 * number or combining mark is a separator, which is unicode61's rule.
 */
export function queryTokens(raw) {
  return raw
    .replace(ZERO_WIDTH, "")
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .map(prepareToken)
    .filter((t) => t.length > 0);
}

/**
 * Two MATCH expressions for a query:
 *
 *   terms  - every token must appear, each as a prefix: a reader who types
 *            "hanum" or "राम" is not asked to finish the word. Precision over
 *            recall, as before: a single word can match thousands of verses.
 *   phrase - the tokens in order, as a prefix phrase. A verse that contains
 *            the words as typed ranks above one that merely contains them
 *            all. Equal to terms when there is one token.
 *
 * Tokens are double-quoted so FTS5 never sees them as operators (AND, NOT,
 * NEAR, a stray colon) and a quote inside a token is doubled.
 */
export function matchExpressions(raw) {
  const tokens = queryTokens(raw);
  if (tokens.length === 0) return null;
  const quote = (t) => `"${t.replace(/"/g, '""')}"`;
  return {
    tokens,
    terms: tokens.map((t) => `${quote(t)}*`).join(" "),
    phrase: `${quote(tokens.join(" "))}*`,
  };
}

// --- Romanising Devanagari for Latin queries --------------------------------

const VOWELS = {
  "अ": "a", "आ": "a", "इ": "i", "ई": "i", "उ": "u", "ऊ": "u", "ऋ": "ri", "ॠ": "ri",
  "ऌ": "li", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऑ": "o", "ऍ": "e", "ऎ": "e", "ऒ": "o",
};
const VOWEL_SIGNS = {
  "ा": "a", "ि": "i", "ी": "i", "ु": "u", "ू": "u", "ृ": "ri", "ॄ": "ri", "ॢ": "li", "ॣ": "li",
  "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ॉ": "o", "ॅ": "e", "ॆ": "e", "ॊ": "o",
};
/** Consonants without the inherent vowel; spelled as people type Hindi, so
 *  च is "ch" and श is "sh", not the IAST c and ś. */
const CONSONANTS = {
  "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "n", "च": "ch", "छ": "chh", "ज": "j", "झ": "jh",
  "ञ": "n", "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n", "त": "t", "थ": "th", "द": "d",
  "ध": "dh", "न": "n", "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m", "य": "y", "र": "r",
  "ल": "l", "ळ": "l", "व": "v", "श": "sh", "ष": "sh", "स": "s", "ह": "h",
};
/** What a nukta turns a consonant into. */
const NUKTA = { "क": "q", "ख": "kh", "ग": "g", "ज": "z", "ड": "r", "ढ": "rh", "फ": "f", "य": "y" };
const LABIAL = new Set(["प", "फ", "ब", "भ", "म"]);
const VIRAMA = "्";
const NUKTA_SIGN = "़";
const DIGITS = "०१२३४५६७८९";

/**
 * A plain-ASCII reading of Devanagari, in the spelling a Hindi reader types:
 * संजीवनी -> sanjivani, हनुमान -> hanumana, लक्ष्मण -> lakshmana.
 *
 * Only the Tulsidas verses come with a transliteration, and that is IAST
 * with the word boundaries of the Sanskrit; the Valmiki shlokas have none.
 * So a search typed in Latin letters could only find a Sanskrit word through
 * the English translation. Indexing this reading of the original beside the
 * transliteration lets "sanjivani" reach the seven verses that contain
 * संजीवनी, and "ravan" the shlokas that name him.
 *
 * The inherent vowel is always written (hanumana, not hanuman): queries are
 * prefix matches, so the shorter Hindi spelling finds the longer form.
 * Anusvara is "m" before a labial and "n" elsewhere, which is how it sounds.
 */
export function romaniseDeva(text) {
  const chars = Array.from(normaliseDeva(text));
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (CONSONANTS[c]) {
      let base = CONSONANTS[c];
      let j = i + 1;
      if (chars[j] === NUKTA_SIGN) {
        base = NUKTA[c] ?? base;
        j++;
      }
      const next = chars[j];
      if (next === VIRAMA) {
        out += base;
        i = j;
      } else if (next !== undefined && VOWEL_SIGNS[next]) {
        out += base + VOWEL_SIGNS[next];
        i = j;
      } else {
        out += base + "a";
        i = j - 1;
      }
      continue;
    }
    if (VOWELS[c]) {
      out += VOWELS[c];
    } else if (c === "ं" || c === "ँ") {
      out += LABIAL.has(chars[i + 1]) ? "m" : "n";
    } else if (c === "ः") {
      out += "h";
    } else if (c === "ॐ") {
      out += "om";
    } else if (c === "ऽ" || c === NUKTA_SIGN || c === VIRAMA || VOWEL_SIGNS[c]) {
      // A stray mark with nothing to attach to: drop it.
    } else if (c === "।" || c === "॥") {
      out += " ";
    } else if (DIGITS.includes(c)) {
      out += DIGITS.indexOf(c);
    } else {
      out += c;
    }
  }
  return out.replace(/\s+/g, " ").trim();
}
