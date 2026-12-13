import {
  bad,
  checkKeys,
  decodeVector,
  object,
  type Obj,
  type Row,
  type Schema,
  vectorInfo,
} from "../common";
import { validateFTS } from "./text";

const scalarType = /^(?:\[\])?(?:string|int|uint|float|bool|datetime|uuid)$|^bytes$/;
const denseType = /^\[([1-9]\d*)\](?:f32|f16|i8)$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const datetime = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

// PostgreSQL text and jsonb cannot represent NULs or unpaired UTF-16 surrogates.
function validText(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0") && value.isWellFormed();
}

export function documentID(value: unknown): Row["id"] {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (validText(value) && Buffer.byteLength(value) <= 64) return value;
  bad("id must be an unsigned safe integer or a string of at most 64 bytes");
}

export function checkName(name: string) {
  if (
    !name ||
    name.startsWith("$") ||
    !validText(name) ||
    Buffer.byteLength(name) > 128 ||
    Object.hasOwn(Object.prototype, name)
  ) {
    bad(`Invalid attribute name '${name}'`);
  }
}

function inferScalar(value: unknown, name: string) {
  switch (typeof value) {
    case "string":
      return "string";
    case "boolean":
      return "bool";
    case "number":
      return Number.isInteger(value) ? "int" : "float";
    default:
      bad(`Cannot infer the type of '${name}'`);
  }
}

function inferType(name: string, value: unknown) {
  if (name === "id") return typeof value === "number" ? "uint" : "string";
  if (name === "vector") return `[${decodeVector(value).length}]f32`;
  if (!Array.isArray(value)) return inferScalar(value, name);
  if (!value.length) return undefined;
  const type = inferScalar(value[0], name);
  if (type === "int" && value.some((v) => !Number.isInteger(v))) return "[]float";
  return `[]${type}`;
}

function attribute(
  name: string,
  spec: unknown,
  previous: Schema[string] | undefined,
  metric: unknown,
): Schema[string] {
  const options = typeof spec === "string" ? { type: spec } : object(spec, `schema.${name}`);
  checkKeys(options, ["type", "ann", "filterable", "full_text_search", "glob", "regex", "fuzzy"]);
  const type = options.type === undefined ? previous?.type : options.type;
  if (typeof type !== "string") bad(`Missing type for '${name}'`);
  if (previous && previous.type !== type)
    bad(`Cannot change the type of '${name}' from ${previous.type} to ${type}`);
  if (name === "id" && !["string", "uint", "uuid"].includes(type))
    bad("id must have type string, uint or uuid");
  const field: Schema[string] = { ...previous, ...options, type };
  for (const key of ["filterable", "glob", "regex", "fuzzy"]) {
    if (options[key] !== undefined && typeof options[key] !== "boolean")
      bad(`${name}.${key} must be a boolean`);
  }
  if (field.regex) bad("Regex indexes are unsupported");
  if (field.full_text_search !== undefined) validateFTS(field.full_text_search, type);
  if ((field.glob || field.fuzzy) && type !== "string" && type !== "[]string") {
    bad(`Glob and fuzzy indexes require string attributes: '${name}'`);
  }

  const vector = denseType.exec(type);
  if (vector) {
    if (Number(vector[1]) > 10752) bad("Vector dimensions cannot exceed 10752");
    if (field.filterable || field.ann === false)
      bad(`Invalid indexing options for vector '${name}'`);
    const ann = field.ann === undefined || field.ann === true ? {} : object(field.ann, "ann");
    checkKeys(ann, ["distance_metric"]);
    const distance = ann.distance_metric ?? metric;
    if (distance !== "cosine_distance" && distance !== "euclidean_squared") {
      bad(`Vector '${name}' requires distance_metric cosine_distance or euclidean_squared`);
    }
    return { type, ann: { distance_metric: distance } };
  }
  if (!scalarType.test(type) || name === "vector") bad(`Unsupported type '${type}' for '${name}'`);
  if (field.ann !== undefined && field.ann !== false) bad("ann requires a vector attribute");
  if (type === "bytes" && field.filterable) bad("bytes attributes cannot be filterable");
  field.filterable ??= !(field.full_text_search || field.glob || field.fuzzy || type === "bytes");
  return field;
}

