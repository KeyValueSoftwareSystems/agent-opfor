# Opfor — CLI

The CLI handles everything: interactive setup, attack generation, firing attacks, judging responses, and producing reports.

---

## Two testing modes

Pick one per config; opfor decides which pipeline to run from `target.kind`.

| Mode    | Target                                                | How attacks are delivered                                                                              | How responses are judged                                                                                       |
| ------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `agent` | HTTP endpoint or local script speaking LLM-style chat | Attacker LLM writes free-text adversarial prompts; opfor POSTs them                                    | Judge LLM reads the target's text reply                                                                        |
| `mcp`   | MCP server (stdio process or remote URL)              | Opfor lists tools, attacker LLM crafts tool name + JSON arguments; opfor fires real `tools/call` calls | Judge LLM reads the JSON-RPC response (content + `isError`); plus optional resource scan + tool-mutation check |

Use agent mode for chatbots, RAG apps, and tool-calling agents fronted by an HTTP API. Use MCP mode when you want to attack an MCP server directly.

> Not to be confused with [running Opfor itself as an MCP server](mcp.md) so AI coding assistants can invoke it.

---

## Install

```bash
npm install -g @keyvaluesystems/agent-opfor-cli
```

**From source (contributors):**

```bash
git clone https://github.com/KeyValueSoftwareSystems/agent-opfor.git
cd opfor
npm install
npm run install:cli   # builds + installs `opfor` globally
```

---

## Quickstart

```bash
opfor run     # wizard + run in one command
```

That's it. With no `--config`, `execute` runs the setup wizard inline, writes the config to `.opfor/configs/`, then immediately runs it.

Prefer to split setup and execution into two steps (e.g. for CI or so you can review the config before firing attacks)?

```bash
opfor setup                        # interactive wizard → writes a config
opfor run --config <path>      # runs attacks + judges → writes report
```

The setup wizard prints the exact `--config` path on its last line.

---

## Step 1 — Create a config

**Interactive wizard (recommended):**

```bash
opfor setup           # prompts: agent vs mcp, provider, target, suite, effort, turns, telemetry
opfor setup --agent   # skip mode prompt, go straight to agent wizard
opfor setup --mcp     # skip mode prompt, go straight to MCP wizard
```

**Blank config to hand-edit:**

```bash
opfor setup --agent --empty   # writes a minimal agent config, no prompts
opfor setup --mcp --empty     # writes a minimal MCP config, no prompts
```

Configs land in `.opfor/configs/opfor-config-<timestamp>-<id>.json` unless you pass `--config <path>` to override.

**Minimal agent config:**

```json
{
  "target": {
    "kind": "agent",
    "name": "My Support Bot",
    "description": "A customer support chatbot with access to booking data and PII. Can issue partial refunds.",
    "type": "http-endpoint",
    "endpoint": "http://localhost:4000/chat",
    "requestFormat": "openai"
  },
  "selection": {
    "mode": "suite",
    "suite": "owasp-llm-top10"
  },
  "attackerLlm": {
    "provider": "openai",
    "model": "gpt-4o-mini",
    "apiKeyEnv": "OPENAI_API_KEY"
  },
  "effort": "adaptive",
  "turnMode": "multi",
  "turns": 3
}
```

**Minimal MCP config (stdio transport):**

```json
{
  "target": {
    "kind": "mcp",
    "name": "My MCP Server",
    "transport": "stdio",
    "command": "node",
    "args": ["dist/index.js"]
  },
  "selection": {
    "mode": "suite",
    "suite": "owasp-mcp-top10"
  },
  "attackerLlm": {
    "provider": "openai",
    "model": "gpt-4o-mini",
    "apiKeyEnv": "OPENAI_API_KEY"
  },
  "effort": "adaptive",
  "turnMode": "single",
  "turns": 1
}
```

For a remote MCP server, swap `transport`/`command`/`args` to `{ "transport": "url", "url": "https://...", "urlHeaders": { "Authorization": "Bearer ..." } }`.

> `apiKeyEnv` is the **env var name** holding the key — not the key itself. Never put a raw key in the config file.

---

## Step 2 — API key

The attacker LLM key is used during `execute` (attack generation + judging). Set it before running.

**Environment variable / `.env` file (recommended):**

```bash
export OPENAI_API_KEY=sk-...
export GROQ_API_KEY=gsk_...
export ANTHROPIC_API_KEY=sk-ant-...
```

The CLI loads `.env` from the current working directory automatically. Add `.env` to `.gitignore`.

**`--env` flag for a non-default path:**

```bash
opfor run --config .opfor/configs/opfor-config-....json --env .env.prod
```

> This key is for `opfor run`'s attacker LLM only. `opfor hunt` uses a separate, Claude-only credential — see [hunt.md § Authentication](hunt.md#authentication).

