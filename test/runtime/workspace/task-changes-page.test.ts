import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getTaskChangesPage } from "../../../src/workspace/get-workspace-changes";
import { createGitTestEnv } from "../../utilities/git-env";

describe("task Changes pagination", () => {
	let cwd: string;
	let baseline: string;

	function git(...args: string[]): string {
		// Fixture git calls must not be routed to the surrounding checkout by hook-exported GIT_* vars.
		return execFileSync("git", args, { cwd, encoding: "utf8", env: createGitTestEnv() }).trim();
	}

	beforeEach(async () => {
		cwd = await mkdtemp(join(tmpdir(), "kanban-changes-page-"));
		git("init", "-q");
		git("config", "user.name", "Kanban Test");
		git("config", "user.email", "test@example.test");
		await writeFile(join(cwd, ".gitignore"), "node_modules/\n");
		await writeFile(join(cwd, "old.txt"), "one\ntwo\nthree\nfour\n");
		git("add", ".");
		git("commit", "-qm", "baseline");
		baseline = git("rev-parse", "HEAD");
	});

	afterEach(async () => {
		await rm(cwd, { recursive: true, force: true });
	});

	it("pages metadata only, includes committed changes and honors ignores in a large worktree", async () => {
		await writeFile(join(cwd, "a-committed.txt"), "committed\n");
		git("add", ".");
		git("commit", "-qm", "implement task");
		await mkdir(join(cwd, "node_modules"));
		await writeFile(join(cwd, "node_modules", "ignored.js"), "");
		for (let index = 0; index < 4_124; index++) {
			await writeFile(join(cwd, `untracked-${index.toString().padStart(4, "0")}.txt`), "local\n");
		}

		const page = await getTaskChangesPage({ cwd, fromRef: baseline, pageOffset: 0 });
		expect(page.page).toEqual({ offset: 0, size: 100, total: 4125 });
		expect(page.files).toHaveLength(100);
		expect(page.files.every((file) => file.oldText === null && file.newText === null)).toBe(true);
		expect(page.files[0]).toMatchObject({ path: "a-committed.txt", status: "added", additions: 1 });

		const lastPage = await getTaskChangesPage({ cwd, fromRef: baseline, pageOffset: 4200 });
		expect(lastPage.page).toEqual({ offset: 4100, size: 100, total: 4125 });
		expect(lastPage.files).toHaveLength(25);
		const preview = await getTaskChangesPage({ cwd, fromRef: baseline, filePath: "a-committed.txt" });
		expect(preview.files).toEqual([expect.objectContaining({ newText: "committed\n" })]);
	});

	it("loads a renamed file between turn checkpoints and preserves whitespace", async () => {
		const renamed = "new file.txt";
		await rename(join(cwd, "old.txt"), join(cwd, renamed));
		await writeFile(join(cwd, renamed), "one\ntwo\nthree\nfour\nfive\n");
		git("add", "-A");
		git("commit", "-qm", "rename file");
		const turn = git("rev-parse", "HEAD");
		await writeFile(join(cwd, renamed), "later work\n");
		const preview = await getTaskChangesPage({ cwd, fromRef: baseline, toRef: turn, filePath: renamed });
		expect(preview.files).toEqual([
			expect.objectContaining({
				status: "renamed",
				previousPath: "old.txt",
				additions: 1,
				oldText: "one\ntwo\nthree\nfour\n",
				newText: "one\ntwo\nthree\nfour\nfive\n",
			}),
		]);
	});

	it("returns explicit preview limits for oversized and binary files and requires a changed path", async () => {
		await writeFile(join(cwd, "large.txt"), Buffer.alloc(128 * 1024 + 1, "a"));
		await writeFile(join(cwd, "binary"), Buffer.from([0, 1, 2]));
		const preview = (filePath: string) => getTaskChangesPage({ cwd, fromRef: baseline, filePath });
		expect((await preview("large.txt")).files).toEqual([
			expect.objectContaining({ previewUnavailable: "too_large", newText: null }),
		]);
		expect((await preview("binary")).files).toEqual([
			expect.objectContaining({ previewUnavailable: "binary", newText: null }),
		]);
		expect((await preview("../unrelated")).files).toEqual([]);
		expect((await preview("old.txt")).files).toEqual([]);
	});
});
