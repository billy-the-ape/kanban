// ER-02: the preview HTTP/WebSocket proxy.
//
// This module is deliberately the only place that talks to a preview's dev
// server, and it only ever speaks to `target.upstream` — the endpoint the runner
// recorded when the generation became ready. There is no configuration path by
// which a request (or a URL parameter, or a header) can name another upstream,
// and none by which a host port is opened for anything: the gateway is the only
// listener, and its routing table is the generation registry.
//
// The header policy is the security content of the file, so it is stated once,
// in the strip lists below:
//
// * Caller-controlled proxy headers (`X-Forwarded-*`, `Forwarded`, `Via`,
//   `X-Real-IP`, ...) are dropped, not appended to: a dev server that trusts
//   them must not be able to be told it is being addressed through some other
//   proxy, and nothing about the board's own ingress is exported either.
// * `Authorization` / `Proxy-Authorization` are dropped so board credentials
//   (or anything a confused client attaches) never reach task code, and
//   `Referer` is dropped so the board URL — which contains a workspace/task id —
//   never lands in a dev server's request log.
// * Gateway-owned cookies are removed from `Cookie`, and gateway-owned
//   `Set-Cookie` entries are removed from responses, so the preview can observe
//   or manage its own cookies but never the session that gates it.
// * The `Origin` of a request the gateway itself admitted is rewritten to the
//   upstream origin (exact match only). That is what lets a Vite dev server's
//   host/origin checks pass through the gateway *without* setting wildcard
//   `allowedHosts`/`allowedOrigins` anywhere; a foreign Origin is left alone so
//   the dev server's own check still rejects it.
// * `Host` is rewritten to the upstream authority for the same reason: the app
//   sees the loopback address it actually listens on.
//
// Response handling is the mirror: status and headers pass through, hop-by-hop
// headers are removed, same-app redirects are rewritten to the registered
// origin, foreign absolute redirects are surfaced as an error instead of being
// forwarded, and the frame policy is enforced exactly (see `applyFramePolicy`).

import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { request as httpRequest } from "node:http";
import type { Duplex } from "node:stream";
import { PREVIEW_GATEWAY_OWNED_COOKIE_NAMES, type PreviewGatewayTarget } from "./preview-gateway-contract";

/** Concurrency bounds per generation (the plan's "bounded requests and connections"). */
export const MAX_CONCURRENT_REQUESTS_PER_GENERATION = 32;
export const MAX_CONCURRENT_UPGRADES_PER_GENERATION = 4;
/** Long enough for a cold compile request, short enough not to hang forever. */
export const PREVIEW_PROXY_REQUEST_TIMEOUT_MS = 120_000;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Hop-by-hop request/response headers that must not cross a proxy. */
const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
	"connection",
	"keep-alive",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

/** Request headers dropped regardless of value (never forwarded, never appended). */
const STRIPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
	"authorization",
	"proxy-authorization",
	"forwarded",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-forwarded-port",
	"x-forwarded-scheme",
	"x-original-url",
	"x-real-ip",
	"x-frontend-advertised-protocol",
	"client-ip",
	"x-cluster-client-ip",
	"via",
	"front-end-https",
	"x-forwarded-ssl",
	"referer",
	"host", // rebuilt below to the upstream authority
	// `cookie` is handled in the loop below: gateway-owned names are removed and
	// the app's own cookies are forwarded, so it must not be dropped wholesale.
]);

/** Response headers the gateway owns or re-derives. */
const STRIPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
	"x-frame-options", // replaced by the exact frame policy below
	// rebuilt from the upstream cookie minus gateway-owned names
	"set-cookie",
	...HOP_BY_HOP_HEADERS,
]);

export interface GatewayLimiter {
	acquire(key: string, max: number): boolean;
	release(key: string): void;
	active(key: string): number;
}

export function createGatewayLimiter(): GatewayLimiter {
	const active = new Map<string, number>();
	return {
		acquire(key, max) {
			const current = active.get(key) ?? 0;
			if (current >= max) {
				return false;
			}
			active.set(key, current + 1);
			return true;
		},
		release(key) {
			const current = active.get(key) ?? 0;
			if (current <= 1) {
				active.delete(key);
				return;
			}
			active.set(key, current - 1);
		},
		active(key) {
			return active.get(key) ?? 0;
		},
	};
}

