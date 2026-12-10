// ER-02: the preview gateway server + bridge.
//
// This is the listener that makes a ready generation reachable, and the object
// the preview lifecycle talks to. One request pipeline, two entry points (HTTP
// and upgrade), both fail closed:
//
// * Host must resolve to a reserved generation hostname — exact match. The
//   gateway never derives an upstream from the request, so an unrecognized
//   target, a retired host, or a foreign Host header is a refusal, not a route.
// * Every proxied request and upgrade checks the *live* generation again, not
//   just the session: a generation stopped seconds ago must not keep serving
//   through a cookie that was valid a second ago.
// * The bootstrap lane (single-use grant → generation-scoped session cookie) is
//   the only unauthenticated path, it is POST-only under the reserved route
//   prefix, and nothing under that prefix is ever proxied.
// * The app's own state-changing requests carry its origin; any *other* origin
//   sending an unsafe method is refused even with a valid session cookie, so a
//   sibling preview (which a browser considers same-site, and which therefore
//   gets the cookie past SameSite) still cannot mutate a neighbouring preview.

import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import {
	PREVIEW_GATEWAY_BOOTSTRAP_PATH,
	PREVIEW_GATEWAY_ROUTE_PREFIX,
	PREVIEW_GATEWAY_SHARE_PATH,
	type PreviewGatewayAccessPolicy,
	type PreviewGatewayAccessResult,
	type PreviewGatewayBridge,
	type PreviewGatewayTarget,
	type PreviewGatewayUpstream,
	type PreviewShareBridge,
	type PreviewShareGrantView,
} from "./preview-gateway-contract";
import {
	isSafeInternalRedirectPath,
	normalizePurposePath,
	PreviewGatewayGrants,
	type PreviewGrantFailure,
} from "./preview-gateway-grants";
import {
	createGatewayLimiter,
	normalizeOrigin,
	previewOriginFor,
	proxyPreviewHttpRequest,
	proxyPreviewUpgrade,
	respondGatewayError,
} from "./preview-gateway-proxy";
import { PreviewGatewayRegistry } from "./preview-gateway-registry";
import {
	buildPreviewSessionCookie,
	PreviewGatewaySessions,
	type PreviewSessionShareBinding,
	readPreviewSessionCookie,
} from "./preview-gateway-sessions";
import type { PreviewGatewaySettings } from "./preview-gateway-settings";
import { type PreviewShareGrantLookup, PreviewShareGrantStore, previewShareGrantState } from "./preview-share-grants";
import {
	authenticateShareEdgeRequest,
	findShareAudience,
	isWorkspaceShareEligible,
	type PreviewSharePolicy,
	shareAudienceSummaries,
	shareEdgeProofHeaderNames,
} from "./preview-share-policy";

/** How often the expiry sweep checks share sessions against their grants. */
const PREVIEW_SHARE_SWEEP_INTERVAL_MS = 30_000;

/** Bootstrap bodies are tiny form payloads; anything larger is refused unread. */
const MAX_BOOTSTRAP_BODY_BYTES = 4096;

/** Unsafe methods must come from the preview's own origin (see file header). */
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

// Grant redemption re-checks the access-policy lane it was issued under (see
// `PreviewGatewayGrants.redeem`), so a revoked or relaxed runtime access mode
// invalidates outstanding grants instead of leaving a preview door open. The
// internal bearer lane is the documented exception: it is valid in every mode.

export interface PreviewGatewayServiceDeps {
	settings: PreviewGatewaySettings;
	tls: { cert: string; key: string };
	/**
	 * "Check the live generation on HTTP and upgrades": the lifecycle answers
	 * whether a generation id is still the task's live, ready generation.
	 */
	isGenerationLive: (target: PreviewGatewayTarget) => boolean;
	/** The access policy in force now; grant issuance snapshots it and redemption re-checks it. */
	resolveCurrentPolicy: () => PreviewGatewayAccessPolicy;
	/** The exact board origin allowed to frame/bootstrap previews. */
	boardOrigin: string;
	/**
	 * ER-06: the administrator's network-sharing policy. Null (or disabled) keeps
	 * the gateway exactly as ER-02 shipped it: the share lane refuses, and no
	 * share grant can be created.
	 */
	sharePolicy?: PreviewSharePolicy | null;
	warn: (message: string) => void;
	/** Injectable so unit tests drive the pipeline without TLS material twice removed. */
	now?: () => number;
}

export interface RunningPreviewGateway {
	/** The lifecycle bridge; also the ER-06 share bridge (one service, two faces). */
	readonly bridge: PreviewGatewayBridge & PreviewShareBridge;
	readonly port: number;
	readonly wildcardOrigin: string;
	close: () => Promise<void>;
}

export class PreviewGatewayService implements PreviewGatewayBridge, PreviewShareBridge {
	readonly enabled = true;
	readonly disabledReason: string | null = null;

