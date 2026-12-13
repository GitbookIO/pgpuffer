#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { version } from "../package.json";
import { migrate, start } from "./index";

const help = `pgpuffer ${version}

Usage: pgpuffer [serve | migrate] [options]

  serve               Start the HTTP service (default)
  migrate             Apply pending PostgreSQL migrations and exit

  --database-url URL  PostgreSQL connection URL (DATABASE_URL)
  --host HOST         Bind address (PGPUFFER_HOST, default 127.0.0.1)
  --port PORT         HTTP port (PORT, default 8080)
  -h, --help          Display this message
  -v, --version       Print the version

Set PGPUFFER_API_KEY to require a bearer token. A key is required outside loopback.`;

async function main() {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      "database-url": { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.help) return console.log(help);
  if (values.version) return console.log(version);

  const [command = "serve"] = positionals;
  if (positionals.length > 1 || !["serve", "migrate"].includes(command))
    throw new Error("Expected serve or migrate (see --help)");
  const databaseUrl = values["database-url"] ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("Set DATABASE_URL or pass --database-url (see --help)");
  if (command === "migrate") {
    await migrate(databaseUrl);
    console.log("pgpuffer database migrations are up to date");
    return;
  }
  const port = Number(values.port ?? process.env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port");
  const app = await start({
    databaseUrl,
    port,
    hostname: values.host ?? process.env.PGPUFFER_HOST,
    apiKey: process.env.PGPUFFER_API_KEY,
  });
  console.log(`pgpuffer ${version} listening at ${app.url}`);
  async function stop() {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    await app.stop();
  }
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((error) => {
  // Drizzle wraps database failures with the SQL statement. Show the actionable
  // driver error instead of printing the migration text or bound parameters.
  while (error instanceof Error && error.cause instanceof Error) error = error.cause;
  console.error("pgpuffer:", error instanceof Error ? error.message : "Startup failed");
  process.exitCode = 1;
});
