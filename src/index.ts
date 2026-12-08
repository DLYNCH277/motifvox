/**
 * Motifvox core. The future web app and MCP connector should import this
 * module instead of reimplementing voice, memory, drafting, or review.
 * Phase 1 exposes no publish function.
 */
export const MOTIFVOX_PHASE = 1 as const;

export { MotifvoxError, assertBrandId } from "./errors.js";
export { loadConfig, envStr } from "./config.js";
export type { MotifvoxConfig } from "./config.js";
export { createLlmProvider, createXReader } from "./providers.js";

export type {
  AngleSummary,
  ApprovalAction,
  ApprovalLogEntry,
  CommitInput,
  Draft,
  DraftKind,
  DraftStatus,
  InterviewAnswer,
  LintResult,
  LintViolation,
  ListenSnapshot,
  LlmCompletionRequest,
  LlmMessage,
  LlmProvider,
  MemoryAdapter,
  MemoryFact,
  MemoryKind,
  OnboardingInput,
  PostOutcome,
  PrepareInput,
  PreparedContext,
  RememberInput,
  RuleCheck,
  RuleOrigin,
  RuleProvenance,
  StoredMemory,
  ThemeCluster,
  VoiceExamplePair,
  VoiceRule,
  VoiceRulebook,
  XPost,
  XReader,
} from "./types.js";

export { INTERVIEW_QUESTIONS } from "./voice/questions.js";
export { answersFromMap, compileRulebook } from "./voice/compile.js";
export { learnFromEdit, learnFromRejection, removedPhrases } from "./voice/learn.js";
export { lintPosts, lintText } from "./voice/linter.js";
export { fetchWebsiteText, onboard, voiceSummary } from "./voice/onboard.js";

export { LocalSqliteMemory } from "./memory/local-sqlite.js";
export type { LocalSqliteOptions } from "./memory/local-sqlite.js";
export { HttpMcpTransport, interpretToolResult, parseRpcBody } from "./memory/mcp.js";
export type { HttpMcpOptions, McpTransport } from "./memory/mcp.js";
export { TeamSharedMemory, isTeamSharedMemory } from "./memory/teamshared.js";
export type { TeamSharedOptions } from "./memory/teamshared.js";
export { createMemory } from "./memory/create.js";

export { XApiV2Client, buildKeywordQuery, mapPosts } from "./listen/x-client.js";
export type { XApiV2ClientOptions } from "./listen/x-client.js";
export { clusterPosts } from "./listen/cluster.js";
export { listenToMarket } from "./listen/listen.js";

export { OpenAiCompatibleProvider } from "./draft/openai.js";
export type { OpenAiCompatibleOptions } from "./draft/openai.js";
export { buildDraftMessages, generateDrafts, parseDraftResponse } from "./draft/generate.js";

export { ApprovalQueue } from "./approval/queue.js";
export { recordOutcome, summarizeByAngle, summarizeOutcomes } from "./results/tracker.js";
export type { OutcomeInput } from "./results/tracker.js";

export { runCli } from "./cli/main.js";
export type { CliIo } from "./cli/main.js";
