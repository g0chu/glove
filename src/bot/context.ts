import { snapshotReactions, fetchReactionImage, reactionImageUrl, type ReactionMessage } from "./reactions.js";
import type { GuildTextBasedChannel, Message } from "discord.js";
import type { ChatMessage, ContentPart } from "../llm/client.js";
import { attachmentIdentity, InterruptedError, isInterruptedError, systemInstructionMessage } from "../llm/client.js";
import {
  compareDiscordIds,
  channelIdentityPrompt,
  COMPACTION_SYSTEM_PROMPT,
  contextWindowFromOverflowError,
  isContextOverflowError,
  requestTokensFromOverflowError,
  speakerLabel,
  type ChannelContext,
  type CompactionResult,
  type ContextEntry,
  type SeedEntry,
} from "../llm/context.js";
import { COMPACT_OUTPUT_RESERVE_TOKENS } from "../llm/metrics.js";
import { errMsg, log } from "../log.js";
import { fetchMessageFiles, type FileFetch } from "./files.js";
import {
  fetchMessageImages,
  isImageAttachment,
  type AttachmentImage,
  type ImageFetch,
  type MessageAttachmentLike,
} from "./images.js";
import { isBotUiLine } from "./ui-lines.js";
import { mentionMaps, nonTextExtras, withExtras, type MentionSource, type NonTextPayload } from "./payload.js";

export { mentionMaps, nonTextExtras, withExtras, type MentionSource, type NonTextPayload } from "./payload.js";

import { replaceMentionText } from "./router.js";
import type { AttachmentStore } from "./attachment-store.js";

/** Discord's hard cap on `messages.fetch` `limit`. */
const DISCORD_FETCH_LIMIT = 100;

/** A channel message as the context builder sees it (discord.js messages are adapted into it). */
export interface MessageLike extends ReactionMessage {
  id: string;
  content: string;
  /** The display name is the guild nickname when set, else the global username. */
  author: { id: string; bot: boolean; name: string };
  /** Mentioned user IDs mapped to the name shown in this guild. */
  mentionNames?: ReadonlyMap<string, string>;
  /**
   * Raw mention tokens (`<@&role>`, `<#channel>`) mapped to their rendered
   * form. User mentions go through `mentionNames`; these carry the rest, which
   * would otherwise reach the model as opaque snowflakes it cannot resolve.
   */
  mentionTokens?: ReadonlyMap<string, string>;
  /**
   * Rendered notes for the payload Discord carries outside `content` (embeds,
   * stickers, polls, reply references). Without them such messages contribute
   * nothing at all, and the model sees an unexplained hole where a human saw a
   * card, a sticker or a quote.
   */
  extras?: readonly string[];
  /** A Collection (discord.js) or a plain array — both expose `.values()`. */
  attachments: { values(): Iterable<MessageAttachmentLike> };
  /** The Discord createdTimestamp (the startup seed merges by it). */
  createdTimestamp: number;
}

/**
 * A discord.js message as the context builder sees it. The display name is
 * the guild nickname when set, else the global username; webhook messages
 * have no member, so their webhook name is used.
 */
export function toMessageLike(m: Message): MessageLike {
  const { names, tokens } = mentionMaps(m);
  return {
    id: m.id,
    content: m.content,
    author: { id: m.author.id, bot: m.author.bot, name: m.member?.displayName ?? m.author.username },
    mentionNames: names,
    mentionTokens: tokens,
    extras: nonTextExtras(m),
    attachments: m.attachments,
    reactions: m.reactions,
    createdTimestamp: m.createdTimestamp,
  };
}

