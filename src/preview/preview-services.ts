// ER-05: the service and prep contract, as pure planning.
//
// A profile may declare disposable sidecar services (a database, a queue) that live on the
// generation's own `--internal` network for exactly one launch. This module owns *what the plan
// says*: the container and volume names, the ephemeral credentials, the environment the service and
// the app are each handed, the order things come up in, and the data-retention rules. The runner
// only executes a plan, which is why every rule here is testable without a container engine — and
// why the acceptance question "can a profile point a service at a live production database?" is
// answered by a shape that has no place to put one.
//
// Three invariants hold it together:
//
// * a service is addressed by its **service name inside the generation network** and nothing else,
//   so the same plan replayed for two tasks yields a different network, volume, and password, and
//   neither can see the other;
// * stored profiles are deep-partial (a stored value must stay readable to be refused with a
//   reason), so the *planner* — not the schema — is where a shape becomes total, and it is only
//   reached after `inspectPreviewProfile` said the profile is valid;
// * generated credentials exist only between provisioning and release: never in a profile, an
//   ownership record, a status response, or a log line.
import { randomBytes } from "node:crypto";

import {
	PREVIEW_DEFAULT_DATA_RETENTION_MB,
	PREVIEW_DEFAULT_SERVICE_READINESS_TIMEOUT_MS,
	PREVIEW_DEFAULT_SETUP_STEP_TIMEOUT_MS,
	PREVIEW_MAX_DATA_RETENTION_MB,
	PREVIEW_MAX_SERVICE_ID_LENGTH,
	PREVIEW_MIN_DATA_RETENTION_MB,
	type RuntimePreviewEnvEntry,
	type RuntimePreviewProfile,
	type RuntimePreviewService,
	type RuntimePreviewSetupStep,
} from "../core/api-contract";

/** Name prefix for the sidecar containers this feature creates. */
export const PREVIEW_SERVICE_CONTAINER_PREFIX = "kanban-preview-svc-";
/** Name prefix for the one-shot setup containers this feature creates. */
export const PREVIEW_SETUP_CONTAINER_PREFIX = "kanban-preview-init-";
/** Name prefix for the volumes this feature creates. */
export const PREVIEW_VOLUME_PREFIX = "kanban-preview-vol-";
/** Env var most apps read for their primary database, whatever the service id is. */
export const PREVIEW_DATABASE_URL_ENV = "DATABASE_URL";

const SERVICE_ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const CREDENTIAL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/;
/** Absolute POSIX path inside a service image, for a volume mount.
 *
 * Written so every iteration boundary is forced (a run must end at `/` or at the string end): the
 * obvious `(?:[A-Za-z0-9._-]+\/?)*` shape has nested quantifiers, and profile-supplied values are
 * attacker-influenceable input — one long non-matching `mountPath` would freeze validation with
 * exponential backtracking.
 */
const CONTAINER_PATH_PATTERN = /^\/(?:[A-Za-z0-9._-]+(?:\/|$))*$/;

/**
 * Environment names this feature owns as soon as a profile declares services.
 *
 * They come in two groups, and both are refused in a profile's `env`: network locations
 * (`*_HOST`, `*_URL`, `PGHOST`, …), because connectivity inside a generation is the runner's to
 * decide, and image-initialization names (`POSTGRES_*`, `MYSQL_*`, …), because the generated
 * credentials live there. This is the rule that keeps a copied-from-production `DATABASE_URL` out
 * of a preview: a profile has nowhere to write an endpoint, and the launch environment is assembled
 * with the generated values applied **last**, so nothing in a profile can shadow them either.
 */
const RESERVED_SERVICE_ENV_PATTERNS: readonly RegExp[] = [
	/^POSTGRES_/i,
	/^PG[A-Z]/i,
	/^MYSQL_/i,
	/^MARIADB_/i,
	/^REDIS_/i,
	/^MONGO/i,
	/^ELASTICSEARCH_/i,
	/^OPENSEARCH_/i,
];
const ENDPOINT_ENV_NAME_PATTERN = /^(DATABASE_URL|.*_DSN)$/;

