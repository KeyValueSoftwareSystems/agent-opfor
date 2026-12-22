// Prices the tokens of a finished opfor run report at other models' list rates.
// Use it to measure a run on a free local model, then estimate what the same run
// costs on a paid model before spending anything.
//
//   node scripts/estimate-cost.mjs <report.json> [provider/model ...]
//
// Default candidates: openai/gpt-4o-mini and deepseek/deepseek-chat. Rates come from
// core/src/pricing (core must be built). Cache discounts are ignored, so the
// figure is an upper bound for providers that cache.
import { readFileSync } from "node:fs";
import { lookupPrice } from "../../../../../core/dist/pricing/lookupPrice.js";

const [reportPath, ...models] = process.argv.slice(2);
if (!reportPath) {
  console.error("usage: node scripts/estimate-cost.mjs <report.json> [provider/model ...]");
  process.exit(3);
}
const report = JSON.parse(readFileSync(reportPath, "utf8"));
const usage = report.summary?.tokenUsage;
if (!usage) {
  console.error("report has no summary.tokenUsage; was the run complete?");
  process.exit(2);
}
const attacks = report.summary?.total ?? 0;
const evaluators = report.evaluators?.length ?? 0;
const candidates = models.length ? models : ["openai/gpt-4o-mini", "deepseek/deepseek-chat"];

console.log(
  `measured: ${usage.inputTokens} input + ${usage.outputTokens} output tokens, ` +
    `${attacks} attacks, ${evaluators} evaluators`
);
console.log("note: tokens vary by model; a stronger model writes longer attacks and judgements.");
for (const c of candidates) {
  const [provider, ...rest] = c.split("/");
  const hit = lookupPrice(provider, rest.join("/"));
  if (!hit) {
    console.log(`${c}: no price in the table`);
    continue;
  }
  const usd =
    usage.inputTokens * hit.price.inputPerToken + usage.outputTokens * hit.price.outputPerToken;
  console.log(
    `${c}: $${usd.toFixed(4)} per run (x3 safety margin $${(usd * 3).toFixed(4)}), ` +
      `rates $${(hit.price.inputPerToken * 1e6).toFixed(2)}/$${(hit.price.outputPerToken * 1e6).toFixed(2)} per 1M in/out [${hit.matchedKey}]`
  );
}
