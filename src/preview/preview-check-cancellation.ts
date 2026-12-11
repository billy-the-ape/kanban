// ER-07: the active-check registry, and the one place the preview lifecycle
// reaches into the check feature.
//
// This module is deliberately a leaf: it imports nothing from the preview
// stack, so `preview-service.ts` can cancel checks when a generation stops
// without creating a cycle (the check runner imports the preview registry, the
// registry must never be imported back by the service).
//
// The handle is the only cancellation seam a running check exposes: the runner
// registers it before the worker spawns, and every generation-retirement lane
// (Stop, Restart, task cleanup, project removal, shutdown) calls
// `cancelActiveChecksForGeneration`. A check cancelled this way settles as
// `cancelled`; a worker result that arrives late is discarded, never attached.

export interface ActivePreviewCheck {
	taskId: string;
	generationId: string;
	/** Kills the worker and marks the run cancelled; safe to call more than once. */
	cancel: (reason: string) => void;
}

const activeChecks = new Set<ActivePreviewCheck>();

export function addActivePreviewCheck(check: ActivePreviewCheck): void {
	activeChecks.add(check);
}

export function removeActivePreviewCheck(check: ActivePreviewCheck): void {
	activeChecks.delete(check);
}

export function countActivePreviewChecks(): number {
	return activeChecks.size;
}

export function hasActivePreviewCheckForTask(taskId: string): boolean {
	for (const check of activeChecks) {
		if (check.taskId === taskId) {
			return true;
		}
	}
	return false;
}

/**
 * Cancels every active check bound to one task generation. Idempotent: a lane
 * that already cancelled (or never had to) simply finds nothing to do.
 * Returns how many handles fired.
 */
export function cancelActiveChecksForGeneration(taskId: string, generationId: string): number {
	let cancelled = 0;
	for (const check of [...activeChecks]) {
		if (check.taskId === taskId && check.generationId === generationId) {
			activeChecks.delete(check);
			check.cancel("the owning preview generation stopped");
			cancelled += 1;
		}
	}
	return cancelled;
}

/** Runtime shutdown: nothing may outlive the process that started it. */
export function cancelAllActivePreviewChecks(reason: string): number {
	let cancelled = 0;
	for (const check of [...activeChecks]) {
		activeChecks.delete(check);
		check.cancel(reason);
		cancelled += 1;
	}
	return cancelled;
}

/** Test seam: forget every registration without firing cancels. */
export function resetActivePreviewChecks(): void {
	activeChecks.clear();
}
