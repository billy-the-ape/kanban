import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import {
	getKanbanRuntimeHost,
	getKanbanRuntimeOrigin,
	getKanbanRuntimePort,
	isKanbanRemoteHost,
} from "../core/runtime-endpoint";
import { getDevServerHosts, getDevServerOrigins } from "./dev-server-origins";

export type CorsDecision =
	| { kind: "allow"; origin: string | null }
	| { kind: "preflight"; origin: string }
	| { kind: "reject"; origin: string };

export interface CorsGateInput {
	method: string | undefined;
	originHeader: string | undefined;
	allowedOrigin: string;
	/**
	 * Exact origins allowed to act as this runtime's front end. Defaults to
	 * `KANBAN_DEV_SERVER_ORIGINS` in development (ER-04) and to nothing elsewhere; injectable so a
	 * test can state both halves of the rule next to the assertion.
	 */
	devServerOrigins?: readonly string[];
}

const isDev = process.env.NODE_ENV === "development";

export function evaluateCors(input: CorsGateInput): CorsDecision {
	const origin = input.originHeader || null;
	const isPreflight = input.method === "OPTIONS";

	if (origin === null) {
		return { kind: "allow", origin: null };
	}

	const devServerOrigins = input.devServerOrigins ?? getDevServerOrigins();
	const isDevServer = origin !== null && devServerOrigins.includes(origin);

	if (origin !== input.allowedOrigin && !isDevServer) {
		return { kind: "reject", origin };
	}

	if (isPreflight) {
		return { kind: "preflight", origin };
	}

	return { kind: "allow", origin };
}

export interface HostGateInput {
	hostHeader: string | undefined;
	allowedHosts: ReadonlySet<string>;
}

export type HostDecision = { kind: "allow" } | { kind: "reject"; host: string | null };

export function evaluateHost(input: HostGateInput): HostDecision {
	if (!input.hostHeader) {
		return { kind: "reject", host: null };
	}

	if (!input.allowedHosts.has(input.hostHeader.toLowerCase())) {
		return { kind: "reject", host: input.hostHeader };
	}

	return { kind: "allow" };
}

/**
 * ER-02 backstop behind the exact-Origin CORS gate. A sibling preview origin and
 * the board are same-SITE to the browser (sibling HTTPS hosts by design, so the
 * board session survives the preview frame), so `SameSite` is not the control
 * here — the exact-origin check is. `evaluateCors` already rejects any request
 * that *carries* a foreign `Origin`; this closes the mirror case where a
 * browser-initiated state-changing request would arrive with the browser's own
 * `Sec-Fetch-Site: cross-site` marker but no `Origin` at all. Non-browser
 * clients (the CLI, health checks) send neither marker, which is what keeps
 * legitimate CLI traffic untouched.
 */
export interface CrossSiteMethodGateInput {
	method: string | undefined;
	originHeader: string | undefined;
	secFetchSiteHeader: string | string[] | undefined;
}

const SAFE_CROSS_SITE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export type CrossSiteMethodDecision = { kind: "allow" } | { kind: "reject" };

export function evaluateCrossSiteBrowserMutation(input: CrossSiteMethodGateInput): CrossSiteMethodDecision {
	const method = (input.method ?? "GET").toUpperCase();
	if (SAFE_CROSS_SITE_METHODS.has(method)) {
		// Reads are the read-only surface (tRPC queries); blocking them would break
		// navigations the pilot legitimately performs.
		return { kind: "allow" };
	}
	if (input.originHeader !== undefined && input.originHeader !== "") {
		// `evaluateCors` owns the decision when an Origin is present.
		return { kind: "allow" };
	}
	const secFetchSite = Array.isArray(input.secFetchSiteHeader)
		? input.secFetchSiteHeader[0]
		: input.secFetchSiteHeader;
	if (secFetchSite === "cross-site") {
		return { kind: "reject" };
	}
	return { kind: "allow" };
}

/**
 * ER-02: the board's frame policy while a preview gateway is configured.
 * Framing stays with the board's own origin plus the wildcard preview origin —
 * the only sibling frames the pilot performs are Kanban's own preview hosts.
 * With no gateway configured the board's historical (unrestricted) framing is
 * preserved untouched.
 */
