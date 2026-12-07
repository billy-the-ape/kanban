// ER-02: the preview proxy's header, redirect, frame-policy, and WebSocket
// behaviour — asserted through a *real* TLS listener and a *real* upstream,
// because every one of these properties is a claim about bytes on the wire.
//
// The trust model under test: the gateway is the only path to the dev server,
// so what it strips is what task code can ever see. The tests assert both
// directions — what reaches the recorded upstream, and what the browser-side
// client gets back.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	PREVIEW_GATEWAY_OWNED_COOKIE_NAMES,
	PREVIEW_GATEWAY_SESSION_COOKIE,
	type PreviewGatewayTarget,
} from "../../../src/preview/preview-gateway-contract";
import {
	applyFramePolicy,
	buildForwardedRequestHeaders,
	createGatewayLimiter,
	cspFrameSourcesAdmit,
	filterSetCookieHeaders,
	MAX_CONCURRENT_REQUESTS_PER_GENERATION,
	previewOriginFor,
	rewriteLocationHeader,
	stripCookieNames,
	upstreamOriginFor,
} from "../../../src/preview/preview-gateway-proxy";
import {
	gatewayRequest,
	type RecordingUpstream,
	rawUpgradeAttempt,
	startRecordingUpstream,
	startTestGateway,
	type TestGatewayHandle,
	WEBSOCKET_GUID,
} from "../../utilities/preview-gateway-test-helpers";

const BOARD_ORIGIN = "https://board.preview.test";
/** One of the two reserved cookie spellings, used across the header cases. */
const RESERVED_COOKIE = "kanban_preview_session";

function makeTarget(overrides: Partial<PreviewGatewayTarget> = {}): PreviewGatewayTarget {
	return {
		hostname: "abc123.preview.example.ts.net",
		workspaceId: "ws",
		workspacePath: "/srv/ws",
		taskId: "t",
		generationId: "gen",
		upstream: { host: "127.0.0.1", port: 5199 },
		entryPath: "/",
		reservedAt: 0,
		...overrides,
	};
}

describe("header policy (request direction)", () => {
	const base = {
		target: makeTarget(),
		previewOrigin: "https://abc123.preview.example.ts.net",
		upstreamAuthority: "127.0.0.1:5199",
		upstreamOrigin: "http://127.0.0.1:5199",
	};

	it("drops credentials, forwarded-for headers, and the referer unconditionally", () => {
		const headers = buildForwardedRequestHeaders({
			...base,
			headers: {
				authorization: "Bearer board-session-token",
				"proxy-authorization": "Basic Zm9vOmJhcg==",
				"x-forwarded-for": "10.0.0.9",
				"x-forwarded-host": "attacker.example.com",
				"x-forwarded-proto": "http",
				forwarded: "for=10.0.0.9",
				via: "1.1 proxy",
				referer: "https://board.preview.test/ws?task=secret-task-id",
				"content-type": "application/json",
			},
		});
		expect(headers.authorization).toBeUndefined();
		expect(headers["proxy-authorization"]).toBeUndefined();
		expect(headers["x-forwarded-for"]).toBeUndefined();
		expect(headers["x-forwarded-host"]).toBeUndefined();
		expect(headers["x-forwarded-proto"]).toBeUndefined();
		expect(headers.forwarded).toBeUndefined();
		expect(headers.via).toBeUndefined();
		// The board URL carries workspace/task ids — it must not reach task code.
		expect(headers.referer).toBeUndefined();
		expect(headers["content-type"]).toBe("application/json");
	});

	it("rewrites Host to the upstream authority (what Vite validates) and never appends proxy hints", () => {
		const headers = buildForwardedRequestHeaders({ ...base, headers: { host: "abc123.preview.example.ts.net" } });
		expect(headers.host).toBe("127.0.0.1:5199");
		expect(Object.keys(headers).some((name) => name.startsWith("x-forwarded"))).toBe(false);
	});

	it("strips gateway-owned cookies but forwards the app's own cookies", () => {
		const headers = buildForwardedRequestHeaders({
			...base,
			headers: {
				cookie: `theme=dark; ${PREVIEW_GATEWAY_SESSION_COOKIE}=session-token; ${RESERVED_COOKIE}=legacy; other=1`,
			},
		});
		expect(headers.cookie).toBe("theme=dark; other=1");
	});

	it("removes the Cookie header entirely when only owned cookies were sent", () => {
		const headers = buildForwardedRequestHeaders({
			...base,
			headers: { cookie: `${PREVIEW_GATEWAY_SESSION_COOKIE}=session-token` },
		});
		expect(headers.cookie).toBeUndefined();
	});

	it("rewrites the exact preview origin to the upstream origin, and leaves foreign origins alone", () => {
		const own = buildForwardedRequestHeaders({
			...base,
			headers: { origin: "https://abc123.preview.example.ts.net" },
		});
		expect(own.origin).toBe("http://127.0.0.1:5199");
		const foreign = buildForwardedRequestHeaders({ ...base, headers: { origin: "https://evil.example.com" } });
		expect(foreign.origin).toBe("https://evil.example.com");
	});

	it("drops hop-by-hop headers", () => {
		const headers = buildForwardedRequestHeaders({
			...base,
			headers: { connection: "keep-alive", "transfer-encoding": "chunked", upgrade: "websocket" },
		});
		expect(headers.connection).toBeUndefined();
		expect(headers["transfer-encoding"]).toBeUndefined();
		expect(headers.upgrade).toBeUndefined();
	});

	it("computes the loopback upstream authority (IPv6 bracketed) and the preview origin (port-free on 443)", () => {
		expect(upstreamOriginFor(makeTarget({ upstream: { host: "::1", port: 7000 } }))).toBe("http://[::1]:7000");
		expect(previewOriginFor(makeTarget(), 443)).toBe("https://abc123.preview.example.ts.net");
		expect(previewOriginFor(makeTarget(), 3485)).toBe("https://abc123.preview.example.ts.net:3485");
	});
});

