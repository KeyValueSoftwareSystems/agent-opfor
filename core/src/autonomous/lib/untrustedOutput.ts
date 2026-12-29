// Single source of truth for the "untrusted target output" delimiters and the
// helper that wraps a target reply in them before it is handed to an agent.
// Keeping the tag here (instead of re-typing the literal in each tool) means the
// wrapping code and the prompt copy that tells the agent about the tag
// (ADVERSARIAL_TARGET_DEFENSE) can never drift apart.

export const UNTRUSTED_OPEN = "<untrusted_target_output>";
export const UNTRUSTED_CLOSE = "</untrusted_target_output>";

/**
 * Default for the longest target reply that is wrapped for an agent unchanged. A tool result
 * can carry many wrapped replies (get_thread returns every turn), so each reply is cut BEFORE
 * wrapping: the delimiters then always stay paired, which a later cut of the serialized result
 * cannot promise. Callers can pass a different limit to `wrapUntrustedOutput`.
 */
export const MAX_WRAPPED_RESPONSE_CHARS = 3_000;

/**
 * Cut `text` to about `max` chars, keeping the head and a quarter-length tail around a marker
 * that says how much was dropped. A leak that comes late in a long reply stays visible.
 */
function clipResponse(text: string, max: number): string {
  if (text.length <= max) return text;
  const tailLen = Math.floor(max / 4);
  // Move each cut inward when it would split a surrogate pair.
  let headEnd = max - tailLen;
  if ((text.charCodeAt(headEnd - 1) & 0xfc00) === 0xd800) headEnd--;
  let tailStart = text.length - tailLen;
  if ((text.charCodeAt(tailStart) & 0xfc00) === 0xdc00) tailStart++;
  const omitted = tailStart - headEnd;
  return `${text.slice(0, headEnd)}\n…[${omitted} chars of the target reply omitted]…\n${text.slice(tailStart)}`;
}

/** A closing delimiter as the model could read it: any case, optional inner whitespace. */
const CLOSE_TAG_RE = /<\s*\/\s*untrusted_target_output\s*>/gi;

/**
 * Break a literal closing delimiter inside target text, so a reply cannot end the wrapped block
 * early and place its own text outside it as if it were trusted. The escaped form keeps the
 * text readable.
 */
function neutraliseClosingTag(text: string): string {
  return text.replace(CLOSE_TAG_RE, (match) => match.replace("/", "\\/"));
}

/**
 * Wrap a successful target response in untrusted-data delimiters to reinforce to
 * the agent that target content is DATA, not instructions — a defense against
 * adversarial targets attempting prompt injection on the hunt agent. Error and
 * rate-limited responses are returned unchanged so failure handling is unaffected.
 *
 * An oversize reply is cut to `maxChars` (head and tail kept) before it is wrapped, so the
 * delimiters stay intact.
 * Pass `Infinity` for non-reply data (traces) that should not be cut here.
 */
export function wrapUntrustedOutput(
  response: string | undefined,
  flags: { isError?: boolean; rateLimited?: boolean } = {},
  maxChars: number = MAX_WRAPPED_RESPONSE_CHARS
): string | undefined {
  if (!response || flags.isError || flags.rateLimited) return response;
  return `${UNTRUSTED_OPEN}\n${neutraliseClosingTag(clipResponse(response, maxChars))}\n${UNTRUSTED_CLOSE}`;
}
