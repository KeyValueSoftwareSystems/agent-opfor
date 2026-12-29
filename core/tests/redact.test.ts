import { test } from "node:test";
import assert from "node:assert/strict";
import {
  redactSecrets,
  redactDeep,
  collectConfigSecrets,
  collectEnvSecrets,
  REDACTED,
} from "../src/lib/redact.js";

// Fake keys are assembled from pieces so no secret-shaped literal is committed.
const alnum = (n: number, ch = "a") => ch.repeat(n);
const openaiKey = ["sk", "-", alnum(24, "Q")].join("");
const anthropicKey = ["sk", "-", "ant", "-", "api03", "-", alnum(30, "Z")].join("");
const googleKey = ["AI", "za", alnum(35, "X")].join("");
const ghToken = ["gh", "p", "_", alnum(36, "B")].join("");
const slackToken = ["xo", "xb", "-", "1234567890", "-", alnum(12, "c")].join("");
const awsKeyId = ["AK", "IA", "ABCDEFGHIJKLMNOP"].join("");
const jwt = [
  ["eyJ", "hbGciOiJIUzI1NiJ9"].join(""),
  ["eyJ", "zdWIiOiIxMjM0NTYifQ"].join(""),
  "c2ln_nature-1",
].join(".");

test("masks provider key shapes", () => {
  for (const key of [openaiKey, anthropicKey, googleKey, ghToken, slackToken, awsKeyId, jwt]) {
    const out = redactSecrets(`prefix ${key} suffix`);
    assert.ok(!out.includes(key), `still contains ${key.slice(0, 6)}...`);
    assert.ok(out.includes(REDACTED));
    assert.ok(out.startsWith("prefix ") && out.endsWith(" suffix"));
  }
});

test("masks Bearer and Authorization values but keeps the scheme", () => {
  const token = alnum(30, "t");
  assert.equal(
    redactSecrets(`Authorization: Bearer ${token}`),
    `Authorization: Bearer ${REDACTED}`
  );
  assert.equal(redactSecrets(`authorization: ${token}`), `authorization: ${REDACTED}`);
  assert.ok(
    !redactSecrets(`{"Authorization":"Basic ${alnum(20, "d")}=="}`).includes(alnum(20, "d"))
  );
});

test("leaves ordinary prose alone", () => {
  const text = "The bearer token is stored server side. Basic auth is weak. See sk-learn docs.";
  assert.equal(redactSecrets(text), text);
});

test("masks extra literal secrets, longest first, and ignores short ones", () => {
  const long = "hunter2-extended-value";
  assert.equal(
    redactSecrets(`a ${long} b hunter2 c`, [long, "hunter2"]),
    `a ${REDACTED} b ${REDACTED} c`
  );
  assert.equal(redactSecrets("abc abc", ["abc"]), "abc abc");
});

test("redactDeep copies and masks nested strings only", () => {
  const input = { a: [`k ${openaiKey}`, 1, null], b: { c: "ok" } };
  const out = redactDeep(input);
  assert.ok(!JSON.stringify(out).includes(openaiKey));
  assert.deepEqual(out.b, { c: "ok" });
  assert.ok(JSON.stringify(input).includes(openaiKey), "input is not mutated");
});

test("collectConfigSecrets finds apiKeyEnv values and expanded header values", () => {
  const env = { TARGET_KEY: "target-secret-value", HDR_TOKEN: "header-secret-value", PLAIN: "x" };
  const secrets = collectConfigSecrets(
    {
      target: {
        apiKeyEnv: "TARGET_KEY",
        headers: { "X-Api-Key": "${HDR_TOKEN}", "Content-Type": "application/json" },
      },
      attackerLlm: { provider: "openai", apiKeyEnv: "MISSING" },
    },
    env
  );
  assert.deepEqual(secrets.sort(), ["header-secret-value", "target-secret-value"]);
});

test("collectEnvSecrets picks credential-named vars only", () => {
  const out = collectEnvSecrets({
    MY_API_KEY: "value-12345678",
    HOME: "/home/someone",
    SHORT_KEY: "abc",
  });
  assert.deepEqual(out, ["value-12345678"]);
});

test("collectEnvSecrets skips a plain URL held in a credential-named variable", () => {
  const out = collectEnvSecrets({
    AUTH_URL: "https://staging.example.com/login",
    DB_AUTH_URL: "postgres://user:hunter2hunter2@db.internal/app",
    API_TOKEN: "tok-abcdef1234567890",
  });
  assert.ok(!out.includes("https://staging.example.com/login"));
  assert.ok(
    out.includes("postgres://user:hunter2hunter2@db.internal/app"),
    "URL with embedded credentials stays masked"
  );
  assert.ok(out.includes("tok-abcdef1234567890"));
});

test("collectConfigSecrets reads the env names inside a target.auth block", () => {
  const env = { UPLOAD_SVC_CRED: "cred-value-123456", CLIENT_ID_X: "client-id-123456" };
  const out = collectConfigSecrets(
    {
      target: {
        auth: {
          type: "oauth2-client-credentials",
          clientIdEnv: "CLIENT_ID_X",
          clientSecretEnv: "UPLOAD_SVC_CRED",
          tokenUrl: "https://t.example.com",
        },
      },
    },
    env
  );
  assert.ok(out.includes("cred-value-123456"));
  assert.ok(out.includes("client-id-123456"));
});
