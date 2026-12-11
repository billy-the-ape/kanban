import { createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { getPreviewStatePath } from "./preview-ownership";

const SERVICE_SECRETS_DIR_NAME = "service-secrets";
const SEED_BYTE_LENGTH = 32;
/** Passwords in this codebase are `k` plus 24 alphanumeric chars; derived ones keep that shape. */
const DERIVED_PASSWORD_CHARS = 24;

/**
 * ER-05: a retained service volume outlives the generation that created it, so a credentialed
 * service on a retained volume must be handed the *same* password on every launch. Otherwise the
 * database image (which skips initialization when the data directory already exists) keeps the
 * first generation's password while the app is given a fresh one, and authentication fails —
 * silently, because a readiness probe like `pg_isready` still passes.
 *
 * The password itself is still never persisted: not in profiles, ownership records, status
 * responses or logs. What is persisted is a per-workspace *seed* — random key material written
 * 0600 — from which each volume's password is derived with HMAC. The seed lives in the preview
 * state directory next to the ownership token (also a bearer secret), and it must not be removed
 * while any retained volume it derived a password for still exists: that would change the derived
 * password and reproduce the failure. Callers therefore delete it only after a proven
 * retained-data removal (project cleanup), never on a task stop or a task-scoped reset.
 */

function sanitizePathPart(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export function getPreviewServiceSecretPath(workspaceId: string): string {
	const safe = sanitizePathPart(workspaceId) || "workspace";
	return join(getPreviewStatePath(), SERVICE_SECRETS_DIR_NAME, `${safe}.key`);
}

/**
 * Read the workspace's service seed, creating it on first use.
 *
 * Creation is exclusive (`wx`): two launches of different tasks in one workspace can race to
 * create the seed, and if each wrote its own, the first task's retained volume would have been
 * initialized with a seed a later launch no longer derives from. The loser of the race reads the
 * winner's seed so every launch agrees on the password.
 *
 * A truncated seed is never silently replaced: regenerating would hand retained volumes a
 * different password, so the launch fails loudly instead and the operator resets the data.
 */
export async function readOrCreatePreviewServiceSeed(workspaceId: string): Promise<Buffer> {
	const path = getPreviewServiceSecretPath(workspaceId);
	const existing = await readFile(path).catch(() => null);
	if (existing !== null) {
		if (existing.length < SEED_BYTE_LENGTH) {
			throw new Error(
				`The preview service seed at ${path} is truncated (${existing.length} bytes). ` +
					"Reset this project's retained service data before starting a preview again.",
			);
		}
		return existing;
	}
	const seed = randomBytes(SEED_BYTE_LENGTH);
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	try {
		await writeFile(path, seed, { mode: 0o600, flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
			throw error;
		}
		// Another launch won the race; derive from the seed it wrote so both agree.
		const winner = await readFile(path);
		if (winner.length < SEED_BYTE_LENGTH) {
			throw new Error(
				`The preview service seed at ${path} is truncated (${winner.length} bytes). ` +
					"Reset this project's retained service data before starting a preview again.",
			);
		}
		return winner;
	}
	return seed;
}

/**
 * Derive the stable password for one retained volume.
 *
 * The derivation binds the volume name, so distinct volumes (different tasks, different services)
 * derive distinct passwords even within one workspace seed.
 */
export async function derivePreviewServicePassword(workspaceId: string, volumeName: string): Promise<string> {
	const seed = await readOrCreatePreviewServiceSeed(workspaceId);
	const digest = createHmac("sha256", seed).update(volumeName).digest("hex");
	return `k${digest.slice(0, DERIVED_PASSWORD_CHARS)}`;
}

/**
 * Remove the workspace's seed. Only safe once no retained volume can still be derived from it:
 * callers gate this on a proven retained-data removal, because a seed removed while a retained
 * volume lives changes that volume's password on the next launch.
 */
export async function removePreviewServiceSeed(workspaceId: string): Promise<void> {
	await rm(getPreviewServiceSecretPath(workspaceId), { force: true }).catch(() => undefined);
}
