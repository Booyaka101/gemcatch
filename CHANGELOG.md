# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.15.1] - 2027-01-01

### Added

- **Gemini Helium support in `ANTIGRAVITY_MODELS` (`gemini.js`, `test-offline.js`, `README.md`).**
  - Added `gemini-helium` to `ANTIGRAVITY_MODELS` so `--agent antigravity --agent-model gemini-helium` is accepted instead of failing with `BAD_AGENT_MODEL` while keeping `DEFAULT_ANTIGRAVITY_MODEL` as `gemini-4-hydrogen`.
  - Updated CLI `--agent-model` documentation and offline tests covering dry-run JSON, wire `agent_config`, and `resolveTaskCostUsd` for Antigravity Helium runs.

## [0.15.0] - 2026-12-28

### Added

- **Zero-dependency Gemini Webhooks verifier and envelope parser (`webhooks.js`, `package.json`).**
  - Added `webhooks.js` (published in `package.json` `files`, zero new runtime dependencies using Node 22 built-in `node:http` and `node:crypto`).
  - Implemented `verifyStaticWebhook(rawBody, headers, secret, opts)` for Standard Webhooks HMAC-SHA256 verification (`webhook-id`, `webhook-timestamp`, `webhook-signature` `v1,<b64>`, 300s replay window, `whsec_` base64 decoding, multi-signature rotation, and length-safe `crypto.timingSafeEqual`).
  - Implemented `verifyDynamicWebhook(rawBody, headers, opts)` supporting RS256 JWT signatures (`alg === 'RS256'`, `exp`/`nbf`/`aud`/`body_sha256` validation, cached JWKS lookup against `GEMCATCH_JWKS_URL` or `https://generativelanguage.googleapis.com/.well-known/jwks.json` with single-refetch on unknown `kid`, `crypto.createPublicKey({ key: jwk, format: 'jwk' })`, and `crypto.verify('RSA-SHA256', ...)`) as well as Ed25519 `v1a` asymmetric signatures.
  - Implemented `parseWebhookEnvelope(rawBody)` for `interaction.completed`, `interaction.failed`, `interaction.cancelled`, and `interaction.requires_action` events, upfront webhook URL validation (`https://` required; `http://127.0.0.1` and `http://localhost` allowed with a local dev/testing warning), and credential/`whsec_` redaction via `sources.redactText`.
- **Per-request `webhook_config` and static `/v1beta/webhooks` API (`gemini.js`, `db.js`).**
  - Extended `buildCreateBody()` to attach `webhook_config: { uris, user_metadata }` on both model and agent runs while keeping webhook routing URIs out of `computeContentKey()` so memoized research results stay reusable across callback endpoints and redacting webhook URLs and `whsec_` secrets in `redactError()`.
  - Added `sdkWebhooks()` and shared `callWebhook()` wrappers (all routed through `call()` for pacing and transient retries) for `createWebhook`, `listWebhooks`, `getWebhook`, `updateWebhook`, `deleteWebhook`, and `rotateWebhookSecret` (`POST`, `GET`, `PATCH`, `DELETE`, `POST /{id}:rotateSigningSecret`).
  - Added `idx_tasks_interaction_id` index in `db.js` `migrate()` and exported `getTaskByInteractionId(interactionId)` for O(1) push lookups.
- **CLI webhook flags, `gemcatch webhooks` CRUD, and push-driven `daemon --listen` (`index.js`, `test-offline.js`, `README.md`).**
  - Added repeatable `--webhook <url>` and `--webhook-meta <key=value>` to `research` and `batch` with masked `--dry-run` previews.
  - Added `gemcatch webhooks <create|list|get|update|delete|rotate-secret>` with default `interaction.*` event subscriptions and one-time signing secret warnings.
  - Extended `gemcatch daemon` with `--listen <host:port>` (defaults host to `127.0.0.1`), `--webhook-path` (default `/gemini-webhook`), `--webhook-secret` / `GEMCATCH_WEBHOOK_SECRET`, and `--webhook-audience` / `GEMCATCH_WEBHOOK_AUDIENCE`: enforces a 256 KiB body cap, fails closed (HTTP 400/401) on unsigned or unverified requests, ACKs HTTP 200 `{"status":"received"}` immediately, runs per-task deduplicated async `refresh(task)` emitting `source: "webhook"`, ignores unknown `interaction_id` and non-interaction events cleanly, keeps periodic `syncPass()` polling as fallback, and closes the HTTP listener cleanly on `SIGINT`/`SIGTERM`.

## [0.14.0] - 2026-12-28

### Changed

- **Gemini Helium default model (`gemini.js`, `index.js`, `README.md`).**
  - Rolled `DEFAULT_MODEL` forward from `gemini-4-hydrogen` to `gemini-helium`
    (still overridable via `GEMCATCH_MODEL` and `-m/--model`). Left
    `ANTIGRAVITY_MODELS` unchanged (`gemini-4-hydrogen` remains the Antigravity
    default).
  - Updated `validateThinkingLevel()` so `gemini-helium` accepts all five
    thinking levels (`minimal`, `low`, `medium`, `high`, `xhigh`) while keeping
    existing validation rules on `gemini-4-hydrogen`, `gemini-4-carbon`, and
    `gemini-3.8-flash`.

### Added

- **Gemini Helium token pricing (`gemini.js`).**
  - Added `gemini-helium` to `MODEL_TOKEN_PRICES` (`$1.50` input, `$7.50`
    output, `$0.075` cached per 1M tokens, `freeTier: true`).
