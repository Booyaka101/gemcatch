# Contributing

Thanks for considering it. This is a small tool with a deliberately small surface — that's a feature, and the bar for adding to it is "does this help someone get a background result back."

## Getting set up

```bash
git clone https://github.com/Booyaka101/gemcatch
cd gemcatch
npm install
npm test
```

You need Node.js 22+. **You do not need an API key to develop or run the tests** — the suite runs the real CLI against a mock Interactions API on localhost, so it costs nothing and works offline.

To try it for real, get a free key at <https://aistudio.google.com/apikey> (no billing account required) and:

```bash
export GEMINI_API_KEY=...
node index.js research "does this thing work"
```

Point `GEMCATCH_HOME` somewhere disposable while hacking so you don't pollute your real `~/.gemcatch`:

```bash
export GEMCATCH_HOME=/tmp/gemcatch-dev
```

## Layout

| File | Holds |
| --- | --- |
| `index.js` | CLI wiring, command actions, the daemon loop, output formatting. |
| `gemini.js` | Everything that talks to the Interactions API: both transports, pacing, retries. |
| `db.js` | SQLite store and schema migrations. |
| `sources.js` | Attachments (Office, OpenDocument, PDF, CSV, images), page/spreadsheet slicing, agent tools, MCP headers and masking, and inline/upload planning. No API calls except the HEAD (or one-byte GET) that types an extensionless URL. |
| `status.js` | The interaction lifecycle states, shared by the other modules. |
| `test-offline.js` | The whole suite: mock API + real CLI as a subprocess. |

## Things worth knowing before you change the API layer

These are all load-bearing and were each learned the hard way:

