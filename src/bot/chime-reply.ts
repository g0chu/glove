import type { ChatFn } from "../llm/metrics.js";
import type { ChatResult } from "../llm/client.js";
import { isInterruptedError } from "../llm/client.js";
import { isContextOverflowError } from "../llm/context.js";
import { log } from "../log.js";
import { CHIME_TOOL_NAME, chimeTools } from "./chime.js";

/**
 * Transient continuation instruction appended after the partial generation
 * of an interrupted reply attempt (see index.ts): it keeps the retried
 * attempt locked in with reality — the partial was withdrawn and never
 * delivered, the conversation above is the channel's current state, and the
 * reply now generated is posted fresh as a standalone message.
 */
export function interruptionContinuationInstruction(): string {
  return "Your previous reply attempt was interrupted by a new message in this channel and withdrawn: the preceding assistant message is the partial generation you had produced when it stopped — it was never delivered as a final answer, and no reply for this turn has been posted yet. The conversation above reflects the channel's current state, including everything that arrived or changed since. Continue from the partial generation over the updated conversation: the newer messages may change what you were answering, and the reply you now generate is posted as a fresh standalone message, so make it stand on its own (repeat or rephrase the partial text where it helps). Do not treat the partial text as a delivered answer.";
}

/**
 * Advertise the shared schemas; chime calls use the registered reply handler
 * and remain in the executable loop and its history. Wrap an archived/token-counted
 * chat so every compatibility request is recorded and measured separately.
 */
export function chimeReplyChat(chat: ChatFn): ChatFn {
  let toolFreeEndpoint = false;
  return async (messages, callbacks, tools, signal, options) => {
    const executableTools = tools?.filter((tool) => tool.name !== CHIME_TOOL_NAME) ?? [];
    const realTools = executableTools.length > 0 ? executableTools : undefined;
    let result: ChatResult;
    try {
      result = await chat(messages, callbacks,
        toolFreeEndpoint && !realTools ? undefined : chimeTools(executableTools), signal, options);
    } catch (err) {
      // Only retry an explicit request rejection, with no real tools enabled.
      // Outages, interruption, overflow and generation failures propagate.
      if (realTools || toolFreeEndpoint || !isToolRejection(err)) throw err;
      toolFreeEndpoint = true;
      log.warn("reply endpoint rejected chime tool metadata; retrying without tools");
      result = await chat(messages, callbacks, undefined, signal, options);
    }
    return dropDecisionOnlyChime(result);
  };
}

/**
 * A reply-side chime call is the model re-deciding mid-answer: the decision
 * belongs to the phase that asked for it, not to a reply already underway.
 * When such a call is the round's ONLY call and the round already produced
 * its reply text, the call is dropped so the round ends the turn with that
 * text — executing it would run another model round, and that round's text
 * lands in the channel as a second reply after the first ("The reply above
 * stands complete — … Nothing further to add."). The raw response is
 * archived before this wrapper, so the audit trail keeps the call.
 *
 * A textless chime-only round still executes (its acknowledgment continues
 * the reply the model goes on to write), and a chime call beside a real tool
 * call still executes with it.
 */
function dropDecisionOnlyChime(result: ChatResult): ChatResult {
  if (result.toolCalls.length === 0 || result.content.trim() === "") return result;
  if (result.toolCalls.some((call) => call.name !== CHIME_TOOL_NAME)) return result;
  log.info("reply-side chime call dropped; the round's text stands as the reply");
  return { ...result, toolCalls: [] };
}

/** Only the client's explicit HTTP 400/422 tool-compatibility rejections qualify. */
function isToolRejection(err: unknown): boolean {
  return err instanceof Error &&
    !isInterruptedError(err) && !isContextOverflowError(err) &&
    /^model endpoint returned HTTP (?:400|422)\b/.test(err.message) &&
    /(?:tools?|tool_choice|function calling)/i.test(err.message) &&
    /(?:not support|unsupported|not (?:allowed|implemented|available)|does not allow|unknown (?:field|parameter)|unrecognized (?:field|parameter))/i.test(err.message);
}
