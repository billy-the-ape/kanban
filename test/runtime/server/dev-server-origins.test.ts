import type { IncomingMessage } from "node:http";
import { Duplex } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";
import {
	getKanbanRuntimeHost,
	getKanbanRuntimeOrigin,
	getKanbanRuntimePort,
	isKanbanRemoteHost,
} from "../../../src/core/runtime-endpoint";
import {
	DEFAULT_KANBAN_WEB_UI_PORT,
	getDevServerHosts,
	getDevServerOrigins,
	isDevServerOrigin,
	KANBAN_DEV_SERVER_ORIGINS_ENV,
	LEGACY_DEV_SERVER_ORIGINS,
	parseDevServerOrigins,
} from "../../../src/server/dev-server-origins";
import { handleSocketUpgrade } from "../../../src/server/middleware";

const originalValue = process.env[KANBAN_DEV_SERVER_ORIGINS_ENV];
const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
	if (originalValue === undefined) {
		delete process.env[KANBAN_DEV_SERVER_ORIGINS_ENV];
	} else {
		process.env[KANBAN_DEV_SERVER_ORIGINS_ENV] = originalValue;
	}
	if (originalNodeEnv === undefined) {
		delete process.env.NODE_ENV;
	} else {
		process.env.NODE_ENV = originalNodeEnv;
	}
});

function configureDevOrigins(value: string | undefined): void {
	process.env.NODE_ENV = "development";
	if (value === undefined) {
		delete process.env[KANBAN_DEV_SERVER_ORIGINS_ENV];
	} else {
		process.env[KANBAN_DEV_SERVER_ORIGINS_ENV] = value;
	}
}

describe("parseDevServerOrigins", () => {
	it("accepts exact origins and ignores the separator around them", () => {
		const parsed = parseDevServerOrigins("http://127.0.0.1:5173, https://board.example.ts.net/");
		expect(parsed.invalid).toEqual([]);
		expect(parsed.origins).toEqual(["http://127.0.0.1:5173", "https://board.example.ts.net"]);
	});

	it("refuses anything that is not an exact origin", () => {
		const parsed = parseDevServerOrigins(
			[
				"*",
				"127.0.0.1:5173",
				"http://127.0.0.1:5173/preview",
				"http://127.0.0.1:5173?next=1",
				"http://user:pass@127.0.0.1:5173",
				"ftp://127.0.0.1:5173",
				"http://127.0.0.1:5173#x",
			].join(","),
		);
		expect(parsed.origins).toEqual([]);
		expect(parsed.invalid).toHaveLength(7);
	});

	it("deduplicates so the same front end cannot be listed twice", () => {
		expect(parseDevServerOrigins("http://h:1,http://h:1").origins).toEqual(["http://h:1"]);
	});
});

describe("getDevServerOrigins", () => {
	it("keeps the historical dev-server pair when nothing is configured", () => {
		configureDevOrigins(undefined);
		expect(getDevServerOrigins()).toEqual([
			`http://localhost:${DEFAULT_KANBAN_WEB_UI_PORT}`,
			`http://127.0.0.1:${DEFAULT_KANBAN_WEB_UI_PORT}`,
		]);
		expect(getDevServerOrigins()).toEqual([...LEGACY_DEV_SERVER_ORIGINS]);
	});

	it("prefers the configured list over the historical one", () => {
		configureDevOrigins("http://127.0.0.1:5173");
		expect(getDevServerOrigins()).toEqual(["http://127.0.0.1:5173"]);
		expect(isDevServerOrigin("http://127.0.0.1:5173")).toBe(true);
		// The 4173 fallback is gone the moment an operator states their own front end: a preview that
		// is served on 5173 must not keep trusting whatever else happens to listen on 4173.
		expect(isDevServerOrigin(`http://127.0.0.1:${DEFAULT_KANBAN_WEB_UI_PORT}`)).toBe(false);
	});

	it("is inert outside development, even if the variable is set", () => {
		process.env.NODE_ENV = "production";
		process.env[KANBAN_DEV_SERVER_ORIGINS_ENV] = "http://127.0.0.1:5173";
		expect(getDevServerOrigins()).toEqual([]);
		expect(isDevServerOrigin("http://127.0.0.1:5173")).toBe(false);
		expect(getDevServerHosts()).toEqual([]);
	});

	it("derives the Host forms of the same list", () => {
		configureDevOrigins("http://127.0.0.1:5173,https://preview.example.ts.net");
		expect(getDevServerHosts()).toEqual(["127.0.0.1:5173", "preview.example.ts.net:443"]);
	});
});

describe("the inner runtime's own gates", () => {
	function fakeUpgrade(origin: string | undefined): IncomingMessage {
		// The dev server proxies with its own authority, which is the runtime's own host gate. Read
		// the allowed host from the runtime module so the test does not bake in the ambient port.
		const boundHost = isKanbanRemoteHost() ? getKanbanRuntimeHost() : "127.0.0.1";
		return {
			method: "GET",
			headers: {
				host: `${boundHost}:${getKanbanRuntimePort()}`,
				...(origin === undefined ? {} : { origin }),
			},
		} as unknown as IncomingMessage;
	}

	class RefusedSocket extends Duplex {
		refused = false;

		override _read(): void {}

		override _write(_chunk: unknown, _encoding: string, callback: () => void): void {
			callback();
		}

		override write(): boolean {
			this.refused = true;
			return true;
		}

		override destroy(): this {
			return this;
		}
	}

	it("accepts a WebSocket upgrade from its configured dev server", () => {
		configureDevOrigins("http://127.0.0.1:5173");
		const socket = new RefusedSocket();
		expect(handleSocketUpgrade(fakeUpgrade("http://127.0.0.1:5173"), socket)).toEqual({ end: false });
		expect(socket.refused).toBe(false);
	});

	it("refuses a WebSocket upgrade from an origin it was not told to trust", () => {
		configureDevOrigins("http://127.0.0.1:5173");
		const socket = new RefusedSocket();
		handleSocketUpgrade(fakeUpgrade("http://evil.example:5173"), socket);
		expect(socket.refused).toBe(true);
	});

	it("still trusts its own origin with nothing configured", () => {
		configureDevOrigins(undefined);
		const socket = new RefusedSocket();
		expect(handleSocketUpgrade(fakeUpgrade(getKanbanRuntimeOrigin()), socket)).toEqual({ end: false });
	});
});