	readonly registry: PreviewGatewayRegistry;
	readonly grants: PreviewGatewayGrants;
	readonly sessions: PreviewGatewaySessions;
	private readonly limiter = createGatewayLimiter();
	private server: ReturnType<typeof createHttpsServer> | null = null;
	private listeningPort: number;
	private closing = false;
	private readonly sharePolicy: PreviewSharePolicy | null;
	private readonly shareGrants: PreviewShareGrantStore | null;
	private readonly now: () => number;
	private shareSweepTimer: ReturnType<typeof setInterval> | null = null;

	constructor(private readonly deps: PreviewGatewayServiceDeps) {
		const suffix = deps.settings.suffix;
		if (!suffix) {
			throw new Error("the preview gateway needs a DNS suffix");
		}
		this.listeningPort = deps.settings.port;
		this.registry = new PreviewGatewayRegistry(suffix, deps.settings.port);
		this.grants = new PreviewGatewayGrants(deps.now);
		this.sessions = new PreviewGatewaySessions(deps.now);
		this.now = deps.now ?? (() => Date.now());
		this.sharePolicy = deps.sharePolicy ?? null;
		this.shareGrants = this.sharePolicy ? new PreviewShareGrantStore(this.now) : null;
		if (this.sharePolicy?.enabled) {
			// Expiry is lazy on the request path, but a share session whose grant
			// expired must not keep an open tunnel: the sweep drops those sessions
			// and closes their sockets even while nobody navigates.
			this.shareSweepTimer = setInterval(() => this.sweepShareGrants(), PREVIEW_SHARE_SWEEP_INTERVAL_MS);
			this.shareSweepTimer.unref?.();
		}
	}

	/** ER-06: headers the proxy must strip so edge proofs never reach task code. */
	private get edgeProofHeaders(): readonly string[] {
		return this.sharePolicy ? shareEdgeProofHeaderNames(this.sharePolicy) : [];
	}

	get wildcardOrigin(): string {
		return this.registry.wildcardOrigin;
	}

	// --- lifecycle bridge ----------------------------------------------------

	async onGenerationReady(input: {
		workspaceId: string;
		workspacePath: string;
		taskId: string;
		generationId: string;
		upstream: PreviewGatewayUpstream;
		entryPath: string;
	}): Promise<{ url: string } | { error: string }> {
		const reserved = await this.registry.reserve(input);
		if ("error" in reserved) {
			return { error: reserved.error };
		}
		return { url: previewOriginFor(reserved.target, this.port) };
	}

	onGenerationRetired(generationId: string): void {
		this.registry.retireByGeneration(generationId);
		this.grants.revokeByGeneration(generationId);
		// ER-06: every share grant of the generation dies with it — Stop, Restart,
		// task cleanup, and project removal all reach this lane.
		this.shareGrants?.revokeByGeneration(generationId);
		// Closes live upgrades too: "revoke the grant and session, close upgrades".
		this.sessions.revokeByGeneration(generationId);
	}

	onWorkspaceRetired(workspaceId: string): void {
		const hosts = new Set(
			this.registry
				.list()
				.filter((t) => t.workspaceId === workspaceId)
				.map((t) => t.hostname),
		);
		this.registry.retireByWorkspace(workspaceId);
		if (hosts.size === 0) {
			return;
		}
		this.grants.revokeByWorkspaceHostnamePredicate((hostname) => hosts.has(hostname));
		this.shareGrants?.revokeByHostnamePredicate((hostname) => hosts.has(hostname));
		this.sessions.revokeByHostnamePredicate((hostname) => hosts.has(hostname));
	}

	async requestAccess(input: {
		workspaceId: string;
		taskId: string;
		policy: PreviewGatewayAccessPolicy;
	}): Promise<PreviewGatewayAccessResult> {
		const target = this.registry.findByTask(input.workspaceId, input.taskId);
		if (!target) {
			return {
				ok: false,
				url: null,
				bootstrapUrl: null,
				grant: null,
				expiresAt: null,
				reason: "this task has no live preview hostname; start the environment first.",
			};
		}
		if (!this.deps.isGenerationLive(target)) {
			// The generation ended between readiness and this click. Retire now so the
			// hostname is gone rather than lingering until the next lifecycle event.
			this.onGenerationRetired(target.generationId);
			return {
				ok: false,
				url: null,
				bootstrapUrl: null,
				grant: null,
				expiresAt: null,
				reason: "the preview generation ended; start the environment again.",
			};
		}
		const url = previewOriginFor(target, this.listeningPort);
		try {
			const grant = this.grants.issue({
				hostname: target.hostname,
				generationId: target.generationId,
				policy: input.policy,
				purposePath: target.entryPath,
			});
			return {
				ok: true,
				url,
				bootstrapUrl: `${url}${PREVIEW_GATEWAY_BOOTSTRAP_PATH}`,
				grant: grant.token,
				expiresAt: grant.expiresAt,
				reason: null,
			};
		} catch (error) {
			return {
				ok: false,
				url,
				bootstrapUrl: null,
				grant: null,
				expiresAt: null,
				reason: error instanceof Error ? error.message : String(error),
			};
		}
	}

