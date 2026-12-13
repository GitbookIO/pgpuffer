-- Drizzle creates the pgpuffer schema for its journal before this migration.
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE TABLE "pgpuffer"."namespaces" (
  "name" text COLLATE "C" PRIMARY KEY,
  "family" uuid DEFAULT gen_random_uuid() NOT NULL,
  "schema" jsonb NOT NULL,
  "read_only" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "last_write_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
  "row_count" bigint DEFAULT 0 NOT NULL CHECK ("row_count" >= 0),
  "logical_bytes" bigint DEFAULT 0 NOT NULL CHECK ("logical_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "pgpuffer"."slots" (
  "namespace" text COLLATE "C" NOT NULL,
  "slot" smallint NOT NULL,
  "bucket" uuid DEFAULT gen_random_uuid() NOT NULL,
  CONSTRAINT "slots_namespace_slot_pk" PRIMARY KEY ("namespace", "slot"),
  CONSTRAINT "slots_namespace_namespaces_name_fk" FOREIGN KEY ("namespace")
    REFERENCES "pgpuffer"."namespaces" ("name") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX "slots_bucket" ON "pgpuffer"."slots" ("bucket");
--> statement-breakpoint
CREATE TABLE "pgpuffer"."documents" (
  "bucket" uuid NOT NULL,
  "id" jsonb GENERATED ALWAYS AS (data->'id') STORED NOT NULL,
  "data" jsonb NOT NULL,
  CONSTRAINT "documents_bucket_id_pk" PRIMARY KEY ("bucket", "id")
);
--> statement-breakpoint
CREATE TABLE "pgpuffer"."vectors" (
  "bucket" uuid NOT NULL,
  "id" jsonb NOT NULL,
  "attribute" text NOT NULL,
  "embedding" vector NOT NULL,
  CONSTRAINT "vectors_bucket_id_attribute_pk" PRIMARY KEY ("bucket", "id", "attribute"),
  CONSTRAINT "vectors_bucket_id_documents_bucket_id_fk" FOREIGN KEY ("bucket", "id")
    REFERENCES "pgpuffer"."documents" ("bucket", "id") ON DELETE CASCADE
);
