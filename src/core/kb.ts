import { readFile } from "node:fs/promises";
import { q, tx, pool, type Db } from "./db.ts";

export type Section = { key: string; ord: number; source: "kb" | "guide"; title: string; body: string };
const clean = (s: string) =>
  s.replace(/!\[[^\]]*\]\[[^\]]*\]/g, "").replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, (_, t, u) => (t === u ? u : `${t} (${u})`))
    .replace(/\*\*/g, "").replace(/\\([^\w\s])/g, "$1").replace(/^\|[\s:|-]+\|$/gm, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
const slug = (s: string) => s.toLowerCase().replace(/^[\d.\s]+/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);

/** One section per heading, so a citation points to a place a person can find. */
export function parseMarkdown(md: string, source: "kb" | "guide", startOrd = 0): Section[] {
  const out: Section[] = [];
  const path: string[] = [];
  let title = "Overview", buf: string[] = [];
  const used = new Set<string>();
  const flush = () => {
    const body = clean(buf.join("\n"));
    if (body.length > 20) {
      const base = `${source}-${slug(title) || "section"}`;
      let key = base;
      for (let i = 2; used.has(key); i++) key = `${base}-${i}`;
      used.add(key);
      out.push({ key, ord: startOrd + out.length, source, title: path.length ? path.join(" > ") : title, body });
    }
    buf = [];
  };
  for (const line of md.split("\n")) {
    const h = /^(#{1,4})\s+(.+)$/.exec(line);
    if (!h || !clean(h[2])) { buf.push(line); continue; }
    flush();
    title = clean(h[2]);
    path.length = Math.min(path.length, h[1].length - 1);
    path.push(title);
  }
  flush();
  return out;
}

async function insertSections(db: Db, version: number, sections: Section[]) {
  for (const s of sections)
    await q("INSERT INTO kb_sections(version_id,key,ord,source,title,body) VALUES($1,$2,$3,$4,$5,$6)", [version, s.key, s.ord, s.source, s.title, s.body], db);
}
export async function seedKb(dir = "data/sources") {
  const kb = parseMarkdown(await readFile(`${dir}/knowledge-base.md`, "utf8"), "kb");
  const guide = parseMarkdown(await readFile(`${dir}/participant-guide.md`, "utf8"), "guide", 1000);
  await tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(71002)");
    if ((await q("SELECT 1 FROM kb_versions LIMIT 1", [], c)).length) return;
    const [v] = await q<{ id: number }>("INSERT INTO kb_versions(status,note) VALUES('live','Original Alumnx documents') RETURNING id", [], c);
    await insertSections(c, v.id, [...kb, ...guide]);
  });
}
export async function liveVersion(): Promise<number> {
  const [v] = await q<{ id: number }>("SELECT id FROM kb_versions WHERE status='live'");
  if (!v) throw new Error("No live Knowledge Base version");
  return v.id;
}

// Words people use that the document does not.
const SYNONYMS: Record<string, string[]> = {
  price: ["fee", "cost"], prices: ["fee"], pricing: ["fee"], cost: ["fee"], costs: ["fee"], charges: ["fee"], fees: ["fee"],
  salary: ["stipend", "paid"], owner: ["founder"], ceo: ["founder"], started: ["founder", "starts"], address: ["office"], located: ["office"], location: ["office"],
  syllabus: ["curriculum"], batch: ["cohort"], timing: ["live", "session"], timings: ["live", "session"], job: ["placement"], winners: ["interns", "announced"], result: ["results", "announced"], results: ["announced"],
};
const STOP = new Set("cover covers covered include includes a an the is are was were be been do does did can could will would should i me my you your we our they their it its this that these those of in on at to for from with by and or not what when where who whom which why how much many tell about please give show want know there any if as have has had hai ka ki ke kya kab kitna kitni mujhe batao".split(" "));
export const terms = (s: string) => [...new Set((s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length > 1 && !STOP.has(t)))];

export const synonym = (w: string) => SYNONYMS[w]?.[0] ?? w;

export type Hit = Section & { rank: number; coverage: number };
/** Rare words count more than common ones like "AI". A word that appears nowhere counts most,
 *  so a question about something we do not cover gets a low coverage score.
 *  MATERIALIZED makes Postgres work out the word weights once, not again for every section. */
export async function search(query: string, version: number, limit = 5): Promise<Hit[]> {
  const words = terms(query);
  if (!words.length) return [];
  const each = words.map((w) => [w, ...(SYNONYMS[w] ?? [])].join(" | "));
  const rows = await q<Hit>(
    `WITH s AS (SELECT * FROM kb_sections WHERE version_id=$1),
     w AS MATERIALIZED (SELECT to_tsquery('english',x) tq FROM unnest($2::text[]) x),
     wt AS MATERIALIZED (SELECT tq, ln(1+(SELECT count(*) FROM s)::float/(1+(SELECT count(*) FROM s WHERE tsv @@ tq))) weight FROM w WHERE numnode(tq)>0),
     r AS (SELECT key,ord,source,title,body,
       (SELECT coalesce(sum(weight) FILTER(WHERE tsv @@ tq),0)/nullif(sum(weight),0) FROM wt) coverage,
       ts_rank_cd('{0.1,0.2,0.4,1.0}',tsv,to_tsquery('english',$3),33) density FROM s)
     SELECT key,ord,source,title,body,coverage,2*coverage+density AS rank FROM r WHERE coverage>0 ORDER BY rank DESC, ord`,
    [version, each, each.join(" | ")]);
  return [...rows.filter((r) => r.source === "kb").slice(0, limit), ...rows.filter((r) => r.source === "guide").slice(0, 3)];
}

/** Copy the live version with edits. The result is a candidate and is never shown to users. */
export async function createCandidate(edit: (s: Section[]) => Section[], note: string): Promise<number> {
  return tx(async (c) => {
    const [live] = await q<{ id: number }>("SELECT id FROM kb_versions WHERE status='live' FOR UPDATE", [], c);
    const sections = await q<Section>("SELECT key,ord,source,title,body FROM kb_sections WHERE version_id=$1 ORDER BY ord", [live.id], c);
    const [v] = await q<{ id: number }>("INSERT INTO kb_versions(status,base_id,note) VALUES('candidate',$1,$2) RETURNING id", [live.id, note], c);
    await insertSections(c, v.id, edit(sections));
    return v.id;
  });
}
/** Publishes only if nobody else published in the meantime, so one fix cannot undo another. */
export async function publish(candidate: number): Promise<boolean> {
  return tx(async (c) => {
    const [live] = await q<{ id: number }>("SELECT id FROM kb_versions WHERE status='live' FOR UPDATE", [], c);
    const [cand] = await q<{ base_id: number }>("SELECT base_id FROM kb_versions WHERE id=$1 AND status='candidate' FOR UPDATE", [candidate], c);
    if (!cand || cand.base_id !== live.id) return false;
    await q("UPDATE kb_versions SET status='archived' WHERE id=$1", [live.id], c);
    await q("UPDATE kb_versions SET status='live' WHERE id=$1", [candidate], c);
    return true;
  });
}
export const sectionsOf = (version: number) => q<Section>("SELECT key,ord,source,title,body FROM kb_sections WHERE version_id=$1 ORDER BY ord", [version], pool);