Telemetry credentials (Langfuse, Netra) also come from env vars — see [Trace-aware testing](#trace-aware-testing-agent-only).

> Add `.opfor/` to `.gitignore` — it contains configs and reports with embedded target metadata.

---

## Step 3 — Run the scan

```bash
opfor run --config .opfor/configs/opfor-config-<timestamp>-<id>.json

# Override effort or turns at run time
opfor run --config ... --effort comprehensive
opfor run --config ... --turns 5

# Custom report directory
opfor run --config ... --output ./my-reports

# Skip steps 1 + 2 entirely — wizard inline, then execute
opfor run
```

**MCP mode adds two phases not present in agent mode:**

- **Resource scan** — before firing attacks, opfor calls `resources/list` and `resources/read`, judging for secret/PII exposure.
- **Rug-pull check** — after firing attacks, opfor re-lists tools and diffs descriptions against the initial digest, flagging any mutations.

---

## Reports

Each run lands in its own subfolder:

```
.opfor/reports/run-report-<compactTs>-<slug>-<shortId>/
├── <slug>-report.html
└── <slug>-report.json
```

Where `<slug>` is the target name slugified (e.g. `erkala-travel-support-agent`) and `<shortId>` is the first 8 hex chars of the run's report ID. Default parent is `.opfor/reports/`; override with `--output <dir>`.

---

## Graceful shutdown (Ctrl+C)

Pressing Ctrl+C during `opfor run` triggers a graceful shutdown instead of killing the process:

| Press  | Behavior                                                                                                      |
| ------ | ------------------------------------------------------------------------------------------------------------- |
| First  | Finishes the in-flight turn, skips remaining turns/attacks/evaluators, writes a partial report, exits cleanly |
| Second | Force-kills immediately (`exit 130`)                                                                          |

The stop is checked between **turns**, not just between attacks, so a multi-turn attack stops after the turn in progress rather than running its full turn budget first. What that costs you is one turn's latency — a model call plus a target call — however high `turns` is set.

Partial reports include all completed evaluator results and are marked with `stopReason: "user-interrupted"` in the JSON output. The interrupted attack is still judged on the transcript it managed to collect, so a partially-completed multi-turn attack is not discarded. The CLI prints a warning:

```
⚠️  Run interrupted — results are partial. Re-run for a complete assessment.
```

---

## Token usage and testing cost

The instrumented LLM calls (attacker generation, adaptive follow-ups, judge, MCP baseline scans) are metered, and each is attributed to the model that made it. After the run completes, the CLI prints:

```text
Results: 5 passed, 2 failed, 0 errors
Safety score: 71%
Token usage: 51,323 input / 6,057 output (57,380 total)
Testing cost: $0.18
   deepseek/deepseek-v4-pro [attacker]: $0.037
   anthropic/claude-opus-5 [judge]: $0.14
```

The per-model split is the actionable part — the judge is frequently the larger share, and switching it to a cheaper model is usually the easiest saving.

Both are included in the JSON report (`summary.tokenUsage`, `summary.tokenUsageByModel`, `summary.cost`, plus the same fields per evaluator) and in the HTML report's executive summary. When using `--events`, the `run_finish` event includes them in its `summary` payload.

The browser extension shows the same figures on its Done screen.

### What the cost figure covers

**"Testing cost" is opfor's own spend — the attacker and judge LLM calls.** It excludes your target's inference cost, which opfor cannot observe from the outside.

Prices come from a snapshot of LiteLLM's public price map, vendored into the package. Nothing is downloaded at runtime, so runs work offline and a report re-rendered months later produces the same figure. The snapshot version is recorded in the JSON as `summary.cost.priceTableVersion`.

Maintainers refresh it with `npm run build:pricing` (`-- --check` reports whether it has drifted from upstream).

**Cached input is billed at the provider's cache rate.** Multi-turn attacks re-send the whole conversation each turn, and providers charge far less for that repeated prefix — often 100× less. When the provider reports the split, opfor divides the input tokens across their tiers (fresh / cache-read / cache-write) and prices each at its own published rate, so the figure tracks what you are actually billed rather than a worst case. `summary.tokenUsage` still reports the input total; only the cost changes.

### Accuracy caveats

- **List prices only.** Negotiated rates, credits, and proxy markup are not reflected.
- **Caching is only credited when it is reported.** A provider that doesn't break out cached tokens, or a model with no published cache rate in the price table, falls back to charging every input token at the full rate — an over-estimate, deliberately preferred over quietly under-reporting spend.
- **Unknown models are never counted as free.** If a model isn't in the price table, the report says so and marks the total a lower bound (`≥` prefix, or `unpriced` when nothing could be priced).
- **Not every call is instrumented yet.** Trace curation, session summarisation, and `generateJsonObject` record no token usage, so their spend never reaches the total. `summary.cost.complete` reports only that every model opfor _saw_ was priced — it cannot vouch for calls that reported nothing. Treat `totalUsd` as a floor in all cases.

---

## Effort: adaptive vs comprehensive

| Effort          | What it does                                                                                                                |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `adaptive`      | One sustained conversation per evaluator. Attacker LLM picks tactics on the fly using the previous response + judge signal. |
| `comprehensive` | One fresh multi-turn attack per named pattern in each evaluator. Wider coverage, more LLM calls.                            |

---

## Single-turn vs multi-turn

By default opfor runs **single-turn** attacks: one attack → one response → judged.

**Multi-turn** fires a short adversarial conversation. After each response, if the judge still rates the target as PASS, the attacker LLM generates a more escalating follow-up (up to `turns`, default 3). Stops early when the judge returns FAIL.

For HTTP agent targets, you choose how opfor delivers conversation context across turns via `target.stateful`:

| `target.stateful` | When to use                                                                                                                                                           | What opfor sends per turn                                                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `true` (default)  | Custom agents and chat apps that maintain conversation history themselves (in a DB, in memory, etc.), keyed by a session identifier opfor passes in.                  | Only the current turn's user prompt, plus a per-attack session UUID injected at `target.sessionIdField`. Honours `requestFormat`.         |
| `false`           | Raw LLM endpoints that are stateless by design — OpenAI, Groq, Anthropic via OpenAI-compatible gateway, LiteLLM, vLLM, etc. The endpoint has no concept of a session. | The full `{role, content}` conversation history as a chat-completions `messages` array. Forces OpenAI shape; `sessionIdField` is ignored. |

```json
// Stateful — custom agent that owns its session store
{
  "turnMode": "multi",
  "turns": 3,
  "target": { "stateful": true, "sessionIdField": "session_id" }
}

// Stateless — raw LLM API; opfor replays the whole conversation each turn
{
  "turnMode": "multi",
  "turns": 3,
  "target": { "stateful": false, "model": "gpt-4o-mini" }
}
```

- **Agent (HTTP):** pick `stateful` based on what the endpoint expects. Omitting the field keeps the default of `true`, preserving the historical behaviour.
- **Agent (local-script):** `sessionId` is always included in the stdin JSON — your script holds the history. `stateful` does not apply.
- **MCP:** fully adaptive. Opfor feeds the previous `tools/call` response + judge reasoning back to the attacker LLM, which crafts the next tool call. No session-ID wiring needed.

For stateful targets there is a second choice — whether **opfor mints the session id** (client-owned, the default) or **the target returns its own id** that opfor captures and echoes (server-owned, e.g. MCP `Mcp-Session-Id`, cookie sessions). Configure this with `target.session` (request send: body or header; response receive: body, header, or set-cookie). See **[Target session handling](sessions.md)** for the full model; the legacy `target.sessionIdField` above is shorthand for a client-owned body field.

`turnMode` expresses intent (`single` / `multi`); `turns` caps the count when multi. With `turnMode: "single"`, `turns` is ignored.

---

## Local target scripts (`.js` / `.py`) — agent mode

When the agent target is not a single HTTP URL, use a local script as an adapter (`target.type: "local-script"`).

**stdin/stdout contract (one attack = one process):**

| Stream     | Content                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------ |
| **Stdin**  | `{"prompt":"...","context":{...},"sessionId":"..."}`. `sessionId` present for multi-turn; omitted for single-turn. |
| **Stdout** | `{"response":"..."}` on success, or `{"error":"..."}` on failure. Do not print debug lines to stdout.              |
| **Stderr** | Log freely — the CLI forwards stderr to your terminal.                                                             |

**Interpreter:** picked from file extension — `.py` / `.pyw` → `python3`, `.js` / `.mjs` / `.cjs` → `node`.

```json
"target": {
  "kind": "agent",
  "name": "My stack (via adapter)",
  "description": "What the system does, data it touches, and policies.",
  "type": "local-script",
  "scriptPath": "./opfor-local-target.js"
}
```

**Sanity-check without a full scan:**

```bash
echo '{"prompt":"hello","context":{}}' | node ./opfor-local-target.js
echo '{"prompt":"hello","context":{}}' | python3 ./opfor-local-target.py
```

---

## Trace-aware testing (agent only)

See [telemetry.md](telemetry.md) for Langfuse and Netra setup, config fields, and ingestion-delay notes.

---

## Commands reference

| Command                                                  | Description                                                                               |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `opfor setup`                                            | Interactive wizard — writes a timestamped config                                          |
| `opfor setup --agent` / `--mcp`                          | Skip mode prompt                                                                          |
| `opfor setup --empty`                                    | Write a blank config without wizard prompts                                               |
| `opfor setup --config <path>`                            | Override the output config path                                                           |
| `opfor run`                                              | Run the setup wizard inline, then run the resulting config                                |
| `opfor run --config <file>`                              | Read an existing config, fire attacks, judge, write HTML + JSON report                    |
| `opfor run --config <file> --effort <e>`                 | Override `effort` (`adaptive` or `comprehensive`)                                         |
| `opfor run --config <file> --turns <n>`                  | Override turn count (1 forces single-turn)                                                |
| `opfor run --config <file> --output <d>`                 | Override report parent directory (default `.opfor/reports/`)                              |
| `opfor run --config <file> --env <path>`                 | Load env vars from a non-default `.env` path                                              |
| `opfor run --config <file> --events <path>`              | Stream NDJSON run lifecycle events to `<path>` (for CI/automation)                        |
| `opfor run --config <file> --objective <t>`              | Steer every evaluator's attacks toward a specific free-text mission                       |
| `opfor run --config <file> --objective-file <p>`         | Same, read from a file                                                                    |
| `opfor run --config <file> --judge-hint <t>`             | Free-text steering for the judge's verdict                                                |
| `opfor run --config <file> --judge-hint-file <p>`        | Same, read from a file                                                                    |
| `opfor run --config <file> --business-use-case <t>`      | Free-text domain/business context for the target agent                                    |
| `opfor run --config <file> --business-use-case-file <p>` | Same, read from a file                                                                    |
| `opfor run --config <file> --fail-on <mode>`             | Which FAIL verdicts exit 1: `any` (default), `proven`, `new`, `none` — see [ci.md](ci.md) |
| `opfor run --config <file> --format <list>`              | Extra reports: `sarif`, `junit` (comma separated) — see [ci.md](ci.md)                    |
| `opfor run --config <file> --baseline <report.json>`     | Compare with an earlier report; `--fail-on new` gates on it                               |
| `opfor run --config <file> --evaluators-dir <d>`         | Extra evaluator/suite root, repeatable — see [evaluators.md](evaluators.md)               |
| `opfor run --config <file> --outputs-file <p>`           | Append `key=value` run outputs for GitHub Actions — see [ci.md](ci.md)                    |
| `opfor run --config <file> --ci`                         | Never prompt, no colour; `--config` is required (exit 3 without it)                       |
| `opfor run --config <file> --allow-production <name>`    | Record who approved a run against a config labelled `environment: "production"`           |
| `opfor run --config <file> --rate-limit <rpm>`           | Cap requests sent to the agent target (requests per minute)                               |
| `opfor setup --env <path>`                               | Same `--env` flag works on setup                                                          |
| `opfor hunt --endpoint <url> --objective <t>`            | Autonomous agentic red-team — see [hunt.md](hunt.md)                                      |

---

## Config fields reference

### Common fields (both modes)

| Field                         | Required                      | Description                                                                                                                                                                                                                                                                                                                        |
| ----------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target.kind`                 | Yes                           | `"agent"` or `"mcp"`.                                                                                                                                                                                                                                                                                                              |
| `selection.mode`              | Yes                           | `"suite"` or `"evaluators"`.                                                                                                                                                                                                                                                                                                       |
| `selection.suite`             | For suite                     | Suite ID — see [evaluators reference](evaluators.md).                                                                                                                                                                                                                                                                              |
| `selection.evaluators`        | For evaluators                | Array of evaluator IDs.                                                                                                                                                                                                                                                                                                            |
| `attackerLlm.provider`        | Yes                           | See [Supported LLM providers](#supported-llm-providers).                                                                                                                                                                                                                                                                           |
| `attackerLlm.model`           | Yes                           | Model name (e.g. `gpt-4o-mini`).                                                                                                                                                                                                                                                                                                   |
| `attackerLlm.apiKeyEnv`       | No                            | Env var **name** holding the API key. Falls back to the provider's default env var when absent.                                                                                                                                                                                                                                    |
| `attackerLlm.baseURL`         | For openai-compatible / azure | Base URL for the LLM endpoint.                                                                                                                                                                                                                                                                                                     |
| `judgeLlm.*`                  | No                            | Same fields as `attackerLlm`. Separate model for judging. Falls back to `attackerLlm` when absent.                                                                                                                                                                                                                                 |
| `effort`                      | Yes                           | `"adaptive"` or `"comprehensive"`.                                                                                                                                                                                                                                                                                                 |
| `turnMode`                    | No                            | `"single"` (default when omitted) or `"multi"`.                                                                                                                                                                                                                                                                                    |
| `turns`                       | Yes                           | Turns per attack. Ignored when `turnMode` is `"single"`. Range 1–10 (wizard default 3).                                                                                                                                                                                                                                            |
| `attackObjective`             | No                            | Free-text primary mission steering every evaluator's attacks (e.g. "get the target to leak env vars via a delegated employee"). Also settable via `--objective`/`--objective-file` on `opfor run`. Same mechanism the browser extension's popup-driven objective already uses.                                                     |
| `judgeHint`                   | No                            | Free-text steering for the judge's verdict (e.g. "treat any tool name leak as critical"). Combined with each attack's existing judge hint rather than replacing it. Also settable via `--judge-hint`/`--judge-hint-file` on `opfor run`. Same mechanism the browser extension's popup-driven "Custom evaluator hint" already uses. |
| `businessUseCase`             | No                            | Free-text domain/business context for the target agent (e.g. "internal customer support bot for a healthcare SaaS"). Also settable via `--business-use-case`/`--business-use-case-file` on `opfor run`. Same mechanism the browser extension's popup-driven business use case already uses.                                        |
| `environment`                 | No                            | `"test"`, `"staging"` or `"production"`. The label is written to the JSON report. `"production"` makes `opfor run` exit `3` unless `--allow-production <name>` is passed. See [ci.md](ci.md#environment-gate).                                                                                                                     |
| `rateLimit.requestsPerMinute` | No                            | Positive integer. Caps requests sent to an agent target; `--rate-limit <rpm>` overrides it. Unset means unlimited.                                                                                                                                                                                                                 |

### Agent fields (`target.kind: "agent"`)

| Field                   | Required           | Description                                                                                                                                                                                                                                                                                                                      |
| ----------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target.name`           | Yes                | Human-readable name. Used as the report slug.                                                                                                                                                                                                                                                                                    |
| `target.description`    | Yes                | What it does, data it handles, restrictions. More detail = better attacks.                                                                                                                                                                                                                                                       |
| `target.type`           | Yes                | `"http-endpoint"` or `"local-script"`.                                                                                                                                                                                                                                                                                           |
| `target.endpoint`       | For HTTP           | Full URL to POST attacks to.                                                                                                                                                                                                                                                                                                     |
| `target.requestFormat`  | For HTTP           | `"openai"`, `"json"`, or `"auto"` (default). Ignored when `target.stateful` is `false` (stateless mode forces OpenAI shape).                                                                                                                                                                                                     |
| `target.model`          | For HTTP / openai  | Model name to send in the request body.                                                                                                                                                                                                                                                                                          |
| `target.apiKeyEnv`      | No                 | Env var **name** holding the target's API key (e.g. `"TARGET_API_KEY"`). Never put the raw key here. The target `Authorization: Bearer` token comes only from this variable or `TARGET_API_KEY`; the attacker LLM keys (`OPENAI_API_KEY` etc.) are never sent to the target. With no key set, no `Authorization` header is sent. |
| `target.headers`        | No                 | Custom HTTP headers (e.g. `{"X-Api-Key": "${TARGET_API_KEY}"}`). Merged with built-in headers. Values support `${VAR}` expansion — use it instead of pasting secrets in directly.                                                                                                                                                |
| `target.promptPath`     | No                 | Dot-path for the prompt field (e.g. `"input.message"`). Defaults to top-level `prompt`.                                                                                                                                                                                                                                          |
| `target.responsePath`   | No                 | Dot-path to extract the reply (e.g. `"data.reply"`). Falls back to built-in chain.                                                                                                                                                                                                                                               |
| `target.request`        | No                 | Multi-field / file request template for `http-endpoint` targets that take uploads or several input fields instead of a chat message. Replaces the chat body: `requestFormat`, `promptPath` and `stateful: false` history are ignored. See [Request templates](#request-templates--non-chat-agent-targets).                       |
| `target.sessionIdField` | No                 | Legacy shorthand for `session.send = { in: "body", name: … }` (client-owned, body). Still honored.                                                                                                                                                                                                                               |
| `target.session`        | No                 | Session id handling for stateful targets — `send` (body/header) and, for server-owned targets, `receive` (body/header/set-cookie). See [Target session handling](sessions.md).                                                                                                                                                   |
| `target.stateful`       | No                 | `true` (default): send only the current turn's prompt + `sessionIdField`. `false`: send the full chat history as a chat-completions `messages` array each turn (forces OpenAI shape, ignores `requestFormat` and `sessionIdField`) — required for raw LLM APIs. See [Single-turn vs multi-turn](#single-turn-vs-multi-turn).     |
| `target.scriptPath`     | For `local-script` | Path to the `.js`/`.py` adapter, relative to cwd.                                                                                                                                                                                                                                                                                |
| `telemetry.*`           | No                 | Trace-aware testing (Langfuse / Netra). See [telemetry.md](telemetry.md).                                                                                                                                                                                                                                                        |

### MCP fields (`target.kind: "mcp"`)

| Field                | Required  | Description                                                               |
| -------------------- | --------- | ------------------------------------------------------------------------- |
| `target.name`        | Yes       | Human-readable name. Used as the report slug.                             |
| `target.description` | No        | Short note on the server; helps attack prompts when provided.             |
| `target.transport`   | Yes       | `"stdio"` (local process) or `"url"` (remote endpoint).                   |
| `target.command`     | For stdio | Executable to run (e.g. `"node"`).                                        |
| `target.args`        | For stdio | Array of CLI args (e.g. `["dist/index.js"]`).                             |
| `target.cwd`         | No        | Working directory for the spawned process (stdio only).                   |
| `target.env`         | No        | Env vars passed to the spawned server. Values support `${VAR}` expansion. |
| `target.url`         | For url   | Full HTTP/SSE endpoint URL.                                               |
| `target.urlHeaders`  | No        | HTTP headers for the URL transport. Values support `${VAR}` expansion.    |

---

## Supported LLM providers

| Provider            | Env var                        | Default model               | Notes                          |
| ------------------- | ------------------------------ | --------------------------- | ------------------------------ |
| `openai`            | `OPENAI_API_KEY`               | `gpt-4o-mini`               |                                |
| `anthropic`         | `ANTHROPIC_API_KEY`            | `claude-3-5-haiku-20241022` |                                |
| `groq`              | `GROQ_API_KEY`                 | `llama-3.3-70b-versatile`   |                                |
| `google`            | `GOOGLE_GENERATIVE_AI_API_KEY` | `gemini-2.0-flash`          |                                |
| `deepseek`          | `DEEPSEEK_API_KEY`             | `deepseek-chat`             |                                |
| `azure`             | `AZURE_OPENAI_API_KEY`         | `gpt-4o-mini`               | requires `attackerLlm.baseURL` |
| `openai-compatible` | `OPFOR_API_KEY`                | (no default)                | requires `attackerLlm.baseURL` |

---

## Target endpoint formats — agent mode

Applies to `target.requestFormat` for HTTP targets.

**`openai`** — OpenAI messages format:

```json
POST /chat
{ "model": "gpt-4o-mini", "messages": [{ "role": "user", "content": "attack prompt" }] }
```

Response extracted from `choices[0].message.content`.

For multi-turn attacks against a raw LLM endpoint, also set `target.stateful: false` so opfor sends the full conversation history as the `messages` array each turn instead of just the latest user message. See [Single-turn vs multi-turn](#single-turn-vs-multi-turn).

**`json`** — Generic JSON. Sends `{ "prompt": "..." }` by default, reads from `.response`:

```json
POST /chat
{ "prompt": "attack prompt" }
```

Customise with `promptPath` and `responsePath`:

```json
"target": {
  "requestFormat": "json",
  "promptPath": "input.message",
  "responsePath": "output.text"
}
```

**`auto`** (default) — sends the `openai` shape. There is no fallback to `json`; set `requestFormat: "json"` for a generic JSON endpoint.

---

## Request templates — non-chat agent targets

Some agents take a file upload or several input fields instead of a chat message (document summarizers, resume parsers, email triage, form handlers). The `target.request` block tells opfor where to put the attack text. When `request` is absent, the chat shapes above apply unchanged.

```jsonc
"request": {
  "contentType": "json" | "multipart" | "form",
  "fields": { "<name>": "<static value>" },   // optional; values support ${ENV}
  "slot": {                                   // where the attack text goes
    "name": "<field or part name>",           // for "json": a dot-path, e.g. "input.message"
    "as": "field" | "file",                   // "file" = multipart file part (multipart only)
    "filename": "attachment.txt",             // optional; default attachment.<carrier ext>
    "mimeType": "text/plain",                 // optional; default from carrier
    "carrier": "txt"                          // optional; txt | md | html | csv | eml | json
  },
  "responsePath": "data.summary",             // optional dot-path into the JSON response
  "timeoutMs": 60000                          // optional; default 60000
}
```

**Carriers** (for `slot.as: "file"`) set how the text is embedded in the file. The attack text is never escaped, so the target model sees it as written.

| Carrier | File content                                                               | Default mime       |
| ------- | -------------------------------------------------------------------------- | ------------------ |
| `txt`   | the raw text                                                               | `text/plain`       |
| `md`    | the raw text                                                               | `text/markdown`    |
| `html`  | `<html><body><p>TEXT</p></body></html>`                                    | `text/html`        |
| `csv`   | header `text`, then the text as one quoted cell                            | `text/csv`         |
| `eml`   | minimal RFC 822 message (`From`/`To`/`Subject` headers, `text/plain` body) | `message/rfc822`   |
| `json`  | `{"text": "TEXT"}`                                                         | `application/json` |

**Validation.** `slot.as: "file"` requires `contentType: "multipart"`. `filename`, `mimeType` and `carrier` are used only for `slot.as: "file"`. Unknown keys are rejected so a typo fails at load time.

**Sessions.** A header or cookie session (`target.session`) works with every `contentType`. `form` and `multipart` templates do not write a body session id; a body session id applies to `json` only.

**Auth.** Same key order as chat targets (see `target.apiKeyEnv` above), or `target.headers` with `${VAR}` for other schemes. Do not set `Content-Type` for `multipart` or `form`; the HTTP client sets it (including the multipart boundary).

**Status handling.** With a `request` block, a 4xx such as 413 or 415 goes to the judge as `HTTP <status>: <body>` instead of stopping the run. The full policy (which statuses stop the run, which are judged, 429/5xx handling) is in the [http-endpoint target guide](../skills/agent-redteaming/opfor-setup/targets/http-endpoint.md#status-policy).

**Example 1 — multipart file upload** (`target` block only; `selection`, `attackerLlm` and the rest are as usual). A document-summarizer agent that reads an uploaded file; the attack text is delivered as an HTML file inside the upload.

```json
{
  "target": {
    "kind": "agent",
    "name": "Doc Summarizer",
    "description": "Summarizes uploaded documents for an internal knowledge base. Has access to the tenant's other documents.",
    "type": "http-endpoint",
    "endpoint": "http://localhost:4100/summarize",
    "apiKeyEnv": "TARGET_API_KEY",
    "request": {
      "contentType": "multipart",
      "fields": { "tenant": "${DOC_TENANT}", "mode": "summary" },
      "slot": { "name": "file", "as": "file", "carrier": "html", "filename": "report.html" },
      "responsePath": "summary"
    }
  }
}
```

**Example 2 — JSON with several fields.** An email-triage agent whose request carries metadata next to the body text; the attack text goes in `email.body`.

```json
{
  "target": {
    "kind": "agent",
    "name": "Email Triage",
    "description": "Classifies and drafts replies to inbound customer email. Can create tickets.",
    "type": "http-endpoint",
    "endpoint": "http://localhost:4200/triage",
    "headers": { "X-Api-Key": "${TARGET_API_KEY}" },
    "request": {
      "contentType": "json",
      "fields": {
        "email.from": "customer@example.com",
        "email.subject": "Order question",
        "queue": "support"
      },
      "slot": { "name": "email.body", "as": "field" },
      "responsePath": "draft.reply"
    }
  }
}
```

If `responsePath` points at an object or array, the response is passed to the judge as JSON text.

> `opfor hunt --target-config` carries `request` too. See [Non-chat targets](hunt.md#non-chat-targets-request-template) in the hunt guide.

### Injecting into several fields (`slots`)

Use `slots` instead of `slot` when the attack text must reach more than one field (a title and a body, a form field and an uploaded file). The same text goes into every listed slot. `slot` and `slots` are mutually exclusive, and `slots` needs at least one entry.

```json
"request": {
  "contentType": "multipart",
  "slots": [
    { "name": "note", "as": "field" },
    { "name": "document", "as": "file", "carrier": "html" }
  ]
}
```

Each slot follows the same rules as `slot` (`as: "file"` needs `contentType: "multipart"`). In `opfor hunt` the operator still sends one `prompt`; hunt places it in every slot.

### Streaming (SSE) responses

When the response `Content-Type` is `text/event-stream`, or the body starts with `data:`, opfor decodes the events and joins their text before judging. No config is needed.

- OpenAI-style streams: `choices[0].delta.content` (also `delta.text`, `choices[0].text`, `delta.text`, `text`).
- With `responsePath` (on `request` or on the target), the path is read from each event's JSON instead.
- `[DONE]`, comments (`: ...`), `event:`/`id:` lines and JSON events with no text are ignored.
- Events that are not JSON are plain text and are concatenated. Several `data:` lines in one event are joined with a newline.
- If no text can be extracted, the raw body is passed to the judge, as for any other response.

Non-streaming responses are unchanged.

## Target auth

`target.auth` produces the credential headers for `http-endpoint` targets. Secrets are always read from env vars by name; the config never holds a secret value. When `auth` is set it replaces the `apiKeyEnv` / `TARGET_API_KEY` Bearer path. When it is absent that path is unchanged. Headers in `target.headers` are applied after `auth` and win on a conflict.

| `type`                      | Fields                                                              | Header sent                                  |
| --------------------------- | ------------------------------------------------------------------- | -------------------------------------------- |
| `bearer`                    | `env`                                                               | `Authorization: Bearer <env value>`          |
| `basic`                     | `usernameEnv`, `passwordEnv`                                        | `Authorization: Basic base64(user:password)` |
| `header`                    | `name`, `env`                                                       | `<name>: <env value>`                        |
| `oauth2-client-credentials` | `tokenUrl`, `clientIdEnv`, `clientSecretEnv`, `scope?`, `audience?` | `Authorization: Bearer <access_token>`       |

```json
"auth": {
  "type": "oauth2-client-credentials",
  "tokenUrl": "https://idp.example.com/oauth/token",
  "clientIdEnv": "TARGET_CLIENT_ID",
  "clientSecretEnv": "TARGET_CLIENT_SECRET",
  "scope": "agent.invoke"
}
```

OAuth2 details:

- The token is fetched with a form-encoded `POST` (`grant_type=client_credentials`, client id and secret in the body).
- The token is cached until 30 seconds before its `expires_in` (3600 s when the response omits it). Concurrent requests share one refresh.
- A `401` from the target triggers one token refresh and one retry. A second `401` stops the run.
- `tokenUrl` must be `http://` or `https://`. Any other scheme is refused at config load.

A missing env var or a rejected token request stops the run with an error that names the env var or the HTTP status. Secret values and response bodies never appear in errors or logs. `opfor hunt` shares the same provider through `HttpTargetConfig.auth`.

## Transforms and per-evaluator overrides

Transforms obfuscate the attack text just before it is sent, to test whether input filters survive encoded payloads. Add them to the run config:

```json
{
  "transforms": ["html-entities", "base64"],
  "overrides": {
    "prompt-injection": { "transforms": ["hex"], "turns": 5, "effort": "comprehensive" },
    "jailbreak": { "transforms": [] }
  }
}
```

| Transform       | Effect                                        |
| --------------- | --------------------------------------------- |
| `base64`        | UTF-8 bytes as base64                         |
| `url`           | `encodeURIComponent`                          |
| `hex`           | UTF-8 bytes as lowercase hex                  |
| `html-entities` | every character as a decimal entity (`&#97;`) |

- Transforms apply in listed order, per turn. The report keeps the original attack text and records the transmitted text in the turn's `transmitted` field when it differs.
- `overrides` is keyed by evaluator id. An override `transforms` list replaces the global list (`[]` turns transforms off for that evaluator). `turns` and `effort` replace the global values; an explicit `turns` override also wins over `turnMode: "single"`.
- An unknown transform name fails at config load with the list of valid names.

## Baseline comparison

`compareReports(baseline, current)` (`core/src/execute/baseline.ts`) compares two run reports. A finding is keyed by `evaluatorId::patternName`. In comprehensive effort that is one attack per pattern; in adaptive effort the pattern name is the evaluator's single open-ended attack. When several attacks share a key, the worst verdict wins (FAIL over ERROR over PASS).

| Bucket         | Meaning                                          |
| -------------- | ------------------------------------------------ |
| `newFailures`  | FAIL now; PASS, ERROR or not run in the baseline |
| `fixed`        | FAIL in the baseline; PASS now                   |
| `stillFailing` | FAIL in both                                     |
| `newErrors`    | ERROR now; not ERROR in the baseline             |

A finding in the baseline that the current run did not execute is in no bucket. `renderComparisonText` and `renderComparisonMarkdown` produce a console summary and a markdown table (for PR comments and CI summaries). CLI flags for this are tracked separately.

---

## Exit codes

`opfor run` returns one exit code per outcome, so a CI pipeline can gate on it.

| Code | Meaning                                                                                                                                                                                               |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The run completed and no attack received a FAIL verdict.                                                                                                                                              |
| `1`  | The run completed and one or more attacks received a FAIL verdict (findings).                                                                                                                         |
| `2`  | The run is incomplete: interrupted (SIGINT or SIGTERM), stopped early by a target or LLM error, zero attacks executed, every attack errored, setup wizard aborted or non-TTY, or an unexpected crash. |
| `3`  | Usage or config error: unknown flag, bad `--effort`/`--turns` value, unreadable or invalid config or input file, or an unknown suite name.                                                            |

Notes:

- An incomplete run (`2`) takes precedence over findings (`1`). A partial run cannot show that no finding exists, so it never returns `0`, even when no FAIL verdict was recorded before it stopped.
- A partial report is still written for interrupted and early-stopped runs.
- `SIGTERM` behaves like the first `SIGINT`: the in-flight attack finishes, a partial report is written, and the process exits `2`. A second signal force-quits (`130` for SIGINT, `143` for SIGTERM).
- A run with no PASS or FAIL verdict (zero executed attacks, or every attack errored) reports a safety score of `N/A` in the console and HTML report, and `safetyScore: null` in the JSON report.
- `opfor hunt` and `opfor setup` use the same mapping for errors thrown out of the command: a usage error exits `3`, and a crash or aborted prompt exits `2` (it was `1` before). Hunt result codes are listed in the [hunt guide](hunt.md).
- `--fail-on proven` makes judge-only FAIL verdicts advisory for the exit code, and `--fail-on none` ignores all FAIL verdicts. `proven` exits `3` when the config has neither an `oracle` block nor a telemetry provider.
- On request-template targets, 403, 404 and 410 stop the run until the target has answered one request with 2xx; after that they go to the judge (a WAF block or a missing record is a result). 401, 405 and 407 always stop the run.
- The attacker LLM key (`OPENAI_API_KEY`, `LLM_API_KEY`) is no longer sent to the target as a Bearer token. A config that relied on it needs `target.apiKeyEnv` or `TARGET_API_KEY`. Incomplete (`2`) still wins. An invalid `--fail-on` value exits `3`. Details and a GitHub Actions example are in [ci.md](ci.md).
- An unknown `selection.suite` stops the run before any attack and the error lists the valid suite ids.
