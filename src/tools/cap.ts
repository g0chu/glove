/**
 * The one way a tool result says it was cut.
 *
 * Every family caps its output before handing it to the model, and a bare
 * `…[truncated]` leaves the model guessing whether it is reading the whole
 * result, the first tenth of it, or something in between — and it will often
 * answer as though it had read all of it. The marker states the numbers, so
 * "I could not see the rest" is available to the model rather than something
 * it has to infer.
 */

/** Cap `text` at `maxChars`, marking how much was cut when it had to be. */
export function capResult(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const shown = Math.max(0, maxChars);
  const cut = Math.round((1 - shown / text.length) * 100);
  return `${text.slice(0, shown)}\n…[truncated: ${String(shown)} of ${String(text.length)} characters shown (${String(cut)}% cut) — the rest was not read]`;
}