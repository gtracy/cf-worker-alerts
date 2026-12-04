import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	buildPolicyPayload,
	detectWorkerName,
	isPlaceholderValue,
	parseCliArgs,
	parseCloudflareConfigName,
	parseEnvFileContent,
	parseWranglerTomlName,
	setupWorkerNotifications,
	stripJsonc,
} from "../src/index.mjs";

const tempDirs = [];

function createTempDir() {
	const dir = mkdtempSync(join(tmpdir(), "cf-worker-alerts-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

function jsonResponse(body, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

describe("cf-worker-alerts — config auto-detection & parsing", () => {
	it("strips JSONC comments and trailing commas without corrupting URLs inside strings", () => {
		const raw = `{
			// Line comment
			"name": "edge-api",
			/* Block comment */
			"url": "https://example.com/path//keep",
		}`;
		const parsed = JSON.parse(stripJsonc(raw));
		assert.equal(parsed.name, "edge-api");
		assert.equal(parsed.url, "https://example.com/path//keep");
	});

	it("extracts only top-level name from wrangler.toml and ignores section tables", () => {
		const toml = [
			"# Wrangler config",
			'name = "billing-worker"',
			'compatibility_date = "2026-11-01"',
			"",
			"[env.staging]",
			'name = "billing-worker-staging"',
			"",
			"[[d1_databases]]",
			'name = "not-the-worker"',
		].join("\n");

		assert.equal(parseWranglerTomlName(toml), "billing-worker");

		const onlySection = ["[env.prod]", 'name = "nested-only"'].join("\n");
		assert.equal(parseWranglerTomlName(onlySection), undefined);
	});

	it("extracts worker name from cloudflare.config.ts patterns", () => {
		assert.equal(
			parseCloudflareConfigName('export default defineConfig({ worker: { name: "orders-api" } });'),
			"orders-api",
		);
		assert.equal(
			parseCloudflareConfigName(
				'const WORKER_NAME = process.env.WORKER_NAME?.trim() || "my-edge-worker";',
			),
			"my-edge-worker",
		);
	});

	it("auto-detects worker name across wrangler.jsonc, wrangler.toml, cloudflare.config.ts, and scoped package.json", () => {
		const jsoncDir = createTempDir();
		writeFileSync(
			join(jsoncDir, "wrangler.jsonc"),
			'// comment\n{\n  "name": "from-jsonc",\n}\n',
		);
		assert.equal(detectWorkerName({ cwd: jsoncDir, env: {} }), "from-jsonc");

		const tomlDir = createTempDir();
		writeFileSync(join(tomlDir, "wrangler.toml"), 'name = "from-toml"\n');
		assert.equal(detectWorkerName({ cwd: tomlDir, env: {} }), "from-toml");

		const cfDir = createTempDir();
		writeFileSync(
			join(cfDir, "cloudflare.config.ts"),
			'const WORKER_NAME = process.env.WORKER_NAME || "from-cf-config";\n',
		);
		assert.equal(detectWorkerName({ cwd: cfDir, env: {} }), "from-cf-config");

		const pkgDir = createTempDir();
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({ name: "@acme/payments-worker" }),
		);
		assert.equal(detectWorkerName({ cwd: pkgDir, env: {} }), "payments-worker");

		assert.equal(
			detectWorkerName({ cwd: jsoncDir, env: { WORKER_NAME: "from-env" } }),
			"from-env",
		);
		assert.equal(
			detectWorkerName({ cliArg: "from-cli", cwd: jsoncDir, env: { WORKER_NAME: "from-env" } }),
			"from-cli",
		);
	});

	it("parses .dev.vars / .env content including export prefix, quotes, and inline comments", () => {
		const parsed = parseEnvFileContent(
			[
				"# comment",
				"export CLOUDFLARE_ACCOUNT_ID=acct123 # inline comment",
				'ALERT_EMAIL="ops@myorg.io"',
				"CLOUDFLARE_API_TOKEN='tok_abc#123'",
				"EMAIL_TO=you@example.com",
			].join("\n"),
		);

		assert.deepEqual(parsed, {
			CLOUDFLARE_ACCOUNT_ID: "acct123",
			ALERT_EMAIL: "ops@myorg.io",
			CLOUDFLARE_API_TOKEN: "tok_abc#123",
			EMAIL_TO: "you@example.com",
		});
		assert.equal(isPlaceholderValue(parsed.EMAIL_TO), true);
		assert.equal(isPlaceholderValue(parsed.ALERT_EMAIL), false);
	});

	it("parses CLI subcommands and flags (both --flag=val and --flag val forms)", () => {
		const parsed = parseCliArgs([
			"setup",
			"--account-id=acct999",
			"--email",
			"a@org.io,b@org.io",
			"--email=c@org.io",
			"--dataset=logs",
			"--threshold=5",
			"--window=15m",
			"--interval=5m",
			"--update",
			"--dry-run",
		]);

		assert.equal(parsed.command, "setup");
		assert.equal(parsed.accountId, "acct999");
		assert.deepEqual(parsed.emails, ["a@org.io", "b@org.io", "c@org.io"]);
		assert.equal(parsed.dataset, "logs");
		assert.equal(parsed.threshold, "5");
		assert.equal(parsed.window, "15m");
		assert.equal(parsed.interval, "5m");
		assert.equal(parsed.update, true);
		assert.equal(parsed.dryRun, true);
	});
});

describe("cf-worker-alerts — policy payload construction", () => {
	it("builds a SQL Monitor policy for logs.workersLogs (Pino/console error logs)", () => {
		const payload = buildPolicyPayload({
			accountId: "acct123",
			workerName: "my-api",
			preset: "sql-errors",
			dataset: "logs",
			window: "15m",
			interval: "5m",
			repeatInterval: "1h",
			threshold: "3",
			operator: ">=",
			emails: ["ops@myorg.io"],
			webhookIds: ["wh-1"],
			pagerdutyIds: [],
		});

		assert.equal(payload.alert_type, "custom_analytics");
		assert.equal(payload.name, "my-api Error Log Monitor");
		assert.equal(payload.alert_interval, "1h");
		assert.deepEqual(payload.filters, {
			source: ["sql_api"],
			selectors: [
				"SELECT count() AS value FROM logs.workersLogs WHERE accountTag = 'acct123' AND scriptName = 'my-api' AND level = 'error'",
			],
			alert_trigger_preferences: ["threshold"],
			alert_trigger_preferences_operator: [">="],
			alert_trigger_preferences_value: ["3"],
			alert_trigger_preferences_short_window: ["15m"],
			execution_interval: ["5m"],
		});
		assert.deepEqual(payload.mechanisms, {
			email: [{ id: "ops@myorg.io" }],
			webhooks: [{ id: "wh-1" }],
		});
	});

	it("builds a workers_observability_alert policy for the observability preset", () => {
		const payload = buildPolicyPayload({
			accountId: "acct123",
			workerName: "api-edge",
			preset: "observability",
			dataset: "invocations",
			window: "15m",
			interval: "5m",
			repeatInterval: "1h",
			threshold: "0",
			operator: ">",
			emails: ["oncall@myorg.io"],
			webhookIds: [],
			pagerdutyIds: ["pd-1"],
		});

		assert.equal(payload.alert_type, "workers_observability_alert");
		assert.deepEqual(payload.filters, { status: ["FIRING_FAILED", "NORMAL"] });
		assert.deepEqual(payload.mechanisms, {
			email: [{ id: "oncall@myorg.io" }],
			pagerduty: [{ id: "pd-1" }],
		});
	});
});

describe("cf-worker-alerts — Cloudflare Alerting v3 API workflows", () => {
	it("supports --dry-run without making any HTTP calls", async () => {
		const cwd = createTempDir();
		writeFileSync(join(cwd, "wrangler.toml"), 'name = "checkout-worker"\n');
		let called = false;
		const fetchMock = async () => {
			called = true;
			return jsonResponse({});
		};
		const logs = [];

		const result = await setupWorkerNotifications({
			cwd,
			env: {},
			argv: ["--dry-run", "--account-id=acct42", "--email=team@company.io"],
			interactive: false,
			fetchImpl: fetchMock,
			log: (m) => logs.push(m),
			logError: (m) => logs.push(m),
		});

		assert.equal(result.ok, true);
		assert.equal(result.action, "dry-run");
		assert.equal(result.payload?.name, "checkout-worker Error Monitor");
		assert.equal(called, false);
		assert.match(logs.join("\n"), /\/accounts\/acct42\/alerting\/v3\/policies/);
	});

	it("creates a new policy when no matching policy exists", async () => {
		const cwd = createTempDir();
		writeFileSync(join(cwd, "wrangler.json"), JSON.stringify({ name: "auth-worker" }));

		const calls = [];
		const fetchMock = async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
			if (method === "GET") {
				return jsonResponse({ success: true, errors: [], messages: [], result: [] });
			}
			return jsonResponse({
				success: true,
				errors: [],
				messages: [],
				result: { id: "pol-created-1" },
			});
		};

		const result = await setupWorkerNotifications({
			cwd,
			env: {
				CLOUDFLARE_ACCOUNT_ID: "acct123",
				CLOUDFLARE_API_TOKEN: "tok-secret",
				ALERT_EMAIL: "alerts@company.io",
			},
			argv: [],
			interactive: false,
			fetchImpl: fetchMock,
			log: () => {},
			logError: () => {},
		});

		assert.equal(result.ok, true);
		assert.equal(result.action, "created");
		assert.equal(result.policyId, "pol-created-1");
		assert.equal(calls.length, 2);
		assert.equal(calls[0].method, "GET");
		assert.equal(calls[1].method, "POST");
		assert.equal(JSON.parse(calls[1].body).name, "auth-worker Error Monitor");
	});

	it("skips idempotently when matching policy already exists, and updates via PUT when --update is passed", async () => {
		const cwd = createTempDir();
		writeFileSync(join(cwd, "wrangler.toml"), 'name = "sync-worker"\n');

		const existingPolicy = {
			id: "pol-existing-99",
			name: "sync-worker Error Monitor",
			alert_type: "custom_analytics",
			enabled: true,
		};

		const methods = [];
		const fetchMock = async (_input, init) => {
			const method = init?.method ?? "GET";
			methods.push(method);
			if (method === "GET") {
				return jsonResponse({
					success: true,
					errors: [],
					messages: [],
					result: [existingPolicy],
				});
			}
			return jsonResponse({
				success: true,
				errors: [],
				messages: [],
				result: { id: "pol-existing-99" },
			});
		};

		const skipped = await setupWorkerNotifications({
			cwd,
			env: {
				CLOUDFLARE_ACCOUNT_ID: "acct123",
				CLOUDFLARE_API_TOKEN: "tok-secret",
				ALERT_EMAIL: "alerts@company.io",
			},
			argv: [],
			interactive: false,
			fetchImpl: fetchMock,
			log: () => {},
			logError: () => {},
		});
		assert.equal(skipped.ok, true);
		assert.equal(skipped.action, "skipped");
		assert.equal(skipped.policyId, "pol-existing-99");
		assert.deepEqual(methods, ["GET"]);

		methods.length = 0;
		const updated = await setupWorkerNotifications({
			cwd,
			env: {
				CLOUDFLARE_ACCOUNT_ID: "acct123",
				CLOUDFLARE_API_TOKEN: "tok-secret",
				ALERT_EMAIL: "alerts@company.io",
			},
			argv: ["--update", "--threshold=10"],
			interactive: false,
			fetchImpl: fetchMock,
			log: () => {},
			logError: () => {},
		});
		assert.equal(updated.ok, true);
		assert.equal(updated.action, "updated");
		assert.equal(updated.policyId, "pol-existing-99");
		assert.deepEqual(methods, ["GET", "PUT"]);
	});

	it("queries alert history via GET /alerting/v3/history with query parameters", async () => {
		const requestedUrls = [];
		const fetchMock = async (input) => {
			requestedUrls.push(String(input));
			return jsonResponse({
				success: true,
				errors: [],
				messages: [],
				result: [
					{
						id: "hist-1",
						name: "my-worker Error Monitor",
						alert_type: "custom_analytics",
						mechanism_type: "email",
						mechanism: "ops@company.io",
						sent: "2026-11-30T18:00:00Z",
					},
				],
			});
		};

		const logs = [];
		const result = await setupWorkerNotifications({
			cwd: createTempDir(),
			env: {
				CLOUDFLARE_ACCOUNT_ID: "acct123",
				CLOUDFLARE_API_TOKEN: "tok-secret",
			},
			argv: ["history", "--since=2026-11-30T00:00:00Z", "--per-page=10", "--json"],
			interactive: false,
			fetchImpl: fetchMock,
			log: (m) => logs.push(m),
			logError: () => {},
		});

		assert.equal(result.ok, true);
		assert.equal(result.action, "history");
		assert.match(requestedUrls[0], /\/accounts\/acct123\/alerting\/v3\/history\?/);
		assert.match(requestedUrls[0], /since=2026-11-30T00%3A00%3A00Z/);
		assert.match(requestedUrls[0], /per_page=10/);
		assert.equal(JSON.parse(logs[0]).length, 1);
	});

	it("rejects placeholder EMAIL_TO from .dev.vars instead of sending it to Cloudflare", async () => {
		const cwd = createTempDir();
		writeFileSync(join(cwd, ".dev.vars"), "EMAIL_TO=you@example.com\n");
		const errors = [];

		const result = await setupWorkerNotifications({
			cwd,
			env: {
				CLOUDFLARE_ACCOUNT_ID: "acct123",
				CLOUDFLARE_API_TOKEN: "tok-secret",
			},
			argv: [],
			interactive: false,
			log: () => {},
			logError: (m) => errors.push(m),
		});

		assert.equal(result.ok, false);
		assert.equal(result.action, "error");
		assert.match(errors.join("\n"), /At least one notification destination is required/);
	});
});
