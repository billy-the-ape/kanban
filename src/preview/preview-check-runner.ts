// ER-07: the agent preview-check runner.
//
// One run = one bounded, isolated Playwright worker against the task's
// already-running preview:
//
// - The worker is Kanban's own web-ui Playwright install (versioned) with the
//   shared, versioned browser cache — never a per-task install, and never the
//   task's source tree.
// - The worker authenticates with a single-use, short-lived gateway grant the
//   runtime redeems into a 0600 storage-state file; the worker itself only ever
//   sees that file, never the grant, and its browser gets a fresh context with
//   a fixed origin allow-list.
// - Duration, concurrency, output, and artifacts are enforced here, so the
//   limits hold even when the test-code process crashes or hangs: the wall-clock
//   timer kills the process tree (SIGTERM, then SIGKILL), the capture is byte
//   bounded, and the ephemeral work directory is removed on every settle.
// - Cancellation is a leaf-module registry the preview lifecycle calls when the
//   owning generation stops; a cancelled run settles as `cancelled` and a late
//   worker result is discarded, never attached.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import treeKill from "tree-kill";
import { Agent } from "undici";

import type {
	RuntimePreviewCheckFollowHint,
	RuntimePreviewCheckInteraction,
	RuntimePreviewCheckResponse,
	RuntimePreviewCheckResult,
} from "../core/api-contract";
import {
	type ActivePreviewCheck,
	addActivePreviewCheck,
	countActivePreviewChecks,
	hasActivePreviewCheckForTask,
	removeActivePreviewCheck,
} from "./preview-check-cancellation";
import {
	getPreviewCheckSuite,
	PREVIEW_CHECK_MAX_ARTIFACT_BYTES,
	PREVIEW_CHECK_MAX_ARTIFACTS,
	PREVIEW_CHECK_MAX_OUTPUT_BYTES,
	PREVIEW_CHECK_MAX_TOTAL_ARTIFACT_BYTES,
	PREVIEW_CHECK_OUTPUT_EXCERPT_BYTES,
	PREVIEW_CHECK_RETENTION_PER_TASK,
	PREVIEW_CHECK_TEST_TIMEOUT_MS,
	type PreviewCheckPolicy,
	resolvePreviewCheckPolicy,
} from "./preview-check-policy";
import {
	copyBoundedArtifacts,
	createPreviewCheckDirs,
	newPreviewCheckId,
	type PreviewCheckWorkPaths,
	prunePreviewCheckRetention,
	removePreviewCheckWorkDir,
	writePreviewCheckRecord,
} from "./preview-check-store";
import { PREVIEW_GATEWAY_SESSION_COOKIE, type PreviewGatewayBridge } from "./preview-gateway-contract";
import { resolvePreviewGatewaySettings } from "./preview-gateway-settings";
import type { PreviewServiceScope } from "./preview-registry";

/** Grace between SIGTERM and SIGKILL when the worker ignores the first signal. */
const KILL_ESCALATION_MS = 5_000;
/** Upper bound on a read of the worker's JSON report. */
const MAX_REPORT_BYTES = 4 * 1024 * 1024;
/** Operator-declared loopback fixture origins the worker browser may also reach. */
const PREVIEW_CHECK_EXTRA_ORIGINS_ENV = "KANBAN_PREVIEW_CHECK_EXTRA_ORIGINS";
const PREVIEW_CHECK_MAX_EXTRA_ORIGINS = 4;

export interface PreviewCheckWorker {
	/** The Kanban checkout's `web-ui` directory (Playwright install + check config). */
	webUiDir: string;
	/** Playwright's CLI entry (node-run), inside the web-ui install. */
	cliPath: string;
	/** The existing-server-mode config the worker runs. */
	configPath: string;
}

/**
 * Resolves the worker from the Kanban checkout the runtime runs from. The check
 * worker deliberately uses Kanban's own Playwright version and browser cache;
 * a packaged install without `web-ui/node_modules` gets `null` (and a clear
 * refusal) instead of half-running against some other tree.
 */