describe("header policy (response direction)", () => {
	it("filters reserved Set-Cookie names and keeps the app's own", () => {
		const kept = filterSetCookieHeaders(
			[
				`${PREVIEW_GATEWAY_SESSION_COOKIE}=forged; Path=/`,
				`${RESERVED_COOKIE}=forged; Path=/`,
				"session_from_dev_server=abc; Path=/",
			],
			PREVIEW_GATEWAY_OWNED_COOKIE_NAMES,
		);
		expect(kept).toEqual(["session_from_dev_server=abc; Path=/"]);
	});

	it("stripCookieNames joins arrays and removes reserved names only", () => {
		expect(stripCookieNames([`a=1; ${RESERVED_COOKIE}=2`, "b=3"], [RESERVED_COOKIE])).toBe("a=1; b=3");
		expect(stripCookieNames(`${RESERVED_COOKIE}=2`, [RESERVED_COOKIE])).toBeNull();
	});
});

describe("redirect rewriting", () => {
	const preview = "https://gen1.preview.test";
	const upstream = "http://127.0.0.1:5199";

	it("keeps relative and root-relative locations (they resolve on the preview origin)", () => {
		expect(
			rewriteLocationHeader({ location: "/next?x=1", upstreamOrigin: upstream, previewOrigin: preview }).value,
		).toBe("/next?x=1");
		expect(
			rewriteLocationHeader({ location: "sub/page", upstreamOrigin: upstream, previewOrigin: preview }).value,
		).toBe("sub/page");
	});

	it("rewrites a same-app absolute redirect to the registered preview origin", () => {
		const rewrite = rewriteLocationHeader({
			location: "http://127.0.0.1:5199/assets/app.js?v=9",
			upstreamOrigin: upstream,
			previewOrigin: preview,
		});
		expect(rewrite.conflict).toBeNull();
		expect(rewrite.value).toBe("https://gen1.preview.test/assets/app.js?v=9");
	});

	it("surfaces a foreign absolute redirect instead of forwarding it", () => {
		const rewrite = rewriteLocationHeader({
			location: "http://db.internal:5432/login",
			upstreamOrigin: upstream,
			previewOrigin: preview,
		});
		expect(rewrite.value).toBeNull();
		expect(rewrite.conflict).toContain("outside the registered preview origin");
	});
});

