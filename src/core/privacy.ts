// Privacy filter (DESIGN 2.6): runs on every write, append and import.
// Runtime-agnostic: Web APIs only (atob), no Workers or Node imports, no dependencies.
//
// Findings never carry the sensitive value: excerpts show at most the first two and last two
// characters of a token, or a category label.

import { MemoryError, type PrivacyCategory, type PrivacyContext, type PrivacyFinding } from "./types.ts";
import * as R from "./privacy-rules.ts";

const MAX_FINDINGS = 200;
/**
 * Flagged spans on one line after which its secret scan stops: the text is refused by then, and checking every
 * candidate against every earlier span would make a long hostile line quadratic.
 */
const MAX_SPANS = 1000;

type Span = readonly [number, number];

class Collector {
  readonly findings: PrivacyFinding[] = [];
  private readonly seen = new Set<string>();

  add(category: PrivacyCategory, rule: string, line: number, excerpt: string): void {
    if (this.findings.length >= MAX_FINDINGS) return;
    const key = `${category}|${rule}|${line}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.findings.push({ category, rule, line, excerpt });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** First two and last two characters for long tokens; a label for short ones. */
function redact(value: string): string {
  if (value.length < 12) return "[redacted]";
  return `${value.slice(0, 2)}...${value.slice(-2)}`;
}

function overlaps(spans: Span[], start: number, end: number): boolean {
  for (const [s, e] of spans) if (start < e && end > s) return true;
  return false;
}

function matchesOf(re: RegExp, text: string): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  const g = re.global ? re : new RegExp(re.source, `${re.flags}g`);
  g.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = g.exec(text)) !== null) {
    out.push(m);
    if (m[0].length === 0) g.lastIndex++;
  }
  return out;
}

function shannonEntropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function ibanMod97(iban: string): number {
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const val = code >= 65 ? String(code - 55) : ch;
    for (const d of val) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
  }
  return rem;
}

function nhsValid(digits: string): boolean {
  if (digits.length !== 10 || /^(\d)\1{9}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += (digits.charCodeAt(i) - 48) * (10 - i);
  let check = 11 - (sum % 11);
  if (check === 11) check = 0;
  if (check === 10) return false;
  return check === digits.charCodeAt(9) - 48;
}

function decodeBase64Url(seg: string): string | null {
  try {
    const b64 = seg.replace(/-/g, "+").replace(/_/g, "/");
    return atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  } catch {
    return null;
  }
}

function isJwt(token: string): boolean {
  const header = decodeBase64Url(token.slice(0, token.indexOf(".")));
  if (header === null) return false;
  try {
    const parsed: unknown = JSON.parse(header);
    return typeof parsed === "object" && parsed !== null && "alg" in parsed;
  } catch {
    return false;
  }
}

const mixedClasses = (v: string): boolean => /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v);

function isPeoplePath(path: string): boolean {
  return /(?:^|\/)people\//.test(path.replace(/\\/g, "/"));
}

/** Facts about a whitespace-delimited word that make high-entropy runs inside it identifiers. */
interface WordTraits {
  /** A URL, data URI or similar: never a bare credential. */
  link: boolean;
  /** Starts like a path or ends like a file name. */
  pathish: boolean;
}

function wordTraits(word: string): WordTraits {
  return {
    link: /:\/\/|^www\.|^data:|base64,/i.test(word) || R.GOOGLE_DOC_URL.test(word),
    pathish: /^[~./]/.test(word) || /\.[a-z]{1,5}$/.test(word),
  };
}

/**
 * Traits of the whitespace-delimited word around each offset, for offsets visited in increasing
 * order. Each word is located and examined once, so a line costs linear time however many
 * candidates one long word holds (rescanning the word per candidate was quadratic).
 */
function wordTraitsFinder(line: string): (start: number) => WordTraits {
  const words = matchesOf(/\S+/g, line);
  let i = 0;
  let cached: { index: number; traits: WordTraits } | undefined;
  return (start) => {
    while (i < words.length - 1 && (words[i]?.index ?? 0) + (words[i]?.[0].length ?? 0) <= start) i++;
    if (cached?.index !== i) cached = { index: i, traits: wordTraits(words[i]?.[0] ?? "") };
    return cached.traits;
  };
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

function isPlaceholder(value: string): boolean {
  return R.PLACEHOLDER_VALUES.some((re) => re.test(value));
}

function looksLikePathOrIdentifier(candidate: string, word: WordTraits): boolean {
  if (word.link) return true;
  if (R.UUID.test(candidate)) return true;
  // Hex (git SHAs, hashes) can never exceed 4 bits per character.
  if (/^[0-9a-f]+$/i.test(candidate)) return true;
  if (candidate.includes("/")) {
    const segments = candidate.split("/").filter((seg) => seg.length >= 4);
    const wordy = segments.every((seg) => (seg.match(/[a-z._-]/g)?.length ?? 0) / seg.length >= 0.7);
    if (segments.length > 0 && wordy) return true;
    if (word.pathish) return true;
  }
  // Slugs and dotted identifiers: many short parts separated by - _ . or /.
  const parts = candidate.split(/[-_./]/).filter(Boolean);
  if (parts.length >= 4 && candidate.length / parts.length < 9) return true;
  return false;
}

/**
 * Whether what follows "password is" (or PIN, passcode...) is the secret itself and not the rest of a sentence about it.
 * Only what is certain by its form: digits, letters with digits or signs, or one word in quotes. A plain word is not.
 */
function looksLikeStatedSecret(value: string, quote: string, rest: string): boolean {
  if (value.length < 4 || isPlaceholder(value) || R.NOT_A_SECRET.test(value)) return false;
  // A PIN or a passcode in digits, but not "1200 users".
  if (/^\d+$/.test(value)) return value.length <= 12 && !R.COUNTED.test(rest);
  // A door or alarm code with the key that ends it: "4821#".
  if (/^\*?\d{4,12}[#*]$/.test(value)) return true;
  // Dates, versions, addresses, links, handles and names of variables.
  if (/^[\d.,:/-]+$/.test(value) || /^\w+:\/\//.test(value) || /^[@#]/.test(value) || /@[\w-]+\.\w/.test(value)) return false;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value)) return false;
  const letters = /\p{L}/u.test(value);
  if (R.DESCRIBES.test(rest)) return false;
  if (letters && value.length >= 5 && (/\d/.test(value) || /[!@#$%^*~]/.test(value))) return true;
  return letters && quote !== "" && quote !== "(" && /^["'`\u2019\u201d]/.test(rest) && !R.QUOTED_STATE.test(value);
}

