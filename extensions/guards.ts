/**
 * Guards Extension (merged: path sandbox + git push guard)
 *
 * Two guards, one global state file (~/.pi/agent/guard-state.json) plus per-session
 * state (~/.pi/agent/session-state/<sessionId>.json — plan/unattended/yolo, #4), one command.
 *
 * 1. Path sandbox   — tool calls touching paths outside the current project
 *                      (ctx.cwd) ask first. Bash commands are heuristically
 *                      scanned for absolute / escaping paths. Heuristics (#12):
 *                        • on Windows a single-segment bare token (/async, /help)
 *                          is a CLI argument, not a path — never flagged;
 *                        • outside candidates are only flagged when the path or an
 *                          ancestor directory exists on disk (unmounted drives and
 *                          garbage tokens pass silently);
 *                        • known limitation: creating a brand-new directory tree
 *                          OUTSIDE the project is not flagged (nothing exists yet).
 *                      This is a guardrail, NOT a security boundary — for real
 *                      isolation run pi in a proper sandbox (microVM/VM — a plain
 *                      Docker container shares the host kernel and is not one).
 *                      Two grant tiers:
 *                        • allowedPaths   — full access, never asks (read + write)
 *                        • readOnlyPaths  — reads pass silently; writes/edits/
 *                          deletes still ask. Ambiguous bash is treated as a
 *                          write (conservative).
 * 2. Push guard     — `git push` landing on a protected branch (main/master)
 *                      asks first. Feature branches pass silently.
 *
 * Dialogs follow one format: title names guard + action (e.g. "🛡️ Sandbox —
 * write outside the project"), body is labeled lines (Tool / Target(s) / Project
 * or Branches / Command), options are self-explaining:
 *   "Allow once" | "Always allow … (saved)" | "Read-only here …" (write prompts)
 *   | "No — block". "Always allow" persists to the state file (path prefix
 * allowlist / branch allowlist). Non-interactive modes block unless already allowed.
 *
 * Management via /guards:
 *   /guards                        status overview
 *   /guards toggle sandbox|push    enable/disable a whole guard
 *   /guards allow-path <path>      add to full-access allowlist
 *   /guards revoke-path <path>     remove from full-access allowlist
 *   /guards allow-ro-path <path>   add read-only grant (reads free, writes ask)
 *   /guards revoke-ro-path <path>  remove read-only grant
 *   /guards allow-branch <name>    stop asking for this branch
 *   /guards revoke-branch <name>   start asking again
 *   /guards reset                  clear all grants, re-enable both guards
 *
 * 3. Planning mode — /plan on [task] | pause | resume | off | exit | approve [file] | implement <file> | reject [reason]
 *    Only the pinned plan file may be written (default: <project>/.pi/PLAN.md —
 *    in the project, gitignored, next to the backlog). finish_plan presents the
 *    finished plan for approval; approve or
 *    implement starts implementation with step-by-step progress reporting.
 *    #9 adds the two ways out that are NOT approval: PAUSE (plan kept, write guard
 *    suspended so side tasks are possible, marker shows 📋⏸, /plan resume re-arms the
 *    same plan file) and EXIT (planning over, plan file kept as a document, nothing
 *    implemented). Both are also rows in the finish_plan dialog. Table in lib/plan-state.ts.
 * 4. Unattended mode — /away [instruction] | /away
 *    The user is away: every confirmation dialog (sandbox, push guard, ask_user,
 *    finish_plan) is auto-rejected instead of hanging, and each user message carries an
 *    [UNATTENDED MODE] frame telling the model to work autonomously. YOLO silencing still
 *    wins — ops yolo already silences never reach a dialog.
 *
 * #4: planning + unattended state is PER CONSOLE/SESSION — one small file per session at
 * ~/.pi/agent/session-state/<sessionId>.json. Consoles on the same machine are fully
 * independent; resuming a session keeps its state, new sessions start clean. Yolo mode,
 * sandbox grants and push-branch allowlists stay machine-global in guard-state.json.
 *
 * #14: yolo is a MACHINE-GLOBAL setting — a /guards yolo toggle sticks until explicitly
 * changed (across sessions, restarts, /new, /resume). Its default is dynamic
 * (yoloDefaultOn()): ON when a sandbox is detected (HUMBLE_PI_YOLO=1 baked in by
 * tools/sbx-pi.sh, SANDBOX_NAME set by docker-sandboxes, or /run/sandbox present) —
 * the container is already the isolation boundary. An explicit file value always wins.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { visibleWidth, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { askWithOther, type AskOutcome } from "./lib/ask-flow";
// #12/#13: the plan-file location is shared with backlog.ts via a dependency-free
// lib module (keeps the extension import graph light for tests).
import { defaultPlanFile } from "./lib/plan-file";
import {
	applyPlanTransition,
	consoleExitedSteer,
	consolePausedSteer,
	consolePlanOf,
	consolePlanningRulesText,
	finishPlanReminder,
	bindConsolePlanForStart,
	planCompletedOf,
	planExecutingFrame,
	planExecutingOf,
	planFinishedOf,
	planFooterMarker,
	planFlagOf,
	planGuardArmed,
	planLabel,
	planPausedFrame,
	planPanelVisibleOf,
	planRetiredOf,
	planStatusLine,
	planStyleForNewPlan,
	planStyleOf,
	planTitleMarker,
	planTransition,
	pushRetiredPlan,
	retiredPlanAt,
	retiredPlanOf,
	retiredPlansOf,
	planningPausedSteer,
	planningExitedSteer,
	planningResumeText,
	planningRulesText,
	type PlanFlag,
} from "./lib/plan-state";
// #1: all state IO lives in one shared module — fresh reads, atomic writes and
// read-modify-write (update*) so a stale snapshot can never resurrect/clobber fields.
import {
	GUARD_STATE_FILE,
	loadGuardState,
	updateGuardState,
	sessionStateFile,
	loadSessionState,
	updateSessionState,
	yoloDefaultOn,
	type GuardState,
	type SessionState,
} from "./lib/session-state";
// #16: CONSOLE plan mode — the plan is a live document (PlanDoc) the TUI renders and edits, not a
// markdown file. The model writes it with the plan_doc tool below; the /plan view overlay edits it
// by hand. plan-doc.ts is pure (no pi, no fs) and plan-view.ts is pi-tui-only, so both are testable
// without the extension graph (tools/test-plan-doc.ts, tools/test-plan-view.ts).
import {
	applyPlanOp,
	implementationInstructionFromDoc,
	newPlanDoc,
	planDocFromMarkdown,
	planDocToMarkdown,
	planProgress,
	planSignature,
	planWidgetLines,
	renderPlanText,
	type PlanDoc,
	type PlanOp,
	type PlanOpResult,
	type PlanStyle,
} from "./lib/plan-doc";
import { createPlanEditor, planPlainLines, type PlanEditorClose, type PlanEditorTheme, type PlanSection } from "./lib/plan-view";
// #1: the approval dialog's question must fit the terminal — pi's selector scrolls its option list but
// NOT its title, so a preview taller than the screen pushes the outcome rows (👀 included) off the bottom.
import { consoleApprovalQuestion, fileApprovalQuestion } from "./lib/dialog-fit";
// #23: retired plans are also written to <cwd>/.pi/plans/ as markdown, so a permanent copy survives
// the session-state history cap and the 30-day state prune.
import { archivePlanToDisk } from "./lib/plan-archive";
// #47: the ask_user dialog shows the plan read-only; this is how it reaches the viewer without owning it.
import { setPlanSeam } from "./lib/plan-seam";

const PROTECTED_BRANCHES = new Set(["main", "master"]);

// #4: plan/unattended state is per session (own file keyed by session id); yolo is
// machine-global (#14). Both live in ./lib/session-state.
// #1: no mtime caches there — every read is fresh, every save is atomic, and all
// mutations go through update*() read-modify-write so a snapshot loaded before an
// awaited dialog can never write stale fields back.

// ── shell tokenization (quote/escape aware) ─────────────────────
// Reference approach: character-by-character scanning as done by
// shlex / the shell-quote package — never regex over the raw string.

/** Remove heredoc bodies so their content is never scanned as paths. */
function stripHeredocs(command: string): string {
	return command.replace(/<<-?\s*(['"]?)([A-Za-z_]\w*)\1[\s\S]*?(?:^|\n)\s*\2\s*(?:\n|$)/g, " ");
}

/**
 * Split a shell command into tokens, respecting single/double quotes and
 * backslash escapes. Quote characters are dropped; ; | & ( ) become their
 * own tokens. Not a full shell parser — precise enough for path/write
 * heuristics without any external dependency.
 */
function shellTokens(command: string): string[] {
	const tokens: string[] = [];
	let cur = "";
	let quote: string | null = null;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (quote === "'") {
			if (c === "'") quote = null;
			else cur += c;
		} else if (quote === '"') {
			if (c === "\\" && i + 1 < command.length && '"\\$`'.includes(command[i + 1])) {
				cur += command[i + 1];
				i++;
			} else if (c === '"') quote = null;
			else cur += c;
		} else if (c === "'" || c === '"') {
			quote = c;
		} else if (c === "\\" && i + 1 < command.length) {
			const next = command[i + 1];
			if (" ;&|<>()\"'`$*?[]#~=%\n\t".includes(next)) {
				cur += next; // escaped shell special: keep the char, drop the backslash
				i++;
			} else {
				cur += c; // literal backslash (Windows path segments stay intact)
			}
		} else if (/\s/.test(c)) {
			if (cur) {
				tokens.push(cur);
				cur = "";
			}
		} else if ("();|&".includes(c)) {
			if (c === "&" && cur.endsWith(">")) {
				cur += c; // fd dup like 2>&1 stays one token
			} else {
				if (cur) {
					tokens.push(cur);
					cur = "";
				}
				tokens.push(c);
			}
		} else {
			cur += c;
		}
	}
	if (cur) tokens.push(cur);
	return tokens;
}

// ── path helpers ────────────────────────────────────────────────

function resolveProjectPath(raw: string, cwd: string): string {
	const p = raw.replace(/^~(?=[/\\])/, os.homedir());
	return path.isAbsolute(p) ? path.normalize(p) : path.resolve(cwd, p);
}

function isOutside(target: string, root: string): boolean {
	const rel = path.relative(root, target);
	return rel === "" ? false : rel.startsWith("..") || path.isAbsolute(rel);
}

function pathAllowed(target: string, allowed: string[]): boolean {
	const t = target.toLowerCase().replace(/\\/g, "/");
	return allowed.some((a) => {
		const root = a.toLowerCase().replace(/\\/g, "/").replace(/\/$/, "");
		return t === root || t.startsWith(root + "/");
	});
}

/** True when grant g fully covers target t (same path or an ancestor of it). */
function grantCovers(g: string, t: string): boolean {
	const n = (x: string) => x.toLowerCase().replace(/\\/g, "/").replace(/\/$/, "");
	const gg = n(g);
	return n(t) === gg || n(t).startsWith(gg + "/");
}

/** #7: current setting of a gated target — "ro" when covered by a read-only grant, else "none". */
export function describeSetting(target: string, state: GuardState): "ro" | "none" {
	return pathAllowed(target, state.readOnlyPaths) ? "ro" : "none";
}

/** #7: group gated targets by existing setting — ro first (conflict with an explicit setting). */
export function groupGated(gated: string[], state: GuardState): { kind: "ro" | "none"; paths: string[] }[] {
	const groups: { kind: "ro" | "none"; paths: string[] }[] = [];
	for (const s of gated) {
		const kind = describeSetting(s, state);
		let g = groups.find((x) => x.kind === kind);
		if (!g) { g = { kind, paths: [] }; groups.push(g); }
		g.paths.push(s);
	}
	groups.sort((a, b) => (a.kind === "ro" ? 0 : 1) - (b.kind === "ro" ? 0 : 1));
	return groups;
}

const SYSTEM_ROOTS = /^\/(dev|proc|sys|bin|usr|etc|var|tmp|opt|lib)([\\/]|$)/;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/**
 * Extract the filesystem path a shell token refers to, resolved against cwd.
 * Returns null when the token is not (or cannot be) a concrete path:
 * URLs, unexpanded variables, bare options, relative paths, ...
 */
function tokenPath(tok: string, cwd: string): string | null {
	let t = tok;
	if (t.startsWith("-")) {
		const eq = t.indexOf("=");
		if (eq < 0) return null; // bare option flag
		t = t.slice(eq + 1); // --file=C:/x → C:/x
	} else if (t.includes("=")) {
		t = t.slice(t.indexOf("=") + 1); // env assignment FOO=/abs/path
	}
	if (!t || URL_SCHEME.test(t)) return null;
	if (t.includes("$")) return null; // variable expansion — cannot resolve
	if (/^[A-Za-z]:[\\/]/.test(t)) return resolveProjectPath(t, cwd); // C:/… or C:\…
	if (/^~[/\\]/.test(t)) return resolveProjectPath(t.replace(/^~/, os.homedir()), cwd);
	if (t.startsWith("/")) {
		if (SYSTEM_ROOTS.test(t)) return null; // /tmp, /usr, … — harmless system dirs
		const m = t.match(/^\/([A-Za-z])([\\/].+)$/);
		if (m) return resolveProjectPath(m[1].toUpperCase() + ":/" + m[2].slice(1), cwd); // Git Bash /c/Users/… → C:/Users/…
		// #12: on Windows a single-segment bare token like /async is a CLI argument,
		// not a path — Node would resolve it to C:\\async and flag it as outside.
		if (process.platform === "win32" && !t.slice(1).includes("/") && !t.slice(1).includes("\\")) return null;
		return resolveProjectPath(t, cwd);
	}
	return null; // relative — stays in the project unless it contains .. (caller checks)
}

/**
 * #12: true when the target or any ancestor directory exists on disk.
 * Used to drop outside-project candidates that refer to nothing real
 * (unmounted drives, garbage multi-segment tokens). Bounded walk up to root.
 */
function pathPlausiblyExists(target: string): boolean {
	let p = target;
	for (let i = 0; i < 24; i++) {
		try { if (fs.existsSync(p)) return true; } catch { /* keep walking */ }
		const parent = path.dirname(p);
		if (parent === p) return false; // reached the root
		p = parent;
	}
	return false;
}

/** Heuristic: find paths referenced by a shell command that leave the project. */
export function suspiciousPathsInCommand(command: string, cwd: string): string[] {
	const tokens = shellTokens(stripHeredocs(command));
	const outside = new Set<string>();
	for (const tok of tokens) {
		if ("();|&".includes(tok)) continue;
		if (/^(\.\.[\\/]|\/?\.*\.{2,})/.test(tok) || tok.includes("/../") || tok.includes("\\..\\")) {
			outside.add("../…");
			continue;
		}
		const p = tokenPath(tok, cwd);
		// #12: only flag outside candidates that plausibly exist on disk —
		// new files inside an existing outside dir still trip this (parent exists).
		if (p !== null && isOutside(p, cwd) && pathPlausiblyExists(p)) outside.add(p);
	}
	return [...outside];
}

/** Conservative heuristic: does this shell command WRITE anywhere? */
const WRITE_VERBS = new Set(["rm", "mv", "cp", "mkdir", "rmdir", "touch", "tee", "dd", "ln", "install", "chmod", "chown"]);
const GIT_WRITE_SUBS = new Set(["commit", "push", "checkout", "reset", "clean", "rebase", "merge", "amend", "switch", "restore"]);

export function commandWrites(command: string): boolean {
	const tokens = shellTokens(stripHeredocs(command));

	// Redirections (tokens are already unquoted). Dups (2>&1) and /dev/null
	// targets are no-ops; everything else that writes a stream is a write.
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (!t.includes(">")) continue;
		const redir = t.match(/^(?:\d)?(>>?)(.*)$/);
		if (!redir) continue; // ">" appears mid-word, not a redirection
		const target = redir[2] || (tokens[i + 1] ?? ""); // standalone >: target is next token
		if (target === "") return true;
		if (target === "/dev/null" || target.startsWith("&")) continue; // no-op
		return true;
	}

	// Mutating verbs: first command word of each ; | & segment.
	const segments: string[][] = [[]];
	for (const t of tokens) {
		if (";|&".includes(t)) segments.push([]);
		else segments[segments.length - 1].push(t);
	}
	for (const seg of segments) {
		let i = 0;
		while (i < seg.length && /^[A-Za-z_]\w*=/.test(seg[i])) i++; // env assignments
		if (["sudo", "nohup", "time", "exec", "command", "env"].includes(seg[i] ?? "")) i++;
		const verb = path.posix.basename(seg[i] ?? "").toLowerCase();
		if (!verb) continue;
		if (WRITE_VERBS.has(verb)) return true;
		if (verb === "sed" && seg.slice(i + 1).some((a) => /^-\w*i\w*$/.test(a))) return true; // sed -i
		if (verb === "git") {
			let j = i + 1;
			while (j < seg.length && seg[j].startsWith("-")) j++;
			if (GIT_WRITE_SUBS.has(seg[j] ?? "")) return true; // git commit/push/… only as subcommand
		}
	}
	return false;
}

/** Normalized path comparison (case + separator insensitive). */
function samePath(a: string, b: string): boolean {
	const n = (x: string) => x.split(String.fromCharCode(92)).join("/").replace(/\/+$/, "");
	const [x, y] = [n(a), n(b)];
	// Case-fold on the platforms whose filesystems do (Windows, macOS); Linux is case-sensitive, and
	// lowercasing there would call /Home/a and /home/a the same file - a guard letting through a write it
	// should have blocked.
	return process.platform === "linux" ? x === y : x.toLowerCase() === y.toLowerCase();
}

/**
 * Redirection targets of a command, or null when the command contains a
 * verb-based write (rm/cp/sed -i/git commit/…) whose targets cannot be
 * verified. Only call for commands commandWrites() already flagged.
 */
export function bashWriteTargets(command: string): string[] | null {
	const tokens = shellTokens(stripHeredocs(command));

	// Any mutating verb makes the targets undecidable.
	const segments: string[][] = [[]];
	for (const t of tokens) {
		if (";|&".includes(t)) segments.push([]);
		else segments[segments.length - 1].push(t);
	}
	for (const seg of segments) {
		let i = 0;
		while (i < seg.length && /^[A-Za-z_]\w*=/.test(seg[i])) i++; // env assignments
		if (["sudo", "nohup", "time", "exec", "command", "env"].includes(seg[i] ?? "")) i++;
		const verb = path.posix.basename(seg[i] ?? "").toLowerCase();
		if (!verb) continue;
		if (WRITE_VERBS.has(verb)) return null;
		if (verb === "sed" && seg.slice(i + 1).some((a) => /^-\w*i\w*$/.test(a))) return null; // sed -i
		if (verb === "git") {
			let j = i + 1;
			while (j < seg.length && seg[j].startsWith("-")) j++;
			if (GIT_WRITE_SUBS.has(seg[j] ?? "")) return null;
		}
	}

	// Collect redirection targets (same rules as commandWrites).
	const targets: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (!t.includes(">")) continue;
		const redir = t.match(/^(?:\d)?(>>?)(.*)$/);
		if (!redir) continue; // ">" appears mid-word, not a redirection
		const target = redir[2] || (tokens[i + 1] ?? "");
		if (target === "") return null; // standalone > with no target — undecidable
		if (target === "/dev/null" || target.startsWith("&")) continue; // no-op
		targets.push(target);
	}
	return targets;
}

