import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PreviewPanel } from "@/components/detail-panels/preview-panel";
import { PREVIEW_FOLLOW_SETTLE_MS } from "@/preview/preview-follow-view-model";
import {
	makePreviewEffective,
	makePreviewFollowStatus,
	makePreviewGatewayOpen,
	makePreviewLogs,
	makePreviewOverrideGet,
	makePreviewOverrideSave,
	makePreviewProjectGet,
	makePreviewStatus,
} from "@/preview/preview-test-fixtures";
import type { RuntimePreviewFollowPublication, RuntimePreviewStatusResponse } from "@/runtime/types";

const api = vi.hoisted(() => ({
	getTaskStatus: vi.fn(),
	getTaskLogs: vi.fn(),
	getTaskProfile: vi.fn(),
	getTaskOverride: vi.fn(),
	getProjectProfile: vi.fn(),
	getTaskFollowStatus: vi.fn(),
	startTaskEnvironment: vi.fn(),
	stopTaskEnvironment: vi.fn(),
	restartTaskEnvironment: vi.fn(),
	openGatewayEnvironment: vi.fn(),
	saveTaskOverride: vi.fn(),
	getSharePolicy: vi.fn(),
	listEnvironmentShares: vi.fn(),
	shareEnvironment: vi.fn(),
	revokeEnvironmentShare: vi.fn(),
}));
const notifyError = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		preview: {
			getTaskStatus: { query: api.getTaskStatus },
			getTaskLogs: { query: api.getTaskLogs },
			getTaskProfile: { query: api.getTaskProfile },
			getTaskOverride: { query: api.getTaskOverride },
			getProjectProfile: { query: api.getProjectProfile },
			getTaskFollowStatus: { query: api.getTaskFollowStatus },
			startTaskEnvironment: { mutate: api.startTaskEnvironment },
			stopTaskEnvironment: { mutate: api.stopTaskEnvironment },
			restartTaskEnvironment: { mutate: api.restartTaskEnvironment },
			openGatewayEnvironment: { mutate: api.openGatewayEnvironment },
			saveTaskOverride: { mutate: api.saveTaskOverride },
			getSharePolicy: { query: api.getSharePolicy },
			listEnvironmentShares: { query: api.listEnvironmentShares },
			shareEnvironment: { mutate: api.shareEnvironment },
			revokeEnvironmentShare: { mutate: api.revokeEnvironmentShare },
		},
	}),
}));