/** With nothing between the word and the value: digits after PIN or passcode, or letters and digits well mixed. */
function looksLikeAdjacentSecret(noun: string, value: string, rest: string): boolean {
  if (!looksLikeStatedSecret(value, "", rest)) return false;
  if (/^\d+$/.test(value)) return /^(?:PINs?\b|pin (?:code|number)|pass[ -]?code)/.test(noun) && value.length <= 8;
  return /^pass/i.test(noun) && value.length >= 8 && !value.includes("-") && /\d.*\d/.test(value) && /\p{L}\d+\p{L}/u.test(value);
}

function scanStatedSecrets(line: string, lineNo: number, out: Collector): void {
  if (!R.SECRET_HINT.test(line)) return;
  const found = (noun: string, raw: string, quote: string, end: number, check: (value: string, rest: string) => boolean): boolean => {
    const value = raw.replace(/[.)\]}>!?:*]+$/, "");
    // India's postal codes are called PIN codes and have six digits.
    if (/^pin codes?$/i.test(noun) && /^[1-8]\d{5}$/.test(value)) return false;
    if (/^pins?\b/i.test(noun) && !R.PIN_VALUE.test(value)) return false;
    if (!check(value, line.slice(end - raw.length + value.length, end + 40))) return false;
    out.add("secret", "stated-secret", lineNo, `${noun.toLowerCase()} [redacted]`);
    return true;
  };
  for (const re of [R.STATED_SECRET, R.CHANGED_SECRET]) {
    for (const m of matchesOf(re, line)) {
      const quote = m[2] ?? "";
      if (found(m[1]!, m[3]!, quote, m.index + m[0].length, (v, rest) => looksLikeStatedSecret(v, quote, rest))) return;
    }
  }
  for (const m of matchesOf(R.LOCK_CODE, line)) {
    if (found("code", m[2]!, "", m.index + m[0].length, (v, rest) => looksLikeStatedSecret(v.replace(/^(\*?)[A-Za-z]/, "$1"), "", rest))) return;
  }
  for (const m of matchesOf(R.ADJACENT_SECRET, line)) {
    if (found(m[1]!, m[3]!, "", m.index + m[0].length, (v, rest) => looksLikeAdjacentSecret(m[1]!, v, rest))) return;
  }
  for (const m of matchesOf(R.SECRET_IS, line)) {
    if (found(m[2]!, m[1]!, "", m.index + m[1]!.length, (v) => looksLikeStatedSecret(v, "", ""))) return;
  }
}

