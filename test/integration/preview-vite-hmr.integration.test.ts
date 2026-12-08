// ER-04 smoke coverage for the part of a Kanban preview that is not Kanban: the Vite dev server the
// gateway actually shows the operator.
//
// The properties this suite pins are the ones the acceptance path depends on and that no unit test
// of the argument parsing can prove:
//
// * the preview's `strictPort` request is honored — a second launch on a held port fails loudly
//   instead of drifting to a neighbour and serving a frame nobody reserved;
// * the profile's readiness path answers HTTP on that port (that exact probe is what the container
//   runner runs inside the generation network);
// * `KANBAN_WEB_UI_CACHE_DIR` really moves Vite's dep cache out of the served tree, which is what
//   lets the preview keep the task worktree mounted read-only;
// * HMR reaches the same connected page: editing the served file pushes an update over the *same*
//   WebSocket, so the framed app changes without a reload — the behavior ER-04 asks an operator to
//   watch with their own eyes;
// * the exact allowed-Host list behaves: the preview hostname in, anything else refused.
//
// It runs the repository's own Vite (`web-ui/node_modules/.bin/vite`) against a two-file fixture and
// a generated config that reads the same environment contract `scripts/dev-full.mjs` exports. It is
// skipped when that binary is absent, exactly like the engine-dependent suites.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const viteBin = join(repoRoot, "web-ui", "node_modules", ".bin", "vite");

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

type ViteChild = ChildProcessByStdio<null, Readable, Readable>;

const FIXTURE_HTML = `<!doctype html>
<html>
  <body>
    <p id="copy">before the edit</p>
    <script type="module" src="/main.js"></script>
  </body>
</html>
`;

/**
 * The served entry module. `import.meta.hot.accept()` makes it an HMR boundary, which is what the
 * real app's components are (through `@vitejs/plugin-react`): without a boundary Vite answers an
 * edit with a `full-reload`, so "the frame updated in place" would be false by construction.
 */
const FIXTURE_MODULE_BEFORE = `export const copy = () => "before the edit";
if (import.meta.hot) {
  import.meta.hot.accept();
}
`;
const FIXTURE_MODULE_AFTER = `export const copy = () => "after the edit";
if (import.meta.hot) {
  import.meta.hot.accept();
}
`;

const children: ViteChild[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
	while (children.length > 0) {
		const child = children.pop();
		if (child) {
			await terminate(child);
		}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	}
});

/**
 * Vite is a real process, so every exit path here has to prove it is gone: a dev server left alive
 * behind a green suite hangs CI's Node 22 run on a live subprocess.
 */
async function terminate(child: ViteChild): Promise<void> {
	if (child.exitCode !== null) {
		return;
	}
	child.kill("SIGTERM");
	const deadline = Date.now() + 5000;
	while (child.exitCode === null && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	if (child.exitCode === null) {
		child.kill("SIGKILL");
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

async function findFreePort(): Promise<number> {
	return await new Promise<number>((resolve, reject) => {
		const server = createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address === null || typeof address === "string") {
				reject(new Error("expected a port number"));
				return;
			}
			server.close(() => resolve(address.port));
		});
	});
}

/**
 * A two-file app plus a config that reads the launcher's environment contract, so the suite proves
 * what the preview actually starts rather than a hand-written approximation of it.
 */
async function createFixtureRoot(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "kanban-preview-vite-"));
	tempDirs.push(dir);
	await writeFile(join(dir, "index.html"), FIXTURE_HTML);
	await writeFile(join(dir, "main.js"), FIXTURE_MODULE_BEFORE);
	const config = `import { resolvePreviewViteOverrides } from ${JSON.stringify(
		`${join(repoRoot, "scripts", "preview-launch.mjs")}`,
	)};

const preview = resolvePreviewViteOverrides(process.env);

export default {
	cacheDir: preview.cacheDir,
	server: {
		host: preview.host,
		port: preview.port,
		strictPort: preview.strictPort,
		allowedHosts: preview.allowedHosts,
	},
};
`;
	await writeFile(join(dir, "vite.config.mjs"), config);
	return dir;
}

function spawnVite(options: { root: string; port: number; allowedHosts?: string; cacheDir?: string }): ViteChild {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? "",
		HOME: process.env.HOME ?? "",
		TMPDIR: process.env.TMPDIR ?? tmpdir(),
		NODE_ENV: "development",
		KANBAN_WEB_UI_PORT: String(options.port),
		KANBAN_WEB_UI_HOST: "127.0.0.1",
	};
	if (options.allowedHosts) {
		env.KANBAN_WEB_UI_ALLOWED_HOSTS = options.allowedHosts;
	}
	if (options.cacheDir) {
		env.KANBAN_WEB_UI_CACHE_DIR = options.cacheDir;
	}
	const child = spawn(viteBin, ["--config", join(options.root, "vite.config.mjs")], {
		cwd: options.root,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	children.push(child);
	child.stdout.resume();
	child.stderr.resume();
	return child;
}

function portOpen(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(port, "127.0.0.1");
		const done = (value: boolean) => {
			socket.destroy();
			resolve(value);
		};
		socket.on("connect", () => done(true));
		socket.on("error", () => done(false));
	});
}

async function waitForHttp(url: string, child: ViteChild, timeoutMs = 30_000): Promise<number> {
	const port = Number(new URL(url).port);
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (child.exitCode !== null) {
			throw new Error(`dev server exited early with code ${child.exitCode}`);
		}
		if (await portOpen(port)) {
			const response = await fetch(url);
			const body = await response.text();
			if (response.status === 200 && body.length > 0) {
				return response.status;
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`dev server never answered ${url}`);
}

/**
 * A plain HTTP request whose `Host` header is chosen by the caller. `fetch` is no use here: undici
 * derives `Host` from the URL and ignores the one in the options, so a "was this name actually
 * asked for" test would silently exercise the loopback name every time.
 */
function requestWithHost(port: number, hostHeader: string): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const request = httpRequest(
			{ host: "127.0.0.1", port, path: "/", method: "GET", headers: { host: hostHeader } },
			(response) => {
				let body = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => {
					body += chunk;
				});
				response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
			},
		);
		request.on("error", reject);
		request.end();
	});
}

