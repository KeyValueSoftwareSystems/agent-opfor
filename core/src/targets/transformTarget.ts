import { applyTransforms } from "../lib/transforms.js";
import type { AgentSendOptions, AgentTarget } from "./agentTarget.js";

/**
 * Decorate a target so every attack text is transformed (in order) just before
 * it is sent. The original text stays with the caller; the transmitted text is
 * reported through `options.onTransmitted` so the transcript can record both.
 * Prior user turns in `history` are transformed too, so a stateless target sees
 * one consistent conversation. With no transforms the target is returned as-is.
 */
export function withTransforms(
  target: AgentTarget,
  transforms: readonly string[] | undefined
): AgentTarget {
  if (!transforms?.length) return target;
  return {
    async send(prompt: string, options?: AgentSendOptions): Promise<string> {
      const transmitted = applyTransforms(transforms, prompt);
      const history = options?.history?.map((m) =>
        m.role === "user" ? { ...m, content: applyTransforms(transforms, m.content) } : m
      );
      const forwarded: AgentSendOptions | undefined =
        options && history ? { ...options, history } : options;
      options?.onTransmitted?.(transmitted);
      return target.send(transmitted, forwarded);
    },
    close: () => target.close(),
  };
}
