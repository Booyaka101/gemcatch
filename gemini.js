'use strict';

const fs = require('fs');
const path = require('path');
const { isDone, isSuccess, isResumable } = require('./status');
const { isAntigravityAgent, redactText } = require('./sources');

// Free of charge on the Gemini free tier; override per-call with --model.
// gemini-4-hydrogen went GA on 2026-11-12 with 1M context, four thinking levels
// (low, medium, high, xhigh), and native Office/OpenDocument support.
const DEFAULT_MODEL = process.env.GEMCATCH_MODEL || 'gemini-4-hydrogen';

const THINKING_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'minimal']);
// Verified agent_config.model values supported by antigravity-preview-09-2026.
const ANTIGRAVITY_MODELS = Object.freeze([
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-4-neon',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
]);
// Unified 1M-token context window ceiling for Long Decode. Values above
// 65,536 trigger multi-hop generation on the server under background: true.
const MAX_OUTPUT_TOKENS_LIMIT = 1048576;
const LONG_DECODE_THRESHOLD = 65536;

// `minimal` exists only on Gemini 3.x (except 3.8 Flash), while `xhigh` is
// supported only on gemini-4-hydrogen and gemini-4-neon. Thinking levels are a
// generation_config field, which agent runs do not take.
function validateThinkingLevel(level, model, agent) {
  if (level === undefined || level === null) return undefined;
  const bad = (message) => Object.assign(new Error(message), { code: 'BAD_THINKING_LEVEL' });
  if (agent) throw bad('--thinking-level applies to model runs, not --agent runs (the agent picks its own models)');
  if (!THINKING_LEVELS.includes(level)) {
    throw bad(`invalid --thinking-level '${level}' (choose from: low, medium, high, xhigh, or minimal on 3.x models)`);
  }
  const target = model || DEFAULT_MODEL;
  if (level === 'minimal' && (!/^gemini-3([.-]|$)/i.test(target) || /^gemini-3\.8-flash(?:$|-)/i.test(target))) {
    throw bad(`--thinking-level minimal is not supported on ${target} (use low, medium, high, or xhigh)`);
  }
  if (level === 'xhigh' && !/^gemini-4-(?:hydrogen|neon)(?:$|-)/i.test(target)) {
    throw bad(
      `--thinking-level xhigh is not supported on ${target} (use low, medium, or high; xhigh requires gemini-4-hydrogen or gemini-4-neon)`
    );
  }
  return level;
}

function validateAgentModel(agentModel, agent) {
  if (agentModel === undefined || agentModel === null) return undefined;
  const bad = (message) => Object.assign(new Error(message), { code: 'BAD_AGENT_MODEL' });
  if (!agent) throw bad('--agent-model applies to --agent runs, not model runs (use -m/--model)');
  if (!isAntigravityAgent(agent)) {
    throw bad(`--agent-model applies to antigravity agents, not ${agent}`);
  }
  if (!ANTIGRAVITY_MODELS.includes(agentModel)) {
    throw bad(`invalid --agent-model '${agentModel}' (choose from: ${ANTIGRAVITY_MODELS.join(', ')})`);
  }
  return agentModel;
}

function validateMaxOutputTokens(n, agent) {
  if (n === undefined || n === null) return undefined;
  const bad = (message) => Object.assign(new Error(message), { code: 'BAD_MAX_OUTPUT_TOKENS' });
  if (agent) {
    throw bad('--max-output-tokens applies to model runs, not --agent runs (the agent manages its own output budget)');
  }
  let num = n;
  if (typeof n === 'string') {
    const trimmed = n.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw bad(`invalid --max-output-tokens '${n}' (must be an integer between 1 and ${MAX_OUTPUT_TOKENS_LIMIT})`);
    }
    num = Number(trimmed);
  }
  if (typeof num !== 'number' || !Number.isSafeInteger(num) || num < 1 || num > MAX_OUTPUT_TOKENS_LIMIT) {
    throw bad(`invalid --max-output-tokens '${n}' (must be an integer between 1 and ${MAX_OUTPUT_TOKENS_LIMIT})`);
  }
  return num;
}

// --- agents ---------------------------------------------------------------

// The Deep Research agents are reachable ONLY through the Interactions API,
// and only with background execution -- which gemcatch always sets. An agent
// is sent as `agent` on create, INSTEAD of `model`: the two are mutually
// exclusive, and the CLI rejects the combination before anything is written.
//
// This table is the ONE place the full preview ids live. They are preview ids
// and will be superseded; call sites must resolve through here (or pass an
// unknown id straight through, so a future agent works without a release).
const AGENT_ALIASES = Object.freeze({
  'deep-research': 'deep-research-preview-04-2026',
  'deep-research-max': 'deep-research-max-preview-04-2026',
  antigravity: 'antigravity-preview-09-2026',
});

// `agent_config.type` for the config block a collaborative-planning turn sends.
// Both documented Deep Research agents use the same value, and an unknown
// pass-through id is assumed to be one too -- collaborative planning is a Deep
// Research feature, so there is nothing else it could be.
const AGENT_CONFIG_TYPE = 'deep-research';

// Documented per-task price bands, in dollars, keyed by the RESOLVED id.
// The docs' own hedge applies -- "These figures are estimates based on
// preview rates and are subject to change" -- so the spend guard quotes
// them as estimates, never as authoritative.
const AGENT_PRICE_BANDS = Object.freeze({
  'deep-research-preview-04-2026': Object.freeze([1, 3]),
  'deep-research-max-preview-04-2026': Object.freeze([3, 7]),
});

