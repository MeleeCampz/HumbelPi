/**
 * test-web-fetch.ts — the page reader, offline.
 *
 *   npx tsx tools/test-web-fetch.ts
 *
 * `globalThis.fetch` is replaced with a router before the extension is imported. The router serves real
 * `Response` objects so the streaming byte cap, the redirect loop and the charset path are exercised for
 * real, not mocked away.
 */

const keepAlive = setInterval(() => {}, 1_000); // AbortSignal.timeout() is unref'd; hold the loop open

interface Route {
	status?: number;
	headers?: Record<string, string>;
	body?: string | Uint8Array;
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
	return new Response((route.body ?? "") as BodyInit, { status: route.status ?? 200, headers: { "content-type": "text/html; charset=utf-8", ...(route.headers ?? {}) } });
}) as typeof fetch;

process.env.HUMBEL_PI_FETCH_TIMEOUT_MS = "250";

let fail = 0;
const check = (label: string, cond: boolean, extra = ""): void => {
	console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? ` - ${extra}` : ""}`);
	if (!cond) fail++;
};
const text = (html: string): Route => ({ body: html });

async function expectError(label: string, fn: () => Promise<unknown>, pattern: RegExp): Promise<void> {
	try {
		await fn();
		check(label, false, "no error thrown");
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		check(label, pattern.test(msg), msg);
	}
}

async function main(): Promise<void> {
	const { webFetch, normalizeUrl, formatPage, clearFetchCache } = await import("../extensions/web-fetch.ts");
	const { capText, decodeEntities, htmlToText } = await import("../extensions/lib/html.ts");

	// ── 1. extraction: the parts that are never prose, gone ─────────────────────
	routes = {
		"docs.example": () =>
			text(
				`<!doctype html><html><head><title>Docs &mdash; Guide</title><style>body{color:red}</style>` +
					`<script>var x = "<p>not text</p>";</script></head><body>` +
					`<nav>skip me</nav><!-- a comment with <b>markup</b> -->` +
					`<main><h1>Install</h1><p>Run <code>npm i</code> then&nbsp;go.</p>` +
					`<ul><li>first</li><li>second</li></ul>` +
					`<pre>const a = 1;\n  indented();</pre>` +
					`<p>${"Lorem ipsum dolor sit amet. ".repeat(12)}</p>` +
				`<p>Tail &amp;lt;escaped&amp;gt; &copy; 2026</p></main>` +
					`<footer>legal</footer></body></html>`,
			),
	};
	calls = [];
	const page = await webFetch("https://docs.example/install");
	check("extract: title decoded from <title>", page.title === "Docs — Guide", page.title);
	check("extract: script/style/nav/footer content is gone", !/not text|color:red|skip me|legal/.test(page.text), page.text.slice(0, 120));
	check("extract: comment content is gone", !/markup/.test(page.text));
	check("extract: entities decoded once", page.text.includes("Tail &lt;escaped&gt; © 2026"), page.text.split("\n").pop());
	check("extract: nbsp became a space", page.text.includes("then go."));
	check("extract: list items become bullets", page.text.includes("- first") && page.text.includes("- second"));
	check("extract: <pre> keeps its line break and indentation", page.text.includes("const a = 1;\n  indented();"), JSON.stringify(page.text));
	check("extract: no tags survive", !/<[a-z/][^>]*>/i.test(page.text), page.text.slice(0, 120));
	check("extract: content-type and byte count reported", page.contentType === "text/html" && page.bytes > 0, `${page.contentType} ${page.bytes}`);

	// ── 2. cap: the default and an explicit max_chars (200 is the floor) ────────
	const long = await webFetch("https://docs.example/install", { maxChars: 200 });
	check("cap: max_chars is honoured", long.text.length <= 200, String(long.text.length));
	check("cap: omitted count is reported", long.omitted > 0 && page.text.length + long.omitted >= long.text.length, `omitted=${long.omitted}`);
	check("cap: formatPage prints a truncation marker", /\[truncated — [\d,]+ more characters/.test(formatPage(long)), formatPage(long).split("\n").pop());
	check("cap: cached page is marked", long.fromCache && formatPage(long).includes("cached"));

	// ── 3. cache: one network call for two reads of the same URL ────────────────
	clearFetchCache();
	calls = [];
	await webFetch("https://docs.example/install", { maxChars: 100 });
	await webFetch("https://docs.example/install", { maxChars: 100 });
	check("cache: second read costs no request", calls.length === 1, String(calls.length));
	await webFetch("https://docs.example/install", { maxChars: 100, raw: true });
	check("cache: raw and extracted are separate entries", calls.length === 2, String(calls.length));

	// ── 4. redirects: followed, counted, and reported ──────────────────────────
	clearFetchCache();
	calls = [];
	routes = {
		"a.example/start": () => ({ status: 302, headers: { location: "/step2" } }),
		"a.example/step2": () => ({ status: 301, headers: { location: "https://c.example/final" } }),
		"c.example": () => text("<html><title>Final</title><body><p>arrived</p></body></html>"),
	};
	const moved = await webFetch("https://a.example/start");
	check("redirect: relative Location resolved", calls.includes("https://a.example/step2"), JSON.stringify(calls));
	check("redirect: absolute Location followed", calls.includes("https://c.example/final"), JSON.stringify(calls));
	check("redirect: final URL reported", moved.finalUrl === "https://c.example/final", moved.finalUrl);
	check("redirect: body came from the last hop", moved.text.includes("arrived") && moved.title === "Final");

	routes = { "loop.example": (url) => ({ status: 302, headers: { location: `${url}/next` } }) };
	await expectError("redirect: more than 5 hops is refused", () => webFetch("https://loop.example/0"), /more than 5 redirects/);

	// ── 5. what is not text is refused by name ─────────────────────────────────
	routes = { "pdf.example": () => ({ headers: { "content-type": "application/pdf" }, body: "%PDF-1.7" }) };
	await expectError("content-type: pdf refused by name", () => webFetch("https://pdf.example/x.pdf"), /"application\/pdf" is not text/);
	routes = { "img.example": () => ({ headers: { "content-type": "image/png" }, body: "PNG" }) };
	await expectError("content-type: image refused by name", () => webFetch("https://img.example/x.png"), /"image\/png" is not text/);

	// ── 6. status and URL validation ───────────────────────────────────────────
	routes = { "gone.example": () => ({ status: 404, body: "nope" }) };
	await expectError("status: 404 surfaces as '404 Not Found'", () => webFetch("https://gone.example/x"), /^404 Not Found$/);
	await expectError("url: a file:// URL is refused", () => webFetch("file:///etc/passwd"), /only http and https/);
	await expectError("url: garbage is refused", () => webFetch("http://"), /not a valid URL|only http/);
	check("url: scheme is assumed for a bare host", normalizeUrl("example.com/x") === "https://example.com/x", normalizeUrl("example.com/x"));

	// ── 7. json and plain text ─────────────────────────────────────────────────
	routes = { "api.example": () => ({ headers: { "content-type": "application/json" }, body: '{"b":2,"a":[1,2]}' }) };
	const json = await webFetch("https://api.example/data");
	check("json: pretty-printed", json.text === '{\n  "b": 2,\n  "a": [\n    1,\n    2\n  ]\n}', JSON.stringify(json.text));
	routes = { "raw.example": () => ({ headers: { "content-type": "text/plain" }, body: "line one\nline two" }) };
	const plain = await webFetch("https://raw.example/notes.txt");
	check("text/plain: passed through untouched", plain.text === "line one\nline two", JSON.stringify(plain.text));

	// ── 8. raw mode keeps the HTML ─────────────────────────────────────────────
	routes = { "rawhtml.example": () => text("<html><title>T</title><body><p>kept</p></body></html>") };
	const raw = await webFetch("https://rawhtml.example/page", { raw: true });
	check("raw: markup survives", raw.text.includes("<p>kept</p>") && raw.title === "", raw.text);

	// ── 9. the byte cap stops the read, it does not buffer 6 MB ────────────────
	routes = { "huge.example": () => ({ body: "x".repeat(6 * 1024 * 1024) }) };
	const huge = await webFetch("https://huge.example/big");
	check("byte cap: body flagged as capped", huge.truncatedBody, JSON.stringify({ bytes: huge.bytes, capped: huge.truncatedBody }));
	check("byte cap: never read more than 5 MB", huge.bytes === 5 * 1024 * 1024, String(huge.bytes));
	check("byte cap: marker explains why it stopped", formatPage(huge).includes("body capped at 5.0 MB"), formatPage(huge).split("\n")[0]);

	// ── 10. charset from the header, not assumed ───────────────────────────────
	routes = { "latin.example": () => ({ headers: { "content-type": "text/html; charset=iso-8859-1" }, body: Uint8Array.from([0x3c, 0x70, 0x3e, 0xe4, 0x3c, 0x2f, 0x70, 0x3e]) }) }; // <p>ä</p>
	const latin = await webFetch("https://latin.example/x");
	check("charset: iso-8859-1 decoded as such", latin.text === "ä", JSON.stringify(latin.text));

	// ── 11. a stalled server hits the deadline ─────────────────────────────────
	routes = { "slow.example": () => ({ stall: true }) };
	const t0 = Date.now();
	await expectError("timeout: stalled fetch fails on the deadline", () => webFetch("https://slow.example/x"), /aborted/);
	check("timeout: bounded by the 250 ms deadline", Date.now() - t0 < 2_000, `${Date.now() - t0}ms`);

	// ── 12. pure helpers ───────────────────────────────────────────────────────
	check("capText: cuts on a line boundary when one is near", capText("aaaa\nbbbb\ncccc", 9).text === "aaaa\nbbbb", JSON.stringify(capText("aaaa\nbbbb\ncccc", 9)));
	check("decodeEntities: numeric hex", decodeEntities("&#x27;q&#x27;") === "'q'");
	check("decodeEntities: unknown entity left alone", decodeEntities("&nosuchentity;") === "&nosuchentity;");
	check("decodeEntities: single pass only", decodeEntities("&amp;lt;") === "&lt;");
	check("htmlToText: blocks are separated by a blank line", htmlToText("<h1>Only heading</h1><p>body</p>") === "Only heading\n\nbody", JSON.stringify(htmlToText("<h1>Only heading</h1><p>body</p>")));

	clearInterval(keepAlive);
	console.log(fail ? `\n${fail} FAIL` : "\nall web-fetch checks passed");
	process.exit(fail ? 1 : 0);
}

void main();
