export async function api<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  const form = body instanceof FormData;
  let r: Response;
  try { r = await fetch(path, { method, headers: body && !form ? { "Content-Type": "application/json" } : {}, body: form ? body : body ? JSON.stringify(body) : undefined }); }
  catch { throw new Error("No connection. Check your internet and try again."); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error ?? "Something went wrong. Please try again."), { status: r.status });
  return d;
}
/** A free server sleeps when nobody uses it and needs about a minute to start. Asks until it answers. */
let awake: Promise<void> | undefined;
export const wake = () => (awake ??= (async () => {
  for (const until = Date.now() + 120_000; Date.now() < until; await new Promise((ok) => setTimeout(ok, 2000))) {
    const d = await fetch("/api/health", { signal: AbortSignal.timeout(30_000) }).then((r) => r.json(), () => null).catch(() => null);
    if (d?.ok) return;
  }
  awake = undefined;
  throw new Error("The server did not start. Please reload the page in a minute.");
})());
export async function stream(body: unknown, on: (event: string, data: any) => void) {
  const r = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  if (!r) throw new Error("No connection. Check your internet and try again.");
  if (!r.ok || !r.body) throw new Error((await r.json().catch(() => ({}))).error ?? "Something went wrong. Please try again.");
  const rd = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "", finished = false;
  for (;;) {
    const { value, done } = await rd.read();
    if (done) break;
    buf += value;
    for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2)) {
      const m = /^event: (\w+)\ndata: ([\s\S]*)$/.exec(buf.slice(0, i));
      if (m) { if (m[1] === "done" || m[1] === "error") finished = true; on(m[1], JSON.parse(m[2])); }
    }
  }
  if (!finished) throw new Error("The connection dropped. Reopen this chat to see the reply.");
}
export const usd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(3)}`);
export const MOOD: Record<string, [string, string]> = { happy: ["😊", "Happy"], neutral: ["😐", "Neutral"], not_happy: ["🙁", "Not happy"] };
export const STAGE: Record<string, string> = { plan: "Understanding", answer: "Answering", resume_reading: "Reading resume", mood: "Mood and topic", kb_test: "Knowledge Base tests", kb_audit: "Checking documents", handoff_summary: "Team summary", mission_plan: "Mission planner", mission_program: "Mission program check", mission_write: "Mission plan writer" };
