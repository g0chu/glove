/**
 * The parts of a Discord message that live outside its `content`.
 *
 * A message's text is not all of what it said: embeds, stickers, polls and
 * reply references carry real content, and role/channel mentions carry names.
 * Read only `content`, all of that is invisible — a message whose only content
 * is an embed contributes nothing at all, and the model sees an unexplained
 * hole where a human saw a card. These helpers render that payload into short
 * notes so it reaches the conversation.
 *
 * Split out of `bot/context.ts` because `bot/router.ts` needs the same mention
 * maps and importing the context builder from the router would be a cycle.
 */

/**
 * The payload Discord carries outside a message's `content`. Structural on
 * purpose (discord.js types satisfy it, tests can pass plain objects): every
 * shape here is read defensively, because a partial or older payload simply
 * contributes no note.
 */
export interface NonTextPayload {
  embeds?: readonly { title?: string | null; description?: string | null; author?: { name?: string | null } | null }[] | null;
  stickers?: { values(): Iterable<{ name: string }> } | null;
  poll?: { question?: { text?: string | null } | null } | null;
  reference?: { messageId?: string | null } | null;
  /**
   * The author of the replied-to message, when Discord sent it (`referenced_message`).
   * Absent on older, cached or edited payloads — the note then falls back to the id.
   */
  repliedUser?: { id: string; username: string } | null;
}

/** Mention sources a message or sync can resolve names and tokens from. */
export interface MentionSource {
  users: { values(): Iterable<{ id: string; username: string }> };
  members?: { get(id: string): { displayName: string } | undefined } | null;
  roles?: { values(): Iterable<{ id: string; name: string }> } | null;
  channels?: { values(): Iterable<{ id: string; name?: string | null }> } | null;
}

/**
 * One short note per piece of non-text payload, so a message whose only
 * content is an embed, a sticker, a poll or a reply still tells the model
 * something happened. Descriptions are clipped so a huge embed cannot flood
 * the context.
 */
export function nonTextExtras(m: NonTextPayload): string[] {
  const out: string[] = [];
  const clip = (s: string): string => (s.length > 300 ? `${s.slice(0, 300)}…` : s.replace(/\s+/g, " ").trim());
  for (const embed of m.embeds ?? []) {
    const title = embed.title?.trim();
    const description = embed.description?.trim();
    const author = embed.author?.name?.trim();
    const who = author && author.length > 0 ? ` by ${author}` : "";
    const detail = [title, description]
      .filter((p): p is string => p !== undefined && p.length > 0)
      .map(clip)
      .join(" — ");
    out.push(detail.length > 0 ? `*[embed${who}: ${detail}]*` : `*[embed${who}]*`);
  }
  for (const sticker of m.stickers?.values() ?? []) {
    const name = sticker.name?.trim();
    out.push(`*[sticker${name && name.length > 0 ? ` "${clip(name)}"` : ""}]*`);
  }
  const question = m.poll?.question?.text?.trim();
  if (question !== undefined && question.length > 0) out.push(`*[poll: ${clip(question)}]*`);
  const referenced = m.reference?.messageId;
  if (typeof referenced === "string" && referenced.length > 0) {
    // Name the author when Discord sent one: a bare snowflake is uninterpretable
    // to the model, so "reply to 9182736421591234" told it nothing about what was
    // being responded to, while "reply to Alice's message" says who. The id stays
    // as the fallback so the note never disappears.
    const who = m.repliedUser?.username?.trim();
    out.push(who !== undefined && who.length > 0
      ? `*[reply to ${who}'s message]*`
      : `*[reply to message ${referenced}]*`);
  }
  return out;
}

/**
 * The mention maps a message's payload supports: user ids to the name shown in
 * this guild (falling back to the global username when the member is not
 * cached), and raw role/channel tokens to their rendered form.
 */
export function mentionMaps(m: { mentions?: MentionSource | null }): { names: Map<string, string>; tokens: Map<string, string> } {
  const names = new Map<string, string>();
  const tokens = new Map<string, string>();
  const mentions = m.mentions;
  if (!mentions) return { names, tokens };
  for (const user of mentions.users.values()) {
    names.set(user.id, mentions.members?.get(user.id)?.displayName ?? user.username);
  }
  for (const role of mentions.roles?.values() ?? []) {
    const name = role.name?.trim();
    if (name) tokens.set(`<@&${role.id}>`, `@${name}`);
  }
  for (const channel of mentions.channels?.values() ?? []) {
    const name = channel.name?.trim();
    if (name) tokens.set(`<#${channel.id}>`, `#${name}`);
  }
  return { names, tokens };
}

/**
 * The note left for an attachment outside the admission window. It names the
 * real rule (the newest N Discord *messages*), because a note that stated a
 * different one would tell the model recent attachments should have been
 * included.
 */
function outsideWindowNote(name: string, maxMessages: number): string {
  return `*[attachment "${name}" not sent: outside the last ${String(maxMessages)} ${maxMessages === 1 ? "message" : "messages"}]*`;
}

/** A message's content with its non-text payload appended as notes. */
export function withExtras(content: string, extras: readonly string[] | undefined): string {
  const notes = (extras ?? []).filter((note) => note.length > 0);
  return notes.length === 0 ? content : [content, ...notes].filter((part) => part.length > 0).join("\n");
}