export interface ContextOptions {
  /** Activity during REST seeding invalidates the fetched snapshot before merging. */
  signal?: AbortSignal;
  /** Durable attachment bytes shared across requests and restarts. */
  attachmentStore?: AttachmentStore;
  /** Reject a seed entry previously retired from the working context. */
  acceptSeed?: (id: string) => boolean;
  /** The bot's own user id (its non-reply lines are never context). */
  botId: string;
  /**
   * The bot's Discord name: a mention of the bot in a user message is
   * rendered as this name (`@Name`) in the model's view — never stripped to
   * nothing, or the model could not tell it was mentioned.
   */
  botName: string;
  systemPrompt: string;
  /**
   * The channel's last N Discord messages: the startup seed size, and the
   * window of messages whose image attachments are actually downloaded.
   */
  maxMessages: number;
  enableImages: boolean;
  imagesMaxBytes: number;
  /** Test-only: inject the image fetch (production uses the native one). */
  imageFetch?: ImageFetch;
  /** When true, the text content of non-image attachments is inlined into the context. */
  enableFileContents: boolean;
  /** Max bytes per downloaded file attachment (bigger ones are skipped). */
  fileContentsMaxBytes: number;
  /** Test-only: inject the file fetch (production uses the native one). */
  fileFetch?: FileFetch;
  /** Tokens (the endpoint's measured prompt size when known, else the char estimate) at which the context compacts. */
  maxTokens: number;
  /** How many of the newest messages survive a compaction verbatim. */
  keepMessages: number;
  /** Custom summary guidance, followed by mandatory phase and boundary instructions. */
  compactionPrompt?: string;
  /** One chat call over the unchanged active context plus the fold instruction (a user message carrying the system-provenance metadata; production: the same model endpoint). */
  summarize: (messages: ChatMessage[]) => Promise<string>;
}

// The bot's own UI lines (activity message, clear confirmation, chime NO
// line and the plain-text no-response / round-limit / generation-failed
// notes) are listed in bot/ui-lines.ts — see isBotUiLine there. They never
// enter the model context, and the seed must not re-introduce them after a
// restart (a lost or corrupt CHATS_FILE re-seeds the channel, where an error
// note read back as an assistant turn would be the bot's own failure reported
// as part of the conversation).

/** Record current Discord labels so prompts and chats.json can identify this history. */
export function refreshChannelIdentity(context: ChannelContext, channel: GuildTextBasedChannel): void {
  if (typeof channel.id !== "string" || typeof channel.guildId !== "string") return;
  context.setChannelIdentity({
    id: channel.id,
    name: "name" in channel && typeof channel.name === "string" ? channel.name : null,
    guildId: channel.guildId,
    guildName: typeof channel.guild?.name === "string" ? channel.guild.name : null,
  });
}

/**
 * Build the `messages` array for a turn from the channel's persistent
 * context. A context without the seed yet gets one live fetch of the
 * channel's last `maxMessages` Discord messages — either the first turn in
 * a channel the bot has never tracked, or the one restart catch-up of a
 * restored conversation (merging in what arrived while the bot was offline;
 * already-tracked ids win, and the clear's watermark keeps a restart from
 * re-importing what was cleared) — then only grows as messages arrive.
 * When its size — the endpoint's own measured prompt size (its tokenizer's
 * truth, remembered from the previous turn) when known, else the char
 * estimate — passes `maxTokens`, the older part is replaced by a
 * model-written summary and the newest `keepMessages` messages stay
 * verbatim. Returns null when the mention is no longer in the context
 * (deleted while queued): the turn should be skipped.
 */
/** What a compaction attempt did to the context. */
export interface CompactionOutcome {
  /** A model-written summary replaced the folded entries. */
  compacted: boolean;
  /** A concurrent change won the race (the context moved mid-summary); nothing was applied. */
  changed: boolean;
}

/**
 * Compact a channel context now — the model route: fold everything older
 * than the newest `opts.keepMessages` entries (plus any existing summary)
 * into one model-written summary via one chat call over the full active
 * context, the reply's ordered tool definitions and a trailing fold
 * instruction (sent as a user message with the system-provenance metadata —
 * only the first message keeps the system role); `mentionId` (the turn's
 * mention) is never folded away. When
 * the summary cannot be written — nothing to fold, a broken or empty
 * summarizer, or the summarizer's own full-context request overfills the
 * window (the context is then shrunk hard — the mention protected, the
 * running summary a last resort — and the summary retried once) — the
 * fail-safe applies instead: the oldest entries are dropped whole-group
 * until the estimate fits `targetTokens` (default: the compaction budget),
 * gap-adjusted (the measured-over-estimate gap, or the overflowing
 * request's own reported token count when the measurement is unknown). The
 * measurement is always forgotten afterwards (it described the
 * pre-compaction context). An interruption of the summarizer call is
 * re-thrown (the caller waits for stillness and retries the turn).
 */
