import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Document, Packer, Paragraph } from "docx";
import PDFDocument from "pdfkit";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { buildServer, visitor } from "../src/api/server.ts";
import { answer, needsDeepModel } from "../src/core/agent.ts";
import { config } from "../src/core/config.ts";
import { migrate, pool, q } from "../src/core/db.ts";
import { auditVersion, createGap, testAndPublish } from "../src/core/improve.ts";
import { createCandidate, liveVersion, publish, search, seedKb } from "../src/core/kb.ts";
import { LlmUnavailable, Gemini, setEmbedder, setLlm, type Llm, type Turn } from "../src/core/llm.ts";
import { couldMatch } from "../src/core/semantic.ts";
import { cacheRedis, closeRedis, connectCache } from "../src/core/redis.ts";
import { buildProfile, processResume } from "../src/core/resume.ts";

let app: Awaited<ReturnType<typeof buildServer>>, portal: Server;
const portalCalls: string[] = [];
const OLD = "The 2 interns are announced by 6 January.", NEW = "The 2 interns are announced on 7 January.";
/** Plays the model: each entry answers one step. */
const script = (...steps: ((seen: any) => Partial<{ text: string; call: [string, object] }>)[]): Llm & { steps: number } => {
  const self = { steps: 0, async stream(o: any): Promise<Turn> {
    const s = steps[Math.min(self.steps++, steps.length - 1)](o.contents), calls = s.call ? [{ name: s.call[0], args: s.call[1] as any }] : [];
    for (const c of s.text ?? "") o.onText?.(c);
    return { text: s.text ?? "", calls, content: { role: "model", parts: calls.length ? calls.map((functionCall) => ({ functionCall })) : [{ text: s.text ?? "" }] } };
  }, async json(): Promise<any> { throw new LlmUnavailable("not scripted"); } };
  return self;
};
const lastTool = (c: any) => JSON.stringify(c.at(-1));
async function session() {
  const r = await app.inject({ url: "/api/me" }), cookie = r.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const { id } = (await app.inject({ method: "POST", url: "/api/conversations", headers: { cookie }, payload: {} })).json();
  const chat = async (text: string) => { const x = await app.inject({ method: "POST", url: "/api/chat", headers: { cookie }, payload: { conversationId: id, text } }); const m = /event: done\ndata: (.*)/.exec(x.body); return m ? JSON.parse(m[1]) : { status: x.statusCode, body: x.body }; };
  return { cookie, id, chat };
}
beforeAll(async () => {
  await connectCache(); await migrate(); await seedKb();
  app = await buildServer();
  portal = createServer(async (req, res) => {
    const s = new McpServer({ name: "fake-portal", version: "1" });
    const jobs = [{ title: "AI Engineer", company: "Near", location: "Hyderabad, India", tags: ["Python", "RAG"], description: "Experience: 0 to 2 years", url: "https://alumnx.com/jobs/1" }, { title: "Senior AI Engineer", company: "Far", location: "Bengaluru", tags: ["Python"], description: "10+ years", url: "https://alumnx.com/jobs/2" }];
    const reply = (n: string) => { portalCalls.push(n); return { content: [{ type: "text" as const, text: JSON.stringify({ jobs }) }] }; };
    s.registerTool("search_jobs_by_keyword", { inputSchema: { keyword: z.string() } }, async () => reply("keyword"));
    s.registerTool("search_jobs_by_resume", { inputSchema: { resume_text: z.string() } }, async () => reply("resume"));
    s.registerTool("post_job", { inputSchema: { title: z.string() } }, async () => reply("POST_JOB"));
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await s.connect(t as any); await t.handleRequest(req, res);
  });
  await new Promise<void>((r) => portal.listen(0, "127.0.0.1", r));
});
beforeEach(async () => { setLlm(null); setEmbedder(null); await cacheRedis.flushall(); });
afterAll(async () => { await app.close(); portal.close(); await closeRedis(); await pool.end(); });