describe("frame policy", () => {
	it("sets frame-ancestors to the exact board origin when the app has no CSP", () => {
		expect(applyFramePolicy({ upstreamCsp: undefined, boardOrigin: BOARD_ORIGIN })).toEqual({
			headers: { "content-security-policy": `frame-ancestors ${BOARD_ORIGIN}` },
			conflict: null,
		});
	});

	it("preserves the app's other directives and appends frame-ancestors", () => {
		const result = applyFramePolicy({
			upstreamCsp: "default-src 'self'; script-src 'unsafe-inline'",
			boardOrigin: BOARD_ORIGIN,
		});
		expect(result.conflict).toBeNull();
		const csp = result.headers["content-security-policy"] ?? "";
		expect(csp).toContain("default-src 'self'");
		expect(csp).toContain(`frame-ancestors ${BOARD_ORIGIN}`);
	});

	it("refuses to embed when the app's own frame-ancestors cannot admit the board", () => {
		const result = applyFramePolicy({ upstreamCsp: "frame-ancestors 'none'", boardOrigin: BOARD_ORIGIN });
		expect(result.headers).toEqual({});
		expect(result.conflict).toContain("cannot admit the Kanban origin");
	});

	it("accepts an app policy that already admits the board (exact, https-scheme, or wildcard host)", () => {
		expect(cspFrameSourcesAdmit(`'self' ${BOARD_ORIGIN}`, BOARD_ORIGIN)).toBe(true);
		expect(cspFrameSourcesAdmit("https:", BOARD_ORIGIN)).toBe(true);
		expect(cspFrameSourcesAdmit("https://*.preview.test", BOARD_ORIGIN)).toBe(true);
		expect(cspFrameSourcesAdmit("https://other.preview.test", BOARD_ORIGIN)).toBe(false);
		// The board *is* on preview.test in this fixture, so the wildcard admits it.
		expect(cspFrameSourcesAdmit("http://board.preview.test", BOARD_ORIGIN)).toBe(false);
	});
});

describe("gateway limiter", () => {
	it("bounds concurrent entries per key and frees them on release", () => {
		const limiter = createGatewayLimiter();
		for (let index = 0; index < MAX_CONCURRENT_REQUESTS_PER_GENERATION; index += 1) {
			expect(limiter.acquire("gen", MAX_CONCURRENT_REQUESTS_PER_GENERATION)).toBe(true);
		}
		expect(limiter.acquire("gen", MAX_CONCURRENT_REQUESTS_PER_GENERATION)).toBe(false);
		expect(limiter.acquire("other-gen", MAX_CONCURRENT_REQUESTS_PER_GENERATION)).toBe(true);
		limiter.release("gen");
		expect(limiter.acquire("gen", MAX_CONCURRENT_REQUESTS_PER_GENERATION)).toBe(true);
	});
});

// --- end-to-end over a real TLS listener ----------------------------------

let gateway: TestGatewayHandle;
let upstream: RecordingUpstream;
let hostname = "";
let previewOrigin = "";
/** What the *lifecycle* claims about the generation, separate from the gateway table. */
const lifecycle = { live: true };

async function reserveGeneration(input: {
	workspaceId: string;
	taskId: string;
	generationId: string;
	upstreamPort: number;
	entryPath?: string;
}): Promise<string> {
	const reserved = await gateway.service.onGenerationReady({
		workspaceId: input.workspaceId,
		workspacePath: `/srv/${input.workspaceId}`,
		taskId: input.taskId,
		generationId: input.generationId,
		upstream: { host: "127.0.0.1", port: input.upstreamPort },
		entryPath: input.entryPath ?? "/",
	});
	if ("error" in reserved) {
		throw new Error(reserved.error);
	}
	return reserved.url;
}

async function issueSession(host: string, generationId: string): Promise<string> {
	const token = gateway.service.sessions.issue(host, generationId);
	if (!token) {
		throw new Error("expected a session token");
	}
	return `${PREVIEW_GATEWAY_SESSION_COOKIE}=${token}`;
}

/** A small upstream with a caller-controlled handler. */
async function startUpstream(
	handle: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
	const server = createServer((request, response) => handle(request, response));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;
	return {
		port,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	};
}

beforeEach(async () => {
	lifecycle.live = true;
	upstream = await startRecordingUpstream();
	gateway = await startTestGateway({ isGenerationLive: () => lifecycle.live });
	previewOrigin = await reserveGeneration({
		workspaceId: "ws-1",
		taskId: "task-1",
		generationId: "gen-live",
		upstreamPort: upstream.port,
		entryPath: "/entry",
	});
	hostname = new URL(previewOrigin).hostname;
});

