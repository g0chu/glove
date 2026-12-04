import { sanitizeForDiscord, truncateActivityContent } from "../bot/format.js";
import { CHIME_TOOL_NAME } from "../bot/chime.js";
import type { ToolCall } from "../llm/client.js";
import { parseToolArgs } from "./executor.js";

/** One line's icon, by tool family. */
function iconFor(name: string): string {
  if (name.startsWith("web_")) return "🔎";
  if (name.startsWith("file_")) return "📁";
  if (name.startsWith("wikipedia_")) return "📚";
  if (name.startsWith("vault_")) return "🗃";
  if (name.startsWith("shell_")) return "🐚";
  return "🔧";
}

/**
 * Render one argument value for display: strings are quoted, everything
 * else JSON-ified; whitespace is collapsed (one line per call) and long
 * values are truncated. Asterisks are dropped — the whole line is wrapped
 * in italics and a `*` from the model would break the markdown.
 */
function argValue(v: unknown): string {
  let s: string;
  if (typeof v === "string") {
    s = v.replace(/\s+/g, " ").trim();
  } else {
    s = JSON.stringify(v) ?? String(v);
  }
  s = s.replace(/\*/g, "");
  s = truncateActivityContent(s);
  return typeof v === "string" ? `"${s}"` : s;
}

/**
 * Format one tool call as a short activity line for Discord — what the bot
 * is doing, not what it found (the results are deliberately never shown).
 * Up to two arguments are shown; the line is sanitized (model-supplied args
 * may contain math markup) and wrapped in italics.
 */
export function formatToolCall(call: ToolCall): string {
  let args: Record<string, unknown> = {};
  try {
    args = parseToolArgs(call.arguments);
  } catch {
    // Unparseable args: show the name only (the call will fail and the
    // model sees the error as a tool result).
  }
  const names = Object.keys(args);
  let detail = "";
  if (names.length > 0) {
    const shown = names.slice(0, 2).map((k) => `${k}=${argValue(args[k])}`);
    detail = `(${shown.join(", ")}${names.length > 2 ? ", …" : ""})`;
  }
  return sanitizeForDiscord(`${iconFor(call.name)} *${call.name}${detail}*`);
}

/**
 * The activity lines for one round's calls, in call order.
 *
 * The local `chime` call is dropped: it is the bot's own decision plumbing
 * (a reply-side acknowledgment handled in-process, not work the user asked
 * for) and its arguments are the model's deliberation about whether to
 * speak — posting it would put that internal reasoning in the channel (and
 * its reason is truncated mid-sentence). Everything else formats as usual;
 * a chime-only round yields no lines, so nothing is posted for it.
 */
export function activityLines(calls: ToolCall[]): string[] {
  return calls.filter((call) => call.name !== CHIME_TOOL_NAME).map(formatToolCall);
}

/**
 * The turn's whole tool activity is posted by the writer's shared activity
 * message (see ResponseWriter.appendActivityLines in bot/writer.ts): the
 * first line posts it, every later round edits it in place — one new
 * message per turn (one edit per round), no matter how many calls run (the
 * channel stays quiet). The lines are interleaved with the thinking
 * terminal lines in the order they happened, and when the message would
 * outgrow Discord's 2000-char limit the oldest lines are dropped behind a
 * header (which keeps a leading icon, so the message stays a UI line that
 * never enters the model context).
 */
