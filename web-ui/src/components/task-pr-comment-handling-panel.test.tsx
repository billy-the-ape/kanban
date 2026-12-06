import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskPrCommentHandlingPanel } from "@/components/task-pr-comment-handling-panel";
import type { RuntimeTaskPrTrackingState, RuntimeTaskPullRequest } from "@/runtime/types";

const useTaskPrTrackingStateMock = vi.hoisted(() => vi.fn());
const setSettingsMock = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-task-pr-tracking-state", () => ({
	useTaskPrTrackingState: useTaskPrTrackingStateMock,
}));

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: {
			setTaskPrAutomationSettings: { mutate: setSettingsMock },
			resumeTaskPrCommentHandling: { mutate: async () => ({ ok: true, dispatched: false }) },
		},
	}),
}));

const PR: RuntimeTaskPullRequest = {
	provider: "github",
	host: "github.com",
	repository: "octo/repo",
	number: 42,
	url: "https://github.com/octo/repo/pull/42",
	source: "manual",
	createdAt: 1,
};

function makeState(overrides: Partial<RuntimeTaskPrTrackingState>): RuntimeTaskPrTrackingState {
	return {
		enabled: true,
		supported: true,
		pr: PR,
		pendingCount: 0,
		pendingDeadline: null,
		dispatch: null,
		blocker: null,
		resumable: false,
		resumeRequiresAcknowledgment: false,
		...overrides,
	};
}

