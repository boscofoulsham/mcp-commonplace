// Phone numbers and email addresses in a line. A brief for "plan my week" has no use for them, so they are replaced by
// a note in brackets, while the rest of the line stays. The source at the end of the line says where to read them.

const EMAIL = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g;
/** With a country code, a leading 0 and nine or more digits, or an area code in brackets. "123-456-7890" may as well be an account number. */
const PHONE = /(?<![\w/.-])(?:\+\d(?:[ ().-]{0,2}\d){7,13}|\(?0[1-9]\d{0,4}\)?(?:[ -]?\d){6,9}|\(\d{3}\)[ .-]?\d{3}[ .-]\d{4})(?![\w/-])/g;
const DATE = /^\d{1,2}[ -]\d{1,2}[ -]\d{4}/;

/** Words of a task that is about reaching somebody. Too broad on purpose: showing a number that was not needed is the smaller fault. */
const REACH =
  /(?<!\p{L})(?:calls?|calling|phon(?:e|es|ing)|ring|sms|whatsapp|messag(?:e|es|ing)|e-?mails?|e-?mailing|mail(?:ing)?|contacts?|contacting|reach|get hold of|repl(?:y|ies)|respond|write (?:to|back)|send|sending|invit(?:e|es|ation|ations)|address(?:es)?|letters?|follow[- ]?up|chase|anrufen|telefon\w*|schreib\w*|adresse\w*|appel(?:er|le)|t\u00e9l\u00e9phon\w*|\u00e9cri\w*|llamar?|correo|tel\u00e9fono)(?!\p{L})/iu;

export function needsContacts(asked: string): boolean {
  return REACH.test(asked) || asked.search(EMAIL) >= 0 || asked.search(PHONE) >= 0;
}

/** The text without its phone numbers and email addresses, or null when it holds none. */
export function withoutContacts(text: string): string | null {
  if (!/@|\d{3}/.test(text)) return null;
  const out = text.replace(EMAIL, "(email address not shown)").replace(PHONE, (m) => (DATE.test(m) ? m : "(phone number not shown)"));
  return out === text ? null : out;
}
