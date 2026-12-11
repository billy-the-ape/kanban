// ER-06: the share grant store.
//
// The rules this file exists to protect: a grant is bounded by the policy
// maximum, expired/revoked grants stay distinguishable for the UI but never
// authorize a join, revocation by generation/workspace is complete, and the
// token never leaks through a list or lookup response.
import { describe, expect, it } from "vitest";

import {
	MAX_OUTSTANDING_SHARE_GRANTS,
	PreviewShareGrantStore,
	previewShareGrantState,
} from "../../../src/preview/preview-share-grants";

const MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;

function clocked(initial = 1_000) {
	let now = initial;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
		store: new PreviewShareGrantStore(() => now),
	};
}

function issue(store: PreviewShareGrantStore, overrides: Partial<Parameters<PreviewShareGrantStore["issue"]>[0]> = {}) {
	const issued = store.issue({
		hostname: "aaaa.preview.test",
		generationId: "gen-1",
		workspaceId: "ws-1",
		taskId: "task-1",
		audienceId: "tailnet",
		ttlMs: 60 * 60 * 1000,
		maxLifetimeMs: MAX_LIFETIME_MS,
		...overrides,
	});
	if (!issued.ok) {
		throw new Error(`issue refused: ${issued.reason}`);
	}
	return issued.grant;
}

describe("PreviewShareGrantStore.issue", () => {
	it("mints a token-bound grant inside the policy maximum", () => {
		const { store } = clocked();
		const grant = issue(store);
		expect(grant.token).toMatch(/^[0-9a-f]{64}$/);
		expect(grant.id).toMatch(/^[0-9a-f]{16}$/);
		expect(grant.expiresAt).toBe(1_000 + 60 * 60 * 1000);
		expect(grant.revokedAt).toBeNull();
		expect(store.size).toBe(1);
	});

	it("refuses a lifetime above the configured maximum", () => {
		const { store } = clocked();
		const issued = store.issue({
			hostname: "aaaa.preview.test",
			generationId: "gen-1",
			workspaceId: "ws-1",
			taskId: "task-1",
			audienceId: "tailnet",
			ttlMs: MAX_LIFETIME_MS + 1,
			maxLifetimeMs: MAX_LIFETIME_MS,
		});
		expect(issued.ok).toBe(false);
		expect(store.size).toBe(0);
	});

	it("refuses at the outstanding cap instead of evicting silently", () => {
		const { store } = clocked();
		for (let index = 0; index < MAX_OUTSTANDING_SHARE_GRANTS; index += 1) {
			issue(store, { taskId: `task-${index}` });
		}
		const issued = store.issue({
			hostname: "aaaa.preview.test",
			generationId: "gen-1",
			workspaceId: "ws-1",
			taskId: "task-over-cap",
			audienceId: "tailnet",
			ttlMs: 1000,
			maxLifetimeMs: MAX_LIFETIME_MS,
		});
		expect(issued.ok).toBe(false);
	});
});

describe("PreviewShareGrantStore.lookupByToken", () => {
	it("finds an active grant and reports expired/revoked distinctly", () => {
		const clock = clocked();
		const grant = issue(clock.store, { ttlMs: 1000 });
		expect(clock.store.lookupByToken(grant.token)).toEqual({ ok: true, grant });

		clock.advance(1000);
		expect(clock.store.lookupByToken(grant.token)).toEqual({ ok: false, reason: "expired" });

		const second = issue(clock.store, { taskId: "task-2" });
		clock.store.revokeById(second.id);
		expect(clock.store.lookupByToken(second.token)).toEqual({ ok: false, reason: "revoked" });
	});

	it("refuses unknown and empty tokens", () => {
		const { store } = clocked();
		expect(store.lookupByToken(null)).toEqual({ ok: false, reason: "unknown" });
		expect(store.lookupByToken("")).toEqual({ ok: false, reason: "unknown" });
		expect(store.lookupByToken("f".repeat(64))).toEqual({ ok: false, reason: "unknown" });
	});
});

describe("PreviewShareGrantStore revocation", () => {
	it("revokes by generation and by workspace hostname predicate", () => {
		const { store } = clocked();
		const first = issue(store, { generationId: "gen-1" });
		const second = issue(store, { generationId: "gen-2", hostname: "bbbb.preview.test" });

		expect(store.revokeByGeneration("gen-1")).toBe(1);
		expect(store.lookupByToken(first.token)).toEqual({ ok: false, reason: "revoked" });
		expect(store.lookupByToken(second.token).ok).toBe(true);

		expect(store.revokeByHostnamePredicate((hostname) => hostname === "bbbb.preview.test")).toBe(1);
		expect(store.lookupByToken(second.token)).toEqual({ ok: false, reason: "revoked" });
	});

	it("revokeById is idempotent-false on a second call", () => {
		const { store } = clocked();
		const grant = issue(store);
		expect(store.revokeById(grant.id)).toBe(true);
		expect(store.revokeById(grant.id)).toBe(false);
	});
});

describe("PreviewShareGrantStore.list / listForTask", () => {
	it("lists the task's grants with state and never the token", () => {
		const clock = clocked();
		issue(clock.store, { taskId: "task-1" });
		issue(clock.store, { taskId: "task-1", ttlMs: 500 });
		issue(clock.store, { taskId: "task-2" });
		clock.advance(600);

		const listed = clock.store.listForTask("ws-1", "task-1");
		expect(listed).toHaveLength(2);
		expect(listed.map((grant) => grant.state).sort()).toEqual(["active", "expired"]);
		for (const grant of listed) {
			expect(JSON.stringify(grant)).not.toContain("token");
		}
		expect(clock.store.listForTask("ws-1", "task-2")).toHaveLength(1);
		expect(clock.store.listForTask("ws-other", "task-1")).toHaveLength(0);
	});
});

describe("previewShareGrantState", () => {
	it("lets revoked win over expired", () => {
		const clock = clocked();
		const grant = issue(clock.store, { ttlMs: 100 });
		clock.store.revokeById(grant.id);
		const record = clock.store.lookupById(grant.id);
		expect(record).not.toBeNull();
		// Both deadlines are long past: revoked must still be the reported state.
		expect(record && previewShareGrantState(record, 10_000)).toBe("revoked");
	});
});