	revokeAll(reason: string): void {
		this.deps.warn(`preview gateway revoking all grants/sessions: ${reason}`);
		this.grants.revokeAll();
		this.shareGrants?.revokeAll();
		this.sessions.revokeAll();
	}

	// --- listener ------------------------------------------------------------

	async listen(): Promise<void> {
		const server = createHttpsServer({ cert: this.deps.tls.cert, key: this.deps.tls.key }, (req, res) => {
			void this.handleHttpRequest(req, res);
		});
		server.on("upgrade", (request, socket, head) => {
			this.handleUpgrade(request, socket, head);
		});
		server.on("clientError", (_error, socket) => {
			socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
			socket.destroy();
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(this.deps.settings.port, this.deps.settings.host, () => {
				server.off("error", reject);
				resolve();
			});
		});
		const address = server.address() as AddressInfo | null;
		this.listeningPort = address && typeof address === "object" ? address.port : this.deps.settings.port;
		// The registry must resolve `Host: <hostname>:<boundPort>` — browsers spell
		// out any non-443 port, so an ephemeral/alternate bind is useless unless the
		// table knows the port actually answering.
		this.registry.setRuntimePort(this.listeningPort);
		this.server = server;
	}

	/** The port actually bound (differs from settings when the operator used 0). */
	get port(): number {
		return this.listeningPort;
	}

	async close(): Promise<void> {
		this.closing = true;
		if (this.shareSweepTimer) {
			clearInterval(this.shareSweepTimer);
			this.shareSweepTimer = null;
		}
		this.sessions.closeAllSockets();
		this.grants.revokeAll();
		this.shareGrants?.revokeAll();
		this.sessions.revokeAll();
		this.registry.retireAll();
		const server = this.server;
		this.server = null;
		if (!server) {
			return;
		}
		await new Promise<void>((resolve) => {
			// Sockets held by live upgrades are destroyed above; force-close keep-alive
			// clients so shutdown never waits on an idle preview connection.
			server.closeAllConnections?.();
			server.close(() => resolve());
		});
	}

	// --- request pipeline ----------------------------------------------------

	/**
	 * Resolve `Host` to a target, failing closed. Exported-as-method for test
	 * readability: every downstream branch needs the answer first.
	 */
	resolveTarget(request: IncomingMessage): { target: PreviewGatewayTarget } | { rejected: string } {
		const host = request.headers.host;
		const target = this.registry.lookup(host);
		if (!target) {
			return { rejected: "the requested host is not a live preview origin of this Kanban." };
		}
		if (this.closing) {
			return { rejected: "the preview gateway is shutting down." };
		}
		if (!this.deps.isGenerationLive(target)) {
			// A request raced the stop (or the lifecycle event has not arrived yet).
			// Retire the hostname now rather than keep answering it.
			this.onGenerationRetired(target.generationId);
			return { rejected: "the preview generation has stopped; open the preview again from Kanban." };
		}
		return { target };
	}

	private async handleHttpRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const resolved = this.resolveTarget(request);
		if ("rejected" in resolved) {
			respondGatewayError(response, 403, "host not allowed", resolved.rejected);
			return;
		}
		const target = resolved.target;
		const previewOrigin = previewOriginFor(target, this.listeningPort);
		const pathname = requestPathname(request);

		if (
			pathname === PREVIEW_GATEWAY_BOOTSTRAP_PATH ||
			pathname === PREVIEW_GATEWAY_ROUTE_PREFIX ||
			pathname.startsWith(`${PREVIEW_GATEWAY_ROUTE_PREFIX}/`)
		) {
			if (pathname === PREVIEW_GATEWAY_BOOTSTRAP_PATH) {
				if (request.method === "POST") {
					await this.handleBootstrap(request, response, target);
					return;
				}
				// The grant must not reach the address bar or a log, so the bootstrap
				// lane exists only as a POST; a GET here is a navigation to the wrong
				// door, not a reason to reveal anything.
				respondGatewayError(response, 405, "bootstrap is POST-only", "open the preview from Kanban again.");
				return;
			}
			if (pathname === PREVIEW_GATEWAY_SHARE_PATH) {
				// ER-06: the share lane. GET serves the token-free join page (the
				// grant token rides in the URL fragment, never in a server log);
				// POST redeems it for a share session after the edge identity is
				// verified. Nothing else may use this path.
				if (request.method === "GET" || request.method === "HEAD") {
					respondShareJoinPage(response);
					return;
				}
				if (request.method === "POST") {
					await this.handleShareJoin(request, response, target);
					return;
				}
				respondGatewayError(response, 405, "share lane is GET/POST-only", "open the share link from Kanban again.");
				return;
			}
			// Reserved prefix: never proxied, so an upstream cannot host this path.
			respondGatewayError(response, 404, "reserved route", "this path belongs to the Kanban preview gateway.");
			return;
		}

