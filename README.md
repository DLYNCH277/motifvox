# Motifvox

Motifvox is a voice-first marketing assistant that lives inside TeamShared. It learns a brand's voice, drafts posts, and waits for a person to approve them. It never posts on its own. You copy the approved text and post it yourself.

## Add Motifvox to your TeamShared

You need a TeamShared org and a TeamShared API key. The key is a bearer token that starts with `tsk_`.

A `tsk_` key issued as an agent seat does not have org admin. It can run the dry run below. `install --apply` returns `forbidden` with that key. The tool is working. A real install needs an org admin, for example installing through the TeamShared connector while signed in as the org owner.

### Get the code

On your computer, with Node 22 or newer:

```bash
git clone https://github.com/DLYNCH277/motifvox.git && cd motifvox
npm install
cp .env.example .env
```

Put the key in `.env` as `TEAMSHARED_API_KEY`. For your own org, set `TEAMSHARED_MCP_URL` to `https://teamshared.com/mcp`. To pin one org, use `https://teamshared.com/o/ORG_SLUG/mcp`.

See the plan before anything is written:

```bash
npm run motifvox -- install
```

That dry run asks TeamShared to check the agent spec and prints TeamShared's answer. If TeamShared rejects the spec, the command stops and nothing is written. The plan lists the agent, the skills, the playbooks, and a weekly routine that stays off. When it looks right:

```bash
npm run motifvox -- install --apply
```

What gets created:

- An agent named **Motifvox** on the Agents page. People message it from Inbox > New message.
- Skills on the Skills page: onboard, draft, review, results, and listen.
- Two playbooks on the Playbooks page, each with a Launch run button: `motifvox-onboard-brand` and `motifvox-weekly-drafts`.
- A weekly routine that is off until you turn it on.

The install sets a spend cap of $5 per month. A cap of $0 blocks every run. Change the cap with `--budget 5` (or another amount) on the same command.

Listening to X is optional. In Settings > Security > Vault, add a secret named `X_BEARER_TOKEN` and grant it to the Motifvox agent. Do not paste the token into chat. Without it, Motifvox says listening is unavailable.

## How to use it

**Onboard a brand.** In Inbox, choose New message and write to Motifvox. Ask it to learn a brand, and answer its questions (who it is for, the offer, how posts should sound, words to avoid, and a couple of examples). Or open Playbooks and click Launch run on `motifvox-onboard-brand`.

**Draft.** Message Motifvox, for example: "Draft 3 posts for Harbor about a leak that started after dinner." You get two or three posts, each with a different shape. Single posts unless you ask for a thread. Or click Launch run on `motifvox-weekly-drafts`. That run first asks what actually happened this week. If you have nothing, it uses the facts you have used least.

Each saved draft shows a gate: a fact from your list, a first line about the reader, one idea, no banned phrases, and the length. A failed draft is dropped.

**Approve, edit, or reject.** Each draft is a Work item of type approval. Open Work, read the text and the lint score, and approve, edit, or reject it there. Approve only marks the draft ready. Copy the text and post it yourself. Motifvox does not post it.

**Record results.** Message Motifvox with the numbers you actually have, such as "The Tuesday leak post got 2 signups and 1 lead. Likes were not recorded." A missing number stays "not recorded". A real zero stays zero.

**Tag a rejection.** When you turn a draft down, add one tag: generic, off-voice, untrue, wrong angle, or too long. The third time the same tag shows up, Motifvox adds one plain rule with an example.

**Weekly routine.** Turn it on with `npm run motifvox -- install --apply --routine`. Turn it off with `npm run motifvox -- install --apply` (the routine stays, disabled) or `npm run motifvox -- uninstall --apply`.

## Cost and safety

A draft run is one short pass on a small model plus about 15 TeamShared tool calls, not the 60-plus calls an early live run used. On a mini model that is typically a few cents. The default cap is $5 per month, which covers many of those runs. Exact router prices were not measured here.

