// ER-06: the "Share preview" dialog.
//
// One ready generation, one audience, one bounded lifetime. The dialog only
// offers what the runtime says is possible — audiences and the maximum lifetime
// come from the share policy read, and a refused create shows the runtime's own
// reason. Two rules the UI mirrors rather than re-decides:
//
// * **A URL alone grants nothing.** The copy button hands out the join link, and
//   the note says plainly that recipients must still be authenticated through
//   the configured network edge (tailnet identity, SSO group, ...).
// * **Revocation is immediate and visible.** Active grants list their state
//   (active/expired/revoked) and a Revoke control; revoking ends the recipient's
//   access at the gateway, not just in this list.

import { Copy, Share2, Trash2 } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { notifyError, showAppToast } from "@/components/app-toaster";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import type { UsePreviewSharingResult } from "@/hooks/use-preview-sharing";
import type { RuntimePreviewShareAudience } from "@/runtime/types";

/** Offered lifetimes, filtered to what the policy maximum allows. */
const LIFETIME_OPTIONS_MS = [60 * 60 * 1000, 8 * 60 * 60 * 1000, 24 * 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000];

function formatLifetime(ms: number): string {
	const hours = Math.round(ms / (60 * 60 * 1000));
	if (hours >= 24 && hours % 24 === 0) {
		return `${hours / 24} day${hours / 24 === 1 ? "" : "s"}`;
	}
	return `${hours} hour${hours === 1 ? "" : "s"}`;
}

function formatExpiry(expiresAt: number): string {
	return new Date(expiresAt).toLocaleString();
}

function audienceOptionLabel(audience: RuntimePreviewShareAudience): string {
	const network = audience.network === "wan" ? "WAN" : audience.network === "tailnet" ? "tailnet" : "LAN";
	return `${audience.label} (${network})`;
}

