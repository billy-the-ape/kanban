// ER-03: the rules behind the Preview pane, kept free of React and of the DOM.
//
// Everything here answers a question the *pane* has to answer honestly: is a
// launch possible right now and why not, what does the current status mean in
// one line, which fields of the effective profile came from the task override,
// and what may an embedded preview be allowed to ask the browser for. Keeping it
// pure means each rule has a direct unit test instead of only a component that
// happens to render it, and the settings surface can share the same field
// descriptions as the pane instead of restating the profile shape.

import type {
	RuntimePreviewDependencyStatus,
	RuntimePreviewEffectiveProfile,
	RuntimePreviewIssue,
	RuntimePreviewProfile,
	RuntimePreviewState,
	RuntimePreviewStatusResponse,
	RuntimePreviewTaskOverride,
} from "@/runtime/types";

/**
 * The embedded preview is the task's own dev server on its own HTTPS origin, so
 * the wrapper gives it exactly what a browser app needs to run and nothing else.
 *
 * `allow-same-origin` is *required*, not a convenience: without it the frame gets
 * an opaque origin, so the app's own `localStorage`/`indexedDB` throw and the
 * WebSocket handshake a dev server needs for HMR carries `Origin: null`, which
 * the gateway refuses (ER-02 refuses every non-empty Origin that is not that
 * preview's own). Board storage stays invisible because the preview is a distinct
 * origin with host-only cookies, which is the boundary ER-02 was built on — the
 * sandbox is not what provides it.
 *
 * Deliberately absent: top-level navigation (a task's page can never move the
 * board), popups, pointer/keyboard lock, screen orientation lock, and downloads.
 */
export const PREVIEW_FRAME_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-modals";

/**
 * Permissions Policy for the frame. Features whose default allowlist already
 * covers the frame's own origin are named explicitly so a future default cannot
 * silently widen what a task's page may reach, and every device- or
 * presence-shaped capability is denied outright: a dev server has no legitimate
 * use for a camera, a microphone, geolocation, Bluetooth, or the top frame.
 */
export const PREVIEW_FRAME_ALLOW = [
	"clipboard-write=self",
	"fullscreen=self",
	"autoplay=self",
	"clipboard-read=()",
	"camera=()",
	"microphone=()",
	"display-capture=()",
	"geolocation=()",
	"hid=()",
	"serial=()",
	"usb=()",
	"bluetooth=()",
	"wake-lock=()",
	"idle-detection=()",
	"compute-pressure=()",
	"xr-spatial-tracking=()",
	"top-navigation=()",
].join("; ");

/** A state the lifecycle leaves on its own, so the pane keeps asking. */
const TRANSITIONAL_PREVIEW_STATES: readonly RuntimePreviewState[] = ["starting", "stopping"];

/** Statuses worth a faster poll than an idle preview. */
export const PREVIEW_ACTIVE_POLL_INTERVAL_MS = 1_500;

const STATE_LABELS: Record<RuntimePreviewState, string> = {
	absent: "Stopped",
	stopped: "Stopped",
	starting: "Starting",
	ready: "Running",
	stopping: "Stopping",
	failed: "Failed",
};

/**
 * One line per launch stage, from the operator's side. The stage itself is
 * redacted server-side (never a path, command line, or environment), so this is
 * the only place a launch is described in words.
 */
const STAGE_LABELS: Record<string, string> = {
	idle: "Idle",
	validated: "Validated the environment profile",
	worktree_ready: "Prepared the task worktree",
	mounts_planned: "Planned the mounts",
	secrets_resolved: "Resolved the development secrets",
	// ER-05 stages. Each one is a phase the operator can wait on for tens of seconds, so each gets a
	// sentence of its own: "Started the environment" while a migration is running would describe a
	// step that has not happened yet, and a launch that looks stuck is only honest when the pane says
	// which step it is stuck on.
	dependencies_preparing: "Preparing dependencies",
	dependencies_ready: "Dependencies ready",
	services_starting: "Starting the dev services",
	services_ready: "Services ready",
	migrating: "Running migrations",
	seeding: "Seeding test data",
	container_starting: "Started the environment",
	readiness_waiting: "Waiting for the app to answer",
	ready: "Serving the app",
	stopping: "Stopping",
	stopped: "Stopped",
	failed: "Failed",
};

export interface PreviewStateTone {
	label: string;
	/** Tailwind text color class for the status dot/label. */
	className: string;
}

export function describePreviewState(state: RuntimePreviewState): PreviewStateTone {
	switch (state) {
		case "starting":
		case "stopping":
			return { label: STATE_LABELS[state], className: "text-status-gold" };
		case "ready":
			return { label: STATE_LABELS[state], className: "text-status-green" };
		case "failed":
			return { label: STATE_LABELS[state], className: "text-status-red" };
		default:
			return { label: STATE_LABELS[state], className: "text-text-secondary" };
	}
}