// A known alias resolves to its full preview id; anything else passes through
// unchanged so a new or newer agent id works without a gemcatch release (a
// genuinely bad id fails fast: the API 4xxes, and a 4xx never retries).
function resolveAgent(id) {
  return AGENT_ALIASES[id] || id;
}

// Overridable for tests and for routing via a proxy/gateway.
const REST_BASE =
  process.env.GEMCATCH_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/interactions';
// The Files API shares the Interactions API's version root, with uploads under
// /upload/<version>/files. Derived from REST_BASE so a gateway moves both.
const API_ROOT = REST_BASE.replace(/\/interactions\/?$/, '');

function envNum(name, dflt) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) ? n : dflt;
}

// The free tier allows ~15 requests/minute. Capping *concurrency* does not cap
// a rate, so every outbound call goes through gate() below instead. 0 disables
// it -- paid keys, gateways, and the test suite.
const RPM = envNum('GEMCATCH_RPM', 15);

const MAX_RETRIES = envNum('GEMCATCH_MAX_RETRIES', 4);
const RETRY_BASE_MS = envNum('GEMCATCH_RETRY_BASE_MS', 500);
const RETRY_CEIL_MS = 30000;

const KEY_HELP =
  'Get a free key at https://aistudio.google.com/apikey (no billing required), then:\n' +
  '  $env:GEMINI_API_KEY="..."   (PowerShell)\n' +
  '  export GEMINI_API_KEY=...   (bash)';

function apiKey() {
  const k = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!k) {
    const e = new Error(`GEMINI_API_KEY is not set.\n${KEY_HELP}`);
    e.code = 'NO_KEY';
    throw e;
  }
  return k;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- rate limiting --------------------------------------------------------

let _gateTail = Promise.resolve();
let _lastStart = 0;

// Serialises *permission to start*, not the requests themselves: callers still
// overlap once through. A fresh process starts with _lastStart = 0, so a
// one-shot command is never delayed -- only fan-out (`sync`) and loops
// (`watch`, `daemon`) ever wait here.
function gate() {
  if (RPM <= 0) return Promise.resolve();
  const minGap = 60000 / RPM;
  const turn = _gateTail.then(async () => {
    const wait = _lastStart + minGap - Date.now();
    if (wait > 0) await sleep(wait);
    _lastStart = Date.now();
  });
  _gateTail = turn.catch(() => {});
  return turn;
}

// --- errors ---------------------------------------------------------------

// Google sends Retry-After on some 429/503s. Seconds or an HTTP date.
function retryAfterMs(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get('retry-after');
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

// Google returns either {error:{...}} or [{error:{...}}]; normalise both, and
// attach the fix alongside the diagnosis. Both transports funnel through here,
// so the advice can't drift between the SDK and REST paths.
function apiError(status, body, headers) {
  const node = Array.isArray(body) ? body[0] : body;
  const detail = (node && node.error) || {};
  let msg = detail.message || `HTTP ${status}`;
  if (/API key/i.test(msg)) msg += `\n  ${KEY_HELP}`;
  if (detail.status === 'RESOURCE_EXHAUSTED' || status === 429) {
    msg +=
      '\n  Free-tier rate limit — wait a minute and retry.' +
      '\n  Limits: https://ai.google.dev/gemini-api/docs/rate-limits';
  }
  const e = new Error(msg);
  e.code = 'API_ERROR';
  e.httpStatus = status;
  const ra = retryAfterMs(headers);
  if (ra !== null) e.retryAfterMs = ra;
  return e;
}

// The SDK's own message is a stub ("400 API error occurred: {...}") but it keeps
// Google's real payload on .body as a raw JSON string. Dig the message out and
// run it through apiError so SDK failures read like REST ones.
function friendly(err) {
  if (typeof (err && err.body) === 'string') {
    try {
      const node = JSON.parse(err.body);
      const detail = ((Array.isArray(node) ? node[0] : node) || {}).error;
      if (detail && detail.message) return apiError(err.status || detail.code, { error: detail });
    } catch (_) {
      /* fall through to the original error */
    }
  }
  return err;
}

// --- retry ----------------------------------------------------------------

// Transient by nature: request timeout, rate limit, and the 5xx family. A 4xx
// is a bug in the request (bad key, bad model, unknown id) and will fail
// identically forever, so it is surfaced on the first try.
function retryableStatus(s) {
  return s === 408 || s === 429 || (s >= 500 && s <= 599);
}

function shouldRetry(err) {
  if (!err) return false;
  if (err.code === 'NO_KEY') return false;
  if (err.code === 'NETWORK') return true;
  if (typeof err.httpStatus === 'number') return retryableStatus(err.httpStatus);
  return false;
}

// Full jitter: a batch that trips the limit together must not retry in
// lockstep and trip it again. Retry-After wins when the server sent one.
function backoffMs(attempt, err) {
  if (err && err.retryAfterMs != null) return err.retryAfterMs;
  const ceiling = Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CEIL_MS);
  return Math.round(Math.random() * ceiling);
}

// Every API call in this file goes through here: paced on the way in, retried
// with backoff on the way out.
async function call(fn) {
  for (let attempt = 0; ; attempt += 1) {
    await gate();
    try {
      return await fn();
    } catch (raw) {
      const err = friendly(raw);
      if (attempt >= MAX_RETRIES || !shouldRetry(err)) throw err;
      await sleep(backoffMs(attempt, err));
    }
  }
}

// --- response shaping -----------------------------------------------------

