#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { pathToFileURL } from "node:url";

import { ApprovalQueue } from "../approval/queue.js";
import { loadConfig, type MotifvoxConfig } from "../config.js";
import { generateDrafts } from "../draft/generate.js";
import { MotifvoxError } from "../errors.js";
import { listenToMarket } from "../listen/listen.js";
import { createMemory, requireTeamSharedConfig } from "../memory/create.js";
import { HttpMcpTransport, type McpTransport } from "../memory/mcp.js";
import { isTeamSharedMemory } from "../memory/teamshared.js";
import { createLlmProvider, createXReader } from "../providers.js";
import { recordOutcome, summarizeOutcomes } from "../results/tracker.js";
import type { DraftStatus, MemoryAdapter } from "../types.js";
import { onboard } from "../voice/onboard.js";
import { INTERVIEW_QUESTIONS } from "../voice/questions.js";
import { installMotifvox, uninstallMotifvox } from "../install/install.js";
import { flag, flagBool, flagList, parseArgs, type ParsedArgs } from "./args.js";
import { loadDotEnv } from "./dotenv.js";
import { parseAnswersFile, parseSamples, parseThread, readText } from "./files.js";

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  env: NodeJS.ProcessEnv;
  ask?: (prompt: string) => Promise<string>;
  /** Test hook. Production uses the TeamShared HTTP client from the environment. */
  transport?: McpTransport;
}

const HELP = `Motifvox drafts in your voice and waits for a person.

Nothing in Phase 1 posts to X or anywhere else. Approve means ready-to-post.

  motifvox onboard --brand id [--url URL] [--samples file] [--handle name] [--answers file.json]
  motifvox listen --brand id --keywords "a, b" [--accounts "name"]
  motifvox draft --brand id --angle "text" [--count 3] [--threads]
  motifvox review list --brand id [--status pending]
  motifvox review approve --id draftId [--note text]
  motifvox review edit --id draftId (--text "post" | --file thread.txt)
  motifvox review reject --id draftId --reason "why"
  motifvox review external --review-id id --decision reject|skip [--note text]
  motifvox results record --draft id [--signups n] [--leads n] [--likes n]
  motifvox results list --brand id
  motifvox rulebook show --brand id [--version n]
  motifvox install [--apply] [--budget 5] [--routine] [--cron "0 9 * * 1"] [--timezone UTC]
  motifvox uninstall [--apply]
  motifvox agent register
  motifvox doctor

Use --json for machine-readable output. Config comes from the environment (.env.example).
`;

export async function runCli(argv: string[], io: Partial<CliIo> = {}): Promise<number> {
  const stdout = io.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = io.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const env = io.env ?? process.env;
  const ask = io.ask;
  const full: CliIo = {
    stdout,
    stderr,
    env,
    ...(ask ? { ask } : {}),
    ...(io.transport ? { transport: io.transport } : {}),
  };
  try {
    const args = parseArgs(argv);
    if (args.help || args.command.length === 0) {
      stdout(HELP);
      return args.command.length === 0 && !args.help ? 1 : 0;
    }
    const config = loadConfig(env);
    if (flag(args, "data-dir")) {
      throw new MotifvoxError(
        "config",
        "The data directory option was removed. TeamShared stores the brand. Nothing was written.",
      );
    }
    await dispatch(args, config, full);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`${message}\n`);
    return 1;
  }
}

async function dispatch(args: ParsedArgs, config: MotifvoxConfig, io: CliIo): Promise<void> {
  const [group, action] = args.command;
  const json = flag(args, "json") !== undefined;
  if (group === "doctor") {
    io.stdout(`${await doctorReport(config, io)}\n`);
    return;
  }
  if (group === "install") {
    const mcp = mcpFor(config, io);
    if (mcp.connect) await mcp.connect();
    const result = await installMotifvox(mcp, {
      apply: flagBool(args, "apply"),
      ...(flag(args, "budget") ? { budgetUsd: flag(args, "budget") } : {}),
      ...(flag(args, "model") ? { model: flag(args, "model") } : {}),
      routine: flagBool(args, "routine"),
      ...(flag(args, "cron") ? { cron: flag(args, "cron") } : {}),
      ...(flag(args, "timezone") ? { timezone: flag(args, "timezone") } : {}),
    });
    io.stdout(`${result.text}\n`);
    return;
  }
  if (group === "uninstall") {
    const mcp = mcpFor(config, io);
    if (mcp.connect) await mcp.connect();
    const result = await uninstallMotifvox(mcp, flagBool(args, "apply"));
    io.stdout(`${result.text}\n`);
    return;
  }
  if (group === "onboard") return withMemory(config, io, (memory) => onboardCommand(args, config, io, memory, json));
  if (group === "listen") return withMemory(config, io, (memory) => listenCommand(args, config, io, memory, json));
  if (group === "draft") return withMemory(config, io, (memory) => draftCommand(args, config, io, memory, json));
  if (group === "rulebook" && action === "show") {
    return withMemory(config, io, (memory) => rulebookCommand(args, config, io, memory, json));
  }
  if (group === "review") {
    return withMemory(config, io, (memory) => reviewCommand(action, args, config, io, memory, json));
  }
  if (group === "results") {
    return withMemory(config, io, (memory) => resultsCommand(action, args, config, io, memory, json));
  }
  if (group === "agent" && action === "register") {
    return withMemory(config, io, (memory) => agentCommand(io, memory, json));
  }
  throw new MotifvoxError("usage", `Unknown command. Run motifvox --help.`);
}

