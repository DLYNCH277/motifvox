# Motifvox

Motifvox is a voice-first marketing assistant. It keeps a falsifiable voice rulebook, remembers what was drafted and what a person changed, and drafts X posts for review. Phase 1 never posts. Approve means **ready-to-post**. A person posts by hand.

TeamShared is the optional memory backend. Motifvox is the product.

The core is a TypeScript library. A later web app (Next.js on Vercel) and a public MCP connector can import it. They should not grow a second copy of the voice, queue, or memory code.

## What Phase 1 does

1. **Onboard.** A website URL, sample posts, and an optional X handle, then a 10-question interview. The result is a versioned rulebook: do and don't rules, banned words and phrases, an on-voice / off-voice pair, plus audience and offer notes.
2. **Learn from edits.** An edit or a rejection writes a new rulebook version and records which draft it came from.
3. **Remember.** `context_prepare` runs before a generation turn. `context_commit` and `memory_remember` run after. Development and tests use a local SQLite working copy instead of TeamShared.
4. **Listen on X.** Read-only recent search and user timelines. Posts are clustered into themes and pain points and saved to memory. Reddit is out of scope.
5. **Draft.** Single posts and short threads for one angle, checked by a linter that flags banned words, off-voice patterns, and length, and scores the draft.
6. **Review.** Approve, edit, or reject. There is no auto-publish path.
7. **Results.** Record signups, leads, and likes against the draft's angle. Signups and leads sort ahead of likes. Phase 1 stores them and shows them back at draft time. It does not yet rewrite the voice from outcomes.

## Library layout

```
src/voice        interview, rulebook, linter, learning
src/memory       MemoryAdapter, SQLite, TeamShared MCP client
src/listen       X API v2 reads and clustering
src/draft        LlmProvider and OpenAI-compatible client
src/approval     human queue
src/results      outcome stub
src/cli          onboard, listen, draft, review, results
```

```mermaid
flowchart LR
  CLI[CLI] --> Core[Motifvox core]
  Web[Future web app] --> Core
  Connector[Future MCP connector] --> Core
  Core --> Local[(SQLite working copy)]
  Core --> TS[TeamShared MCP]
  Core --> X[X API v2 reads]
  Core --> LLM[OpenAI-compatible LLM]
```

Import the public surface from the package root:

```ts
import {
  createMemory,
  loadConfig,
  onboard,
  listenToMarket,
  generateDrafts,
  ApprovalQueue,
  recordOutcome,
  lintPosts,
} from "motifvox";
```

`ApprovalQueue` has `list`, `approve`, `edit`, and `reject`. It does not have a publish method. The future connector should expose those review actions and should not add a tool that posts.

## Setup

Node 22.5 or newer. Local memory uses Node's built-in SQLite, which still needs `--experimental-sqlite`. The npm scripts set that flag. Running `node dist/cli/main.js` directly re-executes itself with the flag.

```bash
npm install
cp .env.example .env
npm test
npm run motifvox -- doctor
```

Onboard without any API keys:

```bash
npm run motifvox -- onboard \
  --brand harbor \
  --answers examples/onboarding-answers.json \
  --samples examples/sample-posts.txt
```

Then, once keys are present:

```bash
npm run motifvox -- listen --brand harbor --keywords "voice, memory" --accounts "somehandle"
npm run motifvox -- draft --brand harbor --angle "why posts drift between sessions"
npm run motifvox -- review list --brand harbor
npm run motifvox -- review edit --id dft_... --text "Replacement copy."
npm run motifvox -- review approve --id dft_...
npm run motifvox -- results record --draft dft_... --signups 2 --leads 1 --likes 4
npm run motifvox -- results list --brand harbor
```

`--json` prints the underlying record. Interactive onboard (no `--answers`) asks the ten questions in a terminal.

Rulebook versions are rows in SQLite and JSON files at `.motifvox/brands/<brand>/rulebook-vN.json`. A later onboard stores the next version. It does not replace version 1. Page text from a website is kept as untrusted notes, not as a voice rule. The fetch follows redirects one hop at a time and refuses loopback, private, link-local, and carrier-grade NAT addresses.

## Environment

Copy `.env.example`. Blank values are ignored. Do not commit `.env`.