/** Shared implementation instruction (used by /plan approve, /plan implement and finish_plan). */
function implementationInstruction(file: string): string {
	return `PLAN APPROVED. The plan at ${file} is accepted. Implement it now, using the plan as your detailed guideline: follow its steps in order, honor its decisions and constraints, and only deviate when something is genuinely impossible (then say why first). Report progress as you go — one short line per completed step (e.g., "✅ Step 2 done: …"). Start with step 1.`;
}

// #16: the four approval outcomes, spelled ONCE for both plan styles and both entry points (/plan
// approve and the finish_plan dialog). Exact string identity is what makes the "only the Approve row
// implements" rule in finish_plan hold.
const PLAN_APPROVE = "✅ Approve & implement";
const PLAN_KEEP = "✏️ Keep planning";
const PLAN_PAUSE = "⏸ Pause planning (side task)";
const PLAN_EXIT = "🚪 Exit planning (keep plan)";
// #16: the fifth row of the CONSOLE approval dialog. It is the answer to "the approval popup gives no
// real chance to review the plan": the preview inside a select list is 14 truncated lines, which is a
// summary of a checklist, not a review. This row opens the full /plan view overlay (wrapped text,
// paging, the whole document) and then re-asks — so reviewing never costs you the dialog.
// It is deliberately NOT one of the four outcome strings: it implements nothing and changes no mode.
const PLAN_REVIEW = "👀 Review the full plan first";

/**
 * #1: belt-and-braces after an approval path flips planning mode off — re-read the
 * state file and warn loudly if it still says ON, so this bug class is never silent.
 * #9: the same check on the other two transitions, because a state write that silently
 * fails now has three shapes (not off, not paused, wrongly paused) and only the first was
 * ever caught.
 */
function verifyPlanFlag(ctx: ExtensionContext, sid: string, expected: PlanFlag): void {
	const got = planFlagOf(loadSessionState(sid));
	if (got === expected) return;
	const fix = expected === "paused" ? "/plan pause" : expected === "on" ? "/plan resume" : "/plan off";
	ctx.ui.notify(
		`⚠️ Planning mode did NOT become ${expected.toUpperCase()} — the session-state file says ${got.toUpperCase()}. Run ${fix} and check for other writers to that file.`,
		"warning",
	);
}

// ── #16: the live console-plan panel (ctx.ui.setWidget, above the editor) ─────────

/**
 * Last panel signature this console registered ("none" = no widget). The panel is registered once
 * per plan STATE and re-reads the state file on every render, so a plan_doc call or a /plan view
 * keystroke updates what you see without re-registering anything; this signature only decides when
 * the panel has to appear or disappear at all.
 */
let planPanelSignature: string | null = null;

// ── #21: the plan drives the working indicator, and completion recaps what ran ──────────────────

/**
 * #21: while an approved console plan is being implemented, the WORKING INDICATOR names the step
 * being worked on ("implementing 3/12 — #7 …"), so the position is visible even when the live
 * panel is off or scrolled away. The model's own working_task calls lose to this on purpose while
 * a checklist is executing: the plan position is the more useful line, and it is re-derived from
 * the document on every plan_doc write, so it cannot go stale against the panel.
 */
function refreshImplementingIndicator(ctx: ExtensionContext, ss: SessionState): void {
	if (!ctx.hasUI) return;
	try {
		if (!planExecutingOf(ss)) return; // never clobber the model's own working_task when no plan runs
		const steps = consolePlanOf(ss)?.steps ?? [];
		const at = steps.findIndex((s) => s.status === "doing") >= 0 ? steps.findIndex((s) => s.status === "doing") : steps.findIndex((s) => s.status === "open");
		if (at < 0) { ctx.ui.setWorkingMessage?.(); return; }
		const s = steps[at]!;
		ctx.ui.setWorkingMessage?.(`implementing #${s.id} (${at + 1}/${steps.length}) — ${s.text.slice(0, 60)}`);
	} catch { /* non-interactive mode */ }
}

/** #21: files this console's implementing run wrote, for the completion recap. Bounded, in memory. */
const touchedFilesBySession = new Map<string, Set<string>>();
function recordTouchedFile(sid: string, file: string): void {
	let set = touchedFilesBySession.get(sid);
	if (!set) { set = new Set(); touchedFilesBySession.set(sid, set); }
	set.add(file);
	if (touchedFilesBySession.size > 50) for (const k of touchedFilesBySession.keys()) { if (k !== sid) { touchedFilesBySession.delete(k); break; } }
}

/**
 * #18: settle a plan that has finished. One call site does everything: the frame stops, the panel is
 * removed, the 📋▶ title/footer markers drop, and the user is told once.
 *
 * The idempotence mechanism is the flag itself: `planExecuting` is cleared here, so the next call
 * reads `planExecutingOf() === false` and there is nothing left to announce — no per-frame check,
 * no timer, no "did I already notify about this" bookkeeping to keep in sync. The DOCUMENT is kept
 * (the user chose "windows close, document stays"), so /plan view, /plan status and plan_doc
 * action=show still read a finished plan; only its live surfaces go away.
 *
 * Returns true when this call is the one that closed the plan.
 */
function settleFinishedPlan(ctx: ExtensionContext): boolean {
	const sid = ctx.sessionManager.getSessionId();
	const ss = loadSessionState(sid);
	if (!planFinishedOf(ss)) return false;
	const doc = consolePlanOf(ss)!;
	const p = planProgress(doc);
	// #21: completion gets a one-line recap, and it includes the files the run actually wrote. The
	// set is in-memory (a restart loses it — the recap then simply omits the file half).
	const touched = [...(touchedFilesBySession.get(sid) ?? [])].map((f) => path.basename(f));
	touchedFilesBySession.delete(sid);
	updateSessionState(sid, s => { s.planExecuting = false; });
	applyTitle(ctx);
	if (ctx.hasUI) {
		try { ctx.ui.setWorkingMessage?.(); } catch { /* non-interactive */ }
		const files = touched.length ? ` Files touched: ${touched.length} (${touched.slice(0, 3).join(", ")}${touched.length > 3 ? ", …" : ""}).` : "";
		ctx.ui.notify(
			`✅ Plan complete — ${p.done}/${p.total} done${p.dropped ? `, ${p.dropped} dropped` : ""}.${files} Its panel, frame and title markers are gone; /plan view still reads the finished plan, /plan tui starts a new one.`,
			"info",
		);
	}
	return true;
}

/**
 * Show/hide the console-plan panel. Called on every planning transition this extension performs
 * (and once per session_start); the component itself does the live reading, so a missed call can
 * only delay the panel's appearance, never show a stale plan.
 */
function refreshPlanPanel(ctx: ExtensionContext): void {
	// #18: checked here because this runs after every planning transition, every plan_doc call and
	// every /plan view close — the three ways a plan can reach its last step. BEFORE the hasUI guard:
	// settling is a state change, and a print/rpc session should not keep saying "implementing" either
	// (it just cannot show the user the notice).
	settleFinishedPlan(ctx);
	if (!ctx.hasUI) return;
	const sid = ctx.sessionManager.getSessionId();
	const ss = loadSessionState(sid);
	// #21: every plan transition and every plan_doc write passes through here, so this is the one
	// place the implementing indicator is (re)derived. Before the signature check on purpose: the
	// indicator depends on step status, which the panel signature also tracks but not identically.
	refreshImplementingIndicator(ctx, ss);
	const doc = consolePlanOf(ss);
	// #18: visibility is part of the signature, so a plan that FINISHES re-runs this function and the
	// widget is actually removed — without it the sig change would re-register the same panel and the
	// window would outlive the plan it belongs to.
	const visible = planPanelVisibleOf(ss);
	const sig = doc && visible ? `${sid}|${planSignature(doc)}|${planFlagOf(ss)}|${planExecutingOf(ss)}` : "none";
	if (sig === planPanelSignature) return;
	planPanelSignature = sig;
	if (!doc || !visible) {
		ctx.ui.setWidget("plan-panel", undefined);
		return;
	}
	ctx.ui.setWidget("plan-panel", (tui: any, theme: any) => ({
		dispose() {},
		invalidate() {},
		render(width: number): string[] {
			// Fresh read every frame — same rule as the footer: state on disk is the truth, the widget
			// is a view of it, and the agent may have moved the plan since the last frame.
			const cur = loadSessionState(sid);
			const d = consolePlanOf(cur);
			if (!d) return [];
			const rows = (tui?.terminal?.rows ?? (typeof process !== "undefined" ? process.stdout?.rows : undefined)) || 24;
			// A third of the terminal at most: a 40-step plan must not push the editor (or the chat)
			// off screen — the panel reports how many rows it hid instead of growing forever.
			const budget = Math.max(4, Math.min(12, Math.floor(rows / 3)));
			const hint = cur.planMode
				? `/plan view to edit it · /plan approve to implement · /plan reject to revise${cur.planPaused ? " (PAUSED)" : ""}`
				: planExecutingOf(cur)
					? "▶ implementing — plan_doc marks steps · /plan view to edit"
					: "/plan view to read it · /plan tui to plan again";
			// #23: the panel stays a CHECKLIST — but a plan that has a written-up body should say so, or the
			// human never learns the reasoning is there to read. FIRST in the hint, not last: the hint row is
			// long and the terminal cuts it, so a marker bolted on the end is a marker nobody sees.
			const briefTag = d.brief ? `📝 Brief (${d.brief.split("\n").filter((l: string) => l.trim()).length} lines) · ` : "";
			const hintWithBrief = `${briefTag}${hint}`;
			return planWidgetLines(d, {
				width,
				maxRows: budget,
				cursor: null,
				// #16: the window follows the work. Implementing → the step in progress; drafting → the
				// newest row, because that is where plan_doc is adding; a kept/exited plan → from the top.
				anchor: planExecutingOf(cur) ? "active" : cur.planMode || cur.planPaused ? "newest" : "top",
				// #17: only when the user asked for it (/plan wrap on) — a wrapped row costs several rows of
				// this panel's small budget, so it is a preference and not the default.
				wrap: loadGuardState().planWrap === true,
				wrapText: (t, w) => wrapTextWithAnsi(t, w),
				hint: hintWithBrief,
				theme,
			}).lines.map((l: string) => (visibleWidth(l) > width ? truncateToWidth(l, width) : l));
		},
	}));
}

/**
 * #1: hide the live plan panel for as long as a MODAL owns the screen, and give it back afterwards.
 *
 * The panel is a sibling of every `ctx.ui.custom` screen and of pi's selector dialogs, so it competes
 * with them for rows (up to 12) AND it is the same plan the modal already shows — the #15 duplicate.
 * Suspensions are REF-COUNTED because modals nest: the approval dialog opens the 👀 review, which is
 * itself a modal. The inner one restores nothing while the outer one is still up; only the outermost
 * `resume()` re-registers the panel. The returned resume is idempotent, so a caller cannot double-restore.
 */
let planPanelSuspensions = 0;
function suspendPlanPanel(ctx: ExtensionContext): () => void {
	planPanelSuspensions++;
	if (planPanelSignature !== "suspended") {
		ctx.ui.setWidget("plan-panel", undefined);
		planPanelSignature = "suspended";
	}
	let resumed = false;
	return () => {
		if (resumed) return;
		resumed = true;
		planPanelSuspensions = Math.max(0, planPanelSuspensions - 1);
		if (planPanelSuspensions === 0) refreshPlanPanel(ctx);
	};
}

// ── git push helpers ────────────────────────────────────────────

/**
 * #14: whether guard-state.json stores an EXPLICIT yoloMode value (vs. the dynamic
 * sandbox default applied in loadGuardState) — /guards status shows which is active.
 */
