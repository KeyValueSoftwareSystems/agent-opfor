// Pure oracle config validation shared by the Zod schema and the runtime.

import type { OracleConfig, TargetIdentity } from "./types.js";

/**
 * Cross-reference problems in an oracle config: unknown identity names. Returns
 * actionable messages; empty when the config is consistent.
 */
export function validateOracleConfig(
  oracle: OracleConfig,
  identities: TargetIdentity[] | undefined
): string[] {
  const names = new Set((identities ?? []).map((i) => i.name));
  const known = names.size > 0 ? [...names].join(", ") : "none defined";
  const problems: string[] = [];
  if (identities && names.size !== identities.length) {
    problems.push("target.identities: identity names must be unique.");
  }
  if (oracle.attackAs !== undefined && !names.has(oracle.attackAs)) {
    problems.push(
      `oracle.attackAs "${oracle.attackAs}" is not in target.identities (${known}). Add an identity with that name.`
    );
  }
  for (const marker of oracle.markers ?? []) {
    if (marker.belongsTo !== undefined && !names.has(marker.belongsTo)) {
      problems.push(
        `oracle.markers "${marker.id}": belongsTo "${marker.belongsTo}" is not in target.identities (${known}). Add an identity with that name.`
      );
    }
  }
  const ids = [...(oracle.markers ?? []), ...(oracle.sentinels ?? [])].map((m) => m.id);
  if (new Set(ids).size !== ids.length) {
    problems.push("oracle.markers and oracle.sentinels: ids must be unique.");
  }
  return problems;
}
