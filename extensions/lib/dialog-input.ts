/**
 * dialog-input — the free-text answer box used by ask_user ("Other") and finish_plan
 * ("what should change?"), with Shift selection.
 *
 * Why this is its own module (and not part of spellcheck.ts): it is pi-tui-only — no
 * ExtensionAPI, no dictionary, no clipboard provider — so a regression test can drive it with
 * real keystrokes. spellcheck.ts remains the extension entry and supplies the three things this
 * file deliberately refuses to import (see the seams at the top): the typo dictionary, pi's
 * keybinding labels, and the clipboard writer. Importing them here would drag
 * @earendil-works/pi-coding-agent (ESM-only, no "require" export condition) into every test run.
 *
 * WHAT SELECTION IS BUILT FROM: the classification table (which raw byte string is which key, and
 * why pi's own keybinding table cannot be used for any of it) lives in lib/shift-moves.ts and is
 * shared with the main editor on purpose — the two hosts must classify the same bytes the same way
 * or selection silently differs between the editor and the dialog. The measured ground truth for
 * every byte string is asserted in tools/test-dialog-select.ts section 1.
 */

import { Container, CURSOR_MARKER, Input, Spacer, Text, getKeybindings, matchesKey, renderFakeCursor, sliceByColumn, visibleWidth, type Focusable } from "@earendil-works/pi-tui";
import { highlightLine, SELECTION_OFF, SELECTION_ON, styleColumnRange, truncateAnsi } from "./ansi-style";
import { isCopyKey, isCtrlC, isEditingKey, isSelectAllKey, matchShiftMove, plainMoveEdge, selectionEnabled } from "./shift-moves";
import type { DialogAnswer } from "./ask-loop";
export type { DialogAnswer };

// ── Seams: the host (spellcheck.ts) decides these, this file never imports them ────

/** Typo highlighting, supplied by whoever owns the dictionary. null = plain input. */
export interface SpellPaint {
	enabled(): boolean;
	badWords(text: string): Set<string>;
}
type ClipboardWriter = (text: string) => Promise<void>;

/**
 * Which copy of this module installed the seams (Math.random per module evaluation). Diagnostics only
 * — see the seam storage below for why two copies exist.
 */
const MODULE_ID = Math.random().toString(36).slice(2, 7);

interface SeamValues {
	paint: SpellPaint | null;
	label: string;
	writer: ClipboardWriter | null;
	notifier: ((msg: string) => void) | null;
}

/**
 * SEAM STORAGE LIVES ON globalThis, NOT IN MODULE-LOCALS — measured, not defensive posturing.
 * .pi/press scenario q pressed Ctrl+Shift+C in a real pi and the answer box answered "no clipboard
 * writer": pi loads each extension FILE with its own loader, so a shared lib module exists once PER
 * EXTENSION that imports it. spellcheck.ts's copy of this file installed the writer; ask-flow.ts's copy
 * — the one that actually builds the dialog — had none. Module-locals cannot cross that boundary, so
 * every seam value is stored where both copies see it. __humbel_pi_select and __humbel_pi_spellcheck
 * are globals for exactly this reason; this is the same rule applied to the seams that were still local.
 */
const seamValues = (): SeamValues =>
	((globalThis as any).__humbel_pi_dialog_seam_values ??= { paint: null, label: "enter", writer: null, notifier: null });

export function setDialogSpellPaint(p: SpellPaint | null): void {
	seamValues().paint = p;
	seams().paint = p !== null;
}
const paintSeam = (): SpellPaint | null => seamValues().paint;

/** Submit-key label for the hint line, from pi's keybinding table ("enter" if unset). */
export function setSubmitKeyLabel(label: string): void {
	if (label) seamValues().label = label;
	seams().label = true;
}
const submitLabel = (): string => seamValues().label;

/**
 * Clipboard seam. Production writes through the host's writer (spellcheck.ts wires pi's
 * copyToClipboard); it is settable because (a) a regression test must be able to prove the COPY
 * ROUTING (which key copies, that the keystroke is consumed and not inserted as text) without
 * overwriting the developer's real clipboard, and (b) a host could route copies through its own
 * mechanism (OSC 52 over SSH) without this file knowing which one. Only the writer is swappable —
 * the selection semantics are not. null = the host did not provide one (the copy then reports itself
 * instead of silently failing).
 */
export function setClipboardWriter(fn: ClipboardWriter | null): void {
	seamValues().writer = fn;
	seams().writer = fn !== null;
}
const clipboardWriter = (): ClipboardWriter | null => seamValues().writer;

/** Host notification surface for copy feedback (guards.ts #14 pattern: re-bound on session_start). */
export function setDialogNotifier(fn: ((msg: string) => void) | undefined): void {
	seamValues().notifier = fn ?? null;
	seams().notifier = fn !== undefined;
}
const notify = (msg: string): void => { try { seamValues().notifier?.(msg); } catch { /* stale ctx after a reload — ignore */ } };

