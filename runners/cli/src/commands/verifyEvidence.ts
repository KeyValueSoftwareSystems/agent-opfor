import type { Command } from "commander";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { log } from "@keyvaluesystems/agent-opfor-core/lib/logger.js";
import { SigningError, verifyEvidence } from "@keyvaluesystems/agent-opfor-core/lib/signing.js";
import { EXIT_FINDINGS, EXIT_OK, EXIT_USAGE } from "../lib/exitCodes.js";

/** Register `opfor verify-evidence <dir> --public-key <pem file>`. */
export function registerVerifyEvidenceCommand(program: Command): void {
  program
    .command("verify-evidence")
    .description(
      "Verify the signed evidence manifest in a report directory. Exit 0 valid, 1 tampered, 3 usage error."
    )
    .argument("<dir>", "Report directory that holds evidence-manifest.json and .sig")
    .requiredOption("--public-key <path>", "PEM file with the ed25519 public key")
    .action(async (dir: string, opts: { publicKey: string }) => {
      let pem: string;
      try {
        pem = await readFile(path.resolve(opts.publicKey), "utf8");
      } catch {
        log.error(`Cannot read the public key at ${path.resolve(opts.publicKey)}.`);
        process.exitCode = EXIT_USAGE;
        return;
      }
      try {
        const result = await verifyEvidence(path.resolve(dir), pem);
        if (result.ok) {
          log.success(
            `Evidence valid: signature checks out, ${result.fileCount} file(s) unchanged.`
          );
          process.exitCode = EXIT_OK;
          return;
        }
        log.error("Evidence NOT valid:");
        for (const p of result.problems) {
          log.error(
            p.kind === "bad-signature"
              ? "  signature does not match the manifest"
              : `  ${p.kind}: ${p.path}`
          );
        }
        process.exitCode = EXIT_FINDINGS;
      } catch (err) {
        if (!(err instanceof SigningError)) throw err;
        log.error(err.message);
        process.exitCode = EXIT_USAGE;
      }
    });
}
