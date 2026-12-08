import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type ResolvedConfig, transformWithEsbuild } from "vite";

import { resolvePreviewViteOverrides } from "../scripts/preview-launch.mjs";

const rootPkg = JSON.parse(readFileSync(resolve(__dirname, "../package.json"), "utf-8")) as { version: string };
// ER-04: both `npm run dev:full` and a managed preview configure this dev server through
// `scripts/preview-launch.mjs`. The defaults below are exactly what they always were; the preview
// inputs (bind address, exact allowed Host names, a dep cache outside the read-only source tree,
// the runtime port to proxy to) have one owner there.
const preview = resolvePreviewViteOverrides(process.env);
const XTERM_CHUNK_NAME = "xterm-vendor";

function isXtermModule(id: string): boolean {
	return id.includes("/node_modules/@xterm/") || id.includes("\\node_modules\\@xterm\\");
}

function selectiveBuildMinifyPlugin(): Plugin {
	let resolvedConfig: ResolvedConfig | null = null;

	return {
		name: "kanban-selective-build-minify",
		apply: "build",
		configResolved(config) {
			resolvedConfig = config;
		},
		async renderChunk(code, chunk, outputOptions) {
			if (!resolvedConfig || !chunk.fileName.endsWith(".js")) {
				return null;
			}
			if (Object.keys(chunk.modules).some((id) => isXtermModule(id))) {
				return null;
			}
			const minified = await transformWithEsbuild(
				code,
				chunk.fileName,
				{
					format: outputOptions.format === "cjs" ? "cjs" : "esm",
					minify: true,
					sourcemap: Boolean(resolvedConfig.build.sourcemap),
					treeShaking: true,
				},
				undefined,
				resolvedConfig,
			);
			return {
				code: minified.code,
				map: minified.map ?? null,
			};
		},
	};
}

export default defineConfig({
	// OpenCode broke in production because esbuild minification corrupted xterm's
	// requestMode handling. We isolate all @xterm code into its own chunk and leave
	// that chunk unminified, while still minifying the rest of the app here.
	// Compared with leaving the entire frontend unminified, this saves about
	// 770 KB raw and 108.5 KB gzipped across emitted frontend assets.
	// Compared with fully minifying everything, this costs about 545 KB raw and
	// 58.5 KB gzipped, which is the current tradeoff for keeping OpenCode stable.
	plugins: [tailwindcss(), react(), selectiveBuildMinifyPlugin()],
	envPrefix: ["VITE_", "POSTHOG_"],
	define: {
		__APP_VERSION__: JSON.stringify(rootPkg.version),
	},
	build: {
		// esbuild minification corrupts xterm's DECRQM requestMode helper in the
		// production bundle, which breaks full-screen TUIs like OpenCode at runtime.
		// Keep xterm unminified, but selectively minify the rest of the app below.
		minify: false,
		sourcemap: true,
		rollupOptions: {
			output: {
				manualChunks(id) {
					if (isXtermModule(id)) {
						return XTERM_CHUNK_NAME;
					}
					return undefined;
				},
			},
		},
	},
	resolve: {
		alias: {
			"@": resolve(__dirname, "src"),
			"@runtime-agent-catalog": resolve(__dirname, "../src/core/agent-catalog.ts"),
			"@runtime-agent-transcript-support": resolve(__dirname, "../src/core/agent-transcript-support.ts"),
			"@runtime-task-launch-requirements": resolve(__dirname, "../src/core/task-launch-requirements.ts"),
			"@runtime-cline-tool-call-display": resolve(__dirname, "../src/cline-sdk/cline-tool-call-display.ts"),
			"@runtime-contract": resolve(__dirname, "../src/core/api-contract.ts"),
			"@runtime-pr-provider-capabilities": resolve(__dirname, "../src/core/pull-request-providers/capabilities.ts"),
			"@runtime-home-agent-session": resolve(__dirname, "../src/core/home-agent-session.ts"),
			"@runtime-pull-request-links": resolve(__dirname, "../src/core/pull-request-links.ts"),
			"@runtime-prompt-template": resolve(__dirname, "../src/core/prompt-template-interpolation.ts"),
			"@runtime-shortcuts": resolve(__dirname, "../src/config/shortcut-utils.ts"),
			"@runtime-task-id": resolve(__dirname, "../src/core/task-id.ts"),
			"@runtime-task-title": resolve(__dirname, "../src/core/task-title.ts"),
			"@runtime-task-worktree-path": resolve(__dirname, "../src/workspace/task-worktree-path.ts"),
			"@runtime-task-state": resolve(__dirname, "../src/core/task-board-mutations.ts"),
			"@runtime-task-display-state": resolve(__dirname, "../src/core/task-display-state.ts"),
		},
	},
	// Dep cache outside the source tree: a preview mounts the task worktree read-only, and Vite's
	// optimizer writes `node_modules/.vite` on first load. Redirecting the cache is what lets the
	// preview keep the worktree read-only instead of granting `node_modules` write access.
	cacheDir: preview.cacheDir,
	server: {
		host: preview.host,
		port: preview.port,
		strictPort: preview.strictPort,
		// A preview reaches the dev server through the gateway, which rewrites `Host` to the runner's
		// loopback authority, so an empty list is normally enough. Listing the exact preview hostname
		// is for deployments that forward the address it was addressed by; `true` is never emitted,
		// because wildcard host validation defeats the origin isolation the preview frame is built on.
		allowedHosts: preview.allowedHosts,
		proxy: {
			"/api": {
				target: `http://127.0.0.1:${preview.runtimePort}`,
				changeOrigin: true,
				ws: true,
			},
		},
	},
});