export function PreviewShareDialog({
	open,
	onOpenChange,
	sharing,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	sharing: UsePreviewSharingResult;
}): React.ReactElement {
	const policy = sharing.policy;
	const audiences = useMemo(() => policy?.audiences ?? [], [policy]);
	const maxLifetimeMs = policy?.maxGrantLifetimeMs ?? null;
	const lifetimeOptions = useMemo(() => {
		if (maxLifetimeMs === null) {
			return LIFETIME_OPTIONS_MS;
		}
		const allowed = LIFETIME_OPTIONS_MS.filter((option) => option <= maxLifetimeMs);
		// The policy minimum is a minute, so an operator who configured a very
		// short maximum still gets exactly that option rather than an empty list.
		return allowed.length > 0 ? allowed : [maxLifetimeMs];
	}, [maxLifetimeMs]);

	const [audienceId, setAudienceId] = useState<string>("");
	const [lifetimeMs, setLifetimeMs] = useState<number | null>(null);
	const [isCreating, setIsCreating] = useState(false);
	const [created, setCreated] = useState<{ url: string; expiresAt: number } | null>(null);
	const [revokingId, setRevokingId] = useState<string | null>(null);

	const effectiveAudienceId = audiences.some((audience) => audience.id === audienceId)
		? audienceId
		: (audiences[0]?.id ?? "");
	const effectiveLifetimeMs =
		lifetimeMs !== null && lifetimeOptions.includes(lifetimeMs) ? lifetimeMs : (lifetimeOptions[0] ?? null);

	const handleCreate = useCallback(async () => {
		if (effectiveAudienceId.length === 0 || effectiveLifetimeMs === null) {
			return;
		}
		setIsCreating(true);
		setCreated(null);
		try {
			const response = await sharing.share({
				audienceId: effectiveAudienceId,
				lifetimeMs: effectiveLifetimeMs,
			});
			if (response.ok && response.url) {
				setCreated({ url: response.url, expiresAt: response.expiresAt ?? Date.now() });
				showAppToast({ intent: "success", message: "Share link created." });
			} else {
				notifyError(response.reason ?? "The share could not be created.");
			}
		} catch (error) {
			notifyError(error instanceof Error ? error.message : "The share request failed.");
		} finally {
			setIsCreating(false);
		}
	}, [effectiveAudienceId, effectiveLifetimeMs, sharing]);

	const handleCopy = useCallback(async () => {
		if (created === null) {
			return;
		}
		try {
			await navigator.clipboard.writeText(created.url);
			showAppToast({ intent: "success", message: "Share link copied to the clipboard." });
		} catch {
			notifyError("The clipboard could not be written; copy the link manually.");
		}
	}, [created]);

	const handleRevoke = useCallback(
		async (shareId: string) => {
			setRevokingId(shareId);
			try {
				const response = await sharing.revoke(shareId);
				if (response.revoked) {
					showAppToast({ intent: "success", message: "Share access revoked." });
				} else if (!response.ok) {
					notifyError(response.reason ?? "The share could not be revoked.");
				}
			} catch (error) {
				notifyError(error instanceof Error ? error.message : "The revoke request failed.");
			} finally {
				setRevokingId(null);
			}
		},
		[sharing],
	);

	const grants = sharing.grants?.grants ?? [];

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogHeader title="Share preview" icon={<Share2 size={16} />} />
			<DialogBody className="flex flex-col gap-3">
				{policy === null ? (
					<p className="m-0 flex items-center gap-2 text-xs text-text-secondary">
						<Spinner size={12} /> Checking the sharing policy…
					</p>
				) : !policy.enabled ? (
					<p className="m-0 text-xs text-text-secondary" data-preview-share-disabled>
						{policy.reason ?? "Network sharing is not available for this workspace."}
					</p>
				) : (
					<>
						<p className="m-0 text-[11px] leading-relaxed text-text-tertiary">
							Publishes this task's running preview to the selected audience for a bounded time. The link grants
							nothing by itself: recipients must still be authenticated through the configured network edge, and
							access ends when the grant expires, is revoked, or the environment stops.
						</p>
						<div className="flex min-w-0 flex-wrap items-end gap-2">
							<div className="flex min-w-0 flex-1 flex-col gap-1">
								<span className="text-[11px] font-medium uppercase tracking-wider text-text-secondary">
									Audience
								</span>
								<NativeSelect
									fill
									size="sm"
									value={effectiveAudienceId}
									onChange={(event) => setAudienceId(event.target.value)}
									aria-label="Share audience"
									data-preview-share-audience
								>
									{audiences.map((audience) => (
										<option key={audience.id} value={audience.id}>
											{audienceOptionLabel(audience)}
										</option>
									))}
								</NativeSelect>
							</div>
							<div className="flex min-w-0 flex-1 flex-col gap-1">
								<span className="text-[11px] font-medium uppercase tracking-wider text-text-secondary">
									Expires after
								</span>
								<NativeSelect
									fill
									size="sm"
									value={effectiveLifetimeMs === null ? "" : String(effectiveLifetimeMs)}
									onChange={(event) => setLifetimeMs(Number(event.target.value))}
									aria-label="Share lifetime"
									data-preview-share-lifetime
								>
									{lifetimeOptions.map((option) => (
										<option key={option} value={String(option)}>
											{formatLifetime(option)}
										</option>
									))}
								</NativeSelect>
							</div>
							<Button
								size="sm"
								variant="primary"
								icon={isCreating ? <Spinner size={12} /> : <Share2 size={12} />}
								disabled={isCreating || effectiveAudienceId.length === 0 || effectiveLifetimeMs === null}
								onClick={() => void handleCreate()}
								data-preview-share-create
							>
								{isCreating ? "Creating…" : "Create share link"}
							</Button>
						</div>
						{created ? (
							<div
								className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border bg-surface-2 p-2"
								data-preview-share-link
							>
								<span className="text-[11px] font-medium uppercase tracking-wider text-text-secondary">
									Share link (expires {formatExpiry(created.expiresAt)})
								</span>
								<div className="flex min-w-0 items-center gap-2">
									<code
										className="min-w-0 flex-1 truncate rounded-sm bg-surface-3 px-2 py-1 text-[11px] text-text-primary"
										data-preview-share-url
									>
										{created.url}
									</code>
									<Button
										size="sm"
										variant="ghost"
										icon={<Copy size={12} />}
										onClick={() => void handleCopy()}
										aria-label="Copy the share link"
										data-preview-share-copy
									/>
								</div>
								<span className="text-[11px] text-text-tertiary">
									Recipients open it from a device authenticated for the audience; the link alone is not
									enough.
								</span>
							</div>
						) : null}
						<div className="flex min-w-0 flex-col gap-1.5">
							<span className="text-[11px] font-medium uppercase tracking-wider text-text-secondary">
								Active grants
							</span>
							{grants.length === 0 ? (
								<p className="m-0 text-[11px] text-text-tertiary" data-preview-share-no-grants>
									No share grants for this task yet.
								</p>
							) : (
								<ul className="m-0 flex list-none flex-col gap-1.5 p-0" data-preview-share-grants>
									{grants.map((grant) => (
										<li
											key={grant.id}
											className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-surface-2 px-2 py-1.5"
											data-preview-share-grant={grant.id}
											data-preview-share-state={grant.state}
										>
											<span className="min-w-0 flex-1 truncate text-[11px] text-text-primary">
												{grant.audienceLabel} · expires {formatExpiry(grant.expiresAt)}
											</span>
											<span
												className={cn(
													"rounded-sm px-1.5 py-0.5 text-[10px]",
													grant.state === "active" && "bg-status-green/15 text-status-green",
													grant.state === "expired" && "bg-surface-3 text-text-tertiary",
													grant.state === "revoked" && "bg-status-red/15 text-status-red",
												)}
											>
												{grant.state}
											</span>
											{grant.state === "active" ? (
												<Button
													size="sm"
													variant="danger"
													icon={revokingId === grant.id ? <Spinner size={11} /> : <Trash2 size={11} />}
													disabled={revokingId !== null}
													onClick={() => void handleRevoke(grant.id)}
													aria-label={`Revoke the share for ${grant.audienceLabel}`}
													data-preview-share-revoke={grant.id}
												>
													Revoke
												</Button>
											) : null}
										</li>
									))}
								</ul>
							)}
						</div>
					</>
				)}
				{sharing.error ? (
					<p className="m-0 text-[11px] text-status-red" data-preview-share-error>
						{sharing.error}
					</p>
				) : null}
			</DialogBody>
			<DialogFooter>
				<Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
					Close
				</Button>
			</DialogFooter>
		</Dialog>
	);
}
