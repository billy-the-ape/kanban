// Shared helpers for ER-02 gateway tests.
//
// The gateway only serves HTTPS (the `__Host-` preview session cookie requires
// it), so tests drive it through a *real* TLS client with a *real* certificate:
// the checked-in fixture cert under `fixtures/preview-gateway-tls/` is a
// throwaway CA-style self-signed cert for `*.preview.test`, pinned as the trust
// anchor by every request here. That keeps TLS verification on (not
// `rejectUnauthorized: false`) while staying fully offline, and the SANs are the
// shape the deployment doc asks operators to provision: a wildcard over the
// preview suffix.
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type TLSSocket, connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";

import { PreviewGatewayService, type PreviewGatewayServiceDeps } from "../../src/preview/preview-gateway-service";
import type { PreviewGatewaySettings } from "../../src/preview/preview-gateway-settings";

const FIXTURE_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "preview-gateway-tls");

export const PREVIEW_TEST_SUFFIX = "preview.test";

export async function loadGatewayFixtureTls(): Promise<{ cert: string; key: string }> {
	const [cert, key] = await Promise.all([
		readFile(join(FIXTURE_DIR, "gateway-cert.pem"), "utf8"),
		readFile(join(FIXTURE_DIR, "gateway-key.pem"), "utf8"),
	]);
	return { cert, key };
}

export interface TestGatewayHandle {
	service: PreviewGatewayService;
	port: number;
	/** Pins the fixture cert as the only trust anchor, exactly like a real CA pin. */
	ca: string;
	close: () => Promise<void>;
}

/** Boots a real TLS gateway listener on an ephemeral loopback port. */
export async function startTestGateway(
	input: Partial<PreviewGatewayServiceDeps> & { live?: boolean } = {},
): Promise<TestGatewayHandle> {
	const tls = await loadGatewayFixtureTls();
	const live = { current: input.live ?? true };
	const settings: PreviewGatewaySettings = {
		enabled: true,
		disabledReason: null,
		suffix: PREVIEW_TEST_SUFFIX,
		port: 0,
		host: "127.0.0.1",
		certPath: "fixture",
		keyPath: "fixture",
		boardOrigin: "https://board.preview.test",
	};
	const service = new PreviewGatewayService({
		settings,
		tls,
		isGenerationLive: input.isGenerationLive ?? (() => live.current),
		resolveCurrentPolicy: input.resolveCurrentPolicy ?? (() => "local-bypass"),
		boardOrigin: input.boardOrigin ?? "https://board.preview.test",
		// ER-06: the share policy, when the suite configures one.
		sharePolicy: input.sharePolicy ?? null,
		warn: input.warn ?? (() => undefined),
		now: input.now,
	});
	await service.listen();
	return {
		service,
		port: service.port,
		ca: tls.cert,
		close: async () => {
			live.current = false;
			await service.close();
		},
	};
}

export interface GatewayHttpResponse {
	status: number;
	headers: Record<string, string | string[]>;
	body: string;
}

export async function gatewayRequest(input: {
	port: number;
	ca: string;
	hostname: string;
	path?: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string;
}): Promise<GatewayHttpResponse> {
	return await new Promise((resolve, reject) => {
		const headers: Record<string, string> = { host: input.hostname, ...input.headers };
		const req = httpsRequest(
			{
				// Connect by IP but present (and verify!) the preview hostname.
				host: "127.0.0.1",
				port: input.port,
				servername: input.hostname,
				path: input.path ?? "/",
				method: input.method ?? "GET",
				ca: input.ca,
				headers,
			},
			(response) => {
				let body = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => {
					body += chunk;
				});
				response.on("end", () => {
					const headers: Record<string, string | string[]> = {};
					for (const [name, value] of Object.entries(response.headers)) {
						if (value !== undefined) {
							headers[name] = value;
						}
					}
					resolve({ status: response.statusCode ?? 0, headers, body });
				});
			},
		);
		req.on("error", reject);
		if (input.body !== undefined) {
			req.end(input.body);
		} else {
			req.end();
		}
	});
}

/** A loopback dev-server stand-in that records what the proxy actually forwarded. */
export interface RecordingUpstream {
	server: Server;
	port: number;
	requests: IncomingMessage[];
	lastBody: () => Promise<string>;
	lastHeader: (name: string) => string | string[] | undefined;
	close: () => Promise<void>;
}

export async function startRecordingUpstream(
	handle: (request: IncomingMessage, response: ServerResponse, body: string) => void = defaultUpstreamHandler,
): Promise<RecordingUpstream> {
	const requests: IncomingMessage[] = [];
	const bodies: string[] = [];
	const server = createServer((request, response) => {
		requests.push(request);
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
		});
		request.on("end", () => {
			const body = Buffer.concat(chunks).toString("utf8");
			bodies.push(body);
			handle(request, response, body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;
	return {
		server,
		port,
		requests,
		lastBody: async () => bodies[bodies.length - 1] ?? "",
		lastHeader: (name) => {
			const last = requests[requests.length - 1];
			return last?.headers[name.toLowerCase()];
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	};
}

function defaultUpstreamHandler(request: IncomingMessage, response: ServerResponse, body: string): void {
	response.writeHead(200, { "content-type": "application/json" });
	response.end(
		JSON.stringify({
			url: request.url,
			method: request.method,
			host: request.headers.host,
			headers: request.headers,
			body,
		}),
	);
}

/**
 * Minimal raw HTTP client over a net socket for WebSocket-handshake assertions:
 * it sends the handshake bytes and hands back the raw head of the response so a
 * test can assert on `101`/`401`/`403` without a browser-grade WS stack.
 */
export async function rawUpgradeAttempt(input: {
	port: number;
	ca: string;
	hostname: string;
	path?: string;
	cookie?: string;
	key?: string;
	/** Send an `Origin` header (what a browser always sends); omit for CLI-style. */
	origin?: string;
}): Promise<{ head: string; socket: TLSSocket }> {
	const key = input.key ?? "dGhlIHNhbXBsZSBub25jZQ==";
	return await new Promise((resolve, reject) => {
		const socket = tlsConnect({ host: "127.0.0.1", port: input.port, servername: input.hostname, ca: input.ca });
		let head = "";
		let resolved = false;
		socket.on("data", (chunk) => {
			head += chunk.toString("utf8");
			const separator = head.indexOf("\r\n\r\n");
			if (!resolved && separator >= 0) {
				resolved = true;
				resolve({ head: head.slice(0, separator), socket });
			}
		});
		socket.on("close", () => {
			if (!resolved) {
				resolved = true;
				resolve({ head, socket });
			}
		});
		socket.on("error", (error) => {
			if (!resolved) {
				reject(error);
			}
		});
		socket.on("secureConnect", () => {
			const lines = [
				`GET ${input.path ?? "/"} HTTP/1.1`,
				`Host: ${input.hostname}`,
				"Upgrade: websocket",
				"Connection: Upgrade",
				`Sec-WebSocket-Key: ${key}`,
				"Sec-WebSocket-Version: 13",
			];
			if (input.cookie) {
				lines.push(`Cookie: ${input.cookie}`);
			}
			if (input.origin !== undefined) {
				lines.push(`Origin: ${input.origin}`);
			}
			socket.write(`${lines.join("\r\n")}\r\n\r\n`);
		});
	});
}

export const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
