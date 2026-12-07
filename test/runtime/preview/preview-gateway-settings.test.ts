// ER-02: gateway deployment settings are operator-owned and fail closed.
//
// The settings layer is where "fail closed if the gateway is missing" becomes
// concrete: any missing prerequisite resolves to disabled with a reason an
// operator can act on, never a partial configuration that half-listens.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
	frameAncestorSourceFor,
	loadPreviewGatewayTls,
	normalizeGatewayOrigin,
	PREVIEW_GATEWAY_SETTINGS_ENV,
	previewWildcardFrameAncestor,
	resolvePreviewGatewaySettings,
} from "../../../src/preview/preview-gateway-settings";

const FIXTURE_DIR = join(
	fileURLToPath(new URL(".", import.meta.url)),
	"..",
	"..",
	"utilities",
	"fixtures",
	"preview-gateway-tls",
);

function baseEnv(): NodeJS.ProcessEnv {
	return {
		[KANBAN_ENABLED]: "1",
		[KANBAN_SUFFIX]: "preview.example.ts.net",
		[KANBAN_CERT]: "/etc/kanban/preview-cert.pem",
		[KANBAN_KEY]: "/etc/kanban/preview-key.pem",
	};
}

const KANBAN_ENABLED = PREVIEW_GATEWAY_SETTINGS_ENV.enabled;
const KANBAN_SUFFIX = PREVIEW_GATEWAY_SETTINGS_ENV.suffix;
const KANBAN_CERT = PREVIEW_GATEWAY_SETTINGS_ENV.cert;
const KANBAN_KEY = PREVIEW_GATEWAY_SETTINGS_ENV.key;

describe("resolvePreviewGatewaySettings", () => {
	it("stays disabled with no environment at all (the default install must not listen)", () => {
		const settings = resolvePreviewGatewaySettings({});
		expect(settings.enabled).toBe(false);
		expect(settings.disabledReason).toContain(PREVIEW_GATEWAY_SETTINGS_ENV.enabled);
		expect(settings.suffix).toBeNull();
	});

	it("is disabled when only the opt-in is set (a suffix and certificate are still required)", () => {
		const settings = resolvePreviewGatewaySettings({ [KANBAN_ENABLED]: "1" });
		expect(settings.enabled).toBe(false);
		expect(settings.disabledReason).toContain(PREVIEW_GATEWAY_SETTINGS_ENV.suffix);
		expect(settings.disabledReason).toContain(PREVIEW_GATEWAY_SETTINGS_ENV.cert);
	});

	it("enables with the full operator configuration and keeps the board origin default absent", () => {
		const settings = resolvePreviewGatewaySettings(baseEnv());
		expect(settings).toMatchObject({
			enabled: true,
			disabledReason: null,
			suffix: "preview.example.ts.net",
			port: 3485,
			host: "127.0.0.1",
			boardOrigin: null,
		});
	});

	it("refuses a suffix that is an IP, a single label, or has illegal characters", () => {
		for (const suffix of ["127.0.0.1", "preview", "_acme.local", "exa mple.com", "example.com:443"]) {
			const settings = resolvePreviewGatewaySettings({ ...baseEnv(), [KANBAN_SUFFIX]: suffix });
			expect(settings.enabled, `suffix ${suffix}`).toBe(false);
		}
	});

	it("refuses a bad port and a non-https board origin instead of guessing", () => {
		const badPort = resolvePreviewGatewaySettings({ ...baseEnv(), [PREVIEW_GATEWAY_SETTINGS_ENV.port]: "99999" });
		expect(badPort.enabled).toBe(false);
		expect(badPort.disabledReason).toContain("gateway port");
		const badOrigin = resolvePreviewGatewaySettings({
			...baseEnv(),
			[PREVIEW_GATEWAY_SETTINGS_ENV.boardOrigin]: "http://board.example.com",
		});
		expect(badOrigin.enabled).toBe(false);
		expect(badOrigin.disabledReason).toContain("https:// origin");
	});

	it("normalizes the explicit board origin to scheme://host[:port] only", () => {
		const settings = resolvePreviewGatewaySettings({
			...baseEnv(),
			[PREVIEW_GATEWAY_SETTINGS_ENV.boardOrigin]: "https://Board.Example.COM:8443",
		});
		expect(settings.enabled).toBe(true);
		expect(settings.boardOrigin).toBe("https://board.example.com:8443");
	});
});

describe("origin helpers", () => {
	it("reads origins as exact origins", () => {
		expect(normalizeGatewayOrigin("https://board.example.com/app")).toBeNull();
		expect(normalizeGatewayOrigin("https://user:pass@board.example.com")).toBeNull();
		expect(normalizeGatewayOrigin("https://board.example.com")).toBe("https://board.example.com");
	});

	it("produces CSP frame-ancestors sources without inventing ports", () => {
		expect(frameAncestorSourceFor("https://board.example.com")).toBe("https://board.example.com");
		expect(frameAncestorSourceFor("https://board.example.com:8443")).toBe("https://board.example.com:8443");
		expect(previewWildcardFrameAncestor("preview.example.ts.net", 443)).toBe("https://*.preview.example.ts.net");
		expect(previewWildcardFrameAncestor("preview.example.ts.net", 8443)).toBe(
			"https://*.preview.example.ts.net:8443",
		);
	});
});

describe("loadPreviewGatewayTls", () => {
	it("loads a real PEM pair", async () => {
		const settings = resolvePreviewGatewaySettings({
			...baseEnv(),
			[KANBAN_CERT]: join(FIXTURE_DIR, "gateway-cert.pem"),
			[KANBAN_KEY]: join(FIXTURE_DIR, "gateway-key.pem"),
		});
		const loaded = await loadPreviewGatewayTls(settings);
		if ("reason" in loaded) {
			throw new Error(loaded.reason);
		}
		expect(loaded.tls.cert).toContain("BEGIN CERTIFICATE");
		const raw = await readFile(join(FIXTURE_DIR, "gateway-cert.pem"), "utf8");
		expect(loaded.tls.cert).toBe(raw);
	});

	it("reports an unreadable certificate as a reason instead of throwing at startup", async () => {
		const settings = resolvePreviewGatewaySettings({
			...baseEnv(),
			[KANBAN_CERT]: "/nonexistent/preview-cert.pem",
			[KANBAN_KEY]: "/nonexistent/preview-key.pem",
		});
		const loaded = await loadPreviewGatewayTls(settings);
		expect("reason" in loaded).toBe(true);
	});
});