export async function compactChannelContext(
  context: ChannelContext,
  opts: ContextOptions,
  mentionId: string,
  targetTokens: number = opts.maxTokens,
): Promise<CompactionOutcome> {
  // File contents add a per-attachment cost to the estimate (their size,
  // capped at the download limit); undefined = the feature is off.
  const fileCost = opts.enableFileContents ? opts.fileContentsMaxBytes : undefined;
  const summarize = async (older: ContextEntry[]): Promise<string> => {
    // Render exactly as a reply: keep roles, reasoning, tool pairs and attachments.
    const boundary = prefixEndIndex(context, opts, older.length);
    const active = await contextToMessages(context, opts);
    const custom = opts.compactionPrompt?.trim();
    const instruction = custom
      ? `Custom summary guidance (subject to the phase rules below):\n${custom}\n\n${COMPACTION_SYSTEM_PROMPT}`
      : COMPACTION_SYSTEM_PROMPT;
    return opts.summarize([...active, systemInstructionMessage("compaction", `${instruction}\n\nSummarize only the earlier portion: the existing summary (if present) and conversation messages before message ${boundary} (zero-based index in this request). Later messages remain verbatim; use them only as context. Return only summary text, at most 4000 characters. Do not call any tools.`)]);
  };
  let res: CompactionResult;
  // The second overflow's own reported request size (the trim's gap source
  // below when the measurement is unknown).
  let secondOverflowTokens: number | null = null;
  try {
    res = await context.compact(opts.keepMessages, summarize, mentionId);
  } catch (err) {
    if (isInterruptedError(err)) throw err;
    // The summarizer's full-context request overfilled the model's context
    // (the channel outgrew the window since the last measurement): the
    // summary cannot be written while the context is this large, so shrink
    // hard (the mention protected, the running summary a last resort) and
    // retry the compaction once; a second overflow falls through to the
    // trim below.
    if (!isContextOverflowError(err)) throw err;
    const window = contextWindowFromOverflowError(err);
    // The endpoint's own count of the overfilled prompt, read from the
    // error: the gap source for the shrink when the measurement is unknown
    // (the char estimate undercounts the wire prompt, so a plain estimate
    // fit would be a no-op on a context that still overfills the window).
    const firstOverflowTokens = requestTokensFromOverflowError(err);
    // The estimate must fit the smaller of the target and the window minus
    // the completion headroom (the target alone may sit at or above the
    // window).
    const target =
      window !== null
        ? Math.min(targetTokens, Math.max(window - COMPACT_OUTPUT_RESERVE_TOKENS, 128))
        : targetTokens;
    context.emergencyShrink(mentionId, target, opts.systemPrompt, opts.maxMessages, fileCost, firstOverflowTokens);
    log.warn(
      `channel context compaction overfilled the model's context (${errMsg(err)}); dropped the oldest messages to fit ~${target} tokens and retrying the summary once`,
    );
    try {
      res = await context.compact(opts.keepMessages, summarize, mentionId);
    } catch (err2) {
      if (isInterruptedError(err2)) throw err2;
      secondOverflowTokens = isContextOverflowError(err2) ? requestTokensFromOverflowError(err2) : null;
      res = { ok: false, reason: "summarizer" };
    }
  }
  if (!res.ok && res.reason !== "changed") {
    log.warn(
      `context compaction did not apply (${res.reason}); trimming the oldest messages to fit the target`,
    );
    // The trim reads the measurement first (its gap adjustment; the
    // second overflow's own reported size when the measurement is
    // unknown), then forgets it — it then describes the pre-compaction
    // context.
    context.emergencyTrim(mentionId, targetTokens, opts.systemPrompt, opts.maxMessages, fileCost, secondOverflowTokens);
  }
  context.setMeasuredTokens(null);
  return { compacted: res.ok, changed: !res.ok && res.reason === "changed" };
}

