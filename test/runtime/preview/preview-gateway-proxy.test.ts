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
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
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
import { MAX_SESSIONS_PER_GENERATION } from "../../../src/preview/preview-gateway-sessions";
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

	it("strips ER-06 edge-proof headers so task code never sees the recipient's identity", () => {
		const headers = buildForwardedRequestHeaders({
			...base,
			headers: {
				"x-tailnet-user": "alice@example.com",
				"x-kanban-share-edge-token": "the-shared-edge-secret",
				"content-type": "application/json",
			},
			extraStrippedHeaders: ["x-tailnet-user", "x-kanban-share-edge-token"],
		});
		expect(headers["x-tailnet-user"]).toBeUndefined();
		expect(headers["x-kanban-share-edge-token"]).toBeUndefined();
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

	it("strips the Domain attribute so an app cookie cannot spill onto the board's sibling", () => {
		// Board and previews share one registrable parent; a forwarded
		// `Domain=.preview.test kanban_session=junk` would ride on every board
		// request and lock the operator out (ambiguous session => unauthenticated).
		const kept = filterSetCookieHeaders(
			"kanban_session=junk; Domain=preview.test; Path=/; Max-Age=60000",
			PREVIEW_GATEWAY_OWNED_COOKIE_NAMES,
		);
		expect(kept).toEqual(["kanban_session=junk; Path=/; Max-Age=60000"]);
		expect(
			filterSetCookieHeaders(["a=1; domain=.preview.test; HttpOnly"], PREVIEW_GATEWAY_OWNED_COOKIE_NAMES),
		).toEqual(["a=1; HttpOnly"]);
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
		// A fully permissive policy admits the board; refusing `*` would 502 every
		// response from an app that deliberately frames itself anywhere.
		expect(cspFrameSourcesAdmit("*", BOARD_ORIGIN)).toBe(true);
		expect(cspFrameSourcesAdmit(`'self' *`, BOARD_ORIGIN)).toBe(true);
	});

	it("does not treat a permissive frame-ancestors as a conflict", () => {
		const result = applyFramePolicy({
			upstreamCsp: "default-src 'none'; frame-ancestors *",
			boardOrigin: BOARD_ORIGIN,
		});
		expect(result.conflict).toBeNull();
		// The app's own policy is preserved verbatim — nothing is appended over a `*`.
		expect(result.headers["content-security-policy"]).toBe("default-src 'none'; frame-ancestors *");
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

	it("keeps app cookies host-only on the wire: forwarded Set-Cookie loses Domain, reserved names are gone", async () => {
		const cookieUpstream = await startUpstream((_request, response) => {
			response.setHeader("set-cookie", [
				"theme=dark; Path=/; Max-Age=60",
				"kanban_session=junk; Domain=preview.test; Path=/; Max-Age=60000",
				"__Host-kanban_preview_session=spoof; Path=/; Secure",
			]);
			response.statusCode = 200;
			response.end("ok");
		});
		const url = await reserveGeneration({
			workspaceId: "ws-cookie",
			taskId: "task-cookie",
			generationId: "gen-cookie",
			upstreamPort: cookieUpstream.port,
		});
		const cookieHost = new URL(url).hostname;
		const cookie = await issueSession(cookieHost, "gen-cookie");
		try {
			const response = await gatewayRequest({
				port: gateway.port,
				ca: gateway.ca,
				hostname: cookieHost,
				path: "/",
				headers: { cookie },
			});
			expect(response.status).toBe(200);
			const setCookie = (response.headers["set-cookie"] as string[] | undefined) ?? [];
			expect(setCookie).toContain("theme=dark; Path=/; Max-Age=60");
			// The sibling-lockout payload survives only as a host-only cookie on the
			// preview host — the browser will never attach it to board requests.
			expect(setCookie.find((entry) => entry.startsWith("kanban_session="))).toBe(
				"kanban_session=junk; Path=/; Max-Age=60000",
			);
			expect(setCookie.some((entry) => entry.toLowerCase().includes("domain"))).toBe(false);
			expect(setCookie.some((entry) => entry.includes("preview_session"))).toBe(false);
		} finally {
			await cookieUpstream.close();
		}
	});

	it("a repeating operator is never locked out of the bootstrap lane: the cap evicts, never 429s", async () => {
		// The defect this closes: every "Open Preview" redeems its own one-time
		// grant, the browser keeps exactly one cookie (each prior record orphaned),
		// and the grant was consumed before any session decision — so a cap that
		// *refused* turned 17 ordinary opens into an unrecoverable 429.
		const bootstrapOnce = async (cookie?: string) => {
			const access = await gateway.service.requestAccess({
				workspaceId: "ws-1",
				taskId: "task-1",
				policy: "local-bypass",
			});
			if (!access.ok || access.grant === null) {
				throw new Error(`access refused: ${access.reason ?? "unknown"}`);
			}
			const response = await gatewayRequest({
				port: gateway.port,
				ca: gateway.ca,
				hostname,
				path: "/__kanban/bootstrap",
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
				body: `grant=${access.grant}`,
			});
			const setCookie = response.headers["set-cookie"];
			const raw = Array.isArray(setCookie) ? (setCookie[0] ?? "") : (setCookie ?? "");
			return {
				status: response.status,
				session: /__Host-kanban_preview_session=([^;]+)/.exec(raw)?.[1] ?? null,
			};
		};
		// One browser reopening the preview twenty times: the cookie replaces, the
		// records converge to a single row — no orphan pile-up toward the cap.
		let cookie: string | undefined;
		for (let index = 0; index < 20; index += 1) {
			const opened = await bootstrapOnce(cookie);
			expect(opened.status).toBe(303);
			expect(opened.session).not.toBeNull();
			cookie = `${PREVIEW_GATEWAY_SESSION_COOKIE}=${opened.session}`;
		}
		expect(gateway.service.sessions.size).toBe(1);
		// Cookie-less bootstraps past the cap (stale cookies ignored, many clients):
		// still bounded state, still never a refusal, and the newest session works.
		let lastSession: string | null = null;
		for (let index = 0; index < MAX_SESSIONS_PER_GENERATION + 2; index += 1) {
			const opened = await bootstrapOnce();
			expect(opened.status).toBe(303);
			lastSession = opened.session;
		}
		expect(gateway.service.sessions.size).toBeLessThanOrEqual(MAX_SESSIONS_PER_GENERATION);
		expect(gateway.service.sessions.validate(lastSession, hostname, "gen-live")).toBe("ok");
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

/** A server-to-client (unmasked) text frame, the way a dev server writes one. */
function unmaskedTextFrame(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	if (payload.length > 125) {
		throw new Error("fixture frames stay inside the 7-bit length prefix");
	}
	return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
}

/**
 * Decode a client text frame (always masked) into its payload. A *real* dev
 * server never echoes raw bytes back — a masked frame on the server-to-client
 * direction is a protocol violation a spec-conformant client (the `ws` tests
 * below) rejects outright — so the fixtures unmask and answer with their own
 * unmasked frame, like HMR servers do.
 */
function maskedClientFramePayload(frame: Buffer): Buffer | null {
	if (frame.length < 6) {
		return null;
	}
	const first = frame[0] ?? 0;
	const second = frame[1] ?? 0;
	if ((first & 0x80) === 0 || (first & 0x0f) !== 0x1 || (second & 0x80) === 0) {
		return null; // only masked, unfragmented, short text frames in these fixtures
	}
	const length = second & 0x7f;
	if (frame.length < 6 + length || length > 125) {
		return null;
	}
	const key = frame.subarray(2, 6);
	const payload = Buffer.from(frame.subarray(6, 6 + length));
	for (let i = 0; i < payload.length; i += 1) {
		payload[i] = (payload[i] ?? 0) ^ (key[i % 4] ?? 0);
	}
	return payload;
}

/** Rewrites the socket handler shared by the two upstream fixtures. */
function echoAsServerSocket(socket: Duplex): void {
	socket.on("data", (chunk) => {
		const payload = maskedClientFramePayload(Buffer.from(chunk));
		if (payload !== null) {
			socket.write(unmaskedTextFrame(payload.toString("utf8")));
		}
	});
}

interface EchoUpstream {
	port: number;
	close: () => Promise<void>;
}

async function startEchoWsUpstream(): Promise<EchoUpstream> {
	const server = createServer();
	const openSockets = new Set<Duplex>();
	server.on("upgrade", (request, socket) => {
		openSockets.add(socket);
		saveClose(openSockets, socket);
		const key = (request.headers["sec-websocket-key"] as string | undefined) ?? "";
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(key)}\r\n\r\n`,
		);
		// Echo whatever the client frames back (unmasked, as a server must): the
		// gateway pipes raw bytes, so a frame that arrives proves the tunnel both ways.
		echoAsServerSocket(socket);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;
	return { port, close: closeWsUpstream(server, openSockets) };
}

/**
 * Like the echo upstream, but the first frame is written *with* the 101 in one
 * socket write — the way Vite's HMR `connected` message actually arrives. The
 * gateway receives those bytes as `upstreamHead` (they are already off the
 * upstream socket when the upgrade callback fires); dropping them here is
 * deterministic, not a race, so this is the fixture that proves the replay.
 */
async function startEarlyFrameWsUpstream(earlyText: string): Promise<EchoUpstream> {
	const server = createServer();
	const openSockets = new Set<Duplex>();
	server.on("upgrade", (request, socket) => {
		openSockets.add(socket);
		saveClose(openSockets, socket);
		const key = (request.headers["sec-websocket-key"] as string | undefined) ?? "";
		socket.write(
			Buffer.concat([
				Buffer.from(
					`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(key)}\r\n\r\n`,
					"latin1",
				),
				unmaskedTextFrame(earlyText),
			]),
		);
		echoAsServerSocket(socket);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;
	return { port, close: closeWsUpstream(server, openSockets) };
}

function saveClose(sockets: Set<Duplex>, socket: Duplex): void {
	socket.on("close", () => sockets.delete(socket));
}

function closeWsUpstream(server: ReturnType<typeof createServer>, openSockets: Set<Duplex>): () => Promise<void> {
	return () =>
		new Promise<void>((resolve) => {
			// Upgraded sockets are not tracked by server.close(), and the gateway
			// may still hold the tunnel open when a test fails early: destroy them
			// so the hook never waits on a half-dead conversation.
			for (const socket of Array.from(openSockets)) {
				socket.destroy();
			}
			server.closeAllConnections?.();
			server.close(() => resolve());
		});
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

	it("refuses an upgrade whose Origin is a sibling preview, even with this preview's valid session", async () => {
		// SameSite=Lax does not apply to WebSocket handshakes and board/previews are
		// same-site siblings, so preview B's page gets A's session cookie attached to
		// `new WebSocket("wss://a...")` by the browser. The gateway's own origin check
		// — not the dev server behind it — is what refuses this.
		const cookie = await issueSession(wsHost, "gen-ws");
		const foreign = await rawUpgradeAttempt({
			port: gateway.port,
			ca: gateway.ca,
			hostname: wsHost,
			cookie,
			origin: "https://sibling.preview.test",
		});
		expect(foreign.head).toContain("403");
		// The browser's own-origin handshake (Origin equals this preview's origin,
		// port included) keeps working…
		const own = await rawUpgradeAttempt({
			port: gateway.port,
			ca: gateway.ca,
			hostname: wsHost,
			cookie,
			origin: `https://${wsHost}:${gateway.port}`,
		});
		expect(own.head).toContain("101");
		own.socket.destroy();
		// …and so does the Origin-less CLI-style client (browsers always send an
		// Origin, so its absence identifies a non-browser client, not an attack).
		const headless = await rawUpgradeAttempt({ port: gateway.port, ca: gateway.ca, hostname: wsHost, cookie });
		expect(headless.head).toContain("101");
		headless.socket.destroy();
	});

	it("answers a real WebSocket client with the headers the spec requires and replays the upstream's early frame", async () => {
		// The raw-socket tests above cannot see either half of this defect: a real
		// client (browser or `ws`) rejects a 101 without `Upgrade`/`Connection`, and
		// the frame Vite writes with its 101 arrives as `upstreamHead`, bytes already
		// consumed from the upstream socket — without an explicit replay they are lost.
		const earlyServer = await startEarlyFrameWsUpstream("early");
		const url = await reserveGeneration({
			workspaceId: "ws-early",
			taskId: "task-early",
			generationId: "gen-early",
			upstreamPort: earlyServer.port,
		});
		const earlyHost = new URL(url).hostname;
		const cookie = await issueSession(earlyHost, "gen-early");
		const ws = new WebSocket(`wss://${earlyHost}:${gateway.port}/?token=xyz`, {
			headers: { cookie },
			// `earlyHost` has no DNS record (neither does a real wildcard without a
			// resolver): dial the listener directly while keeping SNI and full
			// verification against the pinned fixture CA.
			createConnection: () =>
				tlsConnect({ host: "127.0.0.1", port: gateway.port, servername: earlyHost, ca: gateway.ca }),
		});
		const messages: string[] = [];
		ws.on("open", () => {
			ws.send("ping");
		});
		const conversation = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("the real client received no messages")), 4000);
			ws.on("message", (data) => {
				messages.push(String(data));
				if (messages.length >= 2) {
					clearTimeout(timer);
					resolve();
				}
			});
			ws.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
		});
		try {
			await conversation;
			expect(messages[0]).toBe("early"); // the upstreamHead replay, not a swallowed frame
			expect(messages[1]).toBe("ping"); // the echo, through a spec-conformant tunnel
			ws.close();
		} finally {
			await earlyServer.close();
		}
	});

	it("tunnels a framed conversation both ways with a valid session, and closes it on retire", async () => {
		const cookie = await issueSession(wsHost, "gen-ws");
		const attempt = await rawUpgradeAttempt({ port: gateway.port, ca: gateway.ca, hostname: wsHost, cookie });
		expect(attempt.head).toContain("101");
		// The accept value is base64: compare it case-sensitively on its own.
		const acceptMatch = /sec-websocket-accept: (\S+)/i.exec(attempt.head);
		expect(acceptMatch?.[1]).toBe(acceptFor("dGhlIHNhbXBsZSBub25jZQ=="));
		// A masked text frame "ping" per RFC 6455 — client-to-server frames must be
		// masked, and the fixture answers with an unmasked server frame, so the byte
		// comparison below proves the tunnel passed both directions unmodified.
		const frame = Buffer.from([0x81, 0x84, 0x12, 0x34, 0x56, 0x78, 0x62, 0x5d, 0x38, 0x1f]);
		const expected = Buffer.from([0x81, 0x04, 0x70, 0x69, 0x6e, 0x67]);
		const echoed = await new Promise<Buffer>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("no echo from the tunnel")), 3000);
			attempt.socket.once("data", (chunk) => {
				clearTimeout(timer);
				resolve(Buffer.from(chunk));
			});
			attempt.socket.write(frame);
		});
		expect(Array.from(echoed)).toEqual(Array.from(expected));
		// "Revoke ... close upgrades": retiring the generation destroys the very
		// socket this tunnel runs on, so a stopped dev server stops streaming.
		const closed = new Promise<void>((resolve) => attempt.socket.once("close", () => resolve()));
		gateway.service.onGenerationRetired("gen-ws");
		await closed;
	});
});
