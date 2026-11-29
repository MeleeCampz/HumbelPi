/**
 * ask-loop — the pure "pick an option, or type your own — and get back to the options" loop.
 *
 * Why this exists: both ask_user and the finish_plan approval dialog used to show the option
 * list ONCE, then drop the user into a free-text box that only knew Enter (submit) and Esc
 * (cancel). Picking "Other" was a one-way door — changing your mind meant cancelling out and
 * hoping the agent re-asked (HumbelPi #3 is the plan-approval case).
 *
 * Flow now:  select → (option | Other → answer box), and the answer box can send you BACK to
 * the same option list with what you typed so far kept as a draft. Trips are unlimited apart
 * from a safety valve, and every trip re-shows the identical list.
 *
 *   option list : Enter pick · Esc/Ctrl+C dismiss    (pi's built-in select, unchanged)
 *   answer box  : Enter submit · Esc back to the options (draft kept) · Ctrl+C cancel everything
 *   no-key modes: type "!back" / "!cancel" instead
 *
 * #47 added a third kind of row: an INTERLUDE (`opts.interludes`) that runs something and returns
 * to the same list — "read the current plan while this question is up". An interlude is never an
 * answer, and a label that collides with one of the presets is treated as the preset.
 *
 * Plain helper module: no runtime imports (types only) and registers/creates nothing, so
 * tools/*.ts regression tests can exercise the loop without dragging in the extension graph
 * (same rule as plan-file.ts). The pi-UI side lives in ask-flow.ts.
 */

/** What the free-text stage returns. */
export interface DialogAnswer {
	/** What the user typed. Present even on a back trip, so the draft survives. */
	text?: string;
	/** true = go back to the option list, keeping `text` as the draft. */
	back: boolean;
}

export type AskOutcome =
	| { kind: "option"; text: string }
	| { kind: "custom"; text: string }
	/** Cancelled — either at the list or from inside the answer box. */
	| { kind: "dismissed"; stage: "options" | "answer" };

/** The two UI calls the loop needs. Fake-able in tests, wired to ctx.ui by ask-flow.ts. */
export interface AskHost {
	select(question: string, options: string[]): Promise<string | undefined>;
	answer(o: { title: string; placeholder: string; draft?: string; backLabel?: string }): Promise<DialogAnswer>;
}

export interface AskOptions {
	/** Question/header shown above the option list. */
	question: string;
	/** The presets, always re-shown in the same order. */
	options: string[];
	/** The entry that opens the free-text stage. */
	otherLabel: string;
	answerTitle: string;
	answerPlaceholder: string;
	/** Hint text for the back key, e.g. "back to Approve / Keep planning". */
	backLabel?: string;
}

/** Non-TUI modes (rpc/print) have no key channel, so they type these. */
export const BACK_LITERAL = "!back";
export const CANCEL_LITERAL = "!cancel";

/**
 * #47: a row that RUNS something and comes back to the same list — "read the plan while this
 * question is up", in practice. It is not an answer: choosing it never resolves the dialog, it
 * only gives the user the information they need to answer it, and the loop re-asks afterwards.
 *
 * `run` is the caller's business (open an overlay, print something); the loop only knows that it
 * happens and that the question is still open. `available` is re-checked on EVERY trip, because
 * the thing it shows can appear or vanish while the dialog sits there (a plan can be started or
 * finished by another turn).
 */
export interface AskInterlude {
	/** Row label. Appended after the presets, before the escape hatch — "Other" stays last. */
	label: string;
	available?(): boolean;
	run(): Promise<void>;
}

/** Interpret a plain input line from a mode that has no Esc/Ctrl+C. */
export function parseLiteralAnswer(value: string | undefined): DialogAnswer {
	if (value === undefined) return { back: false }; // dismissed outright = cancel, not back
	const trimmed = value.trim();
	if (trimmed === BACK_LITERAL) return { text: value, back: true };
	if (trimmed === CANCEL_LITERAL) return { back: false };
	return { text: value, back: false };
}

/**
 * Safety valve: a host whose dialogs resolve instantly without real user input (a stubbed or
 * headless implementation) must not spin this loop forever. 25 trips is far past any human.
 */
export const MAX_BACK_TRIPS = 25;

export async function runAskLoop(host: AskHost, o: AskOptions, opts: { interludes?: AskInterlude[] } = {}): Promise<AskOutcome> {
	let draft: string | undefined;
	for (let trip = 0; trip < MAX_BACK_TRIPS; trip++) {
		// The list is rebuilt identically on every trip. `otherLabel` is appended when the caller
		// did not list it, and a caller that DOES list it keeps its own row position (#9 needs
		// "Keep planning" to stay the 2nd row while pause/exit rows come after it) — never shown
		// twice, whichever way it got there.
		const interludes = (opts.interludes ?? []).filter((i) => i.available?.() ?? true);
		const list: string[] = [];
		for (const x of [...o.options, ...interludes.map((i) => i.label), o.otherLabel]) if (!list.includes(x)) list.push(x);
		const choice = await host.select(o.question, list);
		if (choice === undefined) return { kind: "dismissed", stage: "options" };
		// Only a row the caller did NOT list as a preset can be an interlude: a label collision must
		// never turn one of the model's own options into a viewer, or the answer would be unreachable.
		const interlude = !o.options.includes(choice) ? interludes.find((i) => i.label === choice) : undefined;
		if (interlude) {
			// A viewer that fails must not eat the question: swallow and re-ask. (The alternative —
			// letting it throw — ends the tool call and loses the user's place in the dialog.)
			try {
				await interlude.run();
			} catch {
				/* the question is still the most important thing on screen */
			}
			continue;
		}
		if (choice !== o.otherLabel) return { kind: "option", text: choice };

		const answer = await host.answer({
			title: o.answerTitle,
			placeholder: o.answerPlaceholder,
			draft,
			backLabel: o.backLabel,
		});
		if (answer.back) {
			// Keep whatever they typed (including an intentional clear) for the next trip.
			if (answer.text !== undefined) draft = answer.text;
			continue;
		}
		const text = (answer.text ?? "").trim();
		if (!text) return { kind: "dismissed", stage: "answer" };
		return { kind: "custom", text };
	}
	return { kind: "dismissed", stage: "options" };
}
