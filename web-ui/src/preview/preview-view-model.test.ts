import { describe, expect, it } from "vitest";
import { makePreviewEffective, makePreviewStatus } from "@/preview/preview-test-fixtures";
import {
	clearPreviewOverrideField,
	describePreviewDependencySource,
	describePreviewEnvEntry,
	describePreviewHost,
	describePreviewStage,
	describePreviewState,
	isPreviewFieldOverridden,
	isPreviewGenerationLive,
	isPreviewOverrideEmpty,
	isTransientPreviewState,
	PREVIEW_FRAME_ALLOW,
	PREVIEW_FRAME_SANDBOX,
	previewDependencyLines,
	previewFrameUrl,
	previewMayBeStopped,
	previewMayResetData,
	previewResetDisabledReason,
	previewStartDisabledReason,
	previewStopLabel,
	summarizePreviewLaunch,
	summarizePreviewOverride,
} from "@/preview/preview-view-model";
import type { RuntimePreviewDependencyStatus } from "@/runtime/types";

describe("preview frame capabilities (ER-03)", () => {
	it("gives the frame what an app needs to run, and nothing that reaches outside it", () => {
		const sandbox = PREVIEW_FRAME_SANDBOX.split(/\s+/);
		// Storage on the preview's own origin: without allow-same-origin the frame
		// gets an opaque origin, its localStorage throws, and the HMR socket it opens
		// carries `Origin: null`, which ER-02's gateway refuses.
		expect(sandbox).toEqual(
			expect.arrayContaining(["allow-scripts", "allow-same-origin", "allow-forms", "allow-modals"]),
		);
		expect(PREVIEW_FRAME_SANDBOX).not.toContain("allow-top-navigation");
		expect(PREVIEW_FRAME_SANDBOX).not.toContain("allow-popups");
		expect(PREVIEW_FRAME_SANDBOX).not.toContain("allow-downloads");
		expect(PREVIEW_FRAME_SANDBOX).not.toContain("allow-pointer-lock");
	});

	it("denies every device- and presence-shaped capability by name", () => {
		const denied = PREVIEW_FRAME_ALLOW.split(";").map((entry) => entry.trim());
		for (const feature of [
			"camera=()",
			"microphone=()",
			"display-capture=()",
			"geolocation=()",
			"usb=()",
			"serial=()",
			"hid=()",
			"bluetooth=()",
			"top-navigation=()",
		]) {
			expect(denied).toContain(feature);
		}
	});
});

describe("preview status wording (ER-03)", () => {
	it("calls a transitional state transitional and a live generation live", () => {
		expect(isTransientPreviewState("starting")).toBe(true);
		expect(isTransientPreviewState("stopping")).toBe(true);
		expect(isTransientPreviewState("ready")).toBe(false);
		expect(isTransientPreviewState(undefined)).toBe(false);
		expect(isPreviewGenerationLive(makePreviewStatus({ state: "ready", generationId: "g1" }))).toBe(true);
		expect(isPreviewGenerationLive(makePreviewStatus({ state: "failed", generationId: "g1" }))).toBe(false);
		expect(isPreviewGenerationLive(null)).toBe(false);
		expect(describePreviewState("ready").label).toBe("Running");
		expect(describePreviewState("absent").label).toBe("Stopped");
		expect(describePreviewStage(makePreviewStatus({ stage: "readiness_waiting" }))).toBe(
			"Waiting for the app to answer",
		);
	});

	it("names a Stop during startup as the cancel it is", () => {
		expect(previewStopLabel(makePreviewStatus({ state: "starting" }))).toBe("Cancel startup");
		expect(previewStopLabel(makePreviewStatus({ state: "ready" }))).toBe("Stop environment");
		expect(previewMayBeStopped(makePreviewStatus({ state: "absent" }))).toBe(false);
		expect(previewMayBeStopped(makePreviewStatus({ state: "failed", generationId: "g1" }))).toBe(false);
		expect(previewMayBeStopped(makePreviewStatus({ state: "stopping", generationId: "g1" }))).toBe(true);
	});

	it("quotes the runtime's reason for a disabled Start instead of inventing one", () => {
		expect(previewStartDisabledReason(null)).toBe("The preview environment status could not be read.");
		expect(previewStartDisabledReason(makePreviewStatus({ featureEnabled: false }))).toContain(
			"no preview runner is configured",
		);
		expect(
			previewStartDisabledReason(makePreviewStatus({ blockers: ["The task worktree does not exist yet."] })),
		).toBe("The task worktree does not exist yet.");
		expect(
			previewStartDisabledReason(
				makePreviewStatus({ profileIssues: [{ field: "command", message: "the command is empty." }] }),
			),
		).toBe("the command is empty.");
		expect(previewStartDisabledReason(makePreviewStatus())).toBeNull();
	});

	it("frames the generation's origin plus the profile entry path", () => {
		expect(previewFrameUrl(makePreviewStatus({ gatewayUrl: null, entryPath: null }))).toBeNull();
		expect(
			previewFrameUrl(makePreviewStatus({ gatewayUrl: "https://g1.preview.example.ts.net", entryPath: "/" })),
		).toBe("https://g1.preview.example.ts.net");
		expect(
			previewFrameUrl(
				makePreviewStatus({ gatewayUrl: "https://g1.preview.example.ts.net", entryPath: "/dashboard" }),
			),
		).toBe("https://g1.preview.example.ts.net/dashboard");
		expect(describePreviewHost("https://g1.preview.example.ts.net:3485/dashboard")).toBe(
			"g1.preview.example.ts.net:3485",
		);
		expect(describePreviewHost("not a url")).toBe("the preview origin");
	});
});

