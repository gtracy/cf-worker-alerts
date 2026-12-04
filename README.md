# cf-worker-alerts

Zero-dependency CLI for configuring **Cloudflare Alerting v3** notification policies for any Cloudflare Workers project—and querying policies, alert history, and available alert types from the command line or CI/CD.

- **Zero dependencies** (uses only Node.js built-ins; runs directly via `npx github:gtracy/cf-worker-alerts` with no build step).
- **Auto-detects Worker name** from `wrangler.json`, `wrangler.jsonc`, `wrangler.toml`, `cloudflare.config.{ts,js}`, or `package.json`.
- **Idempotent**: checks existing policies before creating; pass `--update` to modify in place via `PUT`.
- **Rolling-window error alerts**: creates Cloudflare SQL Monitors (`custom_analytics`) over failed invocations (`events.workersInvocations`) or structured error logs (`logs.workersLogs`, e.g. Pino `logger.error`), plus a `workers_observability_alert` preset.

---

## Quick Start

Run directly in any Cloudflare Workers repo without installing anything:

```bash
# Preview the exact Cloudflare Alerting v3 payload and curl command (no API call)
npx github:gtracy/cf-worker-alerts --dry-run --account-id="<ACCOUNT_ID>" --email="you@yourdomain.com"

# Create a rolling-window SQL Monitor for failed Worker invocations (> 0 in 15m)
npx github:gtracy/cf-worker-alerts \
  --account-id="<ACCOUNT_ID>" \
  --token="<API_TOKEN>" \
  --email="you@yourdomain.com"

# Monitor structured error logs (e.g. Pino / console.error) in logs.workersLogs (> 5 in 15m)
npx github:gtracy/cf-worker-alerts \
  --dataset=logs \
  --threshold=5 \
  --window=15m \
  --interval=5m

# Subscribe to Workers Observability alerts (workers_observability_alert)
npx github:gtracy/cf-worker-alerts --preset=observability --email="you@yourdomain.com"
```

Or wire it into any repo's `package.json`:

```json
{
  "scripts": {
    "setup:notifications": "npm_config_allow_git=root npx --yes github:gtracy/cf-worker-alerts#v0.1.0"
  }
}
```

> **Note (npm 12+):** npm 12 disables git specifiers by default (`EALLOWGIT`); pass `--allow-git=root` (or set `npm_config_allow_git=root`, which is safely ignored on older npm versions).

### Prerequisites

1. **Cloudflare API Token** with **Account → Notifications: Write** (or **Account Settings: Edit**).
2. **Email destination** must be an eligible member of your Cloudflare account (or use `--webhook-id=<uuid>` / `--pagerduty-id=<uuid>`).

---

## Commands

| Command | Description |
| :--- | :--- |
| `setup` *(default)* | Idempotently create (or `--update`) a notification policy for the detected Worker |
| `list` | List existing notification policies matching this Worker (`--all` for full account) |
| `history` | Query triggered alert history (`GET /alerting/v3/history`) |
| `available` | Inspect alert types & filters supported on your Cloudflare account |

```bash
# Query policies and alert history as JSON
npx github:gtracy/cf-worker-alerts list --json
npx github:gtracy/cf-worker-alerts history --since="2026-11-01T00:00:00Z" --per-page=25 --json
npx github:gtracy/cf-worker-alerts available
```

---

## Configuration & Environment Variables

Values are resolved in this order: **CLI flags → environment variables → `.dev.vars` → `.env` → interactive prompt (TTY)**.

| Variable | Flag | Description |
| :--- | :--- | :--- |
| `CLOUDFLARE_ACCOUNT_ID` | `--account-id` | Cloudflare Account ID |
| `CLOUDFLARE_API_TOKEN` | `--token` | Cloudflare API Token (`Notifications:Write`) |
| `WORKER_NAME` / `CLOUDFLARE_WORKER_NAME` | `--worker` | Override auto-detected Worker script name |
| `ALERT_EMAIL` (falls back to `EMAIL_TO`) | `--email` | Comma-separated recipient email(s) |

Run `npx github:gtracy/cf-worker-alerts --help` for the full flag reference (including `--window`, `--interval`, `--threshold`, `--operator`, `--repeat-interval`, `--sql`, `--alert-type`, and `--filters`).

---

## GitHub Actions CI/CD Example

```yaml
- name: Ensure Worker Error Notifications Exist
  run: npx --yes github:gtracy/cf-worker-alerts --dataset=logs --threshold=5 --window=15m
  env:
    CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
    CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    ALERT_EMAIL: ${{ secrets.ALERT_EMAIL }}
```

---

## Development

```bash
npm test
```

## License

[MIT](LICENSE)