/** `https://host[:port]` as seen by the browser. */
export function previewOriginFor(target: PreviewGatewayTarget, gatewayPort: number): string {
	return gatewayPort === 443 ? `https://${target.hostname}` : `https://${target.hostname}:${gatewayPort}`;
}

export function upstreamOriginFor(target: PreviewGatewayTarget): string {
	const host = target.upstream.host.includes(":") ? `[${target.upstream.host}]` : target.upstream.host;
	return `http://${host}:${target.upstream.port}`;
}

/**
 * The request headers to forward: `headers` already carries the caller's values;
 * everything the gateway owns is removed or replaced here (see the file header).
 */
export function buildForwardedRequestHeaders(input: {
	headers: IncomingHttpHeaders;
	target: PreviewGatewayTarget;
	previewOrigin: string;
	upstreamAuthority: string;
	upstreamOrigin: string;
	/**
	 * ER-06: edge-proof headers (the audience identity header and the ingress
	 * token). The gateway reads them to authorize the request; task code never
	 * sees them, so a dev server cannot learn — or replay — the recipient's
	 * edge identity.
	 */
	extraStrippedHeaders?: readonly string[];
}): IncomingHttpHeaders {
	const headers: IncomingHttpHeaders = {};
	const extraStripped = new Set((input.extraStrippedHeaders ?? []).map((name) => name.toLowerCase()));
	for (const [name, value] of Object.entries(input.headers)) {
		const lower = name.toLowerCase();
		if (value === undefined) {
			continue;
		}
		if (STRIPPED_REQUEST_HEADERS.has(lower) || HOP_BY_HOP_HEADERS.has(lower) || extraStripped.has(lower)) {
			continue;
		}
		if (lower === "origin") {
			// Exact-match rewrite only; anything else passes through untouched and
			// is still the dev server's own problem to reject.
			const originValue = Array.isArray(value) ? value[0] : value;
			if (originValue && normalizeOrigin(originValue) === input.previewOrigin) {
				headers.origin = input.upstreamOrigin;
			} else if (originValue) {
				headers.origin = originValue;
			}
			continue;
		}
		if (lower === "cookie") {
			const forwarded = stripCookieNames(value, PREVIEW_GATEWAY_OWNED_COOKIE_NAMES);
			if (forwarded !== null) {
				headers.cookie = forwarded;
			}
			continue;
		}
		headers[lower] = value;
	}
	// The authority the dev server actually listens on (Vite validates Host).
	headers.host = input.upstreamAuthority;
	return headers;
}

export function normalizeOrigin(origin: string): string | null {
	try {
		return new URL(origin).origin;
	} catch {
		return null;
	}
}

/** Remove reserved cookie names from a `Cookie` header value; null when empty. */
export function stripCookieNames(value: string | string[] | undefined, reserved: readonly string[]): string | null {
	if (!value) {
		return null;
	}
	const raw = Array.isArray(value) ? value.join("; ") : value;
	const kept: string[] = [];
	for (const part of raw.split(";")) {
		const trimmed = part.trim();
		if (trimmed.length === 0) {
			continue;
		}
		const eq = trimmed.indexOf("=");
		const name = (eq < 0 ? trimmed : trimmed.slice(0, eq)).trim();
		if (reserved.includes(name)) {
			continue;
		}
		kept.push(trimmed);
	}
	return kept.length > 0 ? kept.join("; ") : null;
}

/**
 * Remove `Set-Cookie` entries for gateway-owned names. Reserved means reserved:
 * an app that mints a same-named cookie would otherwise shadow (or race) the
 * very session that authorizes it, and the collision would be invisible.
 *
 * The `Domain` attribute is stripped from every surviving entry, and with it
 * the sibling-domain lockout: the board and previews share one registrable
 * parent on purpose, so an app that answers with
 * `Set-Cookie: kanban_session=junk; Domain=<parent>` would otherwise be
 * accepted by the browser on board requests too — every later board session
 * then reads as ambiguous/unauthenticated (`extractSessionTokenFromCookie`),
 * and re-login does not help because only `__Host-kanban_session` is reissued.
 * Stripping `Domain` makes the cookie host-only on the preview host, which is
 * what the docs already promise ("app cookies are host-only on the preview
 * host"): now it is enforced, not just the browser default an attribute-free
 * `Set-Cookie` would have given.
 */
