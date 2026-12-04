/**
 * The bot's own posted lines that are **never** part of the conversation.
 *
 * Two kinds live here:
 *  - the icon-prefixed UI lines (the turn's activity message, the clear
 *    confirmation, the chime NO line), and
 *  - the plain-text notes the writer and the turn runner post when a turn
 *    produces nothing or fails.
 *
 * They are posted for humans, not recorded as conversation, and the startup
 * seed must not re-introduce them: a lost or corrupt `CHATS_FILE` fails soft
 * to an empty store and re-seeds the channel from Discord, where an error note
 * read back as an assistant turn would report the bot's own failure to the
 * model as part of the conversation. Every shape a UI line can take must be
 * listed here — a missed one lets that line into the context.
 *
 * (The tool-round narrations are NOT UI lines: they are the bot's own reply
 * text, tracked live as the round entries of the turn's record.)
 */

/** The note posted when a turn ends with no answer text at all. */
export const EMPTY_REPLY_NOTE = "*(the model returned no response)*";

/** The note posted when the model kept requesting tools past the round limit. */
export const ROUND_LIMIT_NOTE = "*(stopped: the model kept requesting tools past the round limit)*";

/** The prefix of the note posted when a turn's generation failed. */
export const GENERATION_FAILED_NOTE = "⚠️ *generation failed:*";

/** The generation-failure note with its (already shortened) detail. */
export function generationFailedNote(detail: string): string {
  return `${GENERATION_FAILED_NOTE} ${detail}`;
}

/**
 * The shapes of the bot's UI lines. The icon group covers the activity
 * message ("🤔 *…*"), the clear confirmation ("🧹 *…*") and the chime NO
 * line ("🔕 *…*"); the last two patterns cover the plain-text notes, which
 * carry no leading icon and would otherwise be indistinguishable from real
 * conversation.
 */
const BOT_UI_LINE_RES: readonly RegExp[] = [
  /^(?:🤔|🔎|📁|🐚|🔧|📚|🗃|🧹|🔕) \*/,
  /^\*\(the model returned no response\)\*$/,
  /^\*\(stopped: the model kept requesting tools past the round limit\)\*$/,
  /^⚠️ \*generation failed:\*/,
];

/** True when `content` is one of the bot's UI lines (never model context). */
export function isBotUiLine(content: string): boolean {
  return BOT_UI_LINE_RES.some((re) => re.test(content));
}