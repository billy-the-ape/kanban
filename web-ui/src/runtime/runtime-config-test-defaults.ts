import type { RuntimeConfigResponse } from "@/runtime/types";

/**
 * AUTOREV-01 added auto-review settings and the reviewer harness catalog to
 * every runtime config response. Test fixtures that only exercise pre-AUTOREV-01
 * fields spread these defaults instead of repeating the new required fields.
 */
export const autoReviewTestDefaults: Pick<
	RuntimeConfigResponse,
	| "autoReviewHarnessId"
	| "autoReviewMaxIterations"
	| "autoReviewCanApprove"
	| "autoReviewPromptTemplate"
	| "autoReviewPromptTemplateDefault"
	| "autoReviewRolloutMode"
	| "reviewHarnessCatalog"
> = {
	autoReviewHarnessId: null,
	autoReviewMaxIterations: 8,
	autoReviewCanApprove: false,
	autoReviewPromptTemplate: "Review the PR.",
	autoReviewPromptTemplateDefault: "Review the PR.",
	autoReviewRolloutMode: "off",
	reviewHarnessCatalog: { harnesses: [] },
};
