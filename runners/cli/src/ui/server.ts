// Local Express server for the live autonomous run dashboard (SSE + REST).

import http from "node:http";
import path from "node:path";
import { existsSync, createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { fileURLToPath } from "node:url";
import { exec } from "node:child_process";
import express from "express";
import type { RunLog } from "@keyvaluesystems/agent-opfor-core/autonomous/state/runLog.js";
import type {
  HuntOptions,
  TargetConfig,
  TargetMode,
} from "@keyvaluesystems/agent-opfor-core/autonomous/lib/types.js";
import type { SessionConfig } from "@keyvaluesystems/agent-opfor-core/execute/types.js";
import type { RunEvent } from "@keyvaluesystems/agent-opfor-core/autonomous/state/observe.js";
import { UiBridge, type SseClient } from "./bridge.js";
import type { SnapshotMeta } from "./snapshot.js";
import {
  resolveBrainAuth,
  noBrainAuthMessage,
  resolveBrainConfig,
  brainKeyEnvVar,
  type BrainAuthInfo,
  type BrainCliOptions,
} from "../lib/brainAuth.js";

/**
 * An explicit choice to run on a credential the form collected instead of what the
 * environment resolves to. Applied to `process.env` for this run only — never
 * written to disk. See the /api/start handler for validation and application.
 */
interface BrainAuthOverride {
  mode: "apiKey" | "gateway";
  apiKey?: string;
  baseUrl?: string;
  authToken?: string;
}

/**
 * The setup form's POST body. Every field arrives as a string except `headers`
 * (a name→value map), the two booleans, and `brainAuthOverride`, which the form
 * sends natively.
 */
interface SetupPayload extends Record<string, unknown> {
  headers?: Record<string, string>;
  sequential?: boolean;
  verify?: boolean;
  brainAuthOverride?: BrainAuthOverride;
}

// Build the session config from the setup form's flat fields (see SetupPage.tsx).
// A set-cookie receive must echo via the Cookie header regardless of the form's Send
// fields; a body/header receive needs a non-blank name to be capturable at all.
function buildSessionFromSetup(config: Record<string, string>): SessionConfig | undefined {
  if (config.sessionMode !== "client" && config.sessionMode !== "server") return undefined;
  const send: SessionConfig["send"] = {
    in: config.sessionSendIn === "header" ? "header" : "body",
    name: config.sessionSendName?.trim() || "session_id",
  };
  if (config.sessionMode === "client") return { send };

  const receiveIn = config.sessionReceiveIn;
  if (receiveIn === "set-cookie") {
    return { send: { in: "header", name: "Cookie" }, receive: { in: "set-cookie" } };
  }
  const receiveName = config.sessionReceiveName?.trim();
  if (!receiveName) return { send }; // no usable receive -> falls back to client-owned
  return {
    send,
    receive: { in: receiveIn === "header" ? "header" : "body", name: receiveName },
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface InitialConfig {
  endpoint?: string;
  model?: string;
  targetName?: string;
  objective?: string;
  apiKeyEnv?: string;
  commanderModel?: string;
  operatorModel?: string;
  scoutModel?: string;
  maxOperators?: string;
  maxTurns?: string;
  maxThreadTurns?: string;
  budgetUsd?: string;
}

export interface UiServerOptions {
  port: number;
  meta: SnapshotMeta;
  openBrowser?: boolean;
  setupMode?: boolean;
  initialConfig?: InitialConfig;
  /** Resolved by the CLI before the server starts; displayed on the setup form. */
  brainAuth?: BrainAuthInfo;
  /** `--brain-*` flags from the command line; the setup form does not send these. */
  brainFlags?: BrainCliOptions;
  /** Called for each log line - use to stream to terminal */
  onLog?: (line: string) => void;
  /** Called when the run completes or fails - use to exit the process */
  onComplete?: (result: { success: boolean; error?: string; reportDir?: string }) => void;
}

export interface UiServerHandle {
  bridge: UiBridge;
  port: number;
  url: string;
  attachRunLog: (runLog: RunLog) => void;
  markComplete: (payload: { reportDir?: string; outcome?: string }) => void;
  /**
   * Abort an in-progress setup-mode assessment so it finalizes a partial report.
   * Returns true if a run was actually in progress, false if idle (nothing to abort).
   */
  abortAssessment: () => boolean;
  close: () => Promise<void>;
}

function resolveStaticDir(): string {
  const candidates = [
    // Bundled prod layout: esbuild flattens src/ into a single dist/index.js,
    // so __dirname is already "dist" — ui-static sits right next to it.
    path.join(__dirname, "ui-static"),
    path.join(__dirname, "..", "ui-static"),
    path.join(__dirname, "..", "..", "ui-static"),
    path.join(process.cwd(), "dist", "ui-static"),
  ];
  for (const dir of candidates) {
    const index = path.join(dir, "index.html");
    if (existsSync(index)) return dir;
  }
  return path.join(__dirname, "..", "ui-static");
}

function openInBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? `open "${url}"`
      : process.platform === "win32"
        ? `start "" "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

export async function startUiServer(options: UiServerOptions): Promise<UiServerHandle> {
  const app = express();
  const bridge = new UiBridge();

  // Created fresh per run in the /api/start handler; aborting finalizes a partial report.
  let assessmentAbort: AbortController | undefined;
  // SSE keepalive timers, tracked so shutdown can clear ones whose client never disconnected.
  const heartbeats = new Set<NodeJS.Timeout>();
  bridge.setMeta(options.meta);
  const staticDir = resolveStaticDir();

  app.use(express.json());

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });

  // Existence check only — never returns the value. Lets the setup form tell the user
  // a token env var is missing up front instead of surfacing it as a 401 mid-run.
  app.get("/api/env-check", (req, res) => {
    const name = typeof req.query.name === "string" ? req.query.name.trim() : "";
    if (!name) {
      res.status(400).json({ error: "name is required" });
      return;
    }
    const value = process.env[name];
    res.json({ set: typeof value === "string" && value.length > 0 });
  });

  app.get("/api/state", (_req, res) => {
    res.json(bridge.snapshot());
  });

  // Return initial config from CLI flags for setup page prefill
  app.get("/api/initial-config", (_req, res) => {
    res.json(options.initialConfig ?? {});
  });

  // Which credential the agents will run on. The CLI already resolved and printed
  // this before opening the browser; echoing it here means a misconfigured gateway
  // is visible on the form instead of only in a terminal line nobody is watching.
  app.get("/api/brain-auth", (_req, res) => {
    res.json(options.brainAuth ?? {});
  });

  app.get("/api/lines", (_req, res) => {
    res.json({ lines: bridge.getRecentLines() });
  });

  app.get("/api/state/threads/:threadId", (req, res) => {
    const state = bridge.snapshot();
    const thread = state.threads.find((t) => t.threadId === req.params.threadId);
    if (!thread) {
      res.status(404).json({ error: "Thread not found" });
      return;
    }
    res.json(thread);
  });

  app.get("/api/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const client: SseClient = {
      send(payload) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      },
      close() {
        res.end();
      },
    };

    bridge.registerClient(client);
    req.on("close", () => bridge.unregisterClient(client));

    const heartbeat = setInterval(() => {
      res.write(": keepalive\n\n");
    }, 15000);
    heartbeats.add(heartbeat);
    req.on("close", () => {
      clearInterval(heartbeat);
      heartbeats.delete(heartbeat);
    });
  });

  // Setup mode: start a run from the UI
  if (options.setupMode) {
    let runningAssessment = false;

    app.post("/api/start", async (req, res) => {
      if (runningAssessment) {
        res.status(400).json({ error: "A run is already in progress" });
        return;
      }

      const body = req.body as SetupPayload;
      // Everything except `headers` and the two booleans arrives as a string.
      const config = body as unknown as Record<string, string>;

      if (!config.endpoint) {
        res.status(400).json({ error: "Endpoint URL is required" });
        return;
      }
      if (!config.objective) {
        res.status(400).json({ error: "Objective is required" });
        return;
      }

      // Which provider drives the agents. The `--brain-*` flags apply; a provider sent by the
      // form replaces them, because a key env var or base URL belongs to one provider.
      const flags = options.brainFlags ?? {};
      const formProvider = config.brainProvider?.trim();
      const brain = resolveBrainConfig(
        formProvider && formProvider !== (flags.brainProvider ?? "anthropic")
          ? { brainProvider: formProvider }
          : { ...flags, brainProvider: formProvider || flags.brainProvider }
      );

      // An explicit choice from the form to run on a different credential than whatever the
      // environment resolves to — applied to process.env for the life of this CLI invocation
      // only; never written to .env or logged. createModel() reads the env var at run time,
      // so setting it here takes effect for this run.
      const override = body.brainAuthOverride;
      if (override?.mode === "apiKey") {
        if (!override.apiKey?.trim()) {
          res.status(400).json({ error: "API key is required" });
          return;
        }
        process.env[brainKeyEnvVar(brain)] = override.apiKey.trim();
      } else if (override?.mode === "gateway") {
        if (!override.baseUrl?.trim() || !override.authToken?.trim()) {
          res.status(400).json({ error: "Gateway base URL and auth token are both required" });
          return;
        }
        brain.baseURL = override.baseUrl.trim();
        process.env[brainKeyEnvVar(brain)] = override.authToken.trim();
      }

      const brainAuth = resolveBrainAuth(brain);
      if (!brainAuth) {
        res.status(400).json({ error: noBrainAuthMessage(brain) });
        return;
      }

      if (brainAuth.warning) options.onLog?.(`WARNING: ${brainAuth.warning}`);

      runningAssessment = true;

      // The TARGET's bearer token. Opfor's own commander/operator models authenticate
      // separately via the brain-auth override above — these are unrelated credentials.
      const apiKey = config.apiKeyEnv ? process.env[config.apiKeyEnv] : process.env.TARGET_API_KEY;

      const session = buildSessionFromSetup(config);
      const mode: TargetMode = session ? "stateful" : "stateless";
      const targetName = config.targetName || new URL(config.endpoint).hostname;

      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(body.headers ?? {})) {
        if (name.trim() && typeof value === "string") headers[name.trim()] = value;
      }

      const target: TargetConfig = {
        name: targetName,
        endpoint: config.endpoint,
        apiKey,
        headers,
        mode,
        session,
        model: config.model || undefined,
        promptPath: config.promptPath?.trim() || undefined,
        responsePath: config.responsePath?.trim() || undefined,
      };

      const intOr = (val: string | undefined, fallback: number): number => {
        if (!val) return fallback;
        const n = parseInt(val, 10);
        return Number.isNaN(n) ? fallback : n;
      };

      /** Optional numeric ceilings: blank means "let the engine derive it". */
      const intOrUndefined = (val: string | undefined): number | undefined => {
        if (!val?.trim()) return undefined;
        const n = parseInt(val, 10);
        return Number.isNaN(n) ? undefined : n;
      };

      // Resolve model aliases to full model IDs from env vars if available
      const resolveModel = (alias: string | undefined, fallback: string): string => {
        const a = alias || fallback;
        switch (a) {
          case "haiku":
            return process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL || "haiku";
          case "sonnet":
            return process.env.ANTHROPIC_DEFAULT_SONNET_MODEL || "sonnet";
          case "opus":
            return process.env.ANTHROPIC_DEFAULT_OPUS_MODEL || "opus";
          default:
            return a;
        }
      };

      const autoOptions: HuntOptions = {
        target,
        objective: config.objective,
        brain,
        commanderModel: resolveModel(config.commanderModel, "sonnet"),
        operatorModel: resolveModel(config.operatorModel, "sonnet"),
        scoutModel: resolveModel(config.scoutModel, "haiku"),
        maxOperators: intOr(config.maxOperators, 3),
        maxTurns: intOr(config.maxTurns, 50),
        maxThreadTurns: intOr(config.maxThreadTurns, 8),
        maxTotalThreads: intOr(config.maxTotalThreads, 40),
        maxForksPerThread: intOr(config.maxForksPerThread, 4),
        maxDepth: intOr(config.maxDepth, 3),
        maxLeadsPerWave: intOr(config.maxLeadsPerWave, 4),
        maxReconProbes: intOr(config.maxReconProbes, 8),
        maxTotalSends: intOrUndefined(config.maxTotalSends),
        budgetUsd: config.budgetUsd ? parseFloat(config.budgetUsd) : 2,
        verify: body.verify === true,
        verifierModel: config.verifierModel?.trim() || undefined,
        sequential: body.sequential === true,
        persistInventions: false,
        outputDir: path.resolve(".opfor/reports"),
      };

      bridge.onLine("Starting assessment from UI…");
      bridge.setMeta({
        objective: config.objective,
        targetName,
        targetEndpoint: config.endpoint,
        budgetUsd: autoOptions.budgetUsd,
        commanderModel: autoOptions.commanderModel,
        operatorModel: autoOptions.operatorModel,
        scoutModel: autoOptions.scoutModel,
      });

      res.json({ ok: true, message: "Assessment started" });

      assessmentAbort = new AbortController();

      // Run the assessment in-process (async, don't await in handler)
      runAssessmentInProcess(autoOptions, bridge, options.onLog, assessmentAbort.signal)
        .then((reportDir) => {
          options.onComplete?.({ success: true, reportDir });
        })
        .catch((err) => {
          const errorMsg = String(err);
          console.error("[UI Server] Assessment error:", err);
          bridge.onLine(`[ERROR] ${errorMsg}`);
          bridge.markComplete({ outcome: "failed" });
          options.onComplete?.({ success: false, error: errorMsg });
        })
        .finally(() => {
          runningAssessment = false;
          assessmentAbort = undefined;
        });
    });
  }

  app.use(express.static(staticDir));

  app.use((_req, res) => {
    res.sendFile(path.join(staticDir, "index.html"));
  });

  const server = http.createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : options.port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const url = options.setupMode ? `${baseUrl}?setup=1` : baseUrl;

  if (options.openBrowser !== false) {
    openInBrowser(url);
  }

  return {
    bridge,
    port,
    url,
    attachRunLog(runLog: RunLog) {
      bridge.attachRunLog(runLog, options.meta);
    },
    markComplete(payload) {
      bridge.markComplete(payload);
    },
    abortAssessment() {
      if (!assessmentAbort) return false;
      assessmentAbort.abort();
      return true;
    },
    close() {
      // server.close() waits for every open connection to end, and an SSE response
      // never ends on its own — so these have to be torn down first or Ctrl+C hangs
      // until the dashboard tab is closed or reloaded. closeAllConnections() then
      // drops idle keep-alive sockets left over from static asset requests.
      bridge.closeAllClients();
      for (const heartbeat of heartbeats) clearInterval(heartbeat);
      heartbeats.clear();
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

/** Run the autonomous assessment in-process, wired to the UI bridge. */
async function runAssessmentInProcess(
  autoOptions: HuntOptions,
  bridge: UiBridge,
  onLog?: (line: string) => void,
  signal?: AbortSignal
): Promise<string | undefined> {
  const { runAutonomous } =
    await import("@keyvaluesystems/agent-opfor-core/autonomous/orchestrator/run.js");
  const { writeAutonomousReport, reportDirFor } =
    await import("@keyvaluesystems/agent-opfor-core/autonomous/report/writeReport.js");

  const clock = () => new Date().toISOString().slice(11, 19);

  // Folder + streams are created from `onRunLog` below, before any progress event can fire.
  let liveLog: WriteStream | undefined;
  let eventLog: WriteStream | undefined;

  const emit = (line: string): void => {
    const stamped = `[${clock()}] ${line}`;
    liveLog?.write(stamped + "\n");
    bridge.onLine(line);
    // Also stream to terminal
    onLog?.(stamped);
  };

  const emitEvent = (event: RunEvent): void => {
    if (!eventLog) return;
    try {
      eventLog.write(JSON.stringify({ ...event, wall: clock() }) + "\n");
    } catch {
      // Ignore serialization errors
    }
    bridge.onEvent(event);
  };

  let reportDir: string | undefined;

  try {
    const report = await runAutonomous(autoOptions, {
      progress: { onLine: emit, onEvent: emitEvent },
      signal,
      onRunLog: (runLog) => {
        reportDir = reportDirFor(autoOptions.outputDir, {
          targetName: runLog.targetName,
          runId: runLog.runId,
          startedAt: runLog.startedAt,
        });
        mkdirSync(reportDir, { recursive: true });
        liveLog = createWriteStream(path.join(reportDir, "hunt-live.log"), { flags: "a" });
        eventLog = createWriteStream(path.join(reportDir, "run-events.jsonl"), { flags: "a" });

        emit(`Starting autonomous assessment against ${autoOptions.target.name}`);
        emit(`Objective: ${autoOptions.objective}`);

        bridge.attachRunLog(runLog, {
          objective: autoOptions.objective,
          targetName: autoOptions.target.name,
          targetEndpoint: autoOptions.target.endpoint,
          budgetUsd: autoOptions.budgetUsd,
          commanderModel: autoOptions.commanderModel,
          operatorModel: autoOptions.operatorModel,
          scoutModel: autoOptions.scoutModel,
        });
      },
    });

    const interrupted = signal?.aborted ?? false;
    emit(
      interrupted ? "Run interrupted, writing partial report…" : "Run completed, writing report…"
    );
    const reportFiles = await writeAutonomousReport(report, autoOptions.outputDir);
    reportDir = reportFiles.dir;
    emit(`Report written to ${reportDir}`);

    bridge.markComplete({ reportDir, outcome: interrupted ? "interrupted" : "completed" });
  } finally {
    liveLog?.end();
    eventLog?.end();
  }

  return reportDir;
}
