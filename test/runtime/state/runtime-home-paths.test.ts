import { afterEach, describe, expect, it } from "vitest";

import {
	describeRuntimeHomePaths,
	KANBAN_HOME_DIR_ENV,
	KANBAN_WORKTREES_HOME_DIR_ENV,
	resolveRuntimeHomePath,
	resolveTaskWorktreesHomePath,
} from "../../../src/state/runtime-home-paths";

const originalHome = process.env[KANBAN_HOME_DIR_ENV];
const originalWorktrees = process.env[KANBAN_WORKTREES_HOME_DIR_ENV];

afterEach(() => {
	if (originalHome === undefined) {
		delete process.env[KANBAN_HOME_DIR_ENV];
	} else {
		process.env[KANBAN_HOME_DIR_ENV] = originalHome;
	}
	if (originalWorktrees === undefined) {
		delete process.env[KANBAN_WORKTREES_HOME_DIR_ENV];
	} else {
		process.env[KANBAN_WORKTREES_HOME_DIR_ENV] = originalWorktrees;
	}
});

function clearOverrides(): void {
	delete process.env[KANBAN_HOME_DIR_ENV];
	delete process.env[KANBAN_WORKTREES_HOME_DIR_ENV];
}

describe("resolveRuntimeHomePath", () => {
	it("derives .cline/kanban from the process home when nothing is configured", () => {
		clearOverrides();
		expect(resolveRuntimeHomePath({}, "/home/dev")).toBe("/home/dev/.cline/kanban");
	});

	it("lets an absolute override replace the derived root outright", () => {
		clearOverrides();
		expect(resolveRuntimeHomePath({ [KANBAN_HOME_DIR_ENV]: "/generation/state" }, "/home/dev")).toBe(
			"/generation/state",
		);
	});

	it("treats a blank value as unset so a launcher can export the name unconditionally", () => {
		clearOverrides();
		expect(resolveRuntimeHomePath({ [KANBAN_HOME_DIR_ENV]: "   " }, "/home/dev")).toBe("/home/dev/.cline/kanban");
	});

	it("refuses a relative override instead of resolving it against the current directory", () => {
		clearOverrides();
		expect(() => resolveRuntimeHomePath({ [KANBAN_HOME_DIR_ENV]: "state" })).toThrow(
			`${KANBAN_HOME_DIR_ENV} must be an absolute path`,
		);
	});

	it("reads the ambient environment when no environment object is passed", () => {
		process.env[KANBAN_HOME_DIR_ENV] = "/tmp/kanban-preview-state-root";
		expect(resolveRuntimeHomePath()).toBe("/tmp/kanban-preview-state-root");
	});
});

describe("resolveTaskWorktreesHomePath", () => {
	it("stays under the process home's .cline directory by default", () => {
		clearOverrides();
		expect(resolveTaskWorktreesHomePath({}, "/home/dev")).toBe("/home/dev/.cline/worktrees");
	});

	it("does not follow the state-root override, so the two roots stay independent", () => {
		clearOverrides();
		const env = { [KANBAN_HOME_DIR_ENV]: "/generation/state" };
		expect(resolveRuntimeHomePath(env, "/home/dev")).toBe("/generation/state");
		expect(resolveTaskWorktreesHomePath(env, "/home/dev")).toBe("/home/dev/.cline/worktrees");
	});

	it("takes its own override so worktrees can be disposable while state is not", () => {
		clearOverrides();
		expect(resolveTaskWorktreesHomePath({ [KANBAN_WORKTREES_HOME_DIR_ENV]: "/tmp/wt" }, "/home/dev")).toBe("/tmp/wt");
	});

	it("refuses a relative override with the same rule as the state root", () => {
		clearOverrides();
		expect(() => resolveTaskWorktreesHomePath({ [KANBAN_WORKTREES_HOME_DIR_ENV]: "wt" })).toThrow(
			`${KANBAN_WORKTREES_HOME_DIR_ENV} must be an absolute path`,
		);
	});
});

describe("describeRuntimeHomePaths", () => {
	it("names both variables so a launcher log states what the inner instance will use", () => {
		clearOverrides();
		const report = describeRuntimeHomePaths({
			[KANBAN_HOME_DIR_ENV]: "/state",
			[KANBAN_WORKTREES_HOME_DIR_ENV]: "/worktrees",
		});
		expect(report).toContain(`${KANBAN_HOME_DIR_ENV}=/state`);
		expect(report).toContain(`${KANBAN_WORKTREES_HOME_DIR_ENV}=/worktrees`);
	});
});
