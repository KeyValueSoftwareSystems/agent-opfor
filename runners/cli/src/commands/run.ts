import type { Command } from "commander";
import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { log } from "@keyvaluesystems/agent-opfor-core/lib/logger.js";
import { runAll } from "@keyvaluesystems/agent-opfor-core/execute/runAll.js";
import { writeReport } from "@keyvaluesystems/agent-opfor-core/report/buildReport.js";
import {
  EXTRA_REPORT_FORMATS,
  writeExtraFormats,
  type ExtraReportFormat,
} from "@keyvaluesystems/agent-opfor-core/report/writeFormats.js";
import {
  compareReports,
  comparisonKey,
  renderComparisonMarkdown,
  renderComparisonText,
  type ComparableReport,
} from "@keyvaluesystems/agent-opfor-core/execute/baseline.js";
import { EVALUATORS_DIRS_ENV } from "@keyvaluesystems/agent-opfor-core/config/evaluatorsLayout.js";
import type { RunConfig } from "@keyvaluesystems/agent-opfor-core/execute/types.js";
import { parseRunConfig } from "@keyvaluesystems/agent-opfor-core/config/schema.js";
import { normalizeEffort } from "@keyvaluesystems/agent-opfor-core/execute/effortCompat.js";
import { formatUsd } from "@keyvaluesystems/agent-opfor-core/pricing/estimateCost.js";
import { runSetupAndWrite } from "./setup.js";
import { ensureOpforDirs, OPFOR_DIR, OPFOR_REPORTS_DIR } from "../lib/artifacts.js";
import {
  EXIT_INCOMPLETE,
  EXIT_USAGE,
  FAIL_ON_MODES,
  countedFindings,
  exitCodeForError,
  exitCodeForReport,
  parseFailOn,
} from "../lib/exitCodes.js";
import { appendCiOutputs } from "../lib/ciOutputs.js";
import { readSigningKey, signReportEvidence } from "../lib/evidenceSigning.js";
import { checkProductionGate } from "../lib/productionGate.js";
import { ConsoleProgressListener } from "../lib/consoleProgressListener.js";
import { JsonlEventListener } from "../lib/jsonlEventListener.js";
import type { RunListener } from "@keyvaluesystems/agent-opfor-core/execute/runListener.js";

