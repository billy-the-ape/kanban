import { writeFile } from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RuntimeTaskSessionRecoveryRecord } from "../../../src/core/api-contract";
import {
	clearTaskSessionRecoveryRecord,
	getTaskSessionRecoveryDir,
	readTaskSessionRecoveryRecord,
	writeTaskSessionRecoveryRecord,
} from "../../../src/terminal/session-recovery-records";
import { createTempDir } from "../../utilities/temp-dir";

const record: RuntimeTaskSessionRecoveryRecord = {
	taskId: "task-1",
	workspaceId: "workspace-1",
	agentId: "pi",
	status: "failed",
	reasonCode: "restore_failed",
	attempt: 2,
	error: "spawn failed",
	updatedAt: 123,
};

describe("session recovery records", () => {
	let tempHome: string;
	let cleanupHome: () => void;
	let previousHome: string | undefined;
	let previousUserProfile: string | undefined;

	beforeEach(() => {
		const { path, cleanup } = createTempDir("kanban-recovery-records-");
		tempHome = path;
		cleanupHome = cleanup;
		previousHome = process.env.HOME;
		previousUserProfile = process.env.USERPROFILE;
		process.env.HOME = path;
		process.env.USERPROFILE = path;
	});

	afterEach(() => {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
		cleanupHome();
	});

	it("round-trips a record under the temp home", async () => {
		expect(await readTaskSessionRecoveryRecord("task-1")).toBeNull();

		await writeTaskSessionRecoveryRecord(record);

		expect(await readTaskSessionRecoveryRecord("task-1")).toEqual(record);
		expect(getTaskSessionRecoveryDir("task-1")).toContain(tempHome);
	});

	it("returns null for a malformed record", async () => {
		await writeTaskSessionRecoveryRecord(record);
		await writeFile(`${getTaskSessionRecoveryDir("task-1")}/recovery.json`, "{not json");

		expect(await readTaskSessionRecoveryRecord("task-1")).toBeNull();
	});

	it("clears a record", async () => {
		await writeTaskSessionRecoveryRecord(record);
		await clearTaskSessionRecoveryRecord("task-1");

		expect(await readTaskSessionRecoveryRecord("task-1")).toBeNull();
	});
});
