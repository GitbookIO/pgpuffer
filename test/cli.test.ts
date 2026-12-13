import { expect, test } from "bun:test";
import { start } from "../src";
import { version } from "../package.json";

function run(...args: string[]) {
  return Bun.spawnSync([process.execPath, "src/cli.ts", ...args], {
    env: { ...process.env, DATABASE_URL: "" },
  });
}

test("CLI flags work without a database", () => {
  expect(run("--version").stdout.toString().trim()).toBe(version);
  expect(run("--help").stdout.toString()).toContain("PGPUFFER_API_KEY");
  expect(run("--help").stdout.toString()).toContain("migrate");
  expect(run("migrate").stderr.toString()).toContain("DATABASE_URL");
  expect(run("unknown").exitCode).toBe(1);
  const invalid = run("--port", "-1", "--database-url", "postgres://localhost/example");
  expect(invalid.exitCode).toBe(1);
  const missing = run();
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr.toString()).toContain("DATABASE_URL");
});

test("exposing the service outside loopback requires an API key before connecting", async () => {
  await expect(start({ hostname: "0.0.0.0", databaseUrl: "" })).rejects.toThrow("PGPUFFER_API_KEY");
});