function mcpFor(config: MotifvoxConfig, io: CliIo): McpTransport {
  if (io.transport) return io.transport;
  const team = requireTeamSharedConfig(config);
  return new HttpMcpTransport({ url: team.mcpUrl, apiKey: team.apiKey });
}

async function withMemory(
  config: MotifvoxConfig,
  io: CliIo,
  run: (memory: MemoryAdapter) => Promise<void>,
): Promise<void> {
  const memory = createMemory(config, io.transport);
  try {
    await memory.connect();
    await run(memory);
  } finally {
    memory.close();
  }
}

async function onboardCommand(
  args: ParsedArgs,
  config: MotifvoxConfig,
  io: CliIo,
  memory: MemoryAdapter,
  json: boolean,
): Promise<void> {
  const brandId = requireBrand(args, config);
  const answersPath = flag(args, "answers");
  const answers = answersPath
    ? parseAnswersFile(readText(answersPath))
    : await askInterview(io);
  const samplesPath = flag(args, "samples");
  const websiteTextPath = flag(args, "website-text");
  const rulebook = await onboard({
    input: {
      brandId,
      ...(flag(args, "url") ? { websiteUrl: flag(args, "url") } : {}),
      ...(flag(args, "handle") ? { xHandle: flag(args, "handle") } : {}),
      ...(samplesPath ? { samplePosts: parseSamples(readText(samplesPath)) } : {}),
      ...(websiteTextPath ? { websiteText: readText(websiteTextPath) } : {}),
    },
    answers,
    memory,
    fetchSite: !websiteTextPath,
  });
  emit(
    io,
    json,
    rulebook,
    `Onboarded ${rulebook.brandId}\nRulebook v${rulebook.version}\nAudience: ${rulebook.audience}\nRules: ${rulebook.rules.length}\nBanned: ${[...rulebook.bannedWords, ...rulebook.bannedPhrases].join(", ") || "none"}\n`,
  );
}

async function listenCommand(
  args: ParsedArgs,
  config: MotifvoxConfig,
  io: CliIo,
  memory: MemoryAdapter,
  json: boolean,
): Promise<void> {
  const snapshot = await listenToMarket({
    brandId: requireBrand(args, config),
    keywords: splitCsv(flag(args, "keywords")),
    accounts: splitCsv(flag(args, "accounts")),
    x: createXReader(config),
    memory,
  });
  emit(
    io,
    json,
    snapshot,
    `Listened to ${snapshot.postCount} posts\n${snapshot.themes.map((theme) => `${theme.kind}\t${theme.label}\t${theme.summary}`).join("\n")}\n`,
  );
}

async function draftCommand(
  args: ParsedArgs,
  config: MotifvoxConfig,
  io: CliIo,
  memory: MemoryAdapter,
  json: boolean,
): Promise<void> {
  const angle = flag(args, "angle");
  if (!angle) throw new MotifvoxError("usage", "draft requires --angle.");
  const count = flag(args, "count");
  const drafts = await generateDrafts({
    brandId: requireBrand(args, config),
    angle,
    memory,
    llm: createLlmProvider(config),
    ...(count ? { count: Number(count) } : {}),
    ...(flagBool(args, "threads") ? { threads: true } : {}),
  });
  const human = drafts
    .map((draft) => {
      const body = draft.posts.map((post, index) => `${index + 1}. ${post}`).join("\n");
      return `${draft.id}  ${draft.kind}  lint ${draft.lint.score}${draft.lint.passed ? "" : "  flagged"}\n${body}`;
    })
    .join("\n\n");
  emit(io, json, drafts, `${human}\n`);
}

