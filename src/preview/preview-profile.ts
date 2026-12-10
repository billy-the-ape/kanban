// ER-01: preview profile validation and effective-profile resolution.
//
// One module owns every rule about what a launch configuration may say, and both
// callers use it: the settings save (so an operator never stores an unusable
// profile) and the launch path (so a profile that was valid when saved and is
// invalid now — or was written by an older/other build — is refused with a
// reason instead of being guessed at).
//
// The rules exist to bound a *dev server the operator approved*, not arbitrary
// code: the command is exec'd directly (never through a shell), every path stays
// inside the task worktree, and the environment is built from scratch rather
// than inherited, so anything that could reach outside those bounds is rejected
// here rather than filtered later.
import {
	PREVIEW_DEFAULT_APPLICATION_PORT,
	PREVIEW_DEFAULT_LIMIT_CPUS,
	PREVIEW_DEFAULT_LIMIT_MEMORY_MB,
	PREVIEW_DEFAULT_LIMIT_PIDS,
	PREVIEW_DEFAULT_READINESS_TIMEOUT_MS,
	PREVIEW_DEFAULT_SERVICE_READINESS_TIMEOUT_MS,
	PREVIEW_DEFAULT_SETUP_STEP_TIMEOUT_MS,
	PREVIEW_MAX_APPLICATION_PORT,
	PREVIEW_MAX_COMMAND_ARGS,
	PREVIEW_MAX_DATA_RETENTION_MB,
	PREVIEW_MAX_DEPENDENCY_ROOTS,
	PREVIEW_MAX_ENV_ENTRIES,
	PREVIEW_MAX_LIMIT_CPUS,
	PREVIEW_MAX_LIMIT_MEMORY_MB,
	PREVIEW_MAX_LIMIT_PIDS,
	PREVIEW_MAX_READINESS_TIMEOUT_MS,
	PREVIEW_MAX_SERVICE_ENV_ENTRIES,
	PREVIEW_MAX_SERVICE_PORT,
	PREVIEW_MAX_SERVICE_READINESS_TIMEOUT_MS,
	PREVIEW_MAX_SERVICES,
	PREVIEW_MAX_SETUP_STEP_TIMEOUT_MS,
	PREVIEW_MAX_TOOLCHAINS,
	PREVIEW_MAX_WRITABLE_PATHS,
	PREVIEW_MIN_APPLICATION_PORT,
	PREVIEW_MIN_DATA_RETENTION_MB,
	PREVIEW_MIN_LIMIT_CPUS,
	PREVIEW_MIN_LIMIT_MEMORY_MB,
	PREVIEW_MIN_LIMIT_PIDS,
	PREVIEW_MIN_READINESS_TIMEOUT_MS,
	PREVIEW_MIN_SERVICE_PORT,
	PREVIEW_MIN_SERVICE_READINESS_TIMEOUT_MS,
	PREVIEW_MIN_SETUP_STEP_TIMEOUT_MS,
	PREVIEW_PROFILE_SCHEMA_VERSION,
	type RuntimePreviewDependencyPolicy,
	type RuntimePreviewEffectiveProfile,
	type RuntimePreviewEnvEntry,
	type RuntimePreviewIssue,
	type RuntimePreviewProfile,
	type RuntimePreviewProfileSave,
	type RuntimePreviewResourceLimits,
	type RuntimePreviewService,
	type RuntimePreviewSetupStep,
	type RuntimePreviewTaskOverride,
	runtimePreviewProfileSaveSchema,
	runtimePreviewProfileSchema,
	runtimePreviewTaskOverrideSaveSchema,
} from "../core/api-contract";
import {
	buildPreviewServiceEnvGuard,
	getDefaultPreviewDependencyPolicy,
	isSafePreviewContainerPath,
	isSafePreviewCredentialName,
	isSafePreviewEnvPrefix,
	isSafePreviewServiceId,
	isSafePreviewUrlScheme,
	planPreviewDependencies,
	planPreviewServices,
	planPreviewSetup,
} from "./preview-services";

/** A per-task override may not name the runner image or raise resource limits. */
export const PREVIEW_ABSENT_DIRECTORY = ".";
export const PREVIEW_ABSENT_COMMAND = "";
export const PREVIEW_DEFAULT_ENTRY_PATH = "/";
export const PREVIEW_DEFAULT_READINESS_PATH = "/";
/** Absent command means "no profile in effect", which is the disabled default. */
export const PREVIEW_DEFAULT_IMAGE_ENV = "KANBAN_PREVIEW_IMAGE";

/**
 * Names the runner owns. A preview environment is built from an empty
 * environment plus the operator's declared entries, so these can never be set
 * by a profile: they would either override the runner's own values (`PATH`,
 * `HOME`, `TMPDIR`, the served port) or hijack the process (`LD_*`, `GIT_*`,
 * `NODE_OPTIONS`, shell init hooks).
 */
const RESERVED_PREVIEW_ENV_PREFIXES = [
	"KANBAN_",
	"PREVIEW_",
	"LD_",
	"DYLD_",
	"GIT_",
	"SSH_",
	"SUDO_",
	"npm_config_",
	"NPM_CONFIG_",
	"YARN_",
	"BUN_",
	"PYTHON",
	"PERL5",
	"RUBYOPT",
	"NODE_",
] as const;

const RESERVED_PREVIEW_ENV_NAMES = new Set<string>([
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"PWD",
	"OLDPWD",
	"TMPDIR",
	"TMP",
	"TEMP",
	"HOSTNAME",
	"PORT",
	"ENV",
	"BASH_ENV",
	"ZDOTDIR",
	"CDPATH",
	"IFS",
	"PROMPT_COMMAND",
	"TERMINFO",
	"CURLOPT_CAINFO",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_REPL_EXTERNAL_MODULE",
]);

/**
 * Prefixes whose variables are baked into browser bundles. They are public by
 * construction, so a secret reference under one of them is always a mistake the
 * operator should be told about instead of a secret that ships to every visitor.
 */
