// ER-05: the disposable-service plan.
//
// Everything here is a claim about *what the launch will ask the engine for*, decided from a stored
// profile before any engine object exists. Two of these properties are the whole feature: retained
// volumes are named after the **task** (so two tasks on one profile cannot be handed the same
// database) and ephemeral volumes are named after the **generation** (so a restart can never inherit
// half of an initialize script). Both are name-shape facts, which is why they are testable without an
// engine — and why the integration suite re-checks them against a real one.
import { describe, expect, it } from "vitest";
import {
	PREVIEW_DEFAULT_DATA_RETENTION_MB,
	PREVIEW_MAX_DATA_RETENTION_MB,
	PREVIEW_MIN_DATA_RETENTION_MB,
	type RuntimePreviewProfile,
} from "../../../src/core/api-contract";
import {
	buildPreviewServiceCredentials,
	buildPreviewServiceEnvGuard,
	buildPreviewServiceNaming,
	buildPreviewServicePassword,
	buildPreviewSetupContainerName,
	getDefaultPreviewDependencyPolicy,
	isReservedPreviewServiceEnvName,
	isSafePreviewContainerPath,
	planPreviewDependencies,
	planPreviewServices,
	planPreviewSetupSteps,
	previewGeneratedSecretValues,
	previewRetainedQuotaMb,
	previewServiceEnvPrefix,
} from "../../../src/preview/preview-services";

/**
 * Fail loudly instead of asserting non-null: the plan always produces these values, and a test
 * that silently passed `undefined` through would assert nothing.
 */
function requirePlanned<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) {
		throw new Error("expected the plan to produce a value here");
	}
	return value;
}

const postgres: RuntimePreviewProfile["services"][number] = {
	id: "postgres",
	image: "postgres:17",
	command: "docker-entrypoint.sh",
	args: ["postgres"],
	port: 5432,
	credentials: { username: "app", database: "app", urlScheme: "postgresql" },
	data: { mountPath: "/var/lib/postgresql/data", mode: "retained", retentionMb: 250 },
};

const redis: RuntimePreviewProfile["services"][number] = {
	id: "cache",
	image: "redis:7",
	port: 6379,
	credentials: { username: "default", database: "0", urlScheme: "redis" },
	data: { mountPath: "/data", mode: "ephemeral" },
};

function profileWith(services: RuntimePreviewProfile["services"]): RuntimePreviewProfile {
	return { services } as RuntimePreviewProfile;
}

describe("planPreviewServices", () => {
	it("plans nothing for a profile that declares no services (the ER-04 shape)", () => {
		expect(planPreviewServices({ services: [] })).toEqual([]);
		expect(planPreviewDependencies({ dependencies: {} })).toEqual(getDefaultPreviewDependencyPolicy());
		expect(previewRetainedQuotaMb(planPreviewServices({ services: [] }))).toBeNull();
		expect(planPreviewSetupSteps({ setup: {} })).toEqual([]);
	});

	it("fills the readiness and data defaults an image needs without an operator naming them", () => {
		const [planned] = planPreviewServices(profileWith([postgres]));
		expect(planned?.readiness.command).toBe("pg_isready");
		expect(planned?.data).toEqual({ mountPath: "/var/lib/postgresql/data", mode: "retained", retentionMb: 250 });
		expect(planPreviewServices(profileWith([redis]))[0]?.readiness.command).toBe("redis-cli");
	});

	it("treats an omitted retention quota as the documented minimum bound, not as unbounded", () => {
		const [planned] = planPreviewServices(profileWith([{ ...postgres, data: { mode: "retained" } }]));
		expect(planned?.data?.retentionMb).toBe(PREVIEW_DEFAULT_DATA_RETENTION_MB);
	});
});

