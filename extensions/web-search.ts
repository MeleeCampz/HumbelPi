/**
 * Web Search Extension (global)
 *
 * Registers a `web_search` tool available in every project, plus `web_fetch` (web-fetch.ts) for reading the
 * pages it finds.
 *
 * Backends, in the default order:
 *   1. SEARXNG_URL env var      → your own SearXNG instance (JSON API, no key; google/bing/qwant behind it)
 *   2. BRAVE_API_KEY env var    → Brave Search API (clean JSON, free tier)
 *   3. TAVILY_API_KEY env var   → Tavily Search API (AI-oriented, free tier)
 *   4. DuckDuckGo HTML          → no key required (unofficial endpoint, rate limited)
 *
 * HUMBEL_PI_SEARCH_BACKENDS overrides the order, e.g. "brave,searxng,duckduckgo".
 *
 * Two rules this file learned the hard way:
 *   - A failure must never be reported as "no results". An empty list means the backend answered and there
 *     is nothing to show; anything else is an error with a name.
 *   - Every backend has a deadline and a retry, and results are cached, because free tiers rate limit.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { TtlCache, UA, cleanUrl, fetchWithRetry, isAbortError, statusLabel } from "./lib/http";
import { stripTags } from "./lib/html";

/**
 * ~/.pi/agent/search.env — the same convention as cam.env and notify.env, and the only way to hand a key or a
 * SEARXNG_URL to a sandboxed pi: a container's environment is frozen at `sbx create` time, so a variable
 * exported on the host afterwards never arrives. Real environment variables win; an empty value means unset.
 */
