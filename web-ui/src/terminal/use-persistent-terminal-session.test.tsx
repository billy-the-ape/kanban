import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getTerminalThemeColors, saveThemeId } from "@/hooks/use-theme";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { resetDetachedPiSessionRestore } from "@/terminal/use-detached-pi-session-restore";
import { usePersistentTerminalSession } from "@/terminal/use-persistent-terminal-session";

const ensurePersistentTerminalMock = vi.hoisted(() => vi.fn());
const disposePersistentTerminalMock = vi.hoisted(() => vi.fn());
const registerTerminalControllerMock = vi.hoisted(() => vi.fn());
const restoreTaskSessionMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ runtime: { startTaskSession: { mutate: restoreTaskSessionMock } } }),
}));

vi.mock("@/terminal/persistent-terminal-manager", () => ({
	ensurePersistentTerminal: ensurePersistentTerminalMock,
	disposePersistentTerminal: disposePersistentTerminalMock,
}));

vi.mock("@/terminal/terminal-controller-registry", () => ({
	registerTerminalController: registerTerminalControllerMock,
}));

function createPersistentTerminalMock() {
	return {
		subscribe: vi.fn(() => vi.fn()),
		mount: vi.fn(),
		unmount: vi.fn(),
		reset: vi.fn(),
		input: vi.fn(() => true),
		paste: vi.fn(() => true),
		waitForLikelyPrompt: vi.fn(async () => true),
		clear: vi.fn(),
		stop: vi.fn(async () => {}),
	};
}

function HookHarness({
	taskId,
	workspaceId,
	sessionStartedAt,
	sessionSummary,
	baseRef,
	enabled = true,
	onSummary,
	onConnectionReady,
}: {
	taskId: string;
	workspaceId: string | null;
	sessionStartedAt: number | null;
	sessionSummary?: RuntimeTaskSessionSummary | null;
	baseRef?: string;
	enabled?: boolean;
	onSummary?: (summary: RuntimeTaskSessionSummary) => void;
	onConnectionReady?: (taskId: string) => void;
}) {
	const { containerRef } = usePersistentTerminalSession({
		taskId,
		workspaceId,
		enabled,
		onSummary,
		onConnectionReady,
		sessionStartedAt,
		sessionSummary,
		baseRef,
		terminalBackgroundColor: "terminal-background",
		cursorColor: "cursor-color",
	});

	return <div ref={containerRef} />;
}

