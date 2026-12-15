import { stemmer } from "stemmer";
import { bad, checkKeys, object, type Obj } from "../common";

const languages = new Set(
  "arabic danish dutch english finnish french german greek hungarian italian norwegian portuguese romanian russian spanish swedish tamil turkish".split(
    " ",
  ),
);

const stopwords = new Set(
  (
    "a an and are as at be been being but by can did do does doing for from had has have having " +
    "he her hers herself him himself his how i if in into is it its itself just me more most my " +
    "myself no nor not of on once only or other our ours ourselves out over own same she should so " +
    "some such than that the their theirs them themselves then there these they this those through " +
    "to too under up very was we were what when where which while who whom why will with would " +
    "you your yours yourself yourselves"
  ).split(" "),
);

export function validateFTS(value: unknown, type: string): void {
  if (value === false) return;
  if (type !== "string" && type !== "[]string")
    bad("full_text_search requires a string or []string");
  if (value === true) return;
  const config = object(value, "full_text_search");
  const flags = ["stemming", "remove_stopwords", "case_sensitive", "ascii_folding"];
  checkKeys(config, [...flags, "tokenizer", "language", "max_token_length", "k1", "k3", "b"]);
  for (const key of flags) {
    if (key in config && typeof config[key] !== "boolean") bad(`${key} must be a boolean`);
  }
  const { tokenizer = "word_v4", language = "english", max_token_length = 39 } = config;
  if (typeof language !== "string" || !languages.has(language)) bad("Invalid full-text language");
  if (language !== "english" && (config.stemming || config.remove_stopwords)) {
    bad("Stemming and stopword removal are only supported in English");
  }
  if (tokenizer === "pre_tokenized_array") {
    if (
      type !== "[]string" ||
      config.stemming ||
      config.remove_stopwords ||
      config.case_sensitive === false ||
      config.language
    ) {
      bad(
        "pre_tokenized_array requires case-sensitive []string values without language processing",
      );
    }
  } else if (tokenizer === "whitespace") {
    if (config.stemming || config.remove_stopwords)
      bad("whitespace does not support stemming or stopwords");
  } else if (typeof tokenizer !== "string" || !/^word_v[0-4]$/.test(tokenizer)) {
    bad("Unsupported tokenizer");
  }
  if (
    typeof max_token_length !== "number" ||
    !Number.isInteger(max_token_length) ||
    max_token_length < 1 ||
    max_token_length > 254
  ) {
    bad("max_token_length must be an integer from 1 to 254");
  }
  for (const key of ["k1", "k3", "b"]) {
    const n = config[key];
    if (
      n !== undefined &&
      (typeof n !== "number" || !Number.isFinite(n) || (key === "b" ? n < 0 || n > 1 : n <= 0))
    ) {
      bad(`Invalid full_text_search.${key}`);
    }
  }
}

const words = new Intl.Segmenter("en", { granularity: "word" });

function settings(field?: Obj): Obj {
  return field?.full_text_search === true
    ? {}
    : object(field?.full_text_search, "full_text_search");
}

/** UTF-16 offsets refer to the original input, even after folding or stemming. */
export function tokenSpans(value: string, field?: Obj) {
  const config = settings(field);
  const limit = Number(config.max_token_length ?? 39);
  const spans: { token: string; start: number; end: number }[] = [];
  function add(raw: string, start: number) {
    if (Buffer.byteLength(raw) > limit) return;
    let token = config.case_sensitive ? raw : raw.toLowerCase();
    if (config.remove_stopwords && stopwords.has(token)) return;
    // The Porter implementation lowercases its input. Preserve case when requested.
    if (config.stemming && /^[a-z]+$/.test(token)) token = stemmer(token);
    if (config.ascii_folding) {
      token = token.normalize("NFKD").replace(/\p{M}/gu, "").replaceAll("ß", "ss");
    }
    if (token) spans.push({ token, start, end: start + raw.length });
  }
  if (config.tokenizer === "whitespace") {
    for (const match of value.matchAll(/\S+/gu)) add(match[0], match.index);
  } else if (config.tokenizer === "pre_tokenized_array") {
    bad("Cannot highlight pre-tokenized text");
  } else {
    for (const { segment, index, isWordLike } of words.segment(value)) {
      if (
        isWordLike ||
        (config.tokenizer !== "word_v0" &&
          /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(segment))
      ) {
        add(segment, index);
      }
    }
  }
  return spans;
}

export function tokenize(value: unknown, field?: Obj): string[] {
  if (value == null) return [];
  const values = Array.isArray(value) ? value : [value];
  if (settings(field).tokenizer === "pre_tokenized_array") return values;
  return values.flatMap((part) => tokenSpans(part, field).map(({ token }) => token));
}

