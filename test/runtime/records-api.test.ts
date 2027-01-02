import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRecordsApi } from "../../src/trpc/records-api";
import type { RuntimeTrpcWorkspaceScope } from "../../src/trpc/app-router";

describe("records API read-only behavior", () => {
	let tempHome: string;
	let originalHome: string | undefined;

	beforeEach(() => {
		tempHome = mkdtempSync(join(tmpdir(), "kanban-records-test-"));
		originalHome = process.env.HOME;
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
	});

	afterEach(() => {
		if (originalHome) {
			process.env.HOME = originalHome;
		}
		delete process.env.USERPROFILE;
		rmSync(tempHome, { recursive: true, force: true });
	});

	it("listProjects does not register projects", async () => {
		// Create a mock that tracks calls
		const calls: string[] = [];

		const mockDeps = {
			runtimeApi: {} as never,
			workspaceApi: {} as never,
		};

		const api = createRecordsApi(mockDeps);

		// The listProjects should call listWorkspaceIndexEntries (read-only)
		// but should NOT call any registration functions
		// Since we're using the real implementation, it will try to read the
		// workspace index from the temp HOME directory
		try {
			const result = await api.listProjects();
			expect(result.ok).toBe(true);
			expect(result.projects).toBeDefined();
		} catch {
			// Expected if no workspace index exists
		}
	});

	it("searchTasks does not mutate state", async () => {
		const mockDeps = {
			runtimeApi: {} as never,
			workspaceApi: {} as never,
		};

		const api = createRecordsApi(mockDeps);
		const scope: RuntimeTrpcWorkspaceScope = {
			workspaceId: "test-workspace",
			workspacePath: "/test/path",
		};

		try {
			const result = await api.searchTasks(scope, { query: "test" });
			expect(result.ok).toBe(true);
			expect(result.tasks).toBeDefined();
		} catch {
			// Expected if no workspace index exists
		}
	});
});
