import { createHash, randomUUID } from "node:crypto";
import { Role, type AgentCard, type Message } from "@a2a-js/sdk";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore, JsonRpcTransportHandler, ServerCallContext, validateVersion, type AgentExecutor } from "@a2a-js/sdk/server";
import type { FastifyInstance } from "fastify";
import { answer } from "../core/agent.ts";
import { config } from "../core/config.ts";
import { q } from "../core/db.ts";
import { cacheRedis, enqueue } from "../core/redis.ts";

/** The door for agents of other companies, using the open A2A protocol (version 1.0, JSON-RPC).
 *  Each outside conversation gets its own user and chat, so it can never see a web user's chats, memory or resume. */
export const agentCard = (): AgentCard => ({
  name: "Alumnx Assistant", version: "1.0.0",
  description: "Answers questions about Alumnx AI Labs from approved documents, with sources, and searches the Alumnx jobs portal. It does not post jobs, apply for jobs or accept files.",
  supportedInterfaces: [{ url: `${config.publicUrl}/api/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" }],
  provider: undefined, documentationUrl: "https://github.com/MEGH06/alumnx-loop",
  capabilities: { streaming: false, pushNotifications: false, extensions: [], extendedAgentCard: false },
  securitySchemes: {}, securityRequirements: [], signatures: [], defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain", "application/json"],
  skills: [
    { id: "ask-alumnx", name: "Ask about Alumnx", description: "Programs, fees, dates and the Talent Hunt. Says so when the documents have no answer.", tags: ["alumnx", "programs", "fees"], examples: ["What does the AI FDE Accelerator cost?"], inputModes: [], outputModes: [], securityRequirements: [] },
    { id: "find-jobs", name: "Find jobs", description: "Searches Alumnx Jobs by role and city, and returns portal links.", tags: ["jobs", "careers"], examples: ["Find AI Engineer jobs in Hyderabad"], inputModes: [], outputModes: [], securityRequirements: [] }],
});
/** The outside agent chooses its context id, so it is mixed with our secret and can never point at a web chat. */
const own = (contextId: string, what: string) => { const h = createHash("sha256").update(`a2a:${what}:${config.sessionSecret}:${contextId}`).digest("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const part = (content: Message["parts"][number]["content"], mediaType: string) => ({ content, mediaType, filename: "", metadata: undefined });

const executor: AgentExecutor = {
  async execute(ctx, bus) {
    // Replies are single messages, not stored tasks, so there is no task list that another caller could read.
    const say = (text: string, data?: unknown) => { bus.publish(AgentEvent.message({ messageId: randomUUID(), contextId: ctx.contextId, taskId: "", role: Role.ROLE_AGENT, parts: [part({ $case: "text", value: text }, "text/plain"), ...(data ? [part({ $case: "data", value: data }, "application/json")] : [])], metadata: undefined, extensions: [], referenceTaskIds: [] })); bus.finished(); };
    const text = ctx.userMessage.parts.flatMap((p) => (p.content?.$case === "text" ? [p.content.value] : [])).join("\n").trim();
    if (!text || text.length > 2000) return say("Please send a text message of up to 2,000 characters.");
    const userId = own(ctx.contextId, "user"), conversationId = own(ctx.contextId, "chat"), id = randomUUID(), asked = randomUUID(), lock = `loop:busy:${conversationId}`;
    if (!(await cacheRedis.set(lock, "1", "EX", 90, "NX").catch(() => "OK"))) return say("Please wait for the current reply to finish.");
    try {
      await q("INSERT INTO users(id) VALUES($1) ON CONFLICT DO NOTHING", [userId]);
      await q("INSERT INTO conversations(id,user_id,title) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET updated_at=now()", [conversationId, userId, `Agent: ${text.slice(0, 40)}`]);
      await q("INSERT INTO messages(id,conversation_id,role,content) VALUES($1,$2,'user',$3)", [asked, conversationId, text]);
      const r = await answer({ text, userId, conversationId, messageId: id, outside: true });
      await q("INSERT INTO messages(id,conversation_id,role,content,meta) VALUES($1,$2,'assistant',$3,$4)", [id, conversationId, r.content, JSON.stringify({ ...r.meta, a2a: true })]);
      enqueue("mood", { messageId: id, conversationId }, `mood-${id}`).catch(() => {});
      say(r.content, { sources: r.meta.sources.map((s) => ({ title: s.title, document: s.origin })), ...(r.meta.jobs ? { jobs: r.meta.jobs.map((j) => ({ title: j.title, company: j.company, location: j.location, url: j.url })) } : {}), ...(r.meta.unknown ? { unknown: true } : {}) });
    } catch (e) { console.error("a2a failed:", (e as Error).message); say("I could not finish this reply. Please send it again."); }
    finally { await cacheRedis.del(lock).catch(() => {}); }
  },
  async cancelTask() {}, // replies are never stored as tasks
};

export function registerA2a(app: FastifyInstance, countChat: () => Promise<void>) {
  const card = agentCard(), handler = new DefaultRequestHandler(card, new InMemoryTaskStore(), executor), rpc = new JsonRpcTransportHandler(handler);
  for (const path of ["/.well-known/agent-card.json", "/api/a2a/agent-card.json"]) app.get(path, async (_r, reply) => reply.header("Cache-Control", "public, max-age=300").header("Access-Control-Allow-Origin", "*").send(card));
  app.post("/api/a2a", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, any>, version = req.headers["a2a-version"];
    try {
      const context = new ServerCallContext({ requestedVersion: typeof version === "string" ? version : undefined });
      validateVersion(context.requestedVersion, card, "JSONRPC");
      if (body.method === "SendMessage") await countChat();
      return reply.send(await rpc.handle(body, context));
    } catch (e: any) {
      if (e?.statusCode) throw e;
      return reply.send({ jsonrpc: "2.0", id: body.id ?? null, error: JsonRpcTransportHandler.mapToJSONRPCError(e) });
    }
  });
}