export function filterSetCookieHeaders(values: string | string[] | undefined, reserved: readonly string[]): string[] {
	if (!values) {
		return [];
	}
	const list = Array.isArray(values) ? values : [values];
	return list
		.filter((entry) => {
			const first = entry.split(";")[0] ?? "";
			const eq = first.indexOf("=");
			const name = (eq < 0 ? first : first.slice(0, eq)).trim();
			return !reserved.includes(name);
		})
		.map((entry) => entry.replace(/;\s*domain\s*=[^;]*/gi, ""));
}

export interface FramePolicyOutcome {
	/** Header set on the proxied response; empty when the upstream policy conflicts. */
	headers: Record<string, string>;
	conflict: string | null;
}

/**
 * The preview's frame policy is the exact Kanban origin (ER-03 embeds it in an
 * iframe *and* it may be opened standalone, which framing headers never restrict).
 * The app's own CSP is preserved directive-for-directive — only
 * `frame-ancestors` is touched. When the app *declared* a `frame-ancestors` that
 * cannot admit the board origin, that is a configuration error to surface, not
 * something to silently override: the operator needs to know their app refuses
 * the embedding the feature is built on.
 */
export function applyFramePolicy(input: { upstreamCsp: string | undefined; boardOrigin: string }): FramePolicyOutcome {
	if (!input.upstreamCsp) {
		return { headers: { "content-security-policy": `frame-ancestors ${input.boardOrigin}` }, conflict: null };
	}
	const directives = input.upstreamCsp
		.split(";")
		.map((directive) => directive.trim())
		.filter((directive) => directive.length > 0);
	const frameAncestors = directives
		.filter((directive) => directive.toLowerCase().startsWith("frame-ancestors"))
		.map((directive) => directive.slice("frame-ancestors".length).trim());
	if (frameAncestors.length === 0) {
		const rebuilt = `${input.upstreamCsp.replace(/;\s*$/, "")}; frame-ancestors ${input.boardOrigin}`;
		return { headers: { "content-security-policy": rebuilt }, conflict: null };
	}
	const admitsBoard = frameAncestors.some((sources) => cspFrameSourcesAdmit(sources, input.boardOrigin));
	if (!admitsBoard) {
		return {
			headers: {},
			conflict: `the preview app sends CSP frame-ancestors (${frameAncestors.join(" | ")}) that cannot admit the Kanban origin ${input.boardOrigin}.`,
		};
	}
	return { headers: { "content-security-policy": input.upstreamCsp }, conflict: null };
}

/**
 * A conservative `frame-ancestors` matcher: admits `*`, an exact source
 * match, a scheme source (`https:`), or a host-wildcard source
 * (`https://*.example.com`) covering the board host. Anything it does not
 * understand is treated as *not* admitting, so the conflict surfaces instead of
 * an assumed-OK embed that the browser then refuses.
 */
export function cspFrameSourcesAdmit(sources: string, boardOrigin: string): boolean {
	for (const rawSource of sources.split(/\s+/)) {
		const source = rawSource.trim();
		if (source.length === 0) {
			continue;
		}
		if (source === "*") {
			// A fully permissive policy admits the board; refusing it would 502 every
			// response from an app that deliberately frames itself anywhere.
			return true;
		}
		if (source === "self" || source === "'self'") {
			// `'self'` inside a preview response means the preview itself, which never
			// embeds it; only `*` admits the board.
			continue;
		}
		if (/^[a-z][a-z0-9+.-]*:$/i.test(source)) {
			if (source.toLowerCase() === "https:") {
				return true;
			}
			continue;
		}
		let candidate = source;
		let candidateHasScheme = true;
		if (!candidate.includes("://")) {
			candidateHasScheme = false;
			candidate = `https://${candidate}`;
		}
		let url: URL;
		try {
			url = new URL(candidate);
		} catch {
			continue;
		}
		let board: URL;
		try {
			board = new URL(boardOrigin);
		} catch {
			return false;
		}
		if (candidateHasScheme && url.protocol !== board.protocol) {
			continue;
		}
		const portMatches = url.port.length === 0 ? true : url.port === board.port;
		if (url.hostname.startsWith("*.")) {
			const suffix = url.hostname.slice(1); // ".example.com"
			if (board.hostname.toLowerCase().endsWith(suffix.toLowerCase()) && portMatches) {
				return true;
			}
			continue;
		}
		if (url.hostname.toLowerCase() === board.hostname.toLowerCase() && portMatches) {
			return true;
		}
	}
	return false;
}