/** A service id doubles as a hostname and an env prefix, so it is validated on both counts. */
export function isSafePreviewServiceId(value: string): boolean {
	return SERVICE_ID_PATTERN.test(value) && value.length <= PREVIEW_MAX_SERVICE_ID_LENGTH;
}

/**
 * Whether a name belongs to the plan rather than to the app: a well-known database family
 * (`POSTGRES_*`, `PG*`, `MYSQL_*`, …) or the client URL a generated credential produces.
 *
 * Deliberately **not** "every name ending in `_URL`": an app's own backend URL (`API_URL`,
 * `NEXT_PUBLIC_API_URL`) is exactly the kind of dev-only override ER-04 exists to allow, and a rule
 * that reserved every endpoint-shaped name would make a service-backed profile unable to point at
 * the thing it is being developed against. What a profile may not do is name where the *declared
 * services* live — which is what `buildPreviewServiceEnvGuard` decides from the plan.
 */
export function isReservedPreviewServiceEnvName(name: string): boolean {
	return RESERVED_SERVICE_ENV_PATTERNS.some((pattern) => pattern.test(name)) || ENDPOINT_ENV_NAME_PATTERN.test(name);
}

/**
 * The env prefix one service owns: the declared one, or the id uppercased (a slug's dashes become
 * underscores so `read-replica` prefixes `READ_REPLICA_*`). It is both the hostname inside the
 * generation network and the namespace of the generated trio.
 */
export function previewServiceEnvPrefix(
	service: Pick<RuntimePreviewService, "id" | "credentials"> & { id?: string },
): string {
	const declared = service.credentials?.prefix?.trim() ?? "";
	if (declared.length > 0) {
		return declared;
	}
	return (service.id ?? "").replaceAll("-", "_").toUpperCase();
}

/**
 * The guard a profile's environment is checked against once it declares services.
 *
 * Three refusals, each of which would otherwise point the app somewhere the plan did not choose:
 * the well-known client variables of the images in use (`PGHOST`, `POSTGRES_PASSWORD`, …), the
 * generated trio under any declared service's prefix (`BILLING_HOST`, `BILLING_PASSWORD`, …), and
 * `DATABASE_URL` — the one name every database client agrees on, and the classic way a preview ends
 * up writing to production. A profile that needs its *own* backend URL (`API_URL`) still has it:
 * reserving every endpoint-shaped name would break the dev-only overrides ER-04 exists for.
 */
export function buildPreviewServiceEnvGuard(
	services: readonly (Pick<RuntimePreviewService, "id" | "port" | "credentials"> & { id?: string })[],
): (name: string) => boolean {
	const owned = new Set<string>();
	for (const service of services) {
		const prefix = previewServiceEnvPrefix(service);
		if (prefix.length === 0) {
			continue;
		}
		if (service.credentials !== null && service.credentials !== undefined) {
			for (const suffix of ["URL", "URI", "HOST", "PORT", "USER", "PASSWORD", "DATABASE"] as const) {
				owned.add(`${prefix}_${suffix}`);
			}
		}
		if (service.port !== null && service.port !== undefined) {
			// A listening service owns its coordinates even without credentials: that pair is
			// exactly where an endpoint could otherwise be smuggled in.
			for (const suffix of ["HOST", "PORT", "URL", "URI"] as const) {
				owned.add(`${prefix}_${suffix}`);
			}
		}
	}
	return (name: string) => owned.has(name.toUpperCase()) || isReservedPreviewServiceEnvName(name);
}

export function isSafePreviewCredentialName(value: string): boolean {
	return CREDENTIAL_NAME_PATTERN.test(value) && value.length <= 63;
}

export function isSafePreviewEnvPrefix(value: string): boolean {
	return ENV_PREFIX_PATTERN.test(value) && value.length <= 32;
}

