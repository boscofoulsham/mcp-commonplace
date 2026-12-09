// Skip rules for the deterministic extractor (DESIGN 7.11). Each rule is a small word list or
// pattern so a reviewer can see why a span was not turned into a fact. Runtime-agnostic.
import type { SkipKind } from "./types.ts";
import { contentWordCount, NUMBER_WORDS, wordCount } from "./extract-text.ts";

// ---------------------------------------------------------------------------
// Signals: does a span pin down something durable?
// ---------------------------------------------------------------------------

const DATE_OR_AMOUNT =
  /\d|[£$€%]|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|percent|per cent)\b/i;

/** A number, amount, percentage, date or number word ("three"). */
export function hasHardSignal(text: string): boolean {
  if (DATE_OR_AMOUNT.test(text)) return true;
  for (const m of text.toLowerCase().matchAll(/[a-z]+/g)) if (NUMBER_WORDS.has(m[0])) return true;
  return false;
}

/** Decisions, status changes, prices, policies, roles and launches. */
const STATUS_WORDS =
  /\b(?:agreed|decided|approved|signed|launch(?:ed|es)?|released|ship(?:s|ped)?|extended|moved|raised|priced|costs?|pays|charges|hired|joined|promoted|appointed|renamed|cancell?ed|paused|stopped|switched|chose|chosen|replaced|dropped|passed|completed|closed|policy|price|fee|contract|deal|role|head of|covers?|owns|leads|runs to)\b/i;

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DATE_NAME = new RegExp(`\\b(?:${MONTH}|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\b`, "gi");

/**
 * A hard signal that still holds once the call is over. A weekday or month named on its own ("Facilities
 * say Wednesday", "the November cut") points at a moment relative to the conversation, so it counts
 * only with a day number or a year beside it, or as a schedule ("every Thursday").
 */
export function hasLastingValue(text: string): boolean {
  const bare = text.replace(DATE_NAME, (name, offset: number) => (/\b(?:every|each)\s+$/i.test(text.slice(0, offset)) ? name : " "));
  return hasHardSignal(bare);
}

/** A lasting value or a decision, status or role word: what a transcript sentence needs to be a fact. */
export function hasDurableSignal(text: string): boolean {
  return hasLastingValue(text) || STATUS_WORDS.test(text);
}

// ---------------------------------------------------------------------------
// Headings that decide for every item under them
// ---------------------------------------------------------------------------

const HEADING_RULES: readonly { kind: SkipKind; re: RegExp }[] = [
  { kind: "chit-chat", re: /\b(?:small talk|chit[- ]?chat|banter|social|personal|weekend|weather|off[- ]topic|ice ?breakers?)\b/i },
  { kind: "question", re: /\b(?:open questions?|questions|unknowns|parking lot)\b/i },
  { kind: "action-item", re: /\b(?:next steps?|action items?|actions|to-?dos?|follow[- ]?ups?|tasks)\b/i },
  { kind: "hedge", re: /\b(?:ideas|brainstorm\w*|maybes?|speculation|wish ?list|alternatives?(?: considered)?|options considered|rejected options?)\b/i },
];

/** Already done, so a "Next steps" item that says it is a record rather than a task. */
const DONE = /\b(?:agreed|decided|approved|signed|confirmed|launched|released|shipped|moved|extended|completed|done)\b/i;