describe("masked environment entries (ER-03)", () => {
	it("shows a secret as its reference and says when nothing could resolve it", () => {
		const effective = makePreviewEffective();
		const entries = effective.profile ? effective.profile.env : [];
		const plain = entries.find((entry) => entry.kind === "plain");
		const secret = entries.find((entry) => entry.kind === "secret_ref");
		expect(plain).toBeDefined();
		expect(secret).toBeDefined();
		if (!plain || !secret) {
			return;
		}
		const describedPlain = describePreviewEnvEntry(plain);
		const describedSecret = describePreviewEnvEntry(secret);
		expect(describedPlain.secret).toBe(false);
		expect(describedPlain.text).toBe("http://127.0.0.1:9000");
		expect(describedSecret.secret).toBe(true);
		expect(describedSecret.text).toContain("dev/db-password");
		expect(describedSecret.text).not.toContain("••••");
		expect(describePreviewEnvEntry({ ...secret, resolved: false }).unresolved).toBe(true);
	});
});

describe("per-task override labeling (ER-03)", () => {
	it("labels an inherited field as inherited and an explicit empty list as overridden", () => {
		expect(isPreviewFieldOverridden(null, "args")).toBe(false);
		expect(isPreviewFieldOverridden({ args: [] }, "args")).toBe(true);
		expect(isPreviewFieldOverridden({ applicationPort: 4000 }, "applicationPort")).toBe(true);
		expect(summarizePreviewOverride({ command: "pnpm", args: ["dev"] })).toBe("Start command, Arguments");
		expect(summarizePreviewOverride({})).toBeNull();
	});

	it("dropping the last field leaves no override behind", () => {
		const cleared = clearPreviewOverrideField({ command: "pnpm" }, "command");
		expect(cleared).toBeNull();
		expect(isPreviewOverrideEmpty(null)).toBe(true);
		const partial = clearPreviewOverrideField({ command: "pnpm", entryPath: "/x" }, "command");
		expect(partial).toEqual({ entryPath: "/x" });
	});
});

