import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { Row, Schema } from "../common";

export const pgpuffer = pgSchema("pgpuffer");
const time = () =>
  timestamp({ withTimezone: true })
    .notNull()
    .default(sql`clock_timestamp()`);
const count = () => bigint({ mode: "number" }).notNull().default(0);

export const namespaces = pgpuffer.table(
  "namespaces",
  {
    name: text().primaryKey(),
    family: uuid().notNull().defaultRandom(),
    schema: jsonb().$type<Schema>().notNull(),
    read_only: boolean().notNull().default(false),
    created_at: time(),
    updated_at: time(),
    last_write_at: time(),
    row_count: count(),
    logical_bytes: count(),
  },
  (table) => [
    check("namespaces_row_count_check", sql`${table.row_count} >= 0`),
    check("namespaces_logical_bytes_check", sql`${table.logical_bytes} >= 0`),
  ],
);

export type Namespace = typeof namespaces.$inferSelect;

// Branches share buckets until the first write to a particular slot.
export const slots = pgpuffer.table(
  "slots",
  {
    namespace: text()
      .notNull()
      .references(() => namespaces.name, { onDelete: "cascade" }),
    slot: smallint().notNull(),
    bucket: uuid().notNull().defaultRandom(),
  },
  (table) => [
    primaryKey({ columns: [table.namespace, table.slot] }),
    index("slots_bucket").on(table.bucket),
  ],
);

export const documents = pgpuffer.table(
  "documents",
  {
    bucket: uuid().notNull(),
    id: jsonb()
      .$type<Row["id"]>()
      .notNull()
      .generatedAlwaysAs(sql`data->'id'`),
    data: jsonb().$type<Row>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.bucket, table.id] })],
);

// A single native vector column supports dimensions that vary by namespace and
// field. Drizzle's fixed-dimension vector(n) builder cannot describe that type.
const embedding = customType<{ data: number[]; driverData: string }>({
  dataType: () => "vector",
  toDriver: (values) => JSON.stringify(values),
  fromDriver: (value) => (JSON.parse(value) as number[]).map(Math.fround),
});

export const vectors = pgpuffer.table(
  "vectors",
  {
    bucket: uuid().notNull(),
    id: jsonb().$type<Row["id"]>().notNull(),
    attribute: text().notNull(),
    embedding: embedding().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.bucket, table.id, table.attribute] }),
    foreignKey({
      columns: [table.bucket, table.id],
      foreignColumns: [documents.bucket, documents.id],
    }).onDelete("cascade"),
  ],
);
