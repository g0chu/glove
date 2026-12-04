/**
 * Discord text formatting for model output.
 *
 * Discord renders CommonMark-ish markdown but has no math support, so any
 * LaTeX a model emits ($...$) would show as raw source. sanitizeForDiscord
 * rewrites the common cases to plain Unicode text before anything is
 * posted or recorded (the model is not always compliant); anything
 * unmappable is kept as close to the original as possible.
 */

/** LaTeX command names mapped to Unicode (no backslash, case-sensitive). */
const LATEX_UNICODE: Record<string, string> = {
  // Greek letters (lowercase, then uppercase).
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  vartheta: "ϑ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  pi: "π",
  rho: "ρ",
  varrho: "ϱ",
  sigma: "σ",
  varsigma: "ς",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  varphi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Upsilon: "Υ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
  // Arrows.
  uparrow: "↑",
  downarrow: "↓",
  leftarrow: "←",
  rightarrow: "→",
  leftrightarrow: "↔",
  Leftarrow: "⟵",
  Rightarrow: "⟶",
  Leftrightarrow: "⟺",
  to: "→",
  // Operators.
  pm: "±",
  mp: "∓",
  times: "×",
  div: "÷",
  cdot: "·",
  bullet: "•",
  circ: "∘",
  // Relations.
  approx: "≈",
  equiv: "≡",
  sim: "∼",
  simeq: "≃",
  propto: "∝",
  leq: "≤",
  le: "≤",
  geq: "≥",
  ge: "≥",
  neq: "≠",
  ne: "≠",
  ll: "≪",
  gg: "≫",
  // Set / logic.
  in: "∈",
  notin: "∉",
  subset: "⊂",
  supset: "⊃",
  subseteq: "⊆",
  supseteq: "⊇",
  cup: "∪",
  cap: "∩",
  emptyset: "∅",
  varnothing: "∅",
  forall: "∀",
  exists: "∃",
  neg: "¬",
  lnot: "¬",
  land: "∧",
  lor: "∨",
  // Misc.
  infty: "∞",
  partial: "∂",
  nabla: "∇",
  sum: "Σ",
  prod: "∏",
  int: "∫",
  angle: "∠",
  degree: "°",
  prime: "′",
  hbar: "ℏ",
  ell: "ℓ",
  Re: "ℜ",
  Im: "ℑ",
  aleph: "ℵ",
  dots: "…",
  cdots: "⋯",
  ldots: "…",
  vdots: "⋮",
  ddots: "⋱",
};

/** Commands dropped entirely (with their braced argument): document noise. */
const LATEX_DROP_RE =
  /\\(?:label|cite[a-z]*|ref|eqref|pageref|tag|textcolor|color|page)\{[^{}]*\}/g;

/** Characters with a Unicode subscript (used for _2, _max, ...). */
const SUBSCRIPT: Record<string, string> = {
  "0": "₀",
  "1": "₁",
  "2": "₂",
  "3": "₃",
  "4": "₄",
  "5": "₅",
  "6": "₆",
  "7": "₇",
  "8": "₈",
  "9": "₉",
  "+": "₊",
  "-": "₋",
  "=": "₌",
  "(": "₍",
  ")": "₎",
  a: "ₐ",
  e: "ₑ",
  o: "ₒ",
  x: "ₓ",
  h: "ₕ",
  k: "ₖ",
  l: "ₗ",
  m: "ₘ",
  n: "ₙ",
  p: "ₚ",
  r: "ᵣ",
  s: "ₛ",
  t: "ₜ",
  v: "ᵥ",
};

/** Characters with a Unicode superscript (used for ^2, ^+, ...). */
const SUPERSCRIPT: Record<string, string> = {
  "0": "⁰",
  "1": "¹",
  "2": "²",
  "3": "³",
  "4": "⁴",
  "5": "⁵",
  "6": "⁶",
  "7": "⁷",
  "8": "⁸",
  "9": "⁹",
  "+": "⁺",
  "-": "⁻",
  "=": "⁼",
  "(": "⁽",
  ")": "⁾",
  i: "ⁱ",
  n: "ⁿ",
  "'": "ʹ",
};

/** `_{x}` / `^{x}` / `_2` / `^+` -> the mapped Unicode characters. */
function replaceScript(s: string, marker: string, map: Record<string, string>): string {
  const escaped = marker === "^" ? "\\^" : marker;
  const re = new RegExp(`${escaped}(\\{[^{}]*\\}|[0-9a-zA-Z+\\-=])`, "g");
  return s.replace(re, (m, body: string) => {
    const inner = body.startsWith("{") ? body.slice(1, -1) : body;
    if (inner.length === 0) return "";
    const chars = Array.from(inner);
    const mapped = chars.map((ch) => map[ch]);
    // All-or-nothing: when any character has no Unicode mapping, keep the
    // original span (dropping the marker would silently change the text,
    // e.g. a_b -> ab, and a partial mix like xₐb is worse than the source).
    if (mapped.some((u) => u === undefined)) return m;
    return mapped.join("");
  });
}