export function isTransientPreviewState(state: RuntimePreviewState | undefined): boolean {
	return state !== undefined && TRANSITIONAL_PREVIEW_STATES.includes(state);
}

/** A live generation the operator can talk to (Stop/Restart/Reload/Open apply). */
export function isPreviewGenerationLive(status: RuntimePreviewStatusResponse | null): boolean {
	if (!status) {
		return false;
	}
	return status.state === "ready" || status.state === "starting" || status.state === "stopping";
}

/**
 * Why an explicit Start would be refused right now, or null when it would run.
 *
 * The runtime already computes the honest reasons (`blockers` for worktree and
 * eligibility, `profileIssues` for the profile) and a disabled action that
 * invents its own reason is worse than one that quotes the runtime. A pane whose
 * read failed is *not* a reason to pretend the environment is unstartable, so it
 * reports that the check is unavailable instead.
 */
export function previewStartDisabledReason(status: RuntimePreviewStatusResponse | null | undefined): string | null {
	if (status === undefined) {
		return "Checking the preview environment…";
	}
	if (status === null) {
		return "The preview environment status could not be read.";
	}
	if (!status.ok) {
		return status.error ?? "The preview environment status could not be read.";
	}
	if (!status.featureEnabled) {
		return "Preview is off on this host: no preview runner is configured.";
	}
	if (status.profileIssues.length > 0) {
		return status.profileIssues[0]?.message ?? "The preview profile is not valid.";
	}
	if (status.blockers.length > 0) {
		return status.blockers[0] ?? "This task cannot start a preview environment yet.";
	}
	return null;
}

/** True when there is something to Stop (as opposed to nothing launched). */
export function previewMayBeStopped(status: RuntimePreviewStatusResponse | null): boolean {
	if (!status) {
		return false;
	}
	return isTransientPreviewState(status.state) || status.state === "ready";
}

/**
 * What Stop/Restart mean for the current generation. A Stop during startup is the
 * documented cancel: the lifecycle aborts the in-flight launch rather than
 * queueing behind it.
 */
export function previewStopLabel(status: RuntimePreviewStatusResponse | null): string {
	return status?.state === "starting" ? "Cancel startup" : "Stop environment";
}

export function describePreviewStage(status: RuntimePreviewStatusResponse | null): string | null {
	if (!status) {
		return null;
	}
	return STAGE_LABELS[status.stage] ?? null;
}

/**
 * The URL the frame shows (and the home control points at): the generation's
 * gateway origin plus the profile's entry path. Reads never reserve an origin, so
 * a null gateway URL is a real answer with a reason (`gatewayError`) rather than
 * something to guess at. Home agrees with the gateway's own bootstrap redirect so
 * the control never "resets" the app to a different page than the one it opened
 * on.
 */
export function previewFrameUrl(
	status: Pick<RuntimePreviewStatusResponse, "gatewayUrl" | "entryPath"> | null,
): string | null {
	if (!status?.gatewayUrl) {
		return null;
	}
	const entryPath = status.entryPath?.startsWith("/") ? status.entryPath : "/";
	return `${status.gatewayUrl}${entryPath === "/" ? "" : entryPath}`;
}

/**
 * The host shown next to the frame. Only ever the origin's host (no path, query,
 * or grant), and an unparsable value is reported as-is rather than thrown, because
 * this line is a label and a crash here would take the frame down with it.
 */
export function describePreviewHost(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return "the preview origin";
	}
}

/** One entry of the effective (merged) environment, as the runtime reports it. */
export interface PreviewEffectiveEnvEntry {
	readonly name: string;
	readonly kind: "plain" | "secret_ref";
	readonly value: string | null;
	readonly secretRef: string | null;
	readonly resolved: boolean;
}

/**
 * The masked one-line description of an environment entry. A resolved secret
 * value never reaches the browser at all (`RuntimePreviewEffectiveProfile`
 * carries `secretRef` and `value: null` for those), so this is a *reference*
 * display, and an entry the runtime could not resolve says so instead of
 * rendering as an empty value.
 */
/**
 * A validation issue as the operator can act on it: `field: message`.
 *
 * Refused saves answer `ok: false` with `issues` and frequently **no** `error` (that is how
 * `saveTaskOverride` and `saveProjectProfile` report validation), so a notice built from
 * `error` alone announces a refusal without ever naming what to fix.
 */
export function previewIssueLines(issues: RuntimePreviewIssue[]): string[] {
	return issues.map((issue) => `${issue.field}: ${issue.message}`);
}