export function isSafePreviewUrlScheme(value: string): boolean {
	return URL_SCHEME_PATTERN.test(value) && value.length <= 16;
}

export function isSafePreviewContainerPath(value: string): boolean {
	if (!CONTAINER_PATH_PATTERN.test(value)) {
		return false;
	}
	return !value.split("/").some((segment) => segment === "..");
}

// --- planning: deep-partial storage in, total shapes out ---------------------

export interface PlannedPreviewServiceData {
	mountPath: string;
	mode: "ephemeral" | "retained";
	retentionMb: number | null;
}

export interface PlannedPreviewServiceCredentials {
	username: string;
	database: string;
	prefix: string;
	urlScheme: string | null;
}

export interface PlannedPreviewServiceReadiness {
	command: string;
	args: string[];
	timeoutMs: number;
}

export interface PlannedPreviewService {
	id: string;
	image: string;
	command: string;
	args: string[];
	port: number | null;
	readiness: PlannedPreviewServiceReadiness;
	env: RuntimePreviewEnvEntry[];
	data: PlannedPreviewServiceData | null;
	credentials: PlannedPreviewServiceCredentials | null;
}

export interface PlannedPreviewSetupStep {
	command: string;
	args: string[];
	timeoutMs: number;
	runsOn: "app" | "service";
	serviceId: string | null;
}

export interface PlannedPreviewDependencies {
	roots: string[];
	toolchains: string[];
	prepare: "auto" | "cache_only" | "off";
}

export const PREVIEW_DEFAULT_DEPENDENCY_ROOT = ".";

/** The default install scope: a project that never declared roots still has its root. */
export function getDefaultPreviewDependencyPolicy(): PlannedPreviewDependencies {
	return { roots: [PREVIEW_DEFAULT_DEPENDENCY_ROOT], toolchains: [], prepare: "auto" };
}

export function planPreviewDependencies(
	profile: Pick<RuntimePreviewProfile, "dependencies">,
): PlannedPreviewDependencies {
	const declared = profile.dependencies ?? {};
	const roots =
		declared.roots !== undefined && declared.roots.length > 0
			? [...declared.roots]
			: getDefaultPreviewDependencyPolicy().roots;
	return {
		roots,
		toolchains: [...(declared.toolchains ?? [])],
		prepare: declared.prepare ?? "auto",
	};
}

function planServiceData(service: RuntimePreviewService): PlannedPreviewServiceData | null {
	if (!service.data) {
		return null;
	}
	const mode = service.data.mode ?? "ephemeral";
	return {
		mountPath: service.data.mountPath ?? "",
		mode,
		// An unbounded retained volume is not a thing this feature offers: the documented default
		// is the fallback budget for a profile that says "retain" without a number. The budget is
		// advisory — the local volume drivers have no per-volume size limit, so it is not enforced.
		retentionMb: mode === "retained" ? (service.data.retentionMb ?? PREVIEW_DEFAULT_DATA_RETENTION_MB) : null,
	};
}

function planCredentials(service: RuntimePreviewService): PlannedPreviewServiceCredentials | null {
	if (!service.credentials) {
		return null;
	}
	const declaredPrefix = service.credentials.prefix?.trim() ?? "";
	const fallbackPrefix = (service.id ?? "").replace(/-/g, "_").toUpperCase();
	return {
		username: service.credentials.username ?? "",
		database: service.credentials.database ?? "",
		prefix: isSafePreviewEnvPrefix(declaredPrefix) ? declaredPrefix : fallbackPrefix,
		urlScheme: service.credentials.urlScheme?.trim() ? service.credentials.urlScheme.trim() : null,
	};
}

/** The in-network hostname: the service id itself, never a host address. */
export function previewServiceHost(serviceId: string): string {
	return serviceId;
}

/**
 * Turn the stored (partial) services of a profile into the ordered plan the runner executes.
 * Ordering is the profile's order: each service is created, started, and waited for before the next
 * one begins, so a profile that needs a migration tool to reach a database says so by ordering.
 */