function loadSearchEnv(): void {
	let text: string;
	try {
		text = readFileSync(join(homedir(), ".pi", "agent", "search.env"), "utf8");
	} catch {
		return;
	}
	for (const line of text.split(/\r?\n/)) {
		const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
		if (!m) continue;
		const value = m[2].trim().replace(/^(["'])([\s\S]*)\1$/, "$2");
		if (value && process.env[m[1]] === undefined) process.env[m[1]] = value;
	}
}

loadSearchEnv();

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
	/** Upstream engine. SearXNG aggregates several (google, bing, …) and says which one answered. */
	engine?: string;
}

export interface SearchOptions {
	count?: number;
	signal?: AbortSignal;
	/** SearXNG only: restrict to these engines, e.g. "google" or "google,bing". */
	engines?: string;
}

export interface SearchOutcome {
	backend: string;
	results: SearchResult[];
	/** Backends tried before the winner that failed, with the reason — a broken key must not hide. */
	notes: string[];
	fromCache: boolean;
}

/**
 * Per-backend deadline. Three dead backends cost 24 s, not the 60 s that three 20 s deadlines would.
 * HUMBEL_PI_SEARCH_TIMEOUT_MS overrides it (milliseconds, per backend).
 */
const BACKEND_TIMEOUT_MS = Number(process.env.HUMBEL_PI_SEARCH_TIMEOUT_MS) > 0 ? Number(process.env.HUMBEL_PI_SEARCH_TIMEOUT_MS) : 8_000;
const CACHE_TTL_MS = 10 * 60_000;
const MAX_SNIPPET = 300;

const searchCache = new TtlCache<{ backend: string; results: SearchResult[] }>(CACHE_TTL_MS, 100);

/** Test hook: the cache is module state, and a test that asserts on fetch counts needs it empty. */
export function clearSearchCache(): void {
	searchCache.clear();
}

// ── backends ────────────────────────────────────────────────────

interface Backend {
	name: string;
	run(query: string, count: number, opts: SearchOptions): Promise<SearchResult[]>;
}

function searxngBase(): string {
	return (process.env.SEARXNG_URL ?? "").trim().replace(/\/+$/, "");
}

/** Dedupe key for a result URL: same page linked by two engines is one result. */
function dedupeKey(url: string): string {
	try {
		const u = new URL(url);
		u.hash = "";
		return `${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${u.search}`;
	} catch {
		return url;
	}
}

async function searxngSearch(query: string, count: number, opts: SearchOptions): Promise<SearchResult[]> {
	const base = searxngBase();
	if (!base) throw new Error("not configured");
	const url = new URL(`${base}/search`);
	url.searchParams.set("q", query);
	url.searchParams.set("format", "json");
	if (opts.engines) url.searchParams.set("engines", opts.engines);
	const lang = process.env.HUMBEL_PI_SEARCH_LANG;
	if (lang) url.searchParams.set("language", lang);

	const res = await fetchWithRetry(url.toString(), { headers: { Accept: "application/json", "User-Agent": UA } }, { signal: opts.signal, timeoutMs: BACKEND_TIMEOUT_MS });
	if (!res.ok) {
		const hint = res.status === 403 ? " — json format not enabled, or the limiter blocked it (see settings.yml)" : "";
		throw new Error(`SearXNG ${statusLabel(res)}${hint}`);
	}
	let data: { results?: { url?: string; title?: string; content?: string; engine?: string }[]; error?: string };
	try {
		data = (await res.json()) as typeof data;
	} catch {
		throw new Error("SearXNG returned non-JSON — enable the json format in settings.yml");
	}
	if (data.error) throw new Error(`SearXNG: ${data.error}`);

	const merged = new Map<string, SearchResult>();
	for (const r of data.results ?? []) {
		const rawUrl = (r.url ?? "").trim();
		if (!rawUrl) continue;
		const key = dedupeKey(rawUrl);
		const engine = (r.engine ?? "").trim().toLowerCase();
		const seen = merged.get(key);
		if (seen) {
			// Same page from a second engine: keep one result, but say both answered.
			if (engine && !seen.engine?.split("+").includes(engine)) seen.engine = seen.engine ? `${seen.engine}+${engine}` : engine;
			continue;
		}
		merged.set(key, {
			title: stripTags(r.title ?? ""),
			url: rawUrl,
			snippet: stripTags(r.content ?? "").slice(0, MAX_SNIPPET),
			engine: engine || undefined,
		});
	}
	return [...merged.values()].slice(0, count);
}

async function braveSearch(query: string, count: number, opts: SearchOptions): Promise<SearchResult[]> {
	const key = process.env.BRAVE_API_KEY;
	if (!key) throw new Error("not configured");
	const res = await fetchWithRetry(
		`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${count}`,
		{ headers: { Accept: "application/json", "X-Subscription-Token": key } },
		{ signal: opts.signal, timeoutMs: BACKEND_TIMEOUT_MS },
	);
	if (!res.ok) throw new Error(`Brave API ${statusLabel(res)}`);
	const data = (await res.json()) as { web?: { results?: { title?: string; url?: string; description?: string }[] } };
	return (data.web?.results ?? []).slice(0, count).map((r) => ({
		title: stripTags(r.title ?? ""),
		url: r.url ?? "",
		snippet: stripTags(r.description ?? "").slice(0, MAX_SNIPPET),
	}));
}

async function tavilySearch(query: string, count: number, opts: SearchOptions): Promise<SearchResult[]> {
	const key = process.env.TAVILY_API_KEY;
	if (!key) throw new Error("not configured");
	const res = await fetchWithRetry(
		"https://api.tavily.com/search",
		{
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
			body: JSON.stringify({ query, max_results: count }),
		},
		{ signal: opts.signal, timeoutMs: BACKEND_TIMEOUT_MS },
	);
	if (!res.ok) throw new Error(`Tavily API ${statusLabel(res)}`);
	const data = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] };
	return (data.results ?? []).slice(0, count).map((r) => ({
		title: stripTags(r.title ?? ""),
		url: r.url ?? "",
		snippet: stripTags(r.content ?? "").slice(0, MAX_SNIPPET),
	}));
}

/** Attribute lookup inside an already-matched tag — order-independent, unlike a whole-tag regex. */
function attr(attrs: string, name: string): string | undefined {
	const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(attrs);
	return m?.[1] ?? m?.[2] ?? m?.[3];
}

/**
 * Unwrap a DuckDuckGo result href. DDG wraps outbound links as `/l/?uddg=<encoded>`, and the path can be
 * relative or protocol-relative — the old code only handled the latter, because `new URL` needs a base.
 */
export function decodeDdgHref(href: string): string {
	try {
		const u = new URL(href, "https://duckduckgo.com");
		return u.searchParams.get("uddg") ?? u.toString();
	} catch {
		return href;
	}
}

/**
 * Parse the DuckDuckGo HTML endpoint. The old regex demanded `class="result__a"` *before* `href=` and an
 * exact class value, so `class="result__a js-result-title-link"` or a reordered attribute list parsed as
 * zero results. Here every `<a>` is examined and its class is tested, which is order-proof.
 */
