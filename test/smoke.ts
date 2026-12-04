import { gemmaMessages, ThoughtSplitter, usesGemma4 } from "../src/llm/gemma.js";
import { MemoryTools, registerMemoryTools } from "../src/tools/memorytools.js";
import { FileTools, registerFileTools } from "../src/tools/filetools.js";
import { articleText } from "../src/tools/zim/text.js";
import { browseWiki } from "../src/tools/wiki.js";
import { snapshotReactions, reactionImageUrl, fetchReactionImage } from "../src/bot/reactions.js";
import { createDiscordClient } from "../src/bot/client.js";
import { GatewayIntentBits, Partials } from "discord.js";
import { fetchFreshMessages, RECONCILE_CONCURRENCY } from "../src/bot/refresh.js";
/**
 * Smoke tests: config parsing, the stability gate (a message commits once
 * it has been unchanged for the window), code-fence-aware chunk splitting,
 * image attachment downloads, turn-context building (the persistent
 * per-channel context: seed, growth, compaction, emergency trim) and the
 * !clear command (fresh-chat reset), queue semantics, response writer
 * behavior (incl. multi-message streaming of long replies), the tool
 * executor and tool loop, the in-process web/file/shell/zim/vault tools
 * (against a synthetic ZIM file and a synthetic notes vault built in temp
 * dirs), the LLM client (stream +
 * non-stream + tool calls + token usage + errors + multimodal wire shape)
 * against a local mock OpenAI-compatible server, the llama-server metrics
 * (the /slots probe and per-turn token accounting), and the MCP client
 * (stdio and streamable-HTTP against in-process mock servers). Run with:
 * npm test
 */
import assert from "node:assert/strict";
import { mock } from "node:test";
import { pinnedFetch } from "../src/tools/web/fetcher.js";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { ChannelType, type GuildTextBasedChannel, type Message } from "discord.js";
import { parseConfig } from "../src/config.js";
import { CLEAR_CONFIRMATION, isClearCommand, isMentionOf, isTrackable, replaceMention, replaceMentionText } from "../src/bot/router.js";
import { ChannelContext, ChannelContextStore, COMPACTION_SYSTEM_PROMPT, contextWindowFromOverflowError, estimateTokens, isContextOverflowError, requestTokensFromOverflowError, type ContextEntry } from "../src/llm/context.js";
import { ChatPersistence } from "../src/llm/persist.js";
import { ConversationArchive, type ArchiveRecord } from "../src/llm/archive.js";
import { archiveChat } from "../src/llm/archived-chat.js";
import { startInspector } from "../src/ui/server.js";
import { InteractionReader } from "../src/ui/archive-reader.js";
import { Script } from "node:vm";
import { recoverTurns } from "../src/llm/recovery.js";
import { archiveTools } from "../src/tools/archive.js";
import { archiveAttachments } from "../src/bot/attachment-store.js";
import { captureArchiveAttachments, ArchiveAttachmentCapture } from "../src/bot/archive-capture.js";
import { WorkspaceAttachmentCapture, captureWorkspaceAttachments, safeWorkspaceName, uniqueDestination } from "../src/bot/workspace-capture.js";
import { ArchiveLayout, exportArchive, archiveName, archiveTurnFolder, attachmentViewPath } from "../src/llm/archive-layout.js";
import { archiveChannelName, archiveJournalPath, archiveSystemDirectory } from "../src/llm/archive-paths.js";
import { migrateArchive } from "../src/llm/archive-migration.js";
import { captureCatchup, coveredDiscordCursor } from "../src/bot/catchup.js";
import { MessageGate, type GateMessage } from "../src/bot/gate.js";
import { MessageObservations } from "../src/bot/observations.js";
import { ChannelActivity } from "../src/bot/quiet.js";
import { chimeReplyChat } from "../src/bot/chime-reply.js";
import { executeReplyChime, chimeTools, CHIME_SYSTEM_PROMPT, CHIME_TOOL_SPEC, decideChime, formatChimeNo, type ChimeChat } from "../src/bot/chime.js";
import { InterruptedError, isInterruptedError, isTruncatedResponseError, ModelConnectionError, LlmClient, systemInstructionMessage, type ChatMessage, type ChatResult, type ToolSpec } from "../src/llm/client.js";
import { COMPACT_OUTPUT_RESERVE_TOKENS, LlamaMetrics, TurnTokens, deriveCompactionBudget, type ChatFn } from "../src/llm/metrics.js";
import { ChannelQueue, type TurnRequest } from "../src/bot/queue.js";
import { recordTurn } from "../src/bot/turn-record.js";
import { ResponseWriter, splitForDiscord } from "../src/bot/writer.js";
import { sanitizeForDiscord } from "../src/bot/format.js";
import { fetchMessageImages, isDiscordCdnUrl, type ImageFetch, type MessageAttachmentLike } from "../src/bot/images.js";
import { fetchMessageFiles, fenceFor, isProbablyText, type FileFetch } from "../src/bot/files.js";
import { buildChannelContext, compactChannelContext, refreshChannelIdentity, contextToMessages, dayMarker, mergeDiscordHistory, prefixEndIndex, syncMessageUpdate, timeLabel, toSeedEntry, nonTextExtras, mentionMaps, type ContextOptions, type MessageLike } from "../src/bot/context.js";
import { EMPTY_REPLY_NOTE, ROUND_LIMIT_NOTE, GENERATION_FAILED_NOTE, generationFailedNote, isBotUiLine } from "../src/bot/ui-lines.js";
import { ToolRegistry, executeToolCalls, parseToolArgs, argString, argOptionalString, argInt } from "../src/tools/executor.js";
import { runToolTurn, type ToolRound } from "../src/tools/loop.js";
import { formatToolCall, activityLines } from "../src/tools/activity.js";
import { buildTools } from "../src/tools/index.js";
import { connectMcpServer, connectMcpServers } from "../src/tools/mcp.js";
import { resolveUrl } from "../src/tools/web/ssrf.js";
import { FetchCache } from "../src/tools/web/cache.js";
import { extractTitle, extractContent } from "../src/tools/web/extract.js";
import { WebTools, registerWebTools } from "../src/tools/webtools.js";
import { capResult } from "../src/tools/cap.js";
import { searchDuckDuckGo, unwrapDdgHref } from "../src/tools/web/search.js";
import { resolveInWorkspace } from "../src/tools/file/paths.js";
import * as fileOps from "../src/tools/file/ops.js";
import { ShellTools, runShellCommand } from "../src/tools/shelltools.js";
import { ZimReader } from "../src/tools/zim/reader.js";
import { ZimTools, registerZimTools } from "../src/tools/zimtools.js";
import { VaultTools, registerVaultTools, VAULT_SEARCH_SPEC } from "../src/tools/vaulttools.js";
import { jsScan, scanBody, type BodyScanOutcome } from "../src/tools/vault/body.js";
import { zstdCompressSync } from "node:zlib";

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
const ticks = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await tick();
};

let checks = 0;
const ok = (name: string): void => {
  checks++;
  console.log(`  ok  ${name}`);
};

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-archive-interleaved-"));
  const archive = new ConversationArchive(dir);
  try {
    // More simultaneous captures than the descriptor limit exercise eviction/reopening.
    for (let i = 0; i < 40; i++) {
      const scope = { requestId: `r${i}` };
      archive.record("model.started", scope, {});
      archive.appendResponse(scope, Buffer.from(`first${i}`));
    }
    for (let i = 0; i < 40; i++) {
      const scope = { requestId: `r${i}` };
      archive.appendResponse(scope, Buffer.from("🌎last"));
      archive.record(i % 2 ? "model.failed" : "model.finished", scope, {});
    }
    const reader = new InteractionReader(dir);
    await reader.refresh();
    assert.equal(reader.list("", Number.MAX_SAFE_INTEGER).items[0].id, "r39");
    assert.equal(reader.list("failed", Number.MAX_SAFE_INTEGER).items.length, 20);
    for (let i = 0; i < 40; i++) {
      const detail = await reader.detail(`r${i}`) as { rawResponse: string; responseBase64: string };
      assert.equal(detail.rawResponse, `first${i}🌎last`);
      assert.deepEqual(Buffer.from(detail.responseBase64, "base64"), Buffer.from(detail.rawResponse));
    }
    const record = [...archive.records()].find(r => r.type === "model.bytes")!;
    const range = archive.readData<{ file: string }>(record);
    fs.writeFileSync(path.join(dir, range.file), "damaged");
    await assert.rejects(reader.detail("r0"), /verification|truncated/);
    ok("archive efficiency: interleaved captures survive descriptor eviction, terminal events, exact Unicode reads and later corruption checks");
  } finally { archive.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}


{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-archive-progress-"));
  const archive = new ConversationArchive(dir);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let callbacks!: import("../src/llm/client.js").StreamCallbacks;
    let reject!: (error: Error) => void;
    const chat = archiveChat(archive, {}, async (_messages, cbs) => {
      callbacks = cbs!;
      return new Promise<ChatResult>((_resolve, fail) => { reject = fail; });
    });
    const pending = chat([]);
    const checked = assert.rejects(pending, /connection lost/);
    for (let i = 0; i < 100; i++) callbacks.onDelta?.("🌎");
    callbacks.onReasoning?.("thinking");
    callbacks.onToolCallDelta?.(0, { id: "call", name: "web_", arguments: '{"q":' });
    assert.equal([...archive.records()].filter(r => r.type === "model.progress").length, 0);
    mock.timers.tick(1000);
    callbacks.onToolCallDelta?.(0, { name: "search", arguments: '"cats"}' });
    callbacks.onDelta?.("last");
    reject(new Error("connection lost"));
    await checked;
    mock.timers.tick(5000);
    const records = [...archive.records()];
    const batches = records.filter(r => r.type === "model.progress").map(r => archive.readData<import("../src/llm/archived-chat.js").ModelProgress>(r));
    assert.equal(batches.length, 2, "hundreds of fragments require only a periodic batch and a failure flush");
    assert.equal(batches.map(b => b.content).join(""), "🌎".repeat(100) + "last");
    assert.equal(batches[0].reasoning, "thinking");
    assert.equal(batches.map(b => b.toolCalls[0].name).join(""), "web_search");
    assert.equal(batches.map(b => b.toolCalls[0].arguments).join(""), '{"q":"cats"}');
    assert.equal(records.at(-1)!.type, "model.failed");
    assert.ok(!fs.existsSync(path.join(archiveSystemDirectory(dir), "responses")));
    const completed = archiveChat(archive, {}, async (_messages, cbs) => {
      cbs?.onDelta?.("done");
      return { content: "done", toolCalls: [] };
    });
    await completed([]);
    mock.timers.tick(2000);
    assert.equal([...archive.records()].filter(r => r.type === "model.progress").length, 2, "successful completion supersedes its unflushed batch");
    ok("archive: parsed output batches retain Unicode, reasoning and tool fragments, flush on failure, stop timers and omit raw capture files");
  } finally { mock.timers.reset(); archive.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-archive-bg-"));
  try {
    const first = new ConversationArchive(dir);
    // A fresh archive has no state file ("stale"): its views rebuild
    // synchronously, and only an unclean stop ("dirty") goes to the background.
    assert.equal(first.viewsReady, undefined, "a fresh archive rebuilds its views synchronously");
    first.record("discord.message", { channelId: "c1", messageId: "m1" },
      { message: { content: "hello" }, channel: { id: "c1", guildId: "g", name: "Crash" } });
    first.close(); // clean close: the views are current at the journal head
    // A crash after the clean close: the journal grows without a layout
    // finish. The child exits without close(), leaving its lock behind.
    const crashScript = `import { ConversationArchive } from ${JSON.stringify(import.meta.resolve("../src/llm/archive.js"))};
const archive = new ConversationArchive(process.argv[2]);
archive.record("discord.message", { channelId: "c1", messageId: "m2" }, { message: { content: "crashed" } });
process.exit(0);
`;
    fs.writeFileSync(path.join(dir, "crash.ts"), crashScript, { mode: 0o600 });
    const crashed = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), path.join(dir, "crash.ts"), dir],
      { encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR } });
    assert.equal(crashed.status, 0, `crash child failed: ${crashed.stdout}\n${crashed.stderr}`);
    // The next start rebuilds the lagging views in the background instead of
    // blocking the boot.
    const second = new ConversationArchive(dir);
    try {
      assert.notEqual(second.viewsReady, undefined, "a lagging layout rebuilds in the background");
      await second.viewsReady;
      const channelDirs = fs.readdirSync(path.join(dir, "channels"));
      assert.equal(channelDirs.length, 1, "the rebuild restored the channel view");
      const eventsDir = path.join(dir, "channels", channelDirs[0], "events");
      const events = fs.readdirSync(eventsDir).flatMap((f) => fs.readFileSync(path.join(eventsDir, f), "utf8"));
      assert.ok(events.some((event) => event.includes("crashed")), "the background rebuild replayed the post-crash record");
      second.close();
      const third = new ConversationArchive(dir);
      try {
        assert.equal(third.viewsReady, undefined, "a clean archive starts without a rebuild");
      } finally { third.close(); }
    } finally { second.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  ok("archive: an unclean stop rebuilds the readable views in the background");
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-discord-flow-"));
  try {
    // The flow must not inherit the developer's live .env (dotenv has already
    // loaded it into this process): start from a minimal environment and set
    // only what the entrypoint needs, so a machine with a configured bot
    // still gets hermetic flow tests.
    const cleanEnv: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "HOME", "TMPDIR", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]) {
      const value = process.env[key];
      if (value !== undefined) cleanEnv[key] = value;
    }
    const runFlow = (mode: string) => spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"),
      path.resolve("test/discord-flow.ts")], {
      cwd: dir, encoding: "utf8", timeout: 30_000,
      env: { ...cleanEnv, DISCORD_TOKEN: "fake-token", DISCORD_GUILD_ID: "guild",
        MODEL_API_URL: "http://localhost:1/v1/chat/completions", DISCORD_MESSAGE_STABLE_MS: "200",
        CHATS_FILE: path.join(dir, "chats.json"), CHATS_ARCHIVE_DIR: path.join(dir, "archive"),
        ARCHIVE_ATTACHMENTS_ENABLED: "false", MODEL_METRICS_ENABLED: "false",
        MODEL_ENABLE_IMAGES: "false", MODEL_ENABLE_FILE_CONTENTS: "false", BOT_CHIME_ENABLED: mode === "chime" || mode === "gemma" ? "true" : "false",
        WEBTOOLS_ENABLED: "false", FILETOOLS_ENABLED: "false", SHELLTOOLS_ENABLED: "false",
        ZIMTOOLS_ENABLED: "false", VAULTTOOLS_ENABLED: "false", MEMORYTOOLS_ENABLED: "false",
        CONTEXT_COMPACTION_MAX_TOKENS: "100000", MODEL_SYSTEM_PROMPT: "test prompt", FLOW_MODE: mode },
    });
    for (const mode of ["live", "restart", "chime", "chime-off", "gemma"]) {
      if (mode === "chime" || mode === "gemma") {
        fs.rmSync(path.join(dir, "chats.json"), { force: true });
        fs.rmSync(path.join(dir, "archive"), { recursive: true, force: true });
      }
      const flow = runFlow(mode);
      assert.equal(flow.status, 0, `Discord entrypoint ${mode} regression failed:\n${flow.stdout}\n${flow.stderr}\n${flow.error ?? ""}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  ok("Discord entrypoint: ordered stability, REST/reaction races, typing, interruptions, deletes, clear, paginated restart and chime enable/disable");
}

// ---------------------------------------------------------------- config --
{
  const { config, errors } = parseConfig({
    DISCORD_TOKEN: "tok",
    DISCORD_GUILD_ID: "123",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    MODEL_STREAM: "false",
    MODEL_TIMEOUT_S: "5",
    MODEL_CONTEXT_MAX_MESSAGES: "7",
    MODEL_API_KEY: "k1",
    MODEL_IMAGES_MAX_BYTES: "2048",
    MODEL_ENABLE_FILE_CONTENTS: "true",
    MODEL_FILE_CONTENT_MAX_BYTES: "500000",
    CONTEXT_COMPACTION_MAX_TOKENS: "1234",
    CONTEXT_COMPACTION_KEEP_MESSAGES: "5",
  });
  assert.deepEqual(errors, []);
  assert.equal(config.discord.token, "tok");
  assert.equal(config.discord.guildId, "123");
  assert.equal(config.model.stream, false);
  assert.equal(config.model.disablePromptCache, false);
  for (const value of ["true", "false"]) {
    const parsed = parseConfig({
      DISCORD_TOKEN: "tok", MODEL_API_URL: "http://localhost/v1/chat/completions",
      MODEL_DISABLE_PROMPT_CACHE: value,
    });
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.config.model.disablePromptCache, value === "true");
  }
  assert.ok(parseConfig({ MODEL_DISABLE_PROMPT_CACHE: "invalid" }).errors.some((e) => e.includes("MODEL_DISABLE_PROMPT_CACHE")));
  assert.equal(config.model.timeoutMs, 5000);
  assert.equal(config.model.contextMaxMessages, 7);
  assert.equal(config.model.apiKey, "k1");
  assert.equal(config.model.archiveDir, "./data/archive");
  assert.equal(config.model.archiveAttachmentsEnabled, true);
  assert.equal(config.model.archiveAttachmentMaxBytes, 25_000_000);
  const captureConfig = parseConfig({ DISCORD_TOKEN: "tok", MODEL_API_URL: "http://localhost/chat", ARCHIVE_ATTACHMENTS_ENABLED: "false",
    ARCHIVE_ATTACHMENT_MAX_BYTES: "42", ARCHIVE_ATTACHMENTS_MAX_PER_MESSAGE: "2", ARCHIVE_ATTACHMENT_TIMEOUT_S: "3" });
  assert.deepEqual(captureConfig.errors, []);
  assert.equal(captureConfig.config.model.archiveAttachmentsEnabled, false);
  assert.equal(captureConfig.config.model.archiveAttachmentMaxBytes, 42);
  assert.equal(captureConfig.config.model.archiveAttachmentsMaxPerMessage, 2);
  assert.equal(captureConfig.config.model.archiveAttachmentTimeoutMs, 3000);
  for (const name of ["ARCHIVE_ATTACHMENTS_ENABLED", "ARCHIVE_ATTACHMENT_MAX_BYTES", "ARCHIVE_ATTACHMENTS_MAX_PER_MESSAGE", "ARCHIVE_ATTACHMENT_TIMEOUT_S"]) {
    assert.ok(parseConfig({ [name]: "invalid" }).errors.some(e => e.includes(name)));
  }
  assert.equal(parseConfig({ DISCORD_TOKEN: "tok", MODEL_API_URL: "http://localhost:8080/v1/chat/completions", CHATS_ARCHIVE_DIR: "/tmp/custom-archive" }).config.model.archiveDir, "/tmp/custom-archive");
  assert.equal(config.model.enableImages, false); // default
  assert.equal(config.model.imagesMaxBytes, 2048);
  assert.equal(config.model.enableFileContents, true);
  assert.equal(config.model.fileContentsMaxBytes, 500000);
  assert.equal(config.model.compactionMaxTokens, 1234);
  assert.equal(config.model.compactionKeepMessages, 5);
  assert.equal(config.discord.typingIntervalMs, 5000); // default
  assert.equal(config.discord.streamUpdateThrottleMs, 2000); // default
  assert.equal(config.discord.showReasoning, true); // default
  assert.equal(config.discord.showToolActivity, true); // default
  assert.equal(config.discord.messageStableMs, 2000); // default
  assert.equal(config.discord.chimeEnabled, false); // default
  assert.equal(config.discord.showChimeNo, true);
  assert.equal(config.discord.chimePrompt, "");
  assert.equal(config.model.compactionPrompt, "");
  const customPrompts = parseConfig({
    DISCORD_TOKEN: "tok", MODEL_API_URL: "http://localhost/v1/chat/completions",
    BOT_CHIME_SHOW_NO: "false", BOT_CHIME_PROMPT: "Custom chime\nSecond line",
    CONTEXT_COMPACTION_PROMPT: "Custom summary",
  });
  assert.deepEqual(customPrompts.errors, []);
  assert.equal(customPrompts.config.discord.showChimeNo, false);
  assert.equal(customPrompts.config.discord.chimePrompt, "Custom chime\nSecond line");
  assert.equal(customPrompts.config.model.compactionPrompt, "Custom summary");
  const masterWhitespace = parseConfig({ DISCORD_TOKEN: "token", MODEL_API_URL: "http://localhost/chat", MODEL_SYSTEM_PROMPT: "  master\nexact  " });
  assert.deepEqual(masterWhitespace.errors, []);
  assert.equal(masterWhitespace.config.model.systemPrompt, "  master\nexact  ");
  assert.ok(parseConfig({ BOT_CHIME_SHOW_NO: "invalid" }).errors.some((e) => e.includes("BOT_CHIME_SHOW_NO")));
  ok("config: parses valid env and applies defaults");

  const { errors: badErrors } = parseConfig({
    DISCORD_TOKEN: "",
    DISCORD_GUILD_ID: "",
    MODEL_API_URL: "not a url",
    MODEL_TIMEOUT_S: "abc",
    MODEL_STREAM: "banana",
    DISCORD_SHOW_REASONING: "maybe",
    MODEL_IMAGES_MAX_BYTES: "0",
    MODEL_FILE_CONTENT_MAX_BYTES: "0",
    CONTEXT_COMPACTION_MAX_TOKENS: "abc",
  });
  assert.ok(badErrors.length >= 8, `expected >= 8 errors, got ${badErrors.length}`);
  assert.ok(badErrors.some((e) => e.includes("DISCORD_SHOW_REASONING")), `got: ${badErrors.join("; ")}`);
  assert.ok(badErrors.some((e) => e.includes("MODEL_IMAGES_MAX_BYTES")), `got: ${badErrors.join("; ")}`);
  assert.ok(badErrors.some((e) => e.includes("MODEL_FILE_CONTENT_MAX_BYTES")), `got: ${badErrors.join("; ")}`);
  assert.ok(badErrors.some((e) => e.includes("CONTEXT_COMPACTION_MAX_TOKENS")), `got: ${badErrors.join("; ")}`);
  ok("config: reports missing/invalid values");

  const { config: tc, errors: te } = parseConfig({
    DISCORD_TOKEN: "t",
    DISCORD_GUILD_ID: "g",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    WEBTOOLS_ENABLED: "true",
    WEBTOOLS_TIMEOUT_S: "12",
    WEBTOOLS_FETCH_MAX_BYTES: "2048",
    WEBTOOLS_MAX_REDIRECTS: "2",
    WEBTOOLS_CACHE_TTL_S: "60",
    WEBTOOLS_CACHE_MAX_ENTRIES: "4",
    WEBTOOLS_SEARCH_MAX_RESULTS: "3",
    FILETOOLS_ENABLED: "true",
    FILETOOLS_WORKSPACE: "/tmp/ws",
    FILETOOLS_READ_MAX_BYTES: "4096",
    SHELLTOOLS_ENABLED: "true",
    SHELLTOOLS_TIMEOUT_S: "45",
    SHELLTOOLS_MAX_OUTPUT_BYTES: "2048",
    TOOLS_MAX_RESULT_CHARS: "12345",
    TOOLS_MAX_ROUNDS: "7",
    DISCORD_SHOW_REASONING: "false",
    DISCORD_SHOW_TOOL_ACTIVITY: "false",
    DISCORD_MESSAGE_STABLE_MS: "350",
    BOT_CHIME_ENABLED: "true",
  });
  assert.deepEqual(te, []);
  assert.equal(tc.discord.showReasoning, false);
  assert.equal(tc.discord.showToolActivity, false);
  assert.equal(tc.tools.web.enabled, true);
  assert.equal(tc.tools.web.timeoutMs, 12000);
  assert.equal(tc.tools.web.fetchMaxBytes, 2048);
  assert.equal(tc.tools.web.maxRedirects, 2);
  assert.equal(tc.tools.web.cacheTtlMs, 60000);
  assert.equal(tc.tools.web.cacheMaxEntries, 4);
  assert.equal(tc.tools.web.searchMaxResults, 3);
  assert.equal(tc.tools.file.enabled, true);
  assert.equal(tc.tools.file.workspace, "/tmp/ws");
  assert.equal(tc.tools.file.readMaxBytes, 4096);
  assert.equal(tc.tools.file.writeMaxBytes, 5_000_000); // default
  assert.equal(tc.tools.shell.enabled, true);
  assert.equal(tc.tools.shell.timeoutMs, 45000);
  assert.equal(tc.tools.shell.maxOutputBytes, 2048);
  assert.equal(tc.tools.maxResultChars, 12345);
  assert.equal(tc.tools.maxRounds, 7);
  assert.equal(tc.discord.messageStableMs, 350);
  assert.equal(tc.discord.chimeEnabled, true);
  ok("config: tools section parses env and applies defaults");

  const { config: td } = parseConfig({
    DISCORD_TOKEN: "t",
    DISCORD_GUILD_ID: "g",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
  });
  assert.equal(td.tools.web.enabled, false, "web tools off by default");
  assert.equal(td.tools.file.enabled, false, "file tools off by default");
  assert.equal(td.tools.file.workspace, "./workspace");
  assert.equal(td.tools.shell.enabled, false, "shell tool off by default");
  assert.equal(td.tools.shell.timeoutMs, 30000); // default
  assert.equal(td.tools.shell.maxOutputBytes, 100_000); // default
  assert.equal(td.tools.web.searchMaxResults, 10); // default
  assert.equal(td.tools.maxResultChars, 200_000); // default
  assert.equal(td.tools.maxRounds, 5);
  assert.equal(td.model.enableImages, false, "image input off by default");
  assert.equal(td.model.imagesMaxBytes, 10_485_760); // default
  assert.equal(td.model.enableFileContents, false, "file contents off by default");
  assert.equal(td.model.fileContentsMaxBytes, 1_000_000); // default
  assert.equal(td.model.compactionMaxTokens, 4000); // default
  assert.equal(td.model.compactionKeepMessages, 20); // default
  ok("config: tools disabled by default");

  const { errors: toolErrs } = parseConfig({
    DISCORD_TOKEN: "t",
    DISCORD_GUILD_ID: "g",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    WEBTOOLS_FETCH_MAX_BYTES: "abc",
    TOOLS_MAX_ROUNDS: "0",
    TOOLS_MAX_RESULT_CHARS: "10",
  });
  assert.ok(toolErrs.some((e) => e.includes("WEBTOOLS_FETCH_MAX_BYTES")), `got: ${toolErrs.join("; ")}`);
  assert.ok(toolErrs.some((e) => e.includes("TOOLS_MAX_ROUNDS")), `got: ${toolErrs.join("; ")}`);
  assert.ok(toolErrs.some((e) => e.includes("TOOLS_MAX_RESULT_CHARS")), `got: ${toolErrs.join("; ")}`);
  ok("config: invalid tool env values rejected");

  const { config: ga, errors: gaErrors } = parseConfig({
    DISCORD_TOKEN: "t",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
  });
  assert.deepEqual(gaErrors, []);
  assert.equal(ga.discord.guildId, "", "no DISCORD_GUILD_ID -> respond in every guild");
  ok("config: DISCORD_GUILD_ID is optional (empty = any guild the bot is in)");
}

// --------------------------------------------------------- config: metrics --
{
  const { config, errors } = parseConfig({
    DISCORD_TOKEN: "tok",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    MODEL_METRICS_ENABLED: "true",
  });
  assert.deepEqual(errors, []);
  assert.equal(config.model.metricsEnabled, true);
  assert.equal(config.model.metricsUrl, "http://localhost:8080", "defaults to the chat endpoint's origin");
  assert.equal(config.model.metricsTimeoutMs, 5000); // default

  const { config: c2 } = parseConfig({
    DISCORD_TOKEN: "tok",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    MODEL_METRICS_ENABLED: "true",
    MODEL_METRICS_URL: "http://model.example:9090/",
    MODEL_METRICS_TIMEOUT_MS: "1200",
  });
  assert.equal(c2.model.metricsUrl, "http://model.example:9090/");
  assert.equal(c2.model.metricsTimeoutMs, 1200);

  const { config: c3, errors: e3 } = parseConfig({
    DISCORD_TOKEN: "tok",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
  });
  assert.equal(c3.model.metricsEnabled, false, "off by default");
  assert.equal(c3.model.metricsUrl, "http://localhost:8080", "derived even when off (the flag gates the probes)");
  assert.ok(e3.length === 0, `got: ${e3.join("; ")}`);

  const { errors: e4 } = parseConfig({
    DISCORD_TOKEN: "tok",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    MODEL_METRICS_URL: "ftp://nope",
    MODEL_METRICS_TIMEOUT_MS: "0",
  });
  assert.ok(e4.some((e) => e.includes("MODEL_METRICS_URL")), `got: ${e4.join("; ")}`);
  assert.ok(e4.some((e) => e.includes("MODEL_METRICS_TIMEOUT_MS")), `got: ${e4.join("; ")}`);
  ok("config: llama-server metrics env (defaults from the chat URL, override, validation)");

  // The compaction budget: an explicit value is used as-is; an empty
  // CONTEXT_COMPACTION_MAX_TOKENS switches to the automatic budget (derived
  // from the server's context window at startup — the fallback budget
  // applies until that happens).
  const { config: cb1 } = parseConfig({
    DISCORD_TOKEN: "tok",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
  });
  assert.equal(cb1.model.compactionAuto, false, "unset = the default explicit budget");
  assert.equal(cb1.model.compactionMaxTokens, 4000);
  const { config: cb2, errors: cb2e } = parseConfig({
    DISCORD_TOKEN: "tok",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    CONTEXT_COMPACTION_MAX_TOKENS: "",
  });
  assert.deepEqual(cb2e, []);
  assert.equal(cb2.model.compactionAuto, true, "empty = automatic");
  assert.equal(cb2.model.compactionMaxTokens, 4000, "the fallback until the window is known");
  const { config: cb3 } = parseConfig({
    DISCORD_TOKEN: "tok",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    CONTEXT_COMPACTION_MAX_TOKENS: "12345",
  });
  assert.equal(cb3.model.compactionAuto, false);
  assert.equal(cb3.model.compactionMaxTokens, 12345);
  const { errors: cb4e } = parseConfig({
    DISCORD_TOKEN: "tok",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    CONTEXT_COMPACTION_MAX_TOKENS: "10",
  });
  assert.ok(cb4e.some((e) => e.includes("CONTEXT_COMPACTION_MAX_TOKENS")), `got: ${cb4e.join("; ")}`);
  ok("config: CONTEXT_COMPACTION_MAX_TOKENS (explicit, and empty = automatic budget)");
}

// ---------------------------------------------------------------- clear --
{
  const botId = "bot1";
  assert.equal(isClearCommand("!clear", botId), true);
  assert.equal(isClearCommand("  !clear  ", botId), true, "trimmed");
  assert.equal(isClearCommand("!CLEAR", botId), true, "case-insensitive");
  assert.equal(isClearCommand("<@bot1> !clear", botId), true, "a bot mention alongside still counts");
  assert.equal(isClearCommand("!cleared", botId), false);
  assert.equal(isClearCommand("please !clear the cache", botId), false, "only the bare command");
  assert.equal(isClearCommand("!reset", botId), false);
  assert.equal(isClearCommand("", botId), false);
  ok("clear: !clear detection (trimmed, case-insensitive, bot mentions stripped)");
}

// ------------------------------------------------------------- router --
{
  const botId = "bot1";
  const fakeMsg = (guildId: string | null, channelType: number, author: { id: string; bot: boolean }): Message =>
    ({
      author,
      guild: guildId === null ? null : { id: guildId },
      channel: { type: channelType },
    }) as unknown as Message;
  const human = { id: "user1", bot: false };
  const otherBot = { id: "bot2", bot: true };
  // empty guild id: any guild's text channel is trackable, DMs are not
  assert.equal(isTrackable(fakeMsg("123", ChannelType.GuildText, human), botId, ""), true);
  assert.equal(isTrackable(fakeMsg("999", ChannelType.GuildText, human), botId, ""), true, "another guild too");
  assert.equal(isTrackable(fakeMsg(null, ChannelType.GuildText, human), botId, ""), false, "DMs are never tracked");
  // a set guild id: only that guild is trackable
  assert.equal(isTrackable(fakeMsg("123", ChannelType.GuildText, human), botId, "123"), true);
  assert.equal(isTrackable(fakeMsg("999", ChannelType.GuildText, human), botId, "123"), false, "other guilds are ignored");
  assert.equal(isTrackable(fakeMsg(null, ChannelType.GuildText, human), botId, "123"), false, "DMs are never tracked");
  // other bots' messages are trackable too (labeled "(bot)" in the context);
  // our own messages are never tracked; voice channels are ignored
  assert.equal(isTrackable(fakeMsg("123", ChannelType.GuildText, otherBot), botId, ""), true, "other bots are tracked");
  assert.equal(isTrackable(fakeMsg("123", ChannelType.GuildText, { id: botId, bot: true }), botId, ""), false, "our own messages are never tracked");
  assert.equal(isTrackable(fakeMsg("123", ChannelType.GuildVoice, human), botId, ""), false, "voice channels are ignored");
  ok("router: isTrackable (empty guild id = any guild; DMs/voice never tracked, other bots tracked)");

  // A mention queues a turn from any author — a human's or another bot's
  // (the latter is what lets a bot's streamed reply ask the LLM for more).
  const withMentions = (bot: boolean, mentioned: boolean): Message =>
    ({
      author: { id: bot ? "bot2" : "user1", bot },
      mentions: { has: (id: string) => mentioned && id === botId },
    }) as unknown as Message;
  assert.equal(isMentionOf(withMentions(false, true), botId), true, "a human mention");
  assert.equal(isMentionOf(withMentions(true, true), botId), true, "another bot's mention queues a turn too");
  assert.equal(isMentionOf(withMentions(true, false), botId), false, "no mention, no turn");
  ok("router: isMentionOf works for any author (humans and other bots alike)");

  // The model's view of a mention of the bot: the mention is replaced by
  // the bot's Discord name (an empty replacement would make the mention
  // invisible to the model — it could not tell it was mentioned).
  assert.equal(replaceMentionText("<@bot1> hello", "bot1", "Glove"), "@Glove hello");
  assert.equal(replaceMentionText("hi <@!bot1>", "bot1", "Glove"), "hi @Glove");
  assert.equal(replaceMentionText("  <@bot1>  ", "bot1", "Glove"), "@Glove", "a bare mention leaves just the name (trimmed)");
  assert.equal(replaceMentionText("<@bot1> and <@bot1> again", "bot1", "Glove"), "@Glove and @Glove again", "every mention is replaced");
  assert.equal(replaceMentionText("<@user1> hello", "bot1", "Glove"), "<@user1> hello", "other users' mentions are untouched");
  assert.equal(replaceMentionText("hi <@123> and <@!456>", "bot1", "Glove", new Map([["123", "Alice"], ["456", "Bobby"]])), "hi @Alice and @Bobby", "mentioned users resolve to their names");
  assert.equal(replaceMentionText("hello", "bot1", "Glove"), "hello", "no mention: unchanged (still trimmed)");
  ok("router: replaceMentionText replaces the bot's mention with its Discord name (@Name)");

  // The live commit path applies the same transform the seed and the edit sync
  // do: whatever Discord carries outside `content` becomes a note, so a
  // message whose embed was its whole message does not commit as nothing.
  {
    const embedMessage = {
      content: "",
      mentions: {
        users: { values: () => [{ id: "bot1", username: "Glove" }].values() },
        members: { get: () => undefined },
        roles: { values: () => [{ id: "r1", name: "admins" }].values() },
        channels: { values: () => [{ id: "c1", name: "general" }].values() },
      },
      embeds: [{ title: "Build #42", description: "passed", author: { name: "CI" } }],
    } as unknown as Message;
    const committed = replaceMention(embedMessage, "bot1", "Glove");
    assert.equal(committed, "*[embed by CI: Build #42 — passed]*", "an embed-only message commits as its note");
    const roleMessage = { content: "<@&r1> look at <#c1>", mentions: { users: { values: () => [].values() }, members: null, roles: { values: () => [{ id: "r1", name: "admins" }].values() }, channels: { values: () => [{ id: "c1", name: "general" }].values() } } } as unknown as Message;
    assert.equal(replaceMention(roleMessage, "bot1", "Glove"), "@admins look at #general");
    ok("router: the live commit renders embeds and role/channel mentions too");
  }
}

// ----------------------------------------------------------------- gate --
{
  // The stability gate, driven with an injected timer (no real sleeps): a
  // message commits exactly once, when it has been unchanged for the
  // window, carrying the latest (final) state it has seen. That is what
  // makes other bots' streamed replies (posted, then edited as the text
  // arrives) reach the LLM complete — and a mention only in the final
  // content queue exactly one turn.
  const fakeMsg = (id: string, channelId: string, content: string): GateMessage =>
    ({ id, channel: { id: channelId }, content }) as unknown as GateMessage;
  const makeTimers = () => {
    const live = new Map<number, () => void>();
    const cbs = new Map<number, () => void>();
    let seq = 0;
    const schedule = (fn: () => void, _ms: number): number => {
      const t = ++seq;
      cbs.set(t, fn);
      live.set(t, fn);
      return t;
    };
    const cancel = (t: number): void => {
      live.delete(t);
    };
    return { live, cbs, schedule, cancel };
  };

  // A fresh, unedited message commits once the window fires — and only
  // once (a stale re-firing of the timer is a no-op).
  {
    const fired: GateMessage[] = [];
    const timers = makeTimers();
    const gate = new MessageGate({
      stableMs: 2000,
      onCommit: (m) => fired.push(m),
      schedule: timers.schedule,
      cancel: timers.cancel,
    });
    const m = fakeMsg("1", "c1", "hello");
    gate.arrive(m);
    assert.equal(gate.isPending("1"), true);
    assert.equal(gate.size, 1);
    const [t0] = [...timers.live.keys()];
    timers.live.get(t0)!(); // the window elapsed with no edits
    assert.deepEqual(fired, [m], "committed exactly once, with the final state");
    assert.equal(gate.isPending("1"), false);
    assert.equal(gate.size, 0);
    timers.live.get(t0)!(); // re-firing the stale timer must not commit again
    assert.equal(fired.length, 1, "the commit is a no-op after the entry is gone");
  }
  ok("gate: a stable message commits exactly once with its final state");

  {
    const fired: string[] = [];
    const timers = makeTimers();
    const gate = new MessageGate({ stableMs: 2000, onCommit: (m) => fired.push(m.content),
      schedule: timers.schedule, cancel: timers.cancel });
    const message = fakeMsg("1", "c1", "partial");
    gate.arrive(message);
    const first = [...timers.live.keys()][0];
    gate.observe(fakeMsg("1", "c1", "partial"));
    assert.deepEqual([...timers.live.keys()], [first], "identical REST observations do not prolong stability");
    message.content = "complete";
    gate.observe(message);
    const second = [...timers.live.keys()][0];
    assert.notEqual(second, first, "a missed edit restarts stability even when Discord mutated the original object");
    timers.cbs.get(first)!();
    assert.deepEqual(fired, [], "the old timer cannot commit stale text");
    timers.cbs.get(second)!();
    assert.deepEqual(fired, ["complete"]);
  }
  ok("gate: REST observations recover missed edits without prolonging unchanged messages");

  {
    const timers = makeTimers();
    const fired: GateMessage[] = [];
    const gate = new MessageGate({ stableMs: 2000, onCommit: (m) => fired.push(m),
      schedule: timers.schedule, cancel: timers.cancel });
    const attachment = { id: "a", url: "https://cdn.discordapp.com/attachments/1/2/file.txt?ex=1&hm=old",
      name: "file.txt", size: 10, contentType: "text/plain" };
    const message = Object.assign(fakeMsg("1", "c1", "read attachment"), { attachments: [attachment] });
    gate.arrive(message);
    const original = [...timers.live.keys()][0];
    attachment.url = attachment.url.replace("ex=1&hm=old", "ex=2&hm=new");
    gate.observe(message);
    assert.deepEqual([...timers.live.keys()], [original], "CDN signatures do not extend the wait");
    attachment.name = "replacement.txt";
    gate.observe(message);
    const changed = [...timers.live.keys()][0];
    assert.notEqual(changed, original, "attachment-only edits restart stability");
    gate.hold(message.id);
    timers.cbs.get(changed)!();
    assert.deepEqual(fired, []);
    gate.observe(message);
    timers.cbs.get([...timers.live.keys()][0])!();
    assert.deepEqual(fired, [message], "a complete unchanged REST snapshot resumes a held message");
  }
  ok("gate: REST attachment changes wait again, CDN refreshes preserve stability, held observations resume");

  {
    const fired: string[] = [];
    const timers = makeTimers();
    const gate = new MessageGate({ stableMs: 2000, onCommit: (m) => fired.push(m.content),
      schedule: timers.schedule, cancel: timers.cancel });
    gate.arrive(fakeMsg("1", "c1", "old partial text"));
    gate.arrive(fakeMsg("2", "c1", "later mention"));
    const observations = new MessageObservations();
    observations.note("1");
    let releasePartial!: (message: GateMessage) => void;
    const partial = observations.fetch("1", () => new Promise<GateMessage>((resolve) => { releasePartial = resolve; }));
    const [first, second] = [...timers.live.keys()];
    gate.hold("1");
    timers.cbs.get(first)!();
    timers.cbs.get(second)!();
    assert.deepEqual(fired, [], "a held partial update blocks newer commits and invalidates its old timer");
    assert.equal(gate.isHeld("1"), true);
    observations.note("1"); // a reaction refresh overtakes the partial fetch
    const complete = await observations.fetch("1", async () => fakeMsg("1", "c1", "complete fetched text"));
    assert(complete);
    gate.arrive(complete);
    releasePartial(fakeMsg("1", "c1", "stale partial response"));
    assert.equal(await partial, null);
    assert.equal(gate.isHeld("1"), false);
    const resumed = [...timers.live.keys()].at(-1)!;
    timers.cbs.get(resumed)!();
    assert.deepEqual(fired, ["complete fetched text", "later mention"]);
    gate.hold("absent");
    assert.equal(gate.size, 0);
    ok("gate: incomplete updates hold commits until a complete snapshot resumes stability in channel order");
  }

  {
    const fired: GateMessage[] = [];
    const timers = makeTimers();
    const gate = new MessageGate({ stableMs: 2000, onCommit: (m) => fired.push(m), schedule: timers.schedule, cancel: timers.cancel });
    gate.arrive(fakeMsg("9", "c1", "earlier"));
    gate.arrive(fakeMsg("10", "c1", "@glove latest"));
    gate.arrive(fakeMsg("9", "c1", "earlier edited"));
    timers.cbs.get(2)!();
    assert.equal(fired.length, 0, "mention waits for earlier message to stabilize");
    timers.cbs.get(3)!();
    assert.deepEqual(fired.map((m) => m.content), ["earlier edited", "@glove latest"]);
    timers.cbs.get(1)!();
    assert.equal(fired.length, 2);
  }
  ok("gate: an earlier edited message commits before a newer stable mention");


  // Other bots stream their replies: posted as a placeholder, edited as the
  // text arrives. Every edit restarts the window (cancelling the old timer),
  // and the commit carries the final content — the mention only exists in
  // the final form, so it queues exactly one turn, not one per partial.
  {
    const fired: GateMessage[] = [];
    const timers = makeTimers();
    const gate = new MessageGate({
      stableMs: 2000,
      onCommit: (m) => fired.push(m),
      schedule: timers.schedule,
      cancel: timers.cancel,
    });
    const streamed = fakeMsg("9", "c1", ""); // the bot's placeholder
    gate.arrive(streamed);
    const t1 = [...timers.live.keys()][0];
    streamed.content = "Hel"; // streamed partial: the update handler refreshes
    gate.arrive(streamed);
    const t2 = [...timers.live.keys()].filter((t) => t !== t1)[0];
    streamed.content = "Hello, @glove, do the thing"; // the final edit
    gate.arrive(streamed);
    const t3 = [...timers.live.keys()].filter((t) => t !== t1 && t !== t2)[0];
    assert.equal(gate.isPending("9"), true, "still pending while it keeps being edited");
    assert.equal(timers.live.has(t1), false, "the first window was cancelled by the first edit");
    assert.equal(timers.live.has(t2), false, "the second window was cancelled by the final edit");
    assert.equal(fired.length, 0, "no partial content ever commits");
    timers.live.get(t3)!(); // the final edit's window fires: stable now
    assert.equal(fired.length, 1, "exactly one commit");
    assert.equal(fired[0], streamed);
    assert.equal(fired[0].content, "Hello, @glove, do the thing", "the commit carries the final content");
    assert.equal(gate.isPending("9"), false);
  }
  ok("gate: a streamed (edited-as-arriving) message commits once, with its final content");

  // A message deleted while pending never commits — even if its (cancelled)
  // timer fires anyway. A second drop is a no-op.
  {
    let committed = false;
    const cbs: Array<() => void> = [];
    const gate = new MessageGate({
      stableMs: 2000,
      onCommit: () => {
        committed = true;
      },
      // a no-op cancel: keep the callbacks reachable so the stale firing
      // below can prove the guard, not just the cancellation, works
      schedule: (fn) => {
        cbs.push(fn);
        return cbs.length;
      },
      cancel: () => {},
    });
    gate.arrive(fakeMsg("x", "c1", "gone soon"));
    assert.equal(gate.isPending("x"), true);
    assert.equal(gate.drop("x"), true, "a pending message is dropped");
    assert.equal(gate.drop("x"), false, "a second drop is a no-op");
    assert.equal(gate.drop("never-there"), false);
    cbs[0](); // the cancelled timer fires anyway: the guard keeps it out
    assert.equal(committed, false, "a dropped message never commits");
  }
  ok("gate: a message deleted while pending never commits");

  // Independence: messages commit individually; clearChannel forgets only
  // that channel's pending messages; clear() forgets everything.
  {
    const fired: string[] = [];
    const timers = makeTimers();
    const gate = new MessageGate({
      stableMs: 2000,
      onCommit: (m) => fired.push(m.id),
      schedule: timers.schedule,
      cancel: timers.cancel,
    });
    const a = fakeMsg("a", "c1", "A");
    const b = fakeMsg("b", "c1", "B");
    const d = fakeMsg("d", "c2", "D");
    gate.arrive(a);
    gate.arrive(b);
    gate.arrive(d);
    assert.equal(gate.size, 3);
    const [ta, _tb, td] = [...timers.live.keys()];
    timers.live.get(ta)!(); // only a's window fires
    assert.deepEqual(fired, ["a"], "each message commits on its own window");
    gate.clearChannel("c1");
    assert.equal(gate.isPending("b"), false, "b's channel was cleared");
    assert.equal(gate.isPending("d"), true, "another channel is untouched");
    gate.clear();
    assert.equal(gate.size, 0, "clear() forgets everything");
    timers.cbs.get(td)!(); // d's cancelled timer fires anyway: no commit
    assert.deepEqual(fired, ["a"], "cleared messages never commit");
  }
  ok("gate: per-message commits; clearChannel/clear forget pending messages without committing");
}

// Fresh REST observations include gaps, edits, and confirmed deletions.
{
  const observations = new MessageObservations();
  observations.note("1");
  let resolve!: (text: string) => void;
  const older = observations.fetch("1", () => new Promise<string>((done) => { resolve = done; }));
  observations.note("1");
  const newer = await observations.fetch("1", async () => "complete newer update");
  resolve("stale earlier update");
  assert.equal(await older, null);
  assert.equal(newer, "complete newer update");
  let reject!: (error: Error) => void;
  const deleted = observations.fetch("1", () => new Promise<string>((_done, fail) => { reject = fail; }));
  observations.note("1"); // deletion or another gateway event supersedes the request
  reject(Object.assign(new Error("unknown message"), { code: 10008 }));
  assert.equal(await deleted, null, "a stale REST error cannot delete a newer live entry");
  await assert.rejects(observations.fetch("1", async () => { throw new Error("forbidden"); }), /forbidden/);
  ok("observations: out-of-order partial-message fetches and stale failures cannot overwrite newer events");
}

{
  const pages: Array<string | undefined> = [];
  const fresh = await fetchFreshMessages(["1", "2", "3"], async (before) => {
    pages.push(before);
    return before ? [{ id: "3", content: "edited" }] :
      Array.from({ length: 100 }, (_, i) => ({ id: String(103 - i), content: "new" }));
  }, async (id) => {
    if (id === "1") throw Object.assign(new Error("unknown message"), { code: 10008 });
    return { id, content: "older edit" };
  });
  assert.deepEqual(pages, [undefined, "4"]);
  assert.deepEqual(fresh.deleted, ["1"]);
  assert.equal(fresh.messages[0].content, "older edit");
  assert.equal(fresh.messages[1].content, "edited");
  assert.equal(fresh.messages.length, 102);
  await assert.rejects(fetchFreshMessages(["1"], async () => [], async () => {
    throw Object.assign(new Error("forbidden"), { code: 50013 });
  }), /forbidden/);
  const abort = new AbortController();
  await assert.rejects(fetchFreshMessages([], async () => {
    abort.abort();
    return [{ id: "1" }];
  }, async (id) => ({ id }), abort.signal), InterruptedError);
  const reconcileAbort = new AbortController();
  const reconciled: string[] = [];
  await assert.rejects(fetchFreshMessages(["1", "2", "3"], async () => [], async (id) => {
    reconciled.push(id);
    reconcileAbort.abort();
    return { id };
  }, reconcileAbort.signal), InterruptedError);
  assert.deepEqual(reconciled, ["1"], "activity stops reconciliation before another REST request");
  ok("refresh: paginates gaps, reconciles edits/deletes, rejects failures and activity during fetch");
}

{
  const history = Array.from({ length: 201 }, (_, i) => ({ id: String(i + 1), content: `message ${i + 1}` }));
  const pages: Array<string | undefined> = [];
  const fresh = await fetchFreshMessages(["1", "201"], async (before) => {
    pages.push(before);
    return history.filter((m) => !before || BigInt(m.id) < BigInt(before)).slice(-100).reverse();
  }, async (id) => ({ id, content: "direct" }), undefined, "1");
  assert.deepEqual(pages, [undefined, "102", "2"]);
  assert.deepEqual(fresh.messages.map((m) => m.id), history.map((m) => m.id));
  assert.equal(fresh.newestId, "201");
  const fallback = await fetchFreshMessages(["1", "201"], async (before) =>
    history.filter((m) => !before || BigInt(m.id) < BigInt(before)).slice(-100), async (id) => ({ id, content: "direct" }));
  assert.equal(fallback.messages.length, 201, "without a cursor, the oldest retained ID protects the gap");
  ok("refresh: a new trigger cannot hide missed messages before it");

  const requested: string[] = [];
  const older = await fetchFreshMessages(history.map((m) => m.id), async () => history.slice(-100), async (id) => {
    requested.push(id);
    if (id === "2") throw Object.assign(new Error("unknown message"), { code: 10008 });
    return { id, content: id === "1" ? "old message edited offline" : "direct" };
  }, undefined, "201");
  assert.equal(requested.length, 101, "every retained ID outside the page is reconciled");
  assert.equal(older.messages[0].content, "old message edited offline");
  assert.deepEqual(older.deleted, ["2"]);
  ok("refresh: retained edits and deletions outside the latest 100 IDs are reconciled");
}

{
  const requested: string[] = [];
  const fresh = await fetchFreshMessages(["1", "2", "3"], async () => [], async (id) => {
    requested.push(id);
    return { id };
  }, undefined, null, (id) => id !== "1");
  assert.deepEqual(requested, ["1"], "only the unsettled ID is fetched");
  assert.deepEqual(fresh.deleted, []);
  assert.equal(fresh.messages.length, 1);
  ok("refresh: caller-settled IDs skip the individual reconcile fetch");
}

{
  let inFlight = 0;
  let maxInFlight = 0;
  const ids = Array.from({ length: 64 }, (_, i) => String(i + 1));
  await fetchFreshMessages(ids, async () => [], async (id) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await tick();
    inFlight -= 1;
    return { id };
  });
  assert.equal(maxInFlight, RECONCILE_CONCURRENCY, "the reconcile pool is bounded");
  ok("refresh: individual reconcile fetches are bounded in flight");
}

// ----------------------------------------------------------------- quiet --
{
  const opts: ContextOptions = {
    botId: "bot", botName: "Glove", systemPrompt: "", maxMessages: 20,
    enableImages: false, imagesMaxBytes: 1024, enableFileContents: false,
    fileContentsMaxBytes: 1024, maxTokens: 100_000, keepMessages: 10,
    summarize: async () => "unused",
  };
  const message = (id: string) => ({ id, content: "old text", createdTimestamp: Number(id),
    author: { id: "user", bot: false, username: "Alice" }, attachments: new Map(),
    reactions: { cache: new Map() } });
  let release: (messages: ReturnType<typeof message>[]) => void = () => {};
  const channel = { messages: { fetch: async () => new Promise((resolve) => {
    release = (messages) => resolve({ values: () => messages.values() });
  }) } } as unknown as GuildTextBasedChannel;
  const context = new ChannelContext();
  context.pushUser("Alice", "trigger", "1", 1, []);
  const controller = new AbortController();
  const building = buildChannelContext(channel, context, "1", { ...opts, signal: controller.signal });
  controller.abort(); // an untracked message was deleted; no context entry existed to remove
  release([message("1"), message("2")]);
  await assert.rejects(building, InterruptedError);
  assert.equal(context.has("2"), false, "a deleted untracked message is not resurrected from the stale seed");
  assert.equal(context.seeded, false, "an invalidated seed remains eligible for retry");

  const second = buildChannelContext(channel, context, "1", opts);
  const reactions = [{ id: null, emoji: "👍", name: "thumbs up", count: 3 }];
  context.updateReactions("1", reactions);
  release([message("1")]);
  await assert.rejects(second, InterruptedError);
  assert.deepEqual(context.find("1")?.reactions?.["1"], reactions, "stale REST reactions cannot overwrite a newer update");
  const retry = buildChannelContext(channel, context, "1", opts);
  release([]);
  assert.notEqual(await retry, null);
  assert.equal(context.seeded, true);
  ok("seed: activity and newer context mutations reject stale snapshots without marking coverage complete");
}

{
  // The channel-activity tracker (driven with an injected clock and sleeper
  // — no real waiting): a channel is quiet once it has been unchanged for
  // the window, a change while waiting restarts the window, and a running
  // turn watches the channel to abort its in-flight model request on a new
  // message — the only interrupting event (edits, deletions and the like
  // restart the stillness wait without interrupting, see index.ts).
  const makeClock = () => {
    let t = 1000;
    const sleepers: Array<() => void> = [];
    const now = (): number => t;
    // A sleep jumps the clock to its deadline; wake() lets the sleeper on.
    const sleep = (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        t += ms;
        sleepers.push(resolve);
      });
    const wake = (): void => {
      for (const r of sleepers.splice(0)) r();
    };
    return { now, sleep, wake };
  };

  // A change resolves once the channel stays unchanged for the window; a
  // channel with no recorded activity is already quiet.
  {
    const clock = makeClock();
    const a = new ChannelActivity({ now: clock.now, sleep: clock.sleep });
    await a.waitForQuiet("never-seen", 5000); // already quiet
    a.note("c1"); // activity at t=1000
    const p = a.waitForQuiet("c1", 5000);
    assert.equal(clock.now(), 6000, "the wait runs to the deadline (1000 + 5000)");
    await clock.wake();
    await p;
    assert.equal(clock.now(), 6000, "no further waiting once the window elapsed");
  }
  ok("quiet: the channel is quiet once it stays unchanged for the window (no-activity channels are quiet at once)");

  // Activity while waiting restarts the window from the newest change.
  {
    const clock = makeClock();
    const a = new ChannelActivity({ now: clock.now, sleep: clock.sleep });
    a.note("c1"); // activity at t=1000
    const p = a.waitForQuiet("c1", 5000); // the first window sleeps to t=6000
    a.note("c1"); // a new change while the wait is pending: the window restarts at 6000
    await clock.wake(); // the first sleep elapses; the tracker sees the newer change
    assert.equal(clock.now(), 11000, "the window restarted at the newest change (6000 + 5000)");
    await clock.wake(); // the restarted window elapses
    await p;
    assert.equal(clock.now(), 11000, "no further waiting once the window elapsed");
  }
  ok("quiet: activity while waiting restarts the window");

  // Regression pin: typing indicators used to be activity (held the wait
  // for ten seconds per event, renewed typing extended it — so a channel
  // with a composing user never went quiet and a mention could wait for
  // minutes before its first model request). The stillness wait is now held
  // ONLY by content changes: the channel is quiet exactly when it has been
  // unchanged for the stability window, nothing else can extend the wait,
  // and the tracker has no notion of typing at all.
  {
    const clock = makeClock();
    const a = new ChannelActivity({ now: clock.now, sleep: clock.sleep });
    a.note("c1"); // a content change at t=1000
    const p = a.waitForQuiet("c1", 2000);
    await clock.wake();
    await p;
    assert.equal(clock.now(), 3000, "quiet exactly at the stability window (1000 + 2000) — no other hold");
    a.note("c2");
    await a.waitForQuiet("c2", 0); // zero window: quiet immediately once the change is noted
  }
  ok("quiet: the stillness wait is held only by content changes (typing is not activity)");

  // A watcher fires on every change for its channel (a running turn uses it
  // to abort the in-flight model request); the unsubscribe stops it.
  {
    const a = new ChannelActivity();
    let fired = 0;
    const unwatch = a.watch("c1", () => fired++);
    a.note("c1");
    a.note("c2"); // another channel does not fire c1's watcher
    assert.equal(fired, 1);
    unwatch();
    a.note("c1");
    assert.equal(fired, 1, "an unwatched channel no longer fires");
    // A watcher that unsubs itself while firing does not break the loop.
    let self = 0;
    const unSelf = a.watch("c3", () => {
      self++;
      unSelf();
    });
    a.note("c3");
    assert.equal(self, 1);
  }
  ok("quiet: watchers fire per channel and unsubscribe cleanly");

  // A change that is not a new message (an edit, a deletion, a reaction, a
  // rename — touch) restarts the stillness window but does NOT fire the
  // watcher: only a new message from another user interrupts a running
  // model request. Every note and touch bumps the channel's epoch, so the
  // pre-turn refresh detects gateway activity that raced its in-flight
  // REST snapshot.
  {
    const clock = makeClock();
    const a = new ChannelActivity({ now: clock.now, sleep: clock.sleep });
    let fired = 0;
    a.watch("c1", () => fired++);
    assert.equal(a.epochOf("c1"), 0, "an unseen channel has epoch 0");
    a.touch("c1"); // a change that is not a new message at t=1000
    assert.equal(fired, 0, "a touch does not fire the watcher");
    assert.equal(a.epochOf("c1"), 1, "a touch bumps the epoch");
    const p = a.waitForQuiet("c1", 5000); // the first window sleeps to t=6000
    a.note("c1"); // a new message while the wait is pending: restart
    assert.equal(fired, 1, "a note fires the watcher");
    await clock.wake(); // the first sleep elapses; the tracker sees the newer change
    assert.equal(clock.now(), 11000, "the window restarted at the newest change (6000 + 5000)");
    await clock.wake(); // the restarted window elapses
    await p;
    a.touch("c2");
    await a.waitForQuiet("c2", 0); // zero window: quiet immediately once the change is noted
    assert.equal(a.epochOf("c2"), 1, "the epoch counts touches too");
  }
  ok("quiet: touch restarts the stillness wait without firing watchers; the epoch counts every note and touch");

  // clearChannel forgets one channel (state and watchers); clear() forgets
  // everything (a deleted channel's turn must not keep waiting).
  {
    const clock = makeClock();
    const a = new ChannelActivity({ now: clock.now, sleep: clock.sleep });
    a.note("c1");
    a.note("c2");
    a.clearChannel("c1");
    await a.waitForQuiet("c1", 5000); // forgotten: quiet at once
    assert.equal(clock.now(), 1000, "no waiting for a cleared channel");
    a.clear();
    await a.waitForQuiet("c2", 5000);
    assert.equal(clock.now(), 1000, "clear() forgets everything");
  }
  ok("quiet: clearChannel/clear forget the channel's state");
}

// --------------------------------------------------------------- chime --
{
  // The chime decision (driven with a fake client — no HTTP): the model sees
  // the system prompt + the transcript and reports the decision as a call of
  // the chime tool (respond + reason). Text and failed calls stay silent.
  const transcript: ChatMessage[] = [
    { role: "user", content: "Alice: hi" },
    { role: "user", content: "Bob (bot): should we ship it?" },
  ];
  // Invalid responses keep retrying; end rejection-only tests with an endpoint failure.
  const eventuallyUnavailable = (chat: ChimeChat): ChimeChat => {
    let calls = 0;
    return async (...args) => {
      if (++calls > 3) throw new Error("test endpoint unavailable");
      return chat(...args);
    };
  };
  const toolChat = (args: Record<string, unknown>): ChimeChat => async () => ({
    content: "",
    toolCalls: [{ id: "t1", name: "chime", arguments: JSON.stringify(args) }],
  });
  const textChat = (content: string, fail = false): ChimeChat => async () => {
    if (fail) throw new Error("llm down");
    return { content, toolCalls: [] };
  };
  assert.deepEqual(await decideChime(toolChat({ respond: true, reason: "direct question" }), transcript),
    { respond: true, reason: "direct question" });
  assert.deepEqual(await decideChime(toolChat({ respond: false, reason: "just chatter" }), transcript),
    { respond: false, reason: "just chatter" });
  assert.deepEqual(await decideChime(toolChat({ respond: "yes", reason: "asks about me" }), transcript),
    { respond: true, reason: "asks about me" }, "a string 'yes' decides");
  assert.deepEqual(await decideChime(toolChat({ respond: "no", reason: "off topic" }), transcript),
    { respond: false, reason: "off topic" }, "a string 'no' decides");
  assert.equal(await decideChime(eventuallyUnavailable(toolChat({ reason: "no flag" })), transcript), null, "a missing respond flag stays silent");
  assert.deepEqual(await decideChime(toolChat({ respond: false }), transcript),
    { respond: false, reason: "" }, "a missing reason is tolerated");
  for (const answer of ["YES — direct question", "NO chatter", "**YES**", "maybe", "",
    '{"respond":true,"reason":"question"}', '```json\n{"respond":false}\n```']) {
    assert.equal(await decideChime(eventuallyUnavailable(textChat(answer)), transcript), null, "text never decides");
  }
  assert.equal(await decideChime(textChat("", true), transcript), null);
  ok("chime: only tool calls decide; text, JSON and failed calls stay silent");
  assert.equal(await decideChime(eventuallyUnavailable(async () => ({ content: "", reasoning: "YES", toolCalls: [] })), transcript), null);
  assert.equal(await decideChime(eventuallyUnavailable(async () => ({ content: "YES", toolCalls: [{ id: "t", name: "other", arguments: '{"respond":true}' }] })), transcript), null);
  assert.equal(await decideChime(eventuallyUnavailable(async () => ({ content: "NO chatter", toolCalls: [{ id: "t", name: "chime", arguments: "broken" }] })), transcript), null);
  ok("chime: unrelated tools, reasoning and text beside broken arguments never decide");

  // Repairs preserve both the schema prefix and tool choice.
  for (const first of ["empty", "invalid", "multiple", "unrelated", "broken"] as const) {
    const requests: Array<{ messages: ChatMessage[]; tools?: ToolSpec[]; choice?: string; maxTokens?: number }> = [];
    const recovered = await decideChime(async (messages, tools, signal, options) => {
      requests.push({ messages, tools, choice: options?.toolChoice, maxTokens: options?.maxTokens });
      if (requests.length === 1) {
        if (first === "unrelated") return { content: "", toolCalls: [{ id: "unrelated", name: "file_read", arguments: "{}" }] };
        if (first === "multiple") return { content: "", toolCalls: [
          { id: "1", name: "file_read", arguments: "{}" },
          { id: "2", name: "web_search", arguments: "{}" },
        ] };
        if (first === "broken") return { content: "NO chatter", toolCalls: [{ id: "broken", name: "chime", arguments: "broken" }] };
        return { content: first === "empty" ? "" : "maybe", toolCalls: [] };
      }
      return { content: "", toolCalls: [{ id: "fixed", name: "chime", arguments: '{"respond":false,"reason":"chatter"}' }] };
    }, transcript, undefined, undefined, undefined, undefined, chimeTools([{ name: "file_read", description: "read", parameters: {} }]));
    assert.deepEqual(requests[0].tools?.map(tool => tool.name), ["file_read", "chime"]);
    assert.deepEqual(recovered, { respond: false, reason: "chatter" });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].choice, "required");
    assert.deepEqual(requests[1].tools, requests[0].tools);
    assert.equal(requests[1].choice, "required");
    assert.equal(requests[0].maxTokens, undefined, "decision uses the endpoint output limit");
    assert.equal(requests[1].maxTokens, undefined, "repair also uses the endpoint output limit");
    assert.deepEqual(requests[1].messages.slice(0, -1), requests[0].messages, "repair preserves the message prefix");
    const repair = String(requests[1].messages.at(-1)!.content);
    const expectedFailure = {
      empty: "the response was empty",
      invalid: "plain text was returned",
      multiple: "multiple tool calls were returned",
      unrelated: "a different tool was called",
      broken: "chime arguments were invalid",
    }[first];
    assert.ok(repair.includes(expectedFailure), "repair explains the actual validation failure");
    assert.ok(!repair.includes("You should ship it today."), "repair does not feed a rejected chat answer back to the model");
  }
  let attempts = 0;
  const retryRequests: ChatMessage[][] = [];
  let acceptedRetry: ChatMessage[] = [];
  assert.deepEqual(await decideChime(async (messages) => {
    retryRequests.push(messages);
    attempts++;
    if (attempts <= 12) return { content: attempts % 2 ? "rejected secret answer" : "", reasoning: "rejected secret reasoning", toolCalls: [] };
    return { content: "", toolCalls: [{ id: "accepted", name: "chime", arguments: '{"respond":false,"reason":"quiet"}' }] };
  }, transcript, undefined, undefined, undefined, undefined, chimeTools([]), exchange => { acceptedRetry = exchange; }),
  { respond: false, reason: "quiet" });
  assert.equal(attempts, 13, "validation retries have no fixed limit");
  for (let i = 1; i < retryRequests.length; i++) {
    assert.deepEqual(retryRequests[i].slice(0, -1), retryRequests[0], "every retry preserves the original prefix");
    assert.equal(retryRequests[i].length, transcript.length + 2, "only one failure reminder is kept");
    assert.ok(String(retryRequests[i].at(-1)!.content).includes(i % 2 ? "plain text was returned" : "reasoning was returned"), "reminder describes the latest failure");
    assert.ok(!JSON.stringify(retryRequests[i]).includes("rejected secret"), "rejected content and reasoning never enter requests");
  }
  assert.equal(acceptedRetry.length, 5, "retained exchange contains one reminder and only the accepted response");
  assert.ok(!JSON.stringify(acceptedRetry).includes("rejected secret"));
  const cancelRetries = new AbortController();
  let cancelledCalls = 0;
  await assert.rejects(decideChime(async () => {
    if (++cancelledCalls === 4) setImmediate(() => cancelRetries.abort());
    return { content: "invalid", toolCalls: [] };
  }, transcript, cancelRetries.signal), InterruptedError);
  assert.equal(cancelledCalls, 4, "activity stops retries before another request");
  for (const failure of [new Error("HTTP 400: tool_choice unsupported"), new Error("HTTP 422: tools unsupported"), new Error("model endpoint returned HTTP 401: unauthorized"), new Error("model request timed out"), new Error("HTTP 500: unavailable")]) {
    attempts = 0;
    assert.equal(await decideChime(async () => { attempts++; throw failure; }, transcript), null);
    assert.equal(attempts, 1, "outages and timeouts are not multiplied");
  }
  for (const failure of [new InterruptedError(), new Error("request (9000 tokens) exceeds the available context size (8000 tokens)")]) {
    attempts = 0;
    await assert.rejects(decideChime(async () => {
      if (++attempts === 1) return { content: "maybe", toolCalls: [] };
      throw failure;
    }, transcript), err => err === failure);
    assert.equal(attempts, 2, "repair propagates interruption/overflow to the turn runner");
  }
  ok("chime: validated decisions retry until a chime call succeeds, preserve the prefix and propagate cancellation/overflow");

  const connectionError = (code: string): ModelConnectionError => new ModelConnectionError("http://localhost:8080/v1/chat/completions",
    new TypeError("fetch failed", { cause: Object.assign(new Error("socket error"), { code, address: "127.0.0.1", port: 8080 }) }));
  const socketError = connectionError("ECONNRESET");
  assert.ok(socketError.retryable);
  assert.match(socketError.message, /fetch failed.*ECONNRESET.*127\.0\.0\.1:8080/);
  assert.ok(socketError.cause instanceof TypeError, "original connection cause is preserved");
  const undiciError = new ModelConnectionError("http://localhost:8080", new TypeError("fetch failed", {
    cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET", socket: { remoteAddress: "127.0.0.1", remotePort: 8080 } }),
  }));
  assert.ok(undiciError.retryable);
  assert.match(undiciError.message, /UND_ERR_SOCKET.*127\.0\.0\.1:8080.*other side closed/);
  const refused = new ModelConnectionError("http://localhost:8080", new TypeError("fetch failed", {
    cause: new AggregateError([Object.assign(new Error("refused v6"), { code: "ECONNREFUSED", address: "::1", port: 8080 }),
      Object.assign(new Error("refused v4"), { code: "ECONNREFUSED", address: "127.0.0.1", port: 8080 })]),
  }));
  assert.ok(refused.retryable);
  assert.match(refused.message, /::1:8080/);
  assert.match(refused.message, /127\.0\.0\.1:8080/);
  for (const error of [connectionError("CERT_HAS_EXPIRED"), connectionError("UND_ERR_INVALID_ARG"),
    connectionError("UND_ERR_CONNECT_TIMEOUT"), new ModelConnectionError("http://localhost", new TypeError("fetch failed"))]) {
    let calls = 0;
    assert.ok(!error.retryable);
    assert.equal(await decideChime(async () => { calls++; throw error; }, transcript), null);
    assert.equal(calls, 1, "permanent or unknown connection failures never retry");
  }
  const connectionArchiveDir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-chime-connection-"));
  const connectionArchive = new ConversationArchive(connectionArchiveDir);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let calls = 0;
    const requests: ChatMessage[][] = [];
    let accepted: ChatMessage[] = [];
    const connectionChat = archiveChat(connectionArchive, { purpose: "chime" }, async (messages, callbacks) => {
      callbacks?.onRequest?.({ model: "test", messages });
      requests.push(messages);
      if (++calls < 3) throw socketError;
      return { content: "", toolCalls: [{ id: "reconnected", name: "chime", arguments: '{"respond":false,"reason":"quiet"}' }] };
    });
    const pending = decideChime((messages, tools, signal, options) => connectionChat(messages, undefined, tools, signal, options),
      transcript, undefined, undefined, undefined, undefined, chimeTools([]), value => { accepted = value; });
    await ticks(3);
    assert.equal(calls, 1);
    mock.timers.tick(249);
    await ticks(3);
    assert.equal(calls, 1, "retry waits instead of spinning against a broken connection");
    mock.timers.tick(1);
    await ticks(3);
    assert.equal(calls, 2);
    mock.timers.tick(500);
    assert.deepEqual(await pending, { respond: false, reason: "quiet" });
    assert.equal(calls, 3);
    for (const request of requests) assert.deepEqual(request, requests[0], "network failures never change the model's prompt");
    assert.equal(accepted.length, 4, "only the successful decision exchange is retained");
    assert.ok(!JSON.stringify(accepted).includes("fetch failed"));
    const connectionRecords = [...connectionArchive.records()];
    assert.equal(connectionRecords.filter(record => record.type === "model.started").length, 3);
    assert.equal(connectionRecords.filter(record => record.type === "model.request").length, 3);
    assert.equal(connectionRecords.filter(record => record.type === "model.failed").length, 2);
    assert.equal(connectionRecords.filter(record => record.type === "model.finished").length, 1);
    assert.equal(new Set(connectionRecords.filter(record => record.type === "model.started").map(record => record.scope.requestId)).size, 3,
      "each transport retry has independent durable evidence");


    calls = 0;
    const unavailable = decideChime(async () => { calls++; throw connectionError("ECONNREFUSED"); }, transcript);
    await ticks(3);
    mock.timers.tick(250);
    await ticks(3);
    mock.timers.tick(500);
    assert.equal(await unavailable, null);
    assert.equal(calls, 3, "persistent outages stop after two retries");

    for (const secondRetry of [false, true]) {
      calls = 0;
      const controller = new AbortController();
      const cancelled = decideChime(async () => { calls++; throw socketError; }, transcript, controller.signal);
      const checked = assert.rejects(cancelled, InterruptedError);
      await ticks(3);
      if (secondRetry) { mock.timers.tick(250); await ticks(3); }
      controller.abort();
      await checked;
      mock.timers.tick(10000);
      await ticks(3);
      assert.equal(calls, secondRetry ? 2 : 1, "activity during backoff prevents another request");
    }

    calls = 0;
    const invalidThenDisconnected: ChatMessage[][] = [];
    const repaired = decideChime(async messages => {
      invalidThenDisconnected.push(messages);
      if (++calls === 1) return { content: "invalid secret answer", toolCalls: [] };
      if (calls === 2) throw socketError;
      return { content: "", toolCalls: [{ id: "fixed", name: "chime", arguments: '{"respond":false}' }] };
    }, transcript);
    await ticks(3);
    mock.timers.tick(250);
    assert.deepEqual(await repaired, { respond: false, reason: "" });
    assert.deepEqual(invalidThenDisconnected[2], invalidThenDisconnected[1], "connection retry preserves only the latest validation reminder");
    assert.ok(!JSON.stringify(invalidThenDisconnected).includes("invalid secret answer"));
  } finally { mock.timers.reset(); connectionArchive.close(); fs.rmSync(connectionArchiveDir, { recursive: true, force: true }); }
  ok("chime connections: actionable causes, bounded delayed retries, clean prompts and cancellable backoff");

  // The decision instruction follows the shared context; chime is on the wire.
  let sent: ChatMessage[] = [];
  let sentTools: ToolSpec[] | undefined;
  const spying: ChimeChat = async (msgs, tools) => {
    sent = msgs;
    sentTools = tools;
    return { content: "", toolCalls: [{ id: "t1", name: "chime", arguments: '{"respond":false,"reason":"chatter"}' }] };
  };
  assert.deepEqual(await decideChime(spying, transcript), { respond: false, reason: "chatter" });
  assert.equal(sent.length, transcript.length + 1);
  assert.equal(sent.at(-1)!.role, "user", "the decision instruction is a user message (only the first system message stays system)");
  assert.deepEqual(sent.at(-1)!.metadata, { sourceRole: "system", kind: "chime-decision" });
  assert.equal(sent.at(-1)!.content, CHIME_SYSTEM_PROMPT);
  assert.deepEqual(sent.slice(0, -1), transcript);
  assert.deepEqual(sentTools, [CHIME_TOOL_SPEC]);
  ok("chime: the decision is one call (shared context + decision instruction) with the chime tool on the wire");

  let customCalls = 0;
  await decideChime(async (msgs) => {
    assert.equal(msgs[transcript.length].content,
      `Custom guidance for deciding whether to reply (subject to the phase rules below):\nCustom chime\nSecond line\n\n${CHIME_SYSTEM_PROMPT}`);
    customCalls++;
    return customCalls === 1 ? { content: "invalid", toolCalls: [] } : { content: "", toolCalls: [{ id: "custom", name: "chime", arguments: '{"respond":false,"reason":"chatter"}' }] };
  }, transcript, undefined, undefined, undefined, "Custom chime\nSecond line");
  assert.equal(customCalls, 2, "custom prompt also reaches the repair request");
  await decideChime(spying, transcript, undefined, undefined, undefined, "  ");
  assert.equal(sent.at(-1)!.content, CHIME_SYSTEM_PROMPT);

  // A successful chime call decides even when chat text or other calls
  // accompany it: no repair, and the retained exchange keeps only the
  // deciding call (the others were never executed — a history carrying them
  // without results would be invalid).
  for (const [content, calls, expected] of [
    ["Here is my answer to the chat.", [{ id: "mixed", name: "chime", arguments: '{"respond":true,"reason":"relevant"}' }], { respond: true, reason: "relevant" }],
    ["Here is my answer to the chat.", [{ id: "mixed", name: "chime", arguments: '{"respond":false,"reason":"relevant"}' }], { respond: false, reason: "relevant" }],
    ["", [{ id: "1", name: "chime", arguments: '{"respond":true}' }, { id: "2", name: "chime", arguments: '{"respond":false}' }], { respond: true, reason: "" }],
    ["text", [{ id: "other", name: "file_read", arguments: "{}" }, { id: "late", name: "chime", arguments: '{"respond":false,"reason":"quiet"}' }], { respond: false, reason: "quiet" }],
  ]) {
    let attempts = 0;
    let accepted: ChatMessage[] = [];
    assert.deepEqual(await decideChime(async () => {
      attempts++;
      return { content, toolCalls: [...calls] };
    }, transcript, undefined, undefined, undefined, undefined,
      chimeTools([{ name: "file_read", description: "read", parameters: {} }]), (exchange) => { accepted = exchange; }), expected);
    assert.equal(attempts, 1, "a successful chime call never repairs");
    assert.equal(accepted.length, 4, "the accepted exchange is retained in shared history");
    const deciding = calls.find((call) => call.name === "chime")!;
    assert.equal(accepted[1].content, content, "the model's chat text is retained with the decision");
    assert.deepEqual(accepted[1].toolCalls, [deciding], "the exchange keeps only the deciding call");
    assert.equal(accepted[2].role, "tool");
    assert.equal(accepted[2].toolCallId, deciding.id, "the result pairs with the deciding call");
    assert.equal(accepted[2].name, "chime");
  }
  let whitespaceExchange: ChatMessage[] = [];
  assert.deepEqual(await decideChime(async () => ({ content: " \n", reasoning: "Consider whether joining is helpful.",
    toolCalls: [{ id: "clean", name: "chime", arguments: '{"respond":true,"reason":"relevant"}' }] }),
  transcript, undefined, undefined, undefined, undefined, chimeTools([]), (exchange) => { whitespaceExchange = exchange; }),
  { respond: true, reason: "relevant" });
  assert.equal(whitespaceExchange[1].reasoningContent, "Consider whether joining is helpful.", "reasoning remains valid and retained");
  for (const [open, close] of [["<think>", "</think>"], ["<analysis>", "</analysis>"], ["<|channel>thought\n", "<channel|>"]]) {
    let exchange: ChatMessage[] = [];
    let calls = 0;
    assert.deepEqual(await decideChime(async () => {
      calls++;
      return { content: `${open}Consider joining.${close}`, reasoning: "Separate thinking.",
        toolCalls: [{ id: "marked", name: "chime", arguments: '{"respond":false,"reason":"quiet"}' }] };
    }, transcript, undefined, undefined, undefined, undefined, chimeTools([]), value => { exchange = value; }),
    { respond: false, reason: "quiet" });
    assert.equal(calls, 1, "explicitly marked thinking does not reject a valid tool call");
    assert.equal(exchange[1].content, "", "marked thinking stays out of response text");
    assert.equal(exchange[1].reasoningContent, "Separate thinking.\n\nConsider joining.");
  }
  for (const content of ["<|channel>thought\nUnfinished thinking", "<|channel>thought\nThinking.<channel|>Here is my answer.", "<think>Unfinished thinking", "<think>Thinking.</think>Here is my answer.", "Unmarked thinking beside a call."]) {
    let calls = 0;
    assert.deepEqual(await decideChime(async () => {
      calls++;
      return { content, toolCalls: [{ id: "bad", name: "chime", arguments: '{"respond":true}' }] };
    }, transcript), { respond: true, reason: "" }, "a successful chime call decides despite remaining text");
    assert.equal(calls, 1, "unclosed thinking or remaining response text never repairs a successful call");
  }
  assert.deepEqual(await decideChime(async () => ({ content: "<|channel>thought\n<channel|>",
    toolCalls: [{ id: "empty-thought", name: "chime", arguments: '{"respond":false}' }] }), transcript),
  { respond: false, reason: "" }, "Gemma's empty thinking block is allowed");
  let thinkingCalls = 0;
  let thinkingExchange: ChatMessage[] = [];
  assert.deepEqual(await decideChime(async messages => {
    if (++thinkingCalls === 1) return { content: "<think>Rejected thinking.</think>", toolCalls: [] };
    assert.ok(String(messages.at(-1)!.content).includes("reasoning was returned without a chime"));
    assert.ok(!JSON.stringify(messages).includes("Rejected thinking"));
    return { content: "", toolCalls: [{ id: "fixed", name: "chime", arguments: '{"respond":false}' }] };
  }, transcript, undefined, undefined, undefined, undefined, chimeTools([]), value => { thinkingExchange = value; }),
  { respond: false, reason: "" });
  assert.ok(!JSON.stringify(thinkingExchange).includes("Rejected thinking"));
  ok("chime: mandatory phase rules accompany custom guidance; a successful chime call decides despite mixed answers");

  // The NO line posted to the channel: a UI line with the reason, truncated.
  assert.equal(formatChimeNo("just chatter"), "🔕 *chime: no — just chatter*");
  assert.equal(formatChimeNo(""), "🔕 *chime: no*");
  assert.ok(formatChimeNo("x".repeat(300)).includes("…"), "long reasons are truncated");
  assert.ok(formatChimeNo("multi\nline reason").includes("multi line reason"), "newlines collapse to spaces");
  ok("chime: the NO line is a UI line with the (truncated) reason");

  // An interrupted decision call (the channel changed while the decision was
  // in flight) is re-thrown, not swallowed into a silent NO: the turn waits
  // for the channel to go quiet and retries the decision.
  {
    const interrupting: ChimeChat = async () => {
      throw new InterruptedError();
    };
    await assert.rejects(decideChime(interrupting, transcript), InterruptedError);
    // The signal rides along to the decision call.
    let seenSignal: AbortSignal | undefined;
    const signalChat: ChimeChat = async (_msgs, _tools, signal) => {
      seenSignal = signal;
      return { content: "", toolCalls: [{ id: "signal", name: "chime", arguments: '{"respond":false}' }] };
    };
    const ctrl = new AbortController();
    await decideChime(signalChat, transcript, ctrl.signal);
    assert.equal(seenSignal, ctrl.signal);
  }
  ok("chime: an interrupted decision is re-thrown (the turn retries); the signal rides along");

  // A context-overflow rejection (the transcript outgrew the model's window
  // since the last measurement — the endpoint's 400, llama.cpp's exact
  // shape) is re-thrown like an interruption: the turn shrinks the context
  // and retries the decision once. A non-overflow failure above stays null.
  {
    const overflowing: ChimeChat = async () => {
      throw new Error(
        'model endpoint returned HTTP 400 : {"error":{"code":400,"message":"request (51000 tokens) exceeds the available context size (48000 tokens), try increasing it","type":"exceed_context_size_error","n_prompt_tokens":51000,"n_ctx":48000}}',
      );
    };
    await assert.rejects(
      decideChime(overflowing, transcript),
      (err: unknown) => err instanceof Error && /exceeds the available context size/.test(err.message),
    );
  }
  ok("chime: a context-overflow rejection is re-thrown (the turn shrinks and retries once)");

  // A decision cut off before any answer text (finish_reason "length", no
  // tool call) is not an unusable answer: a repair would ask the same
  // overfull context for the same cut-off answer and keep asking. It is
  // reported instead, so the turn compacts and retries the decision once.
  {
    let cutOffCalls = 0;
    const cutOff: ChimeChat = async () => {
      cutOffCalls++;
      return { content: "", toolCalls: [], finishReason: "length", reasoning: "Let me decide.", usage: { input: 120000, output: 4096 } };
    };
    await assert.rejects(
      decideChime(cutOff, transcript),
      (err: unknown) => isTruncatedResponseError(err) && err.observedWindow === 124096,
    );
    assert.equal(cutOffCalls, 1, "the cut-off decision is reported after one call, not repaired in a loop");
  }
  ok("chime: a decision cut off before any answer text is reported for compaction and retry");
}

// Reply chime calls are ordinary retained tool rounds, including mixed calls.
{
  const trigger: ChatMessage[] = [{ role: "user", content: "Alice: @Glove should you respond?" }];
  const decision = { id: "d", name: "chime", arguments: '{"respond":false,"reason":"quiet"}' };
  for (const mixed of [false, true]) {
    let requests = 0;
    let executions = 0;
    const write = { id: "w", name: "write", arguments: "{}" };
    const registry = new ToolRegistry()
      .register({ name: "write", description: "write", parameters: {} }, async () => { executions++; return "saved"; })
      .register(CHIME_TOOL_SPEC, executeReplyChime);
    const messages = structuredClone(trigger);
    const rounds: ToolRound[] = [];
    const chat = chimeReplyChat(async (msgs, _cbs, tools) => {
      assert.deepEqual(tools, registry.specs(), "schemas and their order remain unchanged");
      if (++requests === 1) return { content: "", reasoning: "deciding", toolCalls: mixed ? [decision, write] : [decision] };
      assert.deepEqual(msgs[1].toolCalls, mixed ? [decision, write] : [decision]);
      assert.equal(msgs[1].reasoningContent, "deciding");
      assert.equal(msgs[2].toolCallId, "d");
      return { content: "answer", toolCalls: [] };
    });
    const outcome = await runToolTurn(messages, { registry, maxRounds: 1, chat, onRoundComplete: (round) => { rounds.push(round); } });
    assert.equal(outcome.content, "answer");
    assert.equal(executions, mixed ? 1 : 0);
    assert.equal(rounds.length, 1);
    assert.deepEqual(rounds[0].calls, mixed ? [decision, write] : [decision]);
    assert.equal(requests, 2);
  }
  ok("chime reply: decision-only and mixed calls retain their full calls, reasoning and paired results");
  let requests = 0;
  const rejection = new Error("model endpoint returned HTTP 400 Bad Request: tools are not supported");
  requests = 0;
  const compatibilityChat = chimeReplyChat(async (_m, _c, tools) => {
    requests++;
    if (tools) throw rejection;
    return { content: "mention answered", toolCalls: [] };
  });
  assert.equal((await compatibilityChat(trigger)).content, "mention answered");
  assert.equal(requests, 2);
  assert.equal((await compatibilityChat(trigger)).content, "mention answered");
  assert.equal(requests, 3, "remember the rejection within this attempt");
  requests = 0;
  await assert.rejects(chimeReplyChat(async () => { requests++; throw rejection; })(trigger), err => err === rejection);
  assert.equal(requests, 2, "compatibility fallback is bounded too");
  ok("chime reply: tool-free endpoints can answer mentions with one compatibility fallback");

  // A chime call that is the round's only call, next to the round's reply
  // text, ends the turn with that text: executing it would run another model
  // round, and that round's text posts as a second reply after the first.
  {
    let requests = 0;
    let executions = 0;
    const registry = new ToolRegistry()
      .register(CHIME_TOOL_SPEC, async (args) => { executions++; return executeReplyChime(args); });
    const messages: ChatMessage[] = [{ role: "user", content: "Alice: @Glove answer" }];
    const rounds: ToolRound[] = [];
    const chat = chimeReplyChat(async () => {
      requests++;
      return requests === 1
        ? { content: "the reply that stands", reasoning: "answered",
            toolCalls: [{ id: "solo", name: "chime", arguments: '{"respond":false,"reason":"already delivered"}' }] }
        : { content: "a second reply that must never happen", toolCalls: [] };
    });
    const outcome = await runToolTurn(messages, {
      registry, maxRounds: 4, chat, onRoundComplete: (round) => { rounds.push(round); },
    });
    assert.equal(requests, 1, "the decision-only chime call ends the round instead of spawning one");
    assert.equal(executions, 0, "nothing executes for a dropped call");
    assert.equal(outcome.content, "the reply that stands");
    assert.equal(outcome.toolRounds, 0);
    assert.equal(outcome.reasoning, "answered", "the round's reasoning still reaches the caller");
    assert.deepEqual(rounds, [], "no round is recorded for a dropped call");
    assert.equal(messages.length, 1, "no assistant/tool messages are appended");
    // A textless chime-only round still executes: the acknowledgment continues
    // the reply the model goes on to write.
    requests = 0;
    executions = 0;
    const textless = await runToolTurn(structuredClone(messages), {
      registry, maxRounds: 4,
      chat: chimeReplyChat(async () => {
        requests++;
        return requests === 1
          ? { content: "", toolCalls: [{ id: "solo", name: "chime", arguments: '{"respond":false,"reason":"quiet"}' }] }
          : { content: "the reply after the acknowledgment", toolCalls: [] };
      }),
    });
    assert.equal(requests, 2);
    assert.equal(executions, 1, "a textless chime-only round still executes its acknowledgment");
    assert.equal(textless.content, "the reply after the acknowledgment");
    ok("chime reply: a chime call beside the round's text ends the turn; a textless one still executes");
  }

  for (const failure of [
    new InterruptedError(),
    new Error("model request timed out"),
    new Error("model endpoint returned HTTP 500: tools unsupported"),
    new Error("model endpoint returned HTTP 401: tools unsupported"),
    new Error("model endpoint returned HTTP 400: malformed message"),
    new Error("model endpoint returned HTTP 400: tools unsupported; request (9000 tokens) exceeds the available context size (8000 tokens)"),
  ]) {
    requests = 0;
    await assert.rejects(chimeReplyChat(async () => { requests++; throw failure; })(trigger), err => err === failure);
    assert.equal(requests, 1, "only explicit tool compatibility failures are retried");

  }
  requests = 0;
  await assert.rejects(chimeReplyChat(async () => { requests++; throw rejection; })(trigger,
    undefined, [{ name: "write", description: "write", parameters: {} }]), err => err === rejection);
  assert.equal(requests, 1, "never disable configured executable tools on a compatibility error");
  ok("chime reply: cancellation, overflow, outages and configured tool failures propagate");
}

// ----------------------------------------------------------------- split --
{
  assert.deepEqual(splitForDiscord(""), []);
  assert.deepEqual(splitForDiscord("hi"), ["hi"]);
  const exact = "a".repeat(2000);
  assert.deepEqual(splitForDiscord(exact), [exact]);
  const over = "a".repeat(2001);
  const c = splitForDiscord(over);
  assert.ok(c.length >= 2);
  assert.ok(c.every((x) => x.length <= 2000));
  ok("split: basic size limits");

  const longLine = "x".repeat(5000);
  const c2 = splitForDiscord(`pre\n${longLine}\npost`);
  assert.ok(c2.every((x) => x.length <= 2000));
  // the splitter only ever adds newlines (and fence tokens); with none present
  // here, stripping newlines must restore the exact original text
  assert.equal(c2.join("\n").replace(/\n/g, ""), `pre${longLine}post`);
  ok("split: oversized single line hard-split, content preserved");

  // Code fence that spans multiple chunks: every chunk must have balanced
  // fences and the code lines must remain in order.
  const codeLines = Array.from({ length: 100 }, (_, i) => `code line ${String(i).padStart(3, "0")} ${"y".repeat(40)}`);
  const text = ["intro", "```ts", ...codeLines, "```", "outro"].join("\n");
  assert.ok(text.length > 4000);
  const c3 = splitForDiscord(text);
  assert.ok(c3.length >= 3, `expected >= 3 chunks, got ${c3.length}`);
  for (const chunk of c3) {
    assert.ok(chunk.length <= 2000, `chunk too long: ${chunk.length}`);
    const fenceLines = chunk.split("\n").filter((l) => /^\s*(`{3,}|~{3,})/.test(l)).length;
    assert.equal(fenceLines % 2, 0, `unbalanced fences in chunk: ${JSON.stringify(chunk.slice(0, 60))}`);
  }
  const allCode = c3.join("\n").replace(/\n/g, "");
  let lastIdx = -1;
  for (const cl of codeLines) {
    const i = allCode.indexOf(cl);
    assert.ok(i >= 0 && i > lastIdx, "code line missing or out of order");
    lastIdx = i;
  }
  ok("split: code fence closed/reopened across chunks, lines in order");

  // Regression: a chunk boundary inside a fence must reserve room for the
  // closing token (emit() appends it), so no chunk may exceed maxChars.
  const tightFence = "```ts\n" + "a".repeat(1994) + "\nb";
  const c4 = splitForDiscord(tightFence);
  assert.ok(c4.every((x) => x.length <= 2000), `oversized chunk: ${c4.map((x) => x.length).join(",")}`);
  const tightFence2 = "~~~~\n" + "b".repeat(1995) + "\n";
  const c5 = splitForDiscord(tightFence2);
  assert.ok(c5.every((x) => x.length <= 2000), `oversized chunk: ${c5.map((x) => x.length).join(",")}`);

  // A carried-over tail + a fence-opener line must leave room for the closing
  // token: the carry check used to allow suffix+line == maxChars, then emit()
  // appended the token (maxChars+4) -> Discord 400, tail of reply lost.
  const carryOpener = "\n" + "x".repeat(1994) + "\n```ts";
  const c6 = splitForDiscord(carryOpener);
  assert.ok(c6.every((x) => x.length <= 2000), `oversized chunk: ${c6.map((x) => x.length).join(",")}`);
  const c7 = splitForDiscord(carryOpener + "\n" + "y".repeat(500));
  assert.ok(c7.every((x) => x.length <= 2000), `oversized chunk: ${c7.map((x) => x.length).join(",")}`);
  ok("split: fence-boundary chunks never exceed maxChars (closing token accounted for)");

  // A table that fits in one chunk is never split across messages, even
  // when the preceding text fills the chunk.
  const row = (tag: string, fill: number): string => `| ${tag} | ${"z".repeat(fill)} |`;
  const table1 = ["| A | B |", "| --- | --- |", row("r1", 200), row("r2", 200), row("r3", 200)];
  const text1 = ["p".repeat(1800), ...table1].join("\n");
  const tblChunks = splitForDiscord(text1);
  assert.ok(tblChunks.every((x) => x.length <= 2000));
  const t1 = tblChunks.filter((c) => c.includes("| A | B |"));
  assert.equal(t1.length, 1, "table header appears in exactly one chunk");
  assert.ok(t1[0].includes(row("r3", 200)), "whole table in that chunk");
  ok("split: table that fits in a chunk is kept whole");

  // A table longer than one chunk is split row-wise, repeating the header.
  const body = Array.from({ length: 30 }, (_, i) => row(`r${String(i).padStart(2, "0")}`, 120));
  const text2 = ["| A | B |", "| --- | --- |", ...body].join("\n");
  const bigChunks = splitForDiscord(text2);
  assert.ok(bigChunks.length >= 2, "big table spans several chunks");
  assert.ok(bigChunks.every((x) => x.length <= 2000));
  for (const c of bigChunks) {
    assert.ok(c.includes("| A | B |") && c.includes("| --- | --- |"), "each part repeats the header");
  }
  const flat = bigChunks.join("\n");
  let lastBigIdx = -1;
  for (const r of body) {
    const i = flat.indexOf(r, lastBigIdx + 1);
    assert.ok(i > lastBigIdx, `row out of order: ${r.slice(0, 20)}`);
    lastBigIdx = i;
  }
  ok("split: oversized table splits row-wise with repeated header");

  // Prose breaks prefer block boundaries (blank lines, headings, lists);
  // the carried-over tail starts the next chunk without leading blanks.
  const L = (ch: string, n: number): string => `${ch} ${ch.repeat(n)}`;
  const text3 = [L("a", 40), "", L("b", 40), "", L("c", 40), "", L("d", 40)].join("\n");
  const paraChunks = splitForDiscord(text3, 100);
  assert.ok(paraChunks.every((x) => x.length <= 100));
  assert.deepEqual(paraChunks, [
    `${L("a", 40)}\n\n${L("b", 40)}`,
    `${L("c", 40)}\n\n${L("d", 40)}`,
  ]);
  assert.equal(
    paraChunks.join("\n").replace(/\n/g, ""),
    text3.replace(/\n/g, ""),
    "content preserved",
  );
  ok("split: prose breaks at block boundaries, no leading blank chunks");

  // A heading right before a table stays with the table.
  const text5 = ["q".repeat(1800), "", "Summary Table", "| A | B |", "| --- | --- |", row("x", 200)].join("\n");
  const headChunks = splitForDiscord(text5);
  assert.ok(headChunks.every((x) => x.length <= 2000));
  assert.ok(headChunks.length >= 2);
  const lastChunk = headChunks[headChunks.length - 1];
  assert.ok(lastChunk.startsWith("Summary Table"), "heading carried into the table chunk");
  assert.ok(lastChunk.includes("| A | B |") && lastChunk.includes(row("x", 200)), "table whole in same chunk");
  ok("split: heading before a table stays with the table");

  const sec = ["# H", "x".repeat(60), "", "y".repeat(60), "z".repeat(60)].join("\n");
  const secChunks = splitForDiscord(sec, 100);
  assert.ok(secChunks.every((x) => x.length <= 100));
  assert.ok(secChunks[0].startsWith("# H") && secChunks[0].includes("x".repeat(60)), "heading keeps its paragraph");
  assert.equal(secChunks.join("\n").replace(/\n/g, ""), sec.replace(/\n/g, ""), "content preserved");
  ok("split: heading stays with its paragraph");

  // firstMaxChars (the activity message's room): the FIRST chunk is capped
  // to it — so a text streamed inside the message never pushes the message
  // past 2000 — while every chunk after the first uses the normal limit.
  const room = 1975;
  const capChunks = splitForDiscord("a".repeat(2500), 2000, room);
  assert.deepEqual(capChunks.map((c) => c.length), [room, 2500 - room], "first chunk capped to the room, the rest normal");
  // A single line longer than the room but shorter than a full chunk is
  // hard-split with the first piece under the cap.
  const midLine = "b".repeat(1990);
  const midChunks = splitForDiscord(midLine, 2000, room);
  assert.deepEqual(midChunks.map((c) => c.length), [room, 1990 - room], "mid-length line honors the first cap");
  // A fence that spans the first-chunk boundary: the closing token is still
  // accounted for inside the capped first chunk.
  const capFence = ["```ts", "c".repeat(room - 6), "d".repeat(300)].join("\n");
  const capFenceChunks = splitForDiscord(capFence, 2000, room);
  assert.ok(capFenceChunks.every((x) => x.length <= 2000), `no oversized chunk: ${capFenceChunks.map((x) => x.length).join(",")}`);
  assert.ok(capFenceChunks[0].length <= room, "the capped first chunk keeps its cap across a fence boundary");
  for (const c of capFenceChunks) {
    const fenceLines = c.split("\n").filter((l) => /^\s*(`{3,}|~{3,})/.test(l)).length;
    assert.equal(fenceLines % 2, 0, `unbalanced fences in chunk: ${JSON.stringify(c.slice(0, 40))}`);
  }
  // Text that fits the room is never split (even though it fits 2000).
  assert.deepEqual(splitForDiscord("e".repeat(room), 2000, room), ["e".repeat(room)]);
  assert.deepEqual(splitForDiscord("e".repeat(room + 1), 2000, room).map((c) => c.length), [room, 1]);
  ok("split: firstMaxChars caps the first chunk (the activity message's room)");
}

// --------------------------------------------------------------- format --
{
  // Non-math text (incl. prices) is untouched.
  assert.equal(sanitizeForDiscord("plain text, no math"), "plain text, no math");
  assert.equal(sanitizeForDiscord("costs $5 and $10 total"), "costs $5 and $10 total");
  // Inline math -> Unicode.
  assert.equal(sanitizeForDiscord("$\\uparrow$"), "↑");
  assert.equal(sanitizeForDiscord("PGC-1$\\alpha$"), "PGC-1α");
  assert.equal(sanitizeForDiscord("$\\text{H}^+$"), "H⁺");
  assert.equal(sanitizeForDiscord("$\\text{VO}_2 \\text{max}$"), "VO₂ max");
  assert.equal(sanitizeForDiscord("$a \\le b \\land c \\neq d$"), "a ≤ b ∧ c ≠ d");
  assert.equal(sanitizeForDiscord("$x_1 + x_2$"), "x₁ + x₂");
  assert.equal(sanitizeForDiscord("$\\frac{a}{b}$"), "a/b");
  assert.equal(sanitizeForDiscord("$\\sqrt{x}$"), "√x");
  // Unmapped sub/superscript characters keep the original span (the marker
  // is not dropped: a_b must not become ab, and a partial mix like xₐb is
  // worse than the source).
  assert.equal(sanitizeForDiscord("$a_b$"), "a_b");
  assert.equal(sanitizeForDiscord("$x^y$"), "x^y");
  // (braces are dropped by the leftover-braces cleanup, the text is not)
  assert.equal(sanitizeForDiscord("$x_{ab}$"), "x_ab");
  assert.equal(sanitizeForDiscord("$a_{b1}$"), "a_b1");
  // Display math and noise commands.
  assert.equal(sanitizeForDiscord("$$\\text{VO}_2 = \\text{CO} \\times a$$"), "VO₂ = CO × a");
  assert.equal(sanitizeForDiscord("$\\label{eq1} y$"), "y");
  ok("format: LaTeX math converted to Unicode, non-math $ left alone");

  // Shell/template `$`-variables are code, not math: the rewrite must not eat
  // their `$` or rewrite their `_` (it used to turn `${user_name}` into
  // `userₙame` and `$SCRIPT_NAME $ARGS` into `SCRIPT_NAMEARGS`).
  assert.equal(sanitizeForDiscord("${user_name} and ${item_count}"), "${user_name} and ${item_count}");
  assert.equal(sanitizeForDiscord("$SCRIPT_NAME $ARGS"), "$SCRIPT_NAME $ARGS");
  assert.equal(sanitizeForDiscord("run `$x^2$` now"), "run `$x^2$` now", "inline code is never rewritten");
  assert.equal(sanitizeForDiscord("```\n$a_b = 2\n```"), "```\n$a_b = 2\n```");
  // A braced subscript outside code is still math.
  assert.equal(sanitizeForDiscord("the value $x_{ab}$ here"), "the value x_ab here");
  ok("format: $-variables in code survive the math rewrite");
}

// --------------------------------------------------------------- images --
{
  // Production URL validation: only https on Discord's own CDN is trusted.
  assert.equal(isDiscordCdnUrl("https://cdn.discordapp.com/attachments/1/2/3/x.png"), true);
  assert.equal(isDiscordCdnUrl("http://cdn.discordapp.com/attachments/1/2/3/x.png"), false, "http refused");
  assert.equal(isDiscordCdnUrl("https://evil.example.com/attachments/x.png"), false, "other hosts refused");
  assert.equal(isDiscordCdnUrl("not a url"), false);
  // Without an injected fetch, a non-CDN URL is refused before any network call.
  const nonCdn = await fetchMessageImages(
    [{ url: "https://evil.example.com/x.png", name: "x.png", size: 10, contentType: "image/png" }],
    1024,
  );
  assert.equal(nonCdn.images.length, 0);
  assert.match(nonCdn.notes[0], /not a discord attachment/);
  ok("images: only https Discord-CDN URLs are trusted");

  const att = (over: Partial<MessageAttachmentLike> = {}): MessageAttachmentLike => ({
    url: "https://cdn.discordapp.com/attachments/1/2/3/img.png",
    name: "img.png",
    size: 3,
    contentType: "image/png",
    ...over,
  });
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  const fetchImpl: ImageFetch = () => Promise.resolve(new Response(bytes));

  // Success: a base64 data URI with the right MIME.
  const ok1 = await fetchMessageImages([att()], 1024, { fetchImpl });
  assert.equal(ok1.images.length, 1);
  assert.equal(ok1.images[0].url, `data:image/png;base64,${bytes.toString("base64")}`);
  assert.deepEqual(ok1.notes, []);
  // Unsupported type -> note, no download.
  const ok2 = await fetchMessageImages([att({ name: "x.bmp", contentType: "image/bmp" })], 1024, { fetchImpl });
  assert.equal(ok2.images.length, 0);
  assert.match(ok2.notes[0], /unsupported type image\/bmp/);
  // Declared size over the cap -> note, no download.
  const ok3 = await fetchMessageImages([att({ name: "big.png", size: 2048 })], 1024, { fetchImpl });
  assert.equal(ok3.images.length, 0);
  assert.match(ok3.notes[0], /2 KB exceeds the 1 KB limit/);
  // Declared small but actually over the cap -> note after the download.
  const ok4 = await fetchMessageImages([att({ name: "lie.png", size: 1 })], 2, { fetchImpl });
  assert.equal(ok4.images.length, 0);
  assert.match(ok4.notes[0], /exceeds/);
  // Non-2xx and thrown fetch failures become notes, never exceptions.
  const ok5 = await fetchMessageImages([att()], 1024, {
    fetchImpl: () => Promise.resolve(new Response("nope", { status: 404 })),
  });
  assert.equal(ok5.images.length, 0);
  assert.match(ok5.notes[0], /download failed \(HTTP 404\)/);
  const ok6 = await fetchMessageImages([att()], 1024, {
    fetchImpl: () => Promise.reject(new Error("dns down")),
  });
  assert.equal(ok6.images.length, 0);
  assert.match(ok6.notes[0], /download failed/);
  // More than the per-message cap: the rest are noted.
  const ok7 = await fetchMessageImages(
    [att({ name: "a.png" }), att({ name: "b.png" }), att({ name: "c.png" }), att({ name: "d.png" }), att({ name: "e.png" })],
    1024,
    { fetchImpl },
  );
  assert.equal(ok7.images.length, 4);
  assert.equal(ok7.notes.length, 1);
  assert.match(ok7.notes[0], /more than 4 images per message/);
  ok("images: data URIs, type/size/HTTP failures become notes, per-message cap");

  // skipNonImages (file contents enabled): non-image attachments are the
  // file pipeline's job — skipped silently (no "unsupported type" note) and
  // not counted against the per-message image cap. The default keeps the
  // classic note.
  const skip = await fetchMessageImages(
    [
      att({ name: "notes.md", contentType: "text/markdown" }),
      att(),
      att(),
      att(),
      att(),
      att({ name: "x.md", contentType: "text/markdown" }),
    ],
    1024,
    { fetchImpl, skipNonImages: true },
  );
  assert.equal(skip.images.length, 4);
  assert.deepEqual(skip.notes, []);
  const skipOff = await fetchMessageImages(
    [att({ name: "notes.md", contentType: "text/markdown" })],
    1024,
    { fetchImpl },
  );
  assert.match(skipOff.notes[0], /unsupported type text\/markdown/);
  ok("images: skipNonImages leaves non-image attachments to the file pipeline");
}

// ----------------------------------------------------------------- files --
{
  const att = (over: Partial<MessageAttachmentLike> = {}): MessageAttachmentLike => ({
    url: "https://cdn.discordapp.com/attachments/1/2/3/notes.md",
    name: "notes.md",
    size: 11,
    contentType: "text/markdown",
    ...over,
  });
  const fetchImpl: FileFetch = () => Promise.resolve(new Response(Buffer.from("# Notes\nbody")));

  // Binary filter: valid UTF-8 without NUL bytes is text; NUL, invalid
  // UTF-8, and empty buffers are not.
  assert.equal(isProbablyText(Buffer.from("hello")), true);
  assert.equal(isProbablyText(Buffer.from([0x00, 0x01])), false, "NUL byte");
  assert.equal(isProbablyText(Buffer.from([0xff, 0xfe, 0x80])), false, "invalid UTF-8");
  assert.equal(isProbablyText(Buffer.alloc(0)), false, "empty");
  // The fence grows past any backtick run in the content (it cannot escape).
  assert.equal(fenceFor("no backticks"), "```");
  assert.equal(fenceFor("a ``` b"), "````");
  assert.equal(fenceFor("````x````"), "`````");
  ok("files: binary filter and fence sizing");

  // Production URL validation: only https Discord-CDN URLs are trusted
  // (same as images), checked before any network call.
  const nonCdn = await fetchMessageFiles(
    [att({ url: "https://evil.example.com/notes.md" })],
    1024,
  );
  assert.equal(nonCdn.files.length, 0);
  assert.match(nonCdn.notes[0], /not a discord attachment/);
  // Image attachments belong to the image pipeline: ignored entirely here
  // (no files, no notes).
  const imgOnly = await fetchMessageFiles(
    [{ url: "https://cdn.discordapp.com/attachments/1/2/3/i.png", name: "i.png", size: 10, contentType: "image/png" }],
    1024,
    { fetchImpl },
  );
  assert.equal(imgOnly.files.length, 0);
  assert.deepEqual(imgOnly.notes, []);
  ok("files: only https Discord-CDN URLs are trusted, image attachments ignored");

  // Success: a labeled, fenced block; the header carries the name and size.
  const ok1 = await fetchMessageFiles([att()], 1024, { fetchImpl });
  assert.equal(ok1.files.length, 1);
  assert.deepEqual(ok1.notes, []);
  assert.equal(ok1.files[0].text, '[attachment "notes.md" (1 KB)]:\n```\n# Notes\nbody\n```');
  // Content with backtick runs gets a longer fence (the content stays inside).
  const ok2 = await fetchMessageFiles([att({ name: "code.md", size: 15 })], 1024, {
    fetchImpl: () => Promise.resolve(new Response(Buffer.from("a ``` b\n```c```"))),
  });
  assert.equal(ok2.files[0].text, "[attachment \"code.md\" (1 KB)]:\n````\na ``` b\n```c```\n````");
  // A leading BOM is stripped from the inlined content.
  const ok3 = await fetchMessageFiles([att({ size: 8 })], 1024, {
    fetchImpl: () => Promise.resolve(new Response(Buffer.from("\uFEFFhello"))),
  });
  assert.equal(ok3.files[0].text, '[attachment "notes.md" (1 KB)]:\n```\nhello\n```');
  ok("files: labeled fenced blocks, dynamic fence, BOM stripped");

  // Binary content (NUL byte / invalid UTF-8) and empty files become notes.
  const bin = await fetchMessageFiles([att()], 1024, {
    fetchImpl: () => Promise.resolve(new Response(Buffer.from([0x00, 0x01, 0x02]))),
  });
  assert.equal(bin.files.length, 0);
  assert.match(bin.notes[0], /binary content/);
  const badUtf8 = await fetchMessageFiles([att()], 1024, {
    fetchImpl: () => Promise.resolve(new Response(Buffer.from([0xff, 0xfe, 0x80]))),
  });
  assert.match(badUtf8.notes[0], /binary content/);
  const empty = await fetchMessageFiles([att({ size: 0 })], 1024, {
    fetchImpl: () => Promise.resolve(new Response(new Uint8Array(0))),
  });
  assert.match(empty.notes[0], /empty file/);
  ok("files: binary and empty attachments become notes");

  // Declared and actual size over the cap, plus download failures, become
  // notes, never exceptions (same convention as images).
  const big = await fetchMessageFiles([att({ size: 2048 })], 1024, { fetchImpl });
  assert.equal(big.files.length, 0);
  assert.match(big.notes[0], /2 KB exceeds the 1 KB limit/);
  const lie = await fetchMessageFiles([att({ size: 1 })], 2, { fetchImpl });
  assert.match(lie.notes[0], /exceeds/);
  const http404 = await fetchMessageFiles([att()], 1024, {
    fetchImpl: () => Promise.resolve(new Response("nope", { status: 404 })),
  });
  assert.match(http404.notes[0], /download failed \(HTTP 404\)/);
  const threw = await fetchMessageFiles([att()], 1024, {
    fetchImpl: () => Promise.reject(new Error("dns down")),
  });
  assert.match(threw.notes[0], /download failed/);
  // More than the per-message cap: the rest are noted.
  const many = await fetchMessageFiles(
    [att({ name: "a.md" }), att({ name: "b.md" }), att({ name: "c.md" }), att({ name: "d.md" })],
    1024,
    { fetchImpl },
  );
  assert.equal(many.files.length, 3);
  assert.equal(many.notes.length, 1);
  assert.match(many.notes[0], /more than 3 files per message/);
  ok("files: size caps and download failures become notes, per-message cap");
}

// ----------------------------------------------------------- compaction --
{
  const noFetch = { messages: { fetch: async () => { throw new Error("no"); } } } as unknown as GuildTextBasedChannel;

  // The startup seed merges with what already arrived, in chronological
  // order, and never duplicates an already-tracked id.
  const store = new ChannelContext();
  store.pushUser("Alice", "hello from the past", "s1", 1000, []);
  store.pushUser("Bob", "new message", "s2", 5000, []);
  // The same-millisecond pair arrives newest-first (like the API): the id
  // tie-break must restore the true order.
  store.seedFrom([
    { id: "s1", ts: 1000, role: "user", content: "old copy", name: "Alice", attachments: [] },
    { id: "s3", ts: 3000, role: "user", content: "between", name: "Carol", attachments: [] },
    { id: "1000000000000000002", ts: 6000, role: "user", content: "tie second", name: "Eve", attachments: [] },
    { id: "1000000000000000001", ts: 6000, role: "user", content: "tie first", name: "Frank", attachments: [] },
    { id: "s4", ts: 9000, role: "user", content: "after", name: "Dan", attachments: [] },
  ]);
  assert.deepEqual(
    store.snapshot().map((e) => `${e.name}:${e.content}`),
    ["Alice:hello from the past", "Carol:between", "Bob:new message", "Frank:tie first", "Eve:tie second", "Dan:after"],
  );
  assert.equal(store.seeded, true);
  // A bot-flagged arrival renders with the "(bot)" marker (the compaction
  // path, like the fallback path).
  const botStore = new ChannelContext();
  botStore.pushUser("Carl", "beep", "cb1", 1, [], true);
  assert.deepEqual(await contextToMessages(botStore, {
    systemPrompt: "",
    maxMessages: 10,
    enableImages: false,
    imagesMaxBytes: 1024,
    enableFileContents: false,
    fileContentsMaxBytes: 1024,
  }), [{ role: "user", content: `${dayMarker(1)}\n${timeLabel(1)} Carl (bot): beep` }]);
  // Token estimate: ~4 chars/token + a fixed cost per image in the window.
  assert.equal(estimateTokens("12345678"), 2);
  const est = new ChannelContext();
  est.pushUser("A", "a".repeat(800), "e1", 1, [
    { url: "https://cdn.discordapp.com/attachments/1/2/3/i.png", name: "i.png", size: 10, contentType: "image/png" },
  ]);
  assert.equal(est.estimateTokens("", 10), 1200, "200 text tokens + 1000 image tokens");
  // File contents: when enabled (fileMaxBytes given), non-image attachments
  // in the window add a cost of their size (capped at fileMaxBytes); images
  // keep their fixed cost. Off (undefined) adds nothing.
  const fest = new ChannelContext();
  fest.pushUser("A", "x", "e1", 1, [
    { url: "https://cdn.discordapp.com/attachments/1/2/3/big.txt", name: "big.txt", size: 8_000_000, contentType: "text/plain" },
  ]);
  fest.pushUser("B", "y", "e2", 2, [
    { url: "https://cdn.discordapp.com/attachments/1/2/3/small.md", name: "small.md", size: 2000, contentType: "text/markdown" },
    { url: "https://cdn.discordapp.com/attachments/1/2/3/i.png", name: "i.png", size: 10, contentType: "image/png" },
  ]);
  // off: text (1 + 1) + the image's fixed cost (1000), no file cost.
  assert.equal(fest.estimateTokens("", 2), 1002, "off: text + image, no file cost");
  // on: + file costs, each attachment capped at fileMaxBytes (8 MB and 2000
  // both cap to 1000 -> ceil(1000/4) each).
  assert.equal(fest.estimateTokens("", 2, 1000), 1502, "on: text + image + two capped file costs");
  ok("compaction store: seed merges chronologically (tracked ids win), token estimate");

  // A window bigger than Discord's 100-message fetch cap: the seed still
  // happens (capped at what Discord can give), so pre-startup messages are
  // not silently missing from the context. The fetch comes back newest-first
  // (like the API): same-millisecond messages must be ordered by their
  // snowflake id, not the API's order, and our own UI lines never enter the
  // seed.
  let seedLimit: number | undefined;
  const seedMsgs = [
    { id: "sc2", content: "the mention", createdTimestamp: 60, author: { id: "alice", bot: false, username: "Alice" }, attachments: [] },
    { id: "sc-chime", content: "🔕 *chime: no — not for me*", createdTimestamp: 59, author: { id: "bot1", bot: true, username: "Glove" }, attachments: [] },
    { id: "sc-clear", content: "🧹 *cleared the channel's conversation history*", createdTimestamp: 57, author: { id: "bot1", bot: true, username: "Glove" }, attachments: [] },
    { id: "sc0", content: "🤔 *thought for 3s*", createdTimestamp: 58, author: { id: "bot1", bot: true, username: "Glove" }, attachments: [] },
    { id: "1000000000000000005", content: "burst three", createdTimestamp: 55, author: { id: "alice", bot: false, username: "Alice" }, attachments: [] },
    { id: "1000000000000000003", content: "burst two", createdTimestamp: 55, author: { id: "alice", bot: false, username: "Alice" }, attachments: [] },
    { id: "1000000000000000001", content: "burst one", createdTimestamp: 55, author: { id: "alice", bot: false, username: "Alice" }, attachments: [] },
    { id: "sc1", content: "pre-startup", createdTimestamp: 50, author: { id: "alice", bot: false, username: "Alice" }, attachments: [] },
  ];
  const seedChan = {
    messages: {
      fetch: async (o: { limit?: number; cache?: boolean }) => {
        assert.equal(o.cache, false, "seed observations must not mutate gateway-cached messages");
        seedLimit = o.limit;
        return { values: () => seedMsgs.values() };
      },
    },
  } as unknown as GuildTextBasedChannel;
  const capStore = new ChannelContext();
  capStore.pushUser("Alice", "the mention", "sc2", 60, []);
  const capRes = await buildChannelContext(seedChan, capStore, "sc2", {
    botId: "bot1",
    botName: "Glove",
    systemPrompt: "",
    maxMessages: 150,
    enableImages: false,
    imagesMaxBytes: 1024,
    enableFileContents: false,
    fileContentsMaxBytes: 1024,
    maxTokens: 100_000,
    keepMessages: 10,
    summarize: async () => "never",
  });
  assert.equal(seedLimit, 100, "the seed fetch is capped at Discord's limit");
  assert.equal(capStore.seeded, true, "the seed happened (not retried every turn)");
  assert.deepEqual(
    capRes!.map((x) => String(x.content)),
    [
      `${dayMarker(50)}\n${timeLabel(50)} Alice: pre-startup`,
      `${timeLabel(55)} Alice: burst one`,
      `${timeLabel(55)} Alice: burst two`,
      `${timeLabel(55)} Alice: burst three`,
      `${timeLabel(60)} Alice: the mention`,
    ],
  );
  ok("compaction: a window over Discord's 100-fetch cap still seeds (capped, UI lines skipped, burst ordered by id)");

  // A mention of the bot in a fetched (seeded) message is replaced by the
  // bot's Discord name, not stripped to nothing: the model must be able to
  // tell it was mentioned.
  {
    const nmChan = {
      messages: {
        fetch: async () => ({
          values: () =>
            [
              { id: "nm1", content: "<@bot1> ping", createdTimestamp: 1, author: { id: "alice", bot: false, username: "Alice" }, attachments: [] },
              { id: "nm2", content: "ping <@!bot1> back", createdTimestamp: 2, author: { id: "bob", bot: false, username: "Bob" }, attachments: [] },
            ].values(),
        }),
      },
    } as unknown as GuildTextBasedChannel;
    const nmStore = new ChannelContext();
    nmStore.pushUser("Alice", "@Glove ping", "nm1", 1, []); // the live commit stored the name-replaced content
    const nmRes = await buildChannelContext(nmChan, nmStore, "nm1", {
      botId: "bot1",
      botName: "Glove",
      systemPrompt: "",
      maxMessages: 20,
      enableImages: false,
      imagesMaxBytes: 1024,
      enableFileContents: false,
      fileContentsMaxBytes: 1024,
      maxTokens: 100_000,
      keepMessages: 10,
      summarize: async () => "never",
    });
    assert.deepEqual(
      nmRes!.map((x) => String(x.content)),
      [`${dayMarker(1)}\n${timeLabel(1)} Alice: @Glove ping`, `${timeLabel(2)} Bob: ping @Glove back`],
      "the tracked entry keeps its content; the fetched mention becomes the bot's Discord name",
    );
    ok("seed: a mention of the bot is replaced by its Discord name (never stripped to nothing)");
  }

  // Discord carries most of a message outside its `content`: embeds, stickers,
  // polls and reply references. Without a note for each, such messages
  // contributed nothing at all and the model saw an unexplained hole where a
  // human saw a card, a sticker or a quote.
  {
    const extras = nonTextExtras({
      embeds: [{ title: "Release notes", description: "Version 2 is out.\nLong body", author: { name: "GitHub" } }],
      stickers: { values: () => [{ name: "party wave" }].values() },
      poll: { question: { text: "Which release?" } },
      reference: { messageId: "999" },
    });
    assert.equal(extras.length, 4);
    assert.match(String(extras[0]), /^\*\[embed by GitHub: Release notes — Version 2 is out\. Long body\]\*$/, String(extras[0]));
    assert.equal(extras[1], '*[sticker "party wave"]*');
    assert.equal(extras[2], "*[poll: Which release?]*");
    assert.equal(extras[3], "*[reply to message 999]*");
    // A reply names its author: a bare snowflake is uninterpretable to the model,
    // so "reply to 9182736421591234" said nothing about what was being answered.
    assert.deepEqual(
      nonTextExtras({ reference: { messageId: "999" }, repliedUser: { id: "7", username: "alice" } }),
      ["*[reply to alice's message]*"],
    );
    // Discord omits `referenced_message` on older, cached or edited payloads: the
    // note falls back to the id rather than disappearing.
    assert.deepEqual(
      nonTextExtras({ reference: { messageId: "999" }, repliedUser: null }),
      ["*[reply to message 999]*"],
    );
    assert.deepEqual(
      nonTextExtras({ reference: { messageId: "999" }, repliedUser: { id: "7", username: "  " } }),
      ["*[reply to message 999]*"],
    );
    // An embed with nothing to say still says something happened.
    assert.deepEqual(nonTextExtras({ embeds: [{}] }), ["*[embed]*"]);
    assert.deepEqual(nonTextExtras({}), []);
    // A huge description is clipped rather than flooding the context.
    const huge = nonTextExtras({ embeds: [{ description: "x".repeat(5000) }] })[0];
    assert.ok(huge.length < 400, `the clipped embed note is bounded (${String(huge.length)})`);
    ok("context: embeds, stickers, polls and reply references become notes");

    // Role and channel mentions resolve to names; an unresolved token stays
    // raw rather than becoming a snowflake the model cannot read.
    const { names, tokens } = mentionMaps({
      mentions: {
        users: { values: () => [{ id: "u1", username: "alice" }].values() },
        members: { get: (id: string) => (id === "u1" ? { displayName: "Alice" } : undefined) },
        roles: { values: () => [{ id: "r1", name: "admins" }].values() },
        channels: { values: () => [{ id: "c1", name: "general" }].values() },
      },
    });
    assert.equal(names.get("u1"), "Alice");
    assert.equal(replaceMentionText("ping <@&r1> in <#c1> and <@u2>", "bot", "Glove", names, tokens), "ping @admins in #general and <@u2>");
    ok("context: role and channel mentions render as names, unresolved tokens stay raw");

    // The bot's own UI lines — including its failure and limit notes — never
    // enter the model context: a restart seed must not import the bot's error
    // text as though the bot had said it.
    for (const line of [
      EMPTY_REPLY_NOTE,
      ROUND_LIMIT_NOTE,
      GENERATION_FAILED_NOTE,
      generationFailedNote("the endpoint said no"),
      "🔧 *… 3 earlier activity lines …*",
      "🔕 *chime: no — nothing to add*",
      "🧹 *cleared*",
    ]) assert.ok(isBotUiLine(line), `a UI line is recognized: ${line}`);
    assert.ok(!isBotUiLine("Alice: hello"), "a human message is not a UI line");
    assert.equal(toSeedEntry({ id: "e1", content: generationFailedNote("boom"), author: { id: "a", bot: true, name: "Glove" }, attachments: [], createdTimestamp: 7 }, "a", "Glove"), null, "the bot's own failure note never seeds");
    assert.ok(toSeedEntry({ id: "e2", content: generationFailedNote("boom"), author: { id: "other", bot: true, name: "Other" }, attachments: [], createdTimestamp: 7 }, "a", "Glove"), "another bot's message is context, even one that looks like a UI line");
    ok("context: the bot's UI lines (including failure and limit notes) never seed");

    // The admission window counts Discord messages, not context entries: one
    // turn appends several, so an entry-count window shrank the visible
    // history as tools got chattier.
    const windowStore = new ChannelContext();
    windowStore.pushUser("Alice", "old question", "w1", 1, []);
    windowStore.pushUser("Bob", "new question", "w2", 2, []);
    for (let i = 0; i < 6; i++) windowStore.pushAssistant(`round ${String(i)}`, [], []);
    windowStore.pushUser("Carol", "trigger", "w3", 3, []);
    const windowOpts: ContextOptions = {
      botId: "bot1",
      botName: "Glove",
      systemPrompt: "",
      maxMessages: 2,
      enableImages: false,
      imagesMaxBytes: 1024,
      enableFileContents: false,
      fileContentsMaxBytes: 1024,
      maxTokens: 100_000,
      keepMessages: 10,
      summarize: async () => "never",
    };
    const windowMsgs = await contextToMessages(windowStore, windowOpts);
    const windowText = windowMsgs.map((m) => String(m.content)).join("\n");
    assert.ok(windowText.includes("new question"), "the newest two Discord messages are in the window");
    assert.ok(windowText.includes("trigger"), "the trigger is in the window");
    assert.ok(windowText.includes("round 5"), "a turn's rounds survive the message window");
    ok("context: the attachment window counts Discord messages, not context entries");

    // The day marker carries the year: without one the model cannot tell two
    // Octobrs apart or reason across a year boundary.
    assert.match(dayMarker(Date.parse("2025-10-08T12:00:00")), /2025/);
    assert.match(dayMarker(Date.parse("1999-01-01T00:00:00")), /1999/);
    ok("context: the day marker carries the year");
  }

  // A !clear committed while the startup seed fetch is still in flight wins:
  // its reset() marks the seed as taken, so the late fetch must not undo the
  // clear by re-seeding the channel's last-N messages.
  {
    let releaseSeed: (col: { values(): Iterable<MessageLike> }) => void = () => {};
    const rChan = {
      messages: {
        fetch: (): Promise<{ values(): Iterable<MessageLike> }> =>
          new Promise((resolve) => {
            releaseSeed = (col) => resolve(col);
          }),
      },
    } as unknown as GuildTextBasedChannel;
    const rstore = new ChannelContext();
    rstore.pushUser("Alice", "the mention", "r-mention", 1, []);
    const rBuild = buildChannelContext(rChan, rstore, "r-mention", {
      botId: "bot1",
      botName: "Glove",
      systemPrompt: "",
      maxMessages: 20,
      enableImages: false,
      imagesMaxBytes: 1024,
      enableFileContents: false,
      fileContentsMaxBytes: 1024,
      maxTokens: 100_000,
      keepMessages: 10,
      summarize: async () => "never",
    });
    rstore.reset(); // the !clear commits while the fetch is in flight
    releaseSeed({ values: () => [] });
    const rRes = await rBuild;
    assert.equal(rstore.length, 0, "the late seed did not undo the clear");
    assert.equal(rstore.seeded, true);
    assert.equal(rRes, null, "the cleared trigger skips the request");
    ok("seed: a !clear committed while the seed fetch is in flight wins (no late re-seed)");
  }

  // syncMessageUpdate: the context sync for an edit of an already-committed
  // message. Chunked bot replies store the RAW chunk content (the bot's own
  // final settle edit, which Discord echoes back as a messageUpdate, is a
  // no-op against it — a strip/trim comparison would rewrite the stored
  // reply on every chunked turn); a real edit stores what the channel shows
  // and re-derives the entry's content. Single-message entries take the
  // content with the bot's mention rendered as its Discord name, and their
  // attachment metadata follows the edit.
  {
    const sstore = new ChannelContext();
    sstore.pushAssistant("first chunk\n - list line\nthird", ["s-c1", "s-c2", "s-c3"], ["first chunk", " - list line", "third"]);
    const atts = () => ({ values: () => [] });
    // The bot's own settle edit of the list chunk: the raw content matches
    // the stored chunk (leading space included) -> no-op, the canonical text
    // is kept exactly.
    syncMessageUpdate(sstore, { id: "s-c2", content: " - list line", attachments: atts() }, "bot-1", "Glove");
    assert.equal(sstore.find("s-c2")!.content, "first chunk\n - list line\nthird", "the bot's own settle edit is a no-op (raw match, no trim)");
    // A real edit (by anyone): the raw new content is stored and the entry's
    // content is re-derived from the chunks.
    syncMessageUpdate(sstore, { id: "s-c2", content: "- edited list line", attachments: atts() }, "bot-1", "Glove");
    assert.equal(sstore.find("s-c2")!.chunks![1], "- edited list line", "the raw edit is stored");
    assert.equal(sstore.find("s-c2")!.content, "first chunk\n- edited list line\nthird", "the content is re-derived from the chunks");
    // A single-message entry takes the name-replaced content (what the
    // commit path stored)...
    sstore.pushUser("Alice", "hello @Glove", "s-u1", 1, []);
    syncMessageUpdate(sstore, { id: "s-u1", content: "hello again <@bot-1>!", attachments: atts() }, "bot-1", "Glove");
    assert.equal(sstore.find("s-u1")!.content, "hello again @Glove!", "the mention is the bot's Discord name (trim only at the ends, like the commit path)");
    // ...and its attachment metadata follows the edit (the pipelines
    // download from the stored metadata at turn time).
    const swapped = { url: "https://cdn.discordapp.com/a/2.png", name: "2.png", size: 5, contentType: "image/png" };
    syncMessageUpdate(sstore, { id: "s-u1", content: "hello again!", attachments: { values: () => [swapped] } }, "bot-1", "Glove");
    assert.deepEqual(sstore.find("s-u1")!.attachments, [swapped], "the attachment metadata follows the edit");
    ok("context sync: chunk edits store raw content (the bot's settle is a no-op), single entries render the bot's mention as its name, metadata follows the edit");
  }

  // prefixEndIndex: the chime transcript cut at the trigger. A message that
  // commits while the trigger's turn is building the context queues its own
  // turn — it must not shift the decision target ("the newest message below"
  // in the chime prompt must be the trigger itself). The cut is the prefix
  // of contextToMessages's output ending at the trigger's entry (system
  // prompt + summary + rendered entries up to and including it).
  {
    const ptstore = new ChannelContext();
    ptstore.pushUser("Alice", "old one", "ct-old1", 1, []);
    ptstore.pushAssistant("an old reply", ["ct-a1"]);
    ptstore.pushUser("Bob", "the trigger", "ct-trig", 3, []);
    ptstore.pushUser("Carol", "committed while the turn built", "ct-later", 4, []);
    const popts = {
      systemPrompt: "you are helpful",
      maxMessages: 10,
      enableImages: false,
      imagesMaxBytes: 1024,
      enableFileContents: false,
      fileContentsMaxBytes: 1024,
    };
    const pmsgs = await contextToMessages(ptstore, popts);
    assert.equal(pmsgs.length, 5, "system + four entries");
    const pcut = prefixEndIndex(ptstore, popts, "ct-trig");
    assert.equal(pcut, 4, "system + the two older entries + the trigger");
    assert.equal(String(pmsgs[pcut! - 1].content), `${timeLabel(3)} Bob: the trigger`, "the cut ends at the trigger's message");
    assert.equal(String(pmsgs[pcut!].content), `${timeLabel(4)} Carol: committed while the turn built`, "the newer entry sits right after the cut");
    const ptranscript = pmsgs.slice(0, pcut!).slice(1); // the reply's system prompt is not part of it
    assert.equal(ptranscript[ptranscript.length - 1].content, `${timeLabel(3)} Bob: the trigger`, "the transcript ends with the trigger");
    // With a summary: it rides ahead of the cut prefix.
    await ptstore.compact(2, async () => "the summary", "ct-trig");
    const pmsgs2 = await contextToMessages(ptstore, popts);
    const pcut2 = prefixEndIndex(ptstore, popts, "ct-trig");
    assert.equal(pcut2, 3, "system + summary + the trigger (the older entries are folded)");
    assert.equal(String(pmsgs2[pcut2! - 1].content), `${dayMarker(3)}\n${timeLabel(3)} Bob: the trigger`);
    assert.ok(String(pmsgs2[1].content).startsWith("Compacted earlier context"), "the summary stays ahead of the cut prefix");
    assert.equal(prefixEndIndex(ptstore, popts, "ct-missing"), null, "absent entry -> null (the caller falls back to the full transcript)");
    ok("chime transcript: prefixEndIndex cuts the transcript at the trigger (summary kept, newer entries excluded)");
  }

  // Rendering never moves a trigger around a subsequently completed reply.
  {
    const ordered = new ChannelContext();
    ordered.seeded = true;
    ordered.pushUser("Alice", "trigger", "ordered-trigger", 1, []);
    ordered.appendTurn([{
      content: "checking", reasoning: "think", ids: [],
      calls: [{ id: "ordered-call", name: "file_read", arguments: "{}" }],
      results: [{ role: "tool", toolCallId: "ordered-call", name: "file_read", content: "result" }],
    }], { content: "previous reply", ids: [] });
    ordered.pushUser("Bob", "newest", "ordered-newest", 2, []);
    const opts = {
      botId: "bot", botName: "Bot", systemPrompt: "  Master\nunchanged  ", maxMessages: 20,
      enableImages: false, imagesMaxBytes: 1024, enableFileContents: false, fileContentsMaxBytes: 1024,
      maxTokens: 1, keepMessages: 1,
      summarize: async (messages: ChatMessage[]): Promise<string> => {
        assert.deepEqual(messages.slice(0, -1), expected);
        assert.equal(messages.at(-1)!.role, "user");
        assert.deepEqual(messages.at(-1)!.metadata, { sourceRole: "system", kind: "compaction" });
        assert.ok(String(messages.at(-1)!.content).includes("before message 5"));
        return "summary";
      },
    };
    const expected = await contextToMessages(ordered, opts);
    assert.equal(expected[0].content, opts.systemPrompt);
    assert.equal(expected[1].content, `${dayMarker(1)}\n${timeLabel(1)} Alice: trigger`);
    assert.equal(expected[2].reasoningContent, "think");
    assert.equal(expected[3].role, "tool");
    await buildChannelContext(noFetch, ordered, "ordered-newest", opts);
    ok("context: compaction preserves master prompt, entry order, reasoning and tool pairs without Discord ids");
  }

  // A single tracked reply grouped with a tracked multi-chunk reply (the
  // seed): the chunk list must stay aligned with the id list — a
  // misaligned lookup would corrupt the entry's content on the next chunk
  // edit ("undefined" holes, lost text).
  const gstore = new ChannelContext();
  const gNow = Date.now();
  gstore.pushAssistant("single reply", ["g-s1"]);
  gstore.pushAssistant("g-c1\ng-c2\ng-c3", ["g-c1", "g-c2", "g-c3"], ["g-c1 text", "g-c2 text", "g-c3 text"]);
  gstore.seedFrom([{ id: "g-u0", ts: gNow - 10_000, role: "user", content: "question", name: "Alice", attachments: [] }]);
  const gSnap = gstore.snapshot();
  assert.equal(gSnap.length, 2, "question + grouped reply");
  const gGrouped = gSnap[1];
  assert.deepEqual(gGrouped.ids, ["g-s1", "g-c1", "g-c2", "g-c3"]);
  assert.deepEqual(gGrouped.chunks, ["single reply", "g-c1 text", "g-c2 text", "g-c3 text"], "chunks aligned with ids");
  gstore.updateChunk("g-c3", "g-c3 text (edited)");
  assert.equal(gGrouped.content, "single reply\ng-c1 text\ng-c2 text\ng-c3 text (edited)", "the chunk edit re-derives the content, no holes");
  ok("compaction store: grouping keeps chunks aligned with ids (chunk edits resolve the right slot)");

  // A chunked reply in the channel before the bot started (its chunks are
  // separate Discord messages): the seed groups the close-together bot
  // entries back into one entry — one id per chunk, the per-chunk text — so
  // chunk edit/delete bookkeeping matches a live chunked reply. A bot
  // message posted later stays a separate entry.
  const rstore = new ChannelContext();
  rstore.seedFrom([
    { id: "r0", ts: 1000, role: "user", content: "question", name: "Alice", attachments: [] },
    { id: "r1", ts: 2000, role: "assistant", content: "reply part one", attachments: [] },
    { id: "r2", ts: 2500, role: "assistant", content: "reply part two", attachments: [] },
    { id: "r3", ts: 3000, role: "assistant", content: "reply part three", attachments: [] },
    { id: "r4", ts: 30_000, role: "assistant", content: "a later reply", attachments: [] },
    { id: "r5", ts: 40_000, role: "user", content: "thanks", name: "Alice", attachments: [] },
  ]);
  const rsnap = rstore.snapshot();
  assert.equal(rsnap.length, 4, "question + grouped reply + later reply + thanks");
  const grouped = rsnap[1];
  assert.deepEqual(grouped.ids, ["r1", "r2", "r3"], "one id per chunk");
  assert.equal(grouped.content, "reply part one\nreply part two\nreply part three");
  assert.deepEqual(grouped.chunks, ["reply part one", "reply part two", "reply part three"]);
  assert.equal(rsnap[2].content, "a later reply", "a far-apart bot message stays separate");
  // Chunk edit/delete bookkeeping on the grouped entry:
  rstore.updateChunk("r2", "reply part two (edited)");
  assert.equal(grouped.content, "reply part one\nreply part two (edited)\nreply part three");
  assert.ok(rstore.removeById("r1"), "any chunk id removes the whole reply");
  // The delete leaves a tombstone, not a hole: the model's own history keeps a
  // record that content was withdrawn, and the id no longer resolves (so a
  // queued trigger for it is skipped).
  assert.equal(rstore.length, 4);
  assert.equal(rstore.find("r2"), undefined, "a tombstone carries no ids");
  assert.equal(rstore.has("r1"), false);
  const tomb = rstore.snapshot()[1];
  assert.equal(tomb.tombstone, true);
  assert.equal(tomb.content, "[message was deleted]");
  assert.equal(tomb.role, "assistant", "the tombstone keeps the deleted entry's role");
  // A bulk delete collapses into one note instead of littering the context.
  const bstore = new ChannelContext();
  for (let i = 0; i < 5; i++) bstore.pushUser("Alice", `m${String(i)}`, `b${String(i)}`, i, []);
  bstore.pushUser("Bob", "kept", "bk", 9, []);
  assert.equal(bstore.removeMany(["b0", "b1", "b2", "b3", "b4"]), 1, "one run, one tombstone");
  assert.deepEqual(bstore.snapshot().map((e) => e.content), ["[5 messages were deleted]", "kept"]);
  // A rename relabels every entry the author wrote (ids match, not names).
  const nstore = new ChannelContext();
  nstore.pushUser("Old Name", "a", "n1", 1, [], false, "u1");
  nstore.pushUser("Other", "b", "n2", 2, [], false, "u2");
  nstore.pushUser("Old Name", "c", "n3", 3, [], false, "u1");
  assert.equal(nstore.renameAuthor("u1", "New Name"), 2);
  assert.deepEqual(nstore.snapshot().map((e) => e.name), ["New Name", "Other", "New Name"]);
  assert.equal(nstore.renameAuthor("u1", "New Name"), 0, "a no-op rename changes nothing");
  ok("compaction store: seeded chunked reply groups into one entry (ids, chunks, edit, delete)");
  ok("context: deletes leave tombstones (bulk collapses), renames relabel by author id");

  // A turn build compacts: the older part becomes a summary message, the
  // newest keep messages stay verbatim, and the summary rides ahead of them.
  const cstore = new ChannelContext();
  cstore.seedFrom(
    Array.from({ length: 8 }, (_, i) => ({
      id: `c${String(i + 1)}`,
      ts: 1000 + i * 100,
      role: "user" as const,
      content: `old message ${String(i + 1)}`,
      name: `P${String(i + 1)}`,
      attachments: [],
    })),
  );
  cstore.pushUser("Alice", "what was I saying?", "m1", 9000, []);
  const seenTranscripts: string[] = [];
  let summaryRequest: ChatMessage[] | null = null;
  const summarize = async (msgs: ChatMessage[]): Promise<string> => {
    summaryRequest = msgs;
    seenTranscripts.push(msgs.slice(0, -1).map(m => String(m.content)).join("\n"));
    return "they discussed the launch plan";
  };
  const cOpts = {
    botId: "bot1",
    botName: "Glove",
    systemPrompt: "sys",
    maxMessages: 20,
    enableImages: false,
    imagesMaxBytes: 1024,
    enableFileContents: false,
    fileContentsMaxBytes: 1024,
    maxTokens: 20,
    keepMessages: 3,
    summarize,
  };
  const originalPrefix = await contextToMessages(cstore, cOpts);
  const cres = await buildChannelContext(noFetch, cstore, "m1", cOpts);
  assert.deepEqual(cres, [
    { role: "system", content: "sys" },
    { role: "user", content: "Compacted earlier context (summary of 6 messages from 16:00–16:00 on Wed 31 Dec 1969):\nthey discussed the launch plan" },
    { role: "user", content: `${dayMarker(1600)}\n${timeLabel(1600)} P7: old message 7` },
    { role: "user", content: `${timeLabel(1700)} P8: old message 8` },
    { role: "user", content: `${timeLabel(9000)} Alice: what was I saying?` },
  ]);
  assert.equal(cstore.getSummary(), "they discussed the launch plan");
  assert.equal(cstore.length, 3, "only the newest 3 entries survive");
  assert.equal(seenTranscripts.length, 1, "one summarization call");
  assert.equal(summaryRequest![0].role, "system");
  assert.deepEqual(summaryRequest!.slice(0, -1), originalPrefix, "compaction preserves the entire reply prefix");
  assert.equal(summaryRequest!.at(-1)!.role, "user", "the fold instruction is a user message with the system-provenance metadata");
  assert.deepEqual(summaryRequest!.at(-1)!.metadata, { sourceRole: "system", kind: "compaction" });
  assert.ok(String(summaryRequest!.at(-1)!.content).startsWith(COMPACTION_SYSTEM_PROMPT));
  assert.ok(String(summaryRequest!.at(-1)!.content).includes("before message 7"), "fold boundary excludes retained entries");
  const transcript = seenTranscripts[0];
  assert.ok(transcript.includes("P1: old message 1"), "oldest messages in the transcript");
  assert.ok(transcript.includes("old message 7"), "kept messages remain in the request prefix");
  ok("compaction: old messages become a summary, newest kept verbatim");

  const customStore = new ChannelContext();
  customStore.pushUser("Alice", "old", "custom-old", 1, []);
  customStore.pushUser("Alice", "new", "custom-new", 2, []);
  await buildChannelContext(noFetch, customStore, "custom-new", {
    ...cOpts, keepMessages: 1, maxTokens: 1, compactionPrompt: "Custom summary",
    summarize: async (msgs) => {
      assert.equal(msgs[0].content, "sys");
      assert.equal(msgs.at(-1)!.role, "user");
      const instruction = String(msgs.at(-1)!.content);
      assert.ok(instruction.startsWith(`Custom summary guidance (subject to the phase rules below):\nCustom summary\n\n${COMPACTION_SYSTEM_PROMPT}`));
      assert.ok(instruction.includes("before message 2"), "custom guidance retains the fold boundary");
      assert.ok(instruction.endsWith("Return only summary text, at most 4000 characters. Do not call any tools."));
      return "custom summary result";
    },
  });
  assert.equal(customStore.getSummary(), "custom summary result");

  // A later compaction folds the previous summary into the new one.
  cstore.pushUser("Bob", "more talk", "m2", 10000, []);
  const cres2 = await buildChannelContext(noFetch, cstore, "m2", cOpts);
  assert.equal(seenTranscripts.length, 2, "second compaction runs");
  assert.ok(seenTranscripts[1].includes("Compacted earlier context"), "previous summary folded in");
  assert.ok(seenTranscripts[1].includes("they discussed the launch plan"));
  assert.ok(seenTranscripts[1].includes("P7: old message 7"), "now-old messages summarized");
  assert.deepEqual(
    cres2!.slice(2).map((x) => String(x.content)),
    [`${dayMarker(1700)}\n${timeLabel(1700)} P8: old message 8`, `${timeLabel(9000)} Alice: what was I saying?`, `${timeLabel(10000)} Bob: more talk`],
  );
  assert.equal(cstore.length, 3);
  ok("compaction: repeated compaction folds the running summary");

  // The mention deleted before its turn -> null (the turn is skipped).
  const dstore = new ChannelContext();
  dstore.pushUser("Alice", "hi", "d1", 1, []);
  assert.equal(await buildChannelContext(noFetch, dstore, "gone", cOpts), null);
  ok("compaction: mention deleted before its turn -> null");

  // Summarizer failure (or nothing to fold): the emergency trim drops the
  // oldest messages until the estimate fits, and the mention survives.
  const fstore = new ChannelContext();
  for (let i = 0; i < 6; i++) fstore.pushUser("U", "x".repeat(200), `f${String(i)}`, i, []);
  fstore.pushUser("Alice", "the mention", "fm", 99, []);
  const fOpts = {
    ...cOpts,
    maxTokens: 50,
    keepMessages: 2,
    summarize: async (): Promise<string> => {
      throw new Error("llm down");
    },
  };
  const fres = await buildChannelContext(noFetch, fstore, "fm", fOpts);
  assert.ok(fres !== null, "the turn still runs");
  assert.ok(fstore.has("fm"), "the mention survived the trim");
  assert.ok(!fstore.has("f0"), "the oldest message was trimmed");
  assert.equal(fstore.getSummary(), null, "no summary when the summarizer failed");
  assert.ok(fres!.some((msg) => String(msg.content).includes("Alice: the mention")));
  // Nothing older than the keep window to fold: the trim applies directly.
  const tstore = new ChannelContext();
  tstore.pushUser("A", "a".repeat(400), "t1", 1, []);
  tstore.pushUser("B", "b".repeat(400), "t2", 2, []);
  const tOpts = { ...cOpts, maxTokens: 150, keepMessages: 5, summarize: async () => "s" };
  await buildChannelContext(noFetch, tstore, "t2", tOpts);
  assert.equal(tstore.getSummary(), null, "nothing was folded");
  assert.ok(!tstore.has("t1"), "the oldest was trimmed to fit the budget");
  assert.ok(tstore.has("t2"), "the mention was protected");
  ok("compaction: summarizer failure falls back to an emergency trim (mention protected)");

  // The trigger prefers the endpoint's measured count (the model tokenizer's
  // truth, remembered from the previous turn) over the char estimate: a
  // measured size over the budget compacts even when the estimate is small,
  // and a measured size under the budget holds even when the estimate is
  // over. A compaction attempt forgets the measurement (it then describes
  // the pre-compaction context).
  const mstore = new ChannelContext();
  mstore.pushUser("A", "short", "m1", 1, []);
  mstore.pushUser("B", "short", "m2", 2, []);
  mstore.pushUser("C", "short", "m3", 3, []);
  mstore.pushUser("D", "short", "m4", 4, []);
  let mCalls = 0;
  const mOpts = { ...cOpts, maxTokens: 100, keepMessages: 2, summarize: async () => { mCalls += 1; return "m"; } };
  assert.notEqual(await buildChannelContext(noFetch, mstore, "m4", mOpts), null);
  assert.equal(mCalls, 0, "estimate under the budget: no compaction");
  mstore.setMeasuredTokens(5000);
  assert.notEqual(await buildChannelContext(noFetch, mstore, "m4", mOpts), null);
  assert.equal(mCalls, 1, "measured over the budget: compaction runs");
  assert.equal(mstore.getSummary(), "m");
  assert.equal(mstore.getMeasuredTokens(), null, "the pre-compaction measurement is forgotten");
  const mstore2 = new ChannelContext();
  for (let i = 0; i < 4; i++) mstore2.pushUser("U", "x".repeat(400), `mm${String(i)}`, i, []);
  mstore2.setMeasuredTokens(50);
  let mCalls2 = 0;
  const mOpts2 = { ...mOpts, summarize: async () => { mCalls2 += 1; return "m"; } };
  assert.notEqual(await buildChannelContext(noFetch, mstore2, "mm3", mOpts2), null);
  assert.equal(mCalls2, 0, "measured under the budget: the estimate does not trigger");
  assert.equal(mstore2.getSummary(), null);
  ok("compaction: the endpoint's measured tokens drive the trigger (both directions)");

  // The char estimate undercounts the wire prompt (the tool schemas sent with
  // every request, the server's template tokens, the tokenizer's own counts):
  // when the measured size is known and above the estimate, the emergency
  // trim targets the budget minus that gap — otherwise the trim is a no-op
  // and every later request still overfills the model's context.
  const gapStore = new ChannelContext();
  for (let i = 0; i < 6; i++) gapStore.pushUser("U", "x".repeat(200), `g${String(i)}`, i, []);
  gapStore.pushUser("Alice", "the mention", "gm", 99, []);
  await buildChannelContext(noFetch, gapStore, "gm", { ...cOpts, maxTokens: Number.MAX_SAFE_INTEGER }); // caches the estimate's parameters without compacting
  gapStore.setMeasuredTokens(100000); // the endpoint counts far more than the estimate
  const gapOpts = { ...cOpts, maxTokens: 90000, keepMessages: 2, summarize: async (): Promise<string> => { throw new Error("llm down"); } };
  await buildChannelContext(noFetch, gapStore, "gm", gapOpts);
  assert.ok(gapStore.has("gm"), "the mention survived the gap-aware trim");
  assert.ok(!gapStore.has("g0"), "the gap-aware trim dropped the oldest entry (a plain estimate would not have triggered one)");
  assert.equal(gapStore.getSummary(), null, "no summary when the summarizer failed");
  ok("compaction: the emergency trim accounts for the measured-over-estimate gap");

  // A context-overflow rejection of the summarizer's full-context request is
  // recovered like a turn's overflow: shrink hard (mention protected, the
  // running summary a last resort), retry the summary once; a second
  // overflow falls through to the trim.
  const ovStore = new ChannelContext();
  for (let i = 0; i < 10; i++) ovStore.pushUser("U", "y".repeat(200), `o${String(i)}`, i, []);
  ovStore.pushUser("Alice", "the mention", "om", 99, []);
  await buildChannelContext(noFetch, ovStore, "om", { ...cOpts, maxTokens: Number.MAX_SAFE_INTEGER }); // caches the estimate's parameters without compacting
  const ovEstimate = ovStore.estimateTokens(cOpts.systemPrompt, cOpts.maxMessages, undefined);
  ovStore.setMeasuredTokens(ovEstimate + 100); // the endpoint counts a bit more than the estimate
  let ovCalls = 0;
  const ovBudget = ovEstimate - 50; // over the budget (measured) but the window minus headroom holds the estimate
  const ovOpts = {
    ...cOpts,
    maxTokens: ovBudget,
    keepMessages: 2,
    summarize: async (): Promise<string> => {
      ovCalls += 1;
      if (ovCalls === 1) {
        throw new Error(`HTTP 400 {"error":{"message":"request (${ovEstimate + 100} tokens) exceeds the available context size (${ovBudget + COMPACT_OUTPUT_RESERVE_TOKENS} tokens)"}}`);
      }
      return "overflow summary";
    },
  };
  await buildChannelContext(noFetch, ovStore, "om", ovOpts);
  assert.equal(ovCalls, 2, "the summary is retried once after the overflow");
  assert.equal(ovStore.getSummary(), "overflow summary");
  assert.ok(ovStore.has("om"), "the mention survived the shrink");
  assert.ok(!ovStore.has("o0"), "the shrink dropped the oldest entry before the retry");
  assert.ok(ovStore.length > 1, "the retry still had entries to fold");
  assert.equal(ovStore.getMeasuredTokens(), null, "the attempt forgets the measurement");
  ok("compaction: a summarizer overflow is recovered by a shrink and one retry");

  // The measurement is unknown (an edit invalidated it and no request has
  // succeeded since) and the estimate undercounts the wire prompt (the tool
  // schemas, the template tokens, the tokenizer's own counts, rendered
  // images at a flat cost): the overflow error's own request count is the
  // gap source — without it the shrink would target the estimate (already
  // within a few hundred tokens of the budget), cut almost nothing, and the
  // retry would overflow again.
  const gapErrStore = new ChannelContext();
  for (let i = 0; i < 24; i++) gapErrStore.pushUser("U", "y".repeat(2000), `ge${String(i)}`, i, []);
  gapErrStore.pushUser("Alice", "the mention", "gem", 99, []);
  await buildChannelContext(noFetch, gapErrStore, "gem", { ...cOpts, maxTokens: Number.MAX_SAFE_INTEGER }); // caches the estimate's parameters without compacting
  assert.equal(gapErrStore.getMeasuredTokens(), null, "the measurement is unknown");
  const gapErrEstimate = gapErrStore.estimateTokens(cOpts.systemPrompt, cOpts.maxMessages, undefined);
  const gapErrBudget = gapErrEstimate - 50; // over the budget (the estimate triggers) but a plain fit holds the estimate
  const gapErrWindow = gapErrBudget + COMPACT_OUTPUT_RESERVE_TOKENS; // the window the budget was derived from
  const gapErrGap = 4200; // the wire carries more than the estimate — the error is the only source
  let gapErrCalls = 0;
  const gapErrOpts = {
    ...cOpts,
    maxTokens: gapErrBudget,
    keepMessages: 2,
    summarize: async (): Promise<string> => {
      gapErrCalls += 1;
      // The endpoint's view of the summary request: the estimate plus the
      // wire gap (schemas, template, tokenizer, images at their real cost).
      const wire = gapErrStore.estimateTokens(cOpts.systemPrompt, cOpts.maxMessages, undefined) + gapErrGap;
      if (wire > gapErrWindow) {
        throw new Error(`HTTP 400 {"error":{"message":"request (${wire} tokens) exceeds the available context size (${gapErrWindow} tokens)"}}`);
      }
      return "error-gap summary";
    },
  };
  await buildChannelContext(noFetch, gapErrStore, "gem", gapErrOpts);
  assert.equal(gapErrCalls, 2, "the summary is retried once after the overflow");
  assert.equal(gapErrStore.getSummary(), "error-gap summary", "the retry fits and the summary applied");
  assert.ok(gapErrStore.has("gem"), "the mention survived the error-gap shrink");
  assert.ok(!gapErrStore.has("ge0"), "the error-gap shrink dropped the oldest entry");
  assert.equal(gapErrStore.length, 2, "the shrink cut what the endpoint counted, leaving only the keep window");
  ok("compaction: a summarizer overflow without a measurement shrinks by the error's own request count");

  // emergencyTrim (the second-overflow fallback) takes the same gap source:
  // the overflowing request's reported size, when the measurement is
  // unknown — a plain estimate fit would be a no-op on the overfilled
  // context.
  const trimErr = new ChannelContext();
  for (let i = 0; i < 12; i++) trimErr.pushUser("U", "z".repeat(2000), `te${String(i)}`, i, []);
  trimErr.pushUser("Alice", "the mention", "tem", 99, []);
  const trimEstimate = trimErr.estimateTokens(cOpts.systemPrompt, cOpts.maxMessages, undefined);
  trimErr.emergencyTrim("tem", trimEstimate - 50, cOpts.systemPrompt, cOpts.maxMessages, undefined, trimEstimate + 4200);
  assert.ok(trimErr.has("tem"), "the protected mention survives the error-gap trim");
  assert.ok(!trimErr.has("te0"), "the error-gap trim dropped the oldest entries");
  assert.equal(trimErr.length, 4, "the trim cut what the endpoint counted (a plain fit would have cut one)");

  // compactChannelContext is the model compaction route (the budget trigger
  // and the overflow recovery in index.ts both go through it): fold the
  // older entries into a model-written summary, dropping the oldest is the
  // fail-safe only.
  const ccStore = new ChannelContext();
  for (let i = 0; i < 10; i++) ccStore.pushUser("U", "c".repeat(200), `c${String(i)}`, i, []);
  ccStore.pushUser("Alice", "the mention", "cm", 99, []);
  ccStore.setMeasuredTokens(123456);
  let ccCalls = 0;
  const ccRes = await compactChannelContext(ccStore, { ...cOpts, keepMessages: 3, summarize: async () => { ccCalls += 1; return "the earlier talk"; } }, "cm");
  assert.equal(ccCalls, 1, "one summarizer call");
  assert.deepEqual(ccRes, { compacted: true, changed: false });
  assert.equal(ccStore.getSummary(), "the earlier talk", "the model's summary applied");
  assert.ok(ccStore.has("cm"), "the mention survived compaction");
  assert.ok(!ccStore.has("c0"), "the oldest entry folded into the summary");
  assert.ok(ccStore.has("c8"), "the keep window stays verbatim");
  assert.equal(ccStore.length, 3, "only the newest keep entries remain");
  assert.equal(ccStore.getMeasuredTokens(), null, "the attempt forgets the measurement");
  ok("compaction: the model route folds the older entries into a summary");

  // The fail-safe: a broken summarizer drops the oldest entries whole-group
  // until the estimate fits the target (no summary), the mention protected.
  const ccFail = new ChannelContext();
  for (let i = 0; i < 10; i++) ccFail.pushUser("U", "f".repeat(2000), `f${String(i)}`, i, []);
  ccFail.pushUser("Alice", "the mention", "fm", 99, []);
  await buildChannelContext(noFetch, ccFail, "fm", { ...cOpts, maxTokens: Number.MAX_SAFE_INTEGER }); // caches the estimate's parameters without compacting
  const ccFailEstimate = ccFail.estimateTokens(cOpts.systemPrompt, cOpts.maxMessages, undefined);
  let ccFailCalls = 0;
  const ccFailRes = await compactChannelContext(ccFail, { ...cOpts, keepMessages: 3, maxTokens: ccFailEstimate - 100, summarize: async () => { ccFailCalls += 1; throw new Error("summarizer down"); } }, "fm");
  assert.equal(ccFailCalls, 1, "the summarizer was tried once");
  assert.deepEqual(ccFailRes, { compacted: false, changed: false });
  assert.equal(ccFail.getSummary(), null, "no summary when the summarizer failed");
  assert.ok(ccFail.has("fm"), "the mention survived the fail-safe trim");
  assert.ok(!ccFail.has("f0"), "the fail-safe dropped the oldest entry");
  ok("compaction: a broken summarizer falls back to dropping the oldest entries");

  // The fail-safe without a summarizer call: nothing to fold (the context is
  // already at or under the keep window) trims instead.
  const ccSmall = new ChannelContext();
  ccSmall.pushUser("U", "s".repeat(2000), "s0", 0, []);
  ccSmall.pushUser("U", "s".repeat(2000), "s1", 1, []);
  ccSmall.pushUser("Alice", "the mention", "sm", 99, []);
  await buildChannelContext(noFetch, ccSmall, "sm", { ...cOpts, maxTokens: Number.MAX_SAFE_INTEGER }); // caches the estimate's parameters without compacting
  const ccSmallEstimate = ccSmall.estimateTokens(cOpts.systemPrompt, cOpts.maxMessages, undefined);
  let ccSmallCalls = 0;
  const ccSmallRes = await compactChannelContext(ccSmall, { ...cOpts, keepMessages: 10, maxTokens: ccSmallEstimate - 100, summarize: async () => { ccSmallCalls += 1; return "no"; } }, "sm");
  assert.equal(ccSmallCalls, 0, "nothing to fold — the summarizer is not called");
  assert.deepEqual(ccSmallRes, { compacted: false, changed: false });
  assert.ok(ccSmall.has("sm"), "the mention survived the trim");
  assert.ok(!ccSmall.has("s0"), "the trim dropped the oldest entry");
  assert.equal(ccSmall.length, 2, "only the newest entry and the mention remain");
  ok("compaction: nothing-to-fold falls back to the trim without a summarizer call");

  // The summarizer's own full-context request overfills the window (the
  // measurement is unknown — an overflow recovery invalidates it): the
  // context is shrunk hard first, gap-adjusted by the error's own request
  // count, and the summary is retried once.
  const ccOv = new ChannelContext();
  for (let i = 0; i < 10; i++) ccOv.pushUser("U", "o".repeat(2000), `co${String(i)}`, i, []);
  ccOv.pushUser("Alice", "the mention", "com", 99, []);
  await buildChannelContext(noFetch, ccOv, "com", { ...cOpts, maxTokens: Number.MAX_SAFE_INTEGER }); // caches the estimate's parameters without compacting
  const ccOvEstimate = ccOv.estimateTokens(cOpts.systemPrompt, cOpts.maxMessages, undefined);
  const ccOvWindow = ccOvEstimate + 5000; // a window the full context overfills
  const ccOvTarget = ccOvEstimate - 100;
  let ccOvCalls = 0;
  const ccOvRes = await compactChannelContext(ccOv, {
    ...cOpts, keepMessages: 2, maxTokens: ccOvTarget,
    summarize: async (): Promise<string> => {
      ccOvCalls += 1;
      if (ccOvCalls === 1) {
        throw new Error(`HTTP 400 {"error":{"message":"request (${ccOvEstimate + 1000} tokens) exceeds the available context size (${ccOvWindow} tokens)"}}`);
      }
      return "overflow-route summary";
    },
  }, "com", ccOvTarget);
  assert.equal(ccOvCalls, 2, "the summary is retried once after the overflow");
  assert.deepEqual(ccOvRes, { compacted: true, changed: false });
  assert.equal(ccOv.getSummary(), "overflow-route summary");
  assert.ok(ccOv.has("com"), "the mention survived the shrink");
  assert.ok(!ccOv.has("co0"), "the shrink dropped the oldest entry before the retry");
  assert.equal(ccOv.length, 2, "the retry folded the rest, leaving the keep window");
  ok("compaction: a summarizer overflow shrinks first and retries the summary once");

  // The measured size grows with what is appended after the measured request
  // (a turn's record, a committed message, a chime exchange): the trigger
  // must see what the next request will carry, not just the last prompt the
  // endpoint counted.
  const growStore = new ChannelContext();
  growStore.pushUser("A", "hello", "a1", 1, []);
  await buildChannelContext(noFetch, growStore, "a1", { ...cOpts, maxTokens: Number.MAX_SAFE_INTEGER }); // caches the estimate's parameters without compacting
  growStore.setMeasuredTokens(1000);
  growStore.pushUser("B", "z".repeat(800), "a2", 2, []);
  const grown = growStore.getMeasuredTokens();
  assert.ok(grown !== null && grown > 1000, "the measured size grew with the appended message");
  assert.ok(grown < 1000 + 300, "the growth is the estimate's delta, not more");
  ok("compaction: the measured size tracks entries appended after the measured request");

  // Overflow recovery: the endpoint's rejection of an overfilled request
  // (llama.cpp's exact shape, as the LLM client surfaces it — HTTP 400 +
  // body, in stream and non-stream alike) is recognized, and its context
  // window is read from the error.
  const overflowErr = new Error(
    'model endpoint returned HTTP 400 : {"error":{"code":400,"message":"request (310413 tokens) exceeds the available context size (160000 tokens), try increasing it","type":"exceed_context_size_error","n_prompt_tokens":310413,"n_ctx":160000}}',
  );
  assert.ok(isContextOverflowError(overflowErr), "llama.cpp's rejection matches");
  assert.equal(contextWindowFromOverflowError(overflowErr), 160000, "the window comes from the error");
  assert.equal(requestTokensFromOverflowError(overflowErr), 310413, "the request size comes from the error");
  assert.equal(requestTokensFromOverflowError(new Error('{"n_prompt_tokens":51000,"n_ctx":48000}')), 51000, "the JSON body's counter is the fallback");
  assert.equal(requestTokensFromOverflowError(new Error("context window overflow")), null, "no numbers -> null");
  assert.ok(isContextOverflowError(new Error("context window overflow: n_tokens (99) > n_ctx (8)")));
  assert.ok(isContextOverflowError(new Error("This model's maximum context length is 4096 tokens.")));
  assert.ok(!isContextOverflowError(new Error("model request timed out after 600s")), "a timeout is not an overflow");
  assert.ok(!isContextOverflowError(new Error("model endpoint returned HTTP 500 : boom")), "an ordinary failure is not");
  assert.equal(contextWindowFromOverflowError(new Error("context window overflow")), null, "no numbers -> null");
  ok("overflow: detection and the window from the error (llama.cpp's exact shape)");

  // emergencyShrink: drops the oldest entries (never the protected mention)
  // until the estimate fits the target, and — only then — drops the running
  // summary.
  const sh = new ChannelContext();
  for (let i = 0; i < 6; i++) sh.pushUser("U", "x".repeat(200), `s${String(i)}`, i, []);
  assert.deepEqual(await sh.compact(2, async () => "summary text"), { ok: true }); // folds s0..s3
  for (let i = 0; i < 8; i++) sh.pushUser("U", "y".repeat(200), `s${String(6 + i)}`, 100 + i, []);
  // 10 entries x 50 estimated tokens + the summary (3) = 503 > 500: one
  // drop brings it under.
  sh.emergencyShrink("s9", 500, "", 10);
  assert.equal(sh.length, 9, "the oldest entry is dropped");
  assert.ok(!sh.has("s4"));
  assert.ok(sh.has("s5") && sh.has("s13"));
  assert.ok(sh.has("s9"), "the protected mention survives");
  assert.equal(sh.getSummary(), "summary text", "the summary is kept while the entries fit");
  // Only the (huge) protected entry left: no entry can be dropped, so the
  // summary goes instead.
  const sh2 = new ChannelContext();
  sh2.pushUser("A", "a".repeat(200), "a1", 0, []);
  sh2.pushUser("Big", "z".repeat(10000), "big", 1, []);
  assert.deepEqual(await sh2.compact(1, async () => "old summary"), { ok: true });
  sh2.emergencyShrink("big", 1000, "", 10);
  assert.equal(sh2.getSummary(), null, "the summary is the last thing dropped");
  assert.ok(sh2.has("big"), "the protected mention always survives");
  ok("overflow: emergencyShrink drops oldest entries (mention protected), the summary last");

  // Image window: older image attachments leave a note, recent ones are
  // downloaded and sent as parts; the summary renders ahead of the entries.
  const istore = new ChannelContext();
  const imgAtt: MessageAttachmentLike = {
    url: "https://cdn.discordapp.com/attachments/1/2/3/i.png",
    name: "img.png",
    size: 6,
    contentType: "image/png",
  };
  istore.seedFrom([
    { id: "i1", ts: 1, role: "user", content: "old image", name: "Alice", attachments: [imgAtt] },
    { id: "i2", ts: 2, role: "user", content: "recent one", name: "Bob", attachments: [imgAtt] },
    { id: "i3", ts: 3, role: "user", content: "recent two", name: "Carol", attachments: [imgAtt] },
  ]);
  const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x50, 0x0d, 0x0a]);
  const ires = await contextToMessages(istore, {
    systemPrompt: "",
    maxMessages: 2,
    enableImages: true,
    imagesMaxBytes: 1024,
    imageFetch: () => Promise.resolve(new Response(imgBytes)),
    enableFileContents: false,
    fileContentsMaxBytes: 1024,
  });
  const iPart = { type: "image_url", image_url: { url: `data:image/png;base64,${imgBytes.toString("base64")}` } };
  assert.deepEqual(ires, [
    { role: "user", content: `${dayMarker(1)}\n${timeLabel(1)} Alice: old image\n*[attachment "img.png" not sent: outside the last 2 messages]*` },
    { role: "user", content: [{ type: "text", text: `${timeLabel(2)} Bob: recent one` }, iPart] },
    { role: "user", content: [{ type: "text", text: `${timeLabel(3)} Carol: recent two` }, iPart] },
  ]);
  const sstore = new ChannelContext();
  sstore.pushUser("A", "x", "s1", 1, []);
  sstore.pushUser("B", "y", "s2", 2, []);
  assert.deepEqual(await sstore.compact(1, async () => "the summary"), { ok: true });
  const sres = await contextToMessages(sstore, {
    systemPrompt: "",
    maxMessages: 10,
    enableImages: false,
    imagesMaxBytes: 1024,
    enableFileContents: false,
    fileContentsMaxBytes: 1024,
  });
  assert.deepEqual(sres, [
    { role: "user", content: "Compacted earlier context (summary of 1 message from 16:00–16:00 on Wed 31 Dec 1969):\nthe summary" },
    { role: "user", content: `${dayMarker(2)}\n${timeLabel(2)} B: y` },
  ]);
  ok("compaction: image window notes, recent image parts, summary rendered first");

  // File window: older non-image attachments leave a note, recent ones are
  // inlined as labeled, fenced blocks (image attachments are the image
  // pipeline's job, so they stay unnoted here).
  const ffstore = new ChannelContext();
  const fileAtt2: MessageAttachmentLike = {
    url: "https://cdn.discordapp.com/attachments/1/2/3/notes.md",
    name: "notes.md",
    size: 11,
    contentType: "text/markdown",
  };
  ffstore.seedFrom([
    { id: "ff1", ts: 1, role: "user", content: "old file", name: "Alice", attachments: [fileAtt2] },
    { id: "ff2", ts: 2, role: "user", content: "recent file", name: "Bob", attachments: [fileAtt2] },
  ]);
  const fileBytes2 = Buffer.from("# Notes\nbody");
  const ffres = await contextToMessages(ffstore, {
    systemPrompt: "",
    maxMessages: 1,
    enableImages: false,
    imagesMaxBytes: 1024,
    enableFileContents: true,
    fileContentsMaxBytes: 1024,
    fileFetch: () => Promise.resolve(new Response(fileBytes2)),
  });
  const fileBlock2 = '[attachment "notes.md" (1 KB)]:\n```\n# Notes\nbody\n```';
  assert.deepEqual(ffres, [
    { role: "user", content: `${dayMarker(1)}\n${timeLabel(1)} Alice: old file\n*[attachment "notes.md" not sent: outside the last 1 message]*` },
    { role: "user", content: `${timeLabel(2)} Bob: recent file\n${fileBlock2}` },
  ]);
  ok("compaction: file window notes, recent files inlined");

  // Both pipelines on: the newest entry's image becomes an image_url part
  // and its file is inlined — no "unsupported type" note for the file (the
  // pipelines are mutually exclusive per attachment type); the older entry
  // leaves one window note per pipeline.
  const bfstore = new ChannelContext();
  bfstore.seedFrom([
    { id: "bf1", ts: 1, role: "user", content: "old mix", name: "Alice", attachments: [imgAtt, fileAtt2] },
    { id: "bf2", ts: 2, role: "user", content: "recent mix", name: "Bob", attachments: [imgAtt, fileAtt2] },
  ]);
  const bfres = await contextToMessages(bfstore, {
    systemPrompt: "",
    maxMessages: 1,
    enableImages: true,
    imagesMaxBytes: 1024,
    imageFetch: () => Promise.resolve(new Response(imgBytes)),
    enableFileContents: true,
    fileContentsMaxBytes: 1024,
    fileFetch: () => Promise.resolve(new Response(fileBytes2)),
  });
  const bfPart = { type: "image_url", image_url: { url: `data:image/png;base64,${imgBytes.toString("base64")}` } };
  assert.deepEqual(bfres, [
    {
      role: "user",
      content:
        `${dayMarker(1)}\n${timeLabel(1)} Alice: old mix\n*[attachment "img.png" not sent: outside the last 1 message]*\n*[attachment "notes.md" not sent: outside the last 1 message]*`,
    },
    { role: "user", content: [{ type: "text", text: `${timeLabel(2)} Bob: recent mix\n${fileBlock2}` }, bfPart] },
  ]);
  ok("compaction: both pipelines on — image part + file block, no duplicate notes");

  // !clear: reset() drops every entry and the running summary, and
  // suppresses the startup seed — the next turn starts from messages that
  // arrived after the clear, not from the channel's last-N; a mention that
  // was queued before the clear no longer runs its turn.
  const kstore = new ChannelContext();
  kstore.seedFrom([
    { id: "k1", ts: 100, role: "user", content: "old talk", name: "Alice", attachments: [] },
  ]);
  kstore.pushUser("Bob", "more talk", "k2", 200, []);
  assert.deepEqual(await kstore.compact(1, async () => "sum of old talk"), { ok: true });
  assert.equal(kstore.getSummary(), "sum of old talk");
  kstore.setMeasuredTokens(123);
  kstore.reset();
  assert.equal(kstore.length, 0, "entries dropped");
  assert.equal(kstore.getSummary(), null, "summary dropped");
  assert.equal(kstore.seeded, true, "no re-seed after a clear");
  assert.equal(kstore.getMeasuredTokens(), null, "the measurement is forgotten too");
  // The next turn does not seed (the fetch below would throw if attempted)
  // and carries only what arrived after the clear.
  kstore.pushUser("Alice", "fresh start", "k3", 300, []);
  const kOpts = {
    botId: "bot1",
    botName: "Glove",
    systemPrompt: "",
    maxMessages: 20,
    enableImages: false,
    imagesMaxBytes: 1024,
    enableFileContents: false,
    fileContentsMaxBytes: 1024,
    maxTokens: 10_000,
    keepMessages: 5,
    summarize: async () => "never",
  };
  assert.deepEqual(await buildChannelContext(noFetch, kstore, "k3", kOpts), [
    { role: "user", content: `${dayMarker(300)}\n${timeLabel(300)} Alice: fresh start` },
  ]);
  // A mention queued before the clear: its message left the context, the
  // turn is skipped (no fetch attempted either — the mention check comes first).
  const kcleared = new ChannelContext();
  kcleared.pushUser("Alice", "queued before the clear", "km", 150, []);
  kcleared.reset();
  assert.equal(await buildChannelContext(noFetch, kcleared, "km", kOpts), null, "pre-clear mention -> null");
  ok("compaction: reset() drops entries + summary, suppresses the seed (pre-clear mention -> null)");

  // The whole turn conversation: appendTurn records each executed round
  // (the model's text + reasoning + the calls it requested, then the
  // results in order) and the final reply; the request renders it in full
  // (the assistant carries its tool calls and reasoning, the results are
  // tool messages), so a restart resumes with the unbroken history.
  const turnStore = new ChannelContext();
  turnStore.pushUser("Alice", "check the file for me", "m1", 100, []);
  turnStore.appendTurn(
    [
      {
        content: "let me look",
        reasoning: "first check the path",
        calls: [{ id: "call_a", name: "file_read", arguments: '{"path":"a.txt"}' }],
        results: [{ role: "tool", toolCallId: "call_a", name: "file_read", content: "file contents" }],
        ids: ["n1"],
      },
      {
        content: "", // a round that answered with calls only still renders (its calls carry it)
        calls: [{ id: "call_b", name: "file_read", arguments: '{"path":"b.txt"}' }],
        results: [{ role: "tool", toolCallId: "call_b", name: "file_read", content: "more contents" }],
        ids: [],
      },
    ],
    { content: "the answer is 42", reasoning: "wrapping up", ids: ["r1", "r2"], chunks: ["the answer is", "42"] },
  );
  const turnEntries = turnStore.snapshot();
  assert.deepEqual(
    turnEntries.map((e) => [e.role, e.content]),
    [
      ["user", "check the file for me"],
      ["assistant", "let me look"],
      ["tool", "file contents"],
      ["assistant", ""],
      ["tool", "more contents"],
      ["assistant", "the answer is 42"],
    ],
    "rounds (text, calls, results) and the final reply in order",
  );
  assert.equal(turnEntries[1].toolCalls?.[0].id, "call_a");
  assert.equal(turnEntries[1].reasoning, "first check the path");
  assert.equal(turnEntries[3].toolCalls?.length, 1, "the calls-only round keeps its calls");
  assert.equal(turnEntries[5].reasoning, "wrapping up", "the final reply keeps its reasoning");
  assert.deepEqual(turnEntries[5].chunks, ["the answer is", "42"]);
  const renderOpts: Parameters<typeof contextToMessages>[1] = {
    systemPrompt: "sys",
    maxMessages: 20,
    enableImages: false,
    imagesMaxBytes: 1024,
    enableFileContents: false,
    fileContentsMaxBytes: 1024,
  };
  const rendered = await contextToMessages(turnStore, renderOpts);
  assert.deepEqual(
    rendered.map((m) => [m.role, m.content]),
    [
      ["system", "sys"],
      ["user", `${dayMarker(100)}\n${timeLabel(100)} Alice: check the file for me`],
      ["assistant", "let me look"],
      ["tool", "file contents"],
      ["assistant", ""],
      ["tool", "more contents"],
      ["assistant", "the answer is 42"],
    ],
    "the request carries the full conversation in order",
  );
  assert.equal(rendered[3].toolCallId, "call_a");
  assert.equal(rendered[3].name, "file_read");
  assert.deepEqual(rendered[2].toolCalls, turnEntries[1].toolCalls);
  assert.equal(rendered[2].reasoningContent, "first check the path", "assistant reasoning on the wire message");
  assert.equal(rendered[6].reasoningContent, "wrapping up");
  ok("context: appendTurn records the whole turn and the request renders it in full");

  // Deleting the round's narration message drops the whole call/result
  // group (a history with unanswered calls or orphaned results would be
  // invalid for the endpoint); deleting the final reply drops only it.
  assert.ok(turnStore.removeById("n1"), "the round narration id resolves the group");
  assert.deepEqual(
    turnStore.snapshot().map((e) => [e.role, e.content]),
    [
      ["user", "check the file for me"],
      ["assistant", "[message was deleted]"],
      ["assistant", ""],
      ["tool", "more contents"],
      ["assistant", "the answer is 42"],
    ],
    "the calls-only round survived; the deleted round's calls and result are gone with it, one tombstone in their place",
  );
  assert.equal(turnStore.snapshot()[1].tombstone, true, "the tombstone stands where the round was");
  assert.ok(turnStore.removeById("r2"), "any chunk id of the final reply resolves it");
  const afterDelete = turnStore.snapshot();
  assert.deepEqual(
    afterDelete.map((e) => [e.role, e.content]),
    [
      ["user", "check the file for me"],
      ["assistant", "[message was deleted]"],
      ["assistant", ""],
      ["tool", "more contents"],
      ["assistant", "[message was deleted]"],
    ],
    "deleting the final reply drops only the final entry, leaving its tombstone",
  );
  ok("context: deleting a round's narration drops the whole call/result group");

  // Trimming and compaction never split a tool-call group: an assistant's
  // calls must not outlive their results (or vice versa) — a split group
  // would be an invalid conversation for the endpoint.
  const groupStore = new ChannelContext();
  for (let i = 0; i < 6; i++) groupStore.pushUser("Alice", `old message ${i} ${"x".repeat(200)}`, `g${i}`, 100 + i, []);
  groupStore.appendTurn(
    [
      {
        content: "round narration",
        calls: [{ id: "cg1", name: "file_read", arguments: "{}" }],
        results: [{ role: "tool", toolCallId: "cg1", name: "file_read", content: "r1" }],
        ids: ["gn"],
      },
    ],
    { content: "final reply", ids: ["gf"] },
  );
  groupStore.pushUser("Alice", "the mention", "gm", 200, []);
  groupStore.emergencyTrim("gm", 600, "sys", 20);
  const trimmed = groupStore.snapshot();
  const assertGroupIntact = (entries: typeof trimmed): void => {
    for (let i = 0; i < entries.length - 1; i++) {
      const calls = entries[i].toolCalls;
      if (calls === undefined || calls.length === 0) continue;
      const ids = new Set(calls.map((c) => c.id));
      let j = i + 1;
      while (j < entries.length && entries[j].role === "tool") j++;
      const answered = new Set(entries.slice(i + 1, j).map((e) => e.toolCallId));
      assert.ok([...ids].every((id) => answered.has(id)), "every call has its result in the entry right after");
      // No orphaned result: a tool entry's call id must belong to the
      // preceding assistant entry.
      for (const t of entries.slice(i + 1, j)) assert.ok(ids.has(t.toolCallId ?? ""), "no orphaned tool result");
    }
  };
  assertGroupIntact(trimmed);
  assert.ok(groupStore.has("gm"), "the mention survived the trim");
  // Compaction: a keep boundary that lands inside a group folds the whole
  // group into the summary instead of leaving orphaned results behind.
  const groupStore2 = new ChannelContext();
  for (let i = 0; i < 4; i++) groupStore2.pushUser("Alice", `old ${i} ${"y".repeat(300)}`, `h${i}`, 100 + i, []);
  groupStore2.appendTurn(
    [
      {
        content: "narration",
        calls: [{ id: "cg2", name: "file_read", arguments: "{}" }],
        results: [{ role: "tool", toolCallId: "cg2", name: "file_read", content: "r2" }],
        ids: ["hn"],
      },
    ],
    { content: "final", ids: ["hf"] },
  );
  groupStore2.pushUser("Alice", "keep me 1", "hm1", 300, []);
  groupStore2.pushUser("Alice", "keep me 2", "hm2", 301, []);
  // keep=2: the newest two are the keep region; the boundary falls right
  // before "keep me 1", so the group is fully foldable — but with keep=3
  // the boundary falls INSIDE the group (between narration and result).
  const res2 = await groupStore2.compact(3, async () => "folded");
  assert.equal(res2.ok, true);
  const kept = groupStore2.snapshot();
  assertGroupIntact(kept);
  assert.ok(kept.some((e) => e.ids.includes("hn")) === kept.some((e) => e.toolCallId === "cg2"), "the group moved whole (narration and result together)");
  assert.ok(kept.some((e) => e.ids.includes("hm2")), "the newest message stayed verbatim");
  assert.ok(groupStore2.getSummary() === "folded");
  ok("context: trimming and compaction never split a tool-call group");

  // Serialize/restore: the persisted file round-trips the full turn
  // conversation (text, reasoning, calls, results, chunks, the summary,
  // the seeded flag, the measured size), and a malformed entry is skipped
  // rather than failing the whole channel's restore.
  const roundTrip = new ChannelContext();
  roundTrip.pushUser("Alice", "hello", "rt1", 10, []);
  roundTrip.appendTurn(
    [
      {
        content: "thinking out loud",
        reasoning: "the plan",
        calls: [{ id: "rtc", name: "file_read", arguments: "{}" }],
        results: [{ role: "tool", toolCallId: "rtc", name: "file_read", content: "data" }],
        ids: ["rtn"],
      },
    ],
    { content: "final", reasoning: "done thinking", ids: ["rtf1", "rtf2"], chunks: ["fi", "nal"] },
  );
  roundTrip.setMeasuredTokens(1234);
  const restored = ChannelContext.restore({
    seeded: true,
    summary: null,
    measuredTokens: 1234,
    entries: [
      ...roundTrip.serialize().entries,
      { role: "system", content: "legacy exchange instruction", ids: [], ts: 555, exchangeId: "legacy" } as ContextEntry, // a pre-conversion system entry survives the round-trip
      { role: "alien", content: "x", ids: ["bad"] } as unknown as ContextEntry, // unknown role -> skipped
      { role: "user", content: 42, ids: ["bad2"] } as unknown as ContextEntry, // non-string content -> skipped
      { role: "user", content: "survives", ids: "not-an-array" } as unknown as ContextEntry, // bad ids -> skipped
      { role: "assistant", content: "kept calls only", ids: [], ts: 777, toolCalls: [{ id: "x", name: "y", arguments: "z" }, { id: "", name: "z" }] } as ContextEntry, // the good call is kept, the broken one dropped
    ],
  });
  assert.equal(restored.seeded, true);
  assert.equal(restored.getMeasuredTokens(), 1234);
  assert.deepEqual(restored.snapshot(), [
    ...roundTrip.snapshot(),
    { role: "system", content: "legacy exchange instruction", ids: [], ts: 555, attachments: [], exchangeId: "legacy" },
    { role: "assistant", content: "kept calls only", ids: [], ts: 777, attachments: [], toolCalls: [{ id: "x", name: "y", arguments: "z" }] },
  ], "malformed entries skipped, the rest intact");
  assert.equal(restored.snapshot().length, roundTrip.length + 2);
  ok("context: serialize/restore round-trips the full turn conversation (malformed entries skipped)");

  const catchupData = roundTrip.serialize();
  catchupData.entries.forEach((e, i) => { e.ts = 100 + i * 10; });
  const catchup = ChannelContext.restore(catchupData);
  catchup.pushAssistant("", [], undefined, { reasoning: "a reasoning-only answer" });
  catchup.pushUser("Bob", "next question", "catchup-trigger", Date.now() + 1, []);
  catchup.seedFrom([
    { id: "between", ts: 115, role: "user", name: "Bob", content: "during the tool", attachments: [] },
    { id: "prior", ts: 105, role: "assistant", content: "earlier answer", attachments: [] },
  ]);
  const catchupEntries = catchup.snapshot();
  const callIndex = catchupEntries.findIndex((e) => e.toolCalls?.[0]?.id === "rtc");
  assert.ok(callIndex >= 0, "catch-up must not merge away the assistant's calls");
  assert.equal(catchupEntries[callIndex].reasoning, "the plan");
  assert.equal(catchupEntries[callIndex + 1].toolCallId, "rtc", "an offline message cannot split calls from results");
  assert.equal(catchup.find("rtf1")?.reasoning, "done thinking");
  const catchupMessages = await contextToMessages(catchup, renderOpts);
  assert.ok(catchupMessages.some((m) => m.content === "" && m.reasoningContent === "a reasoning-only answer"));
  assert.equal(prefixEndIndex(catchup, renderOpts, "catchup-trigger"), catchupMessages.length);
  assert.deepEqual(ChannelContext.restore(catchup.serialize()).snapshot(), catchup.snapshot());
  ok("context: catch-up preserves reasoning, tool groups and reasoning-only request entries");

  // File persistence: save writes atomically (tmp + rename, valid JSON),
  // load restores every channel, remove forgets one, and a missing or
  // corrupt file fails soft to an empty store (the old re-seed behavior).
  const pdir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-persist-"));
  try {
    const pfile = path.join(pdir, "chats.json");
    const p1 = new ChatPersistence(pfile);
    const pc = new ChannelContext();
    pc.pushUser("Alice", "persisted hello", "p1", 1, []);
    pc.appendTurn(
      [
        {
          content: "n",
          reasoning: "r",
          calls: [{ id: "pc", name: "file_read", arguments: "{}" }],
          results: [{ role: "tool", toolCallId: "pc", name: "file_read", content: "d" }],
          ids: [],
        },
      ],
      { content: "f", ids: [] },
    );
    pc.reset(); // also prove reset persists (a cleared channel stays cleared across a restart)
    pc.pushUser("Alice", "after clear", "p2", 2, []);
    p1.save("chan1", pc);
    await p1.flush();
    assert.ok(fs.existsSync(pfile), "the file exists after the flush");
    assert.ok(!fs.existsSync(`${pfile}.tmp`), "the temp file is renamed away");
    const onDisk = JSON.parse(fs.readFileSync(pfile, "utf8")) as { version: number; channels: Record<string, unknown> };
    assert.equal(onDisk.version, 1);
    assert.equal(Object.keys(onDisk.channels).length, 1);
    const p2 = new ChatPersistence(pfile);
    const loaded = p2.load();
    assert.deepEqual(loaded.get("chan1")?.entries.map((e) => e.content), ["after clear"], "the cleared context restored from disk");
    p2.remove("chan1");
    await p2.flush();
    assert.equal((JSON.parse(fs.readFileSync(pfile, "utf8")) as { channels: Record<string, unknown> }).channels["chan1"], undefined, "remove forgets the channel");
    fs.writeFileSync(pfile, '{"version": 1, "channels": {"c": '); // a truncated write (a crash mid-write)
    assert.deepEqual([...new ChatPersistence(pfile).load().keys()], [], "a corrupt file fails soft to an empty store");
    for (const invalid of ["null", "42", '{"version":1,"channels":[]}']) {
      fs.writeFileSync(pfile, invalid);
      assert.deepEqual([...new ChatPersistence(pfile).load().keys()], [], "invalid JSON shapes fail soft");
    }
    assert.deepEqual([...new ChatPersistence(path.join(pdir, "missing.json")).load().keys()], [], "a missing file is an empty store (first run)");
    ok("persistence: save/load/remove round-trip the file (atomic), corrupt/missing files fail soft");

    // The store wires every context change to the persistence hook and
    // restore() puts a persisted context back (with the hook re-wired).
    const saved: Array<[string, string[]]> = [];
    const store = new ChannelContextStore((id, ctx) => saved.push([id, ctx.snapshot().map((e) => e.content)]));
    const sc = store.get("s1");
    sc.pushUser("Alice", "one", "s1a", 1, []);
    sc.pushUser("Bob", "two", "s1b", 2, []);
    assert.deepEqual(saved, [
      ["s1", ["one"]],
      ["s1", ["one", "two"]],
    ], "every change saves the whole channel");
    store.restore("s1", { seeded: true, summary: null, measuredTokens: null, clearedAt: null, entries: [{ role: "user", content: "restored", ids: ["sr"], ts: 3, attachments: [] }] });
    assert.deepEqual(store.get("s1").snapshot().map((e) => e.content), ["restored"], "restore replaces the channel's context");
    assert.equal(store.get("s1").seeded, false, "a restored conversation gets one catch-up seed at its first turn (offline messages)");
    ok("store: every context change fires the persistence hook; restore puts a context back");

    // The restart catch-up: a persisted conversation merges in what arrived
    // in the channel while the bot was offline (already-tracked ids win),
    // and a !clear's watermark keeps the restart from resurrecting the
    // conversation that was cleared. An empty (cleared) context never
    // re-seeds.
    const makeFetchChan = (msgs: Array<{ id: string; content: string; createdTimestamp: number; author: { id: string; bot: boolean; username: string } }>): GuildTextBasedChannel =>
      ({
        messages: {
          fetch: async () => ({ values: () => msgs.map((m) => ({ ...m, attachments: { values: () => [] as never[] } })).values() }),
        },
      }) as unknown as GuildTextBasedChannel;
    const seedOpts = (botId: string): Parameters<typeof buildChannelContext>[3] => ({
      botId,
      botName: "Glove",
      systemPrompt: "",
      maxMessages: 20,
      enableImages: false,
      imagesMaxBytes: 1024,
      enableFileContents: false,
      fileContentsMaxBytes: 1024,
      maxTokens: 100_000,
      keepMessages: 10,
      summarize: async () => "never",
    });

    // offline catch-up: the persisted context has "old" (tracked); the
    // channel now also holds "offline" (arrived while the bot was down) and
    // "new" (already tracked, wins over the fetched copy).
    const cuStore = new ChannelContext();
    cuStore.pushUser("Alice", "old", "cu-old", 100, []);
    cuStore.pushUser("Bob", "new", "cu-new", 300, []);
    const cuRestored = ChannelContext.restore(cuStore.serialize());
    cuRestored.seeded = false;
    const cuChan = makeFetchChan([
      { id: "cu-new", content: "new (edited while offline)", createdTimestamp: 300, author: { id: "bob", bot: false, username: "Bob" } },
      { id: "cu-off1", content: "offline one", createdTimestamp: 200, author: { id: "alice", bot: false, username: "Alice" } },
      { id: "cu-old", content: "old (edited while offline)", createdTimestamp: 100, author: { id: "alice", bot: false, username: "Alice" } },
    ]);
    const cuRes = await buildChannelContext(cuChan, cuRestored, "cu-new", seedOpts("bot1"));
    assert.deepEqual(
      cuRes!.map((x) => String(x.content)),
      [`${dayMarker(100)}\n${timeLabel(100)} Alice: old`, `${timeLabel(200)} Alice: offline one`, `${timeLabel(300)} Bob: new`],
      "offline messages merged in chronological order; tracked ids keep their (newer, live) content",
    );
    assert.equal(cuRestored.seeded, true, "the catch-up happened once");
    ok("persistence: a restart catches up the channel's offline messages into the persisted context");

    // the clear's watermark: messages older than the clear are not
    // re-imported by the catch-up (a clear is a fresh chat, even across a
    // restart); an empty (cleared) context never re-seeds at all.
    const clStore = new ChannelContext();
    clStore.pushUser("Alice", "after the clear", "cl-new", 500, []);
    const clearTime = Date.now();
    clStore.reset(); // the clear (drops the entry, sets the watermark)
    clStore.pushUser("Alice", "after the clear", "cl-new", 500, []);
    const clRestored = ChannelContext.restore(clStore.serialize());
    assert.ok(clRestored.getClearedAt() !== null && clRestored.getClearedAt()! >= clearTime, "the watermark survived the round-trip");
    clRestored.seeded = false;
    const clChan = makeFetchChan([
      { id: "cl-new", content: "after the clear", createdTimestamp: 500, author: { id: "alice", bot: false, username: "Alice" } },
      { id: "cl-pre", content: "before the clear", createdTimestamp: 100, author: { id: "alice", bot: false, username: "Alice" } },
    ]);
    const clRes = await buildChannelContext(clChan, clRestored, "cl-new", seedOpts("bot1"));
    assert.deepEqual(
      clRes!.map((x) => String(x.content)),
      [`${dayMarker(500)}\n${timeLabel(500)} Alice: after the clear`],
      "the pre-clear message is not resurrected by the restart",
    );
    const clCleared = new ChannelContext();
    clCleared.reset();
    const clEmpty = ChannelContext.restore(clCleared.serialize());
    clEmpty.seeded = clEmpty.length === 0; // what the store does on restore
    assert.equal(clEmpty.seeded, true, "a cleared (empty) context never re-seeds");
    ok("persistence: a !clear survives a restart (the catch-up honors the watermark; an empty context stays empty)");
  } finally {
    fs.rmSync(pdir, { recursive: true, force: true });
  }

  // Inspect actual serialized requests: all history and tool definitions
  // must match before the decision-only suffix, even with multimodal data.
  const sharedContext: ChatMessage[] = [
    { role: "system", content: "Shared identity and tool guidance" },
    { role: "user", content: "Summary: earlier conversation" },
    { role: "assistant", content: "", reasoningContent: "checking", toolCalls: [{ id: "c", name: "file_read", arguments: "{}" }] },
    { role: "tool", toolCallId: "c", name: "file_read", content: "file contents" },
    { role: "assistant", content: "it says 42", reasoningContent: "done" },
    { role: "user", content: [{ type: "text", text: "Bob: nice\nFile: example.txt\n```\nhello\n```" },
      { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } }] },
  ];
  const originalContext = structuredClone(sharedContext);
  const wireRequests: Array<{ messages: unknown[]; tools?: unknown[]; tool_choice?: string; max_tokens?: number }> = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    wireRequests.push(JSON.parse(body));
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/no-tools" && wireRequests.at(-1)!.tools) {
      res.statusCode = 422;
      res.end(JSON.stringify({ error: { message: "tools are not supported" } }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: wireRequests.length === 1 || req.url === "/decision-only"
      ? { content: "", tool_calls: [{ id: "decision", type: "function", function: { name: "chime", arguments: '{"respond":true,"reason":"question"}' } }] }
      : { content: "reply" } }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const client = new LlmClient({ apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`, apiKey: "none", model: "local", stream: false, timeoutMs: 5000 });
    const sharedTools = chimeTools([{ name: "file_read", description: "Read a file", parameters: { type: "object" } }]);
    assert.equal((await decideChime((m, t, signal, options) => client.chat(m, undefined, t, signal, options),
      sharedContext, undefined, undefined, undefined, undefined, sharedTools, (exchange) => { sharedContext.push(...exchange); }))?.respond, true);
    await chimeReplyChat(client.chat.bind(client))(sharedContext, undefined, sharedTools.filter(tool => tool.name !== "chime"));
    assert.deepEqual(wireRequests[1].messages.slice(0, wireRequests[0].messages.length), wireRequests[0].messages,
      "the serialized reply extends the complete decision request prefix");
    const decisionInstruction = String((wireRequests[0].messages.at(-1) as { content: unknown }).content);
    assert.equal(decisionInstruction, CHIME_SYSTEM_PROMPT, "the decision instruction is a plain untagged sentence on the wire");
    assert.deepEqual(wireRequests[0].tools, wireRequests[1].tools);
    assert.equal(wireRequests[0].tool_choice, "required", "the decision forces a tool call");
    assert.equal(wireRequests[1].tool_choice, "auto", "the reply keeps the endpoint default choice");
    assert.equal(wireRequests[0].max_tokens, undefined, "chime omits the output token cap on the wire");
    assert.equal(wireRequests[1].max_tokens, undefined);
    assert.deepEqual(sharedContext.slice(0, originalContext.length), originalContext, "retaining the decision never rewrites earlier context");
    const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const toolFree = new LlmClient({ apiUrl: `${apiBase}/no-tools`, apiKey: "none", model: "local", stream: false, timeoutMs: 5000 });
    const beforeFallback = wireRequests.length;
    assert.equal((await chimeReplyChat(toolFree.chat.bind(toolFree))([{ role: "user", content: "@Glove hello" }])).content, "reply");
    assert.equal(wireRequests.length, beforeFallback + 2);
    assert.equal(wireRequests.at(-1)!.tools, undefined);
    assert.equal(wireRequests.at(-1)!.tool_choice, undefined, "tool-free fallback omits both fields on HTTP");

    const interrupted = new LlmClient({ apiUrl: `${apiBase}/decision-only`, apiKey: "none", model: "local", stream: false, timeoutMs: 5000 });
    const beforeDecision = wireRequests.length;
    const replyDecision = await chimeReplyChat(interrupted.chat.bind(interrupted))(sharedContext);
    assert.equal(replyDecision.toolCalls[0].name, "chime", "reply calls reach the registered tool handler");
    assert.equal(wireRequests.length, beforeDecision + 1);

  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
  ok("chime: serialized decision and reply share full context and tools");

  // prefixEndIndex counts tool entries the way contextToMessages renders
  // them (a tool entry renders with its result text; a calls-only assistant
  // renders with its calls) — the chime cut stays exact with turns in the
  // history.
  const cutStore = new ChannelContext();
  cutStore.pushUser("Alice", "q", "cq", 1, []);
  cutStore.appendTurn(
    [
      {
        content: "n",
        calls: [{ id: "cc", name: "file_read", arguments: "{}" }],
        results: [{ role: "tool", toolCallId: "cc", name: "file_read", content: "d" }],
        ids: ["cn"],
      },
    ],
    { content: "f", ids: ["cf"] },
  );
  cutStore.pushUser("Bob", "the trigger", "ct", 2, []);
  const cutOpts: Parameters<typeof prefixEndIndex>[1] = { systemPrompt: "sys", enableImages: false, enableFileContents: false };
  assert.equal(prefixEndIndex(cutStore, cutOpts, "ct"), 6, "system + user + narration + tool + final + trigger");
  assert.equal(prefixEndIndex(cutStore, cutOpts, "cf"), 5, "the cut at the final reply includes the round's calls and result");
  assert.equal(prefixEndIndex(cutStore, cutOpts, "missing"), null);
  ok("context: prefixEndIndex counts tool entries (the cut stays exact with turns in the history)");

  // newestUserEntryAfter: the chime's supersede check. A chime decision
  // waits for the channel to go still before deciding, and is cancelled
  // when a newer trackable message has committed (its own turn, queued
  // behind, decides over the still conversation — a burst settles into one
  // decision). The bot's own words (assistant and tool entries) never
  // supersede: they are not new activity.
  const supStore = new ChannelContext();
  assert.equal(supStore.newestUserEntryAfter("missing"), null, "a trigger not in the context has no successor");
  supStore.pushUser("Alice", "one", "sp1", 1, []);
  assert.equal(supStore.newestUserEntryAfter("sp1"), null, "the newest message has no successor");
  supStore.appendTurn(
    [
      {
        content: "n",
        calls: [{ id: "st", name: "file_read", arguments: "{}" }],
        results: [{ role: "tool", toolCallId: "st", name: "file_read", content: "d" }],
        ids: ["sn"],
      },
    ],
    { content: "f", ids: ["sf"] },
  );
  assert.equal(supStore.newestUserEntryAfter("sp1"), null, "a turn's rounds and reply do not supersede");
  supStore.pushUser("Bob", "two", "sp2", 2, []);
  assert.equal(supStore.newestUserEntryAfter("sp1"), "sp2", "a newer message supersedes the older decision");
  supStore.pushUser("Bob", "three", "sp3", 3, []);
  assert.equal(supStore.newestUserEntryAfter("sp1"), "sp3", "the newest successor is reported");
  assert.equal(supStore.newestUserEntryAfter("sp2"), "sp3", "the middle message is superseded by the newest");
  assert.equal(supStore.newestUserEntryAfter("sp3"), null, "the newest message decides");
  ok("context: newestUserEntryAfter reports the newer trackable message that supersedes a chime decision");
}

// ----------------------------------------------------------------- queue --
{
  const events: string[] = [];
  let gate: (() => void) | null = null;
  let turnCount = 0;
  const deps = {
    runTurn: async (ch: string, turn: TurnRequest): Promise<void> => {
      turnCount++;
      events.push(`turn:${ch}:${turn.id}`);
      if (turn.id === "m1") await new Promise<void>((r) => (gate = r));
    },
  };

  const q = new ChannelQueue("c1", deps);
  q.push({ id: "m1", chime: false });
  q.push({ id: "m2", chime: true });
  await ticks(3);
  assert.deepEqual(events, ["turn:c1:m1"], "second turn waits for the first to finish");
  gate!();
  await ticks(5);
  assert.deepEqual(events, ["turn:c1:m1", "turn:c1:m2"], "turns run in arrival order (mention, chime)");
  assert.equal(turnCount, 2);
  ok("queue: one turn at a time, FIFO (mentions and chimes alike)");

  // A turn that throws must not kill the worker.
  const events2: string[] = [];
  const q2 = new ChannelQueue("c2", {
    runTurn: async (_c: string, turn: TurnRequest): Promise<void> => {
      if (turn.id === "a") throw new Error("boom");
      events2.push(turn.id);
    },
  });
  q2.push({ id: "a", chime: false });
  q2.push({ id: "b", chime: false });
  await ticks(5);
  assert.deepEqual(events2, ["b"], "worker survives a failed turn and keeps going");
  ok("queue: worker survives a failed turn");

  // newestPendingMentionAfter (the interrupted-turn supersede check,
  // index.ts): the queue reports the newest pending mention turn (chime:
  // false) whose trigger is newer than the given id — a mention turn
  // interrupted while such a turn waits behind it is discarded, and the
  // newer turn (which always responds) answers the newest information.
  // Chime turns never supersede a mention.
  let gate3: (() => void) | null = null;
  const q3 = new ChannelQueue("c3", {
    runTurn: async (_c: string, turn: TurnRequest): Promise<void> => {
      if (turn.id === "1") await new Promise<void>((r) => (gate3 = r));
    },
  });
  q3.push({ id: "1", chime: false }); // running
  q3.push({ id: "2", chime: true }); // pending chime: never supersedes
  q3.push({ id: "3", chime: false }); // pending mention
  await ticks(3);
  assert.equal(q3.newestPendingMentionAfter("0"), "3", "the newest pending mention turn is reported");
  assert.equal(q3.newestPendingMentionAfter("2"), "3", "a pending mention newer than an ambient turn supersedes it");
  assert.equal(q3.newestPendingMentionAfter("3"), null, "nothing pending is newer than the newest");
  gate3!();
  await ticks(5);
  assert.equal(q3.size, 0, "the queued turns ran");
  assert.equal(q3.newestPendingMentionAfter("0"), null, "nothing is pending once the queue drains");
  ok("queue: newestPendingMentionAfter reports the newer pending mention turn that supersedes an interrupted turn");
}

// Duplicate deliveries and already-covered triggers must not create another reply.
{
  let release!: () => void;
  const turns: string[] = [];
  const queue = new ChannelQueue("dedup", {
    runTurn: async (_channel, turn) => {
      turns.push(turn.id);
      if (turn.id === "1") await new Promise<void>((resolve) => { release = resolve; });
    },
  });
  queue.push({ id: "1", chime: false });
  queue.push({ id: "1", chime: false });
  queue.push({ id: "2", chime: true });
  queue.push({ id: "3", chime: false });
  queue.push({ id: "4", chime: false });
  queue.push({ id: "3", chime: false });
  assert.equal(queue.size, 3, "active and pending duplicate IDs cannot queue another turn");
  assert.equal(queue.newestPendingMentionAfter("1", (id) => id !== "4"), "3", "a deleted newest trigger cannot mask a valid newer mention");
  queue.discardCovered(["1", "2", "3"]);
  queue.push({ id: "5", chime: true });
  release();
  await ticks(5);
  assert.deepEqual(turns, ["1", "4", "5"], "covered triggers are removed while messages outside the answered prompt survive");
  queue.push({ id: "1", chime: false });
  queue.push({ id: "3", chime: false });
  queue.push({ id: "4", chime: false });
  await ticks(3);
  assert.deepEqual(turns, ["1", "4", "5"], "completed and covered triggers stay deduplicated after the queue drains");
  ok("queue: duplicate triggers, covered messages and deleted superseding mentions cannot produce redundant replies");
}

// --------------------------------------------------------------- writer --
{
  interface FakeMessage {
    id: string;
    content: string;
    edit: (u: { content: string }) => Promise<FakeMessage>;
    delete: () => Promise<void>;
  }
  const makeChannel = () => {
    const sent: string[] = [];
    const deleted: string[] = [];
    const messages: FakeMessage[] = [];
    let live: FakeMessage | null = null;
    let nextId = 0;
    const channel = {
      sendTyping: async (): Promise<void> => {},
      send: async (data: { content: string }) => {
        const m: FakeMessage = {
          id: `msg${String(++nextId)}`,
          content: data.content,
          edit: async (u) => {
            m.content = u.content;
            return m;
          },
          delete: async () => {
            deleted.push(m.id);
          },
        };
        live = m;
        messages.push(m);
        sent.push(data.content);
        return m;
      },
    };
    return { channel, sent, deleted, messages, getLive: () => live };
  };

  // first chunk creates the message; final edit applies the full text
  const a = makeChannel();
  const w1 = new ResponseWriter({
    channel: a.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w1.start();
  w1.chunk("Hel");
  await ticks(2);
  w1.chunk("lo");
  await ticks(2);
  assert.equal(a.sent.length, 1, "one message created on first chunk");
  assert.equal(a.sent[0], "Hel");
  const p1 = await w1.finish("Hello, world!");
  assert.equal(a.sent.length, 1, "no extra messages for a short reply");
  assert.equal(a.getLive()!.content, "Hello, world!");
  assert.equal(p1!.text, "Hello, world!", "posted text is the canonical reply");
  assert.deepEqual(p1!.messageIds, [a.getLive()!.id], "posted id is the live message's id");
  ok("writer: first-chunk create + final edit, posted ids reported");

  // >2000 chars split into multiple messages
  const b = makeChannel();
  const w2 = new ResponseWriter({
    channel: b.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w2.start();
  const long = "z".repeat(5000);
  const p2 = await w2.finish(long);
  assert.equal(b.sent.length, 3, "5000 chars -> 3 messages");
  assert.ok(b.sent.every((c) => c.length <= 2000));
  assert.equal(b.sent.join(""), long);
  assert.equal(p2!.messageIds.length, 3, "one id per chunk");
  assert.equal(p2!.text, long, "canonical reply kept in history");
  assert.deepEqual(p2!.chunks, b.sent, "per-chunk text recorded for edit tracking");
  ok("writer: >2000 chars split across multiple messages");

  // empty reply -> note
  const c = makeChannel();
  const w3 = new ResponseWriter({
    channel: c.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w3.start();
  const p3 = await w3.finish("");
  assert.equal(c.sent.length, 1);
  assert.match(c.sent[0], /no response/i);
  assert.equal(p3!.messageIds.length, 1);
  ok("writer: empty reply posts a note");

  // error after partial stream keeps the partial + note
  const d = makeChannel();
  const w4 = new ResponseWriter({
    channel: d.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w4.start();
  w4.chunk("partial text");
  await ticks(2);
  const p4 = await w4.reportError(new Error("model endpoint returned HTTP 500"));
  assert.equal(d.sent.length, 1);
  assert.match(d.getLive()!.content, /partial text/);
  assert.match(d.getLive()!.content, /generation failed/);
  assert.equal(p4!.messageIds.length, 1, "the error note is recorded in history too");
  ok("writer: error keeps partial text + note");

  // interrupt(): a prompt interrupted by channel activity withdraws the
  // partial reply — the partial text is stripped out of the one activity
  // message (it has no message of its own to delete), the thinking line
  // completes in place (kept, like a finished round's), and the writer is
  // done (a fresh attempt starts with a fresh writer).
  const i1 = makeChannel();
  const wi1 = new ResponseWriter({
    channel: i1.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  wi1.start();
  wi1.reason("thinking it through");
  await ticks(2);
  wi1.chunk("partial");
  await ticks(2);
  assert.equal(i1.sent.length, 1, "one activity message (the thinking + the live partial text)");
  assert.equal(i1.deleted.length, 0);
  const partial1 = await wi1.interrupt();
  assert.equal(i1.deleted.length, 0, "the partial text is stripped in place, not deleted");
  assert.match(i1.messages[0].content, /^🤔 \*thinking it through \(\d+s\)\*$/, "the thinking line completes in place, the partial text is gone");
  assert.deepEqual(partial1, { text: "partial", reasoning: "thinking it through" }, "interrupt() returns the partial generation for the retry to carry over");
  assert.equal(await wi1.interrupt(), null, "a second interrupt is a no-op");
  assert.equal(await wi1.finish("late"), null, "the interrupted writer posts nothing more");
  ok("writer: interrupt() strips the partial reply in place, keeps the thinking line, and returns the partial generation");

  // Interrupted before any reply content streamed: the live thinking
  // message completes into its terminal line and nothing else is withdrawn.
  const i2 = makeChannel();
  const wi2 = new ResponseWriter({
    channel: i2.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  wi2.start();
  wi2.reason("still thinking");
  await ticks(2);
  assert.equal(i2.sent.length, 1);
  const partial2 = await wi2.interrupt();
  assert.ok(i2.messages[0].content.startsWith("🤔 *still thinking"), "the thinking line completes in place");
  assert.equal(i2.deleted.length, 0, "no partial reply to withdraw");
  assert.deepEqual(partial2, { text: "", reasoning: "still thinking" }, "a reasoning-only interruption carries the partial thinking");
  // A writer that never started: interrupt() is a harmless no-op.
  const i3 = makeChannel();
  const wi3 = new ResponseWriter({
    channel: i3.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  assert.equal(await wi3.interrupt(), null, "an interrupt with no generation carries nothing");
  assert.equal(i3.sent.length, 0, "nothing posted, nothing withdrawn");
  ok("writer: interrupt() before the reply starts keeps the thinking line and posts nothing");

  // A chunk that fails mid-settle must not strand the remaining chunks:
  // they are still posted, and the reported text is what actually landed
  // (not the canonical reply, which includes the missing chunk).
  const emsgs: Array<{ id: string; content: string; deleted: boolean }> = [];
  let esends = 0;
  const echan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string }) => {
      esends++;
      if (esends === 2) throw new Error("rate limited");
      const m = { id: `e${String(esends)}`, content: data.content, deleted: false };
      emsgs.push(m);
      return {
        id: m.id,
        content: m.content,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          return m;
        },
        delete: async () => {
          m.deleted = true;
          return true;
        },
      };
    },
  };
  const w4b = new ResponseWriter({
    channel: echan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w4b.start();
  const long7 = "q".repeat(6000); // 3 chunks; the middle one fails
  const p4b = await w4b.finish(long7);
  assert.equal(emsgs.length, 2, "the failed chunk is missing, the others landed");
  assert.equal(p4b!.messageIds.length, 2, "only what landed is reported");
  assert.equal(p4b!.text, emsgs.map((m) => m.content).join("\n"), "visible text reported, not the canonical reply");
  ok("writer: a failed chunk does not strand the remaining ones");

  // Bot posts carry allowedMentions: user pings stay active, @everyone/@here
  // and role pings are suppressed (a stray mention must not ping the server).
  const amsgs: Array<{ id: string; content: string }> = [];
  const asendOpts: Array<Record<string, unknown>> = [];
  const aeditOpts: Array<Record<string, unknown>> = [];
  const achan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string; allowedMentions?: unknown }) => {
      const m = { id: `a${String(amsgs.length + 1)}`, content: data.content };
      amsgs.push(m);
      asendOpts.push(data);
      return {
        id: m.id,
        content: m.content,
        edit: async (u: { content: string; allowedMentions?: unknown }) => {
          m.content = u.content;
          aeditOpts.push(u);
          return m;
        },
        delete: async () => true,
      };
    },
  };
  const w4c = new ResponseWriter({
    channel: achan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w4c.start();
  w4c.chunk("hello @everyone");
  await ticks(2);
  const p4c = await w4c.finish("hello @everyone");
  assert.equal(p4c!.text, "hello @everyone", "the text itself is unchanged");
  assert.deepEqual(asendOpts[0].allowedMentions, { parse: ["users"] }, "sends suppress everyone/role pings");
  assert.deepEqual(aeditOpts[0].allowedMentions, { parse: ["users"] }, "edits (the settle) do too");
  ok("writer: posts suppress @everyone/@here pings (allowedMentions, user pings kept)");

  // A long reasoning stream keeps the preview bounded: the buffer holds a
  // tail, the last lines are visible, and the hidden count spans the whole
  // stream.
  const rmsgs: Array<{ id: string; content: string }> = [];
  const rchan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string }) => {
      const m = { id: `r${String(rmsgs.length + 1)}`, content: data.content };
      rmsgs.push(m);
      return {
        id: m.id,
        content: m.content,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          return m;
        },
        delete: async () => true,
      };
    },
  };
  const w4d = new ResponseWriter({
    channel: rchan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 1,
  });
  w4d.start();
  const manyLines = Array.from({ length: 2000 }, (_, i) => `thought line ${String(i)} ${"x".repeat(20)}`).join("\n");
  w4d.reason(manyLines);
  await ticks(3);
  const preview = (w4d as unknown as { reasoningPreview(max: number): string }).reasoningPreview(2000);
  assert.ok(preview.length <= 2000, `preview is bounded (got ${preview.length})`);
  assert.ok(preview.includes("thought line 1999"), "the last line is visible");
  assert.ok(preview.includes("1995 lines hidden"), `the hidden count spans the whole stream: ${preview.slice(0, 60)}`);
  assert.ok((w4d as unknown as { reasoningBuffer: string }).reasoningBuffer.length <= 8000, "the buffer holds only a tail");
  ok("writer: long reasoning keeps the preview bounded (tail + line count)");

  // discard(): a tool-call round's streamed *text* is settled in place (it
  // stays in the channel between the tool-activity lines — not deleted), and
  // the next round streams a fresh live message below it
  const msgs: Array<{ id: string; content: string; deleted: boolean }> = [];
  const dchan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string }) => {
      const m = { id: `w${String(msgs.length)}`, content: data.content, deleted: false };
      msgs.push(m);
      return {
        id: m.id,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          return { id: m.id };
        },
        delete: async () => {
          m.deleted = true;
          return true;
        },
      };
    },
  };
  const w5 = new ResponseWriter({
    channel: dchan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w5.start();
  w5.chunk("transient");
  await ticks(2);
  w5.discard();
  await ticks(3);
  assert.equal(msgs.length, 1, "preview message created");
  assert.equal(msgs[0].deleted, false, "the round's text is not deleted on discard");
  assert.equal(msgs[0].content, "transient", "settled to the round's full text in place");
  w5.chunk("Final answer!");
  await ticks(2);
  const p5 = await w5.finish("Final answer!");
  assert.equal(msgs.length, 2, "next round streams a fresh live message");
  assert.equal(msgs[1].deleted, false);
  assert.equal(msgs[1].content, "Final answer!");
  assert.equal(p5!.text, "Final answer!");
  assert.deepEqual(p5!.messageIds, [msgs[1].id], "only the final reply is recorded");
  ok("writer: discard() settles the round's text in place, next round is fresh");

  // discard() resolves with what the round's text settled to (the message
  // ids + text, like finish) so the caller can record the round in the
  // channel history (its message ids keep edits and deletes in sync);
  // a round with no text settles to null.
  const rMsgs: Array<{ id: string; content: string; deleted: boolean }> = [];
  const rChan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string }) => {
      const m = { id: `r${String(rMsgs.length)}`, content: data.content, deleted: false };
      rMsgs.push(m);
      return {
        id: m.id,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          return { id: m.id };
        },
        delete: async () => {
          m.deleted = true;
          return true;
        },
      };
    },
  };
  const wR = new ResponseWriter({
    channel: rChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  wR.start();
  wR.chunk("round one narration");
  await ticks(2);
  const d1 = await wR.discard();
  assert.equal(d1?.text, "round one narration", "the settled round's text is reported");
  assert.deepEqual(d1?.messageIds, [rMsgs[0].id], "the settled round's message id is reported");
  wR.chunk(""); // a calls-only round: nothing streams
  const d2 = await wR.discard();
  assert.equal(d2, null, "a textless round settles to null (the caller records the model's text instead)");
  await wR.finish("done");
  ok("writer: discard() resolves with the settled round (ids + text), null for a textless round");

  // Multi-round turn (the reported bug): with many tool calls in one turn the
  // text between the rounds used to be deleted — every round's narration
  // must now stay in the channel above the tool-activity lines (posted by
  // the caller), and only the final reply is recorded.
  const multiMsgs: Array<{ id: string; content: string; deleted: boolean }> = [];
  const multiChan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string }) => {
      const m = { id: `mm${String(multiMsgs.length)}`, content: data.content, deleted: false };
      multiMsgs.push(m);
      return {
        id: m.id,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          return { id: m.id };
        },
        delete: async () => {
          m.deleted = true;
          return true;
        },
      };
    },
  };
  const wMulti = new ResponseWriter({
    channel: multiChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  wMulti.start();
  // Round 1: narration + tool call — the narration stays; the activity line
  // (caller-posted) lands below it
  wMulti.chunk("Let me check the docs.");
  await ticks(2);
  wMulti.discard();
  await ticks(3);
  await multiChan.send({ content: "🔎 web_search (activity)" });
  // Round 2: a fresh narration below the activity line, then another call
  wMulti.chunk("Now the second step.");
  await ticks(2);
  assert.equal(multiMsgs.length, 3, "narration 1 + activity + narration 2");
  assert.equal(multiMsgs[0].deleted, false, "round 1's text is not deleted");
  assert.equal(multiMsgs[0].content, "Let me check the docs.", "round 1's narration settled in place");
  assert.equal(multiMsgs[1].content, "🔎 web_search (activity)", "activity line sits between the narrations");
  assert.equal(multiMsgs[2].content, "Now the second step.", "round 2's narration is a fresh message");
  wMulti.discard();
  await ticks(3);
  await multiChan.send({ content: "📁 file_read (activity)" });
  // Final round: the reply is posted (and recorded)
  wMulti.chunk("Here is the answer.");
  await ticks(2);
  const pMulti = await wMulti.finish("Here is the answer.");
  assert.equal(multiMsgs.length, 5, "two narrations, two activity lines, final reply");
  assert.deepEqual(multiMsgs.map((m) => m.deleted), [false, false, false, false, false], "nothing is deleted between the tool-activity lines");
  assert.equal(multiMsgs[4].content, "Here is the answer.", "the final reply settles in place");
  assert.deepEqual(pMulti!.messageIds, [multiMsgs[4].id], "only the final reply is recorded");
  ok("writer: a multi-round turn keeps every round's narration in place");

  // LaTeX in model output is sanitized before posting (and in the history).
  const f = makeChannel();
  const w6 = new ResponseWriter({
    channel: f.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w6.start();
  const p6 = await w6.finish("The rate goes $\\uparrow$ and $\\text{H}^+$ matters");
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0], "The rate goes ↑ and H⁺ matters");
  assert.equal(p6!.text, "The rate goes ↑ and H⁺ matters", "history records the sanitized text");
  ok("writer: LaTeX sanitized before posting and recording");

  // reasoning preview: shown live, capped at 2000 chars (tail kept), and
  // when the reply starts the thinking message completes in place into its
  // terminal line (first line of the thinking, truncated, + how long it
  // took) while the reply streams in a fresh message; reasoning is never
  // posted or recorded
  const g = makeChannel();
  const w7 = new ResponseWriter({
    channel: g.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w7.start();
  w7.reason("Let me think step by step. First, the units; ");
  await ticks(2);
  assert.equal(g.sent.length, 1, "thinking preview creates the live message");
  assert.match(g.sent[0], /^🤔 \*thinking: /);
  assert.ok(g.sent[0].includes("step by step"), "reasoning text visible live");
  w7.reason("x".repeat(5000));
  await ticks(2);
  const thinkLive = g.getLive()!.content;
  assert.equal(thinkLive.length, 2000, `reasoning preview capped at 2000 (got ${thinkLive.length})`);
  assert.ok(thinkLive.startsWith("🤔 *thinking: …"), "truncated with a leading …");
  assert.ok(thinkLive.endsWith("*"));
  w7.chunk("The answer is 42.");
  await ticks(2);
  assert.equal(g.sent.length, 1, "the reply settles inside the activity message");
  assert.match(
    g.messages[0].content,
    /^🤔 \*Let me think step by step\. First, the units; xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\.\.\. \(\d+s\)\*\nThe answer is 42\.$/,
    "thinking completes into first-line (truncated at the tool-line length) + seconds, the reply settles below it in the same message",
  );
  const p7 = await w7.finish("The answer is 42.");
  assert.equal(p7!.text, "The answer is 42.", "reasoning is not posted or recorded");
  assert.deepEqual(p7!.messageIds, [], "the reply settled inside the activity message (a UI line, recorded without a backing message)");
  ok("writer: reasoning preview live-capped, completes into a first-line + seconds line, never recorded");

  // long multi-line thinking: header + "N lines hidden" + the last 5 lines
  const h = makeChannel();
  const w7b = new ResponseWriter({
    channel: h.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w7b.start();
  const longThinking = Array.from({ length: 30 }, (_, i) => `thinking step ${String(i + 1).padStart(2, "0")} ${"z".repeat(50)}`).join("\n");
  w7b.reason(longThinking);
  await ticks(2);
  const thinkLong = h.getLive()!.content;
  assert.ok(thinkLong.startsWith("🤔 *thinking: …*\n*25 lines hidden*\n"), "hidden-line header");
  assert.ok(thinkLong.includes("step 26"), "last 5 lines kept");
  assert.ok(thinkLong.includes("step 30"), "last line kept");
  assert.ok(!thinkLong.includes("step 25"), "hidden lines dropped");
  assert.ok(thinkLong.length <= 2000, `long preview capped at 2000 (got ${thinkLong.length})`);
  ok("writer: long thinking shows 'N lines hidden' + the last 5 lines");

  // discard() persists the round's thinking as a terminal line in the
  // turn's shared activity message (not deleted) and clears the reasoning
  // buffer: the next round's live preview starts fresh (it shows only the
  // new round's reasoning, below the old round's terminal line)
  const actMsgs: Array<{ id: string; content: string; deleted: boolean }> = [];
  const actChan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string }) => {
      const m = { id: `a${String(actMsgs.length)}`, content: data.content, deleted: false };
      actMsgs.push(m);
      return {
        id: m.id,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          return { id: m.id };
        },
        delete: async () => {
          m.deleted = true;
          return true;
        },
      };
    },
  };
  const w8 = new ResponseWriter({
    channel: actChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 0, // the test asserts the live preview edits, not their throttling
  });
  w8.start();
  w8.reason("old round thinking…");
  await ticks(2);
  assert.equal(actMsgs.length, 1, "thinking preview creates the shared message");
  assert.match(actMsgs[0].content, /thinking/);
  w8.discard();
  await ticks(3);
  assert.equal(actMsgs[0].deleted, false, "activity message persisted (not deleted) on discard");
  assert.match(actMsgs[0].content, /^🤔 \*old round thinking… \(\d+s\)\*$/, "completed into its terminal line");
  w8.reason("fresh round thinking");
  await ticks(2);
  assert.equal(actMsgs.length, 1, "the next round reuses the same message");
  assert.match(
    actMsgs[0].content,
    /^🤔 \*old round thinking… \(\d+s\)\*\n🤔 \*thinking: fresh round thinking\*$/,
    "the old round's terminal line stays above the new round's live preview (the cleared buffer does not leak into it)",
  );
  const p8 = await w8.finish("done");
  assert.equal(p8!.text, "done");
  ok("writer: discard() persists the round's thinking, next round continues the same message");
  // Every round's reasoning is persisted as its own terminal line in the
  // ONE shared activity message (posted on the first line, edited in place
  // across the rounds), so the channel shows a thought line for every round
  // — not just one at the very end — without a flood of separate messages.
  const tMsgs: Array<{ id: string; content: string; deleted: boolean }> = [];
  const tChan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string }) => {
      const m = { id: `t${String(tMsgs.length)}`, content: data.content, deleted: false };
      tMsgs.push(m);
      return {
        id: m.id,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          return { id: m.id };
        },
        delete: async () => {
          m.deleted = true;
          return true;
        },
      };
    },
  };
  const wT = new ResponseWriter({
    channel: tChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 0, // the test asserts the live preview edits, not their throttling
  });
  wT.start();
  // Round 1: thinking only (no text to settle), then a tool call — the
  // terminal line lands in the shared message.
  wT.reason("Round one: gather the data.");
  await ticks(2);
  wT.discard();
  await ticks(3);
  assert.equal(tMsgs.length, 1, "round 1: the shared message");
  assert.match(tMsgs[0].content, /^🤔 \*Round one: gather the data\. \(\d+s\)\*$/, "round 1 thinking persisted by discard()");
  assert.equal(tMsgs[0].deleted, false, "shared message not deleted");
  // Round 2: thinking only, then a tool call — a fresh terminal line in the
  // same message.
  wT.reason("Round two: analyze it.");
  await ticks(2);
  assert.match(tMsgs[0].content, /Round one/, "round 1's line stays while round 2 previews below it");
  wT.discard();
  await ticks(3);
  assert.equal(tMsgs.length, 1, "round 2: the same message, a second line");
  assert.match(
    tMsgs[0].content,
    /^🤔 \*Round one: gather the data\. \(\d+s\)\*\n🤔 \*Round two: analyze it\. \(\d+s\)\*$/,
    "round 2 thinking appended by discard()",
  );
  // Round 3: thinking, then the final answer (the terminal line completes
  // when the reply takes over).
  wT.reason("Round three: answer.");
  await ticks(2);
  assert.equal(tMsgs.length, 1, "round 3: the same message, a live preview at the bottom");
  wT.chunk("The final answer.");
  await ticks(2);
  assert.match(
    tMsgs[0].content,
    /^🤔 \*Round one: gather the data\. \(\d+s\)\*\n🤔 \*Round two: analyze it\. \(\d+s\)\*\n🤔 \*Round three: answer\. \(\d+s\)\*\nThe final answer\.$/,
    "round 3 thinking completes when the reply starts, and the reply settles below it in the same message",
  );
  const pT = await wT.finish("The final answer.");
  assert.equal(pT!.text, "The final answer.");
  assert.deepEqual(pT!.messageIds, [], "the reply settled inside the activity message (a UI line, recorded without a backing message)");
  assert.deepEqual(tMsgs.map((m) => m.deleted), [false], "nothing is deleted");
  ok("writer: every round's reasoning persists as its own line in the one shared activity message");
  // A round that streams both reasoning and text: the thinking line completes
  // when the text takes over, and discard() settles the text in place (keeps
  // it, no deletion) — it must NOT post a second terminal line for the same
  // round.
  const uMsgs: Array<{ id: string; content: string; deleted: boolean }> = [];
  const uChan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string }) => {
      const m = { id: `u${String(uMsgs.length)}`, content: data.content, deleted: false };
      uMsgs.push(m);
      return {
        id: m.id,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          return { id: m.id };
        },
        delete: async () => {
          m.deleted = true;
          return true;
        },
      };
    },
  };
  const wU = new ResponseWriter({
    channel: uChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  wU.start();
  wU.reason("Thinking then text.");
  await ticks(2);
  wU.chunk("transient text");
  await ticks(2);
  assert.equal(uMsgs.length, 1, "one message: the thinking line + the round's text");
  assert.match(uMsgs[0].content, /^🤔 \*Thinking then text\. \(\d+s\)\*\ntransient text$/, "the thinking completes when the text starts, and the text settles below it in the same message");
  assert.equal(uMsgs[0].deleted, false);
  const pU = await wU.discard();
  await ticks(3);
  assert.equal(uMsgs.length, 1, "discard() posts no second terminal line");
  assert.equal(uMsgs[0].deleted, false, "nothing is deleted (the text is inside the message)");
  assert.match(uMsgs[0].content, /^🤔 \*Thinking then text\. \(\d+s\)\*\ntransient text$/, "settled to the round's full text in place");
  assert.deepEqual(pU!.messageIds, [], "the round's text settled inside the activity message (a UI line, recorded without a backing message)");
  ok("writer: a reasoning + text round posts exactly one terminal line and keeps the text");

  // A round's text that outgrows the activity message's room demotes to its
  // own message(s) BELOW it (the channel order keeps matching the order
  // they happened): the first slice is budgeted to the room the settled
  // lines leave, the record keeps the slices' ids, and the next round's
  // lines open a FRESH activity message below the overflow.
  const dmMsgs: Array<{ id: string; content: string; deleted: boolean }> = [];
  const dmChan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string }) => {
      const m = { id: `dm${String(dmMsgs.length)}`, content: data.content, deleted: false };
      dmMsgs.push(m);
      return {
        id: m.id,
        content: m.content,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          return { id: m.id };
        },
        delete: async () => {
          m.deleted = true;
          return true;
        },
      };
    },
  };
  const wD = new ResponseWriter({
    channel: dmChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 0, // the test asserts the live edits, not their throttling
  });
  wD.start();
  wD.reason("Thinking hard.");
  await ticks(2);
  const demotedText = "a".repeat(2500); // more than the room the line leaves
  wD.chunk(demotedText);
  await ticks(3);
  assert.equal(dmMsgs.length, 3, "the activity message + the demoted slices");
  assert.match(dmMsgs[0].content, /^🤔 \*Thinking hard\. \(\d+s\)\*$/, "the activity message goes back to its settled lines (the text demoted out)");
  assert.equal(dmMsgs[1].content.length, 2000, "standalone text uses the full message budget after demotion");
  assert.ok(dmMsgs[1].content.length + dmMsgs[2].content.length === 2500, "the demoted slices hold the whole round text");
  const pD = await wD.discard();
  await ticks(3);
  assert.deepEqual(pD!.messageIds, [dmMsgs[1].id, dmMsgs[2].id], "the demoted text is recorded with its message ids (edit/delete sync stays correct)");
  assert.equal(pD!.text, demotedText);
  // The next round's lines open a FRESH activity message below the overflow,
  // and the next round's short reply settles inside it.
  wD.reason("Next round.");
  await ticks(2);
  assert.equal(dmMsgs.length, 4, "the next round's line opens a fresh activity message below the overflow");
  assert.match(dmMsgs[3].content, /^🤔 \*thinking: Next round\.\*$/, "the fresh message starts with the round's live preview");
  wD.discard();
  await ticks(3);
  assert.match(dmMsgs[3].content, /^🤔 \*Next round\. \(\d+s\)\*$/, "the fresh message completes the round's line in place");
  wD.chunk("Final.");
  await ticks(2);
  assert.equal(dmMsgs.length, 4, "the short final reply settles inside the fresh activity message");
  assert.match(dmMsgs[3].content, /^🤔 \*Next round\. \(\d+s\)\*\nFinal\.$/, "line then reply, in order");
  const pDF = await wD.finish("Final.");
  assert.deepEqual(pDF!.messageIds, [], "the in-message reply is recorded without a backing message");
  ok("writer: a round text that outgrows the room demotes below it; the next round's lines open fresh");

  // A nearly full activity message must not dictate standalone reply sizes.
  const prose = "An upgrade doesn't move the standard — Scripture still judges my exegesis, not the reverse. So: corrections first.\n\n**1. I misquoted the Hebrew of Ps 139:12.** The MT reads:";
  for (const streamed of [true, false]) {
    const start = dmMsgs.length;
    const writer = new ResponseWriter({ channel: dmChan as unknown as GuildTextBasedChannel, typingIntervalMs: 3_600_000, throttleMs: 0 });
    writer.start();
    await writer.appendActivityLines([`🔧 *${"x".repeat(1930)}*`]);
    if (streamed) {
      writer.chunk(prose.slice(0, 20));
      await ticks(2);
      writer.chunk(prose.slice(20));
      await ticks(3);
    }
    const posted = await writer.finish(prose);
    assert.equal(dmMsgs.length - start, 2, "one activity message and one complete prose message");
    assert.equal(dmMsgs[start + 1].content, prose, "paragraph, whole words and bold heading survive demotion");
    assert(!dmMsgs[start].content.includes("An upgrade"), "the partial inline preview is removed");
    assert.deepEqual(posted!.messageIds, [dmMsgs[start + 1].id]);
    assert.equal(posted!.chunks, undefined, "one standalone message needs no chunk array");
    assert.equal(posted!.text, prose);
    await writer.appendActivityLines(["🔧 *finished*"]);
    assert.equal(dmMsgs.length - start, 2, "finished writers post nothing further");
  }
  ok("writer: small remaining activity room cannot fragment streamed or non-streamed prose");

  // The whole turn's UI lines share ONE activity message, in the order they
  // happened: each round's thinking terminal line, then that round's
  // tool-call lines — a 3-round turn costs one activity message + the
  // reply, not one message per line.
  const ixMsgs: Array<{ id: string; content: string; deleted: boolean }> = [];
  const ixChan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string }) => {
      const m = { id: `ix${String(ixMsgs.length)}`, content: data.content, deleted: false };
      ixMsgs.push(m);
      return {
        id: m.id,
        content: m.content,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          return { id: m.id };
        },
        delete: async () => {
          m.deleted = true;
          return true;
        },
      };
    },
  };
  const wIx = new ResponseWriter({
    channel: ixChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 0, // the test asserts the live preview edits, not their throttling
  });
  wIx.start();
  // Round 1: thinking, then its call.
  wIx.reason("Round one thinking");
  await ticks(2);
  wIx.discard();
  await ticks(3);
  await wIx.appendActivityLines([formatToolCall({ id: "x1", name: "web_search", arguments: '{"query":"a"}' })]);
  // Round 2: thinking, then two calls.
  wIx.reason("Round two thinking");
  await ticks(2);
  wIx.discard();
  await ticks(3);
  await wIx.appendActivityLines([
    formatToolCall({ id: "x2", name: "shell_exec", arguments: '{"command":"ls"}' }),
    formatToolCall({ id: "x3", name: "file_read", arguments: '{"path":"b"}' }),
  ]);
  // Round 3: thinking, then the final answer.
  wIx.reason("Round three thinking");
  await ticks(2);
  wIx.chunk("The answer.");
  await ticks(2);
  const pIx = await wIx.finish("The answer.");
  assert.equal(ixMsgs.length, 1, "ONE message holds the whole turn, no matter how many rounds");
  assert.equal(ixMsgs[0].deleted, false, "the activity message stays in the channel");
  assert.match(
    ixMsgs[0].content,
    /^🤔 \*Round one thinking \(\d+s\)\*\n🔎 \*web_search\(query="a"\)\*\n🤔 \*Round two thinking \(\d+s\)\*\n🐚 \*shell_exec\(command="ls"\)\*\n📁 \*file_read\(path="b"\)\*\n🤔 \*Round three thinking \(\d+s\)\*\nThe answer\.$/,
    "thinking lines, call lines and the reply interleaved in the order they happened",
  );
  assert.equal(pIx!.text, "The answer.");
  assert.deepEqual(pIx!.messageIds, [], "the reply settled inside the activity message (a UI line, recorded without a backing message)");
  ok("writer: one shared activity message holds every round's lines, in order");

  // A `*` from the model's reasoning (a markdown bullet or bold) must not
  // break the line's italic wrapping (it used to show as literal
  // asterisks): it is dropped from the live preview and the terminal line.
  const sMsgs: Array<{ id: string; content: string; deleted: boolean }> = [];
  const sChan = {
    sendTyping: async (): Promise<void> => {},
    send: async (data: { content: string }) => {
      const m = { id: `s${String(sMsgs.length)}`, content: data.content, deleted: false };
      sMsgs.push(m);
      return {
        id: m.id,
        content: m.content,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          return { id: m.id };
        },
        delete: async () => {
          m.deleted = true;
          return true;
        },
      };
    },
  };
  const wS = new ResponseWriter({
    channel: sChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  wS.start();
  wS.reason("*   User gochu asks to check the logs.");
  await ticks(2);
  assert.match(sMsgs[0].content, /^🤔 \*thinking: User gochu asks to check the logs\.\*$/, "asterisks dropped from the live preview");
  const pS = await wS.finish("ok");
  assert.match(sMsgs[0].content, /^🤔 \*User gochu asks to check the logs\. \(\d+s\)\*\nok$/, "asterisks dropped from the terminal line; the reply settles below it in the same message");
  assert.ok(!sMsgs[0].content.includes("**"), "no broken markdown in the line");
  assert.equal(pS!.text, "ok");
  ok("writer: a * in the model's reasoning cannot break the line's italics");

  // non-stream mode: the whole reasoning arrives at once (one reason() call,
  // no chunks); on finish the thinking line completes in place and the
  // reply settles below it in the same message
  const n = makeChannel();
  const w9 = new ResponseWriter({
    channel: n.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w9.start();
  w9.reason("Let me check the units first.");
  await ticks(2);
  assert.equal(n.sent.length, 1, "thinking preview creates the live message");
  const p9 = await w9.finish("The answer is 7.");
  assert.equal(n.sent.length, 1, "the reply settles inside the activity message");
  assert.match(n.messages[0].content, /^🤔 \*Let me check the units first\. \(\d+s\)\*\nThe answer is 7\.$/, "thinking line completed on finish (first line, untruncated), the reply below it");
  assert.equal(p9!.text, "The answer is 7.");
  assert.deepEqual(p9!.messageIds, [], "recorded without a backing message (the activity message is a UI line)");
  ok("writer: non-stream reasoning completes into a line, reply settles in the same message");

  // reasoning-only response (no content at all): the thinking line survives
  // and the "no response" note settles below it in the same message
  const o = makeChannel();
  const w10 = new ResponseWriter({
    channel: o.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w10.start();
  w10.reason("hmm, nothing to say…");
  await ticks(2);
  const p10 = await w10.finish("");
  assert.equal(o.sent.length, 1, "thinking line + note in the one message");
  assert.match(o.messages[0].content, /^🤔 \*hmm, nothing to say… \(\d+s\)\*\n\*\(the model returned no response\)\*$/, "thinking line completed (first line, untruncated), the note below it");
  assert.deepEqual(p10!.messageIds, [], "the note settled inside the activity message (recorded without a backing message)");
  ok("writer: reasoning-only turn keeps the thinking line, note posted fresh");

  // discard() must settle even a live message whose initial send is still in
  // flight when discard() runs (the settle happens in the chain step, which
  // is queued behind the pending updateLive)
  const raceMsgs: Array<{ id: string; content: string; deleted: boolean }> = [];
  const raceChan = {
    sendTyping: async (): Promise<void> => {},
    send: (content: string) =>
      new Promise((resolve) => {
        setImmediate(() => {
          const m = { id: `r${String(raceMsgs.length)}`, content, deleted: false };
          raceMsgs.push(m);
          resolve({
            id: m.id,
            edit: async (u: { content: string }) => {
              m.content = u.content;
              return { id: m.id };
            },
            delete: async () => {
              m.deleted = true;
              return true;
            },
          });
        });
      }),
  };
  const w11 = new ResponseWriter({
    channel: raceChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w11.start();
  w11.chunk("transient");
  await ticks(1); // the initial send is in flight (its setImmediate has not run)
  w11.discard();
  await ticks(4);
  assert.equal(raceMsgs.length, 1, "the preview message was created");
  assert.equal(raceMsgs[0].deleted, false, "in-flight preview settled (not deleted) on discard");
  assert.equal(raceMsgs[0].content, "transient", "settled to the round's full text");
  ok("writer: discard() also settles a preview whose initial send is in flight");

  // long streaming reply: a fresh live message is created per ~2000-char
  // slice, and the final post settles the live messages in place (no re-post)
  const e = makeChannel();
  const w12 = new ResponseWriter({
    channel: e.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w12.start();
  w12.chunk("a".repeat(2500));
  await ticks(2);
  assert.equal(e.sent.length, 2, "a second live message is created past 2000 chars");
  assert.equal(e.sent[0].length, 2000, "first slice is exactly 2000");
  assert.equal(e.sent[1].length, 500, "second slice holds the rest");
  w12.chunk("b".repeat(2000));
  await ticks(2);
  assert.equal(e.sent.length, 3, "third live message as the reply keeps growing");
  const full12 = "a".repeat(2500) + "b".repeat(2000);
  const p12 = await w12.finish(full12);
  assert.equal(e.sent.length, 3, "final chunks settle into the existing live messages");
  assert.deepEqual(e.messages.map((c) => c.content.length), [2000, 2000, 500], "each slice holds its final chunk");
  assert.equal(p12!.text, full12, "canonical reply recorded");
  assert.equal(p12!.messageIds.length, 3, "one id per slice, in send order");
  ok("writer: long reply streams as multiple live messages, settles in place");

  // code fence spanning a slice boundary: every live message shows balanced
  // fences while streaming (the preview uses the same splitter as the post)
  const f2 = makeChannel();
  const w13 = new ResponseWriter({
    channel: f2.channel as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  w13.start();
  const codeLines = Array.from({ length: 40 }, (_, i) => `const value${String(i).padStart(2, "0")} = ${"x".repeat(50)};`);
  const codeText = ["Here is the code:", "```ts", ...codeLines, "```", "Done."].join("\n");
  w13.chunk(codeText);
  await ticks(2);
  assert.ok(f2.sent.length >= 2, `fence spans a slice boundary (got ${f2.sent.length} messages)`);
  for (const c of f2.sent) {
    const fenceLines = c.split("\n").filter((l) => /^\s*(`{3,}|~{3,})/.test(l)).length;
    assert.equal(fenceLines % 2, 0, `unbalanced fences in live message: ${JSON.stringify(c.slice(0, 40))}`);
  }
  const p13 = await w13.finish(codeText);
  assert.ok(p13!.text.includes("```ts"), "final reply keeps the fence");
  assert.equal(p13!.messageIds.length, f2.sent.length);
  ok("writer: live slices keep code fences balanced across messages");
}

// -------------------------------------------------------------- executor --
{
  assert.deepEqual(parseToolArgs(""), {});
  assert.deepEqual(parseToolArgs(' {"a": 1} '), { a: 1 });
  assert.throws(() => parseToolArgs("not json"), /not valid JSON/);
  assert.throws(() => parseToolArgs("[1,2]"), /JSON object/);
  assert.equal(argString({ q: " hi " }, "q"), "hi");
  assert.throws(() => argString({}, "q"), /missing required/);
  assert.equal(argOptionalString({ p: "x" }, "p"), "x");
  assert.equal(argOptionalString({}, "p"), undefined);
  assert.equal(argInt({ n: 99 }, "n", 5, 1, 10), 10, "clamped to max");
  assert.equal(argInt({}, "n", 5, 1, 10), 5, "default");
  assert.throws(() => argInt({ n: "x" }, "n", 5, 1, 10), /integer/);
  assert.equal(argInt({ n: "3" }, "n", 5, 1, 10), 3);
  for (const value of [true, [], [2], "", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => argInt({ n: value }, "n", 5, 1, 10), /integer/);
  }
  ok("executor: arg parsing and clamping");

  const order: string[] = [];
  const registry = new ToolRegistry()
    .register(
      { name: "echo", description: "", parameters: {} },
      async (args) => {
        order.push("start");
        await ticks(2);
        order.push("end");
        return `echo:${JSON.stringify(args)}`;
      },
    )
    .register({ name: "boom", description: "", parameters: {} }, async () => {
      throw new Error("kaboom");
    });
  assert.equal(registry.size, 2);
  assert.deepEqual(registry.specs().map((s) => s.name), ["echo", "boom"]);
  assert.throws(
    () => registry.register({ name: "echo", description: "", parameters: {} }, async () => ""),
    /already registered/,
  );
  ok("executor: registry holds specs and rejects duplicates");

  const results = await executeToolCalls(registry, [
    { id: "c1", name: "echo", arguments: '{"x": 1}' },
    { id: "c2", name: "nope", arguments: "{}" },
    { id: "c3", name: "echo", arguments: "broken{" },
    { id: "c4", name: "boom", arguments: "{}" },
  ]);
  assert.deepEqual(results.map((r) => r.toolCallId), ["c1", "c2", "c3", "c4"], "order preserved");
  assert.equal(results[0].role, "tool");
  assert.equal(results[0].name, "echo");
  assert.equal(results[0].content, 'echo:{"x":1}');
  assert.match(results[1].content, /unknown tool "nope"/);
  assert.match(results[2].content, /not valid JSON/);
  assert.match(results[3].content, /kaboom/);
  ok("executor: unknown tools and bad args become Error results, order kept");

  order.length = 0;
  await executeToolCalls(registry, [
    { id: "a", name: "echo", arguments: "{}" },
    { id: "b", name: "echo", arguments: "{}" },
  ]);
  assert.deepEqual(order, ["start", "start", "end", "end"], "calls run concurrently");
  ok("executor: tool calls run concurrently");
}

// ------------------------------------------------------------------- loop --
{
  const registry = new ToolRegistry().register(
    { name: "echo", description: "", parameters: {} },
    async (args: Record<string, unknown>) => `echo:${JSON.stringify(args)}`,
  );

  // two rounds: a tool call, then the final answer
  const script: ChatResult[] = [
    { content: "", toolCalls: [{ id: "t1", name: "echo", arguments: '{"x":"y"}' }] },
    { content: "final answer", toolCalls: [] },
  ];
  let i = 0;
  const specsSeen: Array<unknown> = [];
  const callsSeen: Array<unknown> = [];
  const messages: ChatMessage[] = [{ role: "user", content: "go" }];
  const out = await runToolTurn(messages, {
    chat: async (_msgs, _cb, tools) => {
      specsSeen.push(tools);
      return script[i++];
    },
    registry,
    maxRounds: 3,
    onToolCalls: (calls) => callsSeen.push(calls),
  });
  assert.equal(out.content, "final answer");
  assert.equal(out.toolRounds, 1);
  assert.equal(out.exhausted, false);
  assert.equal(specsSeen.length, 2);
  assert.ok(Array.isArray(specsSeen[0]) && (specsSeen[0] as unknown[]).length === 1, "specs sent while tools registered");
  const last = messages[messages.length - 1];
  assert.equal(last.role, "tool");
  assert.equal(last.toolCallId, "t1");
  assert.equal(last.content, 'echo:{"x":"y"}');
  const prev = messages[messages.length - 2];
  assert.equal(prev.role, "assistant");
  assert.deepEqual(prev.toolCalls, script[0].toolCalls);
  assert.deepEqual(callsSeen, [script[0].toolCalls], "onToolCalls fires once with the round's calls");
  ok("loop: tool round executed, results appended, final answer returned");

  // Reasoning + rounds: each executed round's reasoning travels with the
  // next request (sent back so a reasoning model continues its own
  // thinking) and is reported to onRoundComplete (the caller records the
  // whole turn in the channel history); the final round's reasoning is on
  // the outcome.
  const scriptR: ChatResult[] = [
    { content: "checking the units", reasoning: "unit analysis first", toolCalls: [{ id: "t1", name: "echo", arguments: "{}" }] },
    { content: "final with thinking", reasoning: "wrapping up", toolCalls: [] },
  ];
  let iR = 0;
  const roundsSeen: Array<Record<string, unknown>> = [];
  const roundSignals: number[] = [];
  const msgsR: ChatMessage[] = [{ role: "user", content: "go" }];
  const outR = await runToolTurn(msgsR, {
    chat: async (msgs) => {
      const n = iR;
      if (n === 1) {
        // The second request must carry the first round's full conversation:
        // the assistant's text + reasoning + calls, then the tool result.
        const a = msgs[1];
        const t = msgs[2];
        assert.equal(a.role, "assistant");
        assert.equal(a.content, "checking the units");
        assert.equal(a.reasoningContent, "unit analysis first", "the round's reasoning travels with the next request");
        assert.deepEqual(a.toolCalls, scriptR[0].toolCalls);
        assert.equal(t.role, "tool");
        assert.equal(t.toolCallId, "t1");
        assert.equal(t.content, "echo:{}");
        roundSignals.push(msgs.length);
      }
      return scriptR[iR++];
    },
    registry,
    maxRounds: 3,
    onToolRound: async () => {
      roundSignals.push(-1);
    },
    onRoundComplete: (r) => {
      roundsSeen.push(r as unknown as Record<string, unknown>);
    },
  });
  assert.equal(outR.content, "final with thinking");
  assert.equal(outR.toolRounds, 1);
  assert.equal(outR.reasoning, "wrapping up", "the final round's reasoning is on the outcome");
  assert.deepEqual(roundSignals, [-1, 3], "onToolRound settles before the tools run, the request carries text+assistant+tool");
  assert.equal(roundsSeen.length, 1, "onRoundComplete fires once per executed round");
  assert.equal(roundsSeen[0].content, "checking the units");
  assert.equal(roundsSeen[0].reasoning, "unit analysis first");
  assert.deepEqual(roundsSeen[0].calls, scriptR[0].toolCalls);
  assert.deepEqual(roundsSeen[0].results, [{ role: "tool", toolCallId: "t1", name: "echo", content: "echo:{}" }]);
  ok("loop: round reasoning travels with the next request and is reported to onRoundComplete");

  // budget exhausted: the model keeps requesting tools
  let toolRoundSignals = 0;
  const callsSeen2: Array<unknown> = [];
  const out2 = await runToolTurn([{ role: "user", content: "go" }], {
    chat: async () => ({ content: "", toolCalls: [{ id: "t", name: "echo", arguments: "{}" }] }),
    registry,
    maxRounds: 2,
    onToolRound: () => toolRoundSignals++,
    onToolCalls: (calls) => callsSeen2.push(calls),
  });
  assert.equal(out2.exhausted, true);
  assert.equal(out2.toolRounds, 2);
  assert.equal(toolRoundSignals, 2, "onToolRound fires only for the rounds that execute — the cutoff round's text is the final reply, not transient");
  assert.equal(callsSeen2.length, 2, "onToolCalls fires only for executed rounds, not the cutoff");
  ok("loop: maxRounds cutoff reported as exhausted");

  // empty registry: plain chat, no tools argument
  let gotTools: unknown = "unset";
  const out3 = await runToolTurn([{ role: "user", content: "hi" }], {
    chat: async (_m, _d, tools) => {
      gotTools = tools;
      return { content: "hi", toolCalls: [] };
    },
    registry: new ToolRegistry(),
    maxRounds: 1,
  });
  assert.equal(out3.content, "hi");
  assert.equal(gotTools, undefined, "no tools argument when the registry is empty");
  ok("loop: empty registry means a plain chat");

  // A generation cut off before any answer text is not an empty answer: the
  // endpoint ran out of room mid-generation (the model often announced the
  // answer in its reasoning and never got to it). The loop reports it as a
  // distinct error — the turn runner compacts the context and retries —
  // instead of returning empty content the writer would post as "the model
  // returned no response".
  let cutOffRequests = 0;
  await assert.rejects(
    runToolTurn([{ role: "user", content: "go" }], {
      chat: async () => {
        cutOffRequests++;
        return { content: "", toolCalls: [], finishReason: "length", reasoning: "Let me finalize it.", usage: { input: 125423, output: 2577 } };
      },
      registry: new ToolRegistry(),
      maxRounds: 3,
    }),
    (err: unknown) => isTruncatedResponseError(err) && err.observedWindow === 128000,
  );
  assert.equal(cutOffRequests, 1, "the cut-off is reported, not retried inside the loop");
  // A complete empty answer (finish_reason "stop") is still an answer.
  const emptyStop = await runToolTurn([{ role: "user", content: "go" }], {
    chat: async () => ({ content: "", toolCalls: [], finishReason: "stop" }),
    registry: new ToolRegistry(),
    maxRounds: 1,
  });
  assert.equal(emptyStop.content, "");
  // And a cut-off round that produced tool calls is an ordinary round.
  const cutOffWithCalls = await runToolTurn([{ role: "user", content: "go" }], {
    chat: async () => ({ content: "", toolCalls: [{ id: "t", name: "echo", arguments: "{}" }], finishReason: "length" }),
    registry,
    maxRounds: 1,
  });
  assert.equal(cutOffWithCalls.toolRounds, 1);
  ok("loop: a generation cut off with no answer text is reported for compaction and retry");
}

// -------------------------------------------------------------- tools --
{
  // The system note advertises exactly the enabled families: the model
  // must never claim a tool that is not registered (the note used to be
  // static, listing all four families even when only one was enabled).
  const base = {
    DISCORD_TOKEN: "t",
    DISCORD_GUILD_ID: "g",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
  };
  const { config: zimCfg, errors: zimErrs } = parseConfig({
    ...base,
    ZIMTOOLS_ENABLED: "true",
    ZIM_FILE: "/tmp/wiki.zim",
  });
  assert.deepEqual(zimErrs, []);
  const zimOnly = buildTools(zimCfg);
  assert.equal(zimOnly.registry.size, 5);
  assert.ok(zimOnly.systemNote?.includes("wikipedia_search"));
  assert.ok(zimOnly.systemNote?.includes("wikipedia_read"));
  assert.ok(!zimOnly.systemNote?.includes("web_search"), "web tools not advertised");
  assert.ok(!zimOnly.systemNote?.includes("web_fetch"), "web tools not advertised");
  assert.ok(!zimOnly.systemNote?.includes("file_"), "file tools not advertised");
  assert.ok(!zimOnly.systemNote?.includes("shell_exec"), "shell tool not advertised");
  assert.ok(!zimOnly.systemNote?.includes("vault_"), "vault tools not advertised");
  assert.ok(zimOnly.systemNote?.includes("Summarize tool results"), "the common rule stays");
  const { config: vaultOnlyCfg, errors: vaultOnlyErrs } = parseConfig({
    ...base,
    VAULTTOOLS_ENABLED: "true",
    VAULT_DIR: "/tmp/vault",
  });
  assert.deepEqual(vaultOnlyErrs, []);
  const vaultOnly = buildTools(vaultOnlyCfg);
  assert.equal(vaultOnly.registry.size, 6);
  for (const name of ["vault_search", "vault_read", "vault_links"]) {
    assert.ok(vaultOnly.systemNote?.includes(name), `the note advertises ${name}`);
  }
  assert.ok(!vaultOnly.systemNote?.includes("wikipedia_"), "zim tools not advertised");
  const { config: allCfg, errors: allErrs } = parseConfig({
    ...base,
    WEBTOOLS_ENABLED: "true",
    FILETOOLS_ENABLED: "true",
    SHELLTOOLS_ENABLED: "true",
    ZIMTOOLS_ENABLED: "true",
    ZIM_FILE: "/tmp/wiki.zim",
    VAULTTOOLS_ENABLED: "true",
    VAULT_DIR: "/tmp/vault",
  });
  assert.deepEqual(allErrs, []);
  const all = buildTools(allCfg);
  assert.equal(all.registry.size, 17);
  for (const name of [
    "web_search",
    "web_fetch",
    "file_read",
    "file_write",
    "file_edit",
    "shell_exec",
    "wikipedia_search",
    "wikipedia_read",
    "vault_search",
    "vault_read",
    "vault_links",
  ]) {
    assert.ok(all.systemNote?.includes(name), `the note advertises ${name}`);
  }
  const { config: noneCfg, errors: noneErrs } = parseConfig(base);
  assert.deepEqual(noneErrs, []);
  const none = buildTools(noneCfg);
  assert.equal(none.registry.size, 0);
  assert.equal(none.systemNote, null, "nothing registered, no note");
  ok("tools: the system note lists exactly the enabled families (null with none)");
}

// ------------------------------------------------------------- activity --
{
  // one persistent line per call: icon, name, up to two args, … for the rest
  assert.equal(
    formatToolCall({ id: "a1", name: "web_search", arguments: '{"query":"quantum computing","n":5,"lang":"en"}' }),
    '🔎 *web_search(query="quantum computing", n=5, …)*',
  );
  assert.equal(formatToolCall({ id: "a2", name: "file_read", arguments: '{"path":"notes.md"}' }), '📁 *file_read(path="notes.md")*');
  assert.equal(formatToolCall({ id: "a5", name: "shell_exec", arguments: '{"command":"git status"}' }), '🐚 *shell_exec(command="git status")*');
  assert.equal(formatToolCall({ id: "a3", name: "mystery_tool", arguments: "not json" }), "🔧 *mystery_tool*", "unparseable args tolerated");

  const longUrl = "https://example.com/" + "x".repeat(200);
  const oneLine = formatToolCall({ id: "b1", name: "web_fetch", arguments: JSON.stringify({ url: longUrl }) });
  assert.ok(oneLine.includes("…"), "long values truncated");
  assert.ok(oneLine.length < 200, `line stays short (${oneLine.length})`);

  assert.equal(formatToolCall({ id: "d1", name: "web_search", arguments: '{"query":"a*b*c"}' }), '🔎 *web_search(query="abc")*', "asterisks dropped so the italics stay intact");
  // JSON-escaped backslash: the parsed query value is the LaTeX `$\alpha$`
  assert.equal(formatToolCall({ id: "d2", name: "web_search", arguments: '{"query":"$x^2$ and $\\\\alpha$"}' }), '🔎 *web_search(query="x² and α")*', "math in args sanitized");
  ok("activity: one line per call, args truncated, asterisks dropped, math sanitized");

  // The local chime call is the bot's own decision plumbing: its arguments
  // are the model's deliberation about whether to speak, so it never becomes
  // an activity line (a reply-side chime used to post its reason to the
  // channel, truncated mid-sentence).
  assert.deepEqual(
    activityLines([
      { id: "c1", name: "chime", arguments: '{"respond":false,"reason":"Already delivered the acknowledgment and reply"}' },
      { id: "c2", name: "web_search", arguments: '{"query":"patmos"}' },
    ]),
    ['🔎 *web_search(query="patmos")*'],
    "the chime call is dropped, the round's real calls still get their lines",
  );
  assert.deepEqual(activityLines([{ id: "c3", name: "chime", arguments: '{"respond":true,"reason":"continue"}' }]), [], "a chime-only round posts no line");
  assert.deepEqual(activityLines([]), [], "no calls, no lines");
  ok("activity: the local chime call never becomes an activity line");

  // The turn's whole tool activity lives in a single message (posted by the
  // first round, edited in place by every later round — a round's calls
  // arrive together, so they cost one edit) — one new Discord message per
  // turn, no matter how many calls run.
  const batched: Array<{ id: string; content: string; edits: number }> = [];
  const batchedChan = {
    send: async (data: { content: string }) => {
      const m = { id: `ta${String(batched.length + 1)}`, content: data.content, edits: 0 };
      batched.push(m);
      return {
        id: m.id,
        content: m.content,
        edit: async (u: { content: string }) => {
          m.content = u.content;
          m.edits += 1;
          return m;
        },
      };
    },
  };
  const wAct = new ResponseWriter({
    channel: batchedChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  await wAct.appendActivityLines([
    formatToolCall({ id: "t1", name: "web_search", arguments: '{"query":"quantum computing"}' }),
    formatToolCall({ id: "t2", name: "file_read", arguments: '{"path":"notes.md"}' }),
    formatToolCall({ id: "t3", name: "shell_exec", arguments: '{"command":"git status"}' }),
  ]);
  assert.equal(batched.length, 1, "one new message for the whole turn");
  assert.equal(batched[0].edits, 0, "the first round posts, not edits");
  assert.equal(
    batched[0].content,
    ['🔎 *web_search(query="quantum computing")*', '📁 *file_read(path="notes.md")*', '🐚 *shell_exec(command="git status")*'].join("\n"),
    "a round's lines land together, in call order",
  );
  await wAct.appendActivityLines([formatToolCall({ id: "t4", name: "wikipedia_search", arguments: '{"query":"z"}' })]);
  assert.equal(batched.length, 1, "the second round reuses the message");
  assert.equal(batched[0].edits, 1, "later rounds edit it in place");
  assert.ok(batched[0].content.endsWith('📚 *wikipedia_search(query="z")*'), "the new round's line is appended");
  assert.match(batched[0].content, /^🔎 \*/, "the first line keeps its icon (the message stays a UI line, never context)");
  ok("activity: the turn's rounds share one message (posted once, edited in place)");

  // The 2000-char cap: the oldest lines are dropped behind the "… N earlier
  // calls …" header (which keeps a leading icon, so the message stays a UI
  // line) and the newest lines are kept.
  let capSends = 0;
  let capContent = "";
  const capChan = {
    send: async (data: { content: string }) => {
      capSends += 1;
      capContent = data.content;
      return {
        id: "tc1",
        content: capContent,
        edit: async (u: { content: string }) => {
          capContent = u.content;
          return { id: "tc1", content: capContent };
        },
      };
    },
  };
  const wCap = new ResponseWriter({
    channel: capChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  const capArgs = JSON.stringify({ query: "q".repeat(60), url: "https://example.com/" + "x".repeat(60) });
  await wCap.appendActivityLines(
    Array.from({ length: 40 }, (_, i) => formatToolCall({ id: `c${String(i)}`, name: "web_search", arguments: capArgs })),
  );
  assert.equal(capSends, 1, "still one message after 40 calls");
  assert.ok(capContent.length <= 2000, `the cap keeps the message under 2000 (got ${capContent.length})`);
  const capLines = capContent.split("\n");
  const earlier = Number(capLines[0].match(/… (\d+) earlier activity lines …/)?.[1] ?? -1);
  assert.ok(earlier > 0, `the header counts the dropped lines (got: ${capLines[0]})`);
  assert.equal(earlier + capLines.length - 1, 40, "kept + dropped = every call");
  assert.match(capLines[capLines.length - 1], /web_search/, "the newest lines are kept");
  // A round thinking under a nearly-full message: the live preview gets the
  // room the settled lines leave, and the message never overflows.
  await wCap.reason("still thinking…");
  await ticks(2);
  assert.ok(capContent.length <= 2000, `the preview fits the remaining room (got ${capContent.length})`);
  assert.match(capContent, /^🔧 \*… \d+ earlier activity lines …\*\n/, "the header leads");
  assert.ok(capContent.endsWith("🤔 *thinking: still thinking…*"), "the preview trails the kept lines");
  ok("activity: the 2000-char cap drops the oldest lines behind the header");

  // A failed first post is retried on the next round (the retry carries
  // every call so far); a failed edit keeps the last good content and is
  // retried the same way.
  const flaky = { sends: 0, edits: 0, content: "", failSend: false, failEdit: false };
  const flakyChan = {
    send: async (data: { content: string }) => {
      flaky.sends += 1;
      if (flaky.failSend) {
        flaky.failSend = false;
        throw new Error("rate limited");
      }
      flaky.content = data.content;
      return {
        id: "tf1",
        content: flaky.content,
        edit: async (u: { content: string }) => {
          flaky.edits += 1;
          if (flaky.failEdit) {
            flaky.failEdit = false;
            throw new Error("rate limited");
          }
          flaky.content = u.content;
          return { id: "tf1", content: flaky.content };
        },
      };
    },
  };
  const wFlaky = new ResponseWriter({
    channel: flakyChan as unknown as GuildTextBasedChannel,
    typingIntervalMs: 3_600_000,
    throttleMs: 2000,
  });
  flaky.failSend = true;
  await wFlaky.appendActivityLines([formatToolCall({ id: "f1", name: "web_search", arguments: '{"query":"a"}' })]);
  assert.equal(flaky.sends, 1, "the first post was attempted");
  await wFlaky.appendActivityLines([formatToolCall({ id: "f2", name: "file_read", arguments: '{"path":"b"}' })]);
  assert.equal(flaky.sends, 2, "the failed post is retried on the next round");
  assert.ok(flaky.content.includes("web_search") && flaky.content.includes("file_read"), "the retried post carries every call");
  flaky.failEdit = true;
  await wFlaky.appendActivityLines([formatToolCall({ id: "f3", name: "shell_exec", arguments: '{"command":"c"}' })]);
  assert.equal(flaky.edits, 1, "the edit was attempted");
  assert.ok(!flaky.content.includes("shell_exec"), "a failed edit keeps the last good content");
  await wFlaky.appendActivityLines([formatToolCall({ id: "f4", name: "wikipedia_search", arguments: '{"query":"d"}' })]);
  assert.equal(flaky.edits, 2, "the next round retries the edit");
  assert.ok(flaky.content.includes("shell_exec") && flaky.content.includes("wikipedia_search"), "the retried edit carries every call");
  ok("activity: failed posts/edits are retried on the next round");
}

// ------------------------------------------------------------ web tools --
// The in-process web tools used to be tested in the Python sidecar smoke
// suite; these groups pin the TS port.
{
  const fakeResolver =
    (addrs: string | string[]): ((host: string, port: number) => Promise<string[]>) =>
    async (_host: string, _port: number): Promise<string[]> => (Array.isArray(addrs) ? addrs : [addrs]);

  const pub = await resolveUrl("http://example.com/a?b=1", { resolver: fakeResolver("93.184.216.34") });
  assert.equal(pub.ip, "93.184.216.34");
  assert.equal(pub.port, 80);
  assert.equal(pub.path, "/a?b=1");
  const pubPort = await resolveUrl("http://example.com:8080/x", { resolver: fakeResolver("203.0.113.7") });
  assert.equal(pubPort.port, 8080);
  const https = await resolveUrl("https://example.com", { resolver: fakeResolver("2001:4860:4860::8888") });
  assert.equal(https.scheme, "https");
  assert.equal(https.port, 443);
  assert.equal(https.path, "/");
  ok("ssrf: public hosts pinned, scheme/port/path preserved");

  const blocked: Array<[string, string[]]> = [
    ["http://127.0.0.1/", ["127.0.0.1"]],
    ["http://10.1.2.3/", ["10.1.2.3"]],
    ["http://172.16.0.9/", ["172.16.0.9"]],
    ["http://192.168.0.9/", ["192.168.0.9"]],
    ["http://169.254.169.254/latest/meta-data/", ["169.254.169.254"]],
    ["http://100.64.1.2/", ["100.64.1.2"]],
    ["http://[::1]/", ["::1"]],
    ["http://[fe80::1]/", ["fe80::1"]],
    ["http://[fd12::1]/", ["fd12::1"]],
    ["http://[::ffff:10.0.0.1]/", ["::ffff:10.0.0.1"]],
  ];
  for (const [url, addrs] of blocked) {
    await assert.rejects(resolveUrl(url, { resolver: fakeResolver(addrs) }), /blocked/i);
  }
  ok("ssrf: loopback/RFC1918/link-local/CGNAT/ULA and mapped-v4 blocked");

  await assert.rejects(
    resolveUrl("http://example.com/", { resolver: fakeResolver(["93.184.216.34", "10.0.0.8"]) }),
    /blocked/i,
  );
  ok("ssrf: mixed public/private records refused (strict)");

  const priv = await resolveUrl("http://127.0.0.1:9/", { allowPrivate: true, resolver: fakeResolver("127.0.0.1") });
  assert.equal(priv.port, 9);
  ok("ssrf: allowPrivate escape hatch");

  await assert.rejects(resolveUrl("ftp://example.com/", { resolver: fakeResolver("93.184.216.34") }), /scheme/i);
  await assert.rejects(resolveUrl("http://user:pw@example.com/", { resolver: fakeResolver("93.184.216.34") }), /credential/i);
  await assert.rejects(resolveUrl("http://nope.invalid/", { resolver: async () => { throw new Error("boom"); } }), /could not resolve/i);
  await assert.rejects(resolveUrl("not a url", {}), /invalid URL/i);
  ok("ssrf: bad scheme/credentials/resolve failures rejected");

  let now = 1_000;
  const cache = new FetchCache<string>(100, 2, () => now);
  cache.put("a", "1");
  assert.equal(cache.get("a"), "1");
  now = 1_099;
  assert.equal(cache.get("a"), "1");
  now = 1_101;
  assert.equal(cache.get("a"), null);
  cache.put("a", "1");
  cache.put("b", "2");
  cache.put("c", "3");
  assert.equal(cache.get("a"), null); // evicted: oldest entry
  assert.equal(cache.get("b"), "2");
  assert.equal(cache.get("c"), "3");
  ok("cache: TTL expiry and oldest-first eviction");

  const html =
    "<!doctype html><html><head><title>  My Page  </title><script>var x=1;</script></head>" +
    "<body><nav>menu</nav><article><h1>Head</h1><p>First paragraph.</p><pre>  keep  spaces  </pre></article><footer>foot</footer></body></html>";
  assert.equal(extractTitle(html), "My Page");
  const content = extractContent(html);
  assert.ok(content.includes("First paragraph."), content);
  assert.ok(content.includes("keep  spaces"), "pre whitespace preserved");
  assert.ok(!content.includes("menu"), "nav dropped");
  assert.ok(!content.includes("foot"), "footer dropped");
  assert.ok(!content.includes("var x=1;"), "script dropped");
  assert.equal(extractTitle("<html><body>t</body></html>"), "");
  assert.equal(extractContent(""), "");
  ok("extract: title and main content, noise and scripts dropped");

  const ddg = (_q: string): Promise<Response> =>
    Promise.resolve(
      new Response(
        "<!doctype html><html><body>" +
          '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">A</a>' +
          '<a class="result__snippet" href="#">Snippet A</a>' +
          '<a class="result__a" href="https://example.com/b">B</a>' +
          "</body></html>",
      ),
    );
  const results = await searchDuckDuckGo("cats", 10, { fetchImpl: ddg, timeoutMs: 1000 });
  assert.equal(results.length, 2);
  assert.equal(results[0].url, "https://example.com/a");
  assert.equal(results[0].snippet, "Snippet A");
  assert.equal(results[1].url, "https://example.com/b");
  assert.equal(results[1].snippet, "");
  const capped = await searchDuckDuckGo("cats", 1, { fetchImpl: ddg, timeoutMs: 1000 });
  assert.equal(capped.length, 1);
  await assert.rejects(
    searchDuckDuckGo("cats", 5, { fetchImpl: async () => new Response("nope", { status: 503 }), timeoutMs: 1000 }),
    /HTTP 503/,
  );
  await assert.rejects(searchDuckDuckGo("  ", 5, { fetchImpl: ddg, timeoutMs: 1000 }), /must not be empty/i);
  assert.equal(unwrapDdgHref("https://notduckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com"), "https://notduckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com");
  let searchSignal: AbortSignal | undefined;
  const web = new WebTools({ timeoutMs: 1000, fetchMaxBytes: 1000, maxRedirects: 1, cacheTtlMs: 0, cacheMaxEntries: 1, searchMaxResults: 5, maxResultChars: 1000,
    searchFetch: async (_url, init) => {
      searchSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        searchSignal!.addEventListener("abort", () => reject(new Error("search cancelled")), { once: true });
      });
    },
  });
  const interruptedSearch = web.search("cats", 5);
  const searchRejected = assert.rejects(interruptedSearch, /search cancelled/);
  web.abort();
  await searchRejected;
  assert.equal(searchSignal?.aborted, true);
  ok("web search: DDG rows normalized, redirect links unwrapped, capped, errors and shutdown cancellation");
}

// ------------------------------------------------------------ web honesty --
// A tool result must say what it is: how much of the page it carries, whether
// it came from cache, and what the server actually sent. A bare "…[truncated]"
// leaves the model answering as though it had read all of it.
{
  assert.equal(capResult("short", 100), "short", "a result under the cap is untouched");
  const capped = capResult("x".repeat(500), 100);
  assert.ok(capped.startsWith("x".repeat(100)), "the cap keeps the head");
  assert.match(capped, /…\[truncated: 100 of 500 characters shown \(80% cut\) — the rest was not read\]$/, capped.slice(-80));
  ok("tool results: the cap marker states how much was cut");

  const page = `<html><head><title>The Report</title></head><body><article><p>${"word ".repeat(400)}</p></article></body></html>`;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(page);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const honest = new WebTools({
      timeoutMs: 2000, fetchMaxBytes: 100_000, maxRedirects: 1, cacheTtlMs: 60_000, cacheMaxEntries: 4,
      searchMaxResults: 5, maxResultChars: 100_000, allowPrivate: true,
      resolver: async () => ["127.0.0.1"],
    });
    const first = await honest.fetchUrl(`http://127.0.0.1:${String(port)}/report`);
    assert.match(first.split("\n")[0], /^Fetched http:\/\/127\.0\.0\.1:\d+\/report$/, first.split("\n")[0]);
    assert.equal(first.split("\n")[1], "Title: The Report");
    assert.equal(first.split("\n")[2], "http | HTTP 200 | type: text/html | truncated: no | fetched now", "the facts line says what the server sent");
    assert.doesNotMatch(first, /cached/, "a live fetch is not described as cached");
    const second = await honest.fetchUrl(`http://127.0.0.1:${String(port)}/report`);
    assert.match(second, /cached \d+s ago \(the page may have changed since\)/, "a cache hit says how old it is");
    ok("web_fetch: the result reports status, content type and cache age");

    // The transport cap and the output cap are different cuts, and only the
    // output one is about what the model can see.
    const tight = new WebTools({
      timeoutMs: 2000, fetchMaxBytes: 100_000, maxRedirects: 1, cacheTtlMs: 0, cacheMaxEntries: 4,
      searchMaxResults: 5, maxResultChars: 200, allowPrivate: true,
      resolver: async () => ["127.0.0.1"],
    });
    const cut = await tight.fetchUrl(`http://127.0.0.1:${String(port)}/report`);
    assert.match(cut, /truncated: no/, "the download was not cut");
    assert.match(cut, /…\[truncated: 200 of \d+ characters shown \(\d+% cut\) — the rest was not read\]$/, "the output cap says so instead");
    ok("web_fetch: an extraction cut is marked even when the download was complete");
  } finally {
    server.close();
  }
}

// ------------------------------------------------------------ file tools --
// In-process file tools (path confinement + operations) ported from the
// removed Python sidecar; these groups pin the TS port.
{
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "glove-filetest-")));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "glove-outside-")));
  try {
    // -- confinement
    fs.mkdirSync(path.join(ws, "sub"));
    const fileInSub = path.join(ws, "sub", "a.txt");
    fs.writeFileSync(fileInSub, "hello");
    assert.equal(resolveInWorkspace(ws, "sub/a.txt"), fileInSub);
    assert.equal(resolveInWorkspace(ws, "/sub/a.txt"), fileInSub);
    assert.equal(resolveInWorkspace(ws, undefined), ws);
    assert.equal(resolveInWorkspace(ws, "."), ws);
    assert.throws(() => resolveInWorkspace(ws, "../outside"), /escapes/);
    assert.throws(() => resolveInWorkspace(ws, "sub/../../outside"), /escapes/);
    fs.writeFileSync(path.join(outside, "secret.txt"), "s");
    fs.symlinkSync(outside, path.join(ws, "link"));
    assert.throws(() => resolveInWorkspace(ws, "link/secret.txt"), /escapes/);
    fs.symlinkSync(fileInSub, path.join(ws, "sub", "alias.txt"));
    assert.equal(resolveInWorkspace(ws, "sub/alias.txt"), fileInSub);
    ok("file paths: traversal and symlink escapes rejected, inner symlinks ok");

    const ops: fileOps.FileOpsOptions = {
      readMaxBytes: 1000,
      writeMaxBytes: 10,
    };

    // -- write
    const w1 = await fileOps.writeFile(ws, "notes/a.txt", "hello\n", true, ops.writeMaxBytes);
    assert.equal(w1.bytesWritten, 6);
    await assert.rejects(fileOps.writeFile(ws, "no/dirs/x.txt", "x", false, 10), /does not exist/);
    await assert.rejects(fileOps.writeFile(ws, "notes/a.txt", "x".repeat(11), true, 10), /write cap/);
    await assert.rejects(fileOps.writeFile(ws, "notes", "x", true, 10), /overwrite a directory/);
    ok("file write: create_dirs, cap, directory guard");

    fs.writeFileSync(path.join(ws, "concurrent.txt"), "alpha beta");
    fs.symlinkSync(path.join(ws, "concurrent.txt"), path.join(ws, "concurrent-alias.txt"));
    await Promise.all([
      fileOps.editFile(ws, "concurrent.txt", "alpha", "ALPHA", false, 1000, 1000),
      fileOps.editFile(ws, "concurrent-alias.txt", "beta", "BETA", false, 1000, 1000),
    ]);
    assert.equal(fs.readFileSync(path.join(ws, "concurrent.txt"), "utf8"), "ALPHA BETA");
    await Promise.all([
      fileOps.writeFile(ws, "concurrent.txt", "fresh", false, 1000),
      fileOps.editFile(ws, "concurrent.txt", "fresh", "FRESH", false, 1000, 1000),
    ]);
    assert.equal(fs.readFileSync(path.join(ws, "concurrent.txt"), "utf8"), "FRESH");
    const failedMutation = fileOps.editFile(ws, "concurrent.txt", "missing", "x", false, 1000, 1000);
    const nextMutation = fileOps.editFile(ws, "concurrent.txt", "FRESH", "recovered", false, 1000, 1000);
    await assert.rejects(failedMutation, /not found/);
    await nextMutation;
    assert.equal(fs.readFileSync(path.join(ws, "concurrent.txt"), "utf8"), "recovered");
    ok("file mutations: concurrent edits, aliases, writes and failed operations serialize without lost updates");

    // -- read
    fs.writeFileSync(path.join(ws, "big.txt"), "abcdef");
    const r1 = await fileOps.readFile(ws, "big.txt", 0, 2, ops.readMaxBytes);
    assert.equal(r1.content, "ab");
    assert.equal(r1.bytesRead, 2);
    assert.ok(r1.truncated);
    const r2 = await fileOps.readFile(ws, "big.txt", 4, undefined, ops.readMaxBytes);
    assert.equal(r2.content, "ef");
    assert.ok(!r2.truncated);
    await assert.rejects(fileOps.readFile(ws, "big.txt", 7, undefined, 100), /past the end/);
    fs.writeFileSync(path.join(ws, "bin.dat"), Buffer.from([0, 1, 2]));
    await assert.rejects(fileOps.readFile(ws, "bin.dat", 0, undefined, 100), /binary/);
    await assert.rejects(fileOps.readFile(ws, "notes", 0, undefined, 100), /not a file/);
    await assert.rejects(fileOps.readFile(ws, "missing.txt", 0, undefined, 100), /not a file/);
    ok("file read: windows, truncation, binary refusal, errors");

    // -- edit
    fs.writeFileSync(path.join(ws, "e.txt"), "aXbXcXa");
    const eAll = await fileOps.editFile(ws, "e.txt", "X", "Y", true, ops.readMaxBytes, ops.writeMaxBytes);
    assert.equal(eAll.replacements, 3);
    assert.equal(fs.readFileSync(path.join(ws, "e.txt"), "utf8"), "aYbYcYa");
    const eFirst = await fileOps.editFile(ws, "e.txt", "Y", "Z", false, ops.readMaxBytes, ops.writeMaxBytes);
    assert.equal(eFirst.replacements, 1);
    assert.equal(fs.readFileSync(path.join(ws, "e.txt"), "utf8"), "aZbYcYa");
    await assert.rejects(
      fileOps.editFile(ws, "e.txt", "", "x", false, ops.readMaxBytes, ops.writeMaxBytes),
      /must not be empty/,
    );
    await assert.rejects(
      fileOps.editFile(ws, "e.txt", "nope", "x", false, ops.readMaxBytes, ops.writeMaxBytes),
      /not found/,
    );
    fs.writeFileSync(path.join(ws, "bad.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
    await assert.rejects(
      fileOps.editFile(ws, "bad.txt", "x", "y", false, ops.readMaxBytes, ops.writeMaxBytes),
      /not valid UTF-8/,
    );
    await assert.rejects(
      fileOps.editFile(ws, "missing.txt", "x", "y", false, ops.readMaxBytes, ops.writeMaxBytes),
      /not a file/,
    );
    // Caps: a file larger than the read cap is refused before reading, and
    // an edit that grows the content past the write cap is refused (the
    // file is left untouched).
    fs.writeFileSync(path.join(ws, "bigedit.txt"), "Q".repeat(1500));
    await assert.rejects(
      fileOps.editFile(ws, "bigedit.txt", "Q", "R", false, 1000, 10),
      /too large to edit/,
    );
    fs.writeFileSync(path.join(ws, "ecap.txt"), "ab");
    await assert.rejects(fileOps.editFile(ws, "ecap.txt", "ab", "a".repeat(11), false, 1000, 10), /write cap/);
    assert.equal(fs.readFileSync(path.join(ws, "ecap.txt"), "utf8"), "ab", "rejected edit leaves the file untouched");
    ok("file edit: exact span, replace_all, empty new_text, caps, errors");

    const registry = new ToolRegistry();
    registerFileTools(registry, new FileTools({ workspace: ws, readMaxBytes: 1000, writeMaxBytes: 1000, maxResultChars: 2000 }));
    const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
      (await executeToolCalls(registry, [{ id: name, name, arguments: JSON.stringify(args) }]))[0].content;
    assert.ok((await call("file_write", { path: "exact.txt", content: "  first\n  second\n" })).startsWith("Wrote"));
    assert.equal(fs.readFileSync(path.join(ws, "exact.txt"), "utf8"), "  first\n  second\n");
    assert.ok((await call("file_edit", { path: "exact.txt", old_text: "  first\n", new_text: "" })).startsWith("Replaced"));
    assert.equal(fs.readFileSync(path.join(ws, "exact.txt"), "utf8"), "  second\n");
    assert.ok((await call("file_write", { path: "exact.txt", content: "" })).startsWith("Wrote"));
    assert.equal(fs.statSync(path.join(ws, "exact.txt")).size, 0);
    assert.ok((await call("file_write", { path: "exact.txt", content: " \n" })).startsWith("Wrote"));
    assert.ok((await call("file_edit", { path: "exact.txt", old_text: " \n", new_text: "\t" })).startsWith("Replaced"));
    assert.equal(fs.readFileSync(path.join(ws, "exact.txt"), "utf8"), "\t");
    assert.ok((await call("file_edit", { path: "exact.txt", old_text: "", new_text: "x" })).startsWith("Error:"));
    assert.equal(fs.readFileSync(path.join(ws, "exact.txt"), "utf8"), "\t");
    assert.ok((await call("file_write", { path: "exact.txt", content: 123 })).startsWith("Error:"));
    assert.equal(fs.readFileSync(path.join(ws, "exact.txt"), "utf8"), "\t");
    assert.ok((await call("file_write", { path: "unexpected.txt", content: "test", create_dirs: "true" })).startsWith("Error:"));
    assert.equal(fs.existsSync(path.join(ws, "unexpected.txt")), false);
    assert.ok((await call("file_edit", { path: "exact.txt", old_text: "\t", new_text: "changed", replace_all: "true" })).startsWith("Error:"));
    assert.equal(fs.readFileSync(path.join(ws, "exact.txt"), "utf8"), "\t");
    fs.writeFileSync(path.join(ws, "paged.txt"), "x".repeat(3000));
    const cappedFile = new FileTools({ workspace: ws, readMaxBytes: 3000, writeMaxBytes: 3000, maxResultChars: 1000 });
    const firstPage = await cappedFile.read("paged.txt");
    const nextOffset = Number(/read on with offset (\d+)/.exec(firstPage)![1]);
    assert.equal(firstPage.split(":\n")[1].length, nextOffset, "continuation follows all visible bytes");
    assert.ok(firstPage.length <= 1000);
    assert.ok((await cappedFile.read("paged.txt", nextOffset)).includes(`bytes ${nextOffset}-`));
    ok("file tool arguments: exact whitespace, empty changes, boolean validation and visible pagination");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------ shell tools --
// The in-process shell tool: commands run via /bin/sh in a temp workspace,
// with a deadline and a combined output cap (exit code, stdout, stderr,
// timeout kill, buffer-overflow kill, missing workdir).
{
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "glove-shelltest-")));
  const tools = new ShellTools({ cwd: ws, timeoutMs: 2000, maxOutputBytes: 1000, maxResultChars: 50_000 });
  try {
    const out = await tools.exec("echo hello && echo world >&2", 10);
    assert.ok(out.startsWith("$ echo hello && echo world >&2"), out);
    assert.ok(out.includes("exit: 0"), out);
    assert.ok(out.includes("stdout:\nhello"), out);
    assert.ok(out.includes("stderr:\nworld"), out);
    ok("shell: exit code, stdout and stderr reported");

    const bad = await tools.exec("exit 3", 10);
    assert.ok(bad.includes("exit: 3"), bad);
    assert.ok(bad.includes("(no output)"), bad);
    ok("shell: non-zero exit, no-output note");

    const slow = await tools.exec("sleep 5", 1);
    assert.ok(slow.includes("timed out after 1s (killed)"), slow);
    ok("shell: deadline kills a slow command");

    const flood = await tools.exec("yes | head -c 100000", 10);
    assert.ok(flood.includes("output exceeded the 1000 byte cap (killed)"), flood);
    const combined = await runShellCommand("head -c 700 /dev/zero; head -c 700 /dev/zero >&2", ws, 2000, 1000);
    assert.equal(combined.capped, true);
    assert.equal(combined.timedOut, false);
    assert.ok(Buffer.byteLength(combined.stdout) + Buffer.byteLength(combined.stderr) <= 1000);
    ok("shell: combined stdout/stderr cap kills a chatty command, partial output returned");

    // A nested process records receipt of SIGTERM. Always clean up if a regression
    // leaves it alive; readiness drives cancellation without arbitrary sleeps.
    for (const mode of ["timeout", "cap", "abort"] as const) {
      const marker = path.join(ws, `terminated-${mode}`);
      let descendant: number | undefined;
      const script = `process.on("SIGTERM", () => { require("fs").writeFileSync(${JSON.stringify(marker)}, "terminated"); process.exit(0); }); console.log(process.pid); ${mode === "cap" ? "setImmediate(() => console.log(\"x\".repeat(200)));" : ""} setInterval(() => {}, 1000);`;
      const command = `${JSON.stringify(process.execPath)} -e '${script}'`;
      try {
        if (mode === "timeout") mock.timers.enable({ apis: ["setTimeout"] });
        const run = await runShellCommand(command, ws, 5000, mode === "cap" ? 100 : 1000, (child, terminate) => {
          child.stdout?.once("data", (chunk: Buffer) => {
            descendant = Number(chunk.toString().split("\n")[0]);
            if (mode === "abort") terminate();
            if (mode === "timeout") mock.timers.tick(5000);
          });
        });
        assert.equal(run.capped, mode === "cap");
        assert.equal(run.timedOut, mode !== "cap");
        assert.equal(fs.readFileSync(marker, "utf8"), "terminated");
      } finally {
        if (mode === "timeout") mock.timers.reset();
        if (descendant) { try { process.kill(descendant, "SIGKILL"); } catch {} }
      }
    }
    ok("shell: timeout, output cap and explicit cancellation terminate descendants");

    let stubbornPid: number | undefined;
    try {
      mock.timers.enable({ apis: ["setTimeout"] });
      const script = 'process.on("SIGTERM", () => {}); console.log(process.pid); setInterval(() => {}, 1000);';
      const stubborn = await runShellCommand(`${JSON.stringify(process.execPath)} -e '${script}'`, ws, 5000, 1000, (child) => {
        child.stdout?.once("data", (chunk: Buffer) => {
          stubbornPid = Number(chunk.toString().trim());
          mock.timers.tick(5000);
          mock.timers.tick(100);
        });
      });
      assert.equal(stubborn.timedOut, true);
      assert.equal(stubborn.exitCode, null);
      ok("shell: forced termination closes descendant pipes when SIGTERM is ignored");
    } finally {
      mock.timers.reset();
      if (stubbornPid) { try { process.kill(stubbornPid, "SIGKILL"); } catch {} }
    }

    const noWs = new ShellTools({ cwd: path.join(ws, "nope"), timeoutMs: 1000, maxOutputBytes: 1000, maxResultChars: 50_000 });
    await assert.rejects(noWs.exec("true", 5), /does not exist/);
    ok("shell: missing working directory refused");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------ zim tools --
// The ZIM (offline Wikipedia) reader and tools, exercised against a small
// synthetic ZIM v6 archive built in a temp dir (one zstd whole-frame
// cluster, one raw cluster, redirects, a non-C namespace).
{
  // -- synthetic archive writer
  const wikiHtml = (inner: string): string =>
    "<!doctype html><html><head><title>t</title></head><body>" +
    '<div id="mw-content-text" class="mw-body-content"><div class="mw-parser-output">' +
    inner +
    '<div class="reflist"><ol class="references"><li>[1] a fake citation</li></ol></div>' +
    '<div class="navbox">nav junk</div>' +
    '<div class="zim-footer">This article is issued from Wikipedia.</div>' +
    "</div></div></body></html>";

  const clusterTable = (blobs: Buffer[], osz: number): Buffer => {
    const n = blobs.length + 1; // one more offset than blobs
    const table = Buffer.alloc(n * osz);
    let pos = n * osz;
    for (let i = 0; i < n; i++) {
      if (osz === 4) table.writeUInt32LE(pos, i * 4);
      else table.writeBigUInt64LE(BigInt(pos), i * 8);
      if (i < blobs.length) pos += blobs[i].length;
    }
    return table;
  };
  const zstdCluster = (blobs: Buffer[]): Buffer =>
    Buffer.concat([Buffer.from([0x05]), zstdCompressSync(Buffer.concat([clusterTable(blobs, 4), ...blobs]))]);
  const rawCluster = (blobs: Buffer[]): Buffer =>
    Buffer.concat([Buffer.from([0x01]), clusterTable(blobs, 4), ...blobs]);

  const contentDirent = (ns: string, pathName: string, title: string, cluster: number, blob: number): Buffer => {
    const fixed = Buffer.alloc(16);
    fixed.writeUInt16LE(0, 0); // mime 0 = text/html
    fixed[2] = 0;
    fixed[3] = ns.charCodeAt(0);
    fixed.writeUInt32LE(1, 4); // revision
    fixed.writeUInt32LE(cluster, 8);
    fixed.writeUInt32LE(blob, 12);
    return Buffer.concat([fixed, Buffer.from(pathName + "\0"), Buffer.from(title + "\0")]);
  };
  const redirectDirent = (ns: string, pathName: string, title: string, target: number): Buffer => {
    // A redirect dirent has a 12-byte fixed part (no cluster/blob fields).
    const fixed = Buffer.alloc(12);
    fixed.writeUInt16LE(0xffff, 0);
    fixed[2] = 0;
    fixed[3] = ns.charCodeAt(0);
    fixed.writeUInt32LE(1, 4);
    fixed.writeUInt32LE(target, 8);
    return Buffer.concat([fixed, Buffer.from(pathName + "\0"), Buffer.from(title + "\0")]);
  };

  // Generic archive writer: [header][mime list][clusters][dirents]
  // [pathPtr list][clusterPtr list][16 zero bytes]. Dirents must be
  // pre-sorted by namespace+path.
  const writeZimArchive = (
    file: string,
    clusters: Buffer[],
    dirents: Buffer[],
    mime: Buffer = Buffer.concat([Buffer.from("text/html\0"), Buffer.from("text/plain\0"), Buffer.from("\0")]),
  ): void => {
    const base = 80 + mime.length;
    const clusterPtr = Buffer.alloc(8 * clusters.length);
    let cpos = base;
    for (let i = 0; i < clusters.length; i++) {
      clusterPtr.writeBigUInt64LE(BigInt(cpos), i * 8);
      cpos += clusters[i].length;
    }
    const pathPtr = Buffer.alloc(8 * dirents.length);
    let off = cpos;
    for (let i = 0; i < dirents.length; i++) {
      pathPtr.writeBigUInt64LE(BigInt(off), i * 8);
      off += dirents[i].length;
    }
    const pathPtrPos = BigInt(off);
    const clusterPtrPos = pathPtrPos + BigInt(pathPtr.length);
    const header = Buffer.alloc(80);
    header.writeUInt32LE(0x044d495a, 0); // magic
    header.writeUInt16LE(6, 4);
    header.writeUInt16LE(1, 6);
    header.writeUInt32LE(dirents.length, 24);
    header.writeUInt32LE(clusters.length, 28);
    header.writeBigUInt64LE(pathPtrPos, 32);
    header.writeBigUInt64LE(0xffffffffffffffffn, 40); // titlePtrPos (unused)
    header.writeBigUInt64LE(clusterPtrPos, 48);
    header.writeBigUInt64LE(80n, 56);
    header.writeUInt32LE(0xffffffff, 64); // mainPage (unused)
    header.writeUInt32LE(0xffffffff, 68); // layoutPage (unused);
    header.writeBigUInt64LE(pathPtrPos + BigInt(pathPtr.length + clusterPtr.length), 72); // checksumPos
    fs.writeFileSync(
      file,
      Buffer.concat([header, mime, ...clusters, ...dirents, pathPtr, clusterPtr, Buffer.alloc(16)]),
    );
  };

  const writeSmallZim = (file: string): void => {
    const aardvark = wikiHtml(
      '<div role="note" class="hatnote">"Aardvark" redirects here. For other uses, see <a>other</a>.</div>' +
        "<h1>Aardvark</h1>" +
        "<p>The aardvark is a stocky, long-snouted African mammal.</p>" +
        '<p>It is related to the <a href="Hyrax">hyrax</a> and the <i>porcupine</i>.</p>' +
        '<span class="mw-editsection">[edit]</span><math alttext="a^{2}">img</math>' +
        "<h2>References</h2>", // empty section after stripping: heading must vanish
    );
    const einstein = wikiHtml(
      '<h1>Albert Einstein</h1><p>Albert Einstein was a German-born theoretical physicist.</p>' +
        "<ul><li>special relativity</li><li>general relativity</li></ul>",
    );
    const zebra = wikiHtml("<h1>Zebra</h1><p>A zebra is a striped equine.</p>");
    const mainPage = wikiHtml("<h1>Main Page</h1><p>Welcome to the main page.</p>");
    writeZimArchive(
      file,
      [
        zstdCluster([Buffer.from(aardvark), Buffer.from(einstein)]),
        rawCluster([Buffer.from(zebra), Buffer.from(mainPage)]),
      ],
      [
        contentDirent("C", "Aardvark", "Aardvark", 0, 0),
        contentDirent("C", "Albert_Einstein", "Albert Einstein", 0, 1),
        redirectDirent("C", "Banana", "Banana", 1),
        redirectDirent("C", "Loop_A", "Loop A", 4),
        redirectDirent("C", "Loop_B", "Loop B", 3),
        contentDirent("C", "Zebra", "Zebra", 1, 0),
        contentDirent("W", "MainPage", "Main Page", 1, 1),
      ],
    );
  };

  const zimDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "glove-zimtest-")));
  const zimFile = path.join(zimDir, "wiki.zim");
  const bigFile = path.join(zimDir, "big.zim");
  try {
    writeSmallZim(zimFile);
    // A 123-entry archive: > 64 entries forces the sequential byte-walk
    // scan path (the small archive only exercises the random-access path).
    {
      const n = 120;
      const blobs: Buffer[] = [];
      const dirents: Buffer[] = [];
      for (let i = 0; i < n; i++) {
        const name = `Article ${String(i).padStart(3, "0")}`;
        blobs.push(Buffer.from(wikiHtml(`<h1>${name}</h1><p>Synthetic body ${i}.</p>`)));
        dirents.push(contentDirent("C", `Article_${String(i).padStart(3, "0")}`, name, 0, i));
      }
      blobs.push(Buffer.from(wikiHtml("<h1>Whale</h1><p>A whale is a large marine mammal.</p>")));
      blobs.push(Buffer.from(wikiHtml("<h1>Xylophone</h1><p>A xylophone is a percussion instrument.</p>")));
      dirents.push(contentDirent("C", "Whale", "Whale", 0, n));
      dirents.push(contentDirent("C", "Xylophone", "Xylophone", 0, n + 1));
      dirents.push(contentDirent("C", "Yak", "Yak", 1, 0));
      writeZimArchive(
        bigFile,
        [zstdCluster(blobs), rawCluster([Buffer.from(wikiHtml("<h1>Yak</h1><p>A yak is a bovine.</p>"))])],
        dirents,
      );
    }
    const reader = await ZimReader.open(zimFile, { scanBudgetMs: 5000 });
    assert.equal(reader.entries, 7);

    // -- search
    let r = await reader.search("Aardvark", 5);
    assert.equal(r.results.length, 1);
    assert.equal(r.results[0].title, "Aardvark");
    assert.equal(r.results[0].match, "exact");
    assert.equal(r.partial, false);
    r = await reader.search("albert einstein", 5);
    assert.equal(r.results.length, 1);
    assert.equal(r.results[0].title, "Albert Einstein");
    assert.equal(r.results[0].match, "exact");
    r = await reader.search("albert", 5);
    assert.equal(r.results.length, 1);
    assert.equal(r.results[0].title, "Albert Einstein");
    assert.equal(r.results[0].match, "prefix");
    r = await reader.search("ebra", 5);
    assert.equal(r.results.length, 1);
    assert.equal(r.results[0].title, "Zebra");
    assert.equal(r.results[0].match, "substring");
    r = await reader.search("loop", 5);
    assert.equal(r.results.length, 2);
    assert.deepEqual(r.results.map((x) => x.title).sort(), ["Loop A", "Loop B"]);
    assert.ok(r.results.every((x) => x.redirect));
    r = await reader.search("Main Page", 5);
    assert.equal(r.results.length, 1);
    assert.equal(r.results[0].ns, "W");
    r = await reader.search("zebrafish", 5);
    assert.equal(r.results.length, 0);
    await assert.rejects(reader.search("   ", 5), /must not be empty/);
    ok("zim reader: search exact/case-insensitive/prefix/substring/multi/none");

    // -- read
    let art = await reader.read("Aardvark", 10_000);
    assert.equal(art.title, "Aardvark");
    assert.ok(art.text.includes("long-snouted African mammal"), art.text);
    assert.ok(art.text.includes("# Aardvark"), "heading marked");
    assert.ok(art.text.includes("[a^{2}]"), "math alttext kept");
    assert.ok(art.text.includes("It is related to the hyrax and the porcupine."), "inline content stays on one line");
    assert.ok(!art.text.includes("redirects here"), "hatnote dropped");
    assert.ok(!art.text.includes("issued from"), "zim footer dropped");
    assert.ok(!art.text.includes("# References"), "empty section heading dropped");
    assert.ok(!art.text.includes("fake citation"), "references dropped");
    assert.ok(!art.text.includes("nav junk"), "navbox dropped");
    assert.ok(!art.text.includes("[edit]"), "edit spans dropped");
    assert.equal(art.truncated, false);
    art = await reader.read("Albert Einstein", 10_000);
    assert.equal(art.title, "Albert Einstein");
    assert.ok(art.text.includes("theoretical physicist"));
    art = await reader.read("Albert_Einstein", 10_000);
    assert.equal(art.title, "Albert Einstein"); // wiki-style path works too
    art = await reader.read("Zebra", 10_000);
    assert.ok(art.text.includes("striped equine"), "raw cluster readable");
    art = await reader.read("Banana", 10_000);
    assert.equal(art.title, "Albert Einstein", "redirect followed");
    assert.ok(art.text.includes("theoretical physicist"));
    art = await reader.read("Zebra", 10);
    assert.equal(art.truncated, true);
    assert.equal(art.text.length, 10);
    await assert.rejects(reader.read("Loop A", 100), /redirect loop/);
    await assert.rejects(reader.read("Pigeon", 100), /no article/);
    await assert.rejects(reader.read("", 100), /must not be empty/);
    ok("zim reader: read zstd/raw clusters, redirects, truncation, errors");
    await reader.close();

    // -- big archive: exercises the sequential byte-walk scan path
    const bigReader = await ZimReader.open(bigFile, { scanBudgetMs: 5000 });
    assert.equal(bigReader.entries, 123);
    let br = await bigReader.search("Article_042", 5);
    assert.equal(br.results.length, 1);
    assert.equal(br.results[0].title, "Article 042");
    assert.equal(br.results[0].match, "exact");
    br = await bigReader.search("a", 5);
    assert.equal(br.results.length, 5, "capped to the limit");
    assert.ok(br.results.every((x) => x.title.startsWith("Article ")), JSON.stringify(br.results));
    br = await bigReader.search("xylo", 5);
    assert.equal(br.results.length, 1);
    assert.equal(br.results[0].title, "Xylophone");
    assert.equal(br.results[0].match, "prefix");
    // The prefix scan window must be bounded, not the whole directory
    // (the old code padded the keys with \x00/\xff, which always yielded
    // [0, pathPtrLen)): for a mid-archive prefix it starts after the first
    // entries and spans far less than the directory.
    const win = bigReader as unknown as { pathPtrLen: number; prefixWindow: (q: string) => Promise<[number, number]> };
    const [wa, wb] = await win.prefixWindow("Xylo");
    assert.ok(wa > 0, `window start ${wa} is not after the first entries`);
    assert.ok(wb - wa < win.pathPtrLen, `window [${wa}, ${wb}) spans the whole directory`);
    const bart = await bigReader.read("Xylophone", 10_000);
    assert.ok(bart.text.includes("percussion instrument"));
    const bakt = await bigReader.read("Yak", 10_000);
    assert.ok(bakt.text.includes("bovine"), "raw cluster");
    await bigReader.close();
    ok("zim reader: big archive exact/prefix/capped search and reads via sequential walk");

    // -- bad files
    const badFile = path.join(zimDir, "bad.zim");
    fs.writeFileSync(badFile, Buffer.from("definitely not a zim archive, just some bytes"));
    await assert.rejects(ZimReader.open(badFile, { scanBudgetMs: 1000 }), /not a ZIM file/);
    const truncFile = path.join(zimDir, "trunc.zim");
    fs.writeFileSync(truncFile, fs.readFileSync(zimFile).subarray(0, 100));
    await assert.rejects(ZimReader.open(truncFile, { scanBudgetMs: 1000 }), /ZIM/);
    await assert.rejects(ZimReader.open(path.join(zimDir, "missing.zim"), { scanBudgetMs: 1000 }), /cannot open/);
    ok("zim reader: bad magic, truncated file, missing file rejected");

    // A mime list whose entries straddle the 64 KB read chunks: the carried
    // bytes must not be double-counted into the file offset (which used to
    // skip the tail, silently truncating the list).
    {
      const longMime1 = "a".repeat(70000);
      const longMime2 = "b".repeat(70000);
      const bigMime = Buffer.concat([
        Buffer.from("text/html\0"),
        Buffer.from(longMime1 + "\0"),
        Buffer.from("aaa\0"),
        Buffer.from(longMime2 + "\0"),
        Buffer.from("\0"),
      ]);
      const mimeFile = path.join(zimDir, "bigmime.zim");
      writeZimArchive(
        mimeFile,
        [rawCluster([Buffer.from("<h1>Mime</h1>")])],
        [contentDirent("C", "Mime", "Mime", 0, 0)],
        bigMime,
      );
      const mimeReader = await ZimReader.open(mimeFile, { scanBudgetMs: 1000 });
      assert.deepEqual((mimeReader as unknown as { mimeList: string[] }).mimeList, [
        "text/html",
        longMime1,
        "aaa",
        longMime2,
      ]);
      await mimeReader.close();
      ok("zim reader: mime list straddling read chunks is parsed whole");
    }

    // -- tool layer
    const tools = new ZimTools({ file: zimFile, maxResults: 8, scanBudgetMs: 5000, maxTextChars: 10_000 });
    const registry = new ToolRegistry();
    registerZimTools(registry, tools);
    assert.equal(registry.size, 5);
    assert.ok(registry.has("wikipedia_search"));
    assert.ok(registry.has("wikipedia_read"));
    const results = await executeToolCalls(registry, [
      { id: "z1", name: "wikipedia_search", arguments: '{"query": "loop"}' },
      { id: "z2", name: "wikipedia_read", arguments: '{"title": "Banana"}' },
    ]);
    assert.equal(results.length, 2);
    assert.ok(results[0].content.includes('2 match(es) for "loop"'), results[0].content);
    assert.ok(results[0].content.includes("Loop A [redirect]") || results[0].content.includes("Loop A"));
    assert.ok(results[0].content.includes("wikipedia_read"), "suggests the read tool");
    assert.ok(results[1].content.startsWith("Wikipedia: Albert Einstein"), results[1].content);
    assert.ok(results[1].content.includes("theoretical physicist"));
    const browseResults = await executeToolCalls(registry, [
      { id: "zb1", name: "wikipedia_sections", arguments: '{"title":"Albert Einstein"}' },
      { id: "zb2", name: "wikipedia_section", arguments: '{"title":"Albert Einstein","section":"1","query":"RELATIVITY","max_chars":80}' },
      { id: "zb3", name: "wikipedia_read", arguments: '{"title":"Albert Einstein","offset":20,"max_chars":10}' },
      { id: "zb4", name: "wikipedia_read", arguments: '{"title":"Albert Einstein","mode":"invalid"}' },
    ]);
    assert.ok(browseResults[0].content.includes("1: # Albert Einstein"));
    assert.ok(!browseResults[0].content.includes("theoretical physicist"));
    assert.ok(browseResults[1].content.includes("match ") && browseResults[1].content.includes("relativity"));
    assert.ok(browseResults[2].content.includes("next offset 30"));
    assert.ok(browseResults[3].content.startsWith("Error:"));
    const explicitModes = await executeToolCalls(registry, [
      { id: "zi", name: "wikipedia_intro", arguments: '{"title":"Albert Einstein"}' },
      { id: "zs", name: "wikipedia_sections", arguments: '{"title":"Albert Einstein"}' },
      { id: "zt", name: "wikipedia_section", arguments: '{"title":"Albert Einstein","section":"1"}' },
    ]);
    assert.ok(explicitModes[0].content.includes("theoretical physicist"));
    assert.equal(explicitModes[1].content, browseResults[0].content);
    assert.ok(explicitModes[2].content.includes("theoretical physicist"));
    ok("zim tools: outline, section search, bounded pagination and validation");
    const broken = new ZimTools({ file: path.join(zimDir, "missing.zim"), maxResults: 8, scanBudgetMs: 5000, maxTextChars: 10_000 });
    await assert.rejects(broken.search("x", 5), /cannot open/);
    // The no-match hint only suggests web_search when the web family is
    // registered (it used to suggest it unconditionally).
    const miss = await tools.search("definitely absent", 5);
    assert.ok(miss.startsWith("No article in the local Wikipedia archive matches"), miss);
    assert.ok(!miss.includes("web_search"), "no hint at a tool that is not registered");
    const withWeb = new ZimTools({ file: zimFile, maxResults: 8, scanBudgetMs: 5000, maxTextChars: 10_000, webSearchAvailable: true });
    assert.ok((await withWeb.search("definitely absent", 5)).includes("web_search"));
    withWeb.abort();
    tools.abort();
    ok("zim tools: registry wiring, search/read results, broken file surfaces as error");
    ok("zim tools: the no-match hint only suggests web_search when it is registered");

    // -- config
    const { config: zc, errors: ze } = parseConfig({
      DISCORD_TOKEN: "t",
      DISCORD_GUILD_ID: "g",
      MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
      ZIMTOOLS_ENABLED: "true",
      ZIM_FILE: "/tmp/wiki.zim",
      ZIMTOOLS_SEARCH_MAX_RESULTS: "4",
      ZIMTOOLS_SCAN_BUDGET_S: "3",
    });
    assert.deepEqual(ze, []);
    assert.equal(zc.tools.zim.enabled, true);
    assert.equal(zc.tools.zim.file, "/tmp/wiki.zim");
    assert.equal(zc.tools.zim.searchMaxResults, 4);
    assert.equal(zc.tools.zim.scanBudgetMs, 3000);
    const { errors: zbad } = parseConfig({
      DISCORD_TOKEN: "t",
      DISCORD_GUILD_ID: "g",
      MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
      ZIMTOOLS_ENABLED: "true",
    });
    assert.ok(zbad.some((e) => e.includes("ZIM_FILE")), `got: ${zbad.join("; ")}`);
    ok("config: zim tools env parsing and ZIM_FILE requirement");

    // -- activity icon
    const line = formatToolCall({ id: "z3", name: "wikipedia_read", arguments: '{"title": "Zebra"}' });
    assert.ok(line.startsWith("📚"), line);
    ok("activity: wikipedia tools get the book icon");
  } finally {
    fs.rmSync(zimDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------- vault tools --
// The vault (offline Wikipedia notes) tools, exercised against a synthetic
// vault built in a temp dir: an index.tsv with a title collision (the
// deduplicated "(2)" file name), notes with frontmatter and wikilinks, a
// long note (truncation), and a body-searchable note.
{
  const vaultDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "glove-vaulttest-")));
  try {
    const note = (name: string, title: string, body: string): void => {
      fs.writeFileSync(
        path.join(vaultDir, `${name}.md`),
        `---\ntitle: "${title}"\npath: "${title.replace(/ /g, "_")}"\nsource: "Wikipedia (en, 2026-06, nopic)"\n---\n\n${body}\n`,
      );
    };
    note("Albert Einstein", "Albert Einstein", "German physicist. See [[Nobel Prize]] and [[Relativity]].\n\n## Life\nBorn in Ulm.\n");
    note("Aardvark", "Aardvark", "A large pig-like animal. It eats termites and ants.\n");
    // One title, two file names (the build deduplicates FILE names, not
    // titles), and the title is not itself a file name — the ambiguity
    // path (a direct file name, e.g. "A-B", still reads straight).
    note("A-B", "A B", "First of two colliding notes. Links to [[Albert Einstein]] and [[Nobel Prize]].\n");
    note("A-B (2)", "A B", "Second of two colliding notes (deduplicated file name).\n");
    note("Long Note", "Long Note", "para one. ".repeat(4000));
    note("Quantum Zzz", "Quantum Zzz", "The word zeppelinite appears here for the body scan.\n");
    // A title whose lowercase is length-changing (U+0130 -> "i" + combining
    // dot): the prefilter copy must stay 1:1 aligned with the lines.
    note("İzmir", "İzmir", "A city on the Aegean.\n");
    fs.writeFileSync(
      path.join(vaultDir, "index.tsv"),
      [
        "Albert Einstein\tAlbert Einstein",
        "Aardvark\tAardvark",
        "A B\tA-B",
        "A B\tA-B (2)",
        "Long Note\tLong Note",
        "Quantum Zzz\tQuantum Zzz",
        "İzmir\tİzmir",
      ].join("\n") + "\n",
    );

    // Deterministic fake body scan (test-only escape hatch): only
    // "zeppelinite" hits one note's body; "partial" is flagged time-limited.
    const fakeBody = async (query: string): Promise<BodyScanOutcome> => {
      if (query.toLowerCase() === "zeppelinite") return { files: ["Quantum Zzz"], partial: false, engine: "js" };
      if (query.toLowerCase() === "partial") return { files: ["Aardvark"], partial: true, engine: "js" };
      return { files: [], partial: false, engine: "js" };
    };
    const tools = new VaultTools({ dir: vaultDir, maxResults: 8, scanBudgetMs: 5000, maxTextChars: 2000, bodyScan: fakeBody });

    const article = "Lead text\n## History\n" + "x".repeat(2500) + "\n### Discovery\nRare discovery here.\n## Present\nCurrent text\n```md\n## Fake heading\n```\n";
    await fs.promises.writeFile(path.join(vaultDir, "Browse.md"), article);
    const browseRegistry = new ToolRegistry();
    registerVaultTools(browseRegistry, tools);
    const browseResults = await executeToolCalls(browseRegistry, [
      { id: "vb1", name: "vault_sections", arguments: '{"note":"Browse"}' },
      { id: "vb2", name: "vault_section", arguments: '{"note":"Browse","section":"Discovery","max_chars":100}' },
      { id: "vb3", name: "vault_read", arguments: '{"note":"Browse","query":"RARE"}' },
    ]);
    assert.ok(browseResults[0].content.includes("2: ### Discovery"));
    assert.ok(!browseResults[0].content.includes("Fake heading"));
    assert.ok(browseResults[1].content.includes("Rare discovery here."));
    assert.ok(!browseResults[1].content.includes("Current text"));
    assert.ok(browseResults[2].content.includes("Rare discovery here."));
    const outline = browseWiki(article, { mode: "outline" }, 2000);
    assert.ok(outline.includes("3: ## Present"));
    assert.ok(browseWiki(article, { section: "lead" }, 100).includes("Lead text"));
    assert.ok(browseWiki(article, { section: "1", offset: 2500 }, 100).includes("Rare discovery"));
    assert.ok(browseWiki(article, { query: "absent" }, 100).includes("No matches"));
    assert.ok(browseWiki(article, { offset: article.length }, 100).includes("end of text"));
    assert.throws(() => browseWiki("## Same\na\n## Same\nb", { section: "Same" }, 100), /ambiguous/);
    assert.throws(() => browseWiki(article, { section: "missing" }, 100), /section not found/);
    assert.equal(browseWiki(article, { mode: "sections" }, 2000), outline);
    const parentOnly = articleText("<article><h2>Parent</h2><h3>Child</h3><p>Child content</p><h2>Empty</h2><h3>Also empty</h3></article>");
    assert.ok(parentOnly.includes("## Parent") && parentOnly.includes("### Child"));
    assert.ok(!parentOnly.includes("Empty") && !parentOnly.includes("Also empty"));
    assert.ok(browseWiki(parentOnly, { section: "Parent" }, 1000).includes("Child content"));
    const numericHeading = browseWiki("## First\nfirst content\n## 1\nsecond content", { mode: "section", section: "1" }, 1000);
    assert.ok(numericHeading.includes("first content") && !numericHeading.includes("second content"));
    const titled = "# Example\n" + "intro ".repeat(250) + "\n## History\nHistorical text\n### Detail\nNested text\n## Today\nCurrent text";
    const intro = browseWiki(titled, { mode: "intro", maxChars: 2000 }, 2000);
    assert.ok(intro.includes("intro ".repeat(200)), "intro is not a fixed 1000-character abstract");
    assert.ok(!intro.includes("Historical text"));
    assert.equal(intro, browseWiki(titled, { section: "lead", maxChars: 2000 }, 2000));
    const sectionText = browseWiki(titled, { mode: "section", section: "History" }, 2000);
    assert.ok(sectionText.includes("Historical text") && sectionText.includes("Nested text"));
    assert.ok(!sectionText.includes("Current text"));
    assert.throws(() => browseWiki(titled, { mode: "section" }, 100), /requires a section/);
    assert.throws(() => browseWiki(titled, { mode: "intro", section: "History" }, 100), /cannot select/);
    const explicitModes = await executeToolCalls(browseRegistry, [
      { id: "intro", name: "vault_intro", arguments: '{"note":"Browse"}' },
      { id: "sections", name: "vault_sections", arguments: '{"note":"Browse"}' },
      { id: "section", name: "vault_section", arguments: '{"note":"Browse","section":"Discovery"}' },
      { id: "missing", name: "vault_section", arguments: '{"note":"Browse"}' },
    ]);
    assert.ok(explicitModes[0].content.includes("Lead text") && !explicitModes[0].content.includes("Rare discovery"));
    assert.ok(explicitModes[1].content.includes("2: ### Discovery"));
    assert.ok(explicitModes[2].content.includes("Rare discovery"));
    assert.ok(explicitModes[3].content.startsWith("Error:"));
    ok("vault browsing: sections beyond output cap, excerpts, fenced headings, lead and pagination");

    // -- title search: exact (case- and space/underscore-insensitive), prefix, substring
    const ein = await tools.search("EINSTEIN", 5);
    assert.ok(ein.includes("Offline Wikipedia vault (7 notes)"), ein);
    assert.ok(ein.includes("1. Albert Einstein"), ein);
    assert.ok(!ein.includes("Bodies"), "a title-only match lists no bodies");
    const ab = await tools.search("A_B", 5);
    assert.ok(ab.includes("1. A B [file: A-B]"), ab);
    assert.ok(ab.includes("2. A B [file: A-B (2)]"), ab);
    assert.ok((await tools.search("Aardv", 5)).includes("1. Aardvark"), "prefix match");
    assert.ok((await tools.search("zzz", 5)).includes("1. Quantum Zzz"), "substring match");
    // length-changing lowercase (U+0130): ascii and dotted queries both hit,
    // and the extracted line stays line-aligned (exactly one title line)
    const izAscii = await tools.search("izmir", 5);
    assert.ok(izAscii.includes("1. İzmir"), izAscii);
    assert.equal(izAscii.split("\n").length, 4, "header + Titles: + one hit + footer");
    assert.ok((await tools.search("İzmir", 5)).includes("1. İzmir"), "dotted query");
    ok("vault: title search exact/prefix/substring, case- and space-insensitive");

    // -- body search (fake), the partial flag, the no-match hint
    const bodyHit = await tools.search("zeppelinite", 5);
    assert.ok(bodyHit.includes("Bodies (notes containing the query):"), bodyHit);
    assert.ok(bodyHit.includes("- Quantum Zzz"), bodyHit);
    assert.ok(!bodyHit.includes("Titles:"), "a body-only match lists no titles");
    const partial = await tools.search("partial", 5);
    assert.ok(partial.includes("(scan was time-limited; refine the query for more)"), partial);
    const miss = await tools.search("definitely absent", 5);
    assert.ok(miss.startsWith("No note in the offline Wikipedia vault"), miss);
    assert.ok(!miss.includes("web_search"), "no hint at a tool that is not registered");
    const withWeb = new VaultTools({
      dir: vaultDir,
      maxResults: 8,
      scanBudgetMs: 5000,
      maxTextChars: 2000,
      bodyScan: fakeBody,
      webSearchAvailable: true,
    });
    assert.ok((await withWeb.search("definitely absent", 5)).includes("web_search"));
    withWeb.abort();
    ok("vault: body search hits, partial flag, no-match hint only when web_search is registered");

    // -- read: by title, by file stem, ambiguity, missing, traversal
    const einRead = await tools.read("Albert Einstein");
    assert.ok(einRead.startsWith("Wikipedia vault: Albert Einstein (Albert Einstein.md"), einRead);
    assert.ok(einRead.includes("German physicist"), einRead);
    assert.ok(!einRead.includes('title: "Albert Einstein"'), "the frontmatter is dropped");
    const einUnder = await tools.read("ALBERT_EINSTEIN");
    assert.ok(einUnder.includes("German physicist"), "spaces and underscores are interchangeable");
    const dedup = await tools.read("A-B (2)");
    assert.ok(dedup.includes("Second of two colliding notes"), "the deduplicated file name reads directly");
    const first = await tools.read("A-B");
    assert.ok(first.includes("First of two colliding notes"), "a file name reads straight");
    await assert.rejects(tools.read("A B"), /ambiguous note "A B"/, "one title, two file names, no direct file");
    await assert.rejects(tools.read("Nope"), /no note matching "Nope"/);
    await assert.rejects(tools.read("../etc/passwd"), /flat/, "path traversal refused");
    await assert.rejects(tools.read("a/b"), /flat/, "no path separators");
    ok("vault: read by title or file, ambiguity and traversal errors");

    // -- truncation and abstract mode
    const longRead = await tools.read("Long Note");
    assert.ok(longRead.includes("[truncated]"), longRead);
    const abs = await tools.read("Long Note", "abstract");
    assert.ok(abs.includes("— abstract"), abs);
    assert.ok(abs.includes("path: Long_Note"), "the frontmatter is rendered in abstract mode");
    assert.ok(abs.includes("[abstract cut — use mode"), abs);
    assert.ok(abs.length < 1500, `the abstract stays small (${abs.length} chars)`);
    ok("vault: full read truncates, abstract mode is frontmatter + note start");

    // -- links
    const links = await tools.links("Albert Einstein");
    assert.ok(links.includes("2 wikilink(s)"), links);
    assert.ok(links.includes("1. Nobel Prize") && links.includes("2. Relativity"), links);
    assert.ok(links.endsWith("Follow one with vault_read."), links);
    assert.ok((await tools.links("Aardvark")).includes("no [[wikilinks]]"), "no links reported");
    ok("vault: wikilinks listed in order, none reported when absent");

    // -- registry + executor wiring (errors surface as tool results)
    const registry = new ToolRegistry();
    registerVaultTools(registry, tools);
    assert.equal(registry.size, 6);
    const res = await executeToolCalls(registry, [
      { id: "v1", name: "vault_search", arguments: JSON.stringify({ query: "zeppelinite", max_results: 3 }) },
      { id: "v2", name: "vault_read", arguments: JSON.stringify({ note: "A B", mode: "weird" }) },
      { id: "v3", name: "vault_links", arguments: JSON.stringify({ note: "Aardvark" }) },
    ]);
    assert.ok(res[0].content.includes("- Quantum Zzz"), res[0].content);
    assert.ok(res[1].content.startsWith("Error:") && res[1].content.includes('unsupported argument "mode"'), res[1].content);
    assert.ok(res[2].content.includes("no [[wikilinks]]"), res[2].content);
    const broken = new VaultTools({ dir: "/nonexistent/vault-dir", maxResults: 8, scanBudgetMs: 5000, maxTextChars: 2000 });
    const brokenReg = new ToolRegistry().register(VAULT_SEARCH_SPEC, (args) => broken.search(argString(args, "query"), 5));
    const bres = await executeToolCalls(brokenReg, [{ id: "v4", name: "vault_search", arguments: '{"query":"x"}' }]);
    assert.ok(bres[0].content.startsWith("Error:") && bres[0].content.includes("not found"), bres[0].content);
    ok("vault tools: registry wiring, bad args and a broken dir surface as error results");
    tools.abort();

    // -- body scan engines: the js scan directly, rg via a fake ripgrep,
    // missing rg falling back, and the deadline killing the rg child
    assert.deepEqual(await jsScan(vaultDir, "zeppelinite", 5000, 5), { files: ["Quantum Zzz"], partial: false, engine: "js" });
    assert.deepEqual(await jsScan(vaultDir, "absent word", 5000, 5), { files: [], partial: false, engine: "js" });
    const rgScript = path.join(vaultDir, "fake-rg.sh");
    fs.writeFileSync(
      rgScript,
      "#!/bin/sh\nq=\"$8\"; dir=\"$9\"\nfind \"$dir\" -name '*.md' -type f | while IFS= read -r f; do\n  grep -q -i -F -- \"$q\" \"$f\" 2>/dev/null && printf '%s\\0' \"$f\"\ndone\nexit 0\n",
    );
    fs.chmodSync(rgScript, 0o755);
    assert.deepEqual(await scanBody(vaultDir, "zeppelinite", 5000, 5, { rgPath: rgScript }), {
      files: ["Quantum Zzz"],
      partial: false,
      engine: "rg",
    });
    await fs.promises.writeFile(path.join(vaultDir, "Dash.md"), "--literal-option");
    assert.deepEqual((await scanBody(vaultDir, "--literal-option", 5000, 5, { rgPath: rgScript })).files, ["Dash"]);
    const fallback = await scanBody(vaultDir, "zeppelinite", 5000, 5, { rgPath: "/nonexistent/rg" });
    assert.equal(fallback.engine, "js", "a missing ripgrep falls back to the js scan");
    assert.deepEqual(fallback.files, ["Quantum Zzz"]);
    const slowRg = path.join(vaultDir, "fake-rg-slow.sh");
    fs.writeFileSync(slowRg, "#!/bin/sh\nsleep 2\nexit 0\n");
    fs.chmodSync(slowRg, 0o755);
    const slow = await scanBody(vaultDir, "zeppelinite", 200, 5, { rgPath: slowRg });
    assert.equal(slow.engine, "rg");
    assert.ok(slow.partial, "the deadline kills the ripgrep child and flags partial");
    ok("body scan: js engine, rg engine, missing-rg fallback, deadline -> partial");

    // -- config
    const { config: vc, errors: ve } = parseConfig({
      DISCORD_TOKEN: "t",
      DISCORD_GUILD_ID: "g",
      MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
      VAULTTOOLS_ENABLED: "true",
      VAULT_DIR: "/tmp/vault",
      VAULTTOOLS_SEARCH_MAX_RESULTS: "4",
      VAULTTOOLS_SCAN_BUDGET_S: "3",
      VAULTTOOLS_RG_PATH: "/usr/bin/rg",
    });
    assert.deepEqual(ve, []);
    assert.equal(vc.tools.vault.enabled, true);
    assert.equal(vc.tools.vault.dir, "/tmp/vault");
    assert.equal(vc.tools.vault.searchMaxResults, 4);
    assert.equal(vc.tools.vault.scanBudgetMs, 3000);
    assert.equal(vc.tools.vault.rgPath, "/usr/bin/rg");
    const { config: vdefault } = parseConfig({
      DISCORD_TOKEN: "t",
      DISCORD_GUILD_ID: "g",
      MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    });
    assert.equal(vdefault.tools.vault.rgPath, "rg", "rgPath defaults to rg on PATH");
    const { errors: vbad } = parseConfig({
      DISCORD_TOKEN: "t",
      DISCORD_GUILD_ID: "g",
      MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
      VAULTTOOLS_ENABLED: "true",
    });
    assert.ok(vbad.some((e) => e.includes("VAULT_DIR")), `got: ${vbad.join("; ")}`);
    ok("config: vault tools env parsing and the VAULT_DIR requirement");

    // -- activity icon
    const vline = formatToolCall({ id: "v9", name: "vault_read", arguments: '{"note": "Zebra"}' });
    assert.ok(vline.startsWith("🗃"), vline);
    ok("activity: vault tools get the cabinet icon");
  } finally {
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------- Gemma 4 wire compatibility --
{
  const env = { DISCORD_TOKEN: "test", MODEL_API_URL: "http://localhost:8080/v1/chat/completions" };
  const defaults = parseConfig(env);
  assert.deepEqual(defaults.errors, []);
  assert.equal(defaults.config.model.compatibility, "auto");
  assert.equal(defaults.config.model.temperature, undefined);
  assert.equal(defaults.config.model.chatTemplateKwargs, undefined);
  const configured = parseConfig({ ...env, MODEL_COMPATIBILITY: "gemma4", MODEL_TEMPERATURE: "1", MODEL_TOP_P: "0.95", MODEL_TOP_K: "64",
    MODEL_CHAT_TEMPLATE_KWARGS: '{"enable_thinking":true,"preserve_thinking":true}' });
  assert.deepEqual(configured.errors, []);
  assert.equal(configured.config.model.topK, 64);
  assert.deepEqual(configured.config.model.chatTemplateKwargs, { enable_thinking: true, preserve_thinking: true });
  assert.equal(parseConfig({ ...env, MODEL_TOP_K: "endpoint" }).config.model.topK, null);
  for (const [key, value] of [["MODEL_COMPATIBILITY", "gemma3"], ["MODEL_TEMPERATURE", "NaN"], ["MODEL_TEMPERATURE", "-1"],
    ["MODEL_TOP_P", "1.1"], ["MODEL_TOP_K", "1.5"], ["MODEL_CHAT_TEMPLATE_KWARGS", "null"],
    ["MODEL_CHAT_TEMPLATE_KWARGS", "[]"], ["MODEL_CHAT_TEMPLATE_KWARGS", "broken"],
    ["MODEL_CHAT_TEMPLATE_KWARGS", '{"enable_thinking":"false"}']]) {
    assert.ok(parseConfig({ ...env, [key]: value }).errors.some(error => error.includes(key)), `${key} rejects ${value}`);
  }
  for (const model of ["google/gemma-4-31B-it-qat-q4_0-gguf", "gemma4:31b", "Gemma_4_31B", "unsloth/gemma-4-31B-it-QAT.gguf"]) assert.ok(usesGemma4(model));
  for (const model of ["local", "gemma-3-27b", "gemma-40", "other-gemma-42"]) assert.ok(!usesGemma4(model));
  assert.ok(usesGemma4("local", "gemma4"));
  assert.ok(!usesGemma4("gemma-4-31b", "generic"));
  ok("Gemma config: profiles, model IDs, sampling overrides and typed template controls");

  for (const [open, close] of [["<|channel>thought\n", "<channel|>"], ["<think>", "</think>"], ["<analysis>", "</analysis>"]]) {
    const raw = `${open}Think 🌍 carefully.${close}Answer 🌍.`;
    for (let split = 0; split <= raw.length; split++) {
      let answer = "";
      let thought = "";
      const splitter = new ThoughtSplitter(text => { answer += text; }, text => { thought += text; });
      splitter.push(raw.slice(0, split));
      splitter.push(raw.slice(split));
      splitter.finish();
      assert.equal(answer, "Answer 🌍.", `answer at split ${split}`);
      assert.equal(thought.trim(), "Think 🌍 carefully.", `thought at split ${split}`);
    }
  }
  for (const [raw, expectedAnswer, expectedThought] of [
    ["<|channel>thought\n<channel|>Answer", "Answer", ""],
    ["<|channel>thought\nUnfinished thought", "", "Unfinished thought"],
    ["<think>First</think><|channel>thought\nSecond<channel|>Answer", "Answer", "First\nSecond"],
    ["A code sample: <|channel>thought\nexample<channel|>", "A code sample: <|channel>thought\nexample<channel|>", ""],
    ["  <ordinary> text", "  <ordinary> text", ""],
    ["<", "<", ""],
  ]) {
    let answer = "";
    let thought = "";
    const splitter = new ThoughtSplitter(text => { answer += text; }, text => { thought += text; });
    for (const character of raw) splitter.push(character);
    splitter.finish();
    assert.equal(answer, expectedAnswer);
    assert.equal(thought.trim(), expectedThought);
  }
  ok("Gemma thoughts: every marker split, Unicode, empty/unfinished blocks and literal answer examples");

  const messages: ChatMessage[] = [
    { role: "system", content: "Master prompt" },
    { role: "user", content: "Old question" },
    { role: "assistant", content: "<|channel>thought\nold inline<channel|>Old answer", reasoningContent: "old separate" },
    { role: "user", content: [{ type: "text", text: "new question" }, { type: "image_url", image_url: { url: "data:image/png;base64,eA==" } }, { type: "text", text: "caption" }] },
    { role: "assistant", content: "<think>active inline</think>", reasoningContent: "active separate", toolCalls: [{ id: "active", name: "echo", arguments: "{}" }] },
    { role: "tool", toolCallId: "active", name: "echo", content: "<think>literal tool data</think>" },
  ];
  const original = JSON.stringify(messages);
  const prepared = gemmaMessages(messages, 4);
  assert.equal(prepared[2].content, "Old answer");
  assert.equal(prepared[2].reasoningContent, undefined);
  assert.equal(prepared[4].content, "");
  assert.equal(prepared[4].reasoningContent, "active separateactive inline");
  assert.deepEqual(prepared[4].toolCalls, messages[4].toolCalls);
  assert.equal(prepared[5].content, messages[5].content, "tool data is never interpreted as model thinking");
  assert.deepEqual((prepared[3].content as ContentPart[]).map(part => part.type), ["image_url", "text", "text"]);
  assert.equal(gemmaMessages(messages)[4].reasoningContent, undefined, "completed history strips all reasoning by default");
  assert.equal(JSON.stringify(messages), original, "wire preparation does not mutate persisted history or attachments");
  ok("Gemma history: old thoughts omitted, active tool thoughts preserved, image order stable and stored data untouched");
}

// ------------------------------------------------------------------- llm --
{
  const seenRequests: Array<{ auth: string | undefined; ct: string | undefined; body: unknown; url: string }> = [];

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      seenRequests.push({ auth: req.headers.authorization, ct: req.headers["content-type"], body: JSON.parse(body), url });
      if (url.includes("reconnect-chime")) {
        if (seenRequests.filter(request => request.url === url).length === 1) {
          req.socket.destroy();
          return;
        }
        const toolCalls = [{ id: "reconnected", type: "function", function: { name: "chime", arguments: '{"respond":false,"reason":"quiet"}' } }];
        if (JSON.parse(body).stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls.map(call => ({ ...call, index: 0 })) } }] })}\n\ndata: [DONE]\n\n`);
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "", tool_calls: toolCalls } }] }));
        }
        return;
      }
      if (url.includes("disconnect")) {
        req.socket.destroy();
        return;
      }
      if (url.includes("gemma")) {
        const request = JSON.parse(body);
        const toolCalls = url.includes("tools") ? [{ id: "gemma-call", type: "function", function: { name: "echo", arguments: { value: "🌍" } } }] : [];
        const content = "<|channel>thought\nInline thinking 🌍.<channel|>" + (toolCalls.length ? "" : "Visible answer 🌍.");
        if (!request.stream) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content, reasoning_content: "Separate thinking. ", tool_calls: toolCalls } }],
            usage: { prompt_tokens: 123, completion_tokens: 45 } }));
        } else {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "Separate thinking. " } }] })}\n\n`);
          for (const character of content) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: character } }] })}\n\n`);
          if (toolCalls.length) res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls.map((call, index) => ({ ...call, index })) } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 123, completion_tokens: 45 } })}\n\n`);
          res.end("data: [DONE]\n\n");
        }
        return;
      }
      if (url.includes("chime-recovery")) {
        const request = JSON.parse(body);
        if (request.tools) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "tool_choice required is unsupported" } }));
        } else {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "NO — this is chatter" } }] })}\n\n`);
          res.end("data: [DONE]\n\n");
        }
        return;
      }
      if (url.includes("slow")) {
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "late" } }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }, 300);
        return;
      }
      if (url.includes("tokenhold")) {
        // Keep the stream open after reply text until the activity signal aborts it.
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "start" } }] })}\n\n`);
        return;
      }
      if (url.includes("reasonhold")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "thinking" } }] })}\n\n`);
        return;
      }
      if (url.includes("toolhold")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "partial", function: { name: "write", arguments: "{" } }] } }] })}\n\n`);
        return;
      }
      if (url.includes("hold")) {
        // Pure prefill hold: no token is ever sent — the request sits in
        // prompt processing (interruptable) until the client aborts it.
        // Deliberately no data, no [DONE] and no end(): the stream stays
        // open until aborted.
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        return;
      }
      if (url.includes("slowjson")) {
        // Non-stream with a delayed body: the single response has only
        // happened once it arrives, which the client cannot observe in
        // advance — the call stays interruptable throughout.
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "slow non-stream" } }] }));
        }, 300);
        return;
      }
      if (url.includes("err500")) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "boom" } }));
        return;
      }
      if (url.includes("errbody")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "model exploded" } }));
        return;
      }
      if (url.includes("nonstream")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "non-stream reply" } }] }));
        return;
      }
      if (url.includes("toolstream")) {
        // Two tool calls streamed as fragments: first chunk carries ids +
        // names + argument heads, the second chunk carries argument tails
        // (and NO id/name — the reassembly must not drop those).
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Let me search." } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_1", function: { name: "web_search", arguments: '{"qu' } },
                    { index: 1, id: "call_2", function: { name: "web_fetch", arguments: '{"url' } },
                  ],
                },
              },
            ],
          })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: 'ery": "cats"}' } },
                    { index: 1, function: { arguments: '": "http://example.com"}' } },
                  ],
                },
              },
            ],
          })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (url.includes("reasoning")) {
        // Some endpoints stream the model's thinking under `reasoning`,
        // others under `reasoning_content`; both must reach onReasoning.
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: "Let me " } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "think." } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "42" } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (url.includes("reasonjson")) {
        // Non-stream: the whole thinking arrives as one field on the message.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "the answer", reasoning_content: "the thinking" } }] }));
        return;
      }
      if (url.includes("usagejson")) {
        // Non-stream: an OpenAI-style usage block.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ choices: [{ message: { content: "done" } }], usage: { prompt_tokens: 123, completion_tokens: 45, total_tokens: 168, prompt_tokens_details: { cached_tokens: 100 } } }),
        );
        return;
      }
      if (url.includes("usagelegacy")) {
        // Non-stream: llama.cpp's legacy top-level counters (no usage block).
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "done" } }], prompt_tokens: 77, completion_tokens: 8 }));
        return;
      }
      if (url.includes("usagetime")) {
        // Stream: llama.cpp's final chunk carries timings (the prompt-cache
        // split: cache_n + prompt_n = the full prompt; predicted_n = the
        // completion) — no usage block.
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], timings: { cache_n: 55, prompt_n: 4, predicted_n: 18 } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (url.includes("usagechunk")) {
        // Stream: the final chunk's usage block wins over its timings.
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 9, completion_tokens: 3 }, timings: { cache_n: 1, prompt_n: 1, predicted_n: 999 } })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (url.includes("finishlength")) {
        // Stream: the generation is cut off mid-reasoning — no answer text,
        // no tool calls, and the final chunk reports finish_reason "length"
        // with the tokens the request consumed.
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "Let me finalize it." } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 125423, completion_tokens: 2577 } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (url.includes("finishjson")) {
        // Non-stream: a complete answer carrying its stop reason.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "the answer" }, finish_reason: "stop" }] }));
        return;
      }
      if (url.includes("tooljson")) {
        // Non-stream: whole tool_calls, arguments as a JSON object (not a string).
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  tool_calls: [{ id: "call_3", type: "function", function: { name: "web_fetch", arguments: { url: "http://example.com" } } }],
                },
              },
            ],
          }),
        );
        return;
      }
      // default: SSE stream with noise lines mixed in
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": keep-alive\n\n");
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`);
      res.write("data: {not json\n\n");
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "lo " } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "world" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  const deltas: string[] = [];
  const streamClient = new LlmClient({
    apiUrl: `${base}/v1/stream`,
    apiKey: "none",
    model: "local",
    stream: true,
    timeoutMs: 5000,
  });
  const full = await streamClient.chat([{ role: "user", content: "hi" }], { onDelta: (d) => deltas.push(d) });
  assert.equal(full.content, "Hello world");
  assert.deepEqual(full.toolCalls, []);
  assert.deepEqual(deltas, ["Hel", "lo ", "world"]);

  // streamed reasoning/thinking: both field names reach onReasoning, never
  // onDelta, and the result's content is untouched
  const rDeltas: string[] = [];
  const rContent: string[] = [];
  const rRes = await new LlmClient({
    apiUrl: `${base}/v1/reasoning`,
    apiKey: "none",
    model: "local",
    stream: true,
    timeoutMs: 5000,
  }).chat(
    [{ role: "user", content: "?" }],
    {
      onDelta: (d) => rContent.push(d),
      onReasoning: (d) => rDeltas.push(d),
    },
  );
  assert.equal(rRes.content, "42");
  assert.deepEqual(rRes.toolCalls, []);
  assert.deepEqual(rContent, ["42"], "content deltas untouched");
  assert.deepEqual(rDeltas, ["Let me ", "think."], "reasoning and reasoning_content both picked up");
  assert.equal(rRes.reasoning, "Let me think.", "the accumulated reasoning is on the result");
  ok("llm: streamed reasoning reaches onReasoning and the result");

  // non-stream: the reasoning blob is handed over whole
  const rDeltasNs: string[] = [];
  const rNs = await new LlmClient({
    apiUrl: `${base}/v1/reasonjson`,
    apiKey: "none",
    model: "m",
    stream: false,
    timeoutMs: 5000,
  }).chat([{ role: "user", content: "?" }], { onReasoning: (d) => rDeltasNs.push(d) });
  assert.equal(rNs.content, "the answer");
  assert.deepEqual(rDeltasNs, ["the thinking"], "non-stream reasoning handed over whole");
  assert.equal(rNs.reasoning, "the thinking", "the reasoning is on the result");
  ok("llm: non-stream reasoning handed to onReasoning and the result");

  const r0 = seenRequests[0];
  assert.equal(r0.auth, "Bearer none");
  assert.equal(r0.ct, "application/json");
  assert.deepEqual(r0.body, {
    model: "local",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
  });
  ok("llm: streaming SSE (malformed/comment lines tolerated, contract correct)");

  for (const stream of [true, false]) {
    for (const withTools of [false, true]) {
      let answer = "";
      let thought = "";
      let bytes = "";
      const model = new LlmClient({ apiUrl: `${base}/gemma${withTools ? "-tools" : ""}`, apiKey: "none", model: "google/gemma-4-31B-it-qat",
        stream, timeoutMs: 5000, chatTemplateKwargs: { enable_thinking: true } });
      const input: ChatMessage[] = [
        { role: "user", content: "old" }, { role: "assistant", content: "previous answer", reasoningContent: "old thoughts" },
        { role: "user", content: "new" }, { role: "assistant", content: "", reasoningContent: "active thoughts", toolCalls: [{ id: "current", name: "echo", arguments: "{}" }] },
        { role: "tool", toolCallId: "current", name: "echo", content: "result" },
      ];
      const result = await model.chat(input, { onDelta: text => { answer += text; }, onReasoning: text => { thought += text; },
        onResponseBytes: value => { bytes += Buffer.from(value).toString("utf8"); } }, withTools ? [{ name: "echo", description: "echo", parameters: { type: "object" } }] : undefined,
      undefined, { reasoningFromIndex: 3 });
      assert.equal(result.content, withTools ? "" : "Visible answer 🌍.");
      assert.equal(result.reasoning, "Separate thinking. \nInline thinking 🌍.");
      assert.equal(thought, result.reasoning);
      if (stream) assert.equal(answer, result.content, "live callbacks never expose thinking as reply text");
      const rawContent = stream ? bytes.split("\n").filter(line => line.startsWith("data: {")).map(line =>
        (JSON.parse(line.slice(6)).choices?.[0]?.delta?.content as string | undefined) ?? "").join("")
        : JSON.parse(bytes).choices[0].message.content;
      assert.ok(rawContent.includes("<|channel>thought"), "raw archive bytes keep the original marked response");
      assert.deepEqual(result.usage, { input: 123, output: 45 });
      if (withTools) assert.deepEqual(result.toolCalls, [{ id: "gemma-call", name: "echo", arguments: '{"value":"🌍"}' }]);
      const request = seenRequests.at(-1)!.body as Record<string, unknown>;
      assert.equal(request.temperature, 1);
      assert.equal(request.top_p, 0.95);
      assert.equal(request.top_k, 64);
      assert.deepEqual(request.chat_template_kwargs, { enable_thinking: true });
      const wire = request.messages as Array<Record<string, unknown>>;
      assert.equal(wire[1].reasoning_content, undefined);
      assert.equal(wire[3].reasoning_content, "active thoughts");
      assert.equal(input[1].reasoningContent, "old thoughts", "stored input remains complete");
    }
  }
  const gemmaAbort = new AbortController();
  let cancelledAnswer = "";
  let cancelledThinking = "";
  await assert.rejects(new LlmClient({ apiUrl: `${base}/gemma`, apiKey: "none", model: "gemma-4-31b", stream: true, timeoutMs: 5000 })
    .chat([], { onDelta: text => { cancelledAnswer += text; }, onReasoning: text => {
      cancelledThinking += text;
      if (cancelledThinking.includes("Inline")) gemmaAbort.abort();
    } }, undefined, gemmaAbort.signal), InterruptedError);
  assert.equal(cancelledAnswer, "", "activity during inline Gemma reasoning prevents reply delivery");
  const overriddenGemma = new LlmClient({ apiUrl: `${base}/gemma`, apiKey: "none", model: "local", compatibility: "gemma4", stream: false,
    timeoutMs: 5000, temperature: 0.7, topP: 0.8, topK: null });
  await overriddenGemma.chat([]);
  const overrideBody = seenRequests.at(-1)!.body as Record<string, unknown>;
  assert.equal(overrideBody.temperature, 0.7);
  assert.equal(overrideBody.top_p, 0.8);
  assert.equal(Object.hasOwn(overrideBody, "top_k"), false);
  assert.equal(Object.hasOwn(overrideBody, "chat_template_kwargs"), false);
  const genericGemma = new LlmClient({ apiUrl: `${base}/gemma`, apiKey: "none", model: "gemma-4-31B", compatibility: "generic", stream: false, timeoutMs: 5000 });
  assert.ok((await genericGemma.chat([])).content.includes("<|channel>thought"), "generic opt-out leaves model behavior unchanged");
  const genericBody = seenRequests.at(-1)!.body as Record<string, unknown>;
  assert.equal(Object.hasOwn(genericBody, "temperature"), false);
  assert.equal(Object.hasOwn(genericBody, "top_k"), false);
  ok("Gemma HTTP: SSE/JSON thinking separation, tool arguments, exact raw captures, sampling and history controls");

  const nsClient = new LlmClient({
    apiUrl: `${base}/v1/nonstream`,
    apiKey: "k",
    model: "m",
    stream: false,
    timeoutMs: 5000,
  });
  const ns = await nsClient.chat([{ role: "user", content: "hi" }]);
  assert.equal(ns.content, "non-stream reply");
  assert.deepEqual(seenRequests.at(-1)!.body, {
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    stream: false,
  });
  ok("llm: non-streaming single reply");

  // The compatibility flag must survive every request, including changed
  // historical messages and per-call controls. Archive observers see it too.
  for (const stream of [false, true]) {
    const client = new LlmClient({
      apiUrl: `${base}/v1/${stream ? "toolstream" : "nonstream"}`,
      apiKey: "k", model: "m", stream, timeoutMs: 5000,
      disablePromptCache: true,
    });
    for (const version of ["original", "edited"]) {
      let observed: Record<string, unknown> | undefined;
      await client.chat([
        { role: "system", content: version },
        { role: "assistant", content: version },
        { role: "user", content: "continue" },
      ], { onRequest: (body) => { observed = body; } }, [
        { name: "test", description: "test tool", parameters: { type: "object" } },
      ], undefined, { toolChoice: "required", maxTokens: 1024 });
      const body = seenRequests.at(-1)!.body;
      assert.equal(body.cache_prompt, false);
      assert.equal(body.stream, stream);
      assert.equal(body.tool_choice, "required");
      assert.equal(body.max_tokens, 1024);
      assert.deepEqual(observed, body);
    }
  }
  await new LlmClient({
    apiUrl: `${base}/v1/nonstream`, apiKey: "k", model: "m",
    stream: false, timeoutMs: 5000, disablePromptCache: false,
  }).chat([]);
  assert.equal(Object.hasOwn(seenRequests.at(-1)!.body, "cache_prompt"), false);
  ok("llm: prompt-cache compatibility covers changed history, streaming and archived requests");

  // Token usage: the endpoint's own counts, captured when the response
  // reports them — the usage object, llama.cpp's legacy top-level
  // counters, and the streamed final chunk's timings (prompt_n + cache_n
  // prompt tokens, predicted_n completion tokens).
  const uJson = await new LlmClient({
    apiUrl: `${base}/v1/usagejson`,
    apiKey: "none",
    model: "m",
    stream: false,
    timeoutMs: 5000,
  }).chat([]);
  assert.deepEqual(uJson.usage, { input: 123, output: 45, cachedInput: 100 });
  const uLegacy = await new LlmClient({
    apiUrl: `${base}/v1/usagelegacy`,
    apiKey: "none",
    model: "m",
    stream: false,
    timeoutMs: 5000,
  }).chat([]);
  assert.deepEqual(uLegacy.usage, { input: 77, output: 8 }, "legacy top-level counters");
  const uTimings = await new LlmClient({ apiUrl: `${base}/v1/usagetime`, apiKey: "none", model: "m", stream: true, timeoutMs: 5000 }).chat([]);
  assert.deepEqual(uTimings.usage, { input: 59, output: 18, cachedInput: 55 }, "timings: prompt_n + cache_n / predicted_n");
  const uChunk = await new LlmClient({ apiUrl: `${base}/v1/usagechunk`, apiKey: "none", model: "m", stream: true, timeoutMs: 5000 }).chat([]);
  assert.deepEqual(uChunk.usage, { input: 9, output: 3 }, "the usage block beats timings");
  assert.equal(full.usage, undefined, "no usage fields anywhere -> no usage");
  ok("llm: token usage parsed from responses (usage object, legacy counters, streamed timings)");

  // The stop reason: an empty answer carrying finish_reason "length" is a
  // generation cut off mid-answer, not a model that chose to say nothing.
  const fLength = await new LlmClient({ apiUrl: `${base}/v1/finishlength`, apiKey: "none", model: "m", stream: true, timeoutMs: 5000 }).chat([]);
  assert.equal(fLength.content, "");
  assert.equal(fLength.finishReason, "length", "the streamed stop reason reaches the result");
  assert.equal(fLength.usage?.input, 125423);
  assert.equal(fLength.usage?.output, 2577);
  const fJson = await new LlmClient({ apiUrl: `${base}/v1/finishjson`, apiKey: "none", model: "m", stream: false, timeoutMs: 5000 }).chat([]);
  assert.equal(fJson.finishReason, "stop", "the non-stream stop reason reaches the result");
  assert.equal(full.finishReason, undefined, "an endpoint that reports no stop reason leaves it absent");
  ok("llm: finish_reason is captured (stream and non-stream), absent when unreported");

  const slowClient = new LlmClient({
    apiUrl: `${base}/v1/slow`,
    apiKey: "none",
    model: "local",
    stream: true,
    timeoutMs: 100,
  });
  await assert.rejects(slowClient.chat([]), /timed out after 0s|timed out/);
  ok("llm: per-request timeout aborts and reports");

  // abort() must cancel ALL in-flight requests (two channels generating at
  // once), not just the most recently started one
  const holdClient = new LlmClient({
    apiUrl: `${base}/v1/hold`,
    apiKey: "none",
    model: "local",
    stream: true,
    timeoutMs: 60_000, // long enough that only abort() can end these
  });
  const p1 = holdClient.chat([{ role: "user", content: "one" }]);
  await ticks(3);
  const p2 = holdClient.chat([{ role: "user", content: "two" }]);
  await ticks(3);
  const abortAt = Date.now();
  holdClient.abort();
  const [r1, r2] = await Promise.allSettled([p1, p2]);
  assert.ok(Date.now() - abortAt < 5_000, "abort() must cancel promptly, not wait for the timeout");
  assert.equal(r1.status, "rejected", "first in-flight request cancelled");
  assert.equal(r2.status, "rejected", "second in-flight request cancelled");
  assert.match((r1.reason as Error).message, /timed out/);
  assert.match((r2.reason as Error).message, /timed out/);
  ok("llm: abort() cancels all in-flight requests, not just the latest");

  // The caller's signal (the channel-activity interruption) interrupts a
  // request while its PROMPT is still being processed (before the model's
  // first token): it is reported as an InterruptedError — not a timeout —
  // and a pre-aborted signal fails the request at once (no request goes
  // out). (The /v1/hold route sends no token, so the request stays in
  // prefill until aborted.)
  {
    const pre = new AbortController();
    pre.abort();
    const t0 = Date.now();
    await assert.rejects(
      holdClient.chat([{ role: "user", content: "pre" }], undefined, undefined, pre.signal),
      InterruptedError,
    );
    assert.ok(Date.now() - t0 < 1000, "a pre-aborted signal fails the request at once");
    const mid = new AbortController();
    const p = holdClient.chat([{ role: "user", content: "mid" }], undefined, undefined, mid.signal);
    await ticks(3);
    const t1 = Date.now();
    mid.abort();
    await assert.rejects(p, InterruptedError);
    assert.ok(Date.now() - t1 < 5000, "the signal cancels promptly, not at the timeout");
  }
  ok("llm: the caller's signal interrupts prefill (InterruptedError, not a timeout)");

  // Ordinary activity interrupts both reasoning and reply generation promptly.
  for (const phase of ["reasonhold", "tokenhold", "toolhold"] as const) {
    const client = new LlmClient({ apiUrl: `${base}/v1/${phase}`, apiKey: "none", model: "local", stream: true, timeoutMs: 5000 });
    const activity = new AbortController();
    let arrived!: () => void;
    const received = new Promise<void>((resolve) => { arrived = resolve; });
    const pending = client.chat([{ role: "user", content: "old context" }], {
      onDelta: () => { arrived(); },
      onReasoning: () => { arrived(); },
      onResponseBytes: () => { if (phase === "toolhold") arrived(); },
    }, undefined, activity.signal);
    await received;
    activity.abort();
    await assert.rejects(pending, InterruptedError);
    await assert.rejects(client.chat([], undefined, undefined, activity.signal), InterruptedError);
  }
  ok("llm: ordinary activity interrupts reasoning, reply text and tool fragments without returning partial results");

  {
    const mention = new AbortController();
    const client = new LlmClient({ apiUrl: `${base}/v1/tokenhold`, apiKey: "none", model: "local", stream: true, timeoutMs: 5000 });
    const pending = client.chat([{ role: "user", content: "old prompt" }],
      { onDelta: () => mention.abort() }, undefined, undefined, { interruptSignal: mention.signal });
    await assert.rejects(pending, InterruptedError);
    await assert.rejects(client.chat([{ role: "user", content: "stale" }], undefined, undefined, undefined,
      { interruptSignal: mention.signal }), InterruptedError);
  }
  ok("llm: a human mention interrupts after the first token and prevents another stale request");


  // Non-stream calls stay interruptable throughout: their single response
  // has only happened once the body arrives, which the client cannot
  // observe in advance — a mid-flight abort still reports InterruptedError.
  {
    const ns = new AbortController();
    const p = new LlmClient({
      apiUrl: `${base}/v1/slowjson`,
      apiKey: "none",
      model: "local",
      stream: false,
      timeoutMs: 60_000,
    }).chat([{ role: "user", content: "ns" }], undefined, undefined, ns.signal);
    await ticks(3);
    ns.abort();
    await assert.rejects(p, InterruptedError);
  }
  ok("llm: non-stream requests stay interruptable (InterruptedError, not a timeout)");

  await assert.rejects(
    new LlmClient({ apiUrl: `${base}/v1/err500`, apiKey: "none", model: "m", stream: false, timeoutMs: 5000 }).chat([]),
    /HTTP 500/,
  );
  ok("llm: non-2xx surfaces status + body");

  await assert.rejects(
    new LlmClient({ apiUrl: `${base}/v1/errbody`, apiKey: "none", model: "m", stream: false, timeoutMs: 5000 }).chat([]),
    /model endpoint error: model exploded/,
  );
  ok("llm: 200-with-error-object surfaced");

  await assert.rejects(
    new LlmClient({ apiUrl: "http://127.0.0.1:1/v1", apiKey: "none", model: "m", stream: false, timeoutMs: 5000 }).chat([]),
    /could not reach model endpoint/,
  );
  ok("llm: connection refused reported honestly");
  await assert.rejects(new LlmClient({ apiUrl: `${base}/v1/disconnect`, apiKey: "none", model: "m", stream: false, timeoutMs: 5000 }).chat([]),
    error => error instanceof ModelConnectionError && error.retryable && /UND_ERR_SOCKET|ECONNRESET/.test(error.message));
  ok("llm: a live server closing a connection reports its actual retryable socket cause");

  for (const stream of [false, true]) {
    const apiUrl = `${base}/v1/reconnect-chime-${stream}`;
    const client = new LlmClient({ apiUrl, apiKey: "none", model: "qwen", stream, timeoutMs: 5000 });
    const decision = await decideChime((messages, tools, signal, options) => client.chat(messages, undefined, tools, signal, options),
      [{ role: "user", content: "hello" }]);
    assert.deepEqual(decision, { respond: false, reason: "quiet" });
    const requests = seenRequests.filter(request => request.url === new URL(apiUrl).pathname);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].body, requests[1].body, "transport recovery preserves the exact generic request");
    for (const key of ["temperature", "top_p", "top_k", "chat_template_kwargs"]) {
      assert.ok(!(key in (requests[0].body as Record<string, unknown>)), "generic models receive no implicit Gemma controls");
    }
  }
  ok("llm: non-Gemma chime recovers from a real dropped connection in JSON and SSE modes");


  // tool calls: streamed fragments reassembled by index; tools on the wire;
  // assistant+tool messages serialized to the OpenAI wire shape
  const toolClient = new LlmClient({
    apiUrl: `${base}/v1/toolstream`,
    apiKey: "none",
    model: "local",
    stream: true,
    timeoutMs: 5000,
  });
  const toolRes = await toolClient.chat(
    [
      { role: "user", content: "hi" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "web_search", arguments: '{"query":"cats"}' }] },
      { role: "tool", toolCallId: "call_1", name: "web_search", content: "results" },
    ],
    undefined,
    [{ name: "web_search", description: "search the web", parameters: { type: "object" } }],
  );
  assert.equal(toolRes.content, "Let me search.");
  assert.deepEqual(toolRes.toolCalls, [
    { id: "call_1", name: "web_search", arguments: '{"query": "cats"}' },
    { id: "call_2", name: "web_fetch", arguments: '{"url": "http://example.com"}' },
  ]);
  const toolBody = seenRequests.at(-1)!.body as Record<string, unknown>;
  const toolsWire = toolBody.tools as Array<Record<string, unknown>>;
  assert.equal(toolsWire.length, 1, "tools array sent");
  assert.equal(toolsWire[0].type, "function");
  assert.equal((toolsWire[0].function as Record<string, unknown>).name, "web_search");
  assert.equal(toolBody.tool_choice, "auto");
  assert.equal(toolBody.max_tokens, undefined, "ordinary replies keep the endpoint output limit");
  const trackedToolChat = new TurnTokens().track((messages, callbacks, tools, signal, options) => toolClient.chat(messages, callbacks, tools, signal, options));
  await trackedToolChat([{ role: "user", content: "decide" }], undefined, [CHIME_TOOL_SPEC], undefined, { toolChoice: "required" });
  assert.equal((seenRequests.at(-1)!.body as Record<string, unknown>).tool_choice, "required", "required tool choice survives accounting and reaches HTTP");
  const wireMsgs = toolBody.messages as Array<Record<string, unknown>>;
  assert.equal(wireMsgs[1].role, "assistant");
  const wireTcs = wireMsgs[1].tool_calls as Array<Record<string, unknown>>;
  assert.equal(wireTcs[0].id, "call_1");
  assert.equal(wireTcs[0].type, "function");
  assert.equal((wireTcs[0].function as Record<string, unknown>).arguments, '{"query":"cats"}');
  assert.equal(wireMsgs[2].role, "tool");
  assert.equal(wireMsgs[2].tool_call_id, "call_1");
  assert.equal(wireMsgs[2].content, "results");
  ok("llm: streamed tool-call fragments reassembled, tools + wire shapes correct");

  const toolNs = await new LlmClient({
    apiUrl: `${base}/v1/tooljson`,
    apiKey: "none",
    model: "m",
    stream: false,
    timeoutMs: 5000,
  }).chat([]);
  assert.equal(toolNs.content, "");
  assert.deepEqual(toolNs.toolCalls, [
    { id: "call_3", name: "web_fetch", arguments: '{"url":"http://example.com"}' },
  ]);
  ok("llm: non-stream tool_calls normalized (object args stringified)");

  // multimodal: an array of text/image parts passes through to the wire
  // unchanged (string content is still sent as a string)
  const mmParts: unknown = [
    { type: "text", text: "what is this?" },
    { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
  ];
  await streamClient.chat([{ role: "user", content: mmParts as ChatMessage["content"] }]);
  const mmBody = seenRequests.at(-1)!.body as Record<string, unknown>;
  assert.deepEqual(mmBody.messages, [{ role: "user", content: mmParts }], "parts sent as-is");
  ok("llm: multimodal content parts pass through to the wire");

  // Reasoning round-trip: an assistant message's stored reasoning is sent
  // back to the endpoint as reasoning_content (both plain and with tool
  // calls) so a reasoning model continues from its own thinking; messages
  // without reasoning carry no such field.
  await nsClient.chat([
    { role: "user", content: "go" },
    { role: "assistant", content: "thinking out loud", reasoningContent: "step one" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "echo", arguments: "{}" }], reasoningContent: "step two" },
    { role: "tool", toolCallId: "c1", name: "echo", content: "ok" },
    { role: "assistant", content: "no reasoning here" },
  ]);
  const rtWire = (seenRequests.at(-1)!.body as Record<string, unknown>).messages as Array<Record<string, unknown>>;
  assert.equal(rtWire[1].reasoning_content, "step one", "plain assistant reasoning sent back");
  assert.equal(rtWire[2].reasoning_content, "step two", "a tool-calling assistant's reasoning sent back");
  assert.equal((rtWire[2].tool_calls as unknown[]).length, 1, "tool calls alongside the reasoning");
  assert.equal("reasoning_content" in rtWire[4], false, "no field without reasoning");
  assert.equal("reasoning_content" in rtWire[3], false, "tool messages never carry it");
  ok("llm: assistant reasoning round-trips as reasoning_content on the wire");

  // Converted system instructions are plain user messages on the wire: a
  // normal sentence in the imperative, no tag; the provenance metadata rides
  // along and the master prompt stays an untagged system message.
  await nsClient.chat([
    { role: "system", content: "master" },
    systemInstructionMessage("channel-identity", "Identify this channel by its ID, 42, not its name."),
  ]);
  const plainWire = (seenRequests.at(-1)!.body as Record<string, unknown>).messages as Array<Record<string, unknown>>;
  assert.equal(plainWire[0].role, "system");
  assert.equal(plainWire[0].content, "master", "the master prompt stays an untagged system message");
  assert.equal(plainWire[1].role, "user");
  assert.equal(plainWire[1].content, "Identify this channel by its ID, 42, not its name.", "the instruction is a plain untagged sentence on the wire");
  assert.deepEqual(plainWire[1].metadata, { sourceRole: "system", kind: "channel-identity" });
  ok("llm: converted system instructions are plain untagged user messages on the wire");

  const recoveryClient = new LlmClient({ apiUrl: `${base}/v1/chime-recovery`, apiKey: "none", model: "local", stream: true, timeoutMs: 5000 });
  const account = new TurnTokens();
  const recoveryChat = account.track((messages, callbacks, tools, signal, options) => recoveryClient.chat(messages, callbacks, tools, signal, options));
  const requestStart = seenRequests.length;
  assert.deepEqual(await decideChime((messages, tools, signal, options) => recoveryChat(messages, undefined, tools, signal, options), [{ role: "user", content: "hello" }]),
    null);
  const recoveryRequests = seenRequests.slice(requestStart).map(r => r.body as Record<string, unknown>);
  assert.equal(recoveryRequests.length, 1);
  assert.equal(recoveryRequests[0].tool_choice, "required");
  assert.equal(recoveryRequests[0].max_tokens, undefined, "overflow retry preserves the endpoint output limit");
  ok("chime: real HTTP tool rejection stays silent without a text fallback");


  const prefixMessages: ChatMessage[] = [
    { role: "system", content: "  Verbatim master\n  " },
    { role: "user", content: "Alice: continue" },
    { role: "assistant", content: "  $x^2$  ", reasoningContent: "original reasoning", toolCalls: [{ id: "p", name: "echo", arguments: "{}" }] },
    { role: "tool", name: "echo", toolCallId: "p", content: "4" },
  ];
  const prefixTools = [{ name: "echo", description: "echo", parameters: { type: "object", properties: {} } }];
  const prefixStart = seenRequests.length;
  const wireChat: ChatFn = (...args) => nsClient.chat(...args);
  // This mock returns plain text, so the decision exercises its repair too.
  let prefixAttempts = 0;
  await decideChime(async (messages, tools, signal, options) => {
    const response = await wireChat(messages, undefined, tools, signal, options);
    return ++prefixAttempts === 1 ? response : { content: "", toolCalls: [{ id: "wire", name: "chime", arguments: '{"respond":false}' }] };
  },
    prefixMessages, undefined, undefined, undefined, undefined, chimeTools(prefixTools));
  await chimeReplyChat(wireChat)(prefixMessages, undefined, prefixTools);
  const prefixBodies = seenRequests.slice(prefixStart).map((r) => r.body as Record<string, unknown>);
  assert.equal(prefixBodies.length, 3);
  const replyBody = prefixBodies[2];
  for (const [index, body] of prefixBodies.entries()) {
    assert.deepEqual(body.tools, replyBody.tools, "schema identity holds through actual HTTP serialization");
    assert.equal(body.tool_choice, index === prefixBodies.length - 1 ? "auto" : "required",
      "decision and repair force a tool call; the reply keeps the default choice");
    assert.equal(Object.hasOwn(body, "cache_prompt"), false);
    assert.deepEqual((body.messages as unknown[]).slice(0, prefixMessages.length), replyBody.messages,
      "decision, repair and reply preserve the exact serialized conversation prefix");
  }
  ok("prompt prefix: real HTTP decision, repair and reply retain identical schemas and conversation bytes");

  // Finish socket teardown before later tests replace clearTimeout with a mock;
  // otherwise Undici's real parser timers cannot be cancelled during close.
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  await ticks(2);
}

// ---------------------------------------------------------------- metrics --
{
  // The /slots probe: parses and aggregates the llama-server's slot report
  // (trailing slash on the base URL tolerated), and fails soft to null on
  // every kind of failure. The aggregated window is ONE slot's n_ctx (the
  // smallest — llama-server splits -c across its -np slots, so a request
  // gets one slot's window; the sum would be -np times too large), and the
  // use is the largest slot's last-request token count.
  let slotsResponse: { status: number; body: string } | "slow" = {
    status: 200,
    body: JSON.stringify([
      { id: 0, n_ctx: 4096, n_prompt_tokens: 1234, is_processing: true },
      { id: 1, n_ctx: 8192, n_prompt_tokens: 66, state: "available" },
    ]),
  };
  const slotsServer = http.createServer((req, res) => {
    if ((req.url ?? "") !== "/slots") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (slotsResponse === "slow") return; // never responds: the probe's timeout must cut it off
    res.writeHead(slotsResponse.status, { "Content-Type": "application/json" });
    res.end(slotsResponse.body);
  });
  await new Promise<void>((r) => slotsServer.listen(0, "127.0.0.1", r));
  const slotsPort = (slotsServer.address() as AddressInfo).port;
  const m = new LlamaMetrics({ baseUrl: `http://127.0.0.1:${slotsPort}/`, timeoutMs: 400 });
  assert.deepEqual(await m.snapshot(), {
    slots: [
      { id: 0, ctxSize: 4096, lastRequestTokens: 1234, processing: true },
      { id: 1, ctxSize: 8192, lastRequestTokens: 66, processing: false },
    ],
    ctxSize: 4096, // the per-slot window (the smallest slot's n_ctx), not the sum
    lastRequestTokens: 1234, // the largest slot's last request, not the sum
    processing: true,
  });
  slotsResponse = { status: 500, body: "boom" };
  assert.equal(await m.snapshot(), null, "non-2xx");
  slotsResponse = { status: 200, body: JSON.stringify({ slots: [] }) };
  assert.equal(await m.snapshot(), null, "not an array");
  slotsResponse = { status: 200, body: "not json" };
  assert.equal(await m.snapshot(), null, "not JSON");
  slotsResponse = { status: 200, body: JSON.stringify([{ n_prompt_tokens: 5 }]) };
  assert.equal(await m.snapshot(), null, "slots without a usable context size");
  slotsResponse = "slow";
  assert.equal(await m.snapshot(), null, "the probe's own timeout");
  assert.equal(
    await new LlamaMetrics({ baseUrl: "http://127.0.0.1:1", timeoutMs: 500 }).snapshot(),
    null,
    "connection refused",
  );
  slotsServer.closeAllConnections();
  await new Promise<void>((resolve, reject) => slotsServer.close(err => err ? reject(err) : resolve()));
  await ticks(2);
  ok("metrics: the /slots probe parses and aggregates, and fails soft to null");

  // Per-turn accounting: the endpoint's own counts, summed over the turn's
  // model calls (the largest prompt kept, not the sum); calls without usage
  // are ignored.
  const t = new TurnTokens();
  let i = 0;
  const fake = async (_msgs: ChatMessage[]): Promise<ChatResult> => {
    i += 1;
    if (i === 1) return { content: "a", toolCalls: [], usage: { input: 100, output: 10 } };
    if (i === 2) return { content: "b", toolCalls: [] }; // no usage: ignored
    return { content: "c", toolCalls: [], usage: { input: 50, output: 5 } };
  };
  const tracked = t.track(fake);
  await tracked([{ role: "user", content: "1" }]);
  await tracked([{ role: "user", content: "2" }]);
  await tracked([{ role: "user", content: "3" }]);
  assert.equal(t.input, 150);
  assert.equal(t.output, 15);
  assert.equal(t.peakInput, 100, "the largest prompt, not the sum");
  assert.equal(t.calls, 2);
  ok("metrics: turn tokens accumulate per call (input/output sums, peak prompt, usage-less calls ignored)");

  // The automatic compaction budget: the window minus the completion
  // headroom; a window too small to leave room derives nothing.
  assert.equal(deriveCompactionBudget(160000), 155904);
  assert.equal(deriveCompactionBudget(5000), 904);
  assert.equal(deriveCompactionBudget(4500), 404);
  assert.equal(deriveCompactionBudget(4096), null, "window minus headroom too small");
  assert.equal(deriveCompactionBudget(1000), null);
  ok("metrics: the automatic budget = window minus completion headroom (too-small window -> null)");
}

// Human mentions stop at tool boundaries without replaying completed work.
{
  for (const duringTool of [false, true]) {
    const mention = new AbortController();
    let executions = 0;
    let completed = 0;
    const registry = new ToolRegistry().register({ name: "write", description: "", parameters: {} }, async () => {
      executions++;
      mention.abort();
      return "saved";
    });
    const pending = runToolTurn([{ role: "user", content: "old request" }], {
      registry, maxRounds: 3, interruptSignal: mention.signal,
      chat: async () => ({ content: "", toolCalls: [{ id: "1", name: "write", arguments: "{}" }] }),
      onToolCalls: () => { if (!duringTool) mention.abort(); },
      onRoundComplete: () => { completed++; },
    });
    await assert.rejects(pending, (err: unknown) => duringTool
      ? err instanceof Error && !isInterruptedError(err)
      : isInterruptedError(err));
    assert.equal(executions, duringTool ? 1 : 0);
    assert.equal(completed, duringTool ? 1 : 0);
  }
  ok("loop: mentions skip unstarted tools and preserve already executing tool results");
}

// ---------------------------------------------------- regression fixes --
{
  const context = new ChannelContext();
  context.seeded = true;
  for (let i = 1; i <= 4; i++) context.pushUser("User", "old text ".repeat(20), String(i), i, []);
  const expected = context.serialize();
  await assert.rejects(buildChannelContext({} as GuildTextBasedChannel, context, "4", {
    botId: "bot", botName: "Bot", systemPrompt: "", maxMessages: 20,
    enableImages: false, imagesMaxBytes: 1024, enableFileContents: false,
    fileContentsMaxBytes: 1024, maxTokens: 1, keepMessages: 1,
    summarize: async () => { throw new InterruptedError(); },
  }), InterruptedError);
  assert.deepEqual(context.serialize(), expected);
  ok("compaction: activity interruption preserves history without emergency trimming");
}

{
  for (const mutation of ["clear", "delete", "edit", "arrival", "failure"] as const) {
    const context = new ChannelContext();
    context.seeded = true;
    for (let i = 1; i <= 4; i++) context.pushUser("User", "old text ".repeat(20), String(i), i, []);
    let resolve!: (text: string) => void;
    let reject!: (err: Error) => void;
    let started!: () => void;
    const summarizing = new Promise<void>((resolve) => { started = resolve; });
    const pending = buildChannelContext({} as GuildTextBasedChannel, context, "4", {
      botId: "bot", botName: "Bot", systemPrompt: "", maxMessages: 20,
      enableImages: false, imagesMaxBytes: 1024, enableFileContents: false,
      fileContentsMaxBytes: 1024, maxTokens: 1, keepMessages: 1,
      summarize: () => new Promise<string>((yes, no) => { resolve = yes; reject = no; started(); }),
    });
    await summarizing;
    if (mutation === "clear") {
      context.reset();
      context.pushUser("User", "new conversation", "5", 5, []);
    } else if (mutation === "delete") context.removeById("1");
    else if (mutation === "edit") context.updateContent("1", "corrected text");
    else context.pushUser("User", "new message", "5", 5, []);
    const expected = context.serialize();
    if (mutation === "failure") reject(new Error("summarizer failed"));
    else resolve("stale summary");
    const built = await pending;
    assert.deepEqual(context.serialize(), expected, "stale compaction must neither apply nor emergency-trim");
    if (mutation === "clear") assert.equal(built, null, "cleared trigger skips the turn");
  }
  ok("compaction: concurrent clears, deletes, edits and arrivals preserve current context even on summarizer failure");
}
{
  for (const failure of [new InterruptedError(), new Error("request (9000 tokens) exceeds the available context size (8000 tokens)")]) {
    let executions = 0;
    let requests = 0;
    const registry = new ToolRegistry().register({ name: "write", description: "", parameters: {} }, async () => {
      executions++;
      return "operation completed";
    });
    const rounds: ToolRound[] = [];
    const run = () => runToolTurn([{ role: "user", content: "do it" }], {
      registry, maxRounds: 3,
      chat: async () => {
        if (++requests === 1) return { content: "writing", toolCalls: [{ id: "write1", name: "write", arguments: "{}" }] };
        throw failure;
      },
      onRoundComplete: (round) => { rounds.push(round); },
    });
    // After an executed round: an interruption is an ordinary error (the turn
    // runner retains the round and rebuilds from updated context); an overflow
    // is re-thrown as-is (the runner shrinks the context and retries the model
    // call with the executed round carried in the prompt).
    let caught: unknown;
    try { await run(); assert.fail("expected continuation failure"); } catch (err) { caught = err; }
    assert.equal(executions, 1, "the tool executed once");
    assert.equal(requests, 2);
    assert.equal(rounds.length, 1, "the executed round was reported");
    assert.equal(rounds[0]!.results[0]!.content, "operation completed");
    if (isContextOverflowError(failure)) {
      assert.ok(isContextOverflowError(caught), "overflow after execution re-throws for the runner's shrink-and-carry retry");
      // The overflow retry carries the executed round in the prompt and
      // continues the turn: the model sees its own result, and the tool is
      // not replayed.
      let retryRequests = 0;
      const carried: ChatMessage[] = [
        { role: "assistant", content: rounds[0]!.content, toolCalls: rounds[0]!.calls },
        ...rounds[0]!.results,
      ];
      const outcome = await runToolTurn([{ role: "user", content: "do it" }, ...carried], {
        registry, maxRounds: Math.max(0, 3 - 1),
        chat: async () => { retryRequests++; return { content: "done", toolCalls: [] }; },
      });
      assert.equal(outcome.content, "done", "the turn continues from the carried round");
      assert.equal(outcome.toolRounds, 0);
      assert.equal(retryRequests, 1);
      assert.equal(executions, 1, "the retry did not replay the executed tool");
    } else {
      assert.ok(caught instanceof Error && !isInterruptedError(caught), "interruption after execution is an ordinary error");
    }
    // Pre-tool failures remain retryable as-is.
    await assert.rejects(runToolTurn([], { registry, maxRounds: 3, chat: async () => { throw failure; } }), err => err === failure);
  }
  ok("loop: interruption after execution is an ordinary error; overflow after execution re-throws and the retry carries the round");
}
{
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let finishDns!: (ips: string[]) => void;
    const pending = pinnedFetch("http://example.test", {
      timeoutMs: 100, maxBytes: 1024,
      resolver: () => new Promise(resolve => { finishDns = resolve; }),
    });
    const checked = assert.rejects(pending, /timed out/);
    mock.timers.tick(100);
    await checked; // resolves even though DNS is still pending
    finishDns(["127.0.0.1"]);
    await ticks(2); // late rejection is handled, no socket is started
    let resolutions = 0;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(pinnedFetch("http://example.test", {
      timeoutMs: 100, maxBytes: 1024, signal: controller.signal,
      resolver: async () => { resolutions++; return ["127.0.0.1"]; },
    }), /aborted/);
    assert.equal(resolutions, 0, "already aborted fetch does not resolve DNS");
    const duringDns = new AbortController();
    const aborted = pinnedFetch("http://example.test", {
      timeoutMs: 100, maxBytes: 1024, signal: duringDns.signal,
      resolver: () => new Promise(() => {}),
    });
    const abortCheck = assert.rejects(aborted, /aborted/);
    duringDns.abort();
    await abortCheck;
  } finally { mock.timers.reset(); }
  ok("web fetch: deadline and external abort bound DNS waiting, including pre-aborted requests");
}
{
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    for (const outcome of ["yes", "no", "broken", "failure", "interrupted", "overflow"] as const) {
      let typing = 0;
      let finish!: (result: ChatResult) => void;
      let fail!: (error: Error) => void;
      const response = new Promise<ChatResult>((resolve, reject) => { finish = resolve; fail = reject; });
      let typingCalls = 0;
      const pending = decideChime(() => {
        if (++typingCalls > 1) throw new Error("test endpoint unavailable");
        return response;
      }, [], undefined,
        { sendTyping: async () => { typing++; }, intervalMs: 100 });
      const checked = outcome === "interrupted" || outcome === "overflow" ? assert.rejects(pending) : pending;
      assert.equal(typing, 1, "decision starts typing immediately");
      mock.timers.tick(100);
      assert.equal(typing, 2, "typing refreshes during the decision");
      if (outcome === "failure") fail(new Error("offline"));
      else if (outcome === "interrupted") fail(new InterruptedError());
      else if (outcome === "overflow") fail(new Error("request (9000 tokens) exceeds the available context size (8000 tokens)"));
      else finish({ content: outcome === "broken" ? "garbage" : "", toolCalls: outcome === "broken" ? [] : [{ id: "decision", name: "chime", arguments: JSON.stringify({ respond: outcome === "yes", reason: "test" }) }] });
      await checked;
      mock.timers.tick(500);
      assert.equal(typing, 2, "all exit paths stop refreshing typing");
    }
    assert.equal((await decideChime(async () => ({ content: "", toolCalls: [{ id: "t", name: "chime", arguments: '{"respond":true,"reason":"test"}' }] }), [], undefined,
      { sendTyping: async () => { throw new Error("Discord unavailable"); }, intervalMs: 100 }))?.respond, true);
  } finally { mock.timers.reset(); }
  ok("chime: typing starts and refreshes during decisions, stops on every outcome, and tolerates Discord errors");
}

// Recovery indexes are disposable; the journal remains authoritative.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-archive-index-"));
  const index = path.join(archiveSystemDirectory(dir), "recovery-index.json");
  const journal = archiveJournalPath(dir);
  let archive = new ConversationArchive(dir, undefined, true);
  try {
    const context = new ChannelContext();
    context.pushUser("Alice", "retired", "100", 100, []);
    context.appendTurn([], { content: "reply", ids: ["101"] }, "recorded");
    archive.record("context.checkpoint", { channelId: "c" }, context.serialize());
    context.reset();
    archive.record("context.checkpoint", { channelId: "c" }, context.serialize());
    archive.record("channel.deleted", { channelId: "gone" }, {});
    archive.record("discord.message", { channelId: "c", messageId: "200" }, {});
    archive.record("catchup.started", { channelId: "c" }, { after: "100" });
    archive.record("turn.started", { turnId: "pending" }, {});
    archive.record("tool.started", { executionId: "tool" }, {});
    archive.record("model.started", { requestId: "request" }, {});
    const blob = archive.putBlob(Buffer.from("attachment"));
    archive.record("attachment.saved", {}, { url: "attachment-url", blob });
    const cache = (archive as unknown as { indexedEntries: Set<string> }).indexedEntries;
    for (let i = cache.size; i < 16_384; i++) cache.add(`evictable:${i}`);
    const oldest = cache.values().next().value!;
    context.pushUser("Bob", "new entry after cache fills", "201", 201, []);
    archive.record("context.checkpoint", { channelId: "other" }, context.serialize());
    assert.equal(cache.size, 16_384, "checkpoint deduplication cache stays bounded");
    assert.equal(cache.has(oldest), false, "oldest cached hash is evictable");
    assert.equal(archive.wasTracked("c", "100"), true, "cache eviction preserves retired IDs");
    archive.close();
    assert.equal(cache.size, 0, "close releases the deduplication cache");
    assert.equal(archive.messageCursors().size, 0, "close releases recovery maps");
    assert.equal(archive.incomplete().turns.length, 0);
    const savedIndex = fs.readFileSync(index);
    archive = new ConversationArchive(dir, undefined, true);
    assert.equal(archive.wasTracked("c", "100"), true);
    assert.equal(archive.hasRecordedTurn("recorded"), true);
    assert.equal(archive.restoreContexts().get("c")?.entries.length, 0);
    assert.equal(archive.restoreContexts().get("gone"), null);
    assert.equal(archive.catchupCursors().get("c"), "100");
    assert.equal(archive.attachment("attachment-url")?.toString(), "attachment");
    assert.deepEqual(archive.incomplete().turns.map(r => r.scope.turnId), ["pending"]);
    assert.deepEqual(archive.incomplete().requests.map(r => r.scope.requestId), ["request"]);
    assert.deepEqual(archive.incomplete().tools.map(r => r.scope.executionId), ["tool"]);
    archive.record("tool.finished", { executionId: "tool" }, {});
    archive.record("discord.message", { channelId: "c", messageId: "300" }, {});
    archive.close();
    // Simulate a crash after appending records but before refreshing the cache.
    fs.writeFileSync(index, savedIndex);
    fs.appendFileSync(journal, '{"torn":');
    archive = new ConversationArchive(dir, undefined, true);
    assert.ok(archive.recoveredTail);
    assert.equal(archive.incomplete().tools.length, 0);
    assert.equal(archive.messageCursors().get("c"), "300");
    archive.close();
    const goodIndex = fs.readFileSync(index);
    fs.writeFileSync(index, "broken cache");
    archive = new ConversationArchive(dir, undefined, true);
    assert.equal(archive.messageCursors().get("c"), "300", "damaged index falls back to full recovery");
    archive.close();
    const original = fs.readFileSync(journal, "utf8");
    fs.writeFileSync(index, goodIndex);
    fs.writeFileSync(journal, original.replace('"seq":1', '"seq":9'));
    assert.throws(() => new ConversationArchive(dir, undefined, true), /corrupt/,
      "changed indexed prefix invalidates the cache and fails closed");
    fs.writeFileSync(journal, original);
    // Old unused bytes are checked on access or exhaustive inspection, not warm startup.
    fs.writeFileSync(path.join(archiveSystemDirectory(dir), "blobs", blob), "damaged");
    archive = new ConversationArchive(dir, undefined, true);
    assert.throws(() => archive.attachment("attachment-url"), /corrupt/);
    archive.close();
    assert.throws(() => new ConversationArchive(dir), /corrupt/);
    ok("archive: indexed recovery retains state, replays crash suffixes, quarantines tails and rejects changed journals");
  } finally { archive.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

// ------------------------------------------------------- durable archive --
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-archive-"));
  const journal = archiveJournalPath(dir);
  const records = (): ArchiveRecord[] => fs.readFileSync(journal, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as ArchiveRecord);
  let archive = new ConversationArchive(dir);
  try {
    assert.throws(() => new ConversationArchive(dir), /already owned/, "a second writer is refused");
    const context = new ChannelContext();
    context.onChange = () => archive.record("context.checkpoint", { channelId: "c" }, context.serialize());
    context.pushUser("Alice", "remember this original", "100", 100, []);
    const beforeTurn = records().length;
    context.appendTurn([{
      content: "original narration", reasoning: "full reasoning", ids: ["101"],
      calls: [{ id: "call", name: "echo", arguments: '{"value":"original argument"}' }],
      results: [{ toolCallId: "call", name: "echo", content: "original tool result" }],
    }], { content: "original response", reasoning: "final reasoning", ids: ["102"] });
    assert.equal(records().length, beforeTurn + 1, "whole turn is one atomic checkpoint, never orphaned calls");
    const fullCheckpoint = records().at(-1)!;
    context.pushUser("Bob", "recent", "103", 103, []);
    await context.compact(1, async () => "lossy summary", "103");
    context.reset();
    assert.equal(archive.restoreContexts().get("c")?.entries.length, 0);
    const original = archive.readData<{ entries: Array<{ content: string; reasoning?: string }> }>(fullCheckpoint);
    assert.ok(original.entries.some((e) => e.content === "original tool result"));
    assert.ok(original.entries.some((e) => e.reasoning === "full reasoning"));
    assert.equal(archive.wasTracked("c", "100"), true, "retired IDs remain excluded from seeding");
    archive.record("discord.message", { channelId: "c", messageId: "200" }, { content: "before edit" });
    archive.record("catchup.started", { channelId: "c" }, { after: "200" });
    archive.record("discord.message", { channelId: "c", messageId: "400" }, { content: "new arrival during catch-up" });
    archive.record("discord.message", { channelId: "c", messageId: "200" }, { content: "after edit" });
    archive.record("discord.deleted", { channelId: "c", messageId: "200" }, {});
    archive.record("tool.started", { channelId: "c", executionId: "unfinished" }, { call: { id: "maybe-executed" } });
    const seq = records().at(-1)!.seq;
    archive.close();
    fs.appendFileSync(journal, '{"version":1,"seq":');
    archive = new ConversationArchive(dir);
    assert.ok(archive.recoveredTail);
    assert.equal(fs.readFileSync(archive.recoveredTail!, "utf8"), '{"version":1,"seq":');
    assert.equal(archive.record("reopened", {}, {}), seq + 1);
    assert.deepEqual(archive.incomplete().tools.map((r) => r.scope.executionId), ["unfinished"]);
    assert.equal(archive.catchupCursors().get("c"), "200", "restart retains the offline gap despite newer gateway arrivals");
    assert.equal(archive.restoreContexts().get("c")?.entries.length, 0, "clear survives archive recovery");
    assert.equal(archive.wasTracked("c", "100"), true);
    assert.deepEqual(records().filter((r) => r.type === "discord.message" && r.scope.messageId === "200").map((r) => archive.readData(r)), [
      { content: "before edit" }, { content: "after edit" },
    ]);
    ok("archive: full history survives compaction, clear, edits, deletions, torn-tail recovery and restart");

    let release!: (text: string) => void;
    let executions = 0;
    const registry = new ToolRegistry().register({ name: "echo", description: "test", parameters: {} }, async (args) => {
      executions++;
      assert.ok(records().some((r) => r.type === "tool.started" && archive.readData<{ call: { arguments: string } }>(r).call.arguments === JSON.stringify(args)), "start is durable before handler execution");
      if (args.slow) return new Promise<string>((resolve) => { release = resolve; });
      return "fast result";
    });
    const pending = executeToolCalls(registry, [
      { id: "duplicate", name: "echo", arguments: '{"slow":true}' },
      { id: "duplicate", name: "echo", arguments: "{}" },
    ], archiveTools(archive, { channelId: "c", turnId: "tools", round: 0 }));
    await ticks(3);
    assert.ok(records().some((r) => r.type === "tool.finished" && archive.readData<{ result: { content: string } }>(r).result.content === "fast result"), "fast result is durable while the other tool still runs");
    assert.equal(archive.incomplete().tools.length, 2, "old indeterminate execution and current slow execution");
    release("slow result");
    assert.deepEqual((await pending).map((r) => r.content), ["slow result", "fast result"]);
    assert.equal(archive.incomplete().tools.length, 1);
    const executionIds = records().filter((r) => r.type === "tool.started" && r.scope.turnId === "tools").map((r) => r.scope.executionId);
    assert.equal(new Set(executionIds).size, 2, "model-supplied duplicate IDs do not collide in the archive");
    archive.close();
    await assert.rejects(executeToolCalls(registry, [{ id: "never", name: "echo", arguments: "{}" }], archiveTools(archive, {})), /closed/);
    assert.equal(executions, 2, "archive failure prevents tool execution");
    archive = new ConversationArchive(dir);
    assert.equal(executions, 2, "recovery never replays a handler");
    ok("archive: tools journal before execution and individually on completion; recovery never replays side effects");

    const att = { url: "https://cdn.discordapp.com/attachments/a/b/file.txt", name: "file.txt", size: 12, contentType: "text/plain" };
    const bytes = Buffer.from("original file\n");
    const saved = await fetchMessageFiles([att], 1000, {
      storage: archiveAttachments(archive, { channelId: "c", messageId: "200" }),
      fetchImpl: async () => new Response(bytes),
    });
    assert.equal(saved.files.length, 1);
    const imageAtt = { ...att, url: att.url + ".png", name: "file.png", contentType: "image/png" };
    const imageResult = await fetchMessageImages([imageAtt], 1000, {
      storage: archiveAttachments(archive, { channelId: "c" }), fetchImpl: async () => new Response(bytes),
    });
    const captured = records().filter((r) => r.type === "attachment.saved").map((r) => archive.readData<{ blob: string }>(r).blob);
    assert.equal(captured[0], captured[1], "identical attachment bytes deduplicate by content");
    archive.close();
    archive = new ConversationArchive(dir);
    const storage = archiveAttachments(archive, { channelId: "c" });
    const unavailable = async (): Promise<Response> => { throw new Error("CDN expired"); };
    assert.deepEqual(await fetchMessageFiles([att], 1000, { storage, fetchImpl: unavailable }), saved);
    assert.deepEqual(await fetchMessageImages([imageAtt], 1000, { storage, fetchImpl: unavailable }), imageResult);
    const refreshed = { ...att, url: `${att.url}?ex=123&is=456&hm=new-signature` };
    assert.deepEqual(await fetchMessageFiles([refreshed], 1000, { storage, fetchImpl: unavailable }), saved,
      "a refreshed Discord signature still resolves archived bytes after restart");
    assert.equal(storage.load({ ...att, url: `${att.url}?other=variant` }), null,
      "non-signature parameters remain part of attachment identity");
    assert.equal((await fetchMessageFiles([att], 1, { storage, fetchImpl: unavailable })).files.length, 0, "cache does not bypass byte caps");
    await assert.rejects(fetchMessageFiles([{ ...att, url: att.url + "?new" }], 1000, {
      storage: { load: () => null, save: () => { throw new Error("disk full"); } }, fetchImpl: async () => new Response(bytes),
    }), /disk full/, "archive failure must not silently send unarchived file content");
    ok("archive: attachment bytes deduplicate and survive expired URLs across restart, with limits enforced");

    const partialChat = archiveChat(archive, { channelId: "c", turnId: "partial" }, async (_messages, cbs) => {
      cbs?.onRequest?.({ messages: [], stream: true });
      cbs?.onReasoning?.("unfinished thought");
      throw new Error("connection lost");
    });
    await assert.rejects(partialChat([]), /connection lost/);
    const partial = records().filter((r) => r.scope.turnId === "partial");
    assert.ok(partial.some((r) => r.type === "model.failed"));
    assert.equal(archive.readData<{ reasoning: string }>(partial.find((r) => r.type === "model.progress")!).reasoning, "unfinished thought");
    ok("archive: failed generations retain parsed reasoning and failure identity");
  } finally {
    archive.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-archive-corrupt-"));
  try {
    const archive = new ConversationArchive(dir);
    archive.record("context.checkpoint", { channelId: "c" }, new ChannelContext().serialize());
    archive.record("test", {}, { preserved: true });
    archive.close();
    const journal = archiveJournalPath(dir);
    const original = fs.readFileSync(journal, "utf8");
    fs.writeFileSync(journal, original.replace('"seq":1', '"seq":2'));
    assert.throws(() => new ConversationArchive(dir), /corrupt/);
    assert.equal(fs.readFileSync(journal, "utf8"), original.replace('"seq":1', '"seq":2'), "complete corrupt records are never silently truncated");
    fs.writeFileSync(journal, original);
    const row = JSON.parse(original.split("\n")[0]) as ArchiveRecord;
    fs.writeFileSync(path.join(archiveSystemDirectory(dir), "checkpoints", `${row.data}.json`), "corrupt");
    assert.throws(() => new ConversationArchive(dir), /blob is corrupt/);
    ok("archive: journal and payload corruption fail closed without destroying evidence");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

{
  const messages = Array.from({ length: 251 }, (_, i) => ({ id: String(1000 + i) }));
  const seen: string[] = [];
  let fetches = 0;
  const newest = await captureCatchup("1000", async (before) => {
    fetches++;
    return messages.filter((m) => !before || BigInt(m.id) < BigInt(before)).slice(-100).reverse();
  }, (message) => { seen.push(message.id); });
  assert.equal(fetches, 3);
  assert.equal(seen.length, 250);
  assert.equal(new Set(seen).size, 250);
  assert.ok(!seen.includes("1000"));
  assert.equal(newest, "1250");
  const context = new ChannelContext();
  context.pushUser("Alice", "before shutdown", "1000", 1000, []);
  context.pushUser("Alice", "new trigger", "1251", 1251, []);
  const attachment = { url: "https://cdn.discordapp.com/attachments/a/b/file.txt", name: "file.txt", size: 10, contentType: "text/plain" };
  mergeDiscordHistory(context, seen.map((id) => ({
    id, content: `offline ${id}`, createdTimestamp: Number(id),
    author: { id: "user", bot: false, name: "Alice" },
    attachments: id === "1100" ? [attachment] : [],
  })), { botId: "bot", botName: "Glove" });
  assert.deepEqual(context.snapshot().flatMap((entry) => entry.ids), [...messages.map((m) => m.id), "1251"],
    "every offline page enters model context before the new trigger, in Discord order");
  assert.deepEqual(context.find("1100")?.attachments, [attachment]);
  assert.equal(context.find("1251")?.content, "new trigger");
  assert.equal(context.seeded, true);
  assert.equal(ChannelContext.restore(context.serialize()).length, 252);
  let firstRunFetches = 0;
  await captureCatchup(null, async () => { firstRunFetches++; return messages.slice(-100); }, () => {});
  assert.equal(firstRunFetches, 1, "first archive baseline is bounded");
  await assert.rejects(captureCatchup("1000", async () => messages.slice(-100), () => {}), /did not advance/);
  assert.equal(coveredDiscordCursor("1000", "1250", ["1200", "1100"]), "1099",
    "pending arrivals keep the durable cursor before the earliest uncommitted observation");
  assert.equal(coveredDiscordCursor("1250", "1200", []), "1250", "deleted newest messages do not regress coverage");
  ok("archive: offline catch-up paginates beyond 100 messages and rejects nonadvancing pages");

  const filtered = new ChannelContext();
  filtered.reset();
  const watermark = filtered.getClearedAt()!;
  filtered.pushUser("Alice", "live version", "10", watermark + 10, []);
  const observation = (id: string, content: string, authorId = "user"): MessageLike => ({
    id, content, createdTimestamp: watermark + Number(id), attachments: [],
    author: { id: authorId, bot: authorId === "bot", name: "Alice" },
  });
  mergeDiscordHistory(filtered, [observation("0", "before clear"), observation("10", "stale REST version"),
    observation("11", "retired"), observation("12", "pending"), observation("13", "🤔 *thinking*", "bot"),
    observation("14", "offline message")], {
    botId: "bot", botName: "Glove", acceptSeed: (id) => id !== "11" && id !== "12",
  });
  assert.deepEqual(filtered.snapshot().flatMap((entry) => entry.ids), ["10", "14"]);
  assert.equal(filtered.find("10")?.content, "live version");
  ok("history merge: clear watermarks, live versions, retired IDs, pending messages and bot UI remain protected");
}

{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "glove-context-cursor-"));
  let archive: ConversationArchive | undefined;
  try {
    archive = new ConversationArchive(directory, undefined, true);
    const context = new ChannelContext();
    context.pushUser("Alice", "oldest retained message", "100", 100, []);
    context.pushUser("Alice", "new trigger after missed messages", "300", 300, []);
    archive.record("context.checkpoint", { channelId: "c" }, context.serialize());
    archive.record("context.checkpoint", { channelId: "legacy" }, context.serialize());
    assert.equal(archive.catchupCursors().get("legacy"), "100", "JSON migration needs no observed Discord event to protect its gap");
    const cleared = new ChannelContext();
    cleared.reset();
    archive.record("context.checkpoint", { channelId: "cleared" }, cleared.serialize());
    assert.equal(archive.catchupCursors().get("cleared"),
      ((BigInt(cleared.getClearedAt()!) - 1_420_070_400_000n) << 22n).toString(),
      "an imported empty clear uses its watermark rather than a last-page baseline");
    archive.record("discord.message", { channelId: "c", messageId: "300" }, {});
    assert.equal(archive.catchupCursors().get("c"), "100", "legacy observed cursors cannot hide earlier gaps");
    archive.record("catchup.started", { channelId: "c" }, { after: "100" });
    archive.record("catchup.finished", { channelId: "c" }, { through: "300" });
    archive.record("discord.message", { channelId: "c", messageId: "600" }, {});
    archive.close();
    archive = new ConversationArchive(directory, undefined, true);
    assert.equal(archive.messageCursors().get("c"), "600");
    assert.equal(archive.catchupCursors().get("c"), "300", "gateway observations cannot advance durable REST coverage");
    archive.record("catchup.started", { channelId: "c" }, { after: "300" });
    archive.record("discord.message", { channelId: "c", messageId: "700" }, {});
    archive.close();
    archive = new ConversationArchive(directory);
    assert.equal(archive.catchupCursors().get("c"), "300", "a crash during refresh preserves its original boundary");
    archive.record("catchup.finished", { channelId: "c" }, { through: "700" });
    archive.close();
    archive = new ConversationArchive(directory, undefined, true);
    assert.equal(archive.catchupCursors().get("c"), "700");
    ok("archive: completed REST cursors survive warm/full recovery and never skip unfinished context gaps");
  } finally {
    archive?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-recover-turns-"));
  let archive = new ConversationArchive(dir);
  const makeStore = (): ChannelContextStore => {
    const store = new ChannelContextStore((channelId, context) => archive.record("context.checkpoint", { channelId }, context.serialize()));
    for (const [id, data] of archive.restoreContexts()) if (data) store.restore(id, data);
    return store;
  };
  try {
    let store = makeStore();
    store.get("c").pushUser("Alice", "do work", "trigger", 100, []);
    const scope = { channelId: "c", turnId: "interrupted", messageId: "trigger", attempt: 0, round: 0, purpose: "reply" as const };
    archive.record("turn.started", scope, { id: "trigger", chime: false });
    const calls = [{ id: "one", name: "echo", arguments: "{}" }, { id: "two", name: "echo", arguments: "{}" }];
    archive.record("model.finished", scope, { content: "raw narration", reasoning: "retained thought", toolCalls: calls });
    const observer = archiveTools(archive, scope);
    observer.started(calls[0], 0);
    observer.started(calls[1], 1);
    observer.finished({ role: "tool", name: "echo", toolCallId: "one", content: "completed before crash" }, 0);
    archive.close();
    archive = new ConversationArchive(dir);
    store = makeStore();
    assert.equal(recoverTurns(archive, store), 1);
    const entries = store.get("c").snapshot();
    assert.equal(entries[1].reasoning, "retained thought");
    assert.equal(entries[2].content, "completed before crash");
    assert.match(entries[3].content, /indeterminate.*restart/);
    assert.equal(entries[3].toolCallId, "two");
    assert.equal(archive.incomplete().tools.length, 1, "archive evidence remains indeterminate, never forged into a completed execution");
    const recovered = store.get("c").serialize();
    archive.close();
    archive = new ConversationArchive(dir);
    store = makeStore();
    assert.equal(recoverTurns(archive, store), 0);
    assert.deepEqual(store.get("c").snapshot(), ChannelContext.restore(recovered).snapshot(), "second restart does not duplicate recovered work");
    archive.record("turn.started", { ...scope, turnId: "checkpointed" }, {});
    store.get("c").appendTurn([], { content: "already recorded before crash", ids: [] }, "checkpointed");
    assert.equal(recoverTurns(archive, store), 0, "crash after checkpoint but before turn.finished stays idempotent");
    archive.record("turn.started", { ...scope, turnId: "cleared" }, {});
    archive.record("model.finished", { ...scope, turnId: "cleared" }, { content: "must not restore", toolCalls: [] });
    store.get("c").reset();
    assert.equal(recoverTurns(archive, store), 0);
    assert.equal(store.get("c").length, 0, "cleared trigger prevents resurrection");
    const deleted = store.get("gone");
    deleted.pushUser("Alice", "old", "old", 1, []);
    archive.record("channel.deleted", { channelId: "gone" }, {});
    store.clear("gone");
    deleted.setMeasuredTokens(10);
    assert.equal(archive.restoreContexts().get("gone"), null, "late turn accounting cannot resurrect a deleted channel");
    ok("archive: crash recovery restores completed work once, labels uncertain tools, and respects clears/deletions");
  } finally { archive.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-recover-chime-repair-"));
  let archive = new ConversationArchive(dir);
  try {
    const store = new ChannelContextStore();
    store.get("c").pushUser("Alice", "write once", "trigger", 100, []);
    const scope = { channelId: "c", turnId: "repair", messageId: "trigger", attempt: 0, round: 0 };
    archive.record("context.checkpoint", { channelId: "c" }, store.get("c").serialize());
    archive.record("turn.started", scope, { id: "trigger", chime: false });
    const decision = { id: "d", name: "chime", arguments: '{"respond":false}' };
    const write = { id: "w", name: "write", arguments: "{}" };
    let calls = 0;
    const chat = chimeReplyChat(archiveChat(archive, { ...scope, purpose: "reply-candidate" }, async () => {
      calls++;
      return { content: "", toolCalls: [decision, write] };
    }));
    const result = await chat([{ role: "user", content: "write once" }], undefined,
      [{ name: "write", description: "write", parameters: {} }]);
    archive.record("reply.accepted", { ...scope, purpose: "reply" }, result);
    const observer = archiveTools(archive, scope);
    observer.started(decision, 0);
    observer.finished({ role: "tool", name: "chime", toolCallId: "d", content: "decision retained" }, 0);
    observer.started(write, 1);
    observer.finished({ role: "tool", name: "write", toolCallId: "w", content: "saved once" }, 1);
    // Simulate a crash after the tool result, before the atomic turn checkpoint.
    archive.close();
    archive = new ConversationArchive(dir);
    const restored = new ChannelContextStore();
    for (const [id, data] of archive.restoreContexts()) if (data) restored.restore(id, data);
    assert.equal(recoverTurns(archive, restored), 1);
    const entries = restored.get("c").snapshot();
    assert.deepEqual(entries[1].toolCalls, [decision, write]);
    assert.equal(entries[2].toolCallId, "d");
    assert.equal(entries[3].toolCallId, "w");
    assert.equal(entries[3].content, "saved once");
    assert.equal(entries.filter(e => e.role === "tool").length, 2, "each real and chime call has one paired result");
    assert.equal(recoverTurns(archive, restored), 0);
    assert.equal(calls, 1, "recovery never replays model calls");
    assert.equal([...archive.records()].filter(r => r.type === "model.finished" && r.scope.purpose === "reply-candidate").length, 1,
      "the full mixed response remains in the durable archive");
    ok("archive: reply recovery retains chime and real calls with correctly paired results");
  } finally { archive.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-archive-http-"));
  const archive = new ConversationArchive(dir);
  const sse = 'data: {"choices":[{"delta":{"reasoning_content":"full thought","content":"hello 🌍","tool_calls":[{"index":0,"id":"tc","function":{"name":"echo","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n';
  const json = JSON.stringify({ choices: [{ message: { content: "json answer", reasoning_content: "json thought" } }] });
  let wireRequest = "";
  let brokenResponse: http.ServerResponse | undefined;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      wireRequest = body;
      if (req.url === "/json") { res.setHeader("Content-Type", "application/json"); res.end(json); }
      else if (req.url === "/broken") {
        brokenResponse = res;
        res.setHeader("Content-Type", "text/event-stream");
        res.write('data: {"choices":[{"delta":{"reasoning_content":"unfinished reasoning"}}]}\n\n');
      } else { res.setHeader("Content-Type", "text/event-stream"); res.end(sse); }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const mode of ["stream", "json", "broken"]) {
      const llm = new LlmClient({ apiUrl: `${base}/${mode}`, apiKey: "archive-test-secret-key", model: "test-model", stream: mode !== "json", timeoutMs: 5000 });
      const chat = archiveChat(archive, { channelId: "c", turnId: mode }, llm.chat.bind(llm));
      const pending = chat([{ role: "user", content: "exact input" }], { onReasoning: () => { if (mode === "broken") brokenResponse?.destroy(); } });
      if (mode === "broken") await assert.rejects(pending);
      else assert.equal((await pending).reasoning, mode === "stream" ? "full thought" : "json thought");
      const events = [...archive.records()].filter((r) => r.scope.turnId === mode);
      assert.deepEqual(archive.readData(events.find((r) => r.type === "model.request")!), JSON.parse(wireRequest));
      assert.ok(!events.some(r => r.type === "model.bytes"), "new captures omit SSE framing and raw body files");
      assert.ok(!("messages" in archive.readData<object>(events.find(r => r.type === "model.started")!)), "input is captured only once");
      if (mode === "broken") {
        const progress = archive.readData<{ reasoning: string }>(events.find(r => r.type === "model.progress")!);
        assert.equal(progress.reasoning, "unfinished reasoning");
      } else {
        const result = archive.readData<ChatResult>(events.find(r => r.type === "model.finished")!);
        assert.equal(result.content, mode === "stream" ? "hello 🌍" : "json answer");
        if (mode === "stream") assert.deepEqual(result.toolCalls, [{ id: "tc", name: "echo", arguments: "{}" }]);
      }
    }
    assert.ok(!fs.readFileSync(archiveJournalPath(dir)).includes("archive-test-secret-key"), "authorization headers are never archived");
    ok("archive: structured HTTP requests, parsed responses and failed stream reasoning survive without raw bytes or auth headers");
  } finally {
    archive.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

{
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "glove-archive-cli-"));
  const dir = path.join(parent, "archive");
  const archive = new ConversationArchive(dir);
  archive.record("discord.message", { channelId: "c", messageId: "1" }, { content: "export me" });
  archive.close();
  const cli = (...args: string[]): ReturnType<typeof spawnSync> => spawnSync(process.execPath, ["--import", "tsx", "src/archive-cli.ts", ...args], { encoding: "utf8" });
  try {
    const inspected = cli("inspect", dir);
    assert.equal(inspected.status, 0, String(inspected.stderr));
    assert.equal(JSON.parse(String(inspected.stdout)).lastSequence, 1);
    const exported = cli("export", dir, "--channel=c");
    assert.equal(exported.status, 0, String(exported.stderr));
    assert.equal(JSON.parse(String(exported.stdout)).payload.content, "export me");
    const folder = path.join(parent, "conversation");
    assert.equal(cli("export", dir, "--channel=c", `--output=${folder}`).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(archiveJournalPath(folder), "utf8")).payload.content, "export me");
    assert.notEqual(cli("export", dir, `--output=${folder}`).status, 0, "folder export cannot overwrite existing output");
    assert.notEqual(cli("migrate", dir).status, 0, "migration requires a separate output path");
    const migrated = path.join(parent, "migrated");
    const migration = cli("migrate", dir, `--output=${migrated}`);
    assert.equal(migration.status, 0, String(migration.stderr));
    assert.equal(JSON.parse(String(migration.stdout)).events, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(archiveSystemDirectory(migrated), "migration.json"), "utf8")).verified, true);
    assert.notEqual(cli("purge", dir).status, 0);
    assert.ok(fs.existsSync(dir), "purge without confirmation keeps archive intact");
    const locked = new ConversationArchive(dir);
    assert.notEqual(cli("purge", dir, "--confirm").status, 0);
    locked.close();
    fs.writeFileSync(path.join(parent, "chats.json"), "working context");
    assert.equal(cli("purge", dir, "--confirm").status, 0);
    assert.ok(!fs.existsSync(dir));
    assert.equal(fs.readFileSync(path.join(parent, "chats.json"), "utf8"), "working context");
    ok("archive CLI: inspect, JSONL/folder export and verified migration work; outputs refuse overwrite and purge requires confirmation and an idle writer");
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
}

// --------------------------------------------------- prompt prefix stability --
{
  const context = new ChannelContext();
  context.seeded = true;
  const attachment = { url: "https://cdn.discordapp.com/attachments/1/2/file.txt?ex=1&is=2&hm=old", name: "file.txt", size: 12, contentType: "text/plain" };
  const image = { ...attachment, url: "https://cdn.discordapp.com/attachments/1/2/img.png", name: "img.png", contentType: "image/png" };
  context.pushUser("Alice", "read these", "1", 1, [attachment, image]);
  let downloads = 0;
  const opts = {
    systemPrompt: "unchanged master", maxMessages: 1,
    enableImages: true, imagesMaxBytes: 1024, enableFileContents: true, fileContentsMaxBytes: 1024,
    imageFetch: async () => { downloads++; return new Response("image bytes"); },
    fileFetch: async () => { downloads++; return new Response("file contents"); },
  };
  const original = await contextToMessages(context, opts);
  assert.equal(downloads, 2);
  context.appendTurn([{
    content: "checking", ids: [], calls: [{ id: "call", name: "echo", arguments: "{}" }],
    results: [{ name: "echo", toolCallId: "call", content: "result" }],
  }], { content: "done", ids: [] });
  context.pushUser("Bob", "continue", "2", 2, []);
  assert.deepEqual((await contextToMessages(context, opts)).slice(0, original.length), original, "tool entries and arrivals cannot age attachments out of a rendered prefix");
  assert.equal(downloads, 2, "rendered attachments need no further downloads");
  assert.ok(context.estimateTokens(opts.systemPrompt, 1, 1024) >= 1000, "retained image still counts outside the admission window");
  const restored = ChannelContext.restore(JSON.parse(JSON.stringify(context.serialize())));
  restored.setMeasuredTokens(321);
  const epoch = restored.getMeasurementEpoch();
  const refreshedAttachments = [{ ...attachment, url: attachment.url.replace("ex=1&is=2&hm=old", "ex=3&is=4&hm=new") }, image];
  assert.equal(syncMessageUpdate(restored, { id: "1", content: "read these", attachments: refreshedAttachments }, "bot", "Glove"), false,
    "CDN signature refreshes do not interrupt model attempts as semantic activity");
  assert.equal(restored.getMeasurementEpoch(), epoch);
  assert.equal(restored.getMeasuredTokens(), 321);
  assert.deepEqual(restored.find("1")?.attachments, refreshedAttachments, "updated CDN metadata still persists");
  const unavailable = async (): Promise<Response> => { throw new Error("CDN unavailable"); };
  assert.deepEqual((await contextToMessages(restored, { ...opts, imageFetch: unavailable, fileFetch: unavailable })).slice(0, original.length), original,
    "restart and signed-URL refresh preserve exact attachment parts even without the CDN");
  assert.deepEqual((await contextToMessages(restored, { ...opts, maxMessages: 500 })).slice(0, original.length), original, "changing admission size does not rewrite existing history");
  // A genuinely replaced attachment is rendered under the current limits.
  restored.updateAttachments("1", [{ ...attachment, url: "https://cdn.discordapp.com/attachments/1/3/new.txt" }]);
  const changed = await contextToMessages(restored, { ...opts, maxMessages: 500 });
  assert.equal(typeof changed[1].content, "string");
  assert.match(String(changed[1].content), /file contents/);
  const limited = await contextToMessages(restored, { ...opts, maxMessages: 500, fileContentsMaxBytes: 1 });
  assert.match(String(limited[1].content), /exceeds/);
  assert.doesNotMatch(String(limited[1].content), /file contents/);
  const disabled = await contextToMessages(restored, { ...opts, enableImages: false, enableFileContents: false });
  assert.equal(disabled[1].content, `${dayMarker(1)}\n${timeLabel(1)} Alice: read these`, "disabling features invalidates cached parts");
  restored.updateAttachments("1", []);
  assert.equal((await contextToMessages(restored, opts))[1].content, `${dayMarker(1)}\n${timeLabel(1)} Alice: read these`, "removed attachments do not survive in the prompt");
  assert.equal(restored.find("1")!.attachmentPrompt!.images.length, 0);
  ok("prompt prefix: attachment admission, limits, URL refresh, edits and restart remain consistent");

  const failed = new ChannelContext();
  failed.pushUser("Alice", "file", "3", 3, [attachment]);
  const failure = await contextToMessages(failed, { ...opts, fileFetch: unavailable });
  assert.match(String(failure[1].content), /not sent: download failed — retrying next turn/, "a transient failure says it will be retried");
  // The result is left unfrozen: the next turn downloads again, so a CDN blip
  // costs one turn instead of the entry's whole life.
  assert.equal(failed.find("3")?.attachmentPrompt, undefined, "a transient failure leaves the result unfrozen");
  const recovered = await contextToMessages(failed, opts);
  assert.match(String(recovered[1].content), /file contents/, "the retry delivers the attachment on the next turn");
  assert.notEqual(recovered[1].content, failure[1].content, "the recovered render replaces the failure note");
  ok("prompt prefix: a transient attachment failure retries instead of freezing");

  // A permanent verdict does freeze, and states its true reason: a 404 URL
  // will not heal, and re-fetching it every turn would be pure waste.
  const gone = new ChannelContext();
  gone.pushUser("Alice", "file", "5", 5, [attachment]);
  const notFound = await contextToMessages(gone, { ...opts, fileFetch: async () => new Response("gone", { status: 404 }) });
  assert.match(String(notFound[1].content), /not sent: download failed \(HTTP 404\)\]/, "a permanent failure states its reason and promises nothing");
  assert.ok(gone.find("5")?.attachmentPrompt, "a permanent verdict freezes");
  assert.deepEqual(await contextToMessages(gone, opts), notFound, "a frozen verdict does not rewrite prior context");
  ok("prompt prefix: a permanent attachment failure freezes with its true reason");
  const race = new ChannelContext();
  race.pushUser("Alice", "file", "4", 4, [attachment]);
  await contextToMessages(race, { ...opts, fileFetch: async () => {
    race.reset();
    return new Response("late bytes");
  } });
  assert.equal(race.length, 0, "a late attachment download cannot resurrect cleared entries");
  const replaced = new ChannelContext();
  replaced.pushUser("Alice", "file", "5", 5, [attachment]);
  await contextToMessages(replaced, { ...opts, fileFetch: async () => {
    replaced.updateAttachments("5", []);
    return new Response("stale bytes");
  } });
  assert.equal(replaced.find("5")!.attachmentPrompt, undefined, "stale downloaded bytes cannot be pinned onto replacement metadata");
  assert.equal((await contextToMessages(replaced, opts))[1].content, `${dayMarker(5)}\n${timeLabel(5)} Alice: file`);
  ok("prompt prefix: failed downloads stay stable and late results cannot restore cleared or replaced attachments");
}

{
  const context = new ChannelContext();
  context.seeded = true;
  context.pushUser("Alice", "calculate", "1", 1, []);
  const opts = { systemPrompt: "master", maxMessages: 10, enableImages: false, imagesMaxBytes: 1024, enableFileContents: false, fileContentsMaxBytes: 1024 };
  const messages = await contextToMessages(context, opts);
  const call = { id: "call", name: "echo", arguments: "{}" };
  const raw = "  Calculating $x^2$ for <@bot>  ";
  const final = "  Result: $x^2$  ";
  const rounds: ToolRound[] = [];
  let requests = 0;
  await runToolTurn(messages, {
    registry: new ToolRegistry().register({ name: "echo", description: "", parameters: {} }, async () => "4"),
    maxRounds: 2,
    chat: async () => ++requests === 1
      ? { content: raw, reasoning: "reasoning", toolCalls: [call] }
      : { content: final, toolCalls: [] },
    onRoundComplete: (round) => { rounds.push(round); },
  });
  const displayed = sanitizeForDiscord(raw).trim();
  const displayedFinal = sanitizeForDiscord(final).trim();
  recordTurn("turn", context, rounds, [{ messageIds: ["round"], text: displayed, chunks: [displayed] }],
    { messageIds: ["final"], text: displayedFinal, chunks: [displayedFinal] }, undefined, final);
  const expected = [...messages, { role: "assistant", content: final }];
  assert.deepEqual(await contextToMessages(context, opts), expected, "the next turn retains the exact tool-round request and raw final answer");
  const restored = ChannelContext.restore(JSON.parse(JSON.stringify(context.serialize())));
  syncMessageUpdate(restored, { id: "round", content: displayed, attachments: [] }, "bot", "Bot");
  syncMessageUpdate(restored, { id: "final", content: displayedFinal, attachments: [] }, "bot", "Bot");
  assert.deepEqual(await contextToMessages(restored, opts), expected, "Discord settle echoes and restart cannot replace raw model text");
  syncMessageUpdate(restored, { id: "round", content: "edited <@bot>", attachments: [] }, "bot", "Bot");
  assert.equal(restored.find("round")!.modelContent, undefined);
  // A real edit is marked: the model must be able to tell the text it is
  // reading is not the text an earlier turn reasoned about.
  const edited = (await contextToMessages(restored, opts))[2].content as string;
  assert.ok(edited.startsWith("edited @Bot\n[edited "), `the edit is marked: ${JSON.stringify(edited)}`);
  const chunked = restored.pushAssistant("displayed", ["a", "b"], ["first", "second"], { modelContent: "original raw answer" });
  syncMessageUpdate(restored, { id: "b", content: "second", attachments: [] }, "bot", "Bot");
  assert.equal(chunked.modelContent, "original raw answer");
  syncMessageUpdate(restored, { id: "b", content: "changed", attachments: [] }, "bot", "Bot");
  assert.equal(chunked.modelContent, undefined);
  assert.equal(chunked.content, "first\nchanged");
  restored.removeById("round");
  assert.ok(!restored.snapshot().some((entry) => entry.toolCallId === "call"), "real deletions still remove the full tool group");
  ok("prompt prefix: raw model narration and answers survive delivery formatting, echoes and restart while real edits still apply");
}

{
  const context = new ChannelContext();
  context.seeded = true;
  context.pushUser("Alice", "old", "1", 1, []);
  context.pushUser("Alice", "recent", "2", 2, []);
  context.setMeasuredTokens(1000);
  const tokens = new TurnTokens();
  let summaries = 0;
  const opts = {
    botId: "bot", botName: "Bot", systemPrompt: "master", maxMessages: 10,
    enableImages: false, imagesMaxBytes: 1024, enableFileContents: false, fileContentsMaxBytes: 1024,
    maxTokens: 100, keepMessages: 1,
    summarize: async (messages: ChatMessage[]): Promise<string> => {
      summaries++;
      return (await tokens.track(async () => ({ content: "summary", toolCalls: [], usage: { input: 1000, output: 5, cachedInput: 900 } }), context)(messages)).content;
    },
  };
  const channel = {} as GuildTextBasedChannel;
  const compacted = await buildChannelContext(channel, context, "2", opts);
  assert.equal(context.getSummary(), "summary", "usage reporting does not invalidate the summarizer's revision guard");
  assert.equal(context.getMeasuredTokens(), null, "pre-compaction usage is forgotten");
  await tokens.track(async () => ({ content: "reply", toolCalls: [], usage: { input: 20, output: 2, cachedInput: 10 } }), context)(compacted!);
  assert.equal(context.getMeasuredTokens(), 20);
  assert.equal(tokens.peakInput, 1000, "cost accounting retains the old peak without reassigning it to current history");
  context.pushUser("Bob", "again", "3", 3, []);
  await buildChannelContext(channel, context, "3", opts);
  assert.equal(summaries, 1, "the old peak cannot cause another compaction next turn");
  assert.equal(tokens.cachedInput, 910);
  assert.equal(tokens.cacheReportedInput, 1020);
  assert.equal(tokens.cacheCalls, 2);
  // A late measurement from an obsolete prompt must not survive destructive changes.
  for (const mutation of [() => context.reset(), () => context.emergencyShrink("3", 10, "", 10), () => context.updateContent("3", "edited")]) {
    if (!context.has("3")) context.pushUser("Bob", "again", "3", 3, []);
    let finish!: (result: ChatResult) => void;
    const pending = tokens.track(() => new Promise<ChatResult>((resolve) => { finish = resolve; }), context)([]);
    mutation();
    finish({ content: "stale", toolCalls: [], usage: { input: 9999, output: 1 } });
    await pending;
    assert.equal(context.getMeasuredTokens(), null);
  }
  assert.equal(tokens.cacheCalls, 2, "unknown cache counts are not counted as zero cache hits");
  const other = new ChannelContext();
  await tokens.track(async () => ({ content: "other", toolCalls: [], usage: { input: 8000, output: 1 } }), other)([]);
  assert.equal(context.getMeasuredTokens(), null, "another channel's usage cannot contaminate this channel");
  await tokens.track(async () => ({ content: "no usage", toolCalls: [] }), other)([]);
  assert.equal(other.getMeasuredTokens(), null, "missing usage falls back to an estimate instead of stale usage");
  ok("prompt prefix: compaction and stale-request measurements cannot trigger repeated shrink or contaminate other channels");
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-prefix-recovery-"));
  let archive = new ConversationArchive(dir);
  try {
    const context = new ChannelContext();
    context.pushUser("Alice", "calculate", "trigger", 1, []);
    archive.record("context.checkpoint", { channelId: "c" }, context.serialize());
    const scope = { channelId: "c", turnId: "raw-turn", messageId: "trigger", attempt: 0, round: 0, purpose: "reply" as const };
    archive.record("turn.started", scope, {});
    const raw = "  $x^2$  ";
    const calls = [{ id: "c1", name: "echo", arguments: "{}" }];
    archive.record("model.finished", scope, { content: raw, toolCalls: calls });
    const observer = archiveTools(archive, scope);
    observer.started(calls[0], 0);
    observer.finished({ role: "tool", name: "echo", toolCallId: "c1", content: "4" }, 0);
    const posted = { messageIds: ["posted"], text: "x²", chunks: ["x²"] };
    archive.record("round.finished", scope, { delivery: posted });
    archive.record("discord.delivery", scope, { raw, posted: { ...posted, messageIds: ["final"] } });
    archive.close();
    archive = new ConversationArchive(dir);
    const store = new ChannelContextStore();
    store.restore("c", archive.restoreContexts().get("c")!);
    assert.equal(recoverTurns(archive, store), 1);
    const recovered = store.get("c");
    const msgs = await contextToMessages(recovered, { systemPrompt: "", maxMessages: 10, enableImages: false, imagesMaxBytes: 1024, enableFileContents: false, fileContentsMaxBytes: 1024 });
    assert.equal(msgs[1].content, raw);
    assert.equal(msgs[3].content, raw);
    assert.equal(recovered.find("posted")!.content, "x²", "delivery text remains available for edit tracking");
    assert.equal(recoverTurns(archive, store), 0, "recovery still happens once");
    ok("prompt prefix: crash recovery retains raw round/final text separately from formatted Discord delivery");
  } finally { archive.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

// Channel identity labels make a multi-channel chats.json unambiguous to tool readers.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-channel-identity-"));
  const opts = { systemPrompt: "master", maxMessages: 10, enableImages: false, imagesMaxBytes: 1024, enableFileContents: false, fileContentsMaxBytes: 1024 };
  try {
    const persistence = new ChatPersistence(path.join(dir, "chats.json"));
    const archive = new ConversationArchive(path.join(dir, "archive"));
    try {
      const store = new ChannelContextStore((id, context) => {
        persistence.save(id, context);
        archive.record("context.checkpoint", { channelId: id }, context.serialize());
      });
      for (const [id, guildId, guildName, text] of [["101", "201", "Server A", "alpha history"], ["102", "202", "Server B", "beta history"]]) {
        const context = store.get(id);
        context.seeded = true;
        context.pushUser("Alice", text, `message-${id}`, 1, []);
        refreshChannelIdentity(context, { id, name: "general", guildId, guild: { name: guildName } } as GuildTextBasedChannel);
        const request = await contextToMessages(context, opts);
        assert.equal(request[0].content, "master", "the master prompt stays unchanged");
        assert.equal(request[1].role, "user", "the channel identity is a user message (only the first system message stays system)");
        assert.deepEqual(request[1].metadata, { sourceRole: "system", kind: "channel-identity" });
        assert(String(request[1].content).includes(`channels["${id}"]`));
        assert(String(request[1].content).includes(guildName));
        assert.equal(request[2].content, `${dayMarker(1)}\n${timeLabel(1)} Alice: ${text}`);
        assert.equal(prefixEndIndex(context, opts, `message-${id}`), 3, "identity is counted in trigger indices");
        const restored = ChannelContext.restore(context.serialize());
        assert.deepEqual(await contextToMessages(restored, opts), request);
      }
      await persistence.flush();
      const saved = persistence.load();
      assert.deepEqual(saved.get("101")!.channel, { id: "101", name: "general", guildId: "201", guildName: "Server A" });
      assert.equal(saved.get("102")!.channel!.guildName, "Server B");
      assert(!JSON.stringify(saved.get("101")).includes("beta history"));
      assert(!JSON.stringify(saved.get("102")).includes("alpha history"));
      const durable = archive.restoreContexts().get("101")!;
      assert.deepEqual(durable.channel, saved.get("101")!.channel, "archive checkpoints carry the same identity");
      const first = store.get("101");
      first.setMeasuredTokens(500);
      const epoch = first.getMeasurementEpoch();
      refreshChannelIdentity(first, { id: "101", name: "renamed", guildId: "201", guild: { name: "Server A renamed" } } as GuildTextBasedChannel);
      assert.equal(first.getMeasuredTokens(), null);
      assert(first.getMeasurementEpoch() > epoch);
      const revision = first.getRevision();
      refreshChannelIdentity(first, { id: "101", name: "renamed", guildId: "201", guild: { name: "Server A renamed" } } as GuildTextBasedChannel);
      assert.equal(first.getRevision(), revision, "unchanged labels do not mutate the prompt");
      first.pushUser("Bob", "recent", "recent", 2, []);
      await first.compact(1, async () => "older alpha summary", "recent");
      const identityAfterCompaction = (await contextToMessages(first, opts))[1];
      assert.equal(identityAfterCompaction.role, "user", "identity survives compaction");
      assert.deepEqual(identityAfterCompaction.metadata, { sourceRole: "system", kind: "channel-identity" });
      first.emergencyShrink("recent", 1, "", 10);
      assert.equal(first.getChannelIdentity()!.name, "renamed");
      first.reset();
      assert.equal(first.length, 0);
      assert.equal(first.getChannelIdentity()!.name, "renamed", "clear resets history, not channel ownership");
      const mismatch = new ChannelContextStore();
      mismatch.restore("102", saved.get("101")!);
      assert.equal(mismatch.get("102").getChannelIdentity(), undefined, "a mismatched stored identity cannot override its enclosing key");
      const legacy = { ...saved.get("101")!, channel: undefined };
      assert.equal(ChannelContext.restore(legacy).getChannelIdentity(), undefined, "legacy stores remain readable");
      assert.equal(ChannelContext.restore(legacy).length, 1);
      // An exchange persisted with the system role before the conversion
      // renders as a user message carrying the provenance metadata.
      const legacyExchange = ChannelContext.restore({
        seeded: true, summary: null, measuredTokens: null, clearedAt: null,
        entries: [
          { role: "user", content: "before the exchange", ids: ["lx"], ts: 1 },
          { role: "system", content: "Decision complete: no reply to this message.", ids: [], ts: 2, exchangeId: "lx-ex" },
        ],
      });
      const legacyRequest = await contextToMessages(legacyExchange, opts);
      assert.equal(legacyRequest.at(-1)?.role, "user", "a pre-conversion system entry renders as a user message");
      assert.deepEqual(legacyRequest.at(-1)?.metadata, { sourceRole: "system", kind: "chime-exchange" });
      ok("channel identity: duplicate names, file/archive persistence, prompt indices, renames, compaction, clear and legacy restore");
    } finally { archive.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Unified chime history retains the exact decision request prefix and complete groups.
{
  const opts = { systemPrompt: "  master\n", maxMessages: 10, enableImages: false, imagesMaxBytes: 1024, enableFileContents: false, fileContentsMaxBytes: 1024 };
  for (const respond of [false, true]) {
    const context = new ChannelContext();
    context.seeded = true;
    context.pushUser("Alice", "hello", "1", 1, []);
    let request: ChatMessage[] = [];
    let exchange: ChatMessage[] = [];
    let attempts = 0;
    const prefix = await contextToMessages(context, opts);
    const decision = await decideChime(async (messages) => {
      request = structuredClone(messages);
      if (++attempts === 1) return { content: "unusable", toolCalls: [] };
      return { content: "", reasoning: "  decision reasoning  ", toolCalls: [{ id: "decision", name: "chime", arguments: JSON.stringify({ respond, reason: "because" }) }] };
    }, prefix, undefined, undefined, undefined, "Prefer joining when a reply would help.", chimeTools([]), (messages) => {
      exchange = messages;
      context.appendExchange(messages, "exchange");
    });
    assert.equal(decision?.respond, respond);
    const retained = await contextToMessages(context, opts);
    assert.deepEqual(JSON.parse(JSON.stringify(retained.slice(0, request.length))), JSON.parse(JSON.stringify(request)),
      "reply extends the exact successful decision request, including repair instructions");
    assert.equal(retained[request.length].reasoningContent, "  decision reasoning  ");
    assert.equal(retained[request.length + 1].toolCallId, "decision");
    context.appendExchange(exchange, "exchange");
    assert.equal(context.length, retained.length - 1, "exchange restoration is idempotent");
    const restored = ChannelContext.restore(JSON.parse(JSON.stringify(context.serialize())));
    assert.deepEqual(await contextToMessages(restored, opts), retained, "system instructions, calls, results and reasoning survive restart");
    const timestamp = restored.snapshot()[1].ts;
    restored.seedFrom([{ role: "user", id: "2", ts: timestamp, content: "new", name: "Bob", attachments: [] }]);
    assert.deepEqual((await contextToMessages(restored, opts)).slice(0, retained.length), retained,
      "catch-up cannot insert a user message inside a decision exchange");
    const compacted = await restored.compact(3, async () => "summary");
    assert.equal(compacted.ok, true);
    assert.deepEqual(restored.snapshot().map((entry) => entry.role), ["user"], "compaction folds the whole exchange, including continuation instruction");
    context.pushUser("Bob", "new", "2", Date.now(), []);
    context.emergencyShrink("2", 1, "", 10);
    assert.deepEqual(context.snapshot().map((entry) => entry.role), ["user"], "overflow leaves no orphaned decision instruction or result");
    context.reset();
    assert.equal(context.length, 0);
  }
  let accepted = 0;
  await assert.rejects(decideChime(async () => { throw new InterruptedError(); }, [], undefined, undefined,
    undefined, undefined, chimeTools([]), () => { accepted++; }), InterruptedError);
  await decideChime(async () => { throw new Error("endpoint unavailable"); }, [], undefined, undefined,
    undefined, undefined, chimeTools([]), () => { accepted++; });
  assert.equal(accepted, 0, "interrupted and invalid decisions cannot enter history");
  ok("chime history: YES/NO repairs preserve exact prefixes through restart, catch-up, compaction, overflow and clear");
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-chime-history-"));
  let archive = new ConversationArchive(dir);
  try {
    for (const channelId of ["journal", "checkpoint", "trimmed"]) {
      const checkpoint = channelId !== "journal";
      const context = new ChannelContext();
      context.pushUser("Alice", "hello", "trigger", 1, []);
      const scope = { channelId, turnId: channelId, messageId: "trigger", attempt: 0 };
      archive.record("context.checkpoint", { channelId }, context.serialize());
      archive.record("turn.started", scope, { id: "trigger", chime: true });
      await decideChime(async () => ({ content: "", toolCalls: [{ id: "d", name: "chime", arguments: '{"respond":false,"reason":"quiet"}' }] }),
        [{ role: "user", content: "Alice: hello" }], undefined, undefined, undefined, undefined, chimeTools([]), (messages) => {
          archive.record("chime.accepted", scope, { exchangeId: channelId, messages });
          if (checkpoint) {
            context.appendExchange(messages, channelId);
            if (channelId === "trimmed") context.emergencyShrink("trigger", 1, "", 10);
            archive.record("context.checkpoint", { channelId }, context.serialize());
          }
        });
    }
    archive.close();
    archive = new ConversationArchive(dir);
    const restored = new ChannelContextStore();
    for (const [id, data] of archive.restoreContexts()) if (data) restored.restore(id, data);
    assert.equal(recoverTurns(archive, restored), 2);
    for (const channelId of ["journal", "checkpoint"]) {
      const entries = restored.get(channelId).snapshot();
      assert.deepEqual(entries.map((entry) => entry.role), ["user", "user", "assistant", "tool", "user"], "exchange instructions persist as user messages");
      assert.deepEqual(entries[1].metadata, { sourceRole: "system", kind: "chime-decision" });
      assert.deepEqual(entries[4].metadata, { sourceRole: "system", kind: "chime-result" });
      assert.equal(entries[3].toolCallId, "d");
      assert.equal(restored.get(channelId).has("trigger"), true);
    }
    assert.deepEqual(restored.get("trimmed").snapshot().map((entry) => entry.role), ["user"], "recovery cannot resurrect a deliberately trimmed exchange");
    assert.equal(recoverTurns(archive, restored), 0);
    ok("chime history: crash recovery restores NO decisions once with or without their atomic checkpoint");
  } finally { archive.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

// A fresh prompt after tool-time activity continues from saved results without replay.
{
  const context = new ChannelContext();
  context.pushUser("Alice", "write", "trigger", 1, []);
  const activity = new AbortController();
  let executions = 0;
  const registry = new ToolRegistry().register({ name: "write", description: "", parameters: {} }, async () => {
    executions++;
    context.pushUser("Bob", "new context", "new", 2, []);
    activity.abort();
    return "saved exactly once";
  });
  const rounds: ToolRound[] = [];
  await assert.rejects(runToolTurn([{ role: "user", content: "Alice: write" }], {
    registry, maxRounds: 2, signal: activity.signal, interruptSignal: activity.signal,
    chat: async () => ({ content: "writing", toolCalls: [{ id: "write", name: "write", arguments: "{}" }] }),
    onRoundComplete: (round) => { rounds.push(round); },
  }), /completed tool results were retained/);
  recordTurn("turn:attempt:0", context, rounds, [null], null);
  const messages = await contextToMessages(context, { systemPrompt: "", maxMessages: 10, enableImages: false,
    imagesMaxBytes: 1024, enableFileContents: false, fileContentsMaxBytes: 1024 });
  const outcome = await runToolTurn(messages, { registry, maxRounds: 1, chat: async (updated) => {
    assert.ok(updated.some((entry) => String(entry.content).includes("Bob: new context")));
    assert.ok(updated.some((entry) => entry.role === "tool" && entry.content === "saved exactly once"));
    return { content: "updated answer", toolCalls: [] };
  } });
  assert.equal(outcome.content, "updated answer");
  assert.equal(executions, 1);
  ok("activity: updated prompts continue from retained tool results without executing the old calls again");
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-retained-attempt-"));
  const archive = new ConversationArchive(dir);
  try {
    const store = new ChannelContextStore();
    const context = store.get("c");
    context.pushUser("Alice", "write", "trigger", 1, []);
    const scope = { channelId: "c", turnId: "turn", messageId: "trigger", attempt: 0, round: 0, purpose: "reply" as const };
    archive.record("turn.started", scope, {});
    const call = { id: "w", name: "write", arguments: "{}" };
    archive.record("reply.accepted", scope, { content: "writing", toolCalls: [call] });
    const observer = archiveTools(archive, scope);
    observer.started(call, 0);
    const result = { role: "tool" as const, name: "write", toolCallId: "w", content: "saved" };
    observer.finished(result, 0);
    recordTurn("turn:attempt:0", context, [{ content: "writing", calls: [call], results: [result] }], [null], null);
    archive.record("context.checkpoint", { channelId: "c" }, context.serialize());
    archive.record("reply.accepted", { ...scope, attempt: 1 }, { content: "fresh final", toolCalls: [] });
    assert.equal(recoverTurns(archive, store), 1);
    assert.equal(context.snapshot().filter((entry) => entry.role === "tool").length, 1, "recovery skips tool rounds checkpointed by an earlier attempt");
    assert.equal(context.snapshot().at(-1)!.content, "fresh final");
    assert.equal(recoverTurns(archive, store), 0);
    ok("archive: continuing an interrupted turn cannot duplicate retained rounds during recovery");
  } finally { archive.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-ui-"));
  const archive = new ConversationArchive(dir);
  const scope = { requestId: "request-1", channelId: "channel-1", purpose: "reply" as const };
  const request = { model: "test", messages: [{ role: "user", content: "<script>alert('x')</script>" }], stream: true };
  archive.record("model.started", scope, {});
  archive.record("model.request", scope, request);
  archive.record("model.status", scope, { status: 200 });
  const raw = Buffer.from('data: {"choices":[{"delta":{"content":"Hello 🌎"}}]}\n\ndata: [DONE]\n\n');
  const split = raw.indexOf(Buffer.from("🌎")) + 1;
  for (const bytes of [raw.subarray(0, split), raw.subarray(split)]) {
    archive.record("model.bytes", scope, { blob: archive.putBlob(bytes), size: bytes.length });
  }
  const server = await startInspector(dir, 0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const page = await fetch(base);
    assert.equal(page.status, 200);
    assert.ok(page.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
    const html = await page.text();
    assert.ok(html.includes("API Inspector"));
    assert.ok(!html.includes(request.messages[0].content), "archived model text is never interpolated into HTML");
    const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1];
    new Script(script); // Check the actual browser script's syntax, including template escapes.
    // Exercise the shipped feed renderer and live-update logic without a browser dependency.
    class UiNode {
      textContent = "";
      children: UiNode[] = [];
      dataset: Record<string, string> = {};
      open = false;
      checked = true;
      hidden = false;
      disabled = false;
      value = "";
      scrollTop = 0;
      scrollHeight = 100;
      clientHeight = 100;
      offsetTop = 0;
      offsetHeight = 100;
      className = "";
      constructor(readonly tag = "div") {}
      append(...nodes: UiNode[]): void { this.children.push(...nodes); }
      replaceChildren(...nodes: UiNode[]): void {
        this.children = nodes;
        if (this === elements.get("entries")) {
          nodes.forEach((n, i) => { n.offsetTop = i * 100; });
          element("feed").scrollHeight = Math.max(100, nodes.length * 100);
        }
      }
      querySelectorAll(selector: string): UiNode[] {
        return this.children.flatMap(n => [...(n.tag === selector ? [n] : []), ...n.querySelectorAll(selector)]);
      }
    }
    const elements = new Map<string, UiNode>();
    const element = (id: string): UiNode => {
      if (!elements.has(id)) elements.set(id, new UiNode());
      return elements.get(id)!;
    };
    element("prompts").checked = false;
    const browser = {
      document: { getElementById: element, createElement: (tag: string) => new UiNode(tag), hidden: false },
      fetch: (_url: string): Promise<unknown> => new Promise(() => {}),
      setInterval: () => {}, setTimeout: () => {}, clearTimeout: () => {},
    };
    const partial = 'data: {"choices":[{"delta":{"reasoning_content":"Thinking", "tool_calls":[{"index":0,"id":"call-1","function":{"name":"web_search","arguments":"{\\\"q\\\": "}}]}}]}\n\n'
      + 'data: {"choices":[{"delta":{"content":"Hello", "tool_calls":[{"index":0,"function":{"arguments":"\\\"cats\\\"}"}}]}}]}\n\n'
      + 'data: {"choices":';
    new Script(script + `
      function fixture(id, events, state = 'finished', updated = 1, channelId = 'c') {
        return { id, scope: { channelId, purpose: 'reply' }, time: '2026-10-03T00:00:00Z', events, state, updated, rawResponse: '' };
      }
      const legacy = fixture('legacy', [], 'pending');
      legacy.rawResponse = ${JSON.stringify(partial)};
      $('entries').replaceChildren(drawEntry(legacy));
    `).runInNewContext(browser);
    const visibleText = (n: UiNode): string => n.textContent + n.children.map(visibleText).join(" ");
    for (const text of ["Thinking", "Hello", "web_search", "cats"]) assert.ok(visibleText(element("entries")).includes(text));
    assert.ok(html.includes('id="feed"') && html.includes('id="bottom"') && html.includes('id="follow"'));
    assert.ok(!html.includes('id="list"') && !html.includes('data-view=') && !html.includes('class="panel"'));
    new Script(`
      const requestEvent = { type: 'model.request', data: { messages: [
        { role: 'system', content: 'Master instructions' },
        { role: 'user', content: [{ type: 'text', text: 'Read this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,PRIVATE_IMAGE_BYTES' } }] },
        { role: 'assistant', content: '', reasoning_content: 'A plan', tool_calls: [{ id: 'search-call', function: { name: 'web_search', arguments: '{"q":"cats"}' } }] },
        { role: 'tool', tool_call_id: 'search-call', content: 'Search found cats' }
      ] } };
      const first = fixture('first', [requestEvent, { type: 'model.finished', data: { content: 'Done', reasoning: 'Thinking', toolCalls: [] } }]);
      details.set(first.id, first); items = [first]; rendered.clear(); renderFeed();
    `).runInNewContext(browser);
    const input = visibleText(element("entries"));
    for (const text of ["Read this", "Image attached", "A plan", "web_search", "cats", "Tool result", "Search found cats", "Done"]) assert.ok(input.includes(text));
    assert.ok(!input.includes("PRIVATE_IMAGE_BYTES") && !input.includes("Master instructions"));
    const groups = element("entries").querySelectorAll("section").concat(element("entries").querySelectorAll("details"));
    for (const kind of ["user", "reasoning", "tools", "tool-result", "response"]) assert.ok(groups.some(n => n.dataset.kind === kind), "explicit feed group: " + kind);
    const toolResult = groups.find(n => n.dataset.kind === "tool-result")!;
    assert.ok(visibleText(toolResult).includes("Tool result · web_search"), "tool results identify their originating call");
    assert.ok(visibleText(toolResult).includes("Search found cats"));
    const response = groups.find(n => n.dataset.kind === "response")!;
    assert.ok(visibleText(response).includes("Assistant response") && visibleText(response).includes("Done"));
    assert.ok(!visibleText(response).includes("Thinking"), "reasoning is outside the response group");
    assert.ok(!visibleText(toolResult).includes("A plan"), "tool results do not mix with reasoning");
    assert.ok(groups.filter(n => n.tag === "details").every(n => !n.open), "completed inputs, reasoning and tool results start collapsed");
    assert.equal(response.tag, "section", "assistant responses always stay visible");
    new Script(`
      const phase = fixture('phase', [
        { type: 'model.request', data: { messages: [{ role: 'user', content: 'A question' }] } },
        { type: 'model.progress', data: { content: '', reasoning: 'Working on it', toolCalls: [] } }
      ], 'pending', 1);
      function phaseGroup(kind) { return $('entries').querySelectorAll('details').find(d => d.dataset.kind === kind); }
      items = [phase]; details.set(phase.id, phase); rendered.clear(); renderFeed();
    `).runInNewContext(browser);
    const phaseGroup = (kind: string): UiNode => element("entries").querySelectorAll("details").find(n => n.dataset.kind === kind)!;
    assert.equal(phaseGroup("reasoning").open, true, "reasoning stays open while it is the active stream");
    assert.equal(phaseGroup("user").open, false, "already complete input is collapsed even while the model runs");
    phaseGroup("user").open = true;
    new Script(`
      phase.events.push({ type: 'model.progress', data: { content: 'Beginning answer', reasoning: '', toolCalls: [] } });
      phase.updated++; renderFeed();
    `).runInNewContext(browser);
    assert.equal(phaseGroup("reasoning").open, false, "reasoning collapses when response text begins, before request completion");
    assert.equal(phaseGroup("user").open, true, "manual reopening of finished input survives updates");
    phaseGroup("reasoning").open = true;
    new Script(`
      phase.events.push({ type: 'model.progress', data: { content: '', reasoning: '', toolCalls: [{ index: 0, id: 'call', name: 'web_search', arguments: '{"q":' }] } });
      phase.updated++; renderFeed();
    `).runInNewContext(browser);
    assert.equal(phaseGroup("tools").open, true, "tool arguments stay visible while streaming");
    assert.equal(phaseGroup("reasoning").open, true, "manually reopened completed reasoning remains open");
    new Script(`
      phase.events.push({ type: 'model.finished', data: { content: 'Final answer', reasoning: 'Working on it', toolCalls: [{ id: 'call', name: 'web_search', arguments: '{"q":"cats"}' }] } });
      phase.state = 'finished'; phase.updated++; renderFeed();
    `).runInNewContext(browser);
    assert.equal(phaseGroup("tools").open, false, "tool calls collapse on generation completion despite being open during streaming");
    assert.equal(phaseGroup("reasoning").open, true, "later phases do not recollapse a manually reopened completed block");
    assert.ok(element("entries").querySelectorAll("section").some(n => n.dataset.kind === "response" && visibleText(n).includes("Final answer")));
    phaseGroup("tools").open = true;
    new Script(`phase.updated++; renderFeed();`).runInNewContext(browser);
    assert.equal(phaseGroup("tools").open, true, "completed tool messages can be reopened and stay open");
    new Script(`
      const toolsOnly = fixture('tools-only', [
        { type: 'model.progress', data: { content: '', reasoning: 'Choosing a tool', toolCalls: [{ index: 0, id: 'call', name: 'web_search', arguments: '{}' }] } }
      ], 'pending', 1);
      items = [toolsOnly]; details.set(toolsOnly.id, toolsOnly); rendered.clear(); renderFeed();
    `).runInNewContext(browser);
    assert.equal(phaseGroup("reasoning").open, false, "tool-call generation also completes the reasoning phase");
    assert.equal(phaseGroup("tools").open, true);
    new Script(`
      toolsOnly.events.push({ type: 'model.failed', data: { error: 'Interrupted' } });
      toolsOnly.state = 'failed'; toolsOnly.updated++; renderFeed();
    `).runInNewContext(browser);
    assert.equal(phaseGroup("tools").open, false, "interrupted tool output also settles and collapses");
    assert.equal(phaseGroup("failure").open, false, "finished error output is collapsible too");
    assert.ok(html.includes('id="collapse" type="checkbox" checked'), "auto-collapse is enabled by default");
    element("collapse").checked = false;
    new Script("$('collapse').onchange()").runInNewContext(browser);
    assert.ok(element("entries").querySelectorAll("details").every(n => n.open), "disabling auto-collapse expands automatically collapsed blocks immediately");
    new Script(`
      phaseGroup('tools').children[0].onclick(); phaseGroup('tools').open = false;
      phaseGroup('reasoning').children[0].onclick(); phaseGroup('reasoning').open = true;
    `).runInNewContext(browser);
    element("collapse").checked = true;
    new Script("$('collapse').onchange()").runInNewContext(browser);
    assert.equal(phaseGroup("tools").open, false, "manually closed blocks stay closed when toggling");
    assert.equal(phaseGroup("reasoning").open, true, "manually opened blocks stay open when toggling");
    assert.equal(phaseGroup("failure").open, false, "reenabling auto-collapse folds completed blocks without manual choices");
    element("collapse").checked = false;
    new Script(`
      const toggleStream = fixture('toggle-stream', [{ type: 'model.progress', data: { content: '', reasoning: 'Thinking', toolCalls: [] } }], 'pending', 1);
      items = [toggleStream]; details.set(toggleStream.id, toggleStream); rendered.clear(); renderFeed();
      toggleStream.events.push({ type: 'model.progress', data: { content: 'Answering', reasoning: '', toolCalls: [{ index: 0, id: 'a', name: 'web_search', arguments: '{}' }] } });
      toggleStream.updated++; renderFeed();
    `).runInNewContext(browser);
    assert.equal(phaseGroup("reasoning").open, true, "disabled auto-collapse keeps reasoning open when response generation begins");
    new Script(`
      toggleStream.events.push({ type: 'model.finished', data: { content: 'Finished answer', reasoning: 'Thinking', toolCalls: [{ id: 'a', name: 'web_search', arguments: '{}' }] } });
      toggleStream.state = 'finished'; toggleStream.updated++; renderFeed();
    `).runInNewContext(browser);
    assert.equal(phaseGroup("tools").open, true, "disabled auto-collapse keeps tool blocks open on completion");
    assert.ok(element("entries").querySelectorAll("section").some(n => n.dataset.kind === "response" && visibleText(n).includes("Finished answer")));
    element("collapse").checked = true;
    new Script("$('collapse').onchange()").runInNewContext(browser);
    assert.equal(phaseGroup("reasoning").open, false);
    assert.equal(phaseGroup("tools").open, false, "reenabling auto-collapse immediately applies to completed blocks");
    new Script(`items = [first]; rendered.clear(); renderFeed();`).runInNewContext(browser);

    const initialWindow = new Script(`promptMessages(fixture('window', [{ type: 'model.request', data: { messages: [
      { role: 'user', content: 'Already in earlier history' }, { role: 'assistant', content: 'Earlier answer' }, { role: 'user', content: 'Latest input' }
    ] } }])).map(m => m.content).join(' ')`).runInNewContext(browser) as string;
    assert.equal(initialWindow, "Latest input", "initial page does not replay history embedded in the first request");

    const phasePrompts = JSON.parse(new Script(`
      const chimeMessages = [
        { role: 'system', content: 'Master instructions' },
        { role: 'user', content: 'Earlier input' },
        { role: 'assistant', content: 'Earlier answer' },
        { role: 'user', content: 'Latest input' },
        { role: 'system', content: 'Return exactly one chime tool call' }
      ];
      const chimeRequest = fixture('chime-prompt', [{ type: 'model.request', data: { messages: chimeMessages } }]);
      const repairRequest = fixture('chime-repair', [{ type: 'model.request', data: { messages: chimeMessages.concat([
        { role: 'system', content: 'Invalid decision: retry with a tool call' }
      ]) } }]);
      const compactInitial = promptMessages(chimeRequest).map(m => m.content);
      const compactRetry = promptMessages(chimeRequest, chimeRequest).map(m => m.content);
      const compactRepair = promptMessages(repairRequest, chimeRequest).map(m => m.content);
      $('entries').replaceChildren(drawEntry(repairRequest, chimeRequest));
      $('prompts').checked = true;
      const full = promptMessages(chimeRequest).map(m => m.content);
      $('prompts').checked = false;
      JSON.stringify({ compactInitial, compactRetry, compactRepair, full });
    `).runInNewContext(browser) as string);
    assert.deepEqual(phasePrompts.compactInitial, ["Latest input", "Return exactly one chime tool call"]);
    assert.deepEqual(phasePrompts.compactRetry, ["Return exactly one chime tool call"], "unchanged retries still display their phase instructions");
    assert.deepEqual(phasePrompts.compactRepair, ["Return exactly one chime tool call", "Invalid decision: retry with a tool call"]);
    assert.equal(phasePrompts.full[0], "Master instructions", "full prompts retain leading system instructions");
    const instructionText = visibleText(element("entries"));
    assert.ok(instructionText.includes("Instructions") && instructionText.includes("Return exactly one chime tool call"));
    assert.ok(instructionText.includes("Invalid decision: retry with a tool call"), "compact feed renders both trailing system blocks");
    new Script(`items = [first]; rendered.clear(); renderFeed();`).runInNewContext(browser);

    assert.equal(element("feed").scrollTop, element("feed").scrollHeight, "initial load follows the bottom");
    new Script(`
      const nextRequest = { type: 'model.request', data: { messages: requestEvent.data.messages.concat([
        { role: 'assistant', content: 'Done', reasoning_content: 'Thinking', tool_calls: [] }, { role: 'user', content: 'Another question' }
      ]) } };
      const second = fixture('second', [nextRequest,
        { type: 'model.progress', data: { content: 'Hello ', reasoning: 'Thinking', toolCalls: [{ index: 0, id: 'a', name: 'web_', arguments: '{"q":' }] } },
        { type: 'model.progress', data: { content: 'world', reasoning: ' more', toolCalls: [{ index: 0, id: '', name: 'search', arguments: '"cats"}' }] } },
        { type: 'model.failed', data: { error: 'connection lost' } }
      ], 'failed', 2);
      details.set(second.id, second); items = [second, first]; renderFeed(false, 1);
    `).runInNewContext(browser);
    const text = visibleText(element("entries"));
    for (const phrase of ["Another question", "Hello world", "Thinking more", "web_search", "cats", "connection lost"]) assert.ok(text.includes(phrase));
    assert.equal((text.match(/Read this/g) ?? []).length, 1, "shared prompt history appears only once");
    assert.equal(element("entries").children[0].dataset.id, "first", "feed runs oldest to newest");
    assert.equal(element("feed").scrollTop, element("feed").scrollHeight, "new output follows while at the bottom");
    element("feed").scrollTop = 15;
    const firstNode = element("entries").children[0];
    firstNode.querySelectorAll("details")[0].open = false;
    new Script(`
      const third = fixture('third', [{ type: 'model.finished', data: { content: 'Newest answer', toolCalls: [{ id: 'a', name: 'web_search', arguments: '{"q":"cats"}' }] } }], 'finished', 3);
      details.set(third.id, third); items = [third, second, first]; renderFeed(false, 1);
    `).runInNewContext(browser);
    assert.equal(element("feed").scrollTop, 15, "new output does not pull a reader away from history");
    assert.ok(element("bottom").textContent.includes("1 new interaction"));
    assert.equal(element("entries").children[0], firstNode, "unchanged output nodes are reused");
    assert.equal(firstNode.querySelectorAll("details")[0].open, false);
    new Script(`
      const earliest = fixture('earliest', [{ type: 'model.finished', data: { content: 'Earlier answer', toolCalls: [] } }], 'finished', 0, 'other');
      details.set(earliest.id, earliest); items.push(earliest); next = 1; renderFeed(true);
    `).runInNewContext(browser);
    assert.equal(element("feed").scrollTop, 115, "prepending history preserves the visible message and its offset");
    new Script("jumpToBottom()").runInNewContext(browser);
    assert.equal(element("feed").scrollTop, element("feed").scrollHeight);
    assert.ok(!element("bottom").textContent.includes("new interaction"));
    element("prompts").checked = true;
    new Script("renderFeed()").runInNewContext(browser);
    assert.ok(visibleText(element("entries")).includes("Master instructions"));
    element("prompts").checked = false;
    new Script(`
      details.clear(); rendered.clear(); items = []; next = null; busy = false;
    `).runInNewContext(browser);
    const fetches: string[] = [];
    let feedPage = { items: [{ id: "one", updated: 1 }], next: null as number | null };
    let tailPage: typeof feedPage | undefined;
    browser.fetch = async (url: string) => {
      fetches.push(url);
      if (url.startsWith("/api/requests?")) return { ok: true, json: async () => url.includes("&before=") ? tailPage ?? feedPage : feedPage };
      const id = url.split("/").at(-1)!.split("?")[0];
      return { ok: true, json: async () => ({ id, updated: 1, time: "2026-10-03T00:00:00Z", state: "finished", scope: { channelId: "c" }, events: [{ type: "model.finished", data: { content: id, toolCalls: [] } }] }) };
    };
    await new Script("refresh()").runInNewContext(browser);
    assert.equal(fetches.filter(url => url.includes("view=readable")).length, 1);
    await new Script("refresh(false, true)").runInNewContext(browser);
    assert.equal(fetches.filter(url => url.includes("view=readable")).length, 1, "live polling does not reread unchanged responses");
    assert.ok(fetches[0].includes("limit=20"));
    feedPage = { items: Array.from({ length: 20 }, (_, i) => ({ id: "new-" + (30 - i), updated: 1 })), next: 40 };
    tailPage = { items: Array.from({ length: 10 }, (_, i) => ({ id: "new-" + (10 - i), updated: 1 })).concat([{ id: "one", updated: 1 }]), next: null };
    await new Script("refresh(false, true)").runInNewContext(browser);
    assert.equal(element("entries").children.length, 31, "resuming catches every request across multiple pages");
    assert.equal(element("entries").children[0].dataset.id, "one");
    assert.equal(element("entries").children.at(-1)!.dataset.id, "new-30");
    assert.ok(fetches.some(url => url.includes("&before=40")));

    element("live").checked = false;
    const fetchCount = fetches.length;
    await new Script("refresh(false, true)").runInNewContext(browser);
    assert.equal(fetches.length, fetchCount, "automatic polling does not fetch while paused");
    element("live").checked = true;

    assert.equal((await fetch(base + "/api/requests", { headers: { Origin: "https://untrusted.example" } })).status, 403);
    const forbiddenHost = await new Promise<number | undefined>((resolve, reject) => {
      http.get(base + "/api/requests", { headers: { Host: "untrusted.example" } }, response => {
        response.resume(); resolve(response.statusCode);
      }).on("error", reject);
    });
    assert.equal(forbiddenHost, 403);
    assert.equal((await fetch(base + "/api/requests", { method: "POST" })).status, 405);
    assert.equal((await fetch(base + "/api/requests?before=NaN")).status, 400);
    assert.equal((await fetch(base + "/api/requests/missing")).status, 404);
    let list = await (await fetch(base + "/api/requests")).json() as { items: { id: string; state: string }[]; next: number | null };
    assert.equal(list.items[0].state, "pending");
    const d = await (await fetch(base + "/api/requests/request-1")).json() as {
      rawRequest: string; requestBytes: number; rawResponse: string; responseBase64: string; responseBytes: number; events: { type: string; data: unknown }[];
    };
    assert.equal(d.rawRequest, JSON.stringify(request));
    assert.equal(d.requestBytes, Buffer.byteLength(JSON.stringify(request)));
    assert.equal(d.rawResponse, raw.toString("utf8"));
    assert.deepEqual(Buffer.from(d.responseBase64, "base64"), raw, "downloads preserve exact bytes across split UTF-8 chunks");
    assert.equal(d.responseBytes, raw.length);
    assert.deepEqual(d.events.find(e => e.type === "model.request")!.data, request);
    archive.record("model.finished", scope, { content: "Hello 🌎", reasoning: "test reasoning", toolCalls: [] });
    const readableReader = new InteractionReader(dir);
    await readableReader.refresh();
    const readable = await readableReader.detail("request-1", true) as typeof d;
    assert.equal(readable.rawRequest, "");
    assert.equal(readable.rawResponse, "");
    assert.equal(readable.responseBase64, "");
    assert.ok(!readable.events.some(e => e.type === "model.started"));
    assert.deepEqual(readable.events.find(e => e.type === "model.request")!.data, request);
    assert.equal((readable.events.find(e => e.type === "model.finished")!.data as { content: string }).content, "Hello 🌎");

    for (let i = 0; i < 101; i++) {
      const s = { requestId: `older-${i}`, channelId: "other", purpose: "chime" as const };
      archive.record("model.started", s, {});
      archive.record("model.failed", s, { error: "endpoint unavailable" });
    }
    list = await (await fetch(base + "/api/requests")).json() as typeof list;
    assert.equal(list.items.length, 100);
    assert.ok(list.next);
    const older = await (await fetch(base + "/api/requests?before=" + list.next)).json() as typeof list;
    assert.equal(older.items.length, 2);
    assert.equal(older.items.at(-1)!.state, "finished");
    const filtered = await (await fetch(base + "/api/requests?q=channel-1")).json() as typeof list;
    assert.deepEqual(filtered.items.map(i => i.id), ["request-1"]);
    const pagesReader = new InteractionReader(dir);
    await pagesReader.refresh();
    let cursor = Number.MAX_SAFE_INTEGER;
    const pagedIds: string[] = [];
    for (;;) {
      const page = pagesReader.list("", cursor, 20);
      assert.ok(page.items.length <= 20);
      pagedIds.push(...page.items.map(item => item.id));
      if (page.next === null) break;
      cursor = page.next;
    }
    assert.equal(pagedIds.length, 102);
    assert.equal(new Set(pagedIds).size, 102, "small feed pages cover history without gaps or duplicates");
    const journal = archiveJournalPath(dir);
    fs.appendFileSync(journal, '{"unfinished":');
    assert.equal((await fetch(base + "/api/requests")).status, 200, "a live partial journal line is left for the next refresh");
    fs.appendFileSync(journal, 'true}\n');
    assert.equal((await fetch(base + "/api/requests")).status, 500, "corrupt committed journal lines fail closed");
    ok("web UI: read-only live archive, exact request/response bytes, filters, pagination, origin checks and corruption handling");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    archive.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Reactions belong to the original message, including fetched history and bot reply chunks.
{
  const client = createDiscordClient();
  assert(client.options.intents.has(GatewayIntentBits.GuildMessageReactions));
  assert(client.options.intents.has(GatewayIntentBits.GuildMessageTyping));
  assert(client.options.partials.includes(Partials.Message));
  assert(client.options.partials.includes(Partials.Reaction));
  await client.destroy();
  const snapshot = snapshotReactions({ reactions: { cache: new Map([
    ["custom", { emoji: { id: "123", name: "party_blob" }, count: 2 }],
    ["unicode", { emoji: { id: null, name: "👍" }, count: 3 }],
    ["removed", { emoji: { id: null, name: "👎" }, count: 0 }],
  ]) } });
  assert.equal(snapshot.length, 2);
  assert.equal(snapshot.find((r) => r.id === null)?.name, "thumbs up");
  assert.equal(reactionImageUrl(snapshot.find((r) => r.id === "123")!), "https://cdn.discordapp.com/emojis/123.png?size=64");
  assert(reactionImageUrl(snapshot.find((r) => r.id === null)!).endsWith("/1f44d.png"));
  const unicodeReaction = { id: null, name: "", count: 1, emoji: "🏳️‍🌈" };
  assert(reactionImageUrl(unicodeReaction).endsWith("/1f3f3-fe0f-200d-1f308.png"));
  assert(reactionImageUrl({ ...unicodeReaction, emoji: "❤️" }).endsWith("/2764.png"));
  assert(reactionImageUrl({ ...unicodeReaction, emoji: "👩‍⚕️" }).endsWith("/1f469-200d-2695-fe0f.png"));
  const context = new ChannelContext();
  context.pushUser("person", "an old message", "1", 1, []);
  context.pushAssistant("reply", ["2", "3"]);
  context.setMeasuredTokens(123);
  context.updateReactions("1", snapshot);
  // Cached failures from the old URL builder must not suppress corrected downloads.
  context.setReactionImage(context.find("1")!, JSON.stringify(["👍", 100, true]), null);
  assert.equal(context.getMeasuredTokens(), null);
  context.updateReactions("3", snapshot.slice(0, 1));
  let downloads = 0;
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const opts = { systemPrompt: "", maxMessages: 1, enableImages: true, imagesMaxBytes: 100,
    enableFileContents: false, fileContentsMaxBytes: 100,
    imageFetch: async (): Promise<Response> => { downloads++; return new Response(png); } };
  const rendered = await contextToMessages(context, opts);
  assert.equal(rendered.length, 2);
  const parts = rendered[0].content as ContentPart[];
  assert(parts.some((p) => p.type === "text" && p.text.includes("thumbs up 👍 ×3")));
  assert.equal(parts.filter((p) => p.type === "image_url").length, 2);
  assert.equal(downloads, 3);
  // Reactions carry no message reference — no id (raw or hashed) in the prompt.
  assert(JSON.stringify(rendered[1]).includes("[reaction counts (not who reacted): thumbs up 👍 ×3]"));
  assert(!JSON.stringify(rendered[1]).includes("on message"));
  assert.equal(context.find("1")?.content, "an old message");
  const restored = ChannelContext.restore(context.serialize());
  assert.deepEqual(await contextToMessages(restored, opts), rendered);
  assert.equal(downloads, 3);
  restored.setMeasuredTokens(99);
  restored.updateReactions("1", snapshot);
  assert.equal(restored.getMeasuredTokens(), 99); // identical REST observations do not invalidate measurements
  restored.updateReactions("1", []);
  const removed = await contextToMessages(restored, opts);
  assert(!JSON.stringify(removed[0]).includes("reaction on message"));
  const textOnly = await contextToMessages(context, { ...opts, enableImages: false });
  assert.equal(typeof textOnly[0].content, "string");
  assert(JSON.stringify(textOnly[0]).includes("party_blob"));
  const seeded = new ChannelContext();
  seeded.seedFrom([{ id: "9", ts: 1, role: "user", content: "historical", attachments: [], reactions: { "9": snapshot } }], undefined, false);
  assert.equal(seeded.seeded, false); // observing an old reaction must not suppress the initial history fetch
  assert.equal(seeded.find("9")?.reactions?.["9"].length, 2);
  const failure = await fetchReactionImage(snapshot[0], 100, async () => new Response("failed", { status: 404 }));
  assert.equal(failure, null);
  assert.equal(await fetchReactionImage(snapshot[0], 4, async () => new Response(png)), null);
  assert.equal(await fetchReactionImage(snapshot[0], 100, async () => new Response("not a PNG")), null);
  ok("reactions: names, counts, historical messages, reply chunks, images, limits and restart persistence");
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-memory-"));
  const file = path.join(dir, "nested", "notes.json");
  try {
    const memory = new MemoryTools(file, 1024, 1000);
    assert.equal(await memory.run("list"), "[]");
    await Promise.all([memory.run("save", "alice", "Likes TEA"), memory.run("save", "bob", "Likes coffee")]);
    const memoryRegistry = new ToolRegistry();
    registerMemoryTools(memoryRegistry, memory);
    const malformedMemory = await executeToolCalls(memoryRegistry, [
      { id: "m1", name: "memory", arguments: '{"action":"save","key":"alice","content":123}' },
      { id: "m2", name: "memory", arguments: '{"action":"invalid"}' },
      { id: "m3", name: "memory", arguments: '{"action":"save","key":"alice"}' },
    ]);
    assert.ok(malformedMemory.every((result) => result.content.startsWith("Error:")));
    const restored = new MemoryTools(file, 1024, 1000);
    assert.deepEqual(JSON.parse(await restored.run("list")), ["alice", "bob"]);
    assert.deepEqual(JSON.parse(await restored.run("search", undefined, undefined, "tea")), [{ key: "alice", content: "Likes TEA" }]);
    await restored.run("save", "alice", "Likes water");
    assert.equal(JSON.parse(await restored.run("read", "alice")).content, "Likes water");
    await assert.rejects(restored.run("save", "large", "x".repeat(2000)), /byte cap/);
    assert.deepEqual(JSON.parse(await restored.run("list")), ["alice", "bob"]);
    await restored.run("save", "__proto__", "safe key");
    assert.equal(JSON.parse(await restored.run("read", "__proto__")).content, "safe key");
    await restored.run("delete", "alice");
    assert.equal(await restored.run("read", "alice"), "Memory not found.");
    await assert.rejects(restored.run("save", "missing"), /content/);
    await assert.rejects(restored.run("search"), /query/);
    await assert.rejects(restored.run("invalid"), /unknown/);
    fs.writeFileSync(file, "broken");
    await assert.rejects(restored.run("save", "new", "value"));
    assert.equal(fs.readFileSync(file, "utf8"), "broken");
    const cfg = parseConfig({ DISCORD_TOKEN: "test", MODEL_API_URL: "http://localhost", MEMORYTOOLS_ENABLED: "true", MEMORYTOOLS_FILE: file }).config;
    assert(buildTools(cfg).registry.has("memory"));
    cfg.tools.memory.enabled = false;
    assert(!buildTools(cfg).registry.has("memory"));
    ok("memory: persistence, concurrent writes, search, overwrite, delete, caps and corrupt-store protection");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

{
  const cfg = parseConfig({ DISCORD_TOKEN: "test", MODEL_API_URL: "http://localhost", WEBTOOLS_ENABLED: "true", FILETOOLS_ENABLED: "true", SHELLTOOLS_ENABLED: "true", ZIMTOOLS_ENABLED: "true", ZIM_FILE: "/tmp/wiki.zim", VAULTTOOLS_ENABLED: "true", VAULT_DIR: "/tmp/vault", MEMORYTOOLS_ENABLED: "true" }).config;
  const setup = buildTools(cfg);
  const specs = chimeTools(setup.registry.specs());
  assert.equal(specs.length, 19);
  assert.equal(new Set(specs.map((spec) => spec.name)).size, specs.length);
  for (const spec of specs) {
    const schema = spec.parameters as { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
    assert.equal(schema.type, "object", spec.name);
    assert.equal(schema.additionalProperties, false, spec.name);
    assert.ok(spec.description.length > 0, spec.name);
    for (const name of schema.required) assert.ok(Object.hasOwn(schema.properties, name), `${spec.name}.${name}`);
  }
  for (const prefix of ["wikipedia", "vault"]) {
    for (const operation of ["read", "intro", "sections", "section"]) {
      const spec = specs.find((spec) => spec.name === `${prefix}_${operation}`)!;
      const schema = spec.parameters as { properties: Record<string, unknown>; required: string[] };
      assert.ok(spec);
      assert.ok(!Object.hasOwn(schema.properties, "mode"));
      assert.equal(Object.hasOwn(schema.properties, "section"), operation === "section");
      assert.equal(schema.required.includes("section"), operation === "section");
      assert.equal(Object.hasOwn(schema.properties, "query"), operation !== "sections");
    }
  }
  ok("tool schema audit: all 19 tools have unique names, object schemas, valid required fields and dedicated Wikipedia operations");
}

// ------------------------------------------------ readable archive layout --
{
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "glove-organized-archive-"));
  const dir = path.join(parent, "archive");
  let archive = new ConversationArchive(dir, undefined, true);
  const channelId = "123456789";
  const channel = path.join(dir, "channels", "team-chat--123456789");
  const scope = { channelId, messageId: "100", turnId: "turn-1", requestId: "request-1" };
  const started = "2026-10-02T23:59:59.123Z";
  const turn = path.join(channel, "turns", "2026-10-02", "23-59-59.123--chime--turn-1");
  try {
    archive.record("discord.message", { channelId, messageId: "100" }, { channel: { name: "Team Chat", guildId: "guild" } }, started);
    archive.record("discord.message", { channelId: "987654321", messageId: "101" }, { channel: { name: "Team Chat" } }, started);
    archive.record("turn.started", scope, { chime: true }, started);
    archive.record("model.started", scope, { messages: [] }, started);
    archive.appendResponse(scope, Buffer.from("original response"), "2026-10-03T00:00:01.000Z");
    const bytes = Buffer.from("original attachment");
    const blob = archive.putAttachment(bytes, "Meeting notes.txt");
    archive.record("attachment.saved", { channelId, messageId: "100" }, {
      id: "attachment-1", name: "Meeting notes.txt", blob, url: "https://cdn.discordapp.com/attachments/c/attachment-1/notes.txt",
    }, started);
    const attachmentRecord = [...archive.records()].find(r => r.type === "attachment.saved")!;
    const attachmentData = archive.readData<{ url: string; name: string; blob: string; id: string }>(attachmentRecord);
    const attachmentPath = attachmentViewPath(attachmentRecord, attachmentData, "team-chat--123456789");
    assert(path.basename(attachmentPath).startsWith("Meeting notes--attachment-1--"));
    assert(path.basename(attachmentPath).endsWith(".txt"));
    assert.deepEqual(fs.readFileSync(path.join(dir, attachmentPath)), bytes);
    assert(fs.existsSync(path.join(archiveSystemDirectory(dir), "attachments", blob, "Meeting notes.txt")));
    assert.deepEqual(fs.readdirSync(dir).sort(), ["README.md", "_system", "channels"], "technical files do not clutter the root");
    assert.deepEqual(fs.readdirSync(path.join(dir, "channels")).sort(), ["team-chat--123456789", "team-chat--987654321"]);
    assert(fs.existsSync(path.join(archiveSystemDirectory(dir), "responses", "request-1.bin")));
    archive.close();
    assert.equal(JSON.parse(fs.readFileSync(path.join(turn, "turn.json"), "utf8")).status, "incomplete");
    archive = new ConversationArchive(dir, undefined, true);
    archive.record("model.finished", scope, { content: "done", toolCalls: [] }, "2026-10-03T00:00:02.000Z");
    archive.record("turn.finished", scope, {}, "2026-10-03T00:00:03.000Z");
    assert.equal(JSON.parse(fs.readFileSync(path.join(turn, "turn.json"), "utf8")).events.length, 5,
      "a turn crossing midnight and restart keeps its original folder and complete events");
    assert.deepEqual(fs.readdirSync(path.join(channel, "turns")), ["2026-10-02"]);
    archive.record("discord.message", { channelId, messageId: "102" }, { channel: { name: "Renamed Chat" } }, "2026-10-03T00:00:04.000Z");
    assert(fs.existsSync(channel), "channel renames update metadata without breaking stored file references");
    const output = path.join(parent, "export");
    exportArchive(archive, output, channelId);
    const exported = fs.readFileSync(archiveJournalPath(output), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const exportedFile = exported.find(r => r.type === "attachment.saved").payload.file;
    assert(exportedFile.startsWith("channels/renamed-chat--123456789/"));
    assert.deepEqual(fs.readFileSync(path.join(output, exportedFile)), bytes, "export references match the readable channel folder");
    assert.deepEqual(fs.readdirSync(output).sort(), ["README.md", "_system", "channels"]);
    archive.close();
    fs.unlinkSync(path.join(archiveSystemDirectory(dir), "layout.json"));
    archive = new ConversationArchive(dir);
    assert.equal(JSON.parse(fs.readFileSync(path.join(turn, "turn.json"), "utf8")).status, "finished");
    assert.deepEqual(fs.readFileSync(path.join(dir, attachmentPath)), bytes, "rebuilding preserves channel and attachment names");
    assert.equal(archiveName("Meeting notes.txt"), "Meeting notes.txt");
    assert.equal(archiveName("日本語 notes.txt"), "日本語 notes.txt");
    assert.notEqual(archiveName("CON.txt"), "CON.txt", "Windows device names are encoded");
    assert(!archiveChannelName("../../escape", "../Team / Chat").includes("/"));
    assert(Buffer.byteLength(archiveChannelName("a".repeat(300), "漢".repeat(60))) < 255);
    ok("archive layout: readable unique channel/file names, internal storage, dated turns across restart, rebuild and export");
  } finally { archive.close(); fs.rmSync(parent, { recursive: true, force: true }); }
}

// --------------------------------------------- bounded turn snapshots --
{
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "glove-big-turn-"));
  const base = path.join(parent, "turn");
  fs.mkdirSync(base, { recursive: true });
  // A long turn re-archives its full model request in every attempt, so its
  // turn events file can outgrow V8's maximum string length — the snapshot
  // must stream the file and stay bounded instead of crashing the process.
  const limit = 536_870_920; // V8's maximum string length in characters
  const file = path.join(base, "events.jsonl");
  const fd = fs.openSync(file, "w");
  let written = 0;
  let seq = 0;
  while (written < limit + 2_000_000) {
    const line = `{"seq":${seq++},"time":"2026-10-10T05:14:27.956Z","type":"model.progress","scope":{"channelId":"c","turnId":"t","requestId":"r"},"payload":{"data":"${"x".repeat(2_000_000)}"}}\n`;
    fs.writeSync(fd, line);
    written += Buffer.byteLength(line);
  }
  fs.closeSync(fd);
  try {
    const layout = new ArchiveLayout(parent);
    (layout as unknown as { snapshotTurn(base: string, id: string, channelId: string, status: string): void })
      .snapshotTurn(base, "t", "c", "finished");
    const snap = JSON.parse(fs.readFileSync(path.join(base, "turn.json"), "utf8")) as {
      status: string; events: { type: string }[]; eventCount: number; truncated: boolean;
    };
    assert.equal(snap.status, "finished", "the status is scanned from every line, embedded or not");
    assert.equal(snap.eventCount, seq);
    assert.equal(snap.truncated, true);
    assert.ok(snap.events.length > 0 && snap.events.length < seq, "embedded events stay within the budget");
    assert.ok(snap.events.every((event) => event.type === "model.progress"));
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
  ok("archive layout: a turn whose events file outgrows V8's string limit snapshots bounded instead of crashing");
}

// ------------------------------------------------ readable archive upgrade --
{
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "glove-readable-archive-"));
  const dir = path.join(parent, "legacy");
  fs.mkdirSync(path.join(dir, "blobs"), { recursive: true });
  const hash = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");
  const blob = (bytes: string | Buffer): string => {
    const id = hash(bytes);
    fs.writeFileSync(path.join(dir, "blobs", id), bytes);
    return id;
  };
  let seq = 0;
  let previous = "";
  const legacy = (type: string, scope: ArchiveRecord["scope"], payload: unknown): void => {
    const body = { version: 1, seq: ++seq, time: "2026-01-02T03:04:05.000Z", type, scope,
      data: blob(JSON.stringify(payload)), previous };
    previous = hash(JSON.stringify(body));
    fs.appendFileSync(path.join(dir, "events.jsonl"), JSON.stringify({ ...body, hash: previous }) + "\n");
  };
  const context = new ChannelContext();
  context.pushUser("Alice", "keep my original", "100", 100, []);
  legacy("context.checkpoint", { channelId: "c" }, context.serialize());
  legacy("discord.message", { channelId: "c", messageId: "100" }, { content: "original message" });
  const scope = { channelId: "c", messageId: "100", turnId: "turn", requestId: "request" };
  legacy("turn.started", scope, { id: "100", chime: false });
  legacy("model.started", scope, { messages: [] });
  legacy("model.request", scope, { messages: [{ role: "user", content: "original request" }], stream: true });
  const response = [Buffer.from("data: "), Buffer.from("unfinished 🌎\n\n")];
  for (const bytes of response) legacy("model.bytes", scope, { blob: blob(bytes), size: bytes.length });
  legacy("tool.started", { ...scope, executionId: "unknown" }, { call: { id: "call", name: "echo", arguments: "{}" } });
  const attachment = { url: "https://cdn.discordapp.com/attachments/c/200/paper.pdf", name: "paper.pdf", contentType: "application/pdf", size: 6 };
  const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 255]);
  legacy("attachment.saved", { channelId: "c", messageId: "100" }, { ...attachment, blob: blob(bytes) });
  const evidence = fs.readFileSync(path.join(dir, "events.jsonl"));
  const archive = new ConversationArchive(dir);
  try {
    assert.equal(fs.readFileSync(path.join(dir, "channels", archiveChannelName("c"), "context.json"), "utf8").includes("keep my original"), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "channels", archiveChannelName("c"), "turns", "2026-01-02", "03-04-05.000--reply--turn", "turn.json"), "utf8")).status, "incomplete");
    const upgraded = path.join(parent, "upgraded");
    assert.equal(migrateArchive(archive, upgraded).events, seq);
    assert.deepEqual(fs.readFileSync(archiveJournalPath(dir)), evidence, "migration preserves all original journal bytes");
    const migrated = new ConversationArchive(upgraded, undefined, true);
    try {
      assert.ok([...migrated.records()].every(r => r.version === 2 && r.payload !== undefined));
      assert.equal(migrated.incomplete().tools[0].scope.executionId, "unknown");
      assert.equal(migrated.incomplete().requests.length, 1);
      assert.equal(migrated.incomplete().turns.length, 1);
      assert.deepEqual(migrated.restoreContexts().get("c"), archive.restoreContexts().get("c"));
      assert.deepEqual(migrated.attachment(attachment.url), bytes);
      assert.deepEqual(Buffer.concat([...migrated.records()].filter(r => r.type === "model.bytes").map(r => migrated.responseBytes(migrated.readData(r)))), Buffer.concat(response));
      assert.equal(fs.readdirSync(path.join(archiveSystemDirectory(upgraded), "responses")).length, 1, "one raw file holds every response fragment");
      assert.equal(fs.existsSync(path.join(archiveSystemDirectory(upgraded), "blobs")), false, "new JSON and attachment storage need no opaque blobs");
      assert.ok(fs.existsSync(path.join(archiveSystemDirectory(upgraded), "attachments", hash(bytes), "paper.pdf")));
      migrated.record("discord.message", { channelId: "c", messageId: "101" }, { content: "new inline payload" });
      assert.equal(JSON.parse(fs.readFileSync(archiveJournalPath(upgraded), "utf8").trim().split("\n").at(-1)!).payload.content, "new inline payload");
    } finally { migrated.close(); }
    assert.throws(() => migrateArchive(archive, upgraded), /already exists/);
    assert.throws(() => migrateArchive(archive, path.join(dir, "nested")), /separate/);
    ok("archive upgrade: legacy evidence migrates to readable JSON and named attachments with exact bytes, checkpoints and unfinished work preserved");

    archive.record("model.failed", scope, { error: "legacy request interrupted" });
    const mixed = new InteractionReader(dir);
    await mixed.refresh();
    const mixedDetail = await mixed.detail("request") as { state: string; rawResponse: string };
    assert.equal(mixedDetail.state, "failed");
    assert.equal(mixedDetail.rawResponse, Buffer.concat(response).toString("utf8"));

    const exported = path.join(parent, "export");
    exportArchive(archive, exported, "c");
    const rows = fs.readFileSync(archiveJournalPath(exported), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(rows.every(r => r.scope.channelId === "c"));
    assert.equal(rows.find(r => r.type === "context.checkpoint").payload.entries[0].content, "keep my original");
    assert.deepEqual(fs.readFileSync(path.join(exported, rows.find(r => r.type === "attachment.saved").payload.file)), bytes);
    const chunks = rows.filter(r => r.type === "model.bytes").map(r => {
      const payload = r.payload;
      const all = fs.readFileSync(path.join(exported, payload.file));
      return all.subarray(payload.offset, payload.offset + payload.size);
    });
    assert.deepEqual(Buffer.concat(chunks), Buffer.concat(response));
    assert.throws(() => exportArchive(archive, exported), /EEXIST/);
    ok("archive export: channel folders contain complete JSON, original binary attachments, incomplete turns and exact response bytes without source references");
  } finally { archive.close(); fs.rmSync(parent, { recursive: true, force: true }); }
}
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-archive-capture-"));
  const archive = new ConversationArchive(dir);
  const scope = { channelId: "c", messageId: "100" };
  const binary = { url: "https://cdn.discordapp.com/attachments/c/1/binary.zip", name: "binary.zip", size: 3, contentType: "application/zip" };
  const options = { enabled: true, maxBytes: 4, maxPerMessage: 2, timeoutMs: 1000 };
  let requests = 0;
  try {
    await captureArchiveAttachments(archive, scope, [binary], { ...options, enabled: false, fetchImpl: async () => { throw new Error("must not fetch"); } });
    assert.equal([...archive.records()].length, 0);
    const fetchImpl: typeof fetch = async (_url, init) => {
      requests++;
      assert.equal(init?.redirect, "error", "archive capture refuses redirects");
      return new Response(Buffer.from([0, 255, 1]));
    };
    const capture = new ArchiveAttachmentCapture(archive, { ...options, fetchImpl }, err => { throw err; });
    capture.observe(scope, [binary]);
    capture.observe(scope, [binary]);
    await ticks(8);
    assert.equal(requests, 1, "repeated observations share one download");
    assert.deepEqual(archive.attachment(binary.url), Buffer.from([0, 255, 1]), "binary attachments are archived without model file/image admission");
    capture.observe(scope, [binary]);
    await ticks(3);
    await capture.stop();
    assert.equal([...archive.records()].filter(r => r.type === "attachment.saved").length, 1);
    await captureArchiveAttachments(archive, { ...scope, messageId: "101" }, [{ ...binary, url: `${binary.url}?ex=2&is=3&hm=new` }], { ...options, fetchImpl });
    assert.equal(requests, 1, "signature refreshes and shared attachments reuse saved original bytes");
    const bad = [{ ...binary, url: "https://evil.example/file" }, { ...binary, url: binary.url + "?large", size: 10 }, binary];
    await captureArchiveAttachments(archive, scope, bad, { ...options, fetchImpl });
    assert.equal(requests, 1);
    const skips = [...archive.records()].filter(r => r.type === "attachment.skipped").map(r => archive.readData<{ reason: string }>(r).reason);
    assert.ok(skips.includes("not a discord attachment"));
    assert.ok(skips.includes("attachment exceeds archive byte limit"));
    assert.ok(skips.includes("per-message attachment limit"));
    const uncached = { ...binary, url: binary.url + "?uncached" };
    await captureArchiveAttachments(archive, scope, [uncached], { ...options, fetchImpl: async () => new Response(Buffer.alloc(5)) });
    assert.equal(archive.attachment(uncached.url), null, "actual received bytes enforce the limit even when metadata understates size");
    const abort = new AbortController();
    abort.abort();
    await captureArchiveAttachments(archive, scope, [uncached], { ...options, fetchImpl }, abort.signal);
    assert.equal(requests, 1, "shutdown skips unstarted network work");
    const first = { ...binary, name: "a" };
    const second = { ...binary, name: "a.json" };
    archiveAttachments(archive, scope).save(first, Buffer.from([0, 255, 1]));
    archiveAttachments(archive, scope).save(second, Buffer.from([0, 255, 1]));
    assert.ok(!archiveName("../../escape.pdf").includes("/"));
    assert.equal(path.extname(archiveName("../../escape.pdf")), ".pdf");
    assert.equal(path.extname(archiveName("my photo.png")), ".png");
    assert.equal(path.extname(archiveName("a".repeat(300) + ".pdf")), ".pdf");
    ok("archive capture: binary downloads are independent, bounded, deduplicated, CDN-only, redirect-free and shutdown-aware; attachment metadata cannot collide with filenames");
  } finally { archive.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-workspace-capture-"));
  const workspace = path.join(dir, "workspace");
  fs.mkdirSync(workspace);
  const bytes = Buffer.from([0, 255, 1, 2]);
  const att = { url: "https://cdn.discordapp.com/attachments/1/2/a.zip", name: "a.zip", size: bytes.length, contentType: "application/zip" };
  try {
    // Names become safe single path segments: separators/control characters
    // replaced, leading dots and trailing spaces/dots dropped, the
    // extension preserved under the filesystem's filename limit.
    assert.equal(safeWorkspaceName("photo.png"), "photo.png");
    assert.equal(safeWorkspaceName("../../escape.pdf"), "_.._escape.pdf");
    assert.equal(safeWorkspaceName("my file?.txt"), "my file_.txt");
    assert.equal(safeWorkspaceName(".hidden"), "hidden");
    assert.equal(safeWorkspaceName("trail."), "trail");
    assert.equal(safeWorkspaceName(""), "attachment");
    assert.equal(safeWorkspaceName("a".repeat(300) + ".pdf"), "a".repeat(196) + ".pdf");
    // Destinations never overwrite: Discord-style collision suffixes.
    fs.writeFileSync(path.join(workspace, "a.zip"), "original");
    assert.equal(uniqueDestination(workspace, "a.zip"), path.join(workspace, "a (2).zip"));
    fs.writeFileSync(path.join(workspace, "a (2).zip"), "second");
    assert.equal(uniqueDestination(workspace, "a.zip"), path.join(workspace, "a (3).zip"));
    assert.equal(uniqueDestination(workspace, "other.bin"), path.join(workspace, "other.bin"));
    assert.equal(uniqueDestination(workspace, "note"), path.join(workspace, "note"));
    fs.rmSync(path.join(workspace, "a.zip"));
    fs.rmSync(path.join(workspace, "a (2).zip"));
    let requests = 0;
    const saved: string[] = [];
    const skipped: string[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      requests++;
      assert.equal(init?.redirect, "error", "workspace capture refuses redirects");
      const u = String(url);
      if (u.includes("declbig")) return new Response(bytes, { headers: { "content-length": "2048" } });
      if (u.includes("?over")) return new Response(Buffer.alloc(2048));
      if (u.includes("http500")) return new Response(null, { status: 500 });
      return new Response(bytes);
    };
    const capture = new WorkspaceAttachmentCapture(
      { workspace, maxBytes: 1024, timeoutMs: 1000, fetchImpl },
      (result) => { for (const s of result.saved) saved.push(s.file); for (const k of result.skipped) skipped.push(k.reason); },
      (error) => { throw error; },
    );
    // One commit per message: two messages with the same attachment name
    // save two files, serialized, under suffixed names.
    capture.observe([att]);
    capture.observe([att]);
    await ticks(8);
    assert.equal(requests, 2);
    assert.deepEqual(saved.map((f) => path.basename(f)), ["a.zip", "a (2).zip"]);
    assert.deepEqual(fs.readFileSync(path.join(workspace, "a.zip")), bytes);
    assert.deepEqual(fs.readFileSync(path.join(workspace, "a (2).zip")), bytes);
    assert.equal(skipped.length, 0);
    // Skips, never throws: non-CDN source, unknown size, metadata over the
    // cap, declared content-length over the cap, actual bytes over the
    // cap and an HTTP failure.
    capture.observe([
      { ...att, url: "https://evil.example/file" },
      { ...att, url: att.url + "?badsize", size: Number.NaN },
      { ...att, url: att.url + "?big", size: 2048 },
      { ...att, url: att.url + "?declbig", size: 4 },
      { ...att, url: att.url + "?over", size: 4 },
      { ...att, url: att.url + "?http500", size: 4 },
    ]);
    await ticks(8);
    assert.deepEqual(skipped, [
      "not a discord attachment",
      "attachment size is unknown",
      "2 KB exceeds the 1 KB workspace limit",
      "download exceeds the 1 KB workspace limit",
      "download exceeds the 1 KB workspace limit",
      "download failed: HTTP 500",
    ]);
    // A missing (or not-a-directory) workspace skips everything.
    const missing = await captureWorkspaceAttachments([att], { workspace: path.join(dir, "nope"), maxBytes: 1024, timeoutMs: 1000, fetchImpl });
    assert.equal(missing.saved.length, 0);
    assert.equal(missing.skipped.length, 1);
    assert.ok(missing.skipped[0].reason.includes("nope"), missing.skipped[0].reason);
    const notDir = path.join(dir, "file");
    fs.writeFileSync(notDir, "x");
    const fileWorkspace = await captureWorkspaceAttachments([att], { workspace: notDir, maxBytes: 1024, timeoutMs: 1000, fetchImpl });
    assert.equal(fileWorkspace.skipped.length, 1);
    // An already-aborted signal skips unstarted work without fetching.
    const abort = new AbortController();
    abort.abort();
    const before = requests;
    const aborted = await captureWorkspaceAttachments([{ ...att, url: att.url + "?late" }], { workspace, maxBytes: 1024, timeoutMs: 1000, fetchImpl }, abort.signal);
    assert.equal(requests, before);
    assert.equal(aborted.skipped[0].reason, "shutdown");
    // stop() awaits queued work; after it, observe is a no-op.
    await capture.stop();
    capture.observe([{ ...att, url: att.url + "?after-stop" }]);
    await ticks(4);
    assert.equal(requests, before);
    ok("workspace capture: committed attachments are saved under their original names (collisions suffixed, never overwritten), bounded, CDN-only, redirect-free and shutdown-aware");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glove-archive-response-"));
  let archive = new ConversationArchive(dir);
  try {
    const scope = { channelId: "c", turnId: "t", requestId: "r" };
    archive.record("turn.started", scope, {});
    const large = "🌎".repeat(50_000);
    archive.record("model.started", scope, { messages: [{ role: "user", content: large }] });
    archive.appendResponse(scope, Buffer.from("first"));
    archive.appendResponse(scope, Buffer.from("🌎second"));
    archive.record("model.finished", scope, { content: "answer", reasoning: "thought", toolCalls: [] });
    archive.record("turn.finished", scope, {});
    const reader = new InteractionReader(dir);
    await reader.refresh();
    const detail = await reader.detail("r") as { rawResponse: string; responseBytes: number; events: { data: { messages: { content: string }[] } }[] };
    assert.equal(detail.rawResponse, "first🌎second");
    assert.equal(detail.responseBytes, Buffer.byteLength(detail.rawResponse));
    assert.equal(detail.events[0].data.messages[0].content, large, "inline requests spanning read buffers retain exact Unicode content");
    const captured = [...archive.records()].filter(r => r.type === "model.bytes");
    const range = archive.readData<{ file: string; offset: number; size: number; sha256: string }>(captured[1]);
    assert.equal(range.offset, 5);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "channels", archiveChannelName("c"), "turns", archiveTurnFolder([...archive.records()].find(r => r.type === "turn.started")!), "turn.json"), "utf8")).status, "finished");
    archive.close();
    // A dirty layout or partial derived event file must be repaired from verified evidence.
    fs.writeFileSync(path.join(archiveSystemDirectory(dir), "layout.json"), "crashed");
    fs.appendFileSync(path.join(dir, "channels", archiveChannelName("c"), "events", captured[0].time.slice(0, 10) + ".jsonl"), "torn-view");
    archive = new ConversationArchive(dir);
    assert.ok(!fs.readFileSync(path.join(dir, "channels", archiveChannelName("c"), "events", captured[0].time.slice(0, 10) + ".jsonl"), "utf8").includes("torn-view"));
    assert.equal([...archive.records()].length, 6, "rebuilding views adds no journal events");
    assert.throws(() => archive.responseBytes({ ...range, file: "../secret" }), /invalid/);
    const before = fs.readFileSync(path.join(dir, range.file));
    fs.writeFileSync(path.join(dir, range.file), Buffer.alloc(before.length));
    assert.throws(() => archive.responseBytes(range), /corrupt/);
    archive.close();
    assert.throws(() => new ConversationArchive(dir), /corrupt/);
    fs.writeFileSync(path.join(dir, range.file), before.subarray(0, 2));
    assert.throws(() => new ConversationArchive(dir), /truncated/);
    ok("archive response: consolidated byte ranges verify checksums and truncation; damaged readable views rebuild without altering recovery history");
  } finally { archive.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

// ------------------------------------------------------------------ mcp --
{
  // The MCP client against in-process mock servers: a stdio server is a
  // node -e script speaking newline-delimited JSON-RPC, the streamable-HTTP
  // server is a local http server (one answer as plain JSON, one as an
  // event stream). No network, no .env.
  const mcpScript = (
    toolNames: string[],
    resources: Array<{ uri: string; name?: string; description?: string }> = [],
  ): string =>
    'let buf = "";' +
    'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");' +
    'const toolNames = ' + JSON.stringify(toolNames) + ';' +
    'const resources = ' + JSON.stringify(resources) + ';' +
    'const tools = toolNames.map((n) => ({ name: n, description: "mock tool " + n, inputSchema: { type: "object", properties: { text: { type: "string" } } } }));' +
    'process.stdin.setEncoding("utf8");' +
    'process.stdin.on("data", (chunk) => {' +
    '  buf += chunk;' +
    '  let i;' +
    '  while ((i = buf.indexOf("\\n")) !== -1) {' +
    '    const line = buf.slice(0, i).trim();' +
    '    buf = buf.slice(i + 1);' +
    '    if (!line) continue;' +
    '    const msg = JSON.parse(line);' +
    '    if (msg.id === undefined) continue;' +
    '    if (msg.method === "initialize") {' +
    '      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: resources.length ? { resources: {} } : {}, serverInfo: { name: "mock-stdio", version: "1.0" } } });' +
    '    } else if (msg.method === "ping") {' +
    '      send({ jsonrpc: "2.0", id: msg.id, result: {} });' +
    '    } else if (msg.method === "tools/list") {' +
    '      send({ jsonrpc: "2.0", id: msg.id, result: { tools } });' +
    '    } else if (msg.method === "resources/list") {' +
    '      send({ jsonrpc: "2.0", id: msg.id, result: { resources } });' +
    '    } else if (msg.method === "resources/read") {' +
    '      const uri = msg.params.uri;' +
    '      if (!resources.some((r) => r.uri === uri)) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32004, message: "unknown resource " + uri } });' +
    '      else send({ jsonrpc: "2.0", id: msg.id, result: { contents: [{ uri, mimeType: "text/plain", text: uri === "mock://long" ? "L".repeat(5000) : "note text for " + uri }] } });' +
    '    } else if (msg.method === "tools/call") {' +
    '      const name = msg.params.name;' +
    '      const args = msg.params.arguments || {};' +
    '      if (name === "hang") return;' +
    '      if (name === "broken") send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "server says no" } });' +
    '      if (name === "boom") send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "it exploded" }], isError: true } });' +
    '      else if (name === "parts") send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "hello" }, { type: "image", data: "QUJD", mimeType: "image/png" }] } });' +
    '      else if (name === "echo") send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "echo: " + (args.text === undefined ? "" : args.text) }] } });' +
    '      else send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown tool " + name } });' +
    '    }' +
    '  }' +
    '});';
  const mcpOpts: { timeoutMs: number; maxResultChars: number; prefixNames: boolean } = {
    timeoutMs: 1500,
    maxResultChars: 1000,
    prefixNames: false,
  };

  // config: the JSON array is parsed and validated entry by entry
  const { config: mcpCfg, errors: mcpErrs } = parseConfig({
    DISCORD_TOKEN: "t",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    MCPTOOLS_ENABLED: "true",
    MCP_SERVERS: JSON.stringify([
      { name: "a", command: "python3", args: ["server.py"], env: { X: "1" } },
      { name: "b", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer t" } },
    ]),
  });
  assert.deepEqual(mcpErrs, []);
  assert.equal(mcpCfg.tools.mcp.enabled, true);
  assert.equal(mcpCfg.tools.mcp.servers.length, 2);
  assert.deepEqual(mcpCfg.tools.mcp.servers[0], { name: "a", command: "python3", args: ["server.py"], env: { X: "1" } });
  assert.deepEqual(mcpCfg.tools.mcp.servers[1], { name: "b", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer t" } });
  const { config: mcpDisabled } = parseConfig({
    DISCORD_TOKEN: "t",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    MCP_SERVERS: JSON.stringify([{ name: "a", command: "python3" }]),
  });
  assert.equal(mcpDisabled.tools.mcp.enabled, false, "off by default");
  const badJson = parseConfig({
    DISCORD_TOKEN: "t",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    MCPTOOLS_ENABLED: "true",
    MCP_SERVERS: "{nope",
  });
  assert.ok(badJson.errors.some((e) => e.includes("MCP_SERVERS")), "broken JSON is reported");
  const noServers = parseConfig({
    DISCORD_TOKEN: "t",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    MCPTOOLS_ENABLED: "true",
  });
  assert.ok(noServers.errors.some((e) => e.includes("MCP_SERVERS is required")), "enabled without servers is reported");
  const brokenEntries = parseConfig({
    DISCORD_TOKEN: "t",
    MODEL_API_URL: "http://localhost:8080/v1/chat/completions",
    MCPTOOLS_ENABLED: "true",
    MCP_SERVERS: JSON.stringify([{ name: "x" }, { name: "x", command: "a" }, { name: "y", command: "a", url: "http://localhost:1/mcp" }]),
  });
  assert.ok(brokenEntries.errors.some((e) => e.includes('needs a "command"')), "missing transport is reported");
  assert.ok(brokenEntries.errors.some((e) => e.includes("duplicate MCP server name")), "duplicate names are reported");
  assert.ok(brokenEntries.errors.some((e) => e.includes("exactly one")), "both transports is reported");
  ok("mcp: config parses and validates MCP_SERVERS");

  // stdio: the handshake, registration, calls, errors, timeout, teardown
  const registry = new ToolRegistry();
  const client = await connectMcpServer(
    { name: "mock", command: process.execPath, args: ["-e", mcpScript(["echo", "boom", "parts", "hang", "broken"])] },
    registry,
    mcpOpts,
  );
  assert.ok(client, "the stdio mock connects");
  assert.deepEqual(client!.toolNames, ["echo", "boom", "parts", "hang", "broken"]);
  assert.equal(registry.has("mcp_resource_read"), false, "no reader when the server declares no resources");
  const echoSpec = registry.get("echo")!.spec;
  assert.equal(echoSpec.description, "mock tool echo");
  assert.equal(echoSpec.parameters.type, "object");
  assert.deepEqual((echoSpec.parameters as { properties: unknown }).properties, { text: { type: "string" } });
  const results = await executeToolCalls(registry, [
    { id: "m1", name: "echo", arguments: '{"text":"hi"}' },
    { id: "m2", name: "boom", arguments: "{}" },
    { id: "m3", name: "parts", arguments: "{}" },
    { id: "m4", name: "broken", arguments: "{}" },
    { id: "m5", name: "nope", arguments: "{}" },
  ]);
  assert.equal(results[0].content, "echo: hi");
  assert.equal(results[1].content, "Error: it exploded", "isError results are flagged");
  assert.ok(results[2].content.startsWith("hello"), "text parts are kept");
  assert.ok(results[2].content.includes("[image part (image/png) omitted]"), "non-text parts become notes");
  assert.equal(results[3].content, 'Error: JSON-RPC error -32601: server says no', "protocol errors reach the model");
  assert.equal(results[4].content, 'Error: unknown tool "nope"', "unregistered names never reach the server");
  // concurrent calls are multiplexed by id over the one channel
  const [ca, cb] = await Promise.all([
    executeToolCalls(registry, [{ id: "c1", name: "echo", arguments: '{"text":"a"}' }]),
    executeToolCalls(registry, [{ id: "c2", name: "echo", arguments: '{"text":"b"}' }]),
  ]);
  assert.equal(ca[0].content, "echo: a");
  assert.equal(cb[0].content, "echo: b");
  // a call the server never answers hits the deadline (and the client stays usable)
  const hang = await executeToolCalls(registry, [{ id: "m5", name: "hang", arguments: "{}" }]);
  assert.ok(hang[0].content.includes("timed out"), hang[0].content);
  const after = await executeToolCalls(registry, [{ id: "m6", name: "echo", arguments: '{"text":"still alive"}' }]);
  assert.equal(after[0].content, "echo: still alive");
  // abort tears the process down; later calls fail fast
  client!.abort();
  await ticks(3);
  const deadCall = await executeToolCalls(registry, [{ id: "m7", name: "echo", arguments: "{}" }]);
  assert.ok(deadCall[0].content.startsWith("Error:"), deadCall[0].content);
  ok("mcp: stdio server — handshake, registration, calls, errors, deadline, teardown");

  // resources: a server that lists resources gets ONE reader tool — the
  // listing lives in its description, reads are capped like tool results,
  // and an unknown uri is a soft Error for the model. A server with only
  // resources (no tools) still connects.
  const resRegistry = new ToolRegistry();
  const resClient = await connectMcpServer(
    {
      name: "notes",
      command: process.execPath,
      args: [
        "-e",
        mcpScript(["echo"], [
          { uri: "mock://alpha", name: "Alpha", description: "the first note" },
          { uri: "mock://beta" },
          { uri: "mock://long" },
        ]),
      ],
    },
    resRegistry,
    mcpOpts,
  );
  assert.ok(resClient, "the resource server connects");
  assert.deepEqual(resClient!.toolNames, ["echo", "mcp_resource_read"]);
  const readerSpec = resRegistry.get("mcp_resource_read")!.spec;
  assert.ok(readerSpec.description.includes("- mock://alpha — the first note"), readerSpec.description);
  assert.ok(readerSpec.description.includes("- mock://beta"), "nameless resources are listed too");
  const readResults = await executeToolCalls(resRegistry, [
    { id: "r1", name: "mcp_resource_read", arguments: '{"uri":"mock://alpha"}' },
    { id: "r2", name: "mcp_resource_read", arguments: '{"uri":"mock://nope"}' },
  ]);
  assert.equal(readResults[0].content, "note text for mock://alpha");
  assert.equal(readResults[1].content, "Error: JSON-RPC error -32004: unknown resource mock://nope");
  const longRes = await executeToolCalls(resRegistry, [{ id: "r3", name: "mcp_resource_read", arguments: '{"uri":"mock://long"}' }]);
  assert.ok(longRes[0].content.includes("…[truncated: "), "resource reads are capped like tool results");
  assert.match(longRes[0].content, /characters shown \(\d+% cut\) — the rest was not read\]$/, "the cap says how much was cut");
  resClient!.abort();
  const soloRegistry = new ToolRegistry();
  const soloClient = await connectMcpServer(
    { name: "solo", command: process.execPath, args: ["-e", mcpScript([], [{ uri: "mock://solo" }])] },
    soloRegistry,
    mcpOpts,
  );
  assert.ok(soloClient, "a server with only resources still connects");
  assert.deepEqual(soloClient!.toolNames, ["mcp_resource_read"]);
  soloClient!.abort();
  ok("mcp: resources — one reader tool, listing in the description, capped reads");

  // a server that dies before the handshake or never exists resolves to null
  const deadRegistry = new ToolRegistry();
  const dead = await connectMcpServer(
    { name: "dead", command: process.execPath, args: ["-e", "process.exit(1)"] },
    deadRegistry,
    mcpOpts,
  );
  assert.equal(dead, null, "a process that exits early is skipped");
  const missing = await connectMcpServer(
    { name: "missing", command: "definitely-not-a-command-xyz" },
    deadRegistry,
    mcpOpts,
  );
  assert.equal(missing, null, "a missing binary is skipped");
  assert.equal(deadRegistry.size, 0);
  ok("mcp: broken servers fail soft (null, nothing registered)");

  // several servers: tool names are prefixed with the server's slug
  const multi = new ToolRegistry();
  const mcpClients = await connectMcpServers(
    [
      { name: "mock-a", command: process.execPath, args: ["-e", mcpScript(["echo"])] },
      { name: "mock-b", command: process.execPath, args: ["-e", mcpScript(["echo"])] },
    ],
    multi,
    { ...mcpOpts, prefixNames: true },
  );
  assert.equal(mcpClients.length, 2);
  assert.ok(multi.has("mock-a__echo") && multi.has("mock-b__echo"), `got ${multi.specs().map((s) => s.name).join(", ")}`);
  const prefixed = await executeToolCalls(multi, [{ id: "p1", name: "mock-b__echo", arguments: '{"text":"x"}' }]);
  assert.equal(prefixed[0].content, "echo: x");
  for (const c of mcpClients) c.abort();
  ok("mcp: several servers get prefixed, unique tool names");

  // streamable-HTTP: JSON and event-stream answers, session id on the wire
  const sawSession = { list: false, call: false };
  const readBody = (req: http.IncomingMessage): Promise<string> =>
    new Promise((resolve, reject) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => resolve(data));
      req.on("error", reject);
    });
  const httpServer = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/mcp") {
      res.writeHead(404);
      res.end();
      return;
    }
    const msg = JSON.parse(await readBody(req)) as { id?: number; method?: string; params?: { name?: string; arguments?: { text?: string } } };
    if (req.headers["mcp-session-id"] === "sess-123") {
      if (msg.method === "tools/list") sawSession.list = true;
      if (msg.method === "tools/call") sawSession.call = true;
    }
    if (msg.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess-123" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock-http", version: "1.0" } } }));
    } else if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
    } else if (msg.method === "tools/list") {
      // the answer as an event stream, not plain JSON
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: [{ name: "echo", description: "mock over http", inputSchema: { type: "object", properties: {} } }] },
        })}\n\n`,
      );
      res.end();
    } else if (msg.method === "tools/call") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `http: ${msg.params?.arguments?.text ?? ""}` }] } }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
  const httpRegistry = new ToolRegistry();
  const httpClient = await connectMcpServer(
    { name: "mock-http", url: `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp` },
    httpRegistry,
    mcpOpts,
  );
  try {
    assert.ok(httpClient, "the streamable-HTTP mock connects (SSE tools/list)");
    assert.equal(httpRegistry.get("echo")!.spec.description, "mock over http");
    const httpResults = await executeToolCalls(httpRegistry, [{ id: "h1", name: "echo", arguments: '{"text":"over http"}' }]);
    assert.equal(httpResults[0].content, "http: over http");
    assert.ok(sawSession.list && sawSession.call, "the session id is sent on later requests");
    httpClient!.abort();
    ok("mcp: streamable-HTTP server — JSON + SSE answers, session id");
  } finally {
    httpClient?.abort();
    httpServer.close();
  }
}

console.log(`\n${checks} check groups passed`);