const BROWSER_EXPOSED_ENV_PREFIXES = [
	"VITE_",
	"NEXT_PUBLIC_",
	"REACT_APP_",
	"SVELTE_PUBLIC_",
	"NUXT_PUBLIC_",
	"GATSBY_",
	"ASTRO_PUBLIC_",
	"PUBLIC_",
	"PREACT_APP_",
	"ANGULAR_ENV",
] as const;

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Conservative shell-metacharacter ban: the command is exec'd, never interpolated. */
const UNSAFE_EXECUTABLE_CHARACTERS = /[;&|<>`$*?(){}[\]!#"\\]/;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;
/**
 * An image reference must start alphanumeric. A leading `-` would be read by the
 * engine as a flag: the image is positioned in argv before the dev-server command,
 * so `--privileged` (or `--network` plus a `command` of `host`) would override the
 * isolation flags this feature is built around, and the profile comes from a
 * `.cline/kanban/config.json` inside the cloned repository.
 */
const IMAGE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/:@+]*$/;

/** Everything the stored profile shape owns; anything else means "not a profile". */
const KNOWN_PREVIEW_PROFILE_KEYS = new Set<string>([
	"schemaVersion",
	"enabled",
	"directory",
	"command",
	"args",
	"applicationPort",
	"entryPath",
	"readinessPath",
	"readinessTimeoutMs",
	"image",
	"writablePaths",
	"env",
	"limits",
	// ER-05: a profile that only declares a service is still a preview profile.
	"dependencies",
	"services",
	"setup",
	// ER-06: the WAN share approval is part of the profile's meaning.
	"shareSafeForWan",
]);

export interface PreviewProfileValidationOptions {
	/** A profile may name any image the operator already picked; overrides may not. */
	allowImage: boolean;
	/** Reject a secret reference when no resolver is configured. */
	secretResolverAvailable: boolean;
}

export interface PreviewProfileInspection {
	valid: boolean;
	issues: RuntimePreviewIssue[];
}

/** Everything a caller must be told about, joined into one thrown message. */
export class PreviewProfileError extends Error {
	readonly issues: RuntimePreviewIssue[];

	constructor(issues: RuntimePreviewIssue[]) {
		const summary = issues.map((issue) => `${issue.field}: ${issue.message}`).join("; ");
		super(`Preview configuration is invalid (${summary})`);
		this.name = "PreviewProfileError";
		this.issues = issues;
	}
}

/** Defaults for a profile with nothing stored — the feature stays off. */
export function getDefaultPreviewProfile(): RuntimePreviewProfile {
	return {
		schemaVersion: PREVIEW_PROFILE_SCHEMA_VERSION,
		enabled: false,
		directory: PREVIEW_ABSENT_DIRECTORY,
		command: PREVIEW_ABSENT_COMMAND,
		args: [],
		applicationPort: null,
		entryPath: PREVIEW_DEFAULT_ENTRY_PATH,
		readinessPath: PREVIEW_DEFAULT_READINESS_PATH,
		readinessTimeoutMs: PREVIEW_DEFAULT_READINESS_TIMEOUT_MS,
		image: "",
		writablePaths: [],
		env: [],
		limits: {},
		// ER-05: the defaults are the "single app, no sidecars" shape ER-04 shipped, so a project
		// that never declared a service launches exactly as it did before this contract existed.
		dependencies: getDefaultPreviewDependencyPolicy(),
		services: [],
		setup: { migrate: null, seed: null },
		// ER-06: sharing stays private until the operator explicitly approves this
		// profile's dev surface for an internet-facing audience.
		shareSafeForWan: false,
	};
}

export function getDefaultPreviewResourceLimits(): { cpus: number; memoryMb: number; pids: number } {
	return {
		cpus: PREVIEW_DEFAULT_LIMIT_CPUS,
		memoryMb: PREVIEW_DEFAULT_LIMIT_MEMORY_MB,
		pids: PREVIEW_DEFAULT_LIMIT_PIDS,
	};
}

/** A worktree-relative path only: absolute, traversing, and drive paths are out. */
export function isSafePreviewRelativePath(value: string): boolean {
	if (typeof value !== "string") {
		return false;
	}
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed !== value) {
		return false;
	}
	if (value.startsWith("/") || value.startsWith("\\") || value.startsWith("~") || WINDOWS_DRIVE_PATTERN.test(value)) {
		return false;
	}
	if (value.includes("\0")) {
		return false;
	}
	// A declared writable path becomes a `--mount=type=bind,src=…,dst=…` field, which the
	// engine splits on commas, so a comma (or a quote or newline) in a directory name is
	// option injection into the mount, not an unusual-but-legal path.
	if (/[,"'\n\r]/.test(value)) {
		return false;
	}
	// `.` is allowed (the worktree root is the default directory); `..` is not.
	const segments = value.split(/[\\/]+/);
	for (const segment of segments) {
		if (segment === "..") {
			return false;
		}
	}
	return true;
}

/**
 * The path's meaningful segments: `./a//b` becomes `["a","b"]`, and the worktree root becomes
 * an empty list. `..` is never expected here because callers reject it first.
 */
export function previewPathSegments(value: string): string[] {
	return value
		.split(/[\\/]+/)
		.map((segment) => segment.trim())
		.filter((segment) => segment.length > 0 && segment !== ".");
}

/**
 * A declared writable path must be a real subtree of the task worktree - never the worktree
 * itself, and never anything Git owns.
 *
 * `writablePaths` comes from the cloned repository's own config, so it is untrusted input even
 * though it is validated twice. `.` would plan a second bind on `/srv/preview` next to the
 * read-only worktree mount and fail in the engine instead of at validation. `.git` is worse: in
 * a linked worktree it is the `gitdir:` gitfile, and mounted read-write a dev server can repoint
 * it at a directory it also declared writable - one that carries `core.fsmonitor` - so the next
 * host-side git command in that worktree executes the container's code. In a plain worktree the
 * same grant exposes refs, config and hooks. The rule that Git metadata is never mounted
 * writable therefore belongs to validation, not to whatever the directory happens to contain.
 */
export function isSafePreviewWritablePath(value: string): boolean {
	if (!isSafePreviewRelativePath(value)) {
		return false;
	}
	const segments = previewPathSegments(value);
	if (segments.length === 0) {
		return false;
	}
	return !segments.some((segment) => segment === ".git");
}

/** A relative URL path: starts with `/`, never a scheme, host, or `//`. */
export function isSafePreviewUrlPath(value: string): boolean {
	if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
		return false;
	}
	if (!value.startsWith("/") || value.startsWith("//")) {
		return false;
	}
	if (
		value.includes("\\") ||
		value.includes("://") ||
		/\s/.test(value) ||
		value.includes("?") ||
		value.includes("#")
	) {
		return false;
	}
	for (const segment of value.split("/")) {
		if (segment === "..") {
			return false;
		}
	}
	return true;
}

