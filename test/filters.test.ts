import { describe, expect, test } from "bun:test";
import { ApiError, type Row, type Schema } from "../src/common";
import { compileFilter } from "../src/documents/filters";
import { compileFuzzy, tokenize, tokenSpans, validateFTS } from "../src/documents/text";

const schema: Schema = {
  id: { type: "uint" },
  version: { type: "int" },
  date: { type: "datetime" },
  tags: { type: "[]string", full_text_search: true, filterable: true },
  scores: { type: "[]int" },
  title: { type: "string", filterable: false, full_text_search: true, fuzzy: true },
  tokens: { type: "[]string", full_text_search: { tokenizer: "pre_tokenized_array" } },
};

const row: Row = {
  id: 8,
  version: 2,
  date: "2026-03-01T12:45:00.000Z",
  tags: ["Red petal", "flower garden", "img/Rose.png"],
  scores: [1, 5, 9],
  title: "Summer gardens",
  tokens: ["two-words", "Case"],
};

function matches(filter: unknown, document = row) {
  return compileFilter(filter, schema)(document);
}

describe("filter predicates", () => {
  test("combines nested groups and validates even unreachable branches", () => {
    expect(matches(undefined)).toBe(true);
    expect(
      matches([
        "And",
        [
          [
            "Or",
            [
              ["version", "Gt", 3],
              ["id", "In", [7, 8]],
            ],
          ],
          ["Not", ["id", "NotEq", 8]],
        ],
      ]),
    ).toBe(true);
    expect(() =>
      compileFilter(
        [
          "Or",
          [
            ["id", "Eq", 8],
            ["id", "Misspelled", 7],
          ],
        ],
        schema,
      ),
    ).toThrow(ApiError);
  });

  test("orders null and missing attributes before all values", () => {
    for (const doc of [{ id: 3 }, { id: 4, version: null }]) {
      expect(matches(["version", "Eq", null], doc)).toBe(true);
      expect(matches(["version", "In", [null, 1]], doc)).toBe(true);
      expect(matches(["version", "NotEq", 0], doc)).toBe(true);
      expect(matches(["version", "Lt", 0], doc)).toBe(true);
      expect(matches(["version", "Lt", null], doc)).toBe(false);
      expect(matches(["version", "Gte", null], doc)).toBe(true);
      expect(matches(["version", "Gt", null], doc)).toBe(false);
    }
    expect(matches(["version", "Gt", null])).toBe(true);
  });

  test("normalizes timestamps to UTC before comparing", () => {
    expect(matches(["date", "Eq", "2026-03-01T14:45:00+02:00"])).toBe(true);
    expect(matches(["date", "Lt", "2026-03-01T14:00:00+02:00"])).toBe(false);
  });

  test("compares entire arrays or individual elements", () => {
    expect(matches(["scores", "Eq", [1, 5, 9]])).toBe(true);
    expect(matches(["scores", "Eq", [5, 1, 9]])).toBe(false);
    expect(matches(["scores", "In", [5]])).toBe(true);
    expect(matches(["scores", "Contains", 1])).toBe(true);
    expect(matches(["scores", "NotContains", 1])).toBe(false);
    expect(matches(["scores", "ContainsAny", [5, 8]])).toBe(true);
    expect(matches(["scores", "NotContainsAny", [3, 8]])).toBe(true);
    expect(matches(["scores", "AnyLt", 2])).toBe(true);
    expect(matches(["scores", "AnyGte", 10])).toBe(false);
  });

  test("compares incoming and stored attributes only in write conditions", () => {
    const filter = ["version", "Lt", { $ref_new: "version" }];
    expect(() => matches(filter)).toThrow(ApiError);
    const test = compileFilter(filter, schema, { allowRefNew: true });
    expect(test(row, { id: 8, version: 3 })).toBe(true);
    expect(test(row, { id: 8, version: 1 })).toBe(false);
    expect(test(row)).toBe(false);
  });

  test("matches glob patterns against every string including slashes", () => {
    expect(matches(["tags", "IGlob", "*.PNG"])).toBe(true);
    expect(matches(["tags", "Glob", "*.PNG"])).toBe(false);
    expect(matches(["tags", "Glob", "**/[Rr]o?e.png"])).toBe(true);
    expect(matches(["tags", "NotGlob", "**.png"])).toBe(false);
    expect(matches(["tags", "Glob", "!*.png"])).toBe(false);
    expect(matches(["tags", "Glob", "!*.png"], { id: 2, tags: ["!alert.png"] })).toBe(true);
  });

  test("rejects malformed or unsupported operations", () => {
    for (const input of [
      null,
      [],
      ["Not", []],
      ["Or", 2],
      ["id", "Eq", "8"],
      ["id", "In", 1],
      ["version", "Contains", 2],
      ["tags", "Eq", "wrong type"],
      ["title", "Glob", "*"],
      ["title", "Eq", null],
      ["title", "Regex", ".*"],
      ["title", "ContainsAllTokens", "text", { unknown: true }],
      [
        "title",
        "Fuzzy",
        "misspelling",
        { max_edit_distance: [{ distance: 1, min_query_chars: 5 }] },
      ],
      ["tokens", "ContainsAllTokens", "Case"],
    ]) {
      expect(() => compileFilter(input, schema)).toThrow(ApiError);
    }
  });
});

