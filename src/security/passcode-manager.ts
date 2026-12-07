/**
 * Passcode manager for remotely-hosted Kanban instances.
 *
 * Security properties:
 * - Passcode is generated via crypto.randomBytes — cryptographically secure.
 * - Passcode lives in-memory only — never written to disk, never in env vars.
 * - Each process has its own independent passcode.
 * - Comparison uses crypto.timingSafeEqual to prevent timing attacks.
 * - Sessions are random tokens stored in-memory with TTL metadata.
 * - Rate limiting: 5 failed attempts triggers a 30-second lockout.
 * - Passcode is NEVER returned in any response, log, or error message.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";

const PASSCODE_LENGTH = 8;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const RATE_LIMIT_MAX_ATTEMPTS = 5;
const RATE_LIMIT_LOCKOUT_MS = 30 * 1000; // 30 seconds

interface PasscodeState {
	value: string;
	issuedAt: number;
}

interface SessionEntry {
	issuedAt: number;
}

interface RateLimitEntry {
	attempts: number;
	lockedUntil: number | null;
}

const INTERNAL_TOKEN_ENV = "KANBAN_INTERNAL_AUTH_TOKEN";

// ── Session cookie names ────────────────────────────────────────────────
// A plain `kanban_session` is what the local (http) board has always issued and
// what existing tests/clients send. Over HTTPS the gate issues the `__Host-`
// prefixed name instead: the prefix makes the browser reject any attempt by a
// *sibling* host (a preview origin on the same registrable domain) to set or
// overwrite that cookie, so the board's session cannot be injected from the
// preview side at all. Over TLS the prefixed name is also the only name the
// gate *reads*: same-site JavaScript can still append a plain
// `kanban_session` for the parent domain (`document.cookie =
// "kanban_session=x; Domain=<parent>"` — no response header involved, so the
// gateway's `Set-Cookie` Domain-stripping cannot see it), and treating such a
// stray value as a credential worth disambiguating would turn that script into
// a permanent 401 lockout. A TLS upgrade therefore costs one re-login, and the
// login response expires any stale unprefixed cookie so nothing ambiguous is
// left in the jar. `extractSessionTokenFromCookie` implements both modes.
export const SESSION_COOKIE_NAME = "kanban_session" as const;
export const HOST_SESSION_COOKIE_NAME = "__Host-kanban_session" as const;
/** Every session cookie name the gate reads over plain HTTP; differing values across them read as unauthenticated. Over TLS only the `__Host-` name is read. */
export const SESSION_COOKIE_NAMES: readonly string[] = [HOST_SESSION_COOKIE_NAME, SESSION_COOKIE_NAME];

/** The name to *issue*: `__Host-` only exists over HTTPS (it requires Secure). */
export function sessionCookieNameFor(isTls: boolean): string {
	return isTls ? HOST_SESSION_COOKIE_NAME : SESSION_COOKIE_NAME;
}

let passcodeState: PasscodeState | null = null;
let passcodeEnabled = true;
let internalAuthToken: string | null = null;

const sessions = new Map<string, SessionEntry>();
const rateLimitByIp = new Map<string, RateLimitEntry>();

function generateRandomPasscode(): string {
	// Exclude visually ambiguous chars: 0/O, 1/I/l
	const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
	let result = "";
	while (result.length < PASSCODE_LENGTH) {
		const bytes = randomBytes(PASSCODE_LENGTH * 2);
		for (let i = 0; i < bytes.length && result.length < PASSCODE_LENGTH; i++) {
			const byte = bytes[i];
			if (byte === undefined) continue;
			// Rejection sampling to avoid modulo bias
			if (byte < chars.length * Math.floor(256 / chars.length)) {
				result += chars[byte % chars.length];
			}
		}
	}
	return result;
}

/**
 * Generate a new passcode. Called once at server startup when remote mode is active.
 * Returns the plaintext passcode for console display ONLY.
 */