When Motifvox runs as an agent inside TeamShared, it uses TeamShared's model router. Those runs need router credits in the TeamShared org. `insufficient_credits` means the org is out of router credits. That is separate from `LLM_API_KEY`, which only the CLI uses when you run commands such as `draft` on your computer.

Motifvox never posts, publishes, or sends mail. `message_send` only replies in the TeamShared Inbox. The org soul is not used as the brand voice. Voice memories are stored as notes, not preferences, because TeamShared copies preferences into the soul that every agent sees.

`npm run motifvox -- uninstall` shows the plan. `--apply` pauses the agent and turns the routine off. Skills, playbooks, memories, Work items, and Vault secrets are not deleted.

## FAQ

**Does approve post the draft?** No. You copy it and post it yourself.

**Where do replies show up?** Inbox > Messages. There is no separate chat window.

**Can I install it twice?** Yes. The second run changes only what is different.

**Who can install it?** An org admin. A `tsk_` key from an agent seat can dry-run `motifvox install`, but `install --apply` returns `forbidden` because that seat cannot change the org. Install as an org admin, for example through the TeamShared connector while signed in as the org owner.

**What if the spend cap is $0?** The agent refuses every run. Set a cap above zero.

## Add your own skill

Motifvox's skills are ordinary TeamShared skills, so you can add your own, for example a skill for LinkedIn posts or for a monthly recap.

**In TeamShared**
1. Save the skill with `memory_skill_set`: a lowercase name such as `motifvox-linkedin`, a one-line description, and the instructions as `body_md`. Start the body with the same HARD RULE block the other motifvox skills use, so it never posts.
2. An org admin attaches it to the agent with `agent_update`, slug `agent-motifvox`, and `skill_slugs` set to the full list: the existing motifvox skills plus yours. `agent_update` replaces the list, so include every skill you want to keep. Agent-seat API keys cannot do this; an org admin has to.
3. Message Motifvox and ask it to use the new skill.

**In the repo**
1. Add the skill to `SKILLS` and its name to `SKILL_NAMES` in `src/install/catalog.ts`. If it belongs to a flow, add it to that playbook's `skills` in `PLAYBOOKS` and `PLAYBOOK_DOCS`.
2. Add or adjust a test in `test/install.test.ts`, then run `npm test`.
3. Open a pull request. After it is merged, `npm run motifvox -- install` shows the plan and `install --apply` writes the new skill. Install needs an org admin.

**Suggest an improvement**
When you heavily edit or reject a draft, Motifvox can propose a rewrite of the skill it used. The proposal waits in TeamShared until a person accepts or rejects it. Nothing changes on its own.

## For developers

The same voice, drafts, and reviews are a TypeScript library and a CLI. TeamShared is the only store. There is no local-only mode. The CLI and the TeamShared agent share subjects and tags, so each can read what the other saved.

## What Phase 1 does

1. **Onboard.** A website URL, sample posts, and an optional X handle, then a 10-question interview. The result is a versioned rulebook: do and don't rules, banned words and phrases, an on-voice / off-voice pair, plus audience and offer notes.
2. **Learn from edits.** An edit or a rejection writes a new rulebook version and records which draft it came from.
3. **Remember.** TeamShared is the only store for the rulebook, drafts, reviews, listens, and results. A turn opens a session, then `context_prepare`, then `context_commit`. Record saves use `memory_remember`. If TeamShared is not configured or cannot be reached, every command except `doctor` stops before it writes anything.
4. **Listen on X.** Read-only recent search and user timelines. Posts are clustered into themes and pain points and saved to memory. Reddit is out of scope.
5. **Draft.** Single posts and short threads for one angle, checked by a linter that flags banned words, off-voice patterns, and length, and scores the draft.
6. **Review.** Approve, edit, or reject. There is no auto-publish path.
7. **Results.** Record signups, leads, and likes against the draft's angle. Signups and leads sort ahead of likes. Phase 1 stores them and shows them back at draft time. It does not yet rewrite the voice from outcomes.

## Library layout

