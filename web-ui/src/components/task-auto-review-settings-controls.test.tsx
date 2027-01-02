import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskAutoReviewSettingsControls } from "@/components/task-auto-review-settings-controls";

describe("TaskAutoReviewSettingsControls", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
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

	function render(maxIterationsOverride: number | null, onMaxIterationsOverrideChange = vi.fn()): HTMLInputElement {
		act(() => {
			root.render(
				<TaskAutoReviewSettingsControls
					enabled={true}
					onEnabledChange={() => undefined}
					harnessOverride={null}
					onHarnessOverrideChange={() => undefined}
					maxIterationsOverride={maxIterationsOverride}
					onMaxIterationsOverrideChange={onMaxIterationsOverrideChange}
					canApproveOverride={null}
					onCanApproveOverrideChange={() => undefined}
				/>,
			);
		});
		const input = container.querySelector<HTMLInputElement>('input[aria-label="Max review iterations override"]');
		if (!input) {
			throw new Error("iteration input not rendered");
		}
		return input;
	}

	async function setDraft(input: HTMLInputElement, value: string): Promise<void> {
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}

	async function commit(input: HTMLInputElement): Promise<void> {
		await act(async () => {
			input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
		});
	}

	it("keeps a multi-digit draft local until blur", async () => {
		const onChange = vi.fn();
		const input = render(null, onChange);
		await setDraft(input, "16");
		expect(onChange).not.toHaveBeenCalled();
		expect(input.value).toBe("16");
		await commit(input);
		expect(onChange).toHaveBeenCalledWith(16);
	});

	it("shows an inline error for out-of-range values without mutating", async () => {
		const onChange = vi.fn();
		const input = render(null, onChange);
		await setDraft(input, "0");
		await commit(input);
		expect(onChange).not.toHaveBeenCalled();
		expect(container.textContent).toContain("Enter a whole number from 1 to 64");
	});

	it("clears an explicit override when the draft is blank", async () => {
		const onChange = vi.fn();
		const input = render(8, onChange);
		await setDraft(input, "");
		await commit(input);
		expect(onChange).toHaveBeenCalledWith(null);
	});
});