export function generatePasscode(): string {
	const value = generateRandomPasscode();
	passcodeState = { value, issuedAt: Date.now() };
	passcodeEnabled = true;
	return value;
}

/** Disable passcode enforcement (--no-passcode flag). */
export function disablePasscode(): void {
	passcodeEnabled = false;
	passcodeState = null;
}

/** Whether passcode enforcement is currently active. */
export function isPasscodeEnabled(): boolean {
	return passcodeEnabled;
}

/**
 * Revoke the current passcode and generate a new one.
 * Returns the new plaintext passcode for display.
 */
export function revokeAndRegeneratePasscode(): string {
	sessions.clear();
	rateLimitByIp.clear();
	return generatePasscode();
}

/**
 * Validate a submitted passcode. Uses timing-safe comparison.
 */
export function validatePasscode(submitted: string): boolean {
	if (!passcodeEnabled || !passcodeState) return false;
	if (typeof submitted !== "string" || submitted.length === 0) return false;

	const expectedBuf = Buffer.from(passcodeState.value, "utf8");
	const submittedPadded = Buffer.alloc(expectedBuf.length, 0);
	const submittedBuf = Buffer.from(submitted, "utf8");
	submittedBuf.copy(submittedPadded, 0, 0, Math.min(submittedBuf.length, submittedPadded.length));

	const lengthMatch = submittedBuf.length === expectedBuf.length;
	const bytesMatch = timingSafeEqual(submittedPadded, expectedBuf);
	return lengthMatch && bytesMatch;
}

/** Issue a new session token after successful passcode verification. */
export function issueSession(): string {
	const token = randomBytes(32).toString("hex");
	sessions.set(token, { issuedAt: Date.now() });
	return token;
}

/** Validate a session token. Returns true if valid and not expired. */
export function validateSession(token: string): boolean {
	const entry = sessions.get(token);
	if (!entry) return false;
	if (Date.now() - entry.issuedAt > SESSION_TTL_MS) {
		sessions.delete(token);
		return false;
	}
	return true;
}

/**
 * Extract the session token from a Cookie header.
 *
 * `isTls` — the request arrived over HTTPS — narrows the read to the
 * `__Host-`-prefixed cookie. A sibling on the same registrable domain cannot
 * set that name (the browser refuses a prefixed cookie with `Domain`,
 * `Path` other than `/`, or no `Secure`), but it *can* append a plain
 * `kanban_session` via `document.cookie` with `Domain=<parent>`; reading the
 * unprefixed name over TLS would let that stray value either shadow a real
 * session or poison the ambiguity check into a 401 lockout. On plain HTTP both
 * names are still read, since the prefix cannot exist without `Secure`.
 */
export function extractSessionTokenFromCookie(cookieHeader: string | undefined, isTls = false): string | null {
	if (!cookieHeader) return null;
	const trustedNames = isTls ? [HOST_SESSION_COOKIE_NAME] : SESSION_COOKIE_NAMES;
	const found: string[] = [];
	for (const part of cookieHeader.split(";")) {
		const trimmed = part.trim();
		for (const name of trustedNames) {
			if (trimmed.startsWith(`${name}=`)) {
				const value = trimmed.slice(name.length + 1).trim();
				if (value.length > 0) {
					found.push(value);
				}
			}
		}
	}
	if (found.length === 0) return null;
	// Cookie-tossing resistance (plain-HTTP lane, where both names are read). A
	// sibling domain that shares the registrable domain can append a *second*
	// session cookie of its own choosing; picking one of the two by order would
	// let the injection decide which value the gate tests (and an attacker who
	// can name the cookie can always name the first one the browser sends).
	// Ambiguity is therefore answered as unauthenticated — the documented
	// guidance for prefix-hardened sessions — and the user re-verifies.
	if (new Set(found).size > 1) return null;
	return found[0] ?? null;
}