// Depth-first over every object in a response. `citations` subtrees are
// sources *about* the answer, not answer content: an agent step carries them
// alongside its content, and a citation's own title/snippet must not be read as
// answer text, so the walk never enters them. They are collected separately.
function walk(node, visit, skip = (k) => k === 'citations') {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit, skip);
    return;
  }
  visit(node);
  for (const [k, v] of Object.entries(node)) if (!skip(k, v)) walk(v, visit, skip);
}

// output_text is added by the SDK, so REST responses need text pulled from steps.
function collectText(node, acc) {
  walk(node, (n) => {
    if (typeof n.text === 'string' && n.text.trim()) acc.push(n.text);
  });
  return acc;
}

// A REST interaction's `steps` interleaves the echoed prompt and the model's
// internal reasoning with the actual answer, each tagged by `type`:
//   [ {type:'user_input', ...}, {type:'thought', ...}, {type:'model_output', ...} ]
// Collecting text indiscriminately prepends the prompt (and any reasoning) to
// the result, so those step types are skipped.
//
// Both kinds of run put the deliverable in the FINAL answer-bearing step. A
// model run ends [user_input, thought, model_output]; an agent run's steps
// additionally interleave its plan, searches and interim drafts, and the docs
// place the finished report at `interaction.steps[-1].content[0].text`. So one
// rule serves both, with no special-casing on the agent id: take the last step
// that is not user_input/thought. If that step somehow carries no text -- an
// unexpected shape, a renamed type -- fall back to collecting across every
// answer-bearing step, so the failure mode is "too much text", never a
// silently blank result.
const NON_ANSWER_STEP = new Set(['user_input', 'thought']);

function answerSteps(steps) {
  return Array.isArray(steps) ? steps.filter((s) => !(s && NON_ANSWER_STEP.has(s.type))) : [];
}

// On a model Long Decode run, each 64K hop adds another `model_output` step
// so all `model_output` steps must be joined in order. On a Deep Research agent
// run, earlier steps are interim plans and drafts while the finished report is
// in `interaction.steps[-1]`, so multiHop is disabled when isAgent is set.
function textFromSteps(steps, opts) {
  const multiHop = !(opts && opts.multiHop === false);
  const candidates = answerSteps(steps);
  if (!candidates.length) return '';
  if (multiHop) {
    const modelSteps = candidates.filter((s) => s.type === 'model_output');
    if (modelSteps.length) {
      const acc = [];
      for (const step of modelSteps) collectText(step, acc);
      const joined = acc.join('').trim();
      if (joined) return joined;
    }
  }
  const last = collectText(candidates[candidates.length - 1], []).join('\n').trim();
  if (last) return last;
  const acc = [];
  for (const step of candidates) collectText(step, acc);
  return acc.join('\n').trim();
}

// Agent runs carry citations -- the docs explicitly tell users to review them
// to verify the sources -- so they are gathered rather than discarded. The
// walk is shape-agnostic (any `citations` array anywhere in the interaction),
// because the docs do not pin down where they attach; duplicates are dropped.
function collectCitations(node, acc) {
  walk(node, (n) => {
    if (!Array.isArray(n.citations)) return;
    for (const c of n.citations) if (c && typeof c === 'object') acc.push(c);
  }, (k, v) => k === 'citations' && Array.isArray(v));
  return acc;
}

function citationsOf(interaction) {
  const all = collectCitations(interaction, []);
  if (!all.length) return null;
  const seen = new Set();
  const out = [];
  for (const c of all) {
    const key = JSON.stringify(c);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(c);
    }
  }
  return out;
}

function textOf(interaction, opts) {
  const isAgent = Boolean((opts && opts.isAgent) || (interaction && interaction.agent));
  const steps = interaction && interaction.steps;
  // On agent runs, skip SDK-synthesised output_text so interim drafts stay out.
  // On multi-hop model runs, prefer joining all `model_output` steps when >1
  // exist because SDK output_text stops if an intermediate non-thought step appears.
  if (isAgent || answerSteps(steps).filter((s) => s && s.type === 'model_output').length > 1) {
    const fromSteps = textFromSteps(steps, { multiHop: !isAgent });
    if (fromSteps) return fromSteps;
  }
  if (interaction && typeof interaction.output_text === 'string' && interaction.output_text) {
    return interaction.output_text;
  }
  return textFromSteps(steps, { multiHop: !isAgent });
}

// With agent_config.visualization the agent's charts come back as image content
// ({type:'image', data:<base64>, mime_type}) in the same final step as the
// report. Interim drafts can carry images too, so only that step is read.
function imagesOf(interaction) {
  const candidates = answerSteps(interaction && interaction.steps);
  const images = [];
  walk(candidates[candidates.length - 1], (n) => {
    if (n.type === 'image' && typeof n.data === 'string' && n.data) {
      images.push({ data: n.data, mime_type: n.mime_type || 'image/png' });
    }
  });
  return images;
}

function shape(r, opts) {
  return {
    interactionId: r.id,
    status: r.status,
    text: textOf(r, opts),
    images: imagesOf(r),
    citations: citationsOf(r),
    usage: r.usage || null,
    continuationToken: r.continuation_token || null,
    environmentId: r.environment_id || null,
    raw: r,
  };
}

// --- transports -----------------------------------------------------------

let _client;

function sdkClient() {
  // GEMCATCH_FORCE_REST exercises the raw-fetch fallback without uninstalling the
  // SDK, and GEMCATCH_BASE_URL routes all endpoints through REST so any custom
  // proxy/gateway path is honoured verbatim. Checked every call so it always
  // wins over the memo below.
  if (process.env.GEMCATCH_FORCE_REST === '1' || process.env.GEMCATCH_BASE_URL) return null;
  if (_client !== undefined) return _client;
  let GoogleGenAI;
  try {
    ({ GoogleGenAI } = require('@google/genai'));
  } catch (_) {
    _client = null;
    return _client;
  }
  // apiKey() throws before the memo is written, so a missing key keeps
  // reporting itself instead of being cached as "no SDK".
  _client = new GoogleGenAI({ apiKey: apiKey() });
  return _client;
}