		// Cross-site mutation guard. Browsers attach `Origin` to every CORS-mode
		// request, and a sibling preview is *same-site* for cookie purposes — so the
		// origin check, not SameSite, is what stops one preview mutating another.
		const method = (request.method ?? "GET").toUpperCase();
		if (!SAFE_METHODS.has(method)) {
			const origin = headerValue(request.headers.origin);
			if (origin !== undefined && origin.length > 0 && normalizeOriginValue(origin) !== previewOrigin) {
				respondGatewayError(
					response,
					403,
					"origin not allowed",
					"only the preview's own origin may change its state.",
				);
				return;
			}
		}

		const sessionToken = readPreviewSessionCookie(headerValue(request.headers.cookie));
		const validation = this.sessions.validateDetailed(sessionToken, target.hostname, target.generationId);
		if (validation.status !== "ok") {
			respondGatewayError(
				response,
				401,
				"session required",
				validation.status === "absent"
					? "open the preview from Kanban to start a session."
					: "the preview session is not valid for this host or generation; open the preview from Kanban again.",
			);
			return;
		}

		// ER-06: a share session is re-checked on *every* request — the grant must
		// still be active for this exact generation, and the request must still
		// carry the audience's trusted-edge identity. "A URL alone must not grant
		// access" holds here, not just at join time.
		if (validation.share !== null) {
			const shareCheck = this.validateShareSession(validation.share, target, request);
			if (!shareCheck.ok) {
				respondGatewayError(response, 401, "share access refused", shareCheck.reason);
				return;
			}
		}