export interface LocationRewrite {
	value: string | null;
	conflict: string | null;
}

/**
 * Same-app redirects (upstream host, or a bare relative path) are preserved —
 * relative to the *preview* origin. An absolute URL pointing anywhere else is
 * refused rather than forwarded: emitting it would send the browser to a host
 * the operator never authorized (and it usually means the app needs a base URL
 * the gateway cannot invent).
 */
export function rewriteLocationHeader(input: {
	location: string;
	upstreamOrigin: string;
	previewOrigin: string;
}): LocationRewrite {
	if (!input.location.includes("://") && !input.location.startsWith("//")) {
		// Relative (including `/path`, `path/x`, `?q`, `#frag`) — keep verbatim;
		// the browser resolves it against the preview origin.
		return { value: input.location, conflict: null };
	}
	let url: URL;
	try {
		url = new URL(input.location, `${input.previewOrigin}/`);
	} catch {
		return { value: null, conflict: `the preview sent an unreadable Location (${input.location.slice(0, 200)}).` };
	}
	const targetOrigin = normalizeOrigin(input.upstreamOrigin);
	if (url.origin === targetOrigin) {
		const rewritten = `${input.previewOrigin}${url.pathname}${url.search}${url.hash}`;
		return { value: rewritten, conflict: null };
	}
	if (url.origin === input.previewOrigin) {
		return { value: input.location, conflict: null };
	}
	return {
		value: null,
		conflict: `the preview issued an absolute redirect to ${url.origin}, which is outside the registered preview origin ${input.previewOrigin}.`,
	};
}

export interface ProxyRequestDeps {
	target: PreviewGatewayTarget;
	previewOrigin: string;
	boardOrigin: string;
	limiter: GatewayLimiter;
	timeoutMs?: number;
	/** ER-06: edge-proof headers to strip before forwarding (see `buildForwardedRequestHeaders`). */
	edgeProofHeaders?: readonly string[];
	warn: (message: string) => void;
}

/**
 * Stream one HTTP exchange to the generation's endpoint and back. Returns after
 * the response completes; the caller has already authenticated the request.
 */