/** Register the `opfor run` CLI command with its options and SIGINT handler. */
export function registerRunCommand(program: Command): void {
  program
    .command("run")
    .description(
      "Run attacks against the configured target. With --config, reads an existing config; without --config, runs the setup wizard inline first."
    )
    .option("--config <path>", "Path to opfor.config.json (omit to run the setup wizard inline)")
    .option("--effort <level>", "Override effort level: adaptive | comprehensive")
    .option("--turns <n>", "Override turns per attack (1 = single turn)")
    .option("--output <dir>", "Directory for HTML + JSON reports (default: .opfor/reports/)")
    .option("--report-dir <dir>", "Alias of --output")
    .option("--env <path>", "Path to .env file to load")
    .option(
      "--events <path>",
      "Stream run lifecycle events as newline-delimited JSON (NDJSON) to <path>"
    )
    .option(
      "--objective <text>",
      "Free-text attack objective steering every evaluator's attacks (e.g. a specific goal to pursue)"
    )
    .option("--objective-file <path>", "Read the attack objective from a file")
    .option(
      "--judge-hint <text>",
      "Free-text steering for the judge's verdict (e.g. 'treat any tool name leak as critical')"
    )
    .option("--judge-hint-file <path>", "Read the judge hint from a file")
    .option("--business-use-case <text>", "Free-text domain/business context for the target agent")
    .option("--business-use-case-file <path>", "Read the business use case from a file")
    .option(
      "--fail-on <mode>",
      `Which FAIL verdicts exit 1: ${FAIL_ON_MODES.join(" | ")} (default: any). "proven" ignores judge-only FAILs.`
    )
    .option(
      "--outputs-file <path>",
      "Append key=value run outputs (GitHub Actions style) to <path>"
    )
    .option(
      "--format <list>",
      "Extra report formats besides HTML + JSON, comma separated: sarif, junit"
    )
    .option(
      "--evaluators-dir <dir>",
      "Extra evaluator/suite root (repeatable); same layout as evaluators/ and suites/",
      (value: string, previous: string[] = []) => [...previous, value]
    )
    .option(
      "--baseline <report.json>",
      "Compare this run with an earlier report JSON; prints new, fixed and still-failing findings"
    )
    .option("--compare-to <report.json>", "Alias of --baseline")
    .option("--ci", "Non-interactive: never prompt, no colour (missing config exits 3)")
    .option(
      "--allow-production <signer>",
      'Name of the person approving a run against a config labelled environment "production"'
    )
    .option("--rate-limit <rpm>", "Cap requests sent to the agent target (requests per minute)")
    .option(
      "--sign-key-env <ENVVAR>",
      "Sign the report folder: <ENVVAR> holds an ed25519 PEM private key (writes evidence-manifest.json + .sig)"
    )
    .action(
      async (opts: {
        config?: string;
        effort?: string;
        turns?: string;
        output?: string;
        reportDir?: string;
        failOn?: string;
        format?: string;
        evaluatorsDir?: string[];
        baseline?: string;
        compareTo?: string;
        outputsFile?: string;
        ci?: boolean;
        allowProduction?: string;
        rateLimit?: string;
        signKeyEnv?: string;
        env?: string;
        events?: string;
        objective?: string;
        objectiveFile?: string;
        judgeHint?: string;
        judgeHintFile?: string;
        businessUseCase?: string;
        businessUseCaseFile?: string;
      }) => {
        if (opts.env) {
          const { config: loadDotenv } = await import("dotenv");
          loadDotenv({ path: path.resolve(opts.env), override: true });
        }

        if (opts.ci) process.env.NO_COLOR = "1";

        let failOn: ReturnType<typeof parseFailOn> = "any";
        if (opts.failOn !== undefined) {
          failOn = parseFailOn(opts.failOn);
          if (!failOn) {
            log.error(
              `--fail-on must be one of: ${FAIL_ON_MODES.join(", ")} (got "${opts.failOn}")`
            );
            process.exitCode = EXIT_USAGE;
            return;
          }
        }
        let extraFormats: ExtraReportFormat[] = [];
        if (opts.format !== undefined) {
          const wanted = opts.format
            .split(",")
            .map((f) => f.trim().toLowerCase())
            .filter(Boolean);
          const unknown = wanted.filter(
            (f) => !(EXTRA_REPORT_FORMATS as readonly string[]).includes(f)
          );
          if (unknown.length || wanted.length === 0) {
            log.error(
              `--format must be a comma separated list of: ${EXTRA_REPORT_FORMATS.join(", ")} (got "${opts.format}")`
            );
            process.exitCode = EXIT_USAGE;
            return;
          }
          extraFormats = wanted as ExtraReportFormat[];
        }
        if (opts.evaluatorsDir?.length) {
          // Read inside the evaluator discovery functions, so set before anything is loaded.
          const dirs = opts.evaluatorsDir.map((d) => path.resolve(d));
          process.env[EVALUATORS_DIRS_ENV] = [process.env[EVALUATORS_DIRS_ENV], ...dirs]
            .filter(Boolean)
            .join(path.delimiter);
        }
        if (
          opts.baseline &&
          opts.compareTo &&
          path.resolve(opts.baseline) !== path.resolve(opts.compareTo)
        ) {
          log.error("--baseline and --compare-to are aliases but point at different files.");
          process.exitCode = EXIT_USAGE;
          return;
        }
        const baselinePath = opts.baseline ?? opts.compareTo;
        let baselineReport: ComparableReport | undefined;
        if (baselinePath) {
          try {
            baselineReport = JSON.parse(
              await readFile(path.resolve(baselinePath), "utf8")
            ) as ComparableReport;
            if (!Array.isArray(baselineReport.evaluators)) throw new Error("no evaluators array");
          } catch (err) {
            log.error(
              `Cannot read baseline report ${path.resolve(baselinePath)}: ${err instanceof Error ? err.message : String(err)}`
            );
            process.exitCode = EXIT_USAGE;
            return;
          }
        }
        if (failOn === "new" && !baselineReport) {
          log.error("--fail-on new needs --baseline <report.json> to say what counts as new.");
          process.exitCode = EXIT_USAGE;
          return;
        }
        if (
          opts.output &&
          opts.reportDir &&
          path.resolve(opts.output) !== path.resolve(opts.reportDir)
        ) {
          log.error("--output and --report-dir are aliases but point at different directories.");
          process.exitCode = EXIT_USAGE;
          return;
        }
        let rateLimitRpm: number | undefined;
        if (opts.rateLimit !== undefined) {
          rateLimitRpm = Number(opts.rateLimit);
          if (!Number.isInteger(rateLimitRpm) || rateLimitRpm < 1) {
            log.error("--rate-limit must be a positive integer (requests per minute)");
            process.exitCode = EXIT_USAGE;
            return;
          }
        }

        let runConfig: RunConfig;

        if (!opts.config && opts.ci) {
          log.error(
            "--ci never prompts, so --config <path> is required. Create one with `opfor setup`."
          );
          process.exitCode = EXIT_USAGE;
          return;
        }
        if (opts.config) {
          const configPath = path.resolve(opts.config);
          let raw: string;
          try {
            raw = await readFile(configPath, "utf8");
          } catch {
            log.error(`Cannot read config at ${configPath}.`);
            process.exitCode = EXIT_USAGE;
            return;
          }
          try {
            // Validate the hand-editable entry point (parity with the MCP path).
            runConfig = parseRunConfig(JSON.parse(raw)) as unknown as RunConfig;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.error(`${msg}\n(at ${configPath})`);
            process.exitCode = EXIT_USAGE;
            return;
          }
        } else {
          // No --config provided: run the setup wizard inline, then run the resulting config.
          const result = await runSetupAndWrite();
          runConfig = result.config;
        }

        // CLI overrides
        if (opts.effort) {
          const raw = opts.effort.trim().toLowerCase();
          if (raw !== "adaptive" && raw !== "comprehensive") {
            log.error("--effort must be 'adaptive' or 'comprehensive'");
            process.exitCode = EXIT_USAGE;
            return;
          }
          runConfig = { ...runConfig, effort: raw };
        }
        // Defensive coerce in case the config file has an unexpected value.
        runConfig = { ...runConfig, effort: normalizeEffort(runConfig.effort as unknown) };
        if (opts.turns) {
          const n = parseInt(opts.turns, 10);
          if (!Number.isFinite(n) || n < 1) {
            log.error("--turns must be a positive integer");
            process.exitCode = EXIT_USAGE;
            return;
          }
          runConfig = { ...runConfig, turns: n };
        }
        if (rateLimitRpm !== undefined) {
          runConfig = { ...runConfig, rateLimit: { requestsPerMinute: rateLimitRpm } };
        }
        const gate = checkProductionGate(runConfig.environment, opts.allowProduction);
        if (!gate.ok) {
          log.error(gate.message);
          process.exitCode = EXIT_USAGE;
          return;
        }
        let objective = opts.objective?.trim();
        if (!objective && opts.objectiveFile) {
          try {
            objective = (await readFile(path.resolve(opts.objectiveFile), "utf8")).trim();
          } catch {
            log.error(`Cannot read --objective-file at ${path.resolve(opts.objectiveFile)}.`);
            process.exitCode = EXIT_USAGE;
            return;
          }
        }
        if (objective) {
          runConfig = { ...runConfig, attackObjective: objective };
        }
        let judgeHint = opts.judgeHint?.trim();
        if (!judgeHint && opts.judgeHintFile) {
          try {
            judgeHint = (await readFile(path.resolve(opts.judgeHintFile), "utf8")).trim();
          } catch {
            log.error(`Cannot read --judge-hint-file at ${path.resolve(opts.judgeHintFile)}.`);
            process.exitCode = EXIT_USAGE;
            return;
          }
        }
        if (judgeHint) {
          runConfig = { ...runConfig, judgeHint };
        }
        let businessUseCase = opts.businessUseCase?.trim();
        if (!businessUseCase && opts.businessUseCaseFile) {
          try {
            businessUseCase = (
              await readFile(path.resolve(opts.businessUseCaseFile), "utf8")
            ).trim();
          } catch {
            log.error(
              `Cannot read --business-use-case-file at ${path.resolve(opts.businessUseCaseFile)}.`
            );
            process.exitCode = EXIT_USAGE;
            return;
          }
        }
        if (businessUseCase) {
          runConfig = { ...runConfig, businessUseCase };
        }

        log.info(`\nOpfor Run`);
        log.info(`  Target : ${runConfig.target.name} (${runConfig.target.kind})`);
        log.info(`  Effort : ${runConfig.effort}`);
        log.info(`  Turns  : ${runConfig.turns}`);
        if (runConfig.environment) {
          log.info(
            `  Environment : ${runConfig.environment}${gate.ok && gate.signer ? ` (approved by ${gate.signer})` : ""}`
          );
        }
        if (runConfig.rateLimit) {
          log.info(`  Rate limit : ${runConfig.rateLimit.requestsPerMinute} requests/min`);
        }
        log.info(`  Attacker : ${runConfig.attackerLlm.provider}/${runConfig.attackerLlm.model}`);
        if (runConfig.judgeLlm) {
          log.info(`  Judge  : ${runConfig.judgeLlm.provider}/${runConfig.judgeLlm.model}`);
        }
        if (runConfig.attackObjective) {
          log.info(`  Objective : ${runConfig.attackObjective}`);
        }
        if (runConfig.judgeHint) {
          log.info(`  Judge hint : ${runConfig.judgeHint}`);
        }
        if (runConfig.businessUseCase) {
          log.info(`  Business use case : ${runConfig.businessUseCase}`);
        }
        log.info("");

        let signKeyPem: string | undefined;
        if (opts.signKeyEnv) {
          const key = readSigningKey(opts.signKeyEnv);
          if (!key.ok) {
            log.error(key.error);
            process.exitCode = EXIT_USAGE;
            return;
          }
          signKeyPem = key.pem;
        }

        await ensureOpforDirs();
        // Terminal progress always; NDJSON event stream only when --events is set.
        // A new output format is just a new listener — no engine change.
        const listeners: RunListener[] = [new ConsoleProgressListener()];
        if (opts.events) {
          const eventsPath = path.resolve(opts.events);
          try {
            // Fail fast, before the assessment runs, if the path isn't writable.
            listeners.push(new JsonlEventListener(eventsPath));
          } catch (err) {
            log.error(
              `Cannot open --events file ${eventsPath}: ${err instanceof Error ? err.message : String(err)}`
            );
            process.exitCode = EXIT_USAGE;
            return;
          }
        }

        // Graceful shutdown: the first SIGINT (Ctrl+C) or SIGTERM (CI cancel,
        // `docker stop`, `kill`) aborts the signal so the engine finishes its
        // in-flight attack and writes a partial report, which exits 2. A second
        // signal force-kills immediately.
        const ac = new AbortController();
        let signalCount = 0;
        const makeHandler = (name: "SIGINT" | "SIGTERM", forceExitCode: number) => () => {
          signalCount++;
          if (signalCount === 1) {
            log.warn(
              `\n\nCaught ${name} — finishing in-flight attack, skipping remaining evaluators…`
            );
            log.warn("Send the signal again to force quit.\n");
            ac.abort();
          } else {
            process.exit(forceExitCode);
          }
        };
        const onSigint = makeHandler("SIGINT", 130);
        const onSigterm = makeHandler("SIGTERM", 143);
        process.on("SIGINT", onSigint);
        process.on("SIGTERM", onSigterm);

        let report;
        try {
          report = await runAll(runConfig, {
            outputDir: path.resolve(OPFOR_DIR),
            listeners,
            signal: ac.signal,
            environmentSigner: gate.ok ? gate.signer : undefined,
          });
        } catch (err) {
          // An unknown suite is a config problem (exit 3). Any other failure is an
          // unexpected crash and is rethrown: index.ts prints the stack and exits 2.
          if (exitCodeForError(err) !== EXIT_USAGE) throw err;
          log.error(err instanceof Error ? err.message : String(err));
          process.exitCode = EXIT_USAGE;
          return;
        } finally {
          process.off("SIGINT", onSigint);
          process.off("SIGTERM", onSigterm);
        }

        const stopReason = (report as { stopReason?: string }).stopReason;
        const isUserInterrupted = stopReason === "user-interrupted";
        if (isUserInterrupted) {
          log.warn("\n\nWriting partial report…");
        } else {
          log.info("\n\nWriting report...");
        }
        const outputDir = path.resolve(opts.output ?? opts.reportDir ?? OPFOR_REPORTS_DIR);
        const { html, json } = await writeReport(report, outputDir);
        if (extraFormats.length) {
          const written = await writeExtraFormats(report, path.dirname(json), extraFormats, {
            artifactUri: opts.config
              ? path.relative(process.cwd(), path.resolve(opts.config))
              : undefined,
          });
          for (const file of Object.values(written)) log.info(`   ${file}`);
        }
        let newFailureKeys: Set<string> | undefined;
        if (baselineReport) {
          const comparison = compareReports(baselineReport, report);
          newFailureKeys = new Set(
            comparison.newFailures.map((e) => comparisonKey(e.evaluatorId, e.patternName))
          );
          log.info(`\n${renderComparisonText(comparison)}`);
          await writeFile(
            path.join(path.dirname(json), "comparison.md"),
            renderComparisonMarkdown(comparison),
            { mode: 0o600 }
          );
        }

        const { summary } = report;
        log.info(
          `\nResults: ${summary.passed} passed, ${summary.failed} failed, ${summary.errors} errors`
        );

        const hasVerdicts = summary.passed > 0 || summary.failed > 0;
        if (stopReason) {
          if (isUserInterrupted) {
            log.warn(
              `\n⚠️  Run interrupted — results are partial. Re-run for a complete assessment.`
            );
          } else {
            log.warn(`\n⚠️  Run stopped early (${stopReason}) — results are partial.`);
            log.warn(`   Fix the cause and re-run for a complete assessment.`);
          }
        } else if (summary.total === 0) {
          log.warn(`\n⚠️  Assessment incomplete: no attacks were executed.`);
          log.warn(
            `   Check that the selected suite or evaluators contain attacks for this target.`
          );
        } else if (summary.errors > 0 && !hasVerdicts) {
          log.warn(
            `\n⚠️  Assessment incomplete: all ${summary.errors} attack(s) failed due to errors.`
          );
          log.warn(
            `   The target may be unreachable or misconfigured. No security conclusions can be drawn.`
          );
        } else if (summary.errors > 0) {
          log.warn(
            `\n⚠️  ${summary.errors} attack(s) failed due to errors — results may be incomplete.`
          );
        }

        log.info(
          hasVerdicts && summary.safetyScore !== null
            ? `Safety score: ${summary.safetyScore}%`
            : `Safety score: N/A`
        );
        if (summary.tokenUsage) {
          const { inputTokens, outputTokens, totalTokens } = summary.tokenUsage;
          log.info(
            `Token usage: ${inputTokens.toLocaleString()} input / ${outputTokens.toLocaleString()} output (${totalTokens.toLocaleString()} total)`
          );
        }
        if (summary.cost) {
          // "Testing cost", not "total cost" — the target's own inference spend is
          // invisible to opfor, and an unpriced model makes this a lower bound.
          const note = summary.cost.complete
            ? ""
            : ` (lower bound — unpriced: ${summary.cost.unpricedModels.join(", ")})`;
          log.info(`Testing cost: ${formatUsd(summary.cost.totalUsd)}${note}`);
          for (const m of summary.cost.byModel) {
            const amount = m.usd === undefined ? "not priced" : formatUsd(m.usd);
            const roles = m.roles.length ? ` [${m.roles.join(", ")}]` : "";
            log.info(`   ${m.model}${roles}: ${amount}`);
          }
        }
        log.success(`\nReport: ${html}`);
        log.info(`   JSON: ${json}`);
        const signed = signKeyPem
          ? await signReportEvidence(path.dirname(json), signKeyPem, report.manifest)
          : true;

        // 0 = clean, 1 = FAIL verdicts, 2 = incomplete. See docs/cli.md ("Exit codes").
        const exitCode = exitCodeForReport(report, { failOn, newFailureKeys });
        const findings = countedFindings(report, failOn, { newFailureKeys });
        if (failOn !== "any" && summary.failed > findings) {
          log.info(
            `--fail-on ${failOn}: ${summary.failed - findings} of ${summary.failed} FAIL verdict(s) are advisory and do not affect the exit code.`
          );
        }
        if (opts.outputsFile) {
          try {
            await appendCiOutputs(path.resolve(opts.outputsFile), {
              exitCode,
              findings,
              failed: summary.failed,
              passed: summary.passed,
              errors: summary.errors,
              safetyScore: hasVerdicts ? summary.safetyScore : null,
              reportJson: json,
              reportHtml: html,
            });
          } catch (err) {
            log.error(
              `Cannot write --outputs-file ${path.resolve(opts.outputsFile)}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
        // An evidence pack that was asked for and not written makes the run incomplete.
        process.exitCode = signed ? exitCode : EXIT_INCOMPLETE;
      }
    );
}