export async function buildChannelContext(
  channel: GuildTextBasedChannel,
  context: ChannelContext,
  mentionId: string,
  opts: ContextOptions,
): Promise<ChatMessage[] | null> {
  if (!context.has(mentionId)) return null; // deleted before its turn ran
  refreshChannelIdentity(context, channel);
  if (!context.seeded) {
    const revision = context.getRevision();
    const seed = await seedMessages(channel, opts.maxMessages);
    if (opts.signal?.aborted) throw new InterruptedError();
    if (!context.seeded && context.getRevision() !== revision) throw new InterruptedError();
    if (seed !== null && !context.seeded) {
      // A !clear committed while the fetch was in flight wins: its reset()
      // already marked the seed as taken, so the late fetch must not undo
      // the clear by re-seeding the channel's last-N.
      // A persisted context's catch-up seed (the channel was talked in
      // while the bot was offline) honors the clear's watermark too: no
      // message older than the clear is re-imported after a restart.
      const clearedAt = context.getClearedAt();
      for (const message of seed) context.updateReactions(message.id, snapshotReactions(message));
      context.seedFrom(
        seed
          .map((m) => toSeedEntry(m, opts.botId, opts.botName))
          .filter((e): e is SeedEntry => e !== null)
          .filter((e) => context.has(e.id) || opts.acceptSeed?.(e.id) !== false)
          .filter((e) => clearedAt === null || e.ts > clearedAt),
      );
    }
    // fetch failed: the context keeps working from what arrived, and the
    // seed is retried on the next turn
  }
  // File contents add a per-attachment cost to the estimate (their size,
  // capped at the download limit); undefined = the feature is off.
  // Freeze attachment renderings before the compaction revision is captured.
  await contextToMessages(context, opts);
  const fileCost = opts.enableFileContents ? opts.fileContentsMaxBytes : undefined;
  // The size check prefers the endpoint's own count of this channel's last
  // request (measured tokens, counted by the model's tokenizer) over the
  // char estimate; after a compaction attempt the measurement is forgotten,
  // since it then describes the pre-compaction context.
  const measured = context.getMeasuredTokens();
  const estimate = context.estimateTokens(opts.systemPrompt, opts.maxMessages, fileCost);
  const size = measured !== null ? measured : estimate;
  if (size > opts.maxTokens) {
    const outcome = await compactChannelContext(context, opts, mentionId);
    if (outcome.compacted) {
      log.info(
        `channel context filled the budget (${measured !== null ? `measured ${measured}` : `estimated ${estimate}`} tokens > ${opts.maxTokens}); compacted to a summary + ${context.length} recent message(s)`,
      );
    }
  }
  if (!context.has(mentionId)) return null;
  return contextToMessages(context, opts);
}

/**
 * Sync an already-committed message's new state into the channel context
 * (a messageUpdate that arrives after the stability commit). A
 * single-message entry takes the new content with the bot's mentions
 * replaced by its Discord name (the model's view of non-bot messages); a
 * chunked bot reply's
 * chunk takes the RAW new content — the stored chunks are the raw posted
 * text, so the bot's own final settle edit (which Discord echoes back as a
 * messageUpdate) is a no-op only against the raw content, and a real edit
 * (by anyone) stores exactly what the channel shows; the entry's content
 * is re-derived from the chunks (see ChannelContext.updateChunk). The
 * single-message entry's attachment metadata follows the edit too (the
 * image/file pipelines download from the stored metadata at turn time).
 * Returns whether model-visible context changed; signature-only CDN URL
 * refreshes persist metadata without changing the prompt or token measurement.
 */
export function syncMessageUpdate(
  context: ChannelContext,
  message: { id: string; content: string; attachments: { values(): Iterable<MessageAttachmentLike> }; mentions?: MentionSource } & NonTextPayload & ReactionMessage,
  botId: string,
  botName: string,
): boolean {
  const entry = context.find(message.id);
  if (!entry) return false; // not in this channel's context
  const epoch = context.getMeasurementEpoch();
  if (message.reactions) context.updateReactions(message.id, snapshotReactions(message));
  if (entry.ids.length === 1) {
    const { names, tokens } = mentionMaps(message);
    const newContent = withExtras(replaceMentionText(message.content, botId, botName, names, tokens), nonTextExtras(message));
    const echoed = entry.chunks?.length === 1 && entry.chunks[0] === message.content;
    if (!echoed && newContent !== entry.content) context.updateContent(message.id, newContent);
    context.updateAttachments(
      message.id,
      [...message.attachments.values()].map((a) => ({
        url: a.url,
        name: a.name,
        size: a.size,
        contentType: a.contentType ?? null,
      })),
    );
  } else if (entry.chunks) {
    const i = entry.ids.indexOf(message.id);
    if (i !== -1 && entry.chunks[i] !== message.content) {
      context.updateChunk(message.id, message.content);
    }
  }
  return context.getMeasurementEpoch() !== epoch;
}

