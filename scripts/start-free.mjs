/** For hosts where a separate worker costs money: runs the API and the worker as two processes on one server.
 *  If either stops, both stop, so the host restarts them together. */
import { spawn } from "node:child_process";
const kids = ["src/api/server.ts", "src/worker/worker.ts"].map((f) => spawn(process.execPath, ["--max-old-space-size=180", "--import", "tsx", f], { stdio: "inherit" }));
let stopping = false;
const stop = (code) => { if (stopping) return; stopping = true; kids.forEach((k) => k.kill("SIGTERM")); setTimeout(() => process.exit(code), 4000); };
kids.forEach((k) => k.on("exit", () => stop(1)));
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => stop(0));
