/**
 * Zero-dependency Cloudflare Workers Notifications CLI & library (Alerting v3 REST API).
 *
 * - Auto-detects Worker name from wrangler.json / wrangler.jsonc / wrangler.toml /
 *   cloudflare.config.{ts,mts,js,mjs} / package.json, or via --worker / WORKER_NAME.
 * - Reads optional defaults from .env and .dev.vars (ignoring template placeholders).
 * - Idempotently creates or updates Cloudflare Notification policies:
 *     * sql-errors (default): SQL Monitor (`custom_analytics`) over rolling windows
 *       for Worker invocation errors (`events.workersInvocations`) or structured
 *       error logs (`logs.workersLogs`, e.g., Pino `logger.error`).
 *     * observability: Workers Observability alert policy (`workers_observability_alert`).
 *     * custom: Any `--alert-type` + `--filters` JSON supported by your account.
 * - Supports querying policies (`list`), alert history (`history`), and account-supported
 *   alert types (`available`).
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";

const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

const VALID_OPERATORS = new Set([">", ">=", "<", "<=", "==", "!="]);
const PLACEHOLDER_PREFIXES = ["your-", "replace-with-", "<"];
const PLACEHOLDER_EXACT = new Set([
	"you@example.com",
	"alerts@example.com",
	"admin@example.com",
]);

export function isPlaceholderValue(value) {
	if (!value) {
		return false;
	}
	const trimmed = value.trim();
	if (trimmed === "") {
		return false;
	}
	const lower = trimmed.toLowerCase();
	if (PLACEHOLDER_EXACT.has(lower)) {
		return true;
	}
	return PLACEHOLDER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function isValidEmail(email) {
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

export function maskSecret(value) {
	if (value.length <= 8) {
		return "********";
	}
	return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

/**
 * Strips JSONC line/block comments (outside string literals) and trailing commas.
 */
export function stripJsonc(input) {
	let out = "";
	let inString = false;
	let escaped = false;
	let i = 0;

	while (i < input.length) {
		const ch = input[i];
		const next = input[i + 1];

		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			i++;
			continue;
		}

		if (ch === '"') {
			inString = true;
			out += ch;
			i++;
			continue;
		}

		if (ch === "/" && next === "/") {
			i += 2;
			while (i < input.length && input[i] !== "\n") {
				i++;
			}
			continue;
		}

		if (ch === "/" && next === "*") {
			i += 2;
			while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
				i++;
			}
			i += 2;
			continue;
		}

		out += ch;
		i++;
	}

	return out.replace(/,\s*([}\]])/g, "$1");
}

/**
 * Extracts the top-level `name = "..."` from wrangler.toml, ignoring table/section blocks.
 */
export function parseWranglerTomlName(content) {
	const lines = content.split(/\r?\n/);
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) {
			continue;
		}
		if (line.startsWith("[")) {
			break;
		}
		const match = line.match(/^name\s*=\s*(?:"([^"]+)"|'([^']+)')/);
		const value = match?.[1] ?? match?.[2];
		if (value?.trim()) {
			return value.trim();
		}
	}
	return undefined;
}

/**
 * Extracts worker name from `cloudflare.config.{ts,mts,js,mjs}`.
 */
export function parseCloudflareConfigName(content) {
	const directName = content.match(/name\s*:\s*["']([^"']+)["']/);
	if (directName?.[1]?.trim()) {
		return directName[1].trim();
	}
	const fallbackVar = content.match(/WORKER_NAME\s*=\s*[^\n]*?\|\|\s*["']([^"']+)["']/);
	if (fallbackVar?.[1]?.trim()) {
		return fallbackVar[1].trim();
	}
	return undefined;
}

/**
 * Auto-detects the Cloudflare Worker script name across common project formats:
 * 1. Explicit override / CLI `--worker=`
 * 2. Environment variables (`WORKER_NAME` or `CLOUDFLARE_WORKER_NAME`)
 * 3. `wrangler.json` / `wrangler.jsonc`
 * 4. `wrangler.toml` (top-level `name`)
 * 5. `cloudflare.config.{ts,mts,js,mjs}`
 * 6. `package.json` (`name`, stripping npm scope if present)
 */
