/** Semantic cache: reuse a saved answer when a new question means the same as an old one.
 *  Close meaning is not enough here ("Standard plan fee" and "Placement plan fee" look alike), so two checks must pass:
 *  first a word check (same kind of question, same numbers, no differing word that the documents use), then the embedding score.
 *  The word check is free, so an embedding is requested only when a match is likely. */
import { config } from "./config.ts";
import { sectionsOf, synonym, terms } from "./kb.ts";
import { embed } from "./llm.ts";
import { cacheRedis } from "./redis.ts";

const MIN_SCORE = 0.86, MAX_SAVED = 400, DAY = 86400;
const setKey = (version: number) => `loop:similar:${version}:${config.embedModel}`;
const GENERIC = new Set("alumnx ai labs lab fde program programs programme course courses much does please exactly current currently detail details info information long".split(" "));
const HINGLISH = /\b(hai|hain|kya|kab|kitn[aie]|kaise|kaun|kahan|ka|ki|ke|mein|batao|chahiye|hoga|aayega|milega)\b/i;
const language = (t: string) => (/[\u0900-\u097F]/.test(t) ? "hi" : /[\u0C00-\u0C7F]/.test(t) ? "te" : HINGLISH.test(t) ? "hinglish" : "en");
const kind = (t: string) => {
  const r: [string, RegExp][] = [["money", /how much|\b(fees?|costs?|prices?|pricing|charges)\b/i], ["when", /\b(when|date|deadline|kab)\b/i], ["who", /\b(who|whom|kaun)\b/i], ["where", /\b(where|kahan|address|located)\b/i], ["length", /how (long|many weeks)|\bduration\b/i], ["count", /how many/i], ["how", /\bhow\b|kaise/i], ["yesno", /^(is|are|do|does|did|can|will|would|has|have)\b/i]];
  return r.find(([, x]) => x.test(t))?.[0] ?? "what";
};
const numbers = (t: string) => (t.match(/\d+/g) ?? []).sort().join(",");
const negative = (t: string) => /\b(not|no|without|except|never|don'?t|doesn'?t|nahi)\b/i.test(t);
const words = (t: string) => new Set(terms(t).filter((w) => !GENERIC.has(w)).map((w) => synonym(w).replace(/(?<=\w{3})s$/, "")));

const vocab = new Map<number, Set<string>>();
async function vocabulary(version: number) {
  let v = vocab.get(version);
  if (!v) {
    v = new Set((await sectionsOf(version)).flatMap((s) => [...words(`${s.title} ${s.body}`)]));
    if (vocab.size > 4) vocab.clear();
    vocab.set(version, v);
  }
  return v;
}
export function couldMatch(a: string, b: string, known: Set<string>): boolean {
  if (language(a) !== language(b) || kind(a) !== kind(b) || numbers(a) !== numbers(b) || negative(a) !== negative(b)) return false;
  const x = words(a), y = words(b), differ = [...x].filter((w) => !y.has(w)).concat([...y].filter((w) => !x.has(w)));
  return [...x].some((w) => y.has(w)) && !differ.some((w) => known.has(w));
}
const pack = (v: number[]) => Buffer.from(new Float32Array(v).buffer).toString("base64");
const unpack = (s: string) => { const b = Buffer.from(s, "base64"); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
export const cosine = (a: ArrayLike<number>, b: ArrayLike<number>) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] ** 2; y += b[i] ** 2; } return d / (Math.sqrt(x * y) || 1); };

/** Returns the saved question with the same meaning, or null. Any failure or delay means "no match". */
export async function similarQuestion(question: string, version: number): Promise<string | null> {
  try {
    const known = await vocabulary(version), saved = await cacheRedis.hkeys(setKey(version));
    const likely = saved.filter((s) => s !== question && couldMatch(question, s, known)).slice(0, 8);
    if (!likely.length) return null;
    const [mine, vectors] = await Promise.all([embed(question, 700), cacheRedis.hmget(setKey(version), ...likely)]);
    if (!mine) return null;
    const best = likely.map((s, i) => ({ s, score: vectors[i] ? cosine(mine, unpack(vectors[i]!)) : 0 })).sort((a, b) => b.score - a.score)[0];
    return best.score >= MIN_SCORE ? best.s : null;
  } catch { return null; }
}
/** Runs after the reply is sent, so it never slows a user. */
export async function rememberQuestion(question: string, version: number) {
  try {
    if ((await cacheRedis.hlen(setKey(version))) >= MAX_SAVED) return;
    const v = await embed(question, 5000);
    if (v) { await cacheRedis.hset(setKey(version), question, pack(v)); await cacheRedis.expire(setKey(version), DAY); }
  } catch { /* only a cache */ }
}
