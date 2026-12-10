// ER-05: dependency preparation for a preview launch.
//
// A preview runs the *task's* dev server inside a runner, and the task worktree is mounted
// read-only, so a dev server that must resolve `node_modules` — or write a build cache into it —
// has nowhere to go. This module gives it somewhere without giving up either guarantee:
//
// * the worktree stays read-only. A prepared tree is restored into **task-owned writable storage**
//   under the preview state directory and bind-mounted over the root it belongs to, so the container
//   writes into Kanban's copy and the agent's tree is never touched;
// * cache identity is the identity the worktree dependency layer already uses (byte-exact manifests
//   and lockfiles, package manager, platform/arch/Node major) *extended* with the runner that
//   consumes the tree, so a snapshot built for one ABI is never handed to a container built for
//   another. A changed lockfile or a different runner is therefore a **miss**, never a wrong tree;
// * a new snapshot is published only after the launch that needed it reached readiness, so a
//   half-installed tree never becomes the entry every later task restores.
//
// Installs run on the host with a package download cache under Kanban's state directory and, when an
// operator pinned one, a single trusted registry. Nothing credential-shaped is passed to an installer
// or written into a snapshot: the installer is handed an empty user config instead of the developer's
// `~/.npmrc`, so a private-registry token can neither leak into a shared cache nor into a launch log.
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { PREVIEW_DEPS_MAX_TREES_PER_TASK } from "../core/api-contract";
import type { CheckoutReader } from "../workspace/dependencies/checkout-reader";
import { createFsCheckoutReader } from "../workspace/dependencies/checkout-reader";
import {
	publishDependencyEntry,
	readDependencyEntry,
	touchDependencyEntry,
} from "../workspace/dependencies/dependency-store";
import { computeEnvironmentSignature, computeInstallFingerprint } from "../workspace/dependencies/fingerprint";
import type { InstallRunResult } from "../workspace/dependencies/install-plan";
import { buildInstallPlan, findExecutableOnPath, runInstallPlan } from "../workspace/dependencies/install-plan";
import type { DetectInstallUnitsResult } from "../workspace/dependencies/install-units";
import { detectInstallUnits, discoverInstallUnitOutputs } from "../workspace/dependencies/install-units";
import { MissingDependencyTreeError, removeTree, transferTree } from "../workspace/dependencies/tree-transfer";
import type {
	DependencyInstallPlan,
	DependencyTransferStrategy,
	WorktreePackageManagerId,
} from "../workspace/dependencies/types";
import { getPreviewStatePath } from "./preview-ownership";
import type { PlannedPreviewDependencies } from "./preview-services";

/** Subdirectory of the preview state dir holding per-task prepared dependency trees. */
const DEPS_DIR_NAME = "deps";
const TREE_DIR_NAME = "tree";
const META_FILENAME = "meta.json";
const DOWNLOAD_CACHE_DIR_NAME = "download-cache";
const STAGING_PREFIX = ".staging-";
/** Where an operator may pin the one registry a preview install is allowed to talk to. */
export const PREVIEW_REGISTRY_ENV = "KANBAN_PREVIEW_REGISTRY";
/** Default install budget for one root; a cold install is the slow path, not a hang. */
const DEFAULT_INSTALL_TIMEOUT_MS = 15 * 60_000;
/** An installer that catches SIGTERM would otherwise hold the launch open forever. */
const KILL_ESCALATION_MS = 5_000;

export type PreviewDependencySource =
	| "cache"
	| "install"
	| "already-present"
	| "skipped"
	| "failed"
	| "unprepared"
	| "off";

export interface PreviewDependencyUnitReport {
	root: string;
	packageManager: WorktreePackageManagerId | null;
	source: PreviewDependencySource;
	reason: string | null;
	cacheKey: string | null;
	/** Outputs restored or installed, checkout-relative (`node_modules`, `web-ui/node_modules`). */
	outputs: string[];
	durationMs: number;
}

export interface PreviewDependencyMount {
	source: string;
	target: string;
	access: "write";
}

export interface PreviewDependencyPreparation {
	/** False only when a root *failed*; a skipped root is reported, not fatal. */
	ok: boolean;
	units: PreviewDependencyUnitReport[];
	mounts: PreviewDependencyMount[];
	/** Roots this launch installed from scratch, to publish once the launch is ready. */
	pendingPublishes: PreviewPendingPublish[];
	/** True when any root read a snapshot, a prepared tree, or an existing install (the warm path). */
	cacheHit: boolean;
	/** True when any root ran a real install (the cold path). */
	installed: boolean;
	durationMs: number;
	error: string | null;
}

/** A snapshot this launch produced, held back until the launch is known to have succeeded. */
export interface PreviewPendingPublish {
	cacheKey: string;
	installPath: string;
	packageManager: WorktreePackageManagerId;
	outputs: string[];
	environment: string;
	/** Checkout the trees are copied out of. */
	sourceRoot: string;
	repoRoot: string;
}