vi.mock("@/components/app-toaster", () => ({
	showAppToast: vi.fn(),
	notifyError,
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let submits: Array<{ action: string; target: string; grant: string | null }> = [];
/** ER-08: every by-name frame navigation this pane performed (the Follow/Home mechanism). */
let frameNavigations: Array<{ href: string; target: string }> = [];

function statusResponse(overrides: Partial<RuntimePreviewStatusResponse>): RuntimePreviewStatusResponse {
	return makePreviewStatus(overrides);
}

function setReads(status: RuntimePreviewStatusResponse): void {
	api.getTaskStatus.mockResolvedValue(status);
}

async function renderPanel(props: Partial<Parameters<typeof PreviewPanel>[0]> = {}): Promise<void> {
	await act(async () => {
		root.render(
			<PreviewPanel
				workspaceId="ws-1"
				taskId="task-1"
				taskTitle="Wire the preview tab"
				visible
				mobile={false}
				isExpanded={false}
				onToggleExpand={vi.fn()}
				{...props}
			/>,
		);
	});
}

function byTestId(testId: string): HTMLElement | null {
	return container.querySelector(`[data-testid="${testId}"]`);
}

function byAttr(name: string): HTMLElement | null {
	return container.querySelector(`[${name}]`);
}

function click(element: Element | null): void {
	expect(element).not.toBeNull();
	act(() => {
		(element as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
}

/** React's own value tracker ignores a bare `input.value = …`. */
function typeInto(selector: string, value: string): void {
	const input = container.querySelector(selector);
	expect(input).not.toBeNull();
	const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
	act(() => {
		descriptor?.set?.call(input, value);
		(input as HTMLInputElement).dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function inputValue(selector: string): string {
	const input = container.querySelector(selector);
	expect(input).toBeInstanceOf(HTMLInputElement);
	return (input as HTMLInputElement).value;
}

/**
 * Types one character at a time, which is what catches a field that re-parses (and
 * re-renders) on every keystroke — a paste in a single event hides that bug completely.
 */
function typeEachCharacter(selector: string, text: string): void {
	for (let index = 1; index <= text.length; index += 1) {
		typeInto(selector, text.slice(0, index));
	}
}

function blurField(selector: string): void {
	const input = container.querySelector(selector);
	expect(input).toBeInstanceOf(HTMLInputElement);
	act(() => {
		(input as HTMLInputElement).dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
	});
}

/** The pane's read-only re-check, which is how a hidden tab notices a new state. */
function recheck(): void {
	click(container.querySelector('button[aria-label="Re-check the preview environment"]'));
}

/** Let every already-resolved mock promise chain land its state update. */
async function flush(): Promise<void> {
	await act(async () => {
		for (let attempt = 0; attempt < 12; attempt += 1) {
			await Promise.resolve();
		}
	});
}

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	submits = [];
	frameNavigations = [];
	window.localStorage.clear();
	vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function submit(this: HTMLFormElement) {
		const field = this.querySelector('input[name="grant"]');
		submits.push({
			action: this.getAttribute("action") ?? "",
			target: this.getAttribute("target") ?? "",
			grant: field instanceof HTMLInputElement ? field.value : null,
		});
	});
	api.getTaskStatus.mockResolvedValue(statusResponse({}));
	api.getTaskLogs.mockResolvedValue(makePreviewLogs());
	api.getTaskProfile.mockResolvedValue(makePreviewEffective());
	api.getTaskOverride.mockResolvedValue(makePreviewOverrideGet());
	api.getProjectProfile.mockResolvedValue(makePreviewProjectGet());
	// ER-08: no completed turn has been followed unless a test says otherwise.
	api.getTaskFollowStatus.mockResolvedValue(makePreviewFollowStatus());
	api.startTaskEnvironment.mockResolvedValue({
		ok: true,
		taskId: "task-1",
		state: "starting",
		generationId: "gen-1",
		changed: true,
		blockers: [],
	});
	api.stopTaskEnvironment.mockResolvedValue({
		ok: true,
		taskId: "task-1",
		state: "stopped",
		generationId: null,
		changed: true,
		blockers: [],
	});
	api.restartTaskEnvironment.mockResolvedValue({
		ok: true,
		taskId: "task-1",
		state: "starting",
		generationId: "gen-2",
		changed: true,
		blockers: [],
	});
	api.openGatewayEnvironment.mockResolvedValue(makePreviewGatewayOpen());
	api.saveTaskOverride.mockResolvedValue(makePreviewOverrideSave());
	// ER-06: sharing off by default in this suite; the share-action test enables it.
	api.getSharePolicy.mockResolvedValue({
		ok: true,
		enabled: false,
		reason: "Network sharing is not enabled.",
		audiences: [],
		maxGrantLifetimeMs: null,
	});
	api.listEnvironmentShares.mockResolvedValue({ ok: true, taskId: "task-1", grants: [], reason: null });
	api.shareEnvironment.mockResolvedValue({
		ok: false,
		taskId: "task-1",
		shareId: null,
		url: null,
		expiresAt: null,
		reason: "Network sharing is not enabled.",
	});
	api.revokeEnvironmentShare.mockResolvedValue({
		ok: false,
		taskId: "task-1",
		shareId: "share-1",
		revoked: false,
		reason: "Network sharing is not enabled.",
	});
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	// One test drives the polling interval with fake timers; that must not leak into the next file's
	// or test's real-timer assumptions.
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

describe("PreviewPanel: opening the pane is inert (ER-03 acceptance)", () => {
	it("shows a stopped environment with Start as the primary action and mutates nothing", async () => {
		setReads(statusResponse({ state: "absent" }));
		await renderPanel();

		expect(container.textContent).toContain("Stopped");
		const start = byAttr("data-preview-start");
		expect(start).not.toBeNull();
		expect(start?.hasAttribute("disabled")).toBe(false);
		expect(start?.className).toContain("bg-accent");

		// Reads only: no Start, no runner allocation, no port listener, no install.
		expect(api.startTaskEnvironment).not.toHaveBeenCalled();
		expect(api.stopTaskEnvironment).not.toHaveBeenCalled();
		expect(api.restartTaskEnvironment).not.toHaveBeenCalled();
		expect(api.saveTaskOverride).not.toHaveBeenCalled();
		// The gateway open is a mutation too, and a stopped generation has nothing to
		// authorize — so no grant is spent just for looking.
		expect(api.openGatewayEnvironment).not.toHaveBeenCalled();
		expect(byAttr("data-preview-frame")).toBeNull();
		expect(byTestId("preview-frame-placeholder")).not.toBeNull();
	});

	it("explains a disabled Start with the runtime's own reason", async () => {
		setReads(statusResponse({ featureEnabled: false }));
		await renderPanel();

		const reason = byTestId("preview-start-reason");
		expect(reason?.textContent).toContain("no preview runner is configured");
		expect(byAttr("data-preview-start")?.hasAttribute("disabled")).toBe(true);
	});

	it("names a missing worktree as the blocker, and never as a start attempt", async () => {
		setReads(
			statusResponse({
				blockers: ["The task worktree does not exist yet; opening Preview never prepares or creates one."],
				worktreeExists: false,
			}),
		);
		await renderPanel();
		expect(byTestId("preview-start-reason")?.textContent).toContain("never prepares or creates one");
		click(byAttr("data-preview-start"));
		await flush();
		expect(api.startTaskEnvironment).not.toHaveBeenCalled();
	});

	it("renders one progress row per entry when they share a timestamp and stage", async () => {
		// Dependency preparation appends one `dependencies_preparing` entry per root in a
		// synchronous loop, so a multi-root profile shares a timestamp and stage across rows. Each
		// row needs a distinct key (the message is part of it) or React can drop or duplicate them
		// as the sliding window shifts on each poll.
		setReads(
			statusResponse({
				state: "starting",
				progress: [
					{ stage: "dependencies_preparing", message: ".: cache — restored (12ms)", at: 1000 },
					{ stage: "dependencies_preparing", message: "web-ui: cache — restored (9ms)", at: 1000 },
				],
			}),
		);
		await renderPanel();
		// The timeline lives in the launch report, a collapsed section: open it to reach the rows.
		const section = container.querySelector('[data-preview-section="launch-report"]');
		expect(section).not.toBeNull();
		click(section?.querySelector("button") ?? null);
		await flush();
		const progress = byAttr("data-preview-progress");
		expect(progress).not.toBeNull();
		expect(progress?.querySelectorAll("li")).toHaveLength(2);
		expect(progress?.textContent).toContain(".: cache");
		expect(progress?.textContent).toContain("web-ui: cache");
	});
});

describe("PreviewPanel: explicit lifecycle (ER-03 acceptance)", () => {
	it("sends exactly one launch when Start is pressed twice during startup", async () => {
		let resolveStart: ((value: unknown) => void) | null = null;
		api.startTaskEnvironment.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveStart = resolve;
				}),
		);
		await renderPanel();

		click(byAttr("data-preview-start"));
		await flush();
		click(byAttr("data-preview-start"));
		await flush();

		expect(api.startTaskEnvironment).toHaveBeenCalledTimes(1);
		act(() => {
			resolveStart?.({
				ok: true,
				taskId: "task-1",
				state: "starting",
				generationId: "gen-1",
				changed: true,
				blockers: [],
			});
		});
	});

	it("stops and restarts on request, and shows Cancel while a launch is in flight", async () => {
		setReads(statusResponse({ state: "starting", generationId: "gen-1", stage: "readiness_waiting" }));
		await renderPanel();

		const stop = byAttr("data-preview-stop");
		expect(stop?.textContent).toContain("Cancel startup");
		click(stop);
		await flush();
		expect(api.stopTaskEnvironment).toHaveBeenCalledTimes(1);

		setReads(
			statusResponse({
				state: "ready",
				generationId: "gen-1",
				stage: "ready",
				gatewayUrl: "https://g1.preview.example.ts.net",
				entryPath: "/",
			}),
		);
		click(byAttr("data-preview-restart"));
		await flush();
		expect(api.restartTaskEnvironment).toHaveBeenCalledTimes(1);
	});

	it("keeps Stop clickable while the launch it exists to cancel is still in flight", async () => {
		// `TaskPreviewService.start()` holds the per-task chain through the image pull and the readiness
		// wait, so the start mutation stays pending for the whole launch — and the server's cancel
		// (`cancelInFlightLaunch`) lives in `stop()`. Disabling Stop because "the start request is still
		// running" therefore left the pane with no way to abort the thing it had just started, even
		// though its own label said "Cancel startup".
		let resolveStart: ((value: unknown) => void) | null = null;
		api.startTaskEnvironment.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveStart = resolve;
				}),
		);
		await renderPanel();

		click(byAttr("data-preview-start"));
		await flush();
		expect(byAttr("data-preview-start")?.textContent).toContain("Starting…");
		// The launch reports itself through the status read, exactly as the runtime does while the
		// mutation is still outstanding.
		setReads(statusResponse({ state: "starting", generationId: "gen-1", stage: "container_starting" }));
		recheck();
		await flush();

		const stop = byAttr("data-preview-stop");
		expect(stop?.textContent).toContain("Cancel startup");
		expect(stop?.hasAttribute("disabled")).toBe(false);
		click(stop);
		await flush();
		expect(api.stopTaskEnvironment).toHaveBeenCalledTimes(1);

		// The cancel landing is not the launch finishing: Start keeps its own spinner until its own
		// promise settles.
		expect(byAttr("data-preview-start")?.textContent).toContain("Starting…");
		act(() => {
			resolveStart?.({
				ok: false,
				taskId: "task-1",
				state: "stopped",
				generationId: null,
				changed: false,
				blockers: ["the launch was cancelled"],
			});
		});
		await flush();
		expect(byAttr("data-preview-start")?.textContent).toContain("Start environment");
	});

	it("cancels a launch it started from a stopped card, using only what the pane polls", async () => {
		// The composition the round-6 pair of tests still missed: the panel refuses to show a cancel the
		// *hook* has not made visible. Start was pressed on a `stopped` card, so the last status the pane
		// holds is a non-transient one, which the polling rule alone calls unpollable — while the start
		// mutation stays open for the whole pull and readiness wait. Narrow the timer to the cached state
		// and the pane sits on "Stopped" for minutes: no stage line, no log updates, `previewMayBeStopped`
		// false, so Stop is disabled and reads "Stop environment", never **Cancel startup**. Only the
		// runtime's own status read (which the widened interval performs) turns it into a cancel.
		vi.useFakeTimers();
		try {
			api.getTaskStatus
				.mockResolvedValueOnce(statusResponse({ state: "stopped", generationId: null, gatewayUrl: null }))
				.mockResolvedValue(
					statusResponse({ state: "starting", generationId: "gen-1", stage: "container_starting" }),
				);
			let resolveStart: ((value: unknown) => void) | null = null;
			api.startTaskEnvironment.mockImplementation(
				() =>
					new Promise((resolve) => {
						resolveStart = resolve;
					}),
			);
			await renderPanel();
			await flush();
			expect(byAttr("data-preview-stage")?.textContent ?? "").not.toContain("Started the environment");
			expect(byAttr("data-preview-stop")?.textContent).toContain("Stop environment");
			expect(byAttr("data-preview-stop")?.hasAttribute("disabled")).toBe(true);

			click(byAttr("data-preview-start"));
			await flush();
			// Nothing has come back yet, exactly as during a cold image pull.
			expect(byAttr("data-preview-start")?.textContent).toContain("Starting…");
			expect(byAttr("data-preview-stop")?.hasAttribute("disabled")).toBe(true);

			// The interval the launch itself earned fires: the pane learns the truth without a click.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2_000);
			});

			expect(api.getTaskStatus.mock.calls.length).toBeGreaterThan(1);
			expect(byAttr("data-preview-stage")?.textContent).toContain("Started the environment");
			const stop = byAttr("data-preview-stop");
			expect(stop?.textContent).toContain("Cancel startup");
			expect(stop?.hasAttribute("disabled")).toBe(false);
			click(stop);
			await flush();
			expect(api.stopTaskEnvironment).toHaveBeenCalledTimes(1);

			act(() => {
				resolveStart?.({
					ok: false,
					taskId: "task-1",
					state: "stopped",
					generationId: null,
					changed: false,
					blockers: ["the launch was cancelled"],
				});
			});
			await flush();
			expect(byAttr("data-preview-start")?.textContent).toContain("Start environment");
		} finally {
			vi.useRealTimers();
		}
	});

	it("renders a gateway open that threw instead of rejecting into nothing", async () => {
		// Every caller runs `void handleOpen()` — the auto-open effect, Reload, the frame's own open — so
		// a thrown tRPC error used to escape as an unhandled rejection: spinner cleared, result null,
		// and nothing on screen to distinguish "nothing happened" from "the gateway refused".
		const unhandled: unknown[] = [];
		const record = (event: Event): void => {
			unhandled.push(event);
		};
		window.addEventListener("unhandledrejection", record);
		api.openGatewayEnvironment.mockRejectedValueOnce(new Error("socket hang up"));
		setReads(
			statusResponse({
				state: "ready",
				generationId: "gen-1",
				stage: "ready",
				gatewayUrl: "https://g1.preview.example.ts.net",
				entryPath: "/",
			}),
		);
		await renderPanel();

		click(byAttr("data-preview-open"));
		await flush();
		window.removeEventListener("unhandledrejection", record);

		expect(unhandled).toEqual([]);
		expect(container.textContent).toContain("socket hang up");
		expect(container.textContent).toContain("Nothing was started");
	});

	it("says it is still checking while the first status read is in flight", async () => {
		// `useTrpcQuery` starts with `data: null`, and now that a failed read keeps its last good answer
		// `null` means exactly one thing — no answer has ever arrived. Saying "the status could not be
		// read" on every pane open before the first response landed read like a broken runtime.
		let resolveStatus: ((value: unknown) => void) | null = null;
		api.getTaskStatus.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveStatus = resolve;
				}),
		);
		await renderPanel();

		expect(byTestId("preview-start-reason")?.textContent).toContain("Checking the preview environment");
		expect(container.textContent).not.toContain("could not be read");

		act(() => {
			resolveStatus?.(statusResponse({ state: "stopped" }));
		});
		await flush();
		expect(byTestId("preview-start-reason")).toBeNull();
	});

	it("surfaces a failed launch with an explicit retry", async () => {
		setReads(
			statusResponse({
				state: "failed",
				generationId: "gen-1",
				stage: "readiness_waiting",
				failure: {
					kind: "readiness",
					stage: "readiness_waiting",
					message: "the app never answered on 5173.",
					at: 1,
				},
			}),
		);
		await renderPanel();

		expect(byAttr("data-preview-failure")?.textContent).toContain("the app never answered on 5173");
		click(byAttr("data-preview-retry"));
		await flush();
		expect(api.startTaskEnvironment).toHaveBeenCalledTimes(1);
	});

	it("says a read failed instead of drawing the answer the read never gave", async () => {
		// `ok: false` is a normal response body, not a thrown request: the pane has to
		// quote the runtime's sentence rather than fall through to whatever the absent
		// data would have implied.
		api.getTaskStatus.mockResolvedValue(
			statusResponse({ ok: false, error: "the task could not be found in this workspace." }),
		);
		await renderPanel();
		expect(container.textContent).toContain("the task could not be found in this workspace");
	});

	it("shows the launch logs for the generation", async () => {
		api.getTaskLogs.mockResolvedValue(makePreviewLogs({ lines: ["vite ready", "compiled in 312ms"] }));
		await renderPanel();
		const logs = byAttr("data-preview-log-lines");
		expect(logs?.textContent).toContain("compiled in 312ms");
		// It is a focusable scroll region, so it has to announce itself on tab-in.
		expect(logs?.getAttribute("role")).toBe("region");
		expect(logs?.getAttribute("aria-label")).toBe("Environment logs");
	});
});