/**
 * Diagnostic canary (same pattern as __humbel_pi_select / __humbel_pi_plan): reports whether the
 * host actually installed the seams before a dialog opened. The press test reads it through
 * /probe-state, because "no copy feedback appeared" otherwise cannot tell an uninstalled seam from
 * a notification the running dialog swallowed.
 */
export interface DialogSeams { paint: boolean; label: boolean; writer: boolean; notifier: boolean }
const seams = (): DialogSeams =>
	((globalThis as any).__humbel_pi_dialog_seams ??= { paint: false, label: false, writer: false, notifier: false });

// ── Spellchecked single-line input (for dialogs) ─────────────────────────

/** pi-tui Input that highlights unknown words in place while typing. */
export class SpellInput extends Input {
	private cacheText = "\u0000";
	private bad: Set<string> = new Set();

	render(width: number): string[] {
		const lines = super.render(width);
		const p = paintSeam(); // the dictionary belongs to the host (spellcheck.ts), not to this file
		if (!p || !p.enabled()) return lines;
		const text = this.getValue();
		if (text !== this.cacheText) {
			this.cacheText = text;
			this.bad = p.badWords(text);
		}
		if (this.bad.size === 0) return lines;
		for (let i = 0; i < lines.length; i++) {
			lines[i] = highlightLine(lines[i]!, this.bad);
		}
		return lines;
	}
}

// ── Shift selection in dialog inputs (backlog #9) ───────────────────────────
//
// backlog #9: Shift+arrow selection works in the MAIN editor (select-editor.ts) but the free-text
// dialogs (ask_user "Other", the finish_plan "what should change?" box) used pi-tui's stock Input,
// where those keys are dead — Shift+arrows are silently swallowed, kitty Shift+arrows come in as
// printable characters and get INSERTED as text. So the dialog box got the exact complaint #9
// names: you cannot select the text you just typed to fix or quote it. Same state machine as
// SelectingEditor, reduced to Input's single-line model (anchor/lead caret, collapsed == no
// selection), built on the shared classification in ./shift-moves so the two hosts stay
// byte-for-byte identical.

/**
 * The parts of Input this feature needs and pi-tui declares private (they are ordinary
 * properties at runtime — TS `private` is compile-time only). Reading them is the whole point:
 * without the caret there is no selection, and Input exposes no caret API. One typed cast
 * instead of scattered `any`: if a future pi-tui ever makes them truly private (#fields), this
 * returns undefined and the selection logic bails out instead of mis-editing the user's answer.
 */
type InputInternals = {
	value: string;
	cursor: number;
	prompt: string;
	renderedStartColumn: number;
	pushUndo?: () => void;
};
const inputInternals = (input: Input): InputInternals | null => {
	const it = input as unknown as InputInternals;
	return typeof it?.cursor === "number" && typeof it.value === "string" ? it : null;
};

/** Re-exported for hosts/tests: the pair the paint below uses, defined once in ./ansi-style. */
export { SELECTION_OFF, SELECTION_ON };

/** Instance numbering for the press-test diagnostics (see the key log in SelectingInput.handleInput). */
let nextInputId = 1;

