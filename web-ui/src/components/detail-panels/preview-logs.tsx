// ER-03: the launch logs, which are the only narrative a failed start leaves.
//
// The runtime keeps a bounded, redacted ring per generation and hands back the
// tail, so this component's whole job is to not lose that: show the lines in order,
// say when they were truncated, and keep a manual refresh (the pane's own polling
// already follows a launch that is still in flight). Nothing here re-launches to
// obtain logs — a read of a stopped or absent generation is an ordinary empty
// answer.

import { RefreshCw } from "lucide-react";
import { useEffect, useRef } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import type { RuntimePreviewLogsResponse } from "@/runtime/types";

export function PreviewLogs({
	logs,
	follow,
	onRefresh,
	mobile,
}: {
	logs: RuntimePreviewLogsResponse | null;
	/** True while the generation is transitional, so the tail stays in view. */
	follow: boolean;
	onRefresh: () => void;
	mobile: boolean;
}): React.ReactElement {
	const endRef = useRef<HTMLDivElement | null>(null);
	const lines = logs?.lines ?? [];

	useEffect(() => {
		if (!follow) {
			return;
		}
		// jsdom has no layout, and a log tail that throws while following a launch
		// would take the whole pane down for a cosmetic scroll.
		const node = endRef.current;
		const scrollIntoView = node?.scrollIntoView;
		if (node && typeof scrollIntoView === "function") {
			scrollIntoView.call(node, { block: "end" });
		}
	}, [follow, lines.length]);

	return (
		<div className="flex min-w-0 flex-col gap-1" data-testid="preview-logs">
			<div className="flex items-center gap-2">
				<span className="text-[11px] text-text-tertiary" data-preview-log-count>
					{logs === null
						? "Loading the launch logs…"
						: `${lines.length} redacted line${lines.length === 1 ? "" : "s"} for this generation${
								logs.truncated ? " (truncated)" : ""
							}`}
				</span>
				<Button
					variant="ghost"
					size="sm"
					icon={<RefreshCw size={12} />}
					className={cn("ml-auto h-5", mobile && "min-h-11")}
					aria-label="Refresh the environment logs"
					onClick={onRefresh}
					data-preview-logs-refresh
				/>
			</div>
			{logs && !logs.ok ? (
				<p className="m-0 text-[11px] text-status-red">{logs.error ?? "The logs could not be read."}</p>
			) : null}
			{lines.length === 0 && (logs === null || logs.ok) ? (
				<p className="m-0 text-[11px] text-text-tertiary">
					No log lines yet. The dev server writes here as soon as the environment is starting.
				</p>
			) : (
				<pre
					className="m-0 max-h-44 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-surface-2 p-2 font-mono text-[11px] leading-relaxed text-text-secondary"
					tabIndex={0}
					// A focusable scroll region has to be nameable, and `region` is what makes the
					// label legal on a `pre` (and announces it when a keyboard user tabs in).
					role="region"
					aria-label="Environment logs"
					data-preview-log-lines
				>
					{lines.join("\n")}
				</pre>
			)}
			<div ref={endRef} />
		</div>
	);
}
