/**
 * Drift alarm for the dialog-fit constants (backlog #1).
 *
 * `lib/dialog-fit.ts` reserves `DIALOG_FRAME_ROWS` rows for pi's selector chrome and shows at most
 * `DIALOG_MAX_VISIBLE_OPTIONS` option rows. Those numbers are the difference between "the approval
 * dialog fits" and "the options are clipped off the bottom", and they belong to pi, not to us — so a
 * pi upgrade could silently invalidate them. This test renders pi's REAL `ExtensionSelectorComponent`
 * (after initialising its theme) and measures the chrome, so a change fails here instead of breaking
 * the dialog in the field. The short-terminal press scenario `w` is the end-to-end half; this is the
 * cheap checked-in half that runs without a PTY.
 *
 * It is `.mts` on purpose: pi-coding-agent is ESM-only with no `require` export condition, so the path
 * has to come from the ESM resolver (`import.meta.resolve`), which a CommonJS `.ts` file may not use.
 *
 * Run: npx -y tsx tools/test-dialog-chrome.mts   (needs @earendil-works/pi-coding-agent installed)
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	DIALOG_FRAME_ROWS,
	DIALOG_MAX_VISIBLE_OPTIONS,
	dialogChromeRows,
} from "../extensions/lib/dialog-fit.ts";

let failures = 0;
let checks = 0;
function check(name: string, cond: unknown, detail?: string): void {
	checks++;
	console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail ? ` — ${detail}` : ""}`);
	if (!cond) failures++;
}

/** Rows pi's selector renders for a 1-line title and `n` options at a wide terminal. */
function renderedRows(Selector: new (t: string, o: string[], s: () => void, c: () => void) => { render(w: number): string[] }, n: number): number {
	return new Selector("T", Array.from({ length: n }, (_, i) => `option ${i + 1}`), () => {}, () => {}).render(100).length;
}

// Resolve pi through its package entry (the only exported subpath), then import the internal modules by
// file URL — its `exports` map does not expose them, and its ESM-only nature is why this file is `.mts`.
const piMain = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")); // .../dist/index.js
const dist = path.dirname(piMain);
const themeMod = await import(pathToFileURL(path.join(dist, "modes/interactive/theme/theme.js")).href);
themeMod.initTheme(); // the selector draws borders through the global theme; without this render throws
const { ExtensionSelectorComponent } = await import(pathToFileURL(path.join(dist, "modes/interactive/components/extension-selector.js")).href);

// total = frame + title(1 row) + visibleOptions + (scrollInfo row when n > the cap)
const measuredFrame = renderedRows(ExtensionSelectorComponent, 5) - 1 - 5;
check("pi's selector chrome matches DIALOG_FRAME_ROWS", measuredFrame === DIALOG_FRAME_ROWS, `pi=${measuredFrame} ours=${DIALOG_FRAME_ROWS}`);

const n = 100; // far past the cap, so pi renders its own "(n/total)" row too
const measuredVisible = renderedRows(ExtensionSelectorComponent, n) - measuredFrame - 1 - 1;
check("pi shows at most DIALOG_MAX_VISIBLE_OPTIONS option rows", measuredVisible === DIALOG_MAX_VISIBLE_OPTIONS, `pi=${measuredVisible} ours=${DIALOG_MAX_VISIBLE_OPTIONS}`);

// The approval dialog's own arithmetic: frame + its five outcome rows.
check("dialogChromeRows(5) is frame + the five outcomes", dialogChromeRows(5) === measuredFrame + 5, `${dialogChromeRows(5)}`);
check("a 24-row terminal leaves a positive title budget for the approval dialog", dialogChromeRows(5) < 24, `${dialogChromeRows(5)}`);

console.log(failures === 0 ? `\nALL PASS (${checks} checks)` : `\n${failures} of ${checks} FAILED`);
process.exit(failures === 0 ? 0 : 1);
