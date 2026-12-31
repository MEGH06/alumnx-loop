import { existsSync } from "node:fs";
if (existsSync(".env") && !process.env.VITEST) process.loadEnvFile(".env");

const env = (k: string, d = "") => process.env[k]?.trim() || d;
export const config = {
  databaseUrl: env("DATABASE_URL"),
  redisUrl: env("REDIS_URL"),
  sessionSecret: env("SESSION_SECRET"),
  adminPassword: env("ADMIN_PASSWORD"),
  geminiKey: env("GEMINI_API_KEY"),
  mcpUrl: env("ALUMNX_MCP_URL"),
  chatModel: env("CHAT_MODEL", "gemini-3.1-flash-lite"), // quick questions
  deepModel: env("DEEP_MODEL", "gemini-3.8-flash"), // comparisons and plans
  lightModel: env("LIGHT_MODEL", "gemini-3.5-flash-lite"),
  backupModels: env("BACKUP_MODELS", "gemini-3.1-flash-lite").split(",").map((m) => m.trim()).filter(Boolean),
  embedModel: env("EMBED_MODEL", "gemini-embedding-001"),
  answerBudgetMs: Number(env("ANSWER_BUDGET_MS", "15000")), // the longest a person waits for a whole reply
  port: Number(env("PORT", "8090")),
  publicUrl: env("PUBLIC_URL", env("NODE_ENV") === "production" ? "https://alumnx-loop.vercel.app" : `http://127.0.0.1:${env("PORT", "8090")}`), // shown in the A2A agent card
  production: env("NODE_ENV") === "production",
};
export function requireConfig(...keys: (keyof typeof config)[]) {
  const missing = keys.filter((k) => !config[k]);
  if (missing.length) throw new Error(`Missing settings: ${missing.join(", ")}. See .env.example.`);
  if (keys.includes("sessionSecret") && config.sessionSecret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters.");
}
