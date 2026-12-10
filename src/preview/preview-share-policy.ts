// ER-06: the administrator network-sharing policy.
//
// Sharing extends the ER-02 gateway: an authorized operator publishes one ready
// generation to a configured *audience* for a bounded lifetime, and the edge
// identity policy authorizes the recipient. Everything in this module is
// deployment-owned administrative configuration — the same trust class as the
// gateway's DNS suffix and TLS material — and it fails closed exactly like them:
//
// * sharing is OFF unless every prerequisite resolves (opt-in, eligible
//   projects, at least one audience, an ingress shared secret, a lifetime bound);
// * every audience binds to an edge identity: a header the *trusted ingress*
//   injects (tailscale sidecar, oauth2-proxy, an SSO edge) plus an explicit list
//   of allowed identities. A URL alone therefore grants nothing — the recipient
//   still has to arrive authenticated through the edge, and the gateway refuses
//   any request whose edge proof is missing, duplicated, or unrecognized;
// * the ingress shared secret is what makes "trusted ingress path" enforceable:
//   a client that reaches the gateway directly (bypassing the edge) cannot
//   produce the secret, so its forged identity headers are worthless.
//
// Nothing here is logged: the ingress token and the audience identity values are
// credentials-adjacent, and the reasons this module reports name the *problem*,
// never a secret.

import { timingSafeEqual } from "node:crypto";

export const PREVIEW_SHARE_SETTINGS_ENV = {
	enabled: "KANBAN_PREVIEW_SHARE_ENABLED",
	projects: "KANBAN_PREVIEW_SHARE_PROJECTS",
	audiences: "KANBAN_PREVIEW_SHARE_AUDIENCES",
	ingressToken: "KANBAN_PREVIEW_SHARE_INGRESS_TOKEN",
	maxGrantMs: "KANBAN_PREVIEW_SHARE_MAX_GRANT_MS",
} as const;

/** The header the trusted ingress injects to prove the request crossed the edge. */
export const PREVIEW_SHARE_INGRESS_TOKEN_HEADER = "x-kanban-share-edge-token" as const;

/** One day by default; the operator may raise it to a week, never past that. */
export const DEFAULT_PREVIEW_SHARE_MAX_GRANT_MS = 24 * 60 * 60 * 1000;
export const MIN_PREVIEW_SHARE_MAX_GRANT_MS = 60 * 1000;
export const MAX_PREVIEW_SHARE_MAX_GRANT_MS = 7 * 24 * 60 * 60 * 1000;

/** Bounds so a misconfigured policy cannot grow state or match anything by accident. */
export const MAX_PREVIEW_SHARE_PROJECTS = 64;
export const MAX_PREVIEW_SHARE_AUDIENCES = 8;
export const MAX_PREVIEW_SHARE_IDENTITIES = 64;

/** Audience network classes. WAN is the internet-facing case the plan gates hardest. */
export const PREVIEW_SHARE_AUDIENCE_NETWORKS = ["lan", "tailnet", "wan"] as const;
export type PreviewShareAudienceNetwork = (typeof PREVIEW_SHARE_AUDIENCE_NETWORKS)[number];

export interface PreviewShareAudience {
	/** Stable slug used by the share/grant API; never changes the hostname. */
	id: string;
	/** Operator-facing label shown in the share dialog. */
	label: string;
	network: PreviewShareAudienceNetwork;
	/**
	 * The header the trusted ingress injects with the recipient's edge identity
	 * (a tailnet user, an SSO group member, ...). The gateway strips any
	 * client-supplied copy before reading it, and never forwards it upstream.
	 */
	identityHeader: string;
	/** Exact identity values admitted for this audience. Never empty, never `*`. */
	allowedIdentities: readonly string[];
}

export interface PreviewSharePolicy {
	/** True only when every prerequisite resolved; anything else disables sharing. */
	enabled: boolean;
	/** Why sharing is off, in one operator-facing sentence. Null when enabled. */
	disabledReason: string | null;
	/** Eligible projects: workspace ids and/or absolute workspace paths, as configured. */
	projects: readonly string[];
	audiences: readonly PreviewShareAudience[];
	/** The longest lifetime a grant may request; creation refuses above it. */
	maxGrantLifetimeMs: number;
	/** The shared secret the trusted ingress injects. Null when disabled. Never logged. */
	ingressToken: string | null;
}

const HEADER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const AUDIENCE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
/**
 * Header names the gateway or the proxy already own, or that a client would
 * naturally forge: an audience identity header may never collide with one, or
 * the "trusted ingress injected it" rule would have two writers.
 */
