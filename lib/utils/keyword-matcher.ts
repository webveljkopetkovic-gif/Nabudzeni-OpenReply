/**
 * Keyword Matcher
 *
 * Matches comment text against a set of keywords with support for:
 * - Case-insensitive matching
 * - Whole-word or partial matching
 * - Multi-keyword OR logic (any match = true)
 * - Emoji and special character stripping
 *
 * Unicode note: the original implementation used ASCII `\w` and `\b`, which
 * treat every Cyrillic / CJK / accented letter as a "special character" and a
 * non-word char. That silently deleted all non-Latin comment text before
 * matching, so a Russian keyword like "Клод" could never match. Everything
 * here uses Unicode property escapes (`\p{L}` letters, `\p{N}` numbers) with the
 * `u` flag so non-Latin scripts work.
 *
 * Diacritics note: `\p{L}` keeps accented letters intact, which is correct, but
 * it means "PREÇO" and "preco" stay different strings and never match each
 * other. Commenters type accents inconsistently and keyboards differ, so a
 * Portuguese or Spanish campaign keyed on "preco" silently misses every
 * commenter who typed "preço", and vice versa. `foldDiacritics` closes that
 * gap on BOTH sides of the comparison.
 */

export interface KeywordMatchResult {
  matched: boolean;
  matchedKeyword: string | null;
}

/**
 * Canonicalise Arabic-script text (Persian, Arabic, Urdu) before matching.
 *
 * `foldDiacritics` deliberately leaves non-Latin marks alone because they are
 * load bearing in Devanagari, Thai and Japanese. In the Arabic script they are
 * not: the letter variants below are the *same letter* typed on a different
 * keyboard, and harakat are optional vocalisation almost nobody types. Without
 * this step an Iranian account keyed on "لینک" misses every commenter whose
 * phone sends the Arabic yeh and kaf (U+064A / U+0643) instead of the Persian
 * ones (U+06CC / U+06A9) — the two strings look identical on screen and never
 * compare equal. The same holds for "کد۵" against a "کد5" keyword.
 *
 * Applied to both sides of the comparison, so it never matters which form the
 * account owner typed into the campaign builder.
 */
// Read this table by codepoint, not by eye: several sources render identically
// to their targets (U+064A vs U+06CC, U+0643 vs U+06A9) and the last rule
// matches characters that render as nothing at all.
const ARABIC_SCRIPT_FOLDING: Array<[RegExp, string]> = [
  // Same letter, different keyboard layout.
  [/[يىے]/gu, "ی"], // Arabic yeh, alef maksura, barree ye
  [/ك/gu, "ک"], // Arabic kaf -> Persian keheh
  [/ة/gu, "ه"], // teh marbuta -> heh
  [/[آأإٱ]/gu, "ا"], // alef w/ madda or hamza -> alef
  // Optional vocalisation and typographic padding: never semantic in Persian.
  [/[ً-ْٰ]/gu, ""], // harakat, sukun, superscript alef
  [/ـ/gu, ""], // tatweel / kashida stretching
  // ZWNJ is a rendering hint and half of Instagram types it while half does
  // not, so "قیمت‌ها" and "قیمتها" have to compare equal. Deleted rather than
  // turned into a space, because the no-separator spelling is the fallback
  // people actually type. Bidi marks go with it — they carry no meaning.
  [/[‌‎‏]/gu, ""],
];

// Persian (U+06F0..) and Arabic-Indic (U+0660..) digit blocks, both ordered 0-9.
const EASTERN_DIGITS = /[۰-۹٠-٩]/gu;

export function normalizeArabicScript(text: string): string {
  let out = text;
  for (const [pattern, replacement] of ARABIC_SCRIPT_FOLDING) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(EASTERN_DIGITS, (digit) => {
    const code = digit.codePointAt(0)!;
    const zero = code >= 0x06f0 ? 0x06f0 : 0x0660;
    return String(code - zero);
  });
}

/**
 * A trigger keyword that is purely digits (optionally mixed with the letter
 * "o"/"O", the character it gets confused with) — e.g. "08", "17".
 */
function isNumericLikeKeyword(cleanedKeyword: string): boolean {
  return /^[0-9oO]+$/.test(cleanedKeyword);
}

