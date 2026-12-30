/** Local run: private Postgres and Redis for this app only, then the API and worker as separate processes. */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import EmbeddedPostgres from "embedded-postgres";

if (!existsSync(".env")) { console.error("Copy .env.example to .env first."); process.exit(1); }
mkdirSync(".local", { recursive: true });
const fresh = !existsSync(".local/pg/PG_VERSION");
const db = new EmbeddedPostgres({ databaseDir: ".local/pg", port: 55440, user: "loop", password: "loop", persistent: true, onLog: () => {}, onError: () => {} });
if (fresh) await db.initialise();
await db.start();
if (fresh) await db.createDatabase("loop");
const kids: ChildProcess[] = [spawn("redis-server", ["--port", "6390", "--bind", "127.0.0.1", "--save", "", "--appendonly", "yes", "--dir", ".local"], { stdio: "ignore" })];
await new Promise((r) => setTimeout(r, 600));
for (const f of ["src/api/server.ts", "src/worker/worker.ts"]) kids.push(spawn(process.execPath, ["--import", "tsx", f], { stdio: "inherit" }));
process.on("exit", () => kids.forEach((k) => k.kill())); // embedded-postgres may exit first
let stopping = false;
const stop = async () => { if (stopping) return; stopping = true; kids.slice(1).forEach((k) => k.kill("SIGTERM")); setTimeout(async () => { kids[0].kill("SIGTERM"); await db.stop(); process.exit(0); }, 1200); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