interface HmrConnection {
	messages: string[];
	close: () => void;
}

function connectHmr(port: number): Promise<HmrConnection> {
	return new Promise((resolve, reject) => {
		const messages: string[] = [];
		// No `Origin` header: Vite requires its `%WS_TOKEN%` query parameter only from a request that
		// carries one, which is how a browser connection is validated. A local client that sends
		// neither is the documented non-browser case.
		const socket = new WebSocket(`ws://127.0.0.1:${port}/`, "vite-hmr");
		const timer = setTimeout(() => {
			socket.close();
			reject(new Error(`HMR socket never opened on ${port}`));
		}, 15_000);
		socket.addEventListener("open", () => {
			clearTimeout(timer);
			socket.addEventListener("message", (event) => {
				messages.push(String(event.data));
			});
			resolve({ messages, close: () => socket.close() });
		});
		socket.addEventListener("error", (event) => {
			clearTimeout(timer);
			reject(new Error(`HMR socket failed: ${String(event)}`));
		});
	});
}

async function waitForMessage(
	messages: string[],
	predicate: (message: string) => boolean,
	timeoutMs = 15_000,
): Promise<string | undefined> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const found = messages.find(predicate);
		if (found !== undefined) {
			return found;
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return undefined;
}

describe.skipIf(!isFile(viteBin))("preview dev server (ER-04 smoke)", () => {
	it("serves the readiness path, writes nothing into the served tree, and pushes HMR", async () => {
		const port = await findFreePort();
		const cacheDir = await mkdtemp(join(tmpdir(), "kanban-preview-vite-cache-"));
		tempDirs.push(cacheDir);
		const root = await createFixtureRoot();
		const child = spawnVite({ root, port, cacheDir });

		// The exact URL the container runner probes: `http://127.0.0.1:<applicationPort><readinessPath>`.
		expect(await waitForHttp(`http://127.0.0.1:${port}/`, child)).toBe(200);
		// The edited file has to be in Vite's module graph before it can produce an HMR update, and the
		// graph is filled by requests for it. A real frame asks for the module when the page loads; this
		// asks for it the same way.
		const beforeEdit = await (await fetch(`http://127.0.0.1:${port}/main.js`)).text();
		expect(beforeEdit).toContain("before the edit");

		const hmr = await connectHmr(port);
		try {
			expect(
				await waitForMessage(hmr.messages, (message) => message.includes('"connected"')),
				"expected the HMR handshake",
			).toBeDefined();

			await writeFile(join(root, "main.js"), FIXTURE_MODULE_AFTER);
			const update = await waitForMessage(hmr.messages, (message) => message.includes('"update"'));
			expect(update).toBeDefined();
			// `js-update` with an accepted path is the in-place case. A `full-reload` would mean the
			// framed app lost its route, its scroll position and anything typed into a form, which is the
			// difference between HMR and "it came back after a while".
			expect(update).toContain('"js-update"');
			expect(update).toContain("/main.js");
			expect(
				hmr.messages.some((message) => message.includes('"full-reload"')),
				"an edit inside an HMR boundary must not reload the frame",
			).toBe(false);
			// The new code is what the same connection would now fetch: the push and the served bytes
			// agree, so the frame is showing the edited tree rather than a cached module.
			expect(await (await fetch(`http://127.0.0.1:${port}/main.js`)).text()).toContain("after the edit");
		} finally {
			hmr.close();
		}

		// The read-only worktree promise: with the dep cache redirected, nothing was written inside
		// the served tree, so the profile never has to grant it write access.
		await expect(stat(join(root, "node_modules"))).rejects.toThrow();
		expect((await readdir(cacheDir)).length).toBeGreaterThan(0);

		child.kill("SIGTERM");
	}, 90_000);

	it("honors a strict port instead of drifting to a free one", async () => {
		const port = await findFreePort();
		const root = await createFixtureRoot();
		const first = spawnVite({ root, port });
		await waitForHttp(`http://127.0.0.1:${port}/`, first);

		const second = spawnVite({ root, port });
		const exitCode = await new Promise<number | null>((resolve) => {
			const timer = setTimeout(() => resolve(null), 20_000);
			second.on("exit", (code) => {
				clearTimeout(timer);
				resolve(code);
			});
		});
		expect(exitCode).not.toBeNull();
		expect(exitCode).not.toBe(0);
		// A drift would have bound a *different* port; the first listener is still the only one.
		expect(await portOpen(port)).toBe(true);
	}, 90_000);

	it("admits the preview hostname it was told about and refuses any other Host", async () => {
		const port = await findFreePort();
		const root = await createFixtureRoot();
		const child = spawnVite({ root, port, allowedHosts: "generation.preview.example" });
		await waitForHttp(`http://127.0.0.1:${port}/`, child);

		const allowed = await requestWithHost(port, `generation.preview.example:${port}`);
		expect(allowed.status).toBe(200);
		expect(allowed.body).toContain("before the edit");

		const refused = await requestWithHost(port, `someone-else.example:${port}`);
		expect(refused.status).toBe(403);
		// Vite names the setting it wants, which is the message an operator needs when a gateway
		// forwards the address they were actually served.
		expect(refused.body).toContain("allowedHosts");
		child.kill("SIGTERM");
	}, 90_000);
});