- **Flex and Priority inference service tiers (`gemini.js`, `db.js`, `index.js`, `test-offline.js`).**
  - Added `--tier <standard|flex|priority>` (and `GEMCATCH_SERVICE_TIER`) across
    `research`, `batch`, `followup`, and `continue` (`continue` inherits
    `parent.service_tier` unless explicitly overridden).
  - Added `SERVICE_TIERS`, `SERVICE_TIER_MULTIPLIERS`, `DEFAULT_SERVICE_TIER`,
    and `validateServiceTier()` (`BAD_SERVICE_TIER`), rejecting unknown tiers
    and non-standard tiers on `--agent` runs before spend confirmation.
  - Updated `buildCreateBody()` to send `service_tier` only for `flex` and
    `priority` (omitting it for `standard`/unset so plain requests stay
    byte-identical), and preserved Flex's no-surprise-charge contract on 503/429
    retries.
  - Added additive nullable SQLite columns `service_tier` and
    `observed_service_tier` (`tasks` upgrades in place from v0.13.0 stores),
    capturing `x-gemini-service-tier` headers on REST responses and
    `response.service_tier` on SDK responses into `shape().observedServiceTier`.
  - Applied exact tier multipliers in `modelTokenPrice()` and
    `estimateTokenCost()` (`flex` 0.5x with `freeTier: false`, `priority` 1.8x
    with `freeTier: false`, `standard` 1.0x), billed `resolveTaskCostUsd()` from
    `observed_service_tier || service_tier` so Priority runs downgraded to
    `standard` bill at 1.0x, isolated `service_tier` in `computeContentKey()`,
    and surfaced tier-adjusted spend and Priority downgrade notices in
    `gemcatch stats` and `--dry-run`.

## [0.13.0] - 2026-12-20

### Added

- **Content-addressed SQLite task memoization (`db.js`, `gemini.js`, `tar.js`, `index.js`).**
  - Added `gemini.computeContentKey()` computing a deterministic SHA-256 hash
    over normalized prompt, resolved model/agent, `agent_model`,
    `system_instruction`, generation config (`thinking_level`,
    `max_output_tokens`), `collaborative_planning`, `visualization`,
    `environment`, canonicalized tools (with MCP header values hashed
    individually), attachment content hashes (or URLs) and slice options, and
    local `--seed` directory hashes (`tar.hashDirectory()`).
  - `research` and `batch` serve identical completed tasks directly from SQLite
    at zero spend by default (skipping spend confirmation on cached agent runs).
  - Added `--no-cache` (bypass completed memoization cache while respecting
    active spend leases) and `--force` (bypass both cache and active spend
    leases) to `research` and `batch`.
- **Atomic SQLite `UNIQUE` in-flight spend leases (`db.js`, `status.js`, `index.js`).**
  - Added the `spend_leases` SQLite table (`content_key TEXT NOT NULL UNIQUE`,
    `owner`, `task_id`, `acquired_at`, `heartbeat_at`, `expires_at`) with atomic
    `IMMEDIATE`-transaction acquisition (`acquireSpendLease`), TTL expiry
    reclamation (`GEMCATCH_LEASE_TTL_MS`, default 30m), poll heartbeats
    (`heartbeatSpendLeaseByTask`), and automatic release on task completion,
    cancellation, deletion, or failed submit.
  - Concurrent duplicate submissions never double-spend: `research -w` waits and
    attaches to the active in-flight task, while non-watching calls return the
    active lease status and task ID.
- **Empirical cost quantiles (`db.js`, `gemini.js`, `index.js`).**
  - Added additive `content_key` (`TEXT`) and `estimated_cost_usd` (`REAL`)
    columns on `tasks` (0.12.0 stores upgrade in place without losing rows).
  - Added `quantile()`, `summarizeDistribution()`, `resolveTaskCostUsd()`,
    `computeCostQuantiles()`, and `lookupEmpiricalCost()` computing historical
    `p50`, `p75`, `p90`, `p95`, `min`, `max`, and `mean` across completed runs
    per model/agent.
  - Surfaced `cost_quantiles` and `active_leases` in `gemcatch stats` (human and
    `--json`) and empirical quantiles in pre-flight `--dry-run` and agent spend
    confirmations.
- **Cross-model and citation diff verification DAG (`verify.js`, `index.js`, `package.json`).**
  - Added `gemcatch verify <id>` executing a 4-stage verification DAG
    (`extract_claims_and_citations` -> parallel `probe_citations` and
    `cross_model_compare` -> `aggregate_diff_verdict`).
  - Supports local cross-run diffs (`--against <id>`, repeatable), cross-model
    checks (`--models <csv>`), `--no-fetch`, `--timeout <ms>`, `--max-claims <n>`,
    `--strict` (exit code `2` on `inconclusive`), `--dry-run`, and `--json`, plus
    injectable `fetchImpl` and `modelRunner` hooks for deterministic offline tests.
  - Unreachable, timed-out, network-error, blocked/rate-limited (`401`, `403`,
    `407`, `429`, `451`), `5xx`/non-2xx, bot/CAPTCHA-gated, and `--no-fetch`
    citation URLs are strictly labeled `inconclusive` and are never fabricated as
    `pass` or `fail`.

## [0.12.0] - 2026-12-16

### Added