/**
 * The exclusive end index of the prefix of the messages array that
 * contextToMessages produces which ends at the entry containing `entryId`
 * — the system prompt (when non-empty), the summary (when present), and
 * every rendered entry up to and including it. A numeric argument counts
 * entries instead, including entries without Discord ids (tool rounds).
 * Null when the entry is not in the context. Uses the same rendering rule as contextToMessages:
 * a user entry always renders (its name label alone), an assistant entry
 * renders when it has text (bot messages are posted without attachments, so
 * the text is all they carry).
 */
export function prefixEndIndex(
  context: ChannelContext,
  opts: Pick<ContextOptions, "systemPrompt" | "enableImages" | "enableFileContents">,
  entryId: string | number,
): number | null {
  const entries = context.snapshot();
  const idx = typeof entryId === "number" ? entryId - 1 : entries.findIndex((e) => e.ids.includes(entryId));
  if (idx === -1) return null;
  let n = opts.systemPrompt.trim().length > 0 ? 1 : 0;
  if (context.getChannelIdentity()) n++;
  const summary = context.getSummary();
  if (summary && summary.trim().length > 0) n += 1;
  for (let i = 0; i <= idx; i++) {
    const e = entries[i];
    // Same rendering rule as contextToMessages: a user entry always renders
    // (its name label alone), a tool entry renders with its result text,
    // an assistant entry renders with its text or its tool calls. (The
    // in-window-attachment case for a textless assistant is unreachable —
    // bot messages carry no attachments — and the pipelines never apply to
    // tool entries, so the rule above is exact.)
    if (e.role === "user" || e.role === "tool" || (e.modelContent ?? e.content).length > 0 || (e.toolCalls?.length ?? 0) > 0 || e.reasoning) {
      n += 1;
      continue;
    }
    if (Object.values(e.reactions ?? {}).some((reactions) => reactions.length > 0) ||
        (e.attachments.length > 0 && (opts.enableImages || opts.enableFileContents))) n += 1;
  }
  return n;
}

/**
 * The channel's last min(N, 100) messages in chronological order (Discord's
 * fetch caps at 100 — a bigger window seeds with what Discord can give, so
 * the context still gains the pre-startup messages), or null (fetch
 * failure: the seed is retried on the next turn).
 */
async function seedMessages(channel: GuildTextBasedChannel, limit: number): Promise<MessageLike[] | null> {
  const n = Math.min(limit, DISCORD_FETCH_LIMIT);
  try {
    const col = await channel.messages.fetch({ limit: n, cache: false });
    return [...col.values()]
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp || compareDiscordIds(a.id, b.id))
      .map(toMessageLike);
  } catch (err) {
    log.warn(`could not seed the channel context from its last ${n} messages (${errMsg(err)}); retrying next turn`);
    return null;
  }
}

/** A fetched message as a seed entry (our UI lines — tool activity, thinking — are never context). */
export function toSeedEntry(m: MessageLike, botId: string, botName: string): SeedEntry | null {
  if (m.author.id === botId && isBotUiLine(m.content)) return null;
  const entry: SeedEntry = {
    id: m.id,
    ts: m.createdTimestamp,
    role: m.author.id === botId ? "assistant" : "user",
    content: withExtras(replaceMentionText(m.content, botId, botName, m.mentionNames, m.mentionTokens), m.extras),
    attachments: [...m.attachments.values()],
    authorId: m.author.id,
  };
  const reactions = snapshotReactions(m);
  if (reactions.length > 0) entry.reactions = { [m.id]: reactions };
  if (m.author.id !== botId) {
    entry.name = m.author.name;
    entry.bot = m.author.bot;
  }
  return entry;
}

