// ER-02: the gateway routing table is exact, opaque, and generation-scoped.
//
// These are the properties the "dedicated HTTPS origin per live generation" and
// "fail closed on a mismatched host" promises reduce to:
//
// * hostnames are random tokens, never derived from the task/workspace id;
// * a restart (a new generation) gets a different hostname;
// * lookup is exact — a never-reserved host, a foreign host, a retired host, or
//   the bare suffix all answer nothing;
// * the runner endpoint is validated (loopback only), so no caller path can
//   name some other upstream; and
// * the reserved cookie names and the reserved route prefix exist exactly once,
//   so upstream cannot collide with the gateway's own namespace.
import { describe, expect, it } from "vitest";

import {
	PREVIEW_GATEWAY_BOOTSTRAP_PATH,
	PREVIEW_GATEWAY_OWNED_COOKIE_NAMES,
	PREVIEW_GATEWAY_RESERVED_NAMES,
	PREVIEW_GATEWAY_ROUTE_PREFIX,
} from "../../../src/preview/preview-gateway-contract";
import {
	hostnameBelongsToSuffix,
	MAX_GATEWAY_TARGETS,
	PreviewGatewayRegistry,
} from "../../../src/preview/preview-gateway-registry";

const SUFFIX = "preview.example.ts.net";

function registry(port = 443): PreviewGatewayRegistry {
	return new PreviewGatewayRegistry(SUFFIX, port);
}

function reserveInput(generationId: string, overrides: Partial<{ taskId: string; workspaceId: string }> = {}) {
	return {
		workspaceId: overrides.workspaceId ?? "ws-42",
		workspacePath: "/srv/ws-42",
		taskId: overrides.taskId ?? "task-7",
		generationId,
		upstream: { host: "127.0.0.1", port: 4311 },
		entryPath: "/",
	};
}

