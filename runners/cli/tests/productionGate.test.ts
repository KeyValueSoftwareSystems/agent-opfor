import { test } from "node:test";
import assert from "node:assert/strict";
import { checkProductionGate } from "../src/lib/productionGate.js";

test("production is refused without a signer", () => {
  for (const signer of [undefined, "", "   "]) {
    const r = checkProductionGate("production", signer);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.message, /--allow-production/);
  }
});

test("production is allowed with a signer, which is recorded", () => {
  assert.deepEqual(checkProductionGate("production", " Ada Lovelace "), {
    ok: true,
    signer: "Ada Lovelace",
  });
});

test("other labels and an absent label pass without a signer", () => {
  for (const env of [undefined, "test", "staging"] as const) {
    assert.deepEqual(checkProductionGate(env, undefined), { ok: true });
  }
});