describe("usePersistentTerminalSession", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		ensurePersistentTerminalMock.mockReset();
		disposePersistentTerminalMock.mockReset();
		registerTerminalControllerMock.mockReset();
		restoreTaskSessionMock.mockReset();
		restoreTaskSessionMock.mockResolvedValue({ ok: true, summary: null });
		// The reattach cap is deliberately module-level (two lanes must not both ask
		// about one task), so it has to be released between tests.
		resetDetachedPiSessionRestore();
		registerTerminalControllerMock.mockReturnValue(() => {});
		ensurePersistentTerminalMock.mockImplementation(() => createPersistentTerminalMock());
		window.localStorage.clear();
		saveThemeId("default");
		document.documentElement.removeAttribute("data-theme");
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		window.localStorage.clear();
		saveThemeId("default");
		document.documentElement.removeAttribute("data-theme");
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	function createPiSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
		return {
			taskId: "task-a",
			state: "running",
			agentId: "pi",
			workspacePath: "/tmp/task-a",
			pid: 1234,
			startedAt: 100,
			updatedAt: 100,
			lastOutputAt: 90,
			reviewReason: null,
			exitCode: null,
			lastHookAt: 90,
			latestHookActivity: null,
			...overrides,
		};
	}

	function renderPiCard(summary: RuntimeTaskSessionSummary, onSummary?: (summary: RuntimeTaskSessionSummary) => void) {
		return act(async () => {
			root.render(
				<HookHarness
					taskId="task-a"
					workspaceId="project-1"
					sessionStartedAt={summary.startedAt}
					sessionSummary={summary}
					baseRef="main"
					onSummary={onSummary}
				/>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});
	}

	it("asks again after a restore when the card goes detached a second time", async () => {
		// First restart, in one browser tab: the request reattaches the conversation,
		// so it answers with a live process, and the record moves on.
		const restored = createPiSummary({ state: "running", pid: 5678 });
		restoreTaskSessionMock.mockResolvedValue({ ok: true, summary: restored });
		await renderPiCard(createPiSummary({ state: "interrupted", pid: null }));
		expect(restoreTaskSessionMock).toHaveBeenCalledTimes(1);

		// Kanban restarts a second time and the tab reconnects. The card is `interrupted`
		// with no pid again - the very shape the successful restore was asked about - so
		// an attempt that kept its key on success leaves both lanes silent and the card
		// on a dead conversation for the rest of the session.
		await renderPiCard(restored);
		await renderPiCard(createPiSummary({ state: "interrupted", pid: null }));

		expect(restoreTaskSessionMock).toHaveBeenCalledTimes(3);
		expect(restoreTaskSessionMock).toHaveBeenLastCalledWith({
			taskId: "task-a",
			agentId: "pi",
			prompt: "",
			baseRef: "main",
			restoreDetachedSession: true,
		});
	});

	it("asks again once the same card turns genuinely recoverable", async () => {
		// Opened while the process was alive: the server ignores the request, but that
		// must not be allowed to spend the one request that can recover the
		// conversation after a later Kanban restart, in the same browser tab.
		await renderPiCard(createPiSummary({ state: "running", pid: 1234 }));
		expect(restoreTaskSessionMock).toHaveBeenCalledTimes(1);

		await renderPiCard(createPiSummary({ state: "interrupted", pid: null }));

		expect(restoreTaskSessionMock).toHaveBeenCalledTimes(2);
		expect(restoreTaskSessionMock).toHaveBeenLastCalledWith({
			taskId: "task-a",
			agentId: "pi",
			prompt: "",
			baseRef: "main",
			restoreDetachedSession: true,
		});
	});

	it("lets a later attempt through after a reattach failed", async () => {
		// A transport failure leaves the conversation exactly where it was, so the cap
		// must not outlive the attempt: reopening the card has to be able to try again.
		restoreTaskSessionMock.mockRejectedValueOnce(new Error("connection lost"));
		await renderPiCard(createPiSummary({ state: "interrupted", pid: null }));
		expect(restoreTaskSessionMock).toHaveBeenCalledTimes(1);

		// Reopening the card is a fresh mount, and the failed attempt must not have
		// spent the card's key for the rest of the page session.
		act(() => {
			root.unmount();
		});
		root = createRoot(container);
		await renderPiCard(createPiSummary({ state: "interrupted", pid: null }));

		expect(restoreTaskSessionMock).toHaveBeenCalledTimes(2);
		expect(restoreTaskSessionMock).toHaveBeenLastCalledWith({
			taskId: "task-a",
			agentId: "pi",
			prompt: "",
			baseRef: "main",
			restoreDetachedSession: true,
		});
	});

	it("reattaches a persisted Pi review session exactly once without a prompt", async () => {
		const onSummary = vi.fn();
		const saved = {
			taskId: "task-a",
			state: "awaiting_review" as const,
			agentId: "pi" as const,
			workspacePath: "/tmp/task-a",
			pid: 1234,
			startedAt: 100,
			updatedAt: 100,
			lastOutputAt: 90,
			reviewReason: "hook" as const,
			exitCode: null,
			lastHookAt: 90,
			latestHookActivity: null,
		};
		const restored = { ...saved, pid: 5678, startedAt: 200 };
		restoreTaskSessionMock.mockResolvedValue({ ok: true, summary: restored });
		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-a"
					workspaceId="project-1"
					sessionStartedAt={100}
					sessionSummary={saved}
					baseRef="main"
					onSummary={onSummary}
				/>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(restoreTaskSessionMock).toHaveBeenCalledWith({
			taskId: "task-a",
			agentId: "pi",
			prompt: "",
			baseRef: "main",
			restoreDetachedSession: true,
		});
		expect(onSummary).toHaveBeenCalledWith(restored);
		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-a"
					workspaceId="project-1"
					sessionStartedAt={100}
					sessionSummary={saved}
					baseRef="main"
					onSummary={onSummary}
				/>,
			);
		});
		expect(restoreTaskSessionMock).toHaveBeenCalledTimes(1);
	});

	it("does not auto-restore intentionally stopped Pi sessions", async () => {
		const saved = {
			taskId: "task-a",
			state: "awaiting_review" as const,
			agentId: "pi" as const,
			workspacePath: "/tmp/task-a",
			pid: null,
			startedAt: 100,
			updatedAt: 120,
			lastOutputAt: 90,
			reviewReason: "exit" as const,
			exitCode: 0,
			lastHookAt: 90,
			latestHookActivity: null,
		};
		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-a"
					workspaceId="project-1"
					sessionStartedAt={100}
					sessionSummary={saved}
					baseRef="main"
				/>,
			);
		});
		expect(restoreTaskSessionMock).not.toHaveBeenCalled();
	});

	it("resets the persistent terminal in place when a new session starts for the same task", async () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});

		expect(disposePersistentTerminalMock).not.toHaveBeenCalled();
		expect(ensurePersistentTerminalMock).toHaveBeenCalledTimes(1);
		expect(terminal.reset).not.toHaveBeenCalled();

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={200} />);
		});

		expect(disposePersistentTerminalMock).not.toHaveBeenCalled();
		expect(terminal.reset).toHaveBeenCalledTimes(1);
		expect(ensurePersistentTerminalMock).toHaveBeenCalledTimes(2);
	});

	it("does not dispose when the selected task changes", async () => {
		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});

		await act(async () => {
			root.render(<HookHarness taskId="task-b" workspaceId="project-1" sessionStartedAt={200} />);
		});

		expect(disposePersistentTerminalMock).not.toHaveBeenCalled();
		expect(ensurePersistentTerminalMock).toHaveBeenCalledTimes(2);
	});

	it("disposes terminal when disabled", async () => {
		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} enabled />);
		});

		disposePersistentTerminalMock.mockClear();

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} enabled={false} />);
		});

		expect(disposePersistentTerminalMock).toHaveBeenCalledTimes(1);
		expect(disposePersistentTerminalMock).toHaveBeenCalledWith("project-1", "task-a");
	});

	it("does not remount when callback props change", async () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-a"
					workspaceId="project-1"
					sessionStartedAt={100}
					onSummary={() => {}}
					onConnectionReady={() => {}}
				/>,
			);
		});

		expect(terminal.mount).toHaveBeenCalledTimes(1);
		expect(terminal.unmount).not.toHaveBeenCalled();

		await act(async () => {
			root.render(
				<HookHarness
					taskId="task-a"
					workspaceId="project-1"
					sessionStartedAt={100}
					onSummary={() => {}}
					onConnectionReady={() => {}}
				/>,
			);
		});

		expect(terminal.mount).toHaveBeenCalledTimes(1);
		expect(terminal.unmount).not.toHaveBeenCalled();
	});

	it("updates terminal appearance when the active theme changes", async () => {
		const terminal = createPersistentTerminalMock();
		ensurePersistentTerminalMock.mockReturnValue(terminal);

		await act(async () => {
			root.render(<HookHarness taskId="task-a" workspaceId="project-1" sessionStartedAt={100} />);
		});

		expect(ensurePersistentTerminalMock).toHaveBeenCalledWith(
			expect.objectContaining({
				themeColors: getTerminalThemeColors("default"),
			}),
		);

		await act(async () => {
			saveThemeId("graphite");
		});

		expect(ensurePersistentTerminalMock).toHaveBeenLastCalledWith(
			expect.objectContaining({
				themeColors: getTerminalThemeColors("graphite"),
			}),
		);
	});
});
