// ER-02: the gateway target registry.
//
// A target is the pair (opaque hostname, runner endpoint) the gateway proxies
// for one live generation. Three rules live here:
//
// * The hostname is derived from a random per-generation token, never from the
//   task or workspace id, so origins are distinct per generation and a restart
//   mints a new one — "reserve the preview origin for the lifetime of its
//   generation" without ever reusing a host that a browser (or a log) still
//   associates with the old tree.
// * The upstream endpoint is only ever *recorded* here, from the handle the
//   runner returned. Nothing on the request path can name an upstream, so
//   caller-supplied upstream URLs and global port forwarding have no seam.
// * Lookup is exact. A host under the suffix that was never reserved, a host
//   under a different suffix, a bare IP, or a retired host all answer null and
//   the server fails closed.

import { randomBytes } from "node:crypto";
import type { PreviewGatewayTarget, PreviewGatewayUpstream } from "./preview-gateway-contract";

/** Loopback only: the runner's endpoint is on the same host as Kanban (ER-01 owns routing). */
const LOOPBACK_UPSTREAM_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "localhost"]);
const GATEWAY_PORT_MIN = 1;
const GATEWAY_PORT_MAX = 65535;
/** Upper bound so a broken lifecycle cannot grow the table forever. */
export const MAX_GATEWAY_TARGETS = 256;

function buildHostToken(): string {
	// 80 bits of entropy, lowercase hex: opaque in URLs, logs, and TLS SNI.
	return randomBytes(10).toString("hex");
}

export function isLoopbackGatewayUpstream(host: string): boolean {
	return LOOPBACK_UPSTREAM_HOSTS.has(host);
}

export function validateGatewayUpstream(upstream: PreviewGatewayUpstream): string | null {
	if (!isLoopbackGatewayUpstream(upstream.host)) {
		return "the preview runner endpoint is not a loopback address Kanban controls.";
	}
	if (!Number.isInteger(upstream.port) || upstream.port < GATEWAY_PORT_MIN || upstream.port > GATEWAY_PORT_MAX) {
		return "the preview runner endpoint port is not usable.";
	}
	return null;
}

export class PreviewGatewayRegistry {
	private readonly targetsByHostname = new Map<string, PreviewGatewayTarget>();
	/** The port actually bound, when it differs from the configured one (port 0). */
	private runtimePort: number | null = null;

	constructor(
		private readonly suffix: string,
		private readonly originPort: number,
	) {}

	/** Called once the listener is bound, so `Host: <host>:<boundPort>` resolves. */
	setRuntimePort(port: number): void {
		this.runtimePort = port;
	}

	private get effectivePort(): number {
		return this.runtimePort ?? this.originPort;
	}

	/** The wildcard origin pattern every generation hostname shares. */
	get wildcardOrigin(): string {
		return this.effectivePort === 443 ? `https://*.${this.suffix}` : `https://*.${this.suffix}:${this.effectivePort}`;
	}

	get size(): number {
		return this.targetsByHostname.size;
	}

	list(): PreviewGatewayTarget[] {
		return Array.from(this.targetsByHostname.values());
	}