export interface PreparePreviewDependenciesOptions {
	workspaceId: string;
	taskId: string;
	/** Task worktree on the host. */
	worktreePath: string;
	/** Workspace checkout, recorded on the published snapshot. */
	repoPath: string;
	/** Planned dependency contract of the effective profile. */
	dependencies: PlannedPreviewDependencies;
	/** Container root the task worktree is mounted at (`/srv/preview`). */
	containerRoot: string;
	/** Runner identity that consumes the tree (runner id + engine + declared toolchains + ABI). */
	runnerEnvironment: string;
	/** Combines `KANBAN_WORKTREE_DEPS_INSTALL=off` with the profile's own policy. */
	allowInstall: boolean;
	transferStrategy?: DependencyTransferStrategy;
	installTimeoutMs?: number;
	signal?: AbortSignal;
	now?: () => number;
	/** Test seams; production callers leave these alone. */
	detectUnits?: (reader: CheckoutReader) => Promise<DetectInstallUnitsResult>;
	runInstall?: (
		plan: DependencyInstallPlan,
		runOptions: { cwd: string; timeoutMs: number; env: Record<string, string>; signal?: AbortSignal },
	) => Promise<InstallRunResult>;
	resolveExecutable?: (name: string) => Promise<string | null>;
	env?: NodeJS.ProcessEnv;
}

interface UnitContext {
	root: string;
	packageManager: WorktreePackageManagerId;
	cacheKey: string;
	environment: string;
	/** Checkout-relative `node_modules` directories the container needs. */
	outputs: string[];
	/** Whether the unit actually has a lockfile: without one, frozen/ci installs cannot run. */
	hasLockfile: boolean;
	/**
	 * The other detected units' install paths. Discovery must exclude them: a repo with a root
	 * unit *and* a nested unit has both `node_modules` trees in the same worktree, and a root
	 * unit's install, its cleanup, and its outputs must never claim (or delete) the nested
	 * unit's tree.
	 */
	otherInstallPaths: string[];
}

interface TreeMeta {
	key: string;
	outputs: string[];
	createdAt: number;
	lastUsedAt: number;
}

/** One in-flight preparation per task and runner identity, so two starts share one job. */
const inFlight = new Map<string, Promise<PreviewDependencyPreparation>>();

function label(root: string): string {
	return root === "." ? "root" : root;
}

