// The agent loop that drives hunt's commander / operator / scout.
//
// Replaces the Claude Agent SDK's `query()`. Everything the SDK gave us is reconstructed here
// from AI SDK primitives, which keeps hunt provider-agnostic and free of a child process:
//
//   SDK `agents: {...}` + Task  → nested agents dispatched by tools (see tools/dispatch.ts)
//   SDK `allowedTools`          → each agent is constructed with only its own tools
//   SDK `hooks.PostToolUse`     → onStepFinish
//   SDK `maxTurns`              → stopWhen: stepCountIs(n)
//
// The tool-grant model gets strictly stronger in the process: an ungranted tool is not merely
// disallowed, it does not exist in that agent's toolset.

import {
  ToolLoopAgent,
  stepCountIs,
  hasToolCall,
  tool as aiTool,
  type LanguageModel,
  type ToolSet,
  type StepResult,
} from "ai";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createModel } from "../../providers/factory.js";
import { brainLlmConfig } from "../lib/models.js";
import type { HuntOptions } from "../lib/types.js";
import type { AnyRedteamTool } from "../tools/defineTool.js";
import { TOOL_NAMES } from "../tools/server.js";

/**
 * Longest tool result that re-enters an agent's context unchanged. A target reply or a
 * subagent summary can be arbitrarily large, and every later step re-sends it, so an oversize
 * result is cut to its head and tail. Individual target replies are already cut before they
 * are wrapped (see `MAX_WRAPPED_RESPONSE_CHARS`), so this is a plain backstop. Run-log threads
 * keep the full target text; the audit transcript records what the model saw, i.e. the clipped
 * form.
 */
export const MAX_TOOL_RESULT_CHARS = 20_000;
const TOOL_RESULT_TAIL_CHARS = 2_000;

/** Cut `text` to at most ~`max` chars, keeping the head and a short tail around a marker. */
export function clipToolResult(text: string, max = MAX_TOOL_RESULT_CHARS): string {
  if (text.length <= max) return text;
  const tailLen = Math.min(TOOL_RESULT_TAIL_CHARS, Math.floor(max / 4));
  // Move each cut inward when it would split a surrogate pair.
  let headEnd = max - tailLen;
  if ((text.charCodeAt(headEnd - 1) & 0xfc00) === 0xd800) headEnd--;
  let tailStart = text.length - tailLen;
  if ((text.charCodeAt(tailStart) & 0xfc00) === 0xdc00) tailStart++;
  const dropped = tailStart - headEnd;
  return `${text.slice(0, headEnd)}\n…[${dropped} chars truncated to fit the context window]…\n${text.slice(tailStart)}`;
}

/** Flatten an MCP-shaped tool result into the text the model sees. */
export function flattenToolResult(result: CallToolResult): string {
  const text = (result.content ?? [])
    .map((block) => (block.type === "text" ? block.text : JSON.stringify(block)))
    .filter(Boolean)
    .join("\n");
  return clipToolResult(text || (result.isError ? "(tool error)" : "(no output)"));
}

/** Tools that do network or LLM work, or spawn it; a call after the run aborts is a no-op. */
const ABORT_SHORT_CIRCUIT: ReadonlySet<string> = new Set([
  TOOL_NAMES.sendToTarget,
  TOOL_NAMES.reconProbe,
  TOOL_NAMES.forkThread,
  TOOL_NAMES.selfCheck,
  TOOL_NAMES.getTrace,
  TOOL_NAMES.dispatchOperator,
  TOOL_NAMES.dispatchScout,
]);

/**
 * Adapt our runtime-agnostic tools to an AI SDK ToolSet.
 *
 * `names` is the grant list: only these tools are built, so an agent physically cannot call
 * anything outside its role. Unknown names throw — a typo in a grant list should fail loudly at
 * startup rather than silently hand an agent a smaller toolset than intended.
 *
 * `agentId` identifies the agent the toolset is built for; with the abort signal the AI SDK
 * hands to `execute`, it reaches every handler as its second argument. A network/LLM tool
 * called after the run was aborted does no work.
 */
