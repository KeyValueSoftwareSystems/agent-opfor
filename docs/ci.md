# Running opfor in CI

`opfor run` is built to gate a pipeline: one exit code per outcome, a machine-readable outputs file, and opt-in safety controls. Every option on this page is additive. Without these flags, `opfor run` behaves as described in [cli.md](cli.md).

## Exit codes

| Code | Meaning                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------ |
| `0`  | The run completed and no FAIL verdict counts as a finding (see `--fail-on`).                                       |
| `1`  | The run completed and at least one FAIL verdict counts as a finding.                                               |
| `2`  | The run is incomplete: interrupted, stopped early, zero attacks, every attack errored, or a crash.                 |
| `3`  | Usage or config error: bad flag, invalid config, unknown suite, refused production run, `--ci` without `--config`. |

An incomplete run (`2`) always wins over findings.

## `--fail-on <mode>`

| Mode     | FAIL verdicts that exit `1`                                                                                                                                                                                                                                                                                                                                                                         |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `any`    | Default. Every FAIL verdict.                                                                                                                                                                                                                                                                                                                                                                        |
| `proven` | Only FAIL verdicts whose `judge.proof` is `trace` or `ground-truth`. Judge-only FAILs stay in the report but are advisory: they do not change the exit code. Needs an `oracle` block or a `telemetry` provider in the config; without either the run exits `3`, because no FAIL could be proven. The run exits `2` when an oracle control step failed or more than half of the attacks errored.     |
| `new`    | Only FAIL verdicts that were not FAIL in the `--baseline` report (a regression gate). Needs `--baseline`; without it the run exits `3`. Findings are keyed by evaluator and pattern name. In adaptive mode the attacker generates the attack, so a change in the generated attack can show as new or fixed: treat `new` as advisory there, and use comprehensive mode for a stable regression gate. |
| `none`   | No FAIL verdict. The run still exits `2` or `3` when it is incomplete or misconfigured.                                                                                                                                                                                                                                                                                                             |

A `judge.proof` of `judge-only` (or no `proof`) means the verdict rests on the judge's reading of the reply text alone. `trace` means the evidence the judge cites is found in the observability data (a text match on the cited evidence or a quoted span of 12 or more characters; an attached trace that is not cited stays `judge-only`). `ground-truth` means a fixture or oracle confirmed it. Under `proven` or `none`, the console prints how many FAIL verdicts were advisory. The report itself is unchanged.

An unknown mode exits `3` and lists the valid values.

## Baseline comparison

`--baseline <report.json>` compares the run with an earlier report JSON. Findings are matched by evaluator id and pattern name. The console prints the new, fixed and still-failing findings (with each FAIL's `proof` when the report records one, so "FAIL (ground-truth) -> FAIL (judge-only)" shows a proven finding that is now only a judge opinion), and `comparison.md` is written next to the report. With `--fail-on new`, only new FAILs exit `1`. An unreadable baseline exits `3`.

## Extra report formats

`--format sarif,junit` writes `opfor.sarif` (SARIF 2.1.0) and `opfor-junit.xml` into the report folder, next to the HTML and JSON reports. Both files get the same redaction and owner-only mode as the JSON report. A judge-only FAIL is a SARIF `warning` at most, whatever the evaluator severity. An unknown format exits `3`.

## External evaluators

`--evaluators-dir <dir>` (repeatable) adds a root with the same layout as `evaluators/` and `suites/`. A built-in id wins when ids clash. The same roots can come from the `OPFOR_EVALUATORS_DIRS` environment variable (path-delimiter separated). See [evaluators.md](evaluators.md#external-evaluator-directories).

## Outputs file

`--outputs-file <path>` appends `key=value` lines after the report is written. The file is created if it is absent and appended to if it exists. Point it at `$GITHUB_OUTPUT` in GitHub Actions.

| Key            | Value                                                                     |
| -------------- | ------------------------------------------------------------------------- |
| `exit_code`    | The exit code the process returns.                                        |
| `findings`     | FAIL verdicts that count toward the exit code under the `--fail-on` mode. |
| `failed`       | All FAIL verdicts.                                                        |
| `passed`       | PASS verdicts.                                                            |
| `errors`       | Attacks that errored.                                                     |
| `safety_score` | Severity-weighted pass percentage; empty when nothing was tested.         |
| `report_json`  | Path to the JSON report.                                                  |
| `report_html`  | Path to the HTML report.                                                  |

The file is written only when a report exists. A config or usage error (`3`) exits before any outputs are written.

## Other CI flags

- `--ci` never prompts and turns colour off. Without `--config`, it exits `3` with a message instead of starting the setup wizard.

## Environment gate

Add an optional `environment` label to the config:

```json
{ "environment": "staging" }
```

Valid values: `test`, `staging`, `production`. The label is recorded in the JSON report as `environment: { "label": "staging" }`.

A config labelled `production` is refused (exit `3`) unless the run passes `--allow-production <name>`. The name is free text, recorded as `environment.approvedBy`; it records who approved the run and is not an identity check. in the JSON report.

```bash
opfor run --config opfor.config.json --ci --allow-production "Ada Lovelace"
```

## Rate limit

Cap the request rate to an agent target, in the config or on the command line (the flag wins):

```json
{ "rateLimit": { "requestsPerMinute": 30 } }
```

```bash
opfor run --config opfor.config.json --rate-limit 30
```

Requests are spaced evenly: at 30 per minute, sends start at least two seconds apart. The cap covers requests to the target only, not the attacker or judge LLM calls. MCP targets are not limited.

## GitHub Actions example

```yaml
name: opfor
on:
  pull_request:
  workflow_dispatch:

jobs:
  redteam:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: npm install -g @keyvaluesystems/agent-opfor-cli
      - id: opfor
        run: >
          opfor run --config opfor.config.json --ci
          --fail-on proven
          --output opfor-reports
          --outputs-file "$GITHUB_OUTPUT"
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
          TARGET_API_KEY: ${{ secrets.TARGET_API_KEY }}
      - if: always()
        uses: actions/upload-artifact@v4
        with:
          name: opfor-reports
          path: opfor-reports
      - if: always() && steps.opfor.outputs.findings != '0'
        run: echo "opfor found ${{ steps.opfor.outputs.findings }} proven finding(s)"
```