export function describePreviewEnvEntry(entry: PreviewEffectiveEnvEntry): {
	text: string;
	secret: boolean;
	unresolved: boolean;
} {
	if (entry.kind === "secret_ref") {
		return {
			text: entry.secretRef === null ? "secret reference (unreadable)" : `secret reference ${entry.secretRef}`,
			secret: true,
			unresolved: !entry.resolved,
		};
	}
	return { text: entry.value ?? "", secret: false, unresolved: false };
}

/** Every per-task override field the pane or settings surface can label. */
export const PREVIEW_OVERRIDE_FIELDS = [
	"enabled",
	"directory",
	"command",
	"args",
	"applicationPort",
	"entryPath",
	"readinessPath",
	"readinessTimeoutMs",
	"writablePaths",
	"env",
] as const satisfies readonly (keyof RuntimePreviewTaskOverride)[];

export type PreviewOverrideField = (typeof PREVIEW_OVERRIDE_FIELDS)[number];

const OVERRIDE_FIELD_LABELS: Record<PreviewOverrideField, string> = {
	enabled: "Enabled",
	directory: "Working directory",
	command: "Start command",
	args: "Arguments",
	applicationPort: "Application port",
	entryPath: "Entry path",
	readinessPath: "Readiness path",
	readinessTimeoutMs: "Readiness timeout",
	writablePaths: "Writable paths",
	env: "Development environment",
};

export function previewOverrideFieldLabel(field: PreviewOverrideField): string {
	return OVERRIDE_FIELD_LABELS[field];
}

/**
 * A field counts as overridden only when the operator actually set it. `args: []`
 * over an inherited non-empty list is an explicit empty choice, so an empty array
 * is still a value; `undefined` is the only "inherited" answer.
 */
export function isPreviewFieldOverridden(
	override: RuntimePreviewTaskOverride | null,
	field: PreviewOverrideField,
): boolean {
	if (!override) {
		return false;
	}
	return override[field] !== undefined;
}

export function listOverriddenPreviewFields(override: RuntimePreviewTaskOverride | null): PreviewOverrideField[] {
	if (!override) {
		return [];
	}
	return PREVIEW_OVERRIDE_FIELDS.filter((field) => isPreviewFieldOverridden(override, field));
}

/** Human summary of what a task overrides, for the "Overridden: …" line. */
export function summarizePreviewOverride(override: RuntimePreviewTaskOverride | null): string | null {
	const fields = listOverriddenPreviewFields(override);
	if (fields.length === 0) {
		return null;
	}
	return fields.map((field) => OVERRIDE_FIELD_LABELS[field]).join(", ");
}

/** `undefined` means inherited; an empty array means "explicitly none". */
export function clearPreviewOverrideField(
	override: RuntimePreviewTaskOverride | null,
	field: PreviewOverrideField,
): RuntimePreviewTaskOverride | null {
	if (!override) {
		return null;
	}
	const next: RuntimePreviewTaskOverride = { ...override };
	delete next[field];
	return isPreviewOverrideEmpty(next) ? null : next;
}

export function isPreviewOverrideEmpty(override: RuntimePreviewTaskOverride | null | undefined): boolean {
	return summarizePreviewOverride(override ?? null) === null;
}

/**
 * The values a launch would use, so an empty field can show what it inherits
 * instead of a placeholder that could be mistaken for the current value.
 */
export function previewInheritedValues(
	effective: RuntimePreviewEffectiveProfile | null,
): Record<PreviewOverrideField, string> {
	return {
		enabled: effective ? (effective.enabled ? "On" : "Off") : "Off",
		directory: effective?.directory ?? ".",
		command: effective?.command ?? "",
		args: (effective?.args ?? []).join(" "),
		applicationPort: effective ? String(effective.applicationPort) : "",
		entryPath: effective?.entryPath ?? "/",
		readinessPath: effective?.readinessPath ?? "/",
		readinessTimeoutMs: effective ? String(effective.readinessTimeoutMs) : "",
		writablePaths: (effective?.writablePaths ?? []).join(", "),
		env: effective ? String(effective.env.length) : "0",
	};
}

/** The stored project profile's own values, for the settings section's notes. */
export function previewProfileFieldNote(profile: RuntimePreviewProfile | null): string {
	if (!profile) {
		return "This project has no preview profile, so every task falls back to the documented defaults and Preview stays off until an image is set.";
	}
	if (!profile.enabled) {
		return "The project profile exists but is disabled, so no task can start an environment until it is turned on here or overridden per task.";
	}
	return "The project profile applies to every task that does not override it, and a live environment only picks it up on an explicit Restart.";
}

// --- ER-05: dependencies, services, and retained data ----------------------

/**
 * What each dependency outcome means, in the operator's terms.
 *
 * The distinction the plan asks the pane to make is between *warm* and *cold*, and only the runtime
 * knows which happened: a launch that restored a snapshot and a launch that ran an install look
 * identical from the outside for the first minute of either.
 */