export function boardFramePolicyHeader(previewWildcardOrigin: string | null): Record<string, string> {
	if (previewWildcardOrigin === null) {
		return {};
	}
	return { "Content-Security-Policy": `frame-ancestors 'self' ${previewWildcardOrigin}` };
}

export function getAllowedHostHeaders(): ReadonlySet<string> {
	const port = getKanbanRuntimePort();
	const boundHost = getKanbanRuntimeHost().toLowerCase();
	const allowed = new Set<string>();
	const addHostPort = (host: string) => {
		allowed.add(`${host}:${port}`);
	};

	if (isKanbanRemoteHost()) {
		addHostPort(boundHost);
		return allowed;
	}

	addHostPort("localhost");
	addHostPort("127.0.0.1");
	if (isDev) {
		// Vite's default dev server host:port, plus whatever `KANBAN_DEV_SERVER_ORIGINS` names
		// (ER-04: a preview runs the same two processes on the preview ports).
		allowed.add("localhost:4173");
		allowed.add("127.0.0.1:4173");
		for (const host of getDevServerHosts()) {
			allowed.add(host.toLowerCase());
		}
	}
	return allowed;
}

const ALLOWED_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].join(", ");
const ALLOWED_HEADERS = ["Authorization", "Content-Type", "X-Kanban-Workspace-Id"].join(", ");
const PREFLIGHT_MAX_AGE_SECONDS = "600";

function applyAllowedOriginHeaders(res: ServerResponse, origin: string): void {
	res.setHeader("Access-Control-Allow-Origin", origin);
	res.setHeader("Vary", "Origin");
	res.setHeader("Access-Control-Allow-Credentials", "true");
}

function rejectRequest(res: ServerResponse, message: string): { end: boolean } {
	res.writeHead(403, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	res.end(JSON.stringify({ error: message }));
	return { end: true };
}

function rejectSocket(socket: Duplex): { end: boolean } {
	socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
	socket.destroy();
	return { end: true };
}

export function handleHttpRequest(req: IncomingMessage, res: ServerResponse): { end: boolean } {
	const hostDecision = evaluateHost({
		hostHeader: req.headers.host,
		allowedHosts: getAllowedHostHeaders(),
	});
	if (hostDecision.kind === "reject") {
		return rejectRequest(res, "Host not allowed.");
	}

	const crossSiteDecision = evaluateCrossSiteBrowserMutation({
		method: req.method,
		originHeader: req.headers.origin,
		secFetchSiteHeader: req.headers["sec-fetch-site"],
	});
	if (crossSiteDecision.kind === "reject") {
		return rejectRequest(res, "Cross-site request not allowed.");
	}

	const corsDecision = evaluateCors({
		method: req.method,
		originHeader: req.headers.origin,
		allowedOrigin: getKanbanRuntimeOrigin(),
	});

	switch (corsDecision.kind) {
		case "allow": {
			if (corsDecision.origin !== null) {
				applyAllowedOriginHeaders(res, corsDecision.origin);
			}
			return { end: false };
		}
		case "preflight": {
			applyAllowedOriginHeaders(res, corsDecision.origin);
			res.setHeader("Access-Control-Allow-Methods", ALLOWED_METHODS);
			res.setHeader("Access-Control-Allow-Headers", ALLOWED_HEADERS);
			res.setHeader("Access-Control-Max-Age", PREFLIGHT_MAX_AGE_SECONDS);
			res.writeHead(204);
			res.end();
			return { end: true };
		}
		case "reject": {
			return rejectRequest(res, "Origin not allowed.");
		}
	}
}

export function handleSocketUpgrade(request: IncomingMessage, socket: Duplex): { end: boolean } {
	const hostDecision = evaluateHost({
		hostHeader: request.headers.host,
		allowedHosts: getAllowedHostHeaders(),
	});
	if (hostDecision.kind === "reject") {
		return rejectSocket(socket);
	}

	const corsDecision = evaluateCors({
		method: request.method,
		originHeader: request.headers.origin,
		allowedOrigin: getKanbanRuntimeOrigin(),
	});
	if (corsDecision.kind === "reject") {
		return rejectSocket(socket);
	}

	return { end: false };
}
