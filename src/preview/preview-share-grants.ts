// ER-06: the share grant store.
//
// A share grant binds one preview *generation* to one configured audience for a
// bounded lifetime. It is the thing the operator creates ("Share preview"), the
// thing the join link's fragment carries, and the thing every share session is
// re-checked against — so revoking a grant, letting it expire, or retiring its
// generation ends every access it ever opened.
//
// Like the ER-02 bootstrap grants, nothing here is persisted: a restart of Kanban
// drains the gateway and its generations anyway (ER-01), so a grant cannot
// outlive the environment it named, and a link handed out before a restart is
// invalid after it. Tokens are 32 random bytes and are never logged, echoed in
// an error body, or returned by the grants list.

import { randomBytes } from "node:crypto";

/** Upper bound so a broken lifecycle cannot grow the table forever. */
export const MAX_OUTSTANDING_SHARE_GRANTS = 128;

export interface PreviewShareGrantRecord {
	id: string;
	/** The join-link fragment. Never logged; never included in list responses. */
	token: string;
	hostname: string;
	generationId: string;
	workspaceId: string;
	taskId: string;
	audienceId: string;
	createdAt: number;
	expiresAt: number;
	revokedAt: number | null;
}

export type PreviewShareGrantState = "active" | "expired" | "revoked";

/** What the grants list and the share dialog show — everything except the token. */
export interface PreviewShareGrantSummary {
	id: string;
	audienceId: string;
	generationId: string;
	createdAt: number;
	expiresAt: number;
	state: PreviewShareGrantState;
}

export type PreviewShareGrantLookup =
	| { ok: true; grant: PreviewShareGrantRecord }
	| { ok: false; reason: "unknown" | "expired" | "revoked" };

export function previewShareGrantState(grant: PreviewShareGrantRecord, now: number): PreviewShareGrantState {
	if (grant.revokedAt !== null) {
		return "revoked";
	}
	return now >= grant.expiresAt ? "expired" : "active";
}

export class PreviewShareGrantStore {
	private readonly byId = new Map<string, PreviewShareGrantRecord>();
	private readonly byToken = new Map<string, string>();
	/** Revoked/expired tokens kept long enough to tell "revoked" from "never existed". */
	private readonly settledTokens = new Map<string, PreviewShareGrantState>();

	constructor(private readonly now: () => number = () => Date.now()) {}

	get size(): number {
		return this.byId.size;
	}