- **Antigravity sandbox workspace seeding (`--seed`, `--seed-path`).**
  - Added `--seed <path|url>`, `--seed-path <sandbox-dir>` (default `/workspace`),
    and repeatable `--seed-exclude <glob>` to `research`, `batch`, and `followup`
    when using `--agent antigravity`.
  - Local directories and files are inspected upfront (rejecting missing inputs,
    empty directories, escaping symlinks, and oversized trees before spend
    confirmation), packed into a `.tar.gz` archive, and extracted via
    `PUT /upload/v1beta/environments/{envId}/files/{path}?extract=true&overwrite=true`
    into either a newly created environment (`POST /v1beta/environments`) or an
    existing sandbox passed via `--env <env_id>`.
  - `https://` Git repository URLs serialize as `environment.sources`
    (`type: 'repository'`) on a new Antigravity environment. Repo credentials in
    URLs are masked in `--dry-run`, spend prompts, and errors, and combining a
    repo URL with an existing `--env <id>` is rejected before spend confirmation.
  - Added `--seed-gitignore` and `--seed-overwrite` / `--no-seed-overwrite` on
    `research`, `batch`, and `followup` (forwarding explicit `overwrite` flags
    on REST and SDK environment uploads, and surfacing `409 Conflict` collisions
    with a `--seed-overwrite` / `--overwrite` hint).
- **Standalone `gemcatch seed <target> <source>` command (`index.js`).**
  - Uploads a local file or directory directly into an existing sandbox
    environment resolved from a task ID (refreshing missing `environment_id`
    when needed), raw `env_...` ID, or `environments/<id>`.
  - Supports `--path`, repeatable `--exclude`, `--gitignore`, `--overwrite` /
    `--no-overwrite`, `--dry-run`, and `--json`.
- **Token spend estimation in `stats` and continuation rollups in `export` (`gemini.js`, `db.js`, `index.js`).**
  - Added `MODEL_TOKEN_PRICES`, `modelTokenPrice()`, `normalizeUsage()`, and
    `estimateTokenCost()` in `gemini.js` (with `gemini-4-argon` mapped to
    `gemini-4-carbon` and 2026/2027 Flash rollover), plus `usageRows()` in
    `db.js`.
  - `gemcatch stats` (and `stats --json`) now reports `token_usage` and
    `token_spend` across model and Antigravity runs (excluding Deep Research
    runs priced per task, and marking total-only or unknown-model rows as
    unpriced).
  - `gemcatch export --format json` attaches `continuation: { root_id, hops,
    hop_ids, usage }` to continuation rows, summing usage across all hops in
    the chain.
- **Live smoke test runner (`test-live-smoke.js`, `package.json`).**
  - Added `npm run test:live` (`node test-live-smoke.js`) with `--dry-run`,
    `--suite <all|seed|model|stream|long-decode|media>`, `--yes` (or
    `GEMCATCH_LIVE_SMOKE=1`), `--free-only`, and an upfront API key guard
    (exit code `2` when missing).
- **Pure-Node directory tar packer (`tar.js`).**
  - Added `packDirectory()` and `inspectDirectory()` with POSIX path
    normalization, PAX (`x`) long-path header support, symlink escape checks,
    default excludes (`.git`, `node_modules`, `.venv`, `__pycache__`) with explicit
    override support, optional nested `.gitignore` filtering (`opts.gitignore`,
    default `false`), and size limits bounded by `GEMCATCH_SEED_MAX_BYTES`
    (default 100 MiB).
- **Environments API create and upload support (`gemini.js`).**
  - Configured `sdkClient()` with `httpOptions: { apiVersion: 'v1beta' }` so
    `@google/genai` environment calls hit `/v1beta` instead of the client's
    default `/v1` path, and extended `sdkEnvironments()` across create, upload,
    and download operations.
  - Added `createEnvironment()`, `uploadEnvironmentFile()`, `environmentUrls()`,
    and `repository` source construction in `buildCreateBody()`.

### Changed

- **Updated `ANTIGRAVITY_MODELS` for the 2026-12-15 deprecation (`gemini.js`, `README.md`).**
  - Removed `gemini-4-argon` from `ANTIGRAVITY_MODELS`, leaving six active
    models (`gemini-4-hydrogen`, `gemini-4-carbon`, `gemini-4-neon`,
    `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite`).
  - Passing `--agent-model gemini-4-argon` now emits a one-line deprecation
    notice on stderr (unless `--quiet` is set) and routes to `gemini-4-carbon`.
- Updated `validateAgentAttachments()` in `sources.js` to mention `--seed` when
  users try `--attach` with unsupported project inputs on Antigravity runs.

## [0.11.0] - 2026-12-09

### Added

- **Audio, video, and YouTube URL attachments (`sources.js`, `index.js`).**
  - Expanded `--attach` to support Gemini API video formats (`.mp4`, `.mpeg`,
    `.mpg`, `.mov`, `.avi`, `.flv`, `.webm`, `.wmv`, `.3gp`) and audio formats
    (`.wav`, `.mp3`, `.aiff`, `.aac`, `.ogg`, `.oga`, `.flac`, `.m4a`, `.opus`),
    plus HTTPS sniffing for `audio/webm`, `audio/mpeg`, `audio/l16`,
    `audio/alaw`, and `audio/mulaw`.
  - Recognized public `https://` YouTube URLs (`youtube.com`,
    `www.youtube.com`, `m.youtube.com`, `youtu.be`) without HTTP `HEAD`/`GET`
    sniffing, serializing `{ type: 'video', uri }` without `mime_type` and
    preserving the `v` query parameter in `shownUrl()` and logs while masking
    credentials and extra query tokens.
