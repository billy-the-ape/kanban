import { describe, expect, it } from "vitest";

import {
	captureAnchor,
	restoreAnchor,
	type TranscriptAnchor,
	type TranscriptRowPosition,
} from "@/components/detail-panels/transcript-anchor";

/**
 * AA-ACTIVITY: the promise a reader makes when they scroll back through a long run
 * is that the transcript stays put while it keeps growing. These are the two cases
 * that used to be told apart by one height formula and were not: a page added above
 * the row being read, and a live page added below it.
 */

function row(id: string, top: number, height = 20): TranscriptRowPosition {
	return { id, top, bottom: top + height };
}

describe("captureAnchor", () => {
	it("anchors the first row still reaching into the viewport", () => {
		// Rows above the viewport have negative bottoms: the reader is not looking
		// at them.
		const anchor = captureAnchor([row("a1", -100), row("a2", -30), row("a3", 10), row("a4", 30)]);

		expect(anchor).toEqual({ id: "a3", offset: 10, firstId: "a1" });
	});

	it("has nothing to anchor on when no row reaches the viewport", () => {
		expect(captureAnchor([row("a1", -40)])).toBeNull();
	});
});

describe("restoreAnchor", () => {
	const anchor: TranscriptAnchor = { id: "a3", offset: 10, firstId: "a3" };

	it("holds the reading position across a live page appended below", () => {
		// The rows below the anchor got taller or longer; the anchor did not move.
		const restored = restoreAnchor(anchor, [row("a3", 10), row("a4", 30), row("a5", 50)], 0);

		expect(restored).toEqual({ scrollTop: 0, release: false });
	});

	it("moves down by exactly what an older page added above", () => {
		// Three rows were prepended, so the anchor now sits 60px lower.
		const restored = restoreAnchor(anchor, [row("a0", 0), row("a1", 20), row("a2", 40), row("a3", 60)], 0);

		expect(restored).toEqual({ scrollTop: 50, release: true });
	});

	it("keeps the anchor while the page the reader asked for is still on its way", () => {
		// A poll landed first and appended below: re-anchoring is a no-op, and the
		// anchor must survive for the prepend that has not happened yet.
		const afterLive = restoreAnchor(anchor, [row("a3", 10), row("a4", 30)], 0);
		expect(afterLive).toEqual({ scrollTop: 0, release: false });

		// Then the reader's own page lands.
		const afterOlder = restoreAnchor(anchor, [row("a1", -30), row("a2", -10), row("a3", 10)], 0);
		expect(afterOlder).toEqual({ scrollTop: 0, release: true });
	});

	it("releases an anchor whose row left the bounded window", () => {
		const restored = restoreAnchor(anchor, [row("b7", 0), row("b8", 20)], 100);

		// Inventing a position would be worse than leaving the view where it is.
		expect(restored).toEqual({ scrollTop: 100, release: true });
	});
});