- **The API key goes in the `x-goog-api-key` header.** `Authorization: Bearer <key>` returns `401 ACCESS_TOKEN_TYPE_UNSUPPORTED` — that endpoint wants an OAuth2 token, not an API key.
- **The prompt field is `input`, not `contents`.** It accepts a plain string, or a list of content blocks, which is how attachments travel: `[{type: 'text', text: prompt}, ...files]`. A run without attachments keeps sending the string.
- **`output_text` is synthesised by the SDK.** Raw REST responses don't have it; the text has to be pulled out of `steps`. That's what `collectText` is for, and why the tests run through the REST path.
- **The SDK's error `.message` is a useless stub** (`400 API error occurred: {"httpMeta":{...}}`). The real payload is on `.body` as a JSON string. `friendly()` unwraps it.
- **Both transports funnel through `apiError()`** so guidance can't drift between them.
- **Every call goes through `call()`**, which paces it (`gate()`) and retries it. Add a new API operation and it must too, or it silently escapes both.
- **Concurrency is not a rate.** `mapLimit` in `index.js` bounds how many polls are open at once; `GEMCATCH_RPM` in `gemini.js` is what actually keeps a wide fan-out inside the free tier's requests-per-minute allowance. They are different limits and both matter.
- **Only transient failures retry.** 408/429/5xx and network errors, never 4xx: a bad key or bad model id fails the same way forever, so retrying it just spends the user's quota to reach the identical error. `shouldRetry()` is the one place that decides, and it's pinned by a test.
- **`agent` replaces `model` on create — they are mutually exclusive.** An agent run is submitted with `agent` and no `model`; the CLI rejects the combination before anything is written. The full preview agent ids live in ONE table (`AGENT_ALIASES` in `gemini.js`) — never hardcode them at a call site, they will be superseded.
- **An agent's report is in the FINAL step, while model Long Decode runs span multiple `model_output` steps.** Deep Research agents put interim plans and drafts in earlier `model_output` steps and the finished report in `steps[-1]`, so `textOf` and `textFromSteps` disable multi-hop joining when `isAgent` or `interaction.agent` is set (and prefer step extraction over SDK-synthesized `output_text` so interim drafts cannot leak). Model runs default `multiHop` to `true`, joining every `model_output` step in order so multi-hop Long Decode outputs are never truncated on the REST path.
- **`queued` is active; `requires_continuation` is resumable.** `queued` stays in `ACTIVE` so `sync`, `watch`, and `daemon` keep polling it. `requires_continuation` stops polling the paused interaction, saves `continuation_token` and partial `result` (never `error`), and resumes as a `continuation` child row via `previous_interaction_id` + `continuation_token` with `input` omitted.
- **Agent submissions cost dollars per task, so the spend guard is load-bearing.** Any new path that reaches `gemini.submit` with an agent must go through `confirmSpend()` first, *before* any row is written — a declined confirmation must leave the store untouched. `GEMCATCH_ASSUME_TTY=1` is the test hook that lets the suite drive the interactive y/N branch through a pipe. This includes `refine` and `approve`: a planning turn is a task and is billed as one.
- **`collaborative_planning` is an `agent_config` field, not a top-level one**, and the docs send the whole block (`type`, `thinking_summaries`, `collaborative_planning`) with it. `agent_config` is optional otherwise, so `submit()` only builds it when a plan turn is involved — an ordinary run must keep making byte-for-byte the request it always made. The flag is checked for *presence*, not truthiness: `false` is the approval turn's real value and has to reach the API.
- **The docs do not price a planning turn separately.** There is one band per task, full stop. Never print or imply that planning is cheaper — the value on offer is seeing the plan before committing to the run. `PLAN_NOTE` in `index.js` is the sentence that says so and it goes out with every planning quote.
- **A plan chain is stored locally, not just referenced by id.** The Interactions API keeps interactions for 1 day on the free tier, so `previous_interaction_id` is a wasting asset: the chain lives in `parent_id`/`kind` in SQLite and the interaction id is only what the *next* turn needs. `approve` refuses a plan that has been retired to `incomplete` by the 404 path, and rewrites a live 404 into the same explanation, rather than sending an id the server will reject.
- **An explicit `tools` list replaces the agent's defaults.** With no `tools` field the agent has Google Search, URL Context and Code Execution. So `buildTools()` returns `undefined` when no tool flag was given (a plain run must not grow a `tools` field), and lists the defaults back in when one was. `--no-web` removes the two web tools and keeps Code Execution, which never sends an empty list.
- **MCP header values and URL credentials are secrets.** Anything that prints or stores text derived from a request or response goes through `redactTools()` or `redactText()` first, and that includes API errors, which can quote the request back. The one place they're kept in clear is `tools_json`, because a later turn has to resend them. A `${VAR}` header value is stored as written and expanded by `withEnv()` right before each send, so every path that submits tools must go through it. Shown URLs go through `shownUrl()`, which hides the user, password, query and fragment, so a signed `--attach` URL is stored masked too. Later text about a task goes through `redactFor()` in `index.js`, which masks any URL naming the same resource as a stored attachment.
- **The inline limit is per request, not per file.** 100 MB of base64, or 50 MB once a PDF is inline. `planAttachments()` fills it in order and sends everything after the first file that doesn't fit through the Files API. It reads no file content, so a bad `--attach` fails before the spend confirmation, and `materialize()` refuses a file whose size changed since. It leaves 1 MB of headroom for the prompt, and a multi-prompt `batch` turns every inline file into an upload with `uploadAll()`, since inline bytes are resent per prompt.
- **Uploads happen after the spend is confirmed and before the row is written.** A declined confirmation uploads nothing, and a failed upload leaves no row.
- **Slicing rides on the document block, not the request.** `--pages`, `--sheet` and `--cells` become `processing: {type: 'static', page_options | spreadsheet_options}` on that one attachment, and `buildProcessing()` refuses a slice that does not fit the file's MIME type before anything is read or uploaded. A file without a slice sends no `processing` key at all.
- **`thinking_level` and `max_output_tokens` live in `generation_config`, which only model runs take.** `submit()` adds `generation_config` only when one or both are given, so a plain run keeps its request body unchanged. `validateThinkingLevel()` knows which models accept `minimal`, and `validateMaxOutputTokens()` enforces integer `1..1048576`.
- **A follow-up is a model turn on top of any finished interaction.** `followup` sends `model` plus `previous_interaction_id`, never `agent`, so it is not spend-guarded and is not priced in `stats`. It refuses a plan nobody approved, since there is no report to ask about yet.

## Tests

```bash
npm test
```

Every command is covered end-to-end by spawning the actual CLI against a mock server. If you add a command, add a case — the suite is one file and reads top to bottom.

Two rules that keep it honest:

- **The mock must stay faithful to the real API's shape.** If you find real behaviour that contradicts the mock, fix the mock, and say so in the PR.
- **Nothing in the suite may touch the network or need a key.** A contributor without a key should be able to run the whole thing.

## Pull requests

- Keep the style of the surrounding code. No linter is enforced; just match what's there.
- One concern per PR.
- Update `README.md` if you change behaviour, and add a `CHANGELOG.md` entry under "Unreleased".
- Say what you actually verified. "Tests pass" and "I ran it against a live key" are different claims, and both are useful — just don't blur them.

## Reporting bugs

Open an issue with what you ran, what happened, and what you expected. `gemcatch stats` and your Node version help. **Never paste your API key** — including in log output.