describe("buildPreviewServiceNaming", () => {
	it("scopes an ephemeral volume to the generation so a restart cannot reuse half-initialized data", () => {
		const first = buildPreviewServiceNaming({
			workspaceId: "ws",
			taskId: "task-1",
			generationId: "gen-aaaa1111bbbb2222",
			serviceId: "postgres",
			retained: false,
		});
		const second = buildPreviewServiceNaming({
			workspaceId: "ws",
			taskId: "task-1",
			generationId: "gen-cccc3333dddd4444",
			serviceId: "postgres",
			retained: false,
		});
		expect(first.volumeName).not.toBe(second.volumeName);
		expect(first.containerName).toBe(second.containerName);
	});

	it("scopes a retained volume to the task, which is what keeps two tasks off one database", () => {
		const mine = buildPreviewServiceNaming({
			workspaceId: "ws",
			taskId: "task-1",
			generationId: "gen-aaaa1111bbbb2222",
			serviceId: "postgres",
			retained: true,
		});
		const sibling = buildPreviewServiceNaming({
			workspaceId: "ws",
			taskId: "task-2",
			generationId: "gen-aaaa1111bbbb2222",
			serviceId: "postgres",
			retained: true,
		});
		const restart = buildPreviewServiceNaming({
			workspaceId: "ws",
			taskId: "task-1",
			generationId: "gen-zzzz9999yyyy8888",
			serviceId: "postgres",
			retained: true,
		});
		expect(mine.volumeName).not.toBe(sibling.volumeName);
		// Surviving a Stop is the point of `retained`: the same task keeps the same volume name.
		expect(restart.volumeName).toBe(mine.volumeName);
		expect(mine.volumeName).toMatch(/^kanban-preview-vol-/);
		expect(mine.volumeName.length).toBeLessThanOrEqual(120);
	});

	it("keeps every generated name inside the engine's own limits for hostile inputs", () => {
		const naming = buildPreviewServiceNaming({
			workspaceId: "../../evil workspace",
			taskId: "T".repeat(64),
			generationId: "g".repeat(64),
			serviceId: 'Post Gre"; --drop',
			retained: true,
		});
		expect(naming.containerName.length).toBeLessThanOrEqual(63);
		expect(naming.containerName).toMatch(/^[a-z0-9._-]+$/);
		expect(naming.volumeName).toMatch(/^[a-z0-9._-]+$/);
	});

	it("names the one-shot setup container after the step, not the app", () => {
		const name = buildPreviewSetupContainerName({
			workspaceId: "ws",
			taskId: "task-1",
			generationId: "gen-aaaa1111bbbb2222",
			step: "migrate",
		});
		expect(name).toContain("init");
		expect(name).toContain("migrate");
		expect(name.length).toBeLessThanOrEqual(63);
	});
});

