import { bad, checkKeys, object, type Obj, type Row, type Schema } from "../common";
import { compileFuzzy, compileTextQuery, tokenSpans } from "../documents/text";
import { scorer } from "./rank";
import { attribute } from "../documents/values";

type Span = { start: number; end: number };
type Fragment = { text: string; start: number };

function split(text: string, unit: unknown): Fragment[] {
  if (unit === "none") return [{ text, start: 0 }];
  if (unit === "paragraph") {
    return Array.from(text.matchAll(/[^\n]+/gu), (m) => ({ text: m[0], start: m.index }));
  }
  if (unit !== "sentence" && unit !== "word") bad("Unsupported fragment_by option");
  const segments = new Intl.Segmenter("en", { granularity: unit }).segment(text);
  const fragments: Fragment[] = [];
  for (const { segment, index } of segments) {
    const trimmed = segment.trim();
    if (trimmed) fragments.push({ text: trimmed, start: index + segment.indexOf(trimmed) });
  }
  return fragments;
}

// Segmenter and token offsets are UTF-16. Convert the requested positions in a
// single sweep so repeated matches do not require re-encoding the whole prefix.
function offsets(text: string, unit: unknown, positions: number[]) {
  const values = new Map<number, number>();
  let position = 0,
    count = 0;
  for (const end of positions.sort((a, b) => a - b)) {
    const slice = text.slice(position, end);
    count +=
      unit === "utf-8"
        ? Buffer.byteLength(slice)
        : unit === "codepoints"
          ? Array.from(slice).length
          : slice.length;
    values.set(end, count);
    position = end;
  }
  return (span: Span) => [values.get(span.start), values.get(span.end)];
}

export function highlight(schema: Schema, expr: unknown[], rankBy: unknown) {
  const name = attribute(schema, expr[1]);
  const field = schema[name];
  if (expr.length > 3 || !["string", "[]string"].includes(field.type))
    bad("Highlight requires a string field");
  if ((field.full_text_search as Obj)?.tokenizer === "pre_tokenized_array")
    bad("Cannot highlight pre-tokenized text");
  const config = expr.length === 2 ? {} : object(expr[2], "Highlight options");
  checkKeys(config, ["fragment_by", "fragment_limit", "include_offsets", "rank_fragments_by"]);
  const {
    fragment_by = "sentence",
    fragment_limit = 3,
    include_offsets,
    rank_fragments_by = rankBy,
  } = config;
  if (
    typeof fragment_limit !== "number" ||
    !Number.isInteger(fragment_limit) ||
    fragment_limit < 1 ||
    fragment_limit > 1024
  ) {
    bad("fragment_limit must be an integer from 1 to 1024");
  }
  if (
    include_offsets !== undefined &&
    (typeof include_offsets !== "string" ||
      !["utf-8", "utf-16", "codepoints"].includes(include_offsets))
  ) {
    bad("Unknown include_offsets encoding");
  }
  const matchers: ((text: string) => Span[])[] = [];
  // Keep the text clauses that refer to this field, preserving their weights.
  function fragmentExpr(value: unknown, depth = 0): unknown {
    if (depth > 32) bad("Highlight expression is too deeply nested");
    if (typeof value === "number") return value;
    if (!Array.isArray(value)) bad("Invalid highlight expression");
    const [op, arg, query, options] = value;
    if ((op === "Sum" || op === "Max") && Array.isArray(arg)) {
      return [op, arg.map((part) => fragmentExpr(part, depth + 1))];
    }
    if (op === "Product") return [op, fragmentExpr(arg, depth + 1), fragmentExpr(query, depth + 1)];
    if (op !== name && op !== "$fragment") return 0;
    if (arg === "BM25") {
      const { tokens, matches } = compileTextQuery(query, field, options);
      matchers.push((text) =>
        tokenSpans(text, field).filter(({ token }) => tokens.some((_, i) => matches(token, i))),
      );
    } else if (arg === "Fuzzy") {
      const fuzzy = compileFuzzy(query, options);
      matchers.push((text) => {
        const match = fuzzy(text);
        return match ? [match] : [];
      });
    } else {
      return 0;
    }
    return [name, ...value.slice(1)];
  }
  const rank = fragmentExpr(rank_fragments_by);
  if (!matchers.length) bad("Highlight requires BM25 or Fuzzy for the highlighted field");
  scorer([], schema, rank);
  split("", fragment_by);

  return (row: Row) => {
    const value = row[name];
    const text = Array.isArray(value) ? value.join("\n") : String(value ?? "");
    const fragments = split(text, fragment_by);
    const rows = fragments.map(({ text }, id) => ({ id, [name]: text }));
    const score = scorer(rows, schema, rank);
    const best = rows
      .map((r) => ({ index: r.id, score: score(r) }))
      .filter((f) => f.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, fragment_limit)
      .map((f) => fragments[f.index]);
    if (include_offsets === undefined) return best.map((f) => ({ text: f.text }));
    const selected = best.map((f) => {
      const fragment = { start: f.start, end: f.start + f.text.length };
      const spans = matchers.flatMap((match) => match(f.text)).sort((a, b) => a.start - b.start);
      const matches: Span[] = [];
      for (const span of spans) {
        const last = matches.at(-1);
        if (last && last.end > f.start + span.start)
          last.end = Math.max(last.end, f.start + span.end);
        else matches.push({ start: f.start + span.start, end: f.start + span.end });
      }
      return { text: f.text, fragment, matches };
    });
    const endpoints = selected.flatMap(({ fragment, matches }) =>
      [fragment, ...matches].flatMap((s) => [s.start, s.end]),
    );
    const convert = offsets(text, include_offsets, endpoints);
    return selected.map((f) => ({
      text: f.text,
      fragment_range: convert(f.fragment),
      match_ranges: f.matches.map(convert),
    }));
  };
}
