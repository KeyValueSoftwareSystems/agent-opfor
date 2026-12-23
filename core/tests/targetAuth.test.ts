/**
 * Target auth providers (targets/auth.ts): header shapes, OAuth2 client
 * credentials caching and refresh against a local token endpoint, the 401
 * retry, secret hygiene in errors, and the Zod rules.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createAuthProvider, AuthError } from "../src/targets/auth.js";
import { createAgentTarget, TargetStopError } from "../src/targets/agentTarget.js";
import { buildHttpRequest } from "../src/targets/requestBuilder.js";
import { TargetAuthSchema, parseAgentTarget } from "../src/config/schema.js";
import { setEnvProvider } from "../src/lib/env.js";
import type { AgentTargetConfig } from "../src/execute/types.js";

const ENV: Record<string, string> = {
  T_BEARER: "bearer-secret-value",
  T_USER: "alice",
  T_PASS: "p4ss:word",
  T_KEY: "key-secret-value",
  T_CID: "client-id-1",
  T_CSECRET: "client-secret-value",
};
setEnvProvider((name) => ENV[name]);

interface TokenServer {
  url: string;
  hits: Array<{ body: URLSearchParams }>;
  close(): Promise<void>;
  respond: (hit: number) => { status: number; body: unknown };
}

async function startTokenServer(respond: TokenServer["respond"]): Promise<TokenServer> {
  const hits: TokenServer["hits"] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      hits.push({ body: new URLSearchParams(raw) });
      const { status, body } = respond(hits.length);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/token`,
    hits,
    respond,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

const oauth = (tokenUrl: string, extra: object = {}) =>
  ({
    type: "oauth2-client-credentials",
    tokenUrl,
    clientIdEnv: "T_CID",
    clientSecretEnv: "T_CSECRET",
    ...extra,
  }) as const;

test("bearer, basic and header providers", async () => {
  assert.deepEqual(await createAuthProvider({ type: "bearer", env: "T_BEARER" }).getHeaders(), {
    Authorization: "Bearer bearer-secret-value",
  });
  const basic = await createAuthProvider({
    type: "basic",
    usernameEnv: "T_USER",
    passwordEnv: "T_PASS",
  }).getHeaders();
  assert.equal(basic.Authorization, `Basic ${Buffer.from("alice:p4ss:word").toString("base64")}`);
  assert.deepEqual(
    await createAuthProvider({ type: "header", name: "X-Api-Key", env: "T_KEY" }).getHeaders(),
    { "X-Api-Key": "key-secret-value" }
  );
});

test("a missing env var is an AuthError naming the variable, not a value", async () => {
  const provider = createAuthProvider({ type: "bearer", env: "T_NOPE" });
  await assert.rejects(provider.getHeaders(), (err: unknown) => {
    assert.ok(err instanceof AuthError);
    assert.match(err.message, /T_NOPE/);
    return true;
  });
});

test("authHeaders from a provider are merged like apiKey; config headers still win", () => {
  const built = buildHttpRequest({
    prompt: "hi",
    jsonBody: {},
    apiKey: "old",
    authHeaders: { Authorization: "Bearer new" },
    headers: { "X-Extra": "1" },
  });
  assert.equal(built.headers.Authorization, "Bearer new");
  assert.equal(built.headers["X-Extra"], "1");
});

test("oauth2: form-encoded token request, cached until expiry minus 30 s", async () => {
  const server = await startTokenServer((n) => ({
    status: 200,
    body: { access_token: `tok-${n}`, expires_in: 100, token_type: "Bearer" },
  }));
  try {
    let clock = 1_000_000;
    const provider = createAuthProvider(oauth(server.url, { scope: "read", audience: "api://x" }), {
      now: () => clock,
    });
    assert.deepEqual(await provider.getHeaders(), { Authorization: "Bearer tok-1" });
    const form = server.hits[0].body;
    assert.equal(form.get("grant_type"), "client_credentials");
    assert.equal(form.get("client_id"), "client-id-1");
    assert.equal(form.get("client_secret"), "client-secret-value");
    assert.equal(form.get("scope"), "read");
    assert.equal(form.get("audience"), "api://x");

    clock += 69_000; // 100 s lifetime - 30 s skew = valid for 70 s
    assert.deepEqual(await provider.getHeaders(), { Authorization: "Bearer tok-1" });
    assert.equal(server.hits.length, 1);

    clock += 2_000; // past expiry minus skew
    assert.deepEqual(await provider.getHeaders(), { Authorization: "Bearer tok-2" });
    assert.equal(server.hits.length, 2);

    await provider.getHeaders({ forceRefresh: true });
    assert.equal(server.hits.length, 3);
  } finally {
    await server.close();
  }
});

test("oauth2: concurrent callers share one in-flight refresh", async () => {
  const server = await startTokenServer((n) => ({
    status: 200,
    body: { access_token: `tok-${n}`, expires_in: 3600 },
  }));
  try {
    const provider = createAuthProvider(oauth(server.url));
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => provider.getHeaders()));
    assert.equal(server.hits.length, 1);
    for (const r of results) assert.deepEqual(r, { Authorization: "Bearer tok-1" });
  } finally {
    await server.close();
  }
});

test("oauth2: failure message carries the status and error code, never the secrets or the body", async () => {
  const server = await startTokenServer(() => ({
    status: 401,
    body: { error: "invalid_client", error_description: "client-secret-value is wrong" },
  }));
  try {
    const provider = createAuthProvider(oauth(`${server.url}?sig=hidden`));
    await assert.rejects(provider.getHeaders(), (err: unknown) => {
      assert.ok(err instanceof AuthError);
      assert.match(err.message, /HTTP 401/);
      assert.match(err.message, /invalid_client/);
      for (const secret of ["client-secret-value", "client-id-1", "hidden"]) {
        assert.ok(!err.message.includes(secret), `leaked ${secret}`);
      }
      return true;
    });
  } finally {
    await server.close();
  }
});

test("oauth2: injected fetch, unreachable endpoint and missing access_token", async () => {
  const noToken = createAuthProvider(oauth("https://idp.example/token"), {
    fetchImpl: async () => new Response(JSON.stringify({ expires_in: 5 }), { status: 200 }),
  });
  await assert.rejects(noToken.getHeaders(), /no access_token/);
  const down = createAuthProvider(oauth("https://idp.example/token"), {
    fetchImpl: async () => {
      throw new Error("connect ECONNREFUSED");
    },
  });
  await assert.rejects(down.getHeaders(), /ECONNREFUSED/);
});

test("end to end: a 401 triggers one token refresh and one retry", async () => {
  // The first token is rejected by the target; the second is accepted.
  const tokens = await startTokenServer((n) => ({
    status: 200,
    body: { access_token: n === 1 ? "stale" : "fresh", expires_in: 3600 },
  }));
  const seen: string[] = [];
  const target = http.createServer((req, res) => {
    seen.push(String(req.headers.authorization));
    req.resume();
    req.on("end", () => {
      if (req.headers.authorization === "Bearer fresh") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ response: "ok" }));
      } else {
        res.writeHead(401).end("nope");
      }
    });
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  try {
    const config: AgentTargetConfig = {
      kind: "agent",
      name: "t",
      description: "",
      type: "http-endpoint",
      endpoint: `http://127.0.0.1:${(target.address() as AddressInfo).port}/chat`,
      requestFormat: "json",
      stateful: true,
      auth: oauth(tokens.url),
    };
    const reply = await createAgentTarget(config).send("hello");
    assert.equal(reply, "ok");
    assert.deepEqual(seen, ["Bearer stale", "Bearer fresh"]);
    assert.equal(tokens.hits.length, 2);
  } finally {
    await tokens.close();
    await new Promise((r) => target.close(r));
  }
});

test("end to end: a second 401 after the refresh stops the run; missing env stops the run", async () => {
  const tokens = await startTokenServer(() => ({
    status: 200,
    body: { access_token: "never-accepted", expires_in: 3600 },
  }));
  let calls = 0;
  const target = http.createServer((req, res) => {
    calls++;
    req.resume();
    req.on("end", () => res.writeHead(401).end("denied"));
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  try {
    const endpoint = `http://127.0.0.1:${(target.address() as AddressInfo).port}/chat`;
    const base = {
      kind: "agent",
      name: "t",
      description: "",
      type: "http-endpoint",
      endpoint,
      requestFormat: "json",
    } as const;
    await assert.rejects(
      createAgentTarget({ ...base, auth: oauth(tokens.url, { scope: "retry-test" }) }).send("x"),
      TargetStopError
    );
    assert.equal(calls, 2); // original + exactly one retry

    await assert.rejects(
      createAgentTarget({ ...base, auth: { type: "bearer", env: "T_NOPE" } }).send("x"),
      (err: unknown) => err instanceof TargetStopError && /T_NOPE/.test(err.message)
    );
  } finally {
    await tokens.close();
    await new Promise((r) => target.close(r));
  }
});

test("without auth the apiKeyEnv path is untouched", async () => {
  ENV.TARGET_API_KEY = "legacy-key";
  let header: string | undefined;
  const target = http.createServer((req, res) => {
    header = req.headers.authorization;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ response: "fine" }));
    });
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  try {
    const reply = await createAgentTarget({
      kind: "agent",
      name: "t",
      description: "",
      type: "http-endpoint",
      endpoint: `http://127.0.0.1:${(target.address() as AddressInfo).port}/`,
      requestFormat: "json",
    }).send("hi");
    assert.equal(reply, "fine");
    assert.equal(header, "Bearer legacy-key");
  } finally {
    delete ENV.TARGET_API_KEY;
    await new Promise((r) => target.close(r));
  }
});

test("Zod: valid shapes pass; non-http tokenUrl, typos and bad header names are refused", () => {
  assert.equal(TargetAuthSchema.safeParse({ type: "bearer", env: "X" }).success, true);
  assert.equal(
    TargetAuthSchema.safeParse({
      type: "oauth2-client-credentials",
      tokenUrl: "https://idp.example/oauth/token",
      clientIdEnv: "A",
      clientSecretEnv: "B",
      scope: "s",
    }).success,
    true
  );
  for (const tokenUrl of ["file:///etc/passwd", "ftp://x/y", "not a url", "javascript:alert(1)"]) {
    const r = TargetAuthSchema.safeParse(oauth(tokenUrl));
    assert.equal(r.success, false, tokenUrl);
    assert.match(JSON.stringify(r.error?.issues), /http/);
  }
  assert.equal(TargetAuthSchema.safeParse({ type: "bearer", envv: "X" }).success, false);
  assert.equal(
    TargetAuthSchema.safeParse({ type: "header", name: "Bad Name", env: "X" }).success,
    false
  );
  const target = parseAgentTarget({
    kind: "agent",
    name: "t",
    type: "http-endpoint",
    endpoint: "http://x",
    auth: { type: "basic", usernameEnv: "U", passwordEnv: "P" },
  });
  assert.equal((target.auth as { type: string }).type, "basic");
});
