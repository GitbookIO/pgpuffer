import { timingSafeEqual } from "node:crypto";
import { publicRoute, route } from "./api";
import { ApiError, bad, object } from "./common";
import { connect } from "./db";
import { checkDatabase } from "./db/migrate";
export { migrate } from "./db/migrate";

export interface Options {
  databaseUrl: string;
  hostname?: string;
  /** Pass 0 for an ephemeral port in tests. */
  port?: number;
  /** Required when listening outside loopback. */
  apiKey?: string;
}

const maxBody = 64 * 1024 * 1024;

async function json(req: Request) {
  const encoding = req.headers.get("content-encoding")?.toLowerCase();
  if (encoding && encoding !== "identity" && encoding !== "gzip")
    throw new ApiError(415, "Only identity and gzip encodings are supported");
  if (!req.body) bad("Expected a JSON body");
  try {
    const stream =
      encoding === "gzip" ? req.body.pipeThrough(new DecompressionStream("gzip")) : req.body;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let text = "";
    for await (const chunk of stream) {
      size += chunk.byteLength;
      if (size > maxBody) throw new ApiError(413, "Request exceeds 64 MiB");
      text += decoder.decode(chunk, { stream: true });
    }
    return object(JSON.parse(text + decoder.decode()), "Request body");
  } catch (error) {
    if (error instanceof ApiError) throw error;
    bad("Invalid JSON or compressed request body");
  }
}

function failure(error: unknown) {
  if (error instanceof ApiError)
    return Response.json({ status: "error", error: error.message }, { status: error.status });
  // Keep SQL, document contents and connection credentials out of HTTP errors and logs.
  const code = error instanceof Error && "code" in error ? error.code : "INTERNAL";
  console.error("pgpuffer request failed", code);
  return Response.json({ status: "error", error: "Internal server error" }, { status: 500 });
}

export async function start(options: Options) {
  const { databaseUrl, hostname = "127.0.0.1", port = 8080, apiKey } = options;
  if (!["127.0.0.1", "::1", "localhost"].includes(hostname) && !apiKey?.trim())
    throw new Error("Set PGPUFFER_API_KEY before listening outside loopback");
  const expected = apiKey && Buffer.from(`Bearer ${apiKey}`);
  const { db, close } = connect(databaseUrl);
  try {
    await checkDatabase(db);
    const server = Bun.serve({
      hostname,
      port,
      development: false,
      maxRequestBodySize: maxBody,
      idleTimeout: 120,
      async fetch(req) {
        const url = new URL(req.url);
        try {
          const probe = publicRoute(db, req.method, url);
          if (probe) return await probe;
          if (expected) {
            const provided = Buffer.from(req.headers.get("authorization") ?? "");
            if (provided.length !== expected.length || !timingSafeEqual(expected, provided))
              throw new ApiError(401, "Invalid or missing bearer token");
          }
          const result = await route(db, req.method, url, () => json(req));
          return Response.json(result);
        } catch (error) {
          return failure(error);
        }
      },
      error: failure,
    });
    return {
      url: server.url,
      async stop() {
        await server.stop();
        await close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