describe("PreviewGatewayRegistry", () => {
	it("mints an opaque hostname that contains no trace of the task or workspace id", async () => {
		const table = registry();
		const reserved = await table.reserve(reserveInput("gen-1"));
		if ("error" in reserved) {
			throw new Error(reserved.error);
		}
		expect(reserved.target.hostname.endsWith(`.${SUFFIX}`)).toBe(true);
		expect(reserved.target.hostname).not.toContain("task-7");
		expect(reserved.target.hostname).not.toContain("ws-42");
		expect(reserved.target.hostname.split(".")[0]).toMatch(/^[0-9a-f]{20}$/);
	});

	it("gives every generation a different origin and retires exactly one generation's host", async () => {
		const table = registry();
		const first = await table.reserve(reserveInput("gen-a"));
		if ("error" in first) {
			throw new Error(first.error);
		}
		// A restart retires the old generation first; reserve refuses to stack.
		const stacked = await table.reserve(reserveInput("gen-b"));
		expect("error" in stacked ? stacked.error : null).toContain("must be retired first");
		table.retireByGeneration("gen-a");
		const second = await table.reserve(reserveInput("gen-b"));
		if ("error" in second) {
			throw new Error(second.error);
		}
		expect(second.target.hostname).not.toBe(first.target.hostname);
		expect(table.lookup(first.target.hostname)).toBeNull();
		expect(table.lookup(second.target.hostname)?.generationId).toBe("gen-b");
	});

	it("refuses a second hostname for the same task while one is live", async () => {
		const table = registry();
		await table.reserve(reserveInput("gen-1"));
		const stacked = await table.reserve(reserveInput("gen-2"));
		if (!("error" in stacked)) {
			throw new Error("expected a refusal");
		}
		expect(stacked.error).toContain("must be retired first");
	});

	it("looks up exactly: never-reserved, foreign, bare suffix, and other-suffix hosts all fail", async () => {
		const table = registry();
		const reserved = await table.reserve(reserveInput("gen-x"));
		if ("error" in reserved) {
			throw new Error(reserved.error);
		}
		expect(table.lookup(undefined)).toBeNull();
		expect(table.lookup("")).toBeNull();
		expect(table.lookup(SUFFIX)).toBeNull();
		expect(table.lookup(`nested.${SUFFIX}`)).toBeNull();
		expect(table.lookup("evil.example.org")).toBeNull();
		expect(table.lookup("127.0.0.1")).toBeNull();
		// Case-insensitive on the hostname, since Host headers may vary.
		expect(table.lookup(reserved.target.hostname.toUpperCase())?.generationId).toBe("gen-x");
		// The gateway-port suffix spelled out is the same origin (browsers include
		// a non-default port); a different port is not.
		expect(table.lookup(`${reserved.target.hostname}:3485`)).toBeNull();
	});

	it("resolves the port actually bound, once the listener reports it (ephemeral binds)", async () => {
		// `settings.port: 0` is what the test suites (and any operator running the
		// gateway next to the board on another port) bind with; browsers spell out
		// every non-443 port in `Host`, so the table must learn the bound port or
		// every real second request 403s.
		const table = registry(0);
		const reserved = await table.reserve(reserveInput("gen-ephemeral"));
		if (!("target" in reserved)) {
			throw new Error("expected a reservation");
		}
		const host = reserved.target.hostname;
		expect(table.lookup(`${host}:39481`)).toBeNull();
		table.setRuntimePort(39481);
		expect(table.lookup(`${host}:39481`)?.generationId).toBe("gen-ephemeral");
		expect(table.lookup(host)).toBe(reserved.target);
		expect(table.lookup(`${host}:9999`)).toBeNull();
		expect(table.wildcardOrigin).toBe(`https://*.${SUFFIX}:39481`);
	});

	it("rejects a non-loopback upstream and an unusable port", async () => {
		const table = registry();
		const foreign = await table.reserve({
			...reserveInput("gen-remote"),
			upstream: { host: "db.internal", port: 5432 },
		});
		expect("error" in foreign ? foreign.error : "").toContain("loopback");
		const badPort = await table.reserve({
			...reserveInput("gen-port"),
			upstream: { host: "127.0.0.1", port: 0 },
		});
		expect("error" in badPort).toBe(true);
	});

	it("bounds the table instead of growing it forever", async () => {
		const table = registry();
		for (let index = 0; index < MAX_GATEWAY_TARGETS; index += 1) {
			const workspaceId = `ws-${index}`;
			await table.reserve(reserveInput(`gen-${index}`, { workspaceId, taskId: `task-${index}` }));
		}
		const overflow = await table.reserve(
			reserveInput("gen-overflow", { workspaceId: "ws-last", taskId: "task-last" }),
		);
		expect("error" in overflow).toBe(true);
	});

	it("retires a whole workspace at once and reports what went away", async () => {
		const table = registry();
		await table.reserve(reserveInput("gen-w1", { workspaceId: "ws-1", taskId: "t1" }));
		await table.reserve(reserveInput("gen-w2", { workspaceId: "ws-1", taskId: "t2" }));
		await table.reserve(reserveInput("gen-other", { workspaceId: "ws-2", taskId: "t9" }));
		const retired = table.retireByWorkspace("ws-1");
		expect(retired).toHaveLength(2);
		expect(table.size).toBe(1);
		expect(table.list()[0]?.workspaceId).toBe("ws-2");
	});

	it("classifies a foreign host vs a host from this suffix only for error wording", () => {
		expect(hostnameBelongsToSuffix("abc.preview.example.ts.net", SUFFIX)).toBe(true);
		expect(hostnameBelongsToSuffix("abc.other.org", SUFFIX)).toBe(false);
	});

	it("formats the wildcard origin with a port only when the gateway is not 443", () => {
		expect(registry(443).wildcardOrigin).toBe(`https://*.${SUFFIX}`);
		expect(registry(3485).wildcardOrigin).toBe(`https://*.${SUFFIX}:3485`);
	});
});

describe("reserved gateway names", () => {
	it("reserves the session cookie in both spellings and the bootstrap route under one prefix", () => {
		expect(PREVIEW_GATEWAY_OWNED_COOKIE_NAMES).toEqual(["__Host-kanban_preview_session", "kanban_preview_session"]);
		expect(PREVIEW_GATEWAY_BOOTSTRAP_PATH).toBe(`${PREVIEW_GATEWAY_ROUTE_PREFIX}/bootstrap`);
		expect(PREVIEW_GATEWAY_RESERVED_NAMES.cookie).toBe(PREVIEW_GATEWAY_OWNED_COOKIE_NAMES);
		expect(PREVIEW_GATEWAY_RESERVED_NAMES.route).toBe("/__kanban");
	});
});