/** Bare executable name or worktree-relative path — never absolute, never shell text. */
export function isSafePreviewExecutable(value: string): boolean {
	if (typeof value !== "string") {
		return false;
	}
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed !== value) {
		return false;
	}
	// A leading `-` is an option, not an executable resolved from PATH. Kept even
	// though argv is now `--`-separated, so the reason surfaces as a profile issue.
	if (value.startsWith("-")) {
		return false;
	}
	if (
		value.startsWith("/") ||
		value.startsWith("\\") ||
		value.startsWith("~") ||
		WINDOWS_DRIVE_PATTERN.test(value) ||
		UNSAFE_EXECUTABLE_CHARACTERS.test(value)
	) {
		return false;
	}
	for (const segment of value.split(/[\\/]+/)) {
		if (segment === "..") {
			return false;
		}
	}
	return true;
}

export function isReservedPreviewEnvName(name: string): boolean {
	if (RESERVED_PREVIEW_ENV_NAMES.has(name)) {
		return true;
	}
	return RESERVED_PREVIEW_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function isBrowserExposedPreviewEnvName(name: string): boolean {
	return BROWSER_EXPOSED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function issue(issues: RuntimePreviewIssue[], field: string, message: string): void {
	issues.push({ field, message });
}

function validateRelativePathField(
	issues: RuntimePreviewIssue[],
	field: string,
	value: string,
	options: { allowDirectoryOnly: boolean },
): void {
	if (!isSafePreviewRelativePath(value)) {
		issue(
			issues,
			field,
			options.allowDirectoryOnly
				? "must be a path inside the task worktree (relative, no `..`, no absolute path)."
				: "must be a path inside the task worktree (relative, no `..`, no absolute path).",
		);
		return;
	}
	if (value.includes("\\")) {
		issue(issues, field, "must use forward slashes.");
	}
}

function validateEnvEntries(
	issues: RuntimePreviewIssue[],
	env: readonly RuntimePreviewEnvEntry[],
	options: PreviewProfileValidationOptions,
	scope: {
		field?: string;
		maxEntries?: number;
		/** ER-05: refuses the names this profile's own services own (see `buildPreviewServiceEnvGuard`). */
		serviceOwned?: (name: string) => boolean;
	} = {},
): void {
	const field = scope.field ?? "env";
	const maxEntries = scope.maxEntries ?? PREVIEW_MAX_ENV_ENTRIES;
	if (env.length > maxEntries) {
		issue(issues, field, `declares ${env.length} variables, above the ${maxEntries} limit.`);
	}
	const seen = new Set<string>();
	env.forEach((entry, index) => {
		if (!ENV_NAME_PATTERN.test(entry?.name ?? "")) {
			issue(issues, `${field}[${index}]`, `"${entry?.name ?? ""}" is not a valid environment variable name.`);
			return;
		}
		if (scope.serviceOwned?.(entry.name)) {
			issue(
				issues,
				`${field}[${index}]`,
				`"${entry.name}" is set by the preview's own services (a network location or a generated credential) and cannot be declared here.`,
			);
			return;
		}
		if (isReservedPreviewEnvName(entry.name)) {
			issue(
				issues,
				`env[${index}]`,
				`"${entry.name}" is owned by the runner or reserved; a preview profile cannot override it.`,
			);
			return;
		}
		const key = entry.name.toUpperCase();
		if (seen.has(key)) {
			issue(issues, `env[${index}]`, `declares "${entry.name}" more than once.`);
			return;
		}
		seen.add(key);
		if (entry.kind === "plain") {
			if (entry.value.includes("\0")) {
				issue(issues, `env[${index}]`, `"${entry.name}" has a value containing a NUL character.`);
			}
			return;
		}
		if (isBrowserExposedPreviewEnvName(entry.name)) {
			issue(
				issues,
				`env[${index}]`,
				`"${entry.name}" is compiled into browser bundles, so it must hold a public value instead of a secret reference.`,
			);
			return;
		}
		if (typeof entry.secretRef !== "string" || entry.secretRef.trim().length === 0) {
			issue(issues, `env[${index}]`, `"${entry.name}" needs a non-empty secret reference.`);
			return;
		}
		if (!options.secretResolverAvailable) {
			issue(
				issues,
				`env[${index}]`,
				`"${entry.name}" uses a secret reference but this runtime has no configured secret resolver.`,
			);
		}
	});
}

/**
 * ER-05: the dependency-preparation contract.
 *
 * `roots` are install scopes inside the task worktree, so the same path rules as a writable path
 * apply (`.` is allowed here — the repository root *is* an install scope — but `.git` never is).
 * `toolchains` name what the runner image provides and take part in the cache identity, so they are
 * restricted to a shape that cannot smuggle a path or a flag into a cache key.
 */
function validatePreviewDependencyPolicy(
	issues: RuntimePreviewIssue[],
	policy: RuntimePreviewDependencyPolicy | undefined,
): void {
	if (policy === undefined) {
		return;
	}
	const roots = policy.roots ?? [];
	if (roots.length > PREVIEW_MAX_DEPENDENCY_ROOTS) {
		issue(
			issues,
			"dependencies.roots",
			`declares ${roots.length} roots, above the ${PREVIEW_MAX_DEPENDENCY_ROOTS} limit.`,
		);
	}
	const seenRoots = new Set<string>();
	roots.forEach((root, index) => {
		const field = `dependencies.roots[${index}]`;
		if (!isSafePreviewRelativePath(root)) {
			issue(issues, field, "must be a path inside the task worktree (relative, no `..`, no absolute path).");
			return;
		}
		if (previewPathSegments(root).some((segment) => segment === ".git")) {
			issue(issues, field, "may not be inside `.git`.");
			return;
		}
		const key = previewPathSegments(root).join("/");
		if (seenRoots.has(key)) {
			issue(issues, field, `names "${root}" more than once.`);
			return;
		}
		seenRoots.add(key);
	});
	const toolchains = policy.toolchains ?? [];
	if (toolchains.length > PREVIEW_MAX_TOOLCHAINS) {
		issue(
			issues,
			"dependencies.toolchains",
			`declares ${toolchains.length} toolchains, above the ${PREVIEW_MAX_TOOLCHAINS} limit.`,
		);
	}
	toolchains.forEach((toolchain, index) => {
		if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/.test(toolchain) || toolchain.includes("..")) {
			issue(
				issues,
				`dependencies.toolchains[${index}]`,
				`"${toolchain}" must be a short toolchain name such as \`node22\` (it becomes part of a cache key).`,
			);
		}
	});
}

/**
 * ER-05: one declared sidecar.
 *
 * The image rule is the load-bearing one: an untagged or `:latest` image means "whatever this host
 * pulled last", and a service whose database version can change between two launches of the same
 * profile has no reproducible test data, so both are refused. A credentialed service must name a
 * port, because a credential with no port cannot be connected to and would hide a mistake behind a
 * generated URL nobody can use.
 */
function validatePreviewService(
	issues: RuntimePreviewIssue[],
	service: RuntimePreviewService,
	index: number,
	options: PreviewProfileValidationOptions,
	serviceGuard: (name: string) => boolean,
): void {
	const where = `services[${index}]`;
	const id = service.id ?? "";
	if (!isSafePreviewServiceId(id)) {
		issue(
			issues,
			`${where}.id`,
			`"${id}" must be a lowercase hostname slug (letters, digits, hyphens, starting with a letter) — it is the name the app connects to.`,
		);
	}
	const image = service.image?.trim() ?? "";
	if (image.length === 0) {
		issue(issues, `${where}.image`, "is required: name the service image to run.");
	} else if (!IMAGE_NAME_PATTERN.test(image) || image.includes("..")) {
		issue(issues, `${where}.image`, `"${image}" is not a valid image reference.`);
	} else if (!image.includes("@") && !/:[^:/]+$/.test(image)) {
		issue(
			issues,
			`${where}.image`,
			`"${image}" is not pinned: name a tag (\`postgres:17-bookworm\`) or a digest, or the database version could change between two launches of the same profile.`,
		);
	} else if (/:latest$/.test(image)) {
		issue(
			issues,
			`${where}.image`,
			`"${image}" moves under the profile: pin a specific version so seeded data stays reproducible.`,
		);
	}
	const command = service.command ?? "";
	if (command.trim().length > 0 && !isSafePreviewExecutable(command)) {
		issue(
			issues,
			`${where}.command`,
			`"${command}" is not allowed: leave it empty to use the image's own entrypoint, or name an executable with no shell metacharacters.`,
		);
	}
	if ((service.args ?? []).some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
		issue(issues, `${where}.args`, "must be strings without NUL characters.");
	}
	const port = service.port;
	if (port === null || port === undefined) {
		issue(
			issues,
			`${where}.port`,
			"is required: name the TCP port the app connects to inside the generation network.",
		);
	} else if (!Number.isInteger(port) || port < PREVIEW_MIN_SERVICE_PORT || port > PREVIEW_MAX_SERVICE_PORT) {
		issue(
			issues,
			`${where}.port`,
			`must be an integer between ${PREVIEW_MIN_SERVICE_PORT} and ${PREVIEW_MAX_SERVICE_PORT}.`,
		);
	}
	const readinessCommand = service.readiness?.command ?? "";
	if (readinessCommand.trim().length === 0) {
		issue(
			issues,
			`${where}.readiness.command`,
			"is required: name a command to exec inside the service container whose exit code answers readiness (`pg_isready`, `redis-cli ping`).",
		);
	} else if (!isSafePreviewExecutable(readinessCommand)) {
		issue(
			issues,
			`${where}.readiness.command`,
			`"${readinessCommand}" is not allowed: use an image-resolved executable name with no shell metacharacters.`,
		);
	}
	const readinessTimeout = service.readiness?.timeoutMs ?? PREVIEW_DEFAULT_SERVICE_READINESS_TIMEOUT_MS;
	if (
		!Number.isInteger(readinessTimeout) ||
		readinessTimeout < PREVIEW_MIN_SERVICE_READINESS_TIMEOUT_MS ||
		readinessTimeout > PREVIEW_MAX_SERVICE_READINESS_TIMEOUT_MS
	) {
		issue(
			issues,
			`${where}.readiness.timeoutMs`,
			`must be an integer between ${PREVIEW_MIN_SERVICE_READINESS_TIMEOUT_MS} and ${PREVIEW_MAX_SERVICE_READINESS_TIMEOUT_MS}.`,
		);
	}
	validateEnvEntries(issues, service.env ?? [], options, {
		field: `${where}.env`,
		maxEntries: PREVIEW_MAX_SERVICE_ENV_ENTRIES,
		// A service container's own environment is where a profile could still name an endpoint or
		// overwrite a generated credential, so the same guard applies here as to the app's env —
		// applied across every declared service, since one service shadowing another's coordinates
		// is exactly as confusing as shadowing them from the profile.
		serviceOwned: serviceGuard,
	});
	validatePreviewServiceData(issues, service, index, where);
	validatePreviewServiceCredentials(issues, service, index, where);
}

function validatePreviewServiceData(
	issues: RuntimePreviewIssue[],
	service: RuntimePreviewService,
	_index: number,
	where: string,
): void {
	const data = service.data;
	if (data === null) {
		issue(
			issues,
			`${where}.data`,
			"must name where the service keeps its data (`{ mountPath, mode }`), or be omitted when the service holds none.",
		);
		return;
	}
	if (data === undefined) {
		return;
	}
	const mountPath = data.mountPath ?? "";
	if (!isSafePreviewContainerPath(mountPath)) {
		issue(
			issues,
			`${where}.data.mountPath`,
			`"${mountPath}" must be an absolute path inside the service image (for example \`/var/lib/postgresql/data\`) — service data is never a worktree path.`,
		);
	}
	const mode = data.mode ?? "ephemeral";
	if (mode !== "ephemeral" && mode !== "retained") {
		issue(issues, `${where}.data.mode`, `"${mode}" must be \`ephemeral\` or \`retained\`.`);
	}
	if (mode === "ephemeral" && data.retentionMb !== null && data.retentionMb !== undefined) {
		issue(
			issues,
			`${where}.data.retentionMb`,
			"only applies to a `retained` service: an ephemeral volume is removed with the generation, so it cannot be quota-bound.",
		);
	}
	if (mode === "retained" && data.retentionMb !== null && data.retentionMb !== undefined) {
		if (
			!Number.isInteger(data.retentionMb) ||
			data.retentionMb < PREVIEW_MIN_DATA_RETENTION_MB ||
			data.retentionMb > PREVIEW_MAX_DATA_RETENTION_MB
		) {
			issue(
				issues,
				`${where}.data.retentionMb`,
				`must be an integer between ${PREVIEW_MIN_DATA_RETENTION_MB} and ${PREVIEW_MAX_DATA_RETENTION_MB}.`,
			);
		}
	}
}

function validatePreviewServiceCredentials(
	issues: RuntimePreviewIssue[],
	service: RuntimePreviewService,
	_index: number,
	where: string,
): void {
	const credentials = service.credentials;
	if (credentials === null) {
		issue(
			issues,
			`${where}.credentials`,
			"must name the user and database the runner generates an ephemeral password for, or be omitted when the service needs none.",
		);
		return;
	}
	if (credentials === undefined) {
		return;
	}
	if (!isSafePreviewCredentialName(credentials.username ?? "")) {
		issue(
			issues,
			`${where}.credentials.username`,
			`"${credentials.username ?? ""}" must be a plain identifier (letters, digits, underscores).`,
		);
	}
	if (!isSafePreviewCredentialName(credentials.database ?? "")) {
		issue(
			issues,
			`${where}.credentials.database`,
			`"${credentials.database ?? ""}" must be a plain identifier (letters, digits, underscores).`,
		);
	}
	if (credentials.prefix !== null && credentials.prefix !== undefined && !isSafePreviewEnvPrefix(credentials.prefix)) {
		issue(
			issues,
			`${where}.credentials.prefix`,
			`"${credentials.prefix}" must be an upper-case environment-variable prefix such as \`POSTGRES\`.`,
		);
	}
	if (
		credentials.urlScheme !== null &&
		credentials.urlScheme !== undefined &&
		!isSafePreviewUrlScheme(credentials.urlScheme)
	) {
		issue(
			issues,
			`${where}.credentials.urlScheme`,
			`"${credentials.urlScheme}" must be a URL scheme such as \`postgresql\` — a scheme only, never an address.`,
		);
	}
	if (service.port === null || service.port === undefined) {
		issue(
			issues,
			`${where}.credentials`,
			"needs `port` on the service: a generated credential with no port cannot be connected to.",
		);
	}
}

function validatePreviewSetupStep(
	issues: RuntimePreviewIssue[],
	step: RuntimePreviewSetupStep | null | undefined,
	name: "migrate" | "seed",
	serviceIds: readonly string[],
): void {
	if (step === null || step === undefined) {
		return;
	}
	const where = `setup.${name}`;
	const command = step.command ?? "";
	if (command.trim().length === 0) {
		issue(issues, `${where}.command`, "is required: name the command to run, or omit the step.");
	} else if (!isSafePreviewExecutable(command)) {
		issue(
			issues,
			`${where}.command`,
			`"${command}" is not allowed: use an image-resolved executable name or a worktree-relative path, with no shell metacharacters.`,
		);
	}
	if ((step.args ?? []).some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
		issue(issues, `${where}.args`, "must be strings without NUL characters.");
	}
	const timeoutMs = step.timeoutMs ?? PREVIEW_DEFAULT_SETUP_STEP_TIMEOUT_MS;
	if (
		!Number.isInteger(timeoutMs) ||
		timeoutMs < PREVIEW_MIN_SETUP_STEP_TIMEOUT_MS ||
		timeoutMs > PREVIEW_MAX_SETUP_STEP_TIMEOUT_MS
	) {
		issue(
			issues,
			`${where}.timeoutMs`,
			`must be an integer between ${PREVIEW_MIN_SETUP_STEP_TIMEOUT_MS} and ${PREVIEW_MAX_SETUP_STEP_TIMEOUT_MS}.`,
		);
	}
	const runsOn = step.runsOn ?? "app";
	if (runsOn !== "app" && runsOn !== "service") {
		issue(issues, `${where}.runsOn`, `"${runsOn}" must be \`app\` or \`service\`.`);
	}
	if (runsOn === "service") {
		const serviceId = step.serviceId ?? "";
		if (!serviceIds.includes(serviceId)) {
			issue(
				issues,
				`${where}.serviceId`,
				`"${serviceId}" is not one of this profile's services (${serviceIds.join(", ") || "none declared"}).`,
			);
		}
	}
}

/** ER-05: every rule for the service/prep contract, reported in the same pass as the rest. */
function validatePreviewEr05Fields(
	issues: RuntimePreviewIssue[],
	profile: RuntimePreviewProfile,
	options: PreviewProfileValidationOptions,
): void {
	validatePreviewDependencyPolicy(issues, profile.dependencies);
	const services = profile.services ?? [];
	if (services.length > PREVIEW_MAX_SERVICES) {
		issue(issues, "services", `declares ${services.length} services, above the ${PREVIEW_MAX_SERVICES} limit.`);
	}
	const serviceGuard = buildPreviewServiceEnvGuard(services);
	const seen = new Set<string>();
	services.forEach((service, index) => {
		validatePreviewService(issues, service, index, options, serviceGuard);
		const id = service.id ?? "";
		if (id.length > 0) {
			if (seen.has(id)) {
				issue(issues, `services[${index}].id`, `names "${id}" more than once.`);
			} else {
				seen.add(id);
			}
		}
	});
	const serviceIds = services.map((service) => service.id ?? "").filter((id) => id.length > 0);
	const setup = profile.setup ?? { migrate: null, seed: null };
	validatePreviewSetupStep(issues, setup.migrate, "migrate", serviceIds);
	validatePreviewSetupStep(issues, setup.seed, "seed", serviceIds);
}

/** Report every problem in one pass so an operator fixes the profile in one edit. */ export function inspectPreviewProfile(
	profile: RuntimePreviewProfile,
	options: PreviewProfileValidationOptions,
): PreviewProfileInspection {
	const issues: RuntimePreviewIssue[] = [];
	if (profile.schemaVersion !== PREVIEW_PROFILE_SCHEMA_VERSION) {
		issue(
			issues,
			"schemaVersion",
			`version ${profile.schemaVersion} is not recognized (this build supports ${PREVIEW_PROFILE_SCHEMA_VERSION}).`,
		);
	}
	if (!isSafePreviewRelativePath(profile.directory)) {
		validateRelativePathField(issues, "directory", profile.directory, { allowDirectoryOnly: true });
	}
	if (profile.command.trim().length === 0) {
		issue(issues, "command", "is required: name the dev server executable to run inside the runner.");
	} else if (!isSafePreviewExecutable(profile.command)) {
		issue(
			issues,
			"command",
			`"${profile.command}" is not allowed: use an image-resolved executable name or a worktree-relative path, with no shell metacharacters.`,
		);
	}
	if (profile.args.length > PREVIEW_MAX_COMMAND_ARGS) {
		issue(issues, "args", `declares ${profile.args.length} arguments, above the ${PREVIEW_MAX_COMMAND_ARGS} limit.`);
	}
	if (profile.args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
		issue(issues, "args", "must be strings without NUL characters.");
	}
	if (profile.applicationPort !== null) {
		if (
			!Number.isInteger(profile.applicationPort) ||
			profile.applicationPort < PREVIEW_MIN_APPLICATION_PORT ||
			profile.applicationPort > PREVIEW_MAX_APPLICATION_PORT
		) {
			issue(
				issues,
				"applicationPort",
				`must be null (the profile default) or an integer between ${PREVIEW_MIN_APPLICATION_PORT} and ${PREVIEW_MAX_APPLICATION_PORT}.`,
			);
		}
	}
	if (!isSafePreviewUrlPath(profile.entryPath)) {
		issue(issues, "entryPath", "must be a relative URL path such as `/` or `/app/` (no host, scheme, or `..`).");
	}
	if (!isSafePreviewUrlPath(profile.readinessPath)) {
		issue(
			issues,
			"readinessPath",
			"must be a relative URL path such as `/` or `/healthz` (no host, scheme, or `..`).",
		);
	}
	if (
		!Number.isInteger(profile.readinessTimeoutMs) ||
		profile.readinessTimeoutMs < PREVIEW_MIN_READINESS_TIMEOUT_MS ||
		profile.readinessTimeoutMs > PREVIEW_MAX_READINESS_TIMEOUT_MS
	) {
		issue(
			issues,
			"readinessTimeoutMs",
			`must be an integer between ${PREVIEW_MIN_READINESS_TIMEOUT_MS} and ${PREVIEW_MAX_READINESS_TIMEOUT_MS}.`,
		);
	}
	if (profile.writablePaths.length > PREVIEW_MAX_WRITABLE_PATHS) {
		issue(
			issues,
			"writablePaths",
			`declares ${profile.writablePaths.length} paths, above the ${PREVIEW_MAX_WRITABLE_PATHS} limit.`,
		);
	}
	profile.writablePaths.forEach((path, index) => {
		if (!isSafePreviewRelativePath(path)) {
			issue(
				issues,
				`writablePaths[${index}]`,
				"must be a path inside the task worktree (no `..`, no absolute path).",
			);
		} else if (previewPathSegments(path).length === 0) {
			issue(
				issues,
				`writablePaths[${index}]`,
				"must name a subtree of the task worktree: `.` is the worktree itself, which is already mounted read-only.",
			);
		} else if (previewPathSegments(path).some((segment) => segment === ".git")) {
			issue(
				issues,
				`writablePaths[${index}]`,
				"may not be inside `.git`: git metadata is never writable inside a preview, because a dev server could repoint a linked worktree's gitdir at code it controls.",
			);
		}
	});
	if (profile.image.trim().length > 0) {
		if (!options.allowImage) {
			issue(issues, "image", "can only be set on the project profile, never on a task override.");
		} else if (!IMAGE_NAME_PATTERN.test(profile.image) || profile.image.includes("..")) {
			issue(issues, "image", `"${profile.image}" is not a valid image reference.`);
		}
	}
	validatePreviewResourceLimitFields(issues, profile.limits);
	// ER-05: a profile with services has no way to name where they live, so the names that would do it
	// are refused here rather than silently overridden at launch. Without services the ER-04 surface is
	// untouched, which is what keeps an existing profile's `API_URL` a normal dev-only override.
	validateEnvEntries(issues, profile.env, options, {
		serviceOwned:
			(profile.services?.length ?? 0) > 0 ? buildPreviewServiceEnvGuard(profile.services ?? []) : undefined,
	});
	validatePreviewEr05Fields(issues, profile, options);
	return { valid: issues.length === 0, issues };
}

function validatePreviewResourceLimitFields(issues: RuntimePreviewIssue[], limits: RuntimePreviewResourceLimits): void {
	if (
		limits.cpus !== undefined &&
		(limits.cpus < PREVIEW_MIN_LIMIT_CPUS || limits.cpus > PREVIEW_MAX_LIMIT_CPUS || !Number.isFinite(limits.cpus))
	) {
		issue(issues, "limits.cpus", `must be between ${PREVIEW_MIN_LIMIT_CPUS} and ${PREVIEW_MAX_LIMIT_CPUS}.`);
	}
	if (
		limits.memoryMb !== undefined &&
		(!Number.isInteger(limits.memoryMb) ||
			limits.memoryMb < PREVIEW_MIN_LIMIT_MEMORY_MB ||
			limits.memoryMb > PREVIEW_MAX_LIMIT_MEMORY_MB)
	) {
		issue(
			issues,
			"limits.memoryMb",
			`must be an integer between ${PREVIEW_MIN_LIMIT_MEMORY_MB} and ${PREVIEW_MAX_LIMIT_MEMORY_MB}.`,
		);
	}
	if (
		limits.pids !== undefined &&
		(!Number.isInteger(limits.pids) || limits.pids < PREVIEW_MIN_LIMIT_PIDS || limits.pids > PREVIEW_MAX_LIMIT_PIDS)
	) {
		issue(
			issues,
			"limits.pids",
			`must be an integer between ${PREVIEW_MIN_LIMIT_PIDS} and ${PREVIEW_MAX_LIMIT_PIDS}.`,
		);
	}
}

/** Save-time validation: throws with every problem at once (settings save). */
export function assertPreviewProfileValid(
	profile: RuntimePreviewProfile,
	options: PreviewProfileValidationOptions,
): void {
	const inspection = inspectPreviewProfile(profile, options);
	if (!inspection.valid) {
		throw new PreviewProfileError(inspection.issues);
	}
}

/**
 * Normalizes a stored/loosely-typed project profile. `undefined` means absent
 * (an old project keeps working with no preview section); an unrecognized
 * schema version is returned as-is so it can be *reported* instead of silently
 * rewritten by this build.
 */
export function normalizePreviewProfile(value: unknown): RuntimePreviewProfile | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const record = value as Record<string, unknown>;
	if (!Object.keys(record).some((key) => KNOWN_PREVIEW_PROFILE_KEYS.has(key))) {
		// Not a preview profile at all (for example a sibling key from an older
		// project config): absent, rather than a default profile that would turn
		// the feature on for a project that never asked for it.
		return null;
	}
	if (
		typeof record.schemaVersion === "number" &&
		Number.isInteger(record.schemaVersion) &&
		record.schemaVersion !== PREVIEW_PROFILE_SCHEMA_VERSION
	) {
		// Unknown version: keep the shape so callers can report the mismatch, and
		// let the zod parse below decide what is still readable.
		return {
			...getDefaultPreviewProfile(),
			schemaVersion: record.schemaVersion,
			enabled: false,
		};
	}
	const parsed = runtimePreviewProfileSchema.safeParse({ ...getDefaultPreviewProfile(), ...record });
	if (!parsed.success) {
		// A partially corrupt profile must not become a half-applied launch config.
		const partial = runtimePreviewProfileSaveSchema.safeParse(record);
		if (!partial.success) {
			return null;
		}
		return normalizePreviewProfileSave(partial.data, { keepUnknownSchemaVersion: false });
	}
	return parsed.data;
}