async function reviewCommand(
  action: string | undefined,
  args: ParsedArgs,
  config: MotifvoxConfig,
  io: CliIo,
  memory: MemoryAdapter,
  json: boolean,
): Promise<void> {
  const queue = new ApprovalQueue(memory);
  if (action === "list") {
    const status = flag(args, "status") as DraftStatus | undefined;
    const drafts = await queue.list(requireBrand(args, config), status);
    const human =
      drafts.length === 0
        ? "No drafts.\n"
        : `${drafts
            .map(
              (draft) =>
                `${draft.id}\t${draft.status}\tready=${draft.readyToPost}\tlint=${draft.lint.score}\t${draft.angle}`,
            )
            .join("\n")}\n`;
    emit(io, json, drafts, human);
    return;
  }
  if (action === "approve") {
    const id = requireFlag(args, "id");
    const note = flag(args, "note");
    const draft = await queue.approve(id, note);
    let gate = "Marked ready-to-post. Not posted.";
    if (isTeamSharedMemory(memory)) {
      const result = await memory.requestExternalSendApproval(draft);
      gate = result.requested
        ? "Marked ready-to-post. Opened a TeamShared external_send gate. Nothing was posted."
        : `Marked ready-to-post. Not posted. ${result.reason ?? ""}`.trim();
    }
    emit(io, json, { draft, message: gate }, `${draft.id} approved.\n${gate}\n`);
    return;
  }
  if (action === "edit") {
    const id = requireFlag(args, "id");
    const file = flag(args, "file");
    const posts = file ? parseThread(readText(file)) : flagList(args, "text");
    if (posts.length === 0) throw new MotifvoxError("usage", "edit requires --text or --file.");
    const result = await queue.edit(id, posts, flag(args, "note"));
    emit(
      io,
      json,
      result,
      `${result.draft.id} edited. Rulebook v${result.rulebook.version}. Lint ${result.draft.lint.score}. Still pending, not posted.\n`,
    );
    return;
  }
  if (action === "reject") {
    const tag = flag(args, "tag");
    const result = await queue.reject(
      requireFlag(args, "id"),
      requireFlag(args, "reason"),
      tag === "generic" || tag === "off-voice" || tag === "untrue" || tag === "wrong-angle" || tag === "too-long"
        ? tag
        : undefined,
    );
    emit(
      io,
      json,
      result,
      `${result.draft.id} rejected. Rulebook v${result.rulebook.version}. Not posted.\n`,
    );
    return;
  }
  if (action === "external") {
    if (!isTeamSharedMemory(memory)) {
      throw new MotifvoxError("config", "Motifvox requires TeamShared. Nothing was written.");
    }
    const decision = requireFlag(args, "decision");
    if (decision === "accept") {
      throw new MotifvoxError(
        "no_auto_publish",
        "Phase 1 does not accept TeamShared reviews, because accept can run a held action.",
      );
    }
    if (decision !== "reject" && decision !== "skip") {
      throw new MotifvoxError("usage", "--decision must be reject or skip.");
    }
    const result = await memory.declineReview(requireFlag(args, "review-id"), decision, flag(args, "note"));
    emit(io, json, result, `Recorded ${decision} for review ${flag(args, "review-id")}. Nothing was posted.\n`);
    return;
  }
  throw new MotifvoxError("usage", "review requires list, approve, edit, reject, or external.");
}

async function resultsCommand(
  action: string | undefined,
  args: ParsedArgs,
  config: MotifvoxConfig,
  io: CliIo,
  memory: MemoryAdapter,
  json: boolean,
): Promise<void> {
  if (action === "record") {
    const outcome = await recordOutcome(memory, {
      draftId: requireFlag(args, "draft"),
      signups: optionalInt(flag(args, "signups"), "signups"),
      leads: optionalInt(flag(args, "leads"), "leads"),
      likes: optionalInt(flag(args, "likes"), "likes"),
      ...(flag(args, "notes") ? { notes: flag(args, "notes") } : {}),
    });
    emit(
      io,
      json,
      outcome,
      `Recorded ${outcome.id} for "${outcome.angle}": signups ${outcome.signups ?? "-"}, leads ${outcome.leads ?? "-"}, likes ${outcome.likes ?? "-"}\n`,
    );
    return;
  }
  if (action === "list") {
    const summary = await summarizeOutcomes(memory, requireBrand(args, config));
    const human =
      summary.length === 0
        ? "No results yet.\n"
        : `${summary
            .map(
              (row) =>
                `${row.angle}\tposts=${row.posts}\tsignups=${row.signups}\tleads=${row.leads}\tlikes=${row.likes}`,
            )
            .join("\n")}\n`;
    emit(io, json, summary, human);
    return;
  }
  throw new MotifvoxError("usage", "results requires record or list.");
}

