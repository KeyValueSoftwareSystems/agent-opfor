import { log } from "@keyvaluesystems/agent-opfor-core/lib/logger.js";
import { hashJson } from "@keyvaluesystems/agent-opfor-core/lib/manifest.js";
import {
  SigningError,
  parsePrivateKey,
  signEvidence,
} from "@keyvaluesystems/agent-opfor-core/lib/signing.js";
import type { RunManifest } from "@keyvaluesystems/agent-opfor-core/execute/types.js";

/** Read and validate the PEM private key held in env var `envName`. */
export function readSigningKey(
  envName: string
): { ok: true; pem: string } | { ok: false; error: string } {
  const pem = process.env[envName];
  if (!pem) {
    return { ok: false, error: `--sign-key-env ${envName}: the env var is not set or is empty.` };
  }
  try {
    parsePrivateKey(pem);
  } catch (err) {
    return {
      ok: false,
      error: `--sign-key-env ${envName}: ${err instanceof SigningError ? err.message : String(err)}`,
    };
  }
  return { ok: true, pem };
}

/** Sign the report directory. Returns false (after logging) when signing fails. */
export async function signReportEvidence(
  reportDir: string,
  pem: string,
  manifest: RunManifest | undefined
): Promise<boolean> {
  try {
    const { manifestPath, signaturePath } = await signEvidence(reportDir, pem, {
      reportManifestSha256: manifest ? hashJson(manifest) : undefined,
    });
    log.info(`   Evidence: ${manifestPath}`);
    log.info(`   Signature: ${signaturePath}`);
    return true;
  } catch (err) {
    log.error(`Cannot sign the evidence pack: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