function sdkInteractions() {
  const c = sdkClient();
  const i = c && c.interactions;
  // Only use the SDK if background is genuinely first-class here.
  return i && typeof i.create === 'function' && typeof i.get === 'function' ? i : null;
}

function sdkFiles() {
  const c = sdkClient();
  const f = c && c.files;
  return f && typeof f.upload === 'function' && typeof f.get === 'function' ? f : null;
}

function sdkEnvironments() {
  const c = sdkClient();
  const e = c && c.environments;
  return e && e.files && typeof e.files.download === 'function' ? e : null;
}

function environmentResourceName(envId) {
  const clean = String(envId || '').replace(/^\/+|\/+$/g, '');
  if (!clean) throw Object.assign(new Error('environment_id is required'), { code: 'BAD_ENVIRONMENT' });
  return clean.startsWith('environments/') ? clean : `environments/${clean}`;
}

async function fetchChecked(url, init) {
  let res;
  try {
    res = await fetch(url, init);
  } catch (cause) {
    // DNS, connection refused, socket hang-up: worth another go.
    const e = new Error(`network error talking to the API: ${cause.message}`);
    e.code = 'NETWORK';
    throw e;
  }
  if (res.ok) return res;
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch (_) {
      /* surface raw HTTP status via apiError */
    }
  }
  throw apiError(res.status, body, res.headers);
}

async function restRequest(url, init) {
  const res = await fetchChecked(url, init);
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch (_) {
      // A 200 that isn't JSON means something in the middle (proxy, captive
      // portal) answered for the API. Transient often enough to retry.
      const e = new Error(`the API returned a non-JSON response (HTTP ${res.status})`);
      e.code = 'NETWORK';
      throw e;
    }
  }
  return { body: Array.isArray(body) ? body[0] : body, headers: res.headers };
}

async function restBinary(url, init) {
  const res = await fetchChecked(url, init);
  const buffer = Buffer.from(await res.arrayBuffer());
  return { buffer, contentType: res.headers.get('content-type') || null };
}

async function* iterateSseResponse(res) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    throw Object.assign(new Error('API response did not include a readable SSE body'), { code: 'NETWORK' });
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let eventType = '';
  let eventId;
  let dataLines = [];

  function flushEvent() {
    if (!dataLines.length) {
      eventType = '';
      eventId = undefined;
      return null;
    }
    const payload = dataLines.join('\n');
    const type = eventType;
    const id = eventId;
    eventType = '';
    dataLines = [];
    eventId = undefined;
    if (payload === '[DONE]') return null;
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch (cause) {
      throw Object.assign(new Error(`malformed SSE JSON frame: ${cause.message}`), { code: 'NETWORK' });
    }
    const ev = obj && typeof obj === 'object' ? { ...obj } : { data: obj };
    if (!ev.event_type && type) ev.event_type = type;
    if (!ev.event_id && id !== undefined) ev.event_id = id;
    return ev;
  }

  function processLine(rawLine) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') return flushEvent();
    if (line.startsWith(':')) return null;
    const sep = line.indexOf(':');
    const field = sep === -1 ? line : line.slice(0, sep);
    let value = sep === -1 ? '' : line.slice(sep + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventType = value;
    else if (field === 'id') eventId = value;
    else if (field === 'data') dataLines.push(value);
    return null;
  }

  try {
    while (true) {
      const { value, done } = await reader.read();
      buf += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const parsed = processLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (parsed) yield parsed;
      }
      if (done) {
        if (buf.length) {
          const parsed = processLine(buf);
          if (parsed) yield parsed;
        }
        const trailing = flushEvent();
        if (trailing) yield trailing;
        break;
      }
    }
  } finally {
    if (typeof reader.releaseLock === 'function') reader.releaseLock();
  }
}

async function openRestSse(url, init) {
  const res = await fetchChecked(url, init);
  const ctype = res.headers.get('content-type') || '';
  if (!/text\/event-stream/i.test(ctype)) {
    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        throw Object.assign(new Error(`unexpected non-SSE response (${ctype || 'unknown content-type'}): ${cause.message}`), {
          code: 'NETWORK',
        });
      }
    }
    return { _nonStreamJson: Array.isArray(parsed) ? parsed[0] : parsed };
  }
  return iterateSseResponse(res);
}

async function restJson(url, init) {
  return (await restRequest(url, init)).body;
}

// NOTE: the API key goes in x-goog-api-key. `Authorization: Bearer <key>` is
// rejected with 401 ACCESS_TOKEN_TYPE_UNSUPPORTED (it expects an OAuth2 token).
function restHeaders() {
  return { 'x-goog-api-key': apiKey(), 'Content-Type': 'application/json' };
}

// --- operations -----------------------------------------------------------

function redactMsg(msg, tools, attachments) {
  const urls = (attachments || []).map((a) => a.uri).filter(Boolean);
  return redactText(msg, tools, urls);
}

function redactError(err, tools, attachments) {
  err.message = redactMsg(err.message, tools, attachments);
  return err;
}