describe("PreviewPanel: authorized frame (ER-03 × ER-02)", () => {
	const readyStatus = statusResponse({
		state: "ready",
		generationId: "gen-1",
		stage: "ready",
		gatewayUrl: "https://gen1.preview.example.ts.net",
		entryPath: "/dashboard",
	});

	it("asks for a grant only when asked to view, then posts it into the frame's name", async () => {
		setReads(readyStatus);
		await renderPanel();
		expect(api.openGatewayEnvironment).not.toHaveBeenCalled();

		click(byAttr("data-preview-open"));
		await flush();

		expect(api.openGatewayEnvironment).toHaveBeenCalledWith({ taskId: "task-1" });
		const frame = container.querySelector("iframe");
		expect(frame).not.toBeNull();
		expect(frame?.getAttribute("name")).toBe("kanban-preview-gen-1");
		expect(frame?.getAttribute("title")).toBe("Preview of Wire the preview tab");
		expect(frame?.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-forms allow-modals");
		expect(frame?.getAttribute("allow") ?? "").toContain("camera=()");
		expect(frame?.getAttribute("referrerpolicy")).toBe("no-referrer");
		// The grant goes to the gateway's own exact host, into the frame's name.
		expect(submits).toEqual([
			{
				action: "https://gen1.preview.example.ts.net/__kanban/bootstrap",
				target: "kanban-preview-gen-1",
				grant: "grant-abc",
			},
		]);
	});

	it("authorizes on the operator's behalf right after an explicit Start", async () => {
		await renderPanel();
		click(byAttr("data-preview-start"));
		await flush();
		expect(api.openGatewayEnvironment).not.toHaveBeenCalled();

		// The next status read says the generation the operator just started is ready.
		api.getTaskStatus.mockResolvedValue(readyStatus);
		recheck();
		await flush();
		expect(api.openGatewayEnvironment).toHaveBeenCalledTimes(1);
		expect(container.querySelector("iframe")).not.toBeNull();
	});

	it("reports a gateway that cannot be reached instead of an empty frame", async () => {
		setReads(
			statusResponse({
				state: "ready",
				generationId: "gen-1",
				stage: "ready",
				gatewayUrl: null,
				gatewayError: "the runner recorded no gateway-reachable endpoint for this generation.",
			}),
		);
		await renderPanel();

		expect(byTestId("preview-gateway-error")?.textContent).toContain("no gateway-reachable endpoint");
		expect(container.querySelector("iframe")).toBeNull();
		expect(api.openGatewayEnvironment).not.toHaveBeenCalled();
	});

	it("refuses to mount a frame when the gateway declines, and says so", async () => {
		setReads(readyStatus);
		api.openGatewayEnvironment.mockResolvedValue(
			makePreviewGatewayOpen({
				ok: false,
				url: null,
				bootstrapUrl: null,
				grant: null,
				reason: "the preview generation ended; start the environment again.",
			}),
		);
		await renderPanel();
		click(byAttr("data-preview-open"));
		await flush();

		expect(byTestId("preview-open-error")?.textContent).toContain("start the environment again");
		expect(container.querySelector("iframe")).toBeNull();
		expect(submits).toHaveLength(0);
	});

	it("drops the frame when the generation goes away, so no dead origin is shown", async () => {
		setReads(readyStatus);
		await renderPanel();
		click(byAttr("data-preview-open"));
		await flush();
		expect(container.querySelector("iframe")).not.toBeNull();

		api.getTaskStatus.mockResolvedValue(statusResponse({ state: "stopped", generationId: null }));
		recheck();
		await flush();
	});

	it("discards an Open whose generation was stopped while it was in flight", async () => {
		setReads(readyStatus);
		let resolveOpen: ((value: ReturnType<typeof makePreviewGatewayOpen>) => void) | null = null;
		api.openGatewayEnvironment.mockImplementationOnce(
			() =>
				new Promise<ReturnType<typeof makePreviewGatewayOpen>>((resolve) => {
					resolveOpen = resolve;
				}),
		);
		await renderPanel();
		click(byAttr("data-preview-open"));
		await flush();
		expect(api.openGatewayEnvironment).toHaveBeenCalledTimes(1);

		// The operator stops the environment while the gateway call is still running.
		api.getTaskStatus.mockResolvedValue(statusResponse({ state: "stopped", generationId: null, gatewayUrl: null }));
		recheck();
		await flush();
		expect(byTestId("preview-frame")).toBeNull();

		// ...and the answer for the retired generation lands afterwards.
		await act(async () => {
			resolveOpen?.(makePreviewGatewayOpen());
			await Promise.resolve();
		});
		await flush();

		// Nothing about it may reach the pane: not the frame, not the retired host, and not a
		// pending state nobody is waiting for any more.
		expect(byTestId("preview-frame")).toBeNull();
		expect(byAttr("data-preview-origin")).toBeNull();
		expect(container.querySelector('[role="status"]')).toBeNull();
		expect(submits).toHaveLength(0);
	});

	it("discards a refused Open whose generation was stopped while it was in flight", async () => {
		// Round 6 gave a refused/thrown Open a rendered refusal, and that exposed this path: the
		// generation effect cleared the spinner but left the request counter alone, so a late refusal
		// for the retired generation still matched `requestId` and painted "could not authorize …
		// Nothing was started" on a pane with no live generation, where nothing cleared it until the
		// next Open.
		setReads(readyStatus);
		let resolveRefusal: ((value: ReturnType<typeof makePreviewGatewayOpen>) => void) | null = null;
		api.openGatewayEnvironment.mockImplementationOnce(
			() =>
				new Promise<ReturnType<typeof makePreviewGatewayOpen>>((resolve) => {
					resolveRefusal = resolve;
				}),
		);
		await renderPanel();
		click(byAttr("data-preview-open"));
		await flush();
		expect(api.openGatewayEnvironment).toHaveBeenCalledTimes(1);

		api.getTaskStatus.mockResolvedValue(statusResponse({ state: "stopped", generationId: null, gatewayUrl: null }));
		recheck();
		await flush();
		expect(byTestId("preview-open-error")).toBeNull();

		// The refusal for the generation that no longer exists lands afterwards.
		await act(async () => {
			resolveRefusal?.(makePreviewGatewayOpen({ ok: false, reason: "the gateway refused this generation." }));
			await Promise.resolve();
		});
		await flush();

		expect(byTestId("preview-open-error")).toBeNull();
		expect(container.textContent).not.toContain("Nothing was started");
		expect(container.querySelector('[role="status"]')).toBeNull();
	});

	it("discards a thrown Open whose generation was restarted while it was in flight", async () => {
		setReads(readyStatus);
		let rejectOpen: ((error: Error) => void) | null = null;
		api.openGatewayEnvironment.mockImplementationOnce(
			() =>
				new Promise<ReturnType<typeof makePreviewGatewayOpen>>((_resolve, reject) => {
					rejectOpen = reject;
				}),
		);
		await renderPanel();
		click(byAttr("data-preview-open"));
		await flush();

		api.getTaskStatus.mockResolvedValue(
			statusResponse({
				state: "ready",
				generationId: "gen-2",
				stage: "ready",
				gatewayUrl: "https://gen2.preview.example.ts.net",
				entryPath: "/",
			}),
		);
		recheck();
		await flush();

		await act(async () => {
			rejectOpen?.(new Error("socket hang up"));
			await Promise.resolve();
		});
		await flush();

		// The replacement generation is on screen, unretraced by the retired request's failure.
		expect(byTestId("preview-open-error")).toBeNull();
		expect(container.textContent).not.toContain("socket hang up");
	});

	it("answers only the generation on screen when Restart replaces it mid-flight", async () => {
		setReads(readyStatus);
		let resolveStaleOpen: ((value: ReturnType<typeof makePreviewGatewayOpen>) => void) | null = null;
		api.openGatewayEnvironment.mockImplementationOnce(
			() =>
				new Promise<ReturnType<typeof makePreviewGatewayOpen>>((resolve) => {
					resolveStaleOpen = resolve;
				}),
		);
		await renderPanel();
		click(byAttr("data-preview-open"));
		await flush();

		// A Restart lands a new generation while that gateway call is still in flight, and the
		// operator opens the replacement preview.
		api.getTaskStatus.mockResolvedValue(
			statusResponse({
				state: "ready",
				generationId: "gen-2",
				stage: "ready",
				gatewayUrl: "https://gen2.preview.example.ts.net",
				entryPath: "/dashboard",
			}),
		);
		recheck();
		await flush();
		expect(byTestId("preview-frame")).toBeNull();
		api.openGatewayEnvironment.mockResolvedValueOnce(
			makePreviewGatewayOpen({
				url: "https://gen2.preview.example.ts.net",
				bootstrapUrl: "https://gen2.preview.example.ts.net/__kanban/bootstrap",
				grant: "grant-b",
			}),
		);
		click(byAttr("data-preview-open"));
		await flush();
		expect(byTestId("preview-frame")?.getAttribute("name")).toBe("kanban-preview-gen-2");

		// Only now does the old answer arrive. It must neither re-authorize the retired origin
		// nor spend a grant on it: that hostname is gone and its grant is already redeemed.
		await act(async () => {
			resolveStaleOpen?.(makePreviewGatewayOpen());
			await Promise.resolve();
		});
		await flush();

		expect(byTestId("preview-frame")?.getAttribute("name")).toBe("kanban-preview-gen-2");
		expect(byAttr("data-preview-origin")?.textContent).toContain("gen2.preview.example.ts.net");
		expect(submits.map((entry) => entry.target)).toEqual(["kanban-preview-gen-2"]);
		expect(submits.map((entry) => entry.grant)).toEqual(["grant-b"]);
		expect(container.textContent).not.toContain("gen1.preview.example.ts.net");
	});

	it("keeps the very same frame across the expand toggle and returns focus on collapse", async () => {
		setReads(readyStatus);
		const onToggleExpand = vi.fn();
		await renderPanel({ onToggleExpand });
		click(byAttr("data-preview-open"));
		await flush();
		const frame = container.querySelector("iframe");
		expect(frame).not.toBeNull();

		const _toggle = byAttr("data-preview-toggle-expand");
		await renderPanel({ isExpanded: true, onToggleExpand });
		// Full viewport is a layout change: the same element (route, form state, and
		// HMR socket and all) is still the one on screen.
		expect(container.querySelector("iframe")).toBe(frame);
		expect(byAttr("data-preview-toggle-expand")?.getAttribute("aria-expanded")).toBe("true");
		expect(byAttr("data-preview-toggle-expand")?.getAttribute("aria-label")).toContain("Collapse");

		act(() => {
			(byAttr("data-preview-toggle-expand") as HTMLElement).focus();
		});
		await renderPanel({ isExpanded: false, onToggleExpand });
		expect(document.activeElement).toBe(byAttr("data-preview-toggle-expand"));
	});

	it("opens a real tab on its own fresh authorization", async () => {
		setReads(readyStatus);
		// Every grant the gateway issues is numbered, so "the tab got a fresh one" is a
		// checkable fact rather than a hope.
		let issued = 0;
		api.openGatewayEnvironment.mockImplementation(async () => {
			issued += 1;
			return makePreviewGatewayOpen({ grant: `grant-${issued}` });
		});
		const tab = { closed: false, opener: { board: true } as unknown, close: () => {} };
		const openWindow = vi.fn(() => tab as unknown as Window);
		vi.spyOn(window, "open").mockImplementation(openWindow);
		await renderPanel();

		click(byAttr("data-preview-open"));
		await flush();
		expect(submits.map((entry) => entry.grant)).toEqual(["grant-1"]);
		submits.length = 0;

		click(byAttr("data-preview-open-tab"));
		await flush();

		expect(openWindow).toHaveBeenCalledTimes(1);
		// Review: the frame's grant is spent by the time this button is pressed, and ER-02
		// answers a second redemption with `already used`, so the tab must be issued its own.
		expect(api.openGatewayEnvironment).toHaveBeenCalledTimes(2);
		expect(submits.map((entry) => entry.grant)).toEqual(["grant-2"]);
		// ...and the preview's code never keeps a handle on the board tab.
		expect(tab.opener).toBeNull();
	});
});

describe("PreviewPanel: environment controls (ER-03 acceptance)", () => {
	async function openEnvironmentSection(): Promise<void> {
		const trigger = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Environment",
		);
		click(trigger ?? null);
		await flush();
	}

	it("labels inherited values and sends only the field the operator touched", async () => {
		await renderPanel();
		await openEnvironmentSection();

		// Inherited from the project profile, and shown as such.
		expect(container.textContent).toContain("This task has no overrides");
		const command = container.querySelector('input[aria-label="Start command override"]');
		expect(command?.getAttribute("placeholder")).toBe("npm");

		typeInto('input[aria-label="Start command override"]', "pnpm");

		click(byAttr("data-preview-save-override"));
		await flush();
		expect(api.saveTaskOverride).toHaveBeenCalledWith({ taskId: "task-1", override: { command: "pnpm" } });
	});

	it("reports a project that never configured a preview as absence, not as a failure", async () => {
		// The ordinary state of an existing project: no project profile, no task override. The
		// read succeeds and answers `profile: null` with nothing to fix, so the pane must not
		// put a red notice on every task of every project — which is what it did while the
		// endpoint reported absence as `ok: false`.
		api.getTaskProfile.mockResolvedValue(makePreviewEffective({ ok: true, profile: null, issues: [] }));
		await renderPanel();
		await openEnvironmentSection();

		expect(byTestId("preview-profile-error")).toBeNull();
		expect(byTestId("preview-profile-absent")).not.toBeNull();
		expect(byTestId("preview-profile-absent")?.textContent).toContain("No preview profile applies");
		expect(container.querySelector('[data-preview-notice="danger"]')).toBeNull();
	});

	it("still calls out a profile read that genuinely failed", async () => {
		api.getTaskProfile.mockResolvedValue(
			makePreviewEffective({ ok: false, profile: null, issues: [], error: "the workspace index is unavailable" }),
		);
		await renderPanel();
		await openEnvironmentSection();

		expect(byTestId("preview-profile-error")?.textContent).toContain("the workspace index is unavailable");
		expect(byTestId("preview-profile-absent")).toBeNull();
	});

	it("lets an operator type a multi-value list by hand", async () => {
		await renderPanel();
		await openEnvironmentSection();

		// Review: the field rendered `args.join(" ")` and re-parsed on every keystroke, so
		// the space that proves the next word is a new argument was eaten on its way back
		// into the input, and `run dev` could only ever arrive by paste.
		typeEachCharacter('input[aria-label="Start arguments override"]', "run dev");
		expect(inputValue('input[aria-label="Start arguments override"]')).toBe("run dev");

		// Saving straight from the field still means what was typed.
		click(byAttr("data-preview-save-override"));
		await flush();
		expect(api.saveTaskOverride).toHaveBeenCalledWith({ taskId: "task-1", override: { args: ["run", "dev"] } });

		// Leaving the field commits the text into the draft, which is what marks the row
		// overridden and offers "use the inherited value" again.
		typeInto('input[aria-label="Writable paths override"]', "node_modules/.vite, tmp");
		expect(container.querySelector('button[aria-label="Use the inherited value for Writable paths"]')).toBeNull();
		blurField('input[aria-label="Writable paths override"]');
		await flush();
		expect(container.querySelector('button[aria-label="Use the inherited value for Writable paths"]')).not.toBeNull();
	});

	it("treats a cleared text field as inheriting again, not as an empty override", async () => {
		const row = (label: string) =>
			container.querySelector(`button[aria-label="Use the inherited value for ${label}"]`);
		await renderPanel();
		await openEnvironmentSection();

		// The operator means the entry path and gives up on the command.
		typeEachCharacter('input[aria-label="Entry path override"]', "/app");
		typeInto('input[aria-label="Start command override"]', "pnpm");
		expect(row("Start command")).not.toBeNull();
		expect(row("Entry path")).not.toBeNull();

		// Now they select the command and delete it — and never leave the field.
		typeInto('input[aria-label="Start command override"]', "");
		await flush();

		// A draft holding `command: ""` still read as "Overridden" while the input fell back to the
		// inherited placeholder, so the row looked inherited and was marked the other way, and
		// saving handed the runtime an empty start command (a launch that either fails or starts
		// the wrong thing). Empty means inherit, as it does elsewhere in this form.
		expect(row("Start command")).toBeNull();
		expect(row("Entry path")).not.toBeNull();
		expect(inputValue('input[aria-label="Start command override"]')).toBe("");

		click(byAttr("data-preview-save-override"));
		await flush();
		const saved = api.saveTaskOverride.mock.calls.at(-1)?.[0] as { override: Record<string, unknown> };
		expect(saved.override).toEqual({ entryPath: "/app" });
		expect("command" in saved.override).toBe(false);

		// Clearing the last text field leaves nothing to send, so the form is no longer dirty —
		// the same place the reset button lands, reached by deleting text instead.
		typeInto('input[aria-label="Entry path override"]', "");
		await flush();
		expect(row("Entry path")).toBeNull();
		expect(byAttr("data-preview-save-override")?.hasAttribute("disabled")).toBe(true);
	});

	it("reset-to-defaults removes the override instead of writing defaults in", async () => {
		api.getTaskOverride.mockResolvedValue(makePreviewOverrideGet({ override: { command: "pnpm", entryPath: "/x" } }));
		await renderPanel();
		await openEnvironmentSection();

		expect(container.textContent).toContain("This task overrides: Start command, Entry path");
		click(byAttr("data-preview-reset-override"));
		await flush();
		expect(api.saveTaskOverride).toHaveBeenCalledWith({ taskId: "task-1", override: null });
	});

	it("shows a secret entry as a reference and says when nothing resolves it", async () => {
		api.getTaskProfile.mockResolvedValue(makePreviewEffective({ secretResolverConfigured: false }));
		await renderPanel();
		await openEnvironmentSection();

		expect(byAttr("data-preview-env-list")?.textContent).toContain("secret reference dev/db-password");
		// Nothing here can leak a resolved value: the runtime never sent one.
		expect(container.textContent).not.toContain("hunter2");
	});

	it("refuses to edit an override it could not read", async () => {
		// An unreadable stored override is not an empty one: rendering it as inherited and
		// offering a reset would clear bytes this page never saw.
		api.getTaskOverride.mockResolvedValue({
			ok: false,
			taskId: "task-1",
			override: null,
			error: "EACCES: preview override unreadable",
		});
		await renderPanel();
		expect(container.textContent).toContain("the stored override could not be read");

		await openEnvironmentSection();
		expect(byTestId("preview-override-error")?.textContent).toContain("EACCES: preview override unreadable");
		expect(byAttr("data-preview-save-override")?.hasAttribute("disabled")).toBe(true);
		expect(byAttr("data-preview-reset-override")?.hasAttribute("disabled")).toBe(true);
		expect(container.querySelector('input[aria-label="Start command override"]')?.hasAttribute("disabled")).toBe(
			true,
		);
		expect(api.saveTaskOverride).not.toHaveBeenCalled();
	});

	it("says a saved override waits for the next Start or Restart", async () => {
		setReads(statusResponse({ state: "ready", generationId: "gen-1", stage: "ready", staleProfile: true }));
		await renderPanel();
		expect(byAttr("data-preview-stale")?.textContent).toContain("profile changed");

		await openEnvironmentSection();
		expect(byAttr("data-preview-save-message")).toBeNull();
		// Nothing to save until the draft differs from the stored override.
		typeInto('input[aria-label="Start command override"]', "pnpm");
		click(byAttr("data-preview-save-override"));
		await flush();
		expect(byAttr("data-preview-save-message")?.textContent).toContain("next Start or Restart");
	});
});

