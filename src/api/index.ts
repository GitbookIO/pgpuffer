import { ApiError, bad, type Obj } from "../common";
import type { Database } from "../db";
import { branch } from "./branch";
import { copy } from "./copy";
import { deleteNamespace } from "./delete";
import { explain } from "./explain";
import { health } from "./health";
import { list } from "./list";
import { metadata } from "./metadata";
import { multiQuery } from "./multi-query";
import { query } from "./query";
import { ready } from "./ready";
import { recall } from "./recall";
import { schema } from "./schema";
import { updateMetadata } from "./update-metadata";
import { updateSchema } from "./update-schema";
import { warm } from "./warm";
import { write } from "./write";

// Only these two probes are accessible without a bearer token.
export function publicRoute(db: Database, method: string, url: URL) {
  if (method !== "GET") return;
  if (url.pathname === "/healthz") return health(db, Object.fromEntries(url.searchParams));
  if (url.pathname === "/readyz") return ready(db, Object.fromEntries(url.searchParams));
}

export async function route(db: Database, method: string, url: URL, read: () => Promise<Obj>) {
  const path = url.pathname.replace(/\/$/, "");
  const params = Object.fromEntries(url.searchParams);
  if (Object.keys(params).length !== url.searchParams.size) bad("Duplicate query parameter");
  if (method === "GET" && path === "/v1/namespaces") return list(db, params);

  const parts = /^\/v([12])\/namespaces\/([^/]+)(?:\/(.+))?$/.exec(path);
  if (!parts) throw new ApiError(404, "Unknown endpoint");
  let name;
  try {
    name = decodeURIComponent(parts[2]);
  } catch {
    bad("Invalid namespace name");
  }
  const target = { name, params };
  switch (`${method} v${parts[1]}/${parts[3] ?? ""}`) {
    case "POST v2/": {
      const body = await read();
      const input = { ...target, body };
      if ("branch_from_namespace" in body) return branch(db, input);
      if ("copy_from_namespace" in body) return copy(db, input);
      return write(db, input);
    }
    case "DELETE v2/":
      return deleteNamespace(db, target);
    case "GET v1/schema":
      return schema(db, target);
    case "POST v1/schema":
      return updateSchema(db, { ...target, body: await read() });
    case "GET v1/metadata":
    case "GET v2/metadata":
      return metadata(db, target);
    case "PATCH v1/metadata":
      return updateMetadata(db, { ...target, body: await read() });
    case "GET v1/hint_cache_warm":
      return warm(db, target);
    case "POST v2/query": {
      const body = await read();
      return ("queries" in body ? multiQuery : query)(db, { ...target, body });
    }
    case "POST v2/explain_query":
      return explain(db, { ...target, body: await read() });
    case "POST v1/_debug/recall":
      return recall(db, { ...target, body: await read() });
    default:
      throw new ApiError(404, "Unknown endpoint");
  }
}