describe("text matching", () => {
  test("uses adjacent tokens for phrases and independent tokens for conjunctions", () => {
    expect(matches(["tags", "ContainsTokenSequence", "red PETAL"])).toBe(true);
    expect(matches(["tags", "ContainsTokenSequence", "petal flower"])).toBe(false);
    expect(matches(["tags", "ContainsAllTokens", "flower red"])).toBe(true);
    expect(matches(["title", "ContainsAnyToken", "rose gard", { last_as_prefix: true }])).toBe(
      true,
    );
    expect(matches(["title", "ContainsAllTokens", "sum gar", { last_as_prefix: true }])).toBe(
      false,
    );
    expect(matches(["tokens", "ContainsAllTokens", ["two-words", "Case"]])).toBe(true);
    expect(matches(["tokens", "ContainsAllTokens", ["case"]])).toBe(false);
  });

  test("preserves offsets when normalizing English text", () => {
    const field = {
      full_text_search: { remove_stopwords: true, stemming: true, ascii_folding: true },
    };
    expect(tokenSpans("The foxes run", field)).toEqual([
      { token: "fox", start: 4, end: 9 },
      { token: "run", start: 10, end: 13 },
    ]);
    expect(tokenize("Café 😎", field)).toEqual(["cafe", "😎"]);
    expect(
      tokenize("ÉÉÉ Hi!", { full_text_search: { tokenizer: "whitespace", max_token_length: 5 } }),
    ).toEqual(["hi!"]);
  });

  test("validates the full-text schema", () => {
    expect(() => validateFTS({ tokenizer: "pre_tokenized_array" }, "string")).toThrow(ApiError);
    expect(() => validateFTS({ max_token_length: 255 }, "string")).toThrow(ApiError);
    expect(() => validateFTS({ b: 1.1 }, "string")).toThrow(ApiError);
    expect(() => validateFTS({ remove_stopwords: true }, "string")).not.toThrow();
  });

  test("selects fuzzy substring thresholds by code point length", () => {
    const options = {
      case_sensitive: false,
      max_edit_distance: [
        { min_query_chars: 3, distance: 0 },
        { min_query_chars: 6, distance: 1 },
        { min_query_chars: 9, distance: 2 },
      ],
    };
    expect(matches(["title", "Fuzzy", "su", options])).toBe(false);
    expect(matches(["title", "Fuzzy", "gar", options])).toBe(true);
    expect(matches(["title", "Fuzzy", "sumer", options])).toBe(false);
    expect(matches(["title", "Fuzzy", "gardns", options])).toBe(true);
    expect(matches(["title", "Fuzzy", "SUMXER GARZENS", options])).toBe(true);
    expect(compileFuzzy("pencil", options).spans("a pensil!")).toEqual([{ start: 2, end: 8 }]);
    expect(compileFuzzy("su", options).spans("summer")).toEqual([]);
    expect(compileFuzzy("cod", options).spans("codcod")).toEqual([
      { start: 0, end: 3 },
      { start: 3, end: 6 },
    ]);
  });
});