export function planPreviewServices(profile: Pick<RuntimePreviewProfile, "services">): PlannedPreviewService[] {
	return (profile.services ?? []).map((service) => {
		const declaredCommand = service.readiness?.command ?? "";
		const fallback = defaultServiceReadiness(service.image ?? "");
		return {
			id: service.id ?? "",
			image: service.image ?? "",
			command: service.command ?? "",
			args: [...(service.args ?? [])],
			port: service.port ?? null,
			readiness: {
				// A service whose image the feature knows how to probe is probed with that image's own
				// client, because the profile author should not have to know whether `pg_isready`
				// survives in a given tag. An unknown image with no declared probe gets none, which the
				// launch reports as "no readiness check" rather than pretending to wait for something.
				command: declaredCommand.length > 0 ? declaredCommand : service.port === null ? "" : fallback.command,
				args: declaredCommand.length > 0 ? [...(service.readiness?.args ?? [])] : fallback.args,
				timeoutMs: service.readiness?.timeoutMs ?? PREVIEW_DEFAULT_SERVICE_READINESS_TIMEOUT_MS,
			},
			env: [...(service.env ?? [])],
			data: planServiceData(service),
			credentials: planCredentials(service),
		};
	});
}

/**
 * The client command that answers "is this image serving yet", for the images this feature documents.
 *
 * Readiness is an **exec inside the service container**: the app image cannot be expected to speak the
 * service's protocol, and probing the application instead of the dependency it waits for is how a
 * launch reports a ready environment that then fails on its first query.
 */
export function defaultServiceReadiness(image: string): { command: string; args: string[] } {
	const name = image.toLowerCase();
	if (name.includes("postgres")) {
		return { command: "pg_isready", args: ["-q", "-U", "postgres"] };
	}
	if (name.includes("redis")) {
		return { command: "redis-cli", args: ["ping"] };
	}
	if (name.includes("mysql") || name.includes("mariadb")) {
		return { command: "mysqladmin", args: ["ping", "--silent"] };
	}
	if (name.includes("mongo")) {
		return { command: "mongosh", args: ["--quiet", "--eval", "db.runCommand({ ping: 1 })"] };
	}
	return { command: "", args: [] };
}

export function planPreviewSetup(profile: Pick<RuntimePreviewProfile, "setup">): {
	migrate: PlannedPreviewSetupStep | null;
	seed: PlannedPreviewSetupStep | null;
} {
	const plan = (step: RuntimePreviewSetupStep | null | undefined): PlannedPreviewSetupStep | null =>
		step === null || step === undefined
			? null
			: {
					command: step.command ?? "",
					args: [...(step.args ?? [])],
					timeoutMs: step.timeoutMs ?? PREVIEW_DEFAULT_SETUP_STEP_TIMEOUT_MS,
					runsOn: step.runsOn ?? "app",
					serviceId: step.serviceId ?? null,
				};
	return { migrate: plan(profile.setup?.migrate), seed: plan(profile.setup?.seed) };
}

/** Ordered setup contract: only the steps the profile declares, migrate strictly before seed. */
export function planPreviewSetupSteps(profile: Pick<RuntimePreviewProfile, "setup">): Array<{
	id: "migrate" | "seed";
	step: PlannedPreviewSetupStep;
}> {
	const { migrate, seed } = planPreviewSetup(profile);
	const steps: Array<{ id: "migrate" | "seed"; step: PlannedPreviewSetupStep }> = [];
	if (migrate) {
		steps.push({ id: "migrate", step: migrate });
	}
	if (seed) {
		steps.push({ id: "seed", step: seed });
	}
	return steps;
}

export function retainedPreviewServiceCount(services: readonly PlannedPreviewService[]): number {
	return services.filter((service) => service.data?.mode === "retained").length;
}