export function compileTextQuery(value: unknown, field?: Obj, options: unknown = {}) {
  if (!field?.full_text_search) bad("This attribute requires full_text_search");
  const config = object(options, "text query options");
  checkKeys(config, ["last_as_prefix"]);
  if ("last_as_prefix" in config && typeof config.last_as_prefix !== "boolean") {
    bad("last_as_prefix must be a boolean");
  }
  if (settings(field).tokenizer === "pre_tokenized_array") {
    if (!Array.isArray(value) || !value.every((t) => typeof t === "string")) {
      bad("pre_tokenized_array requires an array of tokens");
    }
  } else if (typeof value !== "string") {
    bad("A text query requires a string");
  }
  const tokens = tokenize(value, field);
  const prefix = config.last_as_prefix ? tokens.at(-1) : undefined;
  return {
    tokens,
    prefix,
    matches(token: string, queryIndex: number) {
      return prefix !== undefined && queryIndex === tokens.length - 1
        ? token.startsWith(prefix)
        : token === tokens[queryIndex];
    },
  };
}

/** Substring Levenshtein distance. Prefixes before a match cost zero edits.
 * Track the starting offset alongside each cost for Highlight. */
export function compileFuzzy(query: unknown, options: unknown) {
  const config = object(options, "Fuzzy options");
  checkKeys(config, ["case_sensitive", "max_edit_distance"]);
  const { case_sensitive = true, max_edit_distance } = config;
  if (
    typeof query !== "string" ||
    typeof case_sensitive !== "boolean" ||
    !Array.isArray(max_edit_distance) ||
    !max_edit_distance.length
  ) {
    bad("Fuzzy requires a string and max_edit_distance thresholds");
  }
  // Use simple lowercasing of dotted I so folded and source offsets agree.
  const normalize = (s: string) => (case_sensitive ? s : s.replaceAll("İ", "I").toLowerCase());
  const pattern = normalize(query);
  if (pattern.length > 512) bad("Fuzzy queries are limited to 512 UTF-16 code units");
  const chars = Array.from(pattern);
  let allowed = -1;
  let threshold = 0;
  for (const item of max_edit_distance) {
    const rule = object(item, "max_edit_distance entry");
    checkKeys(rule, ["distance", "min_query_chars"]);
    const { distance, min_query_chars } = rule;
    if (
      typeof distance !== "number" ||
      ![0, 1, 2].includes(distance) ||
      typeof min_query_chars !== "number" ||
      !Number.isInteger(min_query_chars) ||
      min_query_chars < 3 * (distance + 1)
    ) {
      bad("Invalid max_edit_distance threshold");
    }
    if (min_query_chars <= chars.length && min_query_chars >= threshold) {
      allowed = distance;
      threshold = min_query_chars;
    }
  }
  if (allowed < 0) return { test: () => false, spans: () => [] };

  // At least one of d+1 nonoverlapping pieces must survive d edits intact.
  // Most rows can skip the dynamic program with a few substring checks.
  const parts = Array.from({ length: allowed + 1 }, (_, i) => {
    const step = chars.length / (allowed + 1);
    return chars.slice(Math.floor(i * step), Math.floor((i + 1) * step)).join("");
  });
  function* candidates(text: string) {
    if (!parts.some((part) => text.includes(part))) return;
    const costs = Array.from({ length: chars.length + 1 }, (_, i) => i);
    const starts = new Uint32Array(costs.length);
    let end = 0;
    for (const char of text) {
      let diagonal = 0;
      let start = end;
      end += char.length;
      starts[0] = end;
      for (let i = 1; i < costs.length; i++) {
        const replace = diagonal + Number(chars[i - 1] !== char);
        const cost = Math.min(replace, costs[i] + 1, costs[i - 1] + 1);
        const nextStart =
          cost === replace ? start : cost === costs[i] + 1 ? starts[i] : starts[i - 1];
        diagonal = costs[i];
        start = starts[i];
        costs[i] = cost;
        starts[i] = nextStart;
      }
      const distance = costs[chars.length];
      if (distance <= allowed) yield { start: starts[chars.length], end, distance };
    }
  }

  function test(value: string) {
    const text = normalize(value);
    return text.includes(pattern) || (allowed > 0 && !candidates(text).next().done);
  }

  function spans(value: string) {
    const matches: { start: number; end: number }[] = [];
    const text = normalize(value);
    if (!allowed) {
      let start = text.indexOf(pattern);
      while (start >= 0) {
        const end = start + pattern.length;
        matches.push({ start, end });
        start = text.indexOf(pattern, end);
      }
      return matches;
    }

    // Several nearby endpoints can describe one occurrence. Prefer fewer edits,
    // then a length closer to the query so a final substitution isn't clipped.
    let bestDistance = Infinity;
    let bestLengthDiff = Infinity;
    for (const { start, end, distance } of candidates(text)) {
      const last = matches.at(-1);
      const lengthDiff = Math.abs(end - start - pattern.length);
      if (last && start < last.end) {
        if (distance > bestDistance) continue;
        if (distance === bestDistance && lengthDiff >= bestLengthDiff) continue;
        matches.pop();
      }
      matches.push({ start, end });
      bestDistance = distance;
      bestLengthDiff = lengthDiff;
    }
    return matches;
  }

  return { test, spans };
}
