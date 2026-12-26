// Facts that are not worth keeping: what happened in the session rather than what is true afterwards.
// Every rule gives the calling agent a reason, so a fact dropped by mistake can be sent again in better words.
// The rules are narrow on purpose: a stray line costs little, a lost fact costs more.
import type { Statement } from "./statement.ts";

/** A standing rule or habit is durable however it is introduced ("the user asked me to always use British English"). */
const STANDING = /\b(?:always|never|every|each|whenever|from now on|by default|in future|going forward|prefers?|rule|policy|usually|weekly|daily|monthly|yearly|annual(?:ly)?|recurring|regular(?:ly)?|unless)\b/i;

const PERSON = "(?:the\\s+)?(?:user|client|customer|assistant|agent|claude|chatgpt|model|he|she|they|we|i)";

/** Why or when a build fails is a lesson; that it failed just now is not. */
const CAUSE = /\b(?:because|due to|only|unless|must|until|when(?:ever)?|if|without|needs?|requires?|on \p{L}[\p{L}.]* v?\d[\d.]*)\b/iu;
/** "Checked that the tests must run locally": what was found out, not the step. */
const FINDING = /^\P{L}*(?:\p{L}+\s+){1,4}that\b.*\b(?:because|due to|only|unless|must|cannot|can't|needs?|requires?|fails?|does not|doesn't)\b/iu;

const RULES: Array<{ re: RegExp; reason: string; evenIfStanding?: boolean; unless?: RegExp }> = [
  { re: /\?\s*$/, reason: "It is a question, not a fact.", evenIfStanding: true },
  {
    re: new RegExp(`^${PERSON}\\s+(?:just\\s+|then\\s+|also\\s+)?(?:(?:asked|wanted|requested|instructed)\\s+(?:me|us|you|for|to|about|whether|if|how|what|why|(?:the\\s+)?(?:assistant|agent|claude|chatgpt|model))|told\\s+(?:me|us|you|(?:the\\s+)?(?:assistant|agent|claude|chatgpt|model))\\s+(?:not\\s+)?to)\\b`, "i"),
    reason: "It records a request made in this session, not something that stays true. If there is a lasting rule or preference behind it, send that.",
  },
  { re: new RegExp(`^${PERSON}\\s+(?:said\\s+)?(?:thank(?:s|ed)|hello|hi|goodbye|bye|greeted|apologi[sz]ed|laughed|joked|agreed that (?:it|this|that))\\b`, "i"), reason: "It is small talk." },
  { re: /^(?:thanks?(?: you)?|ok(?:ay)?|great|sounds good|hello|hi|hey|cool|sure|done|yes|no(?=\s*(?:$|[^\p{L}\p{N}\s])|\s+(?:thanks?|thank you|problem|worries)\b)|nice|perfect)\b[^\p{L}]*(?:\p{L}+[^\p{L}]*){0,3}$/iu, reason: "It is small talk." },
  {
    re: new RegExp(
      `^(?:${PERSON}\\s+(?:have\\s+|has\\s+|just\\s+|then\\s+|successfully\\s+)*)?(?:ran|re-?ran|opened|read|looked at|looked up|checked|searched|listed|edited|fixed|updated|committed|pushed|created|refactored|merged|installed|debugged|reviewed|summari[sz]ed|drafted|wrote|rewrote|generated|explained|discussed|talked about|formatted|tested|cleaned up|pasted|uploaded|sent|shared)\\s+(?:the|a|an|npm|all|some|my|our|it|this|that|these|those|two|three|four|five|\\d+|tests?|files?|code)\\b`,
      "i",
    ),
    reason: "It records a step taken in this session. If it left something lasting behind, say what is now true and name the subject.",
    unless: FINDING,
  },
  { re: /\b(?:in|during|for|of|at the (?:start|end) of) (?:this|the current|today's) (?:session|chat|conversation|thread|task)\b/i, reason: "It is only about this session.", evenIfStanding: true },
  { re: /^(?:next steps?|to-?do|reminder|note to self|let me|let's|i(?:'ll| will)|we(?:'ll| will) now|now (?:let|i|we))\b/i, reason: "It is a working note for this session, not a fact." },
  { re: /\b(?:in a (?:minute|moment|bit|few minutes)|just now|brb|later today|this (?:morning|afternoon|evening)|tonight)\b/i, reason: "It is only true for a few hours." },
  // "Right now" alone does not make a fact short-lived: "is hiring two engineers right now".
  { re: /^(?=.*\bright now\b).*\b(?:busy|free|away|out|offline|down|broken|asleep|unavailable|waiting|working on|looking at|testing|debugging|typing|driving)\b/i, reason: "It is only true for a few hours." },
  { re: /\b(?:is|are|am|was|feels?|feeling|felt|seems?|looks?)\s+(?:a bit\s+|very\s+|quite\s+|really\s+)?(?:tired|busy today|hungry|happy|sad|bored|stuck|running late|frustrated|excited|annoyed|on (?:a|the) (?:call|phone)|away from (?:the )?(?:desk|keyboard))\b/i, reason: "It is a passing mood or state." },
  {
    re: /\b(?:meeting|call|lunch|dinner|catch-?up|appointment|stand-?up|demo|flight|train|delivery|interview)\b.*\b(?:today|tomorrow|tonight)\b|\b(?:today|tomorrow|tonight)\b.*\b(?:meeting|call|lunch|dinner|catch-?up|appointment|stand-?up|demo|flight|train|delivery|interview)\b/i,
    reason: "It is a one-off that is over in a day.",
  },
  { re: /\b(?:tests?|build|lint(?:er)?|typecheck|ci|pipeline)\s+(?:all\s+|now\s+|is\s+|are\s+)*(?:pass(?:es|ed|ing)?|fail(?:s|ed|ing)?|green|red)\b/i, reason: "It is a test or build result, which goes in log_handback (tests_run). If there is a lesson in it, say what causes it.", unless: CAUSE },
  { re: /\b(?:weather|raining|sunny|snowing)\b.*\b(?:today|outside|now)\b|\bit(?:'s| is) (?:raining|sunny|snowing|cold|hot)\b/i, reason: "It is a passing state." },
];

const PRONOUN = /^(?:it|he|she|they|this|that|these|those|his|her|their|its)\b/i;
const GENERIC = /^(?:the|our) (?:company|project|app|client|customer|team|person|product|business|site|website)\b/i;

/** Why the fact is noise, or null to keep it. */
export function noiseReason(s: Statement): string | null {
  const text = s.text.trim();
  if (s.items.length < 2) return "It is too short to mean anything on its own: write a full sentence that names the subject.";
  const standing = STANDING.test(text);
  for (const r of RULES) if ((r.evenIfStanding || !standing) && r.re.test(text) && !r.unless?.test(text)) return r.reason;
  return null;
}

/** It starts with a pronoun, so nobody could tell later who or what it is about. */
export const startsWithPronoun = (text: string): boolean => PRONOUN.test(text.trim());

/** It starts with "the project" or the like and names nothing, so it only means something in the right file. */
export function vagueSubject(s: Statement): boolean {
  const t = s.text.trim();
  return PRONOUN.test(t) || (GENERIC.test(t) && !s.items[0]?.t.startsWith("@") && !/\s\p{Lu}\p{Ll}/u.test(t));
}