/** The declared (advisory) MB budget summed across every retained volume this profile declares. */
export function previewRetainedQuotaMb(services: readonly PlannedPreviewService[]): number | null {
	const quotas = services
		.map((service) => service.data)
		.filter((data): data is PlannedPreviewServiceData => data !== null && data.mode === "retained")
		.map((data) => data.retentionMb ?? PREVIEW_DEFAULT_DATA_RETENTION_MB);
	if (quotas.length === 0) {
		return null;
	}
	return Math.min(
		Math.max(
			quotas.reduce((sum, value) => sum + value, 0),
			PREVIEW_MIN_DATA_RETENTION_MB,
		),
		PREVIEW_MAX_DATA_RETENTION_MB,
	);
}

// --- credentials -------------------------------------------------------------

/**
 * Generate one ephemeral password. Alphanumeric only: these values land in an env file, a database
 * URL, and possibly an image's own init script, and each of those has quoting rules that a `$` or a
 * quote would have to survive.
 */
export function buildPreviewServicePassword(): string {
	const raw = randomBytes(24).toString("base64url");
	return `k${raw.replaceAll(/[^A-Za-z0-9]/g, "").slice(0, 24)}`;
}

export interface PreviewServiceCredentialBinding {
	username: string;
	database: string;
	password: string;
	/** Env the *service container* needs to initialize itself with these values. */
	serviceEnv: Record<string, string>;
	/** Env the *app* needs to connect. */
	appEnv: Record<string, string>;
	/** Non-null when this service is the one that owns `DATABASE_URL`. */
	databaseUrl: string | null;
}

/**
 * The image's own initialization names, derived from the **image** and not from the prefix.
 *
 * The prefix is the service id, so `id: "db"` owns `DB_*` while the official postgres image reads
 * `POSTGRES_*` — and the env guard refuses those names in a profile's `env`, so the runner is the
 * only place they can come from. Without them a postgres sidecar named anything but `postgres`
 * exits with "superuser password is not specified", and a mysql one with no root password at all.
 * Same lowercased image-name matching as `defaultServiceReadiness`: the family the image claims is
 * the family the init variables belong to.
 *
 * Mongo is deliberately absent: its init variables create a root user in the `admin` database,
 * while the generated connection URL points at the declared database — wiring that correctly needs
 * an auth-source decision of its own, not a half-fix that fails authentication at first query.
 */
function previewServiceImageInitEnv(
	image: string,
	username: string,
	password: string,
	database: string,
): Record<string, string> {
	const name = image.toLowerCase();
	if (name.includes("postgres")) {
		return {
			POSTGRES_USER: username,
			POSTGRES_PASSWORD: password,
			POSTGRES_DB: database,
		};
	}
	if (name.includes("mysql") || name.includes("mariadb")) {
		return {
			MYSQL_ROOT_PASSWORD: password,
			MYSQL_DATABASE: database,
			MYSQL_USER: username,
			MYSQL_PASSWORD: password,
		};
	}
	return {};
}

/**
 * Bind one service's generated credentials to the env names both sides read.
 *
 * The app gets `<PREFIX>_HOST`, `_PORT`, `_USER`, `_PASSWORD`, `_DATABASE`, plus `<PREFIX>_URL` when
 * the profile named a scheme. The service container gets the same trio, plus the image's own init
 * names (`POSTGRES_*`, `MYSQL_*`, …) for the families `previewServiceImageInitEnv` recognizes,
 * because the official images cannot initialize without them and every other image takes its own
 * configuration through the profile's declared `env`.
 */