export function resolvePreviewCheckWorker(): PreviewCheckWorker | null {
	const here = dirname(fileURLToPath(import.meta.url));
	// Source layout: src/preview/preview-check-runner.ts -> <repo>/web-ui.
	const candidates = [resolve(here, "../../web-ui"), resolve(here, "../../../web-ui")];
	for (const webUiDir of candidates) {
		const cliPath = join(webUiDir, "node_modules", "playwright", "cli.js");
		const configPath = join(webUiDir, "playwright.preview-checks.config.ts");
		if (existsSync(cliPath) && existsSync(configPath)) {
			return { webUiDir, cliPath, configPath };
		}
	}
	return null;
}

/** The shared, versioned Playwright browser cache (never per-task). */
export function resolvePlaywrightBrowsersPath(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
	if (fromEnv) {
		return fromEnv;
	}
	const home = homedir();
	if (process.platform === "darwin") {
		return join(home, "Library", "Caches", "ms-playwright");
	}
	if (process.platform === "win32") {
		return join(env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local"), "ms-playwright");
	}
	return join(home, ".cache", "ms-playwright");
}

export interface PreviewCheckWorkerEnvInput {
	browsersPath: string;
	workDir: string;
	baseUrl: string;
	storageStatePath: string;
	reportPath: string;
	outputDir: string;
	allowedOrigins: string;
	testTimeoutMs: number;
	interactions?: readonly RuntimePreviewCheckInteraction[];
}

/**
 * Builds the worker's environment: a minimal allow-list (PATH, LANG) plus the
 * check's own inputs. No operator environment crosses this boundary — no
 * provider keys, no Kanban tokens, no personal config — and the gateway grant
 * never appears here at all (the worker consumes the redeemed session file).
 */
export function buildPreviewCheckWorkerEnv(
	input: PreviewCheckWorkerEnvInput,
	env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const workerEnv: NodeJS.ProcessEnv = {};
	if (env.PATH !== undefined) {
		workerEnv.PATH = env.PATH;
	}
	if (env.LANG !== undefined) {
		workerEnv.LANG = env.LANG;
	}
	// Library loader paths only — containerized deployments keep browser
	// dependencies in non-standard locations. No credentials ever ride this.
	if (env.LD_LIBRARY_PATH !== undefined) {
		workerEnv.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH;
	}
	workerEnv.HOME = join(input.workDir, "browser-home");
	workerEnv.TMPDIR = join(input.workDir, "tmp");
	workerEnv.XDG_CACHE_HOME = join(input.workDir, "cache");
	workerEnv.PLAYWRIGHT_BROWSERS_PATH = input.browsersPath;
	workerEnv.KANBAN_PREVIEW_CHECK_BASE_URL = input.baseUrl;
	workerEnv.KANBAN_PREVIEW_CHECK_STORAGE_STATE = input.storageStatePath;
	workerEnv.KANBAN_PREVIEW_CHECK_REPORT_FILE = input.reportPath;
	workerEnv.KANBAN_PREVIEW_CHECK_OUTPUT_DIR = input.outputDir;
	workerEnv.KANBAN_PREVIEW_CHECK_ALLOWED_ORIGINS = input.allowedOrigins;
	workerEnv.KANBAN_PREVIEW_CHECK_TEST_TIMEOUT_MS = String(input.testTimeoutMs);
	if (input.interactions !== undefined) {
		workerEnv.KANBAN_PREVIEW_CHECK_INTERACTIONS = JSON.stringify(input.interactions);
	}
	return workerEnv;
}

/**
 * Operator-declared local fixture origins: comma-separated, loopback-only,
 * bounded. A request can never widen the worker's network — only this
 * deployment-owned env can, and only to local fixture servers.
 */
export function resolvePreviewCheckExtraOrigins(env: NodeJS.ProcessEnv = process.env): {
	origins: string[];
	issue: string | null;
} {
	const raw = env[PREVIEW_CHECK_EXTRA_ORIGINS_ENV]?.trim();
	if (!raw) {
		return { origins: [], issue: null };
	}
	const origins: string[] = [];
	for (const part of raw.split(",")) {
		const candidate = part.trim();
		if (candidate.length === 0) {
			continue;
		}
		let url: URL;
		try {
			url = new URL(candidate);
		} catch {
			return {
				origins: [],
				issue: `${PREVIEW_CHECK_EXTRA_ORIGINS_ENV} contains an invalid URL: ${candidate}`,
			};
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") {
			return { origins: [], issue: "declared fixture origins must be http(s)." };
		}
		const host = url.hostname.replace(/^\[|\]$/g, "");
		if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
			return { origins: [], issue: "declared fixture origins must be loopback (local fixtures only)." };
		}
		const origin = url.origin;
		if (!origins.includes(origin)) {
			origins.push(origin);
		}
	}
	if (origins.length > PREVIEW_CHECK_MAX_EXTRA_ORIGINS) {
		return {
			origins: [],
			issue: `at most ${String(PREVIEW_CHECK_MAX_EXTRA_ORIGINS)} fixture origins may be declared.`,
		};
	}
	return { origins, issue: null };
}