		await proxyPreviewHttpRequest(request, response, {
			target,
			previewOrigin,
			boardOrigin: this.deps.boardOrigin,
			limiter: this.limiter,
			edgeProofHeaders: this.edgeProofHeaders,
			warn: this.deps.warn,
		});
	}

	private async handleBootstrap(
		request: IncomingMessage,
		response: ServerResponse,
		target: PreviewGatewayTarget,
	): Promise<void> {
		const body = await readSmallBody(request);
		if (body === null) {
			respondGatewayError(
				response,
				413,
				"bootstrap body too large",
				"the bootstrap request was unexpectedly large.",
			);
			return;
		}
		const grant = parseBootstrapGrant(body);
		const redeemed = this.grants.redeem({
			token: grant,
			hostname: target.hostname,
			currentPolicy: this.deps.resolveCurrentPolicy(),
		});
		// Nothing about the grant is echoed back, and the referrer policy keeps this
		// navigation from leaking the board URL into any log or downstream document.
		const noStore = {
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
		} as const;
		if (!redeemed.ok) {
			response.writeHead(401, { ...noStore, "Content-Type": "text/plain; charset=utf-8" });
			response.end(`kanban preview gateway: ${bootstrapFailureMessage(redeemed.reason)}\n`);
			return;
		}
		if (redeemed.generationId !== target.generationId) {
			// The grant named a generation that is not this host's current one.
			response.writeHead(401, { ...noStore, "Content-Type": "text/plain; charset=utf-8" });
			response.end("kanban preview gateway: that grant belongs to a different preview generation.\n");
			return;
		}
		const destination = normalizePurposePath(
			isSafeInternalRedirectPath(redeemed.purposePath) ? redeemed.purposePath : "/",
		);
		// Reopening the preview replaces *this browser's* session rather than
		// stacking a record the browser has already orphaned (it keeps exactly one
		// cookie, and the grant was consumed to get here — refusing at a cap would
		// be an unrecoverable 429). `issue` evicts the generation's stalest session
		// if it is at the bound, so repeated opens can never lock the operator out.
		const token = this.sessions.issue(
			target.hostname,
			target.generationId,
			readPreviewSessionCookie(headerValue(request.headers.cookie)),
		);
		response.writeHead(303, {
			...noStore,
			Location: destination,
			"Set-Cookie": buildPreviewSessionCookie(token, true),
			// The clean URL after bootstrap carries no grant, and nothing here may be
			// cached into the authenticated browsing context that follows.
			"X-Content-Type-Options": "nosniff",
			Vary: "Cookie",
		});
		response.end();
	}

	// --- upgrade pipeline ----------------------------------------------------

	private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
		const resolved = this.resolveTarget(request);
		if ("rejected" in resolved) {
			socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		const target = resolved.target;
		const previewOrigin = previewOriginFor(target, this.listeningPort);
		// Sibling previews are same-site, and the session cookie is SameSite=Lax —
		// which does not apply to WebSocket handshakes at all: preview B's page gets
		// A's `__Host-kanban_preview_session` attached to `new WebSocket("wss://a...")`
		// by the browser. The upgrade therefore needs the same-origin check the HTTP
		// lane applies to state-changing requests; a non-empty Origin that is not
		// this preview's exact origin is refused, so the tunnel never becomes a
		// cross-preview door. An absent Origin stays allowed: browsers always send
		// one, so what skips this is a non-browser client, which is the documented
		// CLI-style boundary the board's socket lane keeps too.
		const upgradeOrigin = headerValue(request.headers.origin);
		if (upgradeOrigin !== undefined && upgradeOrigin.length > 0 && normalizeOrigin(upgradeOrigin) !== previewOrigin) {
			this.deps.warn(`preview upgrade refused for ${target.hostname}: foreign origin ${upgradeOrigin}`);
			socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		const sessionToken = readPreviewSessionCookie(headerValue(request.headers.cookie));
		const validation = this.sessions.validateDetailed(sessionToken, target.hostname, target.generationId);
		if (validation.status !== "ok") {
			socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		// ER-06: upgrades carry the same per-request share check as HTTP — a share
		// grant that expired or was revoked mid-tunnel must not keep streaming.
		if (validation.share !== null) {
			const shareCheck = this.validateShareSession(validation.share, target, request);
			if (!shareCheck.ok) {
				this.deps.warn(`preview share upgrade refused for ${target.hostname}: ${shareCheck.reason}`);
				socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
		}
		if (!this.sessions.trackSocket(target.generationId, socket, sessionToken)) {
			socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		proxyPreviewUpgrade(request, socket, head, {
			target,
			previewOrigin,
			limiter: this.limiter,
			edgeProofHeaders: this.edgeProofHeaders,
			warn: this.deps.warn,
		});
	}

	// --- ER-06: network sharing ---------------------------------------------

	get shareEnabled(): boolean {
		return this.sharePolicy?.enabled === true;
	}

	shareDisabledReason(): string | null {
		return this.sharePolicy?.disabledReason ?? "network sharing is not configured on this gateway.";
	}

	sharePolicySummary(): { audiences: { id: string; label: string; network: string }[]; maxGrantLifetimeMs: number } {
		if (!this.sharePolicy) {
			return { audiences: [], maxGrantLifetimeMs: 0 };
		}
		return {
			audiences: shareAudienceSummaries(this.sharePolicy).map((audience) => ({
				id: audience.id,
				label: audience.label,
				network: audience.network,
			})),
			maxGrantLifetimeMs: this.sharePolicy.maxGrantLifetimeMs,
		};
	}

	isProjectShareEligible(workspaceId: string, workspacePath: string | null): boolean {
		if (!this.sharePolicy) {
			return false;
		}
		return isWorkspaceShareEligible(this.sharePolicy, { workspaceId, workspacePath });
	}

	async createShareGrant(input: {
		workspaceId: string;
		workspacePath: string | null;
		taskId: string;
		audienceId: string;
		lifetimeMs: number;
		wanProfileApproved: boolean;
	}): Promise<{ ok: true; shareId: string; url: string; expiresAt: number } | { ok: false; reason: string }> {
		const policy = this.sharePolicy;
		if (!policy?.enabled) {
			return {
				ok: false,
				reason: this.shareDisabledReason() ?? "network sharing is not configured on this gateway.",
			};
		}
		if (!isWorkspaceShareEligible(policy, { workspaceId: input.workspaceId, workspacePath: input.workspacePath })) {
			return { ok: false, reason: "this project is not on the network-sharing allowlist." };
		}
		const audience = findShareAudience(policy, input.audienceId);
		if (!audience) {
			return { ok: false, reason: "that audience is not configured on this gateway." };
		}
		if (audience.network === "wan" && !input.wanProfileApproved) {
			// The plan's WAN rule: an internet-facing audience is only ever opened
			// for a profile whose dev surface the operator explicitly approved as
			// share-safe. The tRPC layer reads the profile; the gateway refuses
			// without its vouch, because dev servers expose source, maps, and
			// diagnostics by default.
			return {
				ok: false,
				reason:
					"WAN sharing requires a preview profile with explicitly approved share-safe exposure (shareSafeForWan).",
			};
		}
		const target = this.registry.findByTask(input.workspaceId, input.taskId);
		if (!target) {
			return { ok: false, reason: "this task has no live preview hostname; start the environment first." };
		}
		if (!this.deps.isGenerationLive(target)) {
			this.onGenerationRetired(target.generationId);
			return { ok: false, reason: "the preview generation ended; start the environment again." };
		}
		const issued = this.shareGrants?.issue({
			hostname: target.hostname,
			generationId: target.generationId,
			workspaceId: input.workspaceId,
			taskId: input.taskId,
			audienceId: audience.id,
			ttlMs: input.lifetimeMs,
			maxLifetimeMs: policy.maxGrantLifetimeMs,
		}) ?? { ok: false as const, reason: "the share store is unavailable." };
		if (!issued.ok) {
			return { ok: false, reason: issued.reason };
		}
		// The token rides in the URL *fragment*: browsers never send it to a
		// server, so it stays out of access logs, and the link still grants
		// nothing without the audience's edge identity.
		const url = `${previewOriginFor(target, this.listeningPort)}${PREVIEW_GATEWAY_SHARE_PATH}#${issued.grant.token}`;
		this.deps.warn(
			`preview share grant ${issued.grant.id} created for ${target.hostname} (audience ${audience.id}, ${Math.round(input.lifetimeMs / 1000)}s).`,
		);
		return { ok: true, shareId: issued.grant.id, url, expiresAt: issued.grant.expiresAt };
	}

	listShareGrants(workspaceId: string, taskId: string): PreviewShareGrantView[] {
		const policy = this.sharePolicy;
		const grants = this.shareGrants?.listForTask(workspaceId, taskId) ?? [];
		return grants.map((grant) => ({
			id: grant.id,
			audienceId: grant.audienceId,
			audienceLabel: policy
				? (findShareAudience(policy, grant.audienceId)?.label ?? grant.audienceId)
				: grant.audienceId,
			generationId: grant.generationId,
			createdAt: grant.createdAt,
			expiresAt: grant.expiresAt,
			state: grant.state,
		}));
	}

	revokeShareGrant(workspaceId: string, taskId: string, shareId: string): { revoked: boolean; reason: string | null } {
		const shareGrants = this.shareGrants;
		const grant = shareGrants?.lookupById(shareId) ?? null;
		if (!shareGrants || !grant) {
			return { revoked: false, reason: "that share no longer exists on this gateway." };
		}
		if (grant.workspaceId !== workspaceId || grant.taskId !== taskId) {
			return { revoked: false, reason: "that share belongs to a different task." };
		}
		const revoked = shareGrants.revokeById(shareId);
		if (revoked) {
			// Closes the live tunnels now; the session records stay just long
			// enough for the next request to receive the distinct "revoked" state,
			// and the sweep drops them.
			this.sessions.closeShareSocketsByGrant(shareId);
			this.deps.warn(`preview share grant ${shareId} revoked by the operator.`);
			return { revoked: true, reason: null };
		}
		return { revoked: false, reason: "that share was already revoked." };
	}

	/**
	 * The per-request share check: the grant must still be active for this exact
	 * host/generation, the audience must still be configured, and the request
	 * must carry the audience's trusted-edge identity. Never echoes the token or
	 * the identity value.
	 */
	private validateShareSession(
		binding: PreviewSessionShareBinding,
		target: PreviewGatewayTarget,
		request: IncomingMessage,
	): { ok: true } | { ok: false; reason: string } {
		const policy = this.sharePolicy;
		if (!policy?.enabled || !this.shareGrants) {
			return { ok: false, reason: "network sharing is no longer configured on this gateway." };
		}
		const grant = this.shareGrants.lookupById(binding.grantId);
		if (!grant) {
			return { ok: false, reason: "that share link no longer exists; ask the operator to share it again." };
		}
		const state = previewShareGrantState(grant, this.now());
		if (state === "revoked") {
			return { ok: false, reason: "the operator revoked this share link." };
		}
		if (state === "expired") {
			return { ok: false, reason: "this share link has expired." };
		}
		if (grant.hostname !== target.hostname || grant.generationId !== target.generationId) {
			return { ok: false, reason: "that share link belongs to a different preview generation." };
		}
		const audience = findShareAudience(policy, binding.audienceId);
		if (!audience) {
			return { ok: false, reason: "the audience for this share is no longer configured." };
		}
		const auth = authenticateShareEdgeRequest(policy, audience, request.headers);
		if (!auth.ok) {
			return { ok: false, reason: shareEdgeFailureMessage(auth.reason) };
		}
		return { ok: true };
	}

	/**
	 * ER-06: expiry is lazy on the request path, but an open WebSocket must not
	 * keep streaming through an expired or revoked grant. The sweep drops those
	 * sessions (closing their sockets) without touching operator sessions.
	 *
	 * Two lanes, because a session record does not prove its tunnels are gone:
	 * the record lane drops the share sessions of every settled grant, and the
	 * tunnel lane closes the grant's sockets even when the records that opened
	 * them are already deleted (supersede, eviction, or session expiry) — a
	 * revoked recipient can reopen the link on purpose, and the grant-keyed
	 * socket index is what closes that orphaned tunnel.
	 */
	private sweepShareGrants(): void {
		if (this.closing || !this.shareGrants) {
			return;
		}
		this.shareGrants.sweep();
		for (const session of this.sessions.listShareSessions()) {
			if (this.shareGrantState(session.grantId) !== "active") {
				this.sessions.dropShareSessionsByGrant(session.grantId);
			}
		}
		for (const grantId of this.sessions.shareGrantIdsWithSockets()) {
			if (this.shareGrantState(grantId) !== "active") {
				this.sessions.closeShareSocketsByGrant(grantId);
			}
		}
	}

	/**
	 * The grant's state, failing closed: a grant the store no longer holds cannot
	 * be proven active, so it reads as expired.
	 */
	private shareGrantState(grantId: string): "active" | "expired" | "revoked" {
		const grant = this.shareGrants?.lookupById(grantId);
		return grant ? previewShareGrantState(grant, this.now()) : "expired";
	}

	/**
	 * ER-06: redeem a share join token for a generation-scoped share session.
	 * The token is verified against the grant store, the grant against this
	 * exact generation, and the recipient against the audience's edge identity
	 * — in that order, and every failure is a distinct operator-facing state.
	 */
	private async handleShareJoin(
		request: IncomingMessage,
		response: ServerResponse,
		target: PreviewGatewayTarget,
	): Promise<void> {
		const policy = this.sharePolicy;
		if (!policy?.enabled || !this.shareGrants) {
			respondShareJoinError(
				response,
				410,
				"sharing disabled",
				this.shareDisabledReason() ?? "network sharing is not configured on this gateway.",
			);
			return;
		}
		const body = await readSmallBody(request);
		if (body === null) {
			respondShareJoinError(response, 413, "join body too large", "the share join request was unexpectedly large.");
			return;
		}
		const lookup: PreviewShareGrantLookup = this.shareGrants.lookupByToken(parseShareJoinToken(body));
		if (!lookup.ok) {
			respondShareJoinError(response, 401, "share refused", shareJoinFailureMessage(lookup.reason));
			return;
		}
		const grant = lookup.grant;
		if (grant.hostname !== target.hostname || grant.generationId !== target.generationId) {
			respondShareJoinError(
				response,
				401,
				"share refused",
				"that share link belongs to a different preview generation; ask the operator to share it again.",
			);
			return;
		}
		const audience = findShareAudience(policy, grant.audienceId);
		if (!audience) {
			respondShareJoinError(
				response,
				401,
				"share refused",
				"the audience for this share is no longer configured; ask the operator to share it again.",
			);
			return;
		}
		const auth = authenticateShareEdgeRequest(policy, audience, request.headers);
		if (!auth.ok) {
			this.deps.warn(`preview share join refused for ${target.hostname}: ${auth.reason}`);
			respondShareJoinError(response, 401, "share refused", shareEdgeFailureMessage(auth.reason));
			return;
		}
		const sessionToken = this.sessions.issue(
			target.hostname,
			target.generationId,
			readPreviewSessionCookie(headerValue(request.headers.cookie)),
			{
				grantId: grant.id,
				audienceId: audience.id,
			},
		);
		const destination = normalizePurposePath(isSafeInternalRedirectPath(target.entryPath) ? target.entryPath : "/");
		response.writeHead(200, {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			"X-Content-Type-Options": "nosniff",
			"Set-Cookie": buildPreviewSessionCookie(sessionToken, true),
		});
		// The token is never echoed: only the destination the page should navigate to.
		response.end(JSON.stringify({ ok: true, destination }));
	}
}

function headerValue(value: string | string[] | undefined): string | undefined {
	if (Array.isArray(value)) {
		return value[0];
	}
	return value;
}

function normalizeOriginValue(origin: string): string | null {
	try {
		return new URL(origin).origin;
	} catch {
		return null;
	}
}

function requestPathname(request: IncomingMessage): string {
	const raw = request.url ?? "/";
	const q = raw.indexOf("?");
	const withoutQuery = q < 0 ? raw : raw.slice(0, q);
	try {
		return decodeURIComponent(new URL(withoutQuery, "http://localhost").pathname);
	} catch {
		return withoutQuery;
	}
}

function readSmallBody(request: IncomingMessage): Promise<string | null> {
	return new Promise((resolve) => {
		let size = 0;
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BOOTSTRAP_BODY_BYTES) {
				resolve(null);
				request.resume();
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", () => resolve(null));
	});
}

/** Accepts a form post (the no-CORS navigation lane) or a JSON body; both `grant`. */
export function parseBootstrapGrant(body: string): string | null {
	const trimmed = body.trim();
	if (trimmed.startsWith("{")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (parsed !== null && typeof parsed === "object" && "grant" in parsed) {
				const value = (parsed as { grant: unknown }).grant;
				return typeof value === "string" ? value : null;
			}
			return null;
		} catch {
			return null;
		}
	}
	for (const pair of trimmed.split("&")) {
		const eq = pair.indexOf("=");
		if (eq < 0) {
			continue;
		}
		const name = pair.slice(0, eq);
		if (name !== "grant") {
			continue;
		}
		try {
			return decodeURIComponent(pair.slice(eq + 1));
		} catch {
			return null;
		}
	}
	return null;
}

/** ER-06: the join page's HTML — deliberately token-free; the token is a fragment. */
function respondShareJoinPage(response: ServerResponse): void {
	response.writeHead(200, {
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "no-store",
		"Referrer-Policy": "no-referrer",
		"X-Content-Type-Options": "nosniff",
	});
	response.end(SHARE_JOIN_PAGE_HTML);
}

function respondShareJoinError(response: ServerResponse, status: number, code: string, detail: string): void {
	response.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		"Referrer-Policy": "no-referrer",
		"X-Content-Type-Options": "nosniff",
	});
	// The reason text is operator-facing and carries no token and no identity.
	response.end(JSON.stringify({ ok: false, code, reason: detail }));
}

