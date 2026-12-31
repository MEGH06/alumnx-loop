import { createHash } from "node:crypto";
import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { config } from "./config.ts";

export const cacheRedis = new Redis(config.redisUrl || "redis://127.0.0.1:1", { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 500, retryStrategy: (n) => Math.min(n * 500, 10_000) });
cacheRedis.on("error", () => {}); // health check reports it; chat works without the cache
export const connectCache = () => cacheRedis.connect().catch(() => {});
export const redisOk = () => cacheRedis.ping().then(() => true, () => false);

export const cacheKey = (...parts: (string | number)[]) => "loop:" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export async function cacheGet<T>(key: string): Promise<T | null> {
  try { const v = await cacheRedis.get(key); return v ? (JSON.parse(v) as T) : null; } catch { return null; }
}
export async function cacheSet(key: string, value: unknown, seconds: number) {
  await cacheRedis.set(key, JSON.stringify(value), "EX", seconds).catch(() => {});
}
export type Job = { resume: { resumeId: string }; mood: { messageId: string; conversationId: string }; kbtest: { gapId: number }; summary: { handoffId: number }; mission: { missionId: string }; watch: { missionId: string } };
export const QUEUE = "loop-work";
let queue: Queue | undefined;
export async function enqueue<K extends keyof Job>(name: K, data: Job[K], id: string) {
  queue ??= new Queue(QUEUE, { connection: { url: config.redisUrl, enableOfflineQueue: false, maxRetriesPerRequest: 1 } as any });
  queue.on("error", () => {});
  await queue.waitUntilReady();
  await queue.add(name, data, { jobId: id, attempts: 3, backoff: { type: "exponential", delay: 1500 }, removeOnComplete: true, removeOnFail: { age: 7 * 86400 } });
}
export const closeRedis = async () => { await queue?.close().catch(() => {}); cacheRedis.disconnect(); };