afterEach(async () => {
	await gateway.close();
	await upstream.close();
});

async function get(path: string, headers: Record<string, string> = {}) {
	return await gatewayRequest({ port: gateway.port, ca: gateway.ca, hostname, path, headers });
}

describe("preview gateway proxy (live TLS listener)", () => {
	it("preserves path and query and passes the response through", async () => {
		const cookie = await issueSession(hostname, "gen-live");
		const response = await get("/deep/report?task=42&format=json", { cookie });
		expect(response.status).toBe(200);
		const seen = JSON.parse(response.body) as { url: string; method: string; host: string };
		expect(seen.url).toBe("/deep/report?task=42&format=json");
		expect(seen.method).toBe("GET");
		// Vite's host check sees the loopback authority, not the preview hostname.
		expect(seen.host).toBe(`127.0.0.1:${upstream.port}`);
	});

	it("refuses a host the registry never reserved (fail closed)", async () => {
		const response = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: "never.preview.test",
			path: "/",
		});
		expect(response.status).toBe(403);
		expect(response.headers["x-kanban-preview-gateway"]).toBe("host not allowed");
	});

	it("requires a session for everything but the bootstrap lane", async () => {
		const anonymous = await get("/");
		expect(anonymous.status).toBe(401);
		expect(anonymous.headers["cache-control"]).toBe("no-store");
		const stale = await get("/", { cookie: `${PREVIEW_GATEWAY_SESSION_COOKIE}=${"0".repeat(64)}` });
		expect(stale.status).toBe(401);
		// A cookie minted for a *different* host is refused at this host.
		const foreign = gateway.service.sessions.issue("zzzz.preview.test", "gen-live");
		if (!foreign) {
			throw new Error("expected a token for the foreign host");
		}
		const atThisHost = await get("/", { cookie: `${PREVIEW_GATEWAY_SESSION_COOKIE}=${foreign}` });
		expect(atThisHost.status).toBe(401);
	});

	it("never proxies under the reserved route prefix and refuses GET on the bootstrap path", async () => {
		const cookie = await issueSession(hostname, "gen-live");
		const proxiedBefore = upstream.requests.length;
		const reserved = await get("/__kanban/whatever", { cookie });
		expect(reserved.status).toBe(404);
		expect(reserved.headers["x-kanban-preview-gateway"]).toBe("reserved route");
		const bootstrapAsGet = await get("/__kanban/bootstrap", { cookie });
		expect(bootstrapAsGet.status).toBe(405);
		expect(upstream.requests.length).toBe(proxiedBefore);
	});

	it("strips board credentials and gateway cookies before the dev server sees them", async () => {
		const cookie = await issueSession(hostname, "gen-live");
		const response = await get("/api-ish", {
			cookie: `${cookie}; theme=dark`,
			authorization: "Bearer kanban-board-session",
			"x-forwarded-host": "evil.example.com",
			referer: "https://board.preview.test/workspace/secret-id",
		});
		expect(response.status).toBe(200);
		const seen = JSON.parse(response.body) as { headers: Record<string, string | undefined> };
		expect(seen.headers.authorization).toBeUndefined();
		expect(seen.headers["x-forwarded-host"]).toBeUndefined();
		expect(seen.headers.referer).toBeUndefined();
		expect(seen.headers.cookie).toBe("theme=dark");
	});

	it("answers a state-changing request from a foreign origin with 403 even with a valid session", async () => {
		const cookie = await issueSession(hostname, "gen-live");
		const crossPreview = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/save",
			method: "POST",
			headers: { cookie, origin: "https://other.preview.test", "content-type": "application/x-www-form-urlencoded" },
			body: "a=1",
		});
		expect(crossPreview.status).toBe(403);
		const ownOrigin = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/save",
			method: "POST",
			headers: { cookie, origin: previewOrigin, "content-type": "application/json" },
			body: '{"a":1}',
		});
		expect(ownOrigin.status).toBe(200);
		const seen = JSON.parse(ownOrigin.body) as { method: string; body: string; headers: Record<string, string> };
		expect(seen.method).toBe("POST");
		expect(seen.body).toBe('{"a":1}');
		// The rewrite made the dev server's own origin check pass.
		expect(seen.headers.origin).toBe(`http://127.0.0.1:${upstream.port}`);
	});

	it("rewrites a same-app redirect onto the preview origin and surfaces a foreign one", async () => {
		const target = { port: 0 };
		const redirectUpstream = await startUpstream((request, response) => {
			const url = request.url ?? "";
			if (url.startsWith("/rel")) {
				response.writeHead(302, { location: "/next?x=1" });
				response.end();
				return;
			}
			if (url.startsWith("/same-absolute")) {
				response.writeHead(302, { location: `http://127.0.0.1:${target.port}/next` });
				response.end();
				return;
			}
			response.writeHead(302, { location: "http://db.internal:5432/login" });
			response.end();
		});
		target.port = redirectUpstream.port;
		const redirectUrl = await reserveGeneration({
			workspaceId: "ws-r",
			taskId: "task-r",
			generationId: "gen-redirect",
			upstreamPort: redirectUpstream.port,
		});
		const redirectHost = new URL(redirectUrl).hostname;
		const cookie = await issueSession(redirectHost, "gen-redirect");
		const headers = { cookie };
		const relative = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: redirectHost,
			path: "/rel",
			headers,
		});
		expect(relative.status).toBe(302);
		expect(relative.headers.location).toBe("/next?x=1");
		const sameApp = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: redirectHost,
			path: "/same-absolute",
			headers,
		});
		expect(sameApp.status).toBe(302);
		expect(sameApp.headers.location).toBe(`${redirectUrl}/next`);
		const foreign = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: redirectHost,
			path: "/elsewhere",
			headers,
		});
		expect(foreign.status).toBe(502);
		expect(foreign.headers["x-kanban-preview-gateway"]).toBe("incompatible redirect");
		await redirectUpstream.close();
	});

	it("enforces the frame policy: XFO dropped, app CSP preserved, incompatible CSP surfaced as a configuration error", async () => {
		const frameUpstream = await startUpstream((request, response) => {
			const url = request.url ?? "";
			if (url.startsWith("/none")) {
				response.writeHead(200, { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY" });
				response.end("nope");
				return;
			}
			if (url.startsWith("/csp")) {
				response.writeHead(200, { "content-security-policy": "default-src 'self'", "x-frame-options": "DENY" });
				response.end("ok");
				return;
			}
			response.writeHead(200, { "x-frame-options": "DENY" });
			response.end("ok");
		});
		const frameUrl = await reserveGeneration({
			workspaceId: "ws-f",
			taskId: "task-f",
			generationId: "gen-frame",
			upstreamPort: frameUpstream.port,
		});
		const frameHost = new URL(frameUrl).hostname;
		const cookie = await issueSession(frameHost, "gen-frame");
		const plain = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: frameHost,
			path: "/plain",
			headers: { cookie },
		});
		expect(plain.headers["x-frame-options"]).toBeUndefined();
		expect(plain.headers["content-security-policy"]).toBe(`frame-ancestors ${BOARD_ORIGIN}`);
		const withCsp = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: frameHost,
			path: "/csp",
			headers: { cookie },
		});
		expect(withCsp.headers["content-security-policy"]).toContain("default-src 'self'");
		expect(withCsp.headers["content-security-policy"]).toContain(`frame-ancestors ${BOARD_ORIGIN}`);
		const refused = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: frameHost,
			path: "/none",
			headers: { cookie },
		});
		expect(refused.status).toBe(502);
		expect(refused.headers["x-kanban-preview-gateway"]).toBe("incompatible frame policy");
		await frameUpstream.close();
	});

	it("answers a retired generation with a refusal, and refuses again after (the host is gone)", async () => {
		const cookie = await issueSession(hostname, "gen-live");
		gateway.service.onGenerationRetired("gen-live");
		const stopped = await get("/", { cookie });
		expect(stopped.status).toBe(403);
		expect(stopped.headers["x-kanban-preview-gateway"]).toBe("host not allowed");
	});

	it("refuses a generation the lifecycle stopped confirming, and retires the hostname on the spot", async () => {
		const cookie = await issueSession(hostname, "gen-live");
		// The lifecycle (e.g. an unobserved crash) says "not ready" while the
		// hostname is still registered: the request must fail and retire it.
		lifecycle.live = false;
		const stopped = await get("/", { cookie });
		expect(stopped.status).toBe(403);
		lifecycle.live = true;
		const after = await get("/", { cookie });
		expect(after.headers["x-kanban-preview-gateway"]).toBe("host not allowed");
	});
});