/**
 * Which save-shape fields use **`null` as "clear me"** rather than "not touched". `undefined` is
 * untouched and the merge keeps the stored number; `null` removes the key from the merged profile so
 * the documented default applies again — the contract already promises this ("absent fields are
 * untouched, nulls clear to defaults", and `applicationPort` has always meant it). `applicationPort`
 * itself is absent here because the *stored* profile may hold null ("the runner picks a port");
 * these fields must be numbers, so a clear has to delete rather than store null.
 */
const CLEARED_TO_DEFAULT_FIELDS = [
	"readinessTimeoutMs",
	// ER-05: `null` clears the prep policy / the service list / the setup steps back to the
	// "single app, no sidecars" shape these fields default to. `undefined` still means "untouched",
	// so a save that names two fields never silently deletes a declared service.
	"dependencies",
	"services",
	"setup",
] as const;
const CLEARED_TO_DEFAULT_LIMIT_FIELDS = ["cpus", "memoryMb", "pids"] as const;

function clearedKeysIn(record: unknown, keys: readonly string[]): string[] {
	if (!record || typeof record !== "object" || Array.isArray(record)) {
		return [];
	}
	const source = record as Record<string, unknown>;
	return keys.filter((key) => source[key] === null);
}

/**
 * Apply the "clear me" signals to an already-merged profile: an emptied numeric field goes back to
 * its **documented default**, not to a missing key. Two traps make this the only shape that works:
 * the merge must run first (clearing the *update* alone lets the stored value flow back through the
 * base, which is exactly how an emptied "Memory (MB)" saved `ok: true` and re-seeded 4096), and the
 * stored shape requires these values (`readinessTimeoutMs` is not optional), so deleting one would
 * fail the profile parse and turn a clear into an opaque refusal.
 */