/** Merge fetched history chronologically without queuing turns or restoring retired IDs. */
export function mergeDiscordHistory(
  context: ChannelContext,
  messages: MessageLike[],
  opts: Pick<ContextOptions, "botId" | "botName" | "acceptSeed">,
  markSeeded = true,
): void {
  const clearedAt = context.getClearedAt();
  const entries = messages
    .filter((m) => opts.acceptSeed?.(m.id) !== false)
    .map((m) => toSeedEntry(m, opts.botId, opts.botName))
    .filter((e): e is SeedEntry => e !== null)
    .filter((e) => clearedAt === null || e.ts > clearedAt);
  if (entries.length > 0 || (markSeeded && !context.seeded)) context.seedFrom(entries, undefined, markSeeded);
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Local clock of a message, "14:05". */
export function timeLabel(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** A readable local date, "Wed 8 Oct 2025" (the day marker without its dashes). */
function dateLabel(ts: number): string {
  return dayMarker(ts).replaceAll("—", "").trim();
}

/**
 * The time span a compaction summary covers: "14:02–15:31 on Wed 8 Oct 2025"
 * within one day, both dates named when the fold crosses midnight.
 */
function summarySpan(fromTs: number, toTs: number): string {
  if (dateLabel(fromTs) === dateLabel(toTs)) return `${timeLabel(fromTs)}–${timeLabel(toTs)} on ${dateLabel(fromTs)}`;
  return `${timeLabel(fromTs)} ${dateLabel(fromTs)} to ${timeLabel(toTs)} ${dateLabel(toTs)}`;
}

/**
 * One-line local date marker, "— Wed 8 Oct 2025 —". The year is part of it:
 * without one the model cannot tell two Octobrs apart, cannot reason about
 * "last week" across a year boundary, and cannot tell a live conversation from
 * a restored one.
 */
export function dayMarker(ts: number): string {
  const d = new Date(ts);
  return `— ${DAY_NAMES[d.getDay()]} ${d.getDate()} ${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()} —`;
}

/** Local calendar date as a comparable number (for change detection). */
/**
 * The note left for an attachment outside the admission window. It names the
 * real rule (the newest N Discord *messages*), because a note that stated a
 * different one would tell the model recent attachments should have been
 * included.
 */
function outsideWindowNote(name: string, maxMessages: number): string {
  return `*[attachment "${name}" not sent: outside the last ${String(maxMessages)} ${maxMessages === 1 ? "message" : "messages"}]*`;
}

function dayKey(ts: number): number {
  const d = new Date(ts);
  return d.getFullYear() * 10000 + d.getMonth() * 100 + d.getDate();
}

/**
 * Render a persistent channel context into the request `messages` array:
 * the system prompt (when non-empty — the only system message), the channel
 * identity (as a user message with the system-provenance metadata), the
 * compaction summary (as a user message — the role is the safest across
 * llama.cpp chat templates), then every entry in order. Entries persisted
 * with the system role (retained chime exchanges written before the
 * conversion) render as user messages carrying the metadata too. User entries carry the local clock and the author's
 * display name (`14:05 Name: …`, `Name (bot): …` for other bots), with a
 * one-line day marker on each local date change (timestamps come from the
 * immutable Discord createdTimestamp, so renderings stay stable); assistant
 * entries are unlabeled — the role is the identity. On first render,
 * attachments of the newest `maxMessages` Discord messages (user entries —
 * not context entries, which a tool round multiplies) are admitted as image
 * parts / fenced text; older attachments get skip notes. The suffix is
 * persisted unchanged on later turns, until metadata/settings or an explicit
 * message edit invalidate it. Entries that carry no text,
 * no images, and no file blocks are dropped.
 */
export async function contextToMessages(
  context: ChannelContext,
  opts: Pick<
    ContextOptions,
    "systemPrompt" | "maxMessages" | "enableImages" | "imagesMaxBytes" | "imageFetch" | "enableFileContents" | "fileContentsMaxBytes" | "fileFetch" | "attachmentStore"
  >,
): Promise<ChatMessage[]> {
  const out: ChatMessage[] = [];
  if (opts.systemPrompt.trim().length > 0) out.push({ role: "system", content: opts.systemPrompt });
  const channel = context.getChannelIdentity();
  if (channel) out.push(systemInstructionMessage("channel-identity", channelIdentityPrompt(channel)));
  const summary = context.getSummary();
  if (summary && summary.trim().length > 0) {
    // Say what period the summary covers. Without it the model has no idea
    // what stretch of the conversation it describes, so it cannot tell a quiet
    // period from a gap it knows nothing about — and cannot place the verbatim
    // entries that follow it in time.
    const coverage = context.getSummaryCoverage();
    const label = coverage === null
      ? "Compacted earlier context (summary):"
      : `Compacted earlier context (summary of ${String(coverage.entries)} ${coverage.entries === 1 ? "message" : "messages"} from ${summarySpan(coverage.fromTs, coverage.toTs)}):`;
    out.push({
      role: "user",
      content: `${label}\n${summary.trim()}`,
    });
  }
  const entries = context.snapshot();
  // The admission window counts Discord messages (user entries), not context
  // entries: one turn appends several entries (rounds, tool results, chime
  // exchanges), so an entry-count window would shrink the visible history as
  // tools get chattier — and the note it writes would tell the model the
  // wrong rule.
  let userCount = 0;
  for (const entry of entries) if (entry.role === "user") userCount++;
  const messageWindowStart = userCount - opts.maxMessages;
  let seenMessages = 0;
  let lastUserDay: number | null = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.role === "user") seenMessages++;
    // The bot's own rounds and tool results carry no attachments, so the
    // window never applies to them.
    const inWindow = e.role !== "user" || seenMessages - 1 >= messageWindowStart;
    if (e.role === "tool") {
      // Tool results travel with the request as plain tool messages (they
      // answer the calls of the preceding assistant entry — the endpoint
      // pairs them by id).
      out.push({ role: "tool", toolCallId: e.toolCallId ?? "", name: e.name ?? "", content: e.content });
      continue;
    }
    const attachments = e.attachments;
    const key = attachmentPromptKey(attachments, opts);
    const cached = e.attachmentPrompt?.key === key ? e.attachmentPrompt : undefined;
    const images: AttachmentImage[] = cached?.images.map((url) => ({ url })) ?? [];
    const files: string[] = [];
    const notes: string[] = [];
    // A transient download failure must not freeze: the note promises a retry,
    // so the rendered result is left unfrozen and the next turn downloads
    // again. Only a permanent verdict (a 404, a size or type limit) sticks.
    let retryable = false;
    if (!cached && attachments.length > 0 && opts.enableImages) {
      if (inWindow) {
        const res = await fetchMessageImages(attachments, opts.imagesMaxBytes, {
          fetchImpl: opts.imageFetch,
          storage: opts.attachmentStore,
          // With file contents on, non-image attachments are the file
          // pipeline's job (no "unsupported type" notes for them).
          skipNonImages: opts.enableFileContents,
        });
        images.push(...res.images);
        notes.push(...res.notes);
        retryable ||= res.retryable;
      } else {
        // Outside the image window: a note instead of re-downloading every turn.
        for (const att of attachments) {
          if (isImageAttachment(att)) {
            notes.push(outsideWindowNote(att.name, opts.maxMessages));
          }
        }
      }
    }
    if (!cached && attachments.length > 0 && opts.enableFileContents) {
      if (inWindow) {
        const res = await fetchMessageFiles(attachments, opts.fileContentsMaxBytes, {
          fetchImpl: opts.fileFetch,
          storage: opts.attachmentStore,
        });
        files.push(...res.files.map((f) => f.text));
        notes.push(...res.notes);
        retryable ||= res.retryable;
      } else {
        // Outside the file window: a note instead of re-downloading every turn.
        for (const att of attachments) {
          if (!isImageAttachment(att)) {
            notes.push(outsideWindowNote(att.name, opts.maxMessages));
          }
        }
      }
    }
    const attachmentText = cached?.text ?? [...files, ...notes].join("\n");
    if (!cached && !retryable && (attachments.length > 0 || e.attachmentPrompt)) {
      context.setAttachmentPrompt(e, attachments, { key, text: attachmentText, images: images.map((img) => img.url) });
    }
    const content = e.modelContent ?? e.content;
    const label = e.role === "user" && e.name ? speakerLabel(e.name, e.bot ?? false) : "";
    let text =
      content.length > 0
        ? label
          ? `${label}: ${content}`
          : content
        : label
          ? `${label}:`
          : "";
    if (e.role === "user" && label.length > 0) {
      // Clock prefix + day marker on each local date change: the model's
      // sense of when each message happened (stable — ts is immutable).
      const key = dayKey(e.ts);
      const marker = key !== lastUserDay ? dayMarker(e.ts) : null;
      lastUserDay = key;
      text = marker === null ? `${timeLabel(e.ts)} ${text}` : `${marker}\n${timeLabel(e.ts)} ${text}`;
    }
    // Reactions render on their own message's entry, so they carry no
    // message reference (the snowflake would be pure prompt noise) — one
    // compact summary line plus any picture-unavailable notes.
    const reactionLines: string[] = [];
    const reactionParts: ContentPart[] = [];
    const reactionSummaries: string[] = [];
    for (const reactions of Object.values(e.reactions ?? {})) {
      for (const reaction of reactions) {
        const label = reaction.name === reaction.emoji ? reaction.emoji : `${reaction.name} ${reaction.emoji}`;
        reactionSummaries.push(`${label} ×${reaction.count}`);
        if (opts.enableImages) {
          const key = JSON.stringify([reaction.id ?? reaction.emoji, opts.imagesMaxBytes, !!opts.imageFetch, reactionImageUrl(reaction)]);
          if (!Object.hasOwn(e.reactionImages ?? {}, key)) {
            context.setReactionImage(e, key, await fetchReactionImage(reaction, opts.imagesMaxBytes, opts.imageFetch));
          }
          const image = e.reactionImages?.[key];
          if (image) {
            // Interleaved text identifies each picture even when several emojis react to one message.
            reactionParts.push({ type: "text", text: `Reaction emoji picture: ${reaction.name}` });
            reactionParts.push({ type: "image_url", image_url: { url: image } });
          } else reactionLines.push(`[emoji picture unavailable: ${reaction.name}]`);
        }
      }
    }
    // The aggregate counts only: Discord's reaction cache carries no reactors,
    // so naming "who reacted" would be invention. Saying so keeps the model
    // from filling the gap in.
    if (reactionSummaries.length > 0) reactionLines.unshift(`[reaction counts (not who reacted): ${reactionSummaries.join(", ")}]`);
    // An edited entry says so: the text the model is reading is not the text
    // an earlier turn saw, and a silent in-place rewrite would change facts
    // the model already reasoned about.
    const editedLine = e.editedAt === undefined ? null : `[edited ${timeLabel(e.editedAt)}]`;
    const body = [text, editedLine, attachmentText, ...reactionLines].filter((s) => s !== null && s.length > 0).join("\n");
    // An assistant entry that requested tools carries them even when it has
    // no text (the model answered with calls only) — the history must not
    // lose the call/result pairing.
    if (body.length === 0 && images.length === 0 && files.length === 0 && (e.toolCalls?.length ?? 0) === 0 && !e.reasoning) continue; // carries nothing
    const msg: ChatMessage =
      images.length === 0 && reactionParts.length === 0 ? { role: e.role, content: body } : { role: e.role, content: [] };
    // Every system message aside from the very first one is sent as a user
    // message with the system-provenance metadata: retained chime exchanges
    // written before the conversion still carry the stored system role.
    if (e.role === "system") {
      msg.role = "user";
      msg.metadata = e.metadata ?? { sourceRole: "system", kind: "chime-exchange" };
    } else if (e.metadata) {
      msg.metadata = e.metadata;
    }
    if (images.length > 0 || reactionParts.length > 0) {
      const parts = msg.content as ContentPart[];
      if (body.length > 0) parts.push({ type: "text", text: body });
      for (const img of images) parts.push({ type: "image_url", image_url: { url: img.url } });
      parts.push(...reactionParts);
    }
    if (e.reasoning !== undefined && e.reasoning.length > 0) msg.reasoningContent = e.reasoning;
    if (e.toolCalls !== undefined && e.toolCalls.length > 0) msg.toolCalls = e.toolCalls;
    out.push(msg);
  }
  return out;
}

/** Signed CDN URL refreshes do not change an attachment's immutable identity. */
function attachmentPromptKey(
  attachments: MessageAttachmentLike[],
  opts: Pick<ContextOptions, "enableImages" | "imagesMaxBytes" | "enableFileContents" | "fileContentsMaxBytes" | "imageFetch" | "fileFetch">,
): string {
  return JSON.stringify([1, opts.enableImages, opts.imagesMaxBytes, opts.enableFileContents, opts.fileContentsMaxBytes,
    !!opts.imageFetch, !!opts.fileFetch, attachments.map((att) => {
      return [attachmentIdentity(att.url), att.name, att.size, att.contentType];
    })]);
}