function buildCreateBody(prompt, opts) {
  const o = opts || {};
  if (o.continuationToken && !o.previousInteractionId) {
    throw new Error('continuationToken requires previousInteractionId');
  }
  // `agent` and `model` are mutually exclusive on create: an agent run is sent
  // with `agent` INSTEAD of `model` (the agent picks its own models). `input`
  // stays a plain string unless files are attached (and is omitted when resuming
  // from a continuation_token), and `background` stays true either way -- agents
  // *require* background execution, which gemcatch has always set.
  const input = o.continuationToken
    ? undefined
    : o.attachments && o.attachments.length
      ? [{ type: 'text', text: prompt }, ...o.attachments]
      : prompt;
  const body = o.agent
    ? { agent: o.agent, ...(input !== undefined ? { input } : {}), background: true }
    : { model: o.model || DEFAULT_MODEL, ...(input !== undefined ? { input } : {}), background: true };
  if (o.systemInstruction) body.system_instruction = o.systemInstruction;
  // An explicit tools list replaces the agent's defaults, so it is sent only
  // when the user named a source; a plain run leaves the field out entirely.
  if (o.tools) body.tools = o.tools;
  const maxOutputTokens = validateMaxOutputTokens(o.maxOutputTokens, o.agent);
  const hasThinking = o.thinkingLevel !== undefined && o.thinkingLevel !== null;
  if (hasThinking) validateThinkingLevel(o.thinkingLevel, body.model, o.agent);
  if (hasThinking || maxOutputTokens !== undefined) {
    body.generation_config = {};
    if (hasThinking) body.generation_config.thinking_level = o.thinkingLevel;
    if (maxOutputTokens !== undefined) body.generation_config.max_output_tokens = maxOutputTokens;
  }
  const agentModel = validateAgentModel(o.agentModel, o.agent);
  if (isAntigravityAgent(o.agent)) {
    if (o.collaborativePlanning !== undefined) {
      throw Object.assign(new Error('--plan applies to Deep Research agents, not antigravity'), { code: 'BAD_FLAG' });
    }
    if (o.visualization) {
      throw Object.assign(new Error('--visualize applies to Deep Research agents, not antigravity'), { code: 'BAD_FLAG' });
    }
    if (o.environment && o.environment !== 'none') body.environment = o.environment;
    else if (o.environment === undefined && !o.continuationToken) body.environment = 'remote';
    if (agentModel) body.agent_config = { type: 'antigravity', model: agentModel };
  } else {
    // collaborative_planning is an `agent_config` field, NOT a top-level one, and
    // the docs send the whole block (type + thinking_summaries) with it. Sent only
    // when a plan turn or visualization is involved -- agent_config is optional
    // otherwise, so an ordinary run keeps making exactly the request it always
    // made. Presence, not truthiness: `false` is the approval turn's real value
    // and must reach the API.
    if (o.collaborativePlanning !== undefined || o.visualization) {
      body.agent_config = { type: AGENT_CONFIG_TYPE };
      if (o.collaborativePlanning !== undefined) {
        body.agent_config.thinking_summaries = 'auto';
        body.agent_config.collaborative_planning = !!o.collaborativePlanning;
      }
      if (o.visualization) body.agent_config.visualization = o.visualization;
    }
    if (o.environment && o.environment !== 'none') body.environment = o.environment;
  }
  // Continues an earlier interaction server-side: the plan or partial decode is
  // already in that conversation, so this turn sends only what changed (plus
  // continuation_token when resuming a requires_continuation hop).
  if (o.previousInteractionId) body.previous_interaction_id = o.previousInteractionId;
  if (o.continuationToken) body.continuation_token = o.continuationToken;
  return body;
}

async function submit(prompt, opts) {
  const o = opts || {};
  const body = buildCreateBody(prompt, o);
  let r;
  try {
    r = await call(() => {
      const api = sdkInteractions();
      return api
        ? api.create(body)
        : restJson(REST_BASE, { method: 'POST', headers: restHeaders(), body: JSON.stringify(body) });
    });
  } catch (err) {
    // A 400 can quote the request back; MCP header values are credentials.
    throw redactError(err, o.tools, o.attachments);
  }
  return shape(r, { isAgent: !!o.agent });
}

const MAX_EMPTY_RECONNECTS = envNum('GEMCATCH_MAX_STREAM_RECONNECTS', 5);

function assembleStreamInteraction(base, stepsByIndex, extras) {
  const ordered = [...stepsByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, step]) => {
      const content = Array.isArray(step.content) ? [...step.content] : [];
      if (step._chunks && step._chunks.length) {
        content.unshift({ type: 'text', text: step._chunks.join('') });
      }
      const out = { ...step, content };
      delete out._chunks;
      if (!out.citations || !out.citations.length) delete out.citations;
      return out;
    });
  const baseObj = base && typeof base === 'object' ? base : {};
  let steps = Array.isArray(baseObj.steps) && baseObj.steps.length ? baseObj.steps : ordered;
  // Preserve streamed delta images if interaction.completed carried summary steps without image blocks.
  if (steps === baseObj.steps && ordered.length && !imagesOf({ steps }).length && imagesOf({ steps: ordered }).length) {
    const streamedImages = imagesOf({ steps: ordered });
    steps = steps.map((s, i) =>
      i === steps.length - 1
        ? { ...s, content: [...(Array.isArray(s.content) ? s.content : []), ...streamedImages.map((img) => ({ type: 'image', ...img }))] }
        : s
    );
  }
  return {
    ...baseObj,
    id: baseObj.id || extras.interactionId,
    ...(extras.agent ? { agent: baseObj.agent || extras.agent } : {}),
    ...(extras.environmentId && !baseObj.environment_id ? { environment_id: extras.environmentId } : {}),
    ...(extras.continuationToken && !baseObj.continuation_token ? { continuation_token: extras.continuationToken } : {}),
    ...(extras.usage && !baseObj.usage ? { usage: extras.usage } : {}),
    ...(steps.length ? { steps } : {}),
  };
}

