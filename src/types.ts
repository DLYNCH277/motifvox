export type IsoDateTime = string;

export type RuleOrigin = "interview" | "sample" | "website" | "edit" | "rejection";

export interface RuleProvenance {
  origin: RuleOrigin;
  detail: string;
  draftId?: string;
  at: IsoDateTime;
}

export type RuleCheck =
  | { type: "banned_term"; term: string }
  | { type: "required_term"; term: string }
  | { type: "regex"; source: string; flags?: string }
  | { type: "max_chars"; limit: number }
  | { type: "min_chars"; limit: number }
  | { type: "emoji"; allow: boolean }
  | { type: "hashtag"; allow: boolean }
  | { type: "link"; allow: boolean };

export interface VoiceRule {
  id: string;
  kind: "do" | "dont";
  /** A statement a reviewer can mark true or false against a draft. */
  statement: string;
  /** Present when the linter can evaluate the statement. */
  check?: RuleCheck;
  provenance: RuleProvenance;
  active: boolean;
  seenCount: number;
  /** How many times the linter matched this rule. Missing means zero. */
  fireCount?: number;
}

export interface VoiceExamplePair {
  id: string;
  onVoice: string;
  offVoice: string;
  note?: string;
  provenance: RuleProvenance;
}

export interface InterviewAnswer {
  questionId: string;
  prompt: string;
  answer: string;
}

export interface VoiceRulebook {
  id: string;
  brandId: string;
  version: number;
  previousVersion: number | null;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  websiteUrl?: string;
  xHandle?: string;
  samplePosts: string[];
  interview: InterviewAnswer[];
  audience: string;
  offer: string;
  rules: VoiceRule[];
  bannedWords: string[];
  bannedPhrases: string[];
  examples: VoiceExamplePair[];
  notes: string;
  /** Allow-list of claims. Missing on older rulebooks. */
  facts?: { id: string; text: string; usedCount: number }[];
  positioning?: { for: string; replaces: string; whyNow: string };
  /** How many times each rejection tag has been used. */
  rejectionCounts?: Partial<Record<"generic" | "off-voice" | "untrue" | "wrong-angle" | "too-long", number>>;
  productName?: string;
}

export interface LintViolation {
  code: string;
  severity: "error" | "warn";
  message: string;
  ruleId?: string;
  postIndex: number;
  excerpt?: string;
}

export interface LintResult {
  score: number;
  passed: boolean;
  violations: LintViolation[];
}

export type DraftStatus = "pending" | "approved" | "rejected";
export type DraftKind = "post" | "thread";

export interface Draft {
  id: string;
  brandId: string;
  angle: string;
  kind: DraftKind;
  posts: string[];
  lint: LintResult;
  status: DraftStatus;
  /** True only after a human approves. Phase 1 never posts. */
  readyToPost: boolean;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  rejectionReason?: string;
  rejectionTag?: "generic" | "off-voice" | "untrue" | "wrong-angle" | "too-long";
  rulebookVersion: number;
  job?: "reach" | "trust" | "convert";
  format?: string;
  hook?: string;
  factIds?: string[];
  gate?: { passed: boolean; checks: { name: string; pass: boolean; note: string }[] };
}

export type ApprovalAction = "approve" | "edit" | "reject";

export interface ApprovalLogEntry {
  id: string;
  brandId: string;
  draftId: string;
  action: ApprovalAction;
  at: IsoDateTime;
  note?: string;
  previousPosts?: string[];
  readyToPost: boolean;
  rulebookVersion?: number;
}

export interface XPost {
  id: string;
  text: string;
  authorId?: string;
  authorUsername?: string;
  createdAt?: string;
  likeCount?: number;
  replyCount?: number;
  repostCount?: number;
}

export interface ThemeCluster {
  id: string;
  kind: "theme" | "pain";
  label: string;
  summary: string;
  terms: string[];
  postIds: string[];
  examples: string[];
}

export interface ListenSnapshot {
  id: string;
  brandId: string;
  capturedAt: IsoDateTime;
  keywords: string[];
  accounts: string[];
  postCount: number;
  themes: ThemeCluster[];
}

export interface PostOutcome {
  id: string;
  brandId: string;
  draftId: string;
  angle: string;
  signups: number | null;
  leads: number | null;
  likes: number | null;
  notes?: string;
  recordedAt: IsoDateTime;
}

export interface AngleSummary {
  angle: string;
  posts: number;
  /** Null when no outcome recorded this metric. A recorded zero stays zero. */
  signups: number | null;
  leads: number | null;
  likes: number | null;
}

export type MemoryKind = "fact" | "preference" | "event" | "note" | "outreach";

export interface MemoryFact {
  content: string;
  kind?: MemoryKind;
  subject?: string;
  tags?: string[];
}

export interface RememberInput extends MemoryFact {
  brandId: string;
}

export type PreparePurpose = "onboard" | "listen" | "draft" | "review" | "results";

export interface PrepareInput {
  brandId: string;
  purpose: PreparePurpose;
  prompt: string;
  tokenBudget?: number;
}

export interface PreparedContext {
  sessionId: string;
  additionalContext: string;
  rulebook: VoiceRulebook | null;
  themes: ThemeCluster[];
  recentOutcomes: PostOutcome[];
}

export interface CommitInput {
  brandId: string;
  sessionId?: string;
  summary: string;
  facts?: MemoryFact[];
}

export interface StoredMemory extends MemoryFact {
  id: string;
  brandId: string;
  createdAt: IsoDateTime;
}

/**
 * Persistence and recall for one brand's voice, drafts, listening, and results.
 * Generation calls `prepare` first and `commit` or `remember` after.
 */
export interface MemoryAdapter {
  prepare(input: PrepareInput): Promise<PreparedContext>;
  commit(input: CommitInput): Promise<void>;
  remember(input: RememberInput): Promise<void>;
  recall(input: { brandId: string; query?: string; limit?: number }): Promise<StoredMemory[]>;

  saveRulebook(rulebook: VoiceRulebook): Promise<void>;
  getRulebook(brandId: string, version?: number): Promise<VoiceRulebook | null>;
  /** Version numbers that exist, including merged and superseded rows. */
  storedRulebookVersions(brandId: string): Promise<number[]>;
  listRulebooks(brandId: string): Promise<VoiceRulebook[]>;

  saveDraft(draft: Draft, options?: { ifUpdatedAt?: string }): Promise<void>;
  getDraft(id: string): Promise<Draft | null>;
  listDrafts(brandId: string, status?: DraftStatus): Promise<Draft[]>;

  saveListen(snapshot: ListenSnapshot): Promise<void>;
  getLatestListen(brandId: string): Promise<ListenSnapshot | null>;

  appendLog(entry: ApprovalLogEntry): Promise<void>;
  listLog(brandId: string): Promise<ApprovalLogEntry[]>;

  saveOutcome(outcome: PostOutcome): Promise<void>;
  listOutcomes(brandId: string): Promise<PostOutcome[]>;

  close(): void;
}

export interface OnboardingInput {
  brandId: string;
  websiteUrl?: string;
  websiteText?: string;
  samplePosts?: string[];
  xHandle?: string;
  priorMemory?: string;
}

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmCompletionRequest {
  messages: LlmMessage[];
  temperature?: number;
  model?: string;
}

export interface LlmProvider {
  readonly id: string;
  complete(request: LlmCompletionRequest): Promise<string>;
}

export interface XReader {
  searchRecent(query: string, maxResults?: number): Promise<XPost[]>;
  postsByUsername(username: string, maxResults?: number): Promise<XPost[]>;
}
