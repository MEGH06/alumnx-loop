# Alumnx Loop

A WhatsApp-style assistant for Alumnx AI Labs. It answers from approved documents, matches resumes to jobs on the Alumnx portal, and helps the team fix mistakes in its own Knowledge Base.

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
| `src/worker/` | Slow work from the queue: resumes, mood, Knowledge Base tests, team summaries |
| `src/core/` | Agent, search, answer check, job ranking, approval loop |

Postgres holds the main record. Redis holds the cache and the queue.

## How answers are checked
- Each sentence is held until its numbers, dates, emails and links are found in the documents the agent read. If one is not found, the sentence is left out and the user is told.
- This does not prove that every sentence is true. The question set in `data/eval.json` checks meaning.
- If a Gemini model is silent for 2.5 seconds, a second model starts beside it and the first to answer is used.
- If Gemini is down or has no key, the app shows the closest passage word for word.

## Safety
- Only the two search tools of the jobs portal can be called. `post_job` is blocked in code and covered by a test.
- Resume files are deleted after reading. Users can delete the text too.
- A suggested fix must rest on two real sentences from the approved documents, about the same thing, and its new value must come from the participant guide. User messages cannot change the Knowledge Base.

## Tests
`npm test` uses a throwaway database, a stand-in model and a stand-in jobs portal. `npm run eval` runs the question set. Without a Gemini key it checks search only. The last full result is in `eval-results.json`.

## Known limits
- Search uses words, not meaning. The agent rewrites questions into English keywords to help.
- Job ranking depends on what each listing says. Missing details are shown as "not stated".
- Team requests are saved in the dashboard. No email or WhatsApp message is sent.
