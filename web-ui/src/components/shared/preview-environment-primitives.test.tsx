import { act, type ReactElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PreviewEnvEntryEditor } from "@/components/shared/preview-environment-primitives";
import type { RuntimePreviewEnvEntry } from "@/runtime/types";

/**
 * ER-03 review: the shared environment-entry editor is the only place an operator can
 * declare a development variable, and it had two defects that were invisible to tests that
 * set values programmatically — a row keyed on the value being typed (so the input was
 * destroyed on the first keystroke) and a kind select wired to `onSelect`, which React never
 * fires for a `<select>`. Both are only observable by *typing* and by *changing a select*,
 * so that is exactly what this file does.
 */
const emitted = vi.hoisted((): RuntimePreviewEnvEntry[][] => []);

/**
 * A real owner of the list, so a keystroke goes through the same state update the task editor
 * and the settings form perform. Driving the component with a fixed prop instead would hide
 * exactly the two defects this file exists for.
 */
function EditorHarness({ initial }: { initial: RuntimePreviewEnvEntry[] }): ReactElement {
	const [rows, setRows] = useState<RuntimePreviewEnvEntry[]>(initial);
	return (
		<PreviewEnvEntryEditor
			entries={rows}
			onChange={(next) => {
				setRows(next);
				emitted.push(next);
			}}
		/>
	);
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function renderHarness(initial: RuntimePreviewEnvEntry[]): Promise<void> {
	emitted.length = 0;
	await act(async () => {
		root.render(<EditorHarness initial={initial} />);
	});
}

function inputByLabel(label: string): HTMLInputElement {
	const element = container.querySelector(`input[aria-label="${label}"]`);
	expect(element).toBeInstanceOf(HTMLInputElement);
	return element as HTMLInputElement;
}

function selectByLabel(label: string): HTMLSelectElement {
	const element = container.querySelector(`select[aria-label="${label}"]`);
	expect(element).toBeInstanceOf(HTMLSelectElement);
	return element as HTMLSelectElement;
}

/** One keystroke: the value the browser would hold, then the input event React listens to. */
function typeCharacter(input: HTMLInputElement, character: string): void {
	const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
	act(() => {
		descriptor?.set?.call(input, input.value + character);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

/** The operator's own action on a select: choose an option, which fires `change`. */
function chooseOption(select: HTMLSelectElement, value: string): void {
	const descriptor = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value");
	act(() => {
		descriptor?.set?.call(select, value);
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
}

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	emitted.length = 0;
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.clearAllMocks();
});

describe("PreviewEnvEntryEditor (ER-03 review)", () => {
	it("lets an operator type a variable name without losing the input", async () => {
		await renderHarness([{ kind: "plain", name: "", value: "" }]);
		const nameInput = inputByLabel("Environment variable 1 name");
		nameInput.focus();

		for (const character of "PORT") {
			typeCharacter(nameInput, character);
			// A row keyed on the name being typed hands React a new key on every character,
			// and it answers that by unmounting the focused input — so focus is the assertion
			// that the row survived its own keystroke, not just that the text looks right.
			expect(document.activeElement).toBe(nameInput);
		}

		expect(nameInput.value).toBe("PORT");
		expect(emitted.at(-1)).toEqual([{ kind: "plain", name: "PORT", value: "" }]);
	});

	it("keeps typing a value on a row another field was edited on", async () => {
		await renderHarness([{ kind: "plain", name: "API_URL", value: "" }]);
		const valueInput = inputByLabel("Environment variable 1 value");
		valueInput.focus();

		typeCharacter(valueInput, "h");
		typeCharacter(valueInput, "i");

		expect(document.activeElement).toBe(valueInput);
		expect(valueInput.value).toBe("hi");
		expect(emitted.at(-1)).toEqual([{ kind: "plain", name: "API_URL", value: "hi" }]);
	});

	it("changes an entry's kind from the select", async () => {
		await renderHarness([{ kind: "plain", name: "DEV_TOKEN", value: "local" }]);

		chooseOption(selectByLabel("Environment variable 1 kind"), "secret_ref");

		// The controlled select has to show the choice too; before this it snapped straight
		// back to "Plain value", so a secret reference could not be created in the UI at all.
		expect(selectByLabel("Environment variable 1 kind").value).toBe("secret_ref");
		expect(emitted.at(-1)).toEqual([{ kind: "secret_ref", name: "DEV_TOKEN", secretRef: "" }]);
		// ...and the reference field it just unlocked is where the operator types the ref.
		expect(inputByLabel("Environment variable 1 secret reference").value).toBe("");
	});

	it("keeps the value when switching a secret back to a plain value", async () => {
		await renderHarness([{ kind: "secret_ref", name: "DEV_TOKEN", secretRef: "dev/token" }]);
		const kindSelect = selectByLabel("Environment variable 1 kind");
		expect(kindSelect.value).toBe("secret_ref");

		chooseOption(kindSelect, "plain");

		expect(emitted.at(-1)).toEqual([{ kind: "plain", name: "DEV_TOKEN", value: "" }]);
		expect(inputByLabel("Environment variable 1 value").value).toBe("");
	});
});
