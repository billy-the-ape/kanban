import type { DropResult } from "@hello-pangea/dnd";
import { isTaskTranscriptAgent } from "@runtime-agent-transcript-support";
import { getOrderedTaskPullRequests } from "@runtime-pull-request-links";
import {
	Files,
	GitCompareArrows,
	GitPullRequest,
	Globe,
	Link,
	Maximize2,
	MessageSquare,
	Minimize2,
	X,
} from "lucide-react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { notifyError } from "@/components/app-toaster";
import {
	ActivityTranscriptPanel,
	type TranscriptPromptResult,
} from "@/components/detail-panels/activity-transcript-panel";
import { AgentTerminalPanel } from "@/components/detail-panels/agent-terminal-panel";
import { ClineAgentChatPanel, type ClineAgentChatPanelHandle } from "@/components/detail-panels/cline-agent-chat-panel";
import { ColumnContextPanel } from "@/components/detail-panels/column-context-panel";
import { type DiffLineComment, DiffViewerPanel } from "@/components/detail-panels/diff-viewer-panel";
import { FileTreePanel } from "@/components/detail-panels/file-tree-panel";
import { PreviewPanel } from "@/components/detail-panels/preview-panel";
import { TaskDiagnosticsPanel } from "@/components/detail-panels/task-diagnostics-panel";
import { TaskLaunchFailureBanner } from "@/components/detail-panels/task-launch-failure-banner";
import { TaskPromptSection } from "@/components/detail-panels/task-prompt-section";
import { TaskReviewControl } from "@/components/detail-panels/task-review-control";
import { TaskPullRequestLink } from "@/components/task-pull-request-link";
import { TaskPullRequestManagerPopover } from "@/components/task-pull-request-manager";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import type { ClineChatActionResult } from "@/hooks/use-cline-chat-runtime-actions";
import type { ClineChatMessage } from "@/hooks/use-cline-chat-session";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { mayHaveUnstartedLaunch, useTaskLaunchRecovery } from "@/hooks/use-task-launch-recovery";
import { ResizableBottomPane } from "@/resize/resizable-bottom-pane";
import { ResizeHandle } from "@/resize/resize-handle";
import { useCardDetailLayout } from "@/resize/use-card-detail-layout";
import { useResizeDrag } from "@/resize/use-resize-drag";
import { isNativeClineAgentSelected } from "@/runtime/native-agent";
import type {
	RuntimeAgentId,
	RuntimeClineReasoningEffort,
	RuntimeConfigResponse,
	RuntimeTaskPullRequest,
	RuntimeTaskSessionMode,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceChangesMode,
} from "@/runtime/types";
import { useRuntimeWorkspaceChanges } from "@/runtime/use-runtime-workspace-changes";
import { useTaskWorkspaceStateVersionValue } from "@/stores/workspace-metadata-store";
import { useTerminalThemeColors } from "@/terminal/theme-colors";
import { useDetachedPiSessionRestore } from "@/terminal/use-detached-pi-session-restore";
import { type BoardCard, type CardSelection, getTaskAutoReviewCancelButtonLabel } from "@/types";
import { useWindowEvent } from "@/utils/react-use";
import { formatPullRequestLabel } from "@/utils/task-pull-requests";
import { TaskPrTrackingPanel } from "./detail-panels/task-pr-tracking-panel";

// We still poll the open detail diff because line content can change without changing
// the overall file or line counts that drive the shared workspace metadata stream.
const DETAIL_DIFF_POLL_INTERVAL_MS = 4_000;
const DIFF_MODE_ACTIVE_BACKGROUND = "color-mix(in srgb, var(--color-surface-3) 80%, var(--color-text-primary))";

function isTypingTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) {
		return false;
	}
	return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable;
}

function isEventInsideDialog(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest("[role='dialog']") !== null;
}

/** Shared factory for the three horizontal resize-drag handlers in the detail view. */
function useResizeHandler(
	containerRef: React.RefObject<HTMLDivElement | null>,
	ratio: number,
	setRatio: (r: number) => void,
	startDrag: ReturnType<typeof useResizeDrag>["startDrag"],
	invert = false,
): (event: ReactMouseEvent<HTMLDivElement>) => void {
	return useCallback(
		(event: ReactMouseEvent<HTMLDivElement>) => {
			const container = containerRef.current;
			if (!container) {
				return;
			}
			const containerWidth = Math.max(container.offsetWidth, 1);
			const startX = event.clientX;
			const sign = invert ? -1 : 1;
			const applyDelta = (pointerX: number) => {
				setRatio(ratio + sign * ((pointerX - startX) / containerWidth));
			};
			startDrag(event, { axis: "x", cursor: "ew-resize", onMove: applyDelta, onEnd: applyDelta });
		},
		[containerRef, ratio, setRatio, startDrag, invert],
	);
}

function SkeletonLine({ width, mb }: { width: string; mb?: boolean }): React.ReactElement {
	return <div className={cn("kb-skeleton h-[13px] rounded-sm", mb && "mb-[7px]")} style={{ width }} />;
}

function SkeletonFileRow({ width }: { width: string }): React.ReactElement {
	return (
		<div className="mb-0.5 flex items-center gap-2 px-2 py-1.5">
			<div className="kb-skeleton h-3 w-3 rounded-sm" />
			<div className="kb-skeleton h-[13px] rounded-sm" style={{ width }} />
		</div>
	);
}

function WorkspaceChangesLoadingPanel({ panelFlex }: { panelFlex: string }): React.ReactElement {
	return (
		<div className="flex min-h-0 min-w-0 bg-surface-0" style={{ flex: "1.6 1 0" }}>
			<div className="flex flex-1 flex-col border-r border-divider">
				<div className="px-2.5 pt-2.5 pb-1.5">
					<div className="mb-2.5 flex items-center gap-2">
						<div className="kb-skeleton h-3.5 rounded-sm" style={{ width: "62%" }} />
						<div className="kb-skeleton h-4 w-[42px] rounded-full" />
					</div>
					<SkeletonLine width="92%" mb />
					<SkeletonLine width="84%" mb />
					<SkeletonLine width="95%" mb />
					<SkeletonLine width="79%" mb />
					<SkeletonLine width="88%" mb />
					<SkeletonLine width="76%" />
				</div>
				<div className="flex-1" />
			</div>
			<div className="flex flex-col px-2 py-2.5" style={{ flex: panelFlex }}>
				<SkeletonFileRow width="61%" />
				<SkeletonFileRow width="70%" />
				<SkeletonFileRow width="53%" />
				<div className="flex-1" />
			</div>
		</div>
	);
}

function BottomTerminalSection({
	taskId,
	workspaceId,
	summary,
	onSummary,
	onClose,
	subtitle,
	terminalThemeColors,
	onConnectionReady,
	agentCommand,
	onSendAgentCommand,
	paneHeight,
	onPaneHeightChange,
	onCollapse,
	isExpanded,
	onToggleExpand,
}: {
	taskId: string;
	workspaceId: string | null;
	summary: RuntimeTaskSessionSummary | null;
	onSummary: (summary: RuntimeTaskSessionSummary) => void;
	onClose: () => void;
	subtitle?: string | null;
	terminalThemeColors: { surfaceRaised: string; textPrimary: string };
	onConnectionReady?: (taskId: string) => void;
	agentCommand?: string | null;
	onSendAgentCommand?: () => void;
	paneHeight?: number;
	onPaneHeightChange?: (height: number) => void;
	onCollapse?: () => void;
	isExpanded?: boolean;
	onToggleExpand?: () => void;
}): React.ReactElement {
	return (
		<ResizableBottomPane
			minHeight={200}
			initialHeight={paneHeight}
			onHeightChange={onPaneHeightChange}
			onCollapse={onCollapse}
			isExpanded={isExpanded}
		>
			<div className="flex min-w-0 flex-1 px-3">
				<AgentTerminalPanel
					taskId={taskId}
					workspaceId={workspaceId}
					summary={summary}
					onSummary={onSummary}
					showSessionToolbar={false}
					showStopControl
					autoFocus
					onClose={onClose}
					minimalHeaderTitle="Terminal"
					minimalHeaderSubtitle={subtitle}
					panelBackgroundColor="var(--color-surface-1)"
					terminalBackgroundColor={terminalThemeColors.surfaceRaised}
					cursorColor={terminalThemeColors.textPrimary}
					onConnectionReady={onConnectionReady}
					agentCommand={agentCommand}
					onSendAgentCommand={onSendAgentCommand}
					isExpanded={isExpanded}
					onToggleExpand={onToggleExpand}
				/>
			</div>
		</ResizableBottomPane>
	);
}

