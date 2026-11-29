/**
 * Web Fetch Extension (global)
 *
 * Registers a `web_fetch` tool: a URL in, readable text out.
 *
 * Before this existed the web_search description told the agent to run `curl -sL <url> | head -c 20000` —
 * which puts raw HTML (inline scripts, cookie banners, base64 images) into the context, or truncates a real
 * page at an arbitrary byte. This does the boring parts properly: follow redirects with a hop limit, refuse
 * what is not text, cap the body while streaming it, extract the prose, and remember the page for half an
 * hour so a re-read costs nothing.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { UA, fetchWithRetry, isAbortError, readCapped, statusLabel, TtlCache } from "./lib/http";
import { capText, extractTitle, htmlToText } from "./lib/html";

/** Refuse to buffer more than this. A page bigger than 5 MB is not something an agent reads. */
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_MAX_CHARS = 8_000;
const MAX_CHARS_CEILING = 50_000;
/** HUMBEL_PI_FETCH_TIMEOUT_MS overrides it (milliseconds). */
const FETCH_TIMEOUT_MS = Number(process.env.HUMBEL_PI_FETCH_TIMEOUT_MS) > 0 ? Number(process.env.HUMBEL_PI_FETCH_TIMEOUT_MS) : 20_000;
const CACHE_TTL_MS = 30 * 60_000;
/** Cap what the cache holds per page: the extracted text is what matters, not the whole 5 MB body. */
const CACHE_ENTRY_CHARS = 100_000;

export interface FetchedPage {
	finalUrl: string;
	title: string;
	text: string;
	/** Bytes read off the wire, before extraction. */
	bytes: number;
	contentType: string;
	status: number;
	/** The body hit the byte cap. */
	truncatedBody: boolean;
	/** Characters dropped by max_chars. */
	omitted: number;
	fromCache: boolean;
}

const cache = new TtlCache<Omit<FetchedPage, "text" | "omitted" | "fromCache"> & { full: string }>(CACHE_TTL_MS, 50);

/** Test hook: the cache is module state, and a test that asserts on fetch counts needs it empty. */
export function clearFetchCache(): void {
	cache.clear();
}

/** `example.com/docs` is a URL people type; make it work instead of failing validation. */
export function normalizeUrl(raw: string): string {
	const trimmed = raw.trim();
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
	let u: URL;
	try {
		u = new URL(withScheme);
	} catch {
		throw new Error(`not a valid URL: ${raw}`);
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`only http and https URLs can be fetched (got ${u.protocol.replace(":", "")})`);
	return u.toString();
}

interface BodyKind {
	kind: "html" | "text" | "json" | "other";
	mime: string;
	charset?: string;
}

