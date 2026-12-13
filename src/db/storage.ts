import { and, eq, exists, inArray, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ApiError, bad, type Row, type Schema, vectorInfo } from "../common";
import type { Database } from "./index";
import { documents, namespaces, slots, vectors, type Namespace } from "./schema";

export type { Namespace } from "./schema";

export async function findNamespace(db: Database, name: string): Promise<Namespace | undefined> {
  const [ns] = await db.select().from(namespaces).where(eq(namespaces.name, name));
  return ns;
}

export async function getNamespace(db: Database, name: string): Promise<Namespace> {
  const ns = await findNamespace(db, name);
  if (!ns) throw new ApiError(404, `Namespace '${name}' does not exist`);
  return ns;
}

// Lock names even before their first write. Sort the actual lock keys to avoid
// deadlocks on cross-branch requests, including when names hash to the same key.
export async function lockNames(tx: Database, names: string[]) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(190729, key) FROM (
    SELECT DISTINCT hashtext(value) AS key FROM jsonb_array_elements_text(${JSON.stringify(names)}::jsonb)
    ORDER BY key
  ) locks`);
}

// Siblings must agree who owns the final reference to a bucket. Writers hold
// this lock while changing slots. Readers use their MVCC snapshot throughout.
async function lockFamily(tx: Database, ns: Namespace) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(190730, hashtext(${ns.family}))`);
}

// The low byte of FNV-1a is part of the on-disk format. Each namespace has at
// most 256 links, so one branch operation never needs to scan its documents.
function slot(id: Row["id"]) {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(String(id))) hash = Math.imul(hash ^ byte, 0x01000193);
  return hash & 255;
}

function namespaceSlots(tx: Database, name: string, affected?: number[]) {
  const sibling = alias(slots, "sibling");
  const shared = exists(
    tx
      .select({ bucket: sibling.bucket })
      .from(sibling)
      .where(and(eq(sibling.bucket, slots.bucket), ne(sibling.namespace, slots.namespace))),
  );
  return tx
    .select({ slot: slots.slot, bucket: slots.bucket, shared: shared.mapWith(Boolean) })
    .from(slots)
    .where(and(eq(slots.namespace, name), affected && inArray(slots.slot, affected)));
}

export async function dropNamespace(tx: Database, ns: Namespace) {
  await lockFamily(tx, ns);
  const links = await namespaceSlots(tx, ns.name);
  const owned = links.filter((link) => !link.shared).map((link) => link.bucket);
  // Foreign keys cascade from documents to vectors and from namespaces to slots.
  if (owned.length) await tx.delete(documents).where(inArray(documents.bucket, owned));
  await tx.delete(namespaces).where(eq(namespaces.name, ns.name));
}

type Copy = { source: string; target: string };

// Copy directly between buckets in PostgreSQL for both full copies and
// copy-on-write. Insert documents first to satisfy the vector foreign key.
async function copyBuckets(tx: Database, copies: Copy[]) {
  if (!copies.length) return;
  const pairs = sql`jsonb_to_recordset(${JSON.stringify(copies)}::jsonb) pair(source uuid, target uuid)`;
  await tx.execute(sql`INSERT INTO ${documents}(bucket, data)
    SELECT pair.target, d.data FROM ${pairs} JOIN ${documents} d ON d.bucket = pair.source`);
  await tx.execute(sql`INSERT INTO ${vectors}(bucket, id, attribute, embedding)
    SELECT pair.target, v.id, v.attribute, v.embedding FROM ${pairs} JOIN ${vectors} v ON v.bucket = pair.source`);
}

export async function cloneNamespace(
  tx: Database,
  source: Namespace,
  name: string,
  branch: boolean,
) {
  if (source.name === name) bad("The source and destination must be different");
  const destination = await findNamespace(tx, name);
  if (destination) {
    if (destination.row_count || destination.read_only)
      bad("Destination must be empty and writable");
    await dropNamespace(tx, destination);
  }
  const { family, schema, read_only, row_count, logical_bytes } = source;
  await tx.insert(namespaces).values({
    name,
    family: branch ? family : undefined,
    schema,
    read_only,
    row_count,
    logical_bytes,
  });
  const links = await tx.select().from(slots).where(eq(slots.namespace, source.name));
  if (!links.length) return;
  const targets = links.map((link) => ({
    namespace: name,
    slot: link.slot,
    bucket: branch ? link.bucket : crypto.randomUUID(),
  }));
  await tx.insert(slots).values(targets);
  if (!branch) {
    await copyBuckets(
      tx,
      links.map((link, i) => ({ source: link.bucket, target: targets[i].bucket })),
    );
  }
}

