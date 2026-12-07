// ER-01: per-task preview overrides.
//
// The override is operator-controlled and narrow (the profile validator refuses
// an image or raised limits here), and it lives beside the rest of a task's
// runtime state rather than on the board card. That is deliberate: the board is
// client-owned, so a whole-board save from a browser would otherwise be able to
// drop the override — the same reason the PR-tracking settings have their own
// merge machinery. One small file per (workspace, task) keeps the same task id
// in two projects separate and needs no merge rules.

import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { RuntimePreviewTaskOverride } from "../core/api-contract";
import { getPreviewStatePath } from "./preview-ownership";
import { normalizePreviewTaskOverride, parseStoredPreviewTaskOverride } from "./preview-profile";

const OVERRIDE_DIR_NAME = "overrides";

export function getPreviewOverrideDir(): string {
	return join(getPreviewStatePath(), OVERRIDE_DIR_NAME);
}

/** Both halves matter: `t1` in one project and `t1` in another are different cards. */
export function buildPreviewOverrideKey(workspaceId: string, taskId: string): string {
	return `${encodeURIComponent(workspaceId)}__${encodeURIComponent(taskId)}`;
}

function getPreviewOverridePath(workspaceId: string, taskId: string): string {
	return join(getPreviewOverrideDir(), `${buildPreviewOverrideKey(workspaceId, taskId)}.json`);
}

/**
 * What an override read *means*, for a caller that has to report it. `ok: false` is not
 * "no override": it is "I could not show you what is stored", which is the one answer a
 * UI must not render as inherited-by-default.
 */
export type PreviewTaskOverrideRead =
	| { readonly ok: true; readonly override: RuntimePreviewTaskOverride | null }
	| { readonly ok: false; readonly error: string };

/**
 * The lenient read, used where an override only *contributes* to a launch: a damaged
 * file must not be able to brick a start (ER-01's semantics), so anything unusable
 * behaves like no override and the effective profile stays readable.
 *
 * Anything that reports stored bytes back to an operator must use
 * {@link inspectPreviewTaskOverride} instead.
 */
export async function readPreviewTaskOverride(
	workspaceId: string,
	taskId: string,
): Promise<RuntimePreviewTaskOverride | null> {
	const raw = await readFile(getPreviewOverridePath(workspaceId, taskId), "utf8").catch(() => null);
	if (raw === null) {
		return null;
	}
	try {
		return normalizePreviewTaskOverride(JSON.parse(raw) as unknown);
	} catch {
		return null;
	}
}

/**
 * Read the stored override **as stored**, and say so when that is impossible.
 *
 * Only `ENOENT`/`ENOTDIR` count as absence — that is this repository's rule for anything an
 * operator is shown, because a swallowed `EACCES`/`EISDIR`/`EIO` reads as "this task has no
 * override", which arms Save and **Reset to defaults** over bytes nobody read (and Reset would
 * remove the file outright). Unparsable JSON and a shape this build does not recognize are
 * reported for the same reason: the file is not empty, this build just cannot read it.
 */
export async function inspectPreviewTaskOverride(
	workspaceId: string,
	taskId: string,
): Promise<PreviewTaskOverrideRead> {
	let raw: string;
	try {
		raw = await readFile(getPreviewOverridePath(workspaceId, taskId), "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "";
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { ok: true, override: null };
		}
		return {
			ok: false,
			error: `the stored preview override could not be read${code.length > 0 ? ` (${code})` : ""}`,
		};
	}
	let value: unknown;
	try {
		value = JSON.parse(raw) as unknown;
	} catch {
		return {
			ok: false,
			error: "the stored preview override is not valid JSON (damaged, or written by a newer version).",
		};
	}
	const parsed = parseStoredPreviewTaskOverride(value);
	if (!parsed.ok) {
		return {
			ok: false,
			error: "the stored preview override is not a shape this build recognizes (it may have been written by a newer version).",
		};
	}
	return { ok: true, override: parsed.override };
}

export async function writePreviewTaskOverride(
	workspaceId: string,
	taskId: string,
	override: RuntimePreviewTaskOverride,
): Promise<void> {
	await mkdir(getPreviewOverrideDir(), { recursive: true });
	await writeFile(getPreviewOverridePath(workspaceId, taskId), `${JSON.stringify(override, null, 2)}\n`, "utf8");
}

export async function removePreviewTaskOverride(workspaceId: string, taskId: string): Promise<void> {
	await rm(getPreviewOverridePath(workspaceId, taskId), { force: true }).catch(() => undefined);
}

/** Task ids this workspace has an override for; used by cleanup reporting. */
export async function listPreviewOverrideTaskIds(workspaceId: string): Promise<string[]> {
	const names = await readdir(getPreviewOverrideDir()).catch(() => [] as string[]);
	const prefix = `${encodeURIComponent(workspaceId)}__`;
	return names
		.filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
		.map((name) => decodeURIComponent(name.slice(prefix.length, -".json".length)))
		.sort();
}