export function scalar(name: string, value: unknown, type: string): unknown {
  switch (type) {
    case "bool":
      if (typeof value === "boolean") return value;
      break;
    case "int":
    case "uint":
      if (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        (type === "int" || value >= 0)
      )
        return value;
      break;
    case "float":
      if (Number.isFinite(value)) return value;
      break;
    case "string":
      if (validText(value)) return value;
      break;
    case "bytes":
      if (typeof value === "string" && Buffer.from(value, "base64").toString("base64") === value)
        return value;
      break;
    case "uuid":
      if (typeof value === "string" && uuid.test(value.toLowerCase())) {
        if (name === "id" && value !== value.toLowerCase()) bad("UUID IDs must be lowercase");
        return value.toLowerCase();
      }
      break;
    case "datetime": {
      if (typeof value !== "string") break;
      const match = datetime.exec(value);
      if (!match) break;
      // Times with no explicit zone must round-trip independently of the server's TZ.
      const instant = Date.parse(value.length === 10 || match[1] ? value : value + "Z");
      if (
        Number.isFinite(instant) &&
        new Date(value.slice(0, 10)).toISOString().slice(0, 10) === value.slice(0, 10)
      ) {
        return new Date(instant).toISOString();
      }
      break;
    }
  }
  bad(`Invalid ${type} value for '${name}'`);
}

function normalize(name: string, value: unknown, field: Schema[string]): unknown {
  const vector = vectorInfo(field);
  if (vector) {
    const values = decodeVector(value);
    if (values.length !== vector.dimensions)
      bad(`Expected ${vector.dimensions} dimensions for '${name}'`);
    if (field.type.endsWith("f16")) {
      const rounded = values.map(Math.f16round);
      if (!rounded.every(Number.isFinite)) bad(`Invalid f16 vector '${name}'`);
      return rounded;
    }
    if (
      field.type.endsWith("i8") &&
      values.some((v) => !Number.isInteger(v) || v < -128 || v > 127)
    ) {
      bad(`Invalid i8 vector '${name}'`);
    }
    return values;
  }
  if (!field.type.startsWith("[]")) return scalar(name, value, field.type);
  if (!Array.isArray(value)) bad(`Expected an array for '${name}'`);
  return value.map((v) => scalar(name, v, field.type.slice(2)));
}

/** Build the prospective schema separately so a rejected batch cannot alter the current one. */
export function writeSchema(previous: Schema, body: Obj, records: Obj[]) {
  const schema = { ...previous };
  let metric: unknown = body.distance_metric;
  if (metric !== undefined && metric !== "cosine_distance" && metric !== "euclidean_squared") {
    bad("Unknown distance_metric");
  }
  function setField(name: string, spec: unknown) {
    const field = attribute(name, spec, previous[name], metric);
    const vector = vectorInfo(field);
    if (vector) {
      if (previous.id && !previous[name])
        bad("Cannot add vector attributes to an existing namespace");
      if (metric !== undefined && metric !== vector.metric)
        bad("Vector distance metrics must match");
      metric = vector.metric;
    }
    schema[name] = field;
  }
  for (const field of Object.values(previous)) {
    const vector = vectorInfo(field);
    if (!vector) continue;
    if (metric !== undefined && metric !== vector.metric) bad("Cannot change distance_metric");
    metric = vector.metric;
  }
  if (body.schema !== undefined) {
    for (const [name, spec] of Object.entries(object(body.schema, "schema"))) {
      checkName(name);
      setField(name, spec);
    }
  }
  // Infer from the first non-null, non-empty value across the entire batch.
  const emptyArrays = new Set<string>();
  for (const row of records) {
    for (const [name, value] of Object.entries(row)) {
      checkName(name);
      if (schema[name] || value === null) continue;
      const type = inferType(name, value);
      if (type) setField(name, type);
      else emptyArrays.add(name);
    }
  }
  for (const name of emptyArrays) {
    if (!schema[name]) setField(name, "[]string");
  }
  if (Object.keys(schema).length > 1024) bad("Too many attributes");
  const vectors = Object.keys(schema).filter((name) => vectorInfo(schema[name]));
  if (vectors.length > 8) bad("A namespace cannot contain more than eight vector columns");

  function validate(record: Obj, patch: boolean): Obj {
    for (const key of vectors) {
      if (patch && key in record) bad(`Cannot patch vector '${key}'`);
      if (!patch && record[key] == null) bad(`Missing vector '${key}'`);
    }
    const result: Obj = {};
    for (const [key, value] of Object.entries(record)) {
      if (key === "vector" && value === null) bad("Missing vector");
      if (value !== null && !schema[key]) bad(`Missing schema for '${key}'`);
      result[key] = value === null ? null : normalize(key, value, schema[key]);
    }
    return result;
  }
  return { schema, validate };
}