	issue(input: {
		hostname: string;
		generationId: string;
		workspaceId: string;
		taskId: string;
		audienceId: string;
		ttlMs: number;
		maxLifetimeMs: number;
	}): { ok: true; grant: PreviewShareGrantRecord } | { ok: false; reason: string } {
		this.sweep();
		if (this.byId.size >= MAX_OUTSTANDING_SHARE_GRANTS) {
			return {
				ok: false,
				reason: "too many outstanding share grants; revoke an older one first.",
			};
		}
		if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
			return { ok: false, reason: "the share lifetime must be a positive duration." };
		}
		if (input.ttlMs > input.maxLifetimeMs) {
			return {
				ok: false,
				reason: `the share lifetime exceeds the configured maximum (${Math.round(input.maxLifetimeMs / 1000)}s).`,
			};
		}
		const id = randomBytes(8).toString("hex");
		const token = randomBytes(32).toString("hex");
		const createdAt = this.now();
		const grant: PreviewShareGrantRecord = {
			id,
			token,
			hostname: input.hostname,
			generationId: input.generationId,
			workspaceId: input.workspaceId,
			taskId: input.taskId,
			audienceId: input.audienceId,
			createdAt,
			expiresAt: createdAt + input.ttlMs,
			revokedAt: null,
		};
		this.byId.set(id, grant);
		this.byToken.set(token, id);
		return { ok: true, grant };
	}

	list(): PreviewShareGrantSummary[] {
		this.sweep();
		const now = this.now();
		return Array.from(this.byId.values()).map((grant) => ({
			id: grant.id,
			audienceId: grant.audienceId,
			generationId: grant.generationId,
			createdAt: grant.createdAt,
			expiresAt: grant.expiresAt,
			state: previewShareGrantState(grant, now),
		}));
	}

	listForTask(workspaceId: string, taskId: string): PreviewShareGrantSummary[] {
		this.sweep();
		const now = this.now();
		return Array.from(this.byId.values())
			.filter((grant) => grant.workspaceId === workspaceId && grant.taskId === taskId)
			.map((grant) => ({
				id: grant.id,
				audienceId: grant.audienceId,
				generationId: grant.generationId,
				createdAt: grant.createdAt,
				expiresAt: grant.expiresAt,
				state: previewShareGrantState(grant, now),
			}));
	}

	/** Look up by join token. Expired/revoked grants stay distinguishable for the UI. */
	lookupByToken(token: string | null | undefined): PreviewShareGrantLookup {
		if (!token || token.length === 0) {
			return { ok: false, reason: "unknown" };
		}
		const id = this.byToken.get(token);
		if (id === undefined) {
			const settled = this.settledTokens.get(token);
			return {
				ok: false,
				reason: settled === "revoked" ? "revoked" : settled === "expired" ? "expired" : "unknown",
			};
		}
		const grant = this.byId.get(id);
		if (!grant) {
			return { ok: false, reason: "unknown" };
		}
		const state = previewShareGrantState(grant, this.now());
		if (state !== "active") {
			return { ok: false, reason: state };
		}
		return { ok: true, grant };
	}

	lookupById(id: string): PreviewShareGrantRecord | null {
		return this.byId.get(id.trim()) ?? null;
	}

	/** Revoke one grant. Returns true when a live grant was revoked (idempotent false). */
	revokeById(id: string): boolean {
		const grant = this.byId.get(id.trim());
		if (!grant || grant.revokedAt !== null) {
			return false;
		}
		grant.revokedAt = this.now();
		this.retireTokens(grant, "revoked");
		return true;
	}

	revokeByGeneration(generationId: string): number {
		let revoked = 0;
		for (const grant of Array.from(this.byId.values())) {
			if (grant.generationId === generationId && grant.revokedAt === null) {
				grant.revokedAt = this.now();
				this.retireTokens(grant, "revoked");
				revoked += 1;
			}
		}
		return revoked;
	}

	revokeByHostnamePredicate(matches: (hostname: string) => boolean): number {
		let revoked = 0;
		for (const grant of Array.from(this.byId.values())) {
			if (matches(grant.hostname) && grant.revokedAt === null) {
				grant.revokedAt = this.now();
				this.retireTokens(grant, "revoked");
				revoked += 1;
			}
		}
		return revoked;
	}

	revokeAll(): number {
		let revoked = 0;
		for (const grant of Array.from(this.byId.values())) {
			if (grant.revokedAt === null) {
				grant.revokedAt = this.now();
				this.retireTokens(grant, "revoked");
				revoked += 1;
			}
		}
		return revoked;
	}

	/** Drop expired/revoked records beyond the settle window; returns how many went. */
	sweep(): number {
		const now = this.now();
		let removed = 0;
		for (const [id, grant] of Array.from(this.byId.entries())) {
			const state = previewShareGrantState(grant, now);
			if (state === "active") {
				continue;
			}
			// Keep the record around briefly so the grants list can still show
			// "expired"/"revoked" instead of the row vanishing under the operator.
			if (now - grant.expiresAt < 10 * 60 * 1000 && grant.revokedAt === null) {
				continue;
			}
			if (grant.revokedAt !== null && now - grant.revokedAt < 60 * 60 * 1000) {
				continue;
			}
			this.byId.delete(id);
			this.retireTokens(grant, state);
			removed += 1;
		}
		// Bound the settle markers the same way the ER-02 grant store does.
		if (this.settledTokens.size > MAX_OUTSTANDING_SHARE_GRANTS * 4) {
			this.settledTokens.clear();
		}
		return removed;
	}

	private retireTokens(grant: PreviewShareGrantRecord, state: PreviewShareGrantState): void {
		this.byToken.delete(grant.token);
		this.settledTokens.set(grant.token, state);
	}
}