export interface ParsedPreviewCheckReport {
	totals: { total: number; passed: number; failed: number; skipped: number };
	failedSteps: Array<{ title: string; error: string | null }>;
}

const MAX_FAILED_STEPS = 5;
const MAX_FAILED_STEP_ERROR_CHARS = 500;

function truncate(value: string): string {
	return value.length > MAX_FAILED_STEP_ERROR_CHARS ? `${value.slice(0, MAX_FAILED_STEP_ERROR_CHARS)}…` : value;
}

function excerptError(error: unknown): string | null {
	if (typeof error === "string") {
		return truncate(error);
	}
	if (error !== null && typeof error === "object") {
		const message = (error as { message?: unknown }).message;
		if (typeof message === "string") {
			return truncate(message);
		}
	}
	return null;
}

/**
 * Parses the Playwright JSON report defensively: unknown shapes yield null
 * (the run settles as `error`), never a guessed pass. Counting uses the last
 * result of each test, so a run reports what actually happened.
 */
export function parsePreviewCheckReport(raw: string): ParsedPreviewCheckReport | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (parsed === null || typeof parsed !== "object") {
		return null;
	}
	let total = 0;
	let passed = 0;
	let failed = 0;
	let skipped = 0;
	const failedSteps: Array<{ title: string; error: string | null }> = [];
	const seenTests = new Set<unknown>();
	const walkSuite = (suite: unknown): void => {
		if (suite === null || typeof suite !== "object") {
			return;
		}
		const record = suite as Record<string, unknown>;
		if (Array.isArray(record.specs)) {
			for (const spec of record.specs) {
				if (spec === null || typeof spec !== "object") {
					continue;
				}
				const specRecord = spec as Record<string, unknown>;
				const specTitle = typeof specRecord.title === "string" ? specRecord.title : "test";
				if (!Array.isArray(specRecord.tests)) {
					continue;
				}
				for (const test of specRecord.tests) {
					if (test === null || typeof test !== "object" || seenTests.has(test)) {
						continue;
					}
					seenTests.add(test);
					total += 1;
					const testRecord = test as Record<string, unknown>;
					const results = Array.isArray(testRecord.results) ? testRecord.results : [];
					const lastResult = results.length > 0 ? results[results.length - 1] : null;
					const status =
						lastResult !== null && typeof lastResult === "object"
							? ((lastResult as Record<string, unknown>).status as unknown)
							: testRecord.status;
					if (status === "passed") {
						passed += 1;
					} else if (status === "skipped") {
						skipped += 1;
					} else {
						failed += 1;
						if (failedSteps.length < MAX_FAILED_STEPS) {
							const resultRecord =
								lastResult !== null && typeof lastResult === "object"
									? (lastResult as Record<string, unknown>)
									: {};
							const errorSource = resultRecord.error ?? resultRecord.errors;
							const firstError = Array.isArray(errorSource) ? errorSource[0] : errorSource;
							failedSteps.push({
								title: specTitle,
								error: excerptError(firstError) ?? (status === "timedOut" ? "the test timed out" : null),
							});
						}
					}
				}
			}
		}
		if (Array.isArray(record.suites)) {
			for (const child of record.suites) {
				walkSuite(child);
			}
		}
	};
	const root = parsed as Record<string, unknown>;
	if (Array.isArray(root.suites)) {
		for (const suite of root.suites) {
			walkSuite(suite);
		}
	}
	return { totals: { total, passed, failed, skipped }, failedSteps };
}

