import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "./manifest.js";
import { writePrivateFile } from "./secureFs.js";

export const EVIDENCE_MANIFEST_FILE = "evidence-manifest.json";
export const EVIDENCE_SIGNATURE_FILE = "evidence-manifest.sig";

export interface EvidenceFileEntry {
  /** Path relative to the report directory, with `/` separators. */
  path: string;
  sha256: string;
  bytes: number;
}

export interface EvidenceManifest {
  version: 1;
  algorithm: "ed25519";
  createdAt: string;
  files: EvidenceFileEntry[];
  /** SHA-256 of the canonical JSON of the report's `manifest` field, when the report has one. */
  reportManifestSha256?: string;
}

/** Bad key material or an unreadable evidence directory: a usage problem, not tampering. */
export class SigningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SigningError";
  }
}

/** Parse a PEM private key. Env vars often carry newlines as a literal `\n`; both forms work. */
export function parsePrivateKey(pem: string): KeyObject {
  const text = pem.includes("\n") ? pem : pem.replace(/\\n/g, "\n");
  let key: KeyObject;
  try {
    key = createPrivateKey(text);
  } catch {
    throw new SigningError(
      "The signing key is not a valid PEM private key. Generate one with: openssl genpkey -algorithm ed25519"
    );
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new SigningError(
      `The signing key is ${key.asymmetricKeyType ?? "unknown"}, but evidence signing needs ed25519.`
    );
  }
  return key;
}

/** Parse a PEM public key (or a private key, from which the public key is derived). */
export function parsePublicKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey(pem.includes("\n") ? pem : pem.replace(/\\n/g, "\n"));
  } catch {
    throw new SigningError("The public key is not a valid PEM key.");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new SigningError(
      `The public key is ${key.asymmetricKeyType ?? "unknown"}, but evidence signing uses ed25519.`
    );
  }
  return key;
}

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  await walk(root);
  return out.filter((f) => f !== EVIDENCE_MANIFEST_FILE && f !== EVIDENCE_SIGNATURE_FILE).sort();
}

async function requireDirectory(dir: string): Promise<void> {
  const s = await stat(dir).catch(() => null);
  if (!s?.isDirectory()) throw new SigningError(`${dir} is not a directory.`);
}

/** Hash every file in `dir` (except the evidence files themselves). */
export async function buildEvidenceManifest(
  dir: string,
  options: { reportManifestSha256?: string; now?: Date } = {}
): Promise<EvidenceManifest> {
  await requireDirectory(dir);
  const files: EvidenceFileEntry[] = [];
  for (const rel of await listFiles(dir)) {
    const data = await readFile(path.join(dir, rel));
    files.push({ path: rel, sha256: sha256Hex(data), bytes: data.length });
  }
  return {
    version: 1,
    algorithm: "ed25519",
    createdAt: (options.now ?? new Date()).toISOString(),
    files,
    ...(options.reportManifestSha256 ? { reportManifestSha256: options.reportManifestSha256 } : {}),
  };
}

/**
 * Write `evidence-manifest.json` and a detached ed25519 signature
 * (`evidence-manifest.sig`, base64) over its exact bytes into `dir`.
 */
export async function signEvidence(
  dir: string,
  privateKeyPem: string,
  options: { reportManifestSha256?: string; now?: Date } = {}
): Promise<{ manifestPath: string; signaturePath: string; manifest: EvidenceManifest }> {
  const key = parsePrivateKey(privateKeyPem);
  const manifest = await buildEvidenceManifest(dir, options);
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
  const signature = cryptoSign(null, bytes, key).toString("base64");
  const manifestPath = path.join(dir, EVIDENCE_MANIFEST_FILE);
  const signaturePath = path.join(dir, EVIDENCE_SIGNATURE_FILE);
  await writePrivateFile(manifestPath, bytes);
  await writePrivateFile(signaturePath, signature + "\n");
  return { manifestPath, signaturePath, manifest };
}

export type EvidenceProblem =
  | { kind: "bad-signature" }
  | { kind: "modified"; path: string }
  | { kind: "missing"; path: string }
  | { kind: "unlisted"; path: string };

export interface EvidenceVerification {
  ok: boolean;
  problems: EvidenceProblem[];
  fileCount: number;
}

/**
 * Check the signature, then every listed file's hash, then look for files the
 * manifest does not list. Throws {@link SigningError} when the evidence files
 * are absent or the key is unusable; tampering is reported, not thrown.
 */
export async function verifyEvidence(
  dir: string,
  publicKeyPem: string
): Promise<EvidenceVerification> {
  await requireDirectory(dir);
  const key = parsePublicKey(publicKeyPem);
  let bytes: Buffer;
  let signature: Buffer;
  try {
    bytes = await readFile(path.join(dir, EVIDENCE_MANIFEST_FILE));
    signature = Buffer.from(
      (await readFile(path.join(dir, EVIDENCE_SIGNATURE_FILE), "utf8")).trim(),
      "base64"
    );
  } catch {
    throw new SigningError(
      `${dir} has no ${EVIDENCE_MANIFEST_FILE} / ${EVIDENCE_SIGNATURE_FILE}. Run opfor with --sign-key-env to create them.`
    );
  }

  if (!cryptoVerify(null, bytes, key, signature)) {
    return { ok: false, problems: [{ kind: "bad-signature" }], fileCount: 0 };
  }

  let manifest: EvidenceManifest;
  try {
    manifest = JSON.parse(bytes.toString("utf8")) as EvidenceManifest;
    if (!Array.isArray(manifest.files)) throw new Error("no files");
  } catch {
    return { ok: false, problems: [{ kind: "bad-signature" }], fileCount: 0 };
  }

  const problems: EvidenceProblem[] = [];
  const listed = new Set<string>();
  for (const entry of manifest.files) {
    listed.add(entry.path);
    // A signed manifest could still name `../x`; keep every read inside `dir`.
    const full = path.resolve(dir, entry.path);
    if (path.relative(dir, full).startsWith("..")) {
      problems.push({ kind: "modified", path: entry.path });
      continue;
    }
    let data: Buffer;
    try {
      data = await readFile(full);
    } catch {
      problems.push({ kind: "missing", path: entry.path });
      continue;
    }
    if (sha256Hex(data) !== entry.sha256) problems.push({ kind: "modified", path: entry.path });
  }
  for (const rel of await listFiles(dir)) {
    if (!listed.has(rel)) problems.push({ kind: "unlisted", path: rel });
  }
  return { ok: problems.length === 0, problems, fileCount: manifest.files.length };
}