/** Grapheme segmentation for caret placement (same granularity pi-tui's own Input uses). */
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export class SelectingInput extends SpellInput {
	/** Instance number: several inputs can be alive, and the key log has to say which one saw the key. */
	readonly dbgId = nextInputId++;
	/** Selection endpoints as value-string offsets; null = no selection (reference model). */
	private selStart: number | null = null;
	private selEnd: number | null = null;
	/** Mirror of Input's bracketed-paste state: while pasting, NOTHING is selection logic. */
	private inPaste = false;
	/** Bytes buffered for a bracketed paste that spans several handleInput calls. */
	private pasteBuf = "";
	/** Per-row metadata from the last multiline render, for the selection painter. */
	private multiMeta: Array<{ lineIdx: number; startChar: number; visWidth: number; prefixW: number }> = [];
	/** "copied 7 chars" — set by a copy key, cleared by the NEXT key (see copySelection). */
	private copyNote: string | null = null;

	/** Same switch as the main editor (/select on|off) — one feature, one flag, both hosts. */
	private active(): boolean { return selectionEnabled(); }

	private clearSelection(): void { this.selStart = null; this.selEnd = null; }

	/**
	 * Normalized [start, end) offsets, or null when there is no selection. Bounds-proof on purpose:
	 * paste, undo, or a programmatic setValue can move the text out from under an endpoint, and a
	 * stale endpoint would cut the wrong characters out of the user's answer.
	 */
	private normRange(): { s: number; e: number } | null {
		const a = this.selStart, b = this.selEnd;
		if (a === null || b === null) return null;
		const len = this.getValue().length;
		if (a < 0 || b < 0 || a > len || b > len) { this.clearSelection(); return null; }
		if (a === b) return null;
		return a < b ? { s: a, e: b } : { s: b, e: a };
	}

	hasSelection(): boolean { return this.active() && this.normRange() !== null; }

	selectedText(): string | null {
		const r = this.normRange();
		return r ? this.getValue().slice(r.s, r.e) : null;
	}

	/** Selected character count for the border indicator (0 = nothing selected). */
	selectionSize(): number { return this.active() ? [...(this.selectedText() ?? "")].length : 0; }

	/** Ctrl+A (and the raw \x01 byte): select the whole value, caret untouched. */
	private selectAll(): void {
		const len = this.getValue().length;
		if (len === 0) return;
		this.selStart = 0;
		this.selEnd = len;
	}

	/** Delete the selection in place; caret collapses to its start. Undo snapshot FIRST. */
	private deleteSelection(): boolean {
		const r = this.normRange();
		const it = inputInternals(this);
		if (!r || !it) return false;
		it.pushUndo?.(); // two-step undo after replace-on-type (VS Code semantics)
		const v = this.getValue();
		this.setValue(v.slice(0, r.s) + v.slice(r.e));
		it.cursor = r.s; // setValue only CLAMPS the caret, it does not position it
		this.clearSelection();
		return true;
	}

	private async copySelected(text: string): Promise<void> {
		const writer = clipboardWriter();
		if (!writer) {
			// No host writer: say so instead of claiming the text is in the clipboard.
			this.copyNote = "no clipboard writer";
			notify("Copy unavailable — no clipboard writer installed");
			return;
		}
		try {
			await writer(text);
		} catch (err) {
			// The inline note was written optimistically (see copySelection); a failure replaces it as
			// soon as the write rejects, and also gets a toast, which is the one channel that CAN ask
			// for a repaint on its own.
			this.copyNote = "copy failed";
			notify(`Copy failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/**
	 * Public because the dialog host owns Ctrl+C: here Ctrl+C means "cancel the whole question",
	 * so the host has to ask whether it is a copy first. Without a selection it stays the cancel key
	 * (unchanged #3 semantics).
	 *
	 * The feedback is written into the component (copyNote -> the dialog's bottom border) rather than
	 * only through ctx.ui.notify: a component cannot ask pi for a repaint, but the keypress that got
	 * here already repaints, so the note lands in the same frame — inside the box the user is looking
	 * at. The toast measured invisible inside the running dialog in .pi/press scenario q. The note is
	 * written before the clipboard write settles (async writer, no repaint hook); a rejection corrects
	 * it and says so out loud.
	 */
	copySelection(): boolean {
		const text = this.selectedText();
		if (text === null) {
			this.dbgCopy(null, false);
			return false;
		}
		const n = [...text].length;
		const writer = clipboardWriter();
		this.copyNote = writer ? `copied ${n} char${n === 1 ? "" : "s"}` : "no clipboard writer";
		this.dbgCopy(n, !!writer);
		void this.copySelected(text);
		return true;
	}

	/**
	 * What a copy attempt actually saw (length grabbed, whether a clipboard writer is installed). The press
	 * test reads it through /probe-state: "the copy key did nothing" has three very different causes — the
	 * key never arrived, the selection was gone, or the note never got written — and the screen alone
	 * cannot tell them apart.
	 */
	private dbgCopy(chars: number | null, writer: boolean): void {
		try {
			const c = ((globalThis as any).__humbel_pi_dialog_copy ??= []) as Record<string, unknown>[];
			c.push({ id: this.dbgId, mid: MODULE_ID, chars, writer, note: this.copyNote });
			if (c.length > 12) c.shift();
		} catch { /* diagnostics never break the copy */ }
	}

	/** Copy feedback for the dialog to render; null when there is none. */
	copyStatus(): string | null { return this.copyNote; }

	/**
	 * The note is cleared by the DIALOG (its single dispatch point), not at the top of handleInput: pi
	 * delivers a key to the focused child as well as to the container that forwarded it, so an input that
	 * wipes its own feedback on entry erases the notice the second delivery brings. Measured in .pi/press
	 * scenario q, where Ctrl+C (consumed by the dialog) reported the copy and Shift+Insert (consumed by
	 * this input, then re-delivered) reported nothing.
	 */
	clearCopyStatus(): void { this.copyNote = null; }

	// ── Multi-line answer box (backlog #26) ──────────────────────────────
	//
	// WHY A MULTI-LINE MODE ON TOP OF Input, rather than pi-tui's Editor: the dialog box is a
	// single Component fed real bytes in unit tests, and Input already owns caret math, undo, kill
	// ring and horizontal scroll. What Input does NOT have is a way to put a line break into its
	// value or to move UP/DOWN between lines — shift+enter/ctrl+j are unbound, so they were either
	// swallowed or (with kitty) inserted as text, and the whole answer stayed one long line. This
	// keeps the flat `value` (newlines are ordinary characters) and adds exactly three things:
	// a newline key, line-aware Up/Down/Home/End, and a per-line render. Single-line values keep
	// going through Input's own render() byte-for-byte, so nothing about the old box changes.

	/** Is this key pi's `tui.input.newLine` (shift+enter / ctrl+j)? Mirrors Editor's own list of
	 *  wire forms so the dialog and the main editor agree about what a newline key is. */
	isNewlineKey(data: string): boolean {
		try { if (getKeybindings().matches(data, "tui.input.newLine")) return true; } catch { /* no keybindings table */ }
		return (data.charCodeAt(0) === 10 && data.length > 1)
			|| data === "\x1b\r"
			|| data === "\x1b[13;2~"
			|| data === "\x1b[13;2u"
			|| (data.length > 1 && data.includes("\x1b") && data.includes("\r"))
			|| (data === "\n" && data.length === 1);
	}

	/** Does the current value contain a line break (i.e. is the multi-line path live)? */
	hasNewlines(): boolean { return this.getValue().includes("\n"); }

	/** Flat caret offset → { line, col } in the value's own line model. */
	private lineColOf(offset: number): { line: number; col: number } {
		const v = this.getValue();
		let line = 0;
		let col = 0;
		for (let i = 0; i < offset && i < v.length; i++) {
			if (v[i] === "\n") { line++; col = 0; } else col++;
		}
		return { line, col };
	}

	/** { line, col } → flat caret offset, clamped into the value. */
	private offsetOf(line: number, col: number): number {
		const parts = this.getValue().split("\n");
		const l = Math.max(0, Math.min(line, parts.length - 1));
		let off = 0;
		for (let i = 0; i < l; i++) off += parts[i]!.length + 1;
		return off + Math.max(0, Math.min(col, parts[l]!.length));
	}

	/** Insert a line break at the caret (undo snapshot first, caret lands after it). */
	private insertNewline(): void {
		const it = inputInternals(this);
		if (!it) return;
		it.pushUndo?.();
		const at = it.cursor;
		const v = this.getValue();
		this.setValue(v.slice(0, at) + "\n" + v.slice(at));
		it.cursor = at + 1;
	}

	/** Insert pasted text at the caret, PRESERVING its line breaks (stock Input strips every \n). */
	private insertPasted(text: string): void {
		const it = inputInternals(this);
		if (!it) return;
		this.clearSelection();
		it.pushUndo?.();
		const clean = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, "    ");
		const at = it.cursor;
		const v = this.getValue();
		this.setValue(v.slice(0, at) + clean + v.slice(at));
		it.cursor = at + clean.length;
	}

	/** Move the caret one line up/down, keeping the column when the target line is long enough. */
	private moveVertical(delta: number): void {
		const it = inputInternals(this);
		if (!it) return;
		const { line, col } = this.lineColOf(it.cursor);
		const parts = this.getValue().split("\n");
		const target = Math.max(0, Math.min(parts.length - 1, line + delta));
		it.cursor = this.offsetOf(target, col);
	}

	/** Move the caret to the start/end of the line it is on (not the whole value). */
	private moveLineEdge(edge: "start" | "end"): void {
		const it = inputInternals(this);
		if (!it) return;
		const { line } = this.lineColOf(it.cursor);
		it.cursor = edge === "start" ? this.offsetOf(line, 0) : this.offsetOf(line, Number.MAX_SAFE_INTEGER);
	}

	/** Char index at (or after) a visible column in a line — grapheme- and wide-char-safe. */
	private charAtColumn(text: string, col: number): number {
		let c = 0;
		for (const seg of segmenter.segment(text)) {
			if (c >= col) return seg.index;
			c += visibleWidth(seg.segment);
		}
		return text.length;
	}

	/**
	 * Render one row per logical line, mirroring Input's own horizontal-scroll + fake-cursor math
	 * per line. The caret line scrolls to keep the caret in view; other lines are shown from column
	 * 0 (an unfocused line has no caret to keep on screen).
	 */
	private renderMultiline(width: number): string[] {
		const it = inputInternals(this);
		const value = this.getValue();
		const parts = value.split("\n");
		const rows: string[] = [];
		this.multiMeta = [];
		const prompt = it?.prompt ?? "> ";
		const promptW = visibleWidth(prompt);
		const avail = Math.max(1, width - promptW);
		const { line: caretLine, col: caretCol } = this.lineColOf(it?.cursor ?? value.length);
		for (let i = 0; i < parts.length; i++) {
			const lineText = parts[i]!;
			const prefix = i === 0 ? prompt : " ".repeat(promptW);
			const isCaret = i === caretLine;
			const total = visibleWidth(lineText);
			let visibleText = "";
			let cursorDisplay = 0;
			let startCol = 0;
			if (!isCaret) {
				visibleText = total <= avail ? lineText : sliceByColumn(lineText, 0, avail, true);
			} else if (total < avail) {
				visibleText = lineText;
				cursorDisplay = caretCol;
			} else {
				const caretColW = visibleWidth(lineText.slice(0, caretCol));
				const scrollWidth = caretColW >= total ? avail - 1 : avail;
				if (scrollWidth > 0) {
					const half = Math.floor(scrollWidth / 2);
					if (caretColW < half) startCol = 0;
					else if (caretColW > total - half) startCol = Math.max(0, total - scrollWidth);
					else startCol = Math.max(0, caretColW - half);
					visibleText = sliceByColumn(lineText, startCol, scrollWidth, true);
					const beforeCursor = sliceByColumn(lineText, startCol, Math.max(0, caretColW - startCol), true);
					cursorDisplay = beforeCursor.length;
				}
			}
			this.multiMeta.push({ lineIdx: i, startChar: this.charAtColumn(lineText, startCol), visWidth: visibleWidth(visibleText), prefixW: promptW });
			if (isCaret) {
				const seg = [...segmenter.segment(visibleText.slice(cursorDisplay))];
				const atCursor = seg[0]?.segment ?? " ";
				const before = visibleText.slice(0, cursorDisplay);
				const after = visibleText.slice(cursorDisplay + atCursor.length);
				const marker = this.focused ? CURSOR_MARKER : "";
				const withCursor = before + marker + renderFakeCursor(atCursor) + after;
				rows.push(prefix + withCursor + " ".repeat(Math.max(0, avail - visibleWidth(withCursor))));
			} else {
				rows.push(prefix + visibleText + " ".repeat(Math.max(0, avail - visibleWidth(visibleText))));
			}
		}
		const p = paintSeam();
		if (p && p.enabled()) {
			const bad = p.badWords(value);
			if (bad.size > 0) for (let i = 0; i < rows.length; i++) rows[i] = highlightLine(rows[i]!, bad);
		}
		return rows;
	}

	/** Map a value-offset selection onto the rendered multiline rows (scroll-aware). */
	private paintSelectionMultiline(rows: string[], rng: { s: number; e: number }): void {
		const lineTexts = this.getValue().split("\n");
		const sPos = this.lineColOf(rng.s);
		const ePos = this.lineColOf(rng.e);
		for (let r = 0; r < rows.length && r < this.multiMeta.length; r++) {
			const meta = this.multiMeta[r]!;
			if (meta.lineIdx < sPos.line || meta.lineIdx > ePos.line) continue;
			const lineText = lineTexts[meta.lineIdx] ?? "";
			const cs = meta.lineIdx === sPos.line ? sPos.col : 0;
			const ce = meta.lineIdx === ePos.line ? ePos.col : lineText.length;
			if (ce <= cs) continue;
			const rawStart = cs <= meta.startChar ? 0 : visibleWidth(lineText.slice(meta.startChar, cs));
			const rawEnd = ce <= meta.startChar ? 0 : visibleWidth(lineText.slice(meta.startChar, ce));
			const colStart = Math.max(0, Math.min(rawStart, meta.visWidth));
			const colEnd = Math.max(0, Math.min(rawEnd, meta.visWidth));
			if (colEnd <= colStart) continue;
			rows[r] = styleColumnRange(rows[r]!, meta.prefixW + colStart, meta.prefixW + colEnd, SELECTION_ON, SELECTION_OFF);
		}
	}

	override setValue(value: string): void {
		super.setValue(value);
		this.clearSelection(); // programmatic replace — the endpoints may now point anywhere
	}

	override handleInput(data: string): void {
		// Diagnostic key log (canary pattern, see __humbel_pi_dialog_seams): every claim this module
		// makes about a wire format is only falsifiable if you can see what the host ACTUALLY delivered
		// to handleInput, and what the selection endpoints were when it arrived. Bounded (240 entries —
		// measured, not generous: press scenario q parks the caret before each copy key with a short burst
		// of plain Rights, and at the old 12-entry bound that burst flushed out of the ring the very keys
		// the scenario then asserts were delivered) and in memory only — the press test reads it through
		// /probe-state.
		try {
			const log = ((globalThis as any).__humbel_pi_dialog_keys ??= []) as Record<string, unknown>[];
			log.push({
				id: this.dbgId,
				k: data.slice(0, 24),
				s: this.selStart,
				e: this.selEnd,
				on: selectionEnabled() ? 1 : 0,
				// What the classification said IN SITU: matchesKey-based helpers have been measured to
				// answer differently inside a running pi than in a standalone probe, and "the copy key did
				// nothing" is otherwise impossible to localize.
				hs: this.hasSelection() ? 1 : 0,
				cp: isCopyKey(data) ? 1 : 0,
			});
			if (log.length > 240) log.shift();
		} catch { /* diagnostics never break the input */ }
		// ── Bracketed paste, handled here instead of by Input.handlePaste. Stock Input runs the pasted
		//    block through `cleanText = pastedText.replace(/\r\n/g,"").replace(/\r/g,"").replace(/\n/g,"")` —
		//    it DELETES every line break, which is one half of the #26 report (a multi-line answer, or a
		//    draft restored through this same path after Esc, collapsed into one line). Newlines are kept.
		if (this.inPaste) {
			this.pasteBuf += data;
			const end = this.pasteBuf.indexOf("\x1b[201~");
			if (end !== -1) {
				const content = this.pasteBuf.slice(0, end);
				const rest = this.pasteBuf.slice(end + 6);
				this.pasteBuf = "";
				this.inPaste = false;
				this.insertPasted(content);
				if (rest) this.handleInput(rest);
			}
			return;
		}
		const pasteAt = data.indexOf("\x1b[200~");
		if (pasteAt !== -1) {
			// Paste is not selection territory in EITHER direction: a multi-chunk paste must not be
			// read as "typing replaces the selection" (that would delete user text one chunk at a
			// time), and the endpoints would now point at text that no longer exists where they think
			// it does. So the selection is dropped and the paste lands at the caret like any paste.
			// Dropping is the recoverable direction: an extra insertion is fixable, deleting the wrong
			// range silently is not.
			this.clearSelection();
			this.inPaste = true;
			this.pasteBuf = data.slice(pasteAt + 6);
			const end = this.pasteBuf.indexOf("\x1b[201~");
			if (end !== -1) {
				const content = this.pasteBuf.slice(0, end);
				const rest = this.pasteBuf.slice(end + 6);
				this.pasteBuf = "";
				this.inPaste = false;
				this.insertPasted(content);
				if (rest) this.handleInput(rest);
			}
			return;
		}

		// ── Newline keys (pi's tui.input.newLine: shift+enter / ctrl+j). They INSERT a line break;
		//    Enter itself is the dialog's submit key and never reaches this method.
		if (this.isNewlineKey(data)) {
			if (this.active() && this.hasSelection()) this.deleteSelection();
			this.insertNewline();
			return;
		}

		// ── Line-aware movement, only meaningful once the value has line breaks. pi's single-line
		//    Input has no Up/Down binding, and its Home/End jump to the ends of the WHOLE value.
		if (this.hasNewlines()) {
			const it0 = inputInternals(this);
			const shiftSeq = matchShiftMove(data);
			if (shiftSeq !== null && it0) {
				if (this.active() && this.selStart === null) this.selStart = it0.cursor;
				if (matchesKey(data, "shift+up")) this.moveVertical(-1);
				else if (matchesKey(data, "shift+down")) this.moveVertical(1);
				else if (matchesKey(data, "shift+home")) this.moveLineEdge("start");
				else if (matchesKey(data, "shift+end")) this.moveLineEdge("end");
				else super.handleInput(shiftSeq); // left/right canonical still works unchanged
				if (this.active() && this.selStart !== null) this.selEnd = it0.cursor;
				return;
			}
			if (matchesKey(data, "up") || matchesKey(data, "down")) {
				const dir = matchesKey(data, "up") ? -1 : 1;
				if (this.active() && this.hasSelection()) {
					const rng = this.normRange()!;
					this.clearSelection();
					if (it0) it0.cursor = dir < 0 ? rng.s : rng.e;
					return;
				}
				this.moveVertical(dir);
				return;
			}
			if (matchesKey(data, "home") || matchesKey(data, "end")) {
				const edge = matchesKey(data, "home") ? "start" : "end";
				if (this.active() && this.hasSelection()) {
					const rng = this.normRange()!;
					this.clearSelection();
					if (it0) it0.cursor = edge === "start" ? rng.s : rng.e;
					return;
				}
				this.moveLineEdge(edge);
				return;
			}
		}

		if (!this.active()) {
			super.handleInput(data);
			return;
		}

		// Copy keys: shift+insert, ctrl+shift+c, kitty Shift+Insert. Only with a live selection.
		if (this.hasSelection() && isCopyKey(data)) {
			this.copySelection();
			return;
		}

		// Ctrl+A — select all. Stock Input binds ctrl+a to cursorLineStart; selecting mode
		// repurposes it (same policy as the main editor; /select off restores stock behavior).
		if (isSelectAllKey(data)) {
			this.selectAll();
			return;
		}

		// Typing / Backspace / Delete REPLACE the selection, then the key acts at the caret.
		if (this.hasSelection() && isEditingKey(data)) {
			this.deleteSelection();
			if (matchesKey(data, "backspace") || matchesKey(data, "delete")) return;
			super.handleInput(data);
			return;
		}

		// Shift-movement: anchor the selection at the caret, then let pi move the caret. The raw
		// wire sequence is replaced by a CANONICAL plain sequence — that is what fixes both the
		// swallowed ESC[1;2D and the kitty CSI-u inserting a literal "←" into the text.
		const plain = matchShiftMove(data);
		if (plain !== null) {
			const it = inputInternals(this);
			if (!it) return; // pi-tui without a readable caret: do nothing rather than guess
			if (this.selStart === null) this.selStart = it.cursor;
			const before = this.getValue();
			super.handleInput(plain);
			// If that key EDITED instead of moving, the endpoints are meaningless — drop the
			// selection rather than risk a bad edit later.
			if (this.getValue() !== before) this.clearSelection();
			else this.selEnd = it.cursor;
			return;
		}

		// A plain movement key COLLAPSES the selection to the edge in the pressed direction and
		// consumes the key (reference-impl policy). Every other key drops the selection and acts
		// exactly as it did before this feature (Enter submit, Esc back, Ctrl+W clear, word jumps…).
		if (this.hasSelection()) {
			const rng = this.normRange()!;
			const edge = plainMoveEdge(data, { multiline: this.hasNewlines() }); // Input has no line movement unless the value has lines
			this.clearSelection();
			if (edge) {
				const it = inputInternals(this);
				if (it) it.cursor = edge === "start" ? rng.s : rng.e;
				return;
			}
		}

		super.handleInput(data);
	}

	override render(width: number): string[] {
		// Single-line values keep Input's own renderer byte-for-byte (the pre-#26 box is unchanged).
		// Once the value holds a line break, render one row per line and paint the selection per row.
		if (this.getValue().includes("\n")) {
			const rows = this.renderMultiline(width);
			const rng = this.active() ? this.normRange() : null;
			if (rng) this.paintSelectionMultiline(rows, rng);
			return rows;
		}
		const lines = super.render(width); // Input layout + spellcheck highlight
		const rng = this.active() ? this.normRange() : null;
		if (!rng || lines.length === 0) return lines;
		const painted = this.paintSelection(lines[0]!, rng);
		if (painted !== null) lines[0] = painted;
		return lines;
	}

	/**
	 * Map the selection onto the line Input already rendered. Input lays out
	 *   prompt + beforeCaret + CURSOR_MARKER + reverseVideo(caretChar) + afterCaret + padding
	 * and stores the horizontal scroll window's start column in `renderedStartColumn`, so the
	 * selection's columns are DERIVED from the value (searching for the selected text would be
	 * ambiguous — the same word can appear twice in one answer).
	 * Column arithmetic is grapheme-safe via visibleWidth on the value prefixes, which is how Input
	 * computes its own caret column. Returns null (skip the paint) if the numbers do not add up:
	 * a wrong range would style the wrong characters of the user's text, which is worse than none.
	 */
	private paintSelection(line: string, rng: { s: number; e: number }): string | null {
		const it = inputInternals(this);
		if (!it) return null;
		const value = this.getValue();
		if (rng.e > value.length || rng.s >= rng.e) return null;
		const base = visibleWidth(it.prompt);
		const startCol = Number.isFinite(it.renderedStartColumn) ? Math.max(0, it.renderedStartColumn) : 0;
		const selStartCol = visibleWidth(value.slice(0, rng.s));
		const selEndCol = visibleWidth(value.slice(0, rng.e));
		const c1 = base + Math.max(0, selStartCol - startCol);
		const c2 = base + Math.max(0, selEndCol - startCol);
		if (c2 <= c1 || c1 < base) return null;
		// styleColumnRange is ANSI-safe: zero-width sequences inside the range (the hardware cursor
		// marker, the caret's own reverse video, spellcheck colors) are preserved and the selection
		// style is re-asserted after them — so a selection that spans the caret is still painted.
		return styleColumnRange(line, c1, c2, SELECTION_ON, SELECTION_OFF);
	}
}

/**
 * Single-line input dialog with live typo highlighting — a lookalike of pi's built-in
 * extension input (what ctx.ui.input shows) for use via ctx.ui.custom.
 *
 * Keys (HumbelPi #3 / the ask_user "Other" door):
 *   Enter   submit what is typed
 *   Shift+Enter / Ctrl+J  insert a line break (multi-line answer, #26) — Enter alone still submits
 *   Esc     go BACK to whatever preceded this dialog (the option list), carrying the text
 *           so the draft is not lost — this is what used to be a one-way cancel
 *   Ctrl+C  cancel the whole question
 *
 * Keys added by #9 (shift selection in input boxes), active while /select is ON — the same
 * affordances the main editor has, so the box you type plan feedback into is not the one place
 * they do not work:
 *   Shift+arrows  select (Ctrl+Shift+Left/Right by words)   Ctrl+A  select all
 *   Shift+Insert / Ctrl+Shift+C / Ctrl+C  copy the selection (Ctrl+C still cancels when nothing
 *                 is selected — the #3 cancel semantics are unchanged)
 *   typing / Backspace / Delete replace the selection; a plain arrow collapses it to that edge
 *
 * Renders plain when spellcheck is toggled off.
 *
 * Deliberately does NOT use pi's DynamicBorder/keyHint — those read pi's internal theme
 * singleton; everything here is styled with the theme passed in by ctx.ui.custom.
 */
class SpellcheckInputDialog extends Container implements Focusable {
	private readonly input: SelectingInput;
	private _focused = false;

	get focused() { return this._focused; }
	set focused(value: boolean) { this._focused = value; this.input.focused = value; }

	constructor(
		private readonly theme: { fg(color: string, text: string): string },
		title: string,
		placeholder: string,
		private readonly done: (answer: DialogAnswer) => void,
		options?: { draft?: string; backLabel?: string },
	) {
		super();
		// #9: SelectingInput IS a SpellInput (typo highlighting untouched) — it only adds the
		// selection state machine, and it self-disables when /select is off, so a stock box is one
		// flag away.
		this.input = new SelectingInput({ placeholder });
		// A trip back to the option list and back here again must not lose what was typed.
		// pi-tui's Input.setValue() clamps the caret to the START of the value, which would make
		// the next character land before the restored draft ("SQLite" + typed " for the store"
		// came back as "for the storeSQLite"). Feeding the draft through the input's own bracketed-
		// paste path inserts it at the caret and leaves the caret after it, exactly like pasting.
		if (options?.draft) this.input.handleInput(`\x1b[200~${options.draft}\x1b[201~`);
		this.addChild(new Spacer(1));
		this.addChild(new Text(this.theme.fg("accent", title), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.input);
		this.addChild(new Spacer(1));
		const backLabel = options?.backLabel ?? "back to options";
		const selHint = selectionEnabled()
			? `  ${this.theme.fg("dim", "shift+arrows")} ${this.theme.fg("muted", "select")}  ${this.theme.fg("dim", "ctrl+a")} ${this.theme.fg("muted", "all")}  ${this.theme.fg("dim", "ctrl+c")} ${this.theme.fg("muted", "copy")}`
			: "";
		this.addChild(new Text(`${this.theme.fg("dim", submitLabel())} ${this.theme.fg("muted", "submit")}  ${this.theme.fg("dim", "shift+enter")} ${this.theme.fg("muted", "newline")}  ${this.theme.fg("dim", "esc")} ${this.theme.fg("muted", backLabel)}  ${this.theme.fg("dim", "ctrl+c")} ${this.theme.fg("muted", "cancel")}${selHint}`, 1, 0));
		this.addChild(new Spacer(1));
	}

	handleInput(data: string): void {
		this.input.clearCopyStatus(); // one clear per key, at the dialog's single dispatch point
		// #26: shift+enter / ctrl+j belong to the input (insert a line break), never to the submit path.
		if (this.input.isNewlineKey(data)) { this.input.handleInput(data); return; }
		if (matchesKey(data, "enter") || data === "\r") { this.done({ text: this.input.getValue(), back: false }); return; }
		// Esc = back to the option list, draft included (a selection goes with the draft: the text
		// is restored whole, and #3's "never lose what was typed" rule outranks clearing a range).
		if (matchesKey(data, "escape")) { this.done({ text: this.input.getValue(), back: true }); return; }
		// Ctrl+C: COPY when something is selected (#9), otherwise cancel the whole question (#3).
		// The order is deliberate — Ctrl+C is the dialog's only cancel key, so it may only be spent
		// on a copy when there is something to copy.
		if (matchesKey(data, "ctrl+c") || isCtrlC(data)) {
			if (this.input.copySelection()) return;
			this.done({ back: false }); // discards the draft
			return;
		}
		this.input.handleInput(data);
	}

	override render(width: number): string[] {
		const border = this.theme.fg("border", "─".repeat(Math.max(4, width)));
		const lines = super.render(width);
		// Selection indicator, on the BOTTOM border (same glyph/shape as the main editor's "⬒ N"): a
		// gray background on short or similar-looking text is easy to miss, and "how much did I grab?"
		// is the question the copy then answers. It goes on the border rather than on the last child
		// because the last child is a Spacer — appending there leaves the label invisible.
		const n = this.input.selectionSize();
		const note = this.input.copyStatus();
		let bottom = border;
		const extras = `${n > 0 ? ` \u2B12 ${n} ` : ""}${note ? ` ${note} ` : ""}`;
		if (extras) {
			bottom = truncateAnsi(border, Math.max(4, width - extras.length)) + extras;
		}
		return [border, ...lines, bottom];
	}

	dispose(): void {}
}

/** Factory for ctx.ui.custom — see SpellcheckInputDialog. */
export function createSpellcheckInputDialog(
	theme: { fg(color: string, text: string): string },
	title: string,
	placeholder: string,
	done: (answer: DialogAnswer) => void,
	options?: { draft?: string; backLabel?: string },
): SpellcheckInputDialog {
	return new SpellcheckInputDialog(theme, title, placeholder, done, options);
}

