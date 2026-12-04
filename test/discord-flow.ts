import { gemmaMessages } from "../src/llm/gemma.js";
/** Exercise the real entrypoint and event handlers without Discord or real sleeps. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Client, ChannelType, Collection, type Message, type GuildTextBasedChannel } from "discord.js";
import { InterruptedError, LlmClient, type ChatMessage, type ChatResult, type StreamCallbacks } from "../src/llm/client.js";
import { CHIME_SYSTEM_PROMPT } from "../src/bot/chime.js";

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
async function ticks(): Promise<void> { for (let i = 0; i < 30; i++) await tick(); }
let now = 1_800_000_000_000;
Date.now = () => now;
type Timer = { at: number; fn: () => void; unref(): Timer };
const timers = new Set<Timer>();
globalThis.setTimeout = ((fn: () => void, ms = 0) => {
  const timer: Timer = { at: now + ms, fn, unref() { return this; } };
  timers.add(timer);
  return timer;
}) as unknown as typeof setTimeout;
globalThis.clearTimeout = ((timer: Timer) => { timers.delete(timer); }) as unknown as typeof clearTimeout;
async function advance(ms: number): Promise<void> {
  const end = now + ms;
  for (;;) {
    const timer = [...timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!timer) break;
    now = timer.at;
    timers.delete(timer);
    timer.fn();
    await ticks();
  }
  now = end;
  await ticks();
}

let client!: Client;
Client.prototype.login = async function (): Promise<string> {
  client = this;
  this.user = { id: "bot", username: "Glove", tag: "Glove" } as Client["user"];
  return "fake-token";
};
Client.prototype.destroy = async function (): Promise<void> {};
const requests: ChatMessage[][] = [];
let duringChat: ((signal?: AbortSignal, callbacks?: StreamCallbacks) => Promise<ChatResult>) | undefined;
let chimeRespond = false;
LlmClient.prototype.chat = async function (messages, _callbacks, _tools, signal, options): Promise<ChatResult> {
  requests.push(structuredClone(process.env.FLOW_MODE === "gemma" ? gemmaMessages(messages, options?.reasoningFromIndex) : messages));
  if (signal?.aborted) throw new InterruptedError();
  const hook = duringChat;
  duringChat = undefined;
  if (hook) return hook(signal, _callbacks);
  if (messages.at(-1)?.role === "user" && messages.at(-1)?.metadata?.kind === "chime-decision" && messages.at(-1)?.content === CHIME_SYSTEM_PROMPT) {
    assert.equal(options?.maxTokens, undefined, "chime decisions use the endpoint output limit");
    return { content: "", reasoning: "decision reasoning", toolCalls: [{ id: `decision-${requests.length}`, name: "chime",
      arguments: JSON.stringify({ respond: chimeRespond, reason: "conversation settled" }) }] };
  }
  return { content: `answer ${requests.length}`, reasoning: "reply reasoning", toolCalls: [] };
};

type FakeMessage = Message & { content: string };
const history = new Map<string, FakeMessage>();
let postedId = 0;
let pageHook: (() => Promise<void>) | undefined;
let oneHook: (() => Promise<void>) | undefined;
const channel = {
  id: "channel", name: "general", guildId: "guild", guild: { id: "guild", name: "Test Server" }, type: ChannelType.GuildText,
  isTextBased: () => true,
  sendTyping: async () => {},
  messages: {
    fetch: async (options: { message?: string; before?: string; limit?: number }) => {
      const hook = options.message ? oneHook : pageHook;
      if (options.message) oneHook = undefined; else pageHook = undefined;
      // Take the REST snapshot before allowing gateway activity to race it.
      const items = [...history.values()].filter((m) => !options.before || BigInt(m.id) < BigInt(options.before))
        .sort((a, b) => Number(BigInt(b.id) - BigInt(a.id))).slice(0, options.limit ?? 100);
      const single = options.message ? history.get(options.message) : undefined;
      await hook?.();
      if (options.message) {
        if (!single) throw Object.assign(new Error("unknown message"), { code: 10008 });
        return single;
      }
      return new Collection(items.map((m) => [m.id, m]));
    },
  },
  send: async ({ content }: { content: string }) => {
    postedId = Math.max(postedId, ...[...history.keys()].map(Number)) + 1;
    const message = makeMessage(String(postedId), content, "bot");
    history.set(message.id, message);
    client.emit("messageCreate", message);
    return message;
  },
} as unknown as GuildTextBasedChannel;

function makeMessage(id: string, content: string, authorId = "human"): FakeMessage {
  const message = {
    id, content, channel, channelId: channel.id, guildId: "guild", guild: { id: "guild" },
    author: { id: authorId, username: authorId, bot: authorId !== "human" },
    createdTimestamp: now, editedTimestamp: null, partial: false,
    attachments: new Collection(), reactions: { cache: new Collection() },
    mentions: { has: (id: string) => message.content.includes(`<@${id}>`), users: new Collection(), members: new Collection() },
    toJSON: () => ({ id, content: message.content, author: message.author, createdTimestamp: message.createdTimestamp }),
    edit: async ({ content }: { content: string }) => {
      const previous = { ...message };
      message.content = content;
      client.emit("messageUpdate", previous as unknown as Message, message as unknown as Message);
      return message;
    },
    delete: async () => { history.delete(id); client.emit("messageDelete", message as unknown as Message); },
  };
  return message as unknown as FakeMessage;
}
function create(id: string, content: string, authorId = "human"): FakeMessage {
  const message = makeMessage(id, content, authorId);
  history.set(id, message);
  client.emit("messageCreate", message);
  return message;
}
function edit(message: FakeMessage, content: string): FakeMessage {
  const updated = { ...message, content, editedTimestamp: now } as FakeMessage;
  history.set(message.id, updated);
  client.emit("messageUpdate", message, updated);
  return updated;
}
const prompt = (): string => JSON.stringify(requests.at(-1));
function entries(): Array<{ content: string; ids: string[] }> {
  return JSON.parse(fs.readFileSync(path.join(process.cwd(), "chats.json"), "utf8")).channels.channel.entries;
}

async function run(): Promise<void> {
  let release!: () => void;
  await import("../src/index.js");
  await ticks();
  assert(client);
  client.channels.cache.set(channel.id, channel);
  if (process.env.FLOW_MODE === "chime-off") {
    now += 100_000;
    assert(entries().some((entry) => entry.content.includes("Decision complete: no reply to this message.")), "restart retains old NO instructions");
    for (const entry of entries()) {
      for (const id of entry.ids) history.set(id, makeMessage(id, entry.content, entry.content.startsWith("answer") ? "bot" : "human"));
    }
    create("900", "<@bot> reply with chime disabled");
    await advance(200);
    assert.equal(requests.length, 1, "disabled chime makes only a reply call");
    const reply = requests[0];
    assert(reply.some((message) => String(message.content).includes("Decision complete: no reply to this message.")), "historical decisions remain intact");
    assert(reply.some((message) => String(message.content).includes("@Glove reply with chime disabled")), "the trigger is the reply request's newest message");

    // A generation cut off before any answer text (finish_reason "length", no
    // tool call) is not an empty answer — it is the endpoint running out of
    // room mid-generation. The turn recovers (compacting the context when it
    // can) and retries instead of posting "the model returned no response".
    {
      const count = requests.length;
      duringChat = async () => ({
        content: "",
        toolCalls: [],
        finishReason: "length",
        reasoning: "Let me finalize it.",
        usage: { input: 1000, output: 500 },
      });
      create("950", "<@bot> answer cut off mid-generation");
      await advance(9999);
      assert(requests.length >= count + 2, "the cut-off reply is retried, not accepted as an empty answer");
      const botTexts = [...history.values()].filter((m) => m.author.bot).map((m) => String(m.content));
      assert(!botTexts.some((m) => m.includes("the model returned no response")), "a cut-off is never posted as an empty answer");
      assert(entries().some((e) => e.content.includes("cut off mid-generation")), "the turn's trigger stays in the context");
    }
    process.emit("SIGTERM");
    return;
  }
  if (process.env.FLOW_MODE === "restart") {
    now += 100_000;
    for (const entry of entries()) {
      for (const id of entry.ids) {
        const message = makeMessage(id, entry.content, "answer" === entry.content.slice(0, 6) ||
          entry.content === "uninterrupted reply" ? "bot" : entry.content === "!clear" ? "other-bot" : "human");
        history.set(id, message);
      }
    }
    // A restart must not import pre-clear history or old UI lines.
    const old = makeMessage("100", "pre-clear retired history");
    old.createdTimestamp = 1_800_000_000_000;
    history.set(old.id, old);
    history.set("2202", makeMessage("2202", "🤔 *old UI line*", "bot"));
    for (let id = 2400; id <= 2520; id++) history.set(String(id), makeMessage(String(id), `offline gap ${id}`));
    client.emit("clientReady", client as never);
    await ticks();
    create("2600", "<@bot> check restart history");
    await advance(200);
    assert.equal(requests.length, 1);
    for (let id = 2400; id <= 2520; id++) assert(prompt().includes(`offline gap ${id}`));
    assert(prompt().includes("uninterrupted reply"), "the persisted model reply survives catch-up");
    assert(!prompt().includes("pre-clear retired history"));
    assert(!prompt().includes("old UI line"));

    // A deleted channel cannot be restored by an in-flight REST response.
    pageHook = () => new Promise<void>((resolve) => { release = resolve; });
    create("2700", "<@bot> channel disappears during refresh");
    await advance(200);
    client.emit("channelDelete", channel);
    release();
    await ticks();
    await advance(200);
    assert.equal(requests.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(process.cwd(), "chats.json"), "utf8"));
    assert.equal(saved.channels.channel, undefined);
    process.emit("SIGTERM");
    return;
  }
  if (process.env.FLOW_MODE === "chime" || process.env.FLOW_MODE === "gemma") {
    create("100", "first ambient message");
    await advance(100);
    create("200", "newest ambient message", "other-bot");
    await advance(100);
    // Typing is not activity: it must not hold the stillness wait — the
    // decision goes out over the settled conversation without a typing hold.
    client.emit("typingStart", { channel, user: { id: "human" } } as never);
    await advance(999);
    assert.equal(requests.length, 1, "only the newest ambient trigger decides after stillness — typing did not hold the wait");
    assert(prompt().includes("first ambient message"));
    assert.equal(requests[0][0].role, "system");
    assert.equal(requests[0][1].role, "user");
    assert.deepEqual(requests[0][1].metadata, { sourceRole: "system", kind: "channel-identity" });
    assert(String(requests[0][1].content).includes('channels["channel"]'));
    assert(String(requests[0][1].content).includes('name "general"'));
    assert(String(requests[0][1].content).includes('name "Test Server"'), "the guild name is rendered in the identity sentence");
    const savedChannel = JSON.parse(fs.readFileSync(path.join(process.cwd(), "chats.json"), "utf8")).channels.channel.channel;
    assert.deepEqual(savedChannel, { id: "channel", name: "general", guildId: "guild", guildName: "Test Server" });
    assert(prompt().includes("other-bot (bot): newest ambient message"));
    assert(entries().some((e) => e.content.includes("conversation settled")), "completed NO exchange is retained");
    assert(!entries().some((e) => e.content.startsWith("🔕")), "NO delivery is UI only");
    create("250", "<@bot> answer after NO");
    await advance(200);
    assert.equal(requests.length, 2, "a mention after NO bypasses the decision gate");
    const noMention = requests.at(-1)!;
    assert(noMention.some((m) => typeof m.content === "string" && m.content.includes("Decision complete: no reply to this message.")));
    if (process.env.FLOW_MODE === "gemma") {
      assert(!noMention.some(message => message.reasoningContent), "old NO thoughts are omitted from a new mention");
      assert(entries().some(entry => entry.reasoning === "decision reasoning"), "stored decision thoughts survive wire filtering");
    }
    assert.equal(noMention.at(-1)?.role, "user", "the reply request is the shared context; the trigger is its newest message");
    assert(String(noMention.at(-1)?.content).includes("@Glove answer after NO"));
    // An edit no longer interrupts the decision: it is synced into the
    // context while the decision runs. Only a new message aborts it — and
    // that newer message's own turn supersedes the decision, deciding over
    // the still conversation with the synced edit in context.
    duringChat = async (signal) => {
      const ambient = history.get("200")!;
      edit(ambient, "edited during chime decision");
      await ticks();
      assert.equal(signal?.aborted, false, "an edit no longer interrupts the decision");
      create("320", "a newer ambient interrupts the decision");
      await ticks();
      assert(signal?.aborted);
      throw new InterruptedError();
    };
    chimeRespond = true;
    create("300", "another ambient trigger");
    await advance(200);
    assert.equal(requests.length, 3, "the interrupted decision produces no reply");
    await advance(200);
    assert.equal(requests.length, 5, "the newer turn's YES decision runs one reply");
    if (process.env.FLOW_MODE === "gemma") {
      assert.equal(requests.at(-1)!.filter(message => message.reasoningContent).length, 1, "only the current YES thoughts extend into the reply");
      assert.equal(requests.at(-1)!.find(message => message.reasoningContent)?.reasoningContent, "decision reasoning");
    }
    assert(prompt().includes("edited during chime decision"));
    assert(!prompt().includes("🔕"));
    create("400", "<@bot> mention always answers");
    await advance(200);
    assert.equal(requests.length, 6, "mentions bypass the chime decision");
    assert(!prompt().includes("🔕"));
    duringChat = async () => {
      // Accept YES, then interrupt its reply with a newer direct mention.
      duringChat = async (signal) => {
        create("600", "<@bot> answer after interrupted YES");
        assert(signal?.aborted);
        throw new InterruptedError();
      };
      return { content: "", toolCalls: [{ id: "interrupted-yes", name: "chime", arguments: '{"respond":true,"reason":"reply warranted"}' }] };
    };
    create("500", "ambient before interrupted YES");
    await advance(200);
    assert.equal(requests.length, 8, "YES enters reply before being interrupted");
    assert(requests.at(-1)!.some((m) => String(m.content).includes("ambient before interrupted YES")));
    await advance(200);
    assert.equal(requests.length, 9, "newer mention supersedes interrupted chime without a decision call");
    const afterYes = requests.at(-1)!;
    if (process.env.FLOW_MODE === "gemma") assert(!afterYes.some(message => message.reasoningContent), "superseding turn drops previous YES reasoning");
    assert(afterYes.some((m) => m.toolCalls?.some((call) => call.id === "interrupted-yes")), "completed YES stays in history");
    assert(String(afterYes.at(-1)?.content).includes("@Glove answer after interrupted YES"));
    duringChat = async () => {
      duringChat = async (signal) => {
        // The edit in flight is synced without interrupting; only the new
        // message aborts the reply. The newer message's own turn then
        // supersedes the interrupted chime and answers over the retained
        // decision history.
        edit(history.get("200")!, "edited while the reply was in flight");
        await ticks();
        assert.equal(signal?.aborted, false, "an edit no longer interrupts the reply");
        create("750", "a newer ambient interrupts the reply");
        await ticks();
        assert(signal?.aborted);
        throw new InterruptedError();
      };
      return { content: "", toolCalls: [{ id: "retry-yes", name: "chime", arguments: '{"respond":true,"reason":"continue"}' }] };
    };
    create("700", "ambient reply interrupted by a newer message");
    await advance(200);
    assert.equal(requests.length, 11);
    await advance(9999);
    assert.equal(requests.length, 13, "the newer turn answers over the retained decision history");
    const retriedYes = requests.at(-1)!;
    assert(retriedYes.some((m) => m.toolCalls?.some((call) => call.id === "retry-yes")), "the interrupted turn's YES decision stays in history");
    assert(retriedYes.some((m) => String(m.content).includes("edited while the reply was in flight")), "the edit reached the model without an interruption");
    assert(retriedYes.some((m) => String(m.content).includes("a newer ambient interrupts the reply")));
    // A mention turn with an executed tool round: the round's acknowledgment
    // executes (a textless chime-only round keeps its call — only a call
    // beside reply text is dropped), the reply streams partial text and
    // thinking, and a newer ambient message interrupts. An ambient message
    // does not supersede a mention — the turn retries, and the retry carries
    // the recorded round (its call and result) first, then the partial
    // generation (its thinking travels with it) and the meta instruction.
    duringChat = async () => {
      duringChat = async (signal, callbacks) => {
        callbacks?.onReasoning?.("thinking after the tool round");
        callbacks?.onDelta?.("partial after the tool round");
        create("875", "a newer ambient interrupts the mention reply");
        await ticks();
        assert(signal?.aborted, "the newer message interrupts the reply");
        throw new InterruptedError();
      };
      return {
        content: "",
        reasoning: "narration reasoning",
        toolCalls: [{ id: "mention-round-chime", name: "chime", arguments: '{"respond":true,"reason":"acknowledged"}' }],
      };
    };
    create("860", "<@bot> mention with a tool round");
    await advance(9999);
    const carriedRetry = requests.find((r) => r.some((m) => m.metadata?.kind === "interruption-continuation"));
    assert(carriedRetry, "the interrupted mention turn retries (a newer ambient does not supersede it)");
    const roundIndex = carriedRetry!.findIndex((m) => m.role === "assistant" && m.toolCalls?.some((c) => c.id === "mention-round-chime"));
    assert(roundIndex !== -1, "the executed round's call is in the retry prompt");
    assert(carriedRetry!.some((m) => m.role === "tool" && m.toolCallId === "mention-round-chime"), "the round's result is in the retry prompt");
    const partialIndex = carriedRetry!.findIndex((m) => m.role === "assistant" && String(m.content).includes("partial after the tool round"));
    assert(partialIndex > roundIndex, "the partial generation is carried after the recorded round");
    assert.equal(carriedRetry![partialIndex].reasoningContent, "thinking after the tool round", "the partial thinking travels with the partial");
    const metaIndex = carriedRetry!.findIndex((m) => m.role === "user" && m.metadata?.kind === "interruption-continuation");
    assert.equal(metaIndex, partialIndex + 1, "the meta continuation instruction follows the carried partial");
    assert(carriedRetry!.some((m) => String(m.content).includes("a newer ambient interrupts the mention reply")), "the interrupting message is in the rebuilt context");
    assert(!entries().some((e) => String(e.content).includes("partial after the tool round")), "the carried partial stays out of the persisted context");
    if (process.env.FLOW_MODE === "gemma") {
      const count = requests.length;
      duringChat = async () => {
        duringChat = async () => {
          const secondRound = requests.at(-1)!;
          assert(secondRound.some(message => message.reasoningContent === "active tool reasoning"), "tool thinking remains in the next round");
          assert(!secondRound.some(message => message.reasoningContent === "reply reasoning"), "past final thoughts are omitted");
          return { content: "tool continuation answer", toolCalls: [] };
        };
        return { content: "", reasoning: "active tool reasoning", toolCalls: [{ id: "reply-chime", name: "chime", arguments: '{"respond":true,"reason":"continue"}' }] };
      };
      create("800", "<@bot> continue with a tool");
      await advance(200);
      assert.equal(requests.length, count + 2, "Gemma completes a tool round and its reply");
      assert(entries().some(entry => entry.reasoning === "active tool reasoning"));
      const beforeInterrupt = requests.length;
      duringChat = async () => {
        duringChat = async signal => {
          edit(history.get("200")!, "edited during the tool round");
          await ticks();
          assert.equal(signal?.aborted, false, "an edit no longer interrupts the tool round");
          create("950", "a newer ambient interrupts the tool round");
          await ticks();
          assert(signal?.aborted);
          duringChat = async () => {
            assert(requests.at(-1)!.some(message => message.reasoningContent === "retained tool reasoning"),
              "current-turn thoughts survive an interrupted tool attempt");
            return { content: "retained result answer", toolCalls: [] };
          };
          throw new InterruptedError();
        };
        return { content: "", reasoning: "retained tool reasoning", toolCalls: [{ id: "retained-chime", name: "chime", arguments: '{"respond":true}' }] };
      };
      create("900", "<@bot> continue after interruption");
      await advance(200);
      assert.equal(requests.length, beforeInterrupt + 2);
      await advance(10000);
      assert.equal(requests.length, beforeInterrupt + 3, "retained tool work continues without replaying the tool");

    }
    // A chime call that is the round's only call, next to the round's reply
    // text, ends the turn with that text: it used to execute and run another
    // round, whose text posted as a second reply after the first.
    {
      const count = requests.length;
      const botMessages = (): number => [...history.values()].filter((m) => m.author.bot).length;
      const before = botMessages();
      duringChat = async () => ({
        content: "a chime call beside a reply text stands alone",
        toolCalls: [{ id: "solo-reply-chime", name: "chime", arguments: '{"respond":false,"reason":"already delivered"}' }],
      });
      create("980", "<@bot> answer once, with a stray chime call");
      await advance(9999);
      assert.equal(requests.length, count + 1, "the stray chime call does not spawn another round");
      assert.equal(botMessages() - before, 1, "the reply posts once, with no second reply after it");
    }
    // The reply-side chime acknowledgment is internal plumbing: its call
    // never becomes an activity line, so the model's decision reason never
    // reaches the channel (it used to post 🔧 *chime(respond=false, reason=…)*).
    assert(![...history.values()].some((m) => m.author.bot && String(m.content).includes("chime(")),
      "no reply-side chime call is posted as an activity line");
    process.emit("SIGTERM");
    return;
  }

  // A newer stable mention waits behind a continuously edited bot message.
  let streamed = create("100", "unfinished", "other-bot");
  await advance(50);
  create("200", "<@bot> explain the result");
  await advance(50);
  streamed = edit(streamed, "still unfinished");
  await advance(100);
  assert.equal(requests.length, 0, "no model call before earlier pending text stabilizes");
  streamed = edit(streamed, "final streamed result");
  await advance(199);
  assert.equal(requests.length, 0);
  await advance(1);
  assert.equal(requests.length, 1);
  assert(prompt().includes("other-bot (bot): final streamed result"));
  assert(!prompt().includes("unfinished"));

  // A deletion while pending contributes neither context nor a turn.
  const deleted = create("300", "<@bot> deleted pending trigger");
  await deleted.delete();
  await advance(200);
  assert.equal(requests.length, 1);
  assert(!entries().some((e) => e.ids.includes("300")));

  // An edit that lands during the pre-turn REST catch-up is synced by its
  // gateway event; it does not interrupt the model, and it restarts the
  // stillness wait — the attempt answers over the updated text once the
  // channel is still again.
  pageHook = async () => { streamed = edit(streamed, "newer gateway result"); };
  create("400", "<@bot> check fresh data");
  await advance(200);
  assert.equal(requests.length, 1, "an edit during the REST catch-up holds the stillness wait without interrupting");
  await advance(200);
  assert.equal(requests.length, 2);
  assert(prompt().includes("newer gateway result"));
  assert(!prompt().includes("final streamed result"));

  // An edit during generation does not abort the attempt (the model keeps
  // generating, and the edit is synced into the context); only a new
  // message interrupts. The retry sees the edit and the message and carries
  // the interrupted partial generation over, with a meta instruction keeping
  // the model locked in with reality.
  duringChat = async (signal, callbacks) => {
    callbacks?.onDelta?.("partial answer before the interruption");
    callbacks?.onReasoning?.("partial thinking before the interruption");
    streamed = edit(streamed, "edited during generation");
    await ticks();
    assert.equal(signal?.aborted, false, "an edit no longer interrupts the model");
    create("550", "a new message interrupts the reply");
    await ticks();
    assert(signal?.aborted);
    throw new InterruptedError();
  };
  create("500", "<@bot> wait for the interruption");
  await advance(200);
  assert.equal(requests.length, 3);
  await advance(200);
  assert.equal(requests.length, 4);
  assert(prompt().includes("edited during generation"));
  assert(prompt().includes("a new message interrupts the reply"));
  const retryPrompt = requests.at(-1)!;
  const partialIndex = retryPrompt.findIndex((m) => m.role === "assistant" && String(m.content).includes("partial answer before the interruption"));
  assert(partialIndex !== -1, "the partial generation is carried into the retry");
  assert.equal(retryPrompt[partialIndex].reasoningContent, "partial thinking before the interruption", "the partial thinking travels with the carried partial");
  const metaIndex = retryPrompt.findIndex((m) => m.role === "user" && m.metadata?.kind === "interruption-continuation" && String(m.content).includes("interrupted by a new message"));
  assert.equal(metaIndex, partialIndex + 1, "the meta continuation instruction follows the carried partial");
  assert(!entries().some((e) => e.content === "answer 3"));
  assert(!entries().some((e) => String(e.content).includes("partial answer before the interruption")), "the carried partial stays out of the persisted context");

  // A partial update holds the earlier gate until complete REST data returns.
  oneHook = () => new Promise<void>((resolve) => { release = resolve; });
  const pending = create("600", "partial placeholder", "other-bot");
  const complete = { ...pending, content: "complete fetched message", editedTimestamp: now } as FakeMessage;
  history.set("600", complete);
  const partial = { ...pending, partial: true, author: null } as unknown as Message;
  client.emit("messageUpdate", pending, partial);
  await ticks();
  create("700", "<@bot> use the complete message");
  await advance(200);
  assert.equal(requests.length, 4, "a held older update prevents a newer mention from starting");
  release();
  await ticks();
  await advance(199);
  assert.equal(requests.length, 4);
  await advance(1);
  assert.equal(requests.length, 5);
  assert(prompt().includes("complete fetched message"));
  assert(!prompt().includes("partial placeholder"));

  // Stable human clear resets history and survives the persisted checkpoint.
  create("800", "<@bot> !clear");
  await advance(200);
  assert.deepEqual(entries(), []);
  assert.equal(requests.length, 5);
  await advance(1);
  create("900", "<@bot> fresh conversation");
  await advance(200);
  assert.equal(requests.length, 6);
  assert(prompt().includes("fresh conversation"));
  assert(!prompt().includes("complete fetched message"));
  assert(!prompt().includes("chime: no"));

  // Reaction REST snapshots must correct a pending message after a missed edit.
  const reactionPending = create("1000", "stale reaction placeholder", "other-bot");
  await advance(100);
  const reactionFresh = { ...reactionPending, content: "final text recovered by reaction", editedTimestamp: now } as FakeMessage;
  history.set(reactionFresh.id, reactionFresh);
  client.emit("messageReactionRemoveAll", reactionPending);
  await ticks();
  create("1100", "<@bot> read the reaction message");
  await advance(100);
  assert.equal(requests.length, 6, "reaction observation restarts stability for changed pending text");
  await advance(100);
  assert.equal(requests.length, 7);
  assert(prompt().includes("final text recovered by reaction"));
  assert(!prompt().includes("stale reaction placeholder"));

  // A gateway reconnect can miss edits and deletes; the missed IDs were
  // never settled this process, so the pre-turn REST reconcile recovers
  // both before the first attempt answers.
  client.emit("shardReconnecting", 0);
  history.set("1000", { ...reactionFresh, content: "edit recovered by pre-turn REST", editedTimestamp: now } as FakeMessage);
  history.delete("900");
  create("1200", "<@bot> reconcile missed events");
  await advance(200);
  assert.equal(requests.length, 8, "missed edits and deletes are recovered before the first attempt");
  assert(prompt().includes("edit recovered by pre-turn REST"));
  assert(!prompt().includes("fresh conversation"));

  // A deleted message cannot be restored by its delayed partial-update fetch.
  oneHook = () => new Promise<void>((resolve) => { release = resolve; });
  const doomed = create("1300", "<@bot> removed during partial fetch");
  client.emit("messageUpdate", doomed, { ...doomed, partial: true, author: null } as unknown as Message);
  await ticks();
  await doomed.delete();
  release();
  await ticks();
  await advance(200);
  assert.equal(requests.length, 8);
  assert(!entries().some((e) => e.ids.includes(doomed.id)));

  // Typing does not extend the quiet window: a composing user cannot hold a
  // queued mention. The burst answers over the full prompt promptly (the
  // newer mention covers the older one once).
  create("1400", "<@bot> older queued question");
  await advance(100);
  create("1500", "<@bot> newest queued question");
  await advance(100);
  client.emit("typingStart", { channel, user: { id: "human" } } as never);
  await advance(999);
  assert.equal(requests.length, 9, "a burst of mentions produces one answer over the full prompt — typing did not hold the wait");
  assert(prompt().includes("older queued question"));
  assert(prompt().includes("newest queued question"));

  // Other bots cannot clear history; own activity cannot cancel a model call.
  create("1600", "!clear", "other-bot");
  duringChat = async (signal) => {
    await channel.send({ content: "🤔 *own activity*" });
    assert.equal(signal?.aborted, false);
    return { content: "uninterrupted reply", toolCalls: [] };
  };
  create("1700", "<@bot> keep the bot clear as text");
  await advance(200);
  assert.equal(requests.length, 10);
  assert(prompt().includes("other-bot (bot): !clear"));
  assert(prompt().includes("newest queued question"));
  assert(entries().some((e) => e.content === "uninterrupted reply"));

  // More than a page of missed gateway arrivals is paginated by the
  // catch-up and merged like an offline gap, so the first attempt already
  // answers over the whole gap.
  for (let id = 1800; id <= 1920; id++) history.set(String(id), makeMessage(String(id), `online missed gap ${id}`));
  create("2000", "<@bot> include the whole missed gap");
  await advance(200);
  assert.equal(requests.length, 11, "a multi-page gap is merged before the first attempt");
  for (let id = 1800; id <= 1920; id++) assert(prompt().includes(`online missed gap ${id}`));

  // A REST permission failure cannot cause an answer from incomplete history.
  pageHook = async () => { throw Object.assign(new Error("forbidden snapshot"), { code: 50013 }); };
  create("2100", "<@bot> failed refresh");
  await advance(200);
  assert.equal(requests.length, 11);
  create("2200", "<@bot> refresh restored");
  await advance(200);
  assert.equal(requests.length, 12);
  assert(prompt().includes("refresh restored"));

  process.emit("SIGTERM");
}

void run().catch((error) => { console.error(error); process.exit(1); });
