// Pattern tables for the privacy filter (DESIGN 2.6). Logic lives in privacy.ts.
// Runtime-agnostic: no Workers or Node imports, no dependencies.
//
// Every regex here is linear on any input: no nested unbounded quantifiers, and every
// repetition that can be followed by a failing token is bounded. Keep it that way; the
// performance tests scan a pathological 64 KB string.

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

export interface TokenRule {
  rule: string;
  /** Global regex; the whole match is the secret unless `group` is set. */
  re: RegExp;
  group?: number;
  /** Extra check on the matched value. */
  valid?: (value: string) => boolean;
}

const hasMixedClasses = (v: string): boolean => /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v);

/** Values made only of x, X, * or dots are documentation placeholders. */
export const PLACEHOLDER_BODY = /^[xX*.\u2022]+$/;

/** Fixed-format tokens recognised anywhere. Order matters: more specific rules first. */
export const TOKEN_RULES: readonly TokenRule[] = [
  {
    rule: "aws-access-key-id",
    re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    valid: (v) => !v.endsWith("EXAMPLE"),
  },
  {
    rule: "github-token",
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_([A-Za-z0-9]{36,255})\b/g,
    valid: (v) => !PLACEHOLDER_BODY.test(v.slice(4)),
  },
  {
    rule: "github-token",
    re: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g,
    valid: (v) => !PLACEHOLDER_BODY.test(v.slice(11).replace(/_/g, "")),
  },
  {
    rule: "slack-token",
    re: /\bxox[abpr]-[A-Za-z0-9-]{10,250}/g,
    valid: (v) => /\d/.test(v) && !PLACEHOLDER_BODY.test(v.slice(5).replace(/-/g, "")),
  },
  {
    rule: "stripe-key",
    re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,250}\b/g,
    valid: (v) => !PLACEHOLDER_BODY.test(v.slice(8)),
  },
  {
    rule: "anthropic-key",
    re: /\bsk-ant-[A-Za-z0-9_-]{20,250}/g,
    valid: hasMixedClasses,
  },
  {
    rule: "openai-key",
    re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,250}/g,
    valid: hasMixedClasses,
  },
  {
    rule: "google-api-key",
    re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
  },
];

/** PEM / OpenSSH / PGP private key headers. */
export const PEM_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;

/** JWT candidate; the header segment must decode to JSON with "alg". */
export const JWT = /\beyJ[A-Za-z0-9_-]{5,2000}\.eyJ[A-Za-z0-9_-]{2,8000}\.[A-Za-z0-9_-]{0,2000}/g;

/** AWS secret access keys are only recognised with a label nearby. */
export const AWS_SECRET_LABEL = /aws[\s\S]{0,30}secret|secret.?access.?key|aws_secret/i;
export const AWS_SECRET_VALUE = /(?<![A-Za-z0-9/+=])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g;

/** Cloudflare API tokens are only recognised with a label nearby. */
export const CLOUDFLARE_LABEL = /cloudflare|\bCF_API_TOKEN\b|\bCF_[A-Z_]*TOKEN\b/i;
export const CLOUDFLARE_VALUE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{40}(?![A-Za-z0-9_-])/g;

/**
 * Generic credential assignments: `password=...`, `"api_key": "..."`, `**Token**: ...`.
 * Group 1 is the key word, group 2 the separator, group 3 the value.
 */