function WorkspaceChangesMessage({
	text,
	retry,
}: {
	text: string;
	retry?: () => Promise<unknown>;
}): React.ReactElement {
	return (
		<div
			className="kb-empty-state-center flex-1 flex-col gap-2 p-4 text-center text-sm text-text-secondary"
			role="status"
		>
			{text}
			{retry ? (
				<Button size="sm" onClick={() => void retry()}>
					Retry
				</Button>
			) : null}
		</div>
	);
}

function WorkspaceChangesEmptyPanel({ title }: { title: string }): React.ReactElement {
	return (
		<div className="flex min-h-0 min-w-0 bg-surface-0" style={{ flex: "1.6 1 0" }}>
			<div className="kb-empty-state-center flex-1">
				<div className="flex flex-col items-center justify-center gap-3 py-12 text-text-tertiary">
					<GitCompareArrows size={40} />
					<h3 className="font-semibold text-text-secondary">{title}</h3>
				</div>
			</div>
		</div>
	);
}

type MobileTab = "chat" | "diff" | "files" | "preview";

// ER-03: Preview sits immediately before the trailing PR anchors, which is the
// mobile equivalent of the desktop segment living next to PRs. It is a peer tab and
// not a segment inside Diff, because **Start environment** is the primary action of
// a stopped environment, and a stopped environment has no diff to reach it through.
const MOBILE_TABS: { id: MobileTab; label: string; icon: React.ReactElement }[] = [
	{ id: "chat", label: "Chat", icon: <MessageSquare size={14} /> },
	{ id: "diff", label: "Diff", icon: <GitCompareArrows size={14} /> },
	{ id: "files", label: "Files", icon: <Files size={14} /> },
	{ id: "preview", label: "Preview", icon: <Globe size={14} /> },
];