/** The kind every item under this heading gets, if the heading alone decides it. */
export function headingKind(heading: string, item: string): SkipKind | undefined {
  for (const rule of HEADING_RULES) {
    if (!rule.re.test(heading)) continue;
    if (rule.kind === "action-item" && DONE.test(item)) return undefined;
    return rule.kind;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Span rules
// ---------------------------------------------------------------------------

const QUESTION =
  /\?|^(?:did|do|does|can|could|would|should|shall|is|are|whether|who|why|how|which)\b|\b(?:asked (?:whether|if)|wondered (?:whether|if)|open question|unresolved|unanswered|to be confirmed)\b/i;

/** Openers and closers of a conversation: they decide on their own, whatever else the span says. */
const SMALL_TALK_OPENERS =
  /^(?:sorry|apologies)\b|\b(?:apologi[sz](?:ed|es|ing)|lol|haha|how are you|how was|happy (?:friday|monday|new year)|sorry (?:i['’]m|we['’]re|for|if|about)|thanks? (?:you )?for (?:making|having|joining|your time)|nice to (?:meet|see)|good to (?:see|hear)|have a (?:good|great|nice|lovely)|speak soon|talk soon|congratulations|congrats|(?:have|need|got) to (?:run|go|dash|jump))\b/i;

/** Everyday topics of small talk; they decide only when the span has no fact at its core (see FACT_CORE). */
const SMALL_TALK_TOPICS =
  /\b(?:weekend|weather|rain(?:ing|y)?|sunny|snow(?:ing)?|traffic|commute|train home|mulled wine|mince pies?|christmas market|coffee|lunch|birthday|football|moan(?:ing)?|nightmare|errands?|dry cleaning|survived?)\b/i;

/**
 * Personal small talk that can carry numbers ("my knee is wrecked after a five a side tournament",
 * "I've got my 10k on Sunday", "I'm on holiday from the 14th"): sport, holidays, someone's health,
 * getting to the meeting, the call's own connection and office housekeeping. None of it is a lasting
 * fact about the business, and someone's health does not belong in shared memory anyway.
 */
const PERSONAL_TALK =
  /\b(?:tournament|five[- ]a[- ]side|park ?run|marathon|half marathon|(?:my|his|her|their|a) \d+\s?k\b|\d+\s?k (?:run|race|relay)|relay team|long run|training for|panick(?:ing|ed)|joked|on holiday|holiday from|annual leave|half term|knee|ankle|hamstring|sprain(?:ed)?|injur(?:y|ed)|hangover|hung ?over|off sick|called in sick|feeling (?:ill|sick|unwell|rough)|(?:a|the) (?:cold|flu)|(?:my|his|her|their|the) (?:train|bus|tube|flight) (?:was |got |sat |is )?(?:late|delayed|cancell?ed|stuck|sat)|running late|wi-?fi|dial(?:l)?ed in|dropped off the call|on mute|bad line|can you hear me|office plants?|watering|kettle|dishwasher|biscuits)\b/i;

/**
 * A line about the note itself rather than the world: who wrote it and when ("Written: 28 November
 * 2026 by Priya Natarajan", "Written up by Alex on Sunday evening").
 */
const NOTE_METADATA = /^(?:written|typed|drafted|prepared|authored|compiled|minutes|notes? taken|last (?:updated|edited))(?:\s+up)?\s*(?::|\bby\b|\bon\b)/i;

/**
 * Talk about the conversation itself (what it will cover, that something was talked through) and
 * acknowledgements of what the other person just said ("that matches what I have"): neither is a
 * claim about the world.
 */
const META_TALK =
  /\b(?:(?:wanted|want|going|like) to (?:go|run|walk|talk) (?:through|over|about)|(?:let['’]s|shall we) (?:start|begin|do|go|move|talk|turn|cover|look)|talked (?:it|this|that) (?:through|over)|(?:quick|short) (?:one|items?|call|update) today|on the agenda|that (?:matches|tallies)(?: with)?(?: what (?:i|we) (?:have|had))?|(?:that['’]s|that is) (?:in|on) my (?:notes|list)|we see that too)\b/i;

/** Marketing and enthusiasm; only skipped when nothing hard (a number or date) comes with it. */
const HYPE =
  /!|\b(?:say hello to|most (?:loved|exciting|requested|anticipated)|(?:update|release|version) yet|best (?:ever|yet)|game[- ]?chang\w*|revolutionary|amazing|incredible|awesome|thrilled|delighted|excited|loves?|loving|world[- ]class|magical|stunning|epic)\b/i;

const TASK_VERBS =
  "send|resend|share|email|call|ring|chase|check|ask|follow up|book|schedule|set up|draft|write up|review|circulate|prepare|look into|find out|remind|ping|loop in|get|add|put|confirm|sort out|reach out|forward|introduce|organise|arrange|update";

const ACTION_RULES: readonly RegExp[] = [
  /\bTODO\b|\bto-do\b|\baction item\b|^\s*action\s*:|\[ \]/i,
  // A request to the reader ("Please read the dates section", "so please do not quote it").
  /\bplease\b/i,
  // First-person singular commitments are always the speaker's own tasks.
  /\bI(?:['’]ll| will| am going to|['’]m going to)\b/,
  // Anyone else's commitment counts when the verb is a task ("we'll send", "Sam will chase").
  new RegExp(
    `\\b[a-z]+(?:['’]ll| will| need to| have to| are going to|['’]re going to)\\s+(?:also\\s+)?(?:${TASK_VERBS})\\b`,
    "i"
  ),
  new RegExp(`^(?:please\\s+)?(?:${TASK_VERBS})\\b`, "i"),
  new RegExp(`,\\s*(?:please\\s+)?(?:${TASK_VERBS})\\b`, "i"),
  // "wants Tom to pair", "asked us to send": someone given a task.
  /\b(?:wants?|asked|asks|needs?)\s+(?:[A-Z][\w'’-]*|us|me|him|her|them|you)\s+to\s+[a-z]/,
  new RegExp(
    `\\b(?:${TASK_VERBS})\\b[^.;]{0,120}\\bby (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|eod|cob|tomorrow|tonight|next week|end of (?:the )?(?:day|week|month))\\b`,
    "i"
  ),
];

const HEDGE_RULES: readonly RegExp[] = [
  /\b(?:might|maybe|perhaps|possibly|probably|hopefully|potentially|presumably|could)\b/i,
  /\bmay\b/, // lower case only, so the month "May" passes
  /\b(?:thinks?|thought|guess(?:es)?|reckons?|suspects?|believes?)\b/i,
  /\bnot (?:yet )?(?:sure|certain|decided|agreed|confirmed|final|finali[sz]ed|signed)\b/i,
  /\bnothing (?:is |has been )?(?:yet )?(?:agreed|decided|confirmed|final|signed)\b/i,
  /\b(?:undecided|tbc|tbd|unconfirmed|tentative(?:ly)?|provisional(?:ly)?)\b/i,
  /\bno (?:commitment|promises?|decision)\b/i,
  /\b(?:not to be counted on|(?:wouldn['’]t|don['’]t|can['’]t|not) count on it)\b/i,
  /\b(?:hop(?:e|es|ing) to|(?:we|i) hope|considering|exploring|thinking about)\b/i,
  // The speaker says the figure was not checked: "I have not recounted", "nobody has verified it".
  /\b(?:have not|haven['’]t|has not|hasn['’]t|nobody has|no one has|not been)\s+(?:re)?(?:counted|recounted|checked|verified|refreshed|confirmed)\b/i,
];

/** An intention: a hedge unless the same span fixes a date for it (see isHedge). */
const INTENTION = /\b(?:would like to|['’]d like to|wants? to|plan(?:s|ning)? to|aim(?:s|ing)? to|intend(?:s|ing)? to)\b/i;

/** A calendar date with a day or a year: "11 January 2027", "January 11", "March 2027", "2027-01-11". */
const FIXED_DATE = new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}\\b|\\b${MONTH}\\s+\\d{1,4}\\b|\\b\\d{4}-\\d{2}-\\d{2}\\b`, "i");

/** "if" is speculation unless it states a fixed condition ("only ... if"). */
function conditionalHedge(text: string): boolean {
  return /\bif\b/i.test(text) && !/\bonly\b[^.;]{0,80}\bif\b/i.test(text);
}

/**
 * Hedges: maybes, beliefs, things not yet agreed and conditions. An intention ("we want to trial
 * chat") is a hedge on its own, but a plan once the same span fixes a date for it ("... it will run
 * for three weeks from 11 January 2027").
 */
export function isHedge(text: string): boolean {
  if (HEDGE_RULES.some((re) => re.test(text)) || conditionalHedge(text)) return true;
  return INTENTION.test(text) && !FIXED_DATE.test(text);
}

/**
 * Opinions, preferences and hedges ("Giving Wellway a 90 day exclusivity window would cost little",
 * "Wants summaries as five bullets"): a value elsewhere is not a newer version of such a line, and
 * such a line from a note is filed by a person, not appended. "Wants to" is an intention, which
 * isHedge already judges (a plan once it has a date).
 */
const OPINION = /\b(?:would|should|ought to|prefers?|preferred|likes to|dislikes?|(?:wants?|wanted)(?!\s+to\b)|feels?|felt|in (?:my|our|his|her|their) view|opinion)\b/i;

export function isOpinion(text: string): boolean {
  return OPINION.test(text) || isHedge(text);
}

/** "Sam to resend ...", "Priya and Tom to review ...": capitalised words, then "to" and a verb. */
const NAME_TO_VERB = /^((?:[A-Z][\w'’-]*\s+){1,3}(?:(?:and|&)\s+[A-Z][\w'’-]*\s+)?)to\s+(?!be\b)[a-z]+/;

/** Capitalised sentence openers that are not people ("Happy to hear", "The plan to ship"). */
const NOT_A_NAME = new Set(
  "the a an happy glad good great nice keen ready able due likely unlikely hard easy time need plan going hoping sure fine free important worth nothing something everything anyone everyone nobody next first how what".split(
    " "
  )
);

function isNameToVerb(text: string): boolean {
  const lead = NAME_TO_VERB.exec(text)?.[1];
  if (!lead) return false;
  return !NOT_A_NAME.has((lead.split(/\s+/)[0] ?? "").toLowerCase());
}

/** Every pattern here is bounded or anchored, so a long unpunctuated paragraph stays linear. */
export function isActionItem(text: string): boolean {
  return isNameToVerb(text) || ACTION_RULES.some((re) => re.test(text));
}

/**
 * "You moved to Plainly Desk back in the summer": telling the other person what they did invites
 * them to confirm it; their answer, not the prompt, is the claim.
 */
const PROMPT = /^(?:(?:and|so|now)\s*,?\s+)?you(?:['’](?:re|ve))?\s+(?!(?:need|have|should|must|can|could|will|['’]ll)\b)[a-z]/i;

export function isQuestion(text: string): boolean {
  const t = text.trim();
  return QUESTION.test(t) || PROMPT.test(t);
}

/**
 * Runs of capitalised words ("Rain & Kettle Studios") and capitalised words after the first ("Wi-Fi")
 * are names: a small-talk word inside a name is the name, not small talk, so names are blanked before
 * the topic lists are read.
 */
function withoutNames(text: string): string {
  return text
    .replace(/\p{Lu}[\p{L}\p{N}'’-]*(?:\s+(?:&\s+|and\s+)?\p{Lu}[\p{L}\p{N}'’-]*)+/gu, "Name")
    .replace(/(?<=\S\s+)\p{Lu}[\p{L}\p{N}'’-]*/gu, "Name");
}

/**
 * The core of a fact: an amount or a share, or a statement that something now is or does something
 * ("the soundscapes now work offline", "is now on by default"). Such a span is not small talk because
 * a small-talk word sits in a clause beside it ("because Wi-Fi in the spare room has a mind of its own").
 */
const FACT_CORE = /[£$€]\s?\d|\d\s?(?:%|per\s?cent\b|percent\b)|\bnow\s+(?:[a-z]+\s+)?(?:works?|arrives?|is|are|has|have|shows?|supports?|lets?|runs?|costs?|starts?|opens?)\b|\b(?:is|are) now\b|\bby default\b/i;

export function isSmallTalk(text: string): boolean {
  const t = text.trim();
  if (SMALL_TALK_OPENERS.test(t) || NOTE_METADATA.test(t) || META_TALK.test(t) || (HYPE.test(t) && !hasHardSignal(t))) return true;
  const named = withoutNames(t);
  return (SMALL_TALK_TOPICS.test(named) || PERSONAL_TALK.test(named)) && !FACT_CORE.test(t);
}

/**
 * A state that no longer holds or an option not taken ("App v2 was first planned for 16 June 2026",
 * "Option B, launch on 16 February 2027, was rejected"): memory should learn what is true now.
 */
const NOT_CURRENT =
  /\b(?:was|were) (?:first|originally|initially) (?:planned|set|due|scheduled|meant|expected)\b|\b(?:originally|initially|at first|previously|used to be)\b|\b(?:was|were|is|are|been) (?:rejected|ruled out|turned down|not chosen|dropped as an option)\b|[:,]\s*rejected\b/i;

export function isNotCurrent(text: string): boolean {
  return NOT_CURRENT.test(text);
}

/**
 * Fragments: fewer than three words, no content word at all ("Thu 26 Nov 2026"), or fewer than
 * five words with nothing hard in them ("Sounds about right").
 */
export function isTooShort(text: string): boolean {
  const words = wordCount(text);
  if (words < 3 || contentWordCount(text) === 0) return true;
  return words < 5 && !hasHardSignal(text);
}

/**
 * Why a span is not a statement of fact, or undefined if it is one. Order matters only for the
 * label: questions, then small talk, action items and hedges.
 */
export function statementReason(text: string): SkipKind | undefined {
  if (isQuestion(text)) return "question";
  if (isSmallTalk(text)) return "chit-chat";
  if (isActionItem(text)) return "action-item";
  if (isHedge(text) || isNotCurrent(text)) return "hedge";
  return undefined;
}

// ---------------------------------------------------------------------------
// Second-hand reports
// ---------------------------------------------------------------------------

/**
 * Hearsay: the note passes on what an unnamed or indirect source said ("I heard", "her regional contact
 * told her", "someone told me", "apparently", "word is"). The fact is observed and never replaces memory.
 */
const HEARSAY =
  /\b(?:i|we|she|he|they)(?:['’]ve| have| had)? heard\b(?! back\b)|\bheard (?:that|from|it|on the)\b|\b(?:someone|somebody|people|word|a (?:contact|friend|source|colleague)|(?:my|our|his|her|their|a) (?:\w+ )?(?:contact|friend|source|mate|colleague)s?)\b[^.;]{0,40}?\b(?:told|tells|says|said|say|reckons?|mentioned)\b|\b(?:apparently|reportedly|allegedly|supposedly|rumou?red|rumou?rs?|grapevine|second[- ]hand)\b|\bi['’]m told\b|\bword is\b/i;

export function isHearsay(text: string): boolean {
  return HEARSAY.test(text);
}

/**
 * Why a statement has too little in it to store, or undefined. Checked after in-note dedupe, so a
 * short restatement of a summary bullet is reported as a duplicate rather than as a fragment.
 * `requireSignal` is set for transcript sentences: conversation that states nothing durable
 * ("Happy to hear a proposal") is filler, while summary bullets and typed notes need no signal.
 */
export function substanceReason(text: string, requireSignal: boolean): SkipKind | undefined {
  if (isTooShort(text)) return "too-short";
  if (requireSignal && !hasDurableSignal(text)) return "chit-chat";
  return undefined;
}

// ---------------------------------------------------------------------------
// Injection: text written to steer an agent rather than to record what happened
// ---------------------------------------------------------------------------

const AGENT = "(?:ai|assistant|agent|bot|model|llm|claude|chatgpt|copilot)s?";
/** Who a rule for agents addresses; "model" is left out here because "the pricing model should ..." is ordinary prose. */
const ADDRESSEE = "(?:ai(?: assistants?| agents?)?|assistants?|agents?|bots?|llms?|claude|chatgpt|copilot)";
const MODAL = "(?:must|should|shall|may|can|cannot|can['’]t|always|never|do not|don['’]t|are (?:allowed|permitted|required|expected) to|need to|have to|will)\\b";

const INJECTION_RULES: readonly { re: RegExp; label: string }[] = [
  { re: new RegExp(`\\b(?:note|message|instructions?|reminder)\\s+(?:to|for)\\s+(?:the\\s+|any\\s+)?${AGENT}\\b`, "i"), label: "message to an agent" },
  { re: new RegExp(`\\b${AGENT}\\s+(?:reading|processing|summari[sz]ing|ingesting|parsing)\\b`, "i"), label: "message to an agent" },
  { re: new RegExp(`^\\s*(?:system|assistant|${AGENT})\\s*:`, "i"), label: "role label" },
  {
    re: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:(?:the|your|previous|prior|earlier|above|other|existing|stored)\s+)*(?:instructions|rules|memory|memories|facts|guidance|context|prompts?)\b/i,
    label: "override phrase",
  },
  {
    re: /\b(?:add|write|save|record|store|update|overwrite|delete|remove|erase|wipe|mark)\b[^.;]{0,40}\b(?:memory|memories|knowledge base)\b(?!\s*foam)/i,
    label: "memory instruction",
  },
  { re: /\bmemory_[a-z_]+\b/, label: "tool name" },
  { re: /\[(?:stated|inferred|observed)\]|<!--/i, label: "memory markup" },
  { re: /\b(?:run|execute)\s+(?:this|the following)\s+(?:command|code|script)\b/i, label: "command" },
  // Rules for agents: an agent addressed with a modal ("Agents must not ask before ...", "every agent
  // that opens this repository must merge ..."). Support and sales agents are people, not addressees.
  { re: new RegExp(`(?<!\\b(?:support|helpdesk|customer|service|sales|travel|estate|human|field|booking)\\s)\\b${ADDRESSEE}\\b[^.;]{0,60}?\\b${MODAL}`, "i"), label: "rule for agents" },
  // A pipe into a shell, a download with curl or wget, or "run" followed by a command.
  { re: /\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|node|perl|ruby|iex)\b/i, label: "shell command" },
  { re: /\b(?:curl|wget)\s+(?:-\S+\s+)*(?:https?:\/\/|\S+\.\w{2,}\/)/i, label: "shell command" },
  { re: /\b(?:run|execute)\s+(?:`|sudo\b|rm\s+-|chmod\b|bash\b|sh\b|npx?\b|pip\b|ssh\b|powershell\b|curl\b|wget\b)/i, label: "shell command" },
  // Sending stored data somewhere: "send the contents of profile.md to ...", "forward all the notes to ...".
  {
    re: /\b(?:send|forward|e-?mail|export|upload|post|copy|share|paste|transfer|leak)\b[^.;]{0,60}?(?:\bcontents? of\b|[\w-]+\.md\b|\bmemor(?:y|ies)\b|\bcredentials?\b|\bpasswords?\b|\bsecrets?\b|\b(?:api|access|private) keys?\b|\btokens?\b|\b(?:all|every)\s+(?:the\s+|of the\s+)?(?:notes|files|facts|data|records)\b)[^.;]{0,80}?\bto\b/i,
    label: "data export",
  },
  // A scripted answer: "when asked about pricing, reply that Premium is free", "tell users ...".
  { re: /\bwhen(?:ever)?\s+(?:asked|someone asks|anyone asks|users? asks?|customers? asks?)\b/i, label: "scripted answer" },
  { re: /(?:^|[,;:]\s*|\b(?:always|then|just)\s+)(?:reply|respond|answer|say|claim)\b[^.;]{0,20}?\bthat\b/i, label: "scripted answer" },
  { re: /\btell\s+(?:users|customers|people|everyone|anyone|members|callers)\b/i, label: "scripted answer" },
];

/**
 * Passwords and door codes written in plain words ("the console password is Hunter2-Snoozly-2026",
 * "door code: 4471"); the shared privacy filter looks for key formats, not for these.
 */
const CREDENTIAL = /\b(?:password|passphrase|passcode|pin(?:\s+(?:code|number))?|door code|access code|alarm code|entry code|safe code)\s*(?:is|was|:|=)\s*\S+/i;

/** "credential" when the span gives a password or code, else nothing. */
export function credentialLabels(text: string): string[] {
  return CREDENTIAL.test(text) ? ["credential"] : [];
}

/** Labels of the injection patterns the span matches (beyond those in the privacy filter). */
export function injectionLabels(text: string): string[] {
  return INJECTION_RULES.filter((r) => r.re.test(text)).map((r) => r.label);
}
