// ER-04: which dev-server origins the runtime treats as its own front end.
//
// In `npm run dev:full` the browser's origin is the Vite dev server and the Kanban runtime sits
// behind it at a different port, so `evaluateCors` has always had to admit the dev server as a
// special case. That special case was hard-coded to port 4173 — Kanban's own default — which is
// exactly wrong for a second Kanban: a preview launches the same two processes on the *preview*
// ports (every task uses the same private ports inside its own container network), so the inner
// runtime would answer `Origin not allowed.` to its own front end and the framed app would load
// an empty board with a 403 on every tRPC call.
//
// This module is the preview-only configuration for that. It is only consulted in development
// (the shipped app is served by the runtime itself, so its origin *is* the allowed origin), the
// list must be exact origins rather than patterns or wildcards, and a profile cannot carry it:
// `KANBAN_` is a reserved preview environment prefix, so only the launcher the operator approved
// can set it — never a per-task override.
/** Kanban's default Vite dev-server port — the historical `dev:full` front end. */
export const DEFAULT_KANBAN_WEB_UI_PORT = 4173;

export const KANBAN_DEV_SERVER_ORIGINS_ENV = "KANBAN_DEV_SERVER_ORIGINS";
/** Historical default, kept as the fallback so `dev:full` needs no new variable. */
export const LEGACY_DEV_SERVER_ORIGINS: readonly string[] = [
	`http://localhost:${DEFAULT_KANBAN_WEB_UI_PORT}`,
	`http://127.0.0.1:${DEFAULT_KANBAN_WEB_UI_PORT}`,
];

export interface DevServerOriginsParse {
	/** Exact origins, in the order they were declared, deduplicated. */
	origins: string[];
	/** Entries that were dropped: never silently, because the symptom is a 403 on every call. */
	invalid: string[];
}

/**
 * Parse one `KANBAN_DEV_SERVER_ORIGINS` value. Only `http:`/`https:` origins with a host and no
 * path, query, fragment, or credentials are accepted: an entry such as `http://evil.example/x`
 * would otherwise widen the board's CORS allow list from a string a caller controls, and `*` has
 * no meaning here by design.
 */
export function parseDevServerOrigins(raw: string | null | undefined): DevServerOriginsParse {
	const origins: string[] = [];
	const invalid: string[] = [];
	for (const entry of (raw ?? "").split(",")) {
		const value = entry.trim();
		if (value.length === 0) {
			continue;
		}
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			invalid.push(value);
			continue;
		}
		const pathIsRoot = url.pathname === "" || url.pathname === "/";
		if (
			(url.protocol !== "http:" && url.protocol !== "https:") ||
			url.hostname.length === 0 ||
			url.username.length > 0 ||
			url.password.length > 0 ||
			!pathIsRoot ||
			url.search.length > 0 ||
			url.hash.length > 0
		) {
			invalid.push(value);
			continue;
		}
		const origin = url.origin;
		if (!origins.includes(origin)) {
			origins.push(origin);
		}
	}
	return { origins, invalid };
}

/**
 * The origins allowed to act as this runtime's front end. Empty when the value is unset outside
 * development: a production board trusts its own origin only, which is the pre-ER-04 behavior.
 */
export function getDevServerOrigins(
	env: Record<string, string | undefined> = process.env,
	isDevelopment = env.NODE_ENV === "development",
): string[] {
	if (!isDevelopment) {
		return [];
	}
	const configured = env[KANBAN_DEV_SERVER_ORIGINS_ENV];
	if (typeof configured === "string" && configured.trim().length > 0) {
		return parseDevServerOrigins(configured).origins;
	}
	return [...LEGACY_DEV_SERVER_ORIGINS];
}

/** Whether `origin` is one of the accepted front-end origins. */
export function isDevServerOrigin(
	origin: string | null | undefined,
	env: Record<string, string | undefined> = process.env,
): boolean {
	if (!origin) {
		return false;
	}
	return getDevServerOrigins(env).includes(origin);
}

/**
 * The `host[:port]` forms of the same list, for the Host gate. Vite's proxy rewrites `Host` to the
 * runtime's own authority, so this is the belt to `isDevServerOrigin`'s braces: a front end that
 * forwards the authority it was addressed by still reaches a runtime that knows that name.
 */
export function getDevServerHosts(env: Record<string, string | undefined> = process.env): string[] {
	const hosts: string[] = [];
	for (const origin of getDevServerOrigins(env)) {
		try {
			const url = new URL(origin);
			hosts.push(`${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`);
		} catch {
			// `getDevServerOrigins` already refused anything unparseable.
		}
	}
	return hosts;
}