export interface RateLimitResult {
	allowed: boolean;
	lockedUntilMs: number | null;
	attemptsRemaining: number;
}

/** Check rate limit for a given IP address before a passcode attempt. */
export function checkRateLimit(ip: string): RateLimitResult {
	const now = Date.now();
	let entry = rateLimitByIp.get(ip);
	if (!entry) {
		entry = { attempts: 0, lockedUntil: null };
		rateLimitByIp.set(ip, entry);
	}
	if (entry.lockedUntil !== null && now >= entry.lockedUntil) {
		entry.attempts = 0;
		entry.lockedUntil = null;
	}
	if (entry.lockedUntil !== null) {
		return { allowed: false, lockedUntilMs: entry.lockedUntil, attemptsRemaining: 0 };
	}
	return {
		allowed: true,
		lockedUntilMs: null,
		attemptsRemaining: Math.max(0, RATE_LIMIT_MAX_ATTEMPTS - entry.attempts),
	};
}

/** Record a failed passcode attempt for rate limiting. */
export function recordFailedAttempt(ip: string): void {
	const now = Date.now();
	let entry = rateLimitByIp.get(ip);
	if (!entry) {
		entry = { attempts: 0, lockedUntil: null };
		rateLimitByIp.set(ip, entry);
	}
	entry.attempts += 1;
	if (entry.attempts >= RATE_LIMIT_MAX_ATTEMPTS) {
		entry.lockedUntil = now + RATE_LIMIT_LOCKOUT_MS;
	}
}

/** Clear rate limit for a given IP after a successful verification. */
export function clearRateLimit(ip: string): void {
	rateLimitByIp.delete(ip);
}

// ── Internal CLI auth token ──────────────────────────────────────────────
// A separate bearer token used by CLI sub-processes (hooks ingest, task
// commands) to authenticate against the runtime server without the
// browser-facing passcode flow.  The token is:
//   • Generated once alongside the passcode (or when explicitly requested).
//   • Stored in-memory AND propagated via the KANBAN_INTERNAL_AUTH_TOKEN env
//     var so that child processes (spawned terminals, detached hook commands)
//     inherit it automatically.
//   • Never exposed to browser clients.

/**
 * Generate (or regenerate) the internal CLI auth token.
 * Called by the server at startup when remote-mode passcode is active.
 * The token is stored in-memory and written to `process.env` so that
 * child processes inherit it.
 */
export function generateInternalToken(): string {
	const token = randomBytes(32).toString("hex");
	internalAuthToken = token;
	process.env[INTERNAL_TOKEN_ENV] = token;
	return token;
}

/**
 * Return the current internal token, reading from the env var if needed
 * (this covers CLI sub-processes that were spawned by the server).
 */
export function getInternalToken(): string | null {
	return internalAuthToken ?? process.env[INTERNAL_TOKEN_ENV]?.trim() ?? null;
}

/**
 * Validate an internal bearer token.  Uses timing-safe comparison.
 * Returns `true` if the submitted token matches the active internal token.
 */
export function validateInternalToken(submitted: string): boolean {
	const expected = internalAuthToken;
	if (!expected) return false;
	if (typeof submitted !== "string" || submitted.length === 0) return false;

	const expectedBuf = Buffer.from(expected, "utf8");
	const submittedBuf = Buffer.from(submitted, "utf8");
	if (expectedBuf.length !== submittedBuf.length) return false;

	return timingSafeEqual(submittedBuf, expectedBuf);
}

/**
 * Extract a bearer token from an Authorization header value.
 * Returns the raw token string or `null` if the header is absent / malformed.
 */
export function extractBearerToken(authorizationHeader: string | undefined): string | null {
	if (!authorizationHeader) return null;
	const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader);
	return match?.[1] ?? null;
}

/** Name of the env var used to propagate the internal token to child processes. */
export { INTERNAL_TOKEN_ENV };