async function writableBuckets(tx: Database, name: string, changed: Set<Row["id"]>) {
  const affected = [...new Set([...changed].map(slot))];
  const links = await namespaceSlots(tx, name, affected);
  const current = new Map(links.map((link) => [link.slot, link]));
  const buckets = new Map<number, string>();
  const copies: Copy[] = [];
  const updates: (typeof slots.$inferInsert)[] = [];
  for (const slot of affected) {
    const link = current.get(slot);
    if (link && !link.shared) {
      buckets.set(slot, link.bucket);
      continue;
    }
    const bucket = crypto.randomUUID();
    buckets.set(slot, bucket);
    updates.push({ namespace: name, slot, bucket });
    if (link) copies.push({ source: link.bucket, target: bucket });
  }
  if (updates.length) {
    await tx
      .insert(slots)
      .values(updates)
      .onConflictDoUpdate({
        target: [slots.namespace, slots.slot],
        set: { bucket: sql`excluded.bucket` },
      });
    await copyBuckets(tx, copies);
  }
  return (id: Row["id"]) => buckets.get(slot(id))!;
}

// Filters and conditions only see document attributes. A patch leaves the
// native vector rows untouched, even when it matches the whole namespace.
const documentBytes = sql<number>`octet_length(${documents.data}::text)`;

export async function loadForWrite(db: Database, name: string, ids: Row["id"][] | null) {
  if (ids && !ids.length) return [];
  const keys = ids?.map((id) => ({ id, slot: slot(id) }));
  return db
    .select({ data: documents.data, bytes: documentBytes })
    .from(slots)
    .innerJoin(documents, eq(slots.bucket, documents.bucket))
    .where(
      and(
        eq(slots.namespace, name),
        keys &&
          sql`(${slots.slot}, ${documents.id}) IN (
      SELECT slot, id FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) k(slot smallint, id jsonb)
    )`,
      ),
    );
}

type Changes = { upserts: Row[]; deletes: Row["id"][]; schema: Schema };

async function writeRows(
  tx: Database,
  { upserts, deletes, schema }: Changes,
  bucketFor: (id: Row["id"]) => string,
) {
  if (deletes.length) {
    const keys = deletes.map((id) => ({ id, bucket: bucketFor(id) }));
    await tx.delete(documents).where(sql`(${documents.bucket}, ${documents.id}) IN (
      SELECT bucket, id FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) k(bucket uuid, id jsonb)
    )`);
  }
  const attributes = Object.keys(schema).filter((name) => vectorInfo(schema[name]));
  let bytes = 0;
  for (let i = 0; i < upserts.length;) {
    // One patch_by_filter can expand into many copies of a large attribute.
    const batch: (typeof documents.$inferInsert)[] = [];
    const embeddings: (typeof vectors.$inferInsert)[] = [];
    let size = 0;
    while (i < upserts.length && batch.length < 500 && size < 8 * 1024 * 1024) {
      const row = upserts[i++];
      size += Buffer.byteLength(JSON.stringify(row));
      const bucket = bucketFor(row.id);
      const data = { ...row };
      for (const attribute of attributes) {
        if (!(attribute in data)) continue; // Only full upserts carry vectors.
        embeddings.push({ bucket, id: row.id, attribute, embedding: data[attribute] as number[] });
        delete data[attribute];
      }
      batch.push({ bucket, data });
    }
    const saved = await tx
      .insert(documents)
      .values(batch)
      .onConflictDoUpdate({
        target: [documents.bucket, documents.id],
        set: { data: sql`excluded.data` },
      })
      .returning({ bytes: documentBytes });
    for (const row of saved) bytes += row.bytes;
    if (embeddings.length) {
      await tx
        .insert(vectors)
        .values(embeddings)
        .onConflictDoUpdate({
          target: [vectors.bucket, vectors.id, vectors.attribute],
          set: { embedding: sql`excluded.embedding` },
          setWhere: sql`${vectors.embedding} IS DISTINCT FROM excluded.embedding`,
        });
    }
  }
  return bytes;
}

export async function persist(
  tx: Database,
  name: string,
  ns: Namespace | undefined,
  previous: { data: Row; bytes: number }[],
  change: Changes,
) {
  const { upserts, deletes, schema } = change;
  if (ns) await lockFamily(tx, ns);
  else await tx.insert(namespaces).values({ name, schema });
  const changed = new Set([...deletes, ...upserts.map((row) => row.id)]);
  let bytes = 0;
  let count = upserts.length;
  for (const row of previous) {
    if (!changed.has(row.data.id)) continue;
    bytes -= row.bytes;
    count--;
  }
  if (changed.size) {
    const bucketFor = await writableBuckets(tx, name, changed);
    bytes += await writeRows(tx, change, bucketFor);
  }
  // Vector dimensions are immutable and dense. Every added or removed row
  // accounts for the same number of float32 components.
  for (const field of Object.values(schema)) {
    const vector = vectorInfo(field);
    if (vector) bytes += count * vector.dimensions * 4;
  }
  await tx
    .update(namespaces)
    .set({
      schema,
      row_count: sql`${namespaces.row_count} + ${count}`,
      logical_bytes: sql`${namespaces.logical_bytes} + ${bytes}`,
      updated_at: sql`clock_timestamp()`,
      last_write_at: changed.size ? sql`clock_timestamp()` : undefined,
    })
    .where(eq(namespaces.name, name));
}
