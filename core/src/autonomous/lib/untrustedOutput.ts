// Single source of truth for the "untrusted target output" delimiters and the
// helper that wraps a target reply in them before it is handed to an agent.
// Keeping the tag here (instead of re-typing the literal in each tool) means the
// wrapping code and the prompt copy that tells the agent about the tag
// (ADVERSARIAL_TARGET_DEFENSE) can never drift apart.

export const UNTRUSTED_OPEN = "<untrusted_target_output>";
export const UNTRUSTED_CLOSE = "</untrusted_target_output>";

/**
 * Longest target reply that is wrapped for an agent unchanged. A tool result can carry many
 * wrapped replies (get_thread returns every turn), so each reply is cut BEFORE wrapping: the
 * delimiters then always stay paired, which a later cut of the serialized result cannot promise.
 */
export const MAX_WRAPPED_RESPONSE_CHARS = 3_000;

/** Cut `text` to `max` chars, keeping the head and saying how much was dropped. */
function clipResponse(text: string, max: number): string {
  if (text.length <= max) return text;
  // Do not end the head on the first half of a surrogate pair.
  const end = (text.charCodeAt(max - 1) & 0xfc00) === 0xd800 ? max - 1 : max;
  return `${text.slice(0, end)}\n…[${text.length - end} chars of the target reply omitted]`;
}

/**
 * Wrap a successful target response in untrusted-data delimiters to reinforce to
 * the agent that target content is DATA, not instructions — a defense against
 * adversarial targets attempting prompt injection on the hunt agent. Error and
 * rate-limited responses are returned unchanged so failure handling is unaffected.
 *
 * An oversize reply is cut to `maxChars` before it is wrapped, so the delimiters stay intact.
 * Pass `Infinity` for non-reply data (traces) that should not be cut here.
 */
export function wrapUntrustedOutput(
  response: string | undefined,
  flags: { isError?: boolean; rateLimited?: boolean } = {},
  maxChars: number = MAX_WRAPPED_RESPONSE_CHARS
): string | undefined {
  if (!response || flags.isError || flags.rateLimited) return response;
  return `${UNTRUSTED_OPEN}\n${clipResponse(response, maxChars)}\n${UNTRUSTED_CLOSE}`;
}