function yoloIsExplicit(): boolean {
	try { return typeof (JSON.parse(fs.readFileSync(GUARD_STATE_FILE, "utf8")) as Record<string, unknown>).yoloMode === "boolean"; } catch { return false; }
}

/** Async git — never blocks the TUI event loop (execSync did). */
function git(cwd: string, args: string[]): Promise<string | null> {
	return new Promise((resolve) => {
		execFile("git", args, { cwd }, (err, out) => resolve(err ? null : out.toString().trim()));
	});
}

async function currentBranch(cwd: string): Promise<string> {
	const cur = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
	return cur && cur !== "HEAD" ? cur : "";
}

/** Does this push segment carry a flag that pushes every branch, protected ones included? */
export function pushFlagsAllBranches(segment: string): boolean {
	return /--all\b|--mirror\b/.test(segment);
}

/**
 * Branches a `git push` segment can land on. Exported for the regression test.
 *
 * EVERY positional after the remote is a refspec: `git push origin feature main` pushes both, so checking
 * only the first one lets a protected branch through unflagged. That was a real hole in this guard — the
 * `!targets.length` condition that used to be here was the bug.
 */
export async function pushTargets(cwd: string, rawArgs: string): Promise<string[]> {
	const remotes = new Set(((await git(cwd, ["remote"])) ?? "").split("\n").filter(Boolean));
	const args = rawArgs.split(/\s+/).filter((a) => a && !a.startsWith("-"));
	const targets: string[] = [];
	for (const a of args) {
		if (remotes.has(a)) continue;
		if (a.includes(":")) {
			const dst = a.split(":")[1];
			const branch = dst.replace(/^refs\/(heads\/)?/, "").replace(/\/$/, "");
			if (branch) targets.push(branch);
		} else if (!a.includes("..")) {
			// `HEAD` is not a branch name — resolve it, or `git push origin HEAD` would sail past the guard.
			const name = a.replace(/^refs\/heads\//, "");
			targets.push(name === "HEAD" ? await currentBranch(cwd) : name);
		}
	}
	const unique = [...new Set(targets.filter(Boolean))];
	if (unique.length === 0) {
		const cur = await currentBranch(cwd);
		if (cur) unique.push(cur);
	}
	return unique;
}

// ── extension ───────────────────────────────────────────────────

type Decision = "once" | "always" | "ro" | "block";

/** Label for `git push --all|--mirror` in the push-guard dialog; not a branch, on purpose. */
const ALL_BRANCHES_MARKER = "ALL branches (--all / --mirror)";

/** Terminal window/tab title: guard marker always visible, no console line needed. */
function applyTitle(ctx: ExtensionContext): void {
	const dir = path.basename(ctx.cwd) || "pi";
	// #12: 🛡️ shown in the normal state; away + yolo + plan combine instead of hiding each other.
	// Away/yolo/plan are all per-session (#4).
	const s = loadSessionState(ctx.sessionManager.getSessionId());
	const g = loadGuardState(); // #14: yolo is machine-global
	const marker = [s.unattendedMode ? "🌙 AWAY" : null, g.yoloMode ? "🔥 YOLO" : null, planTitleMarker(s)].filter(Boolean).join(" · ");
	ctx.ui.setTitle(marker ? `${marker} — pi — ${dir}` : `🛡️ pi — ${dir}`);
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

/**
 * Custom footer replacing pi's built-in: identical two lines (pwd+branch,
 * token stats + model), but the pwd line carries a live guard marker —
 * 🛡️ normally, 🔥 while yolo-mode is on. State is re-read every render so
 * toggles appear instantly without re-registering.
 */
function createGuardFooter(ctx: any): (tui: any, theme: any, footerData: any) => any {
	return (_tui: any, theme: any, footerData: any) => ({
		dispose() {},
		render(width: number): string[] {
			const state = loadGuardState();
			const ss = loadSessionState(ctx.sessionManager.getSessionId());
			// #14: yolo marker comes from the machine-global guard state, not the session file.
			const marker = [ss.unattendedMode ? "🌙" : null, state.yoloMode ? "🔥" : null, planFooterMarker(ss)].filter(Boolean).join(" ") || "🛡️";

			// --- line 1: marker + pwd (+ branch, session name) ---
			let cwd = ctx.sessionManager.getCwd();
			const BS = String.fromCharCode(92);
			const home = os.homedir().split(BS).join("/");
			const norm = cwd.split(BS).join("/");
			if (norm === home || norm.startsWith(home + "/")) {
				const rel = norm.slice(home.length).replace(/^\//, "");
				cwd = rel ? `~/${rel}` : "~";
			}
			let pwd = `${marker} ${cwd}`;
			const branch = footerData?.getGitBranch?.();
			if (branch) pwd += ` (${branch})`;
			const sessionName = ctx.sessionManager.getSessionName?.();
			if (sessionName) pwd += ` • ${sessionName}`;
			const pwdLine = theme.fg("dim", truncateToWidth(pwd, width, "..."));

			// --- line 2: usage totals + context % … model on the right ---
			const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
			for (const entry of ctx.sessionManager.getEntries()) {
				let usage: any;
				if (entry.type === "usage") usage = entry.usage;
				else if (entry.type === "message" && entry.message?.role === "assistant") usage = entry.message.usage;
				else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message?.usage) usage = entry.message.usage;
				else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) usage = entry.usage;
				if (!usage) continue;
				totals.input += usage.input ?? 0;
				totals.output += usage.output ?? 0;
				totals.cacheRead += usage.cacheRead ?? 0;
				totals.cacheWrite += usage.cacheWrite ?? 0;
				totals.cost += usage.cost?.total ?? 0;
			}
			const parts: string[] = [];
			if (totals.input) parts.push(`↑${formatTokens(totals.input)}`);
			if (totals.output) parts.push(`↓${formatTokens(totals.output)}`);
			if (totals.cacheRead) parts.push(`R${formatTokens(totals.cacheRead)}`);
			if (totals.cacheWrite) parts.push(`W${formatTokens(totals.cacheWrite)}`);
			if (totals.cost > 0) parts.push(`$${totals.cost.toFixed(3)}`);
			// perf-stats extension publishes per-call timing here (see perf-stats.ts)
			const perf = footerData?.getExtensionStatuses?.().get("perf");
			if (perf) parts.push(perf);
			const cu = ctx.getContextUsage?.();
			const window = cu?.contextWindow ?? ctx.model?.contextWindow ?? 0;
			const pct = cu && cu.percent != null ? `${cu.percent.toFixed(1)}%` : "?";
			parts.push(`${pct}/${formatTokens(window)}`);
			const statsLeft = parts.join(" ");

			let right = ctx.model?.id ?? "no-model";
			if (ctx.model?.reasoning) {
				const lvl = ctx.thinkingLevel || "off";
				right = lvl === "off" ? `${right} • thinking off` : `${right} • ${lvl}`;
			}

			const lw = visibleWidth(statsLeft);
			const rw = visibleWidth(right);
			let statsLine: string;
			if (lw + 2 + rw <= width) {
				statsLine = statsLeft + " ".repeat(width - lw - rw) + right;
			} else if (width - lw > 2) {
				statsLine = statsLeft + " ".repeat(width - lw - 2) + truncateToWidth(right, width - lw - 2, "");
			} else {
				statsLine = truncateToWidth(statsLeft, width, "...");
			}

			return [pwdLine, theme.fg("dim", statsLine)];
		},
	});
}

// #14: freshest ctx for the title self-heal timer (set on session_start / session_info_changed)
let lastCtx: ExtensionContext | null = null;

export default function (pi: ExtensionAPI) {
	async function ask(
		ctx: Parameters<Parameters<ExtensionAPI["on"]>[1]>[1],
		title: string,
		body: string,
		options: string[],
	): Promise<Decision> {
		if (!ctx.hasUI) return "block";
		const choice = await ctx.ui.select(`${title}\n\n${body}`, options);
		if (choice === "Allow once") return "once";
		if (typeof choice === "string" && choice.startsWith("Always allow")) return "always";
		// #15: read prompts offer an explicit full-access option with different wording
		if (typeof choice === "string" && choice.startsWith("Full access")) return "always";
		if (typeof choice === "string" && choice.startsWith("Read-only")) return "ro";
		return "block";
	}

	pi.on("session_start", (_e, ctx) => {
		lastCtx = ctx;
		// Plan/unattended state is per-session (own file keyed by session id, #4) —
		// nothing to repair or carry over between sessions anymore.
		applyTitle(ctx);
		ctx.ui.setFooter(createGuardFooter(ctx));
		refreshPlanPanel(ctx); // #16: a resumed session that was mid-console-plan gets its panel back
	});

	// #14: pi overwrites the terminal title at startup (Windows npm check), agent bind,
	// extension reset and session rename — re-apply our marker every 5 s so it stays in sync.
	const titleTimer = setInterval(() => {
		if (!lastCtx) return;
		try { applyTitle(lastCtx); } catch { /* non-interactive mode */ }
	}, 5000);
	titleTimer.unref?.();

	pi.on("session_info_changed", (_e, ctx) => {
		lastCtx = ctx;
		applyTitle(ctx);
	});

	pi.on("tool_call", async (event: ToolCallEvent, ctx) => {
		const state = loadGuardState();
		const ss = loadSessionState(ctx.sessionManager.getSessionId());
		const cwd = ctx.cwd;

		// #21: while an approved console plan is being implemented, remember which files the run writes
		// so the completion recap can name them. Purely observational — the guards below still decide.
		if (planExecutingOf(ss) && (event.toolName === "write" || event.toolName === "edit")) {
			const tp = typeof event.input?.path === "string" ? path.resolve(cwd, event.input.path) : "";
			if (tp) recordTouchedFile(ctx.sessionManager.getSessionId(), tp);
		}

		// ── 0. planning mode (per-session, #4): only the pinned plan file may be written ──
		// #9: asks planGuardArmed() instead of reading ss.planMode, so "PAUSED behaves like a
		// normal console" is decided in ONE place (./lib/plan-state) and tested there.
		if (planGuardArmed(ss)) {
			// #16: CONSOLE plan mode has no plan file to exempt — the plan is an object the model
			// builds with the plan_doc tool (not a write), so EVERY write in this gate is refused.
			const consoleMode = planStyleOf(ss) === "tui";
			const planFile = ss.planFile;
			if (event.toolName === "write" || event.toolName === "edit") {
				const p = typeof event.input?.path === "string" ? path.resolve(cwd, event.input.path) : "";
				if (consoleMode) {
					return { block: true, reason: `Console plan mode: no file may be created or modified while planning (${event.toolName} → ${p || "?"}). Draft with plan_doc (action=add / note / status / set) — it writes the live plan the user is watching. Reads, grep and web search stay free. /plan approve to start implementing.` };
				}
				if (!planFile || !samePath(p, planFile)) {
					return { block: true, reason: `Planning mode: only the pinned plan file may be written${planFile ? ` (${planFile})` : " — none bound, run /plan on"}. Refused: ${event.toolName} → ${p || "?"}. /plan approve to start implementing.` };
				}
			} else if (event.toolName === "bash") {
				const command = (event.input.command as string) ?? "";
				if (commandWrites(command)) {
					if (consoleMode) {
						return { block: true, reason: "Console plan mode: bash may not write any file while planning — the plan lives in plan_doc, not on disk. /plan approve to start implementing." };
					}
					const targets = bashWriteTargets(command);
					const ok = !!planFile && targets !== null && targets.length > 0 &&
						targets.every((t) => samePath(path.resolve(cwd, t), planFile));
					if (!ok) {
						return { block: true, reason: "Planning mode: bash may only write the pinned plan file (e.g. echo >> PLAN.md). Verb-based writes are always blocked. /plan approve to start implementing." };
					}
				}
			}
		}
		// ── 1. path sandbox ──
		if (state.sandboxEnabled && !state.yoloMode) { // #14: yolo is machine-global
			let suspects: string[] = [];
			let isWrite = false;
			// The pinned plan file is already vetted by the planning gate — never prompt for it.
			// Only while that gate is actually armed: a PAUSED plan file is just a file again, so an
			// out-of-project write to it prompts like any other write.
			// #16: in console plan mode there is no exempt file at all (writes are blocked outright).
			const planExempt = planGuardArmed(ss) && planStyleOf(ss) === "file" ? ss.planFile : null;
			if (event.toolName === "bash") {
				const command = (event.input.command as string) ?? "";
				suspects = suspiciousPathsInCommand(command, cwd);
				if (planExempt) suspects = suspects.filter((s) => !samePath(s, planExempt));
				isWrite = commandWrites(command);
			} else if ("path" in event.input && typeof event.input.path === "string") {
				const target = resolveProjectPath(event.input.path, cwd);
				if (isOutside(target, cwd) && !(planExempt && samePath(target, planExempt))) suspects = [target];
				isWrite = event.toolName === "write" || event.toolName === "edit";
			}
			// Full grants always pass. Read-only grants pass only for reads.
			const gated = suspects.filter(
			(s) => !pathAllowed(s, state.allowedPaths) && (isWrite || !pathAllowed(s, state.readOnlyPaths)),
			);
			if (gated.length > 0) {
				const label = `${event.toolName} → ${gated.join(", ")}`;
				// Unattended: auto-reject instead of showing a dialog that would hang forever.
				if (ss.unattendedMode) return { block: true, reason: `Unattended mode (user is away): permission request auto-rejected (${label}). Choose an in-project alternative or skip this action, and note it in your final report.` };
				// #7: one tailored question per group of targets sharing the same existing setting
				for (const group of groupGated(gated, state)) {
					const savable = group.paths.filter((s) => s !== "../…");
					const title = group.kind === "ro"
						? "🛡️ Sandbox — write into a READ-ONLY area"
						: isWrite
							? "🛡️ Sandbox — write outside the project"
							: "🛡️ Sandbox — read outside the project";
					const options = group.kind === "ro"
						? savable.length > 0
								? ["Allow this write once", "Upgrade to full access (saved)", "Keep read-only — block this write"]
								: ["Allow this write once", "Keep read-only — block this write"]
						: isWrite
							? savable.length > 0
									? ["Allow once", "Always allow here (full access, saved)", "Read-only here (writes still ask, saved)", "No — block"]
									: ["Allow once", "No — block"]
							// #14/#15: reads offer a saved read-only grant; full access must be chosen explicitly
							: savable.length > 0
								? ["Allow once", "Read-only here (writes still ask, saved)", "Full access here (read + write, saved)", "No — block"]
								: ["Allow once", "No — block"];
					const tag = group.kind === "ro" ? "read-only — writes ask" : "no grant";
					const targetLines = group.paths.length === 1
						? [`Target:   ${group.paths[0]}  (${tag})`]
						: [`${group.kind === "ro" ? "Targets (currently read-only):" : "Targets (no existing grant):"}`, ...group.paths.map((s) => `  - ${s}`)];
					const consequence = group.kind === "ro"
						? savable.length > 0 ? `"Upgrade to full access" saves full access for every target above.` : ""
						: isWrite && savable.length > 0
							? `This is a WRITE — "read-only here" will keep asking for writes.`
							// #15: make the weight of a full-access grant from a READ prompt explicit
							: !isWrite && savable.length > 0
								? `"Full access here" also allows writes without asking — pick "Read-only here" if reads are all you need.`
								: "";
					const body = [`Tool:     ${event.toolName}`, ...targetLines, `Project:  ${cwd}`, consequence]
						.filter((l) => l !== "")
						.join("\n");
					let decision: "once" | "always" | "ro" | "block";
					if (group.kind === "ro") {
						// RO group has its own option set — map it locally
						const choice = ctx.hasUI ? await ctx.ui.select(`${title}\n\n${body}`, options) : undefined;
						decision = choice === "Allow this write once" ? "once"
							: typeof choice === "string" && choice.startsWith("Upgrade to full access") ? "always"
							: "block";
					} else {
						decision = await ask(ctx, title, body, options);
					}
					if (decision === "block") return { block: true, reason: `Blocked by user: ${label} (${group.paths.join(", ")})` };
					if (decision === "always" || decision === "ro") {
						// #1: fresh read-modify-write — the dialog await above is exactly where
						// another console could have written; never save a pre-dialog snapshot.
						updateGuardState(s => {
							if (decision === "always") {
								for (const p of savable) if (!s.allowedPaths.includes(p)) s.allowedPaths.push(p);
								// upgrade: drop read-only grants now covered by a full grant
								s.readOnlyPaths = s.readOnlyPaths.filter((r) => !s.allowedPaths.some((a) => grantCovers(a, r)));
							} else {
								for (const p of savable) if (!s.readOnlyPaths.includes(p)) s.readOnlyPaths.push(p);
							}
						});
						if (decision === "always") {
							ctx.ui.notify(group.kind === "ro"
								? `Upgraded to full access (was read-only): ${savable.join(", ")}`
								: isWrite
									? `Always allowed (full access): ${savable.join(", ")}`
									: `Full access granted (reads AND writes): ${savable.join(", ")}`, "info");
						} else {
							ctx.ui.notify(`Read-only granted: ${savable.join(", ")} (reads free, writes still ask)`, "info");
						}
					}
				}
			}
		}

		// ── 2. git push guard ──
		if (state.pushGuardEnabled && event.toolName === "bash") {
			const command = (event.input.command as string) ?? "";
			// `git -C <dir> push` and `git -c k=v push` are real forms; the plain `git\s+push` regex missed both,
			// which is another way past this dialog.
			const pushRe = /\bgit(?:\s+-C\s+\S+|\s+--git-dir=\S+|\s+--work-tree=\S+|\s+-c\s+\S+)*\s+push\b/g;
			if (pushRe.test(command)) {
				const flagged: string[] = [];
				for (const m of command.matchAll(pushRe)) {
					const segment = command.slice(m.index + m[0].length).split(/&&|\|\||;|\|/)[0] ?? "";
					for (const t of await pushTargets(cwd, segment)) {
						if (PROTECTED_BRANCHES.has(t) && !state.allowedBranches.includes(t) && !flagged.includes(t)) {
							flagged.push(t);
						}
					}
					// `--all` / `--mirror` push protected branches without naming one.
					if (pushFlagsAllBranches(segment) && !flagged.includes(ALL_BRANCHES_MARKER)) flagged.push(ALL_BRANCHES_MARKER);
				}
				if (flagged.length > 0) {
					const label = `git push → ${flagged.join(", ")}`;
					// Unattended: auto-reject instead of showing a dialog that would hang forever.
					if (ss.unattendedMode) return { block: true, reason: `Unattended mode (user is away): push to protected branch auto-rejected (${label}). Commit locally on a feature branch instead and note it in your final report.` };
					const body = `Branches: ${flagged.join(", ")}\nCommand:  ${command}`;
					const decision = await ask(
						ctx,
						"🔒 Push to protected branch",
						body,
						["Allow once", "Always allow these branches (saved)", "No — block"],
					);
					if (decision === "block") return { block: true, reason: `Blocked by user: ${label}` };
					if (decision === "always") {
						// #1: fresh RMW (a dialog await happened above)
						updateGuardState(s => { for (const b of flagged) if (!s.allowedBranches.includes(b)) s.allowedBranches.push(b); });
						ctx.ui.notify(`Always allowed push to: ${flagged.join(", ")}`, "info");
					}
				}
			}
		}

		return undefined;
	});

	// ── planning mode + unattended mode: frame(s) on every user message (full rules live in the command injections) ──
	pi.on("input", async (event, ctx) => {
		if (event.source === "extension" || event.text.startsWith("/")) return { action: "continue" };
		const ss = loadSessionState(ctx.sessionManager.getSessionId());
		const frames: string[] = [];
		if (ss.planMode) {
			if (planStyleOf(ss) === "tui") {
				// #16: the console plan travels WITH the frame (compact: steps only). The user is
				// watching the live panel while the model drafts, so the model and the human are always
				// looking at the same rows — and a compaction cannot lose the plan.
				const doc = consolePlanOf(ss);
				frames.push(doc
					? `[PLAN MODE] Console plan mode is on — ${planLabel(ss)}. Do NOT implement anything: draft with plan_doc (it is not blocked; every file write is). /plan view lets the user edit it by hand, /plan approve to implement, /plan reject [reason] to revise.\n\n${renderPlanText(doc, { heading: "PLAN", compact: true, maxSteps: 40 })}`
					: `[PLAN MODE] Console plan mode is on but no plan document is bound (state was cleared). Recreate it: /plan tui [task], or add steps now with plan_doc action=add. Do NOT implement anything.`);
			} else {
				const file = ss.planFile ?? "(no plan file bound — run /plan on)";
				frames.push(`[PLAN MODE] Planning mode is on. Refine the plan at ${file} only; do not implement anything else. /plan approve to finish.`);
			}
		} else if (ss.planPaused) {
			// #9: injected on EVERY user message, not just the /plan pause notice — the whole point of
			// pausing is that side work happens in this same console, and a model that still believed it
			// was planning would refuse writes the guard now (correctly) allows. The frame and the guard
			// always agree because both read the same flag.
			frames.push(planPausedFrame(ss));
		} else if (planExecutingOf(ss)) {
			// #16: an APPROVED console plan keeps its checklist in every message for the whole
			// implementation, so "which plan am I working through" survives a long turn or a compaction.
			const f = planExecutingFrame(ss);
			if (f) frames.push(f);
		}
		if (ss.unattendedMode) {
			frames.push("[UNATTENDED MODE] The user is away and wants you to do as much useful work as possible without waiting for input. Any request for permission, confirmation or a decision will be AUTO-REJECTED — never block on one; pick the safest reasonable option, state your assumption, and collect all such decisions in a \"Decisions made while unattended\" section of your final report. When you run out of safe work, end your turn with a summary instead of waiting.");
		}
		if (frames.length === 0) return { action: "continue" };
		return {
			action: "transform",
			text: `${frames.join("\n\n")}\n\nUser message:\n${event.text}`,
		};
	});

	// ── /plan command ──
	pi.registerCommand("plan", {
		description: "Planning mode: /plan on|tui|file [task] | pause | resume | off | exit | approve [file] | implement <file> | reject [reason] | view | import <file> | export [file] | default file|tui | wrap on|off",
		handler: async (args, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			const ss = loadSessionState(sid);
			const [cmd, ...rest] = (args ?? "").trim().split(/\s+/);
			const target = rest.join(" ");

			// #16: which style a NEW plan uses. An existing plan's style always wins — a paused console
			// resumes the plan it suspended, whatever kind it was — otherwise the machine default from
			// guard-state (/plan default tui). Same helper the backlog row uses, so both entry points mean
			// the same thing by construction.
			const styleForNewPlan = (): PlanStyle => planStyleForNewPlan(ss, loadGuardState().planStyleDefault);

			/**
			 * #16: start or resume planning in a chosen style. One function for /plan on, /plan tui and
			 * /plan file so the two modes cannot drift: both bind their plan, both arm the guard through
			 * the same transition, both end with the finish_plan reminder — only the plan object and the
			 * wording differ.
			 */
			const startPlanning = async (style: PlanStyle, task: string): Promise<void> => {
				const resumed = planFlagOf(ss) === "paused";
				// #23: a FRESH console start with an archive offers to bring the archived plan back as the
				// current one (the old answer was "/plan import last"). Only in a real TUI, and never while
				// resuming — resume already keeps its own plan.
				if (style === "tui" && !resumed && ctx.hasUI && retiredPlansOf(ss).length > 0) {
					const pick = retiredPlansOf(ss)[0]!;
					const pp = planProgress(pick);
					const label = `↩️ Bring back "${(pick.title || "untitled").slice(0, 50)}" (${pp.done}/${pp.total} settled)`;
					const choice = await ctx.ui.select(
						`An archived plan exists: "${pick.title || "untitled"}" (${pp.done}/${pp.total} steps settled). Start fresh, or bring it back as the current plan?`,
						["🆕 Start a fresh plan", label],
					);
					if (choice === label) {
						updateSessionState(sid, s => {
							// Bringing it back removes it from the archive: it is the live plan again.
							const rest = retiredPlansOf(s).filter((d) => d !== pick);
							s.planDocHistory = rest;
							s.planDocPrevious = rest[0] ?? null;
							s.planDoc = pick;
							s.planStyle = "tui";
							s.planFile = null;
							applyPlanTransition(s, "on");
						});
						applyTitle(ctx);
						verifyPlanFlag(ctx, sid, "on");
						refreshPlanPanel(ctx);
						ctx.ui.notify(`📋 Brought back the archived plan "${pick.title || "untitled"}" — it is the live plan again (all its steps are settled; add the ones you missed). /plan view to edit.`, "info");
						pi.sendUserMessage(`${consolePlanningRulesText(pick, { task: task || undefined })} ${finishPlanReminder()}`, { deliverAs: "followUp" });
						return;
					}
				}
				// #22: the finished plan this start archived, if any — reported after the write lands.
				// A holder object, not a plain let: TypeScript narrows a `let x: T | null = null` that is only
				// assigned inside a callback back to `null` at the read site.
				const retired: { doc: PlanDoc | null; file?: string | null } = { doc: null };
				const saved = updateSessionState(sid, s => {
					s.planStyle = style;
					// #22: bind BEFORE the transition, because the bind rule reads the CURRENT flag: a paused
					// console keeps the plan it suspended (resume never retires, whatever the step statuses
					// say), and only a FRESH start may retire the finished checklist it found.
					const bound = style === "tui"
						? bindConsolePlanForStart(s, { task, title: task.slice(0, 80) })
						: null;
					applyPlanTransition(s, "on");
					if (style === "tui") {
						// Console mode binds a document immediately, even with no task: session-state.ts reads
						// "tui style but no document" as a broken plan and drops planning mode, so an empty
						// /plan tui must still have something to draft into.
						s.planDoc = bound!.doc;
						if (bound!.retired) {
							pushRetiredPlan(s, bound!.retired);
							retired.doc = bound!.retired;
						}
						s.planFile = null; // no pin: in console mode there is no exempt file, on purpose
					} else if (!s.planFile) {
						s.planFile = defaultPlanFile(ctx.cwd);
						fs.mkdirSync(path.dirname(s.planFile), { recursive: true });
					}
				});
				ss.planFile = saved.planFile; // the messages below quote what is actually bound
				ss.planDoc = saved.planDoc;
				// #23: also write the retired plan into the project as markdown, so the history cap (and the
				// 30-day state prune) cannot lose it. Best-effort — a failed write never blocks the start.
				const retiredFile = retired.doc ? archivePlanToDisk(ctx.cwd, retired.doc) : null;
				retired.file = retiredFile;
				applyTitle(ctx);
				verifyPlanFlag(ctx, sid, "on"); // #1/#9 mirror of the ON side (backlog #11)
				refreshPlanPanel(ctx); // #16: the console-plan panel appears together with the plan
				if (style === "tui") {
					// #22: say out loud what happened to the plan that was sitting here when you got back — in the
					// SAME status line as the mode message. An info notify is ONE status slot: a second one landing
					// in the same tick gets no frame of its own (the press test watched the mode message appear and
					// the retirement vanish before the model's turn even started). The retirement is the surprising
					// half, so it rides along instead of competing for the slot.
					// #22: say what happened to the plan that was sitting here. It goes in the transcript
					// message (durable, and it reads the same to the human and to the model) rather than only
					// in a status line: a status painted just before the console starts its agent turn can be
					// cleared before it ever gets a frame — press s watched the FIRST start's status paint and
					// this one vanish. The model also needs the fact: the retired checklist is not this plan.
					const retiredLine = retired.doc
						? `🗂 The plan previously planned in this console ("${retired.doc.title || "untitled"}", ${planProgress(retired.doc).done}/${planProgress(retired.doc).total} steps settled) has been RETIRED so this one starts fresh. It is archived, not this plan: you cannot reach it with plan_doc, and I can read it with /plan view last or save it with /plan export last.${retired.file ? ` A permanent copy is at ${path.relative(ctx.cwd, retired.file) || retired.file}.` : ""}`
						: "";
					// No separate notify for it: measured in press s, a status line raised here never gets a
					// frame (the console is about to start its turn), so a second message would be dead code
					// that looks like it works. The fact is in the transcript line below, and /plan status
					// repeats it.
					ctx.ui.notify(resumed
						? `📋 Console planning RESUMED — ${planLabel(saved)}. Writes are blocked again. /plan view to edit the plan by hand.`
						: `📋 CONSOLE plan mode ON — the plan lives here in the TUI (a live panel above the editor), not in a file. Reads/search stay free, every write is blocked. /plan view edits it; /plan approve implements it.`, "info");
					pi.sendUserMessage(
						// The retirement sentence leads: it is the surprising part of this start.
						`${retiredLine}${consolePlanningRulesText(saved.planDoc ?? null, { resumed, task: task || undefined })} ${finishPlanReminder()}`,
						{ deliverAs: "followUp" },
					);
					return;
				}
				ctx.ui.notify(resumed
					? `📋 Planning mode RESUMED — plan file: ${saved.planFile}. Only that file may be written again.`
					: `📋 Planning mode ON — plan file: ${saved.planFile}. Reads and web search stay free; all other writes are blocked. (/plan tui plans in the TUI instead — no file.)`, "info");
				const rules = resumed
					? planningResumeText(saved.planFile ?? "the plan file")
					: planningRulesText(saved.planFile ?? "the plan file");
				pi.sendUserMessage(
					task
						? `${rules} Your task: ${task} — ${resumed ? "revise the plan for it" : "draft the plan for it"} now. ${finishPlanReminder()}`
						: `${rules} Wait for my task, then draft the plan. ${finishPlanReminder()}`,
					{ deliverAs: "followUp" },
				);
			};

			switch (cmd) {
				case "status": {
					// #1: the raw on-disk state is still cross-checkable — but only when it is ASKED for.
					// Your report was "plan status didn't seem to work", and press showed why: the JSON dump is
					// 26 rows on a plan with a 90-line Brief, the status slot scrolls its own body, and the head of
					// the answer (the mode line, the counts) is pushed above the viewport before you can read it.
					// So the default answer is the summary a person pressing /plan status is after, and the byte-for-byte
					// disk state lives behind `raw`.
					const wantRaw = /^(raw|json|dump)$/i.test(target.trim());
					const file = sessionStateFile(sid);
					let raw = "(no state file yet)";
					try { raw = fs.readFileSync(file, "utf8"); }
					catch { /* missing */ }
					const doc = consolePlanOf(ss);
					const p = doc ? planProgress(doc) : null;
					const briefRows = doc?.brief ? doc.brief.split("\n").filter((x) => x.trim()).length : 0;
					ctx.ui.notify(
						[
							`Planning mode: ${planStatusLine(ss)}`,
							// The counts first, because that is the question a person pressed the command to ask.
							...(p && doc
								? [`${doc.title || "untitled"} — ${p.total} rows: ${p.open} open · ${p.doing} doing · ${p.done} done${p.dropped ? ` · ${p.dropped} dropped` : ""} · revision ${doc.revised}`]
								: []),
							...(doc?.task ? [`task: ${doc.task}`] : []),
							// #22: the archive is named where you would otherwise wonder about it.
							...(retiredPlanOf(ss) ? (() => { const r = retiredPlanOf(ss)!; const rp = planProgress(r); const n = retiredPlansOf(ss).length; return [`Archived plan: "${r.title || "untitled"}" (${rp.done}/${rp.total} settled)${n > 1 ? ` — ${n} in the history` : ""}, also under .pi/plans/ — /plan view last [n] reads it, /plan export last [n] [file] saves it.`]; })() : []),
							// #23: same for the document half of the live plan — /plan status is where you look when
							// you can see a plan exists but not what is in it.
							...(doc?.brief && briefRows
								? [`Brief: ${briefRows} lines of markdown (${doc.brief.length} characters) — /plan view → Brief renders it; /plan brief <file> replaces it, "/plan brief clear" removes it.`]
								: []),
							wantRaw
								? `state file: ${file} (${raw.length} characters):\n${raw}`
								: `state file: ${file} (${raw.length} characters on disk) — "/plan status raw" prints the bytes as stored`,
						].join("\n"),
						"info",
					);
					break;
				}

				case "on": {
					// #9: the transition table decides, this handler only delivers. PAUSED + /plan on
					// is a RESUME (same plan, same style) — a paused console has no reason to start a second
					// plan behind the one it just suspended.
					const t = planTransition(ss, "on");
					if (!t.changed) {
						if (target) {
							ctx.ui.notify("Already in planning mode — sending your task.", "info");
							pi.sendUserMessage(target, { deliverAs: "followUp" });
						} else {
							ctx.ui.notify(t.reason, "info");
						}
						break;
					}
					startPlanning(styleForNewPlan(), target);
					break;
				}

				// #16: the two spellings of one command. `tui`/`console` is the TUI-native plan (a live
				// document edited with /plan view, no markdown anywhere); `file`/`md` is the original pinned
				// .md. Both override the machine default, and neither replaces a plan already in play in the
				// other style — switching style mid-plan is a decision the user should make on purpose.
				case "tui":
				case "console": {
					if (planFlagOf(ss) === "on" && planStyleOf(ss) !== "tui") {
						ctx.ui.notify(`Already planning in FILE mode (${ss.planFile ?? "plan file"}). /plan exit keeps that document, then /plan tui [task] starts a console plan — or keep going with the file.`, "warning");
						break;
					}
					if (planFlagOf(ss) === "on") {
						if (target) { ctx.ui.notify("Already in console planning mode — sending your task.", "info"); pi.sendUserMessage(target, { deliverAs: "followUp" }); }
						else ctx.ui.notify(planStatusLine(ss), "info");
						break;
					}
					await startPlanning("tui", target);
					break;
				}

				case "file":
				case "md": {
					if (planFlagOf(ss) === "on" && planStyleOf(ss) !== "file") {
						ctx.ui.notify(`Already planning with a CONSOLE plan (${planLabel(ss)}). /plan exit keeps it, then /plan file [task] pins a plan file — or keep going with the console plan.`, "warning");
						break;
					}
					if (planFlagOf(ss) === "on") {
						if (target) { ctx.ui.notify("Already in planning mode — sending your task.", "info"); pi.sendUserMessage(target, { deliverAs: "followUp" }); }
						else ctx.ui.notify(planStatusLine(ss), "info");
						break;
					}
					await startPlanning("file", target);
					break;
				}

				// #16: /plan view — read AND edit the console plan without leaving the TUI. That is the whole
				// point of console plan mode: no external editor, no file, no copy/paste round trip.
				case "view":
				case "edit":
				case "show": {
					// #22: `/plan view last` reads the RETIRED plan — the finished checklist that was moved aside
					// when a new plan started. #23: an optional index (`last 2`) walks back through the history.
					// Read-only, and it steers nothing on close: a viewer changed nothing.
					const lastView = /^(last|previous|prev|archived)(?:\s+(\d+))?$/i.exec(target.trim());
					if (lastView) {
						const idx = Math.max(1, parseInt(lastView[2] ?? "1", 10) || 1) - 1;
						const archiveCount = retiredPlansOf(ss).length;
						if (idx >= archiveCount) {
							ctx.ui.notify(archiveCount === 0
								? "No archived plan in this console yet. A plan finishes, you start a new one, and the finished checklist moves to /plan view last."
								: `Only ${archiveCount} archived plan(s) in this console — /plan view last 1 … last ${archiveCount}.`, "warning");
							break;
						}
						await openConsolePlanViewer(sid, ctx, ss, { retired: true, index: idx });
						break;
					}
					await openConsoleEditor(sid, ctx, ss);
					break;
				}

				// #23: the human's side of the brief. With a file, that markdown becomes the plan's document;
				// with no argument, the overlay opens directly on the Brief section (no Tab hunting, and a line
				// of it can be fixed there the way a step is fixed).
				case "brief": {
					if (planStyleOf(ss) !== "tui") {
						ctx.ui.notify(`The brief is part of a CONSOLE plan. This console plans with a file (${ss.planFile ?? "unbound"}) — a markdown plan file already is the document. /plan tui [task] starts a console plan if you want the live checklist with it.`, "info");
						break;
					}
					const arg = target.trim();
					if (!arg) {
						const closed = await openConsolePlanViewer(sid, ctx, ss, { section: "brief" });
						if (closed && closed.edits > 0) {
							const cur = loadSessionState(sid);
							reportPlanEdits(ctx, closed, planExecutingOf(cur)
								? "This plan is APPROVED and being implemented: re-read it with plan_doc action=show and keep going."
								: "Planning mode is still ON — do NOT implement anything.");
						}
						break;
					}
					const doc0 = consolePlanOf(ss);
					if (!doc0) { ctx.ui.notify("No console plan document is bound — /plan tui [task] creates one.", "warning"); break; }
					const clear = /^(clear|none|remove|drop)$/i.test(arg);
					let text = "";
					if (!clear) {
						const file = path.resolve(ctx.cwd, arg);
						if (!fs.existsSync(file)) { ctx.ui.notify(`No such file: ${file}\nUsage: /plan brief <path/to/markdown.md>  (or: /plan brief clear)`, "warning"); break; }
						text = fs.readFileSync(file, "utf8");
					}
					let res: PlanOpResult | null = null;
					updateSessionState(sid, s => {
						const r = applyPlanOp(s.planDoc ?? doc0, { action: "brief", text });
						res = r;
						if (r.ok) { s.planDoc = r.doc; s.planStyle = "tui"; }
					});
					const out = res as PlanOpResult | null;
					if (!out) { ctx.ui.notify("plan brief: the state write failed.", "error"); break; }
					if (!out.ok) { ctx.ui.notify(`✗ ${out.log}`, "warning"); break; }
					const lines = (loadSessionState(sid).planDoc?.brief ?? "").split("\n").filter((l) => l.trim()).length;
					ctx.ui.notify(clear
						? "🗒 Brief cleared — the plan is steps and notes again."
						: `📝 Brief set from ${arg} (${lines} lines) — /plan view, section Brief reads it rendered with tables, headings and code blocks.`, "info");
					refreshPlanPanel(ctx);
					break;
				}

				// #16: the bridge between the two styles. An old .md plan becomes an editable console plan;
				// a console plan can be published as a document when someone wants it in the repo.
				case "import": {
					const file = target ? path.resolve(ctx.cwd, target) : ss.planFile ?? defaultPlanFile(ctx.cwd);
					if (!fs.existsSync(file)) {
						ctx.ui.notify(`Plan file not found: ${file}\nUsage: /plan import [path/to/plan.md]`, "warning");
						break;
					}
					const doc = planDocFromMarkdown(fs.readFileSync(file, "utf8"), { title: path.basename(file).replace(/\.md$/i, "") });
					if (doc.steps.length === 0) {
						ctx.ui.notify(`No steps found in ${file} (expects numbered steps, "- [ ]" checkboxes or ## headings). Nothing imported.`, "warning");
						break;
					}
					const imported = updateSessionState(sid, s => { s.planDoc = doc; s.planStyle = "tui"; });
					refreshPlanPanel(ctx);
					// Named the way the human named it: `target` is what they typed ("imported-plan.md"), where the
					// resolved path is 60 characters of directories nobody asked to read on a 140-column row.
					ctx.ui.notify(`📋 Imported ${doc.steps.length} step(s) from ${target.trim() || file} into the console plan${imported.planMode ? " — live now (planning mode is ON)" : " — start with /plan tui"}. /plan view to edit it.`, "info");
					break;
				}

				case "export": {
					// #22: `/plan export last [file]` writes the ARCHIVED plan. The keyword is positional, so a file
					// genuinely named "last" is addressed as ./last.
					const exportArgs = target.trim().split(/\s+/);
					const exportLast = /^(last|previous|prev|archived)$/i.test(exportArgs[0] ?? "");
					// #23: `/plan export last [n] [file]` — a numeric second token is the history index, the
					// rest is the destination. A file genuinely named "last" is addressed as ./last.
					const hasIdx = exportLast && /^\d+$/.test(exportArgs[1] ?? "");
					const exportIdx = hasIdx ? Math.max(1, parseInt(exportArgs[1]!, 10)) - 1 : 0;
					const exportFile = (exportLast ? exportArgs.slice(hasIdx ? 2 : 1).join(" ") : target).trim();
					const doc = exportLast ? retiredPlanAt(ss, exportIdx) : consolePlanOf(ss);
					if (!doc) {
						ctx.ui.notify(exportLast
							? "Nothing to export — this console has no archived plan yet. A plan finishes, you start a new one, and the finished checklist moves to /plan view last."
							: "Nothing to export — no console plan in this console (/plan view shows what is planned).", "warning");
						break;
					}
					const file = path.resolve(ctx.cwd, exportFile || (exportLast ? ".pi/PLAN-archived.md" : defaultPlanFile(ctx.cwd)));
					try {
						fs.mkdirSync(path.dirname(file), { recursive: true });
						fs.writeFileSync(file, planDocToMarkdown(doc), "utf8");
					} catch (e) {
						ctx.ui.notify(`Export failed: ${e instanceof Error ? e.message : String(e)}`, "error");
						break;
					}
					ctx.ui.notify(exportLast
						? `📤 Archived plan "${doc.title || "untitled"}" written to ${file} (${doc.steps.length} steps). The archive itself stays read-only here — /plan view last still reads it.`
						: `📤 Console plan written to ${file} (${doc.steps.length} steps). The plan FILE is not bound — the console plan stays authoritative in this console.`, "info");
					break;
				}

				// #17: expanded step texts in the live panel (machine-global, like /plan default).
				// The panel takes no keystrokes — it is a widget, not a focusable component — so this command
				// is its only switch. The /plan view overlay has its own `w` key for the same question.
				case "wrap": {
					const want = (rest[0] ?? "").toLowerCase();
					const cur = loadGuardState().planWrap;
					if (want === "status" || want === "") {
						ctx.ui.notify(cur === undefined
							? "📋 /plan wrap is unset: the live panel TRUNCATES long step lines, /plan view WRAPS them. Set it: /plan wrap on|off. Inside /plan view, `w` toggles it for that overlay only."
							: `📋 /plan wrap is ${cur ? "ON — the panel shows long steps wrapped over several rows" : "OFF — the panel truncates them to one row"}. Inside /plan view, \`w\` toggles it for that overlay only.`, "info");
						break;
					}
					if (want !== "on" && want !== "off") {
						ctx.ui.notify("Usage: /plan wrap on|off|status", "warning");
						break;
					}
					updateGuardState(s => { s.planWrap = want === "on"; });
					// The panel re-reads state every frame, but its signature does not include this setting,
					// so an already-registered panel would keep painting with the old wrap flag.
					planPanelSignature = null;
					refreshPlanPanel(ctx);
					ctx.ui.notify(want === "on"
						? "📋 Panel lines expanded — long steps wrap over several rows (the panel shows fewer steps at once; the active step stays visible)."
						: "📋 Panel lines compact — long steps are truncated to one row again. /plan view still wraps them (w flips it there).", "info");
					break;
				}

				// #16: which style a NEW plan uses when the user does not name one (machine-global).
				case "default": {
					const want = (rest[0] ?? "").toLowerCase();
					if (want !== "tui" && want !== "file") {
						ctx.ui.notify(`Usage: /plan default tui|file (currently "${loadGuardState().planStyleDefault ?? "file"}")`, "warning");
						break;
					}
					updateGuardState(s => { s.planStyleDefault = want; });
					ctx.ui.notify(`📋 New plans default to ${want === "tui" ? "CONSOLE plan mode (live in the TUI, edited with /plan view)" : "the pinned plan file"}. /plan tui and /plan file always override this.`, "info");
					break;
				}

				// #9: PAUSE keeps the plan (and its pinned file) and suspends only the plan-file write
				// guard, so the agent can do side work without the plan being thrown away.
				case "pause": {
					const t = planTransition(ss, "pause");
					if (!t.ok) {
						ctx.ui.notify(t.reason, "warning");
						break;
					}
					if (!t.changed) { ctx.ui.notify(t.reason, "info"); break; }
					const pausedFile = ss.planFile ?? "the plan file";
					const consolePause = planStyleOf(ss) === "tui";
					updateSessionState(sid, s => { applyPlanTransition(s, "pause"); });
					applyTitle(ctx);
					verifyPlanFlag(ctx, sid, "paused");
					refreshPlanPanel(ctx);
					ctx.ui.notify(consolePause
						? `⏸ Console planning PAUSED — ${planLabel(ss)} is kept and stays editable with /plan view; writes are allowed again. /plan resume to continue planning, /plan exit to leave.`
						: `⏸ Planning mode PAUSED — plan kept at ${pausedFile}, writes allowed again. /plan resume to continue planning, /plan exit to leave.`, "info");
					// A running turn must hear about it NOW: it would otherwise keep trying to write
					// the plan file (which is no longer exempted) and get its own writes blocked.
					if (!ctx.isIdle()) pi.sendUserMessage(consolePause ? consolePausedSteer(ss) : planningPausedSteer(pausedFile), { deliverAs: "steer" });
					break;
				}

				case "resume": {
					const t = planTransition(ss, "resume");
					if (!t.ok) {
						ctx.ui.notify(t.reason, "warning");
						break;
					}
					if (!t.changed) { ctx.ui.notify(t.reason, "info"); break; }
					const saved = updateSessionState(sid, s => { applyPlanTransition(s, "resume"); });
					applyTitle(ctx);
					verifyPlanFlag(ctx, sid, "on");
					refreshPlanPanel(ctx);
					const streaming = !ctx.isIdle();
					if (planStyleOf(saved) === "tui") {
						ctx.ui.notify(`📋 Console planning resumed — ${planLabel(saved)}. Writes are blocked again until /plan approve.`, "info");
						pi.sendUserMessage(`${consolePlanningRulesText(saved.planDoc ?? null, { resumed: true })} ${finishPlanReminder()}`, { deliverAs: streaming ? "steer" : "followUp" });
						break;
					}
					ctx.ui.notify(`📋 Planning mode resumed — only ${saved.planFile ?? "the plan file"} may be written.`, "info");
					pi.sendUserMessage(`${planningResumeText(saved.planFile ?? "the plan file")} ${finishPlanReminder()}`, { deliverAs: streaming ? "steer" : "followUp" });
					break;
				}

				// #9: /plan off and /plan exit are the same transition — "exit" is the row the approval
				// dialog shows, "off" is the spelling that has always worked. Neither implements anything.
				case "off":
				case "exit": {
					const t = planTransition(ss, "exit");
					if (!t.changed) { ctx.ui.notify(t.reason, "info"); break; }
					const keptFile = ss.planFile ?? "the plan file";
					const wasPaused = planFlagOf(ss) === "paused";
					const consoleExit = planStyleOf(ss) === "tui";
					updateSessionState(sid, s => { applyPlanTransition(s, "exit"); });
					applyTitle(ctx);
					verifyPlanFlag(ctx, sid, "off");
					refreshPlanPanel(ctx);
					ctx.ui.notify(consoleExit
						? `🚪 Planning mode OFF${wasPaused ? " (it was paused)" : ""} — ${planLabel(ss)} is kept and still readable with /plan view, nothing is implemented. /plan tui to plan again.`
						: `🚪 Planning mode OFF${wasPaused ? " (it was paused)" : ""} — plan kept at ${keptFile}, nothing is implemented. /plan on to plan again.`, "info");
					if (!ctx.isIdle()) pi.sendUserMessage(consoleExit ? consoleExitedSteer(ss) : planningExitedSteer(keptFile), { deliverAs: "steer" });
					break;
				}

				case "approve": {
					if (planFlagOf(ss) !== "on") {
						ctx.ui.notify(planFlagOf(ss) === "paused" ? "Planning mode is PAUSED — /plan resume first, then approve." : "Not in planning mode. /plan on first.", "warning");
						break;
					}
					// #16: a console plan is approved from the DOCUMENT, not from a file — same dialog, same
					// four outcomes, and the implementation instruction is built from the rows the user was
					// just looking at in /plan view.
					if (planStyleOf(ss) === "tui") {
						const label = target
							? `Approved from /plan approve — the user also named ${target}; treat it as extra scope, and read the plan first with plan_doc action=show.`
							: "Approved from /plan approve — read the plan with plan_doc action=show before implementing.";
						await approveConsolePlan(sid, ctx, ss, label);
						break;
					}
					const file = target ? path.resolve(ctx.cwd, target) : ss.planFile ?? path.join(ctx.cwd, "PLAN.md");
					if (!fs.existsSync(file)) {
						ctx.ui.notify(`Plan file not found: ${file}\nUsage: /plan approve [path/to/plan.md]`, "warning");
						break;
					}
					updateSessionState(sid, s => { applyPlanTransition(s, "approve"); });
					verifyPlanFlag(ctx, sid, "off");
					applyTitle(ctx);
					refreshPlanPanel(ctx);
					ctx.ui.notify(`✅ Plan approved — starting implementation of ${file}`, "info");
					pi.sendUserMessage(implementationInstruction(file), { deliverAs: "followUp" });
					break;
				}

				case "reject": {
					if (planFlagOf(ss) !== "on") {
						ctx.ui.notify(planFlagOf(ss) === "paused" ? "Planning mode is PAUSED — reject needs an active plan. /plan resume or /plan exit." : "Not in planning mode.", "warning");
						break;
					}
					const file = ss.planFile ?? "the plan file";
					const consoleReject = planStyleOf(ss) === "tui";
					const feedback = target.trim();
					ctx.ui.notify(feedback ? `📋 Plan rejected with feedback — still in planning mode.` : `📋 Plan rejected — still in planning mode. Tell me what should change (or /plan pause / /plan exit to leave the plan waiting).`, "info");
					pi.sendUserMessage(
						consoleReject
							? `The plan is REJECTED.${feedback ? `\nUser feedback: ${feedback}` : ""} Do NOT implement anything from it. We are still in console planning mode — revise it with plan_doc (action=update / add / status / note / remove) and call finish_plan again when ready.`
							: `The plan is REJECTED.${feedback ? `\nUser feedback: ${feedback}` : ""} Do NOT implement anything from it. We are still in planning mode — tell me what should change and I’ll revise ${file}.`,
						{ deliverAs: "followUp" },
					);
					break;
				}

				case "implement": {
					if (!target) {
						ctx.ui.notify("Usage: /plan implement <path/to/plan.md>", "warning");
						break;
					}
					const file = path.resolve(ctx.cwd, target);
					if (!fs.existsSync(file)) {
						ctx.ui.notify(`Plan file not found: ${file}`, "warning");
						break;
					}
					if (ss.planMode) {
						updateSessionState(sid, s => { applyPlanTransition(s, "approve"); });
						verifyPlanFlag(ctx, sid, "off");
						applyTitle(ctx);
					}
					ctx.ui.notify(`🚀 Implementing ${file} (planning mode off)`, "info");
					pi.sendUserMessage(implementationInstruction(file), { deliverAs: "followUp" });
					break;
				}

				default:
					ctx.ui.notify("Usage: /plan on [task] | tui [task] | file [task] | pause | resume | off | exit | approve [file] | implement <file> | reject [reason] | view | import [file] | export [file] | default file|tui | wrap on|off", "warning");
			}
		},
	});

	// ── #16: CONSOLE plan mode — the plan is a live document, not a file ───────────────
	// Declared inside the extension because both need `pi` (steers / queued messages) and the
	// per-call ctx; function declarations hoist, so the /plan handler above can call them.

	/**
	 * /plan view — read AND edit the console plan inside the TUI.
	 *
	 * The component commits every keystroke straight into the session-state file (see lib/plan-view),
	 * so the plan is edited, not copied: there is nothing to save and nothing to forget. What the
	 * overlay returns on close is the list of what the user changed — and the model is told, because a
	 * model that keeps reasoning about a step the user just deleted is worse than no editor at all.
	 */
	async function openConsoleEditor(sid: string, ctx: ExtensionContext, ss: SessionState): Promise<void> {
		const closed = await openConsolePlanViewer(sid, ctx, ss);
		if (!closed) return;
		// The model is told because a model that keeps reasoning about a step the user just deleted is
		// worse than no editor at all. #8: the closing rule depends on WHICH mode the console is in —
		// /plan view also works during implementation, and telling a model mid-implementation that it may
		// not implement anything would stall the very plan the user is editing.
		if (closed.edits > 0) {
			const cur = loadSessionState(sid);
			const tail = planExecutingOf(cur)
				? "This plan is APPROVED and being implemented: re-read it with plan_doc action=show and keep going with the rows as they now are (a step the user re-opened is work to do)."
				: "Planning mode is still ON — do NOT implement anything.";
			reportPlanEdits(ctx, closed, tail);
		}
	}

	/**
	 * Open the full plan overlay on the live document and return what the user changed.
	 *
	 * Split out of /plan view (#8) because the approval dialog needs the same screen for a different
	 * reason: reviewing a plan before approving it. Only the CALLER decides whether the edits become a
	 * "you changed the plan, don't implement yet" steer or the instruction the implementation starts
	 * from, so this function never sends a message of its own.
	 *
	 * Returns null when nothing could be opened (no plan bound, or no real TUI — those paths notify).
	 */
	/**
	 * Where the overlay reads its document from, and what it is allowed to do with it. Three callers use
	 * this shape (#47): the live console plan (editable), the archived one (read-only, finished), and the
	 * ask_user dialog over the live plan (read-only, because its edits would go unreported to the model).
	 */
	interface PlanViewSource {
		/** Fresh read of the authoritative document; null = there is nothing to show any more. */
		getDoc(): PlanDoc | null;
		/** Commit one operation, or refuse it with a reason the overlay prints. */
		apply(op: PlanOp): PlanOpResult;
		/** Present = read-only overlay, and this is the sentence explaining why. */
		readOnlyHint?: string;
		/** #47: what this document IS (the header label). Defaults to the editable/archived wording. */
		heading?: string;
		/** #47: the second hint row in a read-only overlay. Defaults to the archived-plan wording. */
		readOnlyFooter?: string;
		/** Shown when getDoc() has nothing (no plan bound, file deleted, …). */
		emptyMessage: string;
	}

	/**
	 * The overlay itself, over any source. Split out of openConsolePlanViewer (#47) so a second caller can
	 * show the same screen for a different reason without a second copy of the panel dance below.
	 */
	async function openPlanOverlay(ctx: ExtensionContext, source: PlanViewSource, opts: { section?: PlanSection } = {}): Promise<PlanEditorClose | null> {
		const doc = source.getDoc();
		if (!doc) {
			ctx.ui.notify(source.emptyMessage, "warning");
			return null;
		}
		if (!ctx.hasUI || typeof ctx.ui.custom !== "function") {
			// print / rpc mode: the same document as plain text rather than a dead key handler.
			ctx.ui.notify((source.readOnlyHint ? [`🗂 read-only view — ${source.readOnlyHint}`] : []).concat(planPlainLines(doc)).join("\n"), "info");
			return null;
		}
		// Backlog #15 (measured in .pi/press raw-t.log): with the overlay open, the panel header, its hint row
		// and its step rows were painted IN THE SAME FRAME as the overlay's own rows — the plan was on screen
		// twice, one above the other. The panel exists to show the plan when you are NOT looking at it; while
		// you are, it is a duplicate that eats rows the overlay needs. #1 turned that into one ref-counted
		// helper so a NESTED modal (the approval dialog's 👀 review) cannot show or hide it out of turn.
		const resumePanel = suspendPlanPanel(ctx);
		const closed = await ctx.ui.custom<PlanEditorClose>(
			(_tui, theme, _kb, done) => createPlanEditor(
				{ getDoc: source.getDoc, apply: source.apply, notify: (m) => ctx.ui.notify(m, "info") },
				theme as PlanEditorTheme,
				done,
				// #17: the overlay reads the same preference, but the OTHER way round — unset means wrap
				// here, because opening /plan view is a decision to read the plan properly.
				// #23: the FULL theme, not just fg — the brief is rendered by pi's Markdown component, which
				// wants style()/bold()/italic()/highlight() too. A narrowed theme would silently lose bold headings.
				{
					wrap: loadGuardState().planWrap ?? true,
					...(source.readOnlyHint ? { readOnly: true, readOnlyHint: source.readOnlyHint } : {}),
					...(source.heading ? { heading: source.heading } : {}),
					...(source.readOnlyFooter ? { readOnlyFooter: source.readOnlyFooter } : {}),
					...(opts.section ? { section: opts.section } : {}),
				},
			),
		).finally(resumePanel); // even a dialog that throws must hand the panel back
		return closed ?? null;
	}

	async function openConsolePlanViewer(sid: string, ctx: ExtensionContext, ss: SessionState, view: { retired?: boolean; section?: PlanSection; index?: number } = {}): Promise<PlanEditorClose | null> {
		// #22: two documents, one viewer. Without `retired` this is the live plan (editable, and its edits
		// are reported to the model by the caller). With it, it is the ARCHIVED plan: read-only, and the
		// host's apply refuses instead of writing — a viewer must not be able to touch the checklist of a
		// plan that already ran, and it must never touch the live plan behind it.
		const archived = view.retired === true;
		const source: PlanViewSource = archived
			? {
				getDoc: () => retiredPlanAt(loadSessionState(sid), view.index ?? 0),
				apply: () => ({ ok: false, doc: retiredPlanAt(loadSessionState(sid), view.index ?? 0) ?? newPlanDoc(), log: "an archived plan is read-only", reason: "read-only" }),
				readOnlyHint: "this plan is finished and kept for reference. /plan export last [file] saves a copy of it.",
				emptyMessage: "No archived plan in this console yet. A finished plan is archived when you start planning again — /plan status shows what is archived.",
			}
			: {
				getDoc: () => consolePlanOf(loadSessionState(sid)),
				apply: (op) => {
					// Read-modify-write against the CURRENT document: the agent can land a plan_doc call
					// between two keystrokes, and writing a snapshot back would roll that call over — the
					// same rule every other state write in these extensions follows.
					let res: PlanOpResult | null = null;
					updateSessionState(sid, s => {
						const r = applyPlanOp(s.planDoc ?? newPlanDoc(), op);
						res = r;
						if (r.ok) { s.planDoc = r.doc; s.planStyle = "tui"; }
					});
					return res ?? { ok: false, doc: consolePlanOf(loadSessionState(sid)) ?? newPlanDoc(), log: "state write failed", reason: "state write failed" };
				},
				emptyMessage: "No console plan in this console. /plan tui [task] starts one; /plan status shows a pinned plan file.",
			};
		return openPlanOverlay(ctx, source, { ...(view.section ? { section: view.section } : {}) });
	}

	/**
	 * #47: the read-only view of a pinned plan FILE, for the ask_user dialog. The file is the human's
	 * document — the overlay shows it, it never writes it (that is what an editor is for, and the model is
	 * the only writer of the console plan).
	 */
	function planFileSource(file: string): PlanViewSource {
		const read = (): PlanDoc | null => {
			try {
				const md = fs.readFileSync(file, "utf8");
				return md.trim() ? planDocFromMarkdown(md, { title: `📄 ${path.basename(file)}` }) : null;
			} catch {
				return null;
			}
		};
		return {
			getDoc: read,
			apply: () => ({ ok: false, doc: read() ?? newPlanDoc(), log: "a plan FILE is read-only here — edit the markdown itself", reason: "read-only" }),
			readOnlyHint: `the plan is the markdown file ${file} — edit it there. /plan view shows the console plan, which is a different thing.`,
			heading: "📄 plan file (read-only)",
			readOnlyFooter: "esc goes back to the question · edit the markdown file itself to change it",
			emptyMessage: `The plan file ${file} is missing or empty — nothing to read.`,
		};
	}

	/**
	 * #47: what the ask_user dialog may do with the plan — see lib/plan-seam.ts for why this is a global
	 * and not an import. Live plan first, then the archive, then a pinned plan file: the dialog offers the
	 * row whenever ANY of them exists, and `open` shows the same one the row was offered for.
	 */
	setPlanSeam({
		hasPlan: (ctx) => {
			const ss = loadSessionState(ctx.sessionManager.getSessionId());
			if (consolePlanOf(ss) || retiredPlanOf(ss)) return true;
			const file = ss.planFile;
			if (!file) return false;
			try {
				return fs.readFileSync(file, "utf8").trim().length > 0;
			} catch {
				return false;
			}
		},
		open: async (ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			const ss = loadSessionState(sid);
			if (consolePlanOf(ss)) {
				// Read-only, and it says why: an edit made from inside a dialog would never be reported to the
				// model, which is the one thing the approval dialog's review row DOES do.
				return openPlanOverlay(ctx, {
					getDoc: () => consolePlanOf(loadSessionState(sid)),
					apply: () => ({ ok: false, doc: consolePlanOf(loadSessionState(sid)) ?? newPlanDoc(), log: "read-only from a dialog — /plan view (with no question on screen) is the editable one", reason: "read-only" }),
					readOnlyHint: "this question is still open, so the plan is shown read-only — close the dialog and use /plan view to edit it.",
					heading: "📋 current plan (read-only here)",
					readOnlyFooter: "esc goes back to the question · /plan view with no dialog up is the editable one",
					emptyMessage: "The plan went away while this dialog was open — /plan status says what is bound now.",
				});
			}
			if (retiredPlanOf(ss)) return openConsolePlanViewer(sid, ctx, ss, { retired: true });
			if (ss.planFile) return openPlanOverlay(ctx, planFileSource(ss.planFile));
			ctx.ui.notify("No plan to read — no console plan, no archive, and no plan file is bound in this console.", "warning");
			return null;
		},
	});

	/** The one place a user's hand-edits are reported to the model. `tail` is the rule that differs
	 *  per caller: still-planning vs. approved-and-now-implementing. */
	function reportPlanEdits(ctx: ExtensionContext, closed: PlanEditorClose, tail: string): void {
		const text = [
			`PLAN EDITED BY THE USER in the plan viewer (console plan — these are the rows they changed; the plan on disk is authoritative now):`,
			...closed.summary.map((l) => `  - ${l}`),
			`Do not work from the copy you drafted earlier: plan_doc action=show re-reads the current plan. ${tail}`,
		].join("\n");
		pi.sendUserMessage(text, { deliverAs: ctx.isIdle() ? "followUp" : "steer" });
	}

	/**
	 * The console-plan approval: one flow for both /plan approve and finish_plan. Same four outcomes
	 * as the file mode (approve / keep / pause / exit) and the same rule that only the exact Approve
	 * row starts implementation — the difference is that the instruction is built from the document the
	 * user was just looking at, so "approved" and "what the model was told" are the same rows.
	 */
	async function approveConsolePlan(sid: string, ctx: ExtensionContext, ss: SessionState, summary: string): Promise<string> {
		const doc = consolePlanOf(ss);
		if (!doc) return "No console plan is bound in this console — nothing to approve. /plan tui [task] starts one.";
		if (doc.steps.length === 0) return "The console plan has no steps yet. Add them (plan_doc action=add), then call finish_plan again. Do NOT implement anything.";
		if (ss.unattendedMode) return "Plan approval was auto-rejected (user is away, unattended mode). Do NOT call finish_plan again while unattended mode is active and do NOT implement. End your turn with a concise summary of the plan so the user can approve when back.";
		if (!ctx.hasUI) {
			ctx.ui.notify(planPlainLines(doc).join("\n"), "info");
			return "No interactive UI available to run the approval dialog. The plan stays UNAPPROVED — do NOT implement. The user can run /plan approve in the TUI.";
		}
		// #16: the approval popup was the complaint — a 14-line preview inside a select list is a summary,
		// not a review. 👀 opens the SAME full-screen plan the /plan view command opens (every row, wrapped,
		// pageable, editable) and then this dialog re-appears over whatever the user changed. The four
		// outcome strings are untouched, so "only Approve implements" and the press scenarios still hold.
		let current = doc;
		const reviewedEdits: string[] = [];
		// #1: the dialog needs the rows the panel would otherwise take. The question already shows the plan,
		// so the panel is the same plan twice (the #15 lesson) AND — at up to 12 rows — it competes with the
		// dialog, which is what pushed the outcome rows off the bottom. Ref-counted, so the 👀 review nested
		// here can suspend/restore without showing the panel behind the still-open dialog.
		const resumePanel = suspendPlanPanel(ctx);
		let outcome: AskOutcome;
		try {
			for (;;) {
				// #1: the question is built to FIT the terminal (the preview shrinks, then the summary). pi's
				// selector does not scroll its title, so a preview that outgrows the screen pushes the outcome
				// rows — 👀 included — off the bottom. Re-read the size each trip: the dialog can be resized.
				outcome = await askWithOther(ctx, {
					question: consoleApprovalQuestion(current, summary, {
						rows: process.stdout?.rows || 24,
						columns: process.stdout?.columns || 80,
						maxPreviewSteps: 14,
						reviewedCount: reviewedEdits.length,
					}),
					options: [PLAN_APPROVE, PLAN_KEEP, PLAN_PAUSE, PLAN_EXIT, PLAN_REVIEW],
					otherLabel: PLAN_KEEP,
					answerTitle: "✏️ What should change in the plan?",
					answerPlaceholder: "e.g. drop step 3, split step 5, use SQLite instead of JSON…",
					backLabel: "back to Approve / Keep planning / Pause / Exit",
				});
				if (!(outcome.kind === "option" && outcome.text === PLAN_REVIEW)) break;
				const closed = await openConsolePlanViewer(sid, ctx, loadSessionState(sid));
				if (closed && closed.edits > 0) reviewedEdits.push(...closed.summary);
				// The review is the CURRENT document, not the one drafted earlier: a user who drops step 3 here
				// must not be able to approve a plan that still lists it.
				current = consolePlanOf(loadSessionState(sid)) ?? current;
			}
		} finally {
			resumePanel(); // #1: the live panel comes back once the approval dialog is done (throw or not)
		}
		if (outcome.kind === "option" && outcome.text === PLAN_APPROVE) {
			const saved = updateSessionState(sid, s => { applyPlanTransition(s, "approve"); });
			verifyPlanFlag(ctx, sid, "off");
			applyTitle(ctx);
			refreshPlanPanel(ctx);
			const approved = saved.planDoc ?? current;
			const rem = planProgress(approved).remaining.length;
			ctx.ui.notify(`✅ Console plan approved — implementing ${rem} remaining step(s). Live progress in the panel above the editor.`, "info");
			// Same as the file mode (#10): the instruction goes into the tool result so the model
			// implements in the SAME turn instead of getting a stale queued duplicate later.
			// #8: rows the user hand-edited DURING the review ride along with it — they are already in the
			// plan above, but naming them is what stops the model treating them as noise to re-litigate.
			const instruction = implementationInstructionFromDoc(approved);
			return reviewedEdits.length
				? `${instruction}\n\nRows the USER changed while reviewing this plan (already reflected above — do not re-argue them):\n${reviewedEdits.map((l) => `  - ${l}`).join("\n")}`
				: instruction;
		}
		if (outcome.kind === "option" && outcome.text === PLAN_PAUSE) {
			updateSessionState(sid, s => { applyPlanTransition(s, "pause"); });
			verifyPlanFlag(ctx, sid, "paused");
			applyTitle(ctx);
			refreshPlanPanel(ctx);
			ctx.ui.notify(`⏸ Console planning PAUSED — ${planLabel(loadSessionState(sid))} is kept and still editable with /plan view; writes are allowed again for a side task.`, "info");
			return `The user PAUSED planning mode: ${planLabel(loadSessionState(sid))} is kept but unapproved and the write guard is off, so they can work on something else. Do NOT implement the plan, do NOT call plan_doc to rebuild it, and do NOT call finish_plan again. End your turn now and tell the user to run /plan resume when they want the plan back.`;
		}
		if (outcome.kind === "option" && outcome.text === PLAN_EXIT) {
			updateSessionState(sid, s => { applyPlanTransition(s, "exit"); });
			verifyPlanFlag(ctx, sid, "off");
			applyTitle(ctx);
			refreshPlanPanel(ctx);
			ctx.ui.notify(`🚪 Planning mode EXITED — ${planLabel(loadSessionState(sid))} is kept as a document (readable with /plan view), nothing implemented. /plan tui to plan again.`, "info");
			return `The user EXITED planning mode: the console plan is kept as a document but it is NOT approved. Do NOT implement it and do NOT call finish_plan or plan_doc again. Summarize it briefly, end your turn, and wait for a new instruction.`;
		}
		if (outcome.kind === "custom") {
			pi.sendUserMessage(
				`The plan is REJECTED.\nUser feedback: ${outcome.text}\n\nDo NOT implement anything from it. We are still in console planning mode — revise it with plan_doc (action=update / add / status / note / remove) and call finish_plan again when ready.`,
				{ deliverAs: "followUp" },
			);
			ctx.ui.notify("📋 Feedback queued — revising the console plan.", "info");
			return "Plan rejected with user feedback (queued as your next message). Do NOT implement. End your turn now; when the feedback arrives, revise the plan with plan_doc and call finish_plan again.";
		}
		return "The user wants to keep planning. Do NOT implement. Wait for their feedback, revise the console plan with plan_doc, and call finish_plan again when ready.";
	}

	/** params → PlanOp, rejecting the shapes that cannot mean anything (missing id, empty text, …). */
	function planOpFromParams(p: {
		action: string;
		title?: string; task?: string; text?: string; note?: string;
		id?: number; status?: "open" | "doing" | "done" | "dropped";
		after?: number; kind?: "decision" | "constraint" | "open"; index?: number;
	}): PlanOp | null {
		switch (p.action) {
			case "set": return p.title !== undefined || p.task !== undefined ? { action: "set", title: p.title, task: p.task } : null;
			case "add": return p.text?.trim() ? { action: "add", text: p.text, ...(p.after !== undefined ? { after: p.after } : {}) } : null;
			case "update": return p.id !== undefined ? { action: "update", id: p.id, text: p.text, note: p.note } : null;
			case "status": return p.id !== undefined && p.status ? { action: "status", id: p.id, status: p.status } : null;
			case "cycle": return p.id !== undefined ? { action: "cycle", id: p.id } : null;
			case "reorder": return p.id !== undefined ? { action: "reorder", id: p.id, after: p.after ?? null } : null;
			case "remove": return p.id !== undefined ? { action: "remove", id: p.id } : null;
			case "note": return p.kind && p.text?.trim() ? { action: "note", kind: p.kind, text: p.text } : null;
			case "unnote": return p.kind && p.index !== undefined ? { action: "unnote", kind: p.kind, index: p.index } : null;
			case "editNote": return p.kind && p.index !== undefined && p.text?.trim() ? { action: "editNote", kind: p.kind, index: p.index, text: p.text } : null;
			// #23: whole-body on purpose. An empty text is a LEGAL op here (it clears the brief), which is why
			// this case checks `!== undefined` and not `p.text?.trim()` like the other text ops.
			case "brief": return p.text !== undefined ? { action: "brief", text: p.text } : null;
			case "reset": return { action: "reset" };
			default: return null;
		}
	}

	// ── plan_doc tool: the model's pen on the live plan ──
	pi.registerTool({
		name: "plan_doc",
		label: "plan_doc",
		description:
			"Read/modify the CONSOLE plan (console plan mode) — the live TUI plan, instead of writing a plan file. " +
			"Actions: set(title,task) · add(text,after?) · update(id,text,note) · status(id,status) · cycle(id) · " +
			"reorder(id,after) · remove(id) · note(kind,text) · unnote(kind,index) · editNote(kind,index,text) · brief(text) · reset · show. " +
			"Only works while this console is in console planning mode (or is implementing an approved console plan); it never writes files.",
		promptSnippet: "plan_doc(action, …) — build the live console plan (steps, decisions, constraints) while console planning mode is on",
		promptGuidelines: [
			"plan_doc is the plan editor for CONSOLE plan mode (no plan file exists in that mode) — the plan is a live document the user watches above the editor and edits with /plan view, so every step you add is instantly visible to them.",
			"Steps have STABLE ids (#3 stays #3 through adds, removals and reorders) — always address a step by its id, never by its position.",
			"Actions: set(title?,task?) · add(text,after?) · update(id,text?,note?) · status(id,open|doing|done|dropped) · cycle(id) · reorder(id,after?) · remove(id) · note(kind:decision|constraint|open,text) · unnote(kind,index) · editNote(kind,index,text) · brief(text) — a markdown body the user reads rendered · reset · show. Note indexes are 0-based.",
			"A step is one line you can point at; the brief is the document behind the steps — background, an approach, a comparison table, the API shape in a fenced block. Write it once you know what you are doing: it is the half the user reads in /plan view (section Brief) and the half an approved implementation follows, so a table there is worth more than three steps saying the same thing.",
			"Prefer status=dropped over remove: \"we are not doing step 3\" is a planning decision worth keeping visible to the user.",
			"Every result returns the current plan — build on that, keep step texts to one short line each, and record the reasoning too: decisions say what was chosen and why, constraints the limits an implementation must honor, open the questions the human still has to answer.",
		],
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("set"), Type.Literal("add"), Type.Literal("update"), Type.Literal("status"),
				Type.Literal("cycle"), Type.Literal("reorder"), Type.Literal("remove"), Type.Literal("note"),
				Type.Literal("unnote"), Type.Literal("editNote"), Type.Literal("brief"), Type.Literal("reset"), Type.Literal("show"),
			]),
			title: Type.Optional(Type.String({ description: "set: one-line plan title" })),
			task: Type.Optional(Type.String({ description: "set: the request being planned" })),
			text: Type.Optional(Type.String({ description: "add/update/editNote: the step or note text. brief: the WHOLE markdown body (it replaces the current one; empty clears it)" })),
			note: Type.Optional(Type.String({ description: "update: sub-note attached to the step" })),
			id: Type.Optional(Type.Number({ description: "stable step id, printed as #3" })),
			status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("doing"), Type.Literal("done"), Type.Literal("dropped")])),
			after: Type.Optional(Type.Number({ description: "add/reorder: step id to land behind (for add, omit = append at the END; for reorder, omit = move to the FRONT)" })),
			kind: Type.Optional(Type.Union([Type.Literal("decision"), Type.Literal("constraint"), Type.Literal("open")])),
			index: Type.Optional(Type.Number({ description: "note position, 0-based" })),
		}),
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const sid = ctx.sessionManager.getSessionId();
			const ss = loadSessionState(sid);
			if (planStyleOf(ss) !== "tui") {
				return { content: [{ type: "text", text: `plan_doc only exists in CONSOLE plan mode. This console plans with a pinned file (${ss.planFile ?? "unbound"}) — write the plan there, or /plan exit and then /plan tui [task].` }], details: undefined };
			}
			const doc = consolePlanOf(ss);
			if (!doc) return { content: [{ type: "text", text: "No console plan document is bound — run /plan tui [task] to create one." }], details: undefined };
			// #18: reading a finished plan is always allowed. Once its steps are all settled the console is
			// not planning and not implementing any more, but "what was the plan" is a fair question — and
			// the human has the same read in /plan view.
			if (params.action === "show") return { content: [{ type: "text", text: renderPlanText(doc) }], details: undefined };
			if (!planGuardArmed(ss) && !planExecutingOf(ss)) {
				return { content: [{ type: "text", text: `Console planning is not ON in this console — ${planStatusLine(ss)} Only "show" still works on a kept plan. To work on it again: /plan tui [task].` }], details: undefined };
			}
			const op = planOpFromParams(params);
			if (!op) return { content: [{ type: "text", text: `plan_doc action=${params.action} is missing a required field (id for step ops, text for add/note/editNote/brief, kind+index for note ops, title or task for set).\n\n${renderPlanText(doc)}` }], details: undefined };
			// #22: a reset that would WIPE A FINISHED PLAN archives it instead of dropping it — the human can
			// still read it with /plan view last. Clearing a half-drafted plan is not archeworthy: that is a
			// draft the model just decided to throw away, and the archive is for completed work only.
			const archiveOnReset = op.action === "reset" && planRetiredOf(ss) ? doc : null;
			let res: PlanOpResult | null = null;
			updateSessionState(sid, s => {
				const r = applyPlanOp(s.planDoc ?? doc, op);
				res = r;
				if (r.ok) {
					s.planDoc = r.doc;
					s.planStyle = "tui";
				if (archiveOnReset) pushRetiredPlan(s, archiveOnReset);
				}
			});
			const out = res as PlanOpResult | null;
			if (!out) return { content: [{ type: "text", text: `plan_doc ${params.action}: the state write failed.\n\n${renderPlanText(doc)}` }], details: undefined };
			refreshPlanPanel(ctx);
			if (archiveOnReset && out.ok) {
				const p = planProgress(archiveOnReset);
				const savedTo = archivePlanToDisk(ctx.cwd, archiveOnReset);
				ctx.ui.notify(`🗂 plan_doc reset archived the finished plan "${archiveOnReset.title || "untitled"}" (${p.done}/${p.total} steps) instead of dropping it — /plan view last reads it, /plan export last [file] saves it.${savedTo ? ` Also written to ${path.relative(ctx.cwd, savedTo) || savedTo}.` : ""}`, "info");
			}
			if (!out.ok) return { content: [{ type: "text", text: `plan_doc ${params.action} failed: ${out.reason ?? out.log}\n\n${renderPlanText(out.doc)}` }], details: undefined };
			return { content: [{ type: "text", text: `${out.log}\n\n${renderPlanText(out.doc)}` }], details: undefined };
		},
	});

	// ── finish_plan tool: model-triggered approval dialog ──
	pi.registerTool({
		name: "finish_plan",
		label: "Finish plan",
		description:
			"Call when the plan is complete and you want the user to approve it. " +
			"Shows an Approve / Keep-planning / Pause / Exit dialog; approval starts implementation " +
			"immediately. Pause keeps the plan and suspends the write guard for side work; Exit ends " +
			"planning with the plan kept but NOT implemented. Works for both plan styles: the pinned plan " +
			"file and the CONSOLE plan (the live plan_doc document — same four outcomes). Do NOT implement anything before approval.",
		promptSnippet:
			"finish_plan(summary) — present the finished plan for approval (approve → implementation starts; keep planning / pause / exit → no implementation, follow the returned instruction)",
		parameters: Type.Object({
			summary: Type.String({ description: "2-4 sentence summary of the plan, shown in the approval dialog" }),
		}),
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const sid = ctx.sessionManager.getSessionId();
			const ss = loadSessionState(sid);
			const flag = planFlagOf(ss);
			if (flag === "paused") {
				// #9: the plan is waiting on purpose — a finish_plan call while paused must not sneak
				// an approval dialog (or an implementation) past the pause the user just asked for.
				const pausedLabel = planStyleOf(ss) === "tui" ? planLabel(ss) : `the plan at ${ss.planFile ?? "the plan file"}`;
				return { content: [{ type: "text", text: `Planning mode is PAUSED in this console (${pausedLabel} is kept but suspended). finish_plan is not available while paused. Do NOT implement anything and do NOT call finish_plan again: do the work the user asked for, then tell them to run /plan resume to bring the plan back.` }], details: undefined };
			}
			if (flag === "off") {
				return { content: [{ type: "text", text: "Not in planning mode (this console) — run /plan on (or /plan tui) first. Do not implement." }], details: undefined };
			}
			// #16: CONSOLE plan mode — no file anywhere. The approval runs on the live document and the
			// implementation instruction is generated from it, so one flow covers both styles.
			if (planStyleOf(ss) === "tui") {
				return { content: [{ type: "text", text: await approveConsolePlan(sid, ctx, ss, params.summary) }], details: undefined };
			}
			const file = ss.planFile;
			if (!file || !fs.existsSync(file)) {
				return { content: [{ type: "text", text: `Plan file missing (${file ?? "unbound"}) — write the plan there first, then call finish_plan again.` }], details: undefined };
			}
			// Unattended: auto-reject instead of showing a dialog that would hang forever.
			if (ss.unattendedMode) {
				return { content: [{ type: "text", text: "Plan approval was auto-rejected (user is away, unattended mode). Do NOT call finish_plan again while unattended mode is active and do NOT implement. End your turn with a concise summary of the plan so the user can approve when back." }], details: undefined };
			}
			if (!ctx.hasUI) {
				return { content: [{ type: "text", text: `No interactive UI available. Ask the user to run: /plan approve ${file}` }], details: undefined };
			}
			// HumbelPi #3: this whole flow goes through askWithOther, so the feedback box can send
			// you BACK to the row list (Esc) instead of being a dead end, and Ctrl+C is the deliberate
			// cancel. #9 adds the two ways out that are NOT approval (rows 3 and 4) — both keep the plan
			// file on disk; neither implements anything. "Keep planning" stays the 2nd row (it is the
			// Esc-destination and the reflex answer), so ask-loop keeps a listed otherLabel at its own
			// position instead of re-appending it at the end.
			const APPROVE = PLAN_APPROVE;
			const KEEP = PLAN_KEEP;
			const PAUSE = PLAN_PAUSE;
			const EXIT = PLAN_EXIT;
			// #21: FILE mode gets the same 👀 review row the console dialog has — it opens the pinned
			// markdown file in the /plan view overlay (read-only; the file is the human's document) and
			// returns to this same list, so reading the whole plan never costs you the approval.
			let outcome: AskOutcome;
			for (;;) {
				outcome = await askWithOther(ctx, {
					// #1: same fit guarantee as the console dialog — the file's summary is the variable part.
					question: fileApprovalQuestion(file, params.summary, {
						rows: process.stdout?.rows || 24,
						columns: process.stdout?.columns || 80,
						reviewHint: fs.existsSync(file),
					}),
					options: [APPROVE, KEEP, PAUSE, EXIT, PLAN_REVIEW],
					otherLabel: KEEP,
					answerTitle: "✏️ What should change in the plan?",
					answerPlaceholder: "e.g. use SQLite instead of JSON, drop step 3…",
					backLabel: "back to Approve / Keep planning / Pause / Exit",
				});
				if (!(outcome.kind === "option" && outcome.text === PLAN_REVIEW)) break;
				await openPlanOverlay(ctx, planFileSource(file));
			}
			// Only the exact Approve row starts implementation — an unknown or partial match must never
			// turn into code written on a plan the user did not approve (the old /approve/i regex matched
			// any string containing "approve", including feedback typed at the box).
			if (outcome.kind === "option" && outcome.text === APPROVE) {
				updateSessionState(sid, s => { applyPlanTransition(s, "approve"); });
				verifyPlanFlag(ctx, sid, "off");
				applyTitle(ctx);
				ctx.ui.notify(`✅ Plan approved — starting implementation of ${file}`, "info");
				// #10: no queued follow-up — the instruction goes into the tool result so the model
				// implements in the SAME turn. A queued message would land later as a stale duplicate.
				return { content: [{ type: "text", text: implementationInstruction(file) }], details: undefined };
			}
			if (outcome.kind === "option" && outcome.text === PAUSE) {
				updateSessionState(sid, s => { applyPlanTransition(s, "pause"); });
				verifyPlanFlag(ctx, sid, "paused");
				applyTitle(ctx);
				ctx.ui.notify(`⏸ Planning mode PAUSED — plan kept at ${file}, writes allowed again for a side task. /plan resume to continue planning, /plan exit to leave.`, "info");
				return { content: [{ type: "text", text: `The user PAUSED planning mode: the plan at ${file} is kept but unapproved, and the plan-file guard is off so they can work on something else. Do NOT implement the plan, do NOT rewrite ${file}, and do NOT call finish_plan again. End your turn now and tell the user to run /plan resume when they want the plan back.` }], details: undefined };
			}
			if (outcome.kind === "option" && outcome.text === EXIT) {
				updateSessionState(sid, s => { applyPlanTransition(s, "exit"); });
				verifyPlanFlag(ctx, sid, "off");
				applyTitle(ctx);
				ctx.ui.notify(`🚪 Planning mode EXITED — plan kept at ${file}, nothing implemented. Reads and writes are normal again; /plan on to plan again.`, "info");
				return { content: [{ type: "text", text: `The user EXITED planning mode: the plan at ${file} stays on disk as a document but it is NOT approved. Do NOT implement it and do NOT call finish_plan again. Summarize the plan briefly, end your turn, and wait for a new instruction.` }], details: undefined };
			}
			if (outcome.kind === "custom") {
				// #13: refusal reason inline — no extra manual turn
				pi.sendUserMessage(
					`The plan is REJECTED.\nUser feedback: ${outcome.text}\n\nDo NOT implement anything from it. We are still in planning mode — revise ${file} accordingly and call finish_plan again when ready.`,
					{ deliverAs: "followUp" },
				);
				ctx.ui.notify("📋 Feedback queued — revising the plan.", "info");
				return { content: [{ type: "text", text: "Plan rejected with user feedback (queued as your next message). Do NOT implement. End your turn now; when the feedback arrives, revise the plan file and call finish_plan again." }], details: undefined };
			}
			// "Keep planning" with no reason typed, or cancelled out (Ctrl+C / dismissed at the list).
			return { content: [{ type: "text", text: "The user wants to keep planning. Do NOT implement. Wait for their feedback, revise the plan file, and call finish_plan again when ready." }], details: undefined };
		},
	});

	// ── /away command (unattended mode) ──
	pi.registerCommand("away", {
		description: "Unattended mode: /away [instruction] turns it on (dialogs auto-rejected), bare /away turns it off",
		handler: async (args, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			const ss = loadSessionState(sid);
			const instruction = (args ?? "").trim();
			if (!instruction && ss.unattendedMode) {
				updateSessionState(sid, s => { s.unattendedMode = false; });
				applyTitle(ctx);
				ctx.ui.notify("🌙 Unattended mode OFF — normal operation (dialogs ask again).", "info");
				return;
			}
			if (!instruction) {
				ctx.ui.notify("Unattended mode is already OFF. /away [instruction] to start working while you're away.", "info");
				return;
			}
			// #5: mid-run instructions steer the active run (delivered before its next LLM call)
			// instead of queueing as a follow-up that only lands after the whole run finishes.
			const streaming = !ctx.isIdle();
			if (!ss.unattendedMode) {
				updateSessionState(sid, s => { s.unattendedMode = true; });
				applyTitle(ctx);
				ctx.ui.notify(streaming
					? "🌙 Unattended mode ON (this console) — instruction steered into the running turn; dialogs auto-rejected until /away or a new session."
					: "🌙 Unattended mode ON (this console) — all confirmation dialogs auto-rejected until /away or a new session.", "info");
			} else {
				ctx.ui.notify(streaming
					? "Already unattended — steering your instruction into the running turn."
					: "Already unattended — sending your instruction.", "info");
			}
			pi.sendUserMessage(instruction, { deliverAs: streaming ? "steer" : "followUp" });
		},
	});

	// ── /guards command ──
	pi.registerCommand("guards", {
		description: "Security guards: status, toggles, path/branch allowlists (see extension header for syntax)",
		handler: async (args, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			let state = loadGuardState();
			const ss = loadSessionState(sid);
			const [cmd, ...rest] = (args ?? "").trim().split(/\s+/);
			const target = rest.join(" ");

			const statusText = () =>
				[
					`🛡️ Guards (${GUARD_STATE_FILE})`,
					`  yolo    : ${state.yoloMode ? "🔥 ON (sandbox silenced)" : "off"} ${yoloIsExplicit() ? "(set)" : `(default: ${yoloDefaultOn() ? "sandbox detected" : "no sandbox"})`}`,
					`  unattended: ${ss.unattendedMode ? "🌙 ON (this console — dialogs auto-rejected)" : "off"}`,
					`  plan    : ${planStatusLine(ss)}`,
					`  sandbox : ${state.sandboxEnabled ? "ON " : "OFF"}`,
					`  push    : ${state.pushGuardEnabled ? "ON " : "OFF"}`,
					`  allowed paths  : ${state.allowedPaths.length ? state.allowedPaths.join(", ") : "(none)"}`,
					`  read-only paths : ${state.readOnlyPaths.length ? state.readOnlyPaths.join(", ") : "(none)"}`,
					`  allowed branches: ${state.allowedBranches.length ? state.allowedBranches.join(", ") : "(none)"}`,
					`  ⚠ heuristic guard only — for real isolation run pi in a microVM/VM (a plain Docker container is not one)`,
				].join("\n");

			switch (cmd) {
				case undefined:
				case "":
				case "status":
					ctx.ui.notify(statusText(), "info");
					break;

				case "yolo": {
					const arg = (rest[0] ?? "").toLowerCase();
					// #14: machine-global — the toggle sticks until explicitly changed.
					const next = arg === "on" ? true : arg === "off" ? false : !state.yoloMode;
					updateGuardState(s => { s.yoloMode = next; });
					applyTitle(ctx);
					// #12: "info" (replaceable status line) for both directions — a "warning"
					// notification is a permanent chat line that never gets cleared on exit.
					ctx.ui.notify(
						next
							? "🔥 YOLO mode ON (machine-wide) — path sandbox silenced (push guard still active). /guards yolo off to exit."
							: "YOLO mode off (machine-wide) — guards fully active.",
						"info",
					);
					break;
				}

				case "toggle": {
					if (rest[0] !== "sandbox" && rest[0] !== "push") {
						ctx.ui.notify("Usage: /guards toggle sandbox|push", "warning");
						return;
					}
					state = updateGuardState(s => {
						if (rest[0] === "sandbox") s.sandboxEnabled = !s.sandboxEnabled;
						else s.pushGuardEnabled = !s.pushGuardEnabled;
					});
					ctx.ui.notify(statusText(), "info");
					break;
				}

				case "allow-path": {
					if (!target) {
						ctx.ui.notify("Usage: /guards allow-path <path>", "warning");
						return;
					}
					const abs = resolveProjectPath(target, ctx.cwd);
					updateGuardState(s => { if (!s.allowedPaths.includes(abs)) s.allowedPaths.push(abs); });
					ctx.ui.notify(`Allowed path: ${abs}`, "info");
					break;
				}

				case "revoke-path": {
					const norm = (p: string) => p.toLowerCase().replace(/\\/g, "/").replace(/\/$/, "");
					const want = norm(resolveProjectPath(target || "", ctx.cwd));
					if (!state.allowedPaths.some((p) => norm(p) === want)) {
						ctx.ui.notify(`No allowlist entry matched: ${target}`, "warning");
						return;
					}
					state = updateGuardState(s => { s.allowedPaths = s.allowedPaths.filter((p) => norm(p) !== want); });
					ctx.ui.notify(statusText(), "info");
					break;
				}

				case "allow-branch":
					if (!target) {
						ctx.ui.notify("Usage: /guards allow-branch <name>", "warning");
						return;
					}
					updateGuardState(s => { if (!s.allowedBranches.includes(target)) s.allowedBranches.push(target); });
					ctx.ui.notify(`Push to '${target}' no longer requires confirmation.`, "info");
					break;

				case "allow-ro-path": {
					if (!target) {
						ctx.ui.notify("Usage: /guards allow-ro-path <path>", "warning");
						return;
					}
					const abs = resolveProjectPath(target, ctx.cwd);
					updateGuardState(s => { if (!s.readOnlyPaths.includes(abs)) s.readOnlyPaths.push(abs); });
					ctx.ui.notify(`Read-only granted: ${abs} (reads free, writes still ask)`, "info");
					break;
				}

				case "revoke-ro-path": {
					const norm = (p: string) => p.toLowerCase().replace(/\\/g, "/").replace(/\/$/, "");
					const want = norm(resolveProjectPath(target || "", ctx.cwd));
					if (!state.readOnlyPaths.some((p) => norm(p) === want)) {
						ctx.ui.notify(`No read-only entry matched: ${target}`, "warning");
						return;
					}
					state = updateGuardState(s => { s.readOnlyPaths = s.readOnlyPaths.filter((p) => norm(p) !== want); });
					ctx.ui.notify(statusText(), "info");
					break;
				}

				case "revoke-branch":
					state = updateGuardState(s => { s.allowedBranches = s.allowedBranches.filter((b) => b !== target); });
					ctx.ui.notify(statusText(), "info");
					break;

				case "reset":
					state = updateGuardState(s => {
						s.sandboxEnabled = true;
						s.pushGuardEnabled = true;
						s.allowedPaths = [];
						s.readOnlyPaths = [];
						s.allowedBranches = [];
					});
					ctx.ui.notify("Guards reset: both ON, all grants cleared.", "info");
					break;

				default:
					ctx.ui.notify(
						[
							"Usage:",
							"  /guards                     status",
							"  /guards toggle sandbox|push",
							"  /guards allow-path <path>    full access grant",
							"  /guards revoke-path <path>",
							"  /guards allow-ro-path <path> read-only grant (writes still ask)",
							"  /guards revoke-ro-path <path>",
							"  /guards allow-branch <name>",
							"  /guards revoke-branch <name>",
							"  /guards reset",
						].join("\n"),
						"info",
					);
			}
		},
	});
}
