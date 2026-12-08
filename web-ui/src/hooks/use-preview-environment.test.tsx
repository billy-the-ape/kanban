import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePreviewEnvironment } from "@/hooks/use-preview-environment";
import { makePreviewStatus } from "@/preview/preview-test-fixtures";

const api = vi.hoisted(() => ({
	getTaskStatus: vi.fn(),
	getTaskLogs: vi.fn(),
	getTaskProfile: vi.fn(),
	getTaskOverride: vi.fn(),
	getProjectProfile: vi.fn(),
	startTaskEnvironment: vi.fn(),
	stopTaskEnvironment: vi.fn(),
	restartTaskEnvironment: vi.fn(),
	openGatewayEnvironment: vi.fn(),
	saveTaskOverride: vi.fn(),
}));

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		preview: {
			getTaskStatus: { query: api.getTaskStatus },
			getTaskLogs: { query: api.getTaskLogs },
			getTaskProfile: { query: api.getTaskProfile },
			getTaskOverride: { query: api.getTaskOverride },
			getProjectProfile: { query: api.getProjectProfile },
			startTaskEnvironment: { mutate: api.startTaskEnvironment },
			stopTaskEnvironment: { mutate: api.stopTaskEnvironment },
			restartTaskEnvironment: { mutate: api.restartTaskEnvironment },
			openGatewayEnvironment: { mutate: api.openGatewayEnvironment },
			saveTaskOverride: { mutate: api.saveTaskOverride },
		},
	}),
}));

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((nextResolve) => {
		resolve = nextResolve;
	});
	return { promise, resolve };
}

type HookResult = ReturnType<typeof usePreviewEnvironment>;

let latest: HookResult | null = null;

function Harness({
	workspaceId,
	taskId,
	visible,
}: {
	workspaceId: string | null;
	taskId: string;
	visible: boolean;
}): React.ReactElement {
	const result = usePreviewEnvironment({ workspaceId, taskId, visible });
	latest = result;
	return <div data-testid="hook-state">{result.status?.state ?? "none"}</div>;
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function renderHarness(props: Parameters<typeof Harness>[0]): Promise<void> {
	await act(async () => {
		root.render(<Harness {...props} />);
	});
}

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	vi.useFakeTimers();
	api.getTaskStatus.mockResolvedValue(makePreviewStatus());
	api.getTaskLogs.mockResolvedValue({
		ok: true,
		taskId: "task-1",
		state: "absent",
		generationId: null,
		lines: [],
		truncated: false,
	});
	api.getTaskProfile.mockResolvedValue({
		ok: true,
		taskId: "task-1",
		profile: null,
		issues: [],
		secretResolverConfigured: false,
	});
	api.getTaskOverride.mockResolvedValue({ ok: true, taskId: "task-1", override: null });
	api.getProjectProfile.mockResolvedValue({ ok: true, profile: null, defaults: {}, issues: [] });
	api.startTaskEnvironment.mockResolvedValue({
		ok: true,
		taskId: "task-1",
		state: "starting",
		generationId: "g1",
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
		generationId: "g2",
		changed: true,
		blockers: [],
	});
	api.saveTaskOverride.mockResolvedValue({
		ok: true,
		taskId: "task-1",
		override: null,
		effective: null,
		issues: [],
		staleProfile: false,
	});
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.useRealTimers();
	vi.clearAllMocks();
	latest = null;
});

