import type { ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useTaskWorkspaceSnapshotValue } from "@/stores/workspace-metadata-store";

/**
 * The actions a task's agent panel offers below the conversation. They live here
 * because two panels render the same workflow: the terminal for interactive
 * agents, and the Activity transcript for Pi and OpenCode. Keeping one copy is
 * what stops a card from losing Commit or Complete when its panel changes.
 */

export interface TaskSessionActionsProps {
	taskId: string;
	taskColumnId?: string;
	onCommit?: () => void;
	onOpenPr?: () => void;
	isCommitLoading?: boolean;
	isOpenPrLoading?: boolean;
	showMoveToTrash?: boolean;
	onMoveToTrash?: () => void;
	isMoveToTrashLoading?: boolean;
	showComplete?: boolean;
	onComplete?: () => void;
	isCompleteLoading?: boolean;
	onCancelAutomaticAction?: () => void;
	cancelAutomaticActionLabel?: string | null;
}

export function TaskSessionReviewActions({
	taskId,
	taskColumnId = "in_progress",
	onCommit,
	onOpenPr,
	isCommitLoading = false,
	isOpenPrLoading = false,
}: TaskSessionActionsProps): ReactElement | null {
	const reviewWorkspaceSnapshot = useTaskWorkspaceSnapshotValue(taskId);
	const showReviewGitActions = taskColumnId === "review" && (reviewWorkspaceSnapshot?.changedFiles ?? 0) > 0;

	if (!showReviewGitActions) {
		return null;
	}

	return (
		<div style={{ display: "flex", gap: 6 }}>
			<Button
				variant="primary"
				size="sm"
				style={{ flex: "1 1 0" }}
				disabled={isCommitLoading || isOpenPrLoading}
				onClick={onCommit}
			>
				{isCommitLoading ? "..." : "Commit"}
			</Button>
			<Button
				variant="primary"
				size="sm"
				style={{ flex: "1 1 0" }}
				disabled={isCommitLoading || isOpenPrLoading}
				onClick={onOpenPr}
			>
				{isOpenPrLoading ? "..." : "Open PR"}
			</Button>
		</div>
	);
}

/**
 * The full action stack. Rendered only when there is something to render, so the
 * panels above it do not have to reproduce the conditional.
 */
export function TaskSessionActions(props: TaskSessionActionsProps): ReactElement | null {
	const {
		showComplete,
		onComplete,
		showMoveToTrash,
		onMoveToTrash,
		isMoveToTrashLoading = false,
		isCompleteLoading = false,
		cancelAutomaticActionLabel,
		onCancelAutomaticAction,
	} = props;
	// Same gate the terminal panel has always used, so switching a card's panel
	// cannot quietly add or remove a workflow button.
	const hasAnyAction = (showComplete && onComplete) || (showMoveToTrash && onMoveToTrash);
	if (!hasAnyAction) {
		return null;
	}
	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "8px 12px" }}>
			<TaskSessionReviewActions {...props} />
			{cancelAutomaticActionLabel && onCancelAutomaticAction ? (
				<Button variant="default" fill onClick={onCancelAutomaticAction}>
					{cancelAutomaticActionLabel}
				</Button>
			) : null}
			{showComplete && onComplete ? (
				<Button variant="primary" fill disabled={isCompleteLoading} onClick={onComplete}>
					{isCompleteLoading ? <Spinner size={14} /> : "Complete Task"}
				</Button>
			) : null}
			{showMoveToTrash && onMoveToTrash ? (
				<Button variant="danger" fill disabled={isMoveToTrashLoading} onClick={onMoveToTrash}>
					{isMoveToTrashLoading ? <Spinner size={14} /> : "Move To Trash"}
				</Button>
			) : null}
		</div>
	);
}
