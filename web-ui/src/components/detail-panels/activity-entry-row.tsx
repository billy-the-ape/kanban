import { Brain, ChevronDown, ChevronRight, CircleDot, ShieldAlert, Terminal } from "lucide-react";
import type { ReactElement } from "react";
import { useState } from "react";

import { ClineMarkdownContent } from "@/components/detail-panels/cline-markdown-content";
import { cn } from "@/components/ui/cn";
import type { RuntimeTranscriptEntry } from "@/runtime/types";

/**
 * AA-ACTIVITY: one row of a task's transcript.
 *
 * Reading a long run is the use case, so the row is built around two decisions:
 *
 * - Tool output is collapsed. A run of fifty `read` calls is fifty screens of
 *   noise otherwise, and the line that names the call plus its status is what a
 *   reader scans. Expanding is one click, and the output is real text: selectable,
 *   searchable with the browser's own find, and wrapped.
 * - Every truncation is visible. Kanban clips what it sends to a per-entry bound,
 *   and a reader who does not know a result was cut trusts it as the whole
 *   result. The label says which half is missing and where to read the rest.
 */

const kindStyles: Record<RuntimeTranscriptEntry["kind"], { label: string; className: string }> = {
	user: { label: "You", className: "border-l-status-blue/60 bg-surface-1" },
	assistant: { label: "Agent", className: "border-l-border bg-surface-0" },
	thinking: { label: "Reasoning", className: "border-l-status-purple/50 bg-surface-1" },
	tool: { label: "Tool", className: "border-l-border bg-surface-1" },
	notice: { label: "Session", className: "border-l-status-gold/50 bg-surface-0" },
};

const statusStyles: Record<"running" | "completed" | "failed", { label: string; className: string }> = {
	running: { label: "running", className: "text-status-blue" },
	completed: { label: "completed", className: "text-status-green" },
	failed: { label: "failed", className: "text-status-red" },
};

