import { GoogleGenAI, ThinkingLevel, type Content, type FunctionCall, type Part } from "@google/genai";
import { config } from "./config.ts";
import { q } from "./db.ts";
import { costUsd } from "./pricing.ts";

export type CallInfo = { stage: string; conversationId?: string | null; messageId?: string | null };
export type Tool = { name: string; description: string; parameters: object };
export type Turn = { text: string; calls: FunctionCall[]; content: Content };
export interface Llm {
  stream(o: { model: string; system: string; contents: Content[]; tools?: Tool[]; info: CallInfo; signal?: AbortSignal; onText?: (t: string) => void }): Promise<Turn>;
  json<T>(o: { model: string; system: string; prompt: string; schema: object; info: CallInfo }): Promise<T>;
}
export class LlmUnavailable extends Error {}

type Usage = { promptTokenCount?: number; cachedContentTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; toolUsePromptTokenCount?: number } | undefined;
export async function record(info: CallInfo, model: string, u: Usage, ms: number, ok: boolean) {
  const input = (u?.promptTokenCount ?? 0) + (u?.toolUsePromptTokenCount ?? 0), cached = u?.cachedContentTokenCount ?? 0;
  const output = (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0);
  await q("INSERT INTO llm_calls(conversation_id,message_id,stage,model,input_tokens,cached_tokens,output_tokens,cost_usd,ms,ok) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    [info.conversationId ?? null, info.messageId ?? null, info.stage, model, input, cached, output, costUsd(model, input, cached, output), Math.round(ms), ok]).catch((e) => console.error("usage not saved:", e.message));
}
const temporary = (e: any) => [429, 500, 502, 503, 504].includes(e?.status) || /timeout|ECONN|fetch failed/i.test(String(e?.message));
const thinking = (m: string) => ({ thinkingLevel: /lite/.test(m) ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW });

/** How long Gemini asks us to wait after a rate limit, in ms. */
const waitFor = (e: any) => Math.min(65, Number(/retryDelay\W+(\d+)/.exec(String(e?.message))?.[1] ?? 20) + 1) * 1000;
/** A person is waiting: ms of silence before a second model starts (then a third try), before a model is given up, and after which no other is started. */
const LIMITS = { hedge: 1100, hedgeDeep: 2500, third: 1200, first: 6000, noMoreAfter: 6000 };
export class Gemini implements Llm {
  constructor(private ai: Pick<GoogleGenAI, "models"> = new GoogleGenAI({ apiKey: config.geminiKey }), private limits = LIMITS) {}
  private restUntil = new Map<string, number>();
  private async attempt<T>(info: CallInfo, model: string, run: (seen: (u: Usage) => void, started: () => void) => Promise<T>, userStop?: AbortSignal): Promise<T> {
    const patient = info.stage === "kb_test"; // nobody is waiting, so tests sit out the rate limit
    for (let n = 0; ; n++) {
      const t = performance.now();
      let usage: Usage, begun = false;
      try {
        const r = await run((u) => (usage = u ?? usage), () => (begun = true));
        await record(info, model, usage, performance.now() - t, true);
        return r;
      } catch (e: any) {
        await record(info, model, usage, performance.now() - t, false);
        if (userStop?.aborted) throw e;
        const slow = e?.name === "AbortError" || e?.name === "TimeoutError"; // our own time limit
        const limited = e?.status === 429;
        if (!begun && patient && n < 6 && (slow || temporary(e))) { await new Promise((r) => setTimeout(r, limited ? waitFor(e) + Math.random() * 4000 : 3000)); continue; }
        if (!begun && !slow && !limited && n < 1 && temporary(e)) { await new Promise((r) => setTimeout(r, 400)); continue; }
        this.restUntil.set(model, Date.now() + (limited ? waitFor(e) : model === config.deepModel ? 600_000 : slow ? 15_000 : temporary(e) ? 5_000 : 0));
        throw new LlmUnavailable(slow ? "too slow" : String(e?.status ?? "error"));
      }
    }
  }
  /** Tries the chosen model, then the backups. A model that just failed rests, so the next user does not wait for it. */
  private async chain<T>(info: CallInfo, model: string, run: (m: string) => Promise<T>): Promise<T> {
    if (info.stage === "kb_test") return run(model); // a test result must belong to one model
    const all = [...new Set([model, config.lightModel, ...config.backupModels])], ready = all.filter((m) => (this.restUntil.get(m) ?? 0) < Date.now());
    // All resting: give the one that is ready soonest a single short try.
    const list = ready.length ? ready : [...all].sort((a, b) => this.restUntil.get(a)! - this.restUntil.get(b)!).slice(0, 1);
    for (let i = 0; ; i++) {
      try { return await run(list[i]); }
      catch (e) { if (!(e instanceof LlmUnavailable) || i === list.length - 1) throw e; }
    }
  }
  /** Gemini usually starts within 2 seconds or hangs. So if a model is silent, start the next one beside it:
   *  the first to answer wins and the other is stopped. */
  stream(o: Parameters<Llm["stream"]>[0]): Promise<Turn> {
    if (o.info.stage === "kb_test") return this.once(o, 20_000, () => true); // a test result must belong to one model
    const rest = (m: string) => this.restUntil.get(m) ?? 0;
    const all = [...new Set([o.model, config.lightModel, ...config.backupModels])], ready = all.filter((m) => rest(m) < Date.now());
    const list = ready.length ? ready : [...all].sort((a, b) => rest(a) - rest(b)).slice(0, 1);
    // Measured: a slow call usually stays slow, but a second call to the same model often answers in under a second.
    const quick = list[0] === config.deepModel ? list[1] : list[0];
    if (quick) list.splice(list.indexOf(quick) + 1, 0, quick);
    const began = Date.now(), running = new Map<number, AbortController>();
    return new Promise<Turn>((resolve, reject) => {
      let next = 0, winner = -1, timer: NodeJS.Timeout | undefined;
      const launch = () => {
        clearTimeout(timer);
        if (winner >= 0 || next >= list.length || Date.now() - began > this.limits.noMoreAfter) return false;
        const id = next++, model = list[id], stop = new AbortController();
        running.set(id, stop);
        timer = setTimeout(launch, model === config.deepModel ? this.limits.hedgeDeep : id === 0 ? this.limits.hedge : this.limits.third); // the bigger model needs longer to think
        const first = () => {
          if (winner >= 0) return winner === id;
          winner = id; clearTimeout(timer);
          for (const [k, c] of running) if (k !== id) { if (list[k] !== model) this.restUntil.set(list[k], Date.now() + (list[k] === config.deepModel ? 600_000 : 15_000)); c.abort(); }
          return true;
        };
        this.once({ ...o, model, signal: AbortSignal.any([stop.signal, ...(o.signal ? [o.signal] : [])]) }, this.limits.first, first).then(resolve, (e) => {
          running.delete(id);
          if (winner === id || o.signal?.aborted) { clearTimeout(timer); return reject(e); }
          if (winner < 0 && !launch() && !running.size) reject(e);
        });
        return true;
      };
      launch();
    });
  }
  private once(o: Parameters<Llm["stream"]>[0], firstMs: number, isFirst: () => boolean) {
    return this.attempt<Turn>(o.info, o.model, async (seen, started) => {
      const first = new AbortController(), timer = setTimeout(() => first.abort(), firstMs);
      const signal = AbortSignal.any([AbortSignal.timeout(30_000), first.signal, ...(o.signal ? [o.signal] : [])]);
      const res = await this.ai.models.generateContentStream({ model: o.model, contents: o.contents, config: {
        systemInstruction: o.system, abortSignal: signal, maxOutputTokens: 2048, thinkingConfig: thinking(o.model),
        ...(o.tools?.length ? { tools: [{ functionDeclarations: o.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }] } : {}) } });
      const parts: Part[] = [];
      let text = "";
      for await (const c of res) {
        clearTimeout(timer);
        seen(c.usageMetadata);
        for (const p of c.candidates?.[0]?.content?.parts ?? []) {
          if (!isFirst()) throw new DOMException("Another model answered first", "AbortError");
          parts.push(p); // kept whole: Gemini needs its thought signatures back with tool results
          if (p.text && !p.thought) { started(); text += p.text; o.onText?.(p.text); }
        }
      }
      return { text, calls: parts.flatMap((p) => (p.functionCall ? [p.functionCall] : [])), content: { role: "model", parts } };
    }, o.signal);
  }
  json<T>(o: Parameters<Llm["json"]>[0]) {
    return this.chain(o.info, o.model, (model) => this.attempt<T>(o.info, model, async (seen) => {
      const r = await this.ai.models.generateContent({ model, contents: o.prompt, config: { systemInstruction: o.system, abortSignal: AbortSignal.timeout(45_000), maxOutputTokens: 4096, thinkingConfig: thinking(model), responseMimeType: "application/json", responseJsonSchema: o.schema } });
      seen(r.usageMetadata);
      return JSON.parse(r.text ?? "") as T;
    }));
  }
}
/** Turns a question into numbers for the semantic cache. Returns null when slow or unavailable. */
let embedder: ((text: string, ms: number) => Promise<number[] | null>) | null = null;
export const setEmbedder = (f: typeof embedder) => { embedder = f; }; // tests only
const embedAi = config.geminiKey ? new GoogleGenAI({ apiKey: config.geminiKey }) : null;
export async function embed(text: string, ms: number): Promise<number[] | null> {
  if (embedder) return embedder(text, ms);
  if (!embedAi) return null;
  const t = performance.now();
  try {
    const r = await embedAi.models.embedContent({ model: config.embedModel, contents: text, config: { taskType: "SEMANTIC_SIMILARITY", outputDimensionality: 768, abortSignal: AbortSignal.timeout(ms) } });
    return r.embeddings?.[0]?.values ?? null;
  } catch (e: any) { console.error("embedding skipped:", e?.status ?? e?.name, Math.round(performance.now() - t), "ms"); return null; }
}
/** null when no key is set. Callers then use the simpler path that needs no AI. */
let current: Llm | null = config.geminiKey ? new Gemini() : null;
export const llm = () => current;
export const setLlm = (l: Llm | null) => { current = l; }; // tests only