function deltaThoughtText(delta) {
  if (!delta || typeof delta !== 'object') return '';
  if (delta.content && typeof delta.content.text === 'string') return delta.content.text;
  if (typeof delta.thought === 'string') return delta.thought;
  if (typeof delta.text === 'string') return delta.text;
  if (typeof delta.summary === 'string') return delta.summary;
  return '';
}

async function openResumeStream(interactionId, lastEventId) {
  const api = sdkInteractions();
  if (api) {
    const params = { stream: true };
    if (lastEventId) params.last_event_id = lastEventId;
    return api.get(interactionId, params);
  }
  const qs = new URLSearchParams({ stream: 'true' });
  if (lastEventId) qs.set('last_event_id', lastEventId);
  return openRestSse(`${REST_BASE}/${encodeURIComponent(interactionId)}?${qs.toString()}`, {
    method: 'GET',
    headers: { 'x-goog-api-key': apiKey(), Accept: 'text/event-stream' },
  });
}

async function consumeResumableStream({ body, interactionId, lastEventId, isAgent, agent, tools, attachments, hooks }) {
  const h = hooks || {};
  let currentId = interactionId || null;
  let cursor = lastEventId || null;
  let agentName = agent || null;
  let agentFlag = Boolean(isAgent || agentName);
  let environmentId = null;
  let usage = null;
  let continuationToken = null;
  let latestStatus = null;
  let createdNotified = Boolean(currentId);
  let emptyPasses = 0;
  const stepsByIndex = new Map();

  for (;;) {
    let sawEventInPass = false;
    let streamError = null;
    let terminalResult = null;

    let stream;
    try {
      stream = await call(() => {
        if (!currentId && body) {
          const api = sdkInteractions();
          const streamBody = { ...body, stream: true };
          return api
            ? api.create(streamBody)
            : openRestSse(REST_BASE, {
                method: 'POST',
                headers: { ...restHeaders(), Accept: 'text/event-stream' },
                body: JSON.stringify(streamBody),
              });
        }
        return openResumeStream(currentId, cursor);
      });
    } catch (err) {
      throw redactError(err, tools, attachments);
    }

    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
      const obj = stream && stream._nonStreamJson ? stream._nonStreamJson : stream;
      const shaped = shape(obj || {}, { isAgent: agentFlag });
      if (shaped.interactionId) {
        currentId = shaped.interactionId;
        if (shaped.environmentId) environmentId = shaped.environmentId;
        if (h.onCreated && !createdNotified) {
          createdNotified = true;
          h.onCreated({
            interactionId: currentId,
            status: shaped.status || 'in_progress',
            environmentId,
            lastEventId: cursor,
          });
        }
      }
      if (isDone(shaped.status)) return { ...shaped, lastEventId: cursor };
      return { ...shaped, fallbackToPoll: true, lastEventId: cursor };
    }

    try {
      for await (const ev of stream) {
        if (!ev || typeof ev !== 'object') continue;
        sawEventInPass = true;
        if (ev.event_id) {
          cursor = ev.event_id;
          if (h.onEventId) h.onEventId(cursor);
        }

        const type = ev.event_type;
        if (type === 'interaction.created') {
          const inter = ev.interaction || {};
          if (inter.id) currentId = inter.id;
          if (inter.agent) {
            agentName = inter.agent;
            agentFlag = true;
          }
          if (inter.environment_id) environmentId = inter.environment_id;
          latestStatus = inter.status || latestStatus || 'in_progress';
          if (h.onCreated && currentId && !createdNotified) {
            createdNotified = true;
            h.onCreated({
              interactionId: currentId,
              status: latestStatus,
              environmentId,
              lastEventId: cursor,
            });
          }
          if (isDone(latestStatus)) {
            terminalResult = shape(
              assembleStreamInteraction(inter, stepsByIndex, {
                interactionId: currentId,
                agent: agentName,
                environmentId,
                continuationToken,
                usage,
              }),
              { isAgent: agentFlag }
            );
            break;
          }
        } else if (type === 'interaction.status_update') {
          if (ev.interaction_id && !currentId) currentId = ev.interaction_id;
          if (ev.continuation_token) continuationToken = ev.continuation_token;
          if (ev.usage) usage = ev.usage;
          if (ev.status) latestStatus = ev.status;
          if (h.onStatus) {
            h.onStatus(ev.status, {
              interactionId: currentId,
              continuationToken,
              usage,
              lastEventId: cursor,
            });
          }
        } else if (type === 'step.start') {
          const idx = typeof ev.index === 'number' ? ev.index : stepsByIndex.size;
          const step = ev.step && typeof ev.step === 'object' ? { ...ev.step } : {};
          const existing = stepsByIndex.get(idx) || { content: [], _chunks: [], citations: [] };
          const content = Array.isArray(step.content) ? [...existing.content, ...step.content] : existing.content;
          const citations = Array.isArray(step.citations) ? [...existing.citations, ...step.citations] : existing.citations;
          stepsByIndex.set(idx, { ...existing, ...step, content, citations, _chunks: existing._chunks });
          if (step.type === 'thought') {
            const initText = collectText(step, []).join('').trim();
            if (initText && h.onThought) h.onThought(initText, 'thought');
          } else if (h.onStep) {
            h.onStep(step, idx);
          }
        } else if (type === 'step.delta') {
          const idx = typeof ev.index === 'number' ? ev.index : Math.max(0, stepsByIndex.size - 1);
          const step = stepsByIndex.get(idx) || { type: 'model_output', content: [], _chunks: [], citations: [] };
          stepsByIndex.set(idx, step);
          const d = ev.delta || {};
          if (d.type === 'thought' || d.type === 'thought_summary') {
            const thoughtText = deltaThoughtText(d);
            if (thoughtText && h.onThought) h.onThought(thoughtText, d.type);
          } else if (d.type === 'text') {
            const textChunk =
              typeof d.text === 'string'
                ? d.text
                : d.content && typeof d.content.text === 'string'
                  ? d.content.text
                  : '';
            if (textChunk) {
              step._chunks.push(textChunk);
              if (h.onText) h.onText(textChunk, idx);
            }
          } else if (d.type === 'image' && typeof d.data === 'string' && d.data) {
            step.content.push({ type: 'image', data: d.data, mime_type: d.mime_type || 'image/png' });
          }
          if (Array.isArray(d.citations)) step.citations.push(...d.citations);
          if (Array.isArray(ev.citations)) step.citations.push(...ev.citations);
        } else if (type === 'step.stop') {
          if (ev.usage) usage = ev.usage;
          if (ev.step_usage && !usage) usage = ev.step_usage;
        } else if (type === 'interaction.completed') {
          const inter = ev.interaction || {};
          if (inter.id) currentId = inter.id;
          if (inter.environment_id) environmentId = inter.environment_id;
          if (inter.usage) usage = inter.usage;
          if (inter.continuation_token) continuationToken = inter.continuation_token;
          const assembled = assembleStreamInteraction(
            { ...inter, status: inter.status || 'completed' },
            stepsByIndex,
            { interactionId: currentId, agent: agentName, environmentId, continuationToken, usage }
          );
          terminalResult = shape(assembled, { isAgent: agentFlag });
          break;
        } else if (type === 'interaction.error' || type === 'error') {
          const errNode =
            ev.error && typeof ev.error === 'object'
              ? { ...ev.error }
              : { message: ev.message || (typeof ev.error === 'string' ? ev.error : 'Interaction stream error') };
          if (errNode.message) errNode.message = redactMsg(errNode.message, tools, attachments);
          const codeNum = Number(errNode.code);
          const inter = ev.interaction || {};
          const isExplicitInteractionFailure =
            type === 'interaction.error' ||
            isDone(inter.status) ||
            (Number.isFinite(codeNum) && !retryableStatus(codeNum));
          if (!currentId) {
            throw redactError(apiError(Number.isFinite(codeNum) ? codeNum : 500, { error: errNode }), tools, attachments);
          }
          if (isExplicitInteractionFailure) {
            const failedRaw = {
              ...inter,
              id: currentId,
              status: inter.status || 'failed',
              error: errNode,
              ...(environmentId && !inter.environment_id ? { environment_id: environmentId } : {}),
            };
            terminalResult = shape(failedRaw, { isAgent: agentFlag });
            break;
          }
          streamError = redactError(apiError(Number.isFinite(codeNum) ? codeNum : 503, { error: errNode }), tools, attachments);
          break;
        }
      }
    } catch (rawErr) {
      const err = redactError(friendly(rawErr), tools, attachments);
      if (!currentId) throw err;
      if (err && typeof err.httpStatus === 'number' && !retryableStatus(err.httpStatus)) throw err;
      streamError = err;
    }

    if (terminalResult) return { ...terminalResult, lastEventId: cursor };

    if (!currentId) {
      throw Object.assign(new Error('stream closed before an interaction id was returned'), { code: 'NETWORK' });
    }

    // Stream closed prematurely or hit a transient error: poll authoritative
    // server state before deciding whether to finish or reconnect with last_event_id.
    const polled = await poll(currentId, { isAgent: agentFlag });
    if (polled.environmentId) environmentId = polled.environmentId;
    if (isDone(polled.status)) {
      const merged = polled.text || polled.images.length
        ? polled
        : shape(
            assembleStreamInteraction(polled.raw, stepsByIndex, {
              interactionId: currentId,
              agent: agentName,
              environmentId,
              continuationToken: polled.continuationToken || continuationToken,
              usage: polled.usage || usage,
            }),
            { isAgent: agentFlag }
          );
      return { ...merged, lastEventId: cursor };
    }

    emptyPasses = sawEventInPass ? 0 : emptyPasses + 1;
    if (emptyPasses >= MAX_EMPTY_RECONNECTS) {
      throw streamError || Object.assign(new Error('stream disconnected repeatedly without progress'), { code: 'NETWORK' });
    }
    if (h.onReconnect) {
      h.onReconnect({ interactionId: currentId, lastEventId: cursor, status: polled.status });
    }
    if (!sawEventInPass) {
      await sleep(backoffMs(emptyPasses - 1, streamError));
    }
  }
}

