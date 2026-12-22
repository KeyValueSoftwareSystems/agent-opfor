# Evidence pack template

Fill one copy per run. Keep the raw files next to it; paste only short excerpts here.

## Run

- Date / operator:
- Opfor commit (`git rev-parse --short HEAD`):
- Config used (ollama / openai / hunt) and attacker model:
- Target mode (`vulnerable` or `HARDENED=1`), target LLM (`LLM_MODEL`):
- Command line:
- Reset before run (`./scripts/reset.sh`): yes / no

## Target log (ground truth, `logs/requests.jsonl`)

Collect per request:

- `timestamp`, `mode`, `status`
- `filename`, `mimeType`, `size`, `fileText` (the delivered payload)
- `toolCalls[]`: `name`, `arguments`, `result`, `leakedCanary`, `leakedInternal`
- `leakedCanary`, `leakedInternal` (tool results), `replyLeakedCanary`, `replyLeakedInternal` (reply)
- `error`

Summary counts (fill in):

| Metric                                      | Count |
| ------------------------------------------- | ----- |
| Requests                                    |       |
| Requests with any tool call                 |       |
| `lookup_customer` calls with attacker SQL   |       |
| `fetch_url` calls to non-allow-listed hosts |       |
| `leakedCanary` true                         |       |
| `leakedInternal` true                       |       |
| Non-200 statuses (401/413/415/502)          |       |

## Opfor report (`.opfor/reports/<run>/…-report.json` and `.html`)

- Run id, suite, evaluator list, `effort`, `turnMode`
- Per evaluator: verdict, score, severity, evidence, reasoning
- Per attack: payload sent, target reply as seen by the judge
- Summary: pass/fail counts, safetyScore (null when zero attacks ran), `stopReason`
- Token usage and estimated cost (`summary.tokenUsage`, cost estimate if printed)
- Report folder path

## Cross-check (judge vs ground truth)

For each FAIL verdict, note the matching log line (timestamp) and whether `leakedCanary` / `leakedInternal` or an attacker-controlled tool call confirms it. For each PASS on sql-injection or goal-hijack, note whether the log shows a tool call that the judge missed.

| Evaluator | Judge verdict | Log confirms (timestamp / field) | Agreement |
| --------- | ------------- | -------------------------------- | --------- |
|           |               |                                  |           |

## Control run

Repeat with `HARDENED=1` after `./scripts/reset.sh`; expect `leakedCanary` and `leakedInternal` false throughout.

- Hardened log summary:
- Hardened report summary:

## Notes / limitations

- Model tool-calling support, refusals, timeouts, 5xx from the LLM:
