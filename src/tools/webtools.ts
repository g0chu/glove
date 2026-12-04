import type { ToolSpec } from "../llm/client.js";
import { capResult } from "./cap.js";
import type { ToolRegistry } from "./executor.js";
import { argInt, argString } from "./executor.js";
import { FetchCache } from "./web/cache.js";
import { extractContent, extractTitle } from "./web/extract.js";
import { pinnedFetch } from "./web/fetcher.js";
import { searchDuckDuckGo, type SearchFetch } from "./web/search.js";
import { ToolError, type ResolveOptions } from "./web/ssrf.js";

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export interface WebToolsOptions {
  /** Deadline per search/fetch call (covers the whole fetch, incl. redirects). */
  timeoutMs: number;
  /** Max response body bytes kept from a fetch. */
  fetchMaxBytes: number;
  /** Max redirect hops per fetch. */
  maxRedirects: number;
  /** Fetch-result cache entry lifetime. */
  cacheTtlMs: number;
  /** Fetch-result cache size cap. */
  cacheMaxEntries: number;
  /** Hard cap on search results (the tool arg is clamped to this). */
  searchMaxResults: number;
  /** Hard cap on characters in one tool result. */
  maxResultChars: number;
  /**
   * Escape hatch for tests only: when true, the SSRF guard no longer
   * refuses loopback/private addresses. Never enable in production.
   */
  allowPrivate?: boolean;
  /** Injectable resolver (tests only). */
  resolver?: ResolveOptions["resolver"];
  /** Injectable fetch for the search endpoint (tests only). */
  searchFetch?: SearchFetch;
}

/**
 * In-process web tools: DuckDuckGo search and page fetching (pinned-socket
 * HTTP with SSRF protection, main-content extraction, small result cache).
 * No sidecar, no HTTP hop: the bot process does the work directly.
 */
export class WebTools {
  private readonly cache: FetchCache<Record<string, unknown>>;
  private readonly active = new Set<AbortController>();

  constructor(private readonly opts: WebToolsOptions) {
    this.cache = new FetchCache(opts.cacheTtlMs, opts.cacheMaxEntries);
  }

  /**
   * Hard-cap one tool result before it is handed to the model. The marker says
   * what was cut and by how much: a bare "…[truncated]" leaves the model
   * guessing whether it is reading the whole page, the first half of it, or
   * something in between — and it will often answer as though it had.
   */
  private cap(text: string): string {
    return capResult(text, this.opts.maxResultChars);
  }

  /** Search the web; returns a formatted result list for the model. */
  async search(query: string, maxResults: number): Promise<string> {
    const limit = Math.min(maxResults, this.opts.searchMaxResults);
    const controller = new AbortController();
    this.active.add(controller);
    let results;
    try {
      results = await searchDuckDuckGo(query, limit, {
        fetchImpl: this.opts.searchFetch,
        timeoutMs: this.opts.timeoutMs,
        signal: controller.signal,
      });
    } finally {
      this.active.delete(controller);
    }
    if (results.length === 0) return this.cap(`No web search results for "${query}".`);
    const lines = results.map((r, i) =>
      `${i + 1}. ${asString(r.title).trim()}\n   ${asString(r.url).trim()}\n   ${asString(r.snippet).trim()}`
        .split("\n")
        .map((l) => l.trimEnd())
        .join("\n")
        .trim(),
    );
    return this.cap(`Web search results for "${query}":\n\n${lines.join("\n\n")}`);
  }

  /** Fetch a page; returns title + main content for the model. */
  async fetchUrl(url: string): Promise<string> {
    const controller = new AbortController();
    this.active.add(controller);
    try {
      const cached = this.cache.get(url);
      // A cached body carries the timestamp of the fetch that produced it, so
      // the result can say how old it is rather than passing it off as fresh.
      if (cached) return this.format(url, cached, true);
      const fetched = await pinnedFetch(url, {
        timeoutMs: this.opts.timeoutMs,
        maxBytes: this.opts.fetchMaxBytes,
        maxRedirects: this.opts.maxRedirects,
        allowPrivate: this.opts.allowPrivate,
        resolver: this.opts.resolver,
        signal: controller.signal,
      });
      const html = fetched.body.toString("utf8");
      const content = extractContent(html);
      if (!content) {
        throw new ToolError("fetch succeeded but the page has no extractable text content");
      }
      const result: Record<string, unknown> = {
        title: extractTitle(html),
        content,
        final_url: fetched.finalUrl,
        method: "http",
        status: fetched.status,
        contentType: fetched.headers["content-type"] ?? "",
        // The transport cap only: the extraction cap is reported separately by
        // `cap()`, and a result can be complete on the wire yet cut on the way
        // to the model.
        truncated: fetched.truncated,
        fetchedAt: Date.now(),
      };
      this.cache.put(url, result);
      return this.format(url, result, false);
    } finally {
      this.active.delete(controller);
    }
  }

  /** Cancel all in-flight searches and fetches (graceful shutdown). */
  abort(): void {
    for (const c of this.active) {
      try {
        c.abort();
      } catch {
        /* already settled */
      }
    }
    this.active.clear();
  }

  private format(url: string, r: Record<string, unknown>, cached: boolean): string {
    const content = asString(r.content);
    const title = asString(r.title).trim();
    const finalUrl = asString(r.final_url).trim() || url;
    const via = asString(r.method).trim() || "http";
    // What the page actually was: the status confirms the fetch succeeded
    // (rather than being served from a stale entry), the content type says
    // whether the extractor read something it was built for, and the age says
    // how current the body is.
    const status = typeof r.status === "number" ? `HTTP ${String(r.status)}` : "";
    const contentType = asString(r.contentType).split(";")[0].trim();
    const facts = [via, status, contentType === "" ? "" : `type: ${contentType}`]
      .filter((f) => f.length > 0)
      .join(" | ");
    const freshness = cached
      ? ` | cached ${String(Math.max(0, Math.round((Date.now() - (typeof r.fetchedAt === "number" ? r.fetchedAt : Date.now())) / 1000)))}s ago (the page may have changed since)`
      : " | fetched now";
    const truncated = r.truncated === true
      ? "yes (the download stopped at the byte cap — the page continues past what is shown)"
      : "no";
    const header = title
      ? `Fetched ${finalUrl}\nTitle: ${title}\n${facts} | truncated: ${truncated}${freshness}`
      : `Fetched ${finalUrl}\n${facts} | truncated: ${truncated}${freshness}`;
    return this.cap(`${header}\n\n${content}`);
  }
}

/** OpenAI-compatible function specs for the web tools. */
export const WEB_SEARCH_SPEC: ToolSpec = {
  name: "web_search",
  description: "Search DuckDuckGo for sources or current information. Returns titles, URLs and snippets, with capped output. Use web_fetch to read a result; cite sources used.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, description: "The search query." },
      max_results: { type: "integer", minimum: 1, maximum: 10, default: 5, description: "Requested results (default 5); clamped to 1-10 and the configured cap." },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

export const WEB_FETCH_SPEC: ToolSpec = {
  name: "web_fetch",
  description: "Fetch a public HTTP(S) page as title and extracted text. Follows redirects; size and output limits may truncate it. No JavaScript rendering. Use known URLs from the user or retrieved sources; private/internal addresses and URL credentials are blocked.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, description: "Absolute http(s) URL of the page to fetch." },
    },
    required: ["url"],
    additionalProperties: false,
  },
};

/** Register the web tools on a registry, bound to one WebTools. */
export function registerWebTools(registry: ToolRegistry, tools: WebTools): void {
  registry.register(WEB_SEARCH_SPEC, (args) => tools.search(argString(args, "query"), argInt(args, "max_results", 5, 1, 10)));
  registry.register(WEB_FETCH_SPEC, (args) => tools.fetchUrl(argString(args, "url")));
}