describe("usePreviewEnvironment (ER-03)", () => {
	it("issues reads and no mutation while the pane is merely open", async () => {
		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: true });

		expect(api.getTaskStatus).toHaveBeenCalledTimes(1);
		expect(api.getTaskLogs).toHaveBeenCalledTimes(1);
		expect(api.getTaskProfile).toHaveBeenCalledTimes(1);
		expect(api.getTaskOverride).toHaveBeenCalledTimes(1);
		expect(api.getProjectProfile).toHaveBeenCalledTimes(1);
		// The whole point of the acceptance criterion: viewing the tab is inert.
		expect(api.startTaskEnvironment).not.toHaveBeenCalled();
		expect(api.stopTaskEnvironment).not.toHaveBeenCalled();
		expect(api.restartTaskEnvironment).not.toHaveBeenCalled();
		expect(api.openGatewayEnvironment).not.toHaveBeenCalled();
		expect(api.saveTaskOverride).not.toHaveBeenCalled();
	});

	it("stays silent for a hidden pane, and re-checks when it is revisited", async () => {
		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: false });
		expect(api.getTaskStatus).not.toHaveBeenCalled();

		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: true });
		const afterVisit = api.getTaskStatus.mock.calls.length;
		expect(afterVisit).toBeGreaterThan(0);

		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: false });
		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: true });
		expect(api.getTaskStatus.mock.calls.length).toBeGreaterThan(afterVisit);
	});

	it("follows a transitional state with a timer and leaves an idle one alone", async () => {
		api.getTaskStatus.mockResolvedValue(makePreviewStatus({ state: "starting", generationId: "g1" }));
		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: true });
		const startedWith = api.getTaskStatus.mock.calls.length;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(4_000);
		});
		expect(api.getTaskStatus.mock.calls.length).toBeGreaterThan(startedWith);

		vi.clearAllMocks();
		api.getTaskStatus.mockResolvedValue(makePreviewStatus({ state: "ready", generationId: "g1" }));
		await renderHarness({ workspaceId: "ws-1", taskId: "task-2", visible: true });
		const readyWith = api.getTaskStatus.mock.calls.length;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10_000);
		});
		// A ready generation is re-checked when the operator comes back, not every 1.5s.
		expect(api.getTaskStatus.mock.calls.length).toBe(readyWith);
	});

	it("keeps polling through a failed status read instead of parking on the error", async () => {
		api.getTaskStatus.mockResolvedValue(makePreviewStatus({ state: "starting", generationId: "g1" }));
		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: true });
		const openedWith = api.getTaskStatus.mock.calls.length;

		// One transient failure while the environment is still coming up, hit on the first tick.
		api.getTaskStatus.mockRejectedValueOnce(new Error("socket closed unexpectedly"));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_600);
		});

		// The error is surfaced *beside* the last good status: `useTrpcQuery` discards `data` on a
		// failed read unless told to keep it, and `pollMs` is derived from the status state, so
		// discarding here switched the interval off for good — the pane sat on the error and never
		// learned the launch had finished until the operator pressed refresh.
		expect(latest?.error).toContain("socket closed unexpectedly");
		expect(latest?.status?.state).toBe("starting");
		expect(container.textContent).toContain("starting");
		const afterError = api.getTaskStatus.mock.calls.length;
		expect(afterError).toBeGreaterThan(openedWith);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(3_200);
		});

		// Still polling, so the recovery is seen rather than waited for, and the next good read
		// replaces the retained status instead of waiting for a click.
		expect(api.getTaskStatus.mock.calls.length).toBeGreaterThanOrEqual(afterError + 2);
		expect(latest?.status?.state).toBe("starting");
	});

	it("polls while a launch is pending, even though the cached status says stopped", async () => {
		// The Start-from-stopped case. `preview.startTaskEnvironment` is held open by
		// `TaskPreviewService.start()` through the image pull and the readiness wait, so nothing answers
		// for minutes, and the status the pane still holds under that click is `stopped` — a state the
		// polling rule calls unpollable. Narrowed to the cached state alone, the pane showed "Stopped" for
		// the whole launch: no stage line, no log updates, `previewMayBeStopped` false, so Stop stayed
		// disabled and never read **Cancel startup** — the cancel path was unreachable from the pane that
		// started the launch.
		api.getTaskStatus.mockResolvedValue(makePreviewStatus({ state: "stopped", generationId: null }));
		const pending = deferred<{
			ok: boolean;
			taskId: string;
			state: "starting";
			generationId: string;
			changed: boolean;
			blockers: string[];
		}>();
		api.startTaskEnvironment.mockReturnValue(pending.promise);
		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: true });

		const openedWith = api.getTaskStatus.mock.calls.length;
		const logsOpenedWith = api.getTaskLogs.mock.calls.length;
		let launch: Promise<unknown> | null = null;
		await act(async () => {
			launch = latest?.start() ?? null;
			await Promise.resolve();
		});
		expect(latest?.pendingActions).toContain("start");

		await act(async () => {
			await vi.advanceTimersByTimeAsync(4_000);
		});

		// Still no answer, still `stopped`, and yet the pane is following its own launch.
		expect(latest?.pendingActions).toContain("start");
		expect(latest?.status?.state).toBe("stopped");
		expect(api.getTaskStatus.mock.calls.length).toBeGreaterThan(openedWith + 1);
		expect(api.getTaskLogs.mock.calls.length).toBeGreaterThan(logsOpenedWith + 1);

		// Once the launch answers, the widened rule is spent: a stopped environment goes back to being
		// re-checked when the operator revisits the pane, not every tick.
		await act(async () => {
			pending.resolve({
				ok: true,
				taskId: "task-1",
				state: "starting",
				generationId: "g1",
				changed: true,
				blockers: [],
			});
			await launch;
		});
		vi.clearAllMocks();
		api.getTaskStatus.mockResolvedValue(makePreviewStatus({ state: "stopped", generationId: null }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10_000);
		});
		expect(api.getTaskStatus).not.toHaveBeenCalled();
	});

	it("never fires a second launch while the first is in flight", async () => {
		const pending = deferred<{
			ok: boolean;
			taskId: string;
			state: "starting";
			generationId: string;
			changed: boolean;
			blockers: string[];
		}>();
		api.startTaskEnvironment.mockReturnValue(pending.promise);
		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: true });

		const outcomes: Array<{ ok: boolean; message: string | null }> = [];
		await act(async () => {
			const first = latest?.start();
			const second = await latest?.start();
			if (second !== undefined) {
				outcomes.push(second);
			}
			pending.resolve({
				ok: true,
				taskId: "task-1",
				state: "starting",
				generationId: "g1",
				changed: true,
				blockers: [],
			});
			await first;
		});

		expect(api.startTaskEnvironment).toHaveBeenCalledTimes(1);
		// The duplicate click is refused *without* reaching the runtime twice.
		expect(outcomes[0]?.ok).toBe(false);
		expect(outcomes[0]?.message).toContain("still running");
	});

	it("lets the cancel actions run alongside a launch that is still in flight", async () => {
		// A launch is pending for minutes: `TaskPreviewService.start()` holds the per-task chain through
		// the image pull and the readiness wait. The server cancels it from `stop()`/`restart()`
		// (`cancelInFlightLaunch`), and `saveTaskOverride` cannot queue behind the chain at all
		// (`getStatus`/`getEffectiveProfile` live outside it) — so refusing those three while the launch
		// promise was outstanding meant the pane could not abort its own "Cancel startup".
		const launch = deferred<{
			ok: boolean;
			taskId: string;
			state: string;
			generationId: string | null;
			changed: boolean;
			blockers: string[];
		}>();
		api.startTaskEnvironment.mockReturnValue(launch.promise);
		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: true });

		const outcomes: Array<{ ok: boolean; message: string | null }> = [];
		await act(async () => {
			// Not awaited: this is the mutation that stays pending for the whole launch.
			void latest?.start().then((outcome) => {
				if (outcome !== undefined) {
					outcomes.push(outcome);
				}
			});
		});
		expect(latest?.pendingActions).toEqual(["start"]);

		// A duplicate click of the same action is still refused — the runtime would only queue it.
		const duplicates: Array<{ ok: boolean; message: string | null }> = [];
		await act(async () => {
			const outcome = await latest?.start();
			if (outcome !== undefined) {
				duplicates.push(outcome);
			}
		});
		expect(api.startTaskEnvironment).toHaveBeenCalledTimes(1);
		expect(duplicates[0]?.ok).toBe(false);
		expect(duplicates[0]?.message).toContain("The start request is still running.");

		// The cancel reaches the runtime while the launch is still outstanding, and settles on its own.
		const cancels: Array<{ ok: boolean; message: string | null }> = [];
		await act(async () => {
			const outcome = await latest?.stop();
			if (outcome !== undefined) {
				cancels.push(outcome);
			}
		});
		expect(api.stopTaskEnvironment).toHaveBeenCalledTimes(1);
		expect(cancels[0]?.ok).toBe(true);
		// The cancel settling must not claim the launch is over: its own promise still owns that.
		expect(latest?.pendingActions).toEqual(["start"]);

		// Saving an override also runs: it never touches the running generation.
		await act(async () => {
			await latest?.saveOverride({ command: "pnpm" });
		});
		expect(api.saveTaskOverride).toHaveBeenCalledTimes(1);

		launch.resolve({
			ok: false,
			taskId: "task-1",
			state: "stopped",
			generationId: null,
			changed: false,
			blockers: ["the launch was cancelled"],
		});
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(latest?.pendingActions).toEqual([]);
		expect(outcomes.some((outcome) => outcome.message?.includes("cancelled"))).toBe(true);
	});

	it("refreshes its reads after a mutation so the pane shows the new state", async () => {
		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: true });
		const before = api.getTaskStatus.mock.calls.length;
		await act(async () => {
			await latest?.stop();
		});
		expect(api.stopTaskEnvironment).toHaveBeenCalledTimes(1);
		expect(api.getTaskStatus.mock.calls.length).toBeGreaterThan(before);
	});

	it("refuses to mutate without a workspace instead of guessing a scope", async () => {
		await renderHarness({ workspaceId: null, taskId: "task-1", visible: true });
		const outcomes: Array<{ ok: boolean; message: string | null }> = [];
		await act(async () => {
			const outcome = await latest?.start();
			if (outcome !== undefined) {
				outcomes.push(outcome);
			}
		});
		expect(api.startTaskEnvironment).not.toHaveBeenCalled();
		expect(outcomes[0]?.ok).toBe(false);
		expect(outcomes[0]?.message).toContain("workspace");
	});

	it("quotes the field a refused override save objected to", async () => {
		// A refused save answers with `issues` and no `error` — that is how `saveTaskOverride`
		// reports validation — so reading only `error` produced "The override request was
		// refused." and threw the reason away.
		api.saveTaskOverride.mockResolvedValue({
			ok: false,
			taskId: "task-1",
			override: null,
			effective: null,
			issues: [{ field: "applicationPort", message: "must be between 1024 and 65535." }],
			staleProfile: false,
		});
		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: true });
		let message: string | null | undefined;
		await act(async () => {
			message = await latest?.saveOverride({ applicationPort: 80 }).then((outcome) => outcome?.message);
		});

		expect(message).toContain("applicationPort: must be between 1024 and 65535.");
		expect(message ?? "").not.toContain("was refused");
	});

	it("keeps every reason a refusal carries instead of the first one it finds", async () => {
		api.startTaskEnvironment.mockResolvedValue({
			ok: false,
			taskId: "task-1",
			state: "absent",
			generationId: null,
			changed: false,
			failure: null,
			blockers: ["the task worktree is missing"],
			error: "preview launch failed",
		});
		await renderHarness({ workspaceId: "ws-1", taskId: "task-1", visible: true });
		let message: string | null | undefined;
		await act(async () => {
			message = await latest?.start().then((outcome) => outcome?.message);
		});

		expect(message).toContain("preview launch failed");
		expect(message).toContain("the task worktree is missing");
	});
});