function parseSetCookieValue(setCookie: string | null, name: string): string | null {
	if (setCookie === null) {
		return null;
	}
	for (const part of setCookie.split(",")) {
		const [pair] = part.split(";");
		const trimmed = pair?.trim();
		if (trimmed?.startsWith(`${name}=`)) {
			const value = trimmed.slice(name.length + 1);
			return value.length > 0 ? value : null;
		}
	}
	return null;
}

async function readGatewayCertPem(): Promise<string | null> {
	try {
		const settings = resolvePreviewGatewaySettings();
		if (settings.certPath === null) {
			return null;
		}
		return await readFile(settings.certPath, "utf8");
	} catch {
		return null;
	}
}

/**
 * Redeems the single-use bootstrap grant into the check's gateway session
 * cookie. The grant is consumed here, in the trusted runtime — the worker only
 * ever receives the resulting storage-state file, and the file (with the
 * session token) is deleted when the run settles.
 */
export async function redeemGatewayGrant(input: {
	bootstrapUrl: string;
	grant: string;
}): Promise<{ token: string; hostname: string } | { error: string }> {
	let url: URL;
	try {
		url = new URL(input.bootstrapUrl);
	} catch {
		return { error: "the preview gateway returned an unusable bootstrap URL." };
	}
	let dispatcher: Agent | undefined;
	if (url.protocol === "https:") {
		// Trust the gateway's own certificate (a self-signed pilot cert redeems
		// without disabling verification); NODE_EXTRA_CA_CERTS, when the runtime
		// was started with it, applies automatically to Node's fetch.
		const certPem = await readGatewayCertPem();
		if (certPem !== null && certPem.trim().length > 0) {
			dispatcher = new Agent({ connect: { ca: [...rootCertificates, certPem].join("\n") } });
		}
	}
	let response: Response;
	try {
		response = await fetch(input.bootstrapUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ grant: input.grant }),
			redirect: "manual",
			...(dispatcher !== undefined ? { dispatcher } : {}),
		} as RequestInit);
	} catch (error) {
		return {
			error: `the preview gateway could not be reached for the check session: ${
				error instanceof Error ? error.message : String(error)
			}`,
		};
	}
	if (response.status !== 303) {
		return { error: `the preview gateway refused the check session (HTTP ${response.status}).` };
	}
	const token = parseSetCookieValue(response.headers.get("set-cookie"), PREVIEW_GATEWAY_SESSION_COOKIE);
	if (token === null) {
		return { error: "the preview gateway did not issue a session cookie for the check." };
	}
	return { token, hostname: url.hostname };
}

export interface PreviewCheckRunInput {
	scope: PreviewServiceScope;
	taskId: string;
	/** The generation this check is bound to; a stop of it cancels the run. */
	generationId: string;
	/** A validated approved-suite id, or undefined for an interactions run. */
	suite?: string;
	/** A validated interaction list, or undefined for a suite run. */
	interactions?: readonly RuntimePreviewCheckInteraction[];
	/** ER-08: the agent-declared follow hint this run carries (already validated at request time). */
	followHint?: RuntimePreviewCheckFollowHint;
	attemptId?: string;
}

/**
 * State shared between the run entry and the settle phase: cancellation can
 * arrive before the worker exists (a Stop racing the spawn), so the handle is
 * registered up front and the kill implementation is installed when the child
 * does.
 */
interface PreviewCheckRunState {
	cancelled: boolean;
	cancelReason: string | null;
	child: ChildProcess | undefined;
	killWorker: () => void;
}

export type PreviewCheckSpawn = (
	command: string,
	args: readonly string[],
	options: { cwd: string; env: NodeJS.ProcessEnv },
) => ChildProcess;

export interface PreviewCheckRunnerDeps {
	getGateway: () => PreviewGatewayBridge | null;
	resolveWorker?: () => PreviewCheckWorker | null;
	spawn?: PreviewCheckSpawn;
	policy?: PreviewCheckPolicy;
	now?: () => number;
	warn?: (message: string) => void;
}

function refusal(message: string): RuntimePreviewCheckResponse {
	return { ok: false, message, result: null };
}

const EMPTY_TOTALS: RuntimePreviewCheckResult["totals"] = { total: 0, passed: 0, failed: 0, skipped: 0 };

