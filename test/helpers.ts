import { answersFromMap } from "../src/voice/compile.js";
import type { InterviewAnswer } from "../src/types.js";

export const sampleAnswerMap: Record<string, string> = {
  audience: "Operators who run a small support team and are tired of generic AI copy.",
  offer: "Start a voice rulebook and draft this week's posts from it.",
  sound: "Short, specific, and calm. Like a colleague who has done the job.",
  never: "unlock, synergy, game-changer",
  on_voice: "Your last three posts drifted. Keep the rulebook next to the draft and the voice holds.",
  off_voice: "Unlock your potential with our synergistic game-changer!\nIt shouts and makes a promise we cannot keep.",
  habits: "No emoji, no hashtags, links are fine. No exclamation marks.",
  claims: "Do not promise revenue. Do not say \"we guarantee signups\".",
  proof: "A concrete detail from the customer's own words when we have one.",
  formality: "direct, short sentences, under 220 characters",
};

export function sampleAnswers(): InterviewAnswer[] {
  return answersFromMap(sampleAnswerMap);
}
