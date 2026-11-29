/**
 * Regression test for extensions/lib/plan-archive.ts (#23): a retired console plan is written into
 * the project as plain markdown, so the session-state history cap (and the 30-day state prune)
 * cannot lose it.
 *
 * Run: npx tsx tools/test-plan-archive.ts        Exit 0 = all pass.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPlanOp, newPlanDoc, planDocToMarkdown } from "../extensions/lib/plan-doc.ts";
import { archivePlanToDisk, planArchiveDir, planArchiveName, planSlug } from "../extensions/lib/plan-archive.ts";

let failures = 0;
function check(name: string, cond: boolean, detail?: string): void {
	if (cond) console.log(`  PASS  ${name}`);
	else { failures++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`); }
}

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "humbel-plan-archive-"));
try {
	let doc = newPlanDoc({ title: "Fix the flaky sender", task: "old request" });
	doc = applyPlanOp(doc, { action: "add", text: "first" }).doc;
	doc = applyPlanOp(doc, { action: "status", id: 1, status: "done" }).doc;

	check("the slug is filesystem-safe", planSlug(doc) === "fix-the-flaky-sender", planSlug(doc));
	check("empty title/task still yields a slug", planSlug(newPlanDoc()) === "plan", planSlug(newPlanDoc()));
	const name = planArchiveName(doc, new Date(2026, 10, 29, 9, 5)); // local time → 2026-11-29-0905
	check("the name carries a sortable local timestamp", name === "2026-11-29-0905-fix-the-flaky-sender", name);

	const dir = planArchiveDir(cwd);
	check("the archive lives under <cwd>/.pi/plans", dir === path.join(cwd, ".pi", "plans"), dir);

	const file = archivePlanToDisk(cwd, doc);
	check("archiving returns the written path", !!file && fs.existsSync(file!), String(file));
	check("the directory is created on demand", fs.existsSync(dir));
	check("the file is the same markdown /plan export produces", !!file && fs.readFileSync(file!, "utf8") === planDocToMarkdown(doc));

	const second = archivePlanToDisk(cwd, doc);
	check("a same-minute second retirement gets its own file (never overwrites)", second !== file && fs.existsSync(second!), `${file} vs ${second}`);
	check("both are real files in the archive dir", fs.readdirSync(dir).filter((f) => f.endsWith(".md")).length === 2);
} finally {
	fs.rmSync(cwd, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