- **Static media slicing (`--clip`, `--fps`, `--layers`).**
  - Added `--clip <range>` (decimal seconds or `mm:ss` / `hh:mm:ss` in
    `<start>-<end>`, `<start>-`, or `-<end>` form for video and audio),
    `--fps <n>` (`(0, 24]` for video), and `--layers <csv>` (`frames`, `audio`,
    `transcript`, deduped in order for video), emitting
    `processing: { type: 'static', ... }` and supporting multiple distinct clips
    from the same file or URL.
- **Agent attachment guardrails before spend confirmation or upload.**
  - `sources.resolve()` rejects non-inline or non-image attachments on
    `antigravity-*` agents and rejects audio, video, and YouTube URLs on
    non-antigravity `--agent` runs (such as Deep Research) with guidance to run
    against a Gemini model via `-m`.

## [0.10.0] - 2026-12-09

### Added

- **Resumable Interactions SSE streaming (`submitStream` and `watchStream`).**
  `gemcatch research -w` and `gemcatch watch <id>` now stream live thought
  summaries, streamed delta images, and tool-step activity lines over SSE
  (`stream: true`) to stderr so stdout stays clean for redirects, persist
  `last_event_id` checkpoints in SQLite across events, and automatically check
  authoritative status and reconnect via `last_event_id` if a stream closes
  before completion (such as the server's 600s SSE connection cap). Both
  `@google/genai` SDK streams and the raw `fetch` REST SSE parser are supported,
  with automatic fallback to interval polling on `--no-stream`, `--json`, `-i`,
  or non-SSE JSON responses.
- **Antigravity managed agent (`--agent antigravity` ->
  `antigravity-preview-09-2026`), sandbox chaining, and `gemcatch artifacts`.**
  - Added `--agent-model <id>` (validated against `gemini-4-hydrogen`,
    `gemini-4-carbon`, `gemini-4-argon`, `gemini-4-neon`, `gemini-3.8-flash`,
    `gemini-3.6-flash`, and `gemini-3.5-flash-lite`) and `--env <remote|id>`
    on `research`, `batch`, and Antigravity `followup` runs.
  - Persisted returned `environment_id` and `agent_model` in SQLite, kept
    spend guards honest about token billing and unbilled preview sandboxes,
    normalized derived MCP server names to match Antigravity's
    `^[a-z0-9_-]+$` requirement, and allowed standalone `--no-web` when
    running inside an Antigravity sandbox.
  - Chained `followup` on completed Antigravity tasks sends `agent`,
    `previous_interaction_id`, and `environment` together instead of
    downgrading to a plain model call.
  - Added `gemcatch artifacts <id> [--path <dir>] [--recursive] [--out <dir>]`
    calling `GET /v1beta/environments/{envId}/files` (`sdk.environments.files.download`
    or REST `alt=media`), saving raw files or validating and extracting `.tar`
    snapshots with pure-Node path-traversal, drive-prefix, and symlink
    protection (never calling deprecated `/files/environment-{id}:download`).
- **Late-2026 Frontier model validation.** `validateThinkingLevel()` now
  allows `xhigh` only on `gemini-4-hydrogen` and `gemini-4-neon` while
  enforcing `low|medium|high` on `gemini-4-carbon`, `gemini-4-argon`, and
  `gemini-3.8-flash`, and rejects `minimal` on all Gemini 4 models and
  `gemini-3.8-flash`.
- Additive SQLite schema migration: nullable `last_event_id` (`TEXT`),
  `environment_id` (`TEXT`), and `agent_model` (`TEXT`) columns. A 0.8.0
  `tasks.db` upgrades in place.

### Fixed

- Extracted `raw.error.message` into task error storage and stderr when an
  interaction ends via an SSE `interaction.error` event, scrubbing any MCP
  header credentials and signed attachment URLs before output or storage.
- Updated `README.md` `followup` example from `gemini-4-carbon --thinking-level xhigh`
  to `gemini-4-neon --thinking-level xhigh` to match verified model specs.

## [0.8.0] - 2026-12-06

### Added

- **`--max-output-tokens <n>`** on `research`, `batch`, `followup`, and
  `continue` (integer `1..1048576`). Values are validated upfront, merged into
  `generation_config.max_output_tokens` alongside `thinking_level`, surfaced in
  `--dry-run`, and stored with the task. Values above `65536` print a note on
  stderr that multi-hop Long Decode is enabled; `--agent` runs reject it.
- **`gemcatch continue <id>`** (`-m`, `--thinking-level`, `--max-output-tokens`,
  `-w`, `--yes`, `--dry-run`, `--json`) resumes a paused `requires_continuation`
  task (or `incomplete` with a `continuation_token`) using
  `previous_interaction_id` and `continuation_token`, inheriting the model,
  system instruction, and generation config. With `-w`, additional hops
  auto-continue until completion; finished continuation rows store the joined
  output across hops and stay grouped under their parent in `list` and `export`.
  You can also pass `--continue` to `gemcatch watch <id>` to opt an in-flight
  or paused task into auto-continuing additional hops.
- **Full Interactions API lifecycle support for `queued` and
  `requires_continuation`.** `queued` stays in the active polling set across
  `status`, `watch`, `sync`, and `daemon` (colored cyan). `requires_continuation`
  stores `continuation_token` and partial `result` (never `error`), exits the
  active polling loop cleanly, and prints the partial output plus the
  `gemcatch continue <id>` command in `get`, `watch`, and `sync` (colored yellow).
- Additive schema migration: nullable `max_output_tokens` (`INTEGER`) and
  `continuation_token` (`TEXT`) columns. A 0.7.0 `tasks.db` upgrades in place.

### Fixed

- **Multi-hop Long Decode extraction across REST and SDK.** On model runs,
  `textFromSteps()` and `textOf()` now join all `model_output` steps in order
  instead of dropping earlier 64K hops (even if SDK `output_text` stopped at
  an intermediate step boundary), while preserving final-step-only report
  extraction for Deep Research agents (via `opts.isAgent` and `interaction.agent`)
  even if the SDK synthesizes `output_text` across interim drafts.

## [0.7.0] - 2026-12-05

### Added

- **Office and OpenDocument attachments, with slicing.** `--attach` takes
  `.docx`, `.doc`, `.dotx`, `.odt`, `.pptx`, `.ppt`, `.odp`, `.xlsx`, `.xls`
  and `.ods` as `document` blocks with their official MIME types, next to PDF,
  CSV and images. Plain-text and markup files (`.txt`, `.md`, `.rtf`, `.html`,
  `.htm`, `.tsv`) still get the export hint.
  - `--pages <start-end>` (or `<page>`, `<start>-`, `-<end>`) adds
    `processing: {type: 'static', page_options: {start_page, end_page}}` to a
    PDF, Word, ODT, PowerPoint or ODP attachment.
  - `--sheet <index>` and `--cells <A1:Z99>` add
    `processing: {type: 'static', spreadsheet_options: {sheet_index, visible_cells}}`
    to an `.xlsx`, `.xls` or `.ods` attachment.
  - A slice follows the `--attach` it applies to; with a single file it can
    go anywhere. A slice that doesn't fit the file type (`--cells` on a PDF,
    `--pages` on a spreadsheet), a malformed range, or a slice with no
    `--attach` fails in one line before anything is read, uploaded or billed.