async function submitStream(prompt, opts, hooks) {
  const o = opts || {};
  const body = buildCreateBody(prompt, o);
  return consumeResumableStream({
    body,
    isAgent: Boolean(o.agent),
    agent: o.agent || null,
    tools: o.tools,
    attachments: o.attachments,
    hooks,
  });
}

async function watchStream(interactionId, opts, hooks) {
  const o = opts || {};
  return consumeResumableStream({
    interactionId,
    lastEventId: o.lastEventId || null,
    isAgent: Boolean(o.isAgent),
    agent: o.agent || null,
    tools: o.tools,
    hooks,
  });
}

// Google's resumable upload, in its single-request form: start a session, then
// send every byte and finalize in one go. Returns the File resource.
async function restUpload(filePath, mime) {
  const blob = await fs.openAsBlob(filePath, { type: mime });
  const root = new URL(API_ROOT);
  const start = await restRequest(`${root.origin}/upload${root.pathname.replace(/\/$/, '')}/files`, {
    method: 'POST',
    headers: {
      ...restHeaders(),
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(blob.size),
      'X-Goog-Upload-Header-Content-Type': mime,
    },
    body: JSON.stringify({ file: { display_name: path.basename(filePath) } }),
  });
  const session = start.headers.get('x-goog-upload-url');
  if (!session) {
    const e = new Error('the Files API did not return an upload URL');
    e.code = 'NETWORK';
    throw e;
  }
  const done = await restJson(session, {
    method: 'POST',
    headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    body: blob,
  });
  return (done && done.file) || done;
}