function MobileDetailTabBar({
	activeTab,
	onTabChange,
	taskId,
	workspaceId,
	pullRequests,
}: {
	activeTab: MobileTab;
	onTabChange: (tab: MobileTab) => void;
	/** PRLINK-7: task/workspace scope for the trailing PR anchor and manager. */
	taskId: string;
	workspaceId: string | null;
	/** PRLINK-7: PRs recorded for the selected task (from the board card). */
	pullRequests: RuntimeTaskPullRequest[];
}): React.ReactElement {
	const tabs = MOBILE_TABS;
	// PRLINK-7: display order — the primary winner first, the rest in recorded order.
	const orderedPullRequests = getOrderedTaskPullRequests(pullRequests);
	const primaryPullRequest = orderedPullRequests[0] ?? null;
	// PRLINK-7: the tab bar is keyed by workspace+task at its call site, so this
	// open state (and any pending popover state) is dropped with the task and a
	// late response from task A cannot update task B.
	const [prManagerOpen, setPrManagerOpen] = useState(false);

	return (
		<div className="flex items-center border-b border-border" style={{ minHeight: 36 }}>
			{tabs.map((tab) => (
				<button
					key={tab.id}
					type="button"
					className={cn(
						"relative flex min-w-0 flex-1 items-center justify-center gap-1.5 px-2 py-2 text-xs font-medium transition-colors",
						activeTab === tab.id ? "text-accent" : "text-text-secondary",
					)}
					onClick={() => onTabChange(tab.id)}
				>
					{tab.icon}
					{tab.label}
					{activeTab === tab.id ? <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-accent" /> : null}
				</button>
			))}
			<div className="flex min-w-0 shrink-0 items-center">
				{primaryPullRequest ? (
					<TaskPullRequestLink
						pullRequest={primaryPullRequest}
						variant="compact"
						ariaLabel={`Open ${formatPullRequestLabel(primaryPullRequest, "full")} in ${primaryPullRequest.repository}`}
						dataTestId="mobile-task-pr-primary-anchor"
						className="min-h-11 max-w-24"
					/>
				) : null}
				{workspaceId ? (
					<TaskPullRequestManagerPopover
						key={`${workspaceId}:${taskId}`}
						open={prManagerOpen}
						onOpenChange={setPrManagerOpen}
						workspaceId={workspaceId}
						taskId={taskId}
						pullRequests={pullRequests}
						mobile
						trigger={
							orderedPullRequests.length === 0 ? (
								<Button
									variant="ghost"
									size="sm"
									icon={<Link size={14} />}
									className="min-h-11"
									aria-label="Link pull request"
									data-testid="mobile-task-pr-link-pr-button"
								>
									Link PR
								</Button>
							) : (
								<Button
									variant="ghost"
									size="sm"
									icon={<GitPullRequest size={14} />}
									className="min-h-11 min-w-11"
									aria-label="Manage pull requests"
									data-testid="mobile-task-pr-manage-button"
								/>
							)
						}
					/>
				) : null}
			</div>
		</div>
	);
}

function DiffModeButton({
	active,
	onClick,
	children,
}: {
	active: boolean;
	onClick: () => void;
	children: React.ReactNode;
}): React.ReactElement {
	return (
		<Button
			variant="ghost"
			size="sm"
			onClick={onClick}
			aria-pressed={active}
			className="h-5 rounded-sm text-xs"
			style={
				active
					? {
							backgroundColor: DIFF_MODE_ACTIVE_BACKGROUND,
							color: "var(--color-text-primary)",
						}
					: undefined
			}
		>
			{children}
		</Button>
	);
}

type ToolbarOptions = RuntimeWorkspaceChangesMode | "pull_requests" | "preview";

/**
 * The three lanes of the detail content. Several diff modes share the changes lane, so the
 * lane — not the option — is what the full-width expand claim belongs to.
 */
type DetailLane = "changes" | "pull_requests" | "preview";

function DiffToolbar({
	mode,
	onModeChange,
	prCount,
	isExpanded,
	onToggleExpand,
	hideExpand,
	hidePreview,
	reviewControl,
}: {
	mode: ToolbarOptions;
	onModeChange: (mode: ToolbarOptions) => void;
	/** PRLINK-10: stored pull-request count shown on the PRs segment. */
	prCount: number;
	isExpanded: boolean;
	onToggleExpand: () => void;
	hideExpand?: boolean;
	/**
	 * ER-03: mobile gets Preview as a peer tab beside the PR anchors instead of a
	 * segment here, so the segment is not offered twice for the same card.
	 */
	hidePreview?: boolean;
	/** B-6: review action + verdict, shown for Review-column tasks. */
	reviewControl?: ReactNode;
}): React.ReactElement {
	// ER-03: the Preview segment never owns an expand control. The pane carries its
	// own (with its own accessible name and focus restoration), so two affordances
	// for the same full-viewport toggle could not agree about which one to press.
	const ownsExpand = mode !== "preview";
	return (
		<div className="flex items-center gap-1 border-b border-divider px-2 py-1">
			{isExpanded && ownsExpand ? (
				<Button
					variant="ghost"
					size="sm"
					icon={<X size={14} />}
					onClick={onToggleExpand}
					className="h-5"
					aria-label="Collapse expanded diff view"
				/>
			) : null}
			<div className="inline-flex items-center gap-0.5 rounded-md p-0.5">
				<DiffModeButton active={mode === "working_copy"} onClick={() => onModeChange("working_copy")}>
					All Changes
				</DiffModeButton>
				<DiffModeButton active={mode === "last_turn"} onClick={() => onModeChange("last_turn")}>
					Last Turn
				</DiffModeButton>
				<DiffModeButton active={mode === "pull_requests"} onClick={() => onModeChange("pull_requests")}>
					PRs ({prCount})
				</DiffModeButton>
				{!hidePreview ? (
					<DiffModeButton active={mode === "preview"} onClick={() => onModeChange("preview")}>
						<span data-testid="detail-preview-segment">Preview</span>
					</DiffModeButton>
				) : null}
			</div>
			{reviewControl ? <div className="ml-auto">{reviewControl}</div> : null}
			{!hideExpand && ownsExpand ? (
				<Button
					variant="ghost"
					size="sm"
					icon={isExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
					onClick={onToggleExpand}
					className={cn("h-5", !reviewControl && "ml-auto")}
					aria-label={isExpanded ? "Collapse split diff view" : "Expand split diff view"}
				/>
			) : null}
		</div>
	);
}

/**
 * Which lane a toolbar option belongs to. The changes lane carries several diff modes, so
 * moving between them is *not* a lane change and must not disturb the layout.
 */
function detailLaneOf(option: ToolbarOptions): DetailLane {
	if (option === "preview") {
		return "preview";
	}
	return option === "pull_requests" ? "pull_requests" : "changes";
}

export function CardDetailView({
	selection,
	currentProjectId,
	workspacePath,
	selectedAgentId = null,
	runtimeConfig = null,
	sessionSummary,
	taskSessions,
	onSessionSummary,
	onCardSelect,
	onTaskDragEnd,
	onCreateTask,
	onStartTask,
	onStartAllTasks,
	onClearTrash,
	editingTaskId,
	inlineTaskEditor,
	onEditTask,
	onSaveTaskTitle,
	onCommitTask,
	onOpenPrTask,
	onAgentCommitTask,
	onAgentOpenPrTask,
	onMoveReviewCardToTrash,
	onCompleteReviewCard,
	onRestoreTaskFromTrash,
	onRecoverUnstartedTask,
	onCancelAutomaticTaskAction,
	commitTaskLoadingById,
	openPrTaskLoadingById,
	agentCommitTaskLoadingById,
	agentOpenPrTaskLoadingById,
	moveToTrashLoadingById,
	completeTaskLoadingById,
	onAddReviewComments,
	onSendReviewComments,
	onSendClineChatMessage,
	onCancelClineChatTurn,
	onLoadClineChatMessages,
	latestClineChatMessage,
	streamedClineChatMessages,
	onMoveToTrash,
	onComplete,
	isMoveToTrashLoading,
	isCompleteLoading,
	gitHistoryPanel,
	onCloseGitHistory,
	bottomTerminalOpen,
	bottomTerminalTaskId,
	bottomTerminalSummary,
	bottomTerminalSubtitle,
	onBottomTerminalClose,
	onBottomTerminalCollapse,
	bottomTerminalPaneHeight,
	onBottomTerminalPaneHeightChange,
	onBottomTerminalConnectionReady,
	bottomTerminalAgentCommand,
	onBottomTerminalSendAgentCommand,
	isBottomTerminalExpanded,
	onBottomTerminalToggleExpand,
	onStopTaskSession,
	onPausePiTask,
	onSendPrompt,
	isDocumentVisible = true,
	onClineSettingsSaved,
	onTaskClineSettingsChanged,
}: {
	selection: CardSelection;
	currentProjectId: string | null;
	workspacePath?: string | null;
	selectedAgentId?: RuntimeAgentId | null;
	runtimeConfig?: RuntimeConfigResponse | null;
	sessionSummary: RuntimeTaskSessionSummary | null;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	onSessionSummary: (summary: RuntimeTaskSessionSummary) => void;
	onCardSelect: (taskId: string) => void;
	onTaskDragEnd: (result: DropResult) => void;
	onCreateTask?: () => void;
	onStartTask?: (taskId: string) => void;
	onStartAllTasks?: () => void;
	onClearTrash?: () => void;
	editingTaskId?: string | null;
	inlineTaskEditor?: ReactNode;
	onEditTask?: (card: BoardCard) => void;
	onSaveTaskTitle?: (taskId: string, title: string) => void;
	onCommitTask?: (taskId: string) => void;
	onOpenPrTask?: (taskId: string) => void;
	onAgentCommitTask?: (taskId: string) => void;
	onAgentOpenPrTask?: (taskId: string) => void;
	onMoveReviewCardToTrash?: (taskId: string) => void;
	onCompleteReviewCard?: (taskId: string) => void;
	onRestoreTaskFromTrash?: (taskId: string) => void;
	/**
	 * AA-UNSUPPORTED: relaunches a task that never started an agent, in its
	 * existing worktree with its stored prompt. The server re-checks every safety
	 * condition, so this is safe to offer whenever it says the task is recoverable.
	 */
	onRecoverUnstartedTask?: (card: BoardCard) => Promise<{ ok: boolean; message?: string }>;
	onCancelAutomaticTaskAction?: (taskId: string) => void;
	commitTaskLoadingById?: Record<string, boolean>;
	openPrTaskLoadingById?: Record<string, boolean>;
	agentCommitTaskLoadingById?: Record<string, boolean>;
	agentOpenPrTaskLoadingById?: Record<string, boolean>;
	moveToTrashLoadingById?: Record<string, boolean>;
	completeTaskLoadingById?: Record<string, boolean>;
	onAddReviewComments?: (taskId: string, text: string) => void;
	onSendReviewComments?: (taskId: string, text: string) => void;
	onSendClineChatMessage?: (
		taskId: string,
		text: string,
		options?: { mode?: RuntimeTaskSessionMode },
	) => Promise<ClineChatActionResult>;
	onCancelClineChatTurn?: (taskId: string) => Promise<{ ok: boolean; message?: string }>;
	onLoadClineChatMessages?: (taskId: string) => Promise<ClineChatMessage[] | null>;
	latestClineChatMessage?: ClineChatMessage | null;
	streamedClineChatMessages?: ClineChatMessage[] | null;
	onMoveToTrash: () => void;
	onComplete?: () => void;
	isMoveToTrashLoading?: boolean;
	isCompleteLoading?: boolean;
	gitHistoryPanel?: ReactNode;
	onCloseGitHistory?: () => void;
	bottomTerminalOpen: boolean;
	bottomTerminalTaskId: string | null;
	bottomTerminalSummary: RuntimeTaskSessionSummary | null;
	bottomTerminalSubtitle?: string | null;
	onBottomTerminalClose: () => void;
	onBottomTerminalCollapse?: () => void;
	bottomTerminalPaneHeight?: number;
	onBottomTerminalPaneHeightChange?: (height: number) => void;
	onBottomTerminalConnectionReady?: (taskId: string) => void;
	bottomTerminalAgentCommand?: string | null;
	onBottomTerminalSendAgentCommand?: () => void;
	isBottomTerminalExpanded?: boolean;
	onBottomTerminalToggleExpand?: () => void;
	/** Stops the card's agent session through the same path the terminal lane uses. */
	onStopTaskSession?: (taskId: string) => Promise<void> | void;
	onPausePiTask?: (taskId: string) => Promise<void>;
	/**
	 * AA-ACTIVITY: delivers a prompt typed under the Activity transcript to this
	 * card's live session. The panel only offers the box while the session can
	 * still read input, so this is the one write path a reader needs.
	 */
	onSendPrompt?: (taskId: string, text: string) => Promise<TranscriptPromptResult>;
	isDocumentVisible?: boolean;
	onClineSettingsSaved?: () => void;
	onTaskClineSettingsChanged?: (settings: {
		providerId: string;
		modelId: string;
		reasoningEffort: RuntimeClineReasoningEffort | "";
	}) => void;
}): React.ReactElement {
	const isMobile = useIsMobile();
	const [mobileTab, setMobileTab] = useState<MobileTab>("chat");
	const terminalThemeColors = useTerminalThemeColors();
	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	const [changesPageOffset, setChangesPageOffset] = useState(0);
	const changeChangesPage = (offset: number) => {
		setSelectedPath(null);
		setChangesPageOffset(offset);
	};
	const [diffComments, setDiffComments] = useState<Map<string, DiffLineComment>>(new Map());
	// PRLINK-10: the detail content view is independent of the diff mode so
	// selecting PRs does not clobber the remembered diff mode.
	const [detailView, setDetailView] = useState<DetailLane>("changes");
	const [diffMode, setDiffMode] = useState<RuntimeWorkspaceChangesMode>("working_copy");
	const [isDiffExpanded, setIsDiffExpanded] = useState(false);
	// ER-03: Preview has its own selection state (it is not a diff mode) and its own
	// full-viewport toggle, but the two never expand at once: one detail column can
	// be full-width at a time.
	const [isPreviewExpanded, setIsPreviewExpanded] = useState(false);
	const {
		taskCardsPanelRatio,
		setTaskCardsPanelRatio,
		agentPanelRatio,
		setAgentPanelRatio,
		detailDiffFileTreeRatio,
		setDetailDiffFileTreeRatio,
	} = useCardDetailLayout({
		isDiffExpanded,
	});
	const { startDrag: startTaskCardsPanelResize } = useResizeDrag();
	const { startDrag: startAgentPanelResize } = useResizeDrag();
	const { startDrag: startDetailDiffResize } = useResizeDrag();
	const detailLayoutRef = useRef<HTMLDivElement | null>(null);
	const hasExplicitTaskClineSettings =
		selection.card.agentId === "cline" || selection.card.clineSettings !== undefined;
	const mainRowRef = useRef<HTMLDivElement | null>(null);
	const detailDiffRowRef = useRef<HTMLDivElement | null>(null);
	const clineAgentChatPanelRef = useRef<ClineAgentChatPanelHandle | null>(null);

	const handleSeparatorMouseDown = useResizeHandler(
		detailLayoutRef,
		taskCardsPanelRatio,
		setTaskCardsPanelRatio,
		startTaskCardsPanelResize,
	);
	const handleAgentDiffSeparatorMouseDown = useResizeHandler(
		mainRowRef,
		agentPanelRatio,
		setAgentPanelRatio,
		startAgentPanelResize,
	);
	const handleDetailDiffSeparatorMouseDown = useResizeHandler(
		detailDiffRowRef,
		detailDiffFileTreeRatio,
		setDetailDiffFileTreeRatio,
		startDetailDiffResize,
		true,
	);
	const taskWorkspaceStateVersion = useTaskWorkspaceStateVersionValue(selection.card.id);
	const lastTurnViewKey =
		diffMode === "last_turn"
			? [
					sessionSummary?.state ?? "none",
					sessionSummary?.latestTurnCheckpoint?.commit ?? "none",
					sessionSummary?.previousTurnCheckpoint?.commit ?? "none",
				].join(":")
			: null;
	// PRLINK-10: detail-diff reads run only for a visible changes view.
	// Desktop: the changes view minus git-history/document-hidden views.
	// Mobile: the Files tab (which renders the shared file tree) or the
	// Diff tab showing changes; Chat and the PRs view never schedule diff
	// reads. Trashed tasks keep the one-time initial read (so the changes
	// view resolves instead of showing a pending panel forever) but never
	// poll.
	const changesViewVisible =
		isDocumentVisible &&
		!gitHistoryPanel &&
		(isMobile
			? mobileTab === "files" || (mobileTab === "diff" && detailView === "changes")
			: detailView === "changes");
	const prViewVisible = detailView === "pull_requests" && (isMobile ? mobileTab === "diff" : true);
	// ER-03: the Preview pane polls only while it is the view on screen, so switching
	// to the changes view (or away from the card) costs no reads and, crucially, no
	// mutations. A hidden pane that stays mounted keeps its loaded frame alive.
	const previewViewVisible =
		isDocumentVisible && !gitHistoryPanel && (isMobile ? mobileTab === "preview" : detailView === "preview");
	const {
		changes: workspaceChanges,
		isRuntimeAvailable,
		refresh,
		preview,
		previewError,
		refreshPreview,
	} = useRuntimeWorkspaceChanges(
		selection.card.id,
		currentProjectId,
		selection.card.baseRef,
		diffMode,
		taskWorkspaceStateVersion,
		changesViewVisible && selection.column.id !== "trash" ? DETAIL_DIFF_POLL_INTERVAL_MS : null,
		lastTurnViewKey,
		true,
		changesViewVisible,
		{ offset: changesPageOffset, selectedPath, previewVisible: !isMobile || mobileTab === "diff" },
	);
	const runtimeFiles = workspaceChanges?.files ?? null;
	const isWorkspaceChangesPending = isRuntimeAvailable && workspaceChanges === null;
	const hasNoWorkspaceFileChanges =
		isRuntimeAvailable && workspaceChanges !== null && runtimeFiles !== null && runtimeFiles.length === 0;
	const emptyDiffTitle = diffMode === "last_turn" ? "No changes since last turn" : "No task changes";
	const changesPage = workspaceChanges?.page;
	const previewFiles = changesPage ? (preview ? [preview] : null) : runtimeFiles;
	const previewMessage = changesPage
		? !selectedPath
			? "Select a changed file to see its diff."
			: previewError
				? "Could not load this file’s diff."
				: preview
					? null
					: "Loading file diff…"
		: null;
	const diffViewerFiles = isRuntimeAvailable ? previewFiles : null;
	const taskCardsPanelPercent = `${(taskCardsPanelRatio * 100).toFixed(1)}%`;
	const detailContentPanelPercent = `${((1 - taskCardsPanelRatio) * 100).toFixed(1)}%`;
	const agentPanelPercent = `${(agentPanelRatio * 100).toFixed(1)}%`;
	const diffPanelPercent = `${((1 - agentPanelRatio) * 100).toFixed(1)}%`;
	const detailDiffFileTreePanelPercent = `${(detailDiffFileTreeRatio * 100).toFixed(1)}%`;
	const detailDiffContentPanelPercent = `${((1 - detailDiffFileTreeRatio) * 100).toFixed(1)}%`;
	const detailDiffFileTreePanelFlex = `0 0 ${detailDiffFileTreePanelPercent}`;
	// ER-03: one detail column is full-width at a time, whether the expanded view is
	// the diff or the preview, and the layout is driven by that shared flag so the
	// neighbouring panels hide in the same way for both.
	const isDetailContentExpanded = isDiffExpanded || isPreviewExpanded;
	const showMoveToTrashActions = selection.column.id === "review" || selection.column.id === "in_progress";
	const showCompleteActions =
		selection.column.id === "review" ||
		(selection.column.id === "in_progress" && sessionSummary?.state !== "running");
	const reviewControl =
		selection.column.id === "review" ? (
			<TaskReviewControl
				workspaceId={currentProjectId}
				taskId={selection.card.id}
				description={selection.card.prompt}
				taskTitle={selection.card.title ?? null}
			/>
		) : null;
	const isTaskTerminalEnabled = selection.column.id === "in_progress" || selection.column.id === "review";
	const pausePiSession =
		isTaskTerminalEnabled &&
		sessionSummary?.agentId === "pi" &&
		(sessionSummary.state === "running" || sessionSummary.state === "paused") &&
		onPausePiTask
			? () => onPausePiTask(selection.card.id)
			: undefined;

	const effectiveTaskAgentId = sessionSummary?.agentId ?? selection.card.agentId ?? selectedAgentId;
	const showClineAgentChatPanel = isNativeClineAgentSelected(effectiveTaskAgentId);
	// AA-ACTIVITY: Pi and OpenCode detail views open on the structured transcript.
	// The rule is the runtime's own, so the lane never offers a transcript for an
	// agent whose history the server would then fail to read.
	const showActivityTranscript = !showClineAgentChatPanel && isTaskTranscriptAgent(effectiveTaskAgentId);
	// The terminal stays in this same slot for input and approvals, and the switch
	// belongs to the card being read: opening it here must not leave the next card
	// opened on the terminal.
	const [agentPanelView, setAgentPanelView] = useState<"activity" | "terminal">("activity");
	const agentPanelKey = `${currentProjectId ?? "none"}:${selection.card.id}`;
	const agentPanelKeyRef = useRef(agentPanelKey);
	useEffect(() => {
		if (agentPanelKeyRef.current === agentPanelKey) {
			return;
		}
		agentPanelKeyRef.current = agentPanelKey;
		setAgentPanelView("activity");
	}, [agentPanelKey]);
	// AA-ACTIVITY / AA-P1: opening a Pi card is what reattaches a conversation whose
	// process was lost with the previous Kanban process. That used to happen only as
	// a side effect of the terminal panel being mounted, so it now runs from whichever
	// lane owns the card view - otherwise a Pi card that opens on the transcript reads
	// a dead conversation until the reader presses `Open terminal`. The hook caps
	// itself to one attempt per task, so switching lanes cannot ask twice.
	useDetachedPiSessionRestore({
		enabled: showActivityTranscript && agentPanelView === "activity" && isTaskTerminalEnabled,
		workspaceId: currentProjectId,
		taskId: selection.card.id,
		baseRef: selection.card.baseRef,
		sessionSummary,
		onRestored: onSessionSummary,
	});
	const availablePaths = useMemo(() => {
		if (!runtimeFiles || runtimeFiles.length === 0) {
			return [];
		}
		return runtimeFiles.map((file) => file.path);
	}, [runtimeFiles]);

	const handleSelectAdjacentCard = useCallback(
		(step: number) => {
			const cards = selection.column.cards;
			const currentIndex = cards.findIndex((card) => card.id === selection.card.id);
			if (currentIndex === -1) {
				return;
			}
			const nextIndex = (currentIndex + step + cards.length) % cards.length;
			const nextCard = cards[nextIndex];
			if (nextCard) {
				onCardSelect(nextCard.id);
			}
		},
		[onCardSelect, selection.card.id, selection.column.cards],
	);

	useHotkeys(
		"up,left",
		() => {
			handleSelectAdjacentCard(-1);
		},
		{
			ignoreEventWhen: (event) => isTypingTarget(event.target),
			preventDefault: true,
		},
		[handleSelectAdjacentCard],
	);

	useWindowEvent(
		"keydown",
		useCallback(
			(event: KeyboardEvent) => {
				if (event.key !== "Escape" || event.defaultPrevented || isEventInsideDialog(event.target)) {
					return;
				}
				if (gitHistoryPanel && onCloseGitHistory) {
					event.preventDefault();
					onCloseGitHistory();
					return;
				}
				if (isTypingTarget(event.target)) {
					return;
				}
				if (isPreviewExpanded) {
					// The pane restores focus to its own collapse control on the way out.
					event.preventDefault();
					setIsPreviewExpanded(false);
					return;
				}
				if (isDiffExpanded) {
					event.preventDefault();
					setIsDiffExpanded(false);
				}
			},
			[gitHistoryPanel, isDiffExpanded, isPreviewExpanded, onCloseGitHistory],
		),
	);

	useHotkeys(
		"down,right",
		() => {
			handleSelectAdjacentCard(1);
		},
		{
			ignoreEventWhen: (event) => isTypingTarget(event.target),
			preventDefault: true,
		},
		[handleSelectAdjacentCard],
	);

	useEffect(() => {
		if (selectedPath && availablePaths.includes(selectedPath)) {
			return;
		}
		setSelectedPath(changesPage ? null : (availablePaths[0] ?? null));
	}, [availablePaths, changesPage, selectedPath]);

	// PRLINK-10: switching tasks or workspaces resets the detail view to
	// "All Changes" + the changes view, and mobile back to the Chat tab, so a
	// task's remembered diff mode never leaks into the next task.
	useEffect(() => {
		setDiffComments(new Map());
		setChangesPageOffset(0);
		setSelectedPath(null);
		setDiffMode("working_copy");
		setDetailView("changes");
		setIsPreviewExpanded(false);
		setMobileTab("chat");
	}, [selection.card.id, currentProjectId]);

	// PRLINK-10: selecting PRs only switches the content view (the last diff
	// mode is retained); selecting All Changes / Last Turn sets the diff mode
	// and returns to the changes view. ER-03: Preview behaves like PRs here — its own
	// selection, the remembered changes mode untouched.
	const handleToolbarModeChange = useCallback(
		(next: ToolbarOptions) => {
			// ER-03: changing lane has to release the lane being left, and only one lane may claim
			// the full width. An expanded preview that survives a click on All Changes keeps the
			// column stretched with the agent panel hidden while the preview's own collapse control is
			// display:none with the pane — the toolbar then offers an Expand that appears to do
			// nothing. Mirrored the other way: expanding the diff and clicking Preview left the preview
			// full-width while its toggle still read "Expand". Staying inside a lane is never a layout
			// reset: All Changes -> Last Turn is a mode switch.
			if (detailView !== detailLaneOf(next)) {
				setIsPreviewExpanded(false);
				// The diff's expansion is released only when preview takes the width. Changes and PRs
				// share `isDiffExpanded` (DiffToolbar owns the expand control in both modes), so
				// collapsing it on Changes <-> PRs would regress long-standing behavior.
				if (next === "preview") {
					setIsDiffExpanded(false);
				}
			}
			if (next === "pull_requests" || next === "preview") {
				setDetailView(next);
				return;
			}
			setChangesPageOffset(0);
			setSelectedPath(null);
			setDiffMode(next);
			setDetailView("changes");
		},
		[detailView],
	);

	const handleToggleDiffExpand = useCallback(() => {
		if (!isDiffExpanded) {
			if (bottomTerminalOpen) {
				onBottomTerminalClose();
			}
			setIsPreviewExpanded(false);
		}
		setIsDiffExpanded((previous) => !previous);
	}, [bottomTerminalOpen, isDiffExpanded, onBottomTerminalClose]);

	// ER-03: expanding the preview is a layout change in place. The pane (and with it
	// the live frame, its route, and anything typed into the previewed app) is never
	// unmounted by the toggle, which is the property the acceptance calls
	// "expand or collapse it without reloading".
	const handleTogglePreviewExpand = useCallback(() => {
		if (!isPreviewExpanded) {
			if (bottomTerminalOpen) {
				onBottomTerminalClose();
			}
			setIsDiffExpanded(false);
		}
		setIsPreviewExpanded((previous) => !previous);
	}, [bottomTerminalOpen, isPreviewExpanded, onBottomTerminalClose]);

	const handleAddDiffComments = useCallback(
		(formatted: string) => {
			if (showClineAgentChatPanel) {
				clineAgentChatPanelRef.current?.appendToDraft(formatted);
				setIsDiffExpanded(false);
				return;
			}
			onAddReviewComments?.(selection.card.id, formatted);
		},
		[onAddReviewComments, selection.card.id, showClineAgentChatPanel],
	);

	const handleSendDiffComments = useCallback(
		(formatted: string) => {
			if (showClineAgentChatPanel) {
				void clineAgentChatPanelRef.current?.sendText(formatted);
				setIsDiffExpanded(false);
				return;
			}
			onSendReviewComments?.(selection.card.id, formatted);
			setIsDiffExpanded(false);
		},
		[onSendReviewComments, selection.card.id, showClineAgentChatPanel],
	);

	const handleSendTranscriptPrompt = useCallback(
		async (text: string): Promise<TranscriptPromptResult> => {
			if (!onSendPrompt) {
				return { ok: false, message: "This card cannot take a prompt." };
			}
			return await onSendPrompt(selection.card.id, text);
		},
		[onSendPrompt, selection.card.id],
	);

	const showBottomTerminal = bottomTerminalOpen && !!bottomTerminalTaskId;

	const agentChatPanel = showClineAgentChatPanel ? (
		<ClineAgentChatPanel
			ref={clineAgentChatPanelRef}
			taskId={selection.card.id}
			summary={sessionSummary}
			taskColumnId={selection.column.id}
			defaultMode="act"
			showComposerModeToggle={false}
			workspaceId={currentProjectId}
			runtimeConfig={runtimeConfig}
			taskClineSettings={selection.card.clineSettings}
			taskHasExplicitClineSettings={hasExplicitTaskClineSettings}
			onClineSettingsSaved={onClineSettingsSaved}
			onTaskClineSettingsChanged={onTaskClineSettingsChanged}
			onSendMessage={onSendClineChatMessage}
			onCancelTurn={onCancelClineChatTurn}
			onLoadMessages={onLoadClineChatMessages}
			incomingMessages={streamedClineChatMessages}
			incomingMessage={latestClineChatMessage}
			onCommit={onAgentCommitTask ? () => onAgentCommitTask(selection.card.id) : undefined}
			onOpenPr={onAgentOpenPrTask ? () => onAgentOpenPrTask(selection.card.id) : undefined}
			isCommitLoading={agentCommitTaskLoadingById?.[selection.card.id] ?? false}
			isOpenPrLoading={agentOpenPrTaskLoadingById?.[selection.card.id] ?? false}
			showMoveToTrash={showMoveToTrashActions}
			onMoveToTrash={onMoveToTrash}
			isMoveToTrashLoading={isMoveToTrashLoading}
			showComplete={showCompleteActions}
			onComplete={onComplete}
			isCompleteLoading={isCompleteLoading}
			onCancelAutomaticAction={
				selection.card.autoReviewEnabled === true && onCancelAutomaticTaskAction
					? () => onCancelAutomaticTaskAction(selection.card.id)
					: undefined
			}
			cancelAutomaticActionLabel={
				selection.card.autoReviewEnabled === true
					? getTaskAutoReviewCancelButtonLabel(selection.card.autoReviewMode)
					: null
			}
		/>
	) : showActivityTranscript && agentPanelView === "activity" ? (
		<ActivityTranscriptPanel
			taskId={selection.card.id}
			workspaceId={currentProjectId}
			summary={sessionSummary}
			taskColumnId={selection.column.id}
			isVisible={isDocumentVisible}
			onOpenTerminal={() => setAgentPanelView("terminal")}
			onSendPrompt={onSendPrompt && isTaskTerminalEnabled ? handleSendTranscriptPrompt : undefined}
			onStopSession={onStopTaskSession ? () => onStopTaskSession(selection.card.id) : undefined}
			onPauseSession={pausePiSession}
			onCommit={onAgentCommitTask ? () => onAgentCommitTask(selection.card.id) : undefined}
			onOpenPr={onAgentOpenPrTask ? () => onAgentOpenPrTask(selection.card.id) : undefined}
			isCommitLoading={agentCommitTaskLoadingById?.[selection.card.id] ?? false}
			isOpenPrLoading={agentOpenPrTaskLoadingById?.[selection.card.id] ?? false}
			showMoveToTrash={showMoveToTrashActions}
			onMoveToTrash={onMoveToTrash}
			isMoveToTrashLoading={isMoveToTrashLoading}
			showComplete={showCompleteActions}
			onComplete={onComplete}
			isCompleteLoading={isCompleteLoading}
			onCancelAutomaticAction={
				selection.card.autoReviewEnabled === true && onCancelAutomaticTaskAction
					? () => onCancelAutomaticTaskAction(selection.card.id)
					: undefined
			}
			cancelAutomaticActionLabel={
				selection.card.autoReviewEnabled === true
					? getTaskAutoReviewCancelButtonLabel(selection.card.autoReviewMode)
					: null
			}
		/>
	) : (
		<AgentTerminalPanel
			taskId={selection.card.id}
			workspaceId={currentProjectId}
			baseRef={selection.card.baseRef}
			terminalEnabled={isTaskTerminalEnabled}
			summary={sessionSummary}
			onSummary={onSessionSummary}
			onCommit={onAgentCommitTask ? () => onAgentCommitTask(selection.card.id) : undefined}
			onOpenPr={onAgentOpenPrTask ? () => onAgentOpenPrTask(selection.card.id) : undefined}
			isCommitLoading={agentCommitTaskLoadingById?.[selection.card.id] ?? false}
			isOpenPrLoading={agentOpenPrTaskLoadingById?.[selection.card.id] ?? false}
			showSessionToolbar={false}
			showStopControl={isTaskTerminalEnabled}
			onPauseSession={pausePiSession}
			onBackToActivity={showActivityTranscript ? () => setAgentPanelView("activity") : undefined}
			autoFocus
			showMoveToTrash={showMoveToTrashActions}
			onMoveToTrash={onMoveToTrash}
			isMoveToTrashLoading={isMoveToTrashLoading}
			showComplete={showCompleteActions}
			onComplete={onComplete}
			isCompleteLoading={isCompleteLoading}
			onCancelAutomaticAction={
				selection.card.autoReviewEnabled === true && onCancelAutomaticTaskAction
					? () => onCancelAutomaticTaskAction(selection.card.id)
					: undefined
			}
			cancelAutomaticActionLabel={
				selection.card.autoReviewEnabled === true
					? getTaskAutoReviewCancelButtonLabel(selection.card.autoReviewMode)
					: null
			}
			panelBackgroundColor="var(--color-surface-0)"
			terminalBackgroundColor={terminalThemeColors.surfacePrimary}
			cursorColor={terminalThemeColors.textPrimary}
			taskColumnId={selection.column.id}
		/>
	);

	// AA-UNSUPPORTED: a prepared worktree with no agent behind it must not read as
	// an ordinary paused task, and the stored prompt has to stay reachable whether
	// or not a session ever started — the terminal and the transcript are both
	// empty in exactly the case where the user needs to know what was asked.
	const canLaunchRecoveryApply = mayHaveUnstartedLaunch({
		columnId: selection.column.id,
		sessionSummary,
	});
	const { recovery: launchRecovery, refresh: refreshLaunchRecovery } = useTaskLaunchRecovery({
		currentProjectId,
		taskId: canLaunchRecoveryApply ? selection.card.id : null,
		enabled: canLaunchRecoveryApply,
	});
	const [isRecoveringLaunch, setIsRecoveringLaunch] = useState(false);
	const handleRecoverUnstartedTask = useCallback(async () => {
		if (!onRecoverUnstartedTask) {
			return;
		}
		setIsRecoveringLaunch(true);
		try {
			const result = await onRecoverUnstartedTask(selection.card);
			if (!result.ok) {
				notifyError(result.message ?? "Could not relaunch this task.");
			}
			refreshLaunchRecovery();
		} finally {
			setIsRecoveringLaunch(false);
		}
	}, [onRecoverUnstartedTask, refreshLaunchRecovery, selection.card]);
	const launchFailureMessage = sessionSummary?.state === "failed" ? (sessionSummary.warningMessage ?? null) : null;
	const agentLaunchStrip = (
		<>
			<TaskLaunchFailureBanner
				recovery={launchRecovery}
				launchFailure={launchFailureMessage}
				isRecovering={isRecoveringLaunch}
				onRecover={onRecoverUnstartedTask ? handleRecoverUnstartedTask : undefined}
				onEditSettings={onEditTask ? () => onEditTask(selection.card) : undefined}
			/>
			<TaskPromptSection
				prompt={selection.card.prompt}
				canEdit={launchRecovery?.neverLaunched === true && onEditTask !== undefined}
				onEdit={onEditTask ? () => onEditTask(selection.card) : undefined}
			/>
		</>
	);

	if (isMobile) {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface-0">
				{/* ER-03: while the preview is expanded the tab bar steps aside; the
					pane's own collapse control stays on screen. */}
				{!isPreviewExpanded ? (
					<MobileDetailTabBar
						key={`${selection.card.id}:${currentProjectId ?? "none"}`}
						activeTab={mobileTab}
						onTabChange={setMobileTab}
						taskId={selection.card.id}
						workspaceId={currentProjectId}
						pullRequests={selection.card.pullRequests ?? []}
					/>
				) : null}
				<div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
					{/* The chat/diff/files stack. It is a `flex-1` sibling of the Preview lane
							below, so it has to be hidden *as a whole* on the Preview tab: hiding
							its three children leaves this box in the flex column taking half the
							height, and the preview would render under an empty panel. Hidden, not
							unmounted — the same reason the live frame stays mounted. */}
					<div
						className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
						style={{ display: mobileTab === "preview" ? "none" : "flex" }}
					>
						{/* Chat panel */}
						<div
							className="min-h-0 min-w-0 flex-1 flex-col"
							style={{ display: mobileTab === "chat" ? "flex" : "none" }}
						>
							{agentLaunchStrip}
							{agentChatPanel}
						</div>
						{/* Diff panel */}
						<div
							className="min-h-0 min-w-0 flex-1 flex-col"
							style={{ display: mobileTab === "diff" ? "flex" : "none" }}
						>
							<DiffToolbar
								mode={detailView === "pull_requests" ? "pull_requests" : diffMode}
								onModeChange={handleToolbarModeChange}
								prCount={(selection.card.pullRequests ?? []).length}
								isExpanded={false}
								onToggleExpand={handleToggleDiffExpand}
								hideExpand
								hidePreview
								reviewControl={reviewControl}
							/>
							<div className="flex min-h-0 flex-1">
								{detailView === "pull_requests" ? (
									<TaskPrTrackingPanel
										workspaceId={currentProjectId}
										taskId={selection.card.id}
										card={selection.card}
										visible={prViewVisible}
										mobile={isMobile}
									/>
								) : !isRuntimeAvailable ? (
									<WorkspaceChangesMessage text="Could not load task changes." retry={refresh} />
								) : isWorkspaceChangesPending ? (
									<WorkspaceChangesLoadingPanel panelFlex="1 1 0" />
								) : hasNoWorkspaceFileChanges ? (
									<WorkspaceChangesEmptyPanel title={emptyDiffTitle} />
								) : previewMessage ? (
									<WorkspaceChangesMessage
										text={previewMessage}
										retry={previewError ? refreshPreview : undefined}
									/>
								) : (
									<DiffViewerPanel
										workspaceFiles={diffViewerFiles}
										selectedPath={selectedPath}
										onSelectedPathChange={setSelectedPath}
										viewMode="unified"
										onAddToTerminal={
											onAddReviewComments || showClineAgentChatPanel ? handleAddDiffComments : undefined
										}
										onSendToTerminal={
											onSendReviewComments || showClineAgentChatPanel ? handleSendDiffComments : undefined
										}
										comments={diffComments}
										onCommentsChange={setDiffComments}
									/>
								)}
							</div>
						</div>
						{/* Files panel */}
						<div
							className="min-h-0 min-w-0 flex-1 flex-col"
							style={{ display: mobileTab === "files" ? "flex" : "none" }}
						>
							{!isRuntimeAvailable ? (
								<WorkspaceChangesMessage text="Could not load task changes." retry={refresh} />
							) : isWorkspaceChangesPending ? (
								<WorkspaceChangesMessage text="Loading changed files…" />
							) : hasNoWorkspaceFileChanges ? (
								<WorkspaceChangesEmptyPanel title={emptyDiffTitle} />
							) : (
								<FileTreePanel
									workspaceFiles={isRuntimeAvailable ? runtimeFiles : null}
									selectedPath={selectedPath}
									onSelectPath={(path: string) => {
										// Return the Diff tab to the changes view: a file
										// selection is about the diff, not the PRs view.
										setDetailView("changes");
										setSelectedPath(path);
										setMobileTab("diff");
									}}
									page={changesPage}
									onPageChange={changeChangesPage}
									panelFlex="1 1 0"
								/>
							)}
						</div>
					</div>
					{/* ER-03: Preview panel. Kept mounted like the other mobile panes so a
							live frame survives leaving the tab, while every read stays gated on
							the tab actually being visible. */}
					<div
						className="min-h-0 min-w-0 flex-1 flex-col"
						style={{ display: mobileTab === "preview" ? "flex" : "none" }}
					>
						<PreviewPanel
							key={`${currentProjectId ?? "none"}:${selection.card.id}`}
							workspaceId={currentProjectId}
							taskId={selection.card.id}
							taskTitle={selection.card.title ?? null}
							visible={previewViewVisible}
							mobile
							isExpanded={isPreviewExpanded}
							onToggleExpand={handleTogglePreviewExpand}
						/>
					</div>
					{/* Terminal panel — bottom overlay */}
					{showBottomTerminal ? (
						<div className="absolute bottom-0 left-0 right-0 z-20">
							<BottomTerminalSection
								taskId={bottomTerminalTaskId}
								workspaceId={currentProjectId}
								summary={bottomTerminalSummary}
								onSummary={onSessionSummary}
								onClose={onBottomTerminalClose}
								subtitle={bottomTerminalSubtitle}
								terminalThemeColors={terminalThemeColors}
								onConnectionReady={onBottomTerminalConnectionReady}
								agentCommand={bottomTerminalAgentCommand}
								onSendAgentCommand={onBottomTerminalSendAgentCommand}
								paneHeight={bottomTerminalPaneHeight}
								onPaneHeightChange={onBottomTerminalPaneHeightChange}
								onCollapse={onBottomTerminalCollapse}
								isExpanded={isBottomTerminalExpanded}
								onToggleExpand={onBottomTerminalToggleExpand}
							/>
						</div>
					) : null}
				</div>
			</div>
		);
	}

	return (
		<div ref={detailLayoutRef} className="flex min-h-0 flex-1 overflow-hidden bg-surface-0">
			{!isDetailContentExpanded ? (
				<>
					<div className="flex min-h-0 min-w-0" style={{ width: taskCardsPanelPercent }}>
						<ColumnContextPanel
							selection={selection}
							workspacePath={workspacePath}
							onCardSelect={onCardSelect}
							taskSessions={taskSessions}
							onTaskDragEnd={onTaskDragEnd}
							onCreateTask={onCreateTask}
							onStartTask={onStartTask}
							onStartAllTasks={onStartAllTasks}
							onClearTrash={onClearTrash}
							editingTaskId={editingTaskId}
							inlineTaskEditor={inlineTaskEditor}
							onEditTask={onEditTask}
							onSaveTaskTitle={onSaveTaskTitle}
							onCommitTask={onCommitTask}
							onOpenPrTask={onOpenPrTask}
							onMoveToTrashTask={onMoveReviewCardToTrash}
							onCompleteTask={onCompleteReviewCard}
							onRestoreFromTrashTask={onRestoreTaskFromTrash}
							commitTaskLoadingById={commitTaskLoadingById}
							openPrTaskLoadingById={openPrTaskLoadingById}
							moveToTrashLoadingById={moveToTrashLoadingById}
							completeTaskLoadingById={completeTaskLoadingById}
							panelWidth="100%"
							defaultClineModelId={runtimeConfig?.clineProviderSettings?.modelId ?? null}
						/>
					</div>
					<ResizeHandle
						orientation="vertical"
						ariaLabel="Resize task cards and detail panels"
						onMouseDown={handleSeparatorMouseDown}
						className="z-10"
					/>
				</>
			) : null}
			<div
				className="flex min-h-0 min-w-0 flex-col overflow-hidden"
				style={{ width: isDetailContentExpanded ? "100%" : detailContentPanelPercent }}
			>
				{/* B-10: collapsible diagnostics strip (phase, git, preserved work, context, actions). */}
				<TaskDiagnosticsPanel workspaceId={currentProjectId} taskId={selection.card.id} />
				{/* PRTRACK-1: PR tracking settings + state (checkboxes, blocker, repair owner). */}

				{gitHistoryPanel ? (
					<div className="flex min-h-0 flex-1 overflow-hidden">{gitHistoryPanel}</div>
				) : (
					<>
						<div ref={mainRowRef} className="flex min-h-0 flex-1 overflow-hidden">
							<div
								className="flex min-h-0 min-w-0 flex-col"
								style={{ display: isDetailContentExpanded ? "none" : "flex", width: agentPanelPercent }}
							>
								{/* AA-UNSUPPORTED: banner + prompt strip above the agent panel. The
									panel stays a direct flex child so its own `flex: 1 1 0` sizing
									still resolves; wrapping it in a plain div would collapse the
									terminal/chat height. */}
								{agentLaunchStrip}
								{agentChatPanel}
							</div>
							{!isDetailContentExpanded ? (
								<ResizeHandle
									orientation="vertical"
									ariaLabel="Resize agent and diff panels"
									onMouseDown={handleAgentDiffSeparatorMouseDown}
									className="z-10"
								/>
							) : null}
							<div
								className="flex min-h-0 min-w-0 flex-col"
								style={{ width: isDetailContentExpanded ? "100%" : diffPanelPercent }}
							>
								<DiffToolbar
									mode={
										detailView === "preview"
											? "preview"
											: detailView === "pull_requests"
												? "pull_requests"
												: diffMode
									}
									onModeChange={handleToolbarModeChange}
									prCount={(selection.card.pullRequests ?? []).length}
									isExpanded={isDiffExpanded}
									onToggleExpand={handleToggleDiffExpand}
									reviewControl={reviewControl}
								/>
								{/* ER-03: the preview lane. It stays mounted (like the mobile panes) so an
									authorized frame survives switching to the changes view and back; the
									read-only polls behind it stop the moment it is not the visible view. */}
								<div
									className="min-h-0 min-w-0 flex-1 flex-col"
									style={{ display: detailView === "preview" ? "flex" : "none" }}
								>
									<PreviewPanel
										key={`${currentProjectId ?? "none"}:${selection.card.id}`}
										workspaceId={currentProjectId}
										taskId={selection.card.id}
										taskTitle={selection.card.title ?? null}
										visible={previewViewVisible}
										mobile={false}
										isExpanded={isPreviewExpanded}
										onToggleExpand={handleTogglePreviewExpand}
									/>
								</div>
								<div
									className="flex min-h-0 flex-1"
									style={{ display: detailView === "preview" ? "none" : "flex" }}
								>
									{detailView === "pull_requests" ? (
										<TaskPrTrackingPanel
											workspaceId={currentProjectId}
											taskId={selection.card.id}
											card={selection.card}
											visible={prViewVisible}
											mobile={isMobile}
										/>
									) : !isRuntimeAvailable ? (
										<WorkspaceChangesMessage text="Could not load task changes." retry={refresh} />
									) : isWorkspaceChangesPending ? (
										<WorkspaceChangesLoadingPanel panelFlex={detailDiffFileTreePanelFlex} />
									) : hasNoWorkspaceFileChanges ? (
										<WorkspaceChangesEmptyPanel title={emptyDiffTitle} />
									) : (
										<div ref={detailDiffRowRef} className="flex min-w-0 flex-1">
											<div
												className="flex min-h-0 min-w-0"
												style={{ flex: `0 0 ${detailDiffContentPanelPercent}` }}
											>
												{previewMessage ? (
													<WorkspaceChangesMessage
														text={previewMessage}
														retry={previewError ? refreshPreview : undefined}
													/>
												) : (
													<DiffViewerPanel
														workspaceFiles={diffViewerFiles}
														selectedPath={selectedPath}
														onSelectedPathChange={setSelectedPath}
														viewMode={isDiffExpanded ? "split" : "unified"}
														onAddToTerminal={
															onAddReviewComments || showClineAgentChatPanel
																? handleAddDiffComments
																: undefined
														}
														onSendToTerminal={
															onSendReviewComments || showClineAgentChatPanel
																? handleSendDiffComments
																: undefined
														}
														comments={diffComments}
														onCommentsChange={setDiffComments}
													/>
												)}
											</div>
											<ResizeHandle
												orientation="vertical"
												ariaLabel="Resize detail diff panels"
												onMouseDown={handleDetailDiffSeparatorMouseDown}
												className="z-10"
											/>
											<div
												className="flex min-h-0 min-w-0"
												style={{ flex: `0 0 ${detailDiffFileTreePanelPercent}` }}
											>
												<FileTreePanel
													workspaceFiles={isRuntimeAvailable ? runtimeFiles : null}
													selectedPath={selectedPath}
													onSelectPath={setSelectedPath}
													page={changesPage}
													onPageChange={changeChangesPage}
													panelFlex="1 1 0"
												/>
											</div>
										</div>
									)}
								</div>
							</div>
						</div>
						{bottomTerminalOpen && bottomTerminalTaskId ? (
							<BottomTerminalSection
								taskId={bottomTerminalTaskId}
								workspaceId={currentProjectId}
								summary={bottomTerminalSummary}
								onSummary={onSessionSummary}
								onClose={onBottomTerminalClose}
								subtitle={bottomTerminalSubtitle}
								terminalThemeColors={terminalThemeColors}
								onConnectionReady={onBottomTerminalConnectionReady}
								agentCommand={bottomTerminalAgentCommand}
								onSendAgentCommand={onBottomTerminalSendAgentCommand}
								paneHeight={bottomTerminalPaneHeight}
								onPaneHeightChange={onBottomTerminalPaneHeightChange}
								onCollapse={onBottomTerminalCollapse}
								isExpanded={isBottomTerminalExpanded}
								onToggleExpand={onBottomTerminalToggleExpand}
							/>
						) : null}
					</>
				)}
			</div>
		</div>
	);
}