export async function proxyPreviewHttpRequest(
	request: IncomingMessage,
	response: ServerResponse,
	deps: ProxyRequestDeps,
): Promise<void> {
	const { target } = deps;
	const key = target.generationId;
	if (!deps.limiter.acquire(key, MAX_CONCURRENT_REQUESTS_PER_GENERATION)) {
		response.writeHead(429, {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-store",
			"Retry-After": "1",
		});
		response.end("The preview is at its request limit; retry shortly.\n");
		return;
	}
	let settled = false;
	const release = () => {
		if (!settled) {
			settled = true;
			deps.limiter.release(key);
		}
	};
	const timeoutMs = deps.timeoutMs ?? PREVIEW_PROXY_REQUEST_TIMEOUT_MS;
	const upstreamAuthority = `${target.upstream.host.includes(":") ? `[${target.upstream.host}]` : target.upstream.host}:${target.upstream.port}`;
	const upstreamOrigin = upstreamOriginFor(target);
	const headers = buildForwardedRequestHeaders({
		headers: request.headers,
		target,
		previewOrigin: deps.previewOrigin,
		upstreamAuthority,
		upstreamOrigin,
		extraStrippedHeaders: deps.edgeProofHeaders,
	});

	const upstreamRequest = httpRequest(
		{
			host: target.upstream.host,
			port: target.upstream.port,
			method: request.method ?? "GET",
			path: request.url ?? "/",
			headers,
			timeout: timeoutMs,
		},
		(upstreamResponse) => {
			const status = upstreamResponse.statusCode ?? 502;
			const outHeaders: Record<string, string | string[]> = {};
			for (const [name, value] of Object.entries(upstreamResponse.headers)) {
				const lower = name.toLowerCase();
				if (value === undefined || STRIPPED_RESPONSE_HEADERS.has(lower)) {
					continue;
				}
				outHeaders[lower] = value as string | string[];
			}
			// Redirects: rewrite same-app, surface foreign.
			if (REDIRECT_STATUSES.has(status) && typeof upstreamResponse.headers.location === "string") {
				const rewrite = rewriteLocationHeader({
					location: upstreamResponse.headers.location,
					upstreamOrigin,
					previewOrigin: deps.previewOrigin,
				});
				if (rewrite.conflict) {
					upstreamResponse.resume();
					respondGatewayError(response, 502, "incompatible redirect", rewrite.conflict);
					return;
				}
				outHeaders.location = rewrite.value ?? "/";
			}
			// Frame policy: exact board origin, preserving the app's other policies.
			const frame = applyFramePolicy({
				upstreamCsp: firstHeaderValue(upstreamResponse.headers["content-security-policy"]),
				boardOrigin: deps.boardOrigin,
			});
			if (frame.conflict) {
				upstreamResponse.resume();
				respondGatewayError(response, 502, "incompatible frame policy", frame.conflict);
				return;
			}
			Object.assign(outHeaders, frame.headers);
			const setCookie = filterSetCookieHeaders(
				upstreamResponse.headers["set-cookie"],
				PREVIEW_GATEWAY_OWNED_COOKIE_NAMES,
			);
			if (setCookie.length > 0) {
				outHeaders["set-cookie"] = setCookie;
			}
			response.writeHead(status, outHeaders);
			upstreamResponse.pipe(response);
			upstreamResponse.on("end", release);
			upstreamResponse.on("error", () => {
				release();
				response.destroy();
			});
			response.on("close", release);
		},
	);
	upstreamRequest.on("timeout", () => {
		if (!response.headersSent) {
			respondGatewayError(response, 504, "upstream timeout", "the preview took too long to answer this request.");
		}
		upstreamRequest.destroy();
		release();
	});
	upstreamRequest.on("error", (error) => {
		release();
		if (!response.headersSent) {
			const code = (error as NodeJS.ErrnoException).code ?? "ERR";
			deps.warn(`preview proxy error for ${target.hostname}: ${code}`);
			respondGatewayError(
				response,
				502,
				"upstream unavailable",
				"the preview is not answering; it may have stopped.",
			);
		} else {
			response.destroy();
		}
	});
	response.on("close", release);
	response.on("finish", release);
	if (
		request.method === "GET" ||
		request.method === "HEAD" ||
		request.method === "DELETE" ||
		request.method === "TRACE"
	) {
		upstreamRequest.end();
	} else {
		request.pipe(upstreamRequest);
		request.on("error", () => {
			upstreamRequest.destroy();
			release();
		});
	}
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
	if (Array.isArray(value)) {
		return value[0];
	}
	return value;
}

/** Gateway-level errors: terse, no secrets, never an upstream port/host dump. */
export function respondGatewayError(response: ServerResponse, status: number, code: string, detail: string): void {
	response.writeHead(status, {
		"Content-Type": "text/plain; charset=utf-8",
		"Cache-Control": "no-store",
		"Referrer-Policy": "no-referrer",
		"X-Kanban-Preview-Gateway": code,
	});
	response.end(`kanban preview gateway: ${code}. ${detail}\n`);
}

export interface ProxyUpgradeDeps {
	target: PreviewGatewayTarget;
	previewOrigin: string;
	limiter: GatewayLimiter;
	/** ER-06: edge-proof headers to strip before forwarding (see `buildForwardedRequestHeaders`). */
	edgeProofHeaders?: readonly string[];
	warn: (message: string) => void;
}

/**
 * Stream one WebSocket upgrade (HMR, dev-server sockets) to the generation.
 * The caller has verified Host, the live generation, and the session cookie.
 */
