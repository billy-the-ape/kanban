// ER-01: preview runner settings resolved from the environment.
//
// The feature is off unless the operator opts in, and "off" is checked *before*
// any engine is probed so a host without a container engine never pays for a
// probe (and never advertises a feature it cannot run).
//
// Documented deployment switches:
//   KANBAN_PREVIEW_ENABLED=1              opt in; without it nothing can launch
//   KANBAN_PREVIEW_RUNNER=container|none  which runner to use (default container)
//   KANBAN_PREVIEW_ENGINE=auto|podman|docker
//   KANBAN_PREVIEW_IMAGE=<image>          profile default image/toolchain
//   KANBAN_PREVIEW_SECRET_DIR=<dir>       one file per secret reference
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { PreviewContainerEngine } from "./preview-container-argv";
import type { PreviewSecretResolver } from "./preview-service";

export const PREVIEW_SETTINGS_ENV = {
	enabled: "KANBAN_PREVIEW_ENABLED",
	runner: "KANBAN_PREVIEW_RUNNER",
	engine: "KANBAN_PREVIEW_ENGINE",
	image: "KANBAN_PREVIEW_IMAGE",
	secretDir: "KANBAN_PREVIEW_SECRET_DIR",
} as const;

export type PreviewRunnerChoice = "none" | "container";

export interface PreviewSettings {
	enabled: boolean;
	runner: PreviewRunnerChoice;
	engine: PreviewContainerEngine | "auto";
	/** Used when a project profile names no image (the documented profile default). */
	defaultImage: string;
	secretDir: string | null;
}

/** A secret reference is a file name, so it may not traverse or be absolute. */
const SECRET_REFERENCE_PATTERN = /^[A-Za-z0-9._-]+$/;

function readBoolean(value: string | undefined): boolean {
	const trimmed = value?.trim().toLowerCase();
	return trimmed === "1" || trimmed === "true" || trimmed === "yes" || trimmed === "on";
}

export function resolvePreviewSettings(env: NodeJS.ProcessEnv = process.env): PreviewSettings {
	const engineRaw = env[PREVIEW_SETTINGS_ENV.engine]?.trim().toLowerCase();
	const engine: PreviewContainerEngine | "auto" =
		engineRaw === "podman" || engineRaw === "docker" ? engineRaw : "auto";
	const runnerRaw = env[PREVIEW_SETTINGS_ENV.runner]?.trim().toLowerCase();
	const runner: PreviewRunnerChoice = runnerRaw === "none" ? "none" : "container";
	const secretDir = env[PREVIEW_SETTINGS_ENV.secretDir]?.trim();
	return {
		enabled: readBoolean(env[PREVIEW_SETTINGS_ENV.enabled]),
		// An explicit `none` wins even when ENABLED is set, so an operator can turn
		// launch access off without rewriting the project's stored profile.
		runner: readBoolean(env[PREVIEW_SETTINGS_ENV.enabled]) ? runner : "none",
		engine,
		defaultImage: env[PREVIEW_SETTINGS_ENV.image]?.trim() ?? "",
		secretDir: secretDir ? resolve(secretDir) : null,
	};
}

/**
 * The file-backed secret resolver: `KANBAN_PREVIEW_SECRET_DIR/<reference>` holds
 * one secret per file and its first line is the value. Deliberately local and
 * boring — a deployment with a real secret store can replace this resolver, and
 * until one is configured a profile that uses a secret reference is refused
 * rather than silently launched without it.
 */
export function createPreviewSecretResolver(settings: PreviewSettings): PreviewSecretResolver | null {
	if (!settings.secretDir) {
		return null;
	}
	const dir = settings.secretDir;
	return {
		id: "file",
		async resolve(reference: string): Promise<string | null> {
			if (!SECRET_REFERENCE_PATTERN.test(reference)) {
				return null;
			}
			const raw = await readFile(join(dir, reference), "utf8").catch(() => null);
			if (raw === null) {
				return null;
			}
			const firstLine = raw.split("\n")[0] ?? "";
			return firstLine.length > 0 ? firstLine : null;
		},
	};
}
