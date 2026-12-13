import { bad, checkKeys, type Obj, type Row, type Schema } from "../common";
import { checkName, scalar } from "./schema";
import { compare } from "./values";
import { compileFuzzy, compileTextQuery, tokenize } from "./text";

type Predicate = (row: Row, incoming?: Row) => boolean;
type Test = (value: unknown) => boolean;

const inverses = new Set([
  "NotEq",
  "NotIn",
  "NotContains",
  "NotContainsAny",
  "NotGlob",
  "NotIGlob",
]);
const inequalities = new Set(["Lt", "Lte", "Gt", "Gte", "AnyLt", "AnyLte", "AnyGt", "AnyGte"]);
const textFilters = new Set(["ContainsAllTokens", "ContainsAnyToken", "ContainsTokenSequence"]);

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value : [];
}

function tokenFilter(op: string, value: unknown, field: Obj | undefined, options: unknown): Test {
  const { tokens, prefix } = compileTextQuery(value, field, options);
  if (tokens.length === 0) return () => false;
  if (op === "ContainsTokenSequence") {
    // Phrase matches cannot span two strings in an array.
    return (actual) =>
      strings(actual).some((part) => {
        const words = tokenize(part, field);
        return words.some((_, i) => tokens.every((token, j) => words[i + j] === token));
      });
  }
  const exact = new Set(prefix === undefined ? tokens : tokens.slice(0, -1));
  if (op === "ContainsAnyToken") {
    return (actual) =>
      tokenize(actual, field).some(
        (word) => exact.has(word) || (prefix !== undefined && word.startsWith(prefix)),
      );
  }
  return (actual) => {
    const words = tokenize(actual, field);
    if (prefix !== undefined && !words.some((word) => word.startsWith(prefix))) return false;
    if (!exact.size) return true;
    const present = new Set(words);
    for (const token of exact) if (!present.has(token)) return false;
    return true;
  };
}

function glob(pattern: unknown, insensitive: boolean): Test {
  if (typeof pattern !== "string" || pattern.includes("\0") || pattern.length > 4096) {
    bad("Expected a glob pattern up to 4096 characters");
  }
  const normalize = (s: string) => (insensitive ? s.toLowerCase() : s);
  // Globset treats '/' like any other character. Use a character that cannot
  // occur in PostgreSQL text to disable Bun.Glob's path separator rules.
  // Bun also interprets a leading ! as negation. Negation here is an operator.
  const raw = normalize(pattern).replace(/^!/, "\\!");
  const glob = new Bun.Glob(raw.replaceAll("/", "\0"));
  const path = raw.includes("**/") ? new Bun.Glob(raw) : undefined;
  return (actual) =>
    strings(actual).some((s) => {
      const value = normalize(s);
      return glob.match(value.replaceAll("/", "\0")) || path?.match(value);
    });
}

function equal(actual: unknown, expected: unknown) {
  if (Array.isArray(actual) && Array.isArray(expected)) {
    return actual.length === expected.length && actual.every((v, i) => v === expected[i]);
  }
  return actual === expected;
}

/** Validate literals once, including dates and UUIDs, using the write-side rules. */
function comparison(
  name: string,
  field: Schema[string] | undefined,
  op: string,
  value: unknown,
): Test {
  const array = field?.type.startsWith("[]");
  const element = array ? field?.type.slice(2) : field?.type;
  function normalize(v: unknown) {
    if (v === null) return null;
    if (element) return scalar(name, v, element);
    if (!["string", "boolean", "number"].includes(typeof v)) bad("Invalid filter operand");
    return v;
  }
  if (op === "Eq") {
    if (value !== null && field && array !== Array.isArray(value))
      bad(`Expected ${field.type} for '${name}'`);
    const expected = Array.isArray(value) ? value.map(normalize) : normalize(value);
    return (actual) => equal(actual, expected);
  }
  if (field && !array && (op.startsWith("Any") || op.startsWith("Contains"))) {
    bad(`${op} requires an array attribute`);
  }
  if (op === "In" || op === "ContainsAny") {
    if (!Array.isArray(value)) bad(`${op} requires an array operand`);
    const set = new Set(value.map(normalize));
    return (actual) =>
      Array.isArray(actual) ? actual.some((item) => set.has(item)) : op === "In" && set.has(actual);
  }
  const expected = normalize(value);
  if (op === "Contains") return (actual) => Array.isArray(actual) && actual.includes(expected);
  const any = op.startsWith("Any");
  if (array && !any) bad(`${op} requires a scalar attribute`);
  const relation = any ? op.slice(3) : op;
  const test = (v: unknown) => {
    const order = compare(v, expected);
    switch (relation) {
      case "Lt":
        return order < 0;
      case "Lte":
        return order <= 0;
      case "Gt":
        return order > 0;
      case "Gte":
        return order >= 0;
      default:
        bad("Invalid comparison");
    }
  };
  return any ? (actual) => Array.isArray(actual) && actual.some(test) : test;
}