export function detectWorkerName(options = {}) {
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();

	if (options.cliArg?.trim()) {
		return options.cliArg.trim();
	}
	if (env.WORKER_NAME?.trim()) {
		return env.WORKER_NAME.trim();
	}
	if (env.CLOUDFLARE_WORKER_NAME?.trim()) {
		return env.CLOUDFLARE_WORKER_NAME.trim();
	}

	for (const filename of ["wrangler.json", "wrangler.jsonc"]) {
		const filePath = resolve(cwd, filename);
		if (existsSync(filePath)) {
			try {
				const raw = readFileSync(filePath, "utf8");
				const parsed = JSON.parse(stripJsonc(raw));
				if (typeof parsed.name === "string" && parsed.name.trim()) {
					return parsed.name.trim();
				}
			} catch {
				// Ignore malformed files and fall through
			}
		}
	}

	const tomlPath = resolve(cwd, "wrangler.toml");
	if (existsSync(tomlPath)) {
		try {
			const name = parseWranglerTomlName(readFileSync(tomlPath, "utf8"));
			if (name) {
				return name;
			}
		} catch {
			// Fall through
		}
	}

	for (const filename of [
		"cloudflare.config.ts",
		"cloudflare.config.mts",
		"cloudflare.config.js",
		"cloudflare.config.mjs",
	]) {
		const filePath = resolve(cwd, filename);
		if (existsSync(filePath)) {
			try {
				const name = parseCloudflareConfigName(readFileSync(filePath, "utf8"));
				if (name) {
					return name;
				}
			} catch {
				// Fall through
			}
		}
	}

	const pkgPath = resolve(cwd, "package.json");
	if (existsSync(pkgPath)) {
		try {
			const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
			if (typeof parsed.name === "string" && parsed.name.trim()) {
				const stripped = parsed.name.trim().replace(/^@[^/]+\//, "");
				if (stripped) {
					return stripped;
				}
			}
		} catch {
			// Fall through
		}
	}

	return "my-worker";
}

/**
 * Parses KEY=VALUE files (`.dev.vars` or `.env`).
 */
export function parseEnvFileContent(content) {
	const result = {};
	for (const rawLine of content.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) {
			continue;
		}
		const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
		const eqIdx = withoutExport.indexOf("=");
		if (eqIdx <= 0) {
			continue;
		}
		const key = withoutExport.slice(0, eqIdx).trim();
		let val = withoutExport.slice(eqIdx + 1).trim();
		if (
			(val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
			(val.startsWith("'") && val.endsWith("'") && val.length >= 2)
		) {
			val = val.slice(1, -1);
		} else {
			const commentIdx = val.search(/\s+#/);
			if (commentIdx !== -1) {
				val = val.slice(0, commentIdx).trim();
			}
		}
		result[key] = val;
	}
	return result;
}

export function loadLocalEnvFiles(cwd = process.cwd()) {
	const merged = {};
	for (const filename of [".env", ".dev.vars"]) {
		const filePath = resolve(cwd, filename);
		if (existsSync(filePath)) {
			try {
				Object.assign(merged, parseEnvFileContent(readFileSync(filePath, "utf8")));
			} catch {
				// Ignore unreadable files
			}
		}
	}
	return merged;
}

function splitList(raw) {
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

export function parseCliArgs(argv) {
	const parsed = {
		command: "setup",
		help: false,
		dryRun: false,
		update: false,
		json: false,
		all: false,
		emails: [],
		webhookIds: [],
		pagerdutyIds: [],
	};

	const positional = [];

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg) {
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			parsed.help = true;
			continue;
		}
		if (arg === "--dry-run") {
			parsed.dryRun = true;
			continue;
		}
		if (arg === "--update") {
			parsed.update = true;
			continue;
		}
		if (arg === "--json") {
			parsed.json = true;
			continue;
		}
		if (arg === "--all") {
			parsed.all = true;
			continue;
		}

		if (arg.startsWith("--")) {
			const eqIdx = arg.indexOf("=");
			let flag;
			let value;

			if (eqIdx !== -1) {
				flag = arg.slice(0, eqIdx);
				value = arg.slice(eqIdx + 1);
			} else {
				flag = arg;
				const next = argv[i + 1];
				if (next !== undefined && !next.startsWith("--")) {
					value = next;
					i++;
				}
			}

			const trimmed = value?.trim();
			switch (flag) {
				case "--account-id":
					parsed.accountId = trimmed;
					break;
				case "--token":
					parsed.apiToken = trimmed;
					break;
				case "--worker":
					parsed.workerName = trimmed;
					break;
				case "--name":
					parsed.policyName = trimmed;
					break;
				case "--description":
					parsed.description = trimmed;
					break;
				case "--preset":
					if (trimmed === "sql-errors" || trimmed === "observability") {
						parsed.preset = trimmed;
					}
					break;
				case "--dataset":
					if (trimmed === "invocations" || trimmed === "logs") {
						parsed.dataset = trimmed;
					}
					break;
				case "--sql":
					parsed.sql = trimmed;
					break;
				case "--alert-type":
					parsed.alertType = trimmed;
					break;
				case "--filters":
					parsed.filtersJson = trimmed;
					break;
				case "--window":
					parsed.window = trimmed;
					break;
				case "--interval":
					parsed.interval = trimmed;
					break;
				case "--repeat-interval":
					parsed.repeatInterval = trimmed;
					break;
				case "--threshold":
					parsed.threshold = trimmed;
					break;
				case "--operator":
					parsed.operator = trimmed;
					break;
				case "--email":
					if (trimmed) {
						parsed.emails.push(...splitList(trimmed));
					}
					break;
				case "--webhook-id":
					if (trimmed) {
						parsed.webhookIds.push(...splitList(trimmed));
					}
					break;
				case "--pagerduty-id":
					if (trimmed) {
						parsed.pagerdutyIds.push(...splitList(trimmed));
					}
					break;
				case "--since":
					parsed.since = trimmed;
					break;
				case "--before":
					parsed.before = trimmed;
					break;
				case "--per-page":
					parsed.perPage = trimmed;
					break;
				default:
					break;
			}
			continue;
		}

		positional.push(arg);
	}

	const firstPositional = positional[0];
	if (
		firstPositional === "setup" ||
		firstPositional === "list" ||
		firstPositional === "history" ||
		firstPositional === "available"
	) {
		parsed.command = firstPositional;
	}

	return parsed;
}

function escapeSqlLiteral(value) {
	return value.replace(/'/g, "''");
}

export function buildDefaultSqlQuery(params) {
	const safeAccount = escapeSqlLiteral(params.accountId);
	const safeWorker = escapeSqlLiteral(params.workerName);

	if (params.dataset === "logs") {
		return `SELECT count() AS value FROM logs.workersLogs WHERE accountTag = '${safeAccount}' AND scriptName = '${safeWorker}' AND level = 'error'`;
	}

	return `SELECT count() AS value FROM events.workersInvocations WHERE accountTag = '${safeAccount}' AND scriptName = '${safeWorker}' AND status != 'success'`;
}

export function buildPolicyPayload(params) {
	const mechanisms = {};
	if (params.emails.length > 0) {
		mechanisms.email = params.emails.map((id) => ({ id }));
	}
	if (params.webhookIds.length > 0) {
		mechanisms.webhooks = params.webhookIds.map((id) => ({ id }));
	}
	if (params.pagerdutyIds.length > 0) {
		mechanisms.pagerduty = params.pagerdutyIds.map((id) => ({ id }));
	}

	if (params.alertType) {
		return {
			name: params.policyName || `${params.workerName} (${params.alertType})`,
			description:
				params.description ||
				`Notification policy (${params.alertType}) for Worker ${params.workerName}`,
			alert_type: params.alertType,
			enabled: true,
			...(params.repeatInterval ? { alert_interval: params.repeatInterval } : {}),
			...(params.filters && Object.keys(params.filters).length > 0
				? { filters: params.filters }
				: {}),
			mechanisms,
		};
	}

	if (params.preset === "observability") {
		return {
			name: params.policyName || `${params.workerName} Observability Alert`,
			description:
				params.description ||
				`Dispatches Cloudflare Workers Observability alert notifications for ${params.workerName}`,
			alert_type: "workers_observability_alert",
			enabled: true,
			filters: params.filters ?? {
				status: ["FIRING_FAILED", "NORMAL"],
			},
			mechanisms,
		};
	}

	const query =
		params.sql?.trim() ||
		buildDefaultSqlQuery({
			accountId: params.accountId,
			workerName: params.workerName,
			dataset: params.dataset,
		});

	const defaultLabel = params.dataset === "logs" ? "Error Log Monitor" : "Error Monitor";

	return {
		name: params.policyName || `${params.workerName} ${defaultLabel}`,
		description:
			params.description ||
			`Alerts when ${params.workerName} ${params.dataset === "logs" ? "error logs" : "failed invocations"} ${params.operator} ${params.threshold} within ${params.window}`,
		alert_type: "custom_analytics",
		enabled: true,
		alert_interval: params.repeatInterval,
		filters: {
			source: ["sql_api"],
			selectors: [query],
			alert_trigger_preferences: ["threshold"],
			alert_trigger_preferences_operator: [params.operator],
			alert_trigger_preferences_value: [params.threshold],
			alert_trigger_preferences_short_window: [params.window],
			execution_interval: [params.interval],
			...(params.filters ?? {}),
		},
		mechanisms,
	};
}

export function formatCurlCommand(params) {
	const suffix = params.policyId ? `/${params.policyId}` : "";
	const url = `${CLOUDFLARE_API_BASE}/accounts/${params.accountId}/alerting/v3/policies${suffix}`;
	const body = JSON.stringify(params.payload, null, 2).replace(/'/g, "'\\''");
	return [
		`curl -X ${params.method} "${url}" \\`,
		`  -H "Authorization: Bearer <CLOUDFLARE_API_TOKEN>" \\`,
		`  -H "Content-Type: application/json" \\`,
		`  -d '${body}'`,
	].join("\n");
}

function getHelpText() {
	return [
		"",
		"cf-worker-alerts — Cloudflare Workers Notifications CLI (Alerting v3)",
		"=====================================================================",
		"",
		"Zero-dependency CLI for managing Cloudflare Alerting v3 policies and querying",
		"alert history for any Cloudflare Workers project.",
		"",
		"Usage:",
		"  npx github:gtracy/cf-worker-alerts [<command>] [flags]",
		"  cf-worker-alerts [<command>] [flags]",
		"",
		"Commands:",
		"  setup       (default) Create or update a notification policy for this Worker",
		"  list        List existing notification policies on the account",
		"  history     Query triggered alert history via Alerting v3 API",
		"  available   List available alert types and filters for your account",
		"",
		"Common Flags:",
		"  --account-id=<id>         Cloudflare Account ID (or env CLOUDFLARE_ACCOUNT_ID)",
		"  --token=<token>           Cloudflare API Token with Notifications:Write (or env CLOUDFLARE_API_TOKEN)",
		"  --worker=<name>           Worker script name (auto-detected from wrangler/cf config or package.json)",
		"  --email=<a@b.com,...>     Recipient email(s) (repeatable; defaults to ALERT_EMAIL or EMAIL_TO)",
		"  --webhook-id=<uuid,...>   Cloudflare webhook destination ID(s) (optional)",
		"  --pagerduty-id=<uuid,...> Cloudflare PagerDuty destination ID(s) (optional)",
		"  --dry-run                 Print resolved config, JSON payload, and curl command without sending",
		"  --update                  Update existing matching policy in place via PUT",
		"  --json                    Print raw JSON output (for list, history, available)",
		"",
		"Monitor & Policy Flags (setup):",
		"  --preset=<preset>         sql-errors (default) | observability",
		"  --dataset=<dataset>       invocations (default) | logs  (for sql-errors preset)",
		"  --window=<duration>       Rolling evaluation window, e.g. 5m, 15m, 1h (default: 15m)",
		"  --interval=<duration>     Query execution interval, e.g. 1m, 5m, 10m (default: 5m)",
		"  --threshold=<number>      Alert threshold count (default: 0)",
		"  --operator=<op>           Comparison operator: >, >=, <, <=, ==, != (default: >)",
		"  --repeat-interval=<dur>   Re-notification interval while active (default: 1h)",
		"  --sql=<query>             Override the SQL API query for sql-errors preset",
		"  --name=<policy-name>      Custom notification policy name",
		"  --description=<text>      Custom notification policy description",
		"  --alert-type=<type>       Custom Cloudflare alert_type (bypasses preset)",
		"  --filters=<json>          JSON object of string[] filters (e.g. '{\"status\":[\"FIRING_FAILED\"]}')",
		"",
		"Query Flags (history / list / available):",
		"  --since=<ISO-8601>        Filter history entries since timestamp",
		"  --before=<ISO-8601>       Filter history entries before timestamp",
		"  --per-page=<n>            Number of history entries to fetch (default: 25)",
		"  --all                     Show all policies / all available alert types (unfiltered)",
		"",
		"Examples:",
		"  # Preview SQL error monitor for this Worker (no API call)",
		"  cf-worker-alerts --dry-run --account-id=<ID> --email=you@domain.com",
		"",
		"  # Alert when Pino/console error logs exceed 5 in a 15-minute rolling window",
		"  cf-worker-alerts --dataset=logs --threshold=5 --window=15m --interval=5m",
		"",
		"  # Route Cloudflare Workers Observability alerts to email",
		"  cf-worker-alerts --preset=observability --email=you@domain.com",
		"",
		"  # Query recent alert history as JSON",
		"  cf-worker-alerts history --per-page=10 --json",
		"",
	].join("\n");
}

async function promptText(rl, message, defaultValue, secret = false) {
	const hint = defaultValue ? ` [${secret ? maskSecret(defaultValue) : defaultValue}]` : "";
	const raw = (await rl.question(`${message}${hint}: `)).trim();
	return raw || defaultValue || "";
}

async function cfApiRequest(endpoint, token, fetchImpl, options = {}) {
	const url = `${CLOUDFLARE_API_BASE}${endpoint}`;
	let res;
	try {
		res = await fetchImpl(url, {
			...options,
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				...(options.headers ?? {}),
			},
		});
	} catch (err) {
		return {
			success: false,
			errors: [
				{
					message: `Network error contacting Cloudflare API: ${err instanceof Error ? err.message : String(err)}`,
				},
			],
			messages: [],
			result: null,
		};
	}

	const rawText = await res.text();
	try {
		const parsed = JSON.parse(rawText);
		if (!res.ok && parsed.success !== false) {
			return {
				success: false,
				errors: [{ code: res.status, message: `HTTP ${res.status}: ${rawText.slice(0, 300)}` }],
				messages: [],
				result: null,
			};
		}
		return parsed;
	} catch {
		return {
			success: false,
			errors: [
				{
					code: res.status,
					message: `Unexpected non-JSON response (HTTP ${res.status}): ${rawText.slice(0, 300)}`,
				},
			],
			messages: [],
			result: null,
		};
	}
}

function formatApiErrors(errors) {
	if (!errors || errors.length === 0) {
		return "Unknown Cloudflare API error";
	}
	return errors
		.map((e) => (e.code !== undefined ? `[${e.code}] ${e.message}` : e.message))
		.join("; ");
}

function nonPlaceholder(value) {
	const trimmed = value?.trim() ?? "";
	if (!trimmed || isPlaceholderValue(trimmed)) {
		return "";
	}
	return trimmed;
}

export async function setupWorkerNotifications(options = {}) {
	const log = options.log ?? ((msg) => console.log(msg));
	const logError = options.logError ?? ((msg) => console.error(msg));
	const fetchImpl = options.fetchImpl ?? fetch;
	const cwd = options.cwd ?? process.cwd();
	const env = options.env ?? process.env;
	const cli = parseCliArgs(options.argv ?? process.argv.slice(2));

	if (cli.help && !options.command) {
		log(getHelpText());
		return { ok: true, action: "help" };
	}

	const command = options.command ?? cli.command;
	const localEnv = loadLocalEnvFiles(cwd);

	let accountId =
		nonPlaceholder(options.accountId) ||
		nonPlaceholder(cli.accountId) ||
		nonPlaceholder(env.CLOUDFLARE_ACCOUNT_ID) ||
		nonPlaceholder(localEnv.CLOUDFLARE_ACCOUNT_ID);

	let apiToken =
		nonPlaceholder(options.apiToken) ||
		nonPlaceholder(cli.apiToken) ||
		nonPlaceholder(env.CLOUDFLARE_API_TOKEN) ||
		nonPlaceholder(localEnv.CLOUDFLARE_API_TOKEN);

	let workerName = detectWorkerName({
		cliArg: options.workerName ?? cli.workerName,
		cwd,
		env: { ...localEnv, ...env },
	});

	const dryRun = options.dryRun ?? cli.dryRun;
	const updateExisting = options.update ?? cli.update;
	const jsonOutput = options.json ?? cli.json;
	const showAll = options.all ?? cli.all;

	const envDefaultEmail =
		nonPlaceholder(env.ALERT_EMAIL) ||
		nonPlaceholder(localEnv.ALERT_EMAIL) ||
		nonPlaceholder(env.EMAIL_TO) ||
		nonPlaceholder(localEnv.EMAIL_TO);

	const emails = [...(options.emails ?? []), ...cli.emails].filter((e) => Boolean(e.trim()));

	if (emails.length === 0 && envDefaultEmail) {
		emails.push(...splitList(envDefaultEmail));
	}

	const webhookIds = [...(options.webhookIds ?? []), ...cli.webhookIds].filter(Boolean);
	const pagerdutyIds = [...(options.pagerdutyIds ?? []), ...cli.pagerdutyIds].filter(Boolean);

	const canPrompt = options.interactive ?? Boolean(process.stdin.isTTY);
	const needsMechanism =
		command === "setup" &&
		emails.length === 0 &&
		webhookIds.length === 0 &&
		pagerdutyIds.length === 0;
	const shouldPrompt = canPrompt && !dryRun && (!accountId || !apiToken || needsMechanism);

	if (shouldPrompt) {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		try {
			if (!accountId) {
				accountId = await promptText(rl, "Cloudflare Account ID");
			}
			if (!apiToken) {
				apiToken = await promptText(
					rl,
					"Cloudflare API Token (Notifications:Write)",
					undefined,
					true,
				);
			}
			if (command === "setup") {
				workerName = await promptText(rl, "Worker Script Name", workerName);
				if (needsMechanism) {
					const entered = await promptText(rl, "Alert Destination Email(s) (comma-separated)");
					if (entered) {
						emails.push(...splitList(entered));
					}
				}
			}
		} finally {
			rl.close();
		}
	}

	if (!accountId || !/^[a-zA-Z0-9_-]+$/.test(accountId)) {
		const error =
			"Cloudflare Account ID is required (alphanumeric). Pass --account-id=<id> or set CLOUDFLARE_ACCOUNT_ID.";
		logError(`ERROR: ${error}`);
		return { ok: false, action: "error", error };
	}

	if (!apiToken && !dryRun) {
		const error =
			"Cloudflare API Token is required. Pass --token=<token> or set CLOUDFLARE_API_TOKEN (requires Account > Notifications:Write).";
		logError(`ERROR: ${error}`);
		return { ok: false, action: "error", error };
	}

	if (command === "list") {
		const res = await cfApiRequest(
			`/accounts/${accountId}/alerting/v3/policies`,
			apiToken,
			fetchImpl,
			{ method: "GET" },
		);
		if (!res.success) {
			const error = formatApiErrors(res.errors);
			logError(`ERROR: Failed to list notification policies: ${error}`);
			return { ok: false, action: "error", error };
		}

		const policies = (res.result ?? []).filter((p) => {
			if (showAll) return true;
			const filtersJson = JSON.stringify(p.filters ?? {});
			return p.name.includes(workerName) || filtersJson.includes(workerName);
		});

		if (jsonOutput) {
			log(JSON.stringify(policies, null, 2));
		} else if (policies.length === 0) {
			log(
				showAll
					? "No notification policies found on this account."
					: `No notification policies matching '${workerName}'. Pass --all to view every account policy.`,
			);
		} else {
			log(`Found ${policies.length} notification policy(ies):`);
			for (const p of policies) {
				log(
					`  - [${p.enabled ? "ENABLED" : "DISABLED"}] ${p.name} (${p.alert_type}) — ID: ${p.id}`,
				);
			}
		}
		return { ok: true, action: "listed", data: policies };
	}

	if (command === "history") {
		const qs = new URLSearchParams();
		const since = options.since ?? cli.since;
		const before = options.before ?? cli.before;
		const perPage =
			options.perPage !== undefined ? String(options.perPage) : (cli.perPage ?? "25");
		if (since) qs.set("since", since);
		if (before) qs.set("before", before);
		if (perPage) qs.set("per_page", perPage);

		const querySuffix = qs.toString() ? `?${qs.toString()}` : "";
		const res = await cfApiRequest(
			`/accounts/${accountId}/alerting/v3/history${querySuffix}`,
			apiToken,
			fetchImpl,
			{ method: "GET" },
		);
		if (!res.success) {
			const error = formatApiErrors(res.errors);
			logError(`ERROR: Failed to query alert history: ${error}`);
			return { ok: false, action: "error", error };
		}

		const entries = res.result ?? [];
		if (jsonOutput) {
			log(JSON.stringify(entries, null, 2));
		} else if (entries.length === 0) {
			log("No alert history entries found for the requested range.");
		} else {
			log(`Recent alert history (${entries.length} entry/entries):`);
			for (const item of entries) {
				log(
					`  - ${item.sent ?? "unknown-time"} | ${item.name} (${item.alert_type ?? "n/a"}) -> ${item.mechanism_type ?? "dest"}:${item.mechanism ?? ""}`,
				);
			}
		}
		return { ok: true, action: "history", data: entries };
	}

	if (command === "available") {
		const res = await cfApiRequest(
			`/accounts/${accountId}/alerting/v3/available_alerts`,
			apiToken,
			fetchImpl,
			{ method: "GET" },
		);
		if (!res.success) {
			const error = formatApiErrors(res.errors);
			logError(`ERROR: Failed to fetch available alert types: ${error}`);
			return { ok: false, action: "error", error };
		}

		const allGroups = res.result ?? {};
		const filtered = {};
		for (const [groupName, alerts] of Object.entries(allGroups)) {
			const matching = showAll
				? alerts
				: alerts.filter(
						(a) =>
							a.type.includes("worker") ||
							a.type === "custom_analytics" ||
							groupName.toLowerCase().includes("worker") ||
							groupName.toLowerCase().includes("monitor") ||
							groupName.toLowerCase().includes("analytics"),
					);
			if (matching.length > 0) {
				filtered[groupName] = matching;
			}
		}

		if (jsonOutput) {
			log(JSON.stringify(filtered, null, 2));
		} else {
			const groupNames = Object.keys(filtered);
			if (groupNames.length === 0) {
				log(
					"No Worker/Monitor alert types found. Pass --all to inspect all account alert types.",
				);
			} else {
				for (const group of groupNames) {
					log(`\n${group}:`);
					for (const alert of filtered[group] ?? []) {
						log(`  - ${alert.type}: ${alert.display_name}`);
					}
				}
			}
		}
		return { ok: true, action: "available", data: filtered };
	}

	if (emails.length === 0 && webhookIds.length === 0 && pagerdutyIds.length === 0) {
		const error =
			"At least one notification destination is required (--email=, --webhook-id=, or --pagerduty-id=, or set ALERT_EMAIL).";
		logError(`ERROR: ${error}`);
		return { ok: false, action: "error", error };
	}

	for (const email of emails) {
		if (!isValidEmail(email)) {
			const error = `Invalid email address: '${email}'`;
			logError(`ERROR: ${error}`);
			return { ok: false, action: "error", error };
		}
	}

	const operator = options.operator ?? cli.operator ?? ">";
	if (!VALID_OPERATORS.has(operator)) {
		const error = `Invalid operator '${operator}'. Supported operators: >, >=, <, <=, ==, !=`;
		logError(`ERROR: ${error}`);
		return { ok: false, action: "error", error };
	}

	const threshold = options.threshold ?? cli.threshold ?? "0";
	if (!/^-?\d+(\.\d+)?$/.test(threshold)) {
		const error = `Invalid numeric threshold '${threshold}'.`;
		logError(`ERROR: ${error}`);
		return { ok: false, action: "error", error };
	}

	let parsedFilters = options.filters;
	if (!parsedFilters && cli.filtersJson) {
		try {
			const raw = JSON.parse(cli.filtersJson);
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
				throw new Error("filters must be a JSON object mapping keys to string arrays");
			}
			parsedFilters = raw;
		} catch (err) {
			const error = `Invalid --filters JSON: ${err instanceof Error ? err.message : String(err)}`;
			logError(`ERROR: ${error}`);
			return { ok: false, action: "error", error };
		}
	}

	const preset = options.preset ?? cli.preset ?? "sql-errors";
	const dataset = options.dataset ?? cli.dataset ?? "invocations";
	const windowDuration = options.window ?? cli.window ?? "15m";
	const executionInterval = options.interval ?? cli.interval ?? "5m";
	const repeatInterval = options.repeatInterval ?? cli.repeatInterval ?? "1h";

	const payload = buildPolicyPayload({
		accountId,
		workerName,
		preset,
		dataset,
		policyName: options.policyName ?? cli.policyName,
		description: options.description ?? cli.description,
		sql: options.sql ?? cli.sql,
		alertType: options.alertType ?? cli.alertType,
		filters: parsedFilters,
		window: windowDuration,
		interval: executionInterval,
		repeatInterval,
		threshold,
		operator,
		emails,
		webhookIds,
		pagerdutyIds,
	});

	log("\nConfiguring Cloudflare Notification Policy:");
	log(`  Account ID:    ${accountId}`);
	log(`  Worker Name:   ${workerName}`);
	log(`  Policy Name:   ${payload.name}`);
	log(`  Alert Type:    ${payload.alert_type}`);
	if (emails.length > 0) log(`  Email(s):      ${emails.join(", ")}`);
	if (webhookIds.length > 0) log(`  Webhook(s):    ${webhookIds.join(", ")}`);
	if (pagerdutyIds.length > 0) log(`  PagerDuty:     ${pagerdutyIds.join(", ")}`);
	log("");

	if (dryRun) {
		log("Equivalent Cloudflare Alerting v3 REST API Call:");
		log("------------------------------------------------");
		log(formatCurlCommand({ method: "POST", accountId, payload }));
		log("------------------------------------------------\n");
		log("Dry run complete. No request was sent to Cloudflare.");
		return { ok: true, action: "dry-run", policyName: payload.name, payload };
	}

	log("Checking existing notification policies...");
	const existingRes = await cfApiRequest(
		`/accounts/${accountId}/alerting/v3/policies`,
		apiToken,
		fetchImpl,
		{ method: "GET" },
	);

	if (!existingRes.success) {
		const error = formatApiErrors(existingRes.errors);
		logError(`ERROR: Failed to list existing policies: ${error}`);
		return { ok: false, action: "error", error };
	}

	const existingMatch = (existingRes.result ?? []).find(
		(p) => p.name === payload.name && p.alert_type === payload.alert_type,
	);

	if (existingMatch && !updateExisting) {
		log(
			`INFO: Policy '${existingMatch.name}' already exists (ID: ${existingMatch.id}). Skipping creation (pass --update to modify in place).`,
		);
		return {
			ok: true,
			action: "skipped",
			policyId: existingMatch.id,
			policyName: existingMatch.name,
			payload,
		};
	}

	if (existingMatch && updateExisting) {
		log(`Updating existing notification policy (${existingMatch.id})...`);
		const updateRes = await cfApiRequest(
			`/accounts/${accountId}/alerting/v3/policies/${existingMatch.id}`,
			apiToken,
			fetchImpl,
			{
				method: "PUT",
				body: JSON.stringify(payload),
			},
		);

		if (!updateRes.success) {
			const error = formatApiErrors(updateRes.errors);
			logError(`ERROR: Failed to update notification policy: ${error}`);
			return { ok: false, action: "error", error };
		}

		log("\nSUCCESS: Cloudflare Notification policy updated!");
		log(`  Policy ID: ${updateRes.result?.id ?? existingMatch.id}`);
		log(`  Name:      ${payload.name}`);
		return {
			ok: true,
			action: "updated",
			policyId: updateRes.result?.id ?? existingMatch.id,
			policyName: payload.name,
			payload,
		};
	}

	log("Creating notification policy via Cloudflare Alerting v3 REST API...");
	const createRes = await cfApiRequest(
		`/accounts/${accountId}/alerting/v3/policies`,
		apiToken,
		fetchImpl,
		{
			method: "POST",
			body: JSON.stringify(payload),
		},
	);

	if (!createRes.success || !createRes.result?.id) {
		const error = formatApiErrors(createRes.errors);
		logError(`ERROR: Failed to create notification policy: ${error}`);
		return { ok: false, action: "error", error };
	}

	log("\nSUCCESS: Cloudflare Notification policy created!");
	log(`  Policy ID: ${createRes.result.id}`);
	log(`  Name:      ${payload.name}`);
	return {
		ok: true,
		action: "created",
		policyId: createRes.result.id,
		policyName: payload.name,
		payload,
	};
}
