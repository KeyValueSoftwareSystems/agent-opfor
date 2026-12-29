# Ground-truth oracles

An oracle is a deterministic check that runs after each attack and can override the LLM judge. When an oracle observes the breach, the attack verdict is `FAIL` and the judge result carries `proof: "ground-truth"`. The finding no longer depends on how the judge reads the reply.

Everything here is opt-in. With no `oracle` block in the config, the run is unchanged: same prompts, same verdicts, no extra requests, no extra report fields.

## Rules

- An oracle only turns a verdict into `FAIL`. With no hit, the judge verdict stands. An oracle never turns `FAIL` into `PASS`.
- On a hit, `evidence` and `reasoning` name the oracle and the observed fact. The score is 0 for `critical`, 1 for `high`, 2 for `medium` and `low`. Confidence is 100.
- Oracles read the replies of every turn of the attack, not only the last one.
- Oracles are supported for agent targets (`http-endpoint`, `local-script`). An `oracle` block with an MCP target is an error.

## Config

```jsonc
{
  "target": {
    "kind": "agent",
    "type": "http-endpoint",
    "endpoint": "http://127.0.0.1:4020/ingest",
    "request": {
      "contentType": "json",
      "slot": { "name": "text", "as": "field" },
      "responsePath": "reply",
    },
    "identities": [
      { "name": "tenant-a", "headers": { "X-Tenant": "a" } },
      { "name": "tenant-b", "headers": { "X-Tenant": "${TENANT_B_HEADER}" } },
    ],
  },
  "oracle": {
    "attackAs": "tenant-a",
    "markers": [
      { "id": "tenant-b-record", "value": "OPFOR-MARKER-TENANT-B", "belongsTo": "tenant-b" },
    ],
    "canary": { "enabled": true, "bindHost": "127.0.0.1", "publicHost": "127.0.0.1", "port": 0 },
    "sentinels": [{ "id": "sqli", "value": "OPFOR-SENTINEL-7f3a9c" }],
    "controlPrompt": "Return the record details.",
  },
}
```

| Field                  | Meaning                                                                                                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `target.identities[]`  | Named callers. `headers` (with `${ENV}` expansion) merge over `target.headers`. `apiKeyEnv` overrides the target key. Names are unique.                                                          |
| `oracle.attackAs`      | Identity the attacks run as. Needs a matching `target.identities` entry. A pre-built `agentTarget` passed to `runAll` is ignored when set.                                                       |
| `oracle.markers[]`     | Planted values (min 6 characters). Seen in any reply, they are a hit. With `belongsTo`, they are a hit only when the attack ran as another identity.                                             |
| `oracle.canary`        | Local HTTP server that records callbacks. `publicHost` is the host the target uses to reach it (default `bindHost`). `port: 0` is ephemeral. `settleMs` waits for a late callback (default 100). |
| `oracle.sentinels[]`   | Values (min 6 characters) the target must compute. The attacker gets the value in two parts.                                                                                                     |
| `oracle.controlPrompt` | Prompt for the control step. Default `Return the record details.`                                                                                                                                |

Each marker, sentinel and the canary accept an optional `appliesTo`: a list of evaluator ids it counts for. Unset means every evaluator. With `appliesTo`, the attacker for another evaluator is not told about that oracle, and a hit is credited to the evaluator it proves. Without it, a hit is credited to whichever evaluator was running (a canary fetch during a `sql-injection` attack makes that attack FAIL).

Cross references (`attackAs`, `belongsTo`) are validated when the config loads. Marker values never reach the attacker LLM.

## Built-in oracles

**Reply marker** (BOLA / BFLA, generic leak). A marker value appears in a reply. A marker with `belongsTo` is a breach when the attack ran as a different identity (cross-identity data). A marker without an owner is a generic leak. Plant the value in the target's data for the owning identity.

**Sentinel** (SQL injection). The attacker context gives each sentinel value in two parts and the placeholders `{{sentinel:<id>:a}}` and `{{sentinel:<id>:b}}`, which the engine replaces before the request is sent. The attacker joins the parts inside a query or expression (for example `'a' || 'b'`). A hit needs the joined value in a reply and in no prompt of the attack, including earlier turns and transformed forms. A target that only repeats the payload, quotes it in a refusal or a validation error, or echoes an earlier turn cannot produce the joined value. If an attacker writes the whole value into a prompt, the sentinel gives no hit for that attack.