/** Accepts the join page's JSON post or a form post; both `token`. */
export function parseShareJoinToken(body: string): string | null {
	const trimmed = body.trim();
	if (trimmed.startsWith("{")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (parsed !== null && typeof parsed === "object" && "token" in parsed) {
				const value = (parsed as { token: unknown }).token;
				return typeof value === "string" ? value : null;
			}
			return null;
		} catch {
			return null;
		}
	}
	for (const pair of trimmed.split("&")) {
		const eq = pair.indexOf("=");
		if (eq < 0) {
			continue;
		}
		if (pair.slice(0, eq) !== "token") {
			continue;
		}
		try {
			return decodeURIComponent(pair.slice(eq + 1));
		} catch {
			return null;
		}
	}
	return null;
}

function shareJoinFailureMessage(reason: "unknown" | "expired" | "revoked"): string {
	switch (reason) {
		case "expired":
			return "this share link has expired; ask the operator to share the preview again.";
		case "revoked":
			return "the operator revoked this share link; ask them to share the preview again.";
		default:
			return "that share link was not recognized; ask the operator to share the preview again.";
	}
}

function shareEdgeFailureMessage(reason: "missing-edge-proof" | "bad-edge-proof" | "identity-not-allowed"): string {
	switch (reason) {
		case "missing-edge-proof":
			return "this request did not arrive through the configured network edge; open the link from a device on the audience's network.";
		case "bad-edge-proof":
			return "the network edge did not authenticate this request; contact the deployment administrator.";
		default:
			return "your identity is not allowed for this audience; ask the operator for access.";
	}
}

