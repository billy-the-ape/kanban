/**
 * AA-ACTIVITY: keeping the reader's place while a transcript changes underneath
 * them.
 *
 * Two different pages can arrive while the reader is scrolled back, and they pull
 * in opposite directions. The page the reader asked for is added *above* the row
 * they were looking at, so the view has to move down by exactly what was added. A
 * live page is added *below*, so the view must not move at all. A single height
 * delta cannot tell those two apart, and treating both as a prepend shifts the
 * reader for one of them — which is what a live poll landing mid-page did.
 *
 * So the position is held as a row plus its distance from the top edge, and the
 * row is put back where it was. That is correct for either page, in either order,
 * and a no-op when nothing moved.
 */

/** Where the reader was looking, measured against the container's top edge. */
export interface TranscriptAnchor {
	/** Stable transcript entry id, which survives paging, polling, and restarts. */
	id: string;
	/** Distance from the container's top edge to the top of the row. */
	offset: number;
	/** Id of the first row on screen when the anchor was taken. */
	firstId: string | null;
}

/** A rendered row, reduced to what the anchor math needs. */
export interface TranscriptRowPosition {
	id: string;
	/** Distance from the container's top edge to the top of the row. */
	top: number;
	/** Distance from the container's top edge to the bottom of the row. */
	bottom: number;
}

/** Result of putting the anchor back where it was. */
export interface TranscriptAnchorRestore {
	/** Scroll offset the container should hold. */
	scrollTop: number;
	/** False while the page the anchor was taken for is still on its way. */
	release: boolean;
}

/**
 * The first row still reaching into the viewport, and how far below the top edge
 * it starts. Rows above the viewport are skipped because the reader is not looking
 * at them; a container with no visible row has nothing to anchor on.
 */
export function captureAnchor(rows: readonly TranscriptRowPosition[]): TranscriptAnchor | null {
	const firstId = rows[0]?.id ?? null;
	for (const row of rows) {
		if (row.bottom > 0) {
			return { id: row.id, offset: row.top, firstId };
		}
	}
	return null;
}

/**
 * Puts the anchored row back at the offset the reader had chosen.
 *
 * The anchor is released only when the first row on screen changed, which is the
 * one thing that means "the page the reader asked for has landed". Until then an
 * intervening live page re-anchors to the same row — normally a no-op — instead of
 * consuming the anchor and letting the real prepend move the reader afterwards.
 * An anchored row that left the window (the browser holds a bounded window) releases
 * it too: inventing a position would be worse than leaving the view alone.
 */
export function restoreAnchor(
	anchor: TranscriptAnchor,
	rows: readonly TranscriptRowPosition[],
	scrollTop: number,
): TranscriptAnchorRestore {
	const firstId = rows[0]?.id ?? null;
	const row = rows.find((candidate) => candidate.id === anchor.id);
	if (!row) {
		return { scrollTop, release: true };
	}
	return { scrollTop: scrollTop + (row.top - anchor.offset), release: firstId !== anchor.firstId };
}