const FORBIDDEN_IDENTITY_HEADERS: ReadonlySet<string> = new Set([
	"cookie",
	"host",
	"origin",
	"referer",
	"authorization",
	"proxy-authorization",
	"forwarded",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-real-ip",
	"via",
	"connection",
	"upgrade",
	"te",
	PREVIEW_SHARE_INGRESS_TOKEN_HEADER,
]);

function readBoolean(value: string | undefined): boolean {
	const trimmed = value?.trim().toLowerCase();
	return trimmed === "1" || trimmed === "true" || trimmed === "yes" || trimmed === "on";
}

/** Timing-safe equality for the ingress secret (both sides are fixed-size here). */
function secretsEqual(a: string, b: string): boolean {
	const left = Buffer.from(a, "utf8");
	const right = Buffer.from(b, "utf8");
	if (left.length !== right.length) {
		return false;
	}
	return timingSafeEqual(left, right);
}

interface ParsedAudience {
	audience: PreviewShareAudience | null;
	issues: string[];
}

function parseAudience(raw: unknown, index: number): ParsedAudience {
	const where = `audiences[${index}]`;
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return { audience: null, issues: [`${where} is not an object.`] };
	}
	const record = raw as Record<string, unknown>;
	const issues: string[] = [];
	const id = typeof record.id === "string" ? record.id.trim() : "";
	if (!AUDIENCE_ID_PATTERN.test(id)) {
		issues.push(`${where}.id must be a lowercase slug (letters, digits, hyphens, ≤32 chars).`);
	}
	const label = typeof record.label === "string" ? record.label.trim() : "";
	if (label.length === 0 || label.length > 80) {
		issues.push(`${where}.label must be 1-80 characters.`);
	}
	const network = typeof record.network === "string" ? record.network : "";
	if (!PREVIEW_SHARE_AUDIENCE_NETWORKS.includes(network as PreviewShareAudienceNetwork)) {
		issues.push(`${where}.network must be one of ${PREVIEW_SHARE_AUDIENCE_NETWORKS.join(", ")}.`);
	}
	const identityHeader = typeof record.identityHeader === "string" ? record.identityHeader.trim().toLowerCase() : "";
	if (!HEADER_NAME_PATTERN.test(identityHeader)) {
		issues.push(`${where}.identityHeader must be a lowercase HTTP header name.`);
	} else if (FORBIDDEN_IDENTITY_HEADERS.has(identityHeader)) {
		issues.push(`${where}.identityHeader may not collide with a header the gateway or proxy owns.`);
	}
	const rawIdentities = Array.isArray(record.allowedIdentities) ? record.allowedIdentities : null;
	const allowedIdentities: string[] = [];
	if (rawIdentities === null || rawIdentities.length === 0) {
		issues.push(`${where}.allowedIdentities must be a non-empty list of exact identity values.`);
	} else if (rawIdentities.length > MAX_PREVIEW_SHARE_IDENTITIES) {
		issues.push(`${where}.allowedIdentities declares more than ${MAX_PREVIEW_SHARE_IDENTITIES} values.`);
	} else {
		for (const [identityIndex, entry] of rawIdentities.entries()) {
			const value = typeof entry === "string" ? entry.trim() : "";
			if (value.length === 0 || value.length > 200) {
				issues.push(`${where}.allowedIdentities[${identityIndex}] must be 1-200 characters.`);
				continue;
			}
			// A comma would be ambiguous: Node joins duplicate headers with ", ", and
			// the gateway refuses ambiguous identity headers rather than guess which
			// copy the edge injected. Control characters are refused the same way
			// (checked by code point, not by a regex, so no control character ever
			// appears in this module's source either).
			const hasControlCharacter = Array.from(value).some((character) => {
				const code = character.codePointAt(0) ?? 0;
				return code <= 0x1f || code === 0x7f;
			});
			if (value.includes(",") || hasControlCharacter) {
				issues.push(`${where}.allowedIdentities[${identityIndex}] may not contain commas or control characters.`);
				continue;
			}
			if (!allowedIdentities.includes(value)) {
				allowedIdentities.push(value);
			}
		}
	}
	if (issues.length > 0) {
		return { audience: null, issues };
	}
	return {
		audience: {
			id,
			label,
			network: network as PreviewShareAudienceNetwork,
			identityHeader,
			allowedIdentities,
		},
		issues: [],
	};
}