async function rulebookCommand(
  args: ParsedArgs,
  config: MotifvoxConfig,
  io: CliIo,
  memory: MemoryAdapter,
  json: boolean,
): Promise<void> {
  const versionRaw = flag(args, "version");
  const version = versionRaw ? Number(versionRaw) : undefined;
  const rulebook = await memory.getRulebook(requireBrand(args, config), version);
  if (!rulebook) throw new MotifvoxError("needs_onboarding", "No rulebook for that brand yet.");
  const rules = rulebook.rules
    .filter((rule) => rule.active)
    .map((rule) => `${rule.kind}\t${rule.statement}`)
    .join("\n");
  emit(io, json, rulebook, `v${rulebook.version}\nAudience: ${rulebook.audience}\nOffer: ${rulebook.offer}\n${rules}\n`);
}

async function agentCommand(io: CliIo, memory: MemoryAdapter, json: boolean): Promise<void> {
  if (!isTeamSharedMemory(memory)) {
    throw new MotifvoxError("config", "Motifvox requires TeamShared. Nothing was written.");
  }
  const result = await memory.registerAgent();
  emit(io, json, result, "Asked TeamShared to register the Motifvox agent. This does not post.\n");
}

async function askInterview(io: CliIo): Promise<{ questionId: string; prompt: string; answer: string }[]> {
  const ask = io.ask ?? (input.isTTY ? defaultAsk : undefined);
  if (!ask) {
    throw new MotifvoxError("incomplete_interview", "Pass --answers, or run onboard in a terminal.");
  }
  const answers = [];
  for (const question of INTERVIEW_QUESTIONS) {
    const suffix = question.required ? "" : " (optional)";
    const answer = (await ask(`${question.prompt}${suffix}`)).trim();
    answers.push({ questionId: question.id, prompt: question.prompt, answer });
  }
  return answers;
}

async function defaultAsk(prompt: string): Promise<string> {
  const rl = createInterface({ input, output });
  try {
    return await rl.question(`${prompt}\n> `);
  } finally {
    rl.close();
  }
}

async function doctorReport(config: MotifvoxConfig, io: CliIo): Promise<string> {
  const line = (name: string, present: boolean) => `${name}: ${present ? "set" : "missing"}`;
  let reach = "not configured";
  if (config.localModeRequested) {
    reach = "local mode was removed";
  } else if (config.teamshared) {
    try {
      const memory = createMemory(config, io.transport);
      await memory.connect();
      memory.close();
      reach = "reachable";
    } catch {
      reach = "unreachable";
    }
  }
  return [
    "Motifvox memory: teamshared (required)",
    line("LLM_API_KEY", Boolean(config.llm.apiKey)),
    `LLM_BASE_URL: ${config.llm.baseUrl}`,
    `LLM_MODEL: ${config.llm.model}`,
    line("X_BEARER_TOKEN", Boolean(config.xBearerToken)),
    line("TEAMSHARED_MCP_URL", Boolean(config.teamsharedUrl)),
    line("TEAMSHARED_API_KEY", config.teamsharedKeySet),
    line("MOTIFVOX_WORK_PARENT_ID", Boolean(config.workParentId)),
    `TeamShared: ${reach}`,
    "Phase 1 does not post.",
  ].join("\n");
}

function requireBrand(args: ParsedArgs, config: MotifvoxConfig): string {
  const brand = flag(args, "brand") ?? config.brandId;
  if (!brand) throw new MotifvoxError("usage", "Pass --brand or set MOTIFVOX_BRAND_ID.");
  return brand;
}

function requireFlag(args: ParsedArgs, key: string): string {
  const value = flag(args, key);
  if (!value) throw new MotifvoxError("usage", `Missing --${key}.`);
  return value;
}

function splitCsv(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(",").map((part) => part.trim()).filter(Boolean);
}

function optionalInt(value: string | undefined, name: string): number | null {
  if (value === undefined) return null;
  if (!/^\d+$/.test(value)) {
    throw new MotifvoxError("invalid_metric", `${name} must be a non-negative integer.`);
  }
  return Number(value);
}

function emit(io: CliIo, json: boolean, value: unknown, human: string): void {
  io.stdout(json ? `${JSON.stringify(value, null, 2)}\n` : human);
}

const invoked = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invoked) {
  loadDotEnv();
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
}
