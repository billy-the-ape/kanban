import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PreviewProfileSettings } from "@/components/shared/preview-profile-settings";
import { makePreviewProfile, makePreviewProjectGet } from "@/preview/preview-test-fixtures";

const api = vi.hoisted(() => ({
	getProjectProfile: vi.fn(),
	saveProjectProfile: vi.fn(),
}));
const notifyError = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		preview: {
			getProjectProfile: { query: api.getProjectProfile },
			saveProjectProfile: { mutate: api.saveProjectProfile },
		},
	}),
}));

vi.mock("@/components/app-toaster", () => ({
	showAppToast: vi.fn(),
	notifyError,
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function renderSettings(): Promise<void> {
	await act(async () => {
		root.render(<PreviewProfileSettings workspaceId="ws-1" open />);
	});
	// Let the read resolve and the draft seed.
	for (let attempt = 0; attempt < 12; attempt += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

function inputByLabel(label: string): HTMLInputElement | null {
	return container.querySelector(`input[aria-label="${label}"]`);
}

function typeInto(label: string, value: string): void {
	const input = inputByLabel(label);
	expect(input, `expected an input labelled ${label}`).toBeInstanceOf(HTMLInputElement);
	const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
	act(() => {
		descriptor?.set?.call(input, value);
		(input as HTMLInputElement).dispatchEvent(new Event("input", { bubbles: true }));
	});
}

async function press(text: string): Promise<void> {
	const target = Array.from(container.querySelectorAll("button")).find((button) =>
		button.textContent?.trim().startsWith(text),
	);
	expect(target, `expected a button labelled ${text}`).toBeInstanceOf(HTMLButtonElement);
	await act(async () => {
		(target as HTMLButtonElement).click();
	});
	for (let attempt = 0; attempt < 8; attempt += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

/**
 * Types one character at a time: a field that re-parses and re-renders on every keystroke
 * survives a single-event paste, so this is the only shape that catches it.
 */
function typeEachCharacter(label: string, text: string): void {
	for (let index = 1; index <= text.length; index += 1) {
		typeInto(label, text.slice(0, index));
	}
}

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	api.getProjectProfile.mockResolvedValue(makePreviewProjectGet({ profile: null }));
	api.saveProjectProfile.mockResolvedValue({ ok: true, profile: makePreviewProfile(), issues: [] });
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.clearAllMocks();
});

describe("PreviewProfileSettings (ER-03 project defaults)", () => {
	it("shows the effective defaults as placeholders and nothing as saved", async () => {
		await renderSettings();

		// A project with no profile of its own falls back to the documented defaults,
		// and says so instead of leaving the fields blank-looking.
		expect(container.textContent).toContain("This project has no preview profile");
		expect(inputByLabel("Start command")?.getAttribute("placeholder")).toBe("npm");
		expect(inputByLabel("Application port")?.getAttribute("placeholder")).toBe("5173");
		expect(inputByLabel("Application port")?.value).toBe("5173");
		expect(container.textContent).not.toContain("Saved.");
	});

	it("shows a project's saved profile as its own content", async () => {
		api.getProjectProfile.mockResolvedValue(
			makePreviewProjectGet({ profile: makePreviewProfile({ command: "pnpm", applicationPort: 3000 }) }),
		);
		await renderSettings();

		expect(inputByLabel("Start command")?.value).toBe("pnpm");
		expect(inputByLabel("Application port")?.value).toBe("3000");
	});

	it("saves the edited profile and reports what a live generation does next", async () => {
		api.getProjectProfile.mockResolvedValue(makePreviewProjectGet({ profile: makePreviewProfile() }));
		await renderSettings();

		typeInto("Start command", "pnpm");
		await press("Save profile");

		expect(api.saveProjectProfile).toHaveBeenCalledTimes(1);
		expect(api.saveProjectProfile.mock.calls[0]?.[0]).toMatchObject({
			profile: { command: "pnpm", args: ["run", "dev"], enabled: true, applicationPort: 5173 },
		});
		expect(container.textContent).toContain("pick the new values up on Restart");
	});

	it("sends a clear when a numeric field is emptied instead of leaving the stored value in place", async () => {
		// `undefined` means "the operator did not touch this field" to `mergePreviewProfileSave`, so an
		// emptied Memory/timeout input used to answer `ok: true` and put the old number straight back
		// into the field on the next read — a save that did nothing while claiming it worked. `null` is
		// the contract's clear signal (the one Application port has always used).
		api.getProjectProfile.mockResolvedValue(
			makePreviewProjectGet({
				profile: makePreviewProfile({ readinessTimeoutMs: 45_000, limits: { cpus: 4, memoryMb: 4096, pids: 512 } }),
			}),
		);
		await renderSettings();
		expect(inputByLabel("Memory limit in megabytes")?.value).toBe("4096");
		expect(inputByLabel("Readiness timeout in milliseconds")?.value).toBe("45000");

		typeInto("Memory limit in megabytes", "");
		typeInto("Readiness timeout in milliseconds", "");
		await press("Save profile");

		expect(api.saveProjectProfile).toHaveBeenCalledTimes(1);
		const sent = (api.saveProjectProfile.mock.calls[0]?.[0] as { profile: Record<string, unknown> }).profile;
		expect(sent.readinessTimeoutMs).toBeNull();
		// Only the emptied limit is cleared; the ones left alone keep the project's numbers.
		expect(sent.limits).toEqual({ cpus: 4, memoryMb: null, pids: 512 });
	});

	it("names the field a refused save objected to", async () => {
		// Every validation refusal from the runtime answers `ok: false` with `issues` and **no**
		// `error` (`saveProfile` in src/trpc/preview-api.ts), so a notice built from `error` alone
		// showed only "The profile was refused" — the operator could not tell what to fix. The
		// earlier version of this test hand-supplied an `error` the server never sends here,
		// which is how it stayed green.
		api.getProjectProfile.mockResolvedValue(makePreviewProjectGet({ profile: makePreviewProfile() }));
		api.saveProjectProfile.mockResolvedValue({
			ok: false,
			profile: null,
			issues: [{ field: "command", message: "is not a safe executable name." }],
		});
		await renderSettings();

		await press("Save profile");

		expect(container.querySelector('[data-testid="preview-profile-save-error"]')?.textContent).toContain(
			"command: is not a safe executable name.",
		);
		expect(container.textContent).not.toContain("pick the new values up on Restart");
	});

	it("still shows the runtime's own message when a refusal carries one instead of issues", async () => {
		api.getProjectProfile.mockResolvedValue(makePreviewProjectGet({ profile: makePreviewProfile() }));
		api.saveProjectProfile.mockResolvedValue({
			ok: false,
			profile: null,
			issues: [],
			error: "the profile could not be written (EACCES).",
		});
		await renderSettings();

		await press("Save profile");

		expect(container.querySelector('[data-testid="preview-profile-save-error"]')?.textContent).toContain(
			"the profile could not be written (EACCES).",
		);
		expect(container.textContent).not.toContain("pick the new values up on Restart");
	});

	it("lets an operator type a multi-value list by hand", async () => {
		await renderSettings();

		// Review: Arguments rendered `args.join(" ")` and re-parsed on every keystroke, so
		// the space between two arguments was eaten on its way back into the input.
		typeInto("Start arguments", "");
		typeEachCharacter("Start arguments", "execute step");
		expect(inputByLabel("Start arguments")?.value).toBe("execute step");

		typeInto("Writable paths", "");
		typeEachCharacter("Writable paths", "node_modules/.vite, tmp");
		expect(inputByLabel("Writable paths")?.value).toBe("node_modules/.vite, tmp");

		// Saving straight from a field still stores what the operator typed.
		await press("Save profile");
		expect(api.saveProjectProfile.mock.calls[0]?.[0]).toMatchObject({
			profile: { args: ["execute", "step"], writablePaths: ["node_modules/.vite", "tmp"] },
		});
	});

	it("removes the project profile so the shipped default applies again", async () => {
		api.getProjectProfile.mockResolvedValue(makePreviewProjectGet({ profile: makePreviewProfile() }));
		await renderSettings();

		await press("Remove profile");

		expect(api.saveProjectProfile).toHaveBeenCalledWith({ profile: null });
	});

	it("removes a profile with nothing stored, so the button is not a way to invent one", async () => {
		await renderSettings();
		const remove = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.trim().startsWith("Remove profile"),
		);
		expect(remove?.hasAttribute("disabled")).toBe(true);
		expect(api.saveProjectProfile).not.toHaveBeenCalled();
	});

	it("explains that a disabled feature launches nothing", async () => {
		api.getProjectProfile.mockResolvedValue(
			makePreviewProjectGet({ profile: makePreviewProfile({ enabled: false, command: "sleep" }) }),
		);
		await renderSettings();

		expect(container.textContent).toContain("No task may start a preview environment");
		expect(inputByLabel("Start command")?.value).toBe("sleep");
	});

	it("offers no field for the gateway's addressing, trust, or reach", async () => {
		await renderSettings();

		const labels = Array.from(container.querySelectorAll("input")).map(
			(input) => input.getAttribute("aria-label") ?? "",
		);
		expect(labels).toEqual(
			expect.arrayContaining([
				"Runner image",
				"Start command",
				"Application port",
				"Readiness path",
				"Readiness timeout in milliseconds",
				"CPU limit",
				"Memory limit in megabytes",
				"Process limit",
			]),
		);
		// DNS suffix, certificate, listener, and which board origin may be framed are
		// deployment decisions: a project profile must not be able to widen them.
		const administrative =
			/tailscale|certificate|\btls\b|\bdns\b|listen|origin|token|grant|shared secret|allowed host/i;
		for (const label of labels) {
			expect(label.toLowerCase()).not.toMatch(administrative);
		}
		// Where they live is stated rather than left to guesswork.
		expect(container.textContent).toContain("stay deployment-side environment variables");
		expect(container.textContent).toContain("not editable here");
	});
});
