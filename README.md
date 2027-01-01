<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/banner-light.svg">
  <img alt="gemcatch: Fire-and-forget CLI for Gemini background jobs. Submit prompts, close your laptop, collect results later." src=".github/assets/banner-light.svg" width="100%">
</picture>

<br><br>

<a href="#quick-start"><picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-1-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-1-light.svg">
  <img alt="Quick Start" src=".github/assets/btn-1-light.svg" height="34">
</picture></a>&nbsp;&nbsp;<a href="https://www.npmjs.com/package/gemcatch"><picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-2-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-2-light.svg">
  <img alt="npm Package" src=".github/assets/btn-2-light.svg" height="34">
</picture></a>&nbsp;&nbsp;<a href="https://github.com/Booyaka101/gemcatch/releases/tag/v0.13.0"><picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-3-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-3-light.svg">
  <img alt="Release v0.13.0" src=".github/assets/btn-3-light.svg" height="34">
</picture></a>

<br><br>

[![CI](https://img.shields.io/github/actions/workflow/status/Booyaka101/gemcatch/ci.yml?branch=main&style=flat-square&label=CI&labelColor=181816&color=1f6f4a)](https://github.com/Booyaka101/gemcatch/actions/workflows/ci.yml)
[![Guards](https://img.shields.io/github/actions/workflow/status/Booyaka101/gemcatch/guards.yml?branch=main&style=flat-square&label=guards&labelColor=181816&color=5c5a54)](https://github.com/Booyaka101/gemcatch/actions/workflows/guards.yml)
[![npm](https://img.shields.io/npm/v/gemcatch?style=flat-square&label=npm&labelColor=181816&color=c24d2c)](https://www.npmjs.com/package/gemcatch)
[![Node](https://img.shields.io/badge/node-%3E%3D22-5c5a54?style=flat-square&labelColor=181816)](package.json)
[![License](https://img.shields.io/badge/license-MIT-5c5a54?style=flat-square&labelColor=181816)](LICENSE)

<br>

[Quick Start](#quick-start)&nbsp;&middot;&nbsp;[Pipeline](#pipeline)&nbsp;&middot;&nbsp;[Workflows](#workflows)&nbsp;&middot;&nbsp;[Telemetry](#telemetry)&nbsp;&middot;&nbsp;[Reference](#reference)&nbsp;&middot;&nbsp;[Development](#development)

</div>

<br>

Fire-and-forget research tasks for the Gemini API. Submit a long-running prompt, get a task ID back in under a second, close your laptop, collect the answer later.

On [July 7, 2026](https://blog.google/innovation-and-ai/technology/developers-tools/expanding-managed-agents-gemini-api/) Google added background execution to the Gemini Interactions API:

> Holding an HTTP connection open for long-running tasks is fragile. Pass `background: true` to run interactions asynchronously on the server.

That solves the server half. The client half is still on you: you get back an interaction ID and now you own it, polling it, remembering which prompt it belonged to, not losing it when your shell dies, noticing that the free tier throws it away after 24 hours. `gemcatch` is that half. It passes `background: true`, stores the interaction ID in local SQLite next to the prompt that created it, gives you a handful of commands to get results back, and runs a [daemon](#dont-lose-results-gemcatch-daemon) that collects them before the free tier drops them.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/demo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/demo-light.svg">
  <img alt="gemcatch terminal replay" src=".github/assets/demo-light.svg" width="100%">
</picture>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg">
  <img alt="" src=".github/assets/divider-light.svg" width="100%">
</picture>

## Quick Start

Needs Node.js 22+ and a Gemini API key. **Getting a key needs no billing account and no card.** `gemini-helium` (the default model, GA since December 2026) runs free within the [free tier's](https://ai.google.dev/gemini-api/docs/pricing) daily quota; past that, paid rates apply ($1.50 input / $7.50 output / $0.075 cached per 1M tokens, with five thinking levels from `minimal` to `xhigh`).

1. Get a key at **<https://aistudio.google.com/apikey>**
2. Put it in your environment:

```powershell
# PowerShell
$env:GEMINI_API_KEY = "your-key-here"
```

```bash
# bash / zsh
export GEMINI_API_KEY=your-key-here
```

To make it permanent, add that line to your shell profile (`$PROFILE` on PowerShell, `~/.bashrc` or `~/.zshrc` on Unix). `GOOGLE_API_KEY` works too.

Run with `npx`:

```bash
npx gemcatch research "your question"
```

Or install it once and use the short name:

```bash
npm install -g gemcatch
gemcatch research "your question"
```

From a clone: `npm install && node index.js research "your question"`.

### Three examples

```bash
# 1. Submit - returns immediately with a task ID
$ gemcatch research "summarize this week in AI"
Task 8f3a1c04 submitted. Run: gemcatch get 8f3a1c04 when ready.

# 2. Check on it - or `gemcatch list` to see everything
$ gemcatch status 8f3a1c04
Task 8f3a1c04: in_progress

# 3. Collect the answer (blocks and polls until done)
$ gemcatch watch 8f3a1c04
[10:52:31] 8f3a1c04: in_progress
[10:54:02] 8f3a1c04: completed
This week in AI: ...
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg">
  <img alt="" src=".github/assets/divider-light.svg" width="100%">
</picture>

## Pipeline

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/pipeline-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/pipeline-light.svg">
  <img alt="gemcatch architecture pipeline" src=".github/assets/pipeline-light.svg" width="100%">
</picture>

Tasks live in SQLite at `~/.gemcatch/tasks.db` (override with `GEMCATCH_HOME`):

```sql
CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT,
                    status TEXT DEFAULT 'pending', result TEXT, created_at INTEGER);
-- plus model, system_instruction, tag, error, usage, updated_at, agent, citations,
--      collaborative_planning, previous_interaction_id, kind, parent_id,
--      tools_json, attachments_json, visualization, images_json, thinking_level,
--      max_output_tokens, continuation_token, last_event_id, environment_id,
--      agent_model, content_key, estimated_cost_usd, service_tier,
--      observed_service_tier
-- spend_leases: content_key (UNIQUE), owner, task_id, acquired_at, heartbeat_at, expires_at
```

`research` calls `interactions.create({model, input, background: true})` via [`@google/genai`](https://www.npmjs.com/package/@google/genai) and keeps the returned `id`. The polling commands call `interactions.get(id)` and write the status back. Once a task completes, the text is cached in the `result` column; `gemcatch get` then answers from disk without touching the network. An older `tasks.db` upgrades in place; migrations are additive and never drop a row.

> [!IMPORTANT]
> **Free-tier results expire after 24 hours.** The [docs](https://ai.google.dev/gemini-api/docs/interactions-overview) note the system retains interactions for 1 day on the free tier (55 days paid). Once `gemcatch` has seen a task complete, the text is cached locally and survives that expiry, but a task nobody polls inside that window is gone server-side. That is what `gemcatch daemon` is for.

### Task memoization, spend leases, and empirical cost quantiles

Duplicate research submissions never double-spend by default:

- **Content-addressed memoization**: `research` and `batch` compute a deterministic SHA-256 `content_key` over the normalized prompt, resolved model/agent, system instruction, generation options, service tier, canonicalized tools, attachment content hashes, and local `--seed` directory hashes. If an identical completed task exists in SQLite, `gemcatch` serves it at zero spend. Pass `--no-cache` to bypass completed cache hits.
- **Atomic `UNIQUE` in-flight spend leases**: Before calling the API, `gemcatch` atomically acquires a row in `spend_leases` (`content_key TEXT NOT NULL UNIQUE`) inside an `IMMEDIATE` SQLite transaction. Concurrent duplicate jobs targeting the same content key see the active lease instead of double-spending (`research -w` attaches to the in-flight task, while non-watching calls return the lease status and task ID). Leases carry a TTL (`GEMCATCH_LEASE_TTL_MS`, default 30 minutes), refresh on poll heartbeats, and release automatically on completion, cancellation, or submission failure. Pass `--force` to bypass both cache and active leases.
- **Empirical cost quantiles**: Completed runs persist `estimated_cost_usd` (or derive it from stored token usage), and `gemcatch stats` plus pre-flight `--dry-run` and agent spend confirmations report historical `p50`, `p75`, `p90`, and `p95` cost quantiles per model/agent.

<a id="dont-lose-results-gemcatch-daemon"></a>
### Don't lose results: `gemcatch daemon`

Caching a result permanently is easy; *noticing* it is the hard part. If nothing polls a finished task within 24 hours, the answer is dropped server-side and no amount of local bookkeeping brings it back. `gemcatch daemon` is the something that looks:

```console
$ gemcatch daemon
gemcatch daemon: polling every 300s. Store: ~/.gemcatch/tasks.db. Ctrl-C to stop.
[10:54:02] 8f3a1c04: completed
[11:31:20] c7b91e55: completed
```

It refreshes everything in flight on an interval, writes each result to SQLite the moment it lands, and stays quiet otherwise; only transitions and errors get a line. It's an ordinary foreground process: no forking, no pidfile. Leave it in a terminal, or hand it to whatever supervises long-running jobs on your machine (a systemd user unit, a launchd agent, Task Scheduler at log-on, `nohup`, `pm2`).

For near-instant capture without burning polling RPM, bind the built-in push webhook receiver with `--listen 127.0.0.1:8788` (see [Native Gemini Webhooks](#native-gemini-webhooks)): verified `interaction.completed`, `interaction.failed`, `interaction.cancelled`, and `interaction.requires_action` POSTs trigger an immediate targeted refresh while the periodic polling loop stays active as a fallback safety net.

**Nothing is lost if it dies.** Every poll is committed to SQLite synchronously, so killing the daemon (Ctrl-C, `kill -9`, a reboot) stops the polling and nothing else. Results it already collected are on disk, and restarting picks up where it left off.

`--exit-when-idle` stops once nothing is in flight, which makes it the "collect this batch, then quit" one-liner:

```bash
$ for q in "topic A" "topic B" "topic C"; do gemcatch research "$q" -t batch1; done
$ gemcatch daemon --exit-when-idle -i 30
$ gemcatch list --tag batch1 --status completed
```

If a task's interaction has vanished server-side (the free tier dropped it after 24h, or it was deleted), polling it returns a 404. Rather than chase a task that can never resolve, `gemcatch` retires it locally to `incomplete`, so it leaves the in-flight set and `--exit-when-idle` still converges. `watch` and `batch -w` also give up after a bounded run of consecutive poll failures (`GEMCATCH_WATCH_MAX_FAILS`, default 10) instead of looping forever.

### Rate limits and retries

The free tier allows roughly 15 requests a minute, which a wide `gemcatch sync` or a busy daemon would otherwise blow straight through. Every outbound call is paced to `GEMCATCH_RPM` (default 15). Set it higher on a paid key, or `0` to disable pacing entirely.

Pacing is **per process**: each `gemcatch` invocation keeps its own counter, so two running at once (a `daemon` in one terminal and a one-off `sync` in another) can together exceed the ceiling. If you need the limit to hold, run a single daemon and let it do the polling.

Transient failures are retried with exponential backoff and full jitter, honouring `Retry-After` when the server sends it. A rate limit, a timeout or a 5xx gets `GEMCATCH_MAX_RETRIES` more attempts (default 4); a 4xx does not, because a bad key or a bad model id fails identically forever and retrying it only burns your quota.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg">
  <img alt="" src=".github/assets/divider-light.svg" width="100%">
</picture>

## Workflows

```mermaid
flowchart LR
  A["research / batch"] --> B["tasks.db + spend_leases"]
  B --> C["daemon / watch (SSE)"]
  C --> D["get / export / digest"]
  C --> E["followup / continue / artifacts"]
  D --> F["verify DAG"]
```

| Workflow | Entry command | Notes |
| --- | --- | --- |
| One-shot background task | `gemcatch research "<prompt>"` | Default model `gemini-helium`; supports `--tier flex\|priority\|standard` |
| Scatter/gather batch | `gemcatch batch questions.txt` | Shares one `batch-xxxxxx` tag; collect with `export` or `digest` |
| Deep Research + plan gate | `gemcatch research "..." --agent deep-research --plan` | Review, `refine`, and `approve` before paying for the full run |
| Sandboxed coding agent | `gemcatch research "..." -a antigravity --seed ./app` | Runs in remote sandbox; download outputs via `gemcatch artifacts` |
| Long Decode multi-hop | `gemcatch research "..." --max-output-tokens 262144` | Resumes paused hops via `gemcatch continue <id>` |
| Push webhook collection | `gemcatch daemon --listen 127.0.0.1:8788` | Verifies HMAC-SHA256 and JWKS RS256 pushes with zero extra deps |
| Claim & citation check | `gemcatch verify <id> --against <other>` | 4-stage DAG returning `pass`, `fail`, or `inconclusive` |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg">
  <img alt="" src=".github/assets/divider-light.svg" width="100%">
</picture>

## Telemetry

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/metrics-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/metrics-light.svg">
  <img alt="gemcatch measured telemetry" src=".github/assets/metrics-light.svg" width="100%">
</picture>

- **22 CLI subcommands** across 8 published JS modules (`index.js`, `db.js`, `gemini.js`, `sources.js`, `status.js`, `tar.js`, `verify.js`, `webhooks.js`).
- **3 runtime dependencies**: `@google/genai`, `better-sqlite3`, and `commander`.
- **Cross-platform CI matrix**: Node 22 and Node 24 on `ubuntu-latest`, `windows-latest`, and `macos-latest`, plus package-contents verification.
- **Automated supply-chain guards**: `guards.yml` runs `runner-drift`, `pnpm11-ci-guard`, and `npm-script-lens` checks weekly and on every push.
- **npm Trusted Publishing (OIDC)**: `release.yml` publishes tagged releases directly to npm with automatic provenance and no stored `NPM_TOKEN`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg">
  <img alt="" src=".github/assets/divider-light.svg" width="100%">
</picture>

## Reference

<details><summary><strong>Commands (22 subcommands)</strong></summary>

| Command | What it does |
| --- | --- |
| `gemcatch research "<prompt>"` | Submits with `background: true`, stores the interaction ID, exits immediately. |
| `gemcatch batch <file>` | Submits many prompts from a file at once, tagged as one collectable batch. |
| `gemcatch status <id>` | Polls the API and prints the current state. |
| `gemcatch get <id>` | Prints the full response if complete, otherwise the current status. On a [plan](#see-the-plan-before-you-pay-for-the-run), the plan plus the approve/refine commands. |
| `gemcatch refine <id> "<instruction>"` | Sends an instruction back to a plan and returns a revised plan. |
| `gemcatch approve <id>` | Approves a plan and submits the research run it describes. |
| `gemcatch followup <id> "<instruction>"` | Sends a follow-up question on a completed task or report (plain model for Deep Research; keeps `agent` and `environment` on Antigravity). |
| `gemcatch continue <id>` | Resumes a paused `requires_continuation` Long Decode task using its `continuation_token`. |
| `gemcatch artifacts <id>` | Downloads generated files or `.tar` snapshots from an Antigravity sandbox environment. |
| `gemcatch seed <target> <source>` | Uploads a local file or directory into an existing Antigravity sandbox (`task-id`, `env-id`, or `environments/<id>`). |
| `gemcatch list` | All tasks, newest first: id, age, status, prompt. Plan and follow-up chains are indented under their root. |
| `gemcatch export` | Concatenates finished results, each under its prompt, to stdout or a file (Markdown or JSON). |
| `gemcatch digest` | Feeds a tag's completed results through one Gemini call into a single summary. |
| `gemcatch verify <id>` | Verifies claims and citations through a cross-model and URL-probe DAG (`pass`, `fail`, or `inconclusive`). |
| `gemcatch watch <id>` | Streams live thoughts over SSE (or polls with `--no-stream`/`-i`) until done, then prints the result. |
| `gemcatch sync` | Refreshes every in-flight task in one pass. |
| `gemcatch daemon` | Polls in-flight tasks on a loop and optionally listens for verified Gemini push webhooks (`--listen`). |
| `gemcatch webhooks <cmd>` | Manages static Gemini API project webhooks (`create`, `list`, `get`, `update`, `delete`, `rotate-secret`). |
| `gemcatch cancel <id>` | Asks the API to stop an in-flight task. |
| `gemcatch rm <ids...>` | Forgets tasks locally. `--remote` deletes them server-side too. |
| `gemcatch prune` | Drops finished tasks older than `--days` (default 30). |
| `gemcatch stats` | Where the store lives, task counts, Deep Research spend bands, token spend, and empirical cost quantiles. |

IDs are the first 8 characters of a UUID. Any unique prefix works, so `gemcatch get 8f3a` is fine.

Statuses come straight from the API: `queued`, `in_progress`, `requires_action`, `requires_continuation`, `completed`, `failed`, `cancelled`, `incomplete`, `budget_exceeded`. Plus `pending`, which is local: the row exists but the submit call hasn't returned yet.

</details>

<details><summary><strong>CLI flags reference</strong></summary>

| Flag | On | Does |
| --- | --- | --- |
| `--json` | most commands | Machine-readable output. |
| `-m, --model <id>` | `research`, `batch`, `followup`, `continue` | Override the model. |
| `--thinking-level <level>` | `research`, `batch`, `followup`, `continue` | Reasoning depth: `minimal`, `low`, `medium`, `high`, `xhigh` (`gemini-helium` supports all five; `xhigh` also on `gemini-4-hydrogen` and `gemini-4-neon`; `minimal` also on Gemini 3.x except `gemini-3.8-flash`). |
| `--max-output-tokens <n>` | `research`, `batch`, `followup`, `continue` | Maximum output tokens (`1` to `1048576`). Values over `65536` enable multi-hop Long Decode. |
| `--tier <tier>` | `research`, `batch`, `followup`, `continue` | Inference service tier for model runs: `standard` (1.0x), `flex` (0.5x paid rates, variable latency), or `priority` (1.8x paid rates). Default: `GEMCATCH_SERVICE_TIER` or `standard`. |
| `-a, --agent <id>` | `research`, `batch` | Submit to a [research or coding agent](#research-agents) instead of a model. Mutually exclusive with `--model`. |
| `--agent-model <id>` | `research`, `batch`, `followup` | Override model on `--agent antigravity` (`gemini-4-hydrogen`, `gemini-helium`, `gemini-4-carbon`, `gemini-4-neon`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite`). |
| `--env <remote\|id>` | `research`, `batch`, `followup` | Sandbox environment for Antigravity runs (`remote`, an existing `environment_id`, or `none`). |
| `--seed <path\|url>` | `research`, `batch`, `followup` | Seed an Antigravity sandbox workspace from a local path or `https://` Git repository URL. |
| `--seed-path <dir>` | `research`, `batch`, `followup` | Target directory inside the sandbox for `--seed` (default `/workspace`). |
| `--seed-exclude <glob>` | `research`, `batch`, `followup` | Additional directory or file glob to exclude when seeding a local path (repeatable). |
| `--seed-gitignore` | `research`, `batch`, `followup` | Respect nested `.gitignore` rules when seeding a local directory. |
| `--seed-overwrite` / `--no-seed-overwrite` | `research`, `batch`, `followup` | Overwrite existing sandbox files when seeding (default), or fail with `409 Conflict` if target files already exist. |
| `--plan` | `research`, `batch` | Ask Deep Research for a [research plan](#see-the-plan-before-you-pay-for-the-run) first, to refine and approve. |
| `--attach <path\|url>` | `research`, `batch` | Attach a PDF, Office doc, OpenDocument, CSV, image, audio, video, or YouTube URL ([your own data](#research-over-your-own-data)). Repeatable. |
| `--pages <start-end>` | `research`, `batch` | Page or slide range for PDF, Word, and presentation attachments (e.g. `1-10`). |
| `--sheet <index>` | `research`, `batch` | 1-indexed worksheet for `.xlsx`, `.xls`, and `.ods` attachments. |
| `--cells <range>` | `research`, `batch` | A1 cell range for spreadsheet attachments (e.g. `A1:Z99`). |
| `--clip <range>` | `research`, `batch` | Time range for video or audio attachments (e.g. `0s-60s`, `7:00-7:45`, `10.5s-`, `-30s`). |
| `--fps <n>` | `research`, `batch` | Video frame sampling rate in `(0, 24]`. |
| `--layers <csv>` | `research`, `batch` | Comma-separated video content layers (`frames`, `audio`, `transcript`). |
| `--mcp <url>` | `research`, `batch` | Let the agent call a remote MCP server. Repeatable; `--mcp-header`, `--mcp-allow` and `--mcp-name` apply to the one before them. Needs `--agent`. |
| `--file-search <store>` | `research`, `batch` | Let the agent search a File Search store. Repeatable. Needs `--agent`. |
| `--no-web` | `research`, `batch` | Drop Google Search and URL Context, so the agent reads only what you gave it. Needs `--agent`. |
| `--visualize` | `research`, `batch` | Let the agent draw charts; they're saved as image files. Needs `--agent`. |
| `--webhook <url>` | `research`, `batch` | Send per-request dynamic `webhook_config.uris` notifications (repeatable; `https://` or localhost). |
| `--webhook-meta <k=v>` | `research`, `batch` | Attach `webhook_config.user_metadata` key-value pairs to `--webhook` deliveries (repeatable). |
| `--yes` | `research`, `batch`, `refine`, `approve`, `continue`, `watch` | Confirm the agent cost without asking. Required for `--agent` when stdin is not a TTY. |
| `-s, --system <text>` | `research`, `batch` | Set a system instruction. |
| `-f, --file <path>` | `research` | Read the prompt from a file. |
| `-t, --tag <tag>` | `research`, `batch`, `list` | Label tasks and filter them. |
| `-w, --watch` | `research`, `batch`, `followup`, `continue` | Submit and wait (`research -w` streams thoughts over SSE to stderr; `continue -w` auto-continues further hops). |
| `--stream` / `--no-stream` | `research`, `watch`, `followup`, `continue` | Stream SSE events with `last_event_id` resume (default for interactive `-w`/`watch`), or force polling with `--no-stream`. |
| `--continue` | `watch` | Auto-continue paused `requires_continuation` hops until finished. |
| `--path <dir>` | `artifacts`, `seed` | Remote file or directory subpath inside the sandbox to download or seed. |
| `--recursive` | `artifacts` | Recursively download sandbox directories as a `.tar` snapshot. |
| `--out <dir>` | `artifacts` | Destination directory, file path, or `.tar` output filename. |
| `--exclude <glob>` | `seed` | Extra directory or file glob to exclude when seeding (repeatable). |
| `--gitignore` | `seed` | Respect nested `.gitignore` rules when packing a directory for `seed`. |
| `--overwrite` / `--no-overwrite` | `seed` | Overwrite existing sandbox files (default), or fail with `409 Conflict` on collision. |
| `--separator <str>` | `batch` | Split the file on this delimiter line for multi-line prompts. |
| `-i, --interval <s>` | `watch`, `daemon` | Poll rate in seconds; must be > 0. Default 10s for `watch`, 300s for `daemon`. |
| `--exit-when-idle` | `daemon` | Stop once nothing is left in flight. |
| `--listen <host:port>` | `daemon` | Bind a local HTTP webhook receiver (defaults host to `127.0.0.1`, e.g. `127.0.0.1:8788`). |
| `--webhook-path <path>` | `daemon` | HTTP path for incoming webhook POSTs (default `/gemini-webhook`). |
| `--webhook-secret <sec>` | `daemon` | Standard Webhooks signing secret (`whsec_...`) for static HMAC-SHA256 verification. |
| `--webhook-audience <aud>` | `daemon` | Expected JWT `aud` claim for dynamic RS256 webhook verification. |
| `--status <s>` | `list`, `export` | Only tasks in this status. |
| `-n, --limit <n>` | `list` | Cap the rows (non-negative; `0` shows none). |
| `--format <md\|json>` | `export` | Output format. Default `md`. |
| `-o, --out <file>` | `export` | Write to a file instead of stdout. |
| `--include-plans` | `export` | Also emit a chain's plan turns, not just its report. |
| `--dry-run` | `research`, `batch`, `refine`, `approve`, `followup`, `continue`, `seed`, `verify`, `prune` | Show what would go, including projected spend, empirical cost quantiles, or the verification DAG plan. Submits, fetches, uploads, and deletes nothing. |
| `--no-cache` | `research`, `batch` | Bypass completed SQLite memoization cache (still respects active in-flight spend leases). |
| `--force` | `research`, `batch` | Bypass both completed memoization cache and active in-flight spend leases; always submit fresh requests. |
| `--against <id>` | `verify` | Compare claims and citations against another completed task ID (repeatable, zero extra API spend). |
| `--models <csv>` | `verify` | Comma-separated Gemini models to cross-check extracted claims. |
| `--no-fetch` | `verify` | Skip probing citation URLs (labels all citation URL probes `inconclusive`). |
| `--timeout <ms>` | `verify` | Per-URL probe timeout in milliseconds (default `10000`). |
| `--max-claims <n>` | `verify` | Maximum claims to extract and verify (default `25`). |
| `--strict` | `verify` | Exit with code `2` when the overall verification verdict is `inconclusive`. |
| `--raw` | `get` | Dump the raw interaction JSON. |

</details>

<details><summary><strong>Recipes</strong></summary>

```bash
# Fire off a whole file of prompts in one command, then collect later.
# Every task shares one auto-generated tag (batch-xxxxxx), printed on submit.
$ gemcatch batch questions.txt        # one prompt per line; "# " and blanks skipped
$ gemcatch daemon --exit-when-idle    # keep polling until they're all in
$ gemcatch list --tag batch-1a2b3c --status completed

# Collect a whole batch into one document (the "gather" for batch's "scatter").
$ gemcatch export --tag batch-1a2b3c -o results.md   # Markdown, one section per prompt
$ gemcatch export --tag batch-1a2b3c --format json | jq -r '.[].result'
$ gemcatch digest --tag batch-1a2b3c                 # or synthesize them into one summary

# Multi-line prompts: split the file on a delimiter line instead of per-line
$ gemcatch batch briefs.md --separator ---
$ gemcatch batch - < questions.txt    # or pipe the list in on stdin

# The same thing by hand, if you prefer a loop
$ for q in "topic A" "topic B" "topic C"; do gemcatch research "$q" -t batch1; done
$ gemcatch sync                       # one pass now...
$ gemcatch daemon --exit-when-idle    # ...or keep polling until they're all in
$ gemcatch list --tag batch1 --status completed

# Long prompt from a file, result to a file.
# Progress goes to stderr, so the redirect captures only the answer.
$ gemcatch research -f brief.md -w > answer.md

# Pipe a prompt in
$ cat notes.txt | gemcatch research - -s "extract every open question"

# Script against it
$ id=$(gemcatch research "..." --json | jq -r .id)
$ gemcatch watch "$id" --json | jq -r .result
```

</details>

<a id="research-agents"></a>
<details><summary><strong>Research agents, collaborative planning, and spend guards</strong></summary>

The [Gemini Deep Research agents](https://ai.google.dev/gemini-api/docs/deep-research) are reachable only through the Interactions API, and the docs are explicit: *"You must use background execution (set `background=true`) to run the agent asynchronously and poll for results or stream updates."* That is precisely the half of the job `gemcatch` already does: it always sets `background: true`, owns the polling, and its daemon collects results before the free tier drops interactions after **1 day** (paid tier: 55 days). A Deep Research run takes minutes and you were never going to sit there holding the connection; submit it, and let the daemon catch it.

```console
$ gemcatch research "map the EU AI Act high-risk obligations against the UK approach" --agent deep-research
Agent deep-research-preview-04-2026 - estimated $1.00-$3.00 for this task (preview rates, subject to change).
Submit? [y/N] y
Task 8f3a1c04 submitted. Run: gemcatch get 8f3a1c04 when ready.
```

`--agent` takes an alias or a raw agent id:

| You type | Sent to the API |
| --- | --- |
| `deep-research` | `deep-research-preview-04-2026` |
| `deep-research-max` | `deep-research-max-preview-04-2026` |
| `antigravity` | `antigravity-preview-09-2026` |
| anything else | passed through unchanged (future agent ids work without a gemcatch release; a bad id fails fast with the API's own 4xx) |

An agent is sent **instead of** a model (the agent picks its own models), so `--model` and `--agent` together is an error, and nothing is submitted.

> [!WARNING]
> **These agents cost real money, per task.** The docs put Deep Research at **$1.00-$3.00 per task** and Deep Research Max at **$3.00-$7.00 per task**, with their own hedge attached: *"These figures are estimates based on preview rates and are subject to change."* Because `gemcatch batch` fires a whole file at once, a 20-line file against `deep-research-max` is a **$60-$140 command**, so every agent submission shows its band and asks first. In a script (stdin not a TTY) you must pass `--yes`; `--dry-run` prints the full projected spend and submits nothing:

```console
$ gemcatch batch questions.txt --agent deep-research-max --dry-run
20 prompts x deep-research-max-preview-04-2026 - estimated $60.00-$140.00 total. Nothing submitted (--dry-run).
```

The report lands like any other result (final answer only, none of the agent's interim plan) and its **citations** come with it. The docs tell you to review them to verify the sources, so `gemcatch get` prints them under the report as a `Sources:` list, `--json` carries them as an array, and they live in the store alongside the result.

An agent run can also come back `incomplete`, which is what a `max_total_tokens` budget cap produces when the run "safely pauses". `gemcatch` treats it as terminal, exactly like the API does: the daemon retires it and moves on.

<a id="see-the-plan-before-you-pay-for-the-run"></a>
#### See the plan before you pay for the run

A cost band tells you what a run will cost. It tells you nothing about whether the agent understood the question. Add `--plan` and it doesn't start researching: with `agent_config.collaborative_planning: true`, *"the agent returns a research plan instead of a full report"*. You read it, push back on it, and approve it when it's right.

```console
$ gemcatch research "map the EU AI Act high-risk obligations against the UK approach" --agent deep-research --plan -t euuk
Agent deep-research-preview-04-2026 (planning turn) - estimated $1.00-$3.00 for this task (preview rates, subject to change; the docs price per task and do not price a planning turn separately).
Submit? [y/N] y
Plan task d014e21b submitted. Run: gemcatch get d014e21b when ready.

$ gemcatch get d014e21b
Research plan

1. Scope the EU AI Act high-risk regime: Annex III use cases, Article 6 classification,
   and the Chapter III obligations (risk management, data governance, logging, human
   oversight, conformity assessment) with their August 2026 / August 2027 dates.
2. Scope the UK approach: the five cross-sector principles, the regulator-led model
   (ICO, FCA, MHRA, Ofcom), and what is guidance rather than statute.
3. Build an obligation-by-obligation comparison table: EU requirement, nearest UK
   equivalent, whether it is binding, and who enforces it.
4. Flag the gaps in both directions and the compliance implications for a firm
   operating in both.
Approve with: gemcatch approve d014e21b   ·   Refine with: gemcatch refine d014e21b "..."

$ gemcatch refine d014e21b "cut the history, and add enforcement penalties on both sides"
Plan task 2140e699 submitted (refines d014e21b). Run: gemcatch get 2140e699 when ready.

$ gemcatch approve 2140e699
Agent deep-research-preview-04-2026 - estimated $1.00-$3.00 for this task (preview rates, subject to change).
Submit? [y/N] y
Task 96e8209b submitted (approves plan 2140e699).
```

Every turn is an ordinary background task: stored, polled, and collected by the daemon before the 1-day expiry, same as everything else. `refine` chains as many times as you like; each revision inherits the agent and tag of the plan it came from.

**A planning turn is a task, and it is billed as one.** The docs publish one band per task and price no planning turn separately, so `gemcatch` quotes the same band for it and says exactly that on the line. What `--plan` buys you is a look at the plan before you commit to the research run, not a discount. Budget for the plan, each refinement, and the run.

Since a chain bills per turn, `gemcatch stats` keeps a running total across all of them:

```console
$ gemcatch stats
Store: ~/.gemcatch/tasks.db
Tasks: 3
  completed         3
Agent runs:
  deep-research-preview-04-2026      3
Plan chains: 2 plan, 1 report
Estimated spend: $3.00-$9.00 across 3 billed task(s) (preview rates, subject to change).
```

That's the chain above: one plan, one refinement, one run, three tasks at the same band. It's the published bands applied to what you actually submitted, not a reading of your bill, and it errs toward telling you rather than flattering you:

- Only runs that **reached the server** are priced. A submit that failed before it left the machine (bad key, rejected agent id) is still counted under "Agent runs" as an attempt, but it costs nothing and isn't billed.
- An agent with **no published band** totals to `unknown`, never to `$0.00`. Quoting zero for a run that costs real money is the one thing a spend guard must not do.

For model runs and Antigravity runs that return token `usage` metadata, `gemcatch stats` (and `stats --json`) also reports `Token usage` totals and `Token spend` at tier-adjusted paid-tier per-token rates (`standard` 1.0x, `flex` 0.5x with no free tier, `priority` 1.8x, including cached-token discounts and thinking tokens, and mapping legacy `gemini-4-argon` rows to `gemini-4-carbon`). When Google downgrades a `priority` request to `standard` (reported via the `x-gemini-service-tier` response header), `gemcatch` records `observed_service_tier` in SQLite, bills the run at 1.0x in `token_spend` and `cost_quantiles`, and notes the downgrade in `stats`. Deep Research runs are excluded from `token_spend` because they are billed per task, and rows with unknown models or total-only counts without an input/output breakdown are tallied as `unpriced`.

`list` shows the chain as one thing, and `export` follows it to the report:

```console
$ gemcatch list
ID        AGE   STATUS           KIND    AGENT              PROMPT
d014e21b  22s   completed        plan    deep-research      map the EU AI Act high-risk obligations against the UK ap...
2140e699  12s   completed        plan    deep-research      └─ cut the history, and add enforcement penalties on both sides
96e8209b  7s    completed        report  deep-research        └─ map the EU AI Act high-risk obligations against the UK ap...

$ gemcatch export --tag euuk -o report.md
Wrote 1 result(s) to report.md.
```

The plans are working notes on the way to the report, so `export` leaves them out; pass `--include-plans` if you want the whole chain in the document. The report is filed under the question that started the chain rather than the one-line approval actually sent to the API, so an exported document reads as research.

A few things that will bite otherwise:

- `--plan` needs `--agent`. Collaborative planning is an agent feature, so `--plan --model ...` (or `--plan` on its own) is an error, not a no-op.
- `approve` only works on a plan that has completed. Anything else fails before a request goes out.
- On the free tier the plan's interaction is dropped after a day. Once that happens the chain cannot be continued. `approve` says so and names the window instead of sending a `previous_interaction_id` the server will reject. Run the daemon, or approve the same day.
- Approving twice submits twice. There is no dedupe, and both runs show up under the plan in `list`.
- `--plan` and `--watch` work together: `gemcatch research "..." --agent deep-research --plan -w` waits for the plan and then prints it.

The agent recipe, end to end:

```bash
$ gemcatch batch questions.txt --agent deep-research --plan --yes   # a plan per prompt, N x band quoted
$ gemcatch daemon --exit-when-idle                                  # catch the plans
$ gemcatch list --tag batch-1a2b3c                                  # read them, approve the good ones
$ gemcatch approve 8f3a1c04 --yes
$ gemcatch daemon --exit-when-idle                                  # catch the reports before the 1-day expiry
$ gemcatch export --tag batch-1a2b3c -o reports.md                  # every report, with its sources
```

Drop `--plan` and the first two lines become the 0.4.0 one-shot flow, which still works exactly as it did.

</details>

<details><summary><strong>Follow-ups, Antigravity sandbox, seeding, artifacts, and Long Decode</strong></summary>

#### Follow up on a completed report or task: `gemcatch followup`

Once a Deep Research report (or any model task) finishes, you can ask follow-up questions against its `interaction_id` without repeating the prompt or re-running the research agent. Follow-ups run with a model, defaulting to the parent task's model or `gemini-helium` for agent reports:

```console
$ gemcatch followup ab12cd34 "Focus only on EMEA margins"
Task 3f9c210e submitted (follows up ab12cd34). Run: gemcatch get 3f9c210e when ready.
```

You can override the model or reasoning depth (`gemcatch followup ab12cd34 "..." -m gemini-4-neon --thinking-level xhigh -w`), and follow-ups inherit the parent's tag, so `list --tag` and `export --tag` keep them with the report. A Deep Research follow-up is an ordinary model call, billed per token, so there is no spend prompt and `stats` doesn't price it at the agent's band. (Completed `--agent antigravity` tasks keep both `agent` and `environment` across follow-ups instead of dropping to a plain model.) A plan nobody approved has no report to ask about and is refused, and an interaction the free tier has already dropped gets the 1-day/55-day retention note instead of a bare 404.

#### Coding in a sandbox: `--agent antigravity` and `gemcatch artifacts`

The [Antigravity managed agent](https://ai.google.dev/gemini-api/docs/antigravity-agent) (`antigravity-preview-09-2026`) executes code, searches docs and the web, and reads or edits files inside a hosted sandbox environment. Unlike Deep Research per-task price bands, Antigravity is billed at the underlying model's token rates and does not bill sandbox compute during preview.

```console
$ gemcatch research "Write a Python benchmark script and save results.json" -a antigravity -w
Agent antigravity-preview-09-2026 (model: gemini-4-hydrogen, env: remote): token-billed at model rates (no per-task price band; remote sandbox unbilled during preview) (preview rates, subject to change).
Submit? [y/N] y
Task b41d09ac submitted.
[thinking] Planning benchmark harness...
[11:02:14] b41d09ac: completed
Saved the benchmark script and wrote results.json inside the sandbox.

$ gemcatch followup b41d09ac "Add CSV export too" --agent-model gemini-4-carbon --yes
Task c90f2e11 submitted (follows up b41d09ac). Run: gemcatch get c90f2e11 when ready.

$ gemcatch artifacts c90f2e11 --recursive --out ./sandbox-out
Extracted 2 file(s) to ./sandbox-out:
  bench.py (1842 bytes)
  results.json (412 bytes)

$ gemcatch research "Fix failing unit tests" -a antigravity --seed ./my-app -w
Seed: ./my-app -> /workspace (18 files, 42.1 KB)
Agent antigravity-preview-09-2026 (model: gemini-4-hydrogen, env: remote): token-billed at model rates (no per-task price band; remote sandbox unbilled during preview) (preview rates, subject to change).
Submit? [y/N] y
Creating remote sandbox environment...
Seeding 18 file(s) -> /workspace...
Task d12a4b01 submitted.

$ gemcatch followup d12a4b01 "Use these updated fixtures" --seed ./fixtures/edge.json --seed-path /workspace/tests --yes

$ gemcatch seed d12a4b01 ./extra.json --path /workspace/tests --no-overwrite
```

Use `--agent-model` to pick from `gemini-4-hydrogen` (default), `gemini-helium`, `gemini-4-carbon`, `gemini-4-neon`, `gemini-3.8-flash`, `gemini-3.6-flash`, or `gemini-3.5-flash-lite` (deprecated `gemini-4-argon` maps to `gemini-4-carbon` with a notice on stderr). `--env` defaults to `remote` on new Antigravity runs (and can take an existing `environment_id` or `none`).

Use `--seed <path|url>` with `--seed-path <sandbox-dir>` (default `/workspace`) to populate a sandbox before the first turn or add files onto an existing `--env <id>`:

- **Local files or directories (`--seed ./dir`)**: packed into a `.tar.gz` archive (excluding `.git`, `node_modules`, `.venv`, and `__pycache__` by default, plus any `--seed-exclude` globs and optional nested `.gitignore` rules via `--seed-gitignore`, bounded by `GEMCATCH_SEED_MAX_BYTES`) and extracted into `--seed-path` via `/upload/v1beta/environments/{id}/files/{path}?extract=true&overwrite=true` (pass `--no-seed-overwrite` to fail with `409 Conflict` instead of overwriting existing sandbox files).
- **Standalone seeding (`gemcatch seed <target> <source>`)**: uploads a local file or directory directly into an existing sandbox without submitting a turn. `<target>` accepts a task ID (with an `environment_id`), a raw `env_...` ID, or `environments/<id>`, and supports `--path`, `--exclude`, `--gitignore`, `--overwrite` / `--no-overwrite`, `--dry-run`, and `--json`.
- **Git repository URL (`--seed https://github.com/org/repo`)**: initializes a fresh sandbox environment directly with a `repository` source at `--seed-path` (cannot be combined with an existing `--env <id>`).

Live SSE streaming in `research -w` and `watch <id>` prints thought summaries and active tool-step status lines to stderr so `> report.md` captures only the final output, stores `last_event_id` checkpoints in SQLite, and automatically checks status and reconnects if a stream drops before completion. Pass `--no-stream` to fall back to interval polling.

`gemcatch artifacts <id>` downloads from the Environment Files endpoint (`/v1beta/environments/{envId}/files`), saving single raw files (`--path results.json --out ./results.json`) or validating and unpacking `.tar` archives cleanly while rejecting symlinks, absolute paths, and `..` traversal entries.

#### Long outputs: `--max-output-tokens` and `gemcatch continue`

By default, Gemini 4 models stop at 65,536 output tokens (thinking plus answer). Pass `--max-output-tokens` up to `1048576` for [Long Decode](https://ai.google.dev/gemini-api/docs/long-decode). Any limit above `65536` runs multiple 64K hops in the background (`queued` -> `in_progress` -> `completed`), and `gemcatch` joins every `model_output` step into one answer:

```console
$ gemcatch research "Write a complete, rigorous proof of the prime number theorem." --max-output-tokens 262144 -w
Note: --max-output-tokens 262144 exceeds 65536 and triggers multi-hop Long Decode (each hop re-prefills prior tokens, discounted 95% by implicit caching).
Task 9a4b12f0 submitted.
[00:12:04] 9a4b12f0: queued
[00:12:14] 9a4b12f0: in_progress
[00:16:52] 9a4b12f0: completed
...
```

If an interaction pauses at a hop limit with `requires_continuation` (or stops `incomplete` with a `continuation_token`), `gemcatch` saves the partial output and the `continuation_token` instead of treating it as a failure. Resume from where it stopped:

```console
$ gemcatch continue 9a4b12f0 -w
Task c10f8a21 submitted (continues 9a4b12f0).
...
```

`continue` passes `previous_interaction_id` and `continuation_token` with the parent's model, system instruction, service tier, and generation settings, and prepends the earlier hops' partial output when the continuation finishes. `--max-output-tokens` applies to model runs only and is refused with `--agent`. You can also opt a running or paused task into automatic hop continuation with `gemcatch watch <id> --continue`. When exporting with `gemcatch export --format json`, continuation rows include a `continuation` rollup object (`root_id`, `hops`, `hop_ids`, and summed `usage` across all hops).

#### Inference service tiers: `--tier` and `GEMCATCH_SERVICE_TIER`

Model runs (`research`, `batch`, `followup`, and `continue`) accept `--tier <standard|flex|priority>` (or the `GEMCATCH_SERVICE_TIER` environment variable):

- **`standard`** (default, 1.0x): standard latency and pricing; omits `service_tier` on the wire so plain requests stay unchanged.
- **`flex`** (0.5x paid rates): 50% token discount on paid-tier accounts in exchange for variable latency and sheddable capacity. Retries on HTTP 503/429 always keep `service_tier: "flex"` and never auto-fallback to standard rates.
- **`priority`** (1.8x paid rates): lower-latency serving. If Google downgrades a request to `standard`, `gemcatch` captures the `x-gemini-service-tier` response header in SQLite and bills the run at 1.0x in `stats` and `cost_quantiles`.

Non-standard tiers apply to model runs only and are rejected upfront on `--agent` runs before spend confirmation. Memoization keys (`content_key`) isolate `flex`, `priority`, and `standard` so cached runs never collide across tiers.

```console
$ gemcatch research "Compare SQLite WAL and rollback journals" --thinking-level minimal --tier flex --dry-run
Would submit to gemini-helium (thinking: minimal, tier: flex, 50% off standard paid rates): Compare SQLite WAL and rollback journals. Nothing submitted (--dry-run).
```

</details>

<a id="research-over-your-own-data"></a>
<details><summary><strong>Research over your own data (`--attach`, `--mcp`, `--file-search`, `--visualize`, `--no-web`)</strong></summary>

`--attach` and its slicing flags (`--pages`, `--sheet`, `--cells`, `--clip`, `--fps`, `--layers`) work on model runs, and image/document attachments work on Deep Research (inline images also work on Antigravity; audio, video, and YouTube URLs require a Gemini model via `-m`). The source flags (`--mcp`, `--file-search`, `--no-web`) work on Deep Research and Antigravity (`--mcp-name` normalizes derived host names to lowercase `[a-z0-9_-]` on Antigravity), while `--visualize` and `--plan` are Deep Research features. On Antigravity, setting an `--env` automatically enables sandbox filesystem tools alongside built-in search and code execution.

#### Files, media, and slicing

```console
$ gemcatch research "Summarize deck risks" --attach q4.pptx --pages 1-10 --thinking-level high
Task 5c4e18b2 submitted. Run: gemcatch get 5c4e18b2 when ready.

$ gemcatch research "Summarize key claims from this segment" \
    --attach "https://www.youtube.com/watch?v=dQw4w9WgXcQ" \
    --clip 7:00-7:45 --fps 2 --layers frames,transcript --dry-run
Attachments: https://www.youtube.com/watch?v=dQw4w9WgXcQ (url, clip 420s-465s, fps 2, layers frames,transcript)
Would submit to gemini-helium: Summarize key claims from this segment. Nothing submitted (--dry-run).

$ gemcatch research "Audit Q4 EBITDA formulas" --attach model.xlsx --sheet 2 --cells A1:H50 --dry-run
Attachments: model.xlsx (inline, 12 KB, sheet 2, cells A1:H50)
Would submit to gemini-helium: Audit Q4 EBITDA formulas. Nothing submitted (--dry-run).

$ gemcatch research "Which region is growing fastest, and does the board pack agree?" --agent deep-research \
    --attach sales-2026.csv --attach q3-board-pack.pdf --attach whiteboard.png \
    --attach customer-contracts-2026.pdf --yes
Attachments: sales-2026.csv (inline, 1 KB); q3-board-pack.pdf (inline, 1 KB); whiteboard.png (inline, 1 KB); customer-contracts-2026.pdf (upload, 40.0 MB)
Agent deep-research-preview-04-2026 - estimated $1.00-$3.00 for this task (preview rates, subject to change).
Uploading customer-contracts-2026.pdf (40.0 MB) to the Files API...
Task 7cf00c5b submitted. Run: gemcatch get 7cf00c5b when ready.
```

Documents include PDF (`.pdf`), CSV (`.csv`), Microsoft Word (`.docx`, `.doc`, `.dotx`), OpenDocument Text (`.odt`), PowerPoint (`.pptx`, `.ppt`), OpenDocument Presentation (`.odp`), Excel (`.xlsx`, `.xls`), and OpenDocument Spreadsheet (`.ods`). Images include PNG, JPEG, WebP, HEIC, HEIF, GIF, and BMP. Video formats include MP4 (`.mp4`), MPEG (`.mpeg`, `.mpg`), MOV (`.mov`), AVI (`.avi`), FLV (`.flv`), WebM (`.webm`), WMV (`.wmv`), and 3GPP (`.3gp`), plus public `https://` YouTube URLs (`youtube.com`, `www.youtube.com`, `m.youtube.com`, `youtu.be`). Audio formats include WAV (`.wav`), MP3 (`.mp3`), AIFF (`.aiff`), AAC (`.aac`), Ogg (`.ogg`, `.oga`), FLAC (`.flac`), M4A (`.m4a`), and Opus (`.opus`), as well as `audio/webm`, `audio/mpeg`, `audio/l16`, `audio/alaw`, and `audio/mulaw` over HTTPS. Plain-text or markup types (`.txt`, `.md`, `.rtf`, `.html`, `.htm`, `.tsv`) are refused before submission with a hint to export as PDF or CSV.

For paginated files (`.pdf`, `.docx`, `.doc`, `.dotx`, `.odt`, `.pptx`, `.ppt`, `.odp`), `--pages <start-end>` (or a single `<page>`, `<start>-`, `-<end>`) sets `processing.page_options`. For spreadsheets (`.xlsx`, `.xls`, `.ods`), `--sheet <index>` (1-indexed) and `--cells <A1:Z99>` set `processing.spreadsheet_options`. For video and audio attachments (including YouTube URLs), `--clip <range>` accepts `<start>-<end>`, `<start>-`, or `-<end>` using seconds (`30`, `10.5s`, `1200s`) or `mm:ss` / `hh:mm:ss` timestamps (`7:00-7:45`) and sets `processing.start_offset` / `end_offset`. For video attachments, `--fps <n>` sets `processing.fps` in `(0, 24]` and `--layers <csv>` sets `processing.content_layers` (`frames`, `audio`, `transcript`). When attaching multiple files (or multiple distinct clips from the same file) in one command, place each slice flag after the `--attach` it applies to; incompatible combinations (such as `--cells` on a PDF, `--fps` on audio, or `--attach` with unsupported media on `--agent antigravity` or `--agent deep-research`) fail fast before upload or spend. `--attach` also takes an https URL, which is passed by reference (extensionless URLs get a HEAD request or one-byte GET for `Content-Type`, YouTube URLs pass straight through without probing and keep their `v` query parameter visible, and signed query strings on other URLs are masked as `***` everywhere outside the request).

Local files are sent inline, in the order given, as long as the request stays under the API's inline limit: 100 MB of base64, or 50 MB once a PDF is in it. The first file that doesn't fit, and every file after it, goes up through the Files API instead and is referenced by URI. Google keeps uploads for 48 hours. On a `--plan` run gemcatch prints when they expire, and a `refine` or `approve` after that gets a warning. A file given twice is sent once.

In a `batch` with more than one prompt, every local file is uploaded, once, and each prompt points at the upload. Inline bytes would otherwise go over the wire again with every prompt.

Files go with the first turn only. A `refine` or `approve` continues the same conversation, and the files are already in it.

#### MCP servers: `--mcp`

```console
$ gemcatch research "Which accounts are at risk of churn this quarter?" --agent deep-research --plan --yes \
    --mcp https://mcp.example-crm.com/mcp \
    --mcp-header 'Authorization: Bearer ${CRM_TOKEN}' \
    --mcp-allow search_accounts,get_account
Tools: google_search; url_context; code_execution; MCP mcp.example-crm.com https://mcp.example-crm.com/mcp (Authorization: ***) [search_accounts, get_account]
Agent deep-research-preview-04-2026 (planning turn) - estimated $1.00-$3.00 for this task (preview rates, subject to change; the docs price per task and do not price a planning turn separately).
Plan task 5451f8b9 submitted. Run: gemcatch get 5451f8b9 when ready.
```

`--mcp` is repeatable, and `--mcp-header`, `--mcp-allow` and `--mcp-name` apply to the `--mcp` just before them. The server is named after its host unless you pass `--mcp-name`, and two servers on one host become `host` and `host-2`. Giving two servers the same `--mcp-name`, or one server the same header twice, is refused. Google's servers make the call, not your machine, so the URL has to be reachable from the internet; a localhost or private address gets a warning, and so does a plain `http://` URL that carries credentials.

Header values, and any user, password, query string or fragment in an MCP URL, never appear in anything gemcatch prints: the confirmation, `--dry-run`, `list --json`, `get --raw` and API errors all show `***`.

Note the single quotes in the example. gemcatch reads `${CRM_TOKEN}` from the environment itself, each time a turn is sent, so `tasks.db` only ever holds the reference. A `refine` or `approve` needs the variable set too, and stops in one line naming it if it isn't. A value written out in full, or expanded by your shell, is stored as given, because a later turn has to send it again. On Linux and macOS gemcatch keeps `~/.gemcatch` readable by you alone.

#### File Search stores: `--file-search`

```console
$ gemcatch research "What does our playbook say about discounting?" --agent deep-research \
    --file-search sales-playbooks --no-web --dry-run
Tools: code_execution; File Search fileSearchStores/sales-playbooks
Agent deep-research-preview-04-2026 - estimated $1.00-$3.00 for this task. Nothing submitted (--dry-run).
```

Repeat it for more stores; they all go in one `file_search` tool. A bare name gets `fileSearchStores/` put in front of it. gemcatch doesn't create or fill stores, [the File Search docs](https://ai.google.dev/gemini-api/docs/file-search) cover that.

#### Charts: `--visualize`

```console
$ gemcatch research "Which region is growing fastest, and does the board pack agree?" --agent deep-research \
    --attach sales-2026.csv --visualize --yes -w
...
(report text)

Images:
  /home/you/.gemcatch/images/7cf00c5b-1.png
```

This sets `agent_config.visualization` to `auto`, next to `collaborative_planning` when you also pass `--plan`. The charts in the final report are written to the data directory's `images/` folder as `<task-id>-<n>.<ext>`, and listed under the report by `get`, `watch` and `digest`, and as `images` in `--json`. `export -o report.md` copies them next to the export and links them in the Markdown. `rm` and `prune` delete them with the task.

#### What the agent can reach: `--no-web`

With no source flags gemcatch sends no `tools` field and the agent gets its defaults: Google Search, URL Context and Code Execution. The API reads an explicit list as the whole set, so once you add `--mcp` or `--file-search`, gemcatch lists those three back in alongside your sources. `--attach` alone sends no list at all, since a file isn't a tool.

`--no-web` drops Google Search and URL Context, so the agent works only from what you gave it. Code Execution stays: it can't reach the web, and it's what the agent uses to crunch a CSV and draw a chart. On its own `--no-web` is refused, because it would leave the agent nothing to read.

`refine` and `approve` send the plan's tools and visualization setting again, so every turn of a chain reaches the same sources. Once a task in the listing used any of this, `list` grows a SOURCES column (`mcp`, `store`, `no-web`, `2 files`, `charts`).

</details>

<details><summary><strong>Cross-model and citation verification (`gemcatch verify`)</strong></summary>

`gemcatch verify <id>` checks a completed task's claims and citations through a four-stage DAG:

1. `extract_claims_and_citations`: extracts verifiable claims, structured citations, Markdown links, and bare URLs.
2. `probe_citations` (runs in parallel with stage 3): fetches citation URLs with bounded timeouts and checks claim corroboration against reachable text.
3. `cross_model_compare` (runs in parallel with stage 2): compares claims and citations against local tasks (`--against <id>`) and/or additional Gemini models (`--models m1,m2`).
4. `aggregate_diff_verdict`: joins probe and cross-model signals into a structured diff and overall verdict (`pass`, `fail`, or `inconclusive`).

**Guardrail for unreachable sources**: Any citation URL that times out, hits a network/DNS error, returns a blocked or rate-limited HTTP status (`401`, `403`, `407`, `429`, `451`), returns `5xx` or another non-2xx status, presents a bot/CAPTCHA gate, or is skipped with `--no-fetch` is explicitly labeled `inconclusive` and is never fabricated as `pass` or `fail`.

```bash
# Dry-run the verification DAG plan without fetching URLs or calling models
gemcatch verify 8f3a1c04 --against c7b91e55 --dry-run

# Compare two completed runs locally and probe citation URLs
gemcatch verify 8f3a1c04 --against c7b91e55 --json

# Cross-check with another Gemini model and fail CI on inconclusive verdicts
gemcatch verify 8f3a1c04 --models gemini-4-neon --strict
```

</details>

<a id="native-gemini-webhooks"></a>
<details><summary><strong>Native Gemini Webhooks (<code>--webhook</code>, <code>gemcatch webhooks</code>, and push <code>daemon --listen</code>)</strong></summary>

Gemini's Interactions API can push real-time notifications when background tasks reach `interaction.completed`, `interaction.failed`, `interaction.cancelled`, or `interaction.requires_action`. `gemcatch` supports both per-request dynamic webhooks (`--webhook`) and static project webhooks (`gemcatch webhooks`), paired with a zero-dependency push receiver built directly into `gemcatch daemon --listen` using Node 22's built-in `node:http` and `node:crypto`.

#### Per-request dynamic webhooks

Attach one or more callback URLs (and optional `user_metadata`) to any `research` or `batch` model or agent submission:

```console
$ gemcatch research "Audit Postgres 18 async I/O tradeoffs" \
    --webhook https://hooks.example.com/gemini-webhook \
    --webhook-meta team=infra --dry-run
Webhook: https://hooks.example.com/gemini-webhook (team=infra)
Would submit to gemini-helium: Audit Postgres 18 async I/O tradeoffs. Nothing submitted (--dry-run).
```

Webhook URLs must use `https://` (`http://127.0.0.1` and `http://localhost` are allowed with a warning for local development and testing). Credentials in URL userinfo, query strings, and fragments are masked as `***` everywhere outside the outbound API request, and callback URLs are intentionally excluded from `content_key` so memoized results remain reusable across endpoints.

#### Static project webhooks (`gemcatch webhooks`)

Manage project-level webhooks at `/v1beta/webhooks` without leaving the CLI:

```bash
# Register a static webhook (defaults to all four interaction.* events)
gemcatch webhooks create https://hooks.example.com/gemini-webhook --name prod-daemon

# List, inspect, update, rotate signing secret, or delete
gemcatch webhooks list
gemcatch webhooks get wh_12345
gemcatch webhooks update wh_12345 --state disabled
gemcatch webhooks rotate-secret wh_12345 --revocation revoke_previous_secrets_after_h24
gemcatch webhooks delete wh_12345
```

Signing secrets (`new_signing_secret` on `create`, `secret` on `rotate-secret`) are returned by the API only once; save the value immediately into `GEMCATCH_WEBHOOK_SECRET`.

#### Push-driven daemon (`gemcatch daemon --listen`)

Run the daemon with `--listen` behind your reverse proxy or tunnel (such as `cloudflared` or Caddy) to capture results within milliseconds while keeping interval polling as a fallback safety net:

```console
$ GEMCATCH_WEBHOOK_SECRET=whsec_... gemcatch daemon --listen 127.0.0.1:8788 --interval 600 --json
{"event":"start","interval_s":600,"db":"/home/you/.gemcatch/tasks.db","listen":"127.0.0.1:8788","webhook_path":"/gemini-webhook"}
{"event":"update","id":"8f3a1c04","status":"completed","source":"webhook","error":null}
```

Security and reliability behavior:

- **Fail-closed verification**: Every POST must pass either Standard Webhooks HMAC-SHA256 verification (`webhook-id`, `webhook-timestamp`, `webhook-signature` `v1,<b64>`, 300s replay tolerance, `crypto.timingSafeEqual`) or dynamic JWKS verification (RS256 JWT with `alg === 'RS256'`, `exp`/`aud` checks, and `kid` lookup with automatic single refresh on key rotation, plus Ed25519 `v1a` support). Unsigned, tampered, replayed, or wrong-secret requests receive HTTP `400` or `401` without touching SQLite or polling the API.
- **Bounded and non-blocking**: Bodies larger than 256 KiB are rejected with HTTP `413`. Verified payloads receive an immediate HTTP `200 {"status":"received"}` ACK before an asynchronous, per-task deduplicated refresh fetches the interaction, caches the result, and releases its spend lease in SQLite.
- **Graceful ignores and clean shutdown**: Unknown `interaction_id` values and non-interaction events (such as `batch.succeeded`) are ACKed with HTTP `200` and ignored safely. `SIGINT` and `SIGTERM` close the HTTP listener cleanly after in-flight refreshes finish.

</details>

<details><summary><strong>Environment variables (20 variables)</strong></summary>

| Variable | Purpose |
| --- | --- |
| `GEMINI_API_KEY` | Your API key. `GOOGLE_API_KEY` also works. |
| `GEMCATCH_HOME` | Where `tasks.db` lives. Default `~/.gemcatch`. |
| `GEMCATCH_MODEL` | Default model. Default `gemini-helium`. |
| `GEMCATCH_SERVICE_TIER` | Default inference service tier for model runs (`standard`, `flex`, `priority`). Unset uses `standard`. |
| `GEMCATCH_POLL_MS` | `watch` poll interval in ms. Default `10000`. |
| `GEMCATCH_UPLOAD_POLL_MS` | How often an upload still being processed by the Files API is checked, in ms. Default `2000`. |
| `GEMCATCH_DAEMON_S` | `daemon` interval in seconds. Default `300`. |
| `GEMCATCH_RPM` | Requests/minute ceiling. Default `15` (the free tier). `0` disables pacing. |
| `GEMCATCH_MAX_RETRIES` | Extra attempts on a transient failure. Default `4`. `0` disables retries. |
| `GEMCATCH_WATCH_MAX_FAILS` | Consecutive poll failures before `watch`/`batch -w` give up. Default `10`. |
| `GEMCATCH_MAX_STREAM_RECONNECTS` | Consecutive empty SSE drops before a stream gives up. Default `5`. |
| `GEMCATCH_SEED_MAX_BYTES` | Maximum local `--seed` input size in bytes before packing. Default `104857600` (100 MiB). |
| `GEMCATCH_LEASE_TTL_MS` | In-flight spend lease TTL in ms. Default `1800000` (30 minutes). |
| `GEMCATCH_LEASE_WAIT_MS` | Max time in ms for `research -w` to wait for a racing lease holder to attach a task ID. Default `15000`. |
| `GEMCATCH_BASE_URL` | Override the API endpoint (proxy/gateway/testing). |
| `GEMCATCH_FORCE_REST` | `1` bypasses the SDK and uses raw `fetch`. |
| `GEMCATCH_WEBHOOK_SECRET` | Standard Webhooks signing secret (`whsec_...`) used by `gemcatch daemon --listen`. |
| `GEMCATCH_WEBHOOK_AUDIENCE` | Expected JWT `aud` claim for dynamic webhook verification in `gemcatch daemon --listen`. |
| `GEMCATCH_JWKS_URL` | Override the JWKS endpoint for dynamic webhook verification (default `https://generativelanguage.googleapis.com/.well-known/jwks.json`). |
| `NO_COLOR` | Disable colour output. |

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg">
  <img alt="" src=".github/assets/divider-light.svg" width="100%">
</picture>

## Development

```bash
git clone https://github.com/Booyaka101/gemcatch
cd gemcatch
npm install
npm test
```

**The tests need no API key and no network.** They run the real CLI as a subprocess against a mock Interactions API on localhost, covering every command, the failure paths, and schema migration. See [CONTRIBUTING.md](CONTRIBUTING.md) for the layout and for the API gotchas worth knowing before touching `gemini.js`.

For live verification against Google's APIs (requires `GEMINI_API_KEY` or `GOOGLE_API_KEY`):

```bash
npm run test:live -- --dry-run                       # preview planned scenarios (no key needed)
npm run test:live -- --yes                           # run all live smoke suites
npm run test:live -- --yes --suite seed --free-only  # run one suite with free-tier models only
```

Supported `--suite` values: `all`, `seed`, `stream`, `model`, `long-decode`, and `media`. Missing API keys fail upfront with exit code `2`.

## Contributing

Issues and PRs welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Security reports go through [private disclosure](SECURITY.md), not public issues.

## License

[MIT](LICENSE)
