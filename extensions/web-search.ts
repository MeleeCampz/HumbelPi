/**
 * Web Search Extension (global)
 *
 * Registers a `web_search` tool available in every project.
 *
 * Backends, tried in order:
 *   1. BRAVE_API_KEY env var  → Brave Search API (clean JSON, free tier)
 *   2. TAVILY_API_KEY env var → Tavily Search API (AI-oriented, free tier)
 *   3. DuckDuckGo HTML        → no key required (unofficial endpoint)
 *
 * For full page content after searching, the agent can just use bash:
 *   curl -sL <url> | head -c 20000
 */

import os from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

const UA = `pi-web-search/1.0 (${os.platform()}; node ${process.version})`;

// Every backend gets a deadline. Without one, a provider that accepts the connection and then stalls
// (rate-limit tarpits, a captive portal, a DNS answer that never completes) hangs the tool call for as
// long as the socket stays open — there is no pi-level timeout to save it. 20 s is generous for a search
// and still short enough that the fallback chain reaches DuckDuckGo while the human is still waiting.
const SEARCH_TIMEOUT_MS = Number(process.env.HUMBEL_PI_SEARCH_TIMEOUT_MS) > 0 ? Number(process.env.HUMBEL_PI_SEARCH_TIMEOUT_MS) : 20_000;

/** The caller's abort signal (tool cancel) plus our deadline, whichever fires first. */
function deadline(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// ── backends ────────────────────────────────────────────────────

async function braveSearch(query: string, count: number, signal?: AbortSignal): Promise<SearchResult[]> {
	const key = process.env.BRAVE_API_KEY;
	if (!key) throw new Error("no key");
	const res = await fetch(
		`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${count}`,
		{ headers: { Accept: "application/json", "X-Subscription-Token": key }, signal: deadline(signal) },
	);
	if (!res.ok) throw new Error(`Brave API ${res.status}: ${(await res.text()).slice(0, 200)}`);
	const data = (await res.json()) as { web?: { results?: { title?: string; url?: string; description?: string }[] } };
	return (data.web?.results ?? []).slice(0, count).map((r) => ({
		title: r.title ?? "",
		url: r.url ?? "",
		snippet: r.description ?? "",
	}));
}

async function tavilySearch(query: string, count: number, signal?: AbortSignal): Promise<SearchResult[]> {
	const key = process.env.TAVILY_API_KEY;
	if (!key) throw new Error("no key");
	const res = await fetch("https://api.tavily.com/search", {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
		body: JSON.stringify({ query, max_results: count }),
		signal: deadline(signal),
	});
	if (!res.ok) throw new Error(`Tavily API ${res.status}: ${(await res.text()).slice(0, 200)}`);
	const data = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] };
	return (data.results ?? []).slice(0, count).map((r) => ({
		title: r.title ?? "",
		url: r.url ?? "",
		snippet: (r.content ?? "").slice(0, 300),
	}));
}

function decodeDdgHref(href: string): string {
	if (href.startsWith("//")) href = `https:${href}`;
	try {
		const u = new URL(href);
		const uddg = u.searchParams.get("uddg");
		if (uddg) return uddg;
	} catch {
		/* not a URL */
	}
	return href;
}

async function ddgSearch(query: string, count: number, signal?: AbortSignal): Promise<SearchResult[]> {
	const res = await fetch("https://html.duckduckgo.com/html/", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA },
		body: `q=${encodeURIComponent(query)}`,
		signal: deadline(signal),
	});
	if (!res.ok) throw new Error(`DuckDuckGo ${res.status}`);
	const html = await res.text();
	const out: SearchResult[] = [];
	// Results come in pairs: title link, then snippet link.
	const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>|<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(html)) && out.length < count) {
		if (m[1] !== undefined) {
			out.push({ title: stripTags(m[2]), url: decodeDdgHref(m[1]), snippet: "" });
		} else if (m[3] !== undefined && out.length > 0) {
			out[out.length - 1].snippet = stripTags(m[3]).slice(0, 300);
		}
	}
	return out;
}

function stripTags(s: string): string {
	return s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").trim();
}

export async function webSearch(query: string, count = 5, signal?: AbortSignal): Promise<{ backend: string; results: SearchResult[] }> {
	const backends: [string, (q: string, c: number, s?: AbortSignal) => Promise<SearchResult[]>][] = [
		["brave", braveSearch],
		["tavily", tavilySearch],
		["duckduckgo", ddgSearch],
	];
	let lastErr: unknown;
	for (const [name, fn] of backends) {
		try {
			const results = await fn(query, count, signal);
			if (results.length > 0 || name === "duckduckgo") return { backend: name, results };
			lastErr = new Error("no results");
		} catch (e) {
			lastErr = e;
		}
	}
	throw lastErr instanceof Error ? lastErr : new Error(`all search backends failed: ${String(lastErr)}`);
}

// ── tool ────────────────────────────────────────────────────────

const WebSearchParams = Type.Object({
	query: Type.String({ description: "Search query" }),
	count: Type.Optional(Type.Number({ description: "Max results (default 5)" })),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the web. Returns titles, URLs and snippets. Use for current events, documentation, or anything beyond local files. For full page content, fetch the URL with bash curl afterwards.",
		promptSnippet: "web_search — search the web (titles/URLs/snippets)",
		parameters: WebSearchParams,
		executionMode: "parallel",

		async execute(_id, params, signal) {
			// The signal goes into the search, not just a check after it: pi cancelling the tool call must
			// abort the in-flight request, and each backend has its own 20 s deadline underneath.
			let out: { backend: string; results: SearchResult[] };
			try {
				out = await webSearch(params.query, Math.min(Math.max(1, params.count ?? 5), 10), signal);
			} catch (e) {
				const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
				throw new Error(timedOut ? `search timed out after ${SEARCH_TIMEOUT_MS / 1000}s (all backends)` : `search failed: ${e instanceof Error ? e.message : String(e)}`);
			}
			const { backend, results } = out;
			if (signal?.aborted) throw new Error("aborted");
			if (results.length === 0) {
				return { content: [{ type: "text", text: `No results for "${params.query}"` }], details: undefined };
			}
			const text = results
				.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`)
				.join("\n\n");
			return { content: [{ type: "text", text: `Web search results (${backend}) for "${params.query}":\n\n${text}` }], details: undefined };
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
