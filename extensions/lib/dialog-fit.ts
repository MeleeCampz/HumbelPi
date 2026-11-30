/**
 * dialog-fit — make a pi selector dialog always fit the terminal.
 *
 * WHY THIS EXISTS: pi's `ExtensionSelectorComponent` renders its `question` as ONE non-scrolling
 * `Text` — only the OPTION LIST scrolls. Any caller that puts more than a couple of lines in the
 * question therefore risks a dialog taller than the terminal; pi clips it from the bottom and the
 * option rows leave the screen with no key that scrolls back. Two callers did exactly that:
 *
 *   - the console approval dialog (`finish_plan` / `/plan approve`) embedded a 14-step plan preview
 *     (backlog #1: "plan can grow so large it outgrows the screen, no scroll in the confirm dialog");
 *   - `ask_user` passed the model's question straight through, so a long question could push its own
 *     options off screen.
 *
 * This module builds the question to fit: the plan preview shrinks first (its own "… N more step(s)"
 * line keeps the meaning), the summary is ellipsized only if even an empty preview cannot fit, and the
 * `👀` hint that points at the scrollable `/plan view` overlay is never dropped. `fitPlainQuestion`
 * is the plain-text form for `ask_user`.
 *
 * pi-tui-only (plus the pure ./plan-doc model), the same rule as plan-view.ts: the tests drive it
 * under tsx without the extension graph, which matters because guards.ts imports the ESM-only
 * pi-coding-agent and is not testable that way.
 */
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { planProgress, renderPlanText, type PlanDoc } from "./plan-doc";

/**
 * Rows pi's selector spends OUTSIDE the question text and the option list: 2 borders + 4 spacers +
 * 1 key-hint line. Measured against pi's real `ExtensionSelectorComponent` by tools/test-dialog-chrome.ts,
 * which renders it and counts — so a pi change that adds or drops a spacer fails that test instead of
 * silently clipping the options again.
 */
export const DIALOG_FRAME_ROWS = 7;
/** pi shows at most this many options before it adds a "(n/total)" row of its own. */
export const DIALOG_MAX_VISIBLE_OPTIONS = 10;
/** Rows kept clear for pi's own fullscreen footer/status under the dialog, so it never pushes them off. */
export const PI_RESERVED_ROWS = 3;
/** pi renders the question in a `Text(text, 1, 0)` — one column of padding on each side. */
export const DIALOG_TEXT_INSET = 2;

/** Rows the selector spends on chrome (frame + the visible option rows) for `optionCount` options. */
export function dialogChromeRows(optionCount: number): number {
	const n = Math.max(0, Math.floor(optionCount));
	return DIALOG_FRAME_ROWS + Math.min(n, DIALOG_MAX_VISIBLE_OPTIONS) + (n > DIALOG_MAX_VISIBLE_OPTIONS ? 1 : 0);
}

/** How many wrapped rows the question text may occupy on a terminal `rows` tall. Default: 5 options. */
export function titleBudget(rows: number, optionCount = 5): number {
	return Math.max(0, Math.floor(rows) - dialogChromeRows(optionCount) - PI_RESERVED_ROWS);
}

/** Rows `text` occupies once wrapped to the selector's content width for a `columns`-wide terminal. */
export function wrappedRows(text: string, columns: number): number {
	const width = Math.max(1, Math.floor(columns) - DIALOG_TEXT_INSET);
	return wrapTextWithAnsi(text, width).length;
}

/** Keep at most `maxRows` wrapped rows, marking the cut on the last one; never wider than `columns`.
 *  The marker is a single `…` (not the three-dot fallback `truncateToWidth` uses by default) so every
 *  clipped row in a dialog looks the same. */
export function clipRows(text: string, columns: number, maxRows: number): string {
	if (maxRows <= 0 || !text.trim()) return "";
	const width = Math.max(1, Math.floor(columns) - DIALOG_TEXT_INSET);
	const lines = wrapTextWithAnsi(text, width);
	if (lines.length <= maxRows) return text;
	const kept = lines.slice(0, maxRows);
	const last = kept[maxRows - 1]!.replace(/\s+$/, "");
	kept[maxRows - 1] = `${truncateToWidth(last, Math.max(1, width - 2), "")} …`;
	return kept.join("\n");
}

/**
 * The plain-text form for `ask_user`: clip the model's question so its own options stay on screen.
 * A question that already fits is returned untouched (whitespace-trimmed), so the common case is
 * byte-for-byte what the model wrote.
 */
export function fitPlainQuestion(question: string, o: { rows: number; columns: number; optionCount: number }): string {
	const columns = Math.max(1, Math.floor(o.columns));
	const budget = Math.max(1, titleBudget(o.rows, o.optionCount));
	const text = (question ?? "").trim();
	return wrappedRows(text, columns) <= budget ? text : clipRows(text, columns, budget);
}

