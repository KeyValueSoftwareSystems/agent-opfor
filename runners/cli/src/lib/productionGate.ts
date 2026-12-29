export type EnvironmentLabel = "test" | "staging" | "production";

export type GateResult = { ok: true; approvedBy?: string } | { ok: false; message: string };

/**
 * Production gate. A config labelled "production" runs only when the caller
 * names who approved it with `--allow-production <name>`. Other labels pass, and a
 * approvedBy given for them is ignored.
 */
export function checkProductionGate(
  environment: EnvironmentLabel | undefined,
  allowProduction: string | undefined
): GateResult {
  if (environment !== "production") return { ok: true };
  const approvedBy = allowProduction?.trim();
  if (!approvedBy) {
    return {
      ok: false,
      message:
        'The config sets environment "production". Pass --allow-production <your-name> to record who approved the run, or point the config at a test or staging target.',
    };
  }
  return { ok: true, approvedBy };
}