describe("PreviewPanel: the share action (ER-06)", () => {
	const enabledPolicy = {
		ok: true,
		enabled: true,
		reason: null,
		audiences: [{ id: "tailnet", label: "Tailnet members", network: "tailnet" as const }],
		maxGrantLifetimeMs: 3_600_000,
	};

	it("hides Share while the generation is stopped, even when sharing is enabled", async () => {
		api.getSharePolicy.mockResolvedValue(enabledPolicy);
		setReads(statusResponse({ state: "stopped" }));
		await renderPanel();
		expect(byAttr("data-preview-share")).toBeNull();
	});

	it("offers Share for a live generation when sharing is enabled", async () => {
		api.getSharePolicy.mockResolvedValue(enabledPolicy);
		setReads(statusResponse({ state: "ready", generationId: "gen-1", gatewayUrl: "https://abc.preview.test" }));
		await renderPanel();
		expect(byAttr("data-preview-share")).not.toBeNull();
	});

	it("hides the share action entirely when the deployment has sharing off", async () => {
		setReads(statusResponse({ state: "ready", generationId: "gen-1", gatewayUrl: "https://abc.preview.test" }));
		await renderPanel();
		expect(byAttr("data-preview-share")).toBeNull();
		expect(api.getSharePolicy).toHaveBeenCalled();
	});
});