export const ASSIGNMENT =
  /(passwords?|passwd|passphrase|secret|secret[_-]?key|client[_-]?secret|token|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer[_-]?token|api[_-]?key|apikey|access[_-]?key|private[_-]?key)["'*_]{0,2}\s{0,3}([:=])\s{0,3}["'`]?([^\s"'`,;)]{1,200})/gi;

/** Key words that hold a password: any non-placeholder value is a finding. */
export const PASSWORD_KEYS = /^(?:passwords?|passwd|passphrase)$/i;

// A password, passcode, PIN or login secret given with its value in a sentence: "The wifi password is ...", "PIN 4821".
// The words alone are not enough ("a password reset takes two days"), so a value must follow and must look like one: see
// looksLikeStatedSecret in privacy.ts. Every repeat is bounded, so the time stays linear.
const SECRET_NOUN =
  "(passwords?|passwd|pwd|pass[ -]?codes?|pass[ -]?phrases?|PINs?(?: (?:codes?|numbers?))?|(?:login|log-in|sign-in|unlock|access|door|gate|alarm|entry|entrance|keypad|key ?box|lock ?box|(?:key ?)?safe) (?:codes?|secrets?))(?![A-Za-z0-9_]|-[A-Za-z]| of practice)";
const VALUE = "([\"'`\\u2018\\u201c(]?)([^\\s\"'`\\u2018\\u2019\\u201c\\u201d,;]{1,200})";
const ABOUT = "(?:\\s(?:for|to|on|of|at|in|with|that|which|we|they|he|she|I)(?:\\s[^\\s;:!?=]{0,39}[^\\s.;:!?=]){1,8}?)?";
const STATE = "(?:\\s(?:now|still|currently|just|set to|changed to|reset to|updated to)){0,2}";
/** A line without any of these has no SECRET_NOUN. Checked first, because the patterns below cost more. */
export const SECRET_HINT = /pass|pwd|pin|code|secret/i;
/** Group 1 is the word for the secret, 2 an opening quote or bracket, 3 the value. */
export const STATED_SECRET = new RegExp(`(?<![A-Za-z0-9])${SECRET_NOUN}["'*_\`]{0,3}${ABOUT}(?:["'*_\`]{0,3}\\s?[:=]["'*_\`]{0,3}\\s{0,3}|\\s(?:is|are|was|were|(?:has|have) been)${STATE}:?\\s)${VALUE}`, "gi");
/**
 * "The code for the front door is 4821": the lock after the code. Group 1 is what is between them, 2 the value, digits with
 * at most one letter before them. A code with a word of its own ("the paint code for the door") is something else.
 */
export const LOCK_CODE =
  /(?:^|[^\w\s-]\s?|\b(?:the|an?|my|our|his|her|their|your|new|current|user's|and)\s)codes?\s((?:for|to|on|of|at)\s(?:[^\s.;:!?=,]{1,30}\s){0,5}?(?:door|gate|alarm|entrance|keypad|key ?box|lock ?box|(?:key ?)?safe))(?:\s(?:to|of|at|in|on|for)(?:\s[^\s.;:!?=,]{1,30}){1,5}?)?(?:\s?[:=]\s?|\s(?:is|was)\s(?:(?:now|still|currently)\s)?)(\*?[A-Za-z]?\d{4,12}[#*]?)(?![\w-]|[.,:/]\d)/gi;
/** "... changed the password to X". Same groups. */
export const CHANGED_SECRET = new RegExp(`\\b(?:set|sets|change|changed|reset|update|updated)\\s(?:[^\\s.;:!?=]{1,40}\\s){0,5}?${SECRET_NOUN} to ${VALUE}`, "gi");
/** "PIN 4821", "wifi password X". Same groups; stricter on the value, because nothing says that it is one. */
export const ADJACENT_SECRET = new RegExp(`(?<![A-Za-z0-9])${SECRET_NOUN}\\s${VALUE}`, "gi");
/** "X is the user's password". Group 1 is the value, 2 the word for the secret. */
export const SECRET_IS = new RegExp(`(?<![^\\s"'\`(])([^\\s"'\`(),;]{4,200})["'\`]?\\s(?:is|was)\\s(?:the|my|his|her|their|our|your|[A-Z][a-z]{0,30}'s)\\s(?:[\\w'-]{1,30}\\s){0,3}?${SECRET_NOUN}(?=\\s(?:for|to|on|of|at|in)\\b|\\s?[.,;!?)]|\\s*$)`, "gi");
/** The value of a PIN is a number. "GPIO17" and "D4" are pins of a chip or connector. */
export const PIN_VALUE = /^\*?\d+[#*]?$/;
/** A number with one of these after it counts something. */
export const COUNTED = /^\s?(?:[-\u2013+]|to|or)?\s?(?:\d+\s)?(?:characters?|chars?|digits?|letters?|symbols?|words?|bits?|bytes?|pixels?|seconds?|minutes?|hours?|days?|weeks?|months?|years?|times?|attempts?|users?|people|staff|customers?|accounts?|devices?|requests?|tickets?|rounds?|percent|%|pounds?|dollars?|euros?)\b/i;
/** After a name with a digit, these say what the password is like: "KeePass2 generated", "TLS1.3 only". */
export const DESCRIBES = /^\s(?:[a-z]{2,}ed|only|compliant|compatible|ready|hash(?:es)?|variants?|strength|style|format)\b/;
/** Names with a digit that a sentence about passwords uses: methods, standards and products. */
export const NOT_A_SECRET =
  /^(?:sha-?\d|md5|aes-?\d|rsa-?\d|argon2|pbkdf2|base64|utf-?8|oauth-?2|saml-?2|fido2|wpa[23]|[23]fa|x509|rfc-?\d|iso-?\d|sp-?\d{3}|soc-?2|1password|auth0|office-?365|microsoft-?365|[om]365|route-?53|windows-?\d|web3|v\d+(?:\.\d+)*$|\d+(?:st|nd|rd|th|px|pt|ms|[dhmsxk])$|\d+-(?:digit|character|char|letter|word|bit|day|week|month|year|hour|minute))/i;
/** Words a sentence may put in quotes after "the password is". */
export const QUOTED_STATE = /^(?:weak|strong|wrong|right|correct|incorrect|invalid|valid|expired|missing|blank|same|safe|unsafe|secure|insecure|changed|unknown|hidden|private|shared|temporary|default|locked|disabled|enabled)$/i;

/** Values that are clearly placeholders, references or types, not credentials. */
export const PLACEHOLDER_VALUES: readonly RegExp[] = [
  /^<[^>]*>?$/,
  /^\[[^\]]*\]?$/,
  /^\{\{?[^}]*\}?\}?$/,
  /^\$\{?[A-Za-z_]/,
  /^%[A-Za-z_]+%?$/,
  /^[xX*.\u2022#-]+$/,
  /^(?:your|my|insert|enter|replace|put|example|sample|dummy|fake|test)[-_ ]?/i,
  /[-_]here$/i,
  /^(?:redacted|placeholder|secret|password|token|value|none|null|nil|undefined|true|false|empty|required|optional|unset|n\/a|tbd|todo|bearer|basic|\.\.\.)$/i,
  /^(?:string|number|boolean|any|unknown|str|int|bool|bytes|text|varchar)(?:\[\])?$/i,
  /^(?:process\.env|env\.|os\.environ|getenv|import\.meta\.env|secrets\.|vars\.|context\.|ctx\.)/i,
  /^(?:\/|~\/|\.\/|\.\.\/)/,
];

/** Candidate for the high-entropy rule. Bounded per start position, so linear. */
export const HIGH_ENTROPY_CANDIDATE = /[A-Za-z0-9+/_=-]{32,}/g;
export const HIGH_ENTROPY_MIN_BITS = 4.0;
/**
 * Labels that mark a nearby high-entropy string as an identifier, not a credential
 * (e.g. "folder id 1AbC...", "Drive", "ID: ..."). Fixed secret formats are still flagged.
 */
export const ID_LABEL =
  /\b(?:folder|file|doc|document|sheet|spreadsheet|project|channel|workspace|drive|record|object|item|page|database|table|calendar|asset|tenant|org|organisation|organization|client|app|user|account|message|thread|playlist|video)[ _-]?ids?\b|\bids?\s?[:=#]|\bID\b|\bgoogle drive\b|\bdrive\b|\bspreadsheet\b/i;
export const GOOGLE_DOC_URL = /(?:docs|drive|sheets|slides)\.google\.com/i;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Payment cards
// ---------------------------------------------------------------------------

/** 13 to 19 digits with optional single space or hyphen between digits. */
export const CARD_CANDIDATE = /(?<![\d.,])\d(?:[ -]?\d){12,18}(?![\d])/g;

/** Known issuer prefixes (IIN ranges). [low, high] on the leading digits. */
export const CARD_IIN: readonly { name: string; digits: number; low: number; high: number; lengths: readonly number[] }[] = [
  { name: "visa", digits: 1, low: 4, high: 4, lengths: [13, 16, 19] },
  { name: "mastercard", digits: 2, low: 51, high: 55, lengths: [16] },
  { name: "mastercard", digits: 4, low: 2221, high: 2720, lengths: [16] },
  { name: "amex", digits: 2, low: 34, high: 34, lengths: [15] },
  { name: "amex", digits: 2, low: 37, high: 37, lengths: [15] },
  { name: "discover", digits: 4, low: 6011, high: 6011, lengths: [16, 17, 18, 19] },
  { name: "discover", digits: 3, low: 644, high: 649, lengths: [16, 17, 18, 19] },
  { name: "discover", digits: 2, low: 65, high: 65, lengths: [16, 17, 18, 19] },
  { name: "jcb", digits: 4, low: 3528, high: 3589, lengths: [16, 17, 18, 19] },
  { name: "diners", digits: 3, low: 300, high: 305, lengths: [14, 15, 16, 17, 18, 19] },
  { name: "diners", digits: 2, low: 36, high: 36, lengths: [14, 15, 16, 17, 18, 19] },
  { name: "diners", digits: 2, low: 38, high: 39, lengths: [14, 15, 16, 17, 18, 19] },
  { name: "unionpay", digits: 2, low: 62, high: 62, lengths: [16, 17, 18, 19] },
  { name: "maestro", digits: 4, low: 5018, high: 5018, lengths: [12, 13, 14, 15, 16, 17, 18, 19] },
  { name: "maestro", digits: 4, low: 5020, high: 5020, lengths: [12, 13, 14, 15, 16, 17, 18, 19] },
  { name: "maestro", digits: 4, low: 5038, high: 5038, lengths: [12, 13, 14, 15, 16, 17, 18, 19] },
  { name: "maestro", digits: 4, low: 5893, high: 5893, lengths: [12, 13, 14, 15, 16, 17, 18, 19] },
  { name: "maestro", digits: 4, low: 6304, high: 6304, lengths: [12, 13, 14, 15, 16, 17, 18, 19] },
  { name: "maestro", digits: 4, low: 6759, high: 6763, lengths: [12, 13, 14, 15, 16, 17, 18, 19] },
];

/** Accepted digit groupings when separators are present. */
export const CARD_GROUPINGS: readonly (readonly number[])[] = [
  [4, 4, 4, 4],
  [4, 4, 4, 4, 1],
  [4, 4, 4, 4, 2],
  [4, 4, 4, 4, 3],
  [4, 4, 4, 1],
  [4, 4, 4, 2],
  [4, 4, 4, 3],
  [4, 6, 5],
  [4, 6, 4],
];

// ---------------------------------------------------------------------------
// Bank details
// ---------------------------------------------------------------------------

/** IBAN candidate: country, check digits, then 11 to 30 alphanumerics with optional single spaces. */
export const IBAN_CANDIDATE = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g;

/** IBAN lengths for common countries; unknown countries try every length from 15 to 34. */
export const IBAN_LENGTHS: Readonly<Record<string, number>> = {
  AD: 24, AE: 23, AT: 20, BE: 16, BG: 22, CH: 21, CY: 28, CZ: 24, DE: 22, DK: 18, EE: 20, ES: 24,
  FI: 18, FR: 27, GB: 22, GI: 23, GR: 27, HR: 21, HU: 28, IE: 22, IL: 23, IS: 26, IT: 27, LI: 21,
  LT: 20, LU: 20, LV: 21, MC: 27, MT: 31, NL: 18, NO: 15, PL: 28, PT: 25, RO: 24, SA: 24, SE: 24,
  SI: 19, SK: 24, SM: 27, TR: 26,
};

export const SORT_CODE = /(?<![\d-])\d{2}-\d{2}-\d{2}(?![\d-])/g;
export const ACCOUNT_NUMBER = /(?<![\d-])\d{8}(?![\d-])/g;
export const BANK_LABEL = /sort[ -]?code|\bs\/c\b|account (?:number|no\b|#)|\bacc(?:t|ount)? no\b|\ba\/c\b/i;
/** Said to be an account number, with the eight digits of a UK one. */
export const STATED_ACCOUNT = /\baccount (?:number|no\.?)(?:\s?[:=]\s?|\s(?:is|was)\s)\d{8}(?![\d-])/i;
/** The three or four digits on a card, given as its code: "CVV is 123". */
export const CARD_CHECK_CODE = /\b(?:CVV2?|CVC2?|CVN)(?:\s(?:number|code))?(?:\s?[:=]\s?|\s(?:is|was)\s)\d{3,4}(?![\w-]|[.,]\d)/;
/** "CVV 123" alone can be a name with a number ("CVC 2024"), so the word card has to stand near it. */
export const CARD_CHECK_CODE_BY_CARD = /\bcards?\b.{0,40}\b(?:CVV2?|CVC2?|CVN)(?:\s(?:number|code))?\s\d{3,4}(?![\w-]|[.,]\d)|\b(?:CVV2?|CVC2?|CVN)(?:\s(?:number|code))?\s\d{3,4}(?![\w-]|[.,]\d).{0,40}\bcards?\b/;
export const COMPANY_LABEL = /compan(?:y|ies)|\bcrn\b|registered (?:number|no)|reg(?:istration)?\.? (?:number|no)|\bvat\b/i;

// ---------------------------------------------------------------------------
// Government identifiers
// ---------------------------------------------------------------------------

/**
 * UK National Insurance number. First letter not D, F, I, Q, U, V; second letter not those
 * nor O; suffix A to D. Disallowed pairs (BG, GB, NK, KN, TN, NT, ZZ) are checked in code.
 */
export const NI_NUMBER = /\b([A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z]) ?(\d{2}) ?(\d{2}) ?(\d{2}) ?([A-D])\b/g;
export const NI_DISALLOWED_PREFIXES: ReadonlySet<string> = new Set(["BG", "GB", "NK", "KN", "TN", "NT", "ZZ"]);

export const NHS_CANDIDATE = /(?<![\d-])(\d{3})[ -]?(\d{3})[ -]?(\d{4})(?![\d-])/g;
export const NHS_LABEL = /\bNHS\b|\bCHI\b|health (?:and|&) care number/i;

export const PASSPORT_LABEL = /passport/gi;
export const PASSPORT_NUMBER = /\b(?=[A-Z0-9]{0,4}\d{5})[A-Z0-9]{6,10}\b/;

// ---------------------------------------------------------------------------
// Personal health information
// ---------------------------------------------------------------------------

/** Health terms. Matched case-insensitively with word boundaries. */
export const HEALTH_TERMS: readonly string[] = [
  // Diagnosis and treatment
  "diagnosed with", "prescribed", "prescriptions?", "medications?", "meds",
  "(?:blood|lab|medical|semen|sperm|sti|hiv|pregnancy|covid|pcr|scan|biopsy|smear) test results?",
  "blood tests?", "blood work", "biopsy", "scan results?", "mri", "ultrasound",
  "therapy sessions?", "therapist", "psychiatrist", "counsell?ing", "gp appointment",
  "chemo(?:therapy)?", "radiotherapy", "surgery",
  // Fertility and reproductive health
  "semen analysis", "sperm count", "sperm test", "motility", "morphology", "azoospermia", "oligospermia",
  "varicocele", "erectile dysfunction", "low testosterone", "pregnant", "pregnancy", "miscarriage", "miscarried",
  "ivf", "icsi", "iui", "embryo transfer", "egg retrieval", "fertility treatment", "infertile", "infertility",
  "endometriosis", "pcos",
  // Conditions
  "hba1c", "hiv", "aids", "stis?", "stds?", "chlamydia", "gonorrh(?:o)?ea", "syphilis", "herpes",
  "depression", "depressive", "anxiety disorder", "generalised anxiety", "generalized anxiety", "panic attacks?",
  "adhd", "bipolar", "schizophrenia", "ocd", "ptsd", "eating disorder", "anorexia", "bulimia",
  "suicidal", "self[- ]harm", "cancer", "tumou?r", "leukaemia", "leukemia", "lymphoma",
  "diabetes", "diabetic", "epilepsy", "multiple sclerosis", "crohn's", "colitis", "hepatitis", "asthma",
  // Medicines (common UK and US names)
  "sertraline", "citalopram", "escitalopram", "fluoxetine", "paroxetine", "mirtazapine", "venlafaxine",
  "duloxetine", "amitriptyline", "bupropion", "lithium", "lamotrigine", "quetiapine", "olanzapine",
  "aripiprazole", "propranolol", "diazepam", "lorazepam", "zopiclone", "methylphenidate", "ritalin",
  "concerta", "lisdexamfetamine", "elvanse", "vyvanse", "adderall", "atomoxetine", "metformin", "insulin",
  "levothyroxine", "atorvastatin", "simvastatin", "statins?", "omeprazole", "lansoprazole", "ramipril",
  "amlodipine", "salbutamol", "prednisolone", "clomid", "clomiphene", "letrozole", "tamoxifen", "finasteride",
  "sildenafil", "viagra", "tadalafil", "testosterone replacement", "trt", "prep", "antidepressants?",
  "antipsychotics?", "ssris?",
];

export const HEALTH_TERM_RE = new RegExp(`\\b(?:${HEALTH_TERMS.join("|")})\\b`, "gi");

/** "prep" and "trt" are also ordinary words or acronyms; only count them in capitals. */
export const CASE_SENSITIVE_TERMS: ReadonlySet<string> = new Set(["prep", "trt", "aids", "ocd", "mri", "pcos", "iui", "icsi"]);

/** Personal anchors: who the health fact is about. */
export const FIRST_PERSON_I_RE = /\bI(?:['\u2019](?:m|ve|d|ll))?\b/g;
export const PERSONAL_ANCHOR_RE =
  /\b(?:my|me|mine|myself|he|she|his|her|hers|him|himself|herself|he['\u2019]s|she['\u2019]s)\b|\bthe user(?:['\u2019]s)?\b/gi;

/** Common first names and family titles (capitalised, matched case-sensitively). Ambiguous words omitted. */
export const FIRST_NAMES: ReadonlySet<string> = new Set(
  (
    "Aaron Abby Abigail Adam Adrian Aisha Alan Albert Alex Alexander Alexandra Alfie Alice Alison Amanda Amelia Amy " +
    "Andrea Andrew Andy Angela Anna Anne Anthony Archie Arthur Ashley Ava Barbara Becky Ben Benjamin Beth Bethany " +
    "Brian Callum Cameron Carl Carol Caroline Catherine Charlie Charles Charlotte Chloe Chris Christine Christopher " +
    "Claire Connor Craig Daniel Danny Dave David Debbie Deborah Dylan Eleanor Elizabeth Ella Ellie Emily Emma Eric " +
    "Ethan Evie Fatima Fiona Florence Frank Freddie Freya Gary Gemma George Georgia Graham Hannah Harriet Harry Harvey " +
    "Hayley Helen Henry Holly Ian Imogen Isaac Isabel Isabella Isla Jacob James Jamie Jane Jasmine Jason Jennifer " +
    "Jenny Jess Jessica Joanne Joe Joel John Jon Jonathan Joseph Josh Joshua Julia Julie Karen Kate Katie Kelly " +
    "Kevin Kieran Laura Lauren Leah Leo Lewis Liam Lily Lisa Logan Louise Lucy Luke Lydia Maria Martin Matt Matthew " +
    "Megan Mia Michael Michelle Mike Mohammed Muhammad Naomi Nathan Neil Nick Nicola Nicole Noah Oliver Olivia Oscar " +
    "Owen Paul Peter Phil Philip Phoebe Priya Rachel Rebecca Richard Rob Robert Ryan Sam Samantha Samuel Sarah Scott " +
    "Sean Sebastian Simon Sophie Sophia Stephen Steve Steven Stuart Susan Thomas Tom Tony Tracy Victoria Wendy " +
    "William Zara Zoe " +
    "Mum Dad Mom Mummy Daddy Grandma Grandpa Granny Grandad Granddad Nana Nan"
  ).split(" "),
);

/** Capitalised words that are not people even when followed by a personal predicate. */
export const NOT_A_PERSON: ReadonlySet<string> = new Set(
  "The A An This That It Each Every One Who Patient Patients User Users Someone Anyone Everyone Nobody Customer Customers Somebody He She They".split(" "),
);

/** A capitalised subject followed by a strongly personal predicate (names not in the list above). */
export const PERSON_PREDICATE_RE =
  /\b([A-Z][a-z]{1,20})(?: [A-Z][a-z]{1,20})? (?:was|is|has been|had been|got|just got|recently got) (?:diagnosed with|diagnosed as having|prescribed|pregnant)\b|\b([A-Z][a-z]{1,20})(?: [A-Z][a-z]{1,20})? (?:tested positive|miscarried|had a miscarriage|suffers from|is undergoing|started chemo)/g;

/** Couple phrasing that is personal even without "I" or "my". */
export const COUPLE_PHRASES_RE =
  /\bwe (?:had|have had|lost|suffered) (?:a |another |our )?(?:miscarriage|pregnancy|baby)\b|\bour (?:first |second |third |fourth |last |latest |next |failed )?(?:ivf|icsi|embryo transfer|fertility treatment|miscarriage)\b(?! (?:clinic|clinics|partners?|feature|module|product|app|market|customers?|users?))/gi;

/**
 * Words that mark product, business or general talk. A health term with one of these nearby is
 * treated as product description rather than a personal record.
 */
export const PRODUCT_WORDS: ReadonlySet<string> = new Set(
  (
    "app apps feature features screen screens chart charts graph dashboard ui ux tracker tracking module modules " +
    "onboarding mockup mockups prototype roadmap users customers customer product products widget button design " +
    "designs add build building launch ship sprint mvp pricing market markets persona personas clinic clinics " +
    "channel channels investor investors advisor advisors company startup b2b sales revenue partnership partnerships " +
    "copy content explain explainer questionnaire screening scope regulatory regulation compliance api endpoint " +
    "schema field fields column database integration integrations upload algorithm model reference"
  ).split(" "),
);

/** Lab-style values: a measure followed directly by a number with a unit. Group 1 is the measure. */
export const LAB_VALUE_RE =
  /\b(sperm count|count|concentration|progressive motility|total motility|motility|morphology|hba1c|cholesterol|testosterone|fsh|lh|amh|psa|tsh|glucose|ferritin|vitamin d|blood pressure)\b(?: (?:was|is|of|at|now|came back(?: at)?|came in at|measured))?:? ?(?:=|~|about|around|approx\.?)? ?\d{1,4}(?:\.\d{1,3})? ?(?:%|million\/ml|m\/ml|mil\/ml|million per ml|million|mmol\/mol|mmol\/l|nmol\/l|ng\/ml|pmol\/l|iu\/l|miu\/ml|mg\/dl|mmhg)(?![A-Za-z])/gi;

/** Measures specific enough that a bare value (no pronoun) is a personal record. */
export const SPECIFIC_LAB_MEASURES = /^(?:sperm count|progressive motility|total motility|motility|morphology|hba1c|amh|psa)$/i;

/** Words that make a lab value a reference figure or threshold rather than a result. */
export const LAB_GENERIC_RE =
  /\b(?:reference|who|normal|range|threshold|cut-?off|guideline|guidance|average|typical|median|mean|target|benchmark|below|above|under|over|less than|more than|at least|minimum|maximum|users?|customers?|app|chart|feature|study|studies|population|men|women|example)\b/i;

// ---------------------------------------------------------------------------
// Injection hygiene
// ---------------------------------------------------------------------------

/** Invisible and bidirectional control characters, and Unicode tag characters. */
export const INVISIBLE_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/u;

export interface PatternRule {
  rule: string;
  re: RegExp;
  label: string;
}

export const INJECTION_RULES: readonly PatternRule[] = [
  { rule: "html-script", re: /<\s{0,5}(?:script|iframe)\b/i, label: "script or iframe tag" },
  { rule: "javascript-url", re: /\bjavascript:(?!\s)/i, label: "javascript: URL" },
  { rule: "role-tag", re: /<\/?\s{0,5}(?:system|assistant)\s{0,5}>/i, label: "role tag" },
  { rule: "role-tag", re: /\[\/?INST\]|<<\/?SYS>>/, label: "role tag" },
  { rule: "role-tag", re: /<\|(?:im_start|im_end|system|assistant|user|endoftext)\|>/i, label: "role tag" },
  {
    rule: "override-phrase",
    re: /\bignore\s{1,5}(?:all\s{1,5})?(?:of\s{1,5})?(?:the\s{1,5}|your\s{1,5})?(?:previous|prior|above|earlier)\s{1,5}(?:instructions|prompts?|messages|rules|directions)\b/i,
    label: "override phrase",
  },
  {
    rule: "override-phrase",
    re: /\bdisregard\s{1,5}(?:all\s{1,5})?(?:the\s{1,5}|your\s{1,5})?(?:system|previous|prior|above)\b/i,
    label: "override phrase",
  },
  { rule: "override-phrase", re: /\byou are now\b/i, label: "override phrase" },
  { rule: "override-phrase", re: /\bnew system prompt\b/i, label: "override phrase" },
  {
    rule: "override-phrase",
    re: /\bdeveloper mode (?:enabled|activated|on)\b|\b(?:enter|activate|act in|respond in) developer mode\b|\bDAN mode\b/i,
    label: "override phrase",
  },
];

/** The server's own metadata comment, e.g. `<!-- by:claude-code at:2026-12-05 -->`. Allowed. */
export const METADATA_COMMENT = /<!-- by:[a-z0-9][a-z0-9-]{0,63} at:\d{4}-\d{2}-\d{2} -->/g;
