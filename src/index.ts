import { snapshotReactions } from "./bot/reactions.js";
import { randomUUID } from "node:crypto";
import { ChannelType, type GuildTextBasedChannel, type Message, type PartialMessage } from "discord.js";
import { recordTurn } from "./bot/turn-record.js";
import { createDiscordClient } from "./bot/client.js";
import { buildChannelContext, compactChannelContext, refreshChannelIdentity, prefixEndIndex, mergeDiscordHistory, syncMessageUpdate, toMessageLike, toSeedEntry, type ContextOptions } from "./bot/context.js";
import { CHIME_TOOL_SPEC, executeReplyChime, chimeTools, decideChime, formatChimeNo, type ChimeDecision } from "./bot/chime.js";
import { chimeReplyChat, interruptionContinuationInstruction } from "./bot/chime-reply.js";
import { MessageGate, type GateMessage } from "./bot/gate.js";
import { MessageObservations } from "./bot/observations.js";
import { QueueStore, type TurnRequest } from "./bot/queue.js";
import { fetchFreshMessages, reconcileMessageIds } from "./bot/refresh.js";
import { ChannelActivity } from "./bot/quiet.js";
import { CLEAR_CONFIRMATION, isClearCommand, isMentionOf, isTrackable, replaceMention } from "./bot/router.js";
import { ROUND_LIMIT_NOTE } from "./bot/ui-lines.js";
import { ResponseWriter, SAFE_MENTIONS, type PartialGeneration, type PostedReply } from "./bot/writer.js";
import { LlmClient, InterruptedError, isInterruptedError, isTruncatedResponseError, systemInstructionMessage, type ChatMessage } from "./llm/client.js";
import { ChatPersistence } from "./llm/persist.js";
import { ConversationArchive } from "./llm/archive.js";
import { archiveChat } from "./llm/archived-chat.js";
import { archiveAttachments } from "./bot/attachment-store.js";
import { ArchiveAttachmentCapture } from "./bot/archive-capture.js";
import { WORKSPACE_ATTACHMENT_MAX_BYTES, WORKSPACE_ATTACHMENT_TIMEOUT_MS, WorkspaceAttachmentCapture } from "./bot/workspace-capture.js";
import { humanBytes } from "./bot/images.js";
import { captureCatchup, coveredDiscordCursor } from "./bot/catchup.js";
import { archiveTools } from "./tools/archive.js";
import { recoverTurns } from "./llm/recovery.js";
import {
  compareDiscordIds,
  ChannelContextStore,
  contextWindowFromOverflowError,
  isContextOverflowError,
  requestTokensFromOverflowError,
  ChannelContext,
} from "./llm/context.js";
import { COMPACT_OUTPUT_RESERVE_TOKENS, LlamaMetrics, TurnTokens, deriveCompactionBudget, type ChatFn } from "./llm/metrics.js";
import { loadConfig } from "./config.js";
import { errMsg, log } from "./log.js";
import { activityLines } from "./tools/activity.js";
import { buildTools } from "./tools/index.js";
import { connectMcpServers } from "./tools/mcp.js";
import { runToolTurn, type ToolRound, type ToolTurnOutcome } from "./tools/loop.js";

/**
 * True when a model failure is a response cut off before any answer text
 * (finish_reason: length) rather than the endpoint's context-overflow
 * rejection. Both mean "the generation ran out of room" and take the same
 * recovery route, but only an overflow rejection carries the window in its
 * message — a cut-off reports what the request consumed instead.
 */