```
src/voice        interview, rulebook, linter, learning
src/memory       MemoryAdapter and the TeamShared MCP client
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

Node 22 or newer. Fill in `TEAMSHARED_MCP_URL` and `TEAMSHARED_API_KEY` before any command other than `doctor`.

```bash
git clone https://github.com/DLYNCH277/motifvox.git && cd motifvox
npm install
cp .env.example .env
npm test
npm run motifvox -- doctor
```

With TeamShared configured:

```bash
npm run motifvox -- onboard \
  --brand harbor \
  --answers examples/onboarding-answers.json \
  --samples examples/sample-posts.txt
```

Then:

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

A later onboard stores the next rulebook version in TeamShared. It does not replace version 1. Page text from a website is kept as untrusted notes, not as a voice rule. The fetch checks the host, then connects to those addresses and refuses the socket if it lands somewhere else. Redirects are checked one hop at a time. Loopback, private, link-local, and carrier-grade NAT addresses are refused.

## Environment

Copy `.env.example`. Blank values are ignored. Do not commit `.env`.

| Variable | Required | Purpose |
| --- | --- | --- |
| `MOTIFVOX_BRAND_ID` | no | Default for `--brand` |
| `LLM_API_KEY` | for `draft` | Bearer token for the CLI's model host. Not used by the agent inside TeamShared |
| `LLM_BASE_URL` | no | Any OpenAI-compatible host. Default `https://api.openai.com/v1` |
| `LLM_MODEL` | no | Default `gpt-4o-mini` |
| `X_BEARER_TOKEN` | for `listen` | X API v2 app-only bearer. Reads only |
| `TEAMSHARED_MCP_URL` | yes, except `doctor` | Streamable HTTP endpoint. `https://teamshared.com/mcp`, or `https://teamshared.com/o/ORG_SLUG/mcp` to pin one org |
| `TEAMSHARED_API_KEY` | yes, except `doctor` | Bearer token. It starts with `tsk_` and is sent only as `Authorization` |
| `MOTIFVOX_NAMESPACE` | no | TeamShared container, for example `project:motifvox` |
| `MOTIFVOX_GITHUB` | no | `owner/repo` tag on memories |
| `MOTIFVOX_REPO` | no | Workspace slug tag |
| `MOTIFVOX_AGENT` | no | Leave unset. The API key's agent owns the session. Setting a different name is rejected |
| `MOTIFVOX_WORK_PARENT_ID` | no | When set, approve also opens a TeamShared `external_send` gate. The gate does not post |

`LLM_BASE_URL` can point at any OpenAI-compatible host, including a free or local model. Ollama's OpenAI-compatible endpoint is `http://127.0.0.1:11434/v1`. OpenRouter is `https://openrouter.ai/api/v1`. The CLI still needs `LLM_API_KEY` set to whatever that host accepts.

```bash
LLM_BASE_URL=http://127.0.0.1:11434/v1
LLM_MODEL=llama3.2
```

`motifvox doctor` prints `set` or `missing` and does not echo secret values.

The TeamShared URL is Streamable HTTP. Motifvox posts `initialize` with protocol `2025-03-26`, `Authorization: Bearer`, and `Accept: application/json, text/event-stream`. The server answers `200` with an `mcp-session-id` header. The body may be plain JSON or an SSE frame (`event: message`, then `data:`). Motifvox then posts `notifications/initialized`. Every later request sends `Mcp-Session-Id`. A call without that header is HTTP 400, `Missing session ID`. If a later call says the session is missing or expired, Motifvox opens a new session once and retries that call once.

### TeamShared tools this build calls

| When | Tool |
| --- | --- |
| Before a turn | `memory_session_open`, then `context_prepare` with `enrich: false`, then `memory_skill_get` for `motifvox-voice-<brand>` and `motifvox-voice` |
| After a turn | `context_commit`. Facts on that call are stored by TeamShared. Motifvox does not write them again |
| When a rulebook, draft, listen snapshot, review, or result is saved | `memory_remember` |
| When a record is read back | `memory_recall` by exact subject, or by tags for a list. `k` is explicit. There is no next page |
| When a recall body is shortened for size | `context_retrieve` with the returned ref |
| `motifvox agent register` | `agent_create` |
| Approve, only if `MOTIFVOX_WORK_PARENT_ID` is set | `request_gated_approval` with gate `external_send` |
| `motifvox review external --decision reject\|skip` | `review_decide` |

