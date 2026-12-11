// ER-08: the Follow rules, tested where they live — pure functions, no DOM.
//
// The pane's one non-negotiable is that a stale or invalid target never drives
// navigation, so the URL builder's refusals get the most attention here.

import { describe, expect, it } from "vitest";

import {
	buildPreviewFollowNavigationUrl,
	describePreviewFollowNoTarget,
	isSafePreviewFollowRoute,
	previewFollowTargetKey,
} from "@/preview/preview-follow-view-model";
import type { RuntimePreviewFollowPublication } from "@/runtime/types";

function publication(
	overrides: Partial<RuntimePreviewFollowPublication> & {
		target?: RuntimePreviewFollowPublication["target"];
	} = {},
): RuntimePreviewFollowPublication {
	const { target, ...rest } = overrides;
	return {
		schemaVersion: 1,
		workspaceId: "ws-1",
		taskId: "task-1",
		generationId: "gen-1",
		turn: 2,
		checkpointCommit: "commit-b",
		publishedAt: 5_000,
		target:
			target === undefined
				? { route: "/demo-project", component: null, source: "mapping", mappingId: "board", changedPaths: [] }
				: target,
		note: null,
		truncated: false,
		...rest,
	};
}

describe("isSafePreviewFollowRoute", () => {
	it("accepts root-relative routes only", () => {
		expect(isSafePreviewFollowRoute("/")).toBe(true);
		expect(isSafePreviewFollowRoute("/demo-project?task=demo4")).toBe(true);
	});

	it("refuses everything a stale or hostile target could carry", () => {
		expect(isSafePreviewFollowRoute("")).toBe(false);
		expect(isSafePreviewFollowRoute("demo-project")).toBe(false);
		expect(isSafePreviewFollowRoute("https://evil.example/x")).toBe(false);
		expect(isSafePreviewFollowRoute("//evil.example/x")).toBe(false);
		expect(isSafePreviewFollowRoute("/a\\b")).toBe(false);
		expect(isSafePreviewFollowRoute("/a/../b")).toBe(false);
		expect(isSafePreviewFollowRoute("/a\u0000b")).toBe(false);
		expect(isSafePreviewFollowRoute(`/${"x".repeat(501)}`)).toBe(false);
	});
});

describe("buildPreviewFollowNavigationUrl", () => {
	it("builds the URL from the live generation's origin plus the validated route", () => {
		expect(
			buildPreviewFollowNavigationUrl({
				gatewayUrl: "https://gen1.preview.example.ts.net",
				route: "/demo-project?task=demo4",
			}),
		).toBe("https://gen1.preview.example.ts.net/demo-project?task=demo4");
	});

	it("carries a component anchor as the opt-in focus query parameter", () => {
		expect(
			buildPreviewFollowNavigationUrl({
				gatewayUrl: "https://gen1.preview.example.ts.net",
				route: "/demo-project",
				component: "task-detail",
			}),
		).toBe("https://gen1.preview.example.ts.net/demo-project?focus=task-detail");
	});

	it("returns null — never a navigation — for anything untrustworthy", () => {
		expect(
			buildPreviewFollowNavigationUrl({
				gatewayUrl: "https://gen1.preview.example.ts.net",
				route: "https://evil.example",
			}),
		).toBeNull();
		expect(buildPreviewFollowNavigationUrl({ gatewayUrl: "not a url", route: "/demo-project" })).toBeNull();
		expect(buildPreviewFollowNavigationUrl({ gatewayUrl: "file:///tmp/x", route: "/demo-project" })).toBeNull();
	});

	it("keeps the route on the gateway origin even for odd route shapes", () => {
		const url = buildPreviewFollowNavigationUrl({
			gatewayUrl: "https://gen1.preview.example.ts.net",
			route: "/a/b?x=1#frag",
		});
		expect(url).not.toBeNull();
		expect(new URL(url ?? "").origin).toBe("https://gen1.preview.example.ts.net");
	});
});

describe("previewFollowTargetKey", () => {
	it("keys a target by turn, checkpoint, route, and anchor", () => {
		expect(previewFollowTargetKey(publication())).toBe("2:commit-b:/demo-project:");
		expect(
			previewFollowTargetKey(
				publication({
					target: {
						route: "/demo-project",
						component: "task-detail",
						source: "hint",
						mappingId: "detail",
						changedPaths: [],
					},
				}),
			),
		).toBe("2:commit-b:/demo-project:task-detail");
	});

	it("is null without a target — there is nothing to follow, and nothing to navigate twice", () => {
		expect(previewFollowTargetKey(publication({ target: null, note: "why" }))).toBeNull();
		expect(previewFollowTargetKey(null)).toBeNull();
	});

	it("changes with the turn, so each completed turn navigates at most once", () => {
		expect(previewFollowTargetKey(publication({ turn: 3 }))).not.toBe(previewFollowTargetKey(publication()));
		expect(previewFollowTargetKey(publication({ checkpointCommit: "commit-c" }))).not.toBe(
			previewFollowTargetKey(publication()),
		);
	});
});

describe("describePreviewFollowNoTarget", () => {
	it("reports the publication's own note and nothing else", () => {
		expect(describePreviewFollowNoTarget(publication({ target: null, note: "ambiguous" }))).toBe("ambiguous");
		expect(describePreviewFollowNoTarget(publication())).toBeNull();
		expect(describePreviewFollowNoTarget(null)).toBeNull();
	});
});
