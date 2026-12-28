'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isDone, isSuccess, isResumable } = require('./status');
const { isAntigravityAgent, redactText } = require('./sources');
const tar = require('./tar');

// Free of charge on the Gemini free tier; override per-call with --model.
// gemini-helium went GA on 2026-12-18 with unified 1M context, five thinking
// levels (minimal, low, medium, high, xhigh), and >40% fewer output tokens at
// the same $1.50/$7.50 list price.
const DEFAULT_MODEL = process.env.GEMCATCH_MODEL || 'gemini-helium';

const THINKING_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh']);
// Verified Gemini API inference service tiers for CreateModelInteraction.
// 'flex' is 50% off standard paid rates (paid-tier only); 'priority' is 1.8x
// standard paid rates and may gracefully downgrade to 'standard' (indicated via
// the x-gemini-service-tier response header).
const SERVICE_TIERS = Object.freeze(['standard', 'flex', 'priority']);
const SERVICE_TIER_MULTIPLIERS = Object.freeze({
  standard: 1,
  flex: 0.5,
  priority: 1.8,
});
const DEFAULT_SERVICE_TIER = process.env.GEMCATCH_SERVICE_TIER
  ? String(process.env.GEMCATCH_SERVICE_TIER).trim().toLowerCase()
  : undefined;

// Verified agent_config.model values supported by antigravity-preview-09-2026.
// gemini-4-argon was deprecated on 2026-12-15 and maps to gemini-4-carbon.
const ANTIGRAVITY_MODELS = Object.freeze([
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
]);
const DEFAULT_ANTIGRAVITY_MODEL = ANTIGRAVITY_MODELS[0];
const DEPRECATED_AGENT_MODELS = Object.freeze({
  'gemini-4-argon': Object.freeze({ replacement: 'gemini-4-carbon', deprecatedOn: '2026-12-15' }),
});

// Verified standard paid-tier token pricing (USD per 1M tokens).
const FLASH_2026_PRICE = Object.freeze({ input: 0.75, output: 3.75, cached: 0.075, freeTier: true });
const FLASH_2027_PRICE = Object.freeze({ input: 1.5, output: 7.5, cached: 0.15, freeTier: true });
const FLASH_2027_EFFECTIVE_MS = Date.parse('2027-01-01T00:00:00Z');

const MODEL_TOKEN_PRICES = Object.freeze({
  'gemini-helium': Object.freeze({ input: 1.5, output: 7.5, cached: 0.075, freeTier: true }),
  'gemini-4-carbon': Object.freeze({ input: 4.0, output: 20.0, cached: 0.2, freeTier: false }),
  'gemini-4-neon': Object.freeze({ input: 3.0, output: 15.0, cached: 0.15, freeTier: false }),
  'gemini-4-hydrogen': Object.freeze({ input: 1.5, output: 7.5, cached: 0.075, freeTier: true }),
  'gemini-3.8-flash': Object.freeze({ ...FLASH_2026_PRICE, effective2027: FLASH_2027_PRICE }),
  'gemini-3.6-flash': Object.freeze({ ...FLASH_2026_PRICE, effective2027: FLASH_2027_PRICE }),
  'gemini-3.5-flash-lite': Object.freeze({ input: 0.3, output: 2.5, cached: 0.03, freeTier: true }),
});

const USAGE_FIELD_GROUPS = {
  input: ['total_input_tokens', 'input_tokens', 'prompt_token_count', 'promptTokenCount'],
  output: ['total_output_tokens', 'output_tokens', 'candidates_token_count', 'candidatesTokenCount'],
  thought: ['total_thought_tokens', 'thought_tokens', 'thoughts_token_count', 'thoughtsTokenCount'],
  cached: ['total_cached_tokens', 'cached_tokens', 'cached_content_token_count', 'cachedContentTokenCount'],
  total: ['total_tokens', 'totalTokenCount'],
};