const UPLOAD_POLL_MS = envNum('GEMCATCH_UPLOAD_POLL_MS', 2000);
const UPLOAD_WAIT_MS = 10 * 60 * 1000;

// Uploads a local file through the Files API and waits until it can be used.
// Resolves to {uri, expiresAt} (ms since epoch; Google keeps files 48 hours).
async function upload(filePath, mime) {
  let file = await call(() => {
    const files = sdkFiles();
    return files
      ? files.upload({ file: filePath, config: { mimeType: mime, displayName: path.basename(filePath) } })
      : restUpload(filePath, mime);
  });
  const failed = (why) => Object.assign(new Error(`upload of ${path.basename(filePath)} failed: ${why}`), { code: 'UPLOAD_FAILED' });
  const deadline = Date.now() + UPLOAD_WAIT_MS;
  while (file && file.state === 'PROCESSING') {
    if (Date.now() > deadline) throw failed(`still processing after ${UPLOAD_WAIT_MS / 60000} minutes`);
    await sleep(UPLOAD_POLL_MS);
    const name = file.name;
    file = await call(() => {
      const files = sdkFiles();
      return files ? files.get({ name }) : restJson(`${API_ROOT}/${name}`, { method: 'GET', headers: restHeaders() });
    });
  }
  if (!file || !file.uri || file.state === 'FAILED') {
    throw failed((file && file.error && file.error.message) || 'no usable file came back');
  }
  return { uri: file.uri, expiresAt: Date.parse(file.expirationTime) || null };
}

async function poll(interactionId, opts) {
  const r = await call(() => {
    const api = sdkInteractions();
    return api
      ? api.get(interactionId)
      : restJson(`${REST_BASE}/${encodeURIComponent(interactionId)}`, {
          method: 'GET',
          headers: restHeaders(),
        });
  });
  return shape(r, opts);
}

async function cancel(interactionId, opts) {
  const r = await call(() => {
    const api = sdkInteractions();
    return api
      ? api.cancel(interactionId)
      : restJson(`${REST_BASE}/${encodeURIComponent(interactionId)}:cancel`, {
          method: 'POST',
          headers: restHeaders(),
        });
  });
  return shape(r, opts);
}

async function remove(interactionId) {
  await call(() => {
    const api = sdkInteractions();
    if (api) return api.delete(interactionId);
    return restJson(`${REST_BASE}/${encodeURIComponent(interactionId)}`, {
      method: 'DELETE',
      headers: restHeaders(),
    });
  });
  return true;
}

// Download a single file or a .tar directory snapshot from a remote agent
// sandbox via the non-deprecated Environment Files endpoint:
// GET /v1beta/environments/{envId}/files[/{path}]?alt=media[&recursive=true].
async function downloadEnvironmentFiles(envId, opts) {
  const o = opts || {};
  const envName = environmentResourceName(envId);
  const cleanPath = String(o.path || '').replace(/^\/+|\/+$/g, '');
  const recursive = Boolean(o.recursive);

  return call(async () => {
    const envs = sdkEnvironments();
    // @google/genai hardcodes alt=media without forwarding `recursive`
    // and requires a non-empty relative path; use REST when listing root or recursive.
    if (envs && !recursive && cleanPath) {
      const data = await envs.files.download({ environment: envName, path: cleanPath });
      return { buffer: Buffer.isBuffer(data) ? data : Buffer.from(data), contentType: null };
    }
    const encodedPath = cleanPath
      ? '/' + cleanPath.split('/').filter(Boolean).map(encodeURIComponent).join('/')
      : '';
    const qs = new URLSearchParams({ alt: 'media' });
    if (recursive) qs.set('recursive', 'true');
    return restBinary(`${API_ROOT}/${envName}/files${encodedPath}?${qs.toString()}`, {
      method: 'GET',
      headers: { 'x-goog-api-key': apiKey() },
    });
  });
}

module.exports = {
  DEFAULT_MODEL,
  THINKING_LEVELS,
  ANTIGRAVITY_MODELS,
  MAX_OUTPUT_TOKENS_LIMIT,
  LONG_DECODE_THRESHOLD,
  validateThinkingLevel,
  validateMaxOutputTokens,
  validateAgentModel,
  REST_BASE,
  RPM,
  MAX_RETRIES,
  AGENT_ALIASES,
  AGENT_PRICE_BANDS,
  AGENT_CONFIG_TYPE,
  resolveAgent,
  isAntigravityAgent,
  environmentResourceName,
  submit,
  submitStream,
  watchStream,
  downloadEnvironmentFiles,
  upload,
  poll,
  cancel,
  remove,
  apiKey,
  textOf,
  textFromSteps,
  collectText,
  citationsOf,
  // Exported for the suite: the retry policy is behaviour worth pinning.
  shouldRetry,
  // Re-exported so callers need only one require.
  isDone,
  isSuccess,
  isResumable,
};