function applyClearedToDefaultFields(
	merged: Record<string, unknown>,
	update: Record<string, unknown>,
	limitsUpdate: unknown,
): Record<string, unknown> {
	const defaults = getDefaultPreviewProfile();
	const limitDefaults = getDefaultPreviewResourceLimits();
	const next: Record<string, unknown> = { ...merged };
	for (const key of clearedKeysIn(update, CLEARED_TO_DEFAULT_FIELDS)) {
		const fallback = defaults[key as keyof typeof defaults];
		if (fallback !== undefined) {
			next[key] = fallback;
		}
	}
	const clearedLimits = clearedKeysIn(limitsUpdate, CLEARED_TO_DEFAULT_LIMIT_FIELDS);
	if (clearedLimits.length > 0) {
		const limits: Record<string, unknown> = { ...(merged.limits as Record<string, unknown> | undefined) };
		for (const key of clearedLimits) {
			const fallback = limitDefaults[key as keyof typeof limitDefaults];
			if (fallback !== undefined) {
				limits[key] = fallback;
			}
		}
		next.limits = limits;
	}
	return next;
}

/** Normalize a save-shape update into a full profile (used by the settings save). */
export function normalizePreviewProfileSave(
	save: RuntimePreviewProfileSave | null | undefined,
	_options: { keepUnknownSchemaVersion: boolean } = { keepUnknownSchemaVersion: false },
): RuntimePreviewProfile | null {
	if (save === null) {
		return null;
	}
	const parsed = runtimePreviewProfileSaveSchema.safeParse(save);
	if (!parsed.success) {
		return null;
	}
	const defaults = getDefaultPreviewProfile();
	const merged = applyClearedToDefaultFields(
		{
			...defaults,
			...dropUndefinedFields(parsed.data),
			schemaVersion: PREVIEW_PROFILE_SCHEMA_VERSION,
			limits: { ...(defaults.limits ?? {}), ...dropUndefinedFields(parsed.data.limits ?? {}) },
		},
		parsed.data as Record<string, unknown>,
		parsed.data.limits,
	);
	const normalized = runtimePreviewProfileSchema.safeParse(merged);
	return normalized.success ? normalized.data : null;
}