- **`--attach` on model runs.** Attachments and slices now work on `research`
  and `batch` without `--agent`, with the same inline-or-upload planning and
  URL masking. `--mcp`, `--mcp-*`, `--file-search`, `--no-web` and
  `--visualize` remain agent-only.
- **`--thinking-level`** on `research`, `batch` and `followup`: `low`,
  `medium`, `high` or `xhigh`, and `minimal` on Gemini 3.x models other than
  3.8 Flash. Sent as `generation_config.thinking_level` and stored with the
  task. It is refused with `--agent`, since agents take no generation config.
- **`gemcatch followup <id> "<instruction>"`** (`-m`, `--thinking-level`,
  `-w`, `--json`, `--dry-run`) asks a follow-up of any finished task or Deep
  Research report with a model turn over `previous_interaction_id`. The model
  defaults to the parent's, or `gemini-4-hydrogen` for an agent report. A plan
  nobody approved is refused, an approved plan is routed to its report, and an
  expired interaction gets the retention note instead of a bare 404. The row
  is stored as `kind = 'followup'` under its parent, and `list` and `export`
  keep it there.
- Additive schema migration: a nullable `thinking_level` column. A 0.6.x
  `tasks.db` upgrades in place.

### Changed

- The default model is now **`gemini-4-hydrogen`** (GA on 2026-11-12, free
  tier), replacing `gemini-3.5-flash-lite`. `GEMCATCH_MODEL` and `--model`
  override it as before.

### Fixed

- `GEMCATCH_BASE_URL` was ignored on the default SDK transport, so a proxy or
  gateway only took effect together with `GEMCATCH_FORCE_REST=1`. Setting it
  now routes every call through REST to that endpoint.

## [0.6.1] - 2026-10-19

### Changed

- Update the Google GenAI SDK to 2.23.0 and refresh its reviewed install-script approval.

## [0.6.0] - 2026-09-24

### Added

- **Research over your own data.** A Deep Research agent could only read the
  public web through gemcatch, while the API has always let it read much more.
  Five new flags on `research` and `batch` open that up, listed under their own
  heading in `--help`. All of them need `--agent`; without it gemcatch exits
  with one line naming the flag and writes nothing.

  - `--attach <path|url>` (repeatable) gives the agent a PDF, CSV or image.
    Local files go inline, in order, while the request stays under the API's
    inline limit (100 MB, or 50 MB once a PDF is in it). The file that would
    cross it, and every one after, is uploaded through the Files API and sent by
    URI. Uploads expire after 48 hours, and a `--plan` run prints when. An https
    URL is sent by reference, its query string masked everywhere but the wire,
    and one without a supported extension is typed from a HEAD request (a
    one-byte GET if HEAD is refused). Unknown types, missing and empty files are refused in one
    line before the spend confirmation, with a hint to export Word files as PDF
    and spreadsheets as CSV. A file that changes size between that check and
    the send is refused too. A `batch` of more than one prompt uploads every
    local file once instead of sending it inline with each prompt.
  - `--mcp <url>` (repeatable) adds a remote MCP server, named after its host
    unless `--mcp-name` says otherwise. `--mcp-header 'Name: value'` and
    `--mcp-allow tool,tool` apply to the `--mcp` before them. Header values
    and URL credentials are masked in the confirmation, `--dry-run`,
    `list --json`, `get --raw` and API errors. A header value can read
    `${VAR}` from the environment at send time, so the token never reaches
    `tasks.db`; a value written out in full is kept there, since a later turn
    has to resend it. On POSIX systems the data directory and the images
    folder are now 0700, and `tasks.db` and each image 0600. A local or
    private address, or credentials over plain http, get a warning.
  - `--file-search <store>` (repeatable) lets the agent search File Search
    stores, all in one `file_search` tool.
  - `--no-web` drops Google Search and URL Context so the agent reads only what
    you gave it. Code Execution stays, because it's how the agent works through a
    CSV and draws a chart. It's refused when nothing else was given to read.
  - `--visualize` sets `agent_config.visualization: "auto"`, alongside
    `collaborative_planning` when `--plan` is also given. Charts in the final
    report are written to the data directory's `images/` folder as
    `<task-id>-<n>.<ext>`, recorded in the store, and listed under the report by
    `get`, `watch` and `digest` and as `images` in `--json`. `export -o` copies
    them next to the export and links them; `rm` and `prune` delete them.

  Once a tool flag is given, the request lists Google Search, URL Context and
  Code Execution alongside the new sources, because an explicit `tools` list
  replaces the agent's defaults. `--attach` on its own sends no `tools` field.
  `refine` and `approve` resend the plan's tools and visualization setting;
  attachments go with the first turn only. `--dry-run` and the spend
  confirmation list the sources above the cost, and `list` gains a SOURCES
  column when a listed task used any of this.