function sanitizeKeyPart(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/** Where a task's prepared dependency trees live (task-owned, never shared with another task). */
export function getPreviewDependencyTaskDir(workspaceId: string, taskId: string): string {
	return join(getPreviewStatePath(), DEPS_DIR_NAME, `${sanitizeKeyPart(workspaceId)}--${sanitizeKeyPart(taskId)}`);
}

export function getPreviewDependencyTreeDir(workspaceId: string, taskId: string, cacheKey: string): string {
	return join(getPreviewDependencyTaskDir(workspaceId, taskId), cacheKey);
}

/**
 * Remove one task's prepared dependency trees. The trees are the task's own copies of dependency
 * snapshots (the shared cache keeps its entries for every other task), so once the task is gone
 * they have no owner and would otherwise accumulate on the host.
 */
export async function removePreviewDependencyTaskTree(workspaceId: string, taskId: string): Promise<void> {
	await rm(getPreviewDependencyTaskDir(workspaceId, taskId), { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Remove every task's prepared dependency trees in a workspace, for the project-removal lane: the
 * project's tasks are gone, so their trees (`<workspace>--<task>`) have no owner. The shared
 * download cache and any staging directories are not task trees and are left alone.
 */
export async function removePreviewDependencyWorkspaceTrees(workspaceId: string): Promise<void> {
	const root = join(getPreviewStatePath(), DEPS_DIR_NAME);
	const prefix = `${sanitizeKeyPart(workspaceId)}--`;
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (!entry.isDirectory() || !entry.name.startsWith(prefix)) {
			continue;
		}
		await rm(join(root, entry.name), { recursive: true, force: true }).catch(() => undefined);
	}
}

/**
 * The shared package download cache.
 *
 * It is content-addressed by the package manager, and it is only a *trusted source* when its
 * contents came from one registry, so an operator may pin that registry with
 * `KANBAN_PREVIEW_REGISTRY`. A value that embeds credentials or is not https is refused: an
 * unauthenticated mirror would let anyone who can answer that hostname decide what every preview on
 * this host installs.
 */
export function getPreviewDownloadCacheDir(): string {
	return join(getPreviewStatePath(), DEPS_DIR_NAME, DOWNLOAD_CACHE_DIR_NAME);
}

/** A trusted registry, or null for "use whatever the package manager is configured with". */
export function resolvePreviewTrustedRegistry(env: NodeJS.ProcessEnv = process.env): {
	registry: string | null;
	reason: string | null;
} {
	const raw = env[PREVIEW_REGISTRY_ENV]?.trim() ?? "";
	if (raw.length === 0) {
		return { registry: null, reason: null };
	}
	let url: URL;
	try {
		url = new URL(raw.endsWith("/") ? raw : `${raw}/`);
	} catch {
		return { registry: null, reason: `${PREVIEW_REGISTRY_ENV} is not a URL, so it was ignored.` };
	}
	if (url.protocol !== "https:") {
		return { registry: null, reason: `${PREVIEW_REGISTRY_ENV} must be an https:// URL, so it was ignored.` };
	}
	if (url.username.length > 0 || url.password.length > 0) {
		return {
			registry: null,
			reason: `${PREVIEW_REGISTRY_ENV} must not embed credentials; a pinned registry is trusted by its name, not by a token.`,
		};
	}
	return { registry: url.toString(), reason: null };
}

/**
 * The environment an installer gets.
 *
 * Deliberately not the developer's: the download cache and (when pinned) the registry are Kanban's,
 * the user config is an isolated path rather than `~/.npmrc` — so a private-registry `_authToken` can
 * be neither used nor copied into a cache another task restores — and the lifecycle-script guards the
 * worktree layer uses (no corepack auto-pin, no husky hooks into the task's tree) apply here too.
 */
export function buildPreviewInstallEnv(
	env: NodeJS.ProcessEnv = process.env,
	cacheDir = getPreviewDownloadCacheDir(),
): Record<string, string> {
	const trusted = resolvePreviewTrustedRegistry(env);
	const installEnv: Record<string, string> = {
		npm_config_cache: join(cacheDir, "npm"),
		npm_config_userconfig: join(cacheDir, "empty.npmrc"),
		npm_config_audit: "false",
		npm_config_fund: "false",
		YARN_CACHE_FOLDER: join(cacheDir, "yarn"),
		PNPM_STORE_PATH: join(cacheDir, "pnpm"),
		COREPACK_ENABLE_AUTO_PIN: "0",
		COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
		HUSKY: "0",
		HUSKY_SKIP_INSTALL: "1",
	};
	if (trusted.registry !== null) {
		installEnv.npm_config_registry = trusted.registry;
	}
	return installEnv;
}

/**
 * The environment variables an install is allowed to inherit, exact names and `LC_` locale
 * prefixes. The install must not receive the developer's whole environment: a cloned repo's
 * `.npmrc` can name a registry and interpolate a token from the environment
 * (`//registry.example/:_authToken=${NODE_AUTH_TOKEN}`), and `KANBAN_PREVIEW_REGISTRY` pins only
 * the *default* registry, not scoped (`@scope:registry=`) ones — so passing `process.env`
 * through would hand the repo-chosen registry the developer's credentials, and every lifecycle
 * script would see them too. Only what an install genuinely needs to run and to reach a registry
 * (a PATH, a writable HOME, a temp dir, the locale, proxy/CA settings) is forwarded; cloud keys,
 * CI tokens, and auth variables stay out.
 */
const INSTALLER_ENV_EXACT = new Set([
	"PATH",
	"HOME",
	"TMPDIR",
	"TMP",
	"TEMP",
	"LANG",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"NODE_EXTRA_CA_CERTS",
	"NODE_USE_SYSTEM_CA",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
]);
const INSTALLER_ENV_PREFIXES = ["LC_"] as const;

/** The allow-listed subset of a base environment: see `INSTALLER_ENV_EXACT`. */
export function buildInstallerEnv(base: NodeJS.ProcessEnv): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(base)) {
		if (value === undefined) {
			continue;
		}
		if (INSTALLER_ENV_EXACT.has(key) || INSTALLER_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
			env[key] = value;
		}
	}
	return env;
}

/**
 * The cache identity of a preview tree.
 *
 * It starts from the signature the worktree dependency layer already uses (`linux-x64-node22`) and
 * adds who will *consume* the tree: the runner id, its engine, and the toolchain names the profile
 * declares the image provides. Two consequences are the point:
 *
 * * a runner whose image moved to another Node major gets a miss rather than a tree of native modules
 *   built for the old ABI — the acceptance case "changed lockfiles or runner ABI produce a safe miss";
 * * a preview never shares a tree with a terminal agent's worktree install unless the identity really
 *   matches, which is what the shared snapshot store is for.
 */
export function previewDependencyEnvironmentSignature(input: {
	runnerId: string;
	engine?: string | null;
	toolchains?: readonly string[];
	hostEnvironment?: string;
}): string {
	const host = input.hostEnvironment ?? computeEnvironmentSignature();
	const engine =
		input.engine !== null && input.engine !== undefined && input.engine.length > 0
			? `-${sanitizeKeyPart(input.engine)}`
			: "";
	const toolchains = [...(input.toolchains ?? [])]
		.filter((entry) => entry.length > 0)
		.sort()
		.join("+");
	const suffix = toolchains.length > 0 ? `+${sanitizeKeyPart(toolchains)}` : "";
	return `${sanitizeKeyPart(input.runnerId)}${engine}-${host}${suffix}`;
}

/** The container path one checkout-relative output lands on (`/srv/preview/web-ui/node_modules`). */
export function previewDependencyContainerTarget(containerRoot: string, output: string): string {
	const root = containerRoot.endsWith("/") ? containerRoot.slice(0, -1) : containerRoot;
	return `${root}/${output}`;
}

/**
 * Whether a failed restore means "the cached tree is simply not there any more".
 *
 * Only ENOENT/ENOTDIR count. The rule that absence must be *proven* applies here too: an EACCES or
 * EIO reading as a miss would send a launch to install over a cache entry that is present and merely
 * unreadable, and the operator would never hear about the unreadable cache.
 */
function isMissingSnapshotSource(error: unknown, message: string): boolean {
	if (error instanceof MissingDependencyTreeError) {
		return true;
	}
	const code =
		typeof error === "object" && error !== null && "code" in error
			? String((error as { code?: unknown }).code ?? "")
			: "";
	if (code === "ENOENT" || code === "ENOTDIR") {
		return true;
	}
	return /source is missing|no such file or directory/i.test(message);
}

async function pathExists(path: string): Promise<boolean> {
	return (await stat(path).catch(() => null)) !== null;
}

async function readTreeMeta(dir: string): Promise<TreeMeta | null> {
	const raw = await readFile(join(dir, META_FILENAME), "utf8").catch(() => null);
	if (raw === null) {
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as Partial<TreeMeta>;
		if (typeof parsed.key !== "string" || !Array.isArray(parsed.outputs)) {
			return null;
		}
		return {
			key: parsed.key,
			outputs: parsed.outputs.filter((output): output is string => typeof output === "string"),
			createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
			lastUsedAt: typeof parsed.lastUsedAt === "number" ? parsed.lastUsedAt : 0,
		};
	} catch {
		return null;
	}
}

async function writeTreeMeta(dir: string, meta: TreeMeta): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await writeFile(join(dir, META_FILENAME), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
}

/**
 * The outputs a prepared tree can still serve, or null when it cannot.
 *
 * The tree is usable only when its recorded cache key is the key being asked for *and* every
 * output it declares still exists. The **declared** outputs — not what the caller happens to
 * expect — are what a reuse check and its mounts must carry: a workspace snapshot holds member
 * packages' trees too, and once the worktree is fresh it shows none of them, so a check built from
 * the worktree's current outputs would report a cache hit that mounts only the root tree and
 * serves MODULE_NOT_FOUND to member packages. A tree with one output missing is treated as absent
 * rather than mounted: a `node_modules` that half-restored fails at import time, which is the
 * worst place to discover it, and the caller still has the install path to fall back to.
 */
async function usablePreparedTreeOutputs(dir: string, cacheKey: string): Promise<string[] | null> {
	const meta = await readTreeMeta(dir);
	if (meta === null || meta.key !== cacheKey || meta.outputs.length === 0) {
		return null;
	}
	for (const output of meta.outputs) {
		if (!(await pathExists(join(dir, TREE_DIR_NAME, output)))) {
			return null;
		}
	}
	return meta.outputs;
}

/**
 * Copy (or restore) a set of trees into task-owned storage.
 *
 * Trees land in a staging directory and only then move into place, so a reader either sees the whole
 * tree or ENOENT — never a half directory that the "output exists" gate would accept. Transfer goes
 * through `transferTree`, which recreates *relative* symlinks rather than dereferencing them: a
 * `node_modules` is a link farm, and a dereferenced `.bin` shim or workspace link either breaks with
 * MODULE_NOT_FOUND or freezes the agent's own edits out of its consumers.
 */
async function materializeTree(input: {
	from: string;
	to: string;
	outputs: readonly string[];
	strategy: DependencyTransferStrategy;
	cacheKey: string;
	now: number;
}): Promise<void> {
	if (input.outputs.length === 0) {
		throw new Error("The prepared tree declared no output directories.");
	}
	const staging = `${input.to}${STAGING_PREFIX}${Math.random().toString(36).slice(2, 8)}`;
	try {
		for (const output of input.outputs) {
			await transferTree({
				from: join(input.from, output),
				to: join(staging, TREE_DIR_NAME, output),
				strategy: input.strategy,
			});
		}
		await writeTreeMeta(staging, {
			key: input.cacheKey,
			outputs: [...input.outputs],
			createdAt: input.now,
			lastUsedAt: input.now,
		});
		await mkdir(input.to, { recursive: true }).catch(() => undefined);
		// A pre-existing tree can only be an unusable one (the usable case returned earlier), and a
		// rename onto a non-empty directory fails, so move it aside first.
		if (await pathExists(input.to)) {
			const stale = `${input.to}${STAGING_PREFIX}replaced-${Math.random().toString(36).slice(2, 8)}`;
			await rename(input.to, stale);
			await removeTree(stale).catch(() => undefined);
		}
		await rename(staging, input.to);
	} catch (error) {
		await removeTree(staging).catch(() => undefined);
		throw error;
	}
}

export async function preparePreviewDependencies(
	options: PreparePreviewDependenciesOptions,
): Promise<PreviewDependencyPreparation> {
	// Two launches of one task are serialized here: both would otherwise install into the same
	// task-owned tree, and the second would then "succeed" against a tree the first is still writing.
	// The key is the *identity* of the work (workspace, task, environment) rather than the profile, so
	// a profile edit mid-launch still gets a fresh preparation instead of a report from the old one.
	const key = `${options.workspaceId}::${options.taskId}::${options.runnerEnvironment}`;
	const pending = inFlight.get(key);
	if (pending !== undefined) {
		return await pending;
	}
	const job = runPreparation(options).finally(() => {
		if (inFlight.get(key) === job) {
			inFlight.delete(key);
		}
	});
	inFlight.set(key, job);
	return await job;
}

async function runPreparation(options: PreparePreviewDependenciesOptions): Promise<PreviewDependencyPreparation> {
	const now = options.now ?? Date.now;
	const startedAt = now();
	// Restores into a tree the container bind-mounts **writable**, so the default is `copy` (which
	// tries reflink first): a hardlinked restore would share inodes with the published snapshot,
	// and an in-place rewrite under `node_modules` — a postinstall-style script, a dev server that
	// patches a dependency — would edit the snapshot every other task with the same key restores.
	// The publish side already copies for exactly this reason ("this snapshot is what a container
	// writes to"); restore has to obey the same rule. `transferStrategy` remains an explicit opt-in
	// for callers that want the link farm back.
	const strategy = options.transferStrategy ?? "copy";
	const report = (
		root: string,
		source: PreviewDependencySource,
		extra: Partial<PreviewDependencyUnitReport> = {},
	): PreviewDependencyUnitReport => ({
		root,
		packageManager: extra.packageManager ?? null,
		source,
		reason: extra.reason ?? null,
		cacheKey: extra.cacheKey ?? null,
		outputs: extra.outputs ?? [],
		durationMs: now() - startedAt,
	});

	if (options.dependencies.prepare === "off") {
		return {
			ok: true,
			units: options.dependencies.roots.map((root) =>
				report(root, "off", {
					reason: "The profile switched dependency preparation off, so the worktree is used as it is.",
				}),
			),
			mounts: [],
			pendingPublishes: [],
			cacheHit: false,
			installed: false,
			durationMs: now() - startedAt,
			error: null,
		};
	}

	let detected: DetectInstallUnitsResult;
	try {
		detected = await (options.detectUnits ?? detectInstallUnits)(createFsCheckoutReader(options.worktreePath));
	} catch (error) {
		return {
			ok: false,
			units: [],
			mounts: [],
			pendingPublishes: [],
			cacheHit: false,
			installed: false,
			durationMs: now() - startedAt,
			error: error instanceof Error ? error.message : String(error),
		};
	}

	const units: PreviewDependencyUnitReport[] = [];
	const mounts: PreviewDependencyMount[] = [];
	const pendingPublishes: PreviewPendingPublish[] = [];
	let cacheHit = false;
	let installed = false;
	let failed: string | null = null;

	for (const root of options.dependencies.roots) {
		const unitStartedAt = now();
		const unit = detected.units.find((candidate) => candidate.installPath === root);
		if (unit === undefined) {
			units.push(
				report(root, "unprepared", {
					reason:
						root === "."
							? "The task worktree has no package manifest, so there are no dependencies to prepare."
							: `The task worktree has no install scope at "${root}".`,
				}),
			);
			continue;
		}
		const fingerprint = computeInstallFingerprint({
			installPath: unit.installPath,
			packageManager: unit.packageManager,
			inputs: unit.inputs,
			environment: options.runnerEnvironment,
		});
		const otherInstallPaths = detected.units
			.filter((candidate) => candidate.installPath !== unit.installPath)
			.map((candidate) => candidate.installPath);
		const discoveredOutputs = await discoverInstallUnitOutputs(
			createFsCheckoutReader(options.worktreePath),
			unit.installPath,
			otherInstallPaths,
		);
		// A `node_modules` mirrored into the worktree as a symlink into the main checkout
		// (syncIgnoredPathsIntoWorktree does this for ignored paths) is reported by the stat-based
		// discovery, but it is not a real tree: the container mounts the worktree read-only and the
		// link's host target does not exist inside it, so counting it as present would hand the dev
		// server a dangling MODULE_NOT_FOUND while the pane reported a warm launch. Only a real
		// directory inside the worktree counts as already-present; anything else falls through to the
		// snapshot or install path, which mounts a real tree over the link.
		const existingOutputs = await realInstallUnitOutputs(options.worktreePath, discoveredOutputs);
		const context: UnitContext = {
			root,
			packageManager: unit.packageManager,
			cacheKey: fingerprint.key,
			environment: options.runnerEnvironment,
			outputs: existingOutputs.length > 0 ? existingOutputs : [defaultOutputFor(root)],
			// Derived, never assumed: `npm ci`/`--frozen-lockfile`/`--immutable` fail on a repo with
			// a manifest but no lockfile, and the worktree layer installs there.
			hasLockfile: unit.lockfiles.length > 0,
			otherInstallPaths,
		};

		if (existingOutputs.length > 0) {
			// The worktree dependency layer (or the agent) already installed this tree, so the
			// read-only worktree already shows it. Mounting a copy over the top would *hide* what the
			// agent installed, which is the one thing this layer must never do.
			units.push(
				report(root, "already-present", {
					packageManager: unit.packageManager,
					cacheKey: fingerprint.key,
					outputs: existingOutputs,
					durationMs: now() - unitStartedAt,
				}),
			);
			cacheHit = true;
			continue;
		}

		const taskTreeDir = getPreviewDependencyTreeDir(options.workspaceId, options.taskId, fingerprint.key);
		const preparedOutputs = await usablePreparedTreeOutputs(taskTreeDir, fingerprint.key);
		if (preparedOutputs !== null) {
			mounts.push(...mountsFor(taskTreeDir, preparedOutputs, options.containerRoot));
			cacheHit = true;
			units.push(
				report(root, "cache", {
					packageManager: unit.packageManager,
					reason: "Restored the tree this task prepared earlier — no install and no download.",
					cacheKey: fingerprint.key,
					outputs: preparedOutputs,
					durationMs: now() - unitStartedAt,
				}),
			);
			void touchPreviewTree(taskTreeDir, now());
			continue;
		}

		// A published snapshot is the answer whenever its identity still matches. A restore that fails
		// because the tree *vanished* (another task pruned it between the listing and the copy) is a
		// miss, and the launch falls through to the install path — the honest cold start — rather than
		// a failure naming a cache path no operator can act on. Any other error stays fatal: a
		// half-restored tree is not a miss.
		const snapshot = await readDependencyEntry(fingerprint.key);
		if (snapshot !== null) {
			const outputs = snapshot.meta.outputs.length > 0 ? snapshot.meta.outputs : context.outputs;
			try {
				// The store nests an entry's outputs under a `tree/` directory (see `readDependencyEntry`);
				// restoring from `entryPath` itself would look for `entries/<key>/node_modules` and always
				// miss. `materializeTree` joins the outputs onto this root, matching the store's layout.
				await materializeTree({
					from: join(snapshot.entryPath, TREE_DIR_NAME),
					to: taskTreeDir,
					outputs,
					strategy,
					cacheKey: fingerprint.key,
					now: now(),
				});
				void touchDependencyEntry(snapshot, now());
				mounts.push(...mountsFor(taskTreeDir, outputs, options.containerRoot));
				cacheHit = true;
				units.push(
					report(root, "cache", {
						packageManager: unit.packageManager,
						reason: `Restored a cached tree (from ${snapshot.meta.source}) for the same lockfiles and runner.`,
						cacheKey: fingerprint.key,
						outputs,
						durationMs: now() - unitStartedAt,
					}),
				);
				continue;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				await removeTree(taskTreeDir).catch(() => undefined);
				if (!isMissingSnapshotSource(error, message)) {
					failed = `${label(root)}: could not restore the cached tree (${message}).`;
					units.push(
						report(root, "failed", {
							packageManager: unit.packageManager,
							reason: failed,
							cacheKey: fingerprint.key,
							durationMs: now() - unitStartedAt,
						}),
					);
					continue;
				}
			}
		}

		// Nothing matched, and this is the branch that has to explain itself: on a host with installs
		// turned off the honest answer is "I could not, and here is why", not a dev server that dies on
		// the first import.
		if (!options.allowInstall || options.dependencies.prepare === "cache_only") {
			units.push(
				report(root, "skipped", {
					packageManager: unit.packageManager,
					reason: cacheMissExplanation(options),
					cacheKey: fingerprint.key,
					durationMs: now() - unitStartedAt,
				}),
			);
			continue;
		}

		// The symlink unlinking (a `node_modules` mirrored into the worktree as a symlink into the
		// main checkout) happens inside installForPreview, after the package manager is known to
		// exist, so a skipped install leaves the link alone and a failed one restores it.
		const outcome = await installForPreview(options, context, discoveredOutputs, taskTreeDir, unitStartedAt, now);
		units.push(outcome.report);
		mounts.push(...outcome.mounts);
		installed = installed || outcome.report.source === "install";
		if (outcome.publish !== null) {
			pendingPublishes.push(outcome.publish);
		}
		if (outcome.report.source === "failed") {
			failed = `${label(root)}: ${outcome.report.reason ?? "install failed"}`;
		}
	}

	return {
		ok: failed === null,
		units,
		mounts,
		pendingPublishes,
		cacheHit,
		installed,
		durationMs: now() - startedAt,
		error: failed,
	};
}

function mountsFor(treeDir: string, outputs: readonly string[], containerRoot: string): PreviewDependencyMount[] {
	return outputs.map((output) => ({
		source: join(treeDir, TREE_DIR_NAME, output),
		target: previewDependencyContainerTarget(containerRoot, output),
		access: "write" as const,
	}));
}

/** Best-effort recency refresh for pruning; a failed touch must not fail a launch. */
async function touchPreviewTree(dir: string, now: number): Promise<void> {
	const meta = await readTreeMeta(dir);
	if (meta === null || meta.lastUsedAt === now) {
		return;
	}
	await writeTreeMeta(dir, { ...meta, lastUsedAt: now }).catch(() => undefined);
}

function defaultOutputFor(root: string): string {
	return root === "." ? "node_modules" : `${root}/node_modules`;
}

/**
 * The discovered install-unit outputs that are real directories inside the worktree.
 *
 * `discoverInstallUnitOutputs` probes with `stat`, which follows symlinks, so a `node_modules`
 * mirrored into the worktree as a symlink (the worktree layer links ignored paths into the main
 * checkout) is reported as present. Inside the preview container the worktree is mounted
 * read-only and an absolute link's host target does not exist, so such a link would dangle. `lstat`
 * does not follow the link, so a symlink reports `isDirectory() === false` and is dropped here —
 * leaving the snapshot or install path to mount a real tree over it.
 */
async function realInstallUnitOutputs(worktreePath: string, outputs: readonly string[]): Promise<string[]> {
	const real: string[] = [];
	for (const output of outputs) {
		const info = await lstat(join(worktreePath, output)).catch(() => null);
		if (info?.isDirectory()) {
			real.push(output);
		}
	}
	return real;
}

/** A symlink removed before an in-place install, remembered so a skipped/failed install can put it back. */
interface RemovedOutputSymlink {
	output: string;
	target: string;
}

/**
 * Unlink every discovered output that is a symlink, so an in-place install creates a real tree in
 * the worktree instead of writing through the link into the user's main checkout. Removing a
 * symlink removes the link itself, never its target. The removed links (and their targets) are
 * returned so an install that never produces a real tree can restore them.
 */
async function unlinkSymlinkedOutputs(
	worktreePath: string,
	outputs: readonly string[],
): Promise<RemovedOutputSymlink[]> {
	const removed: RemovedOutputSymlink[] = [];
	for (const output of outputs) {
		const path = join(worktreePath, output);
		const info = await lstat(path).catch(() => null);
		if (info?.isSymbolicLink()) {
			const target = await readlink(path).catch(() => null);
			await rm(path, { force: true }).catch(() => undefined);
			if (target !== null) {
				removed.push({ output, target });
			}
		}
	}
	return removed;
}

/**
 * Put back the symlinks an install removed but never replaced with a real tree. The worktree's
 * `node_modules` may be a symlink into the main checkout that the task's agent (typecheck, tests)
 * relies on; an install that is skipped, cancelled or failed must not leave the worktree without it.
 */
async function restoreSymlinkedOutputs(
	worktreePath: string,
	removed: ReadonlyArray<RemovedOutputSymlink>,
): Promise<void> {
	for (const { output, target } of removed) {
		await symlink(target, join(worktreePath, output)).catch(() => undefined);
	}
}

/** The explanation the plan asks for: a miss plus the reason nothing was installed. */
function cacheMissExplanation(options: PreparePreviewDependenciesOptions): string {
	const reason =
		options.dependencies.prepare === "cache_only"
			? "the profile set `dependencies.prepare=cache_only`, so no install was attempted"
			: "installs are off (`KANBAN_WORKTREE_DEPS_INSTALL=off`), so no install was attempted";
	return [
		`no cache entry matched these lockfiles and this runner, so the tree would have to be installed`,
		`but ${reason}`,
		"let the task's agent install it, or warm the cache from a launch with installs allowed",
	].join("; ");
}

interface InstallOutcome {
	report: PreviewDependencyUnitReport;
	mounts: PreviewDependencyMount[];
	publish: PreviewPendingPublish | null;
}

async function installForPreview(
	options: PreparePreviewDependenciesOptions,
	context: UnitContext,
	discoveredOutputs: readonly string[],
	taskTreeDir: string,
	startedAt: number,
	now: () => number,
): Promise<InstallOutcome> {
	const started = () => now() - startedAt;
	const none = { mounts: [] as PreviewDependencyMount[], publish: null as PreviewPendingPublish | null };
	const failedWith = (reason: string | null): InstallOutcome => ({
		report: {
			root: context.root,
			packageManager: context.packageManager,
			source: "failed",
			reason,
			cacheKey: context.cacheKey,
			outputs: [],
			durationMs: started(),
		},
		...none,
	});
	const skippedWith = (reason: string): InstallOutcome => ({
		report: {
			root: context.root,
			packageManager: context.packageManager,
			source: "skipped",
			reason,
			cacheKey: context.cacheKey,
			outputs: [],
			durationMs: started(),
		},
		...none,
	});
	// The install runs in place in the worktree, and `npm ci` removes `node_modules` first: a
	// cancel, timeout or failure can leave a half-written tree there, and the next launch's
	// discovery would accept it as already-present — nothing installed, mounted or published, and
	// the dev server dies on missing modules with no self-healing. Nothing output-shaped existed
	// before this attempt (that is the path's entry condition: discovery found no outputs), so
	// every non-success path removes whatever it left behind. A *successful* install whose staging
	// then fails keeps the worktree's tree on purpose: it is complete, and the next launch adopts
	// it as already-present instead of reinstalling.
	const removePartialInstall = async (): Promise<void> => {
		const leftover = await discoverInstallUnitOutputs(
			createFsCheckoutReader(options.worktreePath),
			context.root,
			// Exclusions matter: a failed *root* install must never delete a nested unit's
			// `node_modules` (the same rule the pre-install discovery follows).
			context.otherInstallPaths,
		).catch(() => [] as string[]);
		const candidates = new Set(leftover);
		candidates.add(defaultOutputFor(context.root));
		for (const output of candidates) {
			await rm(join(options.worktreePath, output), { recursive: true, force: true }).catch(() => undefined);
		}
	};

	const base = buildInstallPlan({ packageManager: context.packageManager, hasLockfile: context.hasLockfile });
	const resolveExecutable = options.resolveExecutable ?? ((name: string) => findExecutableOnPath(name, options.env));
	if ((await resolveExecutable(base.command)) === null) {
		return skippedWith(`${base.command} is not on this host's PATH, so dependencies could not be prepared.`);
	}
	// The install is about to run in place, so a `node_modules` mirrored as a symlink into the main
	// checkout is unlinked first: pnpm, yarn, bun and `npm install --no-package-lock` follow the link
	// and would rewrite the user's main checkout (only `npm ci` removes it first). The link is
	// removed *here*, after the package manager is known to exist, so a skipped install leaves it
	// alone; if the install then fails or is cancelled, the link is put back so the task's agent
	// (typecheck, tests) still has its dependencies.
	const removedLinks = await unlinkSymlinkedOutputs(options.worktreePath, discoveredOutputs);
	const restoreLinks = async (): Promise<void> => {
		await restoreSymlinkedOutputs(options.worktreePath, removedLinks);
	};
	// The install runs against the real manifest in the worktree, because that is the only place the
	// package manager may resolve it from; the task-owned copy is a transfer of the result, and the
	// snapshot is a copy of that (never an inode share of the agent's tree).
	const installPlan: DependencyInstallPlan = {
		...base,
		env: { ...base.env, ...buildPreviewInstallEnv(options.env) },
	};
	const runInstall =
		options.runInstall ??
		((next: DependencyInstallPlan, runOptions: { cwd: string; timeoutMs: number; signal?: AbortSignal }) =>
			runInstallPlan(next, {
				cwd: runOptions.cwd,
				timeoutMs: runOptions.timeoutMs,
				// The launch's own abort: a cold install has a 15-minute budget, and Stop, a
				// worktree delete, project removal and shutdown all wait behind this preparation
				// on the task's lifecycle chain.
				signal: runOptions.signal,
				killEscalationMs: KILL_ESCALATION_MS,
				// Never the caller's whole environment: only the install allow-list, so a repo-chosen
				// registry cannot receive the developer's credentials (see `buildInstallerEnv`).
				env: buildInstallerEnv(options.env ?? process.env),
			}));
	let install: InstallRunResult;
	try {
		install = await runInstall(installPlan, {
			cwd: join(options.worktreePath, context.root === "." ? "" : context.root),
			timeoutMs: options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
			env: installPlan.env,
			signal: options.signal,
		});
	} catch (error) {
		await removePartialInstall();
		await restoreLinks();
		return failedWith(`Install failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (options.signal?.aborted === true) {
		// A cancelled launch must not publish a tree, and must not report a failure it did not cause.
		await removePartialInstall();
		await restoreLinks();
		return skippedWith("The launch was cancelled while dependencies were being installed.");
	}
	if (!install.ok) {
		const detail =
			install.output.trim().length > 0
				? install.output.trim().split("\n").slice(-3).join(" ")
				: (install.error ?? "unknown error");
		await removePartialInstall();
		await restoreLinks();
		return failedWith(`Install failed: ${detail}`);
	}
	const installedOutputs = await discoverInstallUnitOutputs(
		createFsCheckoutReader(options.worktreePath),
		context.root,
		// This unit's outputs are what this install produced for *this* unit: a nested unit's
		// tree belongs to that unit's own launch path, not to this root's report or mounts.
		context.otherInstallPaths,
	);
	if (installedOutputs.length === 0) {
		await removePartialInstall();
		await restoreLinks();
		return failedWith("Install produced no node_modules directory.");
	}
	try {
		await materializeTree({
			from: options.worktreePath,
			to: taskTreeDir,
			outputs: installedOutputs,
			strategy: "copy",
			cacheKey: context.cacheKey,
			now: now(),
		});
	} catch (error) {
		await removeTree(taskTreeDir).catch(() => undefined);
		return failedWith(
			`could not stage the installed tree (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	return {
		report: {
			root: context.root,
			packageManager: context.packageManager,
			source: "install",
			// Held back on purpose: the caller publishes only after the environment is ready.
			reason: "Installed for this launch; the snapshot is published once the environment is ready.",
			cacheKey: context.cacheKey,
			outputs: installedOutputs,
			durationMs: started(),
		},
		mounts: mountsFor(taskTreeDir, installedOutputs, options.containerRoot),
		publish: {
			cacheKey: context.cacheKey,
			installPath: context.root,
			packageManager: context.packageManager,
			outputs: installedOutputs,
			environment: context.environment,
			sourceRoot: options.worktreePath,
			repoRoot: options.repoPath,
		},
	};
}

/**
 * Publish the snapshots a successful launch produced.
 *
 * `publishDependencyEntry` is the atomic, per-key-locked publisher the worktree layer already uses,
 * so a concurrent fill loses to the winner instead of copying over it, and an interrupted publish only
 * removes its own staging directory. Called *after* readiness: a launch that died in a migration must
 * not leave its half-built tree as the entry every later task restores.
 */
export async function publishPreviewDependencySnapshots(
	pending: readonly PreviewPendingPublish[],
	options: { now?: () => number } = {},
): Promise<number> {
	let published = 0;
	for (const entry of pending) {
		const result = await publishDependencyEntry({
			key: entry.cacheKey,
			installPath: entry.installPath,
			packageManager: entry.packageManager,
			environment: entry.environment,
			inputs: [],
			outputs: entry.outputs,
			source: "install",
			repoRoot: entry.repoRoot,
			sourceRoot: entry.sourceRoot,
			// Never share inodes with the agent's tree: this snapshot is what a container writes to.
			strategy: "copy",
			now: options.now?.() ?? Date.now(),
		}).catch(() => null);
		if (result?.ok) {
			published += 1;
		}
	}
	return published;
}

/**
 * Bound what one task may hold. The shared snapshot cache has its own caps; this is the per-task one,
 * and it exists because a preview tree is a full `node_modules` copy that nothing re-reads once the
 * lockfiles have moved on.
 *
 * Trees the current launch resolved (`exemptTreeNames`) are never eviction candidates: the cap
 * exists to bound **stale** accumulation, and evicting a tree a running (or just-ready) container
 * has bind-mounted would pull `node_modules` out from under the task. The cap therefore applies to
 * the non-exempt trees, and the floor is the exempt count so a launch with more roots than the cap
 * keeps all of them.
 *
 * Eviction is least-recently-used first: a tree's own meta records `lastUsedAt`, refreshed on
 * every reuse, and the directory mtime only reflects creation. A long-lived tree that is still
 * being used must not be evicted for being old.
 *
 * Trees are moved aside before being deleted, never unlinked in place: another launch of this task
 * may be resolving through one right now, and a rename leaves it with either the whole tree or ENOENT.
 */
export async function prunePreviewDependencyTrees(
	workspaceId: string,
	taskId: string,
	exemptTreeNames: ReadonlySet<string> = new Set(),
): Promise<number> {
	const dir = getPreviewDependencyTaskDir(workspaceId, taskId);
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const allTrees = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(STAGING_PREFIX));
	const exempt = allTrees.filter((entry) => exemptTreeNames.has(entry.name));
	const evictable = allTrees.filter((entry) => !exemptTreeNames.has(entry.name));
	const target = Math.max(PREVIEW_DEPS_MAX_TREES_PER_TASK, exempt.length);
	const removeCount = Math.min(Math.max(0, allTrees.length - target), evictable.length);
	if (removeCount === 0) {
		return 0;
	}
	const withTimes: Array<{ name: string; lastUsedAt: number }> = [];
	for (const entry of evictable) {
		const meta = await readTreeMeta(join(dir, entry.name));
		let lastUsedAt = meta !== null && meta.lastUsedAt > 0 ? meta.lastUsedAt : 0;
		if (lastUsedAt === 0) {
			const info = await stat(join(dir, entry.name)).catch(() => null);
			lastUsedAt = info?.mtimeMs ?? 0;
		}
		withTimes.push({ name: entry.name, lastUsedAt });
	}
	const ordered = withTimes.sort((left, right) => left.lastUsedAt - right.lastUsedAt);
	let removed = 0;
	for (const entry of ordered.slice(0, removeCount)) {
		const path = join(dir, entry.name);
		const trash = join(dir, `${STAGING_PREFIX}${entry.name}-${Math.random().toString(36).slice(2, 8)}`);
		try {
			await rename(path, trash);
		} catch {
			continue;
		}
		await rm(trash, { recursive: true, force: true }).catch(() => undefined);
		removed += 1;
	}
	return removed;
}