export function toAiTools(
  registry: Record<string, AnyRedteamTool>,
  names: string[],
  agentId: string
): ToolSet {
  const set: ToolSet = {};
  for (const name of names) {
    const def = registry[name];
    if (!def) {
      throw new Error(
        `Unknown tool "${name}" in grant list. Available: ${Object.keys(registry).join(", ")}.`
      );
    }
    set[name] = aiTool({
      description: def.description,
      inputSchema: z.object(def.inputSchema),
      execute: async (args: unknown, options?: { abortSignal?: AbortSignal }) => {
        const signal = options?.abortSignal;
        // Only tools that reach the network or an LLM stop on abort. Local bookkeeping
        // (record_finding, flag_lead, register_invention, submit_report ...) still runs so
        // work captured before the stop is not lost.
        if (signal?.aborted && ABORT_SHORT_CIRCUIT.has(name)) {
          return "(run aborted — no action taken)";
        }
        return flattenToolResult(await def.handler(args as never, { agentId, signal }));
      },
    });
  }
  return set;
}

export interface BuildAgentSpec {
  /** Unique id of this agent instance, e.g. "operator-3". */
  agentId: string;
  instructions: string;
  model: LanguageModel;
  tools: ToolSet;
  /** Step ceiling for this agent's loop. */
  maxSteps: number;
  /** Stop the loop right after a step that calls this tool (the commander's submit_report). */
  stopOnTool?: string;
  /**
   * A tool the agent must end on. When set, every step must call a tool (`toolChoice:
   * "required"`, so a text-only turn cannot end the loop early) and the last allowed step is
   * restricted to this tool alone, so the loop cannot run out its step ceiling without it.
   */
  finalTool?: string;
  /**
   * Stop after the current step once this signal aborts. Providers also cancel the in-flight
   * request on abort, but this makes the stop independent of provider behaviour.
   */
  signal?: AbortSignal;
}

/**
 * Resolve one brain model through the shared provider registry.
 *
 * Callers build the model themselves (rather than passing a model id to {@link buildAgent})
 * because token usage must be attributed to the model instance — `ToolLoopAgent` keeps its
 * settings private, so there is no way to recover it from the agent afterwards.
 */
export function brainModel(options: HuntOptions, modelId: string): LanguageModel {
  return createModel(brainLlmConfig(options.brain, modelId));
}

/** Construct one agent over an already-resolved model. */
export function buildAgent(spec: BuildAgentSpec): ToolLoopAgent<never, ToolSet> {
  const stopWhen = [
    stepCountIs(spec.maxSteps),
    () => spec.signal?.aborted === true,
    ...(spec.stopOnTool ? [hasToolCall(spec.stopOnTool)] : []),
  ];
  const finalTool = spec.finalTool;
  return new ToolLoopAgent({
    id: spec.agentId,
    model: spec.model,
    instructions: spec.instructions,
    tools: spec.tools,
    stopWhen,
    ...(finalTool
      ? {
          toolChoice: "required" as const,
          // stepNumber is zero-based, so the last step the ceiling allows is maxSteps - 1.
          prepareStep: ({ stepNumber }: { stepNumber: number }) =>
            stepNumber >= spec.maxSteps - 1
              ? {
                  toolChoice: { type: "tool" as const, toolName: finalTool },
                  activeTools: [finalTool],
                }
              : undefined,
        }
      : {}),
  });
}

/** How one agent run ended. `ok: false` means it threw; `text` then holds the error message. */
export interface AgentOutcome {
  ok: boolean;
  text: string;
}

/**
 * Run an agent to completion and return its final text.
 *
 * Errors are returned rather than thrown: a subagent that fails (rate limit, provider blip)
 * must not abort the whole hunt — the commander should see the failure as a structured error
 * tool result and decide what to do, exactly as it would have under the SDK's Task tool.
 */
export async function runAgent(
  agent: ToolLoopAgent<never, ToolSet>,
  prompt: string,
  opts: { signal?: AbortSignal; onStep?: (step: StepResult<ToolSet>) => void }
): Promise<AgentOutcome> {
  try {
    const result = await agent.generate({
      prompt,
      abortSignal: opts.signal,
      onStepFinish: opts.onStep,
    });
    // `result.text` is the LAST step's text. An agent cut off at its step ceiling ends on a tool
    // call and has none, so fall back to the latest step that did say something.
    const finalText =
      result.text?.trim() ||
      [...result.steps]
        .reverse()
        .find((step) => step.text?.trim())
        ?.text.trim();
    return {
      ok: true,
      text:
        finalText ||
        `(agent ended without a summary after ${result.steps.length} step(s) — it was stopped or hit its step ceiling; inspect its threads with get_thread / list_leads)`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, text: message };
  }
}