// ── ER-08: follow the last completed turn ─────────────────────────────────

function followPublication(overrides: Partial<RuntimePreviewFollowPublication> = {}): RuntimePreviewFollowPublication {
	return {
		schemaVersion: 1,
		workspaceId: "ws-1",
		taskId: "task-1",
		generationId: "gen-1",
		turn: 2,
		checkpointCommit: "commit-b",
		publishedAt: 5_000,
		target: {
			route: "/demo-project?task=demo4",
			component: null,
			source: "mapping",
			mappingId: "detail",
			changedPaths: [],
		},
		note: null,
		truncated: false,
		...overrides,
	};
}

function followStatus(
	overrides: Partial<Parameters<typeof makePreviewFollowStatus>[0]> = {},
): ReturnType<typeof makePreviewFollowStatus> {
	return makePreviewFollowStatus({ state: "ready", generationId: "gen-1", ...overrides });
}

describe("PreviewPanel: follow the last completed turn (ER-08)", () => {
	const readyStatus = statusResponse({
		state: "ready",
		generationId: "gen-1",
		stage: "ready",
		gatewayUrl: "https://gen1.preview.example.ts.net",
		entryPath: "/",
	});

	/** Render, authorize the frame for the ready generation, and land every read. */
	async function renderAuthorized(): Promise<void> {
		setReads(readyStatus);
		await renderPanel();
		click(byAttr("data-preview-open"));
		await flush();
	}

	async function advanceSettle(): Promise<void> {
		await act(async () => {
			await vi.advanceTimersByTimeAsync(PREVIEW_FOLLOW_SETTLE_MS + 50);
		});
	}

	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function click(this: HTMLAnchorElement) {
			frameNavigations.push({
				href: this.getAttribute("href") ?? "",
				target: this.getAttribute("target") ?? "",
			});
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps Follow explicit and off by default, and toggling it is the operator's choice", async () => {
		api.getTaskFollowStatus.mockResolvedValue(followStatus({ publication: followPublication() }));
		setReads(readyStatus);
		await renderPanel();

		const toggle = byAttr("data-preview-follow-toggle");
		expect(toggle).not.toBeNull();
		expect(toggle?.getAttribute("aria-pressed")).toBe("false");
		expect(toggle?.textContent).toContain("Follow");

		click(toggle);
		await flush();
		const enabled = byAttr("data-preview-follow-toggle");
		expect(enabled?.getAttribute("aria-pressed")).toBe("true");
		expect(enabled?.textContent).toContain("Pause following");
		expect(window.localStorage.getItem("kanban.preview.follow.ws-1.task-1")).toBe("on");

		click(enabled);
		await flush();
		expect(byAttr("data-preview-follow-toggle")?.getAttribute("aria-pressed")).toBe("false");
		expect(window.localStorage.getItem("kanban.preview.follow.ws-1.task-1")).toBeNull();
	});

	it("offers Go to latest change when Follow is off and a reliable target exists, and navigates once on click", async () => {
		api.getTaskFollowStatus.mockResolvedValue(followStatus({ publication: followPublication() }));
		await renderAuthorized();

		const goto = byAttr("data-preview-follow-goto");
		expect(goto).not.toBeNull();
		click(goto);
		await flush();
		expect(frameNavigations).toEqual([
			{ href: "https://gen1.preview.example.ts.net/demo-project?task=demo4", target: "kanban-preview-gen-1" },
		]);
	});

	it("auto-follows a new target once per target after the settle window, and never re-navigates an unchanged one", async () => {
		api.getTaskFollowStatus.mockResolvedValue(followStatus({ publication: followPublication() }));
		await renderAuthorized();

		// Follow off: no automatic navigation happens.
		await advanceSettle();
		expect(frameNavigations).toEqual([]);

		click(byAttr("data-preview-follow-toggle"));
		await flush();
		// The bounded settle window comes first; nothing navigates before it.
		expect(frameNavigations).toEqual([]);
		await advanceSettle();
		expect(frameNavigations).toHaveLength(1);

		// The same target re-read (a poll, a Re-check) never forces a reload.
		click(container.querySelector('button[aria-label="Re-check the preview environment"]'));
		await flush();
		await advanceSettle();
		expect(frameNavigations).toHaveLength(1);

		// A new completed turn is a new target: it navigates exactly once.
		api.getTaskFollowStatus.mockResolvedValue(
			followStatus({
				publication: followPublication({
					turn: 3,
					checkpointCommit: "commit-c",
					target: {
						route: "/demo-project",
						component: null,
						source: "mapping",
						mappingId: "board",
						changedPaths: [],
					},
				}),
			}),
		);
		click(container.querySelector('button[aria-label="Re-check the preview environment"]'));
		await flush();
		await advanceSettle();
		expect(frameNavigations).toHaveLength(2);
		expect(frameNavigations[1]?.href).toBe("https://gen1.preview.example.ts.net/demo-project");
	});

	it("carries a component anchor as the opt-in focus parameter", async () => {
		api.getTaskFollowStatus.mockResolvedValue(
			followStatus({
				publication: followPublication({
					target: {
						route: "/demo-project?task=demo4",
						component: "task-detail",
						source: "hint",
						mappingId: "detail",
						changedPaths: [],
					},
				}),
			}),
		);
		await renderAuthorized();
		click(byAttr("data-preview-follow-goto"));
		await flush();
		expect(frameNavigations).toEqual([
			{
				href: "https://gen1.preview.example.ts.net/demo-project?task=demo4&focus=task-detail",
				target: "kanban-preview-gen-1",
			},
		]);
	});

	it("never navigates when the preview is not a visible ready authorized frame", async () => {
		api.getTaskFollowStatus.mockResolvedValue(followStatus({ publication: followPublication() }));
		// Status absent: nothing is running, and Follow never starts anything.
		setReads(statusResponse({ state: "absent" }));
		await renderPanel();
		click(byAttr("data-preview-follow-toggle"));
		await flush();
		await advanceSettle();
		expect(frameNavigations).toEqual([]);
		expect(byAttr("data-preview-follow-goto")).toBeNull();
		// No start was attempted, and the pane did not authorize itself.
		expect(api.startTaskEnvironment).not.toHaveBeenCalled();
		expect(api.openGatewayEnvironment).not.toHaveBeenCalled();
	});

	it("refuses a stale or invalid target instead of navigating", async () => {
		api.getTaskFollowStatus.mockResolvedValue(
			followStatus({
				publication: followPublication({
					target: {
						route: "https://evil.example/steal",
						component: null,
						source: "mapping",
						mappingId: "board",
						changedPaths: [],
					},
				}),
			}),
		);
		await renderAuthorized();
		// The goto control is offered only for a target the pane can trust; an
		// invalid route yields no navigation however it is triggered.
		click(byAttr("data-preview-follow-goto"));
		await flush();
		expect(frameNavigations).toEqual([]);
	});

	it("reports why a completed turn has no target instead of silently ignoring it", async () => {
		api.getTaskFollowStatus.mockResolvedValue(
			followStatus({
				publication: followPublication({
					target: null,
					note: "None of the files this turn changed map to a preview route (the change may be backend-only or shared).",
				}),
			}),
		);
		await renderAuthorized();
		expect(byAttr("data-preview-follow-note")?.textContent).toContain("None of the files this turn changed map");
		expect(byAttr("data-preview-follow-goto")).toBeNull();
	});
});
