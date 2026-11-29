/**
 * Shared HTTP plumbing for the web tools (`web_search`, `web_fetch`).
 *
 * Everything here exists because of how the old web-search code failed: no deadline, no retry, an unbounded
 * body read, no cache. Keep it dependency-free — this package ships no runtime dependencies on purpose.
 */

import os from "node:os";

/** Honest user agent. A fake browser UA is the usual "fix" for DuckDuckGo; it is also a lie. */
export const UA = `humbel-pi-web/1.0 (${os.platform()}; node ${process.version})`;

/** Default per-request deadline. Search backends get a shorter one — see web-search.ts. */
export const DEFAULT_TIMEOUT_MS = 20_000;

/** The caller's abort signal (tool cancel) plus a deadline, whichever fires first. */
export function deadline(signal: AbortSignal | undefined, ms: number = DEFAULT_TIMEOUT_MS): AbortSignal {
	const timeout = AbortSignal.timeout(ms);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Did this throw come from a deadline or from pi cancelling the tool call? */
export function isAbortError(e: unknown): boolean {
	return e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(new Error("aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		if (signal?.aborted) return onAbort();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** How long to wait before retrying: Retry-After if the server sent one, else 500 ms, 1 s, 2 s… */
function retryDelayMs(res: Response, attempt: number): number {
	const header = res.headers.get("retry-after");
	if (header) {
		const secs = Number(header);
		if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 5_000);
		const date = Date.parse(header);
		if (!Number.isNaN(date)) return Math.min(Math.max(0, date - Date.now()), 5_000);
	}
	return 500 * 2 ** attempt;
}

export interface FetchOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Extra attempts after the first one, for 429/5xx only. Default 1. */
	retries?: number;
}

/**
 * fetch with a deadline and (by default) one retry on 429/5xx, honouring Retry-After up to 5 s.
 * Rate limits on free tiers are a normal condition, not an exception — a single retry turns most of them
 * into a success, and the delay is capped so a hostile Retry-After cannot park the agent for a minute.
 */
export async function fetchWithRetry(url: string, init: RequestInit = {}, opts: FetchOptions = {}): Promise<Response> {
	const { signal, timeoutMs = DEFAULT_TIMEOUT_MS, retries = 1 } = opts;
	for (let attempt = 0; ; attempt++) {
		const res = await fetch(url, { ...init, signal: deadline(signal, timeoutMs) });
		const retryable = res.status === 429 || res.status >= 500;
		if (!retryable || attempt >= retries) return res;
		await res.arrayBuffer().catch(() => undefined); // release the socket before sleeping
		await sleep(retryDelayMs(res, attempt), signal);
	}
}

/**
 * HTTP/2 has no reason phrase at all, so `Response.statusText` is frequently empty on real sites. Naming the
 * common codes ourselves keeps error messages like "404 Not Found" instead of a bare "404".
 */
const STATUS_TEXT: Record<number, string> = {
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	405: "Method Not Allowed",
	408: "Request Timeout",
	410: "Gone",
	429: "Too Many Requests",
	500: "Internal Server Error",
	502: "Bad Gateway",
	503: "Service Unavailable",
	504: "Gateway Timeout",
};

/** "404 Not Found" — never just "404". */
export function statusLabel(res: Response): string {
	const text = res.statusText || STATUS_TEXT[res.status] || "";
	return text ? `${res.status} ${text}` : String(res.status);
}

export interface CappedBody {
	bytes: number;
	text: string;
	/** True when the response had more than maxBytes and the stream was cancelled. */
	truncated: boolean;
}

/**
 * Read a body up to maxBytes, then cancel the stream. A 50 MB page must never be buffered just to be
 * thrown away, and `content-length` is not trustworthy enough to decide that up front.
 */
export async function readCapped(res: Response, maxBytes: number, charset?: string): Promise<CappedBody> {
	const body = res.body;
	if (!body) return { bytes: 0, text: "", truncated: false };
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	let truncated = false;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value?.byteLength) continue;
			const room = maxBytes - bytes;
			if (value.byteLength > room) {
				if (room > 0) {
					chunks.push(value.subarray(0, room));
					bytes += room;
				}
				truncated = true;
				break;
			}
			chunks.push(value);
			bytes += value.byteLength;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	const buf = Buffer.concat(chunks, bytes);
	return { bytes, text: decodeBytes(buf, charset), truncated };
}

/** Decode with the charset the server named, falling back to UTF-8 when it is missing or unsupported. */
export function decodeBytes(buf: Uint8Array, charset?: string): string {
	if (charset) {
		const label = charset.trim().toLowerCase();
		if (label && label !== "utf-8" && label !== "utf8") {
			try {
				return new TextDecoder(label).decode(buf);
			} catch {
				/* unknown label — UTF-8 is the best guess */
			}
		}
	}
	return Buffer.from(buf).toString("utf8");
}

/**
 * Tiny TTL cache with LRU eviction. One process, one user: a Map is the whole story.
 * It exists so a repeated query or a re-read page costs nothing — and so the DuckDuckGo scraper, which is
 * rate limited, does not get hit twice for the same thing.
 */
export class TtlCache<V> {
	private readonly map = new Map<string, { value: V; expires: number }>();

	constructor(
		private readonly ttlMs: number,
		private readonly maxEntries = 50,
	) {}

	get(key: string): V | undefined {
		const hit = this.map.get(key);
		if (!hit) return undefined;
		if (hit.expires <= Date.now()) {
			this.map.delete(key);
			return undefined;
		}
		this.map.delete(key); // re-insert: Map iteration order is insertion order, so this is the LRU bump
		this.map.set(key, hit);
		return hit.value;
	}

	set(key: string, value: V): void {
		this.map.delete(key);
		this.map.set(key, { value, expires: Date.now() + this.ttlMs });
		while (this.map.size > this.maxEntries) {
			const oldest = this.map.keys().next().value;
			if (oldest === undefined) break;
			this.map.delete(oldest);
		}
	}

	get size(): number {
		return this.map.size;
	}

	clear(): void {
		this.map.clear();
	}
}

/**
 * Tracking parameters that add nothing for a reader and everything for a marketer. Display only — the
 * fetched URL keeps whatever the page actually linked, because stripping a parameter a site genuinely needs
 * would turn a working link into a 404.
 */
const TRACKING_PARAMS = new Set([
	"fbclid",
	"gclid",
	"dclid",
	"msclkid",
	"mc_cid",
	"mc_eid",
	"igshid",
	"yclid",
	"srsltid",
	"ref_src",
	"ref_url",
	"_hsenc",
	"_hsmi",
	"_openstat",
	"__twitter_impression",
	"at_medium",
	"at_campaign",
	"wt_mc",
	"spm",
	"scm",
]);

export function cleanUrl(raw: string): string {
	try {
		const u = new URL(raw);
		for (const key of [...u.searchParams.keys()]) {
			if (TRACKING_PARAMS.has(key) || key.toLowerCase().startsWith("utm_")) u.searchParams.delete(key);
		}
		return u.toString();
	} catch {
		return raw; // not a URL we can parse — show it as-is rather than mangling it
	}
}