function Timestamp({ ts }: { ts: number | null }): ReactElement | null {
	if (ts === null) {
		return null;
	}
	return (
		<span className="shrink-0 text-[10px] tabular-nums text-text-tertiary" title={new Date(ts).toLocaleString()}>
			{new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
		</span>
	);
}

function TruncationNote({
	what,
	noun,
	className,
	onOpenTerminal,
}: {
	what: string;
	noun: string;
	className?: string;
	onOpenTerminal?: () => void;
}): ReactElement {
	return (
		<div className={cn("mt-1 flex flex-wrap items-center gap-2 text-[11px] text-text-tertiary", className)}>
			<span className="inline-flex items-center gap-1 rounded bg-surface-3 px-1.5 py-0.5">
				<ShieldAlert size={11} />
				{noun} truncated — {what}
			</span>
			{onOpenTerminal ? (
				<button
					type="button"
					onClick={onOpenTerminal}
					className="inline-flex items-center gap-1 text-accent hover:text-accent-hover"
				>
					<Terminal size={11} />
					Read it in the terminal
				</button>
			) : null}
		</div>
	);
}

export interface ActivityEntryRowProps {
	entry: RuntimeTranscriptEntry;
	onOpenTerminal?: () => void;
	/** Expanded tool output the parent has chosen to keep open. */
	isOutputOpen: boolean;
	onToggleOutput: () => void;
}

export function ActivityEntryRow({
	entry,
	onOpenTerminal,
	isOutputOpen,
	onToggleOutput,
}: ActivityEntryRowProps): ReactElement {
	return (
		// The panel re-anchors the reader's row across a prepended page, and a stable
		// entry id in the DOM is what makes that possible without a ref per row.
		<div className="border-b border-border/60 last:border-b-0" data-entry-id={entry.id}>
			{entry.kind === "tool" ? (
				<ToolRow
					entry={entry}
					isOutputOpen={isOutputOpen}
					onToggleOutput={onToggleOutput}
					onOpenTerminal={onOpenTerminal}
				/>
			) : (
				<MessageRow entry={entry} onOpenTerminal={onOpenTerminal} />
			)}
		</div>
	);
}

function MessageRow({
	entry,
	onOpenTerminal,
}: {
	entry: RuntimeTranscriptEntry;
	onOpenTerminal?: () => void;
}): ReactElement {
	const style = kindStyles[entry.kind];
	const isThinking = entry.kind === "thinking";
	const [isThinkingOpen, setIsThinkingOpen] = useState(false);
	const text = entry.text ?? "";
	const collapsedThinking = isThinking && !isThinkingOpen;

	return (
		<div className={cn("border-l-2 px-3 py-2", style.className)}>
			<div className="mb-1 flex items-center gap-2">
				{isThinking ? <Brain size={11} className="text-status-purple" /> : null}
				<span className="text-[10px] font-medium uppercase tracking-wide text-text-tertiary">{style.label}</span>
				<Timestamp ts={entry.ts} />
				{isThinking ? (
					<button
						type="button"
						onClick={() => setIsThinkingOpen((current) => !current)}
						className="ml-auto inline-flex items-center gap-1 text-[11px] text-text-secondary hover:text-text-primary"
					>
						{isThinkingOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
						{isThinkingOpen ? "Hide reasoning" : "Show reasoning"}
					</button>
				) : null}
			</div>
			{collapsedThinking ? (
				<p className="text-[12px] italic text-text-tertiary">
					Reasoning collapsed — {text.trim().split("\n")[0]?.slice(0, 120)}…
				</p>
			) : entry.kind === "assistant" ? (
				<div className="text-[13px] leading-relaxed text-text-primary">
					<ClineMarkdownContent content={text} />
				</div>
			) : (
				<p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-text-primary">{text}</p>
			)}
			{entry.textTruncated ? (
				<TruncationNote
					what="the rest of this message was not sent to the browser"
					noun="Text"
					onOpenTerminal={onOpenTerminal}
				/>
			) : null}
		</div>
	);
}

function ToolRow({
	entry,
	isOutputOpen,
	onToggleOutput,
	onOpenTerminal,
}: {
	entry: RuntimeTranscriptEntry;
	isOutputOpen: boolean;
	onToggleOutput: () => void;
	onOpenTerminal?: () => void;
}): ReactElement {
	const status = entry.toolStatus ? statusStyles[entry.toolStatus] : null;
	const hasOutput = entry.toolOutput !== null && entry.toolOutput.length > 0;
	return (
		<div className={cn("border-l-2", kindStyles.tool.className)}>
			<button
				type="button"
				onClick={hasOutput ? onToggleOutput : undefined}
				aria-expanded={isOutputOpen}
				data-testid={`activity-tool-${entry.id}`}
				className={cn(
					"flex w-full items-center gap-2 px-3 py-1.5 text-left",
					hasOutput ? "cursor-pointer hover:bg-surface-3" : "cursor-default",
				)}
			>
				{hasOutput ? (
					isOutputOpen ? (
						<ChevronDown size={12} className="shrink-0 text-text-tertiary" />
					) : (
						<ChevronRight size={12} className="shrink-0 text-text-tertiary" />
					)
				) : (
					<CircleDot
						size={12}
						className={cn("shrink-0", entry.toolStatus === "failed" ? "text-status-red" : "text-text-tertiary")}
					/>
				)}
				<span className="shrink-0 font-mono text-[11px] text-text-secondary">{entry.toolName ?? "tool"}</span>
				<span
					className="min-w-0 flex-1 truncate font-mono text-[11px] text-text-primary"
					title={entry.toolInput ?? undefined}
				>
					{entry.toolInput ?? ""}
				</span>
				{status ? (
					<span className={cn("shrink-0 text-[10px] uppercase tracking-wide", status.className)}>
						{status.label}
					</span>
				) : null}
				<Timestamp ts={entry.ts} />
			</button>
			{isOutputOpen && hasOutput ? (
				<div className="px-3 pb-2">
					<pre className="max-h-64 overflow-auto rounded-md bg-surface-2 p-2 font-mono text-[11px] leading-relaxed text-text-secondary">
						{entry.toolOutput}
					</pre>
					{entry.toolOutputTruncated ? (
						<TruncationNote
							what="this result was cut by Kanban before it reached the browser"
							noun="Output"
							onOpenTerminal={onOpenTerminal}
						/>
					) : null}
					{entry.toolInputTruncated ? (
						<TruncationNote
							what="the full arguments are shown above the call in the terminal"
							noun="Arguments"
							onOpenTerminal={onOpenTerminal}
						/>
					) : null}
				</div>
			) : null}
		</div>
	);
}