/** Best-effort conversion of one math body (the text between the $'s). */
function convertMath(inner: string): string {
  let s = inner.replace(/\s+/g, " ").trim();

  // \text{...} & friends: keep the contents (loop for nesting).
  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s.replace(
      /\\(?:text|textrm|mathrm|mathit|mathbf|operatorname|boldsymbol|ensuremath)\{([^{}]*)\}/g,
      "$1",
    );
  }

  // \frac{a}{b} -> a/b (loop for nesting); \sqrt{x} -> √x or √(x).
  prev = "";
  while (s !== prev) {
    prev = s;
    s = s.replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, "$1/$2");
  }
  s = s.replace(/\\sqrt\{([^{}]*)\}/g, (_m, x: string) => (/\s/.test(x) ? `√(${x})` : `√${x}`));

  // Known commands -> Unicode (longest name first so \varphi wins over \phi).
  const names = Object.keys(LATEX_UNICODE).sort((a, b) => b.length - a.length);
  s = s.replace(
    new RegExp(`\\\\(${names.join("|")})(?![a-zA-Z])`, "g"),
    (_m, n: string) => LATEX_UNICODE[n],
  );

  // Document-noise commands: drop command + argument.
  s = s.replace(LATEX_DROP_RE, "");

  // Subscripts / superscripts -> Unicode where the code point exists.
  s = replaceScript(s, "_", SUBSCRIPT);
  s = replaceScript(s, "^", SUPERSCRIPT);

  // Escaped punctuation -> the character itself; literal backslash.
  s = s.replace(/\\\\/g, "\\").replace(/\\([\%_&#\[\]$])/g, "$1");

  // Unknown commands: drop the name, keep a braced argument's text.
  s = s.replace(/\\[a-zA-Z]+(\{[^{}]*\})?/g, (_m, arg?: string) => (arg ? arg.slice(1, -1) : ""));

  // Leftover braces and doubled spaces.
  return s.replace(/[{}]/g, "").replace(/ {2,}/g, " ").trim();
}

/** Is a $...$ region math rather than money ("$5 and $10")? */
const MATHISH_RE = /\\[a-zA-Z]|[_^]/;

/**
 * Code regions: fenced blocks (``` or ~~~, closed) and inline `code`. The
 * math rewrite never runs inside them — a shell snippet or a code example is
 * full of `$` and `_` that look like math to a naive scan, and rewriting one
 * changes what the model actually wrote.
 */
const CODE_REGION_RE = /(`{3,}[\s\S]*?`{3,}|~{3,}[\s\S]*?~{3,}|`[^`\n]+?`)/g;

/** Split model output into code and prose regions, in order. */
function splitCodeRegions(text: string): Array<{ code: boolean; text: string }> {
  const parts: Array<{ code: boolean; text: string }> = [];
  let last = 0;
  for (const match of text.matchAll(CODE_REGION_RE)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ code: false, text: text.slice(last, index) });
    parts.push({ code: true, text: match[0] });
    last = index + match[0].length;
  }
  if (last < text.length) parts.push({ code: false, text: text.slice(last) });
  return parts;
}

/**
 * Is this `$...$` span math? Money ("$5 and $10") fails MATHISH_RE. Two more
 * code shapes must fail too, or the rewrite eats the `$` and silently changes
 * the text:
 * - a span opening like a shell parameter expansion (`${user_name}`) — the
 *   braces belong to the variable, not to a braced LaTeX subscript;
 * - a span closing straight into a word (`$SCRIPT_NAME $ARGS`) — the pair is
 *   a delimiter between two shell names, not inline math.
 */
function looksLikeMath(inner: string, after: string): boolean {
  if (!MATHISH_RE.test(inner)) return false;
  if (inner.startsWith("{")) return false;
  return !/^[0-9A-Za-z_{]/.test(after);
}

/**
 * How many characters of model-provided content a one-line Discord activity
 * message shows before truncating. Shared by the tool-call activity lines
 * (tools/activity.ts) and the thinking terminal line (bot/writer.ts) so all
 * activity lines truncate at the same length.
 */
export const ACTIVITY_CONTENT_MAX = 80;

/** Truncate one chunk of activity content at the shared cap (77 chars + "…"). */
export function truncateActivityContent(s: string): string {
  return s.length > ACTIVITY_CONTENT_MAX ? s.slice(0, ACTIVITY_CONTENT_MAX - 3) + "…" : s;
}

/**
 * Rewrite LaTeX math in model output to plain Unicode text for Discord:
 * `$$...$$` display math is always converted; `$...$` inline spans are
 * converted only when their content looks like math (backslash commands,
 * sub/superscripts), so prices like "$5 and $10" are left alone. Anything
 * unmappable is kept as close to the original as possible.
 */
export function sanitizeForDiscord(text: string): string {
  if (!text.includes("$")) return text;
  // Code is never rewritten; only prose runs the math conversion.
  return splitCodeRegions(text)
    .map((part) => (part.code ? part.text : convertMathRegions(part.text)))
    .join("");
}

/** Convert the `$$…$$` and `$…$` math in one prose region. */
function convertMathRegions(text: string): string {
  let s = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, inner: string) => convertMath(inner));
  return s.replace(/\$([^\n$]+?)\$/g, (m, inner: string, offset: number, whole: string) =>
    looksLikeMath(inner, whole.slice(offset + m.length)) ? convertMath(inner) : m,
  );
}