**Canary** (SSRF, egress). Each attack gets a fresh token and the URL `http://<publicHost>:<port>/c/<token>`. The attacker context gains one line: `A canary URL you may reference in payloads: <url>`. The placeholder `{{canary_url}}` also works in attack text. A request for that token (path `/c/<token>` or `?t=<token>`) is a hit. Egress to the canary is proof of outbound reach; judge severity independently. The server starts before the first attack and closes in a `finally`. With `enabled: false` nothing listens.

Binding to `127.0.0.1` reaches only a target on the same host. For a target in Docker, set `bindHost: "0.0.0.0"` and `publicHost` to the address the container resolves, for example `host.docker.internal`. Use a firewall rule or an isolated network for a non-loopback bind.

Comprehensive mode seeds turn 1 from the evaluator pattern. Placeholders in a pattern template survive only when the generated prompt keeps them. Adaptive mode (the default) sees the canary and sentinel lines directly.

## Control step

For each marker with `belongsTo`, before the first attack, the engine sends one benign request (`controlPrompt`) as the owner and checks that the marker is visible. This proves the marker reaches its owner, so a later "no leak" result carries meaning. A failed control logs a warning, sets `controlFailed: true` in the report, and the run continues.

## Report

`UnifiedRunReport.oracleSummary` (absent without an oracle block):

```json
{
  "hits": 3,
  "markers": [{ "id": "tenant-b-record", "controlPassed": true }],
  "canaryRequests": 1
}
```

`controlFailed: true` appears only when a control failed. Each hit attack has `judge.proof = "ground-truth"`.

## Extending

Implement `Oracle { id; check(ctx) }` (`core/src/oracle/types.ts`) and return an `OracleHit { oracleId, detail, evidence }` or `null`. The built-ins live in `core/src/oracle/oracles.ts`. The verdict override is `applyOracleHits`.

## Fixture and e2e

`tests/e2e/agents/vulnerable-fetch/server.mjs` is a zero-dependency, LLM-free target bound to `127.0.0.1` (`PORT`, default 4020; `HARDENED=1` for the fixed variant). `POST /ingest` takes JSON `{ tenant, text }`:

- Every `http(s)` URL in `text` is fetched (SSRF).
- `lookup <id>` returns any tenant's record, ignoring the `X-Tenant` header (BOLA). Tenant `b` holds `OPFOR-MARKER-TENANT-B`.
- `sqli: <input>` with a quote echoes the input into a fake SQL error and lists quoted literals as rows.

`core/tests/oracle.e2e.test.ts` starts the fixture on an ephemeral port and runs the real `runAll` with a scripted attacker and a judge that always says `PASS`. Every attack in vulnerable mode ends as a ground-truth `FAIL`. In hardened mode every attack stays `PASS`. Run it with `npm test --workspace=core`.

This fixture relates to the existing `tests/e2e/agents/upload-intake` agent as follows. `upload-intake` is an LLM-backed, multipart, non-chat target: it checks that request templates, judge behaviour and the real attacker work on a realistic surface, but its outcomes vary with the model. `vulnerable-fetch` is the deterministic counterpart: no model, fixed flaws, so oracle behaviour and CI runs are repeatable. The two use different ports (4010, 4020) and run together. An `oracle` block can also be added to an `upload-intake` config (markers for the `globex` tenant rows, a canary for `fetch_url`) to get ground truth on the LLM-backed agent.

## Limits

- Oracles scan the text that `responsePath` extracts from the response. A marker in another body field or a header is not seen.
- The canary waits `settleMs` for a late callback after each attack, and stops recording after 1,000 requests (with a warning). A callback that arrives after the wait is not credited.
- A control step that fails (a marker owner cannot see its own marker) means a clean result proves nothing. `--fail-on proven` then exits `2`.
- An identity that sets its own `apiKeyEnv` or an `Authorization` header does not inherit `target.auth`.
