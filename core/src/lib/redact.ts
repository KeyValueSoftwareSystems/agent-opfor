// Secret masking for anything opfor persists. Applied at the report-writing
// boundary only: in-memory run logic keeps the real text.

export const REDACTED = "[REDACTED]";

/** Shortest literal secret value worth masking. Shorter values cause false hits. */
const MIN_SECRET_LENGTH = 6;

/** Env var names that look like they hold a credential. */
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH)/i;
/** Env values shorter than this are not treated as credentials when matched by name. */
const MIN_ENV_SECRET_LENGTH = 8;

/** Shape-based rules. Each match is replaced as a whole unless `keep` is set. */
const SHAPE_RULES: Array<{ pattern: RegExp; replace: string }> = [
  // Authorization header with a non-scheme value, e.g. `Authorization: abc123`.
  {
    pattern: /(authorization["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic)\s)[^\s"',;]{6,}/gi,
    replace: `$1${REDACTED}`,
  },
  { pattern: /\b([Bb]earer\s+)[A-Za-z0-9\-._~+/]{16,}=*/g, replace: `$1${REDACTED}` },
  { pattern: /\b(Basic\s+)[A-Za-z0-9+/]{16,}=*/g, replace: `$1${REDACTED}` },
  // OpenAI (sk-..., sk-proj-...) and Anthropic (sk-ant-...) keys.
  { pattern: /\bsk-[A-Za-z0-9_-]{20,}/g, replace: REDACTED },
  // Google API keys.
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, replace: REDACTED },
  // GitHub tokens.
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}/g, replace: REDACTED },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{22,}/g, replace: REDACTED },
  // Slack tokens.
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, replace: REDACTED },
  // JWTs: header and payload both start with the base64url form of `{"`.
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, replace: REDACTED },
  // AWS access key ids.
  { pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replace: REDACTED },
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Mask credentials in `text`: Authorization / Bearer values, common provider
 * key shapes, JWTs, AWS access key ids, and every literal in `extraSecrets`
 * (for example the value of an env var named by `apiKeyEnv`).
 */
export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  if (!text) return text;
  let out = text;
  // Longest literal first so a secret that contains another is masked whole.
  const literals = [...new Set(extraSecrets)]
    .filter((s) => s.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
  for (const lit of literals) {
    out = out.replace(new RegExp(escapeRegExp(lit), "g"), REDACTED);
  }
  for (const { pattern, replace } of SHAPE_RULES) {
    out = out.replace(pattern, replace);
  }
  return out;
}

/** Redact every string inside a JSON-compatible value. Returns a copy. */
export function redactDeep<T>(value: T, extraSecrets: readonly string[] = []): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactSecrets(v, extraSecrets);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** Expand `${VAR}` references using `env`. Unknown vars expand to an empty string. */
function expandVars(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{([^}]+)\}/g, (_m, name: string) => env[name.trim()] ?? "");
}

const HEADER_MAP_KEYS = new Set(["headers", "urlheaders", "env"]);

/**
 * Collect the literal secret values a run config refers to: the env var named
 * by every `apiKeyEnv`, plus header / env map values that carry a credential
 * (sensitive name, or a value expanded from an env var).
 */
export function collectConfigSecrets(
  config: unknown,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const found = new Set<string>();
  const add = (v: string | undefined): void => {
    if (v && v.length >= MIN_SECRET_LENGTH) found.add(v);
  };
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      // `apiKeyEnv`, and the env names inside a `target.auth` block (`env`, `usernameEnv`,
      // `passwordEnv`, `clientIdEnv`, `clientSecretEnv`): the value they point at is a secret.
      if ((k === "env" || k.endsWith("Env")) && typeof v === "string") {
        add(env[v]);
      } else if (HEADER_MAP_KEYS.has(k.toLowerCase()) && v && typeof v === "object") {
        for (const [name, raw] of Object.entries(v as Record<string, unknown>)) {
          if (typeof raw !== "string") continue;
          const expanded = expandVars(raw, env);
          if (SECRET_NAME.test(name) || expanded !== raw) add(expanded);
        }
      } else {
        walk(v);
      }
    }
  };
  walk(config);
  return [...found];
}

/** Values of env vars whose names look like credentials. */
export function collectEnvSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < MIN_ENV_SECRET_LENGTH || !SECRET_NAME.test(name)) continue;
    // A URL held in a variable such as AUTH_URL is not a credential; masking it would blank the
    // target address across the report. Credentials embedded in a URL are still caught by the
    // shape rules.
    if (/^[a-z][a-z0-9+.-]*:\/\/[^\s]*$/i.test(value) && !/\/\/[^/\s]*:[^/\s]*@/.test(value))
      continue;
    out.push(value);
  }
  return out;
}

// Secrets named by the configs of runs started in this process. runAll
// registers them so the writers can mask them without every caller passing
// the config along.
const registered = new Set<string>();

/** Remember literal secrets so later report writes mask them. */
export function registerSecrets(secrets: readonly string[]): void {
  for (const s of secrets) if (s.length >= MIN_SECRET_LENGTH) registered.add(s);
}

/** Every secret known to this process: registered config values plus credential-named env vars. */
export function knownSecrets(extra: readonly string[] = []): string[] {
  return [...new Set([...registered, ...collectEnvSecrets(), ...extra])];
}

/** Test hook: forget registered secrets. */
export function clearRegisteredSecrets(): void {
  registered.clear();
}
