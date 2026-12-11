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
	PreviewProvisionEvents,
	PreviewReleaseResult,
	PreviewRetainedDataResult,
	PreviewRunner,
	PreviewServiceHandle,
	PreviewServiceRequest,
	PreviewSetupStepRequest,
	PreviewSetupStepResult,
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
	/**
	 * ER-05: fail service provisioning (an engine that cannot pull the database image, a port the
	 * network refuses). The lifecycle must release what came up before the failure, which is what the
	 * plan means by "a failed partial launch releases provisional resources".
	 */
	provisionError?: string | null;
	/** Park provisioning until the caller aborts, the way a first database pull does. */
	provisionBlocksUntilAborted?: boolean;
	onProvisionBlocked?: () => void;
	/** Exit code per setup step name; anything not listed succeeds. */
	setupExitCodes?: Record<string, number>;
	/** Text a setup step prints, so a test can assert the app log carries it. */
	setupOutput?: string;
	/** Treat this setup step as having timed out (the runner's own verdict, not an exit code). */
	setupTimedOut?: string;
	/** Park this setup step until the caller aborts, the way a long migration does. */
	setupBlocksUntilAborted?: string;
	onSetupBlocked?: () => void;
	/**
	 * Throw the runner's plain cancellation Error when a setup step is aborted, the way the real
	 * `runSetupStep` does (its abort guard, or `ensureNetwork` when the signal fires mid-create).
	 * Off by default, which returns an aborted result; on, the lifecycle must still record a
	 * cancellation rather than a failed launch.
	 */
	setupThrowsOnAbort?: boolean;
	/**
	 * Append the step's own env (including any generated credential) to its output — the shape a
	 * migration script takes when it echoes its connection URL in an error. The failure message
	 * carries that output to the status response, so the lifecycle must redact it.
	 */
	setupEchoesEnv?: boolean;
	/** Refuse retained-data removal, which must keep the reset honest rather than report success. */
	retainedRemovalFails?: boolean;
}

