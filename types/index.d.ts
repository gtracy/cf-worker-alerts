export type NotificationCommand = "setup" | "list" | "history" | "available";
export type NotificationPreset = "sql-errors" | "observability";
export type SqlDatasetMode = "invocations" | "logs";
export type ThresholdOperator = ">" | ">=" | "<" | "<=" | "==" | "!=";

export interface AlertPolicyMechanisms {
	email?: Array<{ id: string }>;
	webhooks?: Array<{ id: string }>;
	pagerduty?: Array<{ id: string }>;
}

export interface AlertPolicyPayload {
	name: string;
	description: string;
	alert_type: string;
	enabled: boolean;
	alert_interval?: string;
	filters?: Record<string, string[]>;
	mechanisms: AlertPolicyMechanisms;
}

export interface ParsedCliArgs {
	command: NotificationCommand;
	help: boolean;
	dryRun: boolean;
	update: boolean;
	json: boolean;
	all: boolean;
	accountId?: string;
	apiToken?: string;
	workerName?: string;
	policyName?: string;
	description?: string;
	preset?: NotificationPreset;
	dataset?: SqlDatasetMode;
	sql?: string;
	alertType?: string;
	filtersJson?: string;
	window?: string;
	interval?: string;
	repeatInterval?: string;
	threshold?: string;
	operator?: string;
	emails: string[];
	webhookIds: string[];
	pagerdutyIds: string[];
	since?: string;
	before?: string;
	perPage?: string;
}

export interface SetupNotificationsOptions {
	command?: NotificationCommand;
	cwd?: string;
	env?: Record<string, string | undefined>;
	argv?: string[];
	fetchImpl?: typeof fetch;
	interactive?: boolean;
	accountId?: string;
	apiToken?: string;
	workerName?: string;
	policyName?: string;
	description?: string;
	preset?: NotificationPreset;
	dataset?: SqlDatasetMode;
	sql?: string;
	alertType?: string;
	filters?: Record<string, string[]>;
	window?: string;
	interval?: string;
	repeatInterval?: string;
	threshold?: string;
	operator?: ThresholdOperator;
	emails?: string[];
	webhookIds?: string[];
	pagerdutyIds?: string[];
	dryRun?: boolean;
	update?: boolean;
	json?: boolean;
	all?: boolean;
	since?: string;
	before?: string;
	perPage?: number;
	log?: (message: string) => void;
	logError?: (message: string) => void;
}

export interface SetupNotificationsResult {
	ok: boolean;
	action:
		| "created"
		| "updated"
		| "skipped"
		| "dry-run"
		| "listed"
		| "history"
		| "available"
		| "help"
		| "error";
	policyId?: string;
	policyName?: string;
	payload?: AlertPolicyPayload;
	data?: unknown;
	error?: string;
}

export function isPlaceholderValue(value: string | undefined): boolean;
export function isValidEmail(email: string): boolean;
export function maskSecret(value: string): string;
export function stripJsonc(input: string): string;
export function parseWranglerTomlName(content: string): string | undefined;
export function parseCloudflareConfigName(content: string): string | undefined;
export function detectWorkerName(options?: {
	cliArg?: string;
	cwd?: string;
	env?: Record<string, string | undefined>;
}): string;
export function parseEnvFileContent(content: string): Record<string, string>;
export function loadLocalEnvFiles(cwd?: string): Record<string, string>;
export function parseCliArgs(argv: string[]): ParsedCliArgs;
export function buildDefaultSqlQuery(params: {
	accountId: string;
	workerName: string;
	dataset: SqlDatasetMode;
}): string;
export function buildPolicyPayload(params: {
	accountId: string;
	workerName: string;
	preset: NotificationPreset;
	dataset: SqlDatasetMode;
	policyName?: string;
	description?: string;
	sql?: string;
	alertType?: string;
	filters?: Record<string, string[]>;
	window: string;
	interval: string;
	repeatInterval: string;
	threshold: string;
	operator: ThresholdOperator;
	emails: string[];
	webhookIds: string[];
	pagerdutyIds: string[];
}): AlertPolicyPayload;
export function formatCurlCommand(params: {
	method: "POST" | "PUT";
	accountId: string;
	policyId?: string;
	payload: AlertPolicyPayload;
}): string;
export function setupWorkerNotifications(
	options?: SetupNotificationsOptions,
): Promise<SetupNotificationsResult>;