| Variable | Required | Purpose |
| --- | --- | --- |
| `MOTIFVOX_MEMORY` | no | `local` (default) or `teamshared` |
| `MOTIFVOX_DATA_DIR` | no | Working copy directory. Default `.motifvox` |
| `MOTIFVOX_BRAND_ID` | no | Default for `--brand` |
| `LLM_API_KEY` | for `draft` | OpenAI-compatible bearer token |
| `LLM_BASE_URL` | no | Default `https://api.openai.com/v1` |
| `LLM_MODEL` | no | Default `gpt-4o-mini` |
| `X_BEARER_TOKEN` | for `listen` | X API v2 app-only bearer. Reads only |
| `TEAMSHARED_MCP_URL` | for TeamShared | Streamable HTTP MCP endpoint |
| `TEAMSHARED_API_KEY` | for TeamShared | Bearer token. Sent only as `Authorization` |
| `MOTIFVOX_NAMESPACE` | no | TeamShared container, for example `project:motifvox` |
| `MOTIFVOX_GITHUB` | no | `owner/repo` tag on memories |
| `MOTIFVOX_REPO` | no | Workspace slug tag |
| `MOTIFVOX_AGENT` | no | Agent label. Default `motifvox` |
| `MOTIFVOX_WORK_PARENT_ID` | no | When set, approve also opens a TeamShared `external_send` gate. The gate does not post |

`motifvox doctor` prints `set` or `missing` and does not echo secret values.

### TeamShared tools this build calls

| When | Tool |
| --- | --- |
| Before drafting or another turn | `context_prepare`, then `memory_skill_get` for `motifvox-voice-<brand>` and `motifvox-voice` |
| After a turn | `context_commit` |
| When a rulebook, draft, listen snapshot, review, or result is saved | `memory_remember` |
| When a fresh data dir has to reload | `memory_recall` by exact subject |
| `motifvox agent register` | `agent_create` |
| Approve, only if `MOTIFVOX_WORK_PARENT_ID` is set | `request_gated_approval` with gate `external_send` |
| `motifvox review external --decision reject\|skip` | `review_decide` |

Accepting a TeamShared review is not implemented. Accept can run a held tool call, and Phase 1 does not run external actions.

The SQLite file remains the working copy in TeamShared mode so drafts and rulebook versions stay addressable. Writes go to TeamShared first and the working copy second. If TeamShared rejects the write, the working copy is left as it was, so this directory cannot claim a turn that a fresh directory would not see. If the working copy fails after TeamShared accepted the write, the next read loads the remote record again. Deletes of the data directory are reloaded from TeamShared on the next read. Listings merge the brand index with records recalled by tag, and a newer draft timestamp replaces the cached copy.

## Voice rulebook

Rules are statements a person can mark true or false on a draft ("Do not use the word unlock."). The linter evaluates a rule when it has a machine check: banned term, regex, emoji, hashtag, link, or length. Other rules are still stored and are put in the draft prompt. They are not silently dropped.

An edit extracts short phrases that disappeared from the draft and bans them, and adds a do-rule pointing at the replacement. A rejection stores the reason and any phrase the reviewer quoted or named with "don't say".

The linter starts at 100 and subtracts for each hit. `passed` means there were no error-level hits. A failing lint does not block the queue. The person still decides.

## X listening

`XApiV2Client` only sends `GET`:

- `/2/tweets/search/recent`
- `/2/users/by/username/:username`
- `/2/users/:id/tweets`

One page per source. Keywords are OR-ed and retweets are excluded. Clustering is lexical (shared terms, plus a small pain lexicon). It is not an embedding model.

## How the next phases reuse this

**Web app.** Call `loadConfig`, `createMemory`, `onboard`, `generateDrafts`, and `ApprovalQueue` from server actions or route handlers. Keep the queue on the server. Do not add a client-side publish button that talks to X. The rulebook JSON in the data dir is the same object the API should return.

**MCP connector.** Wrap the same functions as tools: onboard, listen, draft, review, results. Do not register a post tool. If a host wants a human gate, keep using `request_gated_approval` and leave the actual send outside Motifvox until a later phase designs it.

**Learning from results.** `summarizeOutcomes` already sorts angles by signups, then leads, then likes. A later phase can turn that summary into rulebook changes. Phase 1 only feeds the summary back into the draft prompt.

## Development

```bash
npm run lint
npm test
npm run build
```

Lint is `tsc --noEmit` plus ESLint. Tests are Vitest. CI runs lint, test, and build on Node 22.

The end-to-end test onboards, listens with a fake X client, drafts with a scripted model, edits, approves, rejects, and records results against the local adapter. No test calls a live LLM or the live X API.

## Phase 1 boundaries

- No posting, liking, following, or deleting on X.
- No package publish. The package is `"private": true`.
- No web UI and no hosted MCP server yet.
- Website fetch strips tags from one page. It is not a crawler.
- Outcome numbers do not yet change the rules by themselves.
- X reads are a single page, with no backfill.