it("finds the best section first when people use everyday words", async () => {
  for (const [ask, want] of [["What does the AI FDE Accelerator cost?", "20,060"], ["price of mentorship", "1,25,000"], ["Where is your office located?", "Kondapur"], ["Which week covers MCP?", "Week 6"], ["Who is the owner of Alumnx?", "Vijender"]]) { const [h] = await search(ask, await liveVersion()); expect(`${h.title}\n${h.body}`, ask).toContain(want); }
});
it("without AI, shows an exact passage or says it does not know", async () => {
  const a = await answer({ text: "What is the fee for the Standard plan?" });
  expect(a.content).toContain("20,060"); expect(a.meta.sources[0].origin).toBe("Knowledge Base");
  const b = await answer({ text: "What is the swimming pool temperature?" });
  expect(b.meta.unknown).toBe(true); expect(b.meta.gap).toBeGreaterThan(0);
});
it("removes a made-up price, keeps the true sentence and records tokens", async () => {
  setLlm(script(() => ({ call: ["search_knowledge", { query: "standard plan fee" }] }), () => ({ text: "The Standard plan costs ₹20,060 [kb-the-two-plans]. Today only it is ₹9,999. Good luck!" })));
  const a = await answer({ text: "What does the Standard plan cost?" });
  expect(a.content).toContain("20,060"); expect(a.content).not.toContain("9,999"); expect(a.meta.withheld).toBe(1);
  expect(a.meta.sources.map((s) => s.key)).toEqual(["kb-the-two-plans"]);
});
it("answers a repeat question from the cache", async () => {
  const m = script(() => ({ call: ["search_knowledge", { query: "standard plan fee" }] }), () => ({ text: "It is ₹20,060 [kb-the-two-plans]." }));
  setLlm(m);
  await answer({ text: "What does the Standard plan cost?" });
  const n = m.steps, b = await answer({ text: "what does the standard plan cost" });
  expect(b.meta.cached).toBe(true); expect(m.steps).toBe(n);
});
it("answers in one model call, with the documents first and the user part last in the prompt", async () => {
  let seen: any; const ai = script(() => ({ text: "The Standard plan costs ₹20,060 [kb-our-programs-and-curriculum]." })), run = ai.stream;
  ai.stream = async (o: any) => { seen = o; return run(o); };
  setLlm(ai);
  const r = await answer({ text: "What is the Standard plan fee?", sandbox: true });
  expect(ai.steps).toBe(1); expect(r.content).toContain("₹20,060"); expect(r.meta.sources).toHaveLength(1);
  expect(seen.system.indexOf("</documents>")).toBeLessThan(seen.system.lastIndexOf("Today is"));
  expect(seen.system).toContain("[kb-our-programs-and-curriculum]"); // found before the call, so no second call is needed
});
it("semantic cache: same meaning is reused, a different plan is not, and a new version starts empty", async () => {
  const known = new Set(["standard", "placement", "accelerator", "fee", "refund"]);
  expect(couldMatch("what is the accelerator fee", "how much does the accelerator cost", known)).toBe(true);
  for (const other of ["what is the placement accelerator fee", "when does the accelerator start", "what is the accelerator refund fee", "accelerator ki fee kitni hai"]) expect(couldMatch("what is the accelerator fee", other, known), other).toBe(false);
  let embeds = 0; setEmbedder(async () => { embeds++; return [1, 0, 0]; });
  const ai = script(() => ({ text: "The Standard plan costs ₹20,060 [kb-our-programs-and-curriculum]." })); setLlm(ai);
  await answer({ text: "What is the fee for the Standard Accelerator plan?" });
  await expect.poll(() => embeds).toBe(1); await new Promise((ok) => setTimeout(ok, 50));
  const again = await answer({ text: "How much does the Standard Accelerator plan cost?" });
  expect(again.meta.cached).toBe(true); expect(again.meta.similar).toContain("fee"); expect(ai.steps).toBe(1);
  await answer({ text: "What is the fee for the Placement Support Accelerator plan?" });
  expect(ai.steps).toBe(2);
});
it("uses the bigger model only for comparing and planning, and stops at the time budget", async () => {
  expect(needsDeepModel("Compare the Standard and Placement plans")).toBe(true); expect(needsDeepModel("What is the Standard plan fee?")).toBe(false);
  const old = config.answerBudgetMs; config.answerBudgetMs = 400;
  try {
    setLlm({ stream: (o: any) => new Promise((_, no) => { o.onText("The Standard plan costs ₹20,060 [kb-our-programs-and-curriculum]. And then"); o.signal.addEventListener("abort", () => no(new DOMException("x", "AbortError"))); }), json: async () => { throw new LlmUnavailable("x"); } } as any);
    const t = Date.now(), r = await answer({ text: "Compare the Standard plan fee" });
    expect(Date.now() - t).toBeLessThan(1500); expect(r.meta.cutShort).toBe(true); expect(r.content).toContain("₹20,060"); expect(r.content).not.toContain("And then");
  } finally { config.answerBudgetMs = old; }
});
it("the document check reports only proven conflicts, and later replies link to them", async () => {
  const v = await liveVersion(), base = { question: "When are interns announced?", topic: "Results" };
  setLlm({ ...script(() => ({ text: "The Knowledge Base says 6 January and the participant guide says 7 January." })), json: async () => ({ conflicts: [
    { ...base, kb_quote: OLD, evidence_quote: "The top 2 are announced as interns on 7 January 2027", corrected_text: NEW },
    { ...base, kb_quote: "Generative AI & LLM Foundations Jan 18 – Jan 22, 2027", evidence_quote: "The top 2 are announced as interns on 7 January 2027", corrected_text: "It starts on 7 January." }] }) } as any);
  const ids = await auditVersion(v);
  expect(ids).toHaveLength(1);
  expect((await answer({ text: "When are the winning interns announced?" })).meta.gap).toBe(ids[0]);
  await q("DELETE FROM gaps WHERE id=$1", [ids[0]]);
});
it("reports a missing fact even when the model forgets to", async () => {
  setLlm(script(() => ({ text: "I don't have that information. You can ask the team." })));
  const r = await answer({ text: "What is the hostel curfew timing?" });
  expect(r.meta.unknown).toBe(true); expect((await q("SELECT kind FROM gaps WHERE id=$1", [r.meta.gap]))[0].kind).toBe("missing");
  await q("DELETE FROM gaps WHERE id=$1", [r.meta.gap]);
});
it("falls back to passages when Gemini is down", async () => {
  setLlm({ stream: async () => { throw new LlmUnavailable("503"); }, json: async () => { throw new LlmUnavailable("503"); } });
  const a = await answer({ text: "Who founded Alumnx AI Labs?" });
  expect(a.meta.mode).toBe("passages"); expect(a.content).toContain("unavailable");
});
it("moves to a backup model quickly, and gives up soon when every model hangs", async () => {
  const limits = { hedge: 30, hedgeDeep: 30, third: 30, first: 80, noMoreAfter: 90 }, tried: string[] = [];
  const fake = (works: (m: string) => boolean) => ({ models: { generateContentStream: (o: any) => { tried.push(o.model); return works(o.model)
    ? Promise.resolve((async function* () { yield { candidates: [{ content: { parts: [{ text: "Hello." }] } }] }; })())
    : new Promise((_, no) => o.config.abortSignal.addEventListener("abort", () => no(new DOMException("stopped", "AbortError")))); } } }) as any;
  const ask = (l: Llm) => l.stream({ model: "gemini-3.8-flash", system: "", contents: [], info: { stage: "plan" } });
  const one = new Gemini(fake((m) => m === config.lightModel), limits);
  expect((await ask(one)).text).toBe("Hello.");
  await ask(one); // the model that hung is resting now, so it is not tried again
  expect(tried).toEqual(["gemini-3.8-flash", config.lightModel, config.lightModel]);
  const none = new Gemini(fake(() => false), limits), t = Date.now();
  await expect(ask(none)).rejects.toThrow(LlmUnavailable);
  expect(Date.now() - t).toBeLessThan(400);
});
it("answers a price question only from a passage that has a price", async () => {
  const r = await answer({ text: "What is the fee for the Agentic AI course?", sandbox: true });
  expect(r.content).toContain("₹20,060");
});
it("shows a dated Accelerator passage for a start-date question, not one about the Hunt", async () => {
  const r = await answer({ text: "When does the Accelerator start?", sandbox: true });
  expect(r.content).toMatch(/Jan 18|18 Jan/);
  expect(r.content).not.toContain("hunt starts");
});
it("repairs a slightly wrong quote with the real sentence, and refuses conflicts that are not proven", async () => {
  const v = await liveVersion(), ask = "Repair test: when are interns announced?";
  const again = await createGap({ kind: "conflict", topic: "b", question: ask, kbQuote: "**The 2 interns** are announced by 6 January", evidenceQuote: "The top 2 are announced as interns on 7 January 2027", corrected: NEW }, v);
  const [g] = await q("SELECT * FROM gaps WHERE id=$1", [again]);
  expect(g.old_text).toBe(OLD); expect(g.new_text).toBe(NEW); expect(g.evidence).toContain("7 January");
  await q("DELETE FROM gaps WHERE id=$1", [again]);
  const evidenceQuote = "The top 2 are announced as interns on 7 January 2027";
  const start = await createGap({ kind: "conflict", topic: "Start", question: "When does the hunt start?", kbQuote: "28 Dec 2026 hunt starts, 8 PM IST", evidenceQuote: "Tuesday, 29 December 2026, 11:00 AM IST", corrected: "29 Dec 2026 hunt starts, 11:00 AM IST" }, v);
  expect((await q("SELECT evidence FROM gaps WHERE id=$1", [start]))[0].evidence).toContain("Starts | Tuesday"); // the row label proves the subject
  await q("DELETE FROM gaps WHERE id=$1", [start]);
  expect(await createGap({ kind: "conflict", topic: "c", question: "Invented", kbQuote: "Interns receive a free laptop and a car", evidenceQuote, corrected: "Interns receive a car." }, v)).toBeNull();
  // Two programs with different dates are not a conflict.
  expect(await createGap({ kind: "conflict", topic: "d", question: "Start?", kbQuote: "Generative AI & LLM Foundations Jan 18 – Jan 22, 2027", evidenceQuote, corrected: "The Accelerator starts on 7 January 2027." }, v)).toBeNull();
});
it("full loop: conflict found, founder approves, tests pass, next answer is corrected, old cache is not used", async () => {
  const before = await liveVersion(), ask = "When are the Talent Hunt interns announced?";
  const agent = () => script(() => ({ call: ["search_knowledge", { query: "interns announced talent hunt" }] }), (c) => lastTool(c).includes(OLD)
    ? { call: ["report_conflict", { topic: "Intern announcement date", kb_quote: OLD, evidence_quote: "Announcement of the interns.", corrected_text: "The 2 interns are announced on 9 March." }] } : { text: "On 7 January [kb-prizes]." }, () => ({ text: "The Knowledge Base says 6 January [kb-prizes]." }));
  setLlm(agent());
  const s = await session(), first = await s.chat(ask);
  expect(first.meta.gap).toBeUndefined(); // 9 March is in neither document, so nothing is reported
  expect(first.content).toContain("6 January");
  setLlm(null);
  const guide = (await q("SELECT body FROM kb_sections WHERE key='guide-ai-fde-talent-hunt'"))[0].body.split("\n").find((l: string) => /7 Jan\b/.test(l) && /interns/.test(l));
  const gap = (await createGap({ kind: "conflict", topic: "Announcement", question: ask, kbQuote: OLD, evidenceQuote: guide, corrected: NEW }, before))!;
  const [g] = await q("SELECT * FROM gaps WHERE id=$1", [gap]);
  expect(g.new_text).toBe(NEW); expect(g.affected.length).toBe(2); // the old date is in two places
  await q("UPDATE gaps SET status='testing' WHERE id=$1", [gap]);
  await testAndPublish(gap);
  const [after] = await q("SELECT status,note FROM gaps WHERE id=$1", [gap]);
  expect(after).toMatchObject({ status: "published" });
  expect(await liveVersion()).toBeGreaterThan(before);
  const text = (await search(ask, await liveVersion())).filter((h) => h.source === "kb").map((h) => h.body).join(" ");
  expect(text).toContain("7 January"); expect(text).not.toContain("6 January");
  expect((await q("SELECT count(*)::int n FROM learned_tests WHERE gap_id=$1 AND active", [gap]))[0].n).toBe(1);
});
it("a fix that breaks another fact is not published", async () => {
  const v = await liveVersion(), old = "His 20+ year career runs from software engineering at TCS and Infosys, through enterprise consulting at Deloitte, to leading Engineering and Data Science at high-growth product companies including BuzzBoard and HighRadius.";
  const [g] = await q("INSERT INTO gaps(kind,question,topic,old_text,new_text,status) VALUES('conflict','Where did he work?','Career',$1,'He has worked at many companies.','testing') RETURNING id", [old]);
  await testAndPublish(g.id);
  const [r] = await q("SELECT status,note FROM gaps WHERE id=$1", [g.id]);
  expect(r.status).toBe("failed"); expect(r.note).toContain("Deloitte"); expect(await liveVersion()).toBe(v);
  await q("UPDATE gaps SET status='testing', outdated='{founder-work}' WHERE id=$1", [g.id]);
  await testAndPublish(g.id);
  expect((await q("SELECT status FROM gaps WHERE id=$1", [g.id]))[0].status).toBe("published"); // a person confirmed the test is out of date
});
it("two fixes made from the same version cannot overwrite each other", async () => {
  const a = await createCandidate((s) => s, "a"), b = await createCandidate((s) => s, "b");
  expect(await publish(a)).toBe(true); expect(await publish(b)).toBe(false);
});
it("reads PDF and Word resumes, deletes the file, and ranks portal jobs without post_job", async () => {
  const text = "Asha Rao. Software engineer in Hyderabad. 1 year of experience building APIs in Python and FastAPI. Built a RAG chatbot with LangChain and PostgreSQL.";
  const pdf = await new Promise<Buffer>((ok) => { const d = new PDFDocument(), c: Buffer[] = []; d.on("data", (x) => c.push(x)); d.on("end", () => ok(Buffer.concat(c))); d.text(text); d.end(); });
  const docx = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph(text)] }] }));
  const s = await session();
  for (const [name, buf] of [["r.pdf", pdf], ["r.docx", docx]] as const) {
    const b = "----x", payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n\r\n`), buf, Buffer.from(`\r\n--${b}--\r\n`)]);
    const up = await app.inject({ method: "POST", url: `/api/resumes?conversationId=${s.id}`, headers: { cookie: s.cookie, "content-type": `multipart/form-data; boundary=${b}` }, payload });
    expect(up.statusCode).toBe(200);
    await processResume(up.json().id);
    const [r] = await q("SELECT * FROM resumes WHERE id=$1", [up.json().id]);
    expect(r.status).toBe("ready"); expect(r.file).toBeNull(); expect(r.profile.years).toBe(1); expect(r.profile.skills.map((x: any) => x.skill)).toEqual(expect.arrayContaining(["Python", "RAG"]));
    const other = await session();
    expect((await app.inject({ url: `/api/resumes/${r.id}`, headers: { cookie: other.cookie } })).statusCode).toBe(404);
  }
  config.mcpUrl = `http://127.0.0.1:${(portal.address() as any).port}/mcp`;
  setLlm(script(() => ({ call: ["find_jobs", { keywords: ["AI Engineer"] }] }), () => ({ text: "The Near role fits your Python and RAG work." })));
  const r = await s.chat("Find jobs that fit me");
  expect(r.meta.jobs.map((j: any) => j.company)).toEqual(["Near"]); expect(r.meta.removed).toBe(1);
  expect(portalCalls.sort()).toEqual(["keyword", "resume"]);
  config.mcpUrl = "";
});
it("adds skills the model skipped, and never quotes contact details", async () => {
  const text = "Asha Rao\nPune | +91 90000 00000 | asha@example.com | GitHub\nBuilt a chatbot in Python\nSkills: SQL, MCP, tool calling, Docker";
  setLlm({ stream: async () => { throw new Error("not used"); }, json: async () => ({ skills: [{ skill: "Python", quote: "Built a chatbot in Python" }, { skill: "Git", quote: "asha@example.com | GitHub" }], years: 1, location: "Pune", roles: [], summary: "" }) } as any);
  const p = await buildProfile(text);
  expect(p.skills.map((s) => s.skill)).toEqual(expect.arrayContaining(["Python", "SQL", "MCP", "AI agents", "Docker"]));
  expect(p.skills.map((s) => s.skill)).not.toContain("Git"); // only the contact line said GitHub
  expect(JSON.stringify(p.skills)).not.toMatch(/90000|@/);
});
it("remembers across chats, keeps users apart, and separates human and AI mood", async () => {
  const a = await session(), b = await session();
  setLlm(script(() => ({ call: ["remember", { fact: "Wants to become an FDE" }] }), () => ({ text: "Noted!" })));
  const r = await a.chat("I want to become an FDE");
  expect((await app.inject({ url: "/api/me", headers: { cookie: a.cookie } })).json().memories).toHaveLength(1);
  expect((await app.inject({ url: "/api/me", headers: { cookie: b.cookie } })).json().memories).toHaveLength(0);
  expect((await app.inject({ url: `/api/conversations/${a.id}`, headers: { cookie: b.cookie } })).statusCode).toBe(404);
  const rate = (cookie: string) => app.inject({ method: "POST", url: "/api/feedback", headers: { cookie }, payload: { messageId: r.id, value: "happy" } });
  expect((await rate(b.cookie)).statusCode).toBe(404); expect((await rate(a.cookie)).statusCode).toBe(200);
  await q("INSERT INTO sentiments(message_id,source,value) VALUES($1,'ai','neutral')", [r.id]);
  expect((await q("SELECT source,value FROM sentiments WHERE message_id=$1 ORDER BY source", [r.id]))).toEqual([{ source: "ai", value: "neutral" }, { source: "human", value: "happy" }]);
});
it("protects the team dashboard", async () => {
  expect((await app.inject({ url: "/api/team/overview" })).statusCode).toBe(401);
  expect((await app.inject({ method: "POST", url: "/api/team/login", payload: { password: "nope" } })).statusCode).toBe(401);
  const ok = await app.inject({ method: "POST", url: "/api/team/login", payload: { password: "test-password" } });
  const o = await app.inject({ url: "/api/team/overview", headers: { cookie: `loop_team=${ok.cookies[0].value}` } });
  expect(o.statusCode).toBe(200); expect(o.json().totals.questions).toBeGreaterThan(0);
});
it("counts real visitors, not the proxy, and has a limit for everyone together", async () => {
  const h = { "x-vercel-forwarded-for": "203.0.113.7", "cf-connecting-ip": "198.51.100.4" };
  expect(visitor(h, "10.0.0.1", true)).toBe("203.0.113.7");
  expect(visitor({ "cf-connecting-ip": "198.51.100.4" }, "10.0.0.1", true)).toBe("198.51.100.4");
  expect(visitor(h, "127.0.0.1", false)).toBe("127.0.0.1");
  const s = await session(), now = Math.floor(Date.now() / 60_000);
  for (const m of [now, now + 1]) await cacheRedis.set(`loop:chats:${m}`, "90");
  expect((await s.chat("Hello")).status).toBe(429);
});
it("rejects bad input", async () => {
  const s = await session();
  expect((await app.inject({ method: "POST", url: "/api/chat", headers: { cookie: s.cookie }, payload: { conversationId: randomUUID(), text: "hi" } })).statusCode).toBe(404);
  expect((await app.inject({ method: "POST", url: "/api/chat", headers: { cookie: s.cookie }, payload: { conversationId: s.id, text: "x".repeat(2001) } })).statusCode).toBe(400);
});
