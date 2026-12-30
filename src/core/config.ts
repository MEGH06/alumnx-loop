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
  chatModel: env("CHAT_MODEL", "gemini-3.5-flash-lite"),
  lightModel: env("LIGHT_MODEL", "gemini-3.5-flash-lite"),
  backupModels: env("BACKUP_MODELS", "gemini-3.1-flash-lite").split(",").map((m) => m.trim()).filter(Boolean),
  port: Number(env("PORT", "8090")),
  proxyHops: Number(env("PROXY_HOPS", "1")), // proxies in front of the API, used to find the real visitor for rate limits
  production: env("NODE_ENV") === "production",
};
export function requireConfig(...keys: (keyof typeof config)[]) {
  const missing = keys.filter((k) => !config[k]);
  if (missing.length) throw new Error(`Missing settings: ${missing.join(", ")}. See .env.example.`);
  if (keys.includes("sessionSecret") && config.sessionSecret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters.");
}
