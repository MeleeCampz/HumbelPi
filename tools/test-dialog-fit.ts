/**
 * Regression test for the approval-dialog fit (backlog #1): the dialog where you confirm/deny/watch a
 * plan used to embed a plan preview that could grow taller than the terminal — pi's selector scrolls
 * only its OPTION LIST, never the question, so the outcome rows (👀 included) were clipped off the
 * bottom with no key that scrolls back.
 *
 * The fix is `lib/dialog-fit.ts`: it builds the question so `chrome + wrapped question + reserve`
 * never exceeds the terminal. This drives the real helper at several terminal sizes and plan shapes and
 * counts wrapped rows exactly the way pi's `Text(text, 1, 0)` will.
 *
 * Run: npx -y tsx tools/test-dialog-fit.ts
 */
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { applyPlanOp, planProgress, newPlanDoc, type PlanDoc } from "../extensions/lib/plan-doc";
import {
	DIALOG_FRAME_ROWS,
	DIALOG_MAX_VISIBLE_OPTIONS,
	DIALOG_TEXT_INSET,
	PI_RESERVED_ROWS,
	consoleApprovalQuestion,
	dialogChromeRows,
	fileApprovalQuestion,
	fitPlainQuestion,
	titleBudget,
	wrappedRows,
} from "../extensions/lib/dialog-fit";

/** The chrome the approval dialogs are built against: frame + its five outcome rows. */
const APPROVAL_CHROME = dialogChromeRows(5);

let failures = 0;
let checks = 0;
function check(name: string, cond: unknown, detail?: string): void {
	checks++;
	console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail ? ` — ${detail}` : ""}`);
	if (!cond) failures++;
}

const SUMMARY =
	"This plan rewires the approval dialog so it can never outgrow the terminal, keeps every outcome row reachable, and leaves the whole plan to the scrollable review overlay that one keypress opens.";

function planWithSteps(n: number, long = false): PlanDoc {
	let d = newPlanDoc({ title: "A plan with a long name for the fit test", task: "make the dialog fit" });
	for (let i = 1; i <= n; i++) {
		d = applyPlanOp(d, {
			action: "add",
			text: long
				? `step ${i}: wire the reranker to the GPU split and hold the switch-back flag so the fallback path stays reachable end to end`
				: `step ${i}`,
		}).doc;
	}
	return d;
}

// The exact height pi spends on the dialog's wrapped question, measured the way its Text component does.
const actualRows = (text: string, columns: number): number =>
	wrapTextWithAnsi(text, Math.max(1, columns - DIALOG_TEXT_INSET)).length;

// ── 1. the fit holds across terminal sizes and plan shapes ──────────────────────
{
	const sizes = [
		{ rows: 16, columns: 40 },
		{ rows: 20, columns: 60 },
		{ rows: 24, columns: 80 },
		{ rows: 30, columns: 100 },
		{ rows: 40, columns: 120 },
		{ rows: 60, columns: 140 },
	];
	for (const { rows, columns } of sizes) {
		for (const n of [0, 1, 5, 40]) {
			const doc = planWithSteps(n, true);
			const q = consoleApprovalQuestion(doc, SUMMARY, { rows, columns });
			const h = wrappedRows(q, columns);
			const label = `${rows}x${columns} · ${n} long steps`;
			check(`${label}: question + chrome + reserve fits the terminal`, h + APPROVAL_CHROME + PI_RESERVED_ROWS <= rows, `question=${h} rows`);
			check(`${label}: wrappedRows matches pi's own wrapping`, h === actualRows(q, columns), `helper=${h} pi=${actualRows(q, columns)}`);
			check(`${label}: every line fits the width`, wrapTextWithAnsi(q, columns).every((l) => visibleWidth(l) <= columns));
			check(`${label}: the dialog still says what it is approving`, q.includes("Console plan ready"));
			// What survives degrades with the terminal: the 👀 pointer needs room for header + footer; the
			// summary comes next; the plan's own name (inside the preview) is the first thing to go.
			check(`${label}: the 👀 pointer survives`, q.includes("👀") === (rows >= 20), JSON.stringify(q.slice(0, 160)));
			check(`${label}: the summary survives`, q.includes(SUMMARY.slice(0, 24)) === (rows >= 24), q.slice(0, 200));
			check(`${label}: the plan is named`, q.includes("A plan with a long name") === (rows >= 30), q.slice(0, 240));
		}
	}
}