function buildRecord(input: {
	checkId: string;
	runInput: PreviewCheckRunInput;
	status: RuntimePreviewCheckResult["status"];
	startedAt: number;
	finishedAt: number;
	totals: RuntimePreviewCheckResult["totals"];
	failedSteps: RuntimePreviewCheckResult["failedSteps"];
	outputExcerpt: string;
	artifacts: RuntimePreviewCheckResult["artifacts"];
	message: string | null;
}): RuntimePreviewCheckResult {
	const { runInput, status } = input;
	const suite = runInput.suite !== undefined ? getPreviewCheckSuite(runInput.suite) : null;
	const verified = status === "passed";
	let verifiedRoute: string | null = null;
	let testTarget: string | null = null;
	if (runInput.suite !== undefined && suite !== null) {
		testTarget = runInput.suite;
		if (verified) {
			verifiedRoute = suite.verifiedRoute;
		}
	} else if (runInput.interactions !== undefined && runInput.interactions.length > 0) {
		testTarget = "interactions";
		if (verified) {
			const lastGoto = [...runInput.interactions].reverse().find((item) => item.action === "goto");
			verifiedRoute = lastGoto !== undefined && lastGoto.action === "goto" ? lastGoto.route : null;
		}
	}
	return {
		schemaVersion: 1,
		checkId: input.checkId,
		taskId: runInput.taskId,
		workspaceId: runInput.scope.workspaceId,
		generationId: runInput.generationId,
		suite: runInput.suite ?? null,
		interactionCount: runInput.interactions?.length ?? null,
		status,
		startedAt: input.startedAt,
		finishedAt: input.finishedAt,
		durationMs: Math.max(0, input.finishedAt - input.startedAt),
		totals: input.totals,
		failedSteps: input.failedSteps,
		outputExcerpt: input.outputExcerpt,
		artifacts: input.artifacts,
		verifiedRoute,
		testTarget,
		followHint: runInput.followHint ?? null,
		message: input.message,
	};
}

function tailExcerpt(chunks: readonly Buffer[], truncated: boolean): string {
	const combined = Buffer.concat(chunks).toString("utf8");
	const excerpt =
		combined.length > PREVIEW_CHECK_OUTPUT_EXCERPT_BYTES
			? combined.slice(combined.length - PREVIEW_CHECK_OUTPUT_EXCERPT_BYTES)
			: combined;
	return truncated ? `${excerpt}\n[worker output truncated]` : excerpt;
}

/**
 * Runs one bounded check. Every settle path (pass, fail, timeout, cancel,
 * spawn/gateway error) writes a durable record, prunes retention, and removes
 * the ephemeral work directory — including the redeemed session file.
 */