function dropUndefinedFields<T extends object>(value: T): Partial<T> {
	const out: Record<string, unknown> = {};
	for (const [key, entryValue] of Object.entries(value)) {
		if (entryValue !== undefined) {
			out[key] = entryValue;
		}
	}
	return out as Partial<T>;
}

/** Normalize a stored/loosely-typed task override. `null` means none. */
export function normalizePreviewTaskOverride(value: unknown): RuntimePreviewTaskOverride | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const parsed = runtimePreviewTaskOverrideSaveSchema.safeParse(value);
	if (!parsed.success) {
		return null;
	}
	const normalized = dropUndefinedFields(parsed.data);
	return Object.keys(normalized).length > 0 ? (normalized as RuntimePreviewTaskOverride) : null;
}

/**
 * ER-03 review: reading an override **for display** has to distinguish three things
 * `normalizePreviewTaskOverride` collapses: nothing stored, nothing usable stored,
 * and bytes this build cannot interpret. The pane labels every field inherited or
 * overridden from this answer, so a file it could not parse must never come back as
 * "no override" — that reading arms Save and Reset over bytes nobody read.
 */
export type PreviewTaskOverrideFileParse =
	| { readonly ok: true; readonly override: RuntimePreviewTaskOverride | null }
	| { readonly ok: false };