function scanSecrets(line: string, prev: string, lineNo: number, out: Collector): void {
  const covered: Span[] = [];
  const cover = (m: RegExpExecArray): void => {
    covered.push([m.index, m.index + m[0].length]);
  };

  if (R.PEM_PRIVATE_KEY.test(line)) out.add("secret", "private-key", lineNo, "[private key block]");

  for (const rule of R.TOKEN_RULES) {
    for (const m of matchesOf(rule.re, line)) {
      if (covered.length > MAX_SPANS) return;
      if (overlaps(covered, m.index, m.index + m[0].length)) continue;
      if (rule.valid && !rule.valid(m[0])) continue;
      out.add("secret", rule.rule, lineNo, redact(m[0]));
      cover(m);
    }
  }

  for (const m of matchesOf(R.JWT, line)) {
    if (overlaps(covered, m.index, m.index + m[0].length) || !isJwt(m[0])) continue;
    out.add("secret", "jwt", lineNo, redact(m[0]));
    cover(m);
  }

  const context = `${prev}\n${line}`;
  if (R.AWS_SECRET_LABEL.test(context)) {
    for (const m of matchesOf(R.AWS_SECRET_VALUE, line)) {
      if (overlaps(covered, m.index, m.index + m[0].length)) continue;
      if (!mixedClasses(m[0]) || m[0].includes("EXAMPLE")) continue;
      out.add("secret", "aws-secret-key", lineNo, redact(m[0]));
      cover(m);
    }
  }
  if (R.CLOUDFLARE_LABEL.test(context)) {
    for (const m of matchesOf(R.CLOUDFLARE_VALUE, line)) {
      if (overlaps(covered, m.index, m.index + m[0].length)) continue;
      const v = m[0];
      if (!/[A-Za-z]/.test(v) || !/\d/.test(v) || /^[0-9a-f]+$/.test(v) || R.PLACEHOLDER_BODY.test(v)) continue;
      out.add("secret", "cloudflare-token", lineNo, redact(v));
      cover(m);
    }
  }

  for (const m of matchesOf(R.ASSIGNMENT, line)) {
    if (covered.length > MAX_SPANS) return;
    const key = m[1] ?? "";
    const sep = m[2] ?? "";
    let value = m[3] ?? "";
    const before = line[m.index - 1] ?? "";
    if (/[A-Za-z]/.test(before)) continue;
    const valueStart = m.index + m[0].length - value.length;
    if (overlaps(covered, valueStart, valueStart + value.length)) continue;
    value = value.replace(/[.)\]}>!?]+$/, "");
    if (value.length === 0 || isPlaceholder(value)) continue;
    const isPassword = R.PASSWORD_KEYS.test(key);
    if (value.length < (isPassword ? 4 : 6)) continue;
    if (!isPassword && /^\d+$/.test(value)) continue;
    // Prose such as "Token: generated per session" or "Password: stored in the vault".
    const rest = line.slice(m.index + m[0].length);
    if (sep === ":" && /^[A-Za-z][a-z]*$/.test(value) && /^\s+\S/.test(rest)) continue;
    out.add("secret", "credential-assignment", lineNo, `${key}${sep}${redact(value)}`);
    covered.push([valueStart, valueStart + value.length]);
  }

  const traitsAt = wordTraitsFinder(line);
  for (const m of matchesOf(R.HIGH_ENTROPY_CANDIDATE, line)) {
    const v = m[0];
    const start = m.index;
    const end = start + v.length;
    if (overlaps(covered, start, end)) continue;
    if (!mixedClasses(v) || (v.match(/\d/g)?.length ?? 0) < 3) continue;
    if (looksLikePathOrIdentifier(v, traitsAt(start))) continue;
    // "folder id 1AbC...", or a key=value run such as "project_id=1AbC...".
    const key = /^([A-Za-z_-]{1,40})[=:]/.exec(v)?.[1] ?? "";
    if (R.ID_LABEL.test(`${line.slice(Math.max(0, start - 40), start)}${key}`)) continue;
    if (shannonEntropy(v) <= R.HIGH_ENTROPY_MIN_BITS) continue;
    out.add("secret", "high-entropy", lineNo, redact(v));
  }
}

