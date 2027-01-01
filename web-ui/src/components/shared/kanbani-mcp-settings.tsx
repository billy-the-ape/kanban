import * as RadixSwitch from "@radix-ui/react-switch";
import { useEffect, useState } from "react";

import { fetchKanbaniMcpSettings, saveKanbaniMcpSettings } from "@/runtime/kanbani-mcp";
import type { RuntimeKanbaniMcpSettingsResponse } from "@/runtime/types";

interface KanbaniMcpSettingsProps {
	open: boolean;
	workspaceId: string | null;
	controlsDisabled: boolean;
}

export function KanbaniMcpSettings({
	open,
	workspaceId,
	controlsDisabled,
}: KanbaniMcpSettingsProps): React.ReactElement {
	const [settings, setSettings] = useState<RuntimeKanbaniMcpSettingsResponse | null>(null);
	const [isLoading, setIsLoading] = useState(false);
	const [isSaving, setIsSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!open) {
			return;
		}
		let cancelled = false;
		setIsLoading(true);
		setError(null);
		void fetchKanbaniMcpSettings(workspaceId)
			.then((response) => {
				if (!cancelled) {
					setSettings(response);
				}
			})
			.catch((loadError: unknown) => {
				if (!cancelled) {
					setError(loadError instanceof Error ? loadError.message : String(loadError));
				}
			})
			.finally(() => {
				if (!cancelled) {
					setIsLoading(false);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [open, workspaceId]);

	const handleEnabledChange = async (enabled: boolean): Promise<void> => {
		setIsSaving(true);
		setError(null);
		try {
			setSettings(await saveKanbaniMcpSettings(workspaceId, enabled));
		} catch (saveError) {
			setError(saveError instanceof Error ? saveError.message : String(saveError));
		} finally {
			setIsSaving(false);
		}
	};

	const disabled = controlsDisabled || isLoading || isSaving || settings === null;
	return (
		<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
			<div className="flex items-center justify-between gap-3">
				<div>
					<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
						Kanbani MCP
					</h6>
					<p className="text-text-secondary text-[13px] mt-0 mb-0">
						Expose Kanban task operations to local MCP clients through <code>kanban mcp</code>.
					</p>
				</div>
				<RadixSwitch.Root
					aria-label="Enable Kanbani MCP server"
					checked={settings?.enabled ?? false}
					disabled={disabled}
					onCheckedChange={(enabled) => {
						void handleEnabledChange(enabled);
					}}
					className="relative h-5 w-9 shrink-0 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
				>
					<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
				</RadixSwitch.Root>
			</div>
			<p className="text-text-secondary text-[12px] mt-2 mb-0">
				Disabled by default. Enable it here, then restart the MCP client. The setting is stored at{" "}
				{settings?.path ?? "the Kanban runtime state directory"}.
			</p>
			{isLoading ? <p className="text-text-secondary text-[12px] mt-2 mb-0">Loading MCP setting...</p> : null}
			{error ? <p className="text-status-red text-[12px] mt-2 mb-0">{error}</p> : null}
		</div>
	);
}