// --- the WebSocket lane ----------------------------------------------------

function acceptFor(key: string): string {
	return createHash("sha1").update(`${key}${WEBSOCKET_GUID}`).digest("base64");
}

interface EchoUpstream {
	port: number;
	close: () => Promise<void>;
}

async function startEchoWsUpstream(): Promise<EchoUpstream> {
	const server = createServer();
	const openSockets = new Set<import("node:stream").Duplex>();
	server.on("upgrade", (request, socket) => {
		openSockets.add(socket);
		socket.on("close", () => openSockets.delete(socket));
		const key = (request.headers["sec-websocket-key"] as string | undefined) ?? "";
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(key)}\r\n\r\n`,
		);
		// Echo whatever the client frames back, byte-for-byte: the gateway pipes raw
		// bytes, so a frame that arrives proves the tunnel both ways.
		socket.on("data", (chunk) => {
			socket.write(chunk);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;
	return {
		port,
		close: () =>
			new Promise<void>((resolve) => {
				// Upgraded sockets are not tracked by server.close(), and the gateway
				// may still hold the tunnel open when a test fails early: destroy them
				// so the hook never waits on a half-dead conversation.
				for (const socket of Array.from(openSockets)) {
					socket.destroy();
				}
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	};
}

describe("preview gateway WebSocket upgrades (live TLS listener)", () => {
	let echo: EchoUpstream;
	let wsHost = "";

	beforeEach(async () => {
		echo = await startEchoWsUpstream();
		const url = await reserveGeneration({
			workspaceId: "ws-ws",
			taskId: "task-ws",
			generationId: "gen-ws",
			upstreamPort: echo.port,
		});
		wsHost = new URL(url).hostname;
	});

	afterEach(async () => {
		await echo.close();
	});

	it("refuses an upgrade with no session", async () => {
		const anonymous = await rawUpgradeAttempt({ port: gateway.port, ca: gateway.ca, hostname: wsHost });
		expect(anonymous.head).toContain("401");
		anonymous.socket.destroy();
	});

	it("refuses an upgrade with a stale session (an invalid socket, per the acceptance list)", async () => {
		const attempt = await rawUpgradeAttempt({
			port: gateway.port,
			ca: gateway.ca,
			hostname: wsHost,
			cookie: `${PREVIEW_GATEWAY_SESSION_COOKIE}=${"f".repeat(64)}`,
		});
		expect(attempt.head).toContain("401");
		attempt.socket.destroy();
	});

	it("tunnels a framed conversation both ways with a valid session, and closes it on retire", async () => {
		const cookie = await issueSession(wsHost, "gen-ws");
		const attempt = await rawUpgradeAttempt({ port: gateway.port, ca: gateway.ca, hostname: wsHost, cookie });
		expect(attempt.head).toContain("101");
		// The accept value is base64: compare it case-sensitively on its own.
		const acceptMatch = /sec-websocket-accept: (\S+)/i.exec(attempt.head);
		expect(acceptMatch?.[1]).toBe(acceptFor("dGhlIHNhbXBsZSBub25jZQ=="));
		// Unmasked text frame "ping" (0x81 0x04) — the mini echo server sends it back.
		const frame = Buffer.from([0x81, 0x04, 0x70, 0x69, 0x6e, 0x67]);
		const echoed = await new Promise<Buffer>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("no echo from the tunnel")), 3000);
			attempt.socket.once("data", (chunk) => {
				clearTimeout(timer);
				resolve(Buffer.from(chunk));
			});
			attempt.socket.write(frame);
		});
		expect(Array.from(echoed.subarray(0, 6))).toEqual(Array.from(frame));
		// "Revoke ... close upgrades": retiring the generation destroys the very
		// socket this tunnel runs on, so a stopped dev server stops streaming.
		const closed = new Promise<void>((resolve) => attempt.socket.once("close", () => resolve()));
		gateway.service.onGenerationRetired("gen-ws");
		await closed;
	});
});
