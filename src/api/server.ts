import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import statics from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { answer } from "../core/agent.ts";
import { config, requireConfig } from "../core/config.ts";
import { migrate, pool, q } from "../core/db.ts";
import { seedKb } from "../core/kb.ts";
import { llm } from "../core/llm.ts";
import { dueWatches, newSteps } from "../core/mission.ts";
import { cacheRedis, closeRedis, connectCache, enqueue, redisOk } from "../core/redis.ts";
import { fileKind } from "../core/resume.ts";
import { registerA2a } from "./a2a.ts";

const uuid = z.uuid();
class Bad extends Error { constructor(public statusCode: number, m: string) { super(m); } }
const parse = <T>(s: z.ZodType<T>, v: unknown): T => { const r = s.safeParse(v); if (!r.success) throw new Bad(400, "Please check what you sent and try again."); return r.data; };

/** Who to count for rate limits. On the host, r.ip is only a proxy. Vercel sets the first header and Render's edge the second.
 *  Someone who skips Vercel can fake the first one, so chat also has a limit for everyone together. */
export const visitor = (h: Record<string, unknown>, ip: string, hosted: boolean) => {
  const v = hosted ? h["x-vercel-forwarded-for"] ?? h["cf-connecting-ip"] : undefined;
  return typeof v === "string" && v.trim() ? v.split(",")[0].trim().slice(0, 64) : ip;
};
const CHATS_PER_MINUTE = 90;
export async function buildServer() {
  requireConfig("databaseUrl", "sessionSecret", "adminPassword");
  // Request URLs and bodies are not logged: they can hold personal text.
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  await app.register(cookie, { secret: config.sessionSecret });
  await app.register(multipart, { limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 2 } });
  await app.register(rateLimit, { global: true, max: 240, timeWindow: "1 minute", keyGenerator: (r) => visitor(r.headers, r.ip, config.production), redis: config.redisUrl ? cacheRedis : undefined, skipOnError: true, nameSpace: "loop-rate:" });
  const cookieOpts = { httpOnly: true, sameSite: "strict" as const, secure: config.production, path: "/", signed: true };

  app.addHook("onSend", async (_r, reply) => {
    if (_r.url.startsWith("/api/") && !reply.hasHeader("Cache-Control")) reply.header("Cache-Control", "no-store"); // never kept by a CDN
    reply.header("X-Content-Type-Options", "nosniff").header("Referrer-Policy", "no-referrer").header("X-Frame-Options", "DENY")
      .header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'");
  });
  app.setErrorHandler((e: any, _req, reply) => {
    const code = e.statusCode ?? 500;
    if (code >= 500) console.error("request failed:", e.message);
    reply.code(code).send({ error: e instanceof Bad ? e.message : code === 429 ? "Too many messages. Please wait a minute." : code === 413 ? "That is too large. The limit is 5 MB for files." : code < 500 ? "Please check what you sent and try again." : "Something went wrong. Please try again." });
  });

  const read = (req: FastifyRequest, name: string) => { const v = req.cookies[name]; if (!v) return null; const u = req.unsignCookie(v); return u.valid ? u.value : null; };
  async function user(req: FastifyRequest, reply: FastifyReply): Promise<string> {
    const id = read(req, "loop_user");
    if (id && uuid.safeParse(id).success) { await q("INSERT INTO users(id) VALUES($1) ON CONFLICT DO NOTHING", [id]); return id; }
    const fresh = randomUUID();
    await q("INSERT INTO users(id) VALUES($1)", [fresh]);
    reply.setCookie("loop_user", fresh, { ...cookieOpts, maxAge: 180 * 86400 });
    return fresh;
  }
  async function ownConversation(uid: string, id: string) {
    if (!(await q("SELECT 1 FROM conversations WHERE id=$1 AND user_id=$2", [parse(uuid, id), uid])).length) throw new Bad(404, "This chat was not found.");
  }
  /** One limit for everyone together: people, missions and outside agents. */
  async function countChat(n = 1) {
    const minute = `loop:chats:${Math.floor(Date.now() / 60_000)}`, count = await cacheRedis.incrby(minute, n).catch(() => 0);
    if (count === n) await cacheRedis.expire(minute, 120).catch(() => {});
    if (count > CHATS_PER_MINUTE) throw new Bad(429, "Many people are chatting right now. Please wait a minute.");
  }
  registerA2a(app, countChat);
  const usageOf = (id: string) => q("SELECT message_id,stage,model,sum(input_tokens)::int input,sum(output_tokens)::int output,sum(cost_usd)::float cost,bool_or(cost_usd IS NULL) unknown_price,sum(ms)::int ms FROM llm_calls WHERE conversation_id=$1 GROUP BY 1,2,3 ORDER BY min(id)", [id]);

  app.get("/api/health", { config: { rateLimit: false } }, async (_r, reply) => {
    const [db, redis] = await Promise.all([q("SELECT 1").then(() => true, () => false), redisOk()]);
    return reply.code(db ? 200 : 503).send({ ok: db, database: db, cache: redis, ai: !!llm(), jobs_portal_connected: !!config.mcpUrl });
  });
  app.get("/api/me", async (req, reply) => {
    const uid = await user(req, reply);
    const [conversations, memories, resumes] = await Promise.all([
      q("SELECT id,title,updated_at,(SELECT coalesce(sum(unread),0)::int FROM missions m WHERE m.conversation_id=c.id) new_jobs FROM conversations c WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 60", [uid]),
      q("SELECT id,fact FROM memories WHERE user_id=$1 ORDER BY id DESC", [uid]),
      q("SELECT id,filename,status FROM resumes WHERE user_id=$1 AND status<>'failed' ORDER BY created_at DESC LIMIT 1", [uid])]);
    // The free server sleeps, so a daily job check that was missed runs when the user is back.
    void dueWatches(uid).then((d) => Promise.all(d.map((m) => enqueue("watch", { missionId: m.id }, `watch-${m.id}-${Math.floor(Date.now() / 600_000)}`)))).catch(() => {});
    return { conversations, memories, resume: resumes[0] ?? null, ai: !!llm(), jobs: !!config.mcpUrl };
  });
  app.post("/api/conversations", async (req, reply) => {
    const uid = await user(req, reply), id = randomUUID();
    await q("INSERT INTO conversations(id,user_id) VALUES($1,$2)", [id, uid]);
    return { id };
  });
  app.get<{ Params: { id: string } }>("/api/conversations/:id", async (req, reply) => {
    const uid = await user(req, reply);
    await ownConversation(uid, req.params.id);
    const [messages, usage, missions] = await Promise.all([
      q("SELECT m.id,role,content,meta,m.created_at,(SELECT value FROM sentiments s WHERE s.message_id=m.id AND source='human') feedback FROM messages m WHERE conversation_id=$1 ORDER BY seq", [req.params.id]), usageOf(req.params.id),
      q(`SELECT ${MISSION} FROM missions WHERE conversation_id=$1 ORDER BY created_at`, [req.params.id])]);
    await q("UPDATE missions SET unread=0 WHERE conversation_id=$1 AND unread>0", [req.params.id]);
    return { messages, usage, missions };
  });
  app.delete<{ Params: { id: string } }>("/api/conversations/:id", async (req, reply) => {
    const uid = await user(req, reply);
    await ownConversation(uid, req.params.id);
    await q("DELETE FROM conversations WHERE id=$1", [req.params.id]);
    return { ok: true };
  });

  app.post("/api/chat", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    const uid = await user(req, reply);
    const { conversationId, text } = parse(z.object({ conversationId: uuid, text: z.string().trim().min(1).max(2000) }), req.body);
    await ownConversation(uid, conversationId);
    await countChat();
    const lock = `loop:busy:${conversationId}`;
    const got = await cacheRedis.set(lock, "1", "EX", 90, "NX").catch(() => "OK");
    if (!got) throw new Bad(409, "Please wait for the current reply to finish.");
    const userMsg = randomUUID(), id = randomUUID();
    try {
      await q("INSERT INTO messages(id,conversation_id,role,content) VALUES($1,$2,'user',$3)", [userMsg, conversationId, text]);
      await q("UPDATE conversations SET updated_at=now(), title=CASE WHEN title='New chat' THEN $2 ELSE title END WHERE id=$1", [conversationId, text.slice(0, 48)]);
    } catch (e) { await cacheRedis.del(lock).catch(() => {}); throw e; }
    reply.hijack();
    const cookies = reply.getHeader("set-cookie");
    reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", ...(cookies ? { "Set-Cookie": cookies as string } : {}) });
    const send = (event: string, data: unknown) => { if (!reply.raw.destroyed) reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    send("status", "Thinking");
    try {
      // If the user closes the page, the reply still finishes and is there when they return.
      const r = await answer({ text, userId: uid, conversationId, messageId: id, emit: send });
      await q("INSERT INTO messages(id,conversation_id,role,content,meta) VALUES($1,$2,'assistant',$3,$4)", [id, conversationId, r.content, JSON.stringify(r.meta)]);
      send("done", { id, content: r.content, meta: r.meta, usage: await usageOf(conversationId) });
      enqueue("mood", { messageId: id, conversationId }, `mood-${id}`).catch(() => console.error("queue unavailable: mood skipped"));
    } catch (e) {
      console.error("chat failed:", (e as Error).message);
      send("error", "I could not finish this reply. Please send it again.");
    } finally {
      await cacheRedis.del(lock).catch(() => {});
      reply.raw.end();
    }
  });
  app.post("/api/feedback", async (req, reply) => {
    const uid = await user(req, reply);
    const { messageId, value } = parse(z.object({ messageId: uuid, value: z.enum(["happy", "neutral", "not_happy"]) }), req.body);
    const ok = await q("INSERT INTO sentiments(message_id,source,value) SELECT m.id,'human',$2 FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=$1 AND c.user_id=$3 AND m.role='assistant' ON CONFLICT(message_id,source) DO UPDATE SET value=$2 RETURNING 1", [messageId, value, uid]);
    if (!ok.length) throw new Bad(404, "This message was not found.");
    return { ok: true };
  });

  app.post<{ Querystring: { conversationId?: string } }>("/api/resumes", { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (req, reply) => {
    const uid = await user(req, reply), conversationId = parse(uuid, req.query.conversationId);
    await ownConversation(uid, conversationId);
    const f = await req.file();
    if (!f) throw new Bad(400, "Please choose a file.");
    const buf = await f.toBuffer(), kind = fileKind(buf), id = randomUUID();
    if (!kind) throw new Bad(415, "Please upload a PDF or Word (.docx) file.");
    await q("INSERT INTO resumes(id,user_id,conversation_id,filename,kind,file) VALUES($1,$2,$3,$4,$5,$6)", [id, uid, conversationId, (f.filename || "resume").slice(0, 120), kind, buf]);
    try { await enqueue("resume", { resumeId: id }, `resume-${id}`); }
    catch { await q("DELETE FROM resumes WHERE id=$1", [id]); throw new Bad(503, "Resume reading is not available right now. Please try again in a few minutes."); }
    return { id };
  });
  app.get<{ Params: { id: string } }>("/api/resumes/:id", async (req, reply) => {
    const uid = await user(req, reply);
    const [r] = await q("SELECT id,filename,status,error,profile FROM resumes WHERE id=$1 AND user_id=$2", [parse(uuid, req.params.id), uid]);
    if (!r) throw new Bad(404, "This resume was not found.");
    return r;
  });
  const MISSION = "id,goal,weeks,status,error,steps,result,watch_until>now() AS watching,watch_until,checked_at,new_jobs";
  app.post("/api/missions", { config: { rateLimit: { max: 3, timeWindow: "1 minute" } } }, async (req, reply) => {
    const uid = await user(req, reply);
    const { conversationId, goal, weeks } = parse(z.object({ conversationId: uuid, goal: z.string().trim().min(5).max(300), weeks: z.union([z.literal(4), z.literal(8), z.literal(12)]) }), req.body);
    await ownConversation(uid, conversationId);
    if (!config.mcpUrl) throw new Bad(503, "The jobs portal is not connected, so a mission cannot start.");
    if (!(await q("SELECT 1 FROM resumes WHERE user_id=$1 AND status='ready' LIMIT 1", [uid])).length) throw new Bad(409, "Please upload your resume first.");
    const [n] = await q("SELECT count(*) FILTER(WHERE status IN('queued','working') AND created_at>now()-interval '10 minutes')::int busy,count(*) FILTER(WHERE created_at>now()-interval '1 day')::int today FROM missions WHERE user_id=$1", [uid]);
    if (n.busy) throw new Bad(409, "Your last mission is still running.");
    if (n.today >= 10) throw new Bad(429, "You can start 10 missions a day. Please try again tomorrow.");
    await countChat(3); // about three AI calls
    const id = randomUUID(), msg = randomUUID();
    await q("INSERT INTO missions(id,user_id,conversation_id,goal,weeks,steps) VALUES($1,$2,$3,$4,$5,$6)", [id, uid, conversationId, goal, weeks, JSON.stringify(newSteps())]);
    await q("INSERT INTO messages(id,conversation_id,role,content) VALUES($1,$2,'user',$3)", [msg, conversationId, `Career Mission (${weeks} weeks): ${goal}`]);
    await q("UPDATE conversations SET updated_at=now(), title=CASE WHEN title='New chat' THEN $2 ELSE title END WHERE id=$1", [conversationId, `Mission: ${goal}`.slice(0, 48)]);
    try { await enqueue("mission", { missionId: id }, `mission-${id}`); }
    catch { await q("DELETE FROM missions WHERE id=$1", [id]); await q("DELETE FROM messages WHERE id=$1", [msg]); throw new Bad(503, "Missions are not available right now. Please try again in a few minutes."); }
    return { id };
  });
  app.get<{ Params: { id: string } }>("/api/missions/:id", async (req, reply) => {
    const uid = await user(req, reply), [m] = await q(`SELECT ${MISSION} FROM missions WHERE id=$1 AND user_id=$2`, [parse(uuid, req.params.id), uid]);
    if (!m) throw new Bad(404, "This mission was not found.");
    return m;
  });
  app.post<{ Params: { id: string } }>("/api/missions/:id/watch", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    const uid = await user(req, reply), id = parse(uuid, req.params.id), { on } = parse(z.object({ on: z.boolean() }), req.body);
    const ok = await q("UPDATE missions SET watch_until=CASE WHEN $3 THEN now()+interval '30 days' END WHERE id=$1 AND user_id=$2 AND status='ready' RETURNING 1", [id, uid, on]);
    if (!ok.length) throw new Bad(404, "This mission was not found.");
    if (on) await q("UPDATE missions SET watch_until=NULL WHERE user_id=$1 AND id<>$2", [uid, id]); // one daily search per person
    return { ok: true };
  });
  app.delete("/api/my-data", async (req, reply) => {
    const uid = await user(req, reply), what = parse(z.object({ what: z.enum(["resume", "memory"]) }), req.query).what;
    if (what === "resume") { // a mission is made from the resume, so it goes too
      await q("DELETE FROM messages WHERE meta ? 'mission' AND conversation_id IN(SELECT id FROM conversations WHERE user_id=$1)", [uid]);
      await q("DELETE FROM missions WHERE user_id=$1", [uid]);
      await q("DELETE FROM resumes WHERE user_id=$1", [uid]);
    } else await q("DELETE FROM memories WHERE user_id=$1", [uid]);
    return { ok: true };
  });

  // ---- Team dashboard ----
  const hash = (s: string) => createHash("sha256").update(s).digest();
  const admin = async (req: FastifyRequest) => { const until = Number(read(req, "loop_team")?.replace("team:", "")); if (!(until > Date.now())) throw new Bad(401, "Please sign in."); };
  app.post("/api/team/login", { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { password } = parse(z.object({ password: z.string().max(200) }), req.body);
    if (!timingSafeEqual(hash(password), hash(config.adminPassword))) throw new Bad(401, "Wrong password.");
    reply.setCookie("loop_team", `team:${Date.now() + 8 * 3600e3}`, { ...cookieOpts, maxAge: 8 * 3600 });
    return { ok: true };
  });
  const mask = (s: string | null) => s?.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]").replace(/\+?\d[\d\s-]{8,}\d/g, "[phone]") ?? null;
  app.get("/api/team/overview", { preHandler: admin }, async () => {
    const [[totals], moods, categories, stages, days, [speed], gaps, handoffs, runs, conversations, versions] = await Promise.all([
      q(`SELECT (SELECT count(*)::int FROM conversations c WHERE EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=c.id)) conversations,(SELECT count(*)::int FROM messages WHERE role='user') questions,
         (SELECT count(*)::int FROM messages WHERE role='assistant' AND (meta->>'cached')::boolean) cached,(SELECT count(*)::int FROM messages WHERE role='assistant' AND (meta->>'unknown')::boolean) unknown,
         (SELECT coalesce(sum(cost_usd),0)::float FROM llm_calls) cost,(SELECT coalesce(sum(input_tokens),0)::int FROM llm_calls) input,(SELECT coalesce(sum(output_tokens),0)::int FROM llm_calls) output,(SELECT count(*)::int FROM llm_calls WHERE cost_usd IS NULL) unpriced`),
      q("SELECT source,value,count(*)::int n FROM sentiments GROUP BY 1,2"),
      q("SELECT coalesce(category,'Not sorted yet') name,count(*)::int n FROM messages WHERE role='assistant' AND meta->>'mode' IS NOT NULL GROUP BY 1 ORDER BY 2 DESC"),
      q("SELECT stage name,sum(input_tokens)::int input,sum(output_tokens)::int output,coalesce(sum(cost_usd),0)::float cost,count(*)::int calls,round(avg(ms))::int ms FROM llm_calls GROUP BY 1 ORDER BY 4 DESC"),
      q("SELECT to_char(created_at AT TIME ZONE 'Asia/Kolkata','DD Mon') AS day,coalesce(sum(cost_usd),0)::float cost,(sum(input_tokens)+sum(output_tokens))::int tokens FROM llm_calls WHERE created_at>now()-interval '14 days' GROUP BY 1,(created_at AT TIME ZONE 'Asia/Kolkata')::date ORDER BY (created_at AT TIME ZONE 'Asia/Kolkata')::date"),
      q(`SELECT count(*)::int n,percentile_cont(0.5) WITHIN GROUP(ORDER BY (meta->>'firstMs')::float) first50,percentile_cont(0.95) WITHIN GROUP(ORDER BY (meta->>'totalMs')::float) total95,
         percentile_cont(0.5) WITHIN GROUP(ORDER BY (meta->>'totalMs')::float) FILTER(WHERE (meta->>'cached')::boolean) cached50 FROM messages WHERE role='assistant' AND meta->>'totalMs' IS NOT NULL`),
      q("SELECT g.*,(SELECT row_to_json(t) FROM (SELECT status,mode,total,passed,results FROM test_runs WHERE version_id=g.version_id ORDER BY id DESC LIMIT 1) t) run FROM gaps g ORDER BY (status IN('open','failed','testing')) DESC, times DESC, id DESC LIMIT 60"),
      q("SELECT * FROM handoffs ORDER BY (status='open') DESC,id DESC LIMIT 40"),
      q("SELECT id,version_id,mode,total,passed,status,created_at FROM test_runs ORDER BY id DESC LIMIT 10"),
      q(`SELECT c.id,c.title,c.updated_at,(SELECT count(*)::int FROM messages m WHERE m.conversation_id=c.id AND role='user') questions,(SELECT coalesce(sum(cost_usd),0)::float FROM llm_calls l WHERE l.conversation_id=c.id) cost,
         (SELECT value FROM sentiments s JOIN messages m ON m.id=s.message_id WHERE m.conversation_id=c.id AND source='human' ORDER BY m.seq DESC LIMIT 1) human,(SELECT value FROM sentiments s JOIN messages m ON m.id=s.message_id WHERE m.conversation_id=c.id AND source='ai' ORDER BY m.seq DESC LIMIT 1) ai
         FROM conversations c WHERE EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=c.id) ORDER BY c.updated_at DESC LIMIT 60`),
      q("SELECT id,status,note,created_at FROM kb_versions ORDER BY id DESC LIMIT 12")]);
    return { totals, moods, categories, stages, days, speed, handoffs, runs, versions, gaps: gaps.map((g) => ({ ...g, question: mask(g.question), topic: mask(g.topic) })), conversations: conversations.map((c) => ({ ...c, title: mask(c.title) })), ai: !!llm() };
  });
  app.get<{ Params: { id: string } }>("/api/team/conversations/:id", { preHandler: admin }, async (req) => {
    const id = parse(uuid, req.params.id);
    const m = await q("SELECT m.id,role,content,category,meta->>'totalMs' ms,(SELECT json_agg(json_build_object('source',source,'value',value,'reason',reason)) FROM sentiments s WHERE s.message_id=m.id) moods FROM messages m WHERE conversation_id=$1 ORDER BY seq", [id]);
    return { messages: m.map((x) => ({ ...x, content: mask(x.content) })), usage: await usageOf(id) };
  });
  app.post<{ Params: { id: string } }>("/api/team/gaps/:id", { preHandler: admin }, async (req) => {
    const id = parse(z.coerce.number().int(), req.params.id);
    const b = parse(z.discriminatedUnion("action", [z.object({ action: z.literal("approve"), text: z.string().trim().min(5).max(2000), outdated: z.array(z.string().max(40)).max(60).default([]) }), z.object({ action: z.literal("reject"), reason: z.string().trim().max(300) })]), req.body);
    if (b.action === "reject") {
      if (!(await q("UPDATE gaps SET status='rejected',note=$2,updated_at=now() WHERE id=$1 AND status IN('open','failed') RETURNING 1", [id, b.reason])).length) throw new Bad(409, "This item was already handled.");
      return { ok: true };
    }
    if (!(await q("UPDATE gaps SET status='testing',new_text=$2,outdated=$3,note='',version_id=NULL,updated_at=now() WHERE id=$1 AND status IN('open','failed') RETURNING 1", [id, b.text.replace(/\s+/g, " "), b.outdated])).length) throw new Bad(409, "This item was already handled.");
    try { await enqueue("kbtest", { gapId: id }, `kbtest-${id}-${Date.now()}`); }
    catch { await q("UPDATE gaps SET status='open' WHERE id=$1", [id]); throw new Bad(503, "The test worker is not available. Nothing changed."); }
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>("/api/team/handoffs/:id/close", { preHandler: admin }, async (req) => { await q("UPDATE handoffs SET status='closed' WHERE id=$1", [parse(z.coerce.number().int(), req.params.id)]); return { ok: true }; });

  const dist = resolve("dist");
  if (existsSync(dist)) await app.register(statics, { root: dist, maxAge: "1h" });
  app.setNotFoundHandler((_r, reply) => reply.code(404).send({ error: "Not found" }));
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await connectCache();
  await migrate();
  await seedKb();
  const app = await buildServer();
  await app.listen({ port: config.port, host: config.production ? "0.0.0.0" : "127.0.0.1" });
  console.log(`api ready on http://127.0.0.1:${config.port}`);
  for (const s of ["SIGTERM", "SIGINT"] as const) process.once(s, async () => { await app.close(); await closeRedis(); await pool.end(); process.exit(0); });
}
