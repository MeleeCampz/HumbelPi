/**
 * #47: the channel between the ask_user dialog and the plan owner.
 *
 * The viewer, the live panel and the session-state writes all belong to guards.ts. The ask_user dialog is a
 * different extension in the same process, and it needs exactly one thing from all of that: "show the plan
 * that is currently in play, read-only, and give me the screen back when the user closes it". Reaching into
 * guards' closure is not possible, and registering a second viewer there would mean two owners for the same
 * widget — so guards PUBLISHES that one capability here and ask-user asks for it. Same seam pattern as
 * dialog-input.ts/spellcheck.ts, for the same reason: two extensions, one process, no import cycle.
 *
 * No seam (guards not loaded) = the dialog simply has no plan row, which is the honest degradation.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PlanEditorClose } from "./plan-view";

export interface PlanSeam {
	/** Is there a plan to read at all — live, archived, or a pinned plan file with content? */
	hasPlan(ctx: ExtensionContext): boolean;
	/** Open the current plan read-only; resolves when the user closes it (null = nothing was shown). */
	open(ctx: ExtensionContext): Promise<PlanEditorClose | null>;
}

const KEY = "__humbel_pi_plan_seam";

export function setPlanSeam(seam: PlanSeam | null): void {
	const g = globalThis as Record<string, unknown>;
	if (seam) g[KEY] = seam;
	else delete g[KEY];
}

export function planSeam(): PlanSeam | null {
	return ((globalThis as Record<string, unknown>)[KEY] as PlanSeam | undefined) ?? null;
}