- An unknown `--flag=value` option is reported without its value, which could
  be a token.
- Additive schema migration: `tools_json`, `attachments_json`, `visualization`
  and `images_json`, all nullable. A 0.5.0 `tasks.db` upgrades in place and
  behaves exactly as it did.

### Notes

- A run with none of the new flags sends the same request body, byte for byte,
  as 0.5.0 did, and a result without charts prints the same text.

## [0.5.0] - 2026-09-04

### Added

- **Collaborative planning.** Until now the only agent flow was a blind one-shot
  bet: gemcatch showed a cost band, asked y/N, and fired. The cost band was
  everything you knew before spending, and there was no way to check the agent
  had read the prompt the way you meant it. A 20-line `batch` against
  `deep-research-max` is a $60–$140 command placed sight unseen. The Deep
  Research docs have always documented a second mode for exactly this, and
  gemcatch could not reach it. Now it can:

  - `--plan` on `research` and `batch` submits with
    `agent_config.collaborative_planning: true`, so **the agent returns a
    research plan instead of a report**. Still `background: true`, still stored,
    still collected by the daemon. The row is stored with `kind='plan'`.
  - `gemcatch get <id>` on a plan prints the plan and then the literal next
    command, `Approve with: gemcatch approve 8f3a1c04 · Refine with: gemcatch
    refine 8f3a1c04 "..."`, on stderr, so `get <plan> > plan.md` still captures
    just the plan.
  - `gemcatch refine <id> "<instruction>"` sends the instruction back with
    `previous_interaction_id` and planning still on, and stores the revised plan
    linked to the one it came from, inheriting its agent and tag.
  - `gemcatch approve <id>` is the turn that commits: `previous_interaction_id`
    with `collaborative_planning: false`, stored as `kind='report'` linked to the
    plan. It shows the cost band and asks, honours `--yes` when stdin is not a
    TTY, and honours `--dry-run`.

  **Planning is not cheaper.** The docs give one band per task and do not price a
  planning turn separately, so a planning turn is quoted at the same band and the
  line says so: *"the docs price per task and do not price a planning turn
  separately"*. What you get for it is a look at the plan before you commit to
  the research run, not a discount.
- `gemcatch list` renders a chain indented under its root, in submission order,
  and grows a `KIND` column when a listing contains plans or reports (a store
  with neither keeps the layout it had). `gemcatch export` follows a chain to its
  report and leaves the intermediate plans out unless `--include-plans` is
  passed; the Markdown sections and the JSON rows now name the turn.
- `gemcatch stats` now tallies plan and report turns, and totals the estimated
  spend across the agent turns that were actually billed, from the same
  published bands the guard quotes before each one. A chain bills per turn, so a
  release that turns one submission into three owes the user a running total. It
  is the documented bands applied to what was submitted, not a reading of your
  bill, and it errs toward telling you rather than flattering you: only runs
  that reached the server are priced (a submit that failed before it left the
  machine is counted as an attempt but costs nothing), and an agent with no
  published band totals to `unknown`, never to `$0.00`. A store with no agent
  runs prints neither line.
- Additive schema migration: `collaborative_planning`, `previous_interaction_id`,
  `kind` (defaulting to `'task'`) and `parent_id`. A 0.4.0 `tasks.db` upgrades in
  place, keeps every row, and behaves exactly as it did.

### Fixed

- `approve` and `refine` fail before sending anything when the target is not a
  plan, or is a plan that has not completed. A plan whose interaction the free
  tier has already dropped names the retention window (1 day free, 55 days paid)
  instead of sending a `previous_interaction_id` the server would reject. A plan
  that expires *after* it completed locally gets the same explanation rather
  than a bare 404 for an id the user never typed.
- `--plan` without `--agent` (or with `--model`) is a clean error rather than a
  flag that quietly does nothing: collaborative planning is an agent feature.
- Approving the same plan twice submits a second run rather than silently
  reusing the first, and `list` shows both under their plan.

## [0.4.0] - 2026-08-08

### Added

