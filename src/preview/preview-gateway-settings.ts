// ER-02: gateway settings resolved from the environment.
//
// The gateway is a deployment-owned surface: it needs a DNS suffix the operator
// controls (so Kanban can mint `<opaque>.<suffix>` hostnames) and a TLS
// certificate covering `*.<suffix>`. Both are administrative configuration, never
// project- or task-supplied, and a missing piece resolves to *disabled* — the
// fail-closed half of "fail closed if the gateway is missing": with no settings
// there is no listener at all, and a task whose generation never got a hostname
// reports why instead of half-serving a preview.

import { readFile } from "node:fs/promises";

export const PREVIEW_GATEWAY_SETTINGS_ENV = {
	enabled: "KANBAN_PREVIEW_GATEWAY_ENABLED",
	suffix: "KANBAN_PREVIEW_GATEWAY_SUFFIX",
	port: "KANBAN_PREVIEW_GATEWAY_PORT",
	host: "KANBAN_PREVIEW_GATEWAY_HOST",
	cert: "KANBAN_PREVIEW_GATEWAY_TLS_CERT",
	key: "KANBAN_PREVIEW_GATEWAY_TLS_KEY",
	boardOrigin: "KANBAN_PREVIEW_BOARD_ORIGIN",
} as const;

/** The gateway terminates TLS itself, so an unencrypted pilot listener is not offered. */
export const DEFAULT_PREVIEW_GATEWAY_PORT = 3485;
/** Local by default: the private ingress in front of it is the operator's boundary. */
export const DEFAULT_PREVIEW_GATEWAY_HOST = "127.0.0.1";

/** A DNS suffix is at least two labels of `[a-z0-9-]`; IPs and `_` records are refused. */
const DNS_SUFFIX_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPv4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;

export interface PreviewGatewaySettings {
	/** True only when every prerequisite resolved; anything else disables the listener. */
	enabled: boolean;
	/** Why nothing listens, in one sentence an operator can act on. Null when enabled. */
	disabledReason: string | null;
	suffix: string | null;
	port: number;
	host: string;
	certPath: string | null;
	keyPath: string | null;
	/**
	 * The exact origin allowed to frame (and bootstrap) previews. Defaults to the
	 * runtime's own origin, and an explicit value is validated to be an `https:`
	 * origin without a path — the frame policy is scoped to one exact origin.
	 */
	boardOrigin: string | null;
}

function readBoolean(value: string | undefined): boolean {
	const trimmed = value?.trim().toLowerCase();
	return trimmed === "1" || trimmed === "true" || trimmed === "yes" || trimmed === "on";
}

function parsePort(raw: string | undefined): { port: number; issue: string | null } {
	const trimmed = raw?.trim();
	if (!trimmed) {
		return { port: DEFAULT_PREVIEW_GATEWAY_PORT, issue: null };
	}
	const parsed = Number.parseInt(trimmed, 10);
	if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) {
		return { port: DEFAULT_PREVIEW_GATEWAY_PORT, issue: `${trimmed} is not a valid gateway port.` };
	}
	return { port: parsed, issue: null };
}

/** Normalized `scheme://host[:port]` with no path, query, or credentials. */
export function normalizeGatewayOrigin(raw: string): string | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
		return null;
	}
	if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
		return null;
	}
	return url.origin;
}

/** `https://host[:port]` → the CSP `frame-ancestors` source expression for it. */
export function frameAncestorSourceFor(origin: string): string | null {
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return null;
	}
	const port = url.port.length > 0 ? `:${url.port}` : "";
	return `${url.protocol}//${url.hostname}${port}`;
}

/** `https://*.suffix[:port]` covering every generation hostname. */
export function previewWildcardFrameAncestor(suffix: string, port: number): string {
	return port === 443 ? `https://*.${suffix}` : `https://*.${suffix}:${port}`;
}