const DEPENDENCY_SOURCE_LABELS: Record<RuntimePreviewDependencyStatus["source"], string> = {
	cache: "restored from the cache",
	install: "installed",
	"already-present": "already installed in the worktree",
	skipped: "skipped",
	failed: "failed",
	off: "preparation off",
	unprepared: "not prepared",
};

export function describePreviewDependencySource(source: RuntimePreviewDependencyStatus["source"]): string {
	return DEPENDENCY_SOURCE_LABELS[source];
}

/** One line per prepared root: `web-ui — restored from the cache (0.9s)`, or `web-ui — already installed in the worktree` when the runtime reports no detail. */
export function previewDependencyLines(status: RuntimePreviewStatusResponse | null): string[] {
	return (status?.dependencies ?? []).map((unit) => {
		// The source label is unconditional: `already-present` units always carry a null detail, so
		// gating the label on it would render those rows as the bare root name — indistinguishable
		// from "not prepared" — instead of saying what the runtime actually reported.
		const detail = unit.detail ? ` (${unit.detail})` : "";
		return `${unit.root} — ${describePreviewDependencySource(unit.source)}${detail}`;
	});
}

/** One line per sidecar: `postgres — ready (kanban-preview-vol-… , retained)`. */
export function previewServiceLines(status: RuntimePreviewStatusResponse | null): string[] {
	return (status?.services ?? []).map((service) => {
		const detail = service.detail ? ` (${service.detail})` : "";
		return `${service.id} — ${service.state}${detail}`;
	});
}

export type PreviewLaunchState = "warm" | "cold" | "neutral";

export interface PreviewLaunchSummary {
	/**
	 * "warm" only when at least one root came from the cache and none was installed, skipped, off,
	 * failed or unprepared; "cold" only when something was actually installed; otherwise "neutral".
	 */
	state: PreviewLaunchState;
	/** The cache/service sentence in one line, or null when there is nothing to report. */
	line: string | null;
}

/**
 * The warm/cold sentence the plan's acceptance criteria are judged by.
 *
 * "Warm" is a claim about the *cache*, so it is built only from what the runtime reported about the
 * cache: a root that was already present in the worktree, or that had to be installed, is not a cache
 * hit, and calling it one would let the pane assert something the launch never did.
 */
export function summarizePreviewLaunch(status: RuntimePreviewStatusResponse | null): PreviewLaunchSummary | null {
	const units = status?.dependencies ?? [];
	if (units.length === 0) {
		return null;
	}
	const count = (source: RuntimePreviewDependencyStatus["source"]): number =>
		units.filter((unit) => unit.source === source).length;
	const restored = count("cache");
	const installed = count("install");
	const alreadyPresent = count("already-present");
	const notPrepared = count("skipped") + count("off") + count("failed") + count("unprepared");

	// The label must not state what the launch never did. Calling an all-`already-present` launch
	// "cold" ("something was installed") is false, and calling a `[cache, skipped]` launch "warm …
	// with no install and no download" hides that a root was not prepared. So: cold only when
	// something was actually installed; warm only when at least one root came from the cache and
	// nothing was installed, skipped, off, failed or unprepared; neutral otherwise.
	let state: PreviewLaunchState;
	if (installed > 0) {
		state = "cold";
	} else if (restored > 0 && notPrepared === 0) {
		state = "warm";
	} else {
		state = "neutral";
	}

	const parts = [`${restored}/${units.length} root(s) from the cache`];
	if (installed > 0) {
		parts.push(`${installed} installed`);
	}
	if (alreadyPresent > 0) {
		parts.push(`${alreadyPresent} already present`);
	}
	if (notPrepared > 0) {
		parts.push(`${notPrepared} not prepared`);
	}
	return { state, line: parts.join(", ") };
}

/** Retained data is only worth a control when there is some, and only resettable while stopped. */
export function previewMayResetData(status: RuntimePreviewStatusResponse | null | undefined): boolean {
	if (!status) {
		return false;
	}
	if (status.retainedQuotaMb === null || status.retainedQuotaMb <= 0) {
		return false;
	}
	return status.state === "stopped" || status.state === "failed" || status.state === "absent";
}

/** Why the reset control is unavailable, in the runtime's terms rather than a guess. */
export function previewResetDisabledReason(status: RuntimePreviewStatusResponse | null | undefined): string | null {
	if (!status) {
		return "No preview status yet.";
	}
	if (status.retainedQuotaMb === null || status.retainedQuotaMb <= 0) {
		return "This environment declares no retained service data, so stopping it already discards everything.";
	}
	if (!previewMayResetData(status)) {
		return "Stop the environment first: an app connected to a database that vanishes underneath it reads as a broken app, not as a reset.";
	}
	return null;
}