	/**
	 * Reserve `<token>.<suffix>` for one generation. A second reservation for the
	 * same generation is refused (a task gets one hostname per generation), and a
	 * stale target for the same task is replaced only when the caller retires it
	 * first — which is what Stop/restart/cleanup always do before Start reserves.
	 */
	async reserve(input: {
		workspaceId: string;
		workspacePath: string;
		taskId: string;
		generationId: string;
		upstream: PreviewGatewayUpstream;
		entryPath: string;
	}): Promise<{ target: PreviewGatewayTarget } | { error: string }> {
		const upstreamIssue = validateGatewayUpstream(input.upstream);
		if (upstreamIssue) {
			return { error: upstreamIssue };
		}
		if (this.targetsByHostname.size >= MAX_GATEWAY_TARGETS) {
			return { error: "the gateway target table is full; stop a preview before starting another." };
		}
		const existingForTask = this.findByTask(input.workspaceId, input.taskId);
		if (existingForTask && existingForTask.generationId !== input.generationId) {
			return {
				error: `task ${input.taskId} still has gateway host ${existingForTask.hostname} reserved for generation ${existingForTask.generationId}; it must be retired first.`,
			};
		}
		const existingForGeneration = this.findByGeneration(input.generationId);
		if (existingForGeneration) {
			return { error: `generation ${input.generationId} already has a gateway hostname.` };
		}
		const hostname = `${buildHostToken()}.${this.suffix}`;
		if (this.targetsByHostname.has(hostname)) {
			// Astronomically unlikely, and still refused rather than silently reused.
			return { error: "the generated preview hostname already exists." };
		}
		const target: PreviewGatewayTarget = {
			hostname,
			workspaceId: input.workspaceId,
			workspacePath: input.workspacePath,
			taskId: input.taskId,
			generationId: input.generationId,
			upstream: { host: input.upstream.host, port: input.upstream.port },
			entryPath: input.entryPath.startsWith("/") ? input.entryPath : `/${input.entryPath}`,
			reservedAt: Date.now(),
		};
		this.targetsByHostname.set(hostname, target);
		return { target };
	}

	/** Exact-host lookup. Case-insensitive on host, but never a suffix/wildcard match. */
	lookup(hostname: string | undefined): PreviewGatewayTarget | null {
		if (!hostname) {
			return null;
		}
		const normalized = hostname.trim().toLowerCase();
		const direct = this.targetsByHostname.get(normalized) ?? null;
		if (direct) {
			return direct;
		}
		// A Host header with the gateway port spelled out is the same origin (browsers
		// include a non-443 port); anything else stays a mismatch rather than a match.
		const portSuffix = `:${this.effectivePort}`;
		if (normalized.endsWith(portSuffix)) {
			return this.targetsByHostname.get(normalized.slice(0, -portSuffix.length)) ?? null;
		}
		if (this.effectivePort !== 443 && normalized.endsWith(":443")) {
			return this.targetsByHostname.get(normalized.slice(0, -":443".length)) ?? null;
		}
		return null;
	}

	findByGeneration(generationId: string): PreviewGatewayTarget | null {
		for (const target of this.targetsByHostname.values()) {
			if (target.generationId === generationId) {
				return target;
			}
		}
		return null;
	}

	findByTask(workspaceId: string, taskId: string): PreviewGatewayTarget | null {
		for (const target of this.targetsByHostname.values()) {
			if (target.workspaceId === workspaceId && target.taskId === taskId) {
				return target;
			}
		}
		return null;
	}

	/** Retire one generation's hostname. Idempotent; returns the hostname when one went away. */
	retireByGeneration(generationId: string): string | null {
		let retired: string | null = null;
		for (const [hostname, target] of this.targetsByHostname.entries()) {
			if (target.generationId === generationId) {
				this.targetsByHostname.delete(hostname);
				retired = hostname;
			}
		}
		return retired;
	}

	/** Retire every hostname of one workspace (project removal). */
	retireByWorkspace(workspaceId: string): string[] {
		const retired: string[] = [];
		for (const [hostname, target] of Array.from(this.targetsByHostname.entries())) {
			if (target.workspaceId === workspaceId) {
				this.targetsByHostname.delete(hostname);
				retired.push(hostname);
			}
		}
		return retired;
	}

	retireAll(): string[] {
		const all = Array.from(this.targetsByHostname.keys());
		this.targetsByHostname.clear();
		return all;
	}
}

/**
 * True when `hostname` is a generation hostname this suffix could have minted.
 * Used only for error classification ("a preview from another Kanban") — it is
 * never a substitute for `lookup`, which stays exact.
 */
export function hostnameBelongsToSuffix(hostname: string, suffix: string): boolean {
	const normalized = hostname.trim().toLowerCase().replace(/:\d+$/, "");
	return normalized === suffix || normalized.endsWith(`.${suffix}`);
}
