/**
 * ER-04 entry point: create/refresh the disposable preview demo project and print its path.
 *
 * Run through tsx by `scripts/dev-full.mjs --seed-demo`, so it executes *inside* the preview and
 * against the same state root the inner runtime will use. The project path is the last line on
 * stdout because that is what the launcher reads; everything else goes to stderr, where it shows up
 * in the preview's log tail.
 *
 * It also prints the state paths the preview will actually use. That is not decoration: an inner
 * Kanban whose state root silently resolved to the host operator's home looks exactly like a
 * working demo until it writes a real workspace index, and the preview log is the only place an
 * operator can see the difference.
 */
import { parseArgs } from "node:util";

import {
	getKanbanPreviewDemoProjectPath,
	getKanbanPreviewDemoRootPath,
	seedKanbanPreviewDemo,
} from "../src/preview/kanban-demo-seed.js";
import {
	KANBAN_HOME_DIR_ENV,
	KANBAN_WORKTREES_HOME_DIR_ENV,
	resolveRuntimeHomePath,
	resolveTaskWorktreesHomePath,
} from "../src/state/runtime-home-paths.js";

void main();

function describeOverride(name: string, resolved: string): string {
	const configured = process.env[name]?.trim();
	return configured ? `${name}=${resolved} (overridden)` : `${name}=${resolved} (default: process home)`;
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			"demo-dir": { type: "string" },
			"state-root": { type: "string" },
			report: { type: "boolean", default: false },
		},
	});

	const stateRoot = values["state-root"];
	const demoPath = values["demo-dir"] ?? getKanbanPreviewDemoProjectPath(stateRoot);
	const resolvedStateRoot = resolveRuntimeHomePath();
	const resolvedWorktreesRoot = resolveTaskWorktreesHomePath();

	for (const line of [
		describeOverride(KANBAN_HOME_DIR_ENV, resolvedStateRoot),
		describeOverride(KANBAN_WORKTREES_HOME_DIR_ENV, resolvedWorktreesRoot),
		`HOME=${process.env.HOME ?? ""} TMPDIR=${process.env.TMPDIR ?? "/tmp"}`,
		`GIT_CONFIG_GLOBAL=${process.env.GIT_CONFIG_GLOBAL ?? `${process.env.HOME ?? ""}/.gitconfig`}`,
		`demo root=${getKanbanPreviewDemoRootPath(stateRoot)}`,
	]) {
		process.stderr.write(`${line}\n`);
	}

	if (values.report) {
		return;
	}

	const result = await seedKanbanPreviewDemo({ demoPath });
	process.stderr.write(
		`preview-demo: project=${result.demoPath} workspace=${result.workspaceId} ` +
			`created=${result.createdProject} seeded=${result.seededBoard}\n`,
	);
	// The launcher reads exactly this: the last stdout line is the directory to start the runtime in.
	process.stdout.write(`${result.demoPath}\n`);
}