export async function runPreviewCheck(
	deps: PreviewCheckRunnerDeps,
	runInput: PreviewCheckRunInput,
): Promise<RuntimePreviewCheckResponse> {
	const policy = deps.policy ?? resolvePreviewCheckPolicy();
	const now = deps.now ?? (() => Date.now());
	const resolveWorker = deps.resolveWorker ?? resolvePreviewCheckWorker;

	if (countActivePreviewChecks() >= policy.maxConcurrent) {
		return refusal(
			`The preview-check concurrency limit (${String(policy.maxConcurrent)}) is reached; wait for a running check to settle.`,
		);
	}
	if (hasActivePreviewCheckForTask(runInput.taskId)) {
		return refusal("A preview check is already running for this task.");
	}

	const startedAt = now();
	const runState: PreviewCheckRunState = {
		cancelled: false,
		cancelReason: null,
		child: undefined,
		killWorker: () => undefined,
	};
	const handle: ActivePreviewCheck = {
		taskId: runInput.taskId,
		generationId: runInput.generationId,
		cancel: (reason: string) => {
			runState.cancelled = true;
			runState.cancelReason = reason;
			runState.killWorker();
		},
	};
	// Registered before any await that could take time, so a generation stop
	// racing the spawn still cancels this run instead of missing it.
	addActivePreviewCheck(handle);

	// Tracks the work directory so an unexpected throw between registration and
	// the settle hand-off removes the redeemed session file (0600) with the rest
	// of it instead of stranding it in the task's state root.
	let workDir: string | null = null;

	// The one refusal exit for every non-settle path: deregisters the handle —
	// a leaked registration would refuse every later check for the task (and
	// count against the global concurrency cap) until the generation stops —
	// and removes the work directory.
	const refuse = async (message: string): Promise<RuntimePreviewCheckResponse> => {
		removeActivePreviewCheck(handle);
		if (workDir !== null) {
			await removePreviewCheckWorkDir(workDir).catch(() => undefined);
		}
		deps.warn?.(`preview check refused for task ${runInput.taskId}: ${message}`);
		return refusal(message);
	};

	try {
		const worker = resolveWorker();
		if (worker === null) {
			return await refuse(
				"Agent preview checks require a Kanban source checkout with web-ui dependencies installed (npm --prefix web-ui ci), because the check worker runs Kanban's own Playwright install and shared browser cache.",
			);
		}

		const checkId = newPreviewCheckId();
		const paths = await createPreviewCheckDirs(runInput.taskId, checkId);
		if (paths === null) {
			return await refuse("The check directory could not be prepared for this task.");
		}
		workDir = paths.workDir;

		const settleWithError = async (message: string): Promise<RuntimePreviewCheckResponse> => {
			const record = buildRecord({
				checkId,
				runInput,
				status: "error",
				startedAt,
				finishedAt: now(),
				totals: { ...EMPTY_TOTALS },
				failedSteps: [],
				outputExcerpt: "",
				artifacts: [],
				message,
			});
			await writePreviewCheckRecord(paths, record).catch(() => undefined);
			return await refuse(message);
		};

		const bridge = deps.getGateway();
		if (bridge === null || !bridge.enabled) {
			return await settleWithError(
				"Agent preview checks require the preview gateway (ER-02) so the worker reaches the preview through its authenticated origin.",
			);
		}
		const access = await bridge.requestAccess({
			workspaceId: runInput.scope.workspaceId,
			taskId: runInput.taskId,
			policy: "internal",
		});
		if (!access.ok || access.bootstrapUrl === null || access.grant === null || access.url === null) {
			return await settleWithError(
				access.reason ?? "the preview generation is no longer reachable for a check session.",
			);
		}
		let previewOrigin: string;
		try {
			previewOrigin = new URL(access.url).origin;
		} catch {
			return await settleWithError("the preview gateway returned an unusable preview origin.");
		}

		const extraOrigins = resolvePreviewCheckExtraOrigins();
		if (extraOrigins.issue !== null) {
			return await settleWithError(extraOrigins.issue);
		}
		const allowedOrigins = [previewOrigin, ...extraOrigins.origins].join(",");

		const storageStatePath = join(paths.workDir, "gateway-session.json");
		const session = await redeemGatewayGrant({ bootstrapUrl: access.bootstrapUrl, grant: access.grant });
		if ("error" in session) {
			return await settleWithError(session.error);
		}
		await mkdir(dirname(storageStatePath), { recursive: true });
		await writeFile(
			storageStatePath,
			JSON.stringify(
				{
					cookies: [
						{
							name: PREVIEW_GATEWAY_SESSION_COOKIE,
							value: session.token,
							domain: session.hostname,
							path: "/",
							expires: -1,
							httpOnly: true,
							secure: true,
							sameSite: "Lax",
						},
					],
					origins: [],
				},
				null,
				2,
			),
			{ mode: 0o600 },
		);

		const reportPath = join(paths.workDir, "report.json");
		const outputDir = join(paths.workDir, "output");
		const specFilter =
			runInput.suite !== undefined
				? (getPreviewCheckSuite(runInput.suite)?.specFile ?? "kanban-board.spec.ts")
				: "interactions.spec.ts";
		const testTimeoutMs =
			runInput.suite !== undefined
				? PREVIEW_CHECK_TEST_TIMEOUT_MS
				: Math.min(Math.max(policy.timeoutMs - 10_000, 10_000), 120_000);
		const workerEnv = buildPreviewCheckWorkerEnv(
			{
				browsersPath: resolvePlaywrightBrowsersPath(),
				workDir: paths.workDir,
				baseUrl: access.url,
				storageStatePath,
				reportPath,
				outputDir,
				allowedOrigins,
				testTimeoutMs,
				interactions: runInput.interactions,
			},
			process.env,
		);

		let child: ChildProcess;
		try {
			child = (
				deps.spawn ??
				((command, args, options) => spawn(command, [...args], { ...options, stdio: ["ignore", "pipe", "pipe"] }))
			)(process.execPath, [worker.cliPath, "test", "--config", worker.configPath, specFilter], {
				cwd: worker.webUiDir,
				env: workerEnv,
			});
		} catch (error) {
			return await settleWithError(
				`The check worker could not be spawned: ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		runState.child = child;
		return await settleCheckRun({
			policy,
			runInput,
			checkId,
			paths,
			child,
			handle,
			runState,
			reportPath,
			outputDir,
			startedAt,
			now,
		});
	} catch (error) {
		// An unexpected throw between registration and the settle hand-off must
		// not leak the registration or strand the work directory: a leaked handle
		// refuses every later check for the task (and counts against the global
		// concurrency cap) until the owning generation stops.
		return await refuse(
			`The preview check could not be started: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

interface SettleInput {
	policy: PreviewCheckPolicy;
	runInput: PreviewCheckRunInput;
	checkId: string;
	paths: PreviewCheckWorkPaths;
	child: ChildProcess;
	handle: ActivePreviewCheck;
	runState: PreviewCheckRunState;
	reportPath: string;
	outputDir: string;
	startedAt: number;
	now: () => number;
}

async function settleCheckRun(input: SettleInput): Promise<RuntimePreviewCheckResponse> {
	const { policy, runInput, checkId, paths, child, handle, runState, reportPath, outputDir, startedAt, now } = input;
	let settled = false;
	let timedOut = false;
	let spawnErrored = false;
	let spawnErrorMessage: string | null = null;
	let killStarted = false;
	let killEscalation: NodeJS.Timeout | null = null;
	let wallClock: NodeJS.Timeout | null = null;

	const killProcessTree = (signal: "SIGTERM" | "SIGKILL"): void => {
		const pid = runState.child?.pid ?? child.pid;
		if (pid === undefined) {
			return;
		}
		try {
			treeKill(pid, signal, () => undefined);
		} catch {
			// Best effort: the close handler still settles the run.
		}
	};
	const killWorker = (): void => {
		if (killStarted) {
			return;
		}
		killStarted = true;
		killProcessTree("SIGTERM");
		killEscalation = setTimeout(() => killProcessTree("SIGKILL"), KILL_ESCALATION_MS);
	};
	// Cancellation may already have fired (before the worker existed); install
	// the real kill now and honor whatever was already requested.
	runState.killWorker = killWorker;
	if (runState.cancelled) {
		killWorker();
	}

	let outputBytes = 0;
	const outputChunks: Buffer[] = [];
	let outputTruncated = false;
	const captureOutput = (chunk: Buffer): void => {
		if (outputBytes >= PREVIEW_CHECK_MAX_OUTPUT_BYTES) {
			outputTruncated = true;
			return;
		}
		const room = PREVIEW_CHECK_MAX_OUTPUT_BYTES - outputBytes;
		if (chunk.length > room) {
			outputChunks.push(chunk.subarray(0, room));
			outputBytes += room;
			outputTruncated = true;
			return;
		}
		outputChunks.push(chunk);
		outputBytes += chunk.length;
	};
	child.stdout?.on("data", (chunk: Buffer) => captureOutput(chunk));
	child.stderr?.on("data", (chunk: Buffer) => captureOutput(chunk));
	child.on("error", (error: Error) => {
		spawnErrored = true;
		spawnErrorMessage = error.message;
	});

	const completion = new Promise<RuntimePreviewCheckResponse>((resolveCompletion) => {
		const finish = async (
			status: RuntimePreviewCheckResult["status"],
			report: ParsedPreviewCheckReport | null,
			message: string | null,
		): Promise<void> => {
			if (settled) {
				return;
			}
			settled = true;
			if (wallClock !== null) {
				clearTimeout(wallClock);
			}
			if (killEscalation !== null) {
				clearTimeout(killEscalation);
			}
			removeActivePreviewCheck(handle);
			runState.child = undefined;

			// Discard late results: a run cancelled by the lifecycle never attaches
			// a pass/fail outcome, no matter what the worker printed on its way out.
			if (runState.cancelled) {
				const cancelledRecord = buildRecord({
					checkId,
					runInput,
					status: "cancelled",
					startedAt,
					finishedAt: now(),
					totals: { ...EMPTY_TOTALS },
					failedSteps: [],
					outputExcerpt: tailExcerpt(outputChunks, outputTruncated),
					artifacts: [],
					message: runState.cancelReason ?? "the check was cancelled",
				});
				await writePreviewCheckRecord(paths, cancelledRecord).catch(() => undefined);
				await removePreviewCheckWorkDir(paths.workDir).catch(() => undefined);
				resolveCompletion({
					ok: false,
					message: runState.cancelReason ?? "the check was cancelled",
					result: cancelledRecord,
				});
				return;
			}

			let artifacts: RuntimePreviewCheckResult["artifacts"] = [];
			if (status === "failed" || status === "timed_out") {
				const copied = await copyBoundedArtifacts(outputDir, paths.artifactsDir, {
					maxArtifacts: PREVIEW_CHECK_MAX_ARTIFACTS,
					maxArtifactBytes: PREVIEW_CHECK_MAX_ARTIFACT_BYTES,
					maxTotalBytes: PREVIEW_CHECK_MAX_TOTAL_ARTIFACT_BYTES,
				}).catch(() => ({ artifacts: [], removed: 0 }));
				artifacts = copied.artifacts;
			}
			const record = buildRecord({
				checkId,
				runInput,
				status,
				startedAt,
				finishedAt: now(),
				totals: report?.totals ?? { ...EMPTY_TOTALS },
				failedSteps: report?.failedSteps ?? [],
				outputExcerpt: tailExcerpt(outputChunks, outputTruncated),
				artifacts,
				message,
			});
			await writePreviewCheckRecord(paths, record).catch(() => undefined);
			await removePreviewCheckWorkDir(paths.workDir).catch(() => undefined);
			await prunePreviewCheckRetention(runInput.taskId, PREVIEW_CHECK_RETENTION_PER_TASK).catch(() => undefined);
			resolveCompletion({ ok: status === "passed", message, result: record });
		};

		child.on("close", (code: number | null, signal: string | null) => {
			void (async () => {
				if (runState.cancelled) {
					await finish("cancelled", null, runState.cancelReason ?? "the check was cancelled");
					return;
				}
				if (spawnErrored) {
					await finish("error", null, `The check worker failed to run: ${spawnErrorMessage ?? "unknown error"}`);
					return;
				}
				if (timedOut) {
					await finish(
						"timed_out",
						null,
						`The check run exceeded its ${String(Math.round(policy.timeoutMs / 1000))}s limit and was killed.`,
					);
					return;
				}
				let raw: string | null = null;
				try {
					const info = await readFile(reportPath, "utf8").then(
						(content) => content,
						() => null,
					);
					if (info !== null && info.length <= MAX_REPORT_BYTES) {
						raw = info;
					}
				} catch {
					raw = null;
				}
				const report = raw === null ? null : parsePreviewCheckReport(raw);
				if (report === null) {
					await finish(
						"error",
						null,
						`The check worker produced no usable report (exit code ${String(code)}, signal ${String(signal)}).`,
					);
					return;
				}
				if (report.totals.total === 0) {
					await finish(
						"error",
						report,
						"The check worker ran no tests: the requested suite or interaction list matched nothing.",
					);
					return;
				}
				if (report.totals.failed > 0) {
					await finish(
						"failed",
						report,
						`${String(report.totals.failed)} of ${String(report.totals.total)} checks failed.`,
					);
					return;
				}
				if (code !== 0 && code !== null) {
					await finish(
						"error",
						report,
						`The check worker exited with code ${String(code)} without a failed test.`,
					);
					return;
				}
				await finish("passed", report, null);
			})();
		});
		// A spawn error without a close event must still settle.
		child.once("error", () => {
			setTimeout(() => {
				if (!settled && child.exitCode === null && child.signalCode === null) {
					void (async () => {
						if (runState.cancelled) {
							return;
						}
						await finish(
							"error",
							null,
							`The check worker failed to run: ${spawnErrorMessage ?? "unknown error"}`,
						);
					})();
				}
			}, 0);
		});
	});

	wallClock = setTimeout(() => {
		timedOut = true;
		killWorker();
	}, policy.timeoutMs);

	return await completion;
}