export interface ApprovalFit {
	/** Terminal rows (`process.stdout.rows`), fallback 24. */
	rows: number;
	/** Terminal columns (`process.stdout.columns`), fallback 80. */
	columns: number;
	/** How many steps the preview may show at most (the #16 "14-line summary" cap). */
	maxPreviewSteps?: number;
	/** Rows the user hand-edited during review — named in the footer. */
	reviewedCount?: number;
}

const CONSOLE_HEADER = "📋 Console plan ready — approve?";
const MAX_PREVIEW_STEPS = 14;
const APPROVAL_OPTIONS = 5; // Approve / Keep / Pause / Exit / 👀

const consoleFooter = (total: number, reviewed: number): string =>
	`${total} step(s) total${reviewed ? ` · ${reviewed} row(s) you changed while reviewing` : ""} — 👀 opens the whole plan (PgUp/PgDn page it, w wraps long rows, e edits one) and returns here.`;

/**
 * The console approval question, guaranteed to fit `rows` once pi wraps it.
 *
 * Shrink order (a decision, not an accident): the plan preview is cut first — down to zero steps, where
 * `renderPlanText` still prints `… N more step(s)` — because `👀` is one keypress from the whole plan;
 * the summary is clipped only after that; the `👀` footer survives unless the terminal is smaller than
 * the dialog chrome itself.
 */
export function consoleApprovalQuestion(doc: PlanDoc, summary: string, o: ApprovalFit): string {
	const columns = Math.max(1, Math.floor(o.columns));
	const budget = Math.max(1, titleBudget(o.rows, APPROVAL_OPTIONS));
	const maxSteps = Math.min(o.maxPreviewSteps ?? MAX_PREVIEW_STEPS, doc.steps.length);
	const footer = consoleFooter(planProgress(doc).total, o.reviewedCount ?? 0);
	const s = (summary ?? "").trim();
	const previewOf = (steps: number): string => renderPlanText(doc, { heading: "PLAN", compact: true, maxSteps: steps });

	// 1. Full summary; the preview gives way first (down to zero steps, where renderPlanText still names
	//    the plan and says how many steps it hid).
	for (let steps = maxSteps; steps >= 0; steps--) {
		const question = [CONSOLE_HEADER, s, previewOf(steps), footer].join("\n\n");
		if (wrappedRows(question, columns) <= budget) return question;
	}
	// 2. The preview stays (it names the plan); the summary is clipped to whatever is left.
	const preview = previewOf(0);
	const base = [CONSOLE_HEADER, preview, footer].join("\n\n");
	const baseRows = wrappedRows(base, columns);
	if (baseRows < budget) {
		// Inserting the summary costs one more blank separator plus its wrapped rows.
		const clip = clipRows(s, columns, budget - baseRows - 1);
		if (clip) return [CONSOLE_HEADER, clip, preview, footer].join("\n\n");
	}
	if (baseRows <= budget) return base;
	// 3. Even header + preview(0) + pointer is too tall: the summary outranks the preview (it is the
	//    model's own account of what is being approved), so drop the preview and clip the summary.
	const minimal = [CONSOLE_HEADER, footer].join("\n\n");
	const minimalRows = wrappedRows(minimal, columns);
	if (minimalRows < budget) {
		const clip = clipRows(s, columns, budget - minimalRows - 1);
		if (clip) return [CONSOLE_HEADER, clip, footer].join("\n\n");
	}
	if (minimalRows <= budget) return minimal;
	if (wrappedRows(footer, columns) <= budget) return footer;
	return clipRows(CONSOLE_HEADER, columns, budget);
}

/**
 * The file-mode approval question, same guarantee. Its only variable part is the model's summary; the
 * `👀` clause that opens the read-only markdown view is dropped before the summary is clipped.
 */
export function fileApprovalQuestion(
	file: string,
	summary: string,
	o: { rows: number; columns: number; reviewHint?: boolean },
): string {
	const columns = Math.max(1, Math.floor(o.columns));
	const budget = Math.max(1, titleBudget(o.rows, APPROVAL_OPTIONS));
	const header = "📋 Plan ready — approve?";
	const fileLine = `File:     ${file}`;
	const review = "👀 opens the whole file here and returns to this list.";
	const s = (summary ?? "").trim();
	const showReview = o.reviewHint !== false;
	const withTail = (body: string): string => (showReview ? `${body} — ${review}` : body);

	const full = [header, fileLine, withTail(s)].join("\n\n");
	if (wrappedRows(full, columns) <= budget) return full;

	// The file line and the 👀 pointer stay; the summary is clipped first, then dropped.
	const base = showReview ? [header, fileLine, review].join("\n\n") : [header, fileLine].join("\n\n");
	const baseRows = wrappedRows(base, columns);
	if (baseRows < budget) {
		const clip = clipRows(s, columns, budget - baseRows - 1);
		if (clip) return [header, fileLine, withTail(clip)].join("\n\n");
	}
	if (baseRows <= budget) return base;
	const minimal = showReview ? [header, review].join("\n\n") : header;
	if (wrappedRows(minimal, columns) <= budget) return minimal;
	if (showReview && wrappedRows(review, columns) <= budget) return review;
	return clipRows(header, columns, budget);
}
