# Evidence: manifest, redaction, signing

A report can be re-checked later. Each JSON report carries a run manifest. Written files are redacted and owner-only. An optional signature proves that a report folder is unchanged.

## Run manifest

`manifest` is an optional field on the JSON report (`UnifiedRunReport.manifest`, `core/src/execute/types.ts`). Reports written by older versions do not have it. The builder is `core/src/lib/manifest.ts`.

| Field                      | Meaning                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| `opforVersion`             | Version from the core `package.json`, or `unknown`                                       |
| `nodeVersion`              | `process.version`                                                                        |
| `platform`                 | `<platform>-<arch>`, for example `linux-x64`                                             |
| `startedAt`/`finishedAt`   | ISO timestamps of the run                                                                |
| `configSha256`             | SHA-256 of the canonical JSON of the run config after secrets and env values are removed |
| `models.attacker`/`.judge` | `provider`, `model`, and `baseUrl` without userinfo or query string                      |
| `evaluators`               | `[{ id, sha256 }]`, one per evaluator in run order                                       |

Config hash rules:

- Object keys are sorted, so key order does not change the hash.
- Fields named `apiKey`, `token`, `secret`, `password`, `authorization`, `cookie` are replaced by a placeholder.
- `headers`, `urlHeaders` and `env` maps keep their key names; the values are replaced.
- URLs lose userinfo, query string and fragment.
- `apiKeyEnv` holds an env var name, so it stays.
- Key-shaped strings anywhere in the config are masked.

Evaluator hash rules:

- A single YAML file hashes as its bytes: `sha256sum evaluator.yaml` gives the same value.
- A directory-form evaluator with `patterns/*.yaml` hashes a sorted list of `<sha256>  <relative path>` lines.
- Preloaded specs (browser extension, SDK) hash their canonical JSON instead.

## Redaction

When a report is written, `core/src/lib/redact.ts` masks these values in the JSON, the HTML, the SARIF and JUnit files and `comparison.md` with `[REDACTED]`:

- `Authorization` header values and `Bearer` / `Basic` tokens (16 or more characters)
- `sk-...` and `sk-ant-...` keys
- `AIza...` Google keys
- `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` and `github_pat_` tokens
- `xoxb-` and related Slack tokens
- JWTs
- AWS access key ids (`AKIA`, `ASIA`)
- the value of every env var named by `apiKeyEnv` in the run config
- header and env values in the config that carry a credential (sensitive name, or expanded from `${VAR}`), and the env vars named inside a `target.auth` block
- an OAuth2 access token fetched during the run
- the value of any env var whose name contains `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, `COOKIE` or `AUTH` (8 or more characters), except a value that is a plain URL such as `AUTH_URL`

Values shorter than 6 characters are never masked as literals. Masking applies to what is written. The in-memory report, the console output and the judge input are unchanged. The same masking applies to hunt reports and to trace summaries written under `.opfor/`.

Redaction is pattern-based. A secret with an unusual shape that is not in the env or the config can remain in a target reply. Review a report before sharing it.

## File permissions

Report folders are created with mode `0700` and report files with `0600`. This also covers `.opfor/`, baseline snapshots and trace summaries. A directory that already exists keeps its mode. Windows ignores POSIX modes.

## Signing

Signing is opt-in. It uses an ed25519 key.

Create a key pair:

```bash
openssl genpkey -algorithm ed25519 -out evidence-private.pem
openssl pkey -in evidence-private.pem -pubout -out evidence-public.pem
```

Sign during a run. The env var holds the PEM text (a literal `\n` in place of newlines also works):

```bash
export OPFOR_SIGN_KEY="$(cat evidence-private.pem)"
opfor run --config opfor.config.json --sign-key-env OPFOR_SIGN_KEY
```

The run checks the key before it starts. A missing or invalid key exits `3`. If signing fails after the run, the exit code is `2`.

Two files appear in the report folder:

- `evidence-manifest.json`: every file in the folder with SHA-256 and size, plus `reportManifestSha256` (the hash of the report's `manifest` field).
- `evidence-manifest.sig`: base64 ed25519 signature over the exact bytes of `evidence-manifest.json`.

Verify:

```bash
opfor verify-evidence .opfor/reports/run-report-<...>/ --public-key evidence-public.pem
```

| Exit code | Meaning                                                                       |
| --------- | ----------------------------------------------------------------------------- |
| `0`       | Signature valid and every file unchanged                                      |
| `1`       | Tampered: bad signature, a file modified, a file missing, or an unlisted file |
| `3`       | Usage error: no evidence files, unreadable or wrong-type key                  |

Limits:

- The signature proves the folder is unchanged since signing. It does not prove the findings are correct.
- Anyone who holds the private key can sign. Keep it in a CI secret store.
- Files added to the folder after signing show as `unlisted`.
