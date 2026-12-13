import { bad, checkKeys, type Obj, object, type Row, type Schema } from "../common";
import { compileFilter } from "./filters";
import { checkName, documentID, writeSchema } from "./schema";

type ID = Row["id"];

const operations = [
  "schema",
  "upsert_rows",
  "upsert_columns",
  "patch_rows",
  "patch_columns",
  "deletes",
  "delete_by_filter",
  "patch_by_filter",
];
const flags = [
  "delete_by_filter_allow_partial",
  "patch_by_filter_allow_partial",
  "return_affected_ids",
  "disable_backpressure",
];

function readRows(body: Obj, op: "upsert" | "patch"): Row[] {
  const rows = body[`${op}_rows`];
  const columns = body[`${op}_columns`];
  if (rows !== undefined) {
    if (columns !== undefined) bad(`Specify only one of ${op}_rows and ${op}_columns`);
    if (!Array.isArray(rows)) bad(`${op}_rows must be an array`);
    return rows.map((value) => {
      const row = object(value, `${op} row`);
      documentID(row.id);
      return row as Row;
    });
  }
  if (columns === undefined) return [];
  const data = object(columns, `${op}_columns`);
  if (!Array.isArray(data.id)) bad(`${op}_columns requires an id array`);
  const result = data.id.map((id): Row => ({ id: documentID(id) }));
  for (const [name, values] of Object.entries(data)) {
    checkName(name);
    if (!Array.isArray(values) || values.length !== result.length) {
      bad(`Column '${name}' must be an array with the same length as id`);
    }
    if (name !== "id") {
      for (let i = 0; i < result.length; i++) result[i][name] = values[i];
    }
  }
  return result;
}

function readFilterPatch(value: unknown) {
  if (value === undefined) return;
  const operation = object(value, "patch_by_filter");
  checkKeys(operation, ["filters", "patch"]);
  if (operation.filters == null) bad("patch_by_filter requires filters");
  const patch = object(operation.patch, "patch_by_filter.patch");
  if ("id" in patch) bad("Cannot patch the id attribute");
  return { filters: operation.filters, patch };
}

/** Separate ID discovery from validation against the current namespace snapshot. */
export function prepareWrite(body: Obj) {
  checkKeys(body, [
    ...operations,
    ...flags,
    "distance_metric",
    "upsert_condition",
    "patch_condition",
    "delete_condition",
  ]);
  if (!operations.some((key) => body[key] !== undefined)) bad("Missing write operation");
  for (const key of flags) {
    if (body[key] !== undefined && typeof body[key] !== "boolean") bad(`${key} must be a boolean`);
  }
  if (body.delete_by_filter === null) bad("delete_by_filter requires a filter");
  if (body.deletes !== undefined && !Array.isArray(body.deletes)) bad("deletes must be an array");

  const inserts = readRows(body, "upsert");
  const patches = readRows(body, "patch");
  const deletes = (body.deletes ?? []).map(documentID);
  const byFilter = readFilterPatch(body.patch_by_filter);
  const scan = byFilter !== undefined || body.delete_by_filter !== undefined;
  const ids = [...inserts.map((row) => row.id), ...patches.map((row) => row.id), ...deletes];
  if (new Set(ids).size !== ids.length) bad("The same document ID appears multiple times");

  function apply(rows: Row[], previous: Schema) {
    const records: Obj[] = [...inserts, ...patches];
    if (byFilter) records.push(byFilter.patch);
    const { schema, validate } = writeSchema(previous, body, records);
    const condition = (value: unknown) => compileFilter(value, schema, { allowRefNew: true });
    const canUpsert = condition(body.upsert_condition);
    const canPatch = condition(body.patch_condition);
    const canDelete = condition(body.delete_condition);

    // Per-operation counts may overlap, but storage receives only the final state for each ID.
    const current = new Map(rows.map((row) => [row.id, row]));
    const changed = new Map<ID, Row>();
    const removed = new Set<ID>();
    const upserted = new Set<ID>();
    const patched = new Set<ID>();
    const deleted = new Set<ID>();
    let remaining = false;
    function save(row: Row, affected: Set<ID>) {
      affected.add(row.id);
      current.set(row.id, row);
      changed.set(row.id, row);
      removed.delete(row.id);
    }
    function remove(id: ID) {
      deleted.add(id);
      current.delete(id);
      changed.delete(id);
      removed.add(id);
    }

    // Filter deletions precede filter patches, then explicit ID writes see their results.
    function applyFilter(
      op: "delete" | "patch",
      filter: unknown,
      limit: number,
      mutate: (row: Row) => void,
    ) {
      const matches = compileFilter(filter, schema);
      let count = 0;
      for (const row of current.values()) {
        if (!matches(row)) continue;
        if (count === limit) {
          if (!body[`${op}_by_filter_allow_partial`])
            bad(`${op}_by_filter exceeds ${limit} matching rows`);
          remaining = true;
          break;
        }
        mutate(row);
        count++;
      }
    }
    if (body.delete_by_filter !== undefined) {
      applyFilter("delete", body.delete_by_filter, 5_000_000, (row) => remove(row.id));
    }
    if (byFilter) {
      const patch = validate(byFilter.patch, true);
      applyFilter("patch", byFilter.filters, 50_000, (row) => save({ ...row, ...patch }, patched));
    }
    for (const input of inserts) {
      const row = validate(input, false) as Row;
      const old = current.get(row.id);
      if (!old || canUpsert(old, row)) save(row, upserted);
    }
    for (const input of patches) {
      const patch = validate(input, true) as Row;
      const old = current.get(patch.id);
      if (old && canPatch(old, patch)) save({ ...old, ...patch }, patched);
    }
    for (const id of deletes) {
      validate({ id }, true);
      const old = current.get(id);
      if (old && canDelete(old)) remove(id);
    }

    const total = upserted.size + patched.size + deleted.size;
    const response: Obj = { status: "OK", message: `${total} rows affected`, rows_affected: total };
    if (body.upsert_rows || body.upsert_columns) response.rows_upserted = upserted.size;
    if (body.patch_rows || body.patch_columns || byFilter) response.rows_patched = patched.size;
    if (body.deletes || body.delete_by_filter) response.rows_deleted = deleted.size;
    if (scan) response.rows_remaining = remaining;
    if (body.return_affected_ids) {
      if (upserted.size) response.upserted_ids = [...upserted];
      if (patched.size) response.patched_ids = [...patched];
      if (deleted.size) response.deleted_ids = [...deleted];
    }
    return { schema, response, upserts: [...changed.values()], deletes: [...removed] };
  }
  return { ids: scan ? null : ids, apply };
}
