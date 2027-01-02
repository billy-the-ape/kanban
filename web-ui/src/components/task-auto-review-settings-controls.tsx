import { useEffect, useId, useState } from "react";

import { cn } from "@/components/ui/cn";
import type { RuntimeReviewHarnessCatalogEntry } from "@/runtime/types";

export interface TaskAutoReviewSettingsControlsProps {
	enabled: boolean;
	onEnabledChange: (value: boolean) => void;
	harnessOverride: string | null;
	onHarnessOverrideChange: (value: string | null) => void;
	maxIterationsOverride: number | null;
	onMaxIterationsOverrideChange: (value: number | null) => void;
	canApproveOverride: boolean | null;
	onCanApproveOverrideChange: (value: boolean | null) => void;
	harnesses?: RuntimeReviewHarnessCatalogEntry[];
	disabled?: boolean;
}

const ITERATION_ERROR = "Enter a whole number from 1 to 64, or leave blank to inherit the global default.";

/**
 * Shared auto-review controls for task create/edit and the PR settings panel.
 * The iteration field keeps a local draft and commits only on blur or Enter;
 * invalid values remain visible as an inline error instead of being dropped.
 */
export function TaskAutoReviewSettingsControls({
	enabled,
	onEnabledChange,
	harnessOverride,
	onHarnessOverrideChange,
	maxIterationsOverride,
	onMaxIterationsOverrideChange,
	canApproveOverride,
	onCanApproveOverrideChange,
	harnesses = [],
	disabled = false,
}: TaskAutoReviewSettingsControlsProps): React.ReactElement {
	const enabledId = useId();
	const harnessId = useId();
	const iterationsId = useId();
	const approveId = useId();
	const [iterationDraft, setIterationDraft] = useState(
		maxIterationsOverride === null ? "" : String(maxIterationsOverride),
	);
	const [iterationError, setIterationError] = useState<string | null>(null);

	useEffect(() => {
		setIterationDraft(maxIterationsOverride === null ? "" : String(maxIterationsOverride));
		setIterationError(null);
	}, [maxIterationsOverride]);

	const commitIterationDraft = (): void => {
		const draft = iterationDraft.trim();
		if (draft === "") {
			setIterationError(null);
			if (maxIterationsOverride !== null) {
				onMaxIterationsOverrideChange(null);
			}
			return;
		}
		if (!/^\d+$/.test(draft)) {
			setIterationError(ITERATION_ERROR);
			return;
		}
		const value = Number(draft);
		if (!Number.isInteger(value) || value < 1 || value > 64) {
			setIterationError(ITERATION_ERROR);
			return;
		}
		setIterationError(null);
		if (value !== maxIterationsOverride) {
			onMaxIterationsOverrideChange(value);
		}
	};

	return (
		<div className="flex flex-col gap-1.5">
			<label
				htmlFor={enabledId}
				className={cn(
					"flex items-start gap-2 text-xs text-text-secondary",
					!disabled && "cursor-pointer hover:text-text-primary",
				)}
			>
				<input
					id={enabledId}
					type="checkbox"
					checked={enabled}
					disabled={disabled}
					onChange={(event) => onEnabledChange(event.target.checked)}
					className="mt-0.5 h-3.5 w-3.5 accent-(--color-accent)"
					aria-label="Enable auto review"
				/>
				<span className="leading-tight">
					Enable auto review
					<span className="block text-text-tertiary">
						Default on. Tasks without an eligible selected PR produce no review work.
					</span>
				</span>
			</label>

			<div className="flex items-center gap-2 text-xs text-text-secondary">
				<label htmlFor={harnessId}>Auto-review harness</label>
				<select
					id={harnessId}
					value={harnessOverride ?? ""}
					disabled={disabled}
					onChange={(event) => onHarnessOverrideChange(event.target.value === "" ? null : event.target.value)}
					aria-label="Auto-review harness"
					className="max-w-[220px] rounded-md border border-bright bg-surface-2 px-2 py-1 text-xs text-text-primary"
				>
					<option value="">Inherit global default</option>
					{harnesses.map((harness) => (
						<option key={harness.id} value={harness.id} disabled={!harness.available}>
							{harness.label}
							{!harness.available ? ` (${harness.blocker ?? "unavailable"})` : ""}
						</option>
					))}
				</select>
			</div>

			<div className="flex flex-col gap-1">
				<div className="flex items-center gap-2 text-xs text-text-secondary">
					<label htmlFor={iterationsId}>Max iterations</label>
					<input
						id={iterationsId}
						type="number"
						min={1}
						max={64}
						value={iterationDraft}
						placeholder="Inherit"
						disabled={disabled}
						onChange={(event) => {
							setIterationDraft(event.target.value);
							setIterationError(null);
						}}
						onBlur={commitIterationDraft}
						onKeyDown={(event) => {
							if (event.key === "Enter") {
								event.preventDefault();
								commitIterationDraft();
							}
						}}
						aria-label="Max review iterations override"
						aria-describedby={iterationError ? `${iterationsId}-error` : undefined}
						className="w-20 rounded-md border border-bright bg-surface-2 px-2 py-1 text-xs text-text-primary"
					/>
				</div>
				{iterationError ? (
					<p id={`${iterationsId}-error`} role="alert" className="m-0 text-[11px] text-status-red">
						{iterationError}
					</p>
				) : null}
			</div>

			<div className="flex items-center gap-2 text-xs text-text-secondary">
				<label htmlFor={approveId}>Reviewer can approve PR</label>
				<select
					id={approveId}
					value={canApproveOverride === null ? "inherit" : canApproveOverride ? "true" : "false"}
					disabled={disabled}
					onChange={(event) =>
						onCanApproveOverrideChange(event.target.value === "inherit" ? null : event.target.value === "true")
					}
					aria-label="Reviewer can approve PR"
					className="max-w-[160px] rounded-md border border-bright bg-surface-2 px-2 py-1 text-xs text-text-primary"
				>
					<option value="inherit">Inherit global default</option>
					<option value="true">Yes</option>
					<option value="false">No</option>
				</select>
			</div>
		</div>
	);
}