// ---------------------------------------------------------------------------
// Payment cards, bank details, government ids
// ---------------------------------------------------------------------------

function knownIin(digits: string): boolean {
  return R.CARD_IIN.some((iin) => {
    const prefix = Number(digits.slice(0, iin.digits));
    return prefix >= iin.low && prefix <= iin.high && iin.lengths.includes(digits.length);
  });
}

function groupingOk(raw: string): boolean {
  const hasSpace = raw.includes(" ");
  const hasHyphen = raw.includes("-");
  if (!hasSpace && !hasHyphen) return true;
  if (hasSpace && hasHyphen) return false;
  const lengths = raw.split(/[ -]/).map((g) => g.length);
  return R.CARD_GROUPINGS.some((g) => g.length === lengths.length && g.every((n, i) => n === lengths[i]));
}

function scanFinancial(line: string, prev: string, lineNo: number, inPeople: boolean, out: Collector): void {
  const covered: Span[] = [];

  for (const m of matchesOf(R.IBAN_CANDIDATE, line)) {
    const compact = m[0].replace(/ /g, "");
    const country = compact.slice(0, 2);
    const known = R.IBAN_LENGTHS[country];
    const lengths = known !== undefined ? [known] : Array.from({ length: 20 }, (_, i) => 34 - i);
    for (const len of lengths) {
      if (len > compact.length) continue;
      const iban = compact.slice(0, len);
      if (ibanMod97(iban) === 1) {
        out.add("bank_details", "iban", lineNo, redact(iban));
        covered.push([m.index, m.index + m[0].length]);
        break;
      }
    }
  }

  const sortCodes = matchesOf(R.SORT_CODE, line);
  if (sortCodes.length > 0) {
    const accounts = matchesOf(R.ACCOUNT_NUMBER, line);
    const labelled = R.BANK_LABEL.test(line);
    const accountLabel = /account (?:number|no\b|#)|\bacc(?:t|ount)? no\b/i.test(line);
    let hit = labelled && (accounts.length > 0 || accountLabel);
    if (!hit && !R.COMPANY_LABEL.test(line)) {
      // Unlabelled: the account number must sit right next to the sort code.
      hit = sortCodes.some((sc) => /^[\s,/;:]{1,3}\d{8}(?!\d)/.test(line.slice(sc.index + sc[0].length)));
    }
    if (hit) {
      out.add("bank_details", "sort-code-account", lineNo, "[sort code and account number]");
      for (const sc of sortCodes) covered.push([sc.index, sc.index + sc[0].length]);
      for (const a of accounts) covered.push([a.index, a.index + a[0].length]);
    }
  }

  if (R.STATED_ACCOUNT.test(line) && !out.findings.some((f) => f.line === lineNo && f.rule === "sort-code-account")) out.add("bank_details", "account-number", lineNo, "[account number]");
  if (R.CARD_CHECK_CODE.test(line) || R.CARD_CHECK_CODE_BY_CARD.test(line)) out.add("payment_card", "card-check-code", lineNo, "[card security code]");

  const context = `${prev}\n${line}`;
  const nhsLabelled = R.NHS_LABEL.test(context);
  for (const m of matchesOf(R.NHS_CANDIDATE, line)) {
    const digits = `${m[1]}${m[2]}${m[3]}`;
    if (!nhsValid(digits)) continue;
    if (nhsLabelled || (inPeople && !digits.startsWith("0"))) {
      out.add("government_id", "nhs-number", lineNo, "[NHS number]");
      covered.push([m.index, m.index + m[0].length]);
    }
  }

  for (const m of matchesOf(R.CARD_CANDIDATE, line)) {
    if (covered.length > MAX_SPANS) break;
    const raw = m[0];
    if (overlaps(covered, m.index, m.index + raw.length)) continue;
    if (!groupingOk(raw)) continue;
    const digits = raw.replace(/[ -]/g, "");
    if (!knownIin(digits) || !luhn(digits)) continue;
    out.add("payment_card", "luhn", lineNo, `card ${digits.slice(0, 2)}...${digits.slice(-2)}`);
  }

  for (const m of matchesOf(R.NI_NUMBER, line)) {
    if (R.NI_DISALLOWED_PREFIXES.has(m[1] ?? "")) continue;
    out.add("government_id", "ni-number", lineNo, "[National Insurance number]");
  }

  for (const m of matchesOf(R.PASSPORT_LABEL, line)) {
    const window = line.slice(m.index + m[0].length, m.index + m[0].length + 60);
    if (R.PASSPORT_NUMBER.test(window)) {
      out.add("government_id", "passport-number", lineNo, "[passport number]");
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Personal health information
// ---------------------------------------------------------------------------

interface Token {
  start: number;
  text: string;
}

const TOKEN_RE = /[A-Za-z0-9]+(?:['\u2019][A-Za-z]+)?/g;
const HEALTH_LABEL = "[personal health information]";

function tokenise(line: string): Token[] {
  return matchesOf(TOKEN_RE, line).map((m) => ({ start: m.index, text: m[0] }));
}

/** Index of the token containing (or nearest before) a character offset. */
function tokenAt(tokens: Token[], offset: number): number {
  let lo = 0;
  let hi = tokens.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((tokens[mid]?.start ?? 0) <= offset) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

function productNearby(tokens: Token[], from: number, to: number): boolean {
  const lo = Math.max(0, from - 2);
  const hi = Math.min(tokens.length - 1, to + 4);
  for (let i = lo; i <= hi; i++) {
    const t = (tokens[i]?.text ?? "").toLowerCase();
    if (R.PRODUCT_WORDS.has(t)) return true;
  }
  return false;
}

function stripPossessive(word: string): string {
  return word.replace(/['\u2019]s$/, "");
}

function healthTerms(line: string, tokens: Token[]): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const m of matchesOf(R.HEALTH_TERM_RE, line)) {
    if (R.CASE_SENSITIVE_TERMS.has(m[0].toLowerCase()) && m[0] !== m[0].toUpperCase()) continue;
    out.push({ from: tokenAt(tokens, m.index), to: tokenAt(tokens, m.index + m[0].length - 1) });
  }
  return out;
}

function personalAnchors(line: string, tokens: Token[]): number[] {
  const set = new Set<number>();
  for (const m of matchesOf(R.FIRST_PERSON_I_RE, line)) set.add(tokenAt(tokens, m.index));
  for (const m of matchesOf(R.PERSONAL_ANCHOR_RE, line)) {
    // Multi-word anchors ("the user") count from both ends.
    set.add(tokenAt(tokens, m.index));
    set.add(tokenAt(tokens, m.index + m[0].length - 1));
  }
  tokens.forEach((t, i) => {
    if (R.FIRST_NAMES.has(stripPossessive(t.text))) set.add(i);
  });
  return [...set].sort((a, b) => a - b);
}

/** Nearest anchor index at or below `at` (or -1), and at or above (or -1). */
function nearest(anchors: number[], at: number): [number, number] {
  let lo = 0;
  let hi = anchors.length - 1;
  let below = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = anchors[mid] ?? 0;
    if (v <= at) {
      below = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const b = below >= 0 ? (anchors[below] ?? -1) : -1;
  const aIdx = below + 1;
  const a = aIdx < anchors.length ? (anchors[aIdx] ?? -1) : -1;
  return [b, a];
}

const MAX_GAP = 3;

function scanHealth(line: string, lineNo: number, inPeople: boolean, out: Collector): void {
  for (const m of matchesOf(R.PERSON_PREDICATE_RE, line)) {
    const subject = m[1] ?? m[2] ?? "";
    if (!R.NOT_A_PERSON.has(subject)) {
      out.add("health_personal", "health-personal", lineNo, HEALTH_LABEL);
      return;
    }
  }
  if (R.COUPLE_PHRASES_RE.test(line)) {
    R.COUPLE_PHRASES_RE.lastIndex = 0;
    out.add("health_personal", "health-personal", lineNo, HEALTH_LABEL);
    return;
  }
  R.COUPLE_PHRASES_RE.lastIndex = 0;

  const tokens = tokenise(line);
  if (tokens.length === 0) return;
  const anchors = personalAnchors(line, tokens);

  const tied = (from: number, to: number): boolean => {
    const [b, a] = nearest(anchors, from);
    if (b >= 0 && b < from && from - b - 1 <= MAX_GAP && !productNearby(tokens, b, to)) return true;
    // Anchor after the term (e.g. "Blood test results: my cholesterol ...").
    let after = a;
    if (after >= 0 && after <= to) {
      const [, next] = nearest(anchors, to);
      after = next;
    }
    return after > to && after - to - 1 <= MAX_GAP && !productNearby(tokens, from, after);
  };

  for (const term of healthTerms(line, tokens)) {
    if (tied(term.from, term.to)) {
      out.add("health_personal", "health-personal", lineNo, HEALTH_LABEL);
      return;
    }
    if (inPeople && !productNearby(tokens, Math.max(0, term.from - 1), term.to)) {
      out.add("health_personal", "health-people-file", lineNo, HEALTH_LABEL);
      return;
    }
  }

  for (const m of matchesOf(R.LAB_VALUE_RE, line)) {
    const from = tokenAt(tokens, m.index);
    const to = tokenAt(tokens, m.index + m[0].length - 1);
    const measure = (m[1] ?? "").toLowerCase();
    const specific = R.SPECIFIC_LAB_MEASURES.test(measure);
    if (tied(from, to) || ((specific || inPeople) && !R.LAB_GENERIC_RE.test(line))) {
      out.add("health_personal", "health-lab-value", lineNo, HEALTH_LABEL);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Injection hygiene
// ---------------------------------------------------------------------------

function scanInjection(line: string, lineNo: number, out: Collector): void {
  const inv = R.INVISIBLE_CHARS.exec(line);
  if (inv) {
    const cp = inv[0].codePointAt(0) ?? 0;
    out.add("injection", "invisible-char", lineNo, `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
  }
  for (const r of R.INJECTION_RULES) {
    if (r.re.test(line)) out.add("injection", r.rule, lineNo, `[${r.label}]`);
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Scans text for private or unsafe data. Line numbers are 1-based within `text`. */
export function scanPrivacy(text: string, ctx: PrivacyContext): PrivacyFinding[] {
  // The server's own metadata comments are allowed; blank them out (keeping offsets).
  let clean = text.replace(R.METADATA_COMMENT, (m) => " ".repeat(m.length));
  // A byte order mark at the very start is an encoding artefact, not hidden content.
  if (clean.charCodeAt(0) === 0xfeff) clean = ` ${clean.slice(1)}`;
  const inPeople = isPeoplePath(ctx.path);
  const out = new Collector();
  const lines = clean.split(/\r\n|\n|\r/);
  let prev = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const lineNo = i + 1;
    if (line.trim().length > 0) {
      scanSecrets(line, prev, lineNo, out);
      if (!out.findings.some((f) => f.line === lineNo)) scanStatedSecrets(line, lineNo, out);
      scanFinancial(line, prev, lineNo, inPeople, out);
      scanHealth(line, lineNo, inPeople, out);
      scanInjection(line, lineNo, out);
    }
    prev = line;
  }
  return out.findings.sort((a, b) => a.line - b.line);
}

const HINTS: Record<PrivacyCategory, string> = {
  secret: "remove keys, tokens and passwords (store a reference such as the secret's name or vault path instead)",
  payment_card: "remove card numbers",
  bank_details: "remove IBANs, sort codes and account numbers",
  government_id: "remove National Insurance, NHS and passport numbers",
  health_personal:
    "remove personal health details about identifiable people (product-level facts without a person are allowed)",
  injection: "remove invisible control characters, script tags, role tags and instruction-override phrases",
};

/** Characters of each line looked at around a line break. */
const WRAP_WINDOW = 160;

/** The end of a line, starting at a word boundary, or "" when its last word is longer than the window. */
function lineTail(line: string): string {
  const t = line.trimEnd();
  if (t.length <= WRAP_WINDOW) return t;
  const cut = t.slice(-WRAP_WINDOW);
  const at = cut.search(/\s/);
  return at < 0 ? "" : cut.slice(at + 1);
}

function lineHead(line: string): string {
  const t = line.trimStart();
  if (t.length <= WRAP_WINDOW) return t;
  const cut = t.slice(0, WRAP_WINDOW);
  const at = cut.search(/\s\S*$/);
  return at < 0 ? "" : cut.slice(0, at);
}

const WRAPPED_ID_RULES: ReadonlySet<string> = new Set(["ni-number", "nhs-number"]);

/**
 * True when line b reads as the rest of line a's sentence: it starts in lower case and a does not end one. The health
 * rules tie a person to a condition a few words away, so joining a heading or a speaker's turn to the line before
 * would refuse text that says nothing about that person.
 */
function continuesSentence(a: string, b: string): boolean {
  return /^\p{Ll}/u.test(b) && !/[.!?:;]["'\u2019\u201d)]*$/.test(a);
}

function healthIn(line: string): boolean {
  const out = new Collector();
  scanHealth(line, 1, false, out);
  return out.findings.length > 0;
}

/**
 * Finds what the line-by-line scan cannot see because a line break falls inside it: text extracted from a PDF is
 * wrapped at the page width. Each pair of neighbouring lines is joined and checked for known token formats, card
 * numbers, bank details, National Insurance and NHS numbers, override phrases and, where the second line carries on
 * the first one's sentence, personal health details. Not found: a value cut over three lines or more; a number on two
 * lines of digits only (tables of numbers would match by chance); a password or passport number on the line after its
 * label (forms and headings would match). docs/memory-format.md and SECURITY.md state the same limits. For documents,
 * whose lines are not one fact each. Only meaningful for text scanPrivacy has already passed.
 */
export function scanWraps(text: string): PrivacyFinding[] {
  const lines = text.split("\n");
  const out = new Collector();
  for (let i = 0; i + 1 < lines.length; i++) {
    const a = lineTail(lines[i] ?? "");
    const b = lineHead(lines[i + 1] ?? "");
    if (!a || !b) continue;
    const spaced = `${a} ${b}`;
    for (const r of R.INJECTION_RULES) if (r.re.test(spaced)) out.add("injection", r.rule, i + 1, `[${r.label}]`);

    const word = `${/\S+$/.exec(a)?.[0] ?? ""}${/^\S+/.exec(b)?.[0] ?? ""}`;
    for (const rule of R.TOKEN_RULES) {
      for (const m of matchesOf(rule.re, word)) {
        if (!rule.valid || rule.valid(m[0])) out.add("secret", rule.rule, i + 1, redact(m[0]));
      }
    }

    if (continuesSentence(a, b) && healthIn(spaced) && !healthIn(a) && !healthIn(b)) {
      out.add("health_personal", "health-personal", i + 1, HEALTH_LABEL);
    }

    const digitsBoth = /\d/.test(a) && /\d/.test(b);
    // A National Insurance number can also break after its first two letters or before its last one.
    const niCut = (/\b[A-Z]{2}$/.test(a) && /^\d/.test(b)) || (/\d$/.test(a) && /^[A-D]\b/.test(b));
    if ((!digitsBoth && !niCut) || !/[^\d\s.,-]/.test(a + b)) continue;
    const numbers = new Collector();
    scanFinancial(spaced, "", i + 1, false, numbers);
    // A number cut inside a group has no space at the break.
    if (/\d$/.test(a) && /^\d/.test(b)) scanFinancial(a + b, "", i + 1, false, numbers);
    for (const f of numbers.findings) {
      const money = f.category === "payment_card" || f.category === "bank_details";
      if (money ? digitsBoth : WRAPPED_ID_RULES.has(f.rule)) out.add(f.category, f.rule, f.line, f.excerpt);
    }
  }
  return out.findings;
}

/** Throws PRIVACY_REFUSED if the text contains private or unsafe data. Never echoes the values. */
export function assertNoPrivateData(text: string, ctx: PrivacyContext): void {
  refuseFindings(scanPrivacy(text, ctx));
}

/** Throws PRIVACY_REFUSED for any findings, naming categories and lines but never the values. */
export function refuseFindings(findings: PrivacyFinding[]): void {
  if (findings.length === 0) return;
  const byCategory = new Map<PrivacyCategory, number[]>();
  for (const f of findings) {
    const lines = byCategory.get(f.category) ?? [];
    if (!lines.includes(f.line)) lines.push(f.line);
    byCategory.set(f.category, lines);
  }
  const parts = [...byCategory].map(([cat, lines]) => {
    const shown = lines.slice(0, 10).join(", ");
    const more = lines.length > 10 ? ` and ${lines.length - 10} more` : "";
    return `${cat} (${lines.length === 1 ? "line" : "lines"} ${shown}${more})`;
  });
  const hint =
    `Rewrite without the flagged content: ${[...byCategory.keys()].map((c) => HINTS[c]).join("; ")}. ` +
    "Contact details such as emails, phone numbers and addresses are allowed.";
  throw new MemoryError("PRIVACY_REFUSED", `Refused by the privacy filter: ${parts.join("; ")}.`, {
    hint,
    details: { findings },
  });
}

/**
 * Checks short caller-supplied fields (a title, a description, a URL) one by one, naming the field in a
 * refusal instead of a line number. For tools whose stored files also hold values the server writes itself.
 */
export function assertNoPrivateFields(fields: Record<string, string | undefined>, ctx: PrivacyContext): void {
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === "") continue;
    try {
      assertNoPrivateData(value, ctx);
    } catch (err) {
      if (!(err instanceof MemoryError)) throw err;
      throw new MemoryError(err.code, `${name}: ${err.message}`, { ...(err.hint ? { hint: err.hint } : {}), details: { ...err.details, field: name } });
    }
  }
}