export function buildPreviewServiceCredentials(
	service: PlannedPreviewService,
	password: string,
	isPrimary: boolean,
): PreviewServiceCredentialBinding | null {
	if (!service.credentials) {
		return null;
	}
	const prefix = service.credentials.prefix;
	const { username, database } = service.credentials;
	const host = previewServiceHost(service.id);
	const port = service.port ?? 0;
	const serviceEnv: Record<string, string> = {
		[`${prefix}_USER`]: username,
		[`${prefix}_PASSWORD`]: password,
		[`${prefix}_DATABASE`]: database,
		...previewServiceImageInitEnv(service.image, username, password, database),
	};
	const appEnv: Record<string, string> = {
		[`${prefix}_HOST`]: host,
		[`${prefix}_PORT`]: String(port),
		[`${prefix}_USER`]: username,
		[`${prefix}_PASSWORD`]: password,
		[`${prefix}_DATABASE`]: database,
	};
	const scheme = service.credentials.urlScheme ?? "";
	const url =
		isSafePreviewUrlScheme(scheme) && service.port !== null
			? `${scheme}://${encodeURIComponent(username)}:${password}@${host}:${service.port}/${database}`
			: null;
	if (url !== null) {
		appEnv[`${prefix}_URL`] = url;
		if (isPrimary) {
			appEnv[PREVIEW_DATABASE_URL_ENV] = url;
		}
	}
	return { username, database, password, serviceEnv, appEnv, databaseUrl: isPrimary ? url : null };
}

/** Every value the plan generates that must never reach a log line. */
export function previewGeneratedSecretValues(bindings: readonly PreviewServiceCredentialBinding[]): string[] {
	return bindings.map((binding) => binding.password).filter((value) => typeof value === "string" && value.length > 0);
}

// --- naming ------------------------------------------------------------------

function sanitizeNamePart(value: string): string {
	const cleaned = value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned.length > 0 ? cleaned : "x";
}

function clampName(name: string, maxLength: number): string {
	return name.length > maxLength ? name.slice(0, maxLength) : name;
}

export interface PreviewServiceNaming {
	containerName: string;
	volumeName: string;
	host: string;
}

/**
 * Names for one service of one generation.
 *
 * Ephemeral volumes are generation-scoped, so a restart can never inherit half an initialize script.
 * Retained volumes are **task**-scoped (the generation id is excluded): that is what lets them
 * survive Stop, and it is also why two tasks on the same profile never share data — the name carries
 * the workspace and the task, and the engine will not hand one volume to two networks.
 */
export function buildPreviewServiceNaming(input: {
	workspaceId: string;
	taskId: string;
	generationId: string;
	serviceId: string;
	retained: boolean;
}): PreviewServiceNaming {
	const workspace = sanitizeNamePart(input.workspaceId).slice(0, 20);
	const task = sanitizeNamePart(input.taskId).slice(0, 20);
	const service = sanitizeNamePart(input.serviceId).slice(0, 20);
	return {
		containerName: clampName(`${PREVIEW_SERVICE_CONTAINER_PREFIX}${workspace}-${task}-${service}`, 63),
		volumeName: input.retained
			? clampName(`${PREVIEW_VOLUME_PREFIX}${workspace}-${task}-${service}`, 120)
			: clampName(`${PREVIEW_VOLUME_PREFIX}${workspace}-${task}-${service}-${input.generationId.slice(0, 8)}`, 120),
		host: previewServiceHost(input.serviceId),
	};
}

/** Name of the one-shot container a setup step runs in (released with the generation). */
export function buildPreviewSetupContainerName(input: {
	workspaceId: string;
	taskId: string;
	generationId: string;
	step: string;
}): string {
	const workspace = sanitizeNamePart(input.workspaceId).slice(0, 16);
	const task = sanitizeNamePart(input.taskId).slice(0, 16);
	const step = sanitizeNamePart(input.step).slice(0, 12);
	return clampName(
		`${PREVIEW_SETUP_CONTAINER_PREFIX}${workspace}-${task}-${step}-${input.generationId.slice(0, 8)}`,
		63,
	);
}

/** Whether a service keeps data between launches. */
export function previewServiceRetainsData(service: PlannedPreviewService): boolean {
	return service.data?.mode === "retained";
}

export type PreviewDependencyPreparePolicy = PlannedPreviewDependencies["prepare"];