export function parseStoredPreviewTaskOverride(value: unknown): PreviewTaskOverrideFileParse {
	const parsed = runtimePreviewTaskOverrideSaveSchema.safeParse(value);
	if (!parsed.success) {
		return { ok: false };
	}
	const normalized = dropUndefinedFields(parsed.data);
	return {
		ok: true,
		override: Object.keys(normalized).length > 0 ? (normalized as RuntimePreviewTaskOverride) : null,
	};
}

/**
 * Merge a save-shape project update against what is stored, so a settings save
 * that names two fields does not clear the rest of the profile. Shared with the
 * config layer: "what would be stored" and "what was validated" must be the same
 * object, or a save can pass validation and store something else.
 */
export function mergePreviewProfileSave(
	stored: RuntimePreviewProfile | null | undefined,
	update: RuntimePreviewProfileSave | null,
): RuntimePreviewProfile | null {
	if (update === null) {
		return null;
	}
	const base = normalizePreviewProfile(stored ?? undefined) ?? getDefaultPreviewProfile();
	const parsed = runtimePreviewProfileSaveSchema.safeParse(update);
	if (!parsed.success) {
		return null;
	}
	const merged = applyClearedToDefaultFields(
		{
			...base,
			...dropUndefinedFields(parsed.data),
			limits: { ...(base.limits ?? {}), ...dropUndefinedFields(parsed.data.limits ?? {}) },
			schemaVersion: PREVIEW_PROFILE_SCHEMA_VERSION,
		},
		parsed.data as Record<string, unknown>,
		parsed.data.limits,
	);
	const normalized = runtimePreviewProfileSchema.safeParse(merged);
	return normalized.success ? normalized.data : null;
}

