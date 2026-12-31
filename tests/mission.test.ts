import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { Role } from "@a2a-js/sdk";
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { buildServer } from "../src/api/server.ts";
import { config } from "../src/core/config.ts";
import { migrate, pool, q } from "../src/core/db.ts";
import { seedKb } from "../src/core/kb.ts";
import { setEmbedder, setLlm } from "../src/core/llm.ts";
import { checkProgram, checkWatch, checkWeeks, problems, rolesByRule, runMission, weekByRule, wholeSentences } from "../src/core/mission.ts";
import { cacheRedis, closeRedis, connectCache } from "../src/core/redis.ts";

let app: Awaited<ReturnType<typeof buildServer>>, portal: Server, base = "";
const calls: string[] = [];
const J = (n: number, tags: string[]) => ({ title: "AI Engineer", company: `C${n}`, location: "Hyderabad, India", tags, description: "Experience: 0 to 2 years", url: `https://alumnx.com/jobs/${n}` });
let jobs = [J(1, ["Python", "RAG"]), J(2, ["Python", "Docker"]), J(3, ["Docker", "RAG"])];
const profile = { skills: [{ skill: "Python", quote: "APIs in Python" }], years: 1, location: "Hyderabad", roles: ["AI Engineer"], summary: "" };
const ai = (o: Record<string, (x: any) => any>) => setLlm({ stream: async () => { throw new Error("not used"); }, json: async (x: any) => o[x.info.stage](x) } as any);
const week = (w: number, x = {}) => ({ week: w, focus: "Learn Docker", skills: ["Docker"], tasks: ["Build a Docker image for a Python API", "Write notes"], proof: "A working image", ...x });
async function person() {
  const r = await app.inject({ url: "/api/me" }), cookie = r.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const { id } = (await app.inject({ method: "POST", url: "/api/conversations", headers: { cookie }, payload: {} })).json();
  const [{ user_id }] = await q("SELECT user_id FROM conversations WHERE id=$1", [id]);
  return { cookie, id, user_id };
}
const addResume = (p: any) => q("INSERT INTO resumes(id,user_id,conversation_id,filename,kind,text,profile,status) VALUES($1,$2,$3,'r.pdf','pdf','Asha. APIs in Python.',$4,'ready')", [randomUUID(), p.user_id, p.id, JSON.stringify(profile)]);
const start = (p: any, weeks = 4) => app.inject({ method: "POST", url: "/api/missions", headers: { cookie: p.cookie }, payload: { conversationId: p.id, goal: "Become an AI engineer in Hyderabad", weeks } });

beforeAll(async () => {
  await connectCache(); await migrate(); await seedKb();
  app = await buildServer(); base = await app.listen({ port: 0, host: "127.0.0.1" });
  portal = createServer(async (req, res) => {
    const s = new McpServer({ name: "fake", version: "1" }), reply = (n: string) => { calls.push(n); return { content: [{ type: "text" as const, text: JSON.stringify({ jobs }) }] }; };
    s.registerTool("search_jobs_by_keyword", { inputSchema: { keyword: z.string() } }, async () => reply("keyword"));
    s.registerTool("search_jobs_by_resume", { inputSchema: { resume_text: z.string() } }, async () => reply("resume"));
    s.registerTool("post_job", { inputSchema: { title: z.string() } }, async () => reply("POST_JOB"));
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await s.connect(t as any); await t.handleRequest(req, res);
  });
  await new Promise<void>((r) => portal.listen(0, "127.0.0.1", r));
  config.mcpUrl = `http://127.0.0.1:${(portal.address() as any).port}/mcp`;
});
beforeEach(async () => { setLlm(null); setEmbedder(null); await cacheRedis.flushall(); });
afterAll(async () => { config.mcpUrl = ""; await app.close(); portal.close(); await closeRedis(); await pool.end(); });

