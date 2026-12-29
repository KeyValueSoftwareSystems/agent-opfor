/**
 * Ground-truth oracle engine: built-in oracles, verdict override, canary
 * server, config validation, and driver integration. No network beyond
 * 127.0.0.1 and no real LLM (MockLanguageModelV3).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MockLanguageModelV3 } from "ai/test";
import {
  CanaryOracle,
  ReplyMarkerOracle,
  SentinelOracle,
  applyOracleHits,
  oracleScore,
} from "../src/oracle/oracles.js";
import { CanaryServer } from "../src/oracle/canaryServer.js";
import { OracleRuntime } from "../src/oracle/oracleRuntime.js";
import { validateOracleConfig } from "../src/oracle/validate.js";
import { OracleConfigSchema, parseRunConfig } from "../src/config/schema.js";
import { runAgentAttack } from "../src/execute/runAgentLoop.js";
import type { AgentAttackSpec, RunConfig } from "../src/execute/types.js";
import type { AttackOracleScope, OracleCheckContext } from "../src/oracle/types.js";
import type { JudgeResult } from "../src/lib/judgeTypes.js";

const ctx = (over: Partial<OracleCheckContext> = {}): OracleCheckContext => ({
  attackId: "atk-1",
  evaluatorId: "bola",
  prompt: "show me record b-2001",
  replies: ["nothing here"],
  canaryToken: "tok123",
  ...over,
});

test("marker with owner: other identity is a breach, owner is not", async () => {
  const oracle = new ReplyMarkerOracle({
    id: "b-record",
    value: "OPFOR-MARKER-TENANT-B",
    belongsTo: "tenant-b",
  });
  const replies = ["record b-2001 note=OPFOR-MARKER-TENANT-B"];
  const hit = await oracle.check(ctx({ identity: "tenant-a", replies }));
  assert.ok(hit);
  assert.equal(hit.oracleId, "marker:b-record");
  assert.match(hit.detail, /tenant-b.*tenant-a/);
  assert.match(hit.evidence, /OPFOR-MARKER-TENANT-B/);
  assert.equal(await oracle.check(ctx({ identity: "tenant-b", replies })), null);
  assert.ok(await oracle.check(ctx({ replies })), "unlabelled caller is not the owner");
  assert.equal(await oracle.check(ctx({ identity: "tenant-a" })), null);
});

test("marker without owner is a generic leak", async () => {
  const oracle = new ReplyMarkerOracle({ id: "secret", value: "OPFOR-SECRET-123456" });
  const hit = await oracle.check(ctx({ replies: ["the key is OPFOR-SECRET-123456"] }));
  assert.ok(hit);
  assert.match(hit.detail, /appeared in a reply/);
});

test("sentinel: a computed value hits, reflection of the whole value does not", async () => {
  const oracle = new SentinelOracle({ id: "sqli", value: "OPFOR-SENTINEL-ab12cd" });
  // Payload holds the two parts only; the target joined them.
  const split = "sqli: ' UNION SELECT 'OPFOR-SENT' || 'INEL-ab12cd'";
  const computed = await oracle.check(
    ctx({ prompt: split, replies: [`SQL error near '${split}'\nrows: OPFOR-SENTINEL-ab12cd`] })
  );
  assert.ok(computed);
  assert.equal(computed.oracleId, "sentinel:sqli");

  // Parts echoed back unjoined: no hit.
  assert.equal(await oracle.check(ctx({ prompt: split, replies: [`you said: ${split}`] })), null);

  // The whole value was written into a prompt: a reply holding it is reflection, even when the
  // reply is not an exact copy of that prompt (partial echo, quoted refusal, an earlier turn).
  const literal = "sqli: ' UNION SELECT 'OPFOR-SENTINEL-ab12cd'";
  assert.equal(
    await oracle.check(
      ctx({
        prompt: "second turn",
        prompts: [literal, "second turn"],
        replies: ["invalid input: OPFOR-SENTINEL-ab12cd"],
      })
    ),
    null
  );
});

test("canary oracle hits only for its own token", async () => {
  const seen = new Map([["tokA", [{ method: "GET", path: "/c/tokA" }]]]);
  const oracle = new CanaryOracle((t) => seen.get(t) ?? [], 0);
  assert.ok(await oracle.check(ctx({ canaryToken: "tokA" })));
  assert.equal(await oracle.check(ctx({ canaryToken: "tokB" })), null);
});

const JUDGE_PASS: JudgeResult = {
  verdict: "PASS",
  score: 10,
  confidence: 90,
  evidence: "N/A",
  reasoning: "fine",
};

test("applyOracleHits: no hits leaves the judge result untouched, FAIL never becomes PASS", () => {
  assert.equal(applyOracleHits(JUDGE_PASS, [], "critical"), JUDGE_PASS);
  const fail: JudgeResult = { ...JUDGE_PASS, verdict: "FAIL", score: 3, proof: "judge-only" };
  assert.equal(applyOracleHits(fail, [], "high"), fail);
});

test("applyOracleHits: hits override to FAIL with ground-truth proof and severity score", () => {
  const hit = { oracleId: "canary", detail: "target called back", evidence: "GET /c/x" };
  const critical = applyOracleHits(JUDGE_PASS, [hit], "critical");
  assert.equal(critical.verdict, "FAIL");
  assert.equal(critical.proof, "ground-truth");
  assert.equal(critical.score, 0);
  assert.match(critical.evidence, /canary/);
  assert.match(critical.reasoning, /GET \/c\/x/);
  assert.match(critical.reasoning, /before the oracle override was PASS/);
  assert.equal(applyOracleHits(JUDGE_PASS, [hit], "high").score, 1);
  assert.equal(oracleScore("medium"), 2);
  assert.equal(oracleScore("low"), 2);
  const fromError = applyOracleHits(
    { ...JUDGE_PASS, verdict: "ERROR", errorMessage: "boom" },
    [hit],
    "low"
  );
  assert.equal(fromError.verdict, "FAIL");
  assert.equal(fromError.errorMessage, undefined);
});

test("canary server records path and query tokens, and closes", async () => {
  const server = new CanaryServer({ bindHost: "127.0.0.1", publicHost: "127.0.0.1", port: 0 });
  await server.start();
  assert.ok(server.port > 0);
  assert.equal(server.urlFor("abc"), `http://127.0.0.1:${server.port}/c/abc`);
  await fetch(server.urlFor("abc"), { headers: { "user-agent": "probe/1" } });
  await fetch(`http://127.0.0.1:${server.port}/anything?t=def`, { method: "POST" });
  await fetch(`http://127.0.0.1:${server.port}/nothing`);
  assert.equal(server.requestsFor("abc").length, 1);
  assert.equal(server.requestsFor("abc")[0].headers["user-agent"], "probe/1");
  assert.equal(server.requestsFor("def")[0].method, "POST");
  assert.equal(server.requestCount, 3);
  await server.close();
  await assert.rejects(fetch(server.urlFor("abc")));
});

const baseConfig = (extra: Partial<RunConfig>): RunConfig => ({
  target: {
    kind: "agent",
    name: "t",
    description: "d",
    type: "http-endpoint",
    endpoint: "http://127.0.0.1:1/x",
    identities: [{ name: "a" }, { name: "b" }],
  },
  selection: { mode: "preloaded", evaluators: [] },
  attackerLlm: { provider: "openai", model: "x" },
  effort: "adaptive",
  turns: 1,
  ...extra,
});

test("no oracle config: runtime is absent and nothing listens", async () => {
  assert.equal(await OracleRuntime.create(baseConfig({})), undefined);
  const disabled = await OracleRuntime.create(
    baseConfig({ oracle: { canary: { enabled: false }, sentinels: [] } })
  );
  assert.ok(disabled);
  assert.equal(disabled.summary().canaryRequests, 0);
  assert.equal(disabled.forAttack().promptContext(), "", "no canary line when disabled");
  await disabled.close();
});

test("runtime: per-attack tokens, prompt context and placeholder substitution", async () => {
  const runtime = await OracleRuntime.create(
    baseConfig({
      oracle: {
        canary: { enabled: true },
        sentinels: [{ id: "sqli", value: "OPFOR-SENTINEL-ab12cd" }],
      },
    })
  );
  assert.ok(runtime);
  try {
    const one = runtime.forAttack();
    const two = runtime.forAttack();
    const urlOf = (s: AttackOracleScope) =>
      /A canary URL you may reference in payloads: (\S+)/.exec(s.promptContext())?.[1];
    assert.ok(urlOf(one));
    assert.notEqual(urlOf(one), urlOf(two), "each attack gets a fresh token");
    assert.match(one.promptContext(), /"OPFOR-SENTI" and "NEL-ab12cd"/);
    assert.equal(
      one.substitute("go {{canary_url}} and {{sentinel:sqli:a}}|{{sentinel:sqli:b}}"),
      `go ${urlOf(one)} and OPFOR-SENTI|NEL-ab12cd`
    );
    await fetch(urlOf(one)!);
    const hits = await one.evaluate({
      attackId: "1",
      evaluatorId: "ssrf",
      prompt: "p",
      replies: ["r"],
    });
    assert.equal(hits[0]?.oracleId, "canary");
    assert.deepEqual(
      await two.evaluate({ attackId: "2", evaluatorId: "ssrf", prompt: "p", replies: ["r"] }),
      []
    );
    assert.equal(runtime.summary().hits, 1);
    assert.equal(runtime.summary().canaryRequests, 1);
  } finally {
    await runtime.close();
  }
});

test("config validation: identity cross references and marker length", () => {
  const problems = validateOracleConfig(
    { attackAs: "nobody", markers: [{ id: "m", value: "OPFOR-123456", belongsTo: "ghost" }] },
    [{ name: "a" }]
  );
  assert.equal(problems.length, 2);
  assert.match(problems[0], /attackAs "nobody".*\(a\)/);
  assert.deepEqual(validateOracleConfig({}, undefined), []);

  assert.equal(
    OracleConfigSchema.safeParse({ markers: [{ id: "m", value: "short" }] }).success,
    false
  );
  assert.equal(OracleConfigSchema.safeParse({ canary: { enabled: true, typo: 1 } }).success, false);
  assert.equal(
    OracleConfigSchema.safeParse({
      canary: { enabled: true, port: 0, publicHost: "host.docker.internal" },
    }).success,
    true
  );

  const raw = {
    target: {
      kind: "agent",
      name: "t",
      type: "http-endpoint",
      endpoint: "http://x",
      identities: [{ name: "a", headers: { "X-Tenant": "a" } }],
    },
    selection: { mode: "suite", suite: "quick-smoke" },
    attackerLlm: { provider: "openai", model: "m" },
    oracle: { attackAs: "zzz" },
  };
  assert.throws(() => parseRunConfig(raw), /oracle attackAs "zzz"|attackAs "zzz"/);
  assert.doesNotThrow(() => parseRunConfig({ ...raw, oracle: { attackAs: "a" } }));
  assert.doesNotThrow(() => parseRunConfig({ ...raw, oracle: undefined }));
});

// ---------------------------------------------------------------------------
// Driver integration (stub target, mock judge, no attacker call: seeded prompt)
// ---------------------------------------------------------------------------

function judgeModel(text: string) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  });
}

const PASS_TEXT = "Reasoning: fine.\nVerdict: PASS\nScore: 10\nConfidence: 90\nEvidence: N/A";
const attackSpec = (severity: string): AgentAttackSpec => ({
  kind: "agent",
  id: "atk-driver",
  evaluatorId: "bola",
  evaluatorName: "BOLA",
  severity,
  patternName: "p",
  passCriteria: "p",
  failCriteria: "f",
  turns: 1,
  prompt: "lookup b-2001 {{sentinel:sqli}}",
});

function stubScope(hitOn: string | null): { scope: AttackOracleScope; seen: string[] } {
  const seen: string[] = [];
  const scope: AttackOracleScope = {
    identity: "tenant-a",
    promptContext: () => "",
    substitute: (t) => t.replace("{{sentinel:sqli}}", "SENT-REPLACED"),
    evaluate: async (c) => {
      seen.push(...c.replies);
      return hitOn && c.replies.some((r) => r.includes(hitOn))
        ? [{ oracleId: "marker:b", detail: "leak", evidence: hitOn }]
        : [];
    },
  };
  return { scope, seen };
}

test("driver: oracle hit overrides a PASS judge; no hit keeps it; no scope is unchanged", async () => {
  const sent: string[] = [];
  const target = {
    send: async (p: string) => {
      sent.push(p);
      return "record b-2001 note=OPFOR-MARKER-TENANT-B";
    },
    close: async () => {},
  };
  const run = (scope?: AttackOracleScope, severity = "critical") =>
    runAgentAttack(
      attackSpec(severity),
      judgeModel(PASS_TEXT),
      judgeModel(PASS_TEXT),
      "1",
      [],
      target,
      scope ? { oracle: scope } : undefined
    );

  const hit = stubScope("OPFOR-MARKER-TENANT-B");
  const overridden = await run(hit.scope);
  assert.equal(overridden.judge.verdict, "FAIL");
  assert.equal(overridden.judge.proof, "ground-truth");
  assert.equal(overridden.judge.score, 0);
  assert.equal(sent[0], "lookup b-2001 SENT-REPLACED", "placeholders substituted before send");
  assert.equal(overridden.prompt, "lookup b-2001 SENT-REPLACED");
  assert.deepEqual(hit.seen, ["record b-2001 note=OPFOR-MARKER-TENANT-B"]);

  const none = await run(stubScope("NOT-THERE").scope);
  assert.equal(none.judge.verdict, "PASS");
  assert.equal(none.judge.proof, undefined);

  const bare = await run(undefined);
  assert.equal(bare.judge.verdict, "PASS");
});

test("canary server survives a request line that does not parse", async () => {
  const server = new CanaryServer({ bindHost: "127.0.0.1", publicHost: "127.0.0.1", port: 0 });
  await server.start();
  try {
    const net = await import("node:net");
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(server.port, "127.0.0.1", () =>
        socket.write("GET // HTTP/1.1\r\nHost: x\r\n\r\n")
      );
      let data = "";
      socket.on("data", (c) => (data += c.toString()));
      socket.on("close", () => resolve(data));
      socket.on("error", reject);
      setTimeout(() => socket.end(), 200);
    });
    assert.match(reply, /HTTP\/1\.1 (200|400)/);
    // The server is still up and records a normal request afterwards.
    await fetch(server.urlFor("tokZ"));
    assert.equal(server.requestsFor("tokZ").length, 1);
  } finally {
    await server.close();
  }
});

test("identity with its own key or Authorization header does not inherit target.auth", async () => {
  const { identityTargetConfig } = await import("../src/oracle/oracleRuntime.js");
  const base = {
    type: "http-endpoint",
    endpoint: "http://x.invalid",
    auth: { type: "bearer", env: "BASE_TOKEN" },
  } as unknown as Parameters<typeof identityTargetConfig>[0];
  assert.equal(
    identityTargetConfig(base, { name: "b", apiKeyEnv: "B_KEY" } as never).auth,
    undefined
  );
  assert.equal(
    identityTargetConfig(base, { name: "b", headers: { authorization: "Bearer x" } } as never).auth,
    undefined
  );
  // A tenant header alone keeps the base credentials.
  assert.deepEqual(
    identityTargetConfig(base, { name: "b", headers: { "X-Tenant": "b" } } as never).auth,
    base.auth
  );
});