- **Research agents.** `-a, --agent <id>` on `research` and `batch` submits to a
  Gemini Deep Research agent instead of a model — `interactions.create` is sent
  `agent` *instead of* `model` (they are mutually exclusive, and passing both is
  a clean error). Aliases resolve through one table: `deep-research` →
  `deep-research-preview-04-2026`, `deep-research-max` →
  `deep-research-max-preview-04-2026`; any other value passes through unchanged,
  so a future agent id works without a gemcatch release. Agents *require*
  background execution, which gemcatch has always set — and on the free tier the
  finished report is dropped after 1 day, which is exactly the race the daemon
  exists to win. The agent is recorded per task, shown in `list` (the AGENT
  column appears when a listing contains agent runs) and tallied in `stats`.
- **Spend guard.** Deep Research is documented at $1.00–$3.00 per task and Deep
  Research Max at $3.00–$7.00 (estimates based on preview rates, per the docs,
  and subject to change). Every agent submission prints its band first —
  `batch` prints N × the band as a total — and asks for an interactive `y/N`
  confirmation. When stdin is not a TTY, `--yes` is required and anything else
  is refused before a row is written; declining writes nothing and exits
  non-zero. `--dry-run` (now on `research` too) prints the full projected spend
  and submits nothing.
- **Citations.** Agent runs return citations alongside the report; the docs say
  to review them to verify the sources, so they are persisted (new `citations`
  column, JSON) rather than discarded, printed under the result as a `Sources:`
  list, and carried in `--json` output.
- Result extraction now takes the **final answer-bearing step** — where the
  docs place an agent's completed report (`steps[-1].content[0].text`) and
  where a model run's `model_output` already sits — with a fall-back to the old
  collect-everything behaviour if that step carries no text, so an unexpected
  shape can never silently blank a result. No special-casing on the agent id.
- Additive schema migration: `agent` and `citations` columns. A pre-0.4.0
  `tasks.db` upgrades in place, keeps every row, and reports `agent` as NULL
  for them.

### Changed

- The default model is now **`gemini-3.5-flash-lite`** (GA on 2026-07-21),
  replacing the older `gemini-3.1-flash-lite`. Override with `GEMCATCH_MODEL`
  or `--model` as before.

## [0.3.0] - 2026-07-19

### Added

- `gemcatch export [--tag <t>] [--status <s>] [--format md|json] [-o <file>]` —
  concatenate finished results into one document, each under a heading with its
  prompt, id and date. Markdown by default (or JSON for `jq`), to stdout or a
  file. This is the "gather" step that pairs with `batch`'s "scatter": where
  `get` prints one result at a time, `export` collects a whole tag at once.
- `gemcatch digest --tag <t>` — feed a tag's completed results back through a
  single Gemini call to synthesise one summary. Submits like `research` and
  watches to completion; the summary lands under `<tag>-digest`.
- `GEMCATCH_WATCH_MAX_FAILS` (default 10) — the consecutive-poll-failure bound
  at which `watch` and `batch -w` give up rather than loop forever.

### Fixed

- `research --watch` no longer marks a **successfully submitted, server-running**
  task `failed` when a poll errors during the watch. A transient poll failure (a
  5xx past its retries, a network blip) or an expiry mid-watch would propagate to
  the submit handler and overwrite the status to `failed`, dropping the task from
  the active set so the daemon abandoned it and the result was lost. The watch
  loop now rides out poll errors (retrying on the next interval), and only a
  failed *submit* — a task with no `interaction_id` yet — is ever marked `failed`.
- A wedged or expired interaction no longer keeps a task in flight forever. When a
  poll returns **404** (the free tier drops interactions after 24h, or one was
  deleted), the task is retired locally to `incomplete` with a recorded reason, so
  it leaves the active set and `daemon --exit-when-idle` converges. `watch` and
  `batch -w` additionally stop after `GEMCATCH_WATCH_MAX_FAILS` consecutive poll
  failures (or a stalled batch), with a clear message and a non-zero exit, instead
  of spinning.
- A **completed-but-empty** result is now served from the local cache. `get` and
  `watch` gated the cache hit on the result being truthy, so a task that completed
  with empty text (`''`) skipped the cache, re-polled, and 404'd after 24h — the
  exact loss the daemon exists to prevent. The gate is now on presence
  (`result != null`), not truthiness.
- `prune -d <negative>` (or a non-numeric `--days`) is rejected instead of putting
  the cutoff in the future and deleting **every** finished task. `--days` must now
  be a non-negative number.
- `batch` no longer silently drops a prompt line that starts with `#`. A `#` is a
  comment only when followed by whitespace (`# like this`); a line such as
  `#1 cause of X?` is a real prompt and survives. When comment or blank lines are
  skipped, a one-line count is noted on stderr.
