/**
 * test-push-guard.ts — the push guard's refspec parser, against a real throwaway git repo.
 *
 *   npx tsx tools/test-push-guard.ts
 *
 * Why this exists: the guard used to read only the FIRST positional argument of `git push`, so
 * `git push origin feature main` flagged `feature` and let `main` through unflagged — and `--all` / `--mirror`
 * were not handled at all. Both were ways past the one dialog that stands between a public repo and a push to
 * main. The parser is exported and driven here; a temp repo gives it real remotes and branches to resolve.
 *
 * It never touches a real repository: `git init` in a temp dir, one commit, a fake remote URL.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushFlagsAllBranches, pushTargets } from "../extensions/guards";

let fail = 0;
const ok = (cond: boolean, label: string, extra = ""): void => {
	console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra ? ` - ${extra}` : ""}`);
	if (!cond) fail++;
};
const eq = (a: string[], b: string[]): boolean => JSON.stringify(a) === JSON.stringify(b);

async function main(): Promise<void> {
	const repo = mkdtempSync(join(tmpdir(), "pushguard-"));
	const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	try {
		git("init", "-q", "-b", "feature");
		git("config", "user.email", "t@example.invalid");
		git("config", "user.name", "test");
		writeFileSync(join(repo, "a.txt"), "x");
		git("add", "-A");
		git("commit", "-qm", "init");
		git("branch", "main");
		git("remote", "add", "origin", "https://example.invalid/x.git");

		const t = (args: string) => pushTargets(repo, args);

		ok(eq(await t(" origin main"), ["main"]), "a named branch is the target", JSON.stringify(await t("origin main")));
		ok(
			eq(await t(" origin feature main"), ["feature", "main"]),
			"EVERY positional is a refspec - the old parser stopped at the first and missed `main`",
			JSON.stringify(await t("origin feature main")),
		);
		ok(eq(await t(" origin HEAD:main"), ["main"]), "the dst side of src:dst", JSON.stringify(await t("origin HEAD:main")));
		ok(eq(await t(" origin refs/heads/main"), ["main"]), "refs/heads/ spelling is unwrapped", JSON.stringify(await t("origin refs/heads/main")));
		ok(eq(await t(" origin"), ["feature"]), "a bare remote pushes the current branch", JSON.stringify(await t("origin")));
		ok(eq(await t(" origin HEAD"), ["feature"]), "HEAD resolves to the current branch, not the literal HEAD", JSON.stringify(await t("origin HEAD")));
		ok(eq(await t(" -u --force-with-lease origin main"), ["main"]), "flags are not mistaken for branches", JSON.stringify(await t(" -u --force-with-lease origin main")));
		ok(eq(await t(" origin main main"), ["main"]), "repeats collapse", JSON.stringify(await t("origin main main")));

		ok(pushFlagsAllBranches(" --all") && pushFlagsAllBranches(" --mirror"), "--all / --mirror are recognised as pushing every branch");
		ok(pushFlagsAllBranches(" --all --dry-run"), "flags keep working next to them");
		ok(!pushFlagsAllBranches(" main") && !pushFlagsAllBranches(" --allow-unrelated"), "ordinary flags are not mistaken for --all");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
	console.log(fail ? `\n${fail} FAIL` : "\nall push-guard checks passed");
	process.exit(fail ? 1 : 0);
}

void main();