function classify(contentType: string | null): BodyKind {
	const [rawMime = "", ...params] = (contentType ?? "").split(";");
	const mime = rawMime.trim().toLowerCase();
	const charset = params
		.map((p) => p.trim())
		.find((p) => p.toLowerCase().startsWith("charset="))
		?.slice("charset=".length)
		.replace(/^["']|["']$/g, "");
	if (!mime) return { kind: "text", mime: "text/plain", charset }; // servers that send no type at all
	if (mime === "text/html" || mime === "application/xhtml+xml") return { kind: "html", mime, charset };
	if (mime.startsWith("text/")) return { kind: "text", mime, charset };
	if (mime === "application/json" || mime.endsWith("+json") || mime === "application/ld+json") return { kind: "json", mime, charset };
	return { kind: "other", mime, charset };
}

/**
 * GET a URL and return readable text. Redirects are followed by hand so the hop count is bounded and the
 * final URL is known — a page that redirects through five trackers is normal, a loop is not.
 */
export async function webFetch(
	rawUrl: string,
	opts: { maxChars?: number; raw?: boolean; signal?: AbortSignal } = {},
): Promise<FetchedPage> {
	const url = normalizeUrl(rawUrl);
	const maxChars = Math.min(Math.max(200, Math.floor(opts.maxChars ?? DEFAULT_MAX_CHARS)), MAX_CHARS_CEILING);
	const cacheKey = `${url}|${opts.raw ? "raw" : "text"}`;

	const cached = cache.get(cacheKey);
	const shape = cached ?? (await fetchOnce(url, Boolean(opts.raw), opts.signal));
	if (!cached) cache.set(cacheKey, shape);

	const { text, omitted } = capText(shape.full, maxChars);
	return {
		finalUrl: shape.finalUrl,
		title: shape.title,
		text,
		bytes: shape.bytes,
		contentType: shape.contentType,
		status: shape.status,
		truncatedBody: shape.truncatedBody,
		omitted,
		fromCache: Boolean(cached),
	};
}

async function fetchOnce(url: string, raw: boolean, signal?: AbortSignal): Promise<Omit<FetchedPage, "text" | "omitted" | "fromCache"> & { full: string }> {
	let current = url;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const res = await fetchWithRetry(
			current,
			{
				headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.1", "Accept-Language": "en-US,en;q=0.9,de;q=0.8" },
				redirect: "manual",
			},
			{ signal, timeoutMs: FETCH_TIMEOUT_MS, retries: hop === 0 ? 1 : 0 },
		);

		if (res.status >= 300 && res.status < 400) {
			const location = res.headers.get("location");
			await res.arrayBuffer().catch(() => undefined);
			if (!location) throw new Error(`${res.status} redirect from ${current} without a Location header`);
			if (hop === MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects starting at ${url}`);
			current = new URL(location, current).toString();
			continue;
		}

		if (!res.ok) throw new Error(statusLabel(res));
		const { kind, mime, charset } = classify(res.headers.get("content-type"));
		if (kind === "other") throw new Error(`content-type "${mime}" is not text — only html, text and json can be read`);

		const body = await readCapped(res, MAX_BYTES, charset);
		let full = body.text;
		let title = "";
		if (!raw && kind === "html") {
			title = extractTitle(body.text);
			full = htmlToText(body.text);
		} else if (!raw && kind === "json") {
			try {
				full = JSON.stringify(JSON.parse(body.text), null, 2);
			} catch {
				full = body.text; // not valid JSON despite the header — show what came back
			}
		}
		if (full.length > CACHE_ENTRY_CHARS) full = full.slice(0, CACHE_ENTRY_CHARS);

		return {
			finalUrl: current,
			title,
			bytes: body.bytes,
			contentType: mime,
			status: res.status,
			truncatedBody: body.truncated,
			full,
		};
	}
	throw new Error(`more than ${MAX_REDIRECTS} redirects starting at ${url}`); // unreachable, the loop throws first
}

function fmtBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatPage(p: FetchedPage): string {
	const notes = [p.fromCache ? "cached" : null, p.truncatedBody ? `body capped at ${fmtBytes(MAX_BYTES)}` : null].filter(Boolean);
	const header = `Fetched ${p.finalUrl} (${p.status} ${p.contentType}, ${fmtBytes(p.bytes)} read → ${p.text.length} chars${notes.length ? `, ${notes.join(", ")}` : ""})`;
	const lines = [header];
	if (p.title) lines.push(`Title: ${p.title}`);
	if (!p.text) return `${lines.join("\n")}\n\n(empty response body)`;
	const tail = p.omitted > 0 ? `\n\n[truncated — ${p.omitted.toLocaleString("en-US")} more characters; pass max_chars to read further]` : "";
	return `${lines.join("\n")}\n\n${p.text}${tail}`;
}

const WebFetchParams = Type.Object({
	url: Type.String({ description: "The URL to fetch (https:// is assumed when the scheme is missing)" }),
	max_chars: Type.Optional(Type.Number({ description: `Maximum characters of text to return (default ${DEFAULT_MAX_CHARS}, max ${MAX_CHARS_CEILING})` })),
	raw: Type.Optional(Type.Boolean({ description: "Return the body as-is instead of extracted text (still size-capped)" })),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Fetch a URL and return readable text: HTML is converted to plain text, scripts/styles/markup are stripped, redirects are followed (max 5) and the body is size-capped. Use it to read a page found with web_search. JSON is pretty-printed; non-text content types are refused by name.",
		promptSnippet: "web_fetch — read a page as text (redirects followed, HTML extracted, size capped)",
		parameters: WebFetchParams,
		executionMode: "parallel",

		async execute(_id, params, signal) {
			try {
				const page = await webFetch(params.url, { maxChars: params.max_chars, raw: params.raw, signal });
				return { content: [{ type: "text", text: formatPage(page) }], details: undefined };
			} catch (e) {
				if (isAbortError(e)) throw new Error(signal?.aborted ? "aborted" : `fetch timed out after ${FETCH_TIMEOUT_MS / 1000}s`);
				throw e instanceof Error ? e : new Error(String(e));
			}
		},

		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("web_fetch ")) + theme.fg("muted", args.url ?? ""), 0, 0);
		},

		renderResult(result, _opts, theme) {
			const t = result.content[0];
			return new Text(theme.fg("muted", (t?.type === "text" ? t.text : "").slice(0, 500)), 0, 0);
		},
	});
}
