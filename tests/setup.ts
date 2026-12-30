import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
/** A throwaway Postgres and Redis on their own ports. No real key or link is ever used in tests. */
export default async function () {
  const dir = mkdtempSync(join(tmpdir(), "loop-test-"));
  const db = new EmbeddedPostgres({ databaseDir: join(dir, "pg"), port: 55441, user: "loop", password: "loop", persistent: false, onLog: () => {}, onError: () => {} });
  await db.initialise(); await db.start(); await db.createDatabase("loop");
  const redis = spawn("redis-server", ["--port", "6391", "--bind", "127.0.0.1", "--save", "", "--dir", dir], { stdio: "ignore" });
  Object.assign(process.env, { DATABASE_URL: "postgres://loop:loop@127.0.0.1:55441/loop", REDIS_URL: "redis://127.0.0.1:6391", SESSION_SECRET: "x".repeat(40), ADMIN_PASSWORD: "test-password", GEMINI_API_KEY: "", ALUMNX_MCP_URL: "" });
  await new Promise((r) => setTimeout(r, 500));
  return async () => { redis.kill(); await db.stop(); rmSync(dir, { recursive: true, force: true }); };
}
