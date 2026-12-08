/**
 * Types for `preview-launch.mjs`, which is plain JavaScript on purpose (see the comment at the top
 * of that file). The declaration exists so `web-ui/vite.config.ts` and the vitest suites get real
 * types without forcing the launcher to import anything that needs an install.
 */

export declare const DEFAULT_RUNTIME_PORT: number;
export declare const DEFAULT_WEB_UI_PORT: number;
export declare const DEFAULT_PREVIEW_RUNTIME_HOST: string;
export declare const DEFAULT_PREVIEW_WEB_HOST: string;
export declare const DEV_SERVER_ORIGINS_ENV: string;
export declare const RUNTIME_HOME_DIR_ENV: string;
export declare const WORKTREES_HOME_DIR_ENV: string;
export declare const WEB_UI_CACHE_DIR_ENV: string;
export declare const WEB_UI_ALLOWED_HOSTS_ENV: string;
export declare const WEB_UI_HOST_ENV: string;
export declare const DEPS_MODES: readonly string[];
export declare const DEPS_MODE_ENV: string;
export declare const PREVIEW_LAUNCH_ENV: string;
export declare const PREVIEW_SCRUB_PREFIXES: readonly string[];
export declare const PREVIEW_SCRUB_SUFFIXES: readonly string[];

export declare function isPreviewScrubbedName(name: string): boolean;

export interface PreviewDevArgs {
	runtimePort: number | null;
	webUiPort: number | null;
	host: string | null;
	webHost: string | null;
	allowedHosts: string[];
	strictPorts: boolean;
	headless: boolean;
	depsMode: string | null;
	stateRoot: string | null;
	worktreesRoot: string | null;
	viteCacheDir: string | null;
	demoDir: string | null;
	preview: boolean;
	runtimeArgs: string[];
}

export declare function parsePreviewDevArgs(argv: readonly string[]): PreviewDevArgs;

export interface PreviewChildEnvOptions {
	baseEnv: Record<string, string | undefined>;
	runtimePort: number;
	webUiPort: number;
	webHost?: string | null;
	allowedHosts?: readonly string[];
	viteCacheDir?: string | null;
	stateRoot?: string | null;
	worktreesRoot?: string | null;
	preview?: boolean;
}

export declare function buildPreviewChildEnv(options: PreviewChildEnvOptions): Record<string, string>;

export declare function buildDevServerOrigins(options: {
	webUiPort: number;
	webHost?: string | null;
}): string[];

export interface PortConflict {
	port: number;
	host: string;
	error: string;
}

export declare function findPortConflicts(ports: readonly number[], host: string): Promise<PortConflict[]>;

export declare function waitForPort(port: number, options?: { timeout?: number; host?: string }): Promise<void>;

export declare function findPort(start: number, reserved?: ReadonlySet<number>): Promise<number>;

export interface PreparedDependenciesInspection {
	ready: boolean;
	missing: string[];
	incomplete: string[];
}

export declare function inspectPreparedDependencies(
	rootDir: string,
	units?: readonly string[],
): Promise<PreparedDependenciesInspection>;

export declare function describePreparedDependencyFailure(
	inspection: PreparedDependenciesInspection,
	rootDir: string,
): string;

export interface PreviewViteOverrides {
	host: string;
	port: number;
	strictPort: boolean;
	allowedHosts: string[];
	cacheDir: string | undefined;
	runtimePort: number;
}

export declare function resolvePreviewViteOverrides(
	env?: Record<string, string | undefined>,
): PreviewViteOverrides;

export declare function isPreviewLaunchArgv(argv: readonly string[]): boolean;
