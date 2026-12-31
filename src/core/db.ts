import pg from "pg";
import { config } from "./config.ts";

export const pool = new pg.Pool({ connectionString: config.databaseUrl || undefined, max: 10, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
pool.on("error", (e) => console.error("postgres pool:", e.message));

export type Db = pg.Pool | pg.PoolClient;
export async function q<T = any>(sql: string, args: unknown[] = [], db: Db = pool): Promise<T[]> {
  return (await db.query(sql, args as any[])).rows as T[];
}
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kb_versions(
  id serial PRIMARY KEY, status text NOT NULL CHECK(status IN('live','candidate','archived','rejected')),
  base_id int, note text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS one_live_version ON kb_versions(status) WHERE status='live';
CREATE TABLE IF NOT EXISTS kb_sections(
  version_id int NOT NULL REFERENCES kb_versions(id) ON DELETE CASCADE, key text NOT NULL, ord int NOT NULL,
  source text NOT NULL CHECK(source IN('kb','guide')), title text NOT NULL, body text NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english',title),'A')||setweight(to_tsvector('english',body),'B')) STORED,
  PRIMARY KEY(version_id,key));
CREATE INDEX IF NOT EXISTS kb_tsv ON kb_sections USING gin(tsv);
CREATE TABLE IF NOT EXISTS users(id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS memories(id serial PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, fact text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(user_id,fact));
CREATE TABLE IF NOT EXISTS conversations(id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, title text NOT NULL DEFAULT 'New chat', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS messages(
  id uuid PRIMARY KEY, conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, role text NOT NULL CHECK(role IN('user','assistant')),
  content text NOT NULL, meta jsonb NOT NULL DEFAULT '{}', category text, seq bigserial, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS messages_conv ON messages(conversation_id,seq);
CREATE TABLE IF NOT EXISTS sentiments(
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE, source text NOT NULL CHECK(source IN('human','ai')),
  value text NOT NULL CHECK(value IN('happy','neutral','not_happy')), reason text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(message_id,source));
CREATE TABLE IF NOT EXISTS llm_calls(
  id bigserial PRIMARY KEY, conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL, message_id uuid, stage text NOT NULL, model text NOT NULL,
  input_tokens int NOT NULL, cached_tokens int NOT NULL, output_tokens int NOT NULL, cost_usd numeric(14,8), ms int NOT NULL, ok boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS calls_conv ON llm_calls(conversation_id);
CREATE TABLE IF NOT EXISTS resumes(
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
  filename text NOT NULL, kind text NOT NULL, file bytea, text text, profile jsonb, status text NOT NULL DEFAULT 'queued', error text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS gaps(
  id serial PRIMARY KEY, kind text NOT NULL CHECK(kind IN('missing','conflict')), question text NOT NULL, topic text NOT NULL, times int NOT NULL DEFAULT 1,
  old_text text, new_text text, evidence text, evidence_key text, affected text[] NOT NULL DEFAULT '{}',
  outdated text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'open' CHECK(status IN('open','testing','published','rejected','failed')), note text NOT NULL DEFAULT '', version_id int, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS learned_tests(id serial PRIMARY KEY, gap_id int REFERENCES gaps(id), question text NOT NULL, expect text NOT NULL, forbid text, active boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS test_runs(id serial PRIMARY KEY, version_id int NOT NULL, mode text NOT NULL, total int NOT NULL DEFAULT 0, passed int NOT NULL DEFAULT 0, results jsonb NOT NULL DEFAULT '[]', status text NOT NULL DEFAULT 'running', created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS missions(
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  goal text NOT NULL, weeks int NOT NULL, status text NOT NULL DEFAULT 'queued' CHECK(status IN('queued','working','ready','failed')), error text,
  steps jsonb NOT NULL DEFAULT '[]', result jsonb, watch_until timestamptz, checked_at timestamptz, seen text[] NOT NULL DEFAULT '{}', new_jobs jsonb NOT NULL DEFAULT '[]', unread int NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS missions_user ON missions(user_id);
CREATE TABLE IF NOT EXISTS handoffs(id serial PRIMARY KEY, conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE, reason text NOT NULL, contact text, summary text, status text NOT NULL DEFAULT 'open', created_at timestamptz NOT NULL DEFAULT now());
`;
export async function migrate() {
  await tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(71001)"); // API and worker may start together
    await c.query(SCHEMA);
  });
}
