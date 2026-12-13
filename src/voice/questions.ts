export interface InterviewQuestion {
  id: string;
  prompt: string;
  required: boolean;
}

/** Fixed guided interview. Adaptive follow-ups can wait for a later phase. */
export const INTERVIEW_QUESTIONS: readonly InterviewQuestion[] = [
  {
    id: "audience",
    prompt: "Who is this for? Name the specific person, not a demographic bucket.",
    required: true,
  },
  {
    id: "offer",
    prompt: "What should they do, buy, or try after reading a post?",
    required: true,
  },
  {
    id: "sound",
    prompt: "In one sentence, how should a post sound?",
    required: true,
  },
  {
    id: "never",
    prompt:
      "Which words or phrases must never appear? Comma-separated. Write none if there are no bans.",
    required: true,
  },
  {
    id: "on_voice",
    prompt: "Paste a short post that sounds like the business.",
    required: true,
  },
  {
    id: "off_voice",
    prompt:
      "Paste a short post that does not sound like the business. On the next line, say why.",
    required: true,
  },
  {
    id: "habits",
    prompt: "Emoji, hashtags, links, slang, and exclamation marks: which are in, and which are out?",
    required: true,
  },
  {
    id: "claims",
    prompt: "What claims, promises, or topics are off limits?",
    required: true,
  },
  {
    id: "proof",
    prompt: "What proof or specifics should a post include when they are true? Optional.",
    required: false,
  },
  {
    id: "formality",
    prompt:
      "How formal is the voice, and how long should a post be? Optional. Example: direct, short sentences, under 220 characters.",
    required: false,
  },
  {
    id: "moment",
    prompt: "Tell one real moment when this problem cost a customer time or money. Optional. Skip if you don't have one yet.",
    required: false,
  },
  {
    id: "customer_words",
    prompt: "What exact words do customers use when they describe the problem? Optional.",
    required: false,
  },
  {
    id: "belief",
    prompt: "Name one belief peers would argue with. Optional.",
    required: false,
  },
  {
    id: "facts",
    prompt: "List true things the work does, one per line. Posts may only claim these. Optional, and you can add lines later.",
    required: false,
  },
  {
    id: "replaces",
    prompt: "What does this replace for the customer? Optional.",
    required: false,
  },
  {
    id: "why_now",
    prompt: "Why does this matter now, not next year? Optional.",
    required: false,
  },
] as const;

export function questionById(id: string): InterviewQuestion | undefined {
  return INTERVIEW_QUESTIONS.find((question) => question.id === id);
}