/**
 * Fold the letter O into the digit 0. Commenters routinely type "O8" for a
 * "08" trigger word — same glyph on most fonts, and mobile autocapitalize
 * turns a leading "o" into "O" on top of that. Confirmed in production: a
 * numeric campaign keyword silently dropped every comment spelled with the
 * letter instead of the digit, with no error anywhere (matchKeywords just
 * returns unmatched, same as any other non-matching comment).
 *
 * Scoped to numeric-like keywords only (see isNumericLikeKeyword) so a real
 * word keyword ("love", "more info") is never affected by this fold.
 */
function foldNumericHomoglyphs(value: string): string {
  return value.replace(/o/gi, "0");
}

/**
 * Strip emojis and special characters from text, keeping only
 * letters (any script), numbers, and whitespace.
 */
export function stripSpecialCharacters(text: string): string {
  return text
    .replace(
      /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F1E0}-\u{1F1FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{FE00}-\u{FE0F}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{200D}\u{20E3}]/gu,
      ""
    )
    // Keep letters (any script), numbers, and combining marks; turn everything
    // else into a space. `\p{M}` has to be kept here or this replace undoes the
    // work foldDiacritics does further down the pipeline: a combining mark is
    // neither a letter nor a number, so without it "señor" typed in NFD becomes
    // "sen or", "किताब" becomes "क त ब", and Arabic harakat split every
    // vocalised Persian word into fragments. Marks survive this step and
    // foldDiacritics then decides, per script, which ones to drop.
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Remove diacritics from Latin-script text, leaving every other script byte
 * for byte identical.
 *
 * The scoping is the whole point and is not caution for its own sake. The
 * usual one-liner, `text.normalize("NFD").replace(/\p{M}/gu, "")`, is wrong
 * for a multi-script inbox because a combining mark is load bearing outside
 * Latin: it deletes Devanagari vowel signs ("किताब" becomes "कतब"), strips
 * Thai and Arabic vowel marks, folds Cyrillic "й" to "и" and Ukrainian "ї" to
 * "і", and turns the Japanese dakuten in "ガード" into "カート", which is a
 * different word. Only Latin marks are dropped here.
 *
 * Input is decomposed first so the function behaves the same whether the
 * source text arrived precomposed (U+00E9) or decomposed (U+0065 U+0301);
 * Instagram returns both.
 */
export function foldDiacritics(text: string): string {
  let out = "";
  let baseIsLatin = false;

  for (const char of text.normalize("NFD")) {
    if (/\p{M}/u.test(char)) {
      // A mark inherits the script of the base character before it, so the
      // base is what decides whether this mark is dropped or kept.
      if (!baseIsLatin) out += char;
      continue;
    }
    baseIsLatin = /\p{Script=Latin}/u.test(char);
    out += char;
  }

  return out.normalize("NFC");
}

/**
 * Tolerant whole-word matching for real-world comments (added for Serbian).
 *
 * People rarely type the keyword exactly: "saradnjaa", "SARADNJAAA", "saradnju",
 * "jetri", "protokola", "sardanja". After the exact whole-word check fails,
 * each word of the comment gets three more chances against a single-word
 * keyword:
 *   1. Repeated letters are collapsed on both sides ("saradnjaaa" = "saradnja").
 *   2. Keywords of 5+ letters accept a grammatical ending: the word may start
 *      with the keyword (or the keyword minus its final vowel) followed by at
 *      most 3 more letters ("saradnju", "jetri", "protokolom", "pomoci").
 *   3. Keywords of 7+ letters accept one typo: one letter missing, added,
 *      changed, or two neighbours swapped ("sardanja", "protkol").
 * Keywords of 4 letters or fewer ("dm", "info", "link") only get rule 1, so
 * short keywords never fire inside longer, unrelated words.
 */
const FUZZY_SUFFIX_MIN_LENGTH = 5;
const FUZZY_SUFFIX_MAX_EXTRA = 3;
const FUZZY_TYPO_MIN_LENGTH = 7;

function collapseRepeatedLetters(value: string): string {
  return value.replace(/(\p{L})\1+/gu, "$1");
}

