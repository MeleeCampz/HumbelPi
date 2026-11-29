/**
 * Dependency-free HTML → readable text, for `web_fetch`.
 *
 * Not a renderer and not Readability: a page's prose, with the parts that are never prose removed. It has to
 * survive real-world docs pages and news articles, which is what the agent actually reads. The alternative —
 * cheerio/linkedom/Readability — is a real dependency tree for ~150 lines of work, and this package ships no
 * runtime dependencies.
 *
 * The entity decoder is single-pass on purpose: the old `stripTags` replaced `&amp;` first, so `&amp;lt;`
 * came out as `<` — a double decode, and the classic way to smuggle markup through a stripper.
 */

/** Named entities worth knowing about. Case matters (`&Auml;` is Ä, `&auml;` is ä), hence two lookups. */
const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ensp: " ",
	emsp: " ",
	thinsp: " ",
	shy: "",
	hellip: "…",
	mdash: "—",
	ndash: "–",
	minus: "−",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	sbquo: "‚",
	bdquo: "„",
	laquo: "«",
	raquo: "»",
	lsaquo: "‹",
	rsaquo: "›",
	middot: "·",
	bull: "•",
	dagger: "†",
	Dagger: "‡",
	para: "¶",
	sect: "§",
	deg: "°",
	plusmn: "±",
	times: "×",
	divide: "÷",
	frac12: "½",
	frac14: "¼",
	frac34: "¾",
	sup2: "²",
	sup3: "³",
	sup1: "¹",
	ordf: "ª",
	ordm: "º",
	copy: "©",
	reg: "®",
	trade: "™",
	euro: "€",
	pound: "£",
	yen: "¥",
	cent: "¢",
	curren: "¤",
	iexcl: "¡",
	iquest: "¿",
	szlig: "ß",
	auml: "ä",
	ouml: "ö",
	uuml: "ü",
	Auml: "Ä",
	Ouml: "Ö",
	Uuml: "Ü",
	eacute: "é",
	egrave: "è",
	ecirc: "ê",
	euml: "ë",
	agrave: "à",
	acirc: "â",
	aacute: "á",
	aring: "å",
	atilde: "ã",
	ccedil: "ç",
	iacute: "í",
	igrave: "ì",
	ntilde: "ñ",
	oacute: "ó",
	ograve: "ò",
	ocirc: "ô",
	otilde: "õ",
	uacute: "ú",
	ugrave: "ù",
	ucirc: "û",
	yacute: "ý",
	AElig: "Æ",
	aelig: "æ",
	OElig: "Œ",
	oelig: "œ",
	oslash: "ø",
	Oslash: "Ø",
};

/** Decode HTML entities in one pass — `&amp;lt;` becomes `&lt;`, never `<`. */
export function decodeEntities(s: string): string {
	return s.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body: string) => {
		if (body.startsWith("#")) {
			const hex = body[1] === "x" || body[1] === "X";
			const code = parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
			if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
			try {
				return String.fromCodePoint(code);
			} catch {
				return whole;
			}
		}
		return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? whole;
	});
}

const WS = /[\s\u00a0]+/g;

/** Tags gone, entities decoded, whitespace collapsed — for titles and search snippets. */
export function stripTags(s: string): string {
	return decodeEntities(s.replace(/<[^>]*>/g, " ")).replace(WS, " ").trim();
}

/** Page title, falling back to the first `<h1>` when a page has no `<title>`. */
export function extractTitle(html: string): string {
	const m = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html) ?? /<h1[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(html);
	return m ? stripTags(m[1]) : "";
}

/**
 * The main-content container, when the page declares one. Largest candidate wins, and it has to hold either a
 * real amount of text (200 chars) or most of the page's text — otherwise a teaser card or a nav wrapper would
 * be picked over the article it sits in, which is worse than reading the whole body.
 */
function pickMain(html: string): string | null {
	const total = stripTags(html).length;
	let best: string | null = null;
	let bestLen = 0;
	for (const tag of ["article", "main"]) {
		const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}\\s*>`, "gi");
		for (const m of html.matchAll(re)) {
			const len = stripTags(m[1]).length;
			if (len > bestLen) {
				bestLen = len;
				best = m[1];
			}
		}
	}
	if (!best) return null;
	return bestLen >= 200 || bestLen >= total * 0.6 ? best : null;
}

const BLOCK_END =
	/<\/(p|div|section|article|main|header|footer|aside|nav|ul|ol|li|dl|dt|dd|table|thead|tbody|tr|blockquote|pre|figure|figcaption|h[1-6]|form|fieldset|address|details|summary)\s*>/gi;
const BLOCK_START =
	/<(p|div|section|article|main|header|footer|aside|nav|ul|ol|dl|table|thead|tbody|blockquote|pre|figure|figcaption|h[1-6]|form|fieldset|address|details|summary)\b[^>]*>/gi;
const LIST_START = /<li\b[^>]*>/gi;
const CELL_END = /<\/(td|th)\s*>/gi;
const ROW_END = /<\/tr\s*>/gi;

/**
 * HTML → text. `<pre>` blocks are protected through the whitespace pass: collapsed code is worse than no
 * code, and every docs page the agent reads has examples in one.
 */
export function htmlToText(html: string): string {
	let h = html;
	h = h.replace(/<!--[\s\S]*?-->/g, " ");
	h = h.replace(/<(script|style|noscript|svg|template|iframe|head|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
	h = h.replace(/<(script|style|noscript|svg|template|iframe|head|object|embed)\b[^>]*\/?>/gi, " ");

	// Park <pre> blocks behind markers so the whitespace collapse below cannot touch them.
	const pres: string[] = [];
	h = h.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_m, inner: string) => {
		pres.push(decodeEntities(inner.replace(/<[^>]*>/g, "")).replace(/^\n+|\n+$/g, ""));
		return `\n\u0000${pres.length - 1}\u0000\n`;
	});

	const main = pickMain(h);
	if (main) h = main;

	h = h.replace(/<(br|hr)\s*\/?>/gi, "\n");
	h = h.replace(LIST_START, "\n- ");
	h = h.replace(CELL_END, " | ");
	h = h.replace(ROW_END, "\n");
	h = h.replace(BLOCK_END, "\n");
	h = h.replace(BLOCK_START, "\n");
	h = h.replace(/<[^>]*>/g, "");

	h = decodeEntities(h);
	h = h.replace(/\r\n?/g, "\n");
	h = h.replace(/[ \t\f\v\u00a0]+/g, " ");
	h = h.replace(/ ?\n ?/g, "\n");
	h = h.replace(/\n{3,}/g, "\n\n");
	h = h.replace(/^\s+|\s+$/g, "");

	h = h.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => `\n${pres[Number(i)] ?? ""}\n`);
	return h.replace(/\n{3,}/g, "\n\n").trim();
}

export interface CappedText {
	text: string;
	/** Characters dropped by the cap, for an honest "[truncated — N more characters]" marker. */
	omitted: number;
}

/** Cut text to maxChars on a line boundary when one is near, so a sentence is not sliced mid-word. */
export function capText(text: string, maxChars: number): CappedText {
	if (text.length <= maxChars) return { text, omitted: 0 };
	let cut = text.lastIndexOf("\n", maxChars);
	if (cut < maxChars * 0.6) cut = text.lastIndexOf(" ", maxChars);
	if (cut < maxChars * 0.6) cut = maxChars;
	return { text: text.slice(0, cut).trimEnd(), omitted: text.length - cut };
}
