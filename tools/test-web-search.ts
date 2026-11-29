/**
 * test-web-search.ts — the search chain, offline.
 *
 *   npx tsx tools/test-web-search.ts
 *
 * No network: `globalThis.fetch` is replaced with a router before the extension is imported, so every test
 * is deterministic and the suite works on a plane. The router returns real `Response` objects, which keeps
 * the streaming body path (readCapped) honest.
 *
 * The bug this file mostly exists for: the chain used to report a DuckDuckGo challenge page as
 * "No results for X". A backend that fails must fail loudly, and a backend that answers must be believed.
 */

const keepAlive = setInterval(() => {}, 1_000); // AbortSignal.timeout() is unref'd; hold the loop open

interface Route {
	status?: number;
	headers?: Record<string, string>;
	body?: string;
	stall?: boolean;
}
type Router = (url: string, init: RequestInit) => Route;

let routes: Record<string, Router> = {};
let calls: string[] = [];

globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
	const url = String(input);
	calls.push(url);
	const key = Object.keys(routes).find((k) => url.includes(k));
	const route = key ? routes[key](url, init) : { status: 404, body: "" };
	if (route.stall) {
		return await new Promise<Response>((_resolve, reject) => {
			init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })));
		});
	}
	return new Response(route.body ?? "", {
		status: route.status ?? 200,
		headers: { "content-type": "text/html", ...(route.headers ?? {}) },
	});
}) as typeof fetch;

process.env.HUMBEL_PI_SEARCH_TIMEOUT_MS = "250";