- `watch -i` / `daemon -i` reject a non-positive interval (`-i -5` busy-looped,
  `-i 0` silently fell back to the default). `list -n 0` now returns zero rows
  instead of all of them, and `-n` rejects negatives (which SQLite reads as "no
  limit").
- A second `Ctrl-C` to the daemon now force-exits (130) instead of doing nothing
  while a long paced pass finishes.
- One-shot commands close the SQLite store on exit, so they no longer leave
  `-wal`/`-shm` sidecar files lingering next to `tasks.db`.
- Colour written to **stderr** (the status chatter from `watch`, `daemon` and
  `research -w`) is now keyed to `process.stderr.isTTY`, not stdout's. Redirecting
  one stream no longer strips colour from the other, nor leaks raw ANSI into a
  redirected file.

### Notes

- The default `@google/genai` SDK transport is now covered by the offline suite
  (previously every test forced `GEMCATCH_FORCE_REST=1`): a stubbed client drives
  submit → poll → completed and one unwrapped SDK error, confirming `shape()`
  reads an SDK-shaped response and `friendly()` surfaces Google's real message.
- `GEMCATCH_RPM` pacing is **per process**. Two concurrent `gemcatch` processes
  each keep their own counter and can together exceed the ceiling; run a single
  daemon if the limit must hold. Documented in the README.

## [0.2.0] - 2026-07-19

### Added

- `gemcatch batch <file>` — submit many background tasks from a file in one
  command. One prompt per non-empty line by default (`#` comments and blanks are
  skipped); `--separator <str>` splits the file on a delimiter line so prompts
  can span multiple lines; `-` reads the list from stdin. The whole batch is
  tagged as a unit — `-t/--tag` sets it, otherwise an auto tag `batch-<hex>` is
  generated and printed — so it is collectable with `gemcatch list --tag`.
  Submissions are bounded but concurrent (four at a time, paced by `GEMCATCH_RPM`),
  and a single failed submit is marked `failed` and reported without sinking the
  rest of the batch. Supports `-m/--model`, `-s/--system`, `--dry-run` (parse and
  list, submit nothing), `--json`, and `-w/--watch` (poll the batch to completion,
  then print a combined tally).

## [0.1.1] - 2026-07-19

### Fixed

- REST fallback (`GEMCATCH_FORCE_REST=1`, or when the SDK lacks Interactions)
  no longer prepends the echoed prompt and the model's reasoning to the result.
  A real Interactions response tags each step by type; only `model_output` is
  the answer. The default SDK path was unaffected. Verified live against the API.

### Changed

- Require Node.js 22+. The advertised "20+" was never accurate — `commander@15`
  requires Node `>=22.12`, and Node 20 reached end-of-life. CI now covers 22 and 24.
- Clarified the free-tier wording in the README: `gemini-3.1-flash-lite` is free
  within the free tier's daily quota, then billed at standard rates.

## [0.1.0] - 2026-07-17

First release. Wraps the background execution capability added to the Gemini
Interactions API on [2026-07-07](https://blog.google/innovation-and-ai/technology/developers-tools/expanding-managed-agents-gemini-api/).

### Added

- `gemcatch research "<prompt>"` — submits with `background: true` and exits immediately.
  Reads the prompt from an argument, from `--file`, or from stdin via `-`.
  Supports `--model`, `--system`, `--tag`, `--watch` and `--json`.
- `gemcatch status <id>` — polls the API and prints the current state.
- `gemcatch get <id>` — prints the result if complete, otherwise the current status.
  Completed results are served from SQLite without a network call. `--raw` dumps
  the raw interaction JSON.
- `gemcatch list` — all tasks, newest first. Filters: `--status`, `--tag`, `-n`.
- `gemcatch watch <id>` — polls until the task finishes, then prints the result.
  `--interval` tunes the poll rate. Status chatter goes to stderr so the result
  can be redirected cleanly.
- `gemcatch sync` — refreshes every in-flight task in one pass, four polls at a time.
- `gemcatch daemon` — polls in-flight tasks on a loop (default every 300s) so results
  are cached locally before the free tier drops them at 24h. `--exit-when-idle`
  stops once nothing is left in flight; `--json` emits newline-delimited events.
  Results are committed to SQLite as each poll lands, so an abrupt kill loses
  nothing already collected.
- Request pacing: every API call is held to `GEMCATCH_RPM` requests/minute (default
  15, the free-tier allowance; `0` disables). Capping concurrency alone does not
  cap a rate, which a wide `sync` would otherwise discover the hard way.
- Retries: transient failures (429, 408, 5xx, network errors) get
  `GEMCATCH_MAX_RETRIES` further attempts (default 4) with exponential backoff and
  full jitter, honouring `Retry-After`. A 4xx is surfaced immediately — it will
  fail identically forever, and retrying it only burns the rate limit.
- `gemcatch cancel <id>` — asks the API to stop an in-flight task.
- `gemcatch rm <ids...>` — forgets tasks locally; `--remote` also deletes them server-side.
- `gemcatch prune` — drops finished tasks older than `--days` (default 30). Never
  touches in-flight work. `--dry-run` shows what would go.
- `gemcatch stats` — where the store lives and what's in it.
- Task IDs are 8-character UUID prefixes, and any unique prefix resolves.
- Token usage is recorded per task when the API reports it.
- Colour output on a TTY, honouring `NO_COLOR`.
- Schema migrations: a v1 `tasks.db` upgrades in place without losing rows.
- Offline test suite covering every command against a mock Interactions API.
  No key or network required.

### Notes

Two details in the API differ from what a first reading of the announcement
suggests, and both are handled here:

- The API key must be sent as `x-goog-api-key`. `Authorization: Bearer <key>`
  is rejected with `401 ACCESS_TOKEN_TYPE_UNSUPPORTED`.
- The prompt field is `input` (which accepts a plain string), not `contents`.

Free-tier interactions are retained server-side for 24 hours. Once `gemcatch` has
seen a task complete, the text is cached locally and survives that expiry — but
something has to poll inside that window for it to be seen at all, which is what
`gemcatch daemon` exists to do.

[Unreleased]: https://github.com/Booyaka101/gemcatch/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/Booyaka101/gemcatch/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/Booyaka101/gemcatch/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/Booyaka101/gemcatch/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Booyaka101/gemcatch/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Booyaka101/gemcatch/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Booyaka101/gemcatch/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Booyaka101/gemcatch/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/Booyaka101/gemcatch/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Booyaka101/gemcatch/releases/tag/v0.1.0