describe("preview reset gating (ER-05)", () => {
	it("keeps the reset control reachable when a stopped task reports a retained quota", () => {
		// The post-restart shape: no runtime exists in this process, so the status says "absent",
		// but the retained volume outlived the Stop and the restart, and the runtime derives the
		// quota from the profile. The reset lane exists for exactly this case.
		const stopped = makePreviewStatus({ state: "absent", retainedQuotaMb: 256 });
		expect(previewMayResetData(stopped)).toBe(true);
		expect(previewResetDisabledReason(stopped)).toBeNull();

		const failed = makePreviewStatus({ state: "failed", retainedQuotaMb: 256 });
		expect(previewMayResetData(failed)).toBe(true);
	});

	it("hides the reset control when nothing retained is declared, and says so", () => {
		const absent = makePreviewStatus({ state: "absent", retainedQuotaMb: null });
		expect(previewMayResetData(absent)).toBe(false);
		expect(previewResetDisabledReason(absent)).toMatch(/no retained service data/i);
	});

	it("refuses the reset while a generation is live", () => {
		const live = makePreviewStatus({ state: "ready", retainedQuotaMb: 256 });
		expect(previewMayResetData(live)).toBe(false);
		expect(previewResetDisabledReason(live)).toMatch(/stop the environment/i);
	});
});

describe("preview dependency lines (ER-05)", () => {
	it("names the source for every unit, even when the runtime reports no detail", () => {
		// `already-present` units always carry a null detail, so a label gated on the detail would
		// render those rows as the bare root name — indistinguishable from "not prepared" — instead
		// of saying what the runtime actually reported.
		const status = makePreviewStatus({
			dependencies: [
				{ root: ".", source: "cache", detail: "restored in 0.9s", cacheKey: "k1" },
				{ root: "web-ui", source: "already-present", detail: null, cacheKey: "k2" },
				{ root: "packages", source: "install", detail: "cold install", cacheKey: "k3" },
			],
		});
		expect(previewDependencyLines(status)).toEqual([
			". — restored from the cache (restored in 0.9s)",
			"web-ui — already installed in the worktree",
			"packages — installed (cold install)",
		]);
	});

	it("labels each dependency source in the operator's terms", () => {
		expect(describePreviewDependencySource("cache")).toBe("restored from the cache");
		expect(describePreviewDependencySource("already-present")).toBe("already installed in the worktree");
		expect(describePreviewDependencySource("skipped")).toBe("skipped");
		expect(describePreviewDependencySource("unprepared")).toBe("not prepared");
	});
});

describe("preview launch summary (ER-05)", () => {
	const units = (...sources: Array<RuntimePreviewDependencyStatus["source"]>) =>
		sources.map((source) => ({ root: source, source, detail: null, cacheKey: null }));

	it("calls a cache-only launch warm and an installed launch cold", () => {
		expect(summarizePreviewLaunch(makePreviewStatus({ dependencies: units("cache") }))?.state).toBe("warm");
		expect(summarizePreviewLaunch(makePreviewStatus({ dependencies: units("install") }))?.state).toBe("cold");
		// A cache hit plus an install is cold: something was actually installed.
		expect(summarizePreviewLaunch(makePreviewStatus({ dependencies: units("cache", "install") }))?.state).toBe(
			"cold",
		);
	});

	it("does not call an all-already-present launch cold", () => {
		// Nothing was installed or restored — the worktree already had its dependencies. Calling that
		// "cold launch: something was installed" would state what the launch never did.
		const summary = summarizePreviewLaunch(
			makePreviewStatus({ dependencies: units("already-present", "already-present") }),
		);
		expect(summary?.state).toBe("neutral");
		expect(summary?.line).toContain("2 already present");
	});

	it("does not call a launch with an unprepared root warm", () => {
		// [cache, skipped] and [cache, failed]: a root was not prepared, so "no install and no
		// download" would hide that — and the unprepared root is counted in the line.
		const skipped = summarizePreviewLaunch(makePreviewStatus({ dependencies: units("cache", "skipped") }));
		expect(skipped?.state).toBe("neutral");
		expect(skipped?.line).toContain("1 not prepared");
		const failed = summarizePreviewLaunch(makePreviewStatus({ dependencies: units("cache", "failed") }));
		expect(failed?.state).toBe("neutral");
		expect(failed?.line).toContain("1 not prepared");
	});

	it("returns null when there is nothing to report", () => {
		expect(summarizePreviewLaunch(makePreviewStatus({ dependencies: [] }))).toBeNull();
	});
});