/** The fixture's stand-in for a named volume: content that outlives the generation. */
interface FakeVolume {
	name: string;
	retained: boolean;
	workspaceId: string;
	taskId: string;
	data: string;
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
	private readonly provisionings: PreviewServiceRequest[][] = [];
	private readonly setupSteps: PreviewSetupStepRequest[] = [];
	private readonly retainedRemovals: Array<{ workspaceId: string; taskId: string | null }> = [];
	private readonly volumes = new Map<string, FakeVolume>();
	private readonly removedVolumes: string[] = [];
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
		// ER-05: an ephemeral volume goes with the generation, and a retained one does not — the
		// distinction Stop has to get right, and the reason a reset is a separate lane.
		for (const volume of handle.volumes ?? []) {
			if (volume.retained) {
				continue;
			}
			if (this.volumes.delete(volume.name)) {
				this.removedVolumes.push(volume.name);
			}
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
			for (const volume of record.volumes ?? []) {
				if (!volume.retained && this.volumes.delete(volume.name)) {
					this.removedVolumes.push(volume.name);
				}
			}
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
				volumes: (record.volumes ?? []).map((volume) => ({ name: volume.name, retained: volume.retained })),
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

	// --- ER-05: services, setup commands, and retained data -------------------

	/** Every service the lifecycle asked for, flattened across generations. */
	get provisionedServices(): PreviewServiceRequest[] {
		return this.provisionings.flat();
	}

	get ranSetupSteps(): PreviewSetupStepRequest[] {
		return [...this.setupSteps];
	}

	get removedVolumeNames(): string[] {
		return [...this.removedVolumes];
	}

	get retainedRemovalScopes(): Array<{ workspaceId: string; taskId: string | null }> {
		return [...this.retainedRemovals];
	}

	/** Named volumes the fixture still holds, which is how "Stop keeps nothing" is observed. */
	get liveVolumeNames(): string[] {
		return Array.from(this.volumes.keys()).sort();
	}

	/** Prove that two generations of one profile really have different storage. */
	mutateServiceData(volumeName: string, data: string): void {
		const volume = this.volumes.get(volumeName);
		if (!volume) {
			throw new Error(`no fixture volume ${volumeName}`);
		}
		volume.data = data;
	}

	readServiceData(volumeName: string): string | null {
		return this.volumes.get(volumeName)?.data ?? null;
	}

	async provisionServices(
		input: {
			scope: { workspaceId: string; workspacePath: string; taskId: string };
			generationId: string;
			ownershipToken: string;
			networkName: string;
			services: readonly PreviewServiceRequest[];
			limits: { cpus: number; memoryMb: number; pids: number };
		},
		events: PreviewProvisionEvents,
	): Promise<PreviewServiceHandle[]> {
		this.provisionings.push([...input.services]);
		if (this.options.provisionError) {
			throw new Error(this.options.provisionError);
		}
		if (this.options.provisionBlocksUntilAborted) {
			this.options.onProvisionBlocked?.();
			await new Promise<void>((resolve) => {
				if (events.signal.aborted) {
					resolve();
					return;
				}
				events.signal.addEventListener("abort", () => resolve(), { once: true });
			});
			throw new Error("service provisioning was cancelled by Kanban");
		}
		const handles: PreviewServiceHandle[] = [];
		for (const service of input.services) {
			if (service.volumeName) {
				// A named volume that already exists keeps its contents — that is what a retained
				// database means — and a fresh one starts empty for an ephemeral service.
				const existing = this.volumes.get(service.volumeName);
				if (!existing) {
					this.volumes.set(service.volumeName, {
						name: service.volumeName,
						retained: service.retainedVolume,
						workspaceId: input.scope.workspaceId,
						taskId: input.scope.taskId,
						data: "seeded",
					});
				}
			}
			events.onLog(`[startup] ${service.id} listening on ${service.host}:${service.port}`);
			handles.push({
				id: service.id,
				containerName: service.containerName,
				image: service.image,
				host: service.host,
				port: service.port,
				volumeName: service.volumeName,
				retainedVolume: service.retainedVolume,
			});
		}
		return handles;
	}

	async runSetupStep(
		request: PreviewSetupStepRequest,
		events: PreviewProvisionEvents,
	): Promise<PreviewSetupStepResult> {
		this.setupSteps.push(request);
		const output =
			(this.options.setupOutput ?? `${request.name}: ran ${request.command} ${request.args.join(" ")}`) +
			(this.options.setupEchoesEnv === true
				? `\nconnect failed: ${request.env.DATABASE_URL ?? request.env.DB_PASSWORD ?? ""}`
				: "");
		for (const line of output.split("\n")) {
			events.onLog(line);
		}
		if (events.signal.aborted) {
			if (this.options.setupThrowsOnAbort === true) {
				throw new Error("The preview launch was cancelled while the engine was preparing the container.");
			}
			return { ok: false, exitCode: null, timedOut: false, output: `${output}\naborted` };
		}
		if (this.options.setupBlocksUntilAborted === request.name) {
			this.options.onSetupBlocked?.();
			await new Promise<void>((resolve) => {
				if (events.signal.aborted) {
					resolve();
					return;
				}
				events.signal.addEventListener("abort", () => resolve(), { once: true });
			});
			if (this.options.setupThrowsOnAbort === true) {
				throw new Error("The preview launch was cancelled while the engine was preparing the container.");
			}
			return { ok: false, exitCode: null, timedOut: false, output: `${output}\naborted` };
		}
		const exitCode = this.options.setupExitCodes?.[request.name] ?? 0;
		const timedOut = this.options.setupTimedOut === request.name;
		return { ok: exitCode === 0 && !timedOut, exitCode, timedOut, output };
	}

	async removeRetainedServiceData(scope: {
		workspaceId: string;
		taskId?: string;
	}): Promise<PreviewRetainedDataResult> {
		this.retainedRemovals.push({ workspaceId: scope.workspaceId, taskId: scope.taskId ?? null });
		if (this.options.retainedRemovalFails) {
			return { removed: 0, blocked: true, reason: "the fixture engine would not release retained volumes" };
		}
		let removed = 0;
		for (const [name, volume] of Array.from(this.volumes.entries())) {
			if (!volume.retained || volume.workspaceId !== scope.workspaceId) {
				continue;
			}
			if (scope.taskId !== undefined && volume.taskId !== scope.taskId) {
				continue;
			}
			this.volumes.delete(name);
			this.removedVolumes.push(name);
			removed += 1;
		}
		return { removed, blocked: false, reason: null };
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