it("checker: refuses skills, dates, prices, links and promises without a source, and keeps plain numbers", () => {
  const ok = new Set(["python", "docker"]), src = "The goal is 12 LPA by 7 January.";
  for (const bad of ["Learn Kubernetes", "Finish by 9 March", "Expect 30 LPA", "Pay ₹5,000", "Read example.com/x", "This will guarantee a job"]) expect(problems(bad, ok, src), bad).not.toHaveLength(0);
  for (const good of ["Build 3 small Python tools", "Aim for 12 LPA", "Finish by 7 January", "Push it to Git"]) expect(problems(good, ok, src), good).toHaveLength(0);
});
it("checker: removes only the bad item, and fills a lost week by rule", () => {
  const c = checkWeeks([week(1, { tasks: ["Use Docker", "Learn Kubernetes"] }), week(2, { tasks: ["Earn 90 LPA"] })] as any, 3, new Set(["docker", "python"]), "", (w) => weekByRule(w, 3, ["Docker"], ["Python"]));
  expect(c.weeks.map((w) => w.week)).toEqual([1, 2, 3]); expect(c.weeks[0].tasks).toEqual(["Use Docker"]); expect(c.removed).toBe(2);
  expect(JSON.stringify(c.weeks)).not.toMatch(/Kubernetes|LPA/); expect(c.issues.join()).toContain("Week 3 is missing");
});
it("checker: a program needs an exact quote that names a missing skill", () => {
  const s = [{ key: "kb-w6", ord: 1, source: "kb", title: "Accelerator > Week 6", body: "AI FDE Accelerator. Week 6 covers MCP servers." }] as any, gaps = [{ skill: "MCP", jobs: 3, have: false }], say = (quote: string) => checkProgram({ needed: true, program: "AI FDE Accelerator", why: "It covers MCP.", teaches: [{ skill: "MCP", section_key: "kb-w6", quote }] }, gaps, s);
  expect(say("Week 6 covers MCP servers").needed).toBe(true); expect(say("We teach MCP in depth").needed).toBe(false); expect(say("AI FDE Accelerator").needed).toBe(false);
  expect(checkProgram({ needed: false, program: "", why: "It costs ₹99,999 so skip it.", teaches: [] }, gaps, s).why).not.toContain("99,999");
});
it("shortens a reason at the end of a sentence", () => {
  const one = "This sentence is long enough to stand by itself here.";
  expect(wholeSentences(`${one} This part is cut away`, 60)).toBe(one); expect(wholeSentences("word ".repeat(30), 22)).toBe("word word word word...");
});
it("finds roles in a goal without AI", () => {
  expect(rolesByRule("I want to be an AI engineer", profile)).toEqual(["AI engineer"]); expect(rolesByRule("a better life", profile)).toEqual(["AI Engineer"]);
});
it("runs a mission: real counts, one repair, checked plan, and the chat remembers it", async () => {
  const p = await person();
  expect((await start(p)).statusCode).toBe(409); // no resume yet
  await addResume(p);
  let writes = 0; calls.length = 0;
  ai({ mission_plan: () => ({ roles: ["AI Engineer"], location: "Hyderabad" }), mission_program: () => ({ needed: false, program: "", why: "You can learn these by building projects.", teaches: [] }),
    mission_write: () => ({ weeks: [1, 2, 3, 4].map((w) => week(w, writes === 0 && w === 1 ? { tasks: ["Learn Kubernetes", "Use Docker"] } : {})), _: writes++ }) });
  const r = await start(p); expect(r.statusCode).toBe(200);
  expect((await start(p)).statusCode).toBe(409); // one at a time
  const id = r.json().id; await runMission(id);
  const get = (cookie: string) => app.inject({ url: `/api/missions/${id}`, headers: { cookie } }), m = (await get(p.cookie)).json();
  expect(m.status).toBe("ready"); expect(m.result.gaps).toEqual([{ skill: "Docker", jobs: 2, have: false }, { skill: "RAG", jobs: 2, have: false }]); expect(m.result.listings).toBe(3);
  expect(writes).toBe(2); expect(m.result.repaired).toBe(true); expect(m.result.weeks).toHaveLength(4); expect(JSON.stringify(m.result)).not.toContain("Kubernetes");
  expect(m.steps.every((s: any) => s.status === "done")).toBe(true); expect(calls).not.toContain("POST_JOB");
  const c = (await app.inject({ url: `/api/conversations/${p.id}`, headers: { cookie: p.cookie } })).json();
  expect(c.messages.map((x: any) => x.role)).toEqual(["user", "assistant"]); expect(c.messages[1].content).toContain("Docker (asked in 2 of 3 listings)");
  await runMission(id); expect((await q("SELECT count(*)::int n FROM messages WHERE conversation_id=$1", [p.id]))[0].n).toBe(2); // a repeated job changes nothing
  const other = await person();
  expect((await get(other.cookie)).statusCode).toBe(404);
  expect((await app.inject({ method: "POST", url: `/api/missions/${id}/watch`, headers: { cookie: other.cookie }, payload: { on: true } })).statusCode).toBe(404);
});
it("without AI it still gives real jobs and a simple plan; without the portal it stops and says why", async () => {
  const p = await person(); await addResume(p);
  const id = (await start(p)).json().id; await runMission(id);
  const [m] = await q("SELECT status,result FROM missions WHERE id=$1", [id]);
  expect(m.status).toBe("ready"); expect(m.result.simple).toBe(true); expect(m.result.weeks).toHaveLength(4); expect(m.result.jobs.length).toBeGreaterThan(0);
  const url = config.mcpUrl, two = (await start(p)).json().id; config.mcpUrl = "http://127.0.0.1:1/mcp"; await cacheRedis.flushall();
  try { await runMission(two); } finally { config.mcpUrl = url; }
  const [f] = await q("SELECT status,error FROM missions WHERE id=$1", [two]); expect(f.status).toBe("failed"); expect(f.error).toContain("portal is not responding");
});
it("daily watch: only when on and due, new jobs only, no AI; deleting the resume deletes the mission", async () => {
  const p = await person(); await addResume(p);
  const id = (await start(p)).json().id; await runMission(id);
  const due = () => q("UPDATE missions SET checked_at=now()-interval '25 hours' WHERE id=$1", [id]);
  const old = jobs; jobs = [...jobs, J(9, ["Python"])]; await cacheRedis.flushall();
  let aiCalls = 0; setLlm({ stream: async () => { aiCalls++; }, json: async () => { aiCalls++; } } as any);
  try {
    await due(); expect(await checkWatch(id)).toBe(0); // not turned on
    await app.inject({ method: "POST", url: `/api/missions/${id}/watch`, headers: { cookie: p.cookie }, payload: { on: true } });
    expect(await checkWatch(id)).toBe(1); expect(await checkWatch(id)).toBe(0); // done for today
    await due(); expect(await checkWatch(id)).toBe(0); // already shown
    expect(aiCalls).toBe(0);
    const me = async () => (await app.inject({ url: "/api/me", headers: { cookie: p.cookie } })).json().conversations[0].new_jobs;
    expect(await me()).toBe(1);
    const c = (await app.inject({ url: `/api/conversations/${p.id}`, headers: { cookie: p.cookie } })).json();
    expect(c.missions[0].new_jobs.map((j: any) => j.company)).toEqual(["C9"]); expect(await me()).toBe(0);
  } finally { jobs = old; }
  await app.inject({ method: "DELETE", url: "/api/my-data?what=resume", headers: { cookie: p.cookie } });
  expect(await q("SELECT 1 FROM missions WHERE user_id=$1", [p.user_id])).toHaveLength(0);
  expect(await q("SELECT 1 FROM messages WHERE conversation_id=$1 AND role='assistant'", [p.id])).toHaveLength(0);
});
it("A2A: an outside agent finds the card, chats with memory, and cannot reach web users or other agents", async () => {
  const p = await person(); await addResume(p);
  const card = (await (await fetch(`${base}/.well-known/agent-card.json`)).json()); expect(card.supportedInterfaces[0].protocolVersion).toBe("1.0");
  const local = { ...card, supportedInterfaces: [{ ...card.supportedInterfaces[0], url: `${base}/api/a2a` }] };
  const client = await new ClientFactory({ transports: [new JsonRpcTransportFactory()], cardResolver: new DefaultAgentCardResolver() }).createFromAgentCard(local);
  const seen: any[] = [];
  setLlm({ stream: async (o: any) => { seen.push(o); const text = "The Standard plan costs ₹20,060 [kb-the-two-plans]."; o.onText?.(text); return { text, calls: [], content: { role: "model", parts: [{ text }] } }; }, json: async () => ({}) } as any);
  const ask = (text: string, contextId: string) => client.sendMessage({ tenant: "", configuration: undefined, metadata: undefined, message: { messageId: randomUUID(), contextId, taskId: "", role: Role.ROLE_USER, parts: [{ content: { $case: "text", value: text }, mediaType: "text/plain", filename: "", metadata: undefined }], metadata: undefined, extensions: [], referenceTaskIds: [] } }) as any;
  const a = await ask("What does the Standard plan cost?", ""); expect(a.parts[0].content.value).toContain("₹20,060"); expect(a.contextId).toBeTruthy();
  await ask("And for how long is it?", a.contextId); expect(seen.at(-1).contents.length).toBe(3);
  await ask("What is in my resume?", p.id); // a web chat's id opens a new, empty chat
  expect(seen.at(-1).contents.length).toBe(1); expect(seen.at(-1).system).toContain("No resume uploaded"); expect(seen.at(-1).system).toContain("never ask for an upload");
  expect((await q("SELECT 1 FROM messages WHERE conversation_id=$1", [p.id]))).toHaveLength(0);
  const rpc = (method: string, params: object, version = "1.0") => app.inject({ method: "POST", url: "/api/a2a", headers: { "a2a-version": version }, payload: { jsonrpc: "2.0", id: 1, method, params } });
  expect((await rpc("ListTasks", {})).json().result?.tasks ?? []).toHaveLength(0); expect((await rpc("SendMessage", {}, "9.9")).json().error).toBeTruthy();
  const now = Math.floor(Date.now() / 60_000); for (const m of [now, now + 1]) await cacheRedis.set(`loop:chats:${m}`, "90");
  expect((await rpc("SendMessage", {})).statusCode).toBe(429);
});
