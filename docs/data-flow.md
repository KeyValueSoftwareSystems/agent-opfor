# Data flow: what leaves the machine

This page lists every network destination opfor can contact and what each one receives. Each statement names the source file it is based on. OPFOR itself sends nothing to KeyValue Systems or Anthropic. A request goes to Anthropic only when `anthropic` is the configured LLM provider (or the hunt curator, see below).

## Destinations

| Destination                                    | Receives                                                                                                              | Sent when                                                                                |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Attacker LLM provider                          | Evaluator text (criteria, patterns, descriptions), target replies, earlier turns, optional trace summary, run context | Always (`core/src/generate/generateAttacks.ts`, `core/src/generate/generateNextTurn.ts`) |
| Judge LLM provider (`judgeLlm`, else attacker) | Full attack transcript, evaluator pass and fail criteria, judge hint, optional trace JSON                             | Always (`core/src/evaluators/judge.ts`, `core/src/run/judge.ts`)                         |
| Target                                         | Attack text, session ids, configured headers and credentials                                                          | Always (`core/src/targets/requestBuilder.ts`, `core/src/targets/mcpTarget.ts`)           |
| Target token endpoint                          | OAuth2 client id and secret read from named env vars                                                                  | `target.auth` set to OAuth2 (`core/src/targets/auth.ts`)                                 |
| Telemetry provider (Langfuse, Netra)           | A trace id, query filters, and the provider API keys                                                                  | `telemetry.provider` is not `none` (`core/src/telemetry/providers/*/traces.ts`)          |
| Session summariser (model of the calling step) | Earlier session history for `dependsOn` evaluators                                                                    | Evaluator declares `depends_on` (`core/src/lib/summarizeSessionContext.ts`)              |

No analytics, crash reporting, update check or telemetry of opfor's own exists in `core/src` or `runners/*/src`. The only other `fetch` calls are in the browser extension (`runners/extension/catalog.js`, `popup.js` read bundled files; `service_worker.js` lists models from the LLM base URL the user configured).

## By mode

### `opfor run` (CLI, SDK, MCP server, skills)

1. The attacker model reads each evaluator's text and, from turn 2, the target's replies. Replies are therefore visible to the attacker provider.
2. The target receives only the attack text and the configured headers, session id and credentials.
3. The judge model reads the complete transcript. With `telemetry.enrichJudgeFromTrace: true` it also reads trace JSON fetched from the telemetry provider, capped by `enrichJudgeTraceJsonMaxChars` (default 40000) (`core/src/execute/agentAttackDriver.ts`).
4. With a telemetry provider set, setup-time curation fetches recent production traces and sends a summary request to the attacker model (`core/src/telemetry/curation.ts`). Production trace content therefore reaches that LLM provider.
5. MCP targets: opfor connects to the MCP server (stdio child process or HTTP URL). Baseline scans send tool definitions and resource contents to the judge model (`core/src/execute/baselineScanner.ts`, `core/src/run/scanResources.ts`).

### `opfor hunt`

The commander, operator and scout models see the objective, the target's replies and findings (`core/src/autonomous/orchestrator/run.ts`). The model providers are those chosen with the hunt flags. Trace grounding needs an Anthropic key for the curator (`core/src/autonomous/lib/telemetry.ts`). `opfor hunt --ui` serves a setup page on `127.0.0.1` only (`runners/cli/src/ui/server.ts`).

### Browser extension

The extension calls the LLM provider from the browser with the key stored in the extension options. Page text that the target chat returns is sent to that provider.

### Local script targets

A local-script target runs a process on this machine (`core/src/lib/localScriptTarget.ts`). Nothing leaves unless that script sends it.

## What stays on disk

- Reports (`.opfor/reports/...`) and trace summaries are written with mode `0600` in directories with mode `0700`.
- Before a report is written, key-shaped strings and known secret values are masked (see [evidence.md](evidence.md)). The in-memory data that the judge saw is not masked, so the judge providers still receive any secret that the target returned.
- Config files hold env var names (`apiKeyEnv`), not key values. Literal secrets in `headers` are possible; keep them as `${VAR}` references.

## Reducing exposure

- Use a self-hosted or in-region model through `openai-compatible` with `baseURL` for attacker and judge.
- Leave `telemetry.provider` as `none` to keep production traces off third-party providers.
- Run against a test environment, not production data.