export function proxyPreviewUpgrade(
	request: IncomingMessage,
	socket: Duplex,
	head: Buffer,
	deps: ProxyUpgradeDeps,
): void {
	const { target } = deps;
	const key = `ws:${target.generationId}`;
	if (!deps.limiter.acquire(key, MAX_CONCURRENT_UPGRADES_PER_GENERATION)) {
		socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nRetry-After: 1\r\n\r\n");
		socket.destroy();
		return;
	}
	let released = false;
	const release = () => {
		if (!released) {
			released = true;
			deps.limiter.release(key);
		}
	};
	const upstreamAuthority = `${target.upstream.host.includes(":") ? `[${target.upstream.host}]` : target.upstream.host}:${target.upstream.port}`;
	const headers = buildForwardedRequestHeaders({
		headers: request.headers,
		target,
		previewOrigin: deps.previewOrigin,
		upstreamAuthority,
		upstreamOrigin: upstreamOriginFor(target),
		extraStrippedHeaders: deps.edgeProofHeaders,
	});
	// The upgrade handshake headers must survive verbatim (they are not hop-by-hop
	// in the forwarding sense — the tunnel is the same conversation).
	headers.upgrade = Array.isArray(request.headers.upgrade)
		? (request.headers.upgrade[0] ?? "websocket")
		: (request.headers.upgrade ?? "websocket");
	headers.connection = "Upgrade";
	const upstreamRequest = httpRequest({
		host: target.upstream.host,
		port: target.upstream.port,
		method: "GET",
		path: request.url ?? "/",
		headers,
	});
	const fail = (statusLine: string, reason: string) => {
		release();
		deps.warn(`preview upgrade refused for ${target.hostname}: ${reason}`);
		socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
		socket.destroy();
	};
	upstreamRequest.on("upgrade", (upstreamResponse, upstreamSocket, upstreamHead) => {
		// RFC 6455 requires both headers on the 101; browsers and `ws` reject the
		// handshake without them, so they are written even when a lenient upstream
		// omitted them (a raw-bytes test client would otherwise hide that).
		const lines = ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade"];
		const copy = ["sec-websocket-accept", "sec-websocket-protocol", "sec-websocket-extensions"];
		for (const name of copy) {
			const value = upstreamResponse.headers[name];
			if (value !== undefined) {
				lines.push(`${name}: ${Array.isArray(value) ? (value[0] ?? "") : value}`);
			}
		}
		socket.write(`${lines.join("\r\n")}\r\n\r\n`);
		if (upstreamHead.length > 0) {
			// The upstream sent its first frame (Vite's `connected` message does this)
			// in the same read as the 101: those bytes are already off `upstreamSocket`,
			// so deliver them before the pipe takes over or the first message is lost.
			socket.write(upstreamHead);
		}
		// The tunnel: client socket <-> upstream socket, with the pre-upgrade bytes
		// the upstream saw replayed in the right direction (ours never rewinds the
		// client's already-consumed request head).
		const forwardUp = () => {
			const flow = () => {
				if (upstreamSocket.write(head) === false) {
					// Nothing meaningful to backpressure at handshake time.
				}
			};
			flow();
		};
		forwardUp();
		upstreamSocket
			.pipe(socket)
			.pipe(upstreamSocket)
			.on("error", () => {
				upstreamSocket.destroy();
				socket.destroy();
			});
		socket.on("close", () => {
			upstreamSocket.destroy();
			release();
		});
		upstreamSocket.on("close", () => {
			socket.destroy();
			release();
		});
		socket.on("error", () => {
			upstreamSocket.destroy();
			release();
		});
		upstreamSocket.on("error", () => {
			socket.destroy();
			release();
		});
	});
	upstreamRequest.on("response", (upstreamResponse) => {
		// The dev server answered the upgrade as plain HTTP: refuse rather than
		// present a browser-visible response body through a socket it no longer owns.
		const status = upstreamResponse.statusCode ?? 400;
		upstreamResponse.resume();
		fail("502 Bad Gateway", `upstream answered the upgrade with ${status}`);
	});
	upstreamRequest.on("error", (error) => {
		fail("502 Bad Gateway", String((error as NodeJS.ErrnoException).code ?? error.message));
	});
	upstreamRequest.on("timeout", () => {
		upstreamRequest.destroy();
	});
	socket.on("close", () => {
		upstreamRequest.destroy();
		release();
	});
	upstreamRequest.end();
}