export function resolvePreviewGatewaySettings(env: NodeJS.ProcessEnv = process.env): PreviewGatewaySettings {
	const suffixRaw = env[PREVIEW_GATEWAY_SETTINGS_ENV.suffix]?.trim().toLowerCase() ?? "";
	const certPath = env[PREVIEW_GATEWAY_SETTINGS_ENV.cert]?.trim() || null;
	const keyPath = env[PREVIEW_GATEWAY_SETTINGS_ENV.key]?.trim() || null;
	const boardOriginRaw = env[PREVIEW_GATEWAY_SETTINGS_ENV.boardOrigin]?.trim() ?? "";
	const portResult = parsePort(env[PREVIEW_GATEWAY_SETTINGS_ENV.port]);
	const host = env[PREVIEW_GATEWAY_SETTINGS_ENV.host]?.trim() || DEFAULT_PREVIEW_GATEWAY_HOST;
	const boardOrigin = boardOriginRaw.length > 0 ? normalizeGatewayOrigin(boardOriginRaw) : null;

	const problems: string[] = [];
	if (!readBoolean(env[PREVIEW_GATEWAY_SETTINGS_ENV.enabled])) {
		problems.push(`set ${PREVIEW_GATEWAY_SETTINGS_ENV.enabled}=1 to serve previews through a gateway origin.`);
	}
	if (suffixRaw.length === 0) {
		problems.push(`${PREVIEW_GATEWAY_SETTINGS_ENV.suffix} is not configured.`);
	} else if (IPv4_PATTERN.test(suffixRaw) || !DNS_SUFFIX_PATTERN.test(suffixRaw)) {
		problems.push(`"${suffixRaw}" is not a DNS suffix Kanban can mint hostnames under.`);
	}
	if (!certPath || !keyPath) {
		problems.push(`${PREVIEW_GATEWAY_SETTINGS_ENV.cert} and ${PREVIEW_GATEWAY_SETTINGS_ENV.key} must both be set.`);
	}
	if (portResult.issue) {
		problems.push(portResult.issue);
	}
	if (boardOriginRaw.length > 0 && boardOrigin === null) {
		problems.push(`${PREVIEW_GATEWAY_SETTINGS_ENV.boardOrigin} must be an https:// origin with no path.`);
	}

	const usable = problems.length === 0;
	return {
		enabled: usable,
		disabledReason: usable
			? null
			: `Preview gateway is disabled: ${problems.join(" ")} The certificate must cover *.${suffixRaw || "<suffix>"}.`,
		suffix: usable ? suffixRaw : null,
		port: portResult.port,
		host,
		certPath: usable ? certPath : null,
		keyPath: usable ? keyPath : null,
		boardOrigin: boardOrigin,
	};
}

export interface PreviewGatewayTlsMaterial {
	cert: string;
	key: string;
}

/**
 * Reads the certificate material. A read failure is returned as a reason rather
 * than thrown: the caller then reports the gateway as disabled instead of
 * crashing the runtime with an unhandled startup error.
 */
export async function loadPreviewGatewayTls(
	settings: PreviewGatewaySettings,
): Promise<{ tls: PreviewGatewayTlsMaterial } | { reason: string }> {
	if (!settings.certPath || !settings.keyPath) {
		return { reason: "the gateway TLS certificate or key path is not configured." };
	}
	try {
		const [cert, key] = await Promise.all([readFile(settings.certPath, "utf8"), readFile(settings.keyPath, "utf8")]);
		if (!cert.includes("BEGIN CERTIFICATE")) {
			return { reason: `${settings.certPath} does not contain a PEM certificate.` };
		}
		if (!key.includes("PRIVATE KEY")) {
			return { reason: `${settings.keyPath} does not contain a private key.` };
		}
		return { tls: { cert, key } };
	} catch (error) {
		return {
			reason: `the gateway TLS material could not be read (${
				error instanceof Error ? error.message : String(error)
			}).`,
		};
	}
}
