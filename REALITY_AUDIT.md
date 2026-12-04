# Reality audit — where the model's view diverges from what actually happened

Scope: every place the bot's rendering of a channel, a turn or a tool outcome can
differ from the event it stands for, in a way that misleads the model rather than
merely losing information. Baseline at time of writing: `npm test` green (276
groups), `npm run typecheck` clean.

Ranked by how badly it distorts the model's picture. "Pinned" notes whether a
`test/smoke.ts` group would need to change with the fix (AGENTS.md §5 requires
asking before touching those semantics).

---

## A. The model is never told what it is answering

### A1. The trigger is unmarked in the prompt — `HIGH`

`MODEL_SYSTEM_PROMPT` defaults to `""`, and `buildChannelContext`
(`src/bot/context.ts:497`) returns the plain entry list with no trailing
instruction; README/AGENTS confirm this is deliberate ("no tool guidance or phase
instructions are added to that master prompt"). The **only** signal that the model
was addressed is the `@Name` mention rendering inside a user message.

Three consequences:

1. **Reply-triggered turns carry no signal at all.** `toMessageLike`
   (`src/bot/context.ts:53`) drops `Message#reference`, and `replaceMentionText`
   (`src/bot/router.ts:55`) only rewrites `<@id>` *tokens inside `content`*. When a
   user presses Reply on the bot, Discord puts no `<@id>` token in the content, so
   the committed entry is just `Bob: yes`. The model cannot know it was addressed,
   nor what the reply refers to — it has to infer from the preceding assistant
   entry.
   - Worth verifying live: `isMentionOf` (`src/bot/router.ts:34`) is
     `message.mentions.has(botId)`, and discord.js only returns true for a replied
     user when that user is *also* in `mentions.users`
     (`node_modules/discord.js/src/structures/MessageMentions.js:267`). If Discord
     does not include the reply target there, a bare Reply queues **no turn at
     all**, contradicting the documented "talk back" UX. Either outcome is a bug:
     no turn, or a turn the model can't see.
2. **Messages that arrive after the trigger are indistinguishable from it.**
   `onCommit` puts every stable message into the context; only mentions queue a
   turn. A message that commits while the turn is in flight (or on a retry) lands
   in the prompt with nothing marking it as "after". The code has precise
   supersede logic (`newestPendingMentionAfter`, `newestUserEntryAfter`) but none
   of it reaches the wire, so the model can answer a question that was already
   superseded.
3. **Two queued mentions in a row** produce a second prompt whose tail is
   `[mention 1, reply 1, mention 2]` — fine — but any ambient message between them
   is again unmarked.

*Fix:* append one transient trailing user message through the existing
`systemInstructionMessage(...)` / `sourceRole: "system"` mechanism that chime,
compaction and channel-identity already use, e.g. `Answer Alice's message "…"
(sent 14:05).` It is exactly the shape chime decisions use, so it costs nothing
architecturally. Trade-off to raise with the user first: it breaks the
"shared context as-is" prefix-stability property the last commits deliberately
established. Cheaper variant: mark the trigger entry only (`*→ answering this*`
suffix on that entry's rendered text) — same prefix problem, smaller diff.

### A2. Empty, embed-only, sticker-only and reply-only messages vanish — `HIGH`

`src/bot/context.ts:621` drops an entry when
`body === "" && images === 0 && files === 0 && !toolCalls && !reasoning`. And
`toMessageLike` (`src/bot/context.ts:53`) reads only `id`, `content`, `author`,
`mentionNames`, `attachments`, `reactions`, `createdTimestamp` — there is **no
reference to `embeds`, `sticker`, `poll`, `reference` or `messageSnapshots`
anywhere in `src/`** (verified by grep).

So these all become nothing in the model's reality:

- a webhook posting a rich embed (GitHub/YouTube/announcement cards),
- a bot's embed-only reply,
- a sticker-only or poll message,
- a quote/reply with no text of its own.

The model then sees an unexplained hole in the conversation where a human saw
content, and is free to fill it. The archive *does* record the raw message, so
the bytes exist.

*Fix:* synthesize a one-line placeholder in `toMessageLike`/`contextToMessages`
— `[embed: <title> — <description>]`, `[sticker]`, `[poll: …]`,
`[reply to <id>]`, or at minimum `[message with no text]`. Cheap, additive, and
it turns a silent loss into an honest note. Not pinned by tests (no group covers
embeds today).

---

## B. History that silently disappears or changes underneath the model

### B1. `MODEL_CONTEXT_MAX_MESSAGES` counts *entries*, not messages — `HIGH`

`src/bot/context.ts:516`:

```ts
const entries = context.snapshot();
const imageWindowStart = entries.length - opts.maxMessages;
```

`entries` includes assistant round entries, `tool` entries, chime-exchange
entries and the summary. One turn with three tool rounds adds ~7 entries, so the
default `MODEL_CONTEXT_MAX_MESSAGES=100` covers roughly **14 turns**, not 100
Discord messages — and the shortfall grows with tool chatter, exactly when the
context is busiest.

Worse, the note the model is shown is *false*. `src/bot/context.ts:548` and
`:565` say `older than the image window` / `older than the file window`, while
the docstring at `src/bot/context.ts:491` and AGENTS.md both promise "the newest
`MODEL_CONTEXT_MAX_MESSAGES` **entries**" / "**messages**". The model reads
"older than the last 100 messages" and concludes recent attachments should have
been included.

*Fix:* compute the window over `kind === "user"` entries (a message index), or at
minimum make the note state the real rule. Pinned? The window arithmetic is not
directly asserted, but the note text appears in test expectations — check before
changing.

### B2. Edits are invisible; deletions leave no trace — `MEDIUM-HIGH`, pinned

- `syncMessageUpdate` replaces `content` in place with no marker. The stability
  gate covers *pending* messages, but the common case — someone fixes a typo after
  the bot has already read and reasoned about the message — is a silent rewrite.
  The model's earlier reasoning referred to text that no longer exists, and nothing
  says so.
- `removeMessage` splices the entry out entirely. The context then reads as though
  the message never existed: the model's own prior replies that quote it become
  incoherent, and it cannot tell that content was withdrawn.

*Fix:* an `edited` flag rendered as `… (edited 14:07)`, and a tombstone
`[message was deleted]` when a removed entry is still inside the visible window.
Both change context-rendering semantics that `test/discord-flow.ts` and
`test/smoke.ts` pin — needs the user's sign-off per AGENTS.md §5.

### B3. The model's own empty turn is recorded, then dropped from its context — `MEDIUM`

On an empty completion `writer.finish` posts `*(the model returned no response)*`
(`src/bot/writer.ts:650`) and `recordTurn` stores it as `content` with
`modelContent: ""`. `contextToMessages` uses `e.modelContent ?? e.content`
(`src/bot/context.ts:574`) → `""` → the entry renders empty and is dropped by the
rule at `:621`.

The channel shows a note; the model's history shows a gap. It never learns that
its previous attempt produced nothing, which is precisely the fact it would need
to avoid repeating the same empty answer.

*Fix:* don't write `modelContent: ""` for the empty case (let the note be the
content), or render a placeholder for an assistant entry with empty `modelContent`.

### B4. Compaction leaves the context starting mid-air — `MEDIUM`

`COMPACTION_SYSTEM_PROMPT` lets the summary assert "Decisions made and why" —
claims about what happened. It is labelled
`Compacted earlier context (summary):` (`src/bot/context.ts:512`), which helps,
but it carries **no coverage window and no timestamp**, and it is a `user` message,
so the model can weight its assertions like a human's words.

`emergencyShrink`/`emergencyTrim` can additionally drop the summary and the oldest
entries with **no tombstone at all**, leaving a context that begins mid-conversation.

*Fix:* require the fold instruction to open with the time range it covers, and
emit a one-line marker when entries were dropped (`[N earlier messages were
dropped to fit the model's context]`). The second half is pinned context
semantics.

---

## C. Provenance that goes stale

### C1. Author identity is frozen at capture time; nicknames are never tracked — `MEDIUM-HIGH`

`entry.user` is set once at commit/seed and `speakerLabel` renders it verbatim.
There is **no `guildMemberUpdate` (or `userUpdate`) listener anywhere in `src/`**
— the only handlers are `messageCreate`, `messageUpdate`, four reaction events,
`shardReconnecting`, `messageDelete`, `messageDeleteBulk`, `channelUpdate`,
`guildUpdate`, `channelDelete` (`src/index.ts:1235-1434`).

- A member who changes their server nickname keeps the old name in every
  already-captured entry — including entries in the *current* turn's prompt. Two
  entries can attribute one person to two names, or attribute a name to the wrong
  person after a rename.
- `toMessageLike` uses `m.member?.displayName ?? m.author.username`
  (`src/bot/context.ts:57`). When there is no nickname the **global username** is
  used, which is a different string from what a human reading the channel sees,
  and inconsistent with how other tools render the same member.

*Fix:* handle `guildMemberUpdate` and rewrite `user` on matching entries (the same
shape as `refreshChannelIdentity`, which already handles channel/guild renames);
fall back to a guild-member-cache lookup for uncached authors.

### C2. Mention resolution degrades silently to raw snowflakes — `MEDIUM`

`replaceMentionText`'s regex is `/<@!?([A-Za-z0-9-]+)>/g`
(`src/bot/router.ts:56`). Therefore:

- `<@&role>` and `<#channel>` **never match** and stay opaque to the model;
- an unresolved user mention stays as `<@1234567890123456789>`;
- names come from `m.mentions?.members?.get(id)?.displayName ?? user.username`
  (`src/bot/context.ts:58-61`). `GUILD_MEMBERS` is **not** an enabled intent, so
  any mention whose payload `member` sub-object is absent falls back to the global
  username.

The same message can therefore render `@Alice` on one turn and `<@123…>` on a
later sync (`syncMessageUpdate` re-runs the replacement against possibly-partial
`mentions`), so the model sees the same person under two spellings over time.

*Fix:* resolve `<@id>` / `<@&id>` / `<#id>` through the guild cache with a bounded
`users.fetch` fallback, and keep the raw token only when genuinely unresolvable.

### C3. No absolute time anywhere; no year in the day marker — `MEDIUM`

`dayMarker` (`src/bot/context.ts:468`) renders `— Wed 8 Oct —` with **no year**;
`timeLabel` renders local `HH:MM` with no timezone. `dayKey` includes the year for
change detection, so a new year *does* emit a marker — but the marker text is
indistinguishable from the previous year's. The model cannot reason about "yesterday",
"last week", how old a message is, or whether it is looking at a live channel or a
restored backup.

Compounding it: the clock prefix and day marker are applied **only to user
entries** (`src/bot/context.ts:584`). The bot's own replies, chime exchanges and
compaction instructions carry no timestamp at all, so a conversation spanning
midnight has a fragmented timeline and the model cannot tell how long ago it spoke.

*Fix:* include the ISO date in the marker (`— Wed 2025-10-08 —`) and consider a
"current time" line in the channel-identity instruction, which is already a
system-provenance user message.

---

## D. Notes that assert things which aren't true

### D1. A transient attachment failure becomes a permanent note — `HIGH`

`contextToMessages` renders attachment notes into `attachmentText` and
`setAttachmentPrompt` freezes it, keyed by
`attachmentPromptKey` = `[enableImages, imagesMaxBytes, enableFileContents,
fileContentsMaxBytes, !!imageFetch, !!fileFetch, [identity(url), name, size,
contentType]…]` (`src/bot/context.ts:647`). The key covers *identity*, not
*outcome*.

A single transient failure — CDN timeout, 5xx, rate limit, shutdown mid-download —
writes e.g. `*[attachment "screenshot.png" was not downloaded in time and is
unavailable]*` and it is **never re-attempted**: later turns take
`cached?.text` and skip the fetch entirely (`src/bot/context.ts:570`). That is
true even though the durable byte store (`archiveAttachments`,
`src/bot/attachment-store.ts`) may now hold the blob, and even though
`workspace-capture` may have saved the file.

The note is also *over-specific*: "was not downloaded in time" is written for any
`download()` rejection, so a 403 or a size-cap refusal is reported as a timeout.

*Fix:* split transient from permanent. Don't freeze a note for a transient
failure (or mark it retryable and re-attempt when the key is unchanged), and carry
the underlying reason so the model isn't told a falsehood.

### D2. The bot's own failure notes leak into the context on re-seed — `MEDIUM`

`BOT_UI_RE` is `/^(?:🤔|🔎|📁|🐚|🔧|📚|🗃|🧹|🔕) \*/`
(`src/bot/context.ts:126`). But the writer posts two notes that start with neither
an icon nor a match:

- `*(the model returned no response)*` — `src/bot/writer.ts:650`
- `⚠️ *generation failed:* …` — `src/bot/writer.ts:692`

Neither is skipped by `toSeedEntry` (`src/bot/context.ts:425`). On the live path
they are recorded explicitly, so this only bites the **seed** path — which is
exactly the fail-soft scenario `ChatPersistence.load()` describes: a missing or
corrupt `CHATS_FILE` yields an empty store and the channel re-seeds, importing the
bot's own error text as an ordinary assistant turn the model then reads as part of
the conversation.

*Fix:* add both markers to `BOT_UI_RE` (or give them a leading icon so they are
recognisable), and/or record them with an explicit `uiOnly` flag.

### D3. Tool results truncate with a generic marker and no continuation path — `LOW-MEDIUM`

Every family ends with a bare `…[truncated]`
(`filetools.ts:38`, `shelltools.ts:115`, `webtools.ts:56`, `memorytools.ts:102`,
`mcp.ts:307,669`) stating nothing about what fraction was kept or how to get the
rest. `file_read`/`file_edit` do report byte offsets (good) and `shell_exec`
reports exit code with separated stdout/stderr (good), but a truncated
`web_fetch` reports `truncated:` for the **body** cap only — the extraction cap is
applied afterwards by `cap()` with no flag in the header, so a long page is cut
with the header still claiming `truncated: no`.

*Fix:* `…[truncated: kept 12,000 of 48,318 chars]`, and flag the extraction cap
separately from the transport cap.

### D4. `web_fetch` reports no status, no content type, and no cache age — `LOW-MEDIUM`

`WebTools.format` (`src/tools/webtools.ts:132`) emits final URL, method and the
body-truncated flag. It omits the HTTP status, the content type, and the fetch
time. `FetchCache` then returns a byte-identical result for a repeat fetch with no
age marker, so the model cannot distinguish a result fetched just now from one
fetched 30 minutes ago — and `web_search` snippets likewise carry no date.

*Fix:* `Status: 200 | fetched 14:05`, and `cached (age 12m)` on a cache hit.

---

## E. Smaller divergences

### E1. Reactions are aggregates with no attribution — `LOW`

`snapshotReactions` (`src/bot/reactions.ts:21`) keeps only
`{id, name, emoji, count}`, rendered as `[reactions: 👍 ×2]`. The model knows how
many reactions there are but not who cast them, so it cannot tell "everyone
approved" from "one person reacted twice". `count` also includes the bot's own
reactions.

### E2. Stale carried partial after an interruption — `LOW`

`carriedPartial` is declared outside the attempts loop (`src/index.ts:466`) and
assigned on interruption (`:983`), but never cleared when the next attempt starts
generating. If that attempt overflows, `runModel(rebuilt, rounds)`
(`src/index.ts:800`) re-injects the **previous** attempt's partial plus the
interruption-continuation instruction on top of a freshly built context that
already contains that attempt's retained rounds. The model is then told about a
generation it has already superseded. Narrow, but it is a false statement about
what the bot has done.

*Fix:* reset `carriedPartial = null` at the top of each attempt, or consume it
once.

### E3. Threads and forum posts are invisible — `LOW` (by design, worth stating)

`isTrackable` requires `ChannelType.GuildText` (`src/bot/router.ts:24`), so
threads (type 11/12) and forum posts are never tracked and never trigger a turn.
Documented, but in a forum-shaped guild the bot is effectively absent while
appearing online.

### E4. `estimateTokens` omits wire overhead — `LOW` (documented)

`src/llm/context.ts:657` estimates from text length only: no tool schemas, no
chat-template tokens, images at a flat `IMAGE_TOKEN_ESTIMATE`. The compaction
trigger therefore fires at the wrong time relative to the real prompt. Overflow
recovery covers the consequences; noted for completeness.

### E5. Doc drift — `LOW`

- README claims "the first user line of a request carries a one-line date marker";
  the code emits it on **each** local date change (`src/bot/context.ts:588`).
  AGENTS.md has it right.
- README/AGENTS describe the activity message's thinking preview as
  "🤔 *thinking: …*" while the code produces the terminal-line form
  ("🤔 *<first line> (12s)*") — the README section appears to predate the
  current writer.

---

## Verified sound (no divergence found)

- **Stability gate** — commits exactly once on final content; a stale timer, a
  delete-while-pending, or a cancelled timer is a no-op; snowflake-ordered within
  a channel.
- **Mention rendering** — the bot's own mention is replaced with `@Name`, never
  stripped, at commit time, on edits and on seed.
- **Carried partial on retry** — `recordTurn` is called with `posted: null` on the
  interruption path, so the partial is *not* double-persisted (only E2's stale
  re-injection applies).
- **Attachment identity** — `attachmentIdentity` strips expiring `ex`/`is`/`hm`
  signature params, so a CDN refresh does not invalidate the frozen prompt.
- **Measurement epochs** — compaction, clear and edit invalidate the measured size;
  a late count cannot reinstate a stale one.
- **Tool-call pairing** — deleting a round's narration drops the whole call/result
  group; calls without results and orphaned results are never emitted.
- **Round budget on recovery** — retained rounds are subtracted from
  `TOOLS_MAX_ROUNDS` and never counted twice.
- **`shell_exec` / file tools** — exit code, separated streams, byte offsets and
  workspace confinement are all reported honestly.
- **MCP results** — `isError` is surfaced as an `Error:` prefix; non-text parts get
  explicit `[… omitted]` notes rather than vanishing.
- **Persistence** — atomic coalesced writes; a corrupt store fails soft rather than
  half-restoring.

---

## Suggested order of work

1. **A2** (embed/sticker/reference placeholders) — pure addition, no pinned
   semantics, closes a whole class of silent loss.
2. **D2** (add the two writer notes to `BOT_UI_RE`) — two-line fix.
3. **D1** (don't freeze transient attachment failures) — removes a permanent
   falsehood from the prompt.
4. **B1** (window over user entries + honest note text) — removes a false statement
   the model acts on.
5. **A1** (mark the trigger) — highest impact, but needs a decision about the
   deliberate "shared context as-is" prefix property; ask first.
6. **C1/C3** (nickname tracking, year in the day marker) — cheap, additive.
7. **B2** (edited marker, delete tombstone) — needs sign-off; pinned semantics.
8. **D3/D4/E1** (tool-result honesty) — independent, low risk.