export function parseDdgResults(html: string, count: number): SearchResult[] {
	const found: { end: number; result: SearchResult }[] = [];
	for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
		const cls = attr(m[1], "class") ?? "";
		if (!/\bresult__a\b/.test(cls)) continue;
		const href = attr(m[1], "href");
		if (!href) continue;
		found.push({ end: (m.index ?? 0) + m[0].length, result: { title: stripTags(m[2]), url: decodeDdgHref(href), snippet: "" } });
		if (found.length >= count) break;
	}
	// A snippet sits between its anchor and the next one; the wrapping tag (a, div, td, span) varies.
	for (let i = 0; i < found.length; i++) {
		const from = found[i].end;
		const to = i + 1 < found.length ? found[i + 1].end : Math.min(html.length, from + 4_000);
		const m = /<[^>]*\bclass="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/[a-z]+\s*>/i.exec(html.slice(from, to));
		if (m) found[i].result.snippet = stripTags(m[1]).slice(0, MAX_SNIPPET);
	}
	return found.map((f) => f.result).filter((r) => r.url);
}

async function ddgSearch(query: string, count: number, opts: SearchOptions): Promise<SearchResult[]> {
	const res = await fetchWithRetry(
		"https://html.duckduckgo.com/html/",
		{
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA, Accept: "text/html", "Accept-Language": "en-US,en;q=0.9" },
			body: `q=${encodeURIComponent(query)}`,
		},
		{ signal: opts.signal, timeoutMs: BACKEND_TIMEOUT_MS },
	);
	if (res.status === 403 || res.status === 429) throw new Error(`DuckDuckGo returned HTTP ${res.status} (rate-limited)`);
	if (!res.ok) throw new Error(`DuckDuckGo ${statusLabel(res)}`);
	const html = await res.text();
	const results = parseDdgResults(html, count);
	// Zero results is only an answer when the page says so. DDG answers a rate-limited client with HTTP 202
	// and an anti-bot page — a 2xx, so `res.ok` says everything is fine — and the old code reported that as
	// "No results for X". Say what actually happened instead.
	if (results.length === 0) {
		if (/anomaly|unusual traffic|bot detection|challenge/i.test(html.slice(0, 4_000))) throw new Error("DuckDuckGo served its anti-bot challenge page (rate-limited)");
		if (!/no results|no-results|did not match any documents/i.test(html)) throw new Error("DuckDuckGo returned an unrecognised layout (0 results parsed)");
	}
	return results;
}

const REGISTRY: Record<string, Backend> = {
	searxng: { name: "searxng", run: searxngSearch },
	brave: { name: "brave", run: braveSearch },
	tavily: { name: "tavily", run: tavilySearch },
	duckduckgo: { name: "duckduckgo", run: ddgSearch },
};

const DEFAULT_ORDER = ["searxng", "brave", "tavily", "duckduckgo"];

/** Backend order from HUMBEL_PI_SEARCH_BACKENDS, plus any names in it that are not backends we have. */
export function backendOrder(): { order: string[]; unknown: string[] } {
	const raw = process.env.HUMBEL_PI_SEARCH_BACKENDS;
	if (!raw?.trim()) return { order: DEFAULT_ORDER, unknown: [] };
	const names = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
	const order = names.filter((n) => n in REGISTRY);
	const unknown = names.filter((n) => !(n in REGISTRY));
	return { order: order.length > 0 ? [...new Set(order)] : DEFAULT_ORDER, unknown };
}

// ── the chain ───────────────────────────────────────────────────

export async function webSearch(query: string, opts: SearchOptions = {}): Promise<SearchOutcome> {
	const count = Math.min(Math.max(1, Math.floor(opts.count ?? 5)), 10);
	const { order, unknown } = backendOrder();
	const notes = unknown.map((n) => `unknown backend "${n}" in HUMBEL_PI_SEARCH_BACKENDS (ignored)`);

	if (opts.engines && !searxngBase()) {
		throw new Error(`engines="${opts.engines}" needs SEARXNG_URL — only the SearXNG backend can pick engines`);
	}

	const cacheKey = `${query}|${count}|${opts.engines ?? ""}|${order.join(",")}`;
	const cached = searchCache.get(cacheKey);
	if (cached) return { ...cached, notes, fromCache: true };

	let lastErr: unknown;
	for (let i = 0; i < order.length; i++) {
		const backend = REGISTRY[order[i]];
		const isLast = i === order.length - 1;
		try {
			const results = await backend.run(query, count, opts);
			if (results.length > 0 || isLast) {
				// SearXNG ignores an engine name it does not know and searches everything instead, which would
				// make `engines=` a silent lie (a shortcut like `goc` is not a name). Say so.
				if (opts.engines && results.length > 0) {
					const wanted = opts.engines.split(",").map((s) => s.trim().toLowerCase());
					// "google+bing" is one merged label for a page both engines returned; compare its parts.
					const unexpected = [
						...new Set(results.flatMap((r) => (r.engine ?? "").toLowerCase().split("+")).filter((e) => e && !wanted.includes(e))),
					];
					if (unexpected.length > 0) notes.push(`engines="${opts.engines}" was not applied — results also came from ${unexpected.join(", ")} (unknown engine name?)`);
				}
				// The last backend answering "nothing" is a real answer; an earlier one is a reason to try on.
				if (results.length > 0) searchCache.set(cacheKey, { backend: backend.name, results });
				return { backend: backend.name, results, notes, fromCache: false };
			}
			notes.push(`${backend.name}: no results`);
		} catch (e) {
			lastErr = e;
			const msg = e instanceof Error ? e.message : String(e);
			if (msg !== "not configured") notes.push(`${backend.name}: ${msg}`);
		}
	}
	// A deadline is not a backend problem, and the tool has a better sentence for it than a list.
	if (isAbortError(lastErr)) throw lastErr;
	// Otherwise: the notes hold the per-backend reasons ("searxng: no results", "duckduckgo: …"), which is
	// far more useful than only the last error — that is how a blocked backend ends up looking like a broken
	// tool.
	if (notes.length > 0) throw new Error(`all search backends failed — ${notes.join("; ")}`);
	throw lastErr instanceof Error ? lastErr : new Error(`all search backends failed: ${String(lastErr)}`);
}

// ── tool ────────────────────────────────────────────────────────

const WebSearchParams = Type.Object({
	query: Type.String({ description: "Search query" }),
	count: Type.Optional(Type.Number({ description: "Max results (default 5, max 10)" })),
	engines: Type.Optional(
		Type.String({ description: 'SearXNG only: restrict to specific engines, e.g. "google" or "google,bing". Requires SEARXNG_URL.' }),
	),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the web. Returns titles, URLs and snippets. Use for current events, documentation, or anything beyond local files. To read a result in full, follow up with web_fetch. Backends: SearXNG (if SEARXNG_URL is set), Brave, Tavily, DuckDuckGo. Failed backends are named in the output, so a broken key or a rate limit is visible instead of silently degrading.",
		promptSnippet: "web_search — search the web (titles/URLs/snippets); read results with web_fetch",
		parameters: WebSearchParams,
		executionMode: "parallel",

		async execute(_id, params, signal) {
			let out: SearchOutcome;
			try {
				out = await webSearch(params.query, { count: params.count, engines: params.engines, signal });
			} catch (e) {
				if (isAbortError(e)) throw new Error(signal?.aborted ? "aborted" : `search timed out (all backends, ${BACKEND_TIMEOUT_MS / 1000}s each)`);
				throw new Error(`search failed: ${e instanceof Error ? e.message : String(e)}`);
			}
			const { backend, results, notes, fromCache } = out;
			const header = `Web search results for "${params.query}" — via ${backend}${fromCache ? " (cached)" : ""}${results.length === 0 ? " (no results)" : ""}:`;
			const body = results
				.map((r, i) => `${i + 1}. ${r.engine ? `[${r.engine}] ` : ""}${r.title}\n   ${cleanUrl(r.url)}${r.snippet ? `\n   ${r.snippet}` : ""}`)
				.join("\n\n");
			const noteText = notes.length > 0 ? `\n\nNote: ${notes.join("; ")}` : "";
			const text = results.length === 0 ? `${header}${noteText}` : `${header}\n\n${body}${noteText}`;
			return { content: [{ type: "text", text }], details: undefined };
		},

		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("web_search ")) + theme.fg("muted", `"${args.query}"`), 0, 0);
		},

		renderResult(result, _opts, theme) {
			const t = result.content[0];
			return new Text(theme.fg("muted", (t?.type === "text" ? t.text : "").slice(0, 500)), 0, 0);
		},
	});
}