/** Compile and validate every branch before testing the first row. Missing
 * attributes behave like explicit null, including inside negated predicates. */
export function compileFilter(
  value: unknown,
  schema: Schema,
  { allowRefNew = false } = {},
): Predicate {
  function compile(expr: unknown, depth: number): Predicate {
    if (depth > 64 || !Array.isArray(expr)) bad("Invalid or deeply nested filter");
    const [name, operator, rhs, options] = expr;
    if (expr.length === 2) {
      if (name === "Not") {
        const child = compile(operator, depth + 1);
        return (row, incoming) => !child(row, incoming);
      }
      if ((name !== "And" && name !== "Or") || !Array.isArray(operator))
        bad("Invalid boolean filter");
      const children = operator.map((child) => compile(child, depth + 1));
      return name === "And"
        ? (row, incoming) => children.every((fn) => fn(row, incoming))
        : (row, incoming) => children.some((fn) => fn(row, incoming));
    }
    if (typeof name !== "string" || typeof operator !== "string") {
      bad("Invalid filter attribute or operator");
    }
    checkName(name);
    const negate = inverses.has(operator);
    const op = negate ? operator.slice(3) : operator;
    const acceptsOptions =
      op === "Fuzzy" || op === "ContainsAllTokens" || op === "ContainsAnyToken";
    if (expr.length !== 3 && !(expr.length === 4 && acceptsOptions))
      bad(`Invalid ${operator} filter`);
    const field = schema[name];
    let test: Test;
    if (textFilters.has(op)) {
      test = tokenFilter(op, rhs, field, options);
    } else if (op === "Glob" || op === "IGlob") {
      if (
        field &&
        (!["string", "[]string"].includes(field.type) ||
          (!field.glob && field.filterable === false))
      ) {
        bad(`Glob requires a glob or filterable string attribute: '${name}'`);
      }
      test = glob(rhs, op === "IGlob");
    } else if (op === "Fuzzy") {
      if (!field?.fuzzy) bad(`Fuzzy is disabled on '${name}'`);
      const find = compileFuzzy(rhs, options);
      test = (actual) => strings(actual).some((s) => find(s) !== undefined);
    } else {
      if (!inequalities.has(op) && !["Eq", "In", "Contains", "ContainsAny"].includes(op)) {
        bad(`Unsupported filter operator '${operator}'`);
      }
      if (field?.ann || field?.filterable === false) bad(`Attribute '${name}' is not filterable`);
      if (rhs !== null && typeof rhs === "object" && !Array.isArray(rhs)) {
        checkKeys(rhs, ["$ref_new"]);
        const ref = rhs.$ref_new;
        if (!allowRefNew || typeof ref !== "string") {
          bad("$ref_new requires a write condition and an attribute name");
        }
        checkName(ref);
        return (row, incoming) => {
          const dynamic = comparison(name, field, op, incoming?.[ref] ?? null);
          return negate !== dynamic(row[name] ?? null);
        };
      }
      test = comparison(name, field, op, rhs);
    }
    return (row) => negate !== test(row[name] ?? null);
  }
  return value === undefined ? () => true : compile(value, 0);
}
