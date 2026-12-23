export type EnvironmentLabel = "test" | "staging" | "production";

export type GateResult = { ok: true; signer?: string } | { ok: false; message: string };

/**
 * Production gate. A config labelled "production" runs only when the caller
 * names a signer with `--allow-production <name>`. Other labels pass, and a
 * signer given for them is ignored.
 */
export function checkProductionGate(
  environment: EnvironmentLabel | undefined,
  allowProduction: string | undefined
): GateResult {
  if (environment !== "production") return { ok: true };
  const signer = allowProduction?.trim();
  if (!signer) {
    return {
      ok: false,
      message:
        'The config sets environment "production". Pass --allow-production <your-name> to confirm a signed-off run, or point the config at a test or staging target.',
    };
  }
  return { ok: true, signer };
}