/** Field-level merge: an override field that is present wins, otherwise project. */
export function mergePreviewTaskOverride(
	projectProfile: RuntimePreviewProfile | null,
	override: RuntimePreviewTaskOverride | null,
): RuntimePreviewProfile {
	const base = projectProfile ?? getDefaultPreviewProfile();
	if (!override) {
		return { ...base };
	}
	const merged: RuntimePreviewProfile = {
		...base,
		...dropUndefinedFields(override),
		limits: { ...(base.limits ?? {}) },
		schemaVersion: base.schemaVersion,
		image: base.image,
	};
	// A task may not raise limits, so an override never carries them; it may still
	// be an all-or-nothing env list, which replaces the project list when present.
	return merged;
}

/**
 * Resolve what a launch would actually run: defaults applied, the port never
 * null, and the limits always the runner-side values. Returns the issues instead
 * of throwing so a status read can show them.
 */
export function resolveEffectivePreviewProfile(
	projectProfile: RuntimePreviewProfile | null,
	override: RuntimePreviewTaskOverride | null,
	options: PreviewProfileValidationOptions,
): { profile: RuntimePreviewEffectiveProfile | null; issues: RuntimePreviewIssue[] } {
	const merged = mergePreviewTaskOverride(projectProfile, override);
	const inspection = inspectPreviewProfile(merged, options);
	if (!inspection.valid) {
		return { profile: null, issues: inspection.issues };
	}
	return {
		profile: {
			enabled: merged.enabled,
			directory: merged.directory,
			command: merged.command,
			args: [...merged.args],
			applicationPort: merged.applicationPort ?? PREVIEW_DEFAULT_APPLICATION_PORT,
			entryPath: merged.entryPath,
			readinessPath: merged.readinessPath,
			readinessTimeoutMs: merged.readinessTimeoutMs,
			image: merged.image,
			writablePaths: [...merged.writablePaths],
			// ER-05: planned (total) shapes, so a pane and a launch read the same numbers the
			// stored partial shape would have defaulted to.
			dependencies: planPreviewDependencies(merged),
			services: planPreviewServices(merged),
			setup: planPreviewSetup(merged),
			// ER-06: the share gate reads the merged profile, and an override never
			// carries the flag, so this is always the project-level approval.
			shareSafeForWan: merged.shareSafeForWan === true,
			limits: {
				cpus: merged.limits.cpus ?? PREVIEW_DEFAULT_LIMIT_CPUS,
				memoryMb: merged.limits.memoryMb ?? PREVIEW_DEFAULT_LIMIT_MEMORY_MB,
				pids: merged.limits.pids ?? PREVIEW_DEFAULT_LIMIT_PIDS,
			},
			env: merged.env.map((entry) =>
				entry.kind === "plain"
					? { name: entry.name, kind: "plain" as const, value: entry.value, secretRef: null, resolved: true }
					: {
							name: entry.name,
							kind: "secret_ref" as const,
							value: null,
							secretRef: entry.secretRef,
							resolved: options.secretResolverAvailable,
						},
			),
		},
		issues: [],
	};
}

/**
 * A live generation is "stale" once its launch configuration differs from what
 * is saved. The plan applies saved overrides with an explicit restart, so the
 * status only reports it; nothing restarts on its own.
 */
export function previewProfileFingerprint(profile: RuntimePreviewEffectiveProfile | null): string {
	if (!profile) {
		return "";
	}
	const secrets = profile.env
		.filter((entry) => entry.kind === "secret_ref")
		.map((entry) => `${entry.name}=${entry.secretRef ?? ""}`)
		.sort();
	const plain = profile.env
		.filter((entry) => entry.kind === "plain")
		.map((entry) => `${entry.name}=${entry.value ?? ""}`)
		.sort();
	return JSON.stringify({
		enabled: profile.enabled,
		directory: profile.directory,
		command: profile.command,
		args: profile.args,
		applicationPort: profile.applicationPort,
		entryPath: profile.entryPath,
		readinessPath: profile.readinessPath,
		readinessTimeoutMs: profile.readinessTimeoutMs,
		image: profile.image,
		writablePaths: profile.writablePaths,
		limits: profile.limits,
		// ER-05: changing a service image, a seed command, or the dependency policy must make the
		// live generation read as stale — those are exactly the fields where "restart to apply" is
		// the only honest answer, and leaving them out of the fingerprint would hide it.
		dependencies: profile.dependencies ?? null,
		services: profile.services ?? [],
		setup: profile.setup ?? null,
		// ER-06: flipping the WAN approval changes what may be shared, so the live
		// generation reads as stale and the operator sees the change landed.
		shareSafeForWan: profile.shareSafeForWan === true,
		env: [...plain, ...secrets],
	});
}

export function isKnownPreviewSchemaVersion(version: number | undefined): boolean {
	return (version ?? PREVIEW_PROFILE_SCHEMA_VERSION) === PREVIEW_PROFILE_SCHEMA_VERSION;
}