const SHARE_JOIN_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kanban preview share</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #1f2428; color: #e6edf3; font: 14px/1.5 system-ui, sans-serif; }
  main { max-width: 34rem; padding: 2rem; }
  .refused { color: #f85149; }
</style>
</head>
<body>
<main>
  <h1>Opening the shared preview…</h1>
  <p id="status" role="status">Checking your access through the network edge…</p>
</main>
<script>
(function () {
  var status = document.getElementById("status");
  var token = "";
  try {
    token = decodeURIComponent((location.hash || "").slice(1));
  } catch (error) {
    token = "";
  }
  if (!token) {
    status.className = "refused";
    status.textContent = "This share link is missing its access fragment; ask the operator to copy the full link.";
    return;
  }
  fetch("/__kanban/share", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: token }),
    credentials: "same-origin",
  })
    .then(function (response) {
      return response.json().then(function (data) {
        return { status: response.status, data: data };
      }, function () {
        return { status: response.status, data: null };
      });
    })
    .then(function (result) {
      if (result.status === 200 && result.data && result.data.ok && typeof result.data.destination === "string") {
        // Drop the fragment from history before navigating, then enter the app.
        history.replaceState(null, "", location.pathname);
        location.replace(result.data.destination);
        return;
      }
      status.className = "refused";
      status.textContent = (result.data && result.data.reason) || "Access was refused for this share link.";
    })
    .catch(function () {
      status.className = "refused";
      status.textContent = "The preview gateway could not be reached.";
    });
})();
</script>
</body>
</html>`;

function bootstrapFailureMessage(reason: PreviewGrantFailure): string {
	switch (reason) {
		case "consumed":
			return "that bootstrap grant was already used; open the preview from Kanban again.";
		case "expired":
			return "that bootstrap grant expired; open the preview from Kanban again.";
		case "host-mismatch":
			return "that bootstrap grant belongs to a different preview host.";
		case "policy-changed":
			return "Kanban's access policy changed since this grant was issued; open the preview again.";
		case "generation-retired":
			return "that preview generation was retired.";
		default:
			return "unrecognized bootstrap grant; open the preview from Kanban.";
	}
}

/**
 * Start the listener if the deployment configured one. Any missing prerequisite
 * — no opt-in, no suffix, unreadable TLS material, a bind failure — resolves to
 * `null` with a warning: the runtime keeps serving the board, previews stay
 * unreachable, and nothing half-starts. (Fail closed means *nothing listens*,
 * not "listens and guesses".)
 */
export async function startPreviewGateway(deps: {
	settings: PreviewGatewaySettings;
	tls: { cert: string; key: string };
	isGenerationLive: (target: PreviewGatewayTarget) => boolean;
	resolveCurrentPolicy: () => PreviewGatewayAccessPolicy;
	boardOrigin: string;
	/** ER-06: the administrator's share policy; null keeps sharing off. */
	sharePolicy?: PreviewSharePolicy | null;
	warn: (message: string) => void;
}): Promise<RunningPreviewGateway | null> {
	if (!deps.settings.enabled) {
		return null;
	}
	const service = new PreviewGatewayService({
		settings: deps.settings,
		tls: deps.tls,
		isGenerationLive: deps.isGenerationLive,
		resolveCurrentPolicy: deps.resolveCurrentPolicy,
		boardOrigin: deps.boardOrigin,
		sharePolicy: deps.sharePolicy ?? null,
		warn: deps.warn,
	});
	try {
		await service.listen();
	} catch (error) {
		deps.warn(
			`preview gateway disabled: the listener could not start (${
				error instanceof Error ? error.message : String(error)
			}). Previews stay unreachable.`,
		);
		return null;
	}
	return {
		bridge: service,
		port: service.port === 0 ? deps.settings.port : service.port,
		wildcardOrigin: service.wildcardOrigin,
		close: () => service.close(),
	};
}
