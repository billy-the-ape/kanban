// ER-02: the private preview gateway boundary.
//
// The gateway is the only way a browser reaches a preview: each live generation
// gets its own opaque hostname under the operator's preview DNS suffix, the
// dev server keeps listening only inside its private network, and Kanban
// proxies HTTP and WebSockets to the single endpoint its own runner recorded.
//
// This module is the seam between the preview lifecycle (`preview-service.ts`)
// and the gateway server (`preview-gateway-service.ts`). The service side only
// ever sees this interface, which is what keeps the dependency one-directional:
// the gateway imports the preview registry, and the registry never imports the
// gateway. Defining the bridge (and the reserved names) here also gives the
// "reserve gateway routes and cookie names against upstream collisions" rule a
// single owner shared by the proxy, the lifecycle hooks, and the tests.

import type { PreviewGatewayEndpoint } from "./preview-runner";

/**
 * The session cookie the gateway itself issues. The `__Host-` prefix requires
 * `Secure`, `Path=/`, and forbids a `Domain` attribute, so the browser binds it
 * to the exact preview host that set it — a sibling preview (or the board)
 * can neither read it nor inject a same-named cookie for it.
 */
export const PREVIEW_GATEWAY_SESSION_COOKIE = "__Host-kanban_preview_session" as const;
/**
 * The unprefixed spelling is reserved too: a preview that tries to set or send
 * this name has it stripped, so an upstream app can never shadow the session.
 */
export const PREVIEW_GATEWAY_SESSION_COOKIE_LEGACY = "kanban_preview_session" as const;
/** Cookie names the gateway owns. Never forwarded upstream, never set by upstream. */
export const PREVIEW_GATEWAY_OWNED_COOKIE_NAMES: readonly string[] = [
	PREVIEW_GATEWAY_SESSION_COOKIE,
	PREVIEW_GATEWAY_SESSION_COOKIE_LEGACY,
];

/**
 * Path prefix the gateway owns. Requests under it are answered by the gateway
 * (or refused) and never proxied, so a dev server routing `/__kanban/...`
 * cannot shadow the bootstrap lane — the collision is refused, not guessed.
 */
export const PREVIEW_GATEWAY_ROUTE_PREFIX = "/__kanban" as const;
/** One-time POST bootstrap: redeems a grant at the exact preview host. */
export const PREVIEW_GATEWAY_BOOTSTRAP_PATH = `${PREVIEW_GATEWAY_ROUTE_PREFIX}/bootstrap` as const;

/** Every name/route the gateway reserves; exported so tests can pin the list. */
export const PREVIEW_GATEWAY_RESERVED_NAMES = {
	cookie: PREVIEW_GATEWAY_OWNED_COOKIE_NAMES,
	route: PREVIEW_GATEWAY_ROUTE_PREFIX,
} as const;

/** How the operator reached Kanban when the grant was issued. */
export type PreviewGatewayAccessPolicy = "board-session" | "local-bypass" | "internal";

/** The runner endpoint a gateway target proxies to. Loopback only (ER-01 owns routing). */
export type PreviewGatewayUpstream = PreviewGatewayEndpoint;

export interface PreviewGatewayTarget {
	hostname: string;
	workspaceId: string;
	workspacePath: string;
	taskId: string;
	generationId: string;
	upstream: PreviewGatewayUpstream;
	entryPath: string;
	reservedAt: number;
}

export interface PreviewGatewayAccessResult {
	ok: boolean;
	/** Clean preview origin for the generation, without the grant. */
	url: string | null;
	/** One-time bootstrap URL to POST the grant to. Never embed it in a link. */
	bootstrapUrl: string | null;
	/** Single-use grant token; absent once the gateway is unreachable/off. */
	grant: string | null;
	expiresAt: number | null;
	reason: string | null;
}

/**
 * What the preview lifecycle may ask of the gateway. Everything here is
 * in-memory and generation-scoped: a gateway target never outlives its
 * generation, and nothing is persisted — after a restart the generation is gone
 * (ER-01 drains previews on shutdown), so its hostname, grants, and sessions
 * are gone with it.
 */
export interface PreviewGatewayBridge {
	readonly enabled: boolean;
	readonly disabledReason: string | null;
	/** Reserve the generation's hostname once its dev server is ready. */
	onGenerationReady(input: {
		workspaceId: string;
		workspacePath: string;
		taskId: string;
		generationId: string;
		upstream: PreviewGatewayUpstream;
		entryPath: string;
	}): Promise<{ url: string } | { error: string }>;
	/** Stop, restart, task cleanup, project removal, shutdown: retire everything. */
	onGenerationRetired(generationId: string): void;
	/** Workspace removal: retire every hostname, grant, and session of the workspace. */
	onWorkspaceRetired(workspaceId: string): void;
	/** Issue the single-use bootstrap grant for a ready generation. */
	requestAccess(input: {
		workspaceId: string;
		taskId: string;
		policy: PreviewGatewayAccessPolicy;
	}): Promise<PreviewGatewayAccessResult>;
	/** Revoke every outstanding grant and session, and close live upgrades. */
	revokeAll(reason: string): void;
	close(): Promise<void>;
}

let gatewayBridge: PreviewGatewayBridge | null = null;

/**
 * Composition-root seam: `runtime-server.ts` installs the real gateway (or
 * nothing when the deployment has no preview DNS/TLS), and the lifecycle and
 * tRPC boundary resolve it lazily so a disabled deployment never touches it.
 */
export function setPreviewGatewayBridge(bridge: PreviewGatewayBridge | null): void {
	gatewayBridge = bridge;
}

export function getPreviewGatewayBridge(): PreviewGatewayBridge | null {
	return gatewayBridge;
}