let fail = 0;
const check = (label: string, cond: boolean, extra = ""): void => {
	console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? ` - ${extra}` : ""}`);
	if (!cond) fail++;
};

function setEnv(env: Record<string, string | undefined>): void {
	for (const key of ["SEARXNG_URL", "BRAVE_API_KEY", "TAVILY_API_KEY", "HUMBEL_PI_SEARCH_BACKENDS", "HUMBEL_PI_SEARCH_LANG"]) delete process.env[key];
	for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
}

function serp(results: { title: string; href: string; snippet?: string }[]): string {
	return `<html><body><div class="results">${results
		.map(
			(r) =>
				`<div class="result"><a class="result__a js-result-title-link" href="${r.href}">${r.title}</a>` +
				`<div class="result__snippet">${r.snippet ?? ""}</div></div>`,
		)
		.join("")}</div></body></html>`;
}

async function main(): Promise<void> {
	// The module reads the deadline at import time, hence the dynamic import after the env is set.
	const mod = await import("../extensions/web-search.ts");
	const { webSearch, clearSearchCache, parseDdgResults, decodeDdgHref, backendOrder } = mod;

	// ── 1. DuckDuckGo happy path, with every parser edge in one page ──────────────
	clearSearchCache();
	setEnv({});
	calls = [];
	routes = {
		"html.duckduckgo.com": () => ({
			body:
				`<html><body>` +
				// attribute order reversed, and a class list instead of the exact value the old regex demanded
				`<a href="/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=1" class="result__a">Rust &amp;amp; Go</a>` +
				`<div class="result__snippet">fast &#x27;and&#x27; safe</div>` +
				`<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fb">B &#39;two&#39;</a>` +
				`<td class="result__snippet">second snippet</td>` +
				`</body></html>`,
		}),
	};
	let out = await webSearch("rust");
	check("ddg: two results parsed from a reordered/class-list page", out.results.length === 2, JSON.stringify(out.results.map((r) => r.url)));
	check("ddg: relative /l/?uddg= href decoded", out.results[0]?.url === "https://example.com/a", out.results[0]?.url);
	check("ddg: protocol-relative href decoded", out.results[1]?.url === "https://example.org/b", out.results[1]?.url);
	check("ddg: &amp;amp; decodes exactly once", out.results[0]?.title === "Rust &amp; Go", out.results[0]?.title);
	check("ddg: numeric entity decoded in snippet", out.results[0]?.snippet === "fast 'and' safe", out.results[0]?.snippet);
	check("ddg: snippet from a <td> wrapper too", out.results[1]?.snippet === "second snippet", out.results[1]?.snippet);
	check("ddg: unconfigured backends produce no notes", out.notes.length === 0, JSON.stringify(out.notes));

	// ── 2. a challenge page is an error, not "no results" ────────────────────────
	clearSearchCache();
	calls = [];
	// DDG answers a rate-limited client with HTTP 202 and this page — a 2xx, so `res.ok` is true.
	routes = { "html.duckduckgo.com": () => ({ status: 202, body: "<html><body>anomaly detected: automated queries are not allowed</body></html>" }) };
	let err: unknown;
	try {
		await webSearch("anything");
	} catch (e) {
		err = e;
	}
	check("ddg: anti-bot page throws instead of returning []", err instanceof Error && /anti-bot challenge page/.test(err.message), err instanceof Error ? err.message : String(err));

	clearSearchCache();
	routes = { "html.duckduckgo.com": () => ({ body: "<html><body><div class='results'>nothing familiar here</div></body></html>" }) };
	err = undefined;
	try {
		await webSearch("anything");
	} catch (e) {
		err = e;
	}
	check("ddg: an unfamiliar layout is named as such", err instanceof Error && /unrecognised layout/.test(err.message), err instanceof Error ? err.message : String(err));

	// ── 3. a real "no results" page is a real empty answer ───────────────────────
	clearSearchCache();
	routes = { "html.duckduckgo.com": () => ({ body: '<html><body><div class="no-results">No results found for that query</div></body></html>' }) };
	out = await webSearch("qzxqzxqzx");
	check("ddg: genuine empty page yields an empty result set", out.results.length === 0 && out.backend === "duckduckgo", JSON.stringify(out));

	// ── 4. a bad key is named, not hidden ────────────────────────────────────────
	clearSearchCache();
	setEnv({ BRAVE_API_KEY: "bad-key" });
	routes = {
		"api.search.brave.com": () => ({ status: 401, body: "unauthorized" }),
		"html.duckduckgo.com": () => ({ body: serp([{ title: "fallback", href: "https://example.com/f" }]) }),
	};
	out = await webSearch("keys");
	check("brave 401: falls through to duckduckgo", out.backend === "duckduckgo");
	check("brave 401: reported in notes", out.notes.some((n) => /brave: Brave API 401/.test(n)), JSON.stringify(out.notes));

	// ── 5. 429 gets one retry, honouring Retry-After ─────────────────────────────
	clearSearchCache();
	let braveCalls = 0;
	routes = {
		"api.search.brave.com": (): Route => {
			braveCalls++;
			return braveCalls === 1
				? { status: 429, headers: { "retry-after": "0" }, body: "slow down" }
				: { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ web: { results: [{ title: "retried", url: "https://example.com/r", description: "ok" }] } }) };
		},
	};
	out = await webSearch("retry me");
	check("brave 429: retried once and succeeded", braveCalls === 2 && out.backend === "brave" && out.results[0]?.title === "retried", `calls=${braveCalls} backend=${out.backend}`);

	// ── 6. SearXNG: JSON mapping, engine labels, dedupe, engines= pass-through ────
	clearSearchCache();
	setEnv({ SEARXNG_URL: "http://127.0.0.1:8888/" });
	calls = [];
	routes = {
		"/search": () => ({
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				results: [
					{ url: "https://a.example/x", title: "A", content: "from google", engine: "google" },
					{ url: "https://a.example/x/", title: "A again", content: "dup", engine: "bing" },
					{ url: "https://b.example/y", title: "B", content: "from bing", engine: "bing" },
				],
			}),
		}),
	};
	out = await webSearch("searx", { engines: "google,bing" });
	check("searxng: is the backend when SEARXNG_URL is set", out.backend === "searxng", out.backend);
	check("searxng: duplicate URL collapsed to one result", out.results.length === 2, JSON.stringify(out.results.map((r) => r.url)));
	check("searxng: engine labels kept, merged for the duplicate", out.results[0]?.engine === "google+bing" && out.results[1]?.engine === "bing", JSON.stringify(out.results.map((r) => r.engine)));
	check("searxng: request carries format=json", calls[0]?.includes("format=json"), calls[0]);
	check("searxng: request carries engines=google%2Cbing", calls[0]?.includes("engines=google%2Cbing"), calls[0]);
	check("searxng: no other backend was called", calls.length === 1, String(calls.length));
	check("searxng: no note when the filter held", out.notes.length === 0, JSON.stringify(out.notes));

	// A name the instance does not know is ignored by SearXNG and it searches everything — say so rather
	// than let `engines=` look applied. (Live: the shortcut `goc` behaves exactly like this.)
	clearSearchCache();
	out = await webSearch("searx", { engines: "goc" });
	check("searxng: an unknown engine name is reported, not silently ignored", out.notes.some((n) => /engines="goc" was not applied/.test(n)), JSON.stringify(out.notes));

	// ── 7. engines= without a SearXNG is refused, not silently ignored ────────────
	clearSearchCache();
	setEnv({});
	err = undefined;
	try {
		await webSearch("x", { engines: "google" });
	} catch (e) {
		err = e;
	}
	check("engines= without SEARXNG_URL throws", err instanceof Error && /needs SEARXNG_URL/.test(err.message), err instanceof Error ? err.message : String(err));

	// ── 8. cache: a repeated query does not hit the network again ────────────────
	clearSearchCache();
	setEnv({});
	calls = [];
	routes = { "html.duckduckgo.com": () => ({ body: serp([{ title: "cached", href: "https://example.com/c" }]) }) };
	const first = await webSearch("same query");
	const second = await webSearch("same query");
	check("cache: second call is a cache hit", second.fromCache && !first.fromCache);
	check("cache: only one network call happened", calls.length === 1, String(calls.length));
	const third = await webSearch("same query", { count: 3 });
	check("cache: a different count is a different key", !third.fromCache);

	// ── 9. HUMBEL_PI_SEARCH_BACKENDS order + unknown names ───────────────────────
	clearSearchCache();
	setEnv({ BRAVE_API_KEY: "k", HUMBEL_PI_SEARCH_BACKENDS: "duckduckgo,brave,gopher" });
	calls = [];
	routes = {
		"html.duckduckgo.com": () => ({ body: serp([{ title: "ddg first", href: "https://example.com/d" }]) }),
		"api.search.brave.com": () => ({ headers: { "content-type": "application/json" }, body: JSON.stringify({ web: { results: [{ title: "brave", url: "https://example.com/b" }] } }) }),
	};
	out = await webSearch("ordered");
	check("order override: duckduckgo wins when listed first", out.backend === "duckduckgo" && calls.every((c) => !c.includes("brave")), JSON.stringify(calls));
	check("order override: unknown name reported as a note", out.notes.some((n) => /unknown backend "gopher"/.test(n)), JSON.stringify(out.notes));
	const parsed = backendOrder();
	check("order override: unknown names are not in the order", parsed.order.join(",") === "duckduckgo,brave" && parsed.unknown.join(",") === "gopher", JSON.stringify(parsed));

	// ── 10. every backend stalls → one deadline per backend, not a hang ──────────
	clearSearchCache();
	setEnv({ SEARXNG_URL: "http://127.0.0.1:8888", BRAVE_API_KEY: "k", TAVILY_API_KEY: "k" });
	routes = { "/search": () => ({ stall: true }), "api.search.brave.com": () => ({ stall: true }), "api.tavily.com": () => ({ stall: true }), "html.duckduckgo.com": () => ({ stall: true }) };
	const t0 = Date.now();
	err = undefined;
	try {
		await webSearch("stall");
	} catch (e) {
		err = e;
	}
	const ms = Date.now() - t0;
	check("stall: all four backends time out", err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"), err instanceof Error ? err.name : String(err));
	check("stall: bounded by 4 x 250 ms deadline", ms < 4_000, `${ms}ms`);

	// ── 10b. every backend failed: the error names each one ─────────────────────
	clearSearchCache();
	setEnv({ SEARXNG_URL: "http://127.0.0.1:8888" });
	routes = {
		"/search": () => ({ headers: { "content-type": "application/json" }, body: JSON.stringify({ results: [] }) }),
		"html.duckduckgo.com": () => ({ status: 202, body: "<html>anomaly detected</html>" }),
	};
	err = undefined;
	try {
		await webSearch("nothing works");
	} catch (e) {
		err = e;
	}
	check(
		"all failed: the message names searxng AND duckduckgo",
		err instanceof Error && /searxng: no results/.test(err.message) && /duckduckgo: DuckDuckGo served its anti-bot/.test(err.message),
		err instanceof Error ? err.message : String(err),
	);

	// ── 11. count is clamped to the documented maximum ───────────────────────────
	clearSearchCache();
	setEnv({ BRAVE_API_KEY: "k" });
	calls = [];
	routes = { "api.search.brave.com": () => ({ headers: { "content-type": "application/json" }, body: JSON.stringify({ web: { results: [] } }) }), "html.duckduckgo.com": () => ({ body: serp([{ title: "t", href: "https://example.com/1" }]) }) };
	await webSearch("clamp", { count: 99 });
	check("count: clamped to 10 in the request", calls[0]?.includes("count=10"), calls[0]);
	check("count: clamped up to 1 when asked for 0", await webSearch("clamp", { count: 0 }).then(() => true, () => false));

	// ── 12. pure helpers ────────────────────────────────────────────────────────
	check("decodeDdgHref: plain URL survives", decodeDdgHref("https://example.com/z") === "https://example.com/z");
	check("decodeDdgHref: relative form", decodeDdgHref("/l/?uddg=https%3A%2F%2Fexample.com%2Fq") === "https://example.com/q");
	const reordered = parseDdgResults('<a href="/l/?uddg=https%3A%2F%2Fexample.com%2Fr" data-x="1" class="result__a">T</a>', 5);
	check("parseDdgResults: href before class still parses", reordered.length === 1 && reordered[0].url === "https://example.com/r", JSON.stringify(reordered));

	clearInterval(keepAlive);
	console.log(fail ? `\n${fail} FAIL` : "\nall web-search checks passed");
	process.exit(fail ? 1 : 0);
}

void main();
