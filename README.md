# Alumnx Loop

A WhatsApp-style assistant for Alumnx AI Labs. It answers from approved documents, matches resumes to jobs on the Alumnx portal, and helps the team fix mistakes in its own Knowledge Base.

**Live app:** https://alumnx-loop.vercel.app

## The problem we found
The Knowledge Base says interns are announced by 6 January. The participant guide says 7 January. A normal chatbot repeats the old date with confidence. This one reports the conflict and suggests a fix. A person approves it, the tests run on a private copy, and the new version goes live only if they all pass.

## Run it
Needs Node.js 22 or newer and `redis-server`.
```bash
npm install
cp .env.example .env    # set SESSION_SECRET and ADMIN_PASSWORD; add the Gemini key and MCP link when you have them
npm run build && npm run dev
```
Chat: http://127.0.0.1:8090. Team dashboard: http://127.0.0.1:8090/#team. Local data is kept in `.local/`.

## Deploy
Free setup: `vercel.json` serves the web app from Vercel and forwards `/api` to Render. `render.yaml` creates the API, Postgres and Redis on Render; secrets are typed into Render and are never in this repo.
- Render's free plan has no separate worker, so `scripts/start-free.mjs` runs the API and worker as two processes on one server. On a paid plan the worker is its own service, with no code change.
- A free server sleeps after 15 quiet minutes and takes about a minute to start. The page loads at once and says it is starting.
- Free Redis is in memory only, so a Redis restart can lose waiting jobs. Free Postgres expires after 30 days.

## Parts
| Part | Job |
|---|---|
| `web/` | React chat and team dashboard |
| `src/api/` | Chat API: sessions, rate limits, streamed replies. Keeps no local state |
| `src/worker/` | Slow work from the queue: resumes, Career Missions, daily job checks, mood, Knowledge Base tests, team summaries |
| `src/core/` | Agent, search, answer check, job ranking, approval loop |

Postgres holds the main record. Redis holds the cache and the queue.

## Flowcharts
**1. The agent and its tools**
![The agent and its tools](docs/1-agent-and-tools.png)

**2. How it improves with approval**
![Improvement loop](docs/2-improvement-loop.png)

**3. Resume to jobs**
![Resume to jobs](docs/3-resume-to-jobs.png)

**4. Production design.** The free demo runs the API and worker as two processes on one server that sleeps when idle; in production they are separate, always-on services.
![Production design](docs/4-production-design.png)

**5. Career Mission and A2A**
![Career Mission and A2A](docs/5-career-mission.png)

## How answers are checked
- Each sentence is held until its numbers, dates, emails and links are found in the documents the agent read. If one is not found, the sentence is left out and the user is told.
- This does not prove that every sentence is true. The question set in `data/eval.json` checks meaning.
- If a Gemini model is slow, a second call starts beside it and the first to answer is used.
- If Gemini is down or has no key, the app shows the closest passage word for word.

## How replies are kept fast
| Part | What it does |
|---|---|
| One model call | The best sections are found in Postgres before the first call, so a simple question needs one round trip instead of two |
| Streaming | Each sentence is shown as soon as its numbers and dates are checked |
| Answer cache | A repeat question is served from Redis. The key holds the Knowledge Base version, so a fix clears old answers. Personal replies and replies such as "yesterday" are never saved |
| Semantic cache | "What is the fee" and "How much does it cost" share one answer. A word check runs before the embedding score, because "Standard fee" and "Placement fee" also score as similar |
| Two models | A rule sends simple questions to a quick model, and comparisons and plans to a bigger one |
| Prompt caching | The bigger model gets all documents, with the fixed text first, so Gemini can reuse its cached copy. Simple questions use a short prompt instead, which measured faster |
| Timeouts and retries | If a model is silent for 1.1 seconds, a second call starts beside it and the first to answer wins. A model that fails rests for a while |
| Time budget | A whole reply gets 15 seconds. After that the user keeps the checked sentences, or sees the closest approved passage |

## Career Mission
The user gives a resume and a goal, such as "AI engineer in 12 weeks". Six small steps run in the worker, with live progress in the chat:

| Step | How |
|---|---|
| Planner | AI turns the goal into job titles to search |
| Job agent and Skill agent | Run at the same time, without AI. One ranks portal jobs. The other counts which skills up to 24 real listings ask for and the resume does not show |
| Program agent | AI says if an Alumnx program is worth it. A yes needs an exact quote from an approved document that names a missing skill |
| Plan writer | AI writes one entry per week |
| Checker | Code, not AI. Skills must come from the resume, the goal or the listings. Dates, prices and links need a source. The writer gets one chance to repair, then bad items are removed |

- It took 10 to 18 seconds in our local runs, with 3 AI calls, or 4 when the plan needs a repair.
- Without AI it still shows real jobs and missing skills, with a simple plan made by rules. Without the jobs portal it stops and says why.
- If the user agrees, it looks for new jobs once a day for 30 days. It uses no AI for this and never applies. On the free server, which sleeps, a missed check runs when the user comes back.
- Deleting the resume also deletes the missions made from it.

## Other agents (A2A)
Agents of other companies can find the public card at `/.well-known/agent-card.json` and ask questions through the A2A 1.0 protocol (JSON-RPC, official SDK).
```bash
npm run a2a-demo -- https://alumnx-loop.vercel.app
```
- They get the same answers, answer check and rate limits as the chat. Each outside conversation is separate and cannot reach a web user's chats or resume.
- There is no login, so it offers only what the public chat offers. Streaming, files and stored tasks are not supported.
- Our own agents do not use A2A between them. They share one process, so a network protocol would only add delay and new ways to fail.

## Finding mistakes
The worker reads all documents once per version and reports sentences that disagree. A report is accepted only if both sentences are really in the documents and are about the same thing.

## Safety
- Only the two search tools of the jobs portal can be called. `post_job` is blocked in code and covered by a test.
- Resume files are deleted after reading. Users can delete the text too.
- A suggested fix must rest on two real sentences from the approved documents, about the same thing, and its new value must come from the participant guide. User messages cannot change the Knowledge Base.

## Tests
`npm test` uses a throwaway database, a stand-in model and a stand-in jobs portal. `npm run eval` runs the question set. Without a Gemini key it checks search only. The last full result is in `eval-results.json`.

## Known limits
- Search uses words, not meaning. If the first search misses, the agent searches again with English keywords, which adds a call.
- On a free Gemini key, models are sometimes overloaded and a first reply can take several seconds.
- Job ranking depends on what each listing says. Missing details are shown as "not stated".
- Team requests are saved in the dashboard. No email or WhatsApp message is sent.