describe("buildPreviewServiceCredentials", () => {
	it("binds the generated trio to the service and the app, and gives the first service DATABASE_URL", () => {
		const [pg, cache] = planPreviewServices(profileWith([postgres, redis]));
		const first = buildPreviewServiceCredentials(requirePlanned(pg), "pw1", true);
		const second = buildPreviewServiceCredentials(requirePlanned(cache), "pw2", false);
		expect(first?.serviceEnv).toMatchObject({
			POSTGRES_USER: "app",
			POSTGRES_PASSWORD: "pw1",
			POSTGRES_DB: "app",
		});
		expect(first?.appEnv.POSTGRES_HOST).toBe("postgres");
		expect(first?.appEnv.POSTGRES_PORT).toBe("5432");
		// The host inside the URL is the in-network service name, so there is nothing here that could
		// ever have named a live database.
		expect(first?.appEnv.POSTGRES_URL).toBe("postgresql://app:pw1@postgres:5432/app");
		expect(first?.appEnv.DATABASE_URL).toBe(first?.appEnv.POSTGRES_URL);
		expect(second?.appEnv.DATABASE_URL).toBeUndefined();
		expect(second?.appEnv.CACHE_URL).toBe("redis://default:pw2@cache:6379/0");
	});

	it("never puts a generated password anywhere but the env it is meant for", () => {
		const [pg] = planPreviewServices(profileWith([postgres]));
		const binding = buildPreviewServiceCredentials(requirePlanned(pg), "sup3rs3cr3tvalue", true);
		expect(previewGeneratedSecretValues([requirePlanned(binding)])).toEqual(["sup3rs3cr3tvalue"]);
		// The service container is told the credentials but never where the app thinks the service is:
		// that would let a profile's env steer the service to another host.
		expect(binding?.serviceEnv.POSTGRES_HOST).toBeUndefined();
	});

	it("generates alphanumeric passwords, which survive an image's own init script quoting", () => {
		for (let i = 0; i < 20; i += 1) {
			expect(buildPreviewServicePassword()).toMatch(/^[A-Za-z0-9]{16,32}$/);
		}
	});

	it("uses the id as the env prefix unless the profile renamed it", () => {
		const [planned] = planPreviewServices(profileWith([{ id: "read-replica", image: "postgres:17", port: 5432 }]));
		expect(previewServiceEnvPrefix(requirePlanned(planned))).toBe("READ_REPLICA");
		const [renamed] = planPreviewServices(
			profileWith([{ id: "pg", image: "postgres:17", port: 5432, credentials: { prefix: "PRIMARY" } }]),
		);
		expect(previewServiceEnvPrefix(requirePlanned(renamed))).toBe("PRIMARY");
	});

	it("derives the image's init names from the image, not from the service id", () => {
		// The prefix is the service id, so `id: "db"` owns `DB_*` — but the official postgres image
		// initializes from `POSTGRES_*` and exits with "superuser password is not specified"
		// without them, and the env guard refuses those names in a profile's env, so the runner is
		// the only place they can come from. Deriving them from the image is what makes a postgres
		// sidecar named anything but `postgres` actually start.
		const [db] = planPreviewServices(
			profileWith([
				{
					id: "db",
					image: "postgres:16",
					port: 5432,
					credentials: { username: "app", database: "appdb", urlScheme: "postgresql" },
				},
			]),
		);
		const binding = buildPreviewServiceCredentials(requirePlanned(db), "pw-db", true);
		expect(binding?.serviceEnv.DB_PASSWORD).toBe("pw-db");
		expect(binding?.serviceEnv).toMatchObject({
			POSTGRES_USER: "app",
			POSTGRES_PASSWORD: "pw-db",
			POSTGRES_DB: "appdb",
		});
		// The app still reads the prefix trio.
		expect(binding?.appEnv.DB_PASSWORD).toBe("pw-db");

		// mysql and mariadb need their root password the same way.
		const [mysql] = planPreviewServices(
			profileWith([
				{ id: "main-db", image: "mysql:8", port: 3306, credentials: { username: "app", database: "appdb" } },
			]),
		);
		const mysqlBinding = buildPreviewServiceCredentials(requirePlanned(mysql), "pw-my", true);
		expect(mysqlBinding?.serviceEnv).toMatchObject({
			MAIN_DB_PASSWORD: "pw-my",
			MYSQL_ROOT_PASSWORD: "pw-my",
			MYSQL_DATABASE: "appdb",
			MYSQL_USER: "app",
			MYSQL_PASSWORD: "pw-my",
		});

		// A family with no init variables gets exactly the prefix trio — nothing invented.
		const [cache] = planPreviewServices(
			profileWith([
				{ id: "cache", image: "redis:7", port: 6379, credentials: { username: "default", database: "0" } },
			]),
		);
		const cacheBinding = buildPreviewServiceCredentials(requirePlanned(cache), "pw-r", true);
		expect(cacheBinding?.serviceEnv).toEqual({
			CACHE_USER: "default",
			CACHE_PASSWORD: "pw-r",
			CACHE_DATABASE: "0",
		});
	});
});