describe("TaskPrCommentHandlingPanel", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		useTaskPrTrackingStateMock.mockReset();
		setSettingsMock.mockReset();
		setSettingsMock.mockResolvedValue({ ok: true, autoAddressComments: false });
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
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	function render(
		state: RuntimeTaskPrTrackingState,
		pullRequests: RuntimeTaskPullRequest[] = [PR],
		refresh: () => Promise<void> = async () => undefined,
	): void {
		useTaskPrTrackingStateMock.mockReturnValue({ state, isPending: false, refresh });
		act(() => {
			root.render(<TaskPrCommentHandlingPanel workspaceId="w1" taskId="t1" pullRequests={pullRequests} />);
		});
	}

	function toggle(): HTMLButtonElement {
		const element = document.querySelector('[data-testid="task-pr-comment-toggle"]');
		if (!(element instanceof HTMLButtonElement)) {
			throw new Error("toggle not rendered");
		}
		return element;
	}

	it("lets an enabled task turn comment handling off after its PR set becomes ineligible", () => {
		const second: RuntimeTaskPullRequest = { ...PR, number: 43, url: "https://github.com/octo/repo/pull/43" };
		render(makeState({ enabled: true }), [PR, second]);
		expect(toggle().disabled).toBe(false);
		render(makeState({ enabled: false }), [PR, second]);
		expect(toggle().disabled).toBe(true);
	});

	it("keeps the toggle left-aligned with the other PR tracking checkboxes", () => {
		// The toggle used to sit at the right edge of its row while the merge and
		// auto-merge checkboxes below it sit at the left edge, so the column of
		// checkboxes in the PR tracking section was ragged.
		render(makeState({ enabled: true }));
		const row = toggle().parentElement;
		expect(row).not.toBeNull();
		expect(row?.firstElementChild).toBe(toggle());
		// The label stays clickable: it is associated with the checkbox itself.
		const label = row?.querySelector("label");
		expect(label?.textContent).toContain("Handle PR comments");
		expect(toggle().id).not.toBe("");
		expect(label?.htmlFor).toBe(toggle().id);
	});

	it("keeps the requested value until the post-toggle refresh lands", async () => {
		let resolveRefresh: () => void = () => undefined;
		const refresh = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					resolveRefresh = resolve;
				}),
		);
		render(makeState({ enabled: true }), [PR], refresh);
		expect(toggle().getAttribute("data-state")).toBe("checked");
		await act(async () => {
			toggle().click();
		});
		expect(setSettingsMock).toHaveBeenCalledWith({ taskId: "t1", autoAddressComments: false });
		expect(refresh).toHaveBeenCalledTimes(1);
		// The server state still says enabled, but the checkbox does not snap
		// back while the refresh is in flight.
		expect(toggle().getAttribute("data-state")).toBe("unchecked");
		expect(toggle().disabled).toBe(true);
		await act(async () => {
			resolveRefresh();
		});
		expect(toggle().disabled).toBe(false);
	});

	it("keeps the blocker and Resume visible while feedback is still pending", () => {
		// Regression: the pending status line used to hide both the pause
		// reason and the Resume button, so a rate-limit or capture pause
		// could not be cleared from the UI.
		render(
			makeState({
				pendingCount: 1,
				pendingDeadline: Date.now() + 120_000,
				blocker: "Automatic comment handling is paused after 5 attempts in the last hour. Resume to continue.",
				resumable: true,
			}),
		);
		expect(document.querySelector('[data-testid="task-pr-comment-status-pending"]')).toBeNull();
		const blocked = document.querySelector('[data-testid="task-pr-comment-status-blocked"]');
		expect(blocked?.textContent).toContain("paused after 5 attempts");
		expect(document.querySelector('[data-testid="task-pr-comment-resume-button"]')).not.toBeNull();
	});

	it("renders the pending countdown when nothing is paused", () => {
		render(makeState({ pendingCount: 2, pendingDeadline: Date.now() + 120_000 }));
		const pending = document.querySelector('[data-testid="task-pr-comment-status-pending"]');
		expect(pending?.textContent).toContain("Waiting to address 2 new comments");
		expect(document.querySelector('[data-testid="task-pr-comment-status-blocked"]')).toBeNull();
	});
	it("shows a polling failure before any pending feedback without requiring Resume", () => {
		render(
			makeState({
				blocker:
					"Cannot refresh PR feedback: inline comments page 1: stdout maxBuffer length exceeded. Retrying automatically.",
			}),
		);
		const blocked = document.querySelector('[data-testid="task-pr-comment-status-blocked"]');
		expect(blocked?.textContent).toContain("stdout maxBuffer length exceeded");
		expect(blocked?.textContent).toContain("Retrying automatically");
		expect(container.textContent).not.toContain("Watching for review comments");
		expect(document.querySelector('[data-testid="task-pr-comment-resume-button"]')).toBeNull();
	});
	it("shows the dispatch hold and wait duration instead of shortly", () => {
		const now = Date.now();
		render(
			makeState({
				pendingCount: 16,
				pendingDeadline: now - 86_400_000,
				dispatchHold: {
					kind: "writer_active",
					message: "Waiting for the task's running agent to finish.",
					since: now - 120_000,
					lastCheckedAt: now,
					retryAt: now + 30_000,
				},
			}),
		);
		const held = document.querySelector('[data-testid="task-pr-comment-status-held"]');
		expect(held?.textContent).toContain("running agent");
		expect(held?.textContent).toContain("Waiting 2m");
		expect(held?.getAttribute("title")).toContain("Last checked");
		expect(document.querySelector('[data-testid="task-pr-comment-status-pending"]')).toBeNull();
		expect(document.querySelector('[data-testid="task-pr-comment-resume-button"]')).toBeNull();
	});

	it("identifies an overdue intent even before its first recorded hold", () => {
		render(makeState({ pendingCount: 2, pendingDeadline: Date.now() - 60_000 }));
		expect(container.textContent).toContain("dispatch overdue by 1m");
		expect(container.textContent).not.toContain("shortly");
	});
	it("distinguishes queued execution from a Git refresh blocker and exposes Resume", () => {
		const dispatch = {
			dispatchId: "repair",
			attemptedAt: 1,
			fingerprint: { digest: "d", watermark: 1, watermarkTokens: [] },
			ownerRevision: 1,
			status: "waiting" as const,
			turnRef: null,
			error: null,
		};
		render(makeState({ dispatch }));
		expect(document.querySelector('[data-testid="task-pr-comment-status-waiting"]')?.textContent).toContain(
			"feedback refreshes",
		);
		render(
			makeState({
				dispatch: {
					...dispatch,
					status: "failed",
					errorCode: "git_refresh_blocked",
					error: "Git refresh blocked: dirty worktree",
				},
				resumable: true,
			}),
		);
		expect(document.querySelector('[data-testid="task-pr-comment-status-failed"]')?.textContent).toContain(
			"Reconcile the task branch",
		);
		expect(document.querySelector('[data-testid="task-pr-comment-resume-button"]')).not.toBeNull();
	});
});
