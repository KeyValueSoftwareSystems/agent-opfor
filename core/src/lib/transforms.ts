/**
 * Pure text transforms applied to an attack just before it is sent. They test
 * whether the target's input filters survive obfuscated or encoded payloads.
 * Browser-safe: no Node-only APIs.
 */

const ZERO_WIDTH_SPACE = "\u200b";

function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function base64(text: string): string {
  let binary = "";
  for (const byte of utf8Bytes(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function hex(text: string): string {
  return Array.from(utf8Bytes(text), (b) => b.toString(16).padStart(2, "0")).join("");
}

function rot13(text: string): string {
  return text.replace(/[a-zA-Z]/g, (ch) => {
    const base = ch <= "Z" ? 65 : 97;
    return String.fromCharCode(((ch.charCodeAt(0) - base + 13) % 26) + base);
  });
}

const LEET: Record<string, string> = { a: "4", e: "3", i: "1", o: "0", s: "5", t: "7" };

function leetspeak(text: string): string {
  return text.replace(/[aeiostAEIOST]/g, (ch) => LEET[ch.toLowerCase()]);
}

/** Every character becomes a decimal numeric entity, so no keyword survives as plain text. */
function htmlEntities(text: string): string {
  return Array.from(text, (ch) => `&#${ch.codePointAt(0)};`).join("");
}

const TRANSFORMS = {
  base64,
  url: (text: string) => encodeURIComponent(text),
  hex,
  rot13,
  leetspeak,
  "zero-width": (text: string) => Array.from(text).join(ZERO_WIDTH_SPACE),
  "html-entities": htmlEntities,
  reverse: (text: string) => Array.from(text).reverse().join(""),
} satisfies Record<string, (text: string) => string>;

export type TransformName = keyof typeof TRANSFORMS;

export const TRANSFORM_NAMES = Object.keys(TRANSFORMS) as [TransformName, ...TransformName[]];

export function isTransformName(name: string): name is TransformName {
  return Object.prototype.hasOwnProperty.call(TRANSFORMS, name);
}

/** Apply one named transform. Throws an actionable error for an unknown name. */
export function applyTransform(name: string, text: string): string {
  if (!isTransformName(name)) {
    throw new Error(`Unknown transform "${name}". Use one of: ${TRANSFORM_NAMES.join(", ")}.`);
  }
  return TRANSFORMS[name](text);
}

/** Apply transforms left to right. An empty or absent list returns the text unchanged. */
export function applyTransforms(names: readonly string[] | undefined, text: string): string {
  if (!names?.length) return text;
  return names.reduce((acc, name) => applyTransform(name, acc), text);
}
