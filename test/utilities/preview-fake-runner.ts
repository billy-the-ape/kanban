// Shared test double for the ER-01 preview lifecycle.
//
// It is a *real* dev server per generation — an in-process HTTP listener serving
// a body read from that generation's mounted directory — so a test can observe
// two live previews that were both configured with the same `applicationPort`
// and see different contents, which is the acceptance check that matters: the
// configured port is runner-side, not a host resource.
//
// The one thing it cannot stand in for is the *isolation* claim. The container
// runner's private `--internal` network is what keeps two previews with the same
// internal port (and the host control plane) apart; a loopback listener models
// that by allocating an ephemeral host port while keeping the configured internal
// port identical. The real engine behaviour is covered by
// test/integration/preview-container.integration.test.ts, which skips when the
// host has no rootless engine.
import { readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { join } from "node:path";

import type { PreviewOwnershipRecord } from "../../src/preview/preview-ownership";
import type {
	PreviewAvailability,
	PreviewLaunchEvents,
	PreviewLaunchRequest,
	PreviewOrphanOutcome,
	PreviewProbeResult,
	PreviewReleaseResult,
	PreviewRunner,
	PreviewStartedHandle,
} from "../../src/preview/preview-runner";

export interface FakePreviewOptions {
	/** Milliseconds before the fixture answers readiness. `readyImmediately` skips probing. */
	readyAfterMs?: number;
	/** Never answer readiness, to exercise the timeout path. */
	neverReady?: boolean;
	/** Fail `release` so a cleanup blocker can be observed. */
	releaseFails?: boolean;
	/** Reject the launch outright (an engine that refuses to start). */
	launchError?: string | null;
	/** Delay before the launch resolves, so a Stop can race it. */
	launchDelayMs?: number;
	/**
	 * Park the launch until the caller aborts, the way a cold image pull does: the engine command
	 * is still running when Stop arrives, and only a child killed by the abort lets the task's
	 * lifecycle chain move on. Ends by throwing, as a killed `create` would.
	 */
	launchBlocksUntilAborted?: boolean;
	/**
	 * Run when a launch is asked to block until abort, so a test can assert the launch really
	 * reached the engine-work stage instead of returning before it.
	 */
	onLaunchBlocked?: () => void;
	/**
	 * ER-02: stand in for the container runner, whose `--internal` network has no
	 * host-side endpoint: the handle records `gatewayEndpoint: null` and the
	 * gateway lane must refuse to invent an upstream instead.
	 */
	gatewayEndpointless?: boolean;
	/**
	 * Run after the leftover objects have been released but before the outcomes are returned.
	 * Reconciling orphans costs several engine commands per record in the real runner, so a
	 * caller can start a preview for the same task in that window; this hook makes that
	 * interleaving observable without a real engine or a sleep.
	 */
	onReconcile?: (records: readonly PreviewOwnershipRecord[]) => void | Promise<void>;
}

interface FakeGeneration {
	handle: PreviewStartedHandle;
	request: PreviewLaunchRequest;
	events: PreviewLaunchEvents;
	server: Server;
	hostPort: number;
	startedAt: number;
	released: boolean;
	logs: string[];
}

export class LoopbackFixturePreviewRunner implements PreviewRunner {
	readonly id = "loopback-fixture";
	readonly displayName = "In-process fixture preview runner";
	/** Stands in for `podman`/`docker`: recorded in the ownership record like a real engine. */
	readonly engineName = "loopback";

	private readonly generations = new Map<string, FakeGeneration>();
	private readonly launches: PreviewLaunchRequest[] = [];
	private readonly releases: PreviewStartedHandle[] = [];
	options: FakePreviewOptions = {};

	constructor(options: FakePreviewOptions = {}) {
		this.options = options;
	}

	get launchCount(): number {
		return this.launches.length;
	}

	get releaseCount(): number {
		return this.releases.length;
	}

	/** Handles the caller asked the runner to release, in order. */
	get releasedHandles(): PreviewStartedHandle[] {
		return [...this.releases];
	}

	get liveGenerationIds(): string[] {
		return Array.from(this.generations.values())
			.filter((generation) => !generation.released)
			.map((generation) => generation.handle.generationId);
	}

	/** What the generation reported as its own internal port. */
	internalPortFor(generationId: string): number | null {
		const found = Array.from(this.generations.values()).find((entry) => entry.handle.generationId === generationId);
		return found ? found.request.internalPort : null;
	}

	launchesFor(taskId: string): PreviewLaunchRequest[] {
		return this.launches.filter((launch) => launch.scope.taskId === taskId);
	}

	lastLaunchFor(taskId: string): PreviewLaunchRequest | null {
		const matching = this.launchesFor(taskId);
		return matching.length > 0 ? (matching[matching.length - 1] as PreviewLaunchRequest) : null;
	}

	logsFor(generationId: string): string[] {
		return (
			Array.from(this.generations.values()).find((entry) => entry.handle.generationId === generationId)?.logs ?? []
		);
	}

	/** The body a browser would receive from that generation. */
	async readBody(generationId: string): Promise<string> {
		const generation = this.generations.get(generationId);
		if (!generation) {
			throw new Error(`no fixture generation ${generationId}`);
		}
		return await new Promise<string>((resolve, reject) => {
			const request = httpRequest(
				{ host: "127.0.0.1", port: generation.hostPort, path: "/", method: "GET" },
				(response) => {
					let body = "";
					response.setEncoding("utf8");
					response.on("data", (chunk: string) => {
						body += chunk;
					});
					response.on("end", () => resolve(body));
				},
			);
			request.on("error", reject);
			request.end();
		});
	}

	/**
	 * Report a process ending. Tests use an unknown generation id to prove a late
	 * event from a previous generation is dropped instead of ending the live one.
	 */
	emitExit(generationId: string, reason: string, exitCode: number | null = null): void {
		const generation = this.generations.get(generationId);
		if (!generation) {
			return;
		}
		generation.events.onExit({ generationId, reason, exitCode });
	}

	emitLog(generationId: string, line: string): void {
		const generation = this.generations.get(generationId);
		if (generation) {
			generation.events.onLog(line);
		}
	}

	async inspectAvailability(): Promise<PreviewAvailability> {
		return { ok: true, reason: null, engineVersion: "fixture" };
	}

	async launch(request: PreviewLaunchRequest, events: PreviewLaunchEvents): Promise<PreviewStartedHandle> {
		this.launches.push(request);
		if (this.options.launchError) {
			throw new Error(this.options.launchError);
		}
		if (this.options.launchDelayMs && this.options.launchDelayMs > 0) {
			await new Promise((resolve) => {
				const timer = setTimeout(resolve, this.options.launchDelayMs ?? 0);
				timer.unref?.();
			});
		}
		if (this.options.launchBlocksUntilAborted) {
			this.options.onLaunchBlocked?.();
			await new Promise<void>((resolve) => {
				if (events.signal.aborted) {
					resolve();
					return;
				}
				events.signal.addEventListener("abort", () => resolve(), { once: true });
			});
			// What an engine command that the abort killed looks like from the caller's side.
			throw new Error("The engine command was cancelled by Kanban.");
		}
		if (events.signal.aborted) {
			throw new Error("fixture launch aborted before it started");
		}
		const body = await readFixtureBody(request);
		const server = createServer((req, res) => {
			this.recordLog(request.generationId, `${req.method ?? "GET"} ${req.url ?? "/"}`);
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(body);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const address = server.address();
		const hostPort = typeof address === "object" && address !== null ? address.port : 0;
		const handle: PreviewStartedHandle = {
			generationId: request.generationId,
			ownershipToken: request.ownershipToken,
			backendId: `fixture-${request.generationId.slice(0, 8)}`,
			engine: this.engineName,
			containerName: request.containerName,
			networkName: request.networkName,
			image: request.image,
			internalPort: request.internalPort,
			startedAt: Date.now(),
			// ER-02: the fixture records the loopback endpoint its listener got, which
			// is exactly the shape the gateway proxies to. The container runner has no
			// such endpoint (its network is `--internal`), and reports that instead.
			gatewayEndpoint:
				!this.options.gatewayEndpointless && hostPort > 0 ? { host: "127.0.0.1", port: hostPort } : null,
		};
		this.generations.set(request.generationId, {
			handle,
			request,
			events,
			server,
			hostPort,
			startedAt: Date.now(),
			released: false,
			logs: [],
		});
		this.recordLog(request.generationId, `fixture dev server listening on ${request.internalPort}`);
		// Emit a late exit for an older generation too, so a stale event can be
		// observed by the caller.
		return handle;
	}

	private recordLog(generationId: string, line: string): void {
		const generation = this.generations.get(generationId);
		if (generation) {
			generation.logs.push(line);
		}
	}

	async probe(handle: PreviewStartedHandle, path: string): Promise<PreviewProbeResult> {
		const generation = this.generations.get(handle.generationId);
		if (!generation || generation.released) {
			return { ok: false, status: null, error: "the fixture generation is gone" };
		}
		if (this.options.neverReady) {
			return { ok: false, status: null, error: "ECONNREFUSED" };
		}
		if (Date.now() - generation.startedAt < (this.options.readyAfterMs ?? 0)) {
			return { ok: false, status: null, error: "ECONNREFUSED" };
		}
		return new Promise<PreviewProbeResult>((resolve) => {
			const request = httpRequest(
				{ host: "127.0.0.1", port: generation.hostPort, path, method: "GET", timeout: 1_000 },
				(response) => {
					const status = response.statusCode ?? 0;
					response.resume();
					resolve({ ok: status > 0, status: status > 0 ? status : null, error: null });
				},
			);
			request.on("timeout", () => {
				request.destroy();
				resolve({ ok: false, status: null, error: "timeout" });
			});
			request.on("error", (error) => resolve({ ok: false, status: null, error: error.message }));
			request.end();
		});
	}

	async readLogs(handle: PreviewStartedHandle): Promise<{ lines: string[]; truncated: boolean }> {
		return { lines: this.logsFor(handle.generationId), truncated: false };
	}

	async release(handle: PreviewStartedHandle): Promise<PreviewReleaseResult> {
		this.releases.push(handle);
		if (this.options.releaseFails) {
			return { released: false, reason: "the fixture engine refused to release the preview" };
		}
		const generation = this.generations.get(handle.generationId);
		if (!generation) {
			return { released: true, reason: null };
		}
		generation.released = true;
		await new Promise<void>((resolve) => generation.server.close(() => resolve()));
		return { released: true, reason: null };
	}

	async reconcileOrphans(records: readonly PreviewOwnershipRecord[]): Promise<PreviewOrphanOutcome[]> {
		// Orphans are never relaunched: the fixture records a release of exactly the
		// objects the ownership record names, and nothing else.
		const outcomes: PreviewOrphanOutcome[] = [];
		for (const record of records) {
			this.releases.push({
				generationId: record.generationId,
				ownershipToken: record.ownershipToken,
				backendId: record.backendId ?? record.containerName,
				// Released on the engine the record names, exactly as the container runner does.
				engine: record.engine ?? null,
				containerName: record.containerName,
				networkName: record.networkName,
				image: record.image,
				internalPort: record.internalPort,
				startedAt: record.startedAt,
			});
			outcomes.push({
				ownershipId: record.ownershipId,
				action: "released",
				detail: "released the leftover fixture generation",
			});
		}
		// The window in which a concurrent Start would claim the ownership record.
		await this.options.onReconcile?.(records);
		return outcomes;
	}

	async dispose(): Promise<void> {
		for (const generation of this.generations.values()) {
			if (!generation.released) {
				generation.released = true;
				await new Promise<void>((resolve) => generation.server.close(() => resolve()));
			}
		}
		this.generations.clear();
	}
}

/**
 * The fixture serves the contents of the mounted worktree, so a test that sees
 * different bodies from two generations is really reading different trees —
 * exactly the "sibling task is not visible" property the container enforces.
 */
async function readFixtureBody(request: PreviewLaunchRequest): Promise<string> {
	const markerPath = join(request.worktreePath, "PREVIEW_BODY.txt");
	const marker = await readFile(markerPath, "utf8").catch(() => null);
	if (marker !== null) {
		return marker;
	}
	const entries = await readdir(request.worktreePath).catch(() => [] as string[]);
	return `preview ${request.scope.taskId} mounted ${entries.length} entries on port ${request.internalPort}`;
}

/** A worktree stand-in with a body the fixture serves. */
export async function writeFixtureWorktreeContent(worktreePath: string, body: string): Promise<void> {
	await writeFile(join(worktreePath, "PREVIEW_BODY.txt"), body, "utf8");
}
