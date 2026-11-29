/**
 * plan-archive — where a retired console plan is written on disk (#23).
 *
 * `planDocPrevious` / `planDocHistory` keep only the newest handful in session state (they are read
 * by `/plan view last [n]`), and a state file is the wrong place for a permanent copy: it is pruned
 * after 30 days and lives under the OS profile, not in the project. So every retired plan ALSO lands
 * as a plain markdown file inside the project:
 *
 *     <cwd>/.pi/plans/<YYYY-MM-DD-HHMM>-<slug>.md
 *
 * The file is ordinary markdown (`planDocToMarkdown`), so it can be read, diffed or committed like
 * any other document. Writing is best-effort: an archive that cannot be saved must never take down
 * the plan transition that produced it, so every failure returns null and is ignored by the caller.
 *
 * Dependency-free except for the pure plan-doc model, so it stays testable without the extension graph.
 */
import fs from "node:fs";
import path from "node:path";
import { planDocToMarkdown, type PlanDoc } from "./plan-doc";

/** The archive directory for a project (gitignored with the rest of `.pi/`). */
export function planArchiveDir(cwd: string): string {
	return path.join(cwd, ".pi", "plans");
}

/** Filesystem-safe slug from the plan's own title/task. */
export function planSlug(doc: PlanDoc): string {
	const raw = (doc.title || doc.task || "plan").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
	return raw || "plan";
}

/** `<YYYY-MM-DD-HHMM>-<slug>` — sorts chronologically and never collides on the same minute via a suffix. */
export function planArchiveName(doc: PlanDoc, at: Date = new Date()): string {
	const p = (n: number) => String(n).padStart(2, "0");
	const stamp = `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}`;
	return `${stamp}-${planSlug(doc)}`;
}

/**
 * Write a retired plan to disk and return the path, or null when it could not be written.
 * Never overwrites: a same-minute retirement gets a `-2`, `-3`, … suffix.
 */
export function archivePlanToDisk(cwd: string, doc: PlanDoc): string | null {
	try {
		const dir = planArchiveDir(cwd);
		fs.mkdirSync(dir, { recursive: true });
		const base = planArchiveName(doc);
		let file = path.join(dir, `${base}.md`);
		for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${base}-${i}.md`);
		fs.writeFileSync(file, planDocToMarkdown(doc), "utf8");
		return file;
	} catch {
		return null;
	}
}