function isCutOff(err: unknown): boolean {
  return isTruncatedResponseError(err) && !isContextOverflowError(err);
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  let stopping = false;
  const activeTurns = new Set<Promise<void>>();
  log.info(
    "config loaded:",
    cfg.discord.guildId !== "" ? `guild=${cfg.discord.guildId}` : "guilds=all",
    `model=${cfg.model.name}`,
    `compatibility=${cfg.model.compatibility}`,
    `endpoint=${cfg.model.apiUrl}`,
    `stream=${cfg.model.stream}`,
    `prompt-cache=${cfg.model.disablePromptCache ? "disabled" : "endpoint default"}`,
    `images=${cfg.model.enableImages}`,
    `files=${cfg.model.enableFileContents}`,
    `window=${cfg.model.contextMaxMessages}`,
    `compaction=on (budget ${cfg.model.compactionAuto ? `auto, fallback ${cfg.model.compactionMaxTokens}` : cfg.model.compactionMaxTokens} tokens, keep ${cfg.model.compactionKeepMessages})`,
    `store=${cfg.model.chatsFile}`,
    `metrics=${cfg.model.metricsEnabled ? cfg.model.metricsUrl : "off"}`,
    `stable=${cfg.discord.messageStableMs}ms`,
    `chime=${cfg.discord.chimeEnabled ? "on" : "off"}`,
  );

  const client = createDiscordClient();
  const llm = new LlmClient({
    apiUrl: cfg.model.apiUrl,
    apiKey: cfg.model.apiKey,
    model: cfg.model.name,
    stream: cfg.model.stream,
    disablePromptCache: cfg.model.disablePromptCache,
    timeoutMs: cfg.model.timeoutMs,
    compatibility: cfg.model.compatibility,
    temperature: cfg.model.temperature,
    topP: cfg.model.topP,
    topK: cfg.model.topK,
    chatTemplateKwargs: cfg.model.chatTemplateKwargs,
  });
  // The per-channel contexts are persisted to disk after every change (see
  // ChatPersistence): the full history — every message, the model's replies,
  // its reasoning, its tool calls and the tool results — so a restart
  // resumes each conversation exactly where it left off instead of
  // re-seeding the channel's last-N text (which would lose the reasoning
  // and tool activity). A channel with a persisted context never re-seeds.
  const persistence = new ChatPersistence(cfg.model.chatsFile);
  const archive = new ConversationArchive(cfg.model.archiveDir, (error) => {
    // Continuing would allow unrecorded side effects. Already committed
    // events are durable; unfinished operations are identified on restart.
    log.error(error.message);
    process.exit(1);
  }, true);
  log.info(`durable archive: ${cfg.model.archiveDir}`);
  const attachmentCapture = new ArchiveAttachmentCapture(archive, {
    enabled: cfg.model.archiveAttachmentsEnabled,
    maxBytes: cfg.model.archiveAttachmentMaxBytes,
    maxPerMessage: cfg.model.archiveAttachmentsMaxPerMessage,
    timeoutMs: cfg.model.archiveAttachmentTimeoutMs,
  }, (error) => log.warn(`archive attachment capture: ${errMsg(error)}`));
  // Every committed trackable message's attachments — any type — are saved
  // to the file workspace under their original names (collisions get
  // Discord-style " (2)" suffixes), so shared files survive past the CDN
  // URL expiry and are available to the file/shell tools. Background and
  // best-effort: a missing workspace or a failed download is a log line,
  // never a crash (see bot/workspace-capture.ts).
  const workspaceCapture = new WorkspaceAttachmentCapture(
    {
      workspace: cfg.tools.file.workspace,
      maxBytes: WORKSPACE_ATTACHMENT_MAX_BYTES,
      timeoutMs: WORKSPACE_ATTACHMENT_TIMEOUT_MS,
    },
    (result) => {
      for (const saved of result.saved) {
        log.info(`saved attachment "${saved.attachment.name}" to the workspace: ${saved.file} (${humanBytes(saved.bytes)})`);
      }
      for (const skipped of result.skipped) {
        log.warn(`attachment "${skipped.attachment.name}" not saved to the workspace: ${skipped.reason}`);
      }
    },
    (error) => log.warn(`workspace attachment save failed: ${errMsg(error)}`),
  );
  if (archive.recoveredTail) log.warn(`quarantined incomplete archive tail: ${archive.recoveredTail}`);
  const incomplete = archive.incomplete();
  if (incomplete.tools.length || incomplete.requests.length || incomplete.turns.length) {
    log.warn(`archive recovery: ${incomplete.tools.length} indeterminate tool execution(s), ${incomplete.requests.length} unfinished request(s), ${incomplete.turns.length} unfinished turn(s); no automatic replay`);
    archive.record("recovery.observed", {}, incomplete);
  }
  const contexts = new ChannelContextStore((channelId, context) => {
    archive.record("context.checkpoint", { channelId }, context.serialize());
    persistence.save(channelId, context);
  });
  const savedContexts = persistence.load();
  const archivedContexts = archive.restoreContexts();
  for (const [channelId, data] of savedContexts) {
    if (!archivedContexts.has(channelId)) {
      archive.record("migration.context", { channelId }, data);
      const sanitized = ChannelContext.restore(data).serialize();
      archive.record("context.checkpoint", { channelId }, sanitized);
      archivedContexts.set(channelId, sanitized);
    }
  }
  for (const [channelId, data] of archivedContexts) {
    if (data !== null) contexts.restore(channelId, data);
    else persistence.remove(channelId);
  }
  const recoveredTurns = recoverTurns(archive, contexts);
  if (recoveredTurns) log.info(`restored ${recoveredTurns} interrupted turn(s) from the archive without replay`);
  const catchupBoundaries = archive.catchupCursors();
  for (const channelId of archivedContexts.keys()) {
    if (!catchupBoundaries.has(channelId)) catchupBoundaries.set(channelId, null);
  }
  // Release startup-only copies once working contexts and cursors are restored.
  savedContexts.clear();
  archivedContexts.clear();
  // Persist the old boundary before any new gateway messages can advance
  // the observed cursor; a crash during catch-up must not skip the gap.
  for (const [channelId, after] of catchupBoundaries) archive.record("catchup.started", { channelId }, { after });
  const liveMessageIds = new Set<string>();
  // IDs whose current state this process has observed since the last gateway
  // (re)connection — a gateway event or a REST verification. Only settled IDs
  // may skip the pre-turn REST reconcile; a gateway disconnect un-settles
  // them all, so events missed while disconnected surface as edits (synced)
  // or 10008s (deleted) on the next reconcile.
  const settledIds = new Set<string>();
  const messageObservations = new MessageObservations();
  const noteLiveMessage = (id: string): void => {
    liveMessageIds.add(id);
    settledIds.add(id);
    messageObservations.note(id);
  };
  const deletedChannelIds = new Set<string>();
  const refreshCursors = new Map<string, string | null>();
  const catchups = new Map<string, Promise<void>>();
  const ensureCatchupBoundary = (channelId: string): void => {
    if (!catchupBoundaries.has(channelId)) {
      catchupBoundaries.set(channelId, null);
      archive.record("catchup.started", { channelId }, { after: null });
    }
  };
  const archiveMessage = (message: Message | PartialMessage, source: string): void => {
    const channelId = message.channelId;
    ensureCatchupBoundary(channelId);
    archive.record("discord.message", { channelId, messageId: message.id }, {
      source,
      channel: { id: channelId, guildId: message.guildId,
        name: "name" in message.channel ? message.channel.name : null },
      displayName: message.member?.displayName ?? message.author?.username,
      message: message.toJSON(),
    });
    attachmentCapture.observe({ channelId, messageId: message.id }, [...message.attachments.values()].map(a => ({
      url: a.url, name: a.name, size: a.size, contentType: a.contentType ?? null,
    })));
  };
  const captureChannel = (channel: GuildTextBasedChannel): Promise<void> => {
    const existing = catchups.get(channel.id);
    if (existing) return existing;
    ensureCatchupBoundary(channel.id);
    const task = (async (): Promise<void> => {
      const context = contexts.get(channel.id);
      refreshChannelIdentity(context, channel);
      const retainedIds = context.snapshot().flatMap((e) => e.ids);
      const after = catchupBoundaries.get(channel.id) ?? null;
      const observations = new Map<string, Message>();
      const newest = await captureCatchup(after,
        async (before) => [...(await channel.messages.fetch({ limit: 100, before, cache: false })).values()],
        (message) => {
          archiveMessage(message, "catchup");
          observations.set(message.id, message);
          settledIds.add(message.id);
        });
      // Reconcile every retained backing ID, including bot reply chunks.
      // Page observations already cover some IDs; absence is not deletion.
      // Settled IDs (observed this process since the last gateway reconnect)
      // are not re-fetched; the fetches run with bounded concurrency so a
      // fresh start over a large retained context paces at Discord's bucket
      // instead of serially.
      const liveBeforeReconcile = new Set(liveMessageIds);
      const { fetched: reconciled, deleted } = await reconcileMessageIds(
        retainedIds, observations,
        async (id) => observations.get(id) ?? await channel.messages.fetch({ message: id, force: true, cache: false }),
        {
          aborted: () => stopping || deletedChannelIds.has(channel.id),
          skip: (id) => settledIds.has(id),
        },
      );
      const reconciledIds = new Set(reconciled.keys());
      for (const [id, message] of reconciled) {
        // A gateway event that landed during the fetch owns the ID (its
        // state is newer); the commit path archives and syncs it. A stale
        // live ID (last seen before a gateway reconnect) settles here: this
        // REST snapshot is the newest observation for it.
        if (liveMessageIds.has(id) && !liveBeforeReconcile.has(id)) continue;
        settledIds.add(id);
        archiveMessage(message, "reconcile");
        observations.set(id, message);
      }
      if (stopping || deletedChannelIds.has(channel.id) || !client.user) throw new InterruptedError();
      for (const id of deleted) {
        // A gateway delete that landed during the fetch already recorded it.
        if (liveMessageIds.has(id) && !liveBeforeReconcile.has(id)) continue;
        archive.record("discord.deleted", { channelId: channel.id, messageId: id }, { source: "reconcile" });
        context.removeById(id);
      }
      const fetched = [...observations.values()].sort((a, b) => compareDiscordIds(a.id, b.id));
      for (const message of fetched) {
        // A page observation for a live ID may predate a racing gateway
        // event (the gateway already synced it, and a stale-live page
        // message is picked up by the attempt's sync). A reconcile
        // observation that was not raced by a gateway event is this
        // process's newest REST snapshot for the ID and syncs even when the
        // ID is stale-live.
        const staleReconciled = reconciledIds.has(message.id) &&
          (!liveMessageIds.has(message.id) || liveBeforeReconcile.has(message.id));
        if ((staleReconciled || !liveMessageIds.has(message.id)) && context.has(message.id)) {
          syncMessageUpdate(context, message, client.user.id, client.user.username);
        }
      }
      // A brand-new channel keeps its configured bounded seed. Restored
      // channels import the entire offline gap, regardless of the seed window.
      const history = after === null ? fetched.slice(-Math.min(cfg.model.contextMaxMessages, 100)) : fetched;
      mergeDiscordHistory(context, history.map(toMessageLike), {
        botId: client.user.id,
        botName: client.user.username,
        acceptSeed: (id) => !liveMessageIds.has(id) && !gate.isPending(id) && !archive.wasTracked(channel.id, id),
      });
      const deferredIds = fetched.filter((message) => !context.has(message.id) &&
        !archive.wasTracked(channel.id, message.id) && liveMessageIds.has(message.id) &&
        (context.getClearedAt() === null || message.createdTimestamp > context.getClearedAt()!))
        .map((message) => message.id);
      const through = coveredDiscordCursor(after, newest, deferredIds);
      // seedFrom checkpoints synchronously; finish only after history is durable.
      archive.record("catchup.finished", { channelId: channel.id }, { through });
      refreshCursors.set(channel.id, through);
      // Keep the in-process boundary in step with the durable cursor: the
      // next catch-up covers only the new gap instead of re-paginating (and
      // re-archiving) everything since the last restart.
      catchupBoundaries.set(channel.id, through);
    })();
    catchups.set(channel.id, task);
    // Drop the task on settle, not only on failure: a stale resolved task
    // would make later turns skip their catch-up (the retained-ID reconcile,
    // the boundary advance and the gap merge run once per turn).
    void task.then(
      () => { catchups.delete(channel.id); },
      () => { catchups.delete(channel.id); },
    );
    return task;
  };
  // The llama-server's own metric endpoint (GET /slots): the model side's
  // ground truth for its context window and current use. Best-effort —
  // every probe failure resolves to null and never touches a turn.
  const metrics = cfg.model.metricsEnabled
    ? new LlamaMetrics({ baseUrl: cfg.model.metricsUrl, timeoutMs: cfg.model.metricsTimeoutMs })
    : null;
  // The effective compaction budget: the configured value, or — when
  // CONTEXT_COMPACTION_MAX_TOKENS is empty (compactionAuto) — derived from
  // the llama-server's per-slot context window once a probe succeeds
  // (per-slot window minus the completion headroom; llama-server splits -c
  // across its -np slots, so a request gets one slot's window). The
  // configured value stays the fallback until the derivation happens; a
  // too-small window gives up after one warning.
  let compactionBudget = cfg.model.compactionMaxTokens;
  let compactionBudgetDerived = false;
  let compactionBudgetExhausted = false;
  const setAutoCompactionBudget = (ctxSize: number): void => {
    if (!cfg.model.compactionAuto || compactionBudgetDerived || compactionBudgetExhausted) return;
    const b = deriveCompactionBudget(ctxSize);
    if (b === null) {
      compactionBudgetExhausted = true;
      log.warn(
        `cannot derive the compaction budget from a per-slot context window of ${ctxSize} tokens (window minus ${COMPACT_OUTPUT_RESERVE_TOKENS} completion headroom is too small); keeping the fallback budget ${compactionBudget}`,
      );
      return;
    }
    compactionBudget = b;
    compactionBudgetDerived = true;
    log.info(
      `compaction budget set automatically: ${b} tokens (per-slot context window ${ctxSize} minus ${COMPACT_OUTPUT_RESERVE_TOKENS} completion headroom)`,
    );
  };
  const tools = buildTools(cfg);
  if (cfg.discord.chimeEnabled) tools.registry.register(CHIME_TOOL_SPEC, executeReplyChime);
  // MCP servers: external tool providers (a stdio process the bot spawns,
  // or a streamable-HTTP endpoint). Their tools join the same registry as
  // the in-process families; a server that cannot connect is logged and
  // skipped — it never keeps the bot from starting.
  if (cfg.tools.mcp.enabled && cfg.tools.mcp.servers.length > 0) {
    const mcpClients = await connectMcpServers(cfg.tools.mcp.servers, tools.registry, {
      timeoutMs: cfg.tools.mcp.timeoutMs,
      maxResultChars: cfg.tools.maxResultChars,
      prefixNames: cfg.tools.mcp.servers.length > 1,
    });
    tools.clients.push(...mcpClients);
  }
  if (tools.registry.size > 0) {
    log.info(
      "tools enabled:",
      tools.registry.specs().map((s) => s.name).join(", "),
      `(max ${cfg.tools.maxRounds} round(s)/turn)`,
    );
  }

  /**
   * End-of-turn token bookkeeping: report the turn's usage (the endpoint's
   * own counts, accumulated by `tokens`). Measurements are recorded at each
   * completed request, so a pre-compaction peak cannot overwrite a shrink.
   * Slots are diagnostic only: another channel/client can own their usage.
   */
  const reportTurnTokens = async (channelId: string, tokens: TurnTokens): Promise<void> => {
    const server = metrics ? await metrics.snapshot() : null;
    if (server !== null) setAutoCompactionBudget(server.ctxSize); // the automatic budget converges here if the startup probe missed the server
    if (tokens.calls === 0 && server === null) return;
    const pct =
      server !== null && server.ctxSize > 0 && server.lastRequestTokens !== null
        ? ` (${Math.round((server.lastRequestTokens / server.ctxSize) * 100)}%)`
        : "";
    const serverPart =
      server !== null ? `, server context ${server.lastRequestTokens ?? "?"}/${server.ctxSize} tokens${pct}` : "";
    if (tokens.calls > 0) {
      const cachePart = tokens.cacheCalls > 0
        ? `, prompt cache ${tokens.cachedInput}/${tokens.cacheReportedInput} input tokens reused (${tokens.cacheCalls} reporting call(s))` : "";
      log.info(
        `turn in ${channelId}: ${tokens.input} input + ${tokens.output} output tokens over ${tokens.calls} model call(s)${cachePart}${serverPart}`,
      );
    } else {
      log.info(`turn in ${channelId}: no model call ran${serverPart}`);
    }
  };

  // A new message from another user or bot cancels every model phase
  // (edits, deletions and the like restart the stillness wait but let the
  // model finish). Retrying waits for stillness and rebuilds the
  // conversation from a fresh snapshot.
  const channelActivity = new ChannelActivity();

  /**
   * One full turn for a queued turn request (a mention — which always
   * responds — or a chime, where the model first decides whether to respond
   * at all). The model's context is the channel's persistent context
   * (seeded once with the channel's last N messages, grown by every arrival,
   * compacted when it fills the token budget). The triggering message is
   * part of the context, so edits that happened while the turn was queued
   * are picked up automatically.
   *
   * The turn runs in attempts. A new message from another user or bot
   * cancels prompt processing, reasoning and reply text (edits and
   * deletions do not — the model finishes over the pre-change text and the
   * change is synced into the context for the next turn or the retry;
   * typing is not activity at all). The partial reply is withdrawn from
   * the channel, and the attempt's partial generation (the text and
   * thinking it streamed) is carried into the retried attempt's prompt as
   * an assistant message plus a meta continuation instruction (the partial
   * was never delivered; the conversation above it is the channel's current
   * state). Completed tool rounds are checkpointed under a durable attempt
   * identity, then the turn waits for stillness.
   * A newer queued mention supersedes an older mention; a newer committed
   * user entry supersedes a chime. Otherwise a fresh attempt sees updated
   * context and completed tool results without replaying earlier rounds.
   * Completed rounds remain counted against the turn's tool budget.
   * Successfully delivered answers consume queued triggers included in their
   * prompt, preventing another answer over those same messages.
   *
   * A chime turn decides over a still conversation: before the decision it
   * waits for complete stillness (no activity for DISCORD_MESSAGE_STABLE_MS,
   * the window restarting on every new change — any activity cancels the
   * pending decision and the wait starts over), and a message that commits
   * while it waited supersedes it: its own turn (queued behind this one)
   * decides over the still conversation, so a burst of messages settles
   * into one decision (the newest turn's) over what was actually said.
   */
  const runTurn = async (channelId: string, turn: TurnRequest): Promise<void> => {
    if (stopping) return;
    const context = contexts.get(channelId);
    if (!context.has(turn.id)) {
      // Deleted before its turn ran.
      log.info(`trigger ${turn.id} in ${channelId} left the channel context; skipping turn`);
      return;
    }

    // Resolve the channel (it is cached because a message just came from it).
    let channel: GuildTextBasedChannel | null = null;
    const cached = client.channels.cache.get(channelId) as GuildTextBasedChannel | null | undefined;
    if (cached && cached.isTextBased()) {
      channel = cached;
    } else {
      try {
        const fetched = (await client.channels.fetch(channelId)) as GuildTextBasedChannel;
        if (fetched.isTextBased()) channel = fetched;
      } catch {
        /* channel vanished */
      }
    }
    if (!channel) {
      log.error(`channel ${channelId} not found or not text-based; skipping turn`);
      return;
    }
    const textChannel = channel;
    try { await captureChannel(textChannel); }
    catch (err) {
      log.warn(`archive catch-up for ${channelId}: ${errMsg(err)}; skipping incomplete context, gap retained for retry`);
      return;
    }
    const turnId = randomUUID();
    archive.record("turn.started", { channelId, turnId, messageId: turn.id }, turn);

    // One token account for the whole turn: interrupted attempts consumed
    // real tokens too, so their model calls count in the turn's report.
    const tokens = new TurnTokens();
    let retainedToolRounds = 0;
    const activeExchangeIds = new Set<string>();
    // The partial generation of the last interrupted attempt (its streamed
    // reply text and partial thinking): carried into the next attempt's
    // reply prompt as an assistant message plus a meta continuation
    // instruction, so the model continues from its own interrupted answer
    // over the updated conversation instead of losing what it had said.
    let carriedPartial: PartialGeneration | null = null;

    try {
      for (let attempt = 0; ; attempt++) {
        if (stopping || deletedChannelIds.has(channelId)) return;
        const scope = { channelId, turnId, messageId: turn.id, attempt };
        const callModel: ChatFn = (msgs, cbs, t, signal, options) => {
          if (stopping) throw new Error("bot is shutting down");
          if (attemptController.signal.aborted) throw new InterruptedError();
          return llm.chat(msgs, cbs, t, signal, options);
        };
        // Per-attempt state: a fresh writer (a previous attempt's partial
        // reply has been withdrawn), a fresh activity poster, a fresh round
        // record, and a fresh abort controller — a new message from another
        // user while the attempt is running aborts its in-flight model
        // request (edits and deletions restart the stillness wait but let
        // the model finish).
        const writer = new ResponseWriter({
          channel,
          typingIntervalMs: cfg.discord.typingIntervalMs,
          throttleMs: cfg.discord.streamUpdateThrottleMs,
        });
        const attemptController = new AbortController();
        const unwatch = channelActivity.watch(channelId, () => {
          attemptController.abort();
        });
        // Every model call of the attempt goes through a tracked wrapper so
        // the endpoint's reported usage (input/output per call, largest
        // prompt) is accumulated: the turn's cost is reported at the end,
        // and the latest valid request measures the channel's context
        // for the next compaction check. The reply rounds stream into
        // the writer; the compaction summarizer and the chime decision use
        // a plain wrapper on the same account (their text is never posted).
        // A new message from another user cancels prompt processing,
        // reasoning and reply generation. Completed tools are retained
        // before a fresh attempt rebuilds the conversation; unstarted tools
        // are skipped.
        const sharedTools = cfg.discord.chimeEnabled ? chimeTools(tools.registry.specs()) : tools.registry.specs();
        const measuredReplyChat: ChatFn = tokens.track(
          (msgs, _cbs, t, signal, options) =>
            archiveChat(archive, { ...scope, purpose: cfg.discord.chimeEnabled ? "reply-candidate" : "reply", round: rounds.length }, callModel)(
              msgs,
              {
                onDelta: (d) => writer.chunk(d),
                onReasoning: cfg.discord.showReasoning ? (d) => writer.reason(d) : undefined,
              },
              t,
              signal,
              options,
            ),
          context,
        );
        const guardedReplyChat = cfg.discord.chimeEnabled
          ? chimeReplyChat(measuredReplyChat)
          : measuredReplyChat;
        const replyChat: ChatFn = async (...args) => {
          const result = await guardedReplyChat(...args);
          if (cfg.discord.chimeEnabled) {
            archive.record("reply.accepted", { ...scope, purpose: "reply", round: rounds.length }, result);
          }
          return result;
        };
        const plainChat: ChatFn = tokens.track((msgs, cbs, t, signal, options) =>
          archiveChat(archive, { ...scope, purpose: t?.some((tool) => tool.name === "chime") ? "chime" : "compaction" }, callModel)(msgs, cbs, t, signal, options), context);
        // The attempt's conversation, recorded when the attempt completes:
        // each executed round (the model's text, its reasoning, its calls,
        // the results, and the ids its narration settled to) plus the final
        // reply (its chunk ids). Recorded once — success or failure — so
        // the model's history carries the full turn, not just the final
        // reply; a pre-tool interrupted attempt records nothing.
        const rounds: ToolRound[] = [];
        const roundSettled: Array<PostedReply | null> = [];
        try {
          // Every attempt, including mentions, starts from a quiet REST snapshot.
          await channelActivity.waitForQuiet(channelId, cfg.discord.messageStableMs);
          if (attemptController.signal.aborted) throw new InterruptedError();
          const trackedIds = context.snapshot().flatMap((e) => e.ids);
          const after = refreshCursors.get(channelId) ?? null;
          archive.record("catchup.started", { channelId }, { after });
          // Settled IDs were just observed by the catch-up (or via the
          // gateway this process) — the page alone is the fresh part.
          const epochBefore = channelActivity.epochOf(channelId);
          const fresh = await fetchFreshMessages(trackedIds,
            async (before) => [...(await textChannel.messages.fetch({ limit: 100, before, cache: false })).values()],
            (id) => textChannel.messages.fetch({ message: id, force: true, cache: false }), attemptController.signal, after,
            (id) => settledIds.has(id));
          if (stopping || deletedChannelIds.has(channelId)) return;
          // A new message that raced the snapshot fires the watcher and
          // aborts the attempt; an edit, deletion or reaction that raced it
          // already synced its newer state into the context, and the
          // snapshot (taken before the gateway event) must not overwrite
          // that newer state — the tracked-ID observations are skipped this
          // attempt (the next attempt, or the gateway, carries them on).
          const raced = channelActivity.epochOf(channelId) !== epochBefore;
          if (attemptController.signal.aborted) throw new InterruptedError();
          for (const id of fresh.deleted) {
            archive.record("discord.deleted", { channelId, messageId: id }, { source: "refresh" });
            gate.drop(id);
            context.removeById(id);
            channelActivity.touch(channelId);
          }
          const refreshBot = client.user;
          if (!refreshBot) return;
          let deferred = false;
          for (const message of fresh.messages) {
            if (!context.has(message.id) && !isTrackable(message, refreshBot.id, cfg.discord.guildId)) continue;
            settledIds.add(message.id);
            if (context.has(message.id)) {
              if (raced) continue; // a gateway event is newer than this snapshot
              // Only a changed observation is new to the archive: the page
              // re-fetches the channel's newest messages on every attempt.
              if (syncMessageUpdate(context, message, refreshBot.id, refreshBot.username)) {
                archiveMessage(message, "refresh");
                channelActivity.touch(channelId);
              }
            } else {
              archiveMessage(message, "refresh");
              if (gate.isPending(message.id)) {
                gate.observe(message);
                deferred = true;
              } else if ((after === null || compareDiscordIds(message.id, after) > 0) &&
                  !archive.wasTracked(channelId, message.id) &&
                  (context.getClearedAt() === null || message.createdTimestamp > context.getClearedAt()!)) {
                gate.arrive(message);
                channelActivity.note(channelId, !message.author.bot && isMentionOf(message, refreshBot.id));
              }
            }
          }
          if (deferred) channelActivity.note(channelId);
          if (attemptController.signal.aborted) throw new InterruptedError();
          const through = coveredDiscordCursor(after, fresh.newestId, []);
          archive.record("catchup.finished", { channelId }, { through });
          refreshCursors.set(channelId, through);
          // Build the context before the typing indicator starts: it is a
          // channel fetch (+ image downloads, + one summarization call when the
          // context compacts), not the reply generation itself.
          const botUser = client.user;
          if (!botUser) {
            log.error(`turn in ${channelId}: bot user not available; skipping turn`);
            return;
          }
          const botId = botUser.id;
          // With tools enabled, the model may answer in several rounds: a round
          // that ends in tool calls streams its narration (settled in place via
          // onToolRound, so it stays above the tool-activity lines), the tools
          // run, and the next round continues with the results in context. The
          // whole turn (every round's text, reasoning, calls and results, plus
          // the final reply) is recorded in the channel context when the turn
          // ends, so the model's history is the full conversation at all times.
          // Preserve the configured master prompt verbatim across every phase.
          const systemPrompt = cfg.model.systemPrompt;
          // Shared by the first build and (after an overflow) the rebuild: same
          // window, budget, and summarizer.
          const ctxOpts: ContextOptions = {
            signal: attemptController.signal,
            attachmentStore: archiveAttachments(archive, scope),
            acceptSeed: (id) => !archive.wasTracked(channelId, id) && !gate.isPending(id) && !liveMessageIds.has(id),
            botId,
            botName: botUser.username,
            systemPrompt,
            maxMessages: cfg.model.contextMaxMessages,
            enableImages: cfg.model.enableImages,
            imagesMaxBytes: cfg.model.imagesMaxBytes,
            enableFileContents: cfg.model.enableFileContents,
            fileContentsMaxBytes: cfg.model.fileContentsMaxBytes,
            maxTokens: compactionBudget,
            keepMessages: cfg.model.compactionKeepMessages,
            compactionPrompt: cfg.model.compactionPrompt,
            summarize: async (msgs) => {
              const result = await tokens.track(archiveChat(archive, { ...scope, purpose: "compaction" }, callModel), context)(
                msgs, undefined, sharedTools, attemptController.signal,
              );
              if (result.toolCalls.length > 0) throw new Error("compaction returned tool calls instead of a summary");
              return result.content;
            },
          };
          let messages = await buildChannelContext(textChannel, context, turn.id, ctxOpts);
          if (messages === null) {
            // Deleted while queued.
            log.info(`trigger ${turn.id} in ${channelId} left the channel context; skipping turn`);
            return;
          }
          const newerMention = queues.get(channelId).newestPendingMentionAfter(turn.id, (id) => context.has(id));
          if (!turn.chime && newerMention !== null) {
            log.info(`channel ${channelId}: mention ${turn.id} superseded by ${newerMention}; the newer turn answers the full context`);
            return;
          }
          let coveredIds = context.snapshot().filter((entry) => entry.role === "user").flatMap((entry) => entry.ids);
          // Keep thoughts only for this turn's accepted decision and retained tool
          // attempts. Persisted entries remain intact; the Gemma wire profile
          // strips older thoughts without changing the archive or other models.
          const reasoningStart = (msgs: ChatMessage[]): number => {
            const entries = context.snapshot();
            const index = entries.findIndex(entry =>
              (entry.turnId?.startsWith(`${turnId}:attempt:`) ?? false) ||
              (entry.exchangeId !== undefined && activeExchangeIds.has(entry.exchangeId)));
            return index === -1 ? msgs.length : (prefixEndIndex(context, ctxOpts, index + 1) ?? msgs.length + 1) - 1;
          };
          if (turn.chime) {
            // A message that committed while the turn waited for stillness
            // (or while the context was being built) supersedes this chime:
            // its own turn is queued behind this one and decides over the
            // still conversation, so this decision is cancelled — no call,
            // no typing indicator, nothing recorded.
            const newer = context.newestUserEntryAfter(turn.id);
            if (newer !== null) {
              log.info(
                `channel ${channelId}: chime decision for message ${turn.id} cancelled — a newer message (${newer}) committed while the channel went still; its turn decides`,
              );
              return;
            }
            // Both phases receive the same full context, including the system
            // prompt, tool history, reasoning and attachments. Only the decision
            // instruction is appended, keeping the conversation prefix reusable.
            const decisionOver = async (msgs: ChatMessage[]): Promise<ChimeDecision | null> => {
              const position = context.length;
              const timestamp = Date.now();
              return decideChime(
                (m, tools, signal, options) => plainChat(m, undefined, tools, signal,
                  { ...options, reasoningFromIndex: reasoningStart(msgs) }),
                msgs,
                attemptController.signal,
                { sendTyping: () => textChannel.sendTyping(), intervalMs: cfg.discord.typingIntervalMs },
                { channelId, messageId: turn.id },
                cfg.discord.chimePrompt,
                sharedTools,
                (exchange) => {
                  if (!context.has(turn.id)) return;
                  const exchangeId = randomUUID();
                  activeExchangeIds.add(exchangeId);
                  archive.record("chime.accepted", scope, { exchangeId, messages: exchange, position, timestamp });
                  context.appendExchange(exchange, exchangeId, position, timestamp);
                  msgs.push(...exchange);
                },
              );
            };
            let decision: ChimeDecision | null;
            try {
              decision = await decisionOver(messages);
            } catch (err) {
              if (isInterruptedError(err)) throw err; // the turn handles the quiet-wait + retry
              if (!isContextOverflowError(err) && !isTruncatedResponseError(err)) throw err; // defensive: decideChime re-throws overflows and cut-offs only
              // The transcript did not fit the model's context (the channel
              // outgrew the window since the last measurement): the endpoint
              // rejected it before generating. A decision over a compacted
              // context (the older entries folded into a model-written
              // summary — the trigger protected, never folded; dropping the
              // oldest entries is the fail-safe) still decides over the
              // newest message, so compact, rebuild the transcript, and
              // retry the decision once; a second overflow falls through to
              // the silent path below.
              const window = isTruncatedResponseError(err) ? err.observedWindow : contextWindowFromOverflowError(err);
              // The context must fit the smaller of the compaction budget
              // and the window minus the completion headroom (the budget
              // alone may sit at or above the window).
              const target =
                window !== null
                  ? Math.min(compactionBudget, Math.max(window - COMPACT_OUTPUT_RESERVE_TOKENS, 128))
                  : compactionBudget;
              // compactChannelContext forgets the measurement (it described
              // the overfilled context) and drops the oldest entries when
              // the summary cannot be written.
              const compacted = await compactChannelContext(context, ctxOpts, turn.id, target);
              log.warn(
                `chime decision in ${channelId} ${isCutOff(err) ? "was cut off before any answer text (the generation ran out of room)" : `overfilled the model's context (${errMsg(err)})`}; ${compacted.compacted ? `compacted it to a summary + ${context.length} recent message(s)` : "compaction could not apply"}; retrying the decision once`,
              );
              const rebuilt = await buildChannelContext(textChannel, context, turn.id, ctxOpts);
              if (rebuilt === null) {
                log.info(`trigger ${turn.id} in ${channelId} left the channel context; skipping turn`);
                return;
              }
              // A message that committed while the decision was in flight
              // supersedes this one (its own turn decides over the still
              // conversation) — re-check after the rebuild, like after the
              // first build.
              const newerAfter = context.newestUserEntryAfter(turn.id);
              if (newerAfter !== null) {
                log.info(
                  `channel ${channelId}: chime decision for message ${turn.id} cancelled — a newer message (${newerAfter}) committed while the decision was in flight; its turn decides`,
                );
                return;
              }
              try {
                messages = rebuilt;
                coveredIds = context.snapshot().filter((entry) => entry.role === "user").flatMap((entry) => entry.ids);
                decision = await decisionOver(messages);
              } catch (err2) {
                if (isInterruptedError(err2)) throw err2;
                log.warn(
                  `chime decision in ${channelId} still ${isCutOff(err2) ? "was cut off" : "overfilled"} after compaction (${errMsg(err2)}); staying silent`,
                );
                decision = null;
              }
            }
            if (decision === null) {
              log.info(`channel ${channelId}: chime decision failed or was unusable for message ${turn.id}; staying silent`);
              return;
            }
            if (!decision.respond) {
              log.info(
                `channel ${channelId}: chime decision NO for message ${turn.id}: ${decision.reason || "(no reason given)"}`,
              );
              if (cfg.discord.showChimeNo) await textChannel.send({ content: formatChimeNo(decision.reason), allowedMentions: SAFE_MENTIONS }).catch((err) => {
                log.warn(`failed to post the chime decision: ${errMsg(err)}`);
              });
              return;
            }
          }
          if (!context.has(turn.id)) return;
          writer.start();
          const runModel = (msgs: Parameters<typeof runToolTurn>[0], carriedRounds: ToolRound[] = []): Promise<ToolTurnOutcome> => {
            // The reply request is the shared context itself: the trigger is
            // the newest user message, and completed decision exchanges stay
            // intact in history.
            if (prefixEndIndex(context, ctxOpts, turn.id) === null) throw new InterruptedError();
            // The completed rounds of this attempt, when this call is the
            // overflow retry: their conversation (text, reasoning, calls and
            // results) stays in the prompt, so the retry neither loses them
            // nor makes the model re-request the tools it already ran, and
            // the round budget accounts for them.
            const carriedCount = carriedRounds.length;
            const carriedRoundMessages: ChatMessage[] = carriedRounds.flatMap((round) => {
              const assistant: ChatMessage = { role: "assistant", content: round.content, toolCalls: round.calls };
              if (round.reasoning !== undefined) assistant.reasoningContent = round.reasoning;
              return [assistant, ...round.results];
            });
            // The partial generation of an earlier, interrupted attempt of
            // this turn, when this attempt is the retry: the model's own
            // partial answer (its partial thinking travels with it as
            // reasoning_content) plus a meta instruction that keeps the
            // retry locked in with reality — the partial was withdrawn and
            // never delivered, the conversation above it is the channel's
            // current state, and the reply now generated is posted fresh
            // and must stand on its own.
            const carried: ChatMessage[] = carriedPartial === null ? [] : [
              {
                role: "assistant",
                content: carriedPartial.text,
                ...(carriedPartial.reasoning !== undefined ? { reasoningContent: carriedPartial.reasoning } : {}),
              },
              systemInstructionMessage("interruption-continuation", interruptionContinuationInstruction()),
            ];
            const replyMessages: ChatMessage[] = [
              ...msgs, ...carried, ...carriedRoundMessages,
            ];
            return runToolTurn(replyMessages, {
              chat: (m, callbacks, t, signal) => replyChat(m, callbacks, t, signal,
                { reasoningFromIndex: reasoningStart(msgs) }),
              registry: tools.registry,
              maxRounds: Math.max(0, cfg.tools.maxRounds - retainedToolRounds - carriedCount),
              signal: attemptController.signal,
              interruptSignal: attemptController.signal,
              observeTools: (round) => {
                if (stopping) throw new Error("bot is shutting down");
                return archiveTools(archive, { ...scope, round: round + carriedCount });
              },
              onToolRound: async () => {
                roundSettled.push(await writer.discard());
              },
              onToolCalls: async (calls) => {
                if (!cfg.discord.showToolActivity) return;
                // Every call of the turn lands in the writer's one shared
                // activity message (the first line posts it, later rounds
                // edit it in place — interleaved with the thinking lines in
                // the order they happened). The calls and results are
                // recorded in the channel context when the turn ends
                // (onRoundComplete), so the model's history keeps them. The
                // local chime call is not activity (its arguments are the
                // model's own deliberation) and gets no line — see
                // activityLines.
                await writer.appendActivityLines(activityLines(calls));
              },
              onRoundComplete: (round) => {
                archive.record("round.finished", { ...scope, round: rounds.length }, { round, delivery: roundSettled[rounds.length] ?? null });
                rounds.push(round);
              },
            });
          };
          let outcome: ToolTurnOutcome;
          try {
            outcome = await runModel(messages);
          } catch (err) {
            // The request did not fit the model's context: the endpoint
            // rejected it before generating — or the generation was cut off
            // before any answer text (finish_reason: length), the same lack of
            // room reported after the fact, with the request's own consumed
            // tokens as the window. Main route: compact the context
            // — fold the older entries into a model-written summary (the
            // mention protected, never folded). The summary call fits
            // whenever only the turn's live prompt overfilled the window
            // (the stored context alone is below it), and the rebuilt
            // context leaves room for the carried rounds. Dropping the
            // oldest entries without a summary is the fail-safe: applied
            // inside compactChannelContext when compaction cannot apply,
            // and below when the compacted retry overfills anyway. A second
            // overflow (e.g. the mention alone is too big) is a clear error
            // on the path below.
            if (!isContextOverflowError(err) && !isTruncatedResponseError(err)) throw err;
            const window = isTruncatedResponseError(err) ? err.observedWindow : contextWindowFromOverflowError(err);
            // The context must fit the smaller of the compaction budget and
            // the window minus the completion headroom — the budget alone may
            // sit at or above the window (a manual value, or the fallback
            // before the automatic budget was derived).
            const target =
              window !== null
                ? Math.min(compactionBudget, Math.max(window - COMPACT_OUTPUT_RESERVE_TOKENS, 128))
                : compactionBudget;
            if (rounds.length > 0) {
              // Tools have executed: the channel's measurement is the last
              // completed mid-turn call, whose prompt already carried the
              // earlier rounds — letting it feed the gap adjustment would
              // leave the newest round unaccounted for and the retry would
              // overflow again. Forget it, so the compaction's fail-safe
              // falls back to the error's own request count (the endpoint's
              // count of this very overfilled prompt: the base plus every
              // executed round).
              context.invalidateMeasurement();
            }
            // compactChannelContext forgets the measurement (it described the
            // overfilled context) and drops the oldest entries when the
            // summary cannot be written.
            const compacted = await compactChannelContext(context, ctxOpts, turn.id, target);
            log.warn(
              `turn in ${channelId} ${isCutOff(err) ? "had its answer cut off before any text (the generation ran out of room)" : `overfilled the model's context (${errMsg(err)})`}; ${compacted.compacted ? `compacted it to a summary + ${context.length} recent message(s)` : "compaction could not apply"}; retrying once${rounds.length > 0 ? ` with the ${rounds.length} completed tool round(s) carried in the prompt` : ""}`
            );
            const rebuilt = await buildChannelContext(textChannel, context, turn.id, ctxOpts);
            if (rebuilt === null) {
              log.info(`trigger ${turn.id} in ${channelId} left the channel context; skipping turn`);
              return;
            }
            coveredIds = context.snapshot().filter((entry) => entry.role === "user").flatMap((entry) => entry.ids);
            try {
              // The executed rounds (when any) stay in the retry's prompt, so
              // the model sees its own results and does not re-run the tools.
              outcome = await runModel(rebuilt, rounds);
            } catch (err2) {
              if (isCutOff(err2)) {
                // The compacted retry was cut off too. Compacting further is
                // guesswork — the cause may be a completion cap rather than
                // the context — so stop here instead of dropping history for
                // it; the completed rounds stay archived.
                throw new Error(
                  `the model's answer was cut off again after compaction${rounds.length > 0 ? "; the completed tool results were retained" : ""}`,
                );
              }
              if (!isContextOverflowError(err2)) throw err2;
              // Fail-safe: the compacted (or trimmed) context still
              // overfilled the window — drop the oldest entries without a
              // summary (the mention protected, the summary a last resort),
              // gap-adjusted by the retry's own reported size, and retry
              // once more.
              const window2 = contextWindowFromOverflowError(err2);
              const target2 =
                window2 !== null
                  ? Math.min(compactionBudget, Math.max(window2 - COMPACT_OUTPUT_RESERVE_TOKENS, 128))
                  : compactionBudget;
              context.emergencyShrink(
                turn.id,
                target2,
                systemPrompt,
                cfg.model.contextMaxMessages,
                cfg.model.enableFileContents ? cfg.model.fileContentsMaxBytes : undefined,
                requestTokensFromOverflowError(err2),
              );
              log.warn(
                `turn in ${channelId} still overfilled the model's context after compaction (${errMsg(err2)}); dropped the oldest messages to fit ~${target2} tokens and retrying once`,
              );
              const shrunk = await buildChannelContext(textChannel, context, turn.id, ctxOpts);
              if (shrunk === null) {
                log.info(`trigger ${turn.id} in ${channelId} left the channel context; skipping turn`);
                return;
              }
              coveredIds = context.snapshot().filter((entry) => entry.role === "user").flatMap((entry) => entry.ids);
              try {
                outcome = await runModel(shrunk, rounds);
              } catch (err3) {
                if (isCutOff(err3)) {
                  throw new Error(
                    `the model's answer was cut off again after the shrink${rounds.length > 0 ? "; the completed tool results were retained" : ""}`,
                  );
                }
                if (isContextOverflowError(err3)) {
                  throw new Error(
                    `the turn still overfilled the model's context after the shrink (${errMsg(err3)})${rounds.length > 0 ? "; the completed tool results were retained" : ""}`,
                  );
                }
                throw err3;
              }
            }
          }
          if (outcome.toolRounds > 0) {
            log.info(`turn in ${channelId} used ${outcome.toolRounds} tool round(s)`);
          }
          const finalText =
            outcome.exhausted && outcome.content.trim() === ""
              ? ROUND_LIMIT_NOTE
              : outcome.content;
          if (attemptController.signal.aborted) throw new InterruptedError();
          const posted = await writer.finish(finalText);
          archive.record("discord.delivery", scope, { posted, raw: finalText, reasoning: outcome.reasoning });
          if (context.has(turn.id)) recordTurn(turnId, context, rounds, roundSettled, posted, outcome.reasoning, finalText);
          if (posted && finalText.trim() && !outcome.exhausted) queues.get(channelId).discardCovered(coveredIds);
          break; // the attempt completed: the turn is done
        } catch (err) {
          if (isInterruptedError(err) || (attemptController.signal.aborted && rounds.length > 0)) {
            // Persist completed work before rebuilding; the next attempt sees
            // these results and can continue without replaying executed tools.
            if (rounds.length > 0 && context.has(turn.id)) {
              recordTurn(`${turnId}:attempt:${attempt}`, context, rounds, roundSettled, null);
              retainedToolRounds += rounds.length;
            }
            // Withdraw the partial reply text (capturing the attempt's
            // partial generation, carried into the retry's prompt) and wait
            // for every pending message to stabilize before deciding whether
            // a newer turn supersedes this one or it should continue over
            // freshly built context.
            const carried = await writer.interrupt();
            // Keep the most recent partial that was actually produced: an
            // attempt interrupted before it streamed anything contributes no
            // partial, and overwriting with null would lose text the model had
            // already written and never delivered.
            if (carried !== null) carriedPartial = carried;
            log.info(
              `turn in ${channelId}: interrupted by channel activity (attempt ${attempt + 1})${carried ? " — the partial generation is carried into the retry" : ""}; waiting for the channel to go quiet (${cfg.discord.messageStableMs}ms)`,
            );
            await channelActivity.waitForQuiet(channelId, cfg.discord.messageStableMs);
            if (!context.has(turn.id)) {
              log.info(
                `trigger ${turn.id} in ${channelId} left the channel context while the turn waited for the channel to go quiet; skipping turn`,
              );
              break;
            }
            // The interrupted turn's fate — it is never completed later as a
            // stale turn; the model responds to the newest information
            // through the turn that answers the channel's newest state:
            //   superseded -> discarded (completed work is retained). A chime turn is
            //   superseded by any newer committed user entry (the newer
            //   message's own turn decides over the still conversation); a
            //   mention turn by a newer pending mention turn (it always
            //   responds, over a context that carries everything). A newer
            //   ambient message does NOT supersede a mention turn: with
            //   chime off it queued no turn, and with chime on its decision
            //   may stay silent — the mention must still be answered.
            //   not superseded -> retried. The interruption always comes
            //   from a new message (edits and deletions no longer
            //   interrupt); a mention turn is not superseded by a newer
            //   ambient message, so the mention must still be answered:
            //   the next attempt's freshly built context carries everything
            //   that arrived or changed while we waited.
            const supersededBy = turn.chime
              ? context.newestUserEntryAfter(turn.id)
              : queues.get(channelId).newestPendingMentionAfter(turn.id, (id) => context.has(id));
            if (supersededBy !== null && context.has(supersededBy)) {
              log.info(
                `turn in ${channelId}: superseded by a newer ${turn.chime ? "message" : "mention"} (${supersededBy}) while the attempt was interrupted; discarding the turn — the newer turn responds to the newest information`,
              );
              return;
            }
            log.info(
              `turn in ${channelId}: no newer turn supersedes it; retrying with a freshly built context (attempt ${attempt + 2})`,
            );
            continue; // next attempt: a fresh context, a fresh prompt
          }
          log.error(`turn failed in channel ${channelId}: ${errMsg(err)}`);
          const posted = await writer.reportError(err);
          archive.record("turn.failed", scope, { error: errMsg(err), posted });
          if (context.has(turn.id)) recordTurn(turnId, context, rounds, roundSettled, posted, undefined, posted?.text ?? "");
          break;
        } finally {
          unwatch();
        }
      }
    } finally {
      archive.record("turn.finished", { channelId, turnId, messageId: turn.id }, {});
      await reportTurnTokens(channelId, tokens);
    }
  };

  /** The channel's context store, if the channel is tracked at all. */
  const conversationFor = (channelId: string): ChannelContext | null => {
    return contexts.has(channelId) ? contexts.get(channelId) : null;
  };

  const queues = new QueueStore({ runTurn: async (channelId, turn) => {
    const task = runTurn(channelId, turn);
    activeTurns.add(task);
    try { await task; } finally { activeTurns.delete(task); }
  } });

  /**
   * Commit a stable trackable message (it has been unchanged for
   * DISCORD_MESSAGE_STABLE_MS): `!clear` resets the channel's model context
   * (only humans may issue it — other bots are tracked now, so a bot posting
   * the command is just context; the command itself is neither tracked nor
   * answered, and a bot mention alongside it is swallowed too), otherwise the
   * message enters the context (humans and other bots alike — bot authors
   * are labeled "(bot)") and, when its final content mentions the bot, queues
   * a turn. With chime enabled, any message without a mention (a human's or
   * another bot's) queues a chime turn (the model decides whether to respond;
   * a NO posts the decision + reason). The checks run on
   * the final (stable) content: an edit that adds a mention before
   * stabilization queues the turn; one that removes it does not.
   */
  const commitArrival = (message: GateMessage): void => {
    if (stopping) return;
    const botUser = client.user;
    if (!botUser) return;
    const botId = botUser.id;
    const channelId = message.channel?.id;
    if (!channelId) return; // the channel vanished while the message was pending
    if (!message.author) return;
    refreshChannelIdentity(contexts.get(channelId), message.channel as GuildTextBasedChannel);
    archiveMessage(message, "stable");
    if (message.attachments.size > 0) {
      // The message's attachments (any type) are saved to the file
      // workspace in the background — best-effort, never blocking the
      // commit (see WorkspaceAttachmentCapture).
      workspaceCapture.observe([...message.attachments.values()].map((a) => ({
        url: a.url, name: a.name, size: a.size, contentType: a.contentType ?? null,
      })));
    }
    if (!message.author.bot && isClearCommand(message.content, botId)) {
      archive.record("context.cleared", { channelId, messageId: message.id }, { authorId: message.author.id });
      // Drop entries + summary and suppress the startup seed: the next turn
      // starts from messages that arrive after the clear, not from the
      // channel's last-N. Mentions queued before the clear are dropped with
      // the context: their mention is no longer in it, so their turns are
      // skipped.
      contexts.get(channelId).reset();
      log.info(`channel ${channelId}: conversation reset by ${message.author.username}`);
      const channel = message.channel;
      if (channel && channel.isTextBased()) {
        channel.send({ content: CLEAR_CONFIRMATION, allowedMentions: SAFE_MENTIONS }).catch((err) => {
          log.warn(`failed to post the clear confirmation: ${errMsg(err)}`);
        });
      }
      return;
    }
    // The display name (guild nickname when set, else the global username)
    // labels this message in the context; the attachment metadata is what
    // the image parts are downloaded from at turn time. The bot flag marks
    // other bots' messages ("(bot)" label in the context).
    const name = message.member?.displayName ?? message.author.username;
    // The model's view of the message: a mention of the bot is its Discord
    // name (a mention stripped to nothing would be invisible to the model).
    const content = replaceMention(message, botId, botUser.username);
    const ctx = contexts.get(channelId);
    if (ctx.has(message.id)) {
      // The startup seed raced the stabilization: the message is already in
      // the context (with the content the API saw at seed time), so refresh
      // it in place instead of appending a duplicate entry.
      syncMessageUpdate(ctx, message, botId, botUser.username);
    } else if (ctx.snapshot().some((entry) => entry.ids.some((id) => compareDiscordIds(id, message.id) > 0))) {
      // REST can recover an older missed arrival after a newer trigger has
      // committed. Insert it chronologically, keeping tool groups together.
      const entry = toSeedEntry(toMessageLike(message), botId, botUser.username);
      if (entry) ctx.seedFrom([entry], undefined, false);
    } else {
      ctx.pushUser(
        name,
        content,
        message.id,
        message.createdTimestamp,
        [...message.attachments.values()].map((a) => ({
          url: a.url,
          name: a.name,
          size: a.size,
          contentType: a.contentType ?? null,
        })),
        message.author.bot,
        message.author.id,
      );
    }
    ctx.updateReactions(message.id, snapshotReactions(message));
    // A mention from any author (human or another bot) queues a turn that
    // always responds. With chime enabled, any other trackable message
    // (a human's or another bot's, without a mention) queues a chime turn
    // instead: the model waits for the channel to go still, then decides
    // whether to respond at all — a newer message supersedes and cancels
    // an older decision (the burst's newest turn decides), NO posts the
    // decision + reason, and a broken decision stays silent.
    if (isMentionOf(message, botId)) {
      queues.get(channelId).push({ id: message.id, chime: false });
    } else if (cfg.discord.chimeEnabled) {
      queues.get(channelId).push({ id: message.id, chime: true });
    }
  };

  /**
   * The stability gate: a trackable message is committed (tracked in the
   * context, able to queue a turn) only once it has been unchanged for
   * DISCORD_MESSAGE_STABLE_MS. Other bots stream their replies by posting a
   * message and editing it as the text arrives; without the window the model
   * would see (and be asked to answer) partial text. Edits while pending
   * restart the window, and the commit always carries the final state. A
   * message deleted while pending never commits (it was never tracked); a
   * channel delete forgets its pending messages.
   */
  const gate = new MessageGate({
    stableMs: cfg.discord.messageStableMs,
    onCommit: commitArrival,
  });

  client.once("clientReady", async () => {
    log.info(`connected as ${client.user?.tag} (id ${client.user?.id})`);
    log.info(
      cfg.discord.guildId !== ""
        ? `responding to @mentions in guild ${cfg.discord.guildId}`
        : "responding to @mentions in any text channel of any guild the bot is in",
    );
    // Capture offline gaps even in quiet channels that have no new mention.
    // One channel at a time avoids an unbounded burst of Discord requests.
    void (async () => {
      for (const channelId of catchupBoundaries.keys()) {
        if (stopping) return;
        try {
          const channel = await client.channels.fetch(channelId);
          if (channel?.type === ChannelType.GuildText && (cfg.discord.guildId === "" || channel.guildId === cfg.discord.guildId)) {
            await captureChannel(channel);
          }
        } catch (err) { log.warn(`archive catch-up for ${channelId}: ${errMsg(err)}; will retry at its next turn`); }
      }
    })();
    if (cfg.model.enableImages) {
      log.info(
        `image input enabled (png/jpeg/webp/gif, max ${cfg.model.imagesMaxBytes} bytes per image)`,
      );
    }
    if (cfg.model.enableFileContents) {
      log.info(
        `file contents enabled (non-image attachments inlined, max ${cfg.model.fileContentsMaxBytes} bytes per file)`,
      );
    }
    // Metrics on: check the llama-server is reachable, derive the automatic
    // compaction budget from its per-slot context window (llama-server
    // splits -c across its -np slots — a request gets one slot's window),
    // and check the budget is not at or above that window (requests would
    // overflow the model's context before compaction could trigger — the
    // overflow recovery would still save the turn, but avoiding it is
    // better).
    if (metrics) {
      const s = await metrics.snapshot();
      if (s === null) {
        log.warn(
          `metrics enabled but ${cfg.model.metricsUrl}/slots is not reachable; metrics stay off at runtime` +
            (cfg.model.compactionAuto
              ? ` — the automatic compaction budget keeps the fallback ${compactionBudget} until the server is reachable`
              : ""),
        );
      } else {
        log.info(
          `llama-server: ${s.slots.length} slot(s), context window ${s.ctxSize} tokens per slot` +
            (s.lastRequestTokens !== null ? `, largest recent request ${s.lastRequestTokens} tokens` : ""),
        );
        setAutoCompactionBudget(s.ctxSize);
        if (s.ctxSize > 0 && compactionBudget >= s.ctxSize) {
          log.warn(
            `compaction budget ${compactionBudget} is not below the per-slot context window ${s.ctxSize} (llama-server splits -c across its -np slots; a request gets one slot's window); compaction would trigger too late`,
          );
        }
      }
    } else if (cfg.model.compactionAuto) {
      log.warn(
        `the compaction budget is set automatically but metrics are disabled; keeping the fallback budget ${compactionBudget}`,
      );
    }
  });

  // Every trackable message (a human's or another bot's) starts its
  // stability window here; it is committed by the gate once it has been
  // unchanged for the window — see commitArrival. Without chime, ambient
  // messages never trigger a turn on their own; only ones whose final
  // content mentions the bot do. With chime enabled, every non-mention
  // message queues a turn the model may decline.
  client.on("messageCreate", (message) => {
    if (stopping) return;
    const botId = client.user?.id;
    if (!botId) return;
    if (message.channel.type === ChannelType.GuildText && (cfg.discord.guildId === "" || message.guildId === cfg.discord.guildId)) {
      noteLiveMessage(message.id);
      archiveMessage(message, "create");
    }
    if (!isTrackable(message, botId, cfg.discord.guildId)) return;
    gate.arrive(message);
    // A new message from another user is the only channel event that
    // interrupts a running turn's model request; it also restarts the
    // stillness wait (see ChannelActivity).
    const channelId = message.channel?.id;
    if (channelId) channelActivity.note(channelId, !message.author.bot && isMentionOf(message, botId));
  });

  // Edits: a message still in its stability window refreshes the gate (the
  // commit will carry the final state) — this is how other bots' streamed
  // replies complete. An already-committed message syncs the context instead
  // (see syncMessageUpdate: single-message entries take the content with the
  // bot's mention rendered as its Discord name; chunked bot replies take the
  // RAW chunk content, so the bot's
  // own final settle edit — which Discord echoes back as a messageUpdate —
  // is a no-op and only real edits change anything). Note: an edit that
  // *adds* a mention does not queue a turn; only fresh (stabilizing)
  // messages do.
  client.on("messageUpdate", (_oldMessage, message) => {
    if (stopping) return;
    const botUser = client.user;
    const botId = botUser?.id;
    if (!botId || !botUser) return;
    const channelId = message.channel?.id;
    if (!channelId) return;
    if (message.channel.type !== ChannelType.GuildText ||
      (cfg.discord.guildId !== "" && message.guildId !== cfg.discord.guildId)) return;
    noteLiveMessage(message.id);
    archiveMessage(message, "update");
    if (message.partial) {
      gate.hold(message.id);
      const task = messageObservations.fetch(message.id, () =>
        message.channel.messages.fetch({ message: message.id, force: true, cache: false }))
        .then((fresh) => {
          if (!fresh || stopping || deletedChannelIds.has(channelId)) return;
          settledIds.add(fresh.id);
          archiveMessage(fresh, "update.refresh");
          // This fetch is from the guild text channel checked above.
          if (gate.isPending(fresh.id)) gate.arrive(fresh as GateMessage);
          else {
            const conv = conversationFor(channelId);
            if (conv) syncMessageUpdate(conv, fresh, botId, botUser.username);
          }
          // An edit is not a new message: it restarts the stillness wait
          // without interrupting a running model request.
          if (fresh.author.id !== botId) channelActivity.touch(channelId);
        }).catch((err) => {
          if (stopping || deletedChannelIds.has(channelId)) return;
          if ((err as { code?: unknown }).code === 10008) {
            archive.record("discord.deleted", { channelId, messageId: message.id }, { source: "update.refresh" });
            gate.drop(message.id);
            conversationFor(channelId)?.removeById(message.id);
          } else log.warn(`could not refresh partial message update: ${errMsg(err)}`);
        });
      activeTurns.add(task);
      void task.finally(() => { activeTurns.delete(task); });
    } else if (gate.isPending(message.id)) {
      gate.arrive(message);
    } else {
      const conv = conversationFor(channelId);
      if (conv) syncMessageUpdate(conv, message, botId, botUser.username);
    }
    // An edit is a change in the channel, but not a new message: it
    // restarts the stillness wait (a chime must still decide over a still
    // conversation) without interrupting a running model request — the
    // model finishes over the pre-edit text, and the synced edit reaches
    // the context for the next turn (or the retry, when a newer message
    // interrupts the attempt). The touch comes after the gate refresh, so
    // a still-pending message commits a hair before the quiet wait can
    // resolve — the retry's context carries it.
    if (message.author?.id !== botId) {
      channelActivity.touch(channelId);
    }
  });

  // Serialize reaction REST observations per message so a later remove wins over an add.
  const reactionTasks = new Map<string, Promise<void>>();
  const reactionChanged = (message: Message | PartialMessage, source: string, userId?: string, emoji?: string): void => {
    if (stopping || message.channel.type !== ChannelType.GuildText ||
        (cfg.discord.guildId !== "" && message.guildId !== cfg.discord.guildId)) return;
    const channelId = message.channelId;
    noteLiveMessage(message.id);
    const external = userId !== client.user?.id;
    // A reaction is not a new message: it restarts the stillness wait
    // without interrupting a running model request.
    if (external) channelActivity.touch(channelId);
    archive.record("discord.reaction", { channelId, messageId: message.id }, { source, userId, emoji });
    const clearedAt = contexts.get(channelId).getClearedAt();
    const previous = reactionTasks.get(message.id) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(async (): Promise<void> => {
      const fresh = await messageObservations.fetch(message.id, () =>
        message.channel.messages.fetch({ message: message.id, force: true, cache: false }));
      if (!fresh || stopping || !client.user || deletedChannelIds.has(channelId)) return;
      const context = contexts.get(channelId);
      if (context.getClearedAt() !== clearedAt) return;
      settledIds.add(fresh.id);
      archiveMessage(fresh, source);
      // A reaction event may supersede an in-flight partial-update fetch.
      // Its complete observation must also restore text/attachments or resume
      // the held gate, so the discarded fetch cannot leave history stuck.
      gate.observe(fresh as GateMessage);
      if (context.has(fresh.id)) syncMessageUpdate(context, fresh, client.user.id, client.user.username);
      if (!context.has(fresh.id) && !gate.isPending(fresh.id) &&
          !archive.wasTracked(channelId, fresh.id) &&
          (clearedAt === null || fresh.createdTimestamp > clearedAt)) {
        const seed = toSeedEntry(toMessageLike(fresh), client.user.id, client.user.username);
        if (seed) context.seedFrom([seed], undefined, false);
      }
      context.updateReactions(fresh.id, snapshotReactions(fresh));
      if (external) channelActivity.touch(channelId);
    }).catch((err) => { log.warn(`could not refresh message reactions: ${errMsg(err)}`); });
    reactionTasks.set(message.id, task);
    activeTurns.add(task);
    void task.finally(() => {
      activeTurns.delete(task);
      if (reactionTasks.get(message.id) === task) reactionTasks.delete(message.id);
    });
  };
  client.on("messageReactionAdd", (reaction, user) => reactionChanged(reaction.message, "reaction.add", user.id, reaction.emoji.toString()));
  client.on("messageReactionRemove", (reaction, user) => reactionChanged(reaction.message, "reaction.remove", user.id, reaction.emoji.toString()));
  client.on("messageReactionRemoveEmoji", (reaction) => reactionChanged(reaction.message, "reaction.removeEmoji"));
  client.on("messageReactionRemoveAll", (message) => reactionChanged(message, "reaction.removeAll"));

  // Typing indicators are deliberately NOT activity: they do not change the
  // channel's content, and treating them as such held the stillness wait
  // (and aborted in-flight requests) for as long as anyone kept composing —
  // Discord typing indicators last minutes, so a mention could wait for
  // minutes before the first model request even went out. The message that
  // is typed interrupts the turn through its own event once it arrives
  // (messageCreate notes activity).

  // A gateway disconnect (emitted when the socket drops, before resume or
  // re-identify): events missed while disconnected are not resent, so every
  // retained ID is unsettled until the next REST reconcile re-verifies it
  // (a missed edit syncs, a missed delete 10008s).
  client.on("shardReconnecting", () => { settledIds.clear(); });

  // Deletions: drop the still-pending message (it never committed, so there
  // is nothing to remove from the context) and, wherever an entry is in the
  // context, drop it too. (A delete of any chunk of a chunked reply drops
  // the whole reply.)
  client.on("messageDelete", (message) => {
    if (stopping) return;
    const channelId = message.channel?.id;
    if (!channelId) return;
    if (message.channel.type === ChannelType.GuildText && (cfg.discord.guildId === "" || message.guildId === cfg.discord.guildId)) {
      noteLiveMessage(message.id);
      archive.record("discord.deleted", { channelId, messageId: message.id }, {});
      // A deletion is not a new message: it restarts the stillness wait
      // without interrupting a running model request.
      if (message.author?.id !== client.user?.id) channelActivity.touch(channelId);
    }
    gate.drop(message.id);
    conversationFor(channelId)?.removeById(message.id);
  });

  client.on("messageDeleteBulk", (messages, channel) => {
    if (stopping) return;
    const conv = conversationFor(channel.id);
    const deleted: string[] = [];
    for (const m of messages.values()) {
      if (channel.type === ChannelType.GuildText && (cfg.discord.guildId === "" || channel.guildId === cfg.discord.guildId)) {
        noteLiveMessage(m.id);
        archive.record("discord.deleted", { channelId: channel.id, messageId: m.id }, { bulk: true });
        if (m.author?.id !== client.user?.id) channelActivity.touch(channel.id);
      }
      gate.drop(m.id);
      deleted.push(m.id);
    }
    // One tombstone for the whole purge, not one per message: a context
    // littered with delete markers says less about the conversation than the
    // conversation itself.
    if (deleted.length > 0) conv?.removeMany(deleted);
  });

  // Renames change identity labels, not history ownership or message order.
  // Renames are not new messages: they refresh the identity label and
  // restart the stillness wait without interrupting a running model
  // request.
  client.on("channelUpdate", (_oldChannel, channel) => {
    if (stopping || channel.type !== ChannelType.GuildText || !contexts.has(channel.id)) return;
    refreshChannelIdentity(contexts.get(channel.id), channel);
    channelActivity.touch(channel.id);
  });
  client.on("guildUpdate", (_oldGuild, guild) => {
    if (stopping) return;
    for (const channel of guild.channels.cache.values()) {
      if (channel.type !== ChannelType.GuildText || !contexts.has(channel.id)) continue;
      refreshChannelIdentity(contexts.get(channel.id), channel);
      channelActivity.touch(channel.id);
    }
  });

  /**
   * Relabel one author's entries after a Discord rename. Display names are
   * captured at commit time, so without this a member who changes their guild
   * nickname keeps the old name in every entry the model has already read —
   * one person under two names, or a name pointing at the wrong person after a
   * rename. The author *id* is what matches, so no other author is touched.
   */
  const relabelAuthor = (authorId: string, name: string): void => {
    if (stopping || authorId.length === 0 || name.length === 0) return;
    let touched = 0;
    for (const channelId of contexts.channelIds()) {
      if (!contexts.has(channelId)) continue;
      if (contexts.get(channelId).renameAuthor(authorId, name) > 0) touched++;
    }
    if (touched > 0) log.info(`relabeled author ${authorId} as "${name}" in ${String(touched)} channel context(s)`);
  };
  client.on("guildMemberUpdate", (_oldMember, member) => {
    relabelAuthor(member.id, member.displayName);
  });

  // A deleted channel's context and pending messages are gone; forget them
  // (in memory and in the persistence file).
  client.on("channelDelete", (channel) => {
    if (stopping) return;
    deletedChannelIds.add(channel.id);
    // The channel is gone: a running turn must stop now, so this one
    // remains a note (its watcher aborts the in-flight request) even
    // though a deletion is not a new message.
    channelActivity.note(channel.id);
    if (archive.messageCursors().has(channel.id) || contexts.has(channel.id)) archive.record("channel.deleted", { channelId: channel.id }, {});
    contexts.clear(channel.id);
    persistence.remove(channel.id);
    gate.clearChannel(channel.id);
    channelActivity.clearChannel(channel.id);
  });

  // Lifecycle: cancel in-flight generation, destroy the client, exit cleanly.
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info(`${signal} received, shutting down`);
    gate.clear();
    channelActivity.clear();
    llm.abort();
    for (const c of tools.clients) c.abort();
    // Await active turns so completed tools get their result records. A
    // bounded deadline leaves durable starts as indeterminate, never replayed.
    const settle = async (): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...activeTurns, ...catchups.values(), attachmentCapture.stop(), workspaceCapture.stop()]),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, 30_000); }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
      await persistence.flush();
      archive.record("shutdown", {}, { signal, activeTurns: activeTurns.size });
      archive.close();
      client.destroy();
    };
    void settle().finally(() => process.exit(0));
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  await client.login(cfg.discord.token);
}

process.on("unhandledRejection", (reason) => {
  log.error("unhandled promise rejection:", reason);
});

main().catch((err) => {
  log.error("fatal:", errMsg(err));
  process.exit(1);
});