function resolveModelId(modelId) {
  if (typeof modelId !== 'string') return '';
  const clean = modelId.trim().replace(/^models\//i, '').toLowerCase();
  const dep = DEPRECATED_AGENT_MODELS[clean];
  return dep ? dep.replacement : clean;
}

function normalizeServiceTier(tier) {
  if (tier === undefined || tier === null) return undefined;
  const norm = String(tier).trim().toLowerCase();
  return norm || undefined;
}

function effectiveServiceTier(row) {
  if (!row || typeof row !== 'object') return 'standard';
  return (
    normalizeServiceTier(row.observed_service_tier || row.observedServiceTier || row.service_tier || row.serviceTier) ||
    'standard'
  );
}

function modelTokenPrice(modelId, asOfDate, serviceTier) {
  const resolved = resolveModelId(modelId);
  const entry = resolved ? MODEL_TOKEN_PRICES[resolved] : null;
  if (!entry) return null;
  const ts =
    asOfDate == null
      ? Date.now()
      : asOfDate instanceof Date
        ? asOfDate.getTime()
        : typeof asOfDate === 'number'
          ? asOfDate
          : Date.parse(String(asOfDate));
  const at = Number.isFinite(ts) ? ts : Date.now();
  const base = entry.effective2027 && at >= FLASH_2027_EFFECTIVE_MS ? entry.effective2027 : entry;
  const resolvedTier = normalizeServiceTier(serviceTier) || 'standard';
  const mult = SERVICE_TIER_MULTIPLIERS[resolvedTier] ?? 1;
  return {
    model: resolved,
    serviceTier: resolvedTier,
    multiplier: mult,
    input: Number((base.input * mult).toPrecision(12)),
    output: Number((base.output * mult).toPrecision(12)),
    cached: Number((base.cached * mult).toPrecision(12)),
    freeTier: resolvedTier === 'standard' ? base.freeTier : false,
  };
}

function pickFiniteTokenCount(obj, keys) {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

function normalizeUsage(raw) {
  if (raw == null) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      obj = JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rawInput = pickFiniteTokenCount(obj, USAGE_FIELD_GROUPS.input);
  const rawOutput = pickFiniteTokenCount(obj, USAGE_FIELD_GROUPS.output);
  const rawThought = pickFiniteTokenCount(obj, USAGE_FIELD_GROUPS.thought);
  const rawCached = pickFiniteTokenCount(obj, USAGE_FIELD_GROUPS.cached);
  const rawTotal = pickFiniteTokenCount(obj, USAGE_FIELD_GROUPS.total);
  if (rawInput === null && rawOutput === null && rawThought === null && rawCached === null && rawTotal === null) {
    return null;
  }
  const input_tokens = rawInput ?? 0;
  const output_tokens = rawOutput ?? 0;
  const thought_tokens = rawThought ?? 0;
  const cached_tokens = rawCached ?? 0;
  const total_tokens = rawTotal ?? input_tokens + output_tokens + thought_tokens;
  const has_breakdown = rawInput !== null || rawOutput !== null;
  return { input_tokens, output_tokens, thought_tokens, cached_tokens, total_tokens, has_breakdown };
}

function estimateTokenCost(modelId, rawUsage, asOfDate, serviceTier) {
  const usage = normalizeUsage(rawUsage);
  const price = modelTokenPrice(modelId, asOfDate, serviceTier);
  if (!usage || !usage.has_breakdown || !price) return null;
  const uncachedInput = Math.max(0, usage.input_tokens - usage.cached_tokens);
  const input_usd = (uncachedInput / 1e6) * price.input;
  const cached_usd = (usage.cached_tokens / 1e6) * price.cached;
  const output_usd = ((usage.output_tokens + usage.thought_tokens) / 1e6) * price.output;
  const usd = input_usd + cached_usd + output_usd;
  return {
    model: price.model,
    service_tier: price.serviceTier,
    multiplier: price.multiplier,
    usd,
    input_usd,
    output_usd,
    cached_usd,
    free_tier: price.freeTier,
  };
}

// --- content-addressed memoization key ------------------------------------

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function canonicalValue(val) {
  if (val === undefined) return undefined;
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => canonicalValue(item));
  const out = {};
  for (const k of Object.keys(val).sort()) {
    const v = canonicalValue(val[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function normalizePromptText(text) {
  if (text == null) return '';
  return String(text).replace(/\r\n/g, '\n').trim();
}

function hashToolsForKey(tools) {
  if (!Array.isArray(tools) || !tools.length) return null;
  return tools.map((t) => {
    if (!t || typeof t !== 'object') return t;
    if (t.type !== 'mcp_server') return canonicalValue(t);
    const copy = { ...t };
    if (t.headers && typeof t.headers === 'object') {
      const hashedHeaders = {};
      for (const k of Object.keys(t.headers).sort()) {
        hashedHeaders[k] = sha256Hex(String(t.headers[k]));
      }
      copy.headers = hashedHeaders;
    }
    return canonicalValue(copy);
  });
}

function hashAttachmentsForKey(files) {
  if (!Array.isArray(files) || !files.length) return null;
  return files.map((a) => {
    const entry = {
      type: a.type || null,
      mime_type: a.mime_type || null,
      via: a.via || null,
      processing: a.processing ? canonicalValue(a.processing) : null,
    };
    if (a.sha256) {
      entry.content_sha256 = String(a.sha256);
    } else if (a.via === 'url' || (!a.path && a.uri)) {
      entry.uri = a.source || a.uri || null;
    } else if (a.path) {
      entry.content_sha256 = sha256Hex(fs.readFileSync(a.path));
    } else if (a.data) {
      entry.content_sha256 = sha256Hex(String(a.data));
    }
    return canonicalValue(entry);
  });
}

function hashSeedForKey(seed) {
  if (!seed) return null;
  if (seed.kind === 'repository') {
    return canonicalValue({ kind: 'repository', source: seed.source, target: seed.target });
  }
  const dirHash = seed.contentHash || tar.hashDirectory(seed.source, { exclude: seed.exclude, gitignore: seed.gitignore });
  return canonicalValue({
    kind: 'local',
    target: seed.target,
    overwrite: seed.overwrite !== false,
    content_sha256: dirHash,
  });
}

// Deterministic SHA-256 over normalized prompt, target model/agent, system
// instruction, options, tools, attachment byte hashes, and seed content hashes.
function computeContentKey(spec) {
  const s = spec || {};
  const resolvedAgent = s.agent ? resolveAgent(s.agent) : null;
  const target = resolvedAgent
    ? {
        agent: resolvedAgent,
        agent_model: s.agentModel ? resolveModelId(s.agentModel) : null,
      }
    : {
        model: resolveModelId(s.model || DEFAULT_MODEL),
      };
  const rawTier = normalizeServiceTier(s.serviceTier !== undefined ? s.serviceTier : s.service_tier);
  const normalizedTier = rawTier === 'flex' || rawTier === 'priority' ? rawTier : null;
  const payload = canonicalValue({
    v: 1,
    prompt: normalizePromptText(s.prompt),
    target,
    system_instruction: s.systemInstruction ? normalizePromptText(s.systemInstruction) : null,
    collaborative_planning: s.collaborativePlanning === undefined ? null : Boolean(s.collaborativePlanning),
    thinking_level: s.thinkingLevel || null,
    max_output_tokens: s.maxOutputTokens == null ? null : s.maxOutputTokens,
    service_tier: normalizedTier,
    visualization: s.visualization || null,
    environment: s.environment && s.environment !== 'remote' ? canonicalValue(s.environment) : s.environment || null,
    tools: hashToolsForKey(s.tools),
    attachments: hashAttachmentsForKey(s.files || s.attachments),
    seed: hashSeedForKey(s.seed),
  });
  return sha256Hex(JSON.stringify(payload));
}

// --- empirical cost quantiles ---------------------------------------------

function quantile(sorted, p) {
  if (!Array.isArray(sorted) || !sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const clamped = Math.min(1, Math.max(0, p));
  const idx = (sorted.length - 1) * clamped;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function summarizeDistribution(values, decimals = 6) {
  const finite = (values || []).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!finite.length) return null;
  const sorted = finite.slice().sort((a, b) => a - b);
  const round = (n) => Number(n.toFixed(decimals));
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: round(sorted[0]),
    p50: round(quantile(sorted, 0.5)),
    p75: round(quantile(sorted, 0.75)),
    p90: round(quantile(sorted, 0.9)),
    p95: round(quantile(sorted, 0.95)),
    max: round(sorted[sorted.length - 1]),
    mean: round(sum / sorted.length),
  };
}

function resolveTaskCostUsd(row, asOfDate) {
  if (!row || typeof row !== 'object') return null;
  if (typeof row.estimated_cost_usd === 'number' && Number.isFinite(row.estimated_cost_usd)) {
    return row.estimated_cost_usd;
  }
  if (row.agent && !isAntigravityAgent(row.agent)) return null;
  if (!row.usage) return null;
  const effectiveModel = row.agent ? row.agent_model || DEFAULT_ANTIGRAVITY_MODEL : row.model || DEFAULT_MODEL;
  const est = estimateTokenCost(effectiveModel, row.usage, asOfDate, effectiveServiceTier(row));
  return est ? est.usd : null;
}

function costBucketMeta(target) {
  const t = target || {};
  if (t.agent) {
    const resolvedAgent = resolveAgent(t.agent);
    if (isAntigravityAgent(resolvedAgent)) {
      const m = resolveModelId(t.agent_model || t.agentModel || DEFAULT_ANTIGRAVITY_MODEL);
      return {
        key: `${resolvedAgent}:${m}`,
        label: `${resolvedAgent} (${m})`,
        agent: resolvedAgent,
        model: null,
        agent_model: m,
      };
    }
    return {
      key: resolvedAgent,
      label: resolvedAgent,
      agent: resolvedAgent,
      model: null,
      agent_model: null,
    };
  }
  const m = resolveModelId(t.model || DEFAULT_MODEL);
  return {
    key: m,
    label: m,
    agent: null,
    model: m,
    agent_model: null,
  };
}

function computeCostQuantiles(rows, opts) {
  const asOfDate = opts && opts.asOfDate;
  const buckets = new Map();
  const allUsd = [];
  const allTokens = [];

  for (const row of rows || []) {
    const meta = costBucketMeta(row);
    let b = buckets.get(meta.key);
    if (!b) {
      b = { ...meta, runs: 0, usdValues: [], tokenValues: [] };
      buckets.set(meta.key, b);
    }
    b.runs += 1;
    const usd = resolveTaskCostUsd(row, asOfDate);
    if (usd !== null) {
      b.usdValues.push(usd);
      allUsd.push(usd);
    }
    const usage = normalizeUsage(row.usage);
    if (usage && usage.total_tokens > 0) {
      b.tokenValues.push(usage.total_tokens);
      allTokens.push(usage.total_tokens);
    }
  }

  const by_target = [...buckets.values()]
    .filter((b) => b.usdValues.length || b.tokenValues.length)
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((b) => {
      const band = b.agent ? AGENT_PRICE_BANDS[b.agent] || null : null;
      return {
        key: b.key,
        label: b.label,
        agent: b.agent,
        model: b.model,
        agent_model: b.agent_model,
        runs: b.runs,
        usd: summarizeDistribution(b.usdValues, 6),
        tokens: summarizeDistribution(b.tokenValues, 0),
        ...(band ? { price_band: [...band] } : {}),
      };
    });

  if (!by_target.length) return null;
  return {
    overall: {
      usd: summarizeDistribution(allUsd, 6),
      tokens: summarizeDistribution(allTokens, 0),
    },
    by_target,
  };
}

function lookupEmpiricalCost(rows, target, opts) {
  const summary = computeCostQuantiles(rows, opts);
  if (!summary) return null;
  const meta = costBucketMeta(target);
  const exact = summary.by_target.find((b) => b.key === meta.key);
  if (exact) return exact;
  if (meta.agent) {
    return summary.by_target.find((b) => b.agent === meta.agent) || null;
  }
  return null;
}
// Unified 1M-token context window ceiling for Long Decode. Values above
// 65,536 trigger multi-hop generation on the server under background: true.
const MAX_OUTPUT_TOKENS_LIMIT = 1048576;
const LONG_DECODE_THRESHOLD = 65536;

// `minimal` is supported on gemini-helium and Gemini 3.x (except 3.8 Flash),
// while `xhigh` is supported on gemini-helium, gemini-4-hydrogen, and
// gemini-4-neon. Thinking levels are a generation_config field, which agent
// runs do not take.
function validateThinkingLevel(level, model, agent) {
  if (level === undefined || level === null) return undefined;
  const bad = (message) => Object.assign(new Error(message), { code: 'BAD_THINKING_LEVEL' });
  if (agent) throw bad('--thinking-level applies to model runs, not --agent runs (the agent picks its own models)');
  if (!THINKING_LEVELS.includes(level)) {
    throw bad(
      `invalid --thinking-level '${level}' (choose from: minimal, low, medium, high, xhigh; minimal requires gemini-helium or most 3.x models)`
    );
  }
  const target = model || DEFAULT_MODEL;
  const cleanTarget = String(target).replace(/^models\//i, '');
  const isHelium = /^gemini-helium(?:$|-)/i.test(cleanTarget);
  if (
    level === 'minimal' &&
    !isHelium &&
    (!/^gemini-3([.-]|$)/i.test(cleanTarget) || /^gemini-3\.8-flash(?:$|-)/i.test(cleanTarget))
  ) {
    throw bad(
      `--thinking-level minimal is not supported on ${target} (minimal requires gemini-helium or Gemini 3.x except 3.8 Flash; use low, medium, high, or xhigh)`
    );
  }
  if (level === 'xhigh' && !isHelium && !/^gemini-4-(?:hydrogen|neon)(?:$|-)/i.test(cleanTarget)) {
    throw bad(
      `--thinking-level xhigh is not supported on ${target} (use low, medium, or high; xhigh requires gemini-helium, gemini-4-hydrogen, or gemini-4-neon)`
    );
  }
  return level;
}

function validateServiceTier(tier, agent) {
  if (tier === undefined || tier === null || tier === '') return undefined;
  const bad = (message) => Object.assign(new Error(message), { code: 'BAD_SERVICE_TIER' });
  const norm = typeof tier === 'string' ? tier.trim().toLowerCase() : String(tier);
  if (!SERVICE_TIERS.includes(norm)) {
    throw bad(`invalid --tier '${tier}' (choose from: ${SERVICE_TIERS.join(', ')})`);
  }
  if (agent && norm !== 'standard') {
    throw bad(
      `--tier ${norm} applies to model runs, not --agent runs (service_tier '${norm}' is unsupported on agent interactions)`
    );
  }
  return norm;
}

function validateAgentModel(agentModel, agent, opts) {
  if (agentModel === undefined || agentModel === null) return undefined;
  const bad = (message) => Object.assign(new Error(message), { code: 'BAD_AGENT_MODEL' });
  if (!agent) throw bad('--agent-model applies to --agent runs, not model runs (use -m/--model)');
  if (!isAntigravityAgent(agent)) {
    throw bad(`--agent-model applies to antigravity agents, not ${agent}`);
  }
  const dep = DEPRECATED_AGENT_MODELS[agentModel];
  if (dep) {
    if (!(opts && opts.quiet)) {
      console.error(
        `Note: --agent-model '${agentModel}' was deprecated on ${dep.deprecatedOn} and maps to '${dep.replacement}'.`
      );
    }
    return dep.replacement;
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
// The Files and Environment upload APIs share the Interactions API's version
// root with an explicit /upload/ prefix. Derived from REST_BASE so a gateway moves both.
const API_ROOT = REST_BASE.replace(/\/interactions\/?$/, '');
const UPLOAD_ROOT = (() => {
  const root = new URL(API_ROOT);
  return `${root.origin}/upload${root.pathname.replace(/\/$/, '')}`;
})();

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

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  if (typeof headers === 'object') {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return null;
}

function observedTierFrom(raw, headers) {
  const hdr =
    headerValue(headers, 'x-gemini-service-tier') ||
    headerValue(raw && raw.sdkHttpResponse && raw.sdkHttpResponse.headers, 'x-gemini-service-tier');
  const candidate = hdr || (raw && typeof raw === 'object' ? raw.service_tier || raw.serviceTier : null);
  if (typeof candidate !== 'string') return null;
  const norm = candidate.trim().toLowerCase();
  return norm || null;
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
    observedServiceTier: observedTierFrom(r, opts && opts.headers),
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
  // reporting itself instead of being cached as "no SDK". Environments is a
  // v1beta API, so request v1beta explicitly instead of the SDK's v1 default.
  _client = new GoogleGenAI({ apiKey: apiKey(), httpOptions: { apiVersion: 'v1beta' } });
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
  return (c && c.environments) || null;
}

function sdkWebhooks() {
  const c = sdkClient();
  const w = c && c.webhooks;
  return w && typeof w.create === 'function' && typeof w.list === 'function' ? w : null;
}

function environmentResourceName(envId) {
  const clean = String(envId || '').replace(/^\/+|\/+$/g, '');
  if (!clean) throw Object.assign(new Error('environment_id is required'), { code: 'BAD_ENVIRONMENT' });
  return clean.startsWith('environments/') ? clean : `environments/${clean}`;
}

function normalizeRemotePath(remotePath) {
  const norm = String(remotePath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const segs = norm.split('/').filter(Boolean);
  if (!segs.length || segs.some((s) => s === '.' || s === '..') || norm.includes('\0')) {
    throw Object.assign(new Error(`unsafe or empty sandbox path '${remotePath}'`), { code: 'BAD_ENVIRONMENT_PATH' });
  }
  return segs;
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
    return { _nonStreamJson: Array.isArray(parsed) ? parsed[0] : parsed, headers: res.headers };
  }
  const iter = iterateSseResponse(res);
  iter.headers = res.headers;
  return iter;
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

function environmentUrls(env) {
  if (!env || typeof env !== 'object' || !Array.isArray(env.sources)) return [];
  return env.sources.map((s) => s && s.source).filter((u) => /^https?:\/\//i.test(String(u || '')));
}

function webhookUrls(webhookConfig) {
  if (!webhookConfig || !Array.isArray(webhookConfig.uris)) return [];
  return webhookConfig.uris.filter((u) => /^https?:\/\//i.test(String(u || '')));
}

function redactMsg(msg, tools, attachments, extraUrls) {
  const urls = (attachments || []).map((a) => a.uri).filter(Boolean).concat(extraUrls || []);
  return redactText(msg, tools, urls).replace(/whsec_[A-Za-z0-9+/=_-]{8,}/g, '***');
}

function redactError(err, tools, attachments, extraUrls) {
  err.message = redactMsg(err.message, tools, attachments, extraUrls);
  return err;
}

function validateEnvironmentSpec(env) {
  if (typeof env === 'string') return env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    throw Object.assign(new Error('invalid environment specification'), { code: 'BAD_ENVIRONMENT' });
  }
  const out = { ...env };
  if (!out.type) out.type = 'remote';
  if (out.sources !== undefined) {
    if (!Array.isArray(out.sources) || !out.sources.length) {
      throw Object.assign(new Error('environment.sources must be a non-empty array'), { code: 'BAD_ENVIRONMENT' });
    }
    for (const s of out.sources) {
      if (!s || typeof s !== 'object') {
        throw Object.assign(new Error('environment source entry must be an object'), { code: 'BAD_ENVIRONMENT' });
      }
      if (s.target !== undefined) {
        const t = String(s.target).trim();
        if (!t || t === '/') {
          throw Object.assign(new Error("environment source target cannot be root '/'"), { code: 'BAD_ENVIRONMENT' });
        }
      }
      if (s.type === 'repository' && (!s.source || !String(s.source).trim())) {
        throw Object.assign(new Error('repository source requires a source URL'), { code: 'BAD_ENVIRONMENT' });
      }
    }
  }
  return out;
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
  // service_tier applies to CreateModelInteraction; omit for undefined/'standard'
  // so standard requests stay byte-identical and Flex never auto-falls back.
  const serviceTier = validateServiceTier(o.serviceTier, o.agent);
  if (serviceTier === 'flex' || serviceTier === 'priority') {
    body.service_tier = serviceTier;
  }
  const agentModel = validateAgentModel(o.agentModel, o.agent);
  if (isAntigravityAgent(o.agent)) {
    if (o.collaborativePlanning !== undefined) {
      throw Object.assign(new Error('--plan applies to Deep Research agents, not antigravity'), { code: 'BAD_FLAG' });
    }
    if (o.visualization) {
      throw Object.assign(new Error('--visualize applies to Deep Research agents, not antigravity'), { code: 'BAD_FLAG' });
    }
    if (o.environment && o.environment !== 'none') body.environment = validateEnvironmentSpec(o.environment);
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
  // Per-request dynamic webhooks (accepted on both model and agent background runs).
  if (o.webhookConfig && Array.isArray(o.webhookConfig.uris) && o.webhookConfig.uris.length) {
    const wh = { uris: o.webhookConfig.uris.slice() };
    if (o.webhookConfig.user_metadata && Object.keys(o.webhookConfig.user_metadata).length) {
      wh.user_metadata = { ...o.webhookConfig.user_metadata };
    }
    body.webhook_config = wh;
  }
  return body;
}

async function submit(prompt, opts) {
  const o = opts || {};
  const body = buildCreateBody(prompt, o);
  let res;
  try {
    // Retries in call() re-send the identical body (preserving service_tier:
    // 'flex' on 503/429 so Flex never auto-falls back to standard rates).
    res = await call(async () => {
      const api = sdkInteractions();
      if (api) return { body: await api.create(body), headers: null };
      return restRequest(REST_BASE, { method: 'POST', headers: restHeaders(), body: JSON.stringify(body) });
    });
  } catch (err) {
    // A 400 can quote the request back; MCP headers and webhook URLs may carry credentials.
    throw redactError(err, o.tools, o.attachments, environmentUrls(o.environment).concat(webhookUrls(o.webhookConfig)));
  }
  return shape(res.body, { isAgent: !!o.agent, headers: res.headers });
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
  let observedServiceTier = null;
  let createdNotified = Boolean(currentId);
  let emptyPasses = 0;
  const stepsByIndex = new Map();
  const envUrls = environmentUrls(body && body.environment).concat(webhookUrls(body && body.webhook_config));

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
      throw redactError(err, tools, attachments, envUrls);
    }

    const streamHeaders = stream && stream.headers ? stream.headers : null;
    const hdrTier = observedTierFrom(null, streamHeaders);
    if (hdrTier) observedServiceTier = hdrTier;

    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
      const obj = stream && stream._nonStreamJson ? stream._nonStreamJson : stream;
      const shaped = shape(obj || {}, { isAgent: agentFlag, headers: streamHeaders });
      if (shaped.observedServiceTier) observedServiceTier = shaped.observedServiceTier;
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
            observedServiceTier,
          });
        }
      }
      if (isDone(shaped.status)) return { ...shaped, observedServiceTier: shaped.observedServiceTier || observedServiceTier, lastEventId: cursor };
      return { ...shaped, observedServiceTier: shaped.observedServiceTier || observedServiceTier, fallbackToPoll: true, lastEventId: cursor };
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
          const interTier = observedTierFrom(inter, streamHeaders);
          if (interTier) observedServiceTier = interTier;
          latestStatus = inter.status || latestStatus || 'in_progress';
          if (h.onCreated && currentId && !createdNotified) {
            createdNotified = true;
            h.onCreated({
              interactionId: currentId,
              status: latestStatus,
              environmentId,
              lastEventId: cursor,
              observedServiceTier,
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
              { isAgent: agentFlag, headers: streamHeaders }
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
          terminalResult = shape(assembled, { isAgent: agentFlag, headers: streamHeaders });
          break;
        } else if (type === 'interaction.error' || type === 'error') {
          const errNode =
            ev.error && typeof ev.error === 'object'
              ? { ...ev.error }
              : { message: ev.message || (typeof ev.error === 'string' ? ev.error : 'Interaction stream error') };
          if (errNode.message) errNode.message = redactMsg(errNode.message, tools, attachments, envUrls);
          const codeNum = Number(errNode.code);
          const inter = ev.interaction || {};
          const isExplicitInteractionFailure =
            type === 'interaction.error' ||
            isDone(inter.status) ||
            (Number.isFinite(codeNum) && !retryableStatus(codeNum));
          if (!currentId) {
            throw redactError(apiError(Number.isFinite(codeNum) ? codeNum : 500, { error: errNode }), tools, attachments, envUrls);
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
          streamError = redactError(apiError(Number.isFinite(codeNum) ? codeNum : 503, { error: errNode }), tools, attachments, envUrls);
          break;
        }
      }
    } catch (rawErr) {
      const err = redactError(friendly(rawErr), tools, attachments, envUrls);
      if (!currentId) throw err;
      if (err && typeof err.httpStatus === 'number' && !retryableStatus(err.httpStatus)) throw err;
      streamError = err;
    }

    if (terminalResult) {
      return {
        ...terminalResult,
        observedServiceTier: terminalResult.observedServiceTier || observedServiceTier,
        lastEventId: cursor,
      };
    }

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
  const start = await restRequest(`${UPLOAD_ROOT}/files`, {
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
  const res = await call(async () => {
    const api = sdkInteractions();
    if (api) return { body: await api.get(interactionId), headers: null };
    return restRequest(`${REST_BASE}/${encodeURIComponent(interactionId)}`, {
      method: 'GET',
      headers: restHeaders(),
    });
  });
  return shape(res.body, { ...(opts || {}), headers: res.headers });
}

async function cancel(interactionId, opts) {
  const res = await call(async () => {
    const api = sdkInteractions();
    if (api) return { body: await api.cancel(interactionId), headers: null };
    return restRequest(`${REST_BASE}/${encodeURIComponent(interactionId)}:cancel`, {
      method: 'POST',
      headers: restHeaders(),
    });
  });
  return shape(res.body, { ...(opts || {}), headers: res.headers });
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

// Create a remote environment sandbox before uploading files into it.
async function createEnvironment(opts) {
  const o = opts || {};
  const body = {};
  for (const k of ['sources', 'network', 'env', 'mode', 'from_environment', 'custom_config', 'system_instruction']) {
    if (o[k] !== undefined) body[k] = o[k];
  }
  return call(() => {
    const envs = sdkEnvironments();
    if (envs && typeof envs.create === 'function') {
      return envs.create(body);
    }
    return restJson(`${API_ROOT}/environments`, {
      method: 'POST',
      headers: restHeaders(),
      body: JSON.stringify(body),
    });
  });
}

// Upload a single file or archive into an environment sandbox. REST uploads
// require the /upload/ path prefix; sending PUT without it returns 400.
async function uploadEnvironmentFile(envId, remotePath, buffer, opts) {
  const o = opts || {};
  const envName = environmentResourceName(envId);
  const segs = normalizeRemotePath(remotePath);
  const cleanPath = segs.join('/');
  const encodedPath = segs.map(encodeURIComponent).join('/');
  const payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const extract = Boolean(o.extract);
  const hasOverwrite = o.overwrite !== undefined;
  const overwrite = Boolean(o.overwrite);
  const mimeType = o.mimeType || (extract ? 'application/x-tar' : 'application/octet-stream');

  try {
    return await call(async () => {
      const envs = sdkEnvironments();
      if (envs && envs.files && typeof envs.files.upload === 'function') {
        return envs.files.upload({
          environment: envName,
          path: cleanPath,
          file: payload,
          mime_type: mimeType,
          ...(extract ? { extract: true } : {}),
          ...(hasOverwrite ? { overwrite } : {}),
        });
      }
      const qs = new URLSearchParams();
      if (extract) qs.set('extract', 'true');
      if (hasOverwrite) qs.set('overwrite', overwrite ? 'true' : 'false');
      const query = qs.toString();
      return restJson(`${UPLOAD_ROOT}/${envName}/files/${encodedPath}${query ? `?${query}` : ''}`, {
        method: 'PUT',
        headers: {
          'x-goog-api-key': apiKey(),
          'Content-Type': mimeType,
        },
        body: payload,
      });
    });
  } catch (err) {
    if (err && (err.httpStatus === 409 || err.status === 409)) {
      const apiMsg = err.message || 'HTTP 409';
      err.message = `sandbox target '/${cleanPath}' already exists (${apiMsg}); pass --seed-overwrite (or --overwrite with seed) to overwrite`;
    }
    throw err;
  }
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
    if (envs && envs.files && typeof envs.files.download === 'function' && !recursive && cleanPath) {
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

// --- static webhooks API (/v1beta/webhooks) -------------------------------

function normalizeWebhookId(id) {
  const clean = String(id || '').trim().replace(/^webhooks\//, '');
  if (!clean) throw Object.assign(new Error('webhook id is required'), { code: 'BAD_WEBHOOK' });
  return clean;
}

async function callWebhook(sdkMethod, sdkArgs, restPath, restInit, redactUrls) {
  try {
    return await call(() => {
      const api = sdkWebhooks();
      if (api && typeof api[sdkMethod] === 'function') return api[sdkMethod](...sdkArgs);
      return restJson(`${API_ROOT}/webhooks${restPath}`, { headers: restHeaders(), ...restInit });
    });
  } catch (err) {
    throw redactUrls && redactUrls.length ? redactError(err, null, null, redactUrls) : err;
  }
}

async function createWebhook(params) {
  const p = params || {};
  const body = {
    uri: p.uri,
    subscribed_events: p.subscribed_events || p.subscribedEvents || [],
    ...(p.name ? { name: p.name } : {}),
  };
  return callWebhook('create', [body], '', { method: 'POST', body: JSON.stringify(body) }, p.uri ? [p.uri] : []);
}

async function listWebhooks(opts) {
  const o = opts || {};
  const pageSize = o.page_size != null ? o.page_size : o.pageSize;
  const pageToken = o.page_token != null ? o.page_token : o.pageToken;
  const req = {};
  const qs = new URLSearchParams();
  if (pageSize != null) {
    req.page_size = pageSize;
    qs.set('page_size', String(pageSize));
  }
  if (pageToken) {
    req.page_token = pageToken;
    qs.set('page_token', String(pageToken));
  }
  const query = qs.toString();
  return callWebhook('list', [req], query ? `?${query}` : '', { method: 'GET' });
}

async function getWebhook(id) {
  const cleanId = normalizeWebhookId(id);
  return callWebhook('get', [cleanId], `/${encodeURIComponent(cleanId)}`, { method: 'GET' });
}

async function updateWebhook(id, params) {
  const cleanId = normalizeWebhookId(id);
  const p = params || {};
  const body = {};
  if (p.name !== undefined) body.name = p.name;
  if (p.uri !== undefined) body.uri = p.uri;
  if (p.state !== undefined) body.state = p.state;
  const events = p.subscribed_events !== undefined ? p.subscribed_events : p.subscribedEvents;
  if (events !== undefined) body.subscribed_events = events;
  const updateMask = p.update_mask || p.updateMask || Object.keys(body).join(',');
  const sdkParams = { ...body, ...(updateMask ? { update_mask: updateMask } : {}) };
  const qs = updateMask ? `?update_mask=${encodeURIComponent(updateMask)}` : '';
  return callWebhook(
    'update',
    [cleanId, sdkParams],
    `/${encodeURIComponent(cleanId)}${qs}`,
    { method: 'PATCH', body: JSON.stringify(body) },
    p.uri ? [p.uri] : []
  );
}

async function deleteWebhook(id) {
  const cleanId = normalizeWebhookId(id);
  await callWebhook('delete', [cleanId], `/${encodeURIComponent(cleanId)}`, { method: 'DELETE' });
  return { deleted: true, id: cleanId };
}

async function rotateWebhookSecret(id, opts) {
  const cleanId = normalizeWebhookId(id);
  const o = opts || {};
  const revocation = o.revocation_behavior || o.revocationBehavior;
  const body = revocation ? { revocation_behavior: revocation } : {};
  return callWebhook(
    'rotateSigningSecret',
    [cleanId, body],
    `/${encodeURIComponent(cleanId)}:rotateSigningSecret`,
    { method: 'POST', body: JSON.stringify(body) }
  );
}

module.exports = {
  DEFAULT_MODEL,
  THINKING_LEVELS,
  SERVICE_TIERS,
  SERVICE_TIER_MULTIPLIERS,
  DEFAULT_SERVICE_TIER,
  normalizeServiceTier,
  effectiveServiceTier,
  validateServiceTier,
  ANTIGRAVITY_MODELS,
  DEFAULT_ANTIGRAVITY_MODEL,
  DEPRECATED_AGENT_MODELS,
  MODEL_TOKEN_PRICES,
  modelTokenPrice,
  normalizeUsage,
  estimateTokenCost,
  computeContentKey,
  quantile,
  summarizeDistribution,
  resolveTaskCostUsd,
  computeCostQuantiles,
  lookupEmpiricalCost,
  MAX_OUTPUT_TOKENS_LIMIT,
  LONG_DECODE_THRESHOLD,
  validateThinkingLevel,
  validateMaxOutputTokens,
  validateAgentModel,
  REST_BASE,
  API_ROOT,
  UPLOAD_ROOT,
  RPM,
  MAX_RETRIES,
  AGENT_ALIASES,
  AGENT_PRICE_BANDS,
  AGENT_CONFIG_TYPE,
  resolveAgent,
  isAntigravityAgent,
  environmentResourceName,
  sdkEnvironments,
  sdkWebhooks,
  createEnvironment,
  uploadEnvironmentFile,
  buildCreateBody,
  submit,
  submitStream,
  watchStream,
  downloadEnvironmentFiles,
  createWebhook,
  listWebhooks,
  getWebhook,
  updateWebhook,
  deleteWebhook,
  rotateWebhookSecret,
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