describe("buildPreviewServiceEnvGuard", () => {
	const services = planPreviewServices(profileWith([postgres, redis]));
	const guard = buildPreviewServiceEnvGuard(services);

	it("refuses the names that would say where a declared service lives", () => {
		for (const name of ["DATABASE_URL", "POSTGRES_URL", "POSTGRES_HOST", "CACHE_URL", "CACHE_HOST", "PGHOST"]) {
			expect(guard(name)).toBe(true);
		}
	});

	it("still allows the app's own dev-only overrides", () => {
		// This is the ER-04 surface a service-backed profile keeps: an app under development normally
		// points at a backend, and reserving every `*_URL` name would make that impossible.
		for (const name of ["API_URL", "NEXT_PUBLIC_API_URL", "FEATURE_FLAGS", "LOG_LEVEL"]) {
			expect(guard(name)).toBe(false);
		}
	});

	it("reserves the well-known client variables even for a service nobody declared", () => {
		// `PGHOST` with no postgres service would still redirect a client library that reads it.
		expect(isReservedPreviewServiceEnvName("PGSSLMODE")).toBe(true);
		expect(buildPreviewServiceEnvGuard([])("DATABASE_URL")).toBe(true);
	});
});

describe("previewRetainedQuotaMb", () => {
	it("sums the declared quotas and clamps to the documented ceiling", () => {
		const services = planPreviewServices(
			profileWith([
				{ ...postgres, data: { mode: "retained", retentionMb: PREVIEW_MAX_DATA_RETENTION_MB } },
				{ ...postgres, id: "replica", data: { mode: "retained", retentionMb: PREVIEW_MAX_DATA_RETENTION_MB } },
			]),
		);
		expect(previewRetainedQuotaMb(services)).toBe(PREVIEW_MAX_DATA_RETENTION_MB);
	});

	it("reports nothing for an ephemeral service, which is the ordinary case", () => {
		const services = planPreviewServices(profileWith([redis]));
		expect(previewRetainedQuotaMb(services)).toBeNull();
	});

	it("never drops below the minimum bound a retained volume is created with", () => {
		const services = planPreviewServices(profileWith([{ ...postgres, data: { mode: "retained", retentionMb: 1 } }]));
		expect(previewRetainedQuotaMb(services)).toBe(PREVIEW_MIN_DATA_RETENTION_MB);
	});
});

describe("planPreviewSetupSteps", () => {
	it("runs migrate before seed, and only the steps the profile declared", () => {
		const steps = planPreviewSetupSteps({
			setup: {
				migrate: { command: "npm", args: ["run", "migrate"] },
				seed: { command: "npm", args: ["run", "seed"] },
			},
		} as RuntimePreviewProfile);
		expect(steps.map((step) => step.id));
		expect(steps.map((step) => step.id)).toEqual(["migrate", "seed"]);
	});

	it("omits a step the profile left out, so an app with no seed is not seeded", () => {
		const steps = planPreviewSetupSteps({
			setup: { seed: { command: "node", args: ["seed.mjs"] } },
		} as RuntimePreviewProfile);
		expect(steps.map((step) => step.id)).toEqual(["seed"]);
	});
});

describe("isSafePreviewContainerPath", () => {
	it("accepts absolute mount paths and refuses traversal or relative paths", () => {
		expect(isSafePreviewContainerPath("/var/lib/postgresql/data")).toBe(true);
		expect(isSafePreviewContainerPath("/data")).toBe(true);
		expect(isSafePreviewContainerPath("/")).toBe(true);
		expect(isSafePreviewContainerPath("data")).toBe(false);
		expect(isSafePreviewContainerPath("../etc")).toBe(false);
		expect(isSafePreviewContainerPath("/data/../etc")).toBe(false);
		// Empty segments are not path segments.
		expect(isSafePreviewContainerPath("/data//etc")).toBe(false);
	});

	it("does not backtrack exponentially on a long non-matching path", () => {
		// The nested-quantifier shape `(?:[A-Za-z0-9._-]+\/?)*` explores an exponential number of
		// segment splits when the match fails at the end, and `mountPath` is profile-supplied input:
		// one long value would freeze profile validation (and every launch that reads the profile).
		const poison = `/${"a".repeat(200)}!`;
		const startedAt = Date.now();
		expect(isSafePreviewContainerPath(poison)).toBe(false);
		expect(Date.now() - startedAt).toBeLessThan(1000);
		// A valid long path still matches.
		expect(isSafePreviewContainerPath(`/${"a".repeat(500)}/b`)).toBe(true);
	});
});
