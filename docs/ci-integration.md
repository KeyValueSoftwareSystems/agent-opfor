# CI integration

Run Opfor in a GitHub Actions workflow with the composite action in this repo (`action.yml`). The action installs the CLI, runs `opfor run`, uploads the reports as an artifact, and can publish SARIF results to GitHub code scanning.

> The action uses the `opfor run` flags `--ci`, `--report-dir`, `--outputs-file`, `--fail-on`, and `--format`. Use an Opfor CLI version that ships these flags.

## Usage

```yaml
name: Opfor scan

on:
  workflow_dispatch:
  schedule:
    - cron: "0 3 * * 1"

permissions:
  contents: read
  security-events: write # only for upload-sarif

jobs:
  red-team:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: KeyValueSoftwareSystems/agent-opfor@main # pin to a release tag or commit SHA
        with:
          config: .opfor/configs/staging.json
          fail-on: any
          upload-sarif: true
        env:
          OPENAI_API_KEY: ${{ secrets.OPFOR_OPENAI_API_KEY }}
          TARGET_API_KEY: ${{ secrets.STAGING_TARGET_API_KEY }}
```

Pin the action to a commit SHA in your own workflows.

## Inputs

| Input           | Default         | Description                                                    |
| --------------- | --------------- | -------------------------------------------------------------- |
| `config`        | (required)      | Path to the run config created with `opfor setup`.             |
| `version`       | `latest`        | Version of `@keyvaluesystems/agent-opfor-cli` to install.      |
| `node-version`  | `22`            | Node.js version (20 or later).                                 |
| `fail-on`       | `any`           | Which findings fail the step. Passed to `opfor run --fail-on`. |
| `report-dir`    | `opfor-reports` | Directory for the HTML, JSON, SARIF, and JUnit files.          |
| `upload-sarif`  | `false`         | Upload SARIF to code scanning. Needs `security-events: write`. |
| `artifact-name` | `opfor-report`  | Name of the uploaded report artifact.                          |

## Outputs

| Output       | Description                                                                     |
| ------------ | ------------------------------------------------------------------------------- |
| `report-dir` | Directory that holds the reports.                                               |
| `exit-code`  | Exit code of `opfor run`: 0 clean, 1 findings, 2 incomplete, 3 usage or config. |

The CLI also writes its own outputs (counts, safety score, report paths) to `$GITHUB_OUTPUT` through `--outputs-file`. Read them as `steps.<id>.outputs.<name>`.

## Report files

With `--format sarif,junit` the report directory holds, next to the HTML and JSON report:

- `opfor.sarif`: SARIF 2.1.0. One rule per evaluator and one result per FAIL attack. Each result carries the judge reasoning, the evidence, the `proof` tier when present, and a stable fingerprint built from the evaluator id and pattern name.
- `opfor-junit.xml`: JUnit XML. One test suite per evaluator, one test case per attack. FAIL maps to `<failure>`, ERROR to `<error>`.

SARIF results carry a logical location (the target name). GitHub code scanning lists alerts only for results with a file location. Pass `artifactUri` to `toSarif` (library use) to anchor results to a repo file such as the run config.

## Security notes

- **Test staging only.** Opfor sends adversarial prompts and may trigger tool calls, writes, and refunds on the target. Point `config` at a staging or throwaway environment, never production.
- **Secrets through env.** Put keys in repository secrets and pass them through `env:`. Config files hold env var names (`apiKeyEnv`), not key values. Do not commit keys.
- **Cap spend.** Use a dedicated provider key with a budget limit for the attacker and judge LLMs.
- **Fork pull requests.** Secrets are not available to workflows from forks. Run the scan on `workflow_dispatch`, `schedule`, or `push`, not on `pull_request_target` with untrusted code.
- **Least privilege.** Grant `contents: read`. Add `security-events: write` only when `upload-sarif` is true.
- **Pin versions.** Pin the action to a commit SHA and set `version` to a fixed CLI release for reproducible runs.
- **Reports hold target output.** Reports and artifacts can contain sensitive target responses. Restrict artifact access accordingly.