// ── 2. the preview is the part that gives way, and it is capped ─────────────────
{
	const big = planWithSteps(40, true);
	const wide = consoleApprovalQuestion(big, SUMMARY, { rows: 60, columns: 140, maxPreviewSteps: 14 });
	const stepsShown = (wide.match(/^ {2}#\d+ /gm) ?? []).length;
	check("a roomy terminal shows as many steps as the cap allows", stepsShown === 14, `showed ${stepsShown}`);
	check("and admits how many it hid", /… \d+ more step\(s\)/.test(wide), wide.slice(-200));

	const tiny = consoleApprovalQuestion(big, SUMMARY, { rows: 30, columns: 100 });
	check("a shorter terminal shows fewer steps than the roomy one", (tiny.match(/^ {2}#\d+ /gm) ?? []).length < stepsShown, JSON.stringify(tiny.slice(0, 200)));
	check("the shrunk question still names the plan", tiny.includes("A plan with a long name"), tiny.slice(0, 200));
}

// ── 3. the reviewed-count footer survives the shrink ────────────────────────────
{
	const doc = planWithSteps(3, true);
	const q = consoleApprovalQuestion(doc, SUMMARY, { rows: 40, columns: 120, reviewedCount: 2 });
	check("rows edited during review are named", q.includes("2 row(s) you changed while reviewing"), q.slice(-260));
	const q0 = consoleApprovalQuestion(doc, SUMMARY, { rows: 40, columns: 120 });
	check("with no review edits the phrase is absent", !q0.includes("you changed while reviewing"));
}

// ── 4. a summary longer than the whole dialog is clipped, not thrown away ───────
{
	const doc = planWithSteps(20, true);
	const long = `${SUMMARY} `.repeat(30);
	const q = consoleApprovalQuestion(doc, long, { rows: 24, columns: 80 });
	check("an oversized summary still fits", wrappedRows(q, 80) + APPROVAL_CHROME + PI_RESERVED_ROWS <= 24, `rows=${wrappedRows(q, 80)}`);
	check("the summary is marked where it was cut", /…|\.\.\./.test(q), q.slice(0, 300));
	check("the 👀 pointer is still there", q.includes("👀"));
}

// ── 5. the file-mode dialog gets the same guarantee ─────────────────────────────
{
	for (const { rows, columns } of [
		{ rows: 20, columns: 60 },
		{ rows: 24, columns: 80 },
		{ rows: 60, columns: 140 },
	]) {
		const q = fileApprovalQuestion("/tmp/plan with spaces/PLAN.md", SUMMARY, { rows, columns });
		check(`file ${rows}x${columns}: fits`, wrappedRows(q, columns) + APPROVAL_CHROME + PI_RESERVED_ROWS <= rows, `rows=${wrappedRows(q, columns)}`);
		check(`file ${rows}x${columns}: names the file`, q.includes("PLAN.md"));
		check(`file ${rows}x${columns}: the 👀 pointer survives`, q.includes("👀"));
	}
	const noHint = fileApprovalQuestion("/tmp/PLAN.md", SUMMARY, { rows: 40, columns: 120, reviewHint: false });
	check("a missing file does not advertise a review that is not there", !noHint.includes("👀"), noHint);
}

// ── 6. budget arithmetic is exposed and sane ────────────────────────────────────
{
	check("titleBudget subtracts exactly the chrome and the reserve", titleBudget(24, 5) === 24 - dialogChromeRows(5) - PI_RESERVED_ROWS, `${titleBudget(24, 5)}`);
	check("titleBudget never goes negative", titleBudget(1) === 0, `${titleBudget(1)}`);
	check("the approval chrome is frame + its five rows", APPROVAL_CHROME === DIALOG_FRAME_ROWS + 5, `${APPROVAL_CHROME}`);
	check("an empty plan still produces a usable dialog", consoleApprovalQuestion(newPlanDoc({ title: "Empty" }), SUMMARY, { rows: 24, columns: 80 }).includes("Console plan ready"));
}

// ── 7. the generic form (ask_user) clips a long question, not a short one ─
{
	const short = "Deploy to which environment?";
	check("a question that fits comes back untouched", fitPlainQuestion(short, { rows: 24, columns: 80, optionCount: 3 }) === short, JSON.stringify(fitPlainQuestion(short, { rows: 24, columns: 80, optionCount: 3 })));

	const longQuestion = `Which of these applies? ${SUMMARY} `.repeat(20);
	for (const optionCount of [2, 5, 12]) {
		const q = fitPlainQuestion(longQuestion, { rows: 24, columns: 80, optionCount });
		check(`ask_user ${optionCount} options: the clipped question + chrome fits`, wrappedRows(q, 80) + dialogChromeRows(optionCount) + PI_RESERVED_ROWS <= 24, `rows=${wrappedRows(q, 80)}`);
		check(`ask_user ${optionCount} options: the cut is marked`, /…/.test(q), q.slice(-40));
	}

	// The chrome grows with the option count up to pi's visible cap, then stops (pi adds one row of scroll info).
	check("chrome follows the option count", dialogChromeRows(2) === DIALOG_FRAME_ROWS + 2 && dialogChromeRows(5) === DIALOG_FRAME_ROWS + 5, `${dialogChromeRows(2)} ${dialogChromeRows(5)}`);
	check("chrome stops at pi's visible cap (+1 scroll row)", dialogChromeRows(DIALOG_MAX_VISIBLE_OPTIONS + 4) === DIALOG_FRAME_ROWS + DIALOG_MAX_VISIBLE_OPTIONS + 1, `${dialogChromeRows(DIALOG_MAX_VISIBLE_OPTIONS + 4)}`);
	check("more options means less room for the question", titleBudget(24, 12) < titleBudget(24, 2), `${titleBudget(24, 12)} < ${titleBudget(24, 2)}`);
}

console.log(failures === 0 ? `\nALL PASS (${checks} checks)` : `\n${failures} of ${checks} FAILED`);
process.exit(failures === 0 ? 0 : 1);