function keywordStem(keyword: string): string {
  return keyword.length >= FUZZY_SUFFIX_MIN_LENGTH && /[aeiou]$/.test(keyword)
    ? keyword.slice(0, -1)
    : keyword;
}

/** True when `a` and `b` differ by at most one edit (incl. one adjacent swap). */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    const diffs: number[] = [];
    for (let i = 0; i < la; i++) {
      if (a[i] !== b[i]) {
        diffs.push(i);
        if (diffs.length > 2) return false;
      }
    }
    if (diffs.length === 1) return true;
    return (
      diffs.length === 2 &&
      diffs[1] === diffs[0] + 1 &&
      a[diffs[0]] === b[diffs[1]] &&
      a[diffs[1]] === b[diffs[0]]
    );
  }
  const [shorter, longer] = la < lb ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i++;
      j++;
    } else {
      if (skipped) return false;
      skipped = true;
      j++;
    }
  }
  return true;
}

function fuzzyWordMatch(text: string, keyword: string): boolean {
  if (!keyword || /\s/.test(keyword)) return false;
  const key = collapseRepeatedLetters(keyword);
  const stem = keywordStem(key);
  for (const rawWord of text.split(" ")) {
    if (!rawWord) continue;
    const word = collapseRepeatedLetters(rawWord);
    if (word === key) return true;
    if (
      key.length >= FUZZY_SUFFIX_MIN_LENGTH &&
      word.startsWith(stem) &&
      word.length - stem.length <= FUZZY_SUFFIX_MAX_EXTRA
    ) {
      return true;
    }
    if (key.length >= FUZZY_TYPO_MIN_LENGTH && withinOneEdit(word, key)) {
      return true;
    }
  }
  return false;
}

/**
 * Check if a comment text matches any of the given keywords.
 *
 * Both sides are stripped of special characters and folded for Latin
 * diacritics before comparison, so "PREÇO" matches a "preco" keyword and a
 * "preço" keyword matches a "PRECO" comment.
 *
 * @param commentText - The raw comment text to check
 * @param keywords - Array of keywords to match against
 * @param wholeWordMatch - If true, keyword must be a standalone word.
 *                         If false, partial matches are allowed (e.g. "linking" matches "link")
 * @returns Match result with the first matched keyword (if any)
 */
export function matchKeywords(
  commentText: string,
  keywords: string[],
  wholeWordMatch: boolean = true
): KeywordMatchResult {
  if (!commentText || keywords.length === 0) {
    return { matched: false, matchedKeyword: null };
  }

  const cleanedText = foldDiacritics(
    stripSpecialCharacters(normalizeArabicScript(commentText))
  ).toLowerCase();

  if (!cleanedText) {
    return { matched: false, matchedKeyword: null };
  }

  for (const keyword of keywords) {
    const cleanedKeyword = foldDiacritics(
      stripSpecialCharacters(normalizeArabicScript(keyword))
    ).toLowerCase();

    if (!cleanedKeyword) continue;

    // Only numeric-like keywords get the O/0 fold — a word keyword compares
    // exactly as before.
    const numericLike = isNumericLikeKeyword(cleanedKeyword);
    const compareText = numericLike
      ? foldNumericHomoglyphs(cleanedText)
      : cleanedText;
    const compareKeyword = numericLike
      ? foldNumericHomoglyphs(cleanedKeyword)
      : cleanedKeyword;

    if (wholeWordMatch) {
      const escapedKeyword = compareKeyword.replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&"
      );
      // Unicode-aware "whole word": the keyword must not be flanked by another
      // letter or number. Lookarounds replace ASCII `\b`, which never fires
      // between two non-Latin characters.
      const regex = new RegExp(
        `(?<![\\p{L}\\p{N}])${escapedKeyword}(?![\\p{L}\\p{N}])`,
        "iu"
      );
      if (regex.test(compareText)) {
        return { matched: true, matchedKeyword: keyword };
      }
      if (!numericLike && fuzzyWordMatch(compareText, compareKeyword)) {
        return { matched: true, matchedKeyword: keyword };
      }
    } else {
      if (compareText.includes(compareKeyword)) {
        return { matched: true, matchedKeyword: keyword };
      }
    }
  }

  return { matched: false, matchedKeyword: null };
}