function parseProjects(raw: string | undefined): { projects: string[]; issues: string[] } {
	const entries = (raw ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	const issues: string[] = [];
	if (entries.length === 0) {
		issues.push(`${PREVIEW_SHARE_SETTINGS_ENV.projects} does not name any eligible project.`);
	}
	if (entries.length > MAX_PREVIEW_SHARE_PROJECTS) {
		issues.push(`${PREVIEW_SHARE_SETTINGS_ENV.projects} declares more than ${MAX_PREVIEW_SHARE_PROJECTS} projects.`);
	}
	for (const entry of entries) {
		// Entries are workspace ids or absolute paths; a relative path or a control
		// character would never match a real workspace and signals a typo.
		if (entry.includes("/") && !entry.startsWith("/")) {
			issues.push(`"${entry}" is not an absolute workspace path.`);
		}
		// Control characters only: spaces and non-ASCII characters are legal in a
		// workspace path ("My Projects", umlauts), and a path the operator can
		// actually have must never be refused by the character shape of its name.
		if (/\p{Cc}/u.test(entry)) {
			issues.push(`"${entry.slice(0, 40)}" contains control characters.`);
		}
	}
	return { projects: entries, issues };
}

function parseMaxGrantMs(raw: string | undefined): { value: number; issue: string | null } {
	if (raw === undefined || raw.trim().length === 0) {
		return { value: DEFAULT_PREVIEW_SHARE_MAX_GRANT_MS, issue: null };
	}
	const parsed = Number.parseInt(raw.trim(), 10);
	if (!Number.isFinite(parsed) || parsed < MIN_PREVIEW_SHARE_MAX_GRANT_MS || parsed > MAX_PREVIEW_SHARE_MAX_GRANT_MS) {
		return {
			value: DEFAULT_PREVIEW_SHARE_MAX_GRANT_MS,
			issue: `${PREVIEW_SHARE_SETTINGS_ENV.maxGrantMs} must be an integer number of milliseconds between ${MIN_PREVIEW_SHARE_MAX_GRANT_MS} and ${MAX_PREVIEW_SHARE_MAX_GRANT_MS}.`,
		};
	}
	return { value: parsed, issue: null };
}

export function resolvePreviewSharePolicy(env: NodeJS.ProcessEnv = process.env): PreviewSharePolicy {
	const problems: string[] = [];

	const projectResult = parseProjects(env[PREVIEW_SHARE_SETTINGS_ENV.projects]);
	problems.push(...projectResult.issues);

	let audiences: PreviewShareAudience[] = [];
	const audiencesRaw = env[PREVIEW_SHARE_SETTINGS_ENV.audiences]?.trim() ?? "";
	if (audiencesRaw.length === 0) {
		problems.push(`${PREVIEW_SHARE_SETTINGS_ENV.audiences} is not configured.`);
	} else {
		let parsed: unknown;
		try {
			parsed = JSON.parse(audiencesRaw);
		} catch {
			parsed = null;
			problems.push(`${PREVIEW_SHARE_SETTINGS_ENV.audiences} is not valid JSON.`);
		}
		if (parsed !== undefined && !Array.isArray(parsed)) {
			problems.push(`${PREVIEW_SHARE_SETTINGS_ENV.audiences} must be a JSON array of audiences.`);
		} else if (Array.isArray(parsed)) {
			if (parsed.length === 0) {
				problems.push(`${PREVIEW_SHARE_SETTINGS_ENV.audiences} declares no audiences.`);
			}
			if (parsed.length > MAX_PREVIEW_SHARE_AUDIENCES) {
				problems.push(
					`${PREVIEW_SHARE_SETTINGS_ENV.audiences} declares more than ${MAX_PREVIEW_SHARE_AUDIENCES} audiences.`,
				);
			}
			const seen = new Set<string>();
			parsed.forEach((entry, index) => {
				const result = parseAudience(entry, index);
				problems.push(...result.issues);
				if (result.audience) {
					if (seen.has(result.audience.id)) {
						problems.push(`audience id "${result.audience.id}" is declared more than once.`);
						return;
					}
					const headerOwner = audiences.find(
						(existing) => existing.identityHeader === result.audience?.identityHeader,
					);
					if (headerOwner) {
						problems.push(
							`audience "${result.audience.id}" and "${headerOwner.id}" share one identity header; each edge identity needs its own header.`,
						);
						return;
					}
					seen.add(result.audience.id);
					audiences = [...audiences, result.audience];
				}
			});
		}
	}

	const ingressToken = env[PREVIEW_SHARE_SETTINGS_ENV.ingressToken]?.trim() ?? "";
	if (ingressToken.length < 32) {
		problems.push(
			`${PREVIEW_SHARE_SETTINGS_ENV.ingressToken} must be a shared secret of at least 32 characters that only the trusted ingress knows.`,
		);
	}

	const maxGrant = parseMaxGrantMs(env[PREVIEW_SHARE_SETTINGS_ENV.maxGrantMs]);
	if (maxGrant.issue) {
		problems.push(maxGrant.issue);
	}

	if (!readBoolean(env[PREVIEW_SHARE_SETTINGS_ENV.enabled])) {
		// Not a "problem" — sharing off is the default. Reported separately so the
		// reason distinguishes "not enabled" from "misconfigured".
		const enabled = false;
		return {
			enabled,
			disabledReason: `Network sharing is not enabled (${PREVIEW_SHARE_SETTINGS_ENV.enabled} is not set). Previews stay reachable only through Kanban's gateway.`,
			projects: [],
			audiences: [],
			maxGrantLifetimeMs: maxGrant.value,
			ingressToken: null,
		};
	}

	const usable = problems.length === 0;
	return {
		enabled: usable,
		disabledReason: usable ? null : `Network sharing is disabled: ${problems.join(" ")}`,
		projects: usable ? projectResult.projects : [],
		audiences: usable ? audiences : [],
		maxGrantLifetimeMs: maxGrant.value,
		ingressToken: usable ? ingressToken : null,
	};
}

/**
 * Whether a workspace may share at all: the policy is enabled and the project is
 * on its list. Entries match a workspace id exactly or an absolute workspace
 * path exactly (both as the runtime reports them), so a typo is a refusal rather
 * than a guess.
 */
export function isWorkspaceShareEligible(
	policy: PreviewSharePolicy,
	workspace: { workspaceId: string; workspacePath?: string | null },
): boolean {
	if (!policy.enabled) {
		return false;
	}
	const workspaceId = workspace.workspaceId.trim();
	const workspacePath = workspace.workspacePath?.trim() ?? "";
	return policy.projects.some(
		(entry) => entry === workspaceId || (workspacePath.length > 0 && entry === workspacePath),
	);
}

export function findShareAudience(policy: PreviewSharePolicy, audienceId: string): PreviewShareAudience | null {
	const trimmed = audienceId.trim();
	return policy.audiences.find((audience) => audience.id === trimmed) ?? null;
}

/** Every header the proxy must strip before forwarding (edge proofs never reach task code). */
export function shareEdgeProofHeaderNames(policy: PreviewSharePolicy): readonly string[] {
	return [...policy.audiences.map((audience) => audience.identityHeader), PREVIEW_SHARE_INGRESS_TOKEN_HEADER];
}

export type PreviewShareEdgeAuthResult =
	| { ok: true }
	| { ok: false; reason: "missing-edge-proof" | "bad-edge-proof" | "identity-not-allowed" };

/**
 * Authenticate one request against the audience's edge identity policy.
 *
 * Two proofs are required, both injected by the *trusted ingress* and both
 * worthless to a client that reaches the gateway directly:
 *
 * 1. the shared ingress token (proves the request crossed the configured edge);
 * 2. the audience's identity header, exactly once, holding an allowed identity.
 *
 * Duplicate header values are refused rather than parsed: Node joins repeated
 * headers with `", "`, and an ambiguous value means either a forgery attempt or
 * a misconfigured edge — never a reason to admit the request.
 */
export function authenticateShareEdgeRequest(
	policy: PreviewSharePolicy,
	audience: PreviewShareAudience,
	headers: Record<string, string | string[] | undefined>,
): PreviewShareEdgeAuthResult {
	const tokenHeader = headers[PREVIEW_SHARE_INGRESS_TOKEN_HEADER];
	if (typeof tokenHeader !== "string" || tokenHeader.length === 0) {
		return { ok: false, reason: "missing-edge-proof" };
	}
	if (policy.ingressToken === null || !secretsEqual(tokenHeader, policy.ingressToken)) {
		return { ok: false, reason: "bad-edge-proof" };
	}
	const identity = headers[audience.identityHeader];
	if (typeof identity !== "string" || identity.length === 0) {
		return { ok: false, reason: "missing-edge-proof" };
	}
	if (identity.includes(",")) {
		// Ambiguous (duplicate) header: refuse instead of guessing which copy is real.
		return { ok: false, reason: "bad-edge-proof" };
	}
	const value = identity.trim();
	if (!audience.allowedIdentities.includes(value)) {
		return { ok: false, reason: "identity-not-allowed" };
	}
	return { ok: true };
}

/** The audience list the share dialog shows (never the identity policy itself). */
export function shareAudienceSummaries(
	policy: PreviewSharePolicy,
): { id: string; label: string; network: PreviewShareAudienceNetwork }[] {
	return policy.audiences.map((audience) => ({ id: audience.id, label: audience.label, network: audience.network }));
}