Accepting a TeamShared review is not implemented. Accept can run a held tool call, and Phase 1 does not run external actions.

TeamShared is the source of truth. Motifvox does not keep a SQLite database. Each record is a TeamShared memory with a lowercase subject and tags (`motifvox`, `brand:<id>`, and the kind). Writing the same subject again supersedes the old row. Recall without `include_superseded` returns the active row. Rows have `created_at` and no `updated_at`. If more than one active row comes back, Motifvox keeps the newest `created_at`.

A recall hit is kept only when the subject, brand tag, and kind belong to the brand that was asked for. `filter_relaxed: true` means the filter matched nothing, so the whole reply is ignored. Work items and working-memory turns are ignored. Motifvox does not ask for `scope: ["all"]`.

`memory_recall` has no cursor or offset, and `k` cannot be more than 50. Lists ask for 50. A full page of 50 is a warning, and Motifvox also reads the brand index. Recall text is shortened. A compressed reply carries `_teamshared.ref`. `context_retrieve` returns that payload as a JSON string, and `memory_get` (at most 25 ids at a time) returns the full record. `:latest` stores a small pointer, not a second copy of the rulebook, because identical content is merged across subjects. Motifvox counts merged and superseded versions so it does not reuse a version number.

`context_prepare` can return the org's soul and other notes. Those are not put in a brand prompt. Drafts are single posts unless you pass `--threads`. Page text is decoded, including numeric HTML entities, before it is stored.

Rulebook versions are separate subjects. `:latest` is written from the highest version that is actually stored, so a failed follow-up write cannot hide a newer version behind an older pointer. Listings also read the brand index. The MCP client only calls the tools in the table above, and it refuses a tool whose name would send or post. X, the model, and TeamShared calls time out. Scraped page text and X excerpts go in a delimited untrusted block of the user message. A missing signup, lead, or like stays "not recorded" in the angle totals. An X body with no `data` array is an error, not zero posts.

A turn opens a session, prepares with `enrich: false` (Motifvox loads the brand itself), then commits. Facts passed to `context_commit` are already saved. Motifvox does not call `memory_remember` for those same facts.

`doctor` is the only command that runs without TeamShared. It reports whether the URL and key are set, and whether a configured server can be reached, and it does not print those secrets. Every other command stops with a clear error, before any write, if either value is missing or TeamShared cannot be reached.

Tests talk to a mock TeamShared, not live keys (`npm test`). With real keys, the same CLI commands above store the brand in TeamShared.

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

**Web app.** Call `loadConfig`, `createMemory`, `onboard`, `generateDrafts`, and `ApprovalQueue` from server actions or route handlers. Keep the queue on the server. Do not add a client-side publish button that talks to X. The rulebook comes back from TeamShared.

**MCP connector.** Wrap the same functions as tools: onboard, listen, draft, review, results. Do not register a post tool. If a host wants a human gate, keep using `request_gated_approval` and leave the actual send outside Motifvox until a later phase designs it.

**Learning from results.** `summarizeOutcomes` already sorts angles by signups, then leads, then likes. A later phase can turn that summary into rulebook changes. Phase 1 only feeds the summary back into the draft prompt.

## Development

```bash
npm run lint
npm test
npm run build
```

Lint is `tsc --noEmit` plus ESLint. Tests are Vitest. CI runs lint, test, and build on Node 22.

The end-to-end test onboards, listens with a fake X client, drafts with a scripted model, edits, approves, rejects, and records results against a mock TeamShared. No test calls a live LLM, the live X API, or a live TeamShared server.

## Phase 1 boundaries

- No posting, liking, following, or deleting on X.
- No package publish. The package is `"private": true`.
- No hosted Motifvox server. People use the Motifvox agent inside TeamShared.
- Website fetch strips tags from one page. It is not a crawler.
- Outcome numbers do not yet change the rules by themselves.
- X reads are a single page, with no backfill.
