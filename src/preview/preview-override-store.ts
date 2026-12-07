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
import { normalizePreviewTaskOverride } from "./preview-profile";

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
