#!/usr/bin/env node
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { pathToFileURL } = require('url');
const crypto = require('crypto');
const { Command, Option } = require('commander');
const store = require('./db');
const gemini = require('./gemini');
const sources = require('./sources');
const tar = require('./tar');
const verifyMod = require('./verify');
const webhooksMod = require('./webhooks');
const { TERMINAL, RESUMABLE, ACTIVE, PENDING, isDone, isSuccess, isResumable } = require('./status');

const DEFAULT_POLL_MS = Number(process.env.GEMCATCH_POLL_MS) || 10000;
// Free-tier results are dropped after 24h, so the daemon only has to be
// comfortably faster than that. Five minutes is far inside the margin and
// costs a handful of requests an hour.
const DEFAULT_DAEMON_S = Number(process.env.GEMCATCH_DAEMON_S) || 300;
// A watch loop must not spin forever on a task the server can no longer resolve
// -- a wedged in_progress, or transient poll errors that never clear. `watch`
// and `batch -w` give up after this many *consecutive* poll failures (a clean
// poll resets the run), surfacing a clear message and a non-zero exit instead
// of hanging. The daemon, meant to run for days, is bounded differently: a 404
// retires the task locally (see refresh) so it simply leaves the active set.
const WATCH_MAX_FAILS = Number(process.env.GEMCATCH_WATCH_MAX_FAILS) || 10;
const MAX_CONTINUATION_HOPS = Number(process.env.GEMCATCH_MAX_HOPS) || 32;
const ALL_STATUSES = [PENDING].concat(ACTIVE, RESUMABLE, TERMINAL);

// --- output ---------------------------------------------------------------

// Colour is decided per stream. Progress and status chatter go to stderr
// (watch/daemon/research -w); results and tables go to stdout. Each stream keys
// its ANSI on its *own* TTY-ness, so redirecting one (`gemcatch watch x > out.txt`)
// neither strips colour from the other nor leaks raw escape codes into the
// redirected file. NO_COLOR disables both.
const NO_COLOR = !!process.env.NO_COLOR;
const useColor = process.stdout.isTTY && !NO_COLOR; // stdout-bound colour
const useColorErr = process.stderr.isTTY && !NO_COLOR; // stderr-bound colour

const wrap = (on) => (code, s) => (on ? `[${code}m${s}[0m` : s);
const paint = wrap(useColor); // paints for stdout
const epaint = wrap(useColorErr); // paints for stderr
const dim = (s) => paint('2', s);
const edim = (s) => epaint('2', s);

// Status colour keyed to a given painter, so one rule set serves both streams.
function tint(pnt, s) {
  if (isSuccess(s)) return pnt('32', s); // green
  if (s === 'in_progress' || s === 'queued' || s === PENDING) return pnt('36', s); // cyan
  if (s === 'requires_action' || isResumable(s)) return pnt('33', s); // yellow
  return pnt('31', s); // red: failed/cancelled/incomplete/budget_exceeded
}
const colorStatus = (s) => tint(paint, s); // for stdout
const ecolorStatus = (s) => tint(epaint, s); // for stderr

const hhmmss = () => new Date().toISOString().slice(11, 19);

function age(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function emit(json, value, human) {
  if (json) console.log(JSON.stringify(value, null, 2));
  else human();
}

// One-line preview of a prompt for the list/batch columns.
function snippet(prompt, n = 60) {
  const s = (prompt || '').replace(/\s+/g, ' ');
  return s.length > n ? `${s.slice(0, n - 3)}...` : s;
}

function die(err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

function needTask(id) {
  let task;
  try {
    task = store.getTask(id);
  } catch (err) {
    die(err); // ambiguous prefix
  }
  if (!task) {
    console.error(`Error: no task matching '${id}'. Try: gemcatch list`);
    process.exit(1);
  }
  return task;
}

// Citations ride along with an agent's report -- the docs tell users to review
// them to verify the sources -- so they are printed under the result, and so are
// the paths of any charts it drew.
function withSources(text, citations, images) {
  const parts = [text || '(empty response)'];
  if (Array.isArray(citations) && citations.length) {
    const lines = citations.map((c, i) => {
      const title = (c && (c.title || c.text)) || '';
      const url = (c && (c.url || c.uri)) || '';
      return `  [${i + 1}] ${[title, url].filter(Boolean).join(' — ') || JSON.stringify(c)}`;
    });
    parts.push(`Sources:\n${lines.join('\n')}`);
  }
  if (images && images.length) parts.push(`Images:\n${images.map((p) => `  ${p}`).join('\n')}`);
  return parts.join('\n\n');
}

// The citations and images_json columns hold JSON arrays (or NULL). Parsed
// defensively: a corrupt row degrades to "none", never a crash in the middle of
// printing a result.
function parseList(raw) {
  const v = verifyMod.parseJsonList(raw);
  return v.length ? v : null;
}

// --- images ---------------------------------------------------------------

const IMAGE_DIR = path.join(store.HOME, 'images');
function imageExt(mime) {
  if (mime === 'image/jpeg') return '.jpg';
  const sub = /^image\/([a-z0-9]+)/i.exec(mime || '');
  return sub ? `.${sub[1].toLowerCase()}` : '.png';
}

// A --visualize run's charts arrive as base64 in the result, which the store
// keeps as text only, so they are written out as <task-id>-<n>.<ext>. They can
// chart private data, so they get the store's permissions.
function saveImages(task, images) {
  fs.mkdirSync(IMAGE_DIR, { recursive: true, mode: 0o700 });
  return images.map((img, i) => {
    const file = path.join(IMAGE_DIR, `${task.id}-${i + 1}${imageExt(img.mime_type)}`);
    fs.writeFileSync(file, Buffer.from(img.data, 'base64'), { mode: 0o600 });
    return file;
  });
}

// Only files named for this task go: a digest lists its sources' images too,
// and forgetting the digest must not take them with it.
function removeImages(task) {
  for (const p of parseList(task.images_json) || []) {
    if (!path.basename(p).startsWith(`${task.id}-`)) continue;
    try {
      fs.rmSync(p, { force: true });
    } catch (err) {
      console.error(`Note: could not delete ${p} (${err.message}).`);
    }
  }
}

// --- spend guard ----------------------------------------------------------

// Deep Research agents are billed PER TASK, not per token -- the docs put
// Deep Research at $1.00-$3.00 and Deep Research Max at $3.00-$7.00 -- and
// gemcatch's whole ergonomic is firing a file of prompts at once, which turns
// one careless `batch --agent` into a three-figure command. So no agent
// submission happens without the cost being shown and confirmed: interactively
// on a TTY, via --yes otherwise, and --dry-run previews without submitting.
// The bands are quoted with the docs' own hedge ("estimates based on preview
// rates and subject to change"), never as authoritative.

// A planning turn is a task and is billed as one. The docs publish ONE band per
// task and price no planning turn separately, so it is quoted at the same band
// and the line says so outright. Planning buys you a look at the plan before you
// commit to the research run; it does not buy you a discount.
const PLAN_NOTE = 'the docs price per task and do not price a planning turn separately';

function bandText(agentId, count) {
  const band = gemini.AGENT_PRICE_BANDS[agentId];
  if (band) {
    const money = (n) => `$${(n * count).toFixed(2)}`;
    return count > 1
      ? `estimated ${money(band[0])}–${money(band[1])} total`
      : `estimated ${money(band[0])}–${money(band[1])} for this task`;
  }
  if (gemini.isAntigravityAgent(agentId)) {
    return 'token-billed at model rates (no per-task price band; remote sandbox unbilled during preview)';
  }
  return 'no published price band for this agent';
}

function spendLine(agentId, count, planning, extra) {
  const e = extra || {};
  const isAg = gemini.isAntigravityAgent(agentId);
  const metaParts = [];
  if (isAg) {
    metaParts.push(`model: ${e.agentModel || gemini.DEFAULT_ANTIGRAVITY_MODEL}`);
    if (e.env && e.env !== 'none') metaParts.push(`env: ${e.env}`);
  }
  const meta = metaParts.length ? ` (${metaParts.join(', ')})` : '';
  const head = count > 1 ? `${count} prompts × ${agentId}${meta}` : `Agent ${agentId}${meta}`;
  const sep = isAg ? ': ' : ' — ';
  return `${head}${planning ? ' (planning turn)' : ''}${sep}${bandText(agentId, count)}`;
}

// The parenthetical after the band. `hedge` is the docs' "preview rates" caveat,
// which the confirmation carries; --dry-run already reads as a projection.
function spendNote(planning, hedge) {
  const parts = [];
  if (hedge) parts.push('preview rates, subject to change');
  if (planning) parts.push(PLAN_NOTE);
  return parts.length ? ` (${parts.join('; ')})` : '';
}

// What the agent runs in the store have plausibly cost, from the same per-task
// bands the guard quotes before each one. A plan chain bills per turn, so this
// counts plans and refinements alongside reports -- that is the number worth
// knowing. Agents with no published band are counted separately rather than
// silently priced at zero. Null when nothing has been billed at all.
function estimatedSpend(agentRows) {
  let low = 0;
  let high = 0;
  let tasks = 0;
  let unpriced = 0;
  for (const a of agentRows) {
    const band = gemini.AGENT_PRICE_BANDS[a.agent];
    if (!band) {
      unpriced += a.n;
      continue;
    }
    low += band[0] * a.n;
    high += band[1] * a.n;
    tasks += a.n;
  }
  if (!tasks && !unpriced) return null;
  // Nothing priced means the total is unknown, NOT zero. Reporting $0.00 for
  // runs that cost real money is the exact dishonesty this guard exists to
  // avoid, so low/high are null and the caller says "unknown" instead.
  if (!tasks) return { low: null, high: null, tasks: 0, unpriced };
  return { low, high, tasks, unpriced };
}

// A --dry-run's lines: the sources it would have sent, then the band, the
// honesty note and that nothing went, in the confirmation's order.
function dryRunSpend(agentId, count, planning, src, extra) {
  const e = extra || {};
  const empLine = empiricalCostLine(e.empirical, count);
  const line = `${spendLine(agentId, count, planning, e)}${spendNote(planning, false)}. Nothing submitted (--dry-run).`;
  return [
    ...sources.describe(src),
    ...describeSeed(e.seed),
    ...webhooksMod.describeWebhook(e.webhook),
    ...(empLine ? [empLine] : []),
    line,
  ].join('\n');
}

function empiricalCostForTarget(target) {
  return gemini.lookupEmpiricalCost(store.completedCostRows(), target);
}

function empiricalCostLine(bucket, count) {
  if (!bucket) return null;
  const mult = count && count > 1 ? ` per task (${count} prompts)` : '';
  if (bucket.usd) {
    const u = bucket.usd;
    return (
      `Empirical cost (${u.count} completed run(s) on ${bucket.label}${mult}): ` +
      `p50 $${u.p50.toFixed(6)}, p75 $${u.p75.toFixed(6)}, p90 $${u.p90.toFixed(6)}, p95 $${u.p95.toFixed(6)}`
    );
  }
  if (bucket.tokens) {
    const t = bucket.tokens;
    return (
      `Empirical usage (${t.count} completed run(s) on ${bucket.label}${mult}): ` +
      `p50 ${t.p50} tok, p75 ${t.p75} tok, p90 ${t.p90} tok, p95 ${t.p95} tok`
    );
  }
  return null;
}

function buildContentKeyForRun(spec) {
  return gemini.computeContentKey({
    prompt: spec.prompt,
    model: spec.agent ? null : spec.model,
    agent: spec.agent || null,
    agentModel: spec.agentModel || null,
    systemInstruction: spec.systemInstruction || null,
    collaborativePlanning: spec.collaborativePlanning,
    thinkingLevel: spec.thinkingLevel || null,
    maxOutputTokens: spec.maxOutputTokens,
    serviceTier: spec.serviceTier || null,
    visualization: spec.src && spec.src.visualization ? spec.src.visualization : null,
    environment: spec.envArg || null,
    tools: spec.src && spec.src.tools ? sources.withEnv(spec.src.tools) : null,
    files: spec.src && spec.src.files ? spec.src.files : null,
    seed: spec.seed || null,
  });
}

async function waitForLeasedTask(contentKey, initialLease) {
  const maxWaitMs = Number(process.env.GEMCATCH_LEASE_WAIT_MS) || 15000;
  const deadline = Date.now() + maxWaitMs;
  let lease = initialLease;
  for (;;) {
    const cached = store.findCachedTask(contentKey);
    if (cached) return { kind: 'cached', task: cached };
    if (lease && lease.task_id) {
      const task = store.getTask(lease.task_id);
      if (task) return { kind: 'task', task };
    }
    const inFlight = store.findInFlightTask(contentKey);
    if (inFlight) return { kind: 'task', task: inFlight };
    if (Date.now() >= deadline) return { kind: 'timeout', lease };
    await new Promise((r) => setTimeout(r, 100));
    lease = store.getSpendLease(contentKey);
    if (!lease) {
      const finished = store.findCachedTask(contentKey);
      if (finished) return { kind: 'cached', task: finished };
      return { kind: 'released' };
    }
  }
}

function emitCachedResearch(task, contentKey, opts) {
  if (opts.watch) {
    if (!opts.json) {
      console.error(edim(`Cache hit: serving completed task ${task.id} (0 spend; pass --no-cache to re-run).`));
    }
    const r = cachedResult(task);
    emit(opts.json, { ...resultPayload(task, r.status, r.text, r.citations, r.imagePaths), cached: true, content_key: contentKey }, () => {
      console.log(withSources(r.text, r.citations, r.imagePaths));
      if (task.kind === 'plan') console.error(planFooter(task));
    });
    return;
  }
  emit(
    opts.json,
    {
      id: task.id,
      interaction_id: task.interaction_id,
      status: task.status,
      kind: task.kind || 'task',
      cached: true,
      content_key: contentKey,
      ...(task.environment_id ? { environment_id: task.environment_id } : {}),
    },
    () => console.log(`Cache hit: task ${task.id} already completed (0 spend). Run: gemcatch get ${task.id} (or pass --no-cache to re-run).`)
  );
}

async function handleActiveLease(contentKey, lease, opts) {
  if (opts.watch) {
    const waited = await waitForLeasedTask(contentKey, lease);
    if (waited.kind === 'cached') {
      emitCachedResearch(waited.task, contentKey, opts);
      return true;
    }
    if (waited.kind === 'task') {
      if (isSuccess(waited.task.status) && waited.task.result != null) {
        emitCachedResearch(waited.task, contentKey, opts);
        return true;
      }
      if (!opts.json) {
        console.error(edim(`In-flight lease held by task ${waited.task.id}; attaching watch (no double-spend).`));
      }
      await watchTask(waited.task, DEFAULT_POLL_MS, opts.json, { stream: opts.stream });
      return true;
    }
    if (waited.kind === 'released') return false;
  }
  const active = lease || store.getSpendLease(contentKey);
  const taskId = (active && active.task_id) || null;
  const expiresIso = active && active.expires_at ? new Date(active.expires_at).toISOString() : 'unknown';
  emit(
    opts.json,
    {
      id: taskId,
      status: 'in_flight',
      lease_held: true,
      content_key: contentKey,
      owner: active ? active.owner : null,
      expires_at: active ? active.expires_at : null,
    },
    () =>
      console.log(
        `In-flight spend lease active for this request (task ${taskId || 'pending'}, expires ${expiresIso}). ` +
          `Not double-spending; run: ${taskId ? `gemcatch watch ${taskId}` : 'gemcatch list'} (or pass --force to bypass).`
      )
  );
  return true;
}

function askYesNo(question) {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test((answer || '').trim()));
    });
  });
}

// Returns only when the submission is confirmed; otherwise it exits (declined)
// or throws (no way to ask). Runs BEFORE any row is written, so a declined or
// refused submission leaves the tasks table untouched.
async function confirmSpend(agentId, count, opts, planning, src, extra) {
  const e = extra || {};
  for (const line of sources.describe(src)) console.error(line);
  for (const line of describeSeed(e.seed)) console.error(line);
  for (const line of webhooksMod.describeWebhook(e.webhook)) console.error(line);
  const empLine = empiricalCostLine(e.empirical, count);
  if (empLine) console.error(empLine);
  console.error(`${spendLine(agentId, count, planning, e)}${spendNote(planning, true)}.`);
  if (opts.yes) return;
  // GEMCATCH_ASSUME_TTY lets the offline suite drive the interactive branch
  // through a pipe; real non-TTY callers (cron, CI, scripts) must say --yes.
  const interactive = process.stdin.isTTY || process.env.GEMCATCH_ASSUME_TTY === '1';
  if (!interactive) {
    throw new Error(
      'stdin is not a TTY, so this agent submission cannot be confirmed interactively.\n' +
        '  Pass --yes to confirm the cost above, or --dry-run to preview without submitting.'
    );
  }
  if (!(await askYesNo('Submit? [y/N] '))) {
    console.error('Nothing submitted.');
    process.exit(1);
  }
}

// Shared by research and batch: resolve the agent alias and reject the
// ambiguous combination before anything is stored or sent. `--model` counts
// only when the user actually typed it -- commander fills in the default
// otherwise, and the default must not poison every agent run.
function resolveAgentOpts(opts, cmd) {
  if (!opts.agent) {
    // Collaborative planning is an agent_config field on an agent run. A model
    // run has no plan turn at all, so --plan without --agent is a mistake worth
    // naming rather than a flag that quietly does nothing.
    if (opts.plan) {
      throw new Error(
        '--plan is a research-agent feature: collaborative planning applies to an agent, not a model, ' +
          'and a model run has no plan turn.\n  Try: --agent deep-research --plan'
      );
    }
    if (opts.agentModel) {
      throw new Error('--agent-model applies to --agent runs, not model runs (use -m/--model)');
    }
    if (opts.env !== undefined) {
      throw new Error('--env applies to --agent runs, not model runs');
    }
    if (opts.seed !== undefined) {
      throw new Error('--seed applies to --agent antigravity runs, not model runs');
    }
    if (opts.seedPath !== undefined) {
      throw new Error('--seed-path applies to --agent antigravity runs, not model runs');
    }
    if (opts.seedExclude && opts.seedExclude.length) {
      throw new Error('--seed-exclude applies to --agent antigravity runs, not model runs');
    }
    if (opts.seedGitignore) {
      throw new Error('--seed-gitignore applies to --agent antigravity runs, not model runs');
    }
    if (cmd.getOptionValueSource('seedOverwrite') === 'cli') {
      throw new Error('--seed-overwrite / --no-seed-overwrite applies to --agent antigravity runs, not model runs');
    }
    return null;
  }
  if (cmd.getOptionValueSource('model') === 'cli') {
    throw new Error(
      '--model and --agent are mutually exclusive: an agent run is submitted with `agent` ' +
        'instead of `model`, and the agent picks its own models. Drop one of the two.'
    );
  }
  const agent = gemini.resolveAgent(opts.agent);
  opts.agentModel = gemini.validateAgentModel(opts.agentModel, agent);
  if (opts.plan && gemini.isAntigravityAgent(agent)) {
    throw new Error('--plan applies to Deep Research agents, not antigravity');
  }
  if (opts.env !== undefined) {
    if (!gemini.isAntigravityAgent(agent)) {
      throw new Error(`--env applies to antigravity agents, not ${agent}`);
    }
    if (!String(opts.env).trim()) {
      throw new Error('--env requires a value (remote, an environment_id, or none)');
    }
  }
  if (opts.seed !== undefined && !gemini.isAntigravityAgent(agent)) {
    throw new Error(`--seed applies to antigravity agents, not ${agent}`);
  }
  if (opts.seedPath !== undefined && !gemini.isAntigravityAgent(agent)) {
    throw new Error(`--seed-path applies to antigravity agents, not ${agent}`);
  }
  if (opts.seedExclude && opts.seedExclude.length && !gemini.isAntigravityAgent(agent)) {
    throw new Error(`--seed-exclude applies to antigravity agents, not ${agent}`);
  }
  if (opts.seedGitignore && !gemini.isAntigravityAgent(agent)) {
    throw new Error(`--seed-gitignore applies to antigravity agents, not ${agent}`);
  }
  if (cmd.getOptionValueSource('seedOverwrite') === 'cli' && !gemini.isAntigravityAgent(agent)) {
    throw new Error(`--seed-overwrite / --no-seed-overwrite applies to antigravity agents, not ${agent}`);
  }
  return agent;
}

function resolvedEnvArg(opts, agent) {
  if (opts.env !== undefined) return String(opts.env).trim();
  return gemini.isAntigravityAgent(agent) ? 'remote' : undefined;
}

function dbEnvId(envArg) {
  return typeof envArg === 'string' && envArg && envArg !== 'remote' && envArg !== 'none' ? envArg : null;
}

function seedOptsFromCmd(opts, cmd) {
  return {
    exclude: opts.seedExclude,
    gitignore: opts.seedGitignore,
    overwrite: opts.seedOverwrite,
    explicitOverwrite: cmd.getOptionValueSource('seedOverwrite') === 'cli',
  };
}

function resolveSeed(seedRaw, seedPathRaw, envArg, seedOpts) {
  const o = Array.isArray(seedOpts) ? { exclude: seedOpts } : seedOpts || {};
  const extraExcludes = Array.isArray(o.exclude) ? o.exclude.filter(Boolean) : [];
  const gitignore = !!o.gitignore;
  const overwrite = o.overwrite !== false;
  const explicitOverwrite = !!o.explicitOverwrite;
  if (seedRaw === undefined) {
    if (seedPathRaw !== undefined) throw new Error('--seed-path requires --seed');
    if (extraExcludes.length) throw new Error('--seed-exclude requires --seed');
    if (gitignore) throw new Error('--seed-gitignore requires --seed');
    if (explicitOverwrite) throw new Error('--seed-overwrite / --no-seed-overwrite requires --seed');
    return null;
  }
  if (envArg === 'none') {
    throw new Error('--seed cannot be used with --env none (no sandbox environment to seed)');
  }
  const rawPath = seedPathRaw === undefined ? '/workspace' : String(seedPathRaw);
  const trimmedPath = rawPath.trim();
  if (!trimmedPath || trimmedPath.includes('\0')) {
    throw new Error('--seed-path must be a non-empty sandbox directory path');
  }
  const parts = trimmedPath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '.' || p === '..')) {
    throw new Error(`--seed-path '${rawPath}' must name a safe sandbox subdirectory (e.g. /workspace)`);
  }
  const remotePath = parts.join('/');
  const target = `/${remotePath}`;
  const spec = String(seedRaw).trim();
  if (!spec) throw new Error('--seed requires a local directory/file path or an https:// git repository URL');

  const isHttps = /^https:\/\//i.test(spec);
  const hasOtherScheme = !isHttps && /^[a-z][a-z0-9+.-]*:\/\//i.test(spec);
  const isScpGit = /^[^/\\@]+@[^:/\\]+:.+/.test(spec);
  if (hasOtherScheme || isScpGit) {
    throw new Error(`--seed ${sources.shownUrl(spec)}: only local paths and https:// git URLs are supported`);
  }
  if (isHttps) {
    let parsed;
    try {
      parsed = new URL(spec);
    } catch (_) {
      throw new Error(`--seed ${sources.shownUrl(spec)}: invalid repository URL`);
    }
    if (!parsed.hostname || !parsed.pathname || parsed.pathname === '/') {
      throw new Error(`--seed ${sources.shownUrl(spec)}: invalid git repository URL`);
    }
    if (dbEnvId(envArg)) {
      throw new Error(
        `--seed with a git repository URL cannot be combined with an existing --env '${envArg}'; ` +
          'use --env remote or seed a local path instead'
      );
    }
    if (extraExcludes.length) {
      throw new Error('--seed-exclude applies to local paths, not git repository URLs');
    }
    if (gitignore) {
      throw new Error('--seed-gitignore applies to local paths, not git repository URLs');
    }
    if (explicitOverwrite) {
      throw new Error('--seed-overwrite / --no-seed-overwrite applies to local paths, not git repository URLs');
    }
    return {
      kind: 'repository',
      source: spec,
      shownSource: sources.shownUrl(spec),
      remotePath,
      target,
    };
  }

  const exclude = extraExcludes.length ? [...tar.DEFAULT_EXCLUDES, ...extraExcludes] : undefined;
  const info = tar.inspectDirectory(spec, { exclude, gitignore });
  return {
    kind: 'local',
    source: spec,
    rootPath: info.rootPath,
    isFile: info.isFile,
    fileCount: info.fileCount,
    rawBytes: info.rawBytes,
    exclude,
    gitignore,
    overwrite,
    remotePath,
    target,
  };
}

function describeSeed(seed) {
  if (!seed) return [];
  if (seed.kind === 'repository') {
    return [`Seed: ${seed.shownSource} -> ${seed.target} (git repository)`];
  }
  const noun = seed.fileCount === 1 ? 'file' : 'files';
  const flags = [
    ...(seed.gitignore ? ['.gitignore'] : []),
    ...(seed.overwrite === false ? ['no-overwrite'] : []),
  ];
  const suffix = flags.length ? `, ${flags.join(', ')}` : '';
  return [`Seed: ${seed.source} -> ${seed.target} (${seed.fileCount} ${noun}, ${sources.size(seed.rawBytes)}${suffix})`];
}

function previewSeed(seed) {
  if (!seed) return {};
  if (seed.kind === 'repository') {
    return { seed: { type: 'repository', source: seed.shownSource, target: seed.target } };
  }
  return {
    seed: {
      type: 'local',
      source: seed.source,
      target: seed.target,
      file_count: seed.fileCount,
      bytes: seed.rawBytes,
      ...(seed.gitignore ? { gitignore: true } : {}),
      ...(seed.overwrite === false ? { overwrite: false } : {}),
    },
  };
}

function repositoryEnvironment(seed) {
  return { type: 'remote', sources: [{ type: 'repository', source: seed.source, target: seed.target }] };
}

async function uploadSeedArchive(seed, envArg, archive) {
  let envId = dbEnvId(envArg);
  if (!envId) {
    console.error(edim('Creating remote sandbox environment...'));
    const created = await gemini.createEnvironment({});
    const rawId = created && (created.id || created.name);
    envId = rawId ? gemini.environmentResourceName(rawId).replace(/^environments\//, '') : null;
    if (!envId) throw new Error('environments.create did not return an environment id');
  }
  console.error(
    edim(`Seeding ${archive.fileCount} file(s) (${sources.size(archive.bytes)} archive) into ${envId}:${seed.target}...`)
  );
  await gemini.uploadEnvironmentFile(envId, seed.remotePath, archive.buffer, {
    extract: true,
    overwrite: seed.overwrite,
  });
  return envId;
}

async function prepareSeedEnvironment(seed, envArg) {
  if (!seed) return envArg;
  if (seed.kind === 'repository') return repositoryEnvironment(seed);
  const archive = tar.packDirectory(seed.source, { exclude: seed.exclude, gitignore: seed.gitignore });
  return uploadSeedArchive(seed, envArg, archive);
}

// --- sources --------------------------------------------------------------

// --attach, --pages, --sheet, --cells, --clip, --fps and --layers (models and
// agents), plus --mcp*, --file-search, --no-web and --visualize (agent-only).
// Each command gets its own MCP and attachment parsers so positional modifiers
// share one list.
function addSourceOptions(cmd) {
  const mcp = sources.mcpOptionParsers();
  const att = sources.attachOptionParsers();
  const collect = (v, list) => (list || []).concat(v);
  return cmd
    .optionsGroup('Attachments (models and agents):')
    .option('--attach <path|url>', 'attach a PDF, Office doc, OpenDocument, CSV, image, audio, video, or YouTube URL (repeatable)', att.attach)
    .option('--pages <start-end>', 'page range for PDF/Word/presentation attachments (e.g. 1-10)', att.pages)
    .option('--sheet <index>', '1-indexed worksheet for spreadsheet attachments (.xlsx, .xls, .ods)', att.sheet)
    .option('--cells <range>', 'A1 cell range for spreadsheet attachments (e.g. A1:Z99)', att.cells)
    .option('--clip <range>', 'time range for video/audio attachments (e.g. 0s-60s, 7:00-7:45)', att.clip)
    .option('--fps <n>', 'frame sampling rate in (0, 24] for video attachments', att.fps)
    .option('--layers <csv>', 'content layers for video attachments (frames,audio,transcript)', att.layers)
    .optionsGroup('Agent sources & charts (needs --agent):')
    .option('--mcp <url>', 'let the agent call this remote MCP server (repeatable)', mcp.mcp)
    .option('--mcp-name <name>', 'name for the --mcp before it (default: its host)', mcp.name)
    .option('--mcp-header <header>', "'Name: value' header for the --mcp before it; ${VAR} reads the environment", mcp.header)
    .option('--mcp-allow <tools>', 'comma-separated tools the --mcp before it may call', mcp.allow)
    .option('--file-search <store>', 'let the agent search this File Search store (repeatable)', collect)
    .option('--no-web', 'drop Google Search and URL Context; needs --mcp, --file-search or --attach')
    .option('--visualize', 'let the agent draw charts; they are saved as image files');
}

function addWebhookOptions(cmd) {
  const collect = (v, list) => (list || []).concat(v);
  return cmd
    .optionsGroup('Webhooks (models and agents):')
    .option('--webhook <url>', 'push completion notifications to this callback URL (repeatable; https:// or localhost)', collect)
    .option('--webhook-meta <key=value>', 'attach user_metadata key=value to --webhook deliveries (repeatable)', collect);
}

function addModelConfigOptions(cmd) {
  return cmd
    .addOption(
      new Option(
        '--thinking-level <level>',
        'reasoning depth for model runs (minimal, low, medium, high, xhigh)'
      ).choices(gemini.THINKING_LEVELS)
    )
    .option(
      '--max-output-tokens <n>',
      `maximum output tokens (1..${gemini.MAX_OUTPUT_TOKENS_LIMIT}; > ${gemini.LONG_DECODE_THRESHOLD} enables multi-hop Long Decode)`
    )
    .option(
      '--tier <tier>',
      'inference service tier for model runs (standard, flex, priority; default: GEMCATCH_SERVICE_TIER or standard)'
    );
}

function addAgentExecOptions(cmd) {
  const collect = (v, list) => (list || []).concat(v);
  return cmd
    .option('--agent-model <id>', `model for antigravity agent (${gemini.ANTIGRAVITY_MODELS.join(', ')})`)
    .option('--env <remote|id>', "sandbox environment for agent runs ('remote', an environment_id, or 'none')")
    .option('--seed <path|url>', 'seed sandbox workspace from a local path or https git URL (--agent antigravity)')
    .option('--seed-path <sandbox-dir>', 'target directory inside the sandbox for --seed (default: /workspace)')
    .option('--seed-exclude <glob>', 'extra directory or file glob to exclude when seeding locally (repeatable)', collect)
    .option('--seed-gitignore', 'respect .gitignore rules when seeding a local directory')
    .option('--seed-overwrite', 'overwrite existing files in the sandbox when seeding (default)')
    .option('--no-seed-overwrite', 'fail with 409 Conflict instead of overwriting existing sandbox files');
}

function addWatchStreamOptions(cmd) {
  return cmd
    .option('--stream', 'stream live thought summaries over SSE when waiting (default)')
    .option('--no-stream', 'use polling instead of SSE streaming when waiting');
}

function resolveModelConfig(opts, model, agent, cfgOpts) {
  gemini.validateThinkingLevel(opts.thinkingLevel, model, agent);
  const maxOutputTokens = gemini.validateMaxOutputTokens(opts.maxOutputTokens, agent);
  const rawTier =
    opts.tier !== undefined
      ? opts.tier
      : opts.serviceTier !== undefined
        ? opts.serviceTier
        : agent
          ? undefined
          : gemini.DEFAULT_SERVICE_TIER;
  const serviceTier = gemini.validateServiceTier(rawTier, agent);
  if (!(cfgOpts && cfgOpts.quiet) && maxOutputTokens !== undefined && maxOutputTokens > gemini.LONG_DECODE_THRESHOLD) {
    console.error(
      `Note: --max-output-tokens ${maxOutputTokens} exceeds ${gemini.LONG_DECODE_THRESHOLD} and triggers multi-hop Long Decode ` +
        '(each hop re-prefills prior tokens, discounted 95% by implicit caching).'
    );
  }
  return { thinkingLevel: opts.thinkingLevel, maxOutputTokens, serviceTier };
}

function serviceTierLabel(serviceTier) {
  if (serviceTier === 'flex') return 'tier: flex, 50% off standard paid rates';
  if (serviceTier === 'priority') return 'tier: priority, 1.8x standard paid rates';
  if (serviceTier === 'standard') return 'tier: standard';
  return null;
}

function modelConfigLabel(thinkingLevel, maxOutputTokens, serviceTier) {
  const parts = [];
  if (thinkingLevel) parts.push(`thinking: ${thinkingLevel}`);
  if (maxOutputTokens !== undefined) parts.push(`max_output_tokens: ${maxOutputTokens}`);
  const tierPart = serviceTierLabel(serviceTier);
  if (tierPart) parts.push(tierPart);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

function modelConfigJson(thinkingLevel, maxOutputTokens, serviceTier) {
  return {
    ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
    ...(maxOutputTokens !== undefined ? { max_output_tokens: maxOutputTokens } : {}),
    ...(serviceTier ? { service_tier: serviceTier } : {}),
  };
}

// Reads the inline attachments and uploads the rest. Runs after the spend is
// confirmed and before any row is written, so a failed upload costs nothing.
// A plan is continued later, so it is told when its uploads expire.
async function attachFiles(files, planning) {
  const attached = await sources.materialize(files, gemini.upload, (a) => {
    console.error(edim(`Uploading ${a.source} (${sources.size(a.bytes)}) to the Files API...`));
  });
  const expiry = Math.min(...attached.record.map((a) => a.expires_at || Infinity));
  if (planning && expiry !== Infinity) {
    const when = new Date(expiry).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    console.error(`Note: the uploaded files expire at ${when}; a refine or approve after that will probably fail.`);
  }
  return attached;
}

// What a submitted turn records about its sources. Tools are stored with their
// header values because a later turn of the chain has to send them again.
function sourceColumns(src, record) {
  return {
    toolsJson: src.tools ? JSON.stringify(src.tools) : null,
    attachmentsJson: record && record.length ? JSON.stringify(record) : null,
    visualization: src.visualization || null,
  };
}

// The source fields of a gemini.submit call, with ${VAR} header values filled in.
function sourceArgs(src, items) {
  return { tools: sources.withEnv(src.tools), attachments: items, visualization: src.visualization };
}

// The sources a later turn inherits from the row it continues. Attachments went
// with the first turn and are already in the conversation, so none are resent.
function storedSources(task) {
  let tools;
  try {
    tools = task.tools_json ? JSON.parse(task.tools_json) : undefined;
  } catch (_) {
    throw new Error(`task ${task.id} has an unreadable tools_json column, so its tools can't be sent again`);
  }
  sources.withEnv(tools);
  return { tools, files: [], visualization: task.visualization || undefined };
}

// Server text about a task can quote its MCP headers or attachment URLs back.
function redactFor(task, text) {
  const urls = (parseList(chainRoot(task).attachments_json) || []).filter((a) => a.via === 'url').map((a) => a.source);
  return sources.redactText(text, parseList(task.tools_json), urls);
}

function maskRaw(raw, task) {
  const shown = raw && raw.tools ? { ...raw, tools: sources.redactTools(raw.tools) } : raw;
  return redactFor(task, JSON.stringify(shown, null, 2));
}

// --- plan chains ----------------------------------------------------------

// `collaborative_planning: true` makes the agent return a research plan instead
// of a report. That plan is a decision point, not a deliverable: you read it,
// optionally `refine` it, and `approve` it to spend on the research run itself.
// Each turn is its own task row, linked to the one it continues by parent_id
// locally and by previous_interaction_id on the wire.

// What the approval turn sends as `input`. The plan is already in the
// conversation via previous_interaction_id, so this turn only has to say yes --
// the docs' own example sends a one-line confirmation, not the question again.
const APPROVE_INPUT = 'Plan looks good, proceed with the research.';

// The reason refresh() records when a poll 404s. Named because `approve` reads
// it back to tell an expired plan apart from any other terminal one.
const EXPIRED_ERROR = 'interaction not found (expired or deleted)';

const RETENTION_NOTE =
  'The Interactions API retains interactions for 1 day on the free tier (55 days on paid).';

// A finished plan is a decision point, so the next command is spelled out under
// it. Guidance, so it goes to stderr like the rest -- `gemcatch get <plan> >
// plan.md` still captures only the plan.
function planFooter(task) {
  return `Approve with: gemcatch approve ${task.id}   ·   Refine with: gemcatch refine ${task.id} "..."`;
}

// The result payload for `get`/`watch`. The plan-chain fields ride along only on
// a plan row, so a model run's --json shape is exactly what it always was.
function resultPayload(task, status, result, citations, images) {
  const p = { id: task.id, status, result, citations: citations || null };
  if (images && images.length) p.images = images;
  if (task.environment_id) p.environment_id = task.environment_id;
  if (task.kind === 'plan') {
    p.kind = 'plan';
    p.approve = `gemcatch approve ${task.id}`;
    p.refine = `gemcatch refine ${task.id} "<instruction>"`;
  }
  return p;
}

function cachedResult(task) {
  return {
    status: task.status,
    text: task.result,
    citations: parseList(task.citations),
    imagePaths: parseList(task.images_json),
    continuationToken: task.continuation_token || null,
  };
}

function resumablePayload(task, r) {
  return {
    id: task.id,
    status: r.status,
    result: r.text || null,
    continuation_token: r.continuationToken || task.continuation_token || null,
    continue: `gemcatch continue ${task.id}`,
  };
}

function printResumable(task, r, json) {
  emit(json, resumablePayload(task, r), () => {
    if (r.text) {
      console.log(withSources(r.text, r.citations, r.imagePaths));
      console.error(`Task ${task.id}: ${ecolorStatus(r.status)}. Continue with: gemcatch continue ${task.id}`);
    } else {
      console.log(
        `Task ${task.id}: ${colorStatus(r.status)}, paused at hop limit. Continue with: gemcatch continue ${task.id}`
      );
    }
  });
}

function printResult(task, r, json) {
  emit(json, resultPayload(task, r.status, r.text, r.citations, r.imagePaths), () => {
    console.log(withSources(r.text, r.citations, r.imagePaths));
    if (task.kind === 'plan') console.error(planFooter(task));
  });
}

function ensureContinuable(task, noun, verb, freshHint) {
  if (task.status === 'incomplete' && task.error === EXPIRED_ERROR) {
    die(
      new Error(
        `${noun} ${task.id}'s interaction was dropped server-side, so it can no longer be continued.\n` +
          `  ${RETENTION_NOTE}\n` +
          `  ${freshHint}`
      )
    );
  }
  if (isResumable(task.status)) {
    die(
      new Error(
        `${noun} ${task.id} paused (${task.status}), so there is nothing to ${verb} yet.\n` +
          `  Resume it first: gemcatch continue ${task.id}`
      )
    );
  }
  // A task that finished any way other than `completed` is never coming back, so
  // "wait for it" would be wrong advice. Only a task still in flight gets
  // pointed at `watch`.
  if (isDone(task.status) && !isSuccess(task.status)) {
    die(new Error(`${noun} ${task.id} ended ${task.status}, so there is nothing to ${verb}.\n  ${freshHint}`));
  }
  if (!isSuccess(task.status)) {
    die(
      new Error(
        `${noun} ${task.id} has not completed yet (status: ${task.status}), so there is nothing to ${verb}.\n` +
          `  Wait for it: gemcatch watch ${task.id}`
      )
    );
  }
  if (!task.interaction_id) die(new Error(`${noun} ${task.id} was never submitted.`));
  return task;
}

function needContinuationTarget(id) {
  const task = needTask(id);
  if (task.status === 'incomplete' && task.error === EXPIRED_ERROR) {
    die(
      new Error(
        `Task ${task.id}'s interaction was dropped server-side, so it can no longer be continued.\n` +
          `  ${RETENTION_NOTE}\n` +
          '  Start a fresh task: gemcatch research "<prompt>"'
      )
    );
  }
  if (isSuccess(task.status)) {
    die(
      new Error(
        `Task ${task.id} already completed, so there is nothing to continue.\n` +
          `  Ask a follow-up instead: gemcatch followup ${task.id} "<instruction>"`
      )
    );
  }
  if (!isDone(task.status)) {
    die(
      new Error(
        `Task ${task.id} has not paused for continuation yet (status: ${task.status}).\n` +
          `  Wait for it: gemcatch watch ${task.id}`
      )
    );
  }
  if (!isResumable(task.status) && !(task.status === 'incomplete' && task.continuation_token)) {
    die(
      new Error(
        `Task ${task.id} ended ${task.status} with no continuation token, so it cannot be continued.\n` +
          '  Start a fresh task: gemcatch research "<prompt>"'
      )
    );
  }
  if (!task.continuation_token) {
    die(new Error(`Task ${task.id} has status ${task.status} but no continuation_token was returned.`));
  }
  if (!task.interaction_id) die(new Error(`Task ${task.id} was never submitted.`));
  return task;
}

// Both plan continuation commands need a plan row that completed and whose
// interaction the server can still resolve.
function needPlan(id, verb) {
  const task = needTask(id);
  if (task.kind !== 'plan') {
    die(
      new Error(
        `Task ${task.id} is not a plan (kind: ${task.kind || 'task'}), so there is nothing to ${verb}.\n` +
          '  Plans come from: gemcatch research "<prompt>" --agent deep-research --plan'
      )
    );
  }
  return ensureContinuable(
    task,
    'Plan',
    verb,
    `Submit a fresh plan: gemcatch research "<prompt>" --agent ${task.agent || '<agent>'} --plan`
  );
}

function findApprovedReports(planId) {
  const reports = [];
  const seen = new Set([planId]);
  const queue = [planId];
  while (queue.length) {
    const cur = queue.shift();
    for (const child of store.childTasks(cur)) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (child.kind === 'report') reports.push(child);
      else if (child.kind === 'plan') queue.push(child.id);
    }
  }
  return reports;
}

// Accepts any completed task, report, or followup; rejects unapproved plans
// (and steers an approved plan to its report when unique).
function needFollowupTarget(id) {
  let task = needTask(id);
  if (task.kind === 'plan') {
    const reports = findApprovedReports(task.id);
    if (!reports.length) {
      die(
        new Error(
          `Plan ${task.id} has not been approved yet, so there is nothing to follow up.\n` +
            `  Approve it first: gemcatch approve ${task.id}   ·   Or revise it: gemcatch refine ${task.id} "..."`
        )
      );
    }
    if (reports.length > 1) {
      die(
        new Error(
          `Plan ${task.id} has ${reports.length} approved reports (${reports.map((r) => r.id).join(', ')}); pass the report ID to followup.`
        )
      );
    }
    task = reports[0];
  }
  const noun = task.kind === 'report' ? 'Report' : 'Task';
  const freshHint = task.agent
    ? `Submit a fresh run: gemcatch research "<prompt>" --agent ${task.agent}`
    : 'Start a fresh task: gemcatch research "<prompt>"';
  return ensureContinuable(task, noun, 'follow up', freshHint);
}

// A task can complete locally and still expire server-side before you continue
// it, in which case the continuation 404s on an id the user never typed. Name
// the retention window instead of passing that through raw.
function expiredHint(err, target) {
  if (!err || err.httpStatus !== 404) return err;
  const isPlan = target.kind === 'plan';
  const what = isPlan ? "the plan's" : "the task's";
  const retry = isPlan
    ? `Submit a fresh plan: gemcatch research "<prompt>" --agent ${target.agent || '<agent>'} --plan`
    : 'Start a fresh task: gemcatch research "<prompt>"';
  const e = new Error(
    `${what} interaction (${target.interaction_id}) is gone server-side, so it cannot be continued.\n` +
      `  ${RETENTION_NOTE}\n` +
      `  ${retry}`
  );
  e.code = 'API_ERROR';
  e.httpStatus = 404;
  return e;
}

function warnExpiredUploads(task) {
  // Warned, not refused: whether the server still needs the files once the
  // conversation has read them is not documented.
  const expired = (parseList(chainRoot(task).attachments_json) || []).filter(
    (a) => a.expires_at && a.expires_at < Date.now()
  );
  if (expired.length) {
    console.error(
      `Note: ${expired.map((a) => a.source).join(', ')} expired from the Files API, so this turn will probably fail.`
    );
  }
}

// The first turn of a plan chain. A report row is displayed under the question
// that started the chain rather than the "plan looks good" line actually sent --
// that is what keeps `list` and `export` reading as research instead of as
// protocol chatter.
function chainRoot(task) {
  let cur = task;
  const seen = new Set([task.id]);
  while (cur.parent_id && !seen.has(cur.parent_id)) {
    seen.add(cur.parent_id);
    const parent = store.getTask(cur.parent_id);
    if (!parent) break;
    cur = parent;
  }
  return cur;
}

// `refine` (another plan) and `approve` (the report) are the same submission --
// same agent, same tag, linked to the plan by previous_interaction_id --
// differing only in the collaborative_planning flag they send, the kind they
// store and the line they print. So they share one path, and the spend guard is
// on it exactly once.
async function continuePlan(plan, opts, turn) {
  let id;
  try {
    const src = storedSources(plan);
    if (opts.dryRun) {
      emit(
        opts.json,
        {
          dry_run: true,
          agent: plan.agent,
          kind: turn.kind,
          parent_id: plan.id,
          previous_interaction_id: plan.interaction_id,
          input: turn.input,
          ...sources.preview(src),
        },
        () => console.log(dryRunSpend(plan.agent, 1, turn.planning, src))
      );
      return;
    }
    warnExpiredUploads(plan);
    await confirmSpend(plan.agent, 1, opts, turn.planning, src);
    id = store.createTask({
      prompt: turn.prompt,
      agent: plan.agent,
      tag: plan.tag,
      kind: turn.kind,
      parentId: plan.id,
      collaborativePlanning: turn.planning,
      previousInteractionId: plan.interaction_id,
      ...sourceColumns(src),
    });
    const r = await gemini.submit(turn.input, {
      agent: plan.agent,
      collaborativePlanning: turn.planning,
      previousInteractionId: plan.interaction_id,
      ...sourceArgs(src),
    });
    store.setInteraction(id, r.interactionId, r.status, r.environmentId ? { environment_id: r.environmentId } : undefined);
    emit(
      opts.json,
      { id, interaction_id: r.interactionId, status: r.status, kind: turn.kind, parent_id: plan.id },
      () => console.log(turn.line(id))
    );
  } catch (err) {
    markSubmitFailure(id, err);
    die(expiredHint(err, plan));
  }
}

// --- input ----------------------------------------------------------------

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data.trim()));
    process.stdin.on('error', reject);
  });
}

async function resolvePrompt(arg, opts) {
  if (opts.file) {
    const text = fs.readFileSync(opts.file, 'utf8').trim();
    if (!text) throw new Error(`${opts.file} is empty`);
    return text;
  }
  if (arg === '-') {
    const text = await readStdin();
    if (!text) throw new Error('no prompt on stdin');
    return text;
  }
  if (arg && arg.trim()) return arg.trim();
  throw new Error('provide a prompt, --file <path>, or "-" to read stdin');
}

// --- core -----------------------------------------------------------------

// Persist terminal/resumable output, continuation token, citations, charts, and usage.
function persistOutcome(task, r, parentTask) {
  const extra = {};
  if (isDone(r.status)) {
    if (r.text) r.text = redactFor(task, r.text);
    const resumable = isResumable(r.status) || Boolean(r.continuationToken);
    if (isSuccess(r.status) || resumable) {
      let combined = r.text;
      if (task.kind === 'continuation' && task.parent_id) {
        const parent = parentTask || store.getTask(task.parent_id);
        if (parent && parent.result) combined = parent.result + (r.text || '');
      }
      r.text = combined;
      extra.result = combined;
      // Agent runs return citations with the report; the docs tell users to
      // review them to verify the sources, so they are persisted, not dropped.
      if (r.citations && r.citations.length) {
        r.citations = JSON.parse(redactFor(task, JSON.stringify(r.citations)));
        extra.citations = JSON.stringify(r.citations);
      }
      if (r.images && r.images.length) {
        r.imagePaths = saveImages(task, r.images);
        extra.images_json = JSON.stringify(r.imagePaths);
      }
      if (r.continuationToken) extra.continuation_token = r.continuationToken;
      else if (isSuccess(r.status)) extra.continuation_token = null;
    } else {
      const failText = r.text || (r.raw && r.raw.error && r.raw.error.message) || '';
      if (failText) extra.error = redactFor(task, failText);
    }
  }
  const effectiveObserved = r.observedServiceTier || task.observed_service_tier || null;
  if (r.observedServiceTier) {
    extra.observed_service_tier = r.observedServiceTier;
    task.observed_service_tier = r.observedServiceTier;
  }
  if (r.usage) {
    extra.usage = JSON.stringify(r.usage);
    const costUsd = gemini.resolveTaskCostUsd({
      ...task,
      usage: r.usage,
      observed_service_tier: effectiveObserved,
      estimated_cost_usd: null,
    });
    if (costUsd !== null) extra.estimated_cost_usd = costUsd;
  }
  if (r.environmentId) {
    extra.environment_id = r.environmentId;
    task.environment_id = r.environmentId;
  }
  if (r.lastEventId) extra.last_event_id = r.lastEventId;
  store.setStatus(task.id, r.status, extra);
  if (isDone(r.status)) {
    store.releaseSpendLeaseByTask(task.id);
  } else {
    store.heartbeatSpendLeaseByTask(task.id);
  }
  return r;
}

function recordSubmitResult(id, r, parentTask) {
  store.setInteraction(id, r.interactionId, r.status, {
    ...(r.environmentId ? { environment_id: r.environmentId } : {}),
    ...(r.lastEventId ? { last_event_id: r.lastEventId } : {}),
    ...(r.observedServiceTier ? { observed_service_tier: r.observedServiceTier } : {}),
  });
  if (isDone(r.status) || r.continuationToken || r.usage) {
    persistOutcome(store.getTask(id), r, parentTask);
  }
}

// Poll one task and persist whatever came back.
async function refresh(task) {
  if (!task.interaction_id) return { status: task.status, text: null, usage: null };
  let r;
  try {
    r = await gemini.poll(task.interaction_id, { isAgent: !!task.agent });
  } catch (err) {
    // A 404 is genuine and permanent: the interaction is gone -- dropped after
    // the free tier's 24h retention, or deleted -- and it will 404 identically
    // forever (a 4xx never retries). Retire the task locally so it leaves the
    // active set, instead of the daemon or a watch loop polling a ghost until
    // the end of time. Any other error (5xx, network) is transient and is
    // re-thrown for the caller to retry on its next pass.
    if (err && err.httpStatus === 404) {
      store.setStatus(task.id, 'incomplete', { error: EXPIRED_ERROR, continuation_token: null });
      store.releaseSpendLeaseByTask(task.id);
      return { status: 'incomplete', text: null, usage: null, raw: null };
    }
    throw err;
  }
  persistOutcome(task, r);
  // A digest has no images of its own but lists its sources' (see digest).
  if (!r.imagePaths) r.imagePaths = parseList(task.images_json);
  return r;
}

// Only a failed *submit* should mark a task failed. Once it has an
// interaction_id it is live on the server, and a later watch/poll error must
// never overwrite it to failed -- that would drop it from the active set and the
// daemon would abandon a task whose result is still coming. Leave it active; the
// daemon (or a later `get`) collects it. Every command that submits calls this
// on its way out, so the rule cannot drift between them.
function markSubmitFailure(id, err) {
  if (!id) return;
  const t = store.getTask(id);
  if (!t || !t.interaction_id) {
    store.setStatus(id, 'failed', { error: err.message });
    store.releaseSpendLeaseByTask(id);
  }
}

// Bounds how many polls or submits are open at once. The *rate* limit is
// enforced in gemini.js (GEMCATCH_RPM), which keeps fan-out inside the free
// tier's requests-per-minute allowance.
const mapLimit = verifyMod.mapLimit;

const program = new Command();
program
  .name('gemcatch')
  .description("Fire-and-forget research tasks on Gemini's Interactions API (background execution).")
  .version(require('./package.json').version)
  // An unknown `--flag=value` is echoed whole, and the value may be a token.
  .configureOutput({ outputError: (str, write) => write(str.replace(/(unknown option '[^'=]*)=[^']*'/g, "$1=...'")) });

// --- research -------------------------------------------------------------

const research = program
  .command('research')
  .argument('[prompt]', 'what you want researched; "-" reads stdin')
  .option('-f, --file <path>', 'read the prompt from a file')
  .option('-m, --model <id>', 'model to use', gemini.DEFAULT_MODEL)
  .option('-a, --agent <id>', 'submit to a research agent instead of a model (e.g. deep-research, antigravity)')
  .option('--plan', 'ask the agent for a research plan first, to refine and approve (needs --agent deep-research)')
  .option('-s, --system <text>', 'system instruction')
  .option('-t, --tag <tag>', 'label for filtering with `gemcatch list --tag`')
  .option('-w, --watch', 'wait for the result instead of exiting')
  .option('--no-cache', 'bypass completed SQLite memoization cache (still respects active in-flight spend leases)')
  .option('--force', 'bypass both memoized cache and active in-flight spend leases; always submit a fresh request')
  .option('--yes', 'confirm the agent cost without asking (required when stdin is not a TTY)')
  .option('--dry-run', 'show what would be submitted (and what it would cost); submit nothing')
  .option('--json', 'machine-readable output');
addAgentExecOptions(research);
addWatchStreamOptions(research);
addModelConfigOptions(research);
addSourceOptions(research);
addWebhookOptions(research)
  .description('submit a background task and exit immediately')
  .action(async (promptArg, opts, cmd) => {
    let id;
    let heldLease = null;
    try {
      const agent = resolveAgentOpts(opts, cmd);
      const envArg = resolvedEnvArg(opts, agent);
      const seed = resolveSeed(opts.seed, opts.seedPath, envArg, seedOptsFromCmd(opts, cmd));
      const cfg = resolveModelConfig(opts, agent ? null : opts.model, agent);
      const src = await sources.resolve(opts, agent);
      const wh = webhooksMod.resolveWebhookOptions(opts);
      for (const w of src.warnings.concat(wh.warnings)) console.error(`Note: ${w}`);
      const prompt = await resolvePrompt(promptArg, opts);
      // undefined, not false: an ordinary run must keep sending no agent_config
      // at all, exactly as it did before collaborative planning existed.
      const planning = opts.plan ? true : undefined;
      const contentKey = buildContentKeyForRun({
        prompt,
        model: opts.model,
        agent,
        agentModel: opts.agentModel,
        systemInstruction: opts.system,
        collaborativePlanning: planning,
        thinkingLevel: cfg.thinkingLevel,
        maxOutputTokens: cfg.maxOutputTokens,
        serviceTier: cfg.serviceTier,
        src,
        seed,
        envArg,
      });
      const empirical = empiricalCostForTarget({ model: agent ? null : opts.model, agent, agentModel: opts.agentModel });
      const bypassCache = opts.cache === false || Boolean(opts.force);
      const bypassLease = Boolean(opts.force);

      if (opts.dryRun) {
        const cached = bypassCache ? null : store.findCachedTask(contentKey);
        const activeLease = bypassLease ? null : store.getSpendLease(contentKey);
        emit(
          opts.json,
          {
            dry_run: true,
            agent: agent || null,
            model: agent ? null : opts.model,
            ...(opts.agentModel ? { agent_model: opts.agentModel } : {}),
            ...(envArg ? { environment: envArg } : {}),
            ...previewSeed(seed),
            ...modelConfigJson(cfg.thinkingLevel, cfg.maxOutputTokens, cfg.serviceTier),
            plan: !!opts.plan,
            prompt,
            content_key: contentKey,
            ...(cached ? { cache_hit: { id: cached.id, created_at: cached.created_at } } : {}),
            ...(activeLease
              ? { active_lease: { owner: activeLease.owner, task_id: activeLease.task_id, expires_at: activeLease.expires_at } }
              : {}),
            ...(empirical ? { empirical_cost_quantiles: empirical } : {}),
            ...sources.preview(src),
            ...webhooksMod.previewWebhook(wh),
          },
          () => {
            if (agent) {
              console.log(
                dryRunSpend(agent, 1, opts.plan, src, { agentModel: opts.agentModel, env: envArg, seed, empirical, webhook: wh })
              );
            } else {
              for (const line of sources.describe(src)) console.log(line);
              for (const line of webhooksMod.describeWebhook(wh)) console.log(line);
              const empLine = empiricalCostLine(empirical, 1);
              if (empLine) console.log(empLine);
              const label = modelConfigLabel(cfg.thinkingLevel, cfg.maxOutputTokens, cfg.serviceTier);
              console.log(`Would submit to ${opts.model}${label}: ${snippet(prompt)}. Nothing submitted (--dry-run).`);
            }
            if (cached) console.log(`Memoization: cache hit on completed task ${cached.id} (0 spend unless --no-cache).`);
            else if (activeLease) {
              console.log(`Spend lease: active in-flight lease held (task ${activeLease.task_id || 'pending'}).`);
            }
          }
        );
        return;
      }

      if (!bypassCache) {
        const cached = store.findCachedTask(contentKey);
        if (cached) {
          emitCachedResearch(cached, contentKey, opts);
          return;
        }
      }
      if (!bypassLease) {
        const preLease = store.getSpendLease(contentKey);
        if (preLease && (await handleActiveLease(contentKey, preLease, opts))) {
          return;
        }
      }

      if (agent) {
        await confirmSpend(agent, 1, opts, opts.plan, src, {
          agentModel: opts.agentModel,
          env: envArg,
          seed,
          empirical,
          webhook: wh,
        });
      }

      if (!bypassLease) {
        const owner = store.newLeaseOwner();
        const acquired = store.acquireSpendLease(contentKey, { owner });
        if (!acquired.acquired) {
          if (await handleActiveLease(contentKey, acquired.lease, opts)) return;
          const retryLease = store.acquireSpendLease(contentKey, { owner });
          if (!retryLease.acquired) {
            await handleActiveLease(contentKey, retryLease.lease, opts);
            return;
          }
          heldLease = retryLease.lease;
        } else {
          heldLease = acquired.lease;
        }
        if (!bypassCache) {
          const cachedAfter = store.findCachedTask(contentKey);
          if (cachedAfter) {
            store.releaseSpendLease(heldLease.content_key, heldLease.owner);
            heldLease = null;
            emitCachedResearch(cachedAfter, contentKey, opts);
            return;
          }
        }
      }

      const effectiveEnv = await prepareSeedEnvironment(seed, envArg);
      const attached = await attachFiles(src.files, opts.plan);
      id = store.createTask({
        prompt,
        model: agent ? null : opts.model,
        agent,
        agentModel: opts.agentModel,
        environmentId: dbEnvId(effectiveEnv),
        systemInstruction: opts.system,
        tag: opts.tag,
        kind: opts.plan ? 'plan' : 'task',
        collaborativePlanning: planning,
        thinkingLevel: cfg.thinkingLevel,
        maxOutputTokens: cfg.maxOutputTokens,
        serviceTier: cfg.serviceTier,
        contentKey,
        ...sourceColumns(src, attached.record),
      });
      if (heldLease) store.attachLeaseTask(heldLease.content_key, heldLease.owner, id);
      const submitOpts = {
        model: opts.model,
        agent,
        agentModel: opts.agentModel,
        environment: effectiveEnv,
        systemInstruction: opts.system,
        collaborativePlanning: planning,
        thinkingLevel: cfg.thinkingLevel,
        maxOutputTokens: cfg.maxOutputTokens,
        serviceTier: cfg.serviceTier,
        ...(wh.webhookConfig ? { webhookConfig: wh.webhookConfig } : {}),
        ...sourceArgs(src, attached.items),
      };
      if (opts.watch) {
        await submitWatched(id, prompt, submitOpts, {
          json: opts.json,
          stream: opts.stream,
          submitMessage: `${opts.plan ? 'Plan task' : 'Task'} ${id} submitted.`,
        });
        return;
      }
      const r = await gemini.submit(prompt, submitOpts);
      recordSubmitResult(id, r);
      emit(
        opts.json,
        {
          id,
          interaction_id: r.interactionId,
          status: r.status,
          kind: opts.plan ? 'plan' : 'task',
          ...(cfg.serviceTier ? { service_tier: cfg.serviceTier } : {}),
          ...(r.observedServiceTier ? { observed_service_tier: r.observedServiceTier } : {}),
          ...(r.environmentId ? { environment_id: r.environmentId } : {}),
        },
        () => console.log(`${opts.plan ? 'Plan task' : 'Task'} ${id} submitted. Run: gemcatch get ${id} when ready.`)
      );
    } catch (err) {
      if (heldLease && (!id || !store.getTask(id)?.interaction_id)) {
        store.releaseSpendLease(heldLease.content_key, heldLease.owner);
      }
      markSubmitFailure(id, err);
      die(err);
    }
  });

// --- batch ----------------------------------------------------------------

// Turn a prompts file into a list of prompts, plus a count of the lines it
// dropped so the caller can note them. Default: one per line, skipping blank
// lines and `#` comments. With --separator, split the whole file on that
// delimiter line instead, so a single prompt can span multiple lines.
//
// A `#` is a comment only when followed by whitespace (`# like this`). A line
// such as `#1 cause of X?` is a real prompt, not a comment, and must survive --
// treating every leading `#` as a comment silently swallowed those.
function parsePrompts(text, separator) {
  if (separator) {
    const blocks = [];
    let cur = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === separator) {
        blocks.push(cur.join('\n').trim());
        cur = [];
      } else {
        cur.push(line);
      }
    }
    blocks.push(cur.join('\n').trim());
    const prompts = blocks.filter(Boolean);
    return { prompts, skipped: blocks.length - prompts.length };
  }
  // The file almost always ends in a newline; that trailing empty line is not a
  // blank the user wrote, so it does not count towards the skipped tally.
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const prompts = [];
  let skipped = 0;
  for (const l of lines) {
    if (!l || /^#\s/.test(l)) skipped += 1;
    else prompts.push(l);
  }
  return { prompts, skipped };
}

// Poll just this batch until nothing tagged with it is still in flight, then
// tally the outcome. Modelled on syncPass (a bounded refresh pass) and
// watchTask (poll-until-terminal), but scoped to one tag.
async function watchBatch(tag, intervalMs, json) {
  const inFlight = () => store.listTasks({ tag }).filter((t) => t.interaction_id && !isDone(t.status));
  let pending = inFlight();
  let stalls = 0; // consecutive passes that resolved nothing
  while (pending.length) {
    // A poll that throws keeps the task's old status; the next pass retries it.
    // A 404 retires the task inside refresh, so it drops out of `inFlight`.
    await mapLimit(pending, 4, (t) => refresh(t).catch(() => {}));
    const next = inFlight();
    // Forward progress = the in-flight set shrank. A pass that resolves nothing
    // -- every poll erroring, or a wedged in_progress that never moves -- is a
    // stall; enough of those in a row means give up rather than loop forever.
    stalls = next.length < pending.length ? 0 : stalls + 1;
    pending = next;
    if (!pending.length) break;
    if (stalls >= WATCH_MAX_FAILS) {
      const msg = `Batch ${tag}: gave up after ${stalls} passes with no progress; ${pending.length} task(s) unresolved.`;
      emit(json, { tag, error: msg, unresolved: pending.length }, () => console.error(edim(msg)));
      process.exitCode = 1;
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const tasks = store.listTasks({ tag });
  const completed = tasks.filter((t) => isSuccess(t.status)).length;
  const paused = tasks.filter((t) => isResumable(t.status)).length;
  const failed = tasks.filter((t) => isDone(t.status) && !isSuccess(t.status) && !isResumable(t.status)).length;
  emit(json, { tag, completed, ...(paused ? { paused } : {}), failed, total: tasks.length }, () =>
    console.log(
      dim(
        `Batch ${tag}: ${completed}/${tasks.length} completed` +
          (paused ? `, ${paused} paused (use gemcatch continue)` : '') +
          `, ${failed} failed.`
      )
    )
  );
}

const batch = program
  .command('batch')
  .argument('<file>', 'prompts file - one per line, or "-" to read stdin')
  .option('-m, --model <id>', 'model to use', gemini.DEFAULT_MODEL)
  .option('-a, --agent <id>', 'submit every prompt to a research agent instead of a model')
  .option('--plan', 'ask the agent for a research plan per prompt, to refine and approve (needs --agent deep-research)')
  .option('-s, --system <text>', 'system instruction')
  .option('-t, --tag <tag>', 'tag the whole batch (default: batch-<hex>)')
  .option('--separator <str>', 'split the file on this delimiter line for multi-line prompts')
  .option('-w, --watch', 'submit all, then poll until the whole batch finishes')
  .option('--no-cache', 'bypass completed SQLite memoization cache (still respects active in-flight spend leases)')
  .option('--force', 'bypass both memoized cache and active in-flight spend leases; always submit fresh requests')
  .option('--yes', 'confirm the agent cost without asking (required when stdin is not a TTY)')
  .option('--dry-run', 'parse and list what would be submitted; submit nothing')
  .option('--json', 'machine-readable output');
addAgentExecOptions(batch);
addModelConfigOptions(batch);
addSourceOptions(batch);
addWebhookOptions(batch)
  .description('submit many background tasks from a file, tagged as one batch')
  .action(async (file, opts, cmd) => {
    try {
      const agent = resolveAgentOpts(opts, cmd);
      const envArg = resolvedEnvArg(opts, agent);
      const seed = resolveSeed(opts.seed, opts.seedPath, envArg, seedOptsFromCmd(opts, cmd));
      const cfg = resolveModelConfig(opts, agent ? null : opts.model, agent);
      const src = await sources.resolve(opts, agent);
      const wh = webhooksMod.resolveWebhookOptions(opts);
      for (const w of src.warnings.concat(wh.warnings)) console.error(`Note: ${w}`);
      const text = file === '-' ? await readStdin() : fs.readFileSync(file, 'utf8');
      const { prompts, skipped } = parsePrompts(text, opts.separator);
      if (!prompts.length) throw new Error(`no prompts found in ${file === '-' ? 'stdin' : file}`);
      // A one-line heads-up so a swallowed prompt (or a stray comment) is never a
      // silent mystery. Goes to stderr so it can't corrupt --json on stdout.
      if (skipped) {
        console.error(edim(`(skipped ${skipped} blank/comment line${skipped === 1 ? '' : 's'})`));
      }
      if (prompts.length > 1 && !gemini.isAntigravityAgent(agent)) src.files = sources.uploadAll(src.files);
      // Auto-tag so the batch is collectable as a unit; a user tag wins.
      const tag = opts.tag || `batch-${crypto.randomUUID().slice(0, 6)}`;

      // undefined, not false: an ordinary run must keep sending no agent_config.
      const planning = opts.plan ? true : undefined;
      const empirical = empiricalCostForTarget({ model: agent ? null : opts.model, agent, agentModel: opts.agentModel });
      const bypassCache = opts.cache === false || Boolean(opts.force);
      const bypassLease = Boolean(opts.force);

      const promptSpecs = prompts.map((prompt) => ({
        prompt,
        contentKey: buildContentKeyForRun({
          prompt,
          model: opts.model,
          agent,
          agentModel: opts.agentModel,
          systemInstruction: opts.system,
          collaborativePlanning: planning,
          thinkingLevel: cfg.thinkingLevel,
          maxOutputTokens: cfg.maxOutputTokens,
          serviceTier: cfg.serviceTier,
          src,
          seed,
          envArg,
        }),
      }));

      if (opts.dryRun) {
        const payload = {
          tag,
          dry_run: true,
          agent: agent || null,
          ...(agent ? {} : { model: opts.model }),
          ...(opts.agentModel ? { agent_model: opts.agentModel } : {}),
          ...(envArg ? { environment: envArg } : {}),
          ...previewSeed(seed),
          ...modelConfigJson(cfg.thinkingLevel, cfg.maxOutputTokens, cfg.serviceTier),
          plan: !!opts.plan,
          prompts,
          ...(empirical ? { empirical_cost_quantiles: empirical } : {}),
          ...sources.preview(src),
          ...webhooksMod.previewWebhook(wh),
        };
        emit(opts.json, payload, () => {
          if (agent) {
            // The whole point of the guard: N × the per-task band, up front.
            console.log(
              dryRunSpend(agent, prompts.length, opts.plan, src, {
                agentModel: opts.agentModel,
                env: envArg,
                seed,
                empirical,
                webhook: wh,
              })
            );
          } else {
            for (const line of sources.describe(src)) console.log(line);
            for (const line of webhooksMod.describeWebhook(wh)) console.log(line);
            const empLine = empiricalCostLine(empirical, prompts.length);
            if (empLine) console.log(empLine);
            const label = modelConfigLabel(cfg.thinkingLevel, cfg.maxOutputTokens, cfg.serviceTier);
            console.log(`Batch ${tag}${label}: ${prompts.length} prompt(s) would be submitted:`);
            for (const p of prompts) console.log(`  ${snippet(p)}`);
          }
        });
        return;
      }

      const cachedHits = [];
      const inFlightHits = [];
      const toSubmit = [];
      const seenBatchKeys = new Set();
      for (const spec of promptSpecs) {
        if (!bypassCache) {
          const hit = store.findCachedTask(spec.contentKey);
          if (hit) {
            cachedHits.push({
              id: hit.id,
              interaction_id: hit.interaction_id,
              status: hit.status,
              prompt: spec.prompt,
              cached: true,
              content_key: spec.contentKey,
            });
            continue;
          }
        }
        if (!bypassLease) {
          const activeLease = store.getSpendLease(spec.contentKey);
          if (activeLease) {
            inFlightHits.push({
              id: activeLease.task_id || null,
              status: 'in_flight',
              prompt: spec.prompt,
              lease_held: true,
              content_key: spec.contentKey,
              expires_at: activeLease.expires_at,
            });
            continue;
          }
          if (seenBatchKeys.has(spec.contentKey)) {
            inFlightHits.push({
              id: null,
              status: 'in_flight',
              prompt: spec.prompt,
              lease_held: true,
              content_key: spec.contentKey,
            });
            continue;
          }
          seenBatchKeys.add(spec.contentKey);
        }
        toSubmit.push(spec);
      }

      // An agent batch multiplies a per-task dollar band by the net prompts to
      // submit, so it is confirmed as one total before a single row is written.
      if (agent && toSubmit.length) {
        await confirmSpend(agent, toSubmit.length, opts, opts.plan, src, {
          agentModel: opts.agentModel,
          env: envArg,
          seed,
          empirical,
          webhook: wh,
        });
      }
      let seedArchive = null;
      let sharedBatchEnv = envArg;
      if (seed && toSubmit.length) {
        if (seed.kind === 'repository') {
          sharedBatchEnv = repositoryEnvironment(seed);
        } else {
          seedArchive = tar.packDirectory(seed.source, { exclude: seed.exclude, gitignore: seed.gitignore });
          if (dbEnvId(envArg)) sharedBatchEnv = await uploadSeedArchive(seed, envArg, seedArchive);
        }
      }
      // Uploaded once (see uploadAll) and attached to every prompt in the file.
      const attached = toSubmit.length ? await attachFiles(src.files, opts.plan) : { items: [], record: [] };

      // One failed submit must not sink the batch: mark that task failed and
      // keep going. mapLimit preserves input order, so the report is stable.
      const needsPerPromptEnv = seed && seed.kind === 'local' && !dbEnvId(envArg);
      const results = await mapLimit(toSubmit, 4, async ({ prompt, contentKey }) => {
        let heldLease = null;
        if (!bypassLease) {
          const owner = store.newLeaseOwner();
          const acquired = store.acquireSpendLease(contentKey, { owner });
          if (!acquired.acquired) {
            return {
              id: acquired.lease ? acquired.lease.task_id : null,
              status: 'in_flight',
              prompt,
              lease_held: true,
              content_key: contentKey,
              expires_at: acquired.lease ? acquired.lease.expires_at : null,
            };
          }
          heldLease = acquired.lease;
        }
        let promptEnv = sharedBatchEnv;
        const id = store.createTask({
          prompt,
          model: agent ? null : opts.model,
          agent,
          agentModel: opts.agentModel,
          environmentId: needsPerPromptEnv ? null : dbEnvId(promptEnv),
          systemInstruction: opts.system,
          tag,
          kind: opts.plan ? 'plan' : 'task',
          collaborativePlanning: planning,
          thinkingLevel: cfg.thinkingLevel,
          maxOutputTokens: cfg.maxOutputTokens,
          serviceTier: cfg.serviceTier,
          contentKey,
          ...sourceColumns(src, attached.record),
        });
        if (heldLease) store.attachLeaseTask(heldLease.content_key, heldLease.owner, id);
        try {
          if (needsPerPromptEnv) {
            promptEnv = await uploadSeedArchive(seed, 'remote', seedArchive);
          }
          const r = await gemini.submit(prompt, {
            model: opts.model,
            agent,
            agentModel: opts.agentModel,
            environment: promptEnv,
            systemInstruction: opts.system,
            collaborativePlanning: planning,
            thinkingLevel: cfg.thinkingLevel,
            maxOutputTokens: cfg.maxOutputTokens,
            serviceTier: cfg.serviceTier,
            ...(wh.webhookConfig ? { webhookConfig: wh.webhookConfig } : {}),
            ...sourceArgs(src, attached.items),
          });
          if (!r.environmentId && dbEnvId(promptEnv)) r.environmentId = dbEnvId(promptEnv);
          recordSubmitResult(id, r);
          return {
            id,
            interaction_id: r.interactionId,
            status: r.status,
            prompt,
            ...(r.environmentId ? { environment_id: r.environmentId } : {}),
          };
        } catch (err) {
          if (heldLease) store.releaseSpendLease(heldLease.content_key, heldLease.owner);
          store.setStatus(id, 'failed', { error: err.message });
          return { id, interaction_id: null, status: 'failed', prompt, error: err.message };
        }
      });
      const submitted = results.filter((r) => !r.error && !r.lease_held);
      const failed = results.filter((r) => r.error);
      const allInFlight = inFlightHits.concat(results.filter((r) => r.lease_held));

      if (opts.watch) {
        if (!submitted.length && cachedHits.length && !allInFlight.length) {
          emit(
            opts.json,
            { tag, completed: cachedHits.length, cached: cachedHits.length, failed: failed.length, total: cachedHits.length + failed.length },
            () => console.log(dim(`Batch ${tag}: ${cachedHits.length} cached (0 spend), ${failed.length} failed.`))
          );
          return;
        }
        // The submit lines are progress, not the answer, so they go to stderr.
        if (!opts.json) {
          console.error(
            `Batch ${tag}: submitted ${submitted.length} task(s)` +
              (cachedHits.length ? `, ${cachedHits.length} cached` : '') +
              (allInFlight.length ? `, ${allInFlight.length} in-flight` : '') +
              (failed.length ? `, ${failed.length} failed` : '') +
              '. Watching...'
          );
        }
        await watchBatch(tag, DEFAULT_POLL_MS, opts.json);
        return;
      }

      const jsonPayload = {
        tag,
        submitted,
        failed,
        ...(cachedHits.length ? { cached: cachedHits } : {}),
        ...(allInFlight.length ? { in_flight: allInFlight } : {}),
      };
      emit(opts.json, jsonPayload, () => {
        console.log(
          `Batch ${tag}: submitted ${submitted.length} task(s)` +
            (cachedHits.length ? `, ${cachedHits.length} cached (0 spend)` : '') +
            (allInFlight.length ? `, ${allInFlight.length} in-flight (lease held)` : '') +
            (failed.length ? `, ${failed.length} failed` : '') +
            '.'
        );
        const allDisplay = results.concat(cachedHits, inFlightHits);
        const statusWidth = Math.max(16, ...allDisplay.map((r) => (r.status || PENDING).length));
        for (const r of allDisplay) {
          const status = r.status || PENDING;
          // Pad before colouring: ANSI codes would break the column width.
          const pad = ' '.repeat(Math.max(0, statusWidth - status.length));
          const note = r.cached ? ' [cached]' : r.lease_held ? ' [lease]' : '';
          console.log(`${r.id || '--------'}  ${colorStatus(status)}${pad} ${snippet(r.prompt)}${note}`);
        }
        if (opts.plan) {
          console.log(dim('\nCollect the plans, then approve the ones worth running:'));
          console.log(dim('  gemcatch daemon --exit-when-idle'));
          console.log(dim(`  gemcatch list --tag ${tag}`));
          console.log(dim('  gemcatch get <id>   # prints the plan and the approve command'));
        } else {
          console.log(dim('\nCollect them:'));
          console.log(dim('  gemcatch daemon --exit-when-idle'));
          console.log(dim(`  gemcatch list --tag ${tag} --status completed`));
        }
      });
    } catch (err) {
      die(err);
    }
  });

// --- status ---------------------------------------------------------------

program
  .command('status')
  .argument('<id>', 'task id')
  .option('--json', 'machine-readable output')
  .description('poll the API and print the current state')
  .action(async (id, opts) => {
    const task = needTask(id);
    try {
      const { status } = await refresh(task);
      emit(opts.json, { id: task.id, status }, () =>
        console.log(`Task ${task.id}: ${colorStatus(status)}`)
      );
    } catch (err) {
      die(err);
    }
  });

// --- get ------------------------------------------------------------------

program
  .command('get')
  .argument('<id>', 'task id')
  .option('--json', 'machine-readable output')
  .option('--raw', 'print the raw interaction JSON from the API')
  .description('print the full response if complete, else the current status')
  .action(async (id, opts) => {
    const task = needTask(id);
    try {
      // Completed tasks are served from SQLite -- no network, and it still
      // works after the free tier drops the interaction at 24h. Gate on the
      // result being *present*, not truthy: a task that completes with empty
      // text stores `''`, which is exactly the case the cache must still serve
      // -- re-polling it would 404 after 24h, the very thing we cache to avoid.
      if (isSuccess(task.status) && task.result != null && !opts.raw) return printResult(task, cachedResult(task), opts.json);
      if (isResumable(task.status) && task.result != null && !opts.raw) return printResumable(task, cachedResult(task), opts.json);
      const r = await refresh(task);
      if (opts.raw) return console.log(maskRaw(r.raw, task));
      if (isSuccess(r.status)) {
        printResult(task, r, opts.json);
      } else if (isResumable(r.status)) {
        printResumable(task, r, opts.json);
      } else if (isDone(r.status)) {
        emit(opts.json, { id: task.id, status: r.status, error: r.text || null }, () =>
          console.log(`Task ${task.id}: ${colorStatus(r.status)}${r.text ? `\n${r.text}` : ''}`)
        );
        process.exitCode = 1;
      } else {
        emit(opts.json, { id: task.id, status: r.status, result: null }, () =>
          console.log(`Task ${task.id}: ${colorStatus(r.status)} — not ready yet. Try: gemcatch watch ${task.id}`)
        );
      }
    } catch (err) {
      die(err);
    }
  });

// --- refine / approve -----------------------------------------------------

program
  .command('refine')
  .argument('<id>', 'plan task id')
  .argument('<instruction>', 'what the plan should do differently')
  .option('--yes', 'confirm the agent cost without asking (required when stdin is not a TTY)')
  .option('--dry-run', 'show what it would cost; submit nothing')
  .option('--json', 'machine-readable output')
  .description('send an instruction back to a plan and get a revised plan')
  .action(async (id, instruction, opts) => {
    const text = (instruction || '').trim();
    if (!text) {
      return die(new Error('provide an instruction, e.g. gemcatch refine 8f3a1c04 "focus on enforcement dates"'));
    }
    const plan = needPlan(id, 'refine');
    await continuePlan(plan, opts, {
      planning: true,
      kind: 'plan',
      input: text,
      prompt: text,
      line: (newId) => `Plan task ${newId} submitted (refines ${plan.id}). Run: gemcatch get ${newId} when ready.`,
    });
  });

program
  .command('approve')
  .argument('<id>', 'plan task id')
  .option('--yes', 'confirm the agent cost without asking (required when stdin is not a TTY)')
  .option('--dry-run', 'show what it would cost; submit nothing')
  .option('--json', 'machine-readable output')
  .description('approve a plan and submit the research run it describes')
  .action(async (id, opts) => {
    const plan = needPlan(id, 'approve');
    await continuePlan(plan, opts, {
      planning: false,
      kind: 'report',
      input: APPROVE_INPUT,
      prompt: chainRoot(plan).prompt,
      line: (newId) => `Task ${newId} submitted (approves plan ${plan.id}).`,
    });
  });

// --- followup -------------------------------------------------------------

// Follow-up questions on Deep Research reports or plain model tasks switch to a
// model and chain via previous_interaction_id. Completed Antigravity tasks stay
// on `agent` and keep BOTH previous_interaction_id and `environment`.
async function deliverFollowup(id, text, submitOpts, opts, cmd, parentId) {
  if (opts.watch) {
    if (cmd.getOptionValueSource('stream') === 'cli' && opts.stream) {
      await submitWatched(id, text, submitOpts, {
        json: opts.json,
        stream: true,
        submitMessage: `Task ${id} submitted (follows up ${parentId}).`,
      });
    } else {
      const r = await gemini.submit(text, submitOpts);
      recordSubmitResult(id, r);
      if (!opts.json) console.error(edim(`Task ${id} submitted (follows up ${parentId}).`));
      await watchTask(store.getTask(id), DEFAULT_POLL_MS, opts.json, { stream: opts.stream });
    }
    return;
  }
  const r = await gemini.submit(text, submitOpts);
  recordSubmitResult(id, r);
  emit(
    opts.json,
    {
      id,
      interaction_id: r.interactionId,
      status: r.status,
      kind: 'followup',
      parent_id: parentId,
      ...(r.environmentId ? { environment_id: r.environmentId } : {}),
    },
    () => console.log(`Task ${id} submitted (follows up ${parentId}). Run: gemcatch get ${id} when ready.`)
  );
}

addWatchStreamOptions(
  addAgentExecOptions(
    addModelConfigOptions(
      program
        .command('followup')
        .argument('<id>', 'completed task or report id')
        .argument('<instruction>', 'follow-up question or instruction')
        .option('-m, --model <id>', `model to use (default: parent model or ${gemini.DEFAULT_MODEL})`)
        .option('-w, --watch', 'wait for the result instead of exiting')
        .option('--yes', 'confirm cost without asking when following up an antigravity task')
        .option('--dry-run', 'show what would be submitted; submit nothing')
        .option('--json', 'machine-readable output')
    )
  )
)
  .description('ask a follow-up question on a completed task, report, or antigravity sandbox')
  .action(async (idArg, instruction, opts, cmd) => {
    let id;
    let parent;
    try {
      const text = (instruction || '').trim();
      if (!text) {
        throw new Error('provide an instruction, e.g. gemcatch followup 8f3a1c04 "focus only on EMEA margins"');
      }
      parent = needFollowupTarget(idArg);
      const isAg = gemini.isAntigravityAgent(parent.agent);
      if (isAg) {
        if (cmd.getOptionValueSource('model') === 'cli') {
          throw new Error('--model cannot follow up an antigravity task; use --agent-model to change its model');
        }
        const agentModel = gemini.validateAgentModel(opts.agentModel || parent.agent_model || undefined, parent.agent);
        if (opts.env !== undefined && !String(opts.env).trim()) {
          throw new Error('--env requires a value (remote, an environment_id, or none)');
        }
        const envArg = opts.env !== undefined ? String(opts.env).trim() : parent.environment_id || 'remote';
        const seed = resolveSeed(opts.seed, opts.seedPath, envArg, seedOptsFromCmd(opts, cmd));
        resolveModelConfig(opts, null, parent.agent);
        const src = storedSources(parent);
        if (opts.dryRun) {
          emit(
            opts.json,
            {
              dry_run: true,
              agent: parent.agent,
              ...(agentModel ? { agent_model: agentModel } : {}),
              ...(envArg ? { environment: envArg } : {}),
              ...previewSeed(seed),
              kind: 'followup',
              parent_id: parent.id,
              previous_interaction_id: parent.interaction_id,
              input: text,
              ...sources.preview(src),
            },
            () => console.log(dryRunSpend(parent.agent, 1, false, src, { agentModel, env: envArg, seed }))
          );
          return;
        }
        warnExpiredUploads(parent);
        await confirmSpend(parent.agent, 1, opts, false, src, { agentModel, env: envArg, seed });
        const effectiveEnv = await prepareSeedEnvironment(seed, envArg);
        id = store.createTask({
          prompt: text,
          agent: parent.agent,
          agentModel,
          environmentId: dbEnvId(effectiveEnv),
          tag: parent.tag,
          kind: 'followup',
          parentId: parent.id,
          previousInteractionId: parent.interaction_id,
          ...sourceColumns(src),
        });
        await deliverFollowup(
          id,
          text,
          {
            agent: parent.agent,
            agentModel,
            environment: effectiveEnv,
            previousInteractionId: parent.interaction_id,
            ...sourceArgs(src),
          },
          opts,
          cmd,
          parent.id
        );
        return;
      }

      if (
        opts.agentModel ||
        opts.env !== undefined ||
        opts.seed !== undefined ||
        opts.seedPath !== undefined ||
        (opts.seedExclude && opts.seedExclude.length) ||
        opts.seedGitignore ||
        cmd.getOptionValueSource('seedOverwrite') === 'cli'
      ) {
        throw new Error(
          '--agent-model, --env, --seed, --seed-path, --seed-exclude, --seed-gitignore, and --seed-overwrite apply only when following up an antigravity task'
        );
      }
      const model = opts.model || parent.model || gemini.DEFAULT_MODEL;
      const cfg = resolveModelConfig(opts, model, null);
      if (opts.dryRun) {
        emit(
          opts.json,
          {
            dry_run: true,
            model,
            ...modelConfigJson(cfg.thinkingLevel, cfg.maxOutputTokens, cfg.serviceTier),
            kind: 'followup',
            parent_id: parent.id,
            previous_interaction_id: parent.interaction_id,
            input: text,
          },
          () => {
            const label = modelConfigLabel(cfg.thinkingLevel, cfg.maxOutputTokens, cfg.serviceTier);
            console.log(
              `Would submit follow-up on ${parent.id} to ${model}${label}: ${snippet(text)}. Nothing submitted (--dry-run).`
            );
          }
        );
        return;
      }
      warnExpiredUploads(parent);
      id = store.createTask({
        prompt: text,
        model,
        tag: parent.tag,
        kind: 'followup',
        parentId: parent.id,
        previousInteractionId: parent.interaction_id,
        thinkingLevel: cfg.thinkingLevel,
        maxOutputTokens: cfg.maxOutputTokens,
        serviceTier: cfg.serviceTier,
      });
      await deliverFollowup(
        id,
        text,
        {
          model,
          previousInteractionId: parent.interaction_id,
          thinkingLevel: cfg.thinkingLevel,
          maxOutputTokens: cfg.maxOutputTokens,
          serviceTier: cfg.serviceTier,
        },
        opts,
        cmd,
        parent.id
      );
    } catch (err) {
      markSubmitFailure(id, err);
      die(parent ? expiredHint(err, parent) : err);
    }
  });

// --- continue -------------------------------------------------------------

async function submitContinuation(target, opts) {
  let id;
  try {
    if (target.agent && opts.model) {
      throw new Error(
        `--model cannot be used when continuing an --agent task (${target.id} uses agent ${target.agent}).`
      );
    }
    const model = opts.model || target.model || gemini.DEFAULT_MODEL;
    const thinkingLevel = opts.thinkingLevel !== undefined ? opts.thinkingLevel : target.thinking_level || undefined;
    const maxOutputTokens =
      opts.maxOutputTokens !== undefined
        ? opts.maxOutputTokens
        : target.max_output_tokens != null
          ? target.max_output_tokens
          : undefined;
    const serviceTier =
      opts.tier !== undefined
        ? opts.tier
        : target.agent
          ? undefined
          : target.service_tier || gemini.DEFAULT_SERVICE_TIER;
    const cfg = resolveModelConfig(
      { thinkingLevel, maxOutputTokens, tier: serviceTier },
      target.agent ? null : model,
      target.agent,
      { quiet: !!opts.quiet }
    );
    const src = target.agent ? storedSources(target) : { tools: undefined, files: [], visualization: undefined };
    if (opts.dryRun) {
      emit(
        opts.json,
        {
          dry_run: true,
          ...(target.agent ? { agent: target.agent } : { model }),
          ...modelConfigJson(cfg.thinkingLevel, cfg.maxOutputTokens, cfg.serviceTier),
          kind: 'continuation',
          parent_id: target.id,
          previous_interaction_id: target.interaction_id,
          continuation_token: target.continuation_token,
          ...sources.preview(src),
        },
        () => {
          if (target.agent) console.log(dryRunSpend(target.agent, 1, false, src));
          else {
            const label = modelConfigLabel(cfg.thinkingLevel, cfg.maxOutputTokens, cfg.serviceTier);
            console.log(`Would continue ${target.id} on ${model}${label}. Nothing submitted (--dry-run).`);
          }
        }
      );
      return null;
    }
    warnExpiredUploads(target);
    if (target.agent) {
      await confirmSpend(target.agent, 1, opts, false, src, {
        agentModel: target.agent_model,
        env: target.environment_id,
      });
    }
    const rootPrompt = chainRoot(target).prompt;
    id = store.createTask({
      prompt: rootPrompt,
      model: target.agent ? null : model,
      agent: target.agent,
      agentModel: target.agent_model || null,
      environmentId: target.environment_id || null,
      systemInstruction: target.system_instruction,
      tag: target.tag,
      kind: 'continuation',
      parentId: target.id,
      previousInteractionId: target.interaction_id,
      thinkingLevel: cfg.thinkingLevel,
      maxOutputTokens: cfg.maxOutputTokens,
      serviceTier: cfg.serviceTier,
      ...sourceColumns(src),
    });
    const r = await gemini.submit(rootPrompt, {
      model: target.agent ? undefined : model,
      agent: target.agent,
      agentModel: target.agent_model || undefined,
      environment: target.environment_id || undefined,
      systemInstruction: target.system_instruction,
      previousInteractionId: target.interaction_id,
      continuationToken: target.continuation_token,
      thinkingLevel: cfg.thinkingLevel,
      maxOutputTokens: cfg.maxOutputTokens,
      serviceTier: cfg.serviceTier,
      ...sourceArgs(src),
    });
    recordSubmitResult(id, r, target);
    return { id, r };
  } catch (err) {
    markSubmitFailure(id, err);
    throw expiredHint(err, target);
  }
}

addWatchStreamOptions(
  addModelConfigOptions(
    program
      .command('continue')
      .argument('<id>', 'paused task id (requires_continuation)')
      .option('-m, --model <id>', `model to use (default: parent model or ${gemini.DEFAULT_MODEL})`)
      .option('-w, --watch', 'wait for completion, auto-continuing additional hops if needed')
      .option('--yes', 'confirm agent cost without asking when continuing an agent run')
      .option('--dry-run', 'show what would be submitted; submit nothing')
      .option('--json', 'machine-readable output')
  )
)
  .description('resume a paused Long Decode task using previous_interaction_id and continuation_token')
  .action(async (idArg, opts) => {
    let target;
    try {
      target = needContinuationTarget(idArg);
      const sent = await submitContinuation(target, opts);
      if (!sent) return;
      if (opts.watch) {
        if (!opts.json) console.error(edim(`Task ${sent.id} submitted (continues ${target.id}).`));
        await watchTask(store.getTask(sent.id), DEFAULT_POLL_MS, opts.json, {
          autoContinue: true,
          model: opts.model,
          thinkingLevel: opts.thinkingLevel,
          maxOutputTokens: opts.maxOutputTokens,
          tier: opts.tier,
          yes: opts.yes,
          stream: opts.stream,
        });
        return;
      }
      emit(
        opts.json,
        { id: sent.id, interaction_id: sent.r.interactionId, status: sent.r.status, kind: 'continuation', parent_id: target.id },
        () => console.log(`Task ${sent.id} submitted (continues ${target.id}). Run: gemcatch get ${sent.id} when ready.`)
      );
    } catch (err) {
      die(err);
    }
  });

// --- list -----------------------------------------------------------------

// A plan chain is one piece of work, so it is listed as one: the root in its
// normal newest-first position, its continuations indented under it in the order
// they were submitted. A row whose parent is filtered out of this listing (by
// --status, --tag or -n) is rendered as its own root rather than dropped.
function chainOrder(tasks) {
  const present = new Set(tasks.map((t) => t.id));
  const kids = new Map();
  for (const t of tasks) {
    if (!t.parent_id || !present.has(t.parent_id)) continue;
    if (!kids.has(t.parent_id)) kids.set(t.parent_id, []);
    kids.get(t.parent_id).push(t);
  }
  for (const list of kids.values()) list.sort((a, b) => a.created_at - b.created_at);
  const out = [];
  const seen = new Set();
  const walk = (t, depth) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    out.push({ task: t, depth });
    for (const c of kids.get(t.id) || []) walk(c, depth + 1);
  };
  for (const t of tasks) if (!t.parent_id || !present.has(t.parent_id)) walk(t, 0);
  // A listing must never lose a row. Nothing the CLI writes can put a cycle in
  // parent_id, but a row that is unreachable from any root would otherwise
  // vanish silently, so anything left over is rendered flat.
  for (const t of tasks) walk(t, 0);
  return out;
}

// A word per kind of source a row used, for the list's SOURCES column.
function sourcesUsed(t) {
  const tools = parseList(t.tools_json) || [];
  const files = parseList(t.attachments_json) || [];
  const mcp = tools.filter((x) => x && x.type === 'mcp_server').length;
  const words = [];
  if (mcp) words.push(mcp > 1 ? `${mcp} mcp` : 'mcp');
  if (tools.some((x) => x && x.type === 'file_search')) words.push('store');
  if (tools.length && !tools.some((x) => x && x.type === 'google_search')) words.push('no-web');
  if (files.length) words.push(files.length > 1 ? `${files.length} files` : 'file');
  if (t.visualization) words.push('charts');
  if (t.environment_id) words.push('env');
  return words.join(',');
}

program
  .command('list')
  .alias('ls')
  .addOption(new Option('--status <status>', 'only this status').choices(ALL_STATUSES))
  .option('-t, --tag <tag>', 'only this tag')
  .option('-n, --limit <n>', 'cap the number of rows', (v) => parseInt(v, 10))
  .option('--json', 'machine-readable output')
  .description('all tasks, newest first')
  .action((opts) => {
    // `-n 0` is a valid cap (show nothing); a negative would become SQLite's
    // "no limit" (LIMIT -1 = all rows), so reject anything but a non-negative int.
    if (opts.limit != null && (!Number.isInteger(opts.limit) || opts.limit < 0)) {
      return die(new Error(`--limit must be a non-negative integer (got ${opts.limit})`));
    }
    const tasks = store.listTasks({ status: opts.status, tag: opts.tag, limit: opts.limit });
    if (opts.json) {
      const masked = tasks.map((t) => (t.tools_json ? { ...t, tools_json: sources.redactToolsJson(t.tools_json) } : t));
      return console.log(JSON.stringify(masked, null, 2));
    }
    if (!tasks.length) {
      console.log('No tasks yet. Submit one:  gemcatch research "your question"');
      return;
    }
    // The AGENT, KIND and SOURCES columns only appear when something in the
    // listing uses them, so a pure-model store keeps the compact four-column
    // layout it always had. Agent ids are shown compact -- the "-preview-MM-YYYY"
    // suffix is version noise in a table (the full id is in --json and in stats).
    const showAgent = tasks.some((t) => t.agent);
    const showKind = tasks.some((t) => t.kind && t.kind !== 'task');
    const statusWidth = Math.max(16, ...tasks.map((t) => (t.status || PENDING).length));
    const statusHead = 'STATUS'.padEnd(statusWidth + 1);
    const kindWidth = showKind ? Math.max(7, ...tasks.map((t) => (t.kind || 'task').length)) : 0;
    const kindHead = showKind ? `${'KIND'.padEnd(kindWidth)} ` : '';
    const shortAgent = (a) => (a ? a.replace(/-preview-\d{2}-\d{4}$/, '') : '-');
    const used = new Map(tasks.map((t) => [t.id, sourcesUsed(t)]));
    const srcWidth = Math.max(...[...used.values()].map((u) => u.length));
    const srcHead = srcWidth ? `${'SOURCES'.padEnd(Math.max(7, srcWidth))} ` : '';
    console.log(
      dim(`ID        AGE   ${statusHead}${kindHead}${showAgent ? 'AGENT              ' : ''}${srcHead}PROMPT`)
    );
    for (const { task: t, depth } of chainOrder(tasks)) {
      const status = t.status || PENDING;
      // Pad before colouring: ANSI codes would break the column width.
      const pad = ' '.repeat(Math.max(0, statusWidth - status.length));
      const kindCol = showKind ? `${(t.kind || 'task').padEnd(kindWidth)} ` : '';
      const agentCol = showAgent ? `${shortAgent(t.agent).padEnd(18)} ` : '';
      const srcCol = srcWidth ? `${(used.get(t.id) || '-').padEnd(Math.max(7, srcWidth))} ` : '';
      // Indent the prompt, not the id: the fixed-width columns stay aligned and
      // the chain still reads as one thing.
      const branch = depth ? `${'  '.repeat(depth - 1)}└─ ` : '';
      console.log(
        `${t.id}  ${age(t.created_at).padEnd(4)}  ${colorStatus(status)}${pad} ${kindCol}${agentCol}${srcCol}${branch}${snippet(t.prompt)}`
      );
    }
  });

// --- export ---------------------------------------------------------------

function emptyUsageTotals() {
  return { input_tokens: 0, output_tokens: 0, thought_tokens: 0, cached_tokens: 0, total_tokens: 0 };
}

function addUsageTotals(acc, u) {
  acc.input_tokens += u.input_tokens;
  acc.output_tokens += u.output_tokens;
  acc.thought_tokens += u.thought_tokens;
  acc.cached_tokens += u.cached_tokens;
  acc.total_tokens += u.total_tokens;
}

function continuationRollup(task) {
  if (!task || task.kind !== 'continuation') return null;
  const rev = [task];
  const seen = new Set([task.id]);
  let cur = task;
  // Bound traversal so a corrupt parent chain cannot loop endlessly.
  while (
    cur.kind === 'continuation' &&
    cur.parent_id &&
    !seen.has(cur.parent_id) &&
    rev.length <= MAX_CONTINUATION_HOPS + 1
  ) {
    seen.add(cur.parent_id);
    const parent = store.getTask(cur.parent_id);
    if (!parent) break;
    rev.push(parent);
    cur = parent;
  }
  const chain = rev.reverse();
  const totals = emptyUsageTotals();
  let hasUsage = false;
  for (const hop of chain) {
    const u = gemini.normalizeUsage(hop.usage);
    if (!u) continue;
    hasUsage = true;
    addUsageTotals(totals, u);
  }
  return {
    root_id: chain[0].id,
    hops: chain.length,
    hop_ids: chain.map((h) => h.id),
    usage: hasUsage ? totals : null,
  };
}

// Collect many finished results into one document -- the "gather" that pairs
// with `batch`'s "scatter". Where `get` prints one result at a time, `export`
// concatenates a whole tag (or status) under prompt headings, to stdout or a
// file, as Markdown (default) or JSON.
program
  .command('export')
  .option('-t, --tag <tag>', 'only this tag')
  .addOption(new Option('--status <status>', 'only this status').choices(ALL_STATUSES).default('completed'))
  .addOption(new Option('--format <fmt>', 'output format').choices(['md', 'json']).default('md'))
  .option('-o, --out <file>', 'write to a file instead of stdout')
  .option('--include-plans', 'also export the plan turns of a chain, not just its report')
  .description('concatenate finished results, each under its prompt, to stdout or a file')
  .action((opts) => {
    const tasks = store.listTasks({ tag: opts.tag, status: opts.status });
    // Newest-first suits a listing, but an export reads top-to-bottom like a
    // document, so oldest-first is the natural order here.
    tasks.reverse();
    // Only rows that actually carry a result are worth exporting: a status
    // filter other than `completed` can match tasks that never stored text.
    // A chain's plan turns are working notes on the way to its report, so an
    // export of a tag follows the chain to the report and leaves them out
    // unless they were asked for.
    const filtered = tasks.filter((t) => t.result != null && (opts.includePlans || t.kind !== 'plan'));
    if (!filtered.length) {
      // Nothing to write isn't an error, but say why so an empty -o file (or an
      // empty pipe) isn't a mystery. The note goes to stderr, never the output.
      console.error(`No ${opts.status} results to export${opts.tag ? ` for tag '${opts.tag}'` : ''}.`);
      // A chain with no approved run yet has plans and nothing else, which would
      // otherwise read as "there is nothing here".
      if (!opts.includePlans && tasks.some((t) => t.result != null && t.kind === 'plan')) {
        console.error('  Only plan turns matched. Approve one (gemcatch approve <id>), or pass --include-plans.');
      }
      return;
    }
    const rows = chainOrder(filtered).map((e) => e.task);

    // Images go next to the export file so its links still resolve when the
    // file is moved with them; on stdout they point into the data dir.
    const exportImages = (t) =>
      (parseList(t.images_json) || []).map((p) => {
        if (!opts.out) return p;
        const name = path.basename(p);
        try {
          fs.copyFileSync(p, path.join(path.dirname(path.resolve(opts.out)), name));
          return name;
        } catch (err) {
          console.error(`Note: could not copy ${p} next to the export (${err.message}).`);
          return p;
        }
      });

    let output;
    if (opts.format === 'json') {
      output = JSON.stringify(
        rows.map((t) => {
          const rollup = continuationRollup(t);
          const row = {
            id: t.id,
            tag: t.tag,
            status: t.status,
            kind: t.kind || 'task',
            ...(t.parent_id ? { parent_id: t.parent_id } : {}),
            prompt: t.prompt,
            result: t.result,
            created_at: t.created_at,
            ...(rollup ? { continuation: rollup } : {}),
          };
          const images = exportImages(t);
          if (images.length) row.images = images;
          return row;
        }),
        null,
        2
      );
    } else {
      output = rows
        .map((t) => {
          const when = new Date(t.created_at).toISOString().replace('T', ' ').slice(0, 16);
          const head = (t.prompt || '(no prompt)').replace(/\s+/g, ' ').trim();
          const body = t.result && t.result.trim() ? t.result : '_(empty result)_';
          const kind = t.kind && t.kind !== 'task' ? ` · ${t.kind}` : '';
          const link = (p) => (path.isAbsolute(p) ? pathToFileURL(p).href : p);
          const images = exportImages(t).map((p, i) => `\n\n![${t.id} image ${i + 1}](${link(p)})`);
          return `## ${head}\n\n\`${t.id}\` · ${t.status}${kind} · ${when} UTC\n\n${body}${images.join('')}`;
        })
        .join('\n\n---\n\n');
    }

    if (opts.out) {
      fs.writeFileSync(opts.out, output.endsWith('\n') ? output : `${output}\n`);
      console.error(`Wrote ${rows.length} result(s) to ${opts.out}.`);
    } else {
      console.log(output);
    }
  });

// --- digest ---------------------------------------------------------------

// One step past `export`: instead of concatenating a tag's results, feed them
// back through a single Gemini call and synthesise one summary. It is `research`
// with a prompt built from what you have already collected, so it submits, then
// watches to completion just like `research -w`.
program
  .command('digest')
  .requiredOption('-t, --tag <tag>', 'synthesize the completed results under this tag')
  .option('-m, --model <id>', 'model to use', gemini.DEFAULT_MODEL)
  .option('-s, --system <text>', 'system instruction for the synthesis')
  .option('--json', 'machine-readable output')
  .description("feed a tag's completed results through one Gemini call into a single summary")
  .action(async (opts) => {
    let id;
    try {
      const done = store
        .listTasks({ tag: opts.tag, status: 'completed' })
        .filter((t) => t.result != null && t.result.trim());
      if (!done.length) {
        throw new Error(
          `no completed results tagged '${opts.tag}' to digest.` +
            ' Collect them first: gemcatch daemon --exit-when-idle'
        );
      }
      done.reverse(); // oldest first, so the sources read in submission order
      const results = done
        .map((t, i) => `## Source ${i + 1}: ${(t.prompt || '').replace(/\s+/g, ' ').trim()}\n\n${t.result}`)
        .join('\n\n');
      const prompt =
        `Synthesize the following ${done.length} research result(s) into one coherent summary.` +
        ' Note where they agree and disagree, and do not simply repeat each verbatim.\n\n' +
        results;
      // The digest is itself a task, tagged so it is findable but kept out of
      // the source tag so a later digest never digests its own output.
      // A model can't carry the sources' charts forward, so the digest lists them.
      const images = done.flatMap((t) => parseList(t.images_json) || []);
      id = store.createTask({
        prompt,
        model: opts.model,
        systemInstruction: opts.system,
        tag: `${opts.tag}-digest`,
        imagesJson: images.length ? JSON.stringify(images) : null,
      });
      const r = await gemini.submit(prompt, { model: opts.model, systemInstruction: opts.system });
      store.setInteraction(id, r.interactionId, r.status, r.environmentId ? { environment_id: r.environmentId } : undefined);
      if (!opts.json) console.error(edim(`Digesting ${done.length} result(s) tagged ${opts.tag} -> task ${id}.`));
      await watchTask(store.getTask(id), DEFAULT_POLL_MS, opts.json);
    } catch (err) {
      markSubmitFailure(id, err);
      die(err);
    }
  });

// --- sync -----------------------------------------------------------------

// One refresh pass over everything in flight. Never throws: a task that fails
// to poll reports its error and keeps its old status, and the rest carry on.
// Shared by `sync` (one pass) and `daemon` (a pass every interval).
async function syncPass(opts) {
  const skip = opts && opts.skipIds;
  const list = skip && skip.size ? store.activeTasks().filter((t) => !skip.has(t.id)) : store.activeTasks();
  return mapLimit(list, 4, async (t) => {
    try {
      const r = await refresh(t);
      return {
        id: t.id,
        status: r.status,
        changed: r.status !== t.status,
        ...(isResumable(r.status) ? { continue: `gemcatch continue ${t.id}` } : {}),
      };
    } catch (err) {
      return { id: t.id, status: t.status, error: err.message, changed: false };
    }
  });
}

program
  .command('sync')
  .option('--json', 'machine-readable output')
  .description('refresh every in-flight task in one pass')
  .action(async (opts) => {
    const results = await syncPass();
    if (!results.length) {
      emit(opts.json, { refreshed: [] }, () => console.log('Nothing in flight.'));
      return;
    }
    emit(opts.json, { refreshed: results }, () => {
      for (const r of results) {
        const tail = r.error ? `  ${dim(r.error)}` : r.continue ? `  ${dim(r.continue)}` : '';
        console.log(`${r.id}  ${colorStatus(r.status)}${tail}`);
      }
      const done = results.filter((r) => isDone(r.status)).length;
      console.log(dim(`\n${results.length} refreshed, ${done} finished.`));
    });
  });

// --- webhooks -------------------------------------------------------------

const WEBHOOK_SECRET_NOTE =
  'Save this signing secret now; the API only returns it once. ' +
  'Pass it to `gemcatch daemon --listen <host:port> --webhook-secret <secret>` or set GEMCATCH_WEBHOOK_SECRET.';

function warnWebhookSecretOnce(res) {
  if (!res || typeof res !== 'object') return;
  if (res.new_signing_secret || res.secret) {
    console.error(`Note: ${WEBHOOK_SECRET_NOTE}`);
  }
}

function printWebhookDetails(wh) {
  const masked = webhooksMod.maskWebhookResource(wh || {});
  console.log(`ID:      ${masked.id || '(unknown)'}`);
  if (masked.name) console.log(`Name:    ${masked.name}`);
  if (masked.uri) console.log(`URI:     ${masked.uri}`);
  if (masked.state) console.log(`State:   ${masked.state}`);
  if (Array.isArray(masked.subscribed_events)) {
    console.log(`Events:  ${masked.subscribed_events.join(', ')}`);
  }
  if (masked.create_time) console.log(`Created: ${masked.create_time}`);
  if (masked.new_signing_secret) console.log(`Secret:  ${masked.new_signing_secret}`);
  if (Array.isArray(masked.signing_secrets) && masked.signing_secrets.length) {
    const shown = masked.signing_secrets
      .map((s) => `${s.truncated_secret || '***'}${s.expire_time ? ` (expires ${s.expire_time})` : ''}`)
      .join(', ');
    console.log(`Keys:    ${shown}`);
  }
}

const webhooksCmd = program.command('webhooks').description('manage static Gemini API project webhooks');

webhooksCmd
  .command('create')
  .argument('<uri>', 'callback URL to receive Gemini webhook POSTs (https://, or localhost for dev/testing)')
  .option('--name <name>', 'optional display name for this webhook')
  .option(
    '--events <csv>',
    'comma-separated events to subscribe to',
    webhooksMod.DEFAULT_WEBHOOK_EVENTS.join(',')
  )
  .option('--json', 'machine-readable output')
  .description('register a static project webhook')
  .action(async (uri, opts) => {
    try {
      const checked = webhooksMod.validateWebhookUrl(uri, 'webhooks create');
      for (const w of checked.warnings) console.error(`Note: ${w}`);
      const events = webhooksMod.parseWebhookEvents(opts.events);
      const res = await gemini.createWebhook({
        uri: checked.url,
        name: opts.name,
        subscribed_events: events,
      });
      const masked = webhooksMod.maskWebhookResource(res);
      warnWebhookSecretOnce(masked);
      emit(opts.json, masked, () => printWebhookDetails(masked));
    } catch (err) {
      die(err);
    }
  });

webhooksCmd
  .command('list')
  .option('--page-size <n>', 'maximum webhooks to return (1..1000)')
  .option('--page-token <token>', 'pagination token from a previous list call')
  .option('--json', 'machine-readable output')
  .description('list registered project webhooks')
  .action(async (opts) => {
    try {
      let pageSize;
      if (opts.pageSize !== undefined) {
        if (!/^\d+$/.test(String(opts.pageSize).trim())) {
          throw new Error(`--page-size must be a positive integer (got '${opts.pageSize}')`);
        }
        pageSize = Number(opts.pageSize);
        if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) {
          throw new Error(`--page-size must be between 1 and 1000 (got '${opts.pageSize}')`);
        }
      }
      const res = await gemini.listWebhooks({ page_size: pageSize, page_token: opts.pageToken });
      const items = ((res && res.webhooks) || []).map(webhooksMod.maskWebhookResource);
      const payload = {
        webhooks: items,
        ...(res && res.next_page_token ? { next_page_token: res.next_page_token } : {}),
      };
      emit(opts.json, payload, () => {
        if (!items.length) {
          console.log('No webhooks registered.');
          return;
        }
        const idW = Math.max(4, ...items.map((w) => String(w.id || '').length));
        const stW = Math.max(7, ...items.map((w) => String(w.state || '').length));
        const nameW = Math.max(4, ...items.map((w) => String(w.name || '-').length));
        console.log(`${'ID'.padEnd(idW)}  ${'STATE'.padEnd(stW)}  ${'NAME'.padEnd(nameW)}  URI`);
        for (const w of items) {
          console.log(
            `${String(w.id || '').padEnd(idW)}  ${String(w.state || '').padEnd(stW)}  ${String(w.name || '-').padEnd(nameW)}  ${w.uri || ''}`
          );
        }
        if (payload.next_page_token) {
          console.log(dim(`\nNext page token: ${payload.next_page_token}`));
        }
      });
    } catch (err) {
      die(err);
    }
  });

webhooksCmd
  .command('get')
  .argument('<id>', 'webhook ID')
  .option('--json', 'machine-readable output')
  .description('inspect one static project webhook')
  .action(async (id, opts) => {
    try {
      const res = await gemini.getWebhook(id);
      const masked = webhooksMod.maskWebhookResource(res);
      emit(opts.json, masked, () => printWebhookDetails(masked));
    } catch (err) {
      die(err);
    }
  });

webhooksCmd
  .command('update')
  .argument('<id>', 'webhook ID')
  .option('--uri <uri>', 'new callback URL')
  .option('--name <name>', 'new display name')
  .option('--events <csv>', 'new comma-separated subscribed events')
  .option('--state <state>', 'webhook state (enabled or disabled)')
  .option('--json', 'machine-readable output')
  .description('update a static project webhook')
  .action(async (id, opts) => {
    try {
      const patch = {};
      if (opts.uri !== undefined) {
        const checked = webhooksMod.validateWebhookUrl(opts.uri, '--uri');
        for (const w of checked.warnings) console.error(`Note: ${w}`);
        patch.uri = checked.url;
      }
      if (opts.name !== undefined) patch.name = opts.name;
      if (opts.events !== undefined) patch.subscribed_events = webhooksMod.parseWebhookEvents(opts.events);
      if (opts.state !== undefined) {
        if (!['enabled', 'disabled'].includes(opts.state)) {
          throw new Error(`--state must be 'enabled' or 'disabled' (got '${opts.state}')`);
        }
        patch.state = opts.state;
      }
      if (!Object.keys(patch).length) {
        throw new Error('provide at least one field to update (--uri, --name, --events, or --state)');
      }
      const res = await gemini.updateWebhook(id, patch);
      const masked = webhooksMod.maskWebhookResource(res);
      emit(opts.json, masked, () => printWebhookDetails(masked));
    } catch (err) {
      die(err);
    }
  });

webhooksCmd
  .command('delete')
  .argument('<id>', 'webhook ID')
  .option('--json', 'machine-readable output')
  .description('delete a static project webhook')
  .action(async (id, opts) => {
    try {
      const res = await gemini.deleteWebhook(id);
      emit(opts.json, res, () => console.log(`Deleted webhook ${res.id}.`));
    } catch (err) {
      die(err);
    }
  });

webhooksCmd
  .command('rotate-secret')
  .argument('<id>', 'webhook ID')
  .option(
    '--revocation <mode>',
    'previous secret revocation behavior (revoke_previous_secrets_after_h24 | revoke_previous_secrets_immediately)'
  )
  .option('--json', 'machine-readable output')
  .description('rotate a static project webhook signing secret')
  .action(async (id, opts) => {
    try {
      const revocationBehavior = webhooksMod.normalizeRevocationMode(opts.revocation);
      const res = await gemini.rotateWebhookSecret(id, { revocationBehavior });
      const payload = res && typeof res === 'object' ? { ...res } : {};
      warnWebhookSecretOnce(payload);
      emit(opts.json, payload, () => {
        const secret = payload.secret || payload.new_signing_secret || '(none returned)';
        console.log(`New signing secret for ${id}: ${secret}`);
      });
    } catch (err) {
      die(err);
    }
  });

// --- daemon ---------------------------------------------------------------

function readLimitedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        const err = new Error(`request body exceeds ${maxBytes} bytes`);
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!failed) {
        failed = true;
        reject(err);
      }
    });
  });
}

function formatListenAddr(host, port) {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

program
  .command('daemon')
  .option('-i, --interval <seconds>', 'seconds between passes', (v) => parseFloat(v), DEFAULT_DAEMON_S)
  .option('--exit-when-idle', 'stop once nothing is left in flight')
  .option('--listen <host:port>', 'bind an HTTP webhook receiver (default host 127.0.0.1, e.g. 127.0.0.1:8788)')
  .option('--webhook-path <path>', 'HTTP path for incoming Gemini webhook POSTs', '/gemini-webhook')
  .option('--webhook-secret <secret>', 'Standard Webhooks signing secret (or GEMCATCH_WEBHOOK_SECRET)')
  .option('--webhook-audience <aud>', 'expected JWT audience for dynamic webhooks (or GEMCATCH_WEBHOOK_AUDIENCE)')
  .option('--json', 'newline-delimited JSON events on stdout')
  .description('poll in-flight tasks on a loop (and optionally listen for push webhooks) so results are cached before they expire')
  .action(async (opts) => {
    if (!Number.isFinite(opts.interval) || opts.interval <= 0) {
      return die(new Error(`--interval must be a positive number of seconds (got ${opts.interval})`));
    }
    let listenSpec = null;
    try {
      if (opts.listen !== undefined) listenSpec = webhooksMod.parseListenAddress(opts.listen);
    } catch (err) {
      return die(err);
    }
    const webhookPath = webhooksMod.normalizeWebhookPath(opts.webhookPath);
    const webhookSecret = opts.webhookSecret || process.env.GEMCATCH_WEBHOOK_SECRET || null;
    const webhookAudience = opts.webhookAudience || process.env.GEMCATCH_WEBHOOK_AUDIENCE || null;
    const intervalMs = Math.max(1000, opts.interval * 1000);
    let stopping = false;
    let wake = null;
    let webhookServer = null;
    const activeRefreshes = new Map(); // taskId -> Promise
    const pendingWebhookRequeue = new Set();

    const event = (o) => {
      if (opts.json) console.log(JSON.stringify(o));
    };

    const scheduleWebhookRefresh = (taskId) => {
      if (stopping) return;
      if (activeRefreshes.has(taskId)) {
        pendingWebhookRequeue.add(taskId);
        return;
      }
      const p = (async () => {
        try {
          for (;;) {
            if (stopping) break;
            const latest = store.getTask(taskId);
            if (!latest || !latest.interaction_id || isDone(latest.status)) break;
            let r;
            try {
              r = await refresh(latest);
            } catch (err) {
              const safeErr = webhooksMod.redactWebhookText(err.message, [], [webhookSecret]);
              if (opts.json) {
                event({
                  event: 'error',
                  id: latest.id,
                  status: latest.status,
                  source: 'webhook',
                  error: safeErr,
                });
              } else {
                console.error(
                  `${edim(`[${hhmmss()}] ${latest.id}: `)}${ecolorStatus(latest.status)}  ${edim(safeErr)}`
                );
              }
              break;
            }
            const changed = r.status !== latest.status;
            const cont = isResumable(r.status) ? `gemcatch continue ${latest.id}` : null;
            if (changed || isDone(r.status)) {
              if (opts.json) {
                event({
                  event: 'update',
                  id: latest.id,
                  status: r.status,
                  source: 'webhook',
                  error: null,
                  ...(cont ? { continue: cont } : {}),
                });
              } else {
                const tail = cont ? `  ${edim(cont)}  ${edim('(webhook)')}` : `  ${edim('(webhook)')}`;
                console.error(edim(`[${hhmmss()}] ${latest.id}: `) + ecolorStatus(r.status) + tail);
              }
            }
            if (!pendingWebhookRequeue.delete(taskId) || isDone(r.status) || stopping) break;
          }
        } finally {
          activeRefreshes.delete(taskId);
          pendingWebhookRequeue.delete(taskId);
          if (opts.exitWhenIdle && !stopping && wake && store.activeTasks().length === 0 && activeRefreshes.size === 0) {
            wake();
          }
        }
      })();
      activeRefreshes.set(taskId, p);
    };

    let closeServerPromise = null;
    const closeServer = () => {
      if (closeServerPromise) return closeServerPromise;
      if (!webhookServer) return Promise.resolve();
      const srv = webhookServer;
      webhookServer = null;
      closeServerPromise = new Promise((resolve) => {
        if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
        srv.close(() => resolve());
      });
      return closeServerPromise;
    };

    // Finish the pass in progress, then exit cleanly -- never leave a polled
    // result unwritten because someone hit Ctrl-C. A *second* signal, though,
    // means "I don't want to wait for this pass" -- force-exit immediately with
    // the conventional 130 (128 + SIGINT) so a long paced pass can't trap you.
    const stop = () => {
      if (stopping) process.exit(130);
      stopping = true;
      closeServer();
      if (wake) wake();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);

    let boundAddr = null;
    if (listenSpec) {
      webhookServer = http.createServer(async (req, res) => {
        const sendJson = (code, body) => {
          if (res.writableEnded) return;
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        const reqPath = String(req.url || '/').split('?')[0];
        if (reqPath !== webhookPath) {
          return sendJson(404, { error: 'not found' });
        }
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return sendJson(405, { error: 'method not allowed' });
        }
        let rawBody;
        try {
          rawBody = await readLimitedBody(req, webhooksMod.MAX_WEBHOOK_BODY_BYTES);
        } catch (err) {
          if (err && err.code === 'PAYLOAD_TOO_LARGE') {
            return sendJson(413, { error: 'payload too large' });
          }
          return sendJson(400, { error: 'failed to read request body' });
        }

        // Fail closed: never accept unsigned or unverified webhook POSTs.
        let verification;
        try {
          verification = await webhooksMod.verifyWebhookRequest(rawBody, req.headers, {
            secret: webhookSecret,
            audience: webhookAudience,
          });
        } catch (_) {
          return sendJson(401, { error: 'webhook verification failed' });
        }
        if (!verification || !verification.valid) {
          return sendJson(verification && verification.status ? verification.status : 401, {
            error: 'invalid webhook signature',
          });
        }

        let envelope;
        try {
          envelope = webhooksMod.parseWebhookEnvelope(rawBody);
        } catch (_) {
          return sendJson(400, { error: 'invalid webhook payload' });
        }

        // ACK immediately so Gemini never times out waiting on our downstream poll.
        sendJson(200, { status: 'received' });

        if (!envelope.isInteractionEvent || !envelope.interactionId || stopping) return;
        let task;
        try {
          task = store.getTaskByInteractionId(envelope.interactionId);
        } catch (_) {
          return;
        }
        if (!task || isDone(task.status)) return;
        scheduleWebhookRefresh(task.id);
      });

      try {
        await new Promise((resolve, reject) => {
          webhookServer.once('error', reject);
          webhookServer.listen(listenSpec.port, listenSpec.host, () => {
            webhookServer.removeListener('error', reject);
            resolve();
          });
        });
      } catch (err) {
        webhookServer = null;
        return die(new Error(`failed to bind webhook listener on ${opts.listen}: ${err.message}`));
      }
      const addr = webhookServer.address();
      boundAddr = formatListenAddr(listenSpec.host, addr.port);
    }

    if (!opts.json) {
      const listenNote = boundAddr ? `; listening on http://${boundAddr}${webhookPath}` : '';
      console.error(
        edim(`gemcatch daemon: polling every ${intervalMs / 1000}s${listenNote}. Store: ${store.DB_PATH}. Ctrl-C to stop.`)
      );
    }
    event({
      event: 'start',
      interval_s: intervalMs / 1000,
      db: store.DB_PATH,
      ...(boundAddr ? { listen: boundAddr, webhook_path: webhookPath } : {}),
    });

    for (;;) {
      let pass = [];
      try {
        pass = await syncPass({ skipIds: activeRefreshes });
      } catch (err) {
        // syncPass swallows per-task failures, so reaching here means the store
        // itself is unhappy (locked, full disk). Report it and keep looping --
        // the next pass may well succeed, and a daemon that dies silently is
        // worse than one that complains.
        if (opts.json) event({ event: 'error', error: err.message });
        else console.error(`${edim(`[${hhmmss()}]`)} Error: ${err.message}`);
      }

      // Quiet by default: only transitions and failures are worth a line.
      for (const r of pass) {
        if (!r.changed && !r.error) continue;
        if (opts.json) {
          event({
            event: r.error ? 'error' : 'update',
            id: r.id,
            status: r.status,
            error: r.error || null,
            ...(r.continue ? { continue: r.continue } : {}),
          });
        } else {
          const tail = r.error ? `  ${edim(r.error)}` : r.continue ? `  ${edim(r.continue)}` : '';
          console.error(edim(`[${hhmmss()}] ${r.id}: `) + ecolorStatus(r.status) + tail);
        }
      }

      if (stopping) break;
      if (opts.exitWhenIdle && !pass.some((r) => !isDone(r.status)) && activeRefreshes.size === 0 && store.activeTasks().length === 0) {
        break;
      }

      await new Promise((resolve) => {
        const t = setTimeout(() => {
          wake = null;
          resolve();
        }, intervalMs);
        wake = () => {
          clearTimeout(t);
          wake = null;
          resolve();
        };
      });
      if (stopping) break;
    }

    await closeServer();
    if (activeRefreshes.size) {
      await Promise.allSettled([...activeRefreshes.values()]);
    }
    event({ event: 'stop' });
    if (!opts.json) console.error(edim('gemcatch daemon: stopped.'));
    store.close();
  });

// --- watch ----------------------------------------------------------------

function thoughtPrinter() {
  let started = false;
  let endedNewline = true;
  return {
    onThought(chunk) {
      if (!chunk) return;
      if (!started) {
        process.stderr.write(edim('[thinking] '));
        started = true;
      }
      process.stderr.write(edim(chunk));
      endedNewline = chunk.endsWith('\n');
    },
    flush() {
      if (started && !endedNewline) {
        process.stderr.write('\n');
        endedNewline = true;
      }
    },
  };
}

function toolStepLabel(step) {
  const type = step && step.type;
  if (!type) return null;
  if (type === 'mcp_server_tool_call') {
    const srv = step.server_name || 'mcp';
    return step.name ? `mcp:${srv}.${step.name}` : `mcp:${srv}`;
  }
  if (type === 'function_call') return step.name ? `fn:${step.name}` : 'function';
  if (/_call$/.test(type)) return type.replace(/_call$/, '');
  return null;
}

function makeStreamHooks(id, printer, json, extraHooks) {
  const e = extraHooks || {};
  return {
    onCreated(info) {
      store.setInteraction(id, info.interactionId, info.status, {
        ...(info.environmentId ? { environment_id: info.environmentId } : {}),
        ...(info.lastEventId ? { last_event_id: info.lastEventId } : {}),
        ...(info.observedServiceTier ? { observed_service_tier: info.observedServiceTier } : {}),
      });
      if (e.onCreated) e.onCreated(info);
    },
    onEventId(eventId) {
      store.setLastEventId(id, eventId);
    },
    onThought(chunk) {
      if (!json) printer.onThought(chunk);
    },
    onStep(step) {
      if (json) return;
      const label = toolStepLabel(step);
      if (label) {
        printer.flush();
        console.error(edim(`[${hhmmss()}] ${id}: running ${label}...`));
      }
    },
    onReconnect(info) {
      if (!json) {
        printer.flush();
        const cursor = info.lastEventId ? ` from ${info.lastEventId}` : '';
        console.error(edim(`[${hhmmss()}] ${id}: reconnecting stream${cursor} (`) + ecolorStatus(info.status) + edim(')'));
      }
    },
  };
}

function storedToolsSafe(task) {
  try {
    return parseList(task.tools_json) || undefined;
  } catch (_) {
    return undefined;
  }
}

function finishTerminalWatch(cur, r, json) {
  if (isSuccess(r.status)) {
    printResult(cur, r, json);
    return true;
  }
  if (isResumable(r.status)) {
    printResumable(cur, r, json);
    return true;
  }
  if (isDone(r.status)) {
    const errText = r.text || (r.raw && r.raw.error && r.raw.error.message) || null;
    emit(json, { id: cur.id, status: r.status, error: errText }, () => {
      console.error(`Task ${cur.id} ended: ${ecolorStatus(r.status)}`);
      if (r.text) console.log(r.text);
      else if (errText) console.error(errText);
    });
    process.exitCode = 1;
    return true;
  }
  return false;
}

async function submitWatched(id, prompt, submitOpts, watchOpts) {
  const w = watchOpts || {};
  const useStream = w.stream !== false && !w.json;
  if (!useStream) {
    const r = await gemini.submit(prompt, submitOpts);
    recordSubmitResult(id, r);
    if (!w.json && w.submitMessage) console.error(edim(w.submitMessage));
    await watchTask(store.getTask(id), DEFAULT_POLL_MS, w.json, { explicitInterval: true });
    return;
  }

  const printer = thoughtPrinter();
  let createdShown = false;
  const showCreated = () => {
    if (!createdShown && !w.json && w.submitMessage) {
      createdShown = true;
      console.error(edim(w.submitMessage));
    }
  };
  let streamed;
  try {
    streamed = await gemini.submitStream(prompt, submitOpts, makeStreamHooks(id, printer, w.json, { onCreated: showCreated }));
    printer.flush();
  } catch (err) {
    printer.flush();
    const row = store.getTask(id);
    if (row && row.interaction_id) {
      showCreated();
      // Stream broke after server accepted the interaction: hand off to bounded
      // poll loop instead of losing the live task id or clobbering status.
      await watchTask(row, DEFAULT_POLL_MS, w.json, { stream: false, initialFails: 1 });
      return;
    }
    throw err;
  }

  showCreated();
  if (streamed.fallbackToPoll) {
    await watchTask(store.getTask(id), DEFAULT_POLL_MS, w.json, { stream: false });
    return;
  }
  const cur = store.getTask(id);
  persistOutcome(cur, streamed);
  if (!streamed.imagePaths) streamed.imagePaths = parseList(store.getTask(id).images_json);
  if (!w.json) console.error(edim(`[${hhmmss()}] ${id}: `) + ecolorStatus(streamed.status));
  finishTerminalWatch(store.getTask(id), streamed, w.json);
}

async function watchTask(task, intervalMs, json, opts) {
  const o = opts || {};
  let cur = task;
  let last = null;
  let fails = o.initialFails || 0;
  let hops = 0;
  let useStream = o.stream !== false && !json && !o.explicitInterval;
  let prePolled = null;

  for (;;) {
    let r;
    const printer = thoughtPrinter();
    try {
      if (prePolled) {
        r = prePolled;
        prePolled = null;
      } else if (useStream && cur.interaction_id) {
        const streamed = await gemini.watchStream(
          cur.interaction_id,
          { lastEventId: cur.last_event_id, isAgent: !!cur.agent, agent: cur.agent, tools: storedToolsSafe(cur) },
          makeStreamHooks(cur.id, printer, json)
        );
        printer.flush();
        if (streamed.fallbackToPoll) {
          useStream = false;
          r = await refresh(cur);
        } else {
          persistOutcome(cur, streamed);
          if (!streamed.imagePaths) streamed.imagePaths = parseList(store.getTask(cur.id).images_json);
          r = streamed;
        }
      } else {
        r = await refresh(cur);
      }
      fails = 0; // a clean poll/stream resets the failure run
    } catch (err) {
      printer.flush();
      if (err && err.httpStatus === 404) {
        store.setStatus(cur.id, 'incomplete', { error: EXPIRED_ERROR, continuation_token: null });
        r = { status: 'incomplete', text: null, usage: null, raw: null };
        fails = 0;
      } else {
        // A poll/stream error must not sink a live task: keep its old status and try
        // again next interval, stopping cleanly at WATCH_MAX_FAILS.
        fails += 1;
        if (fails >= WATCH_MAX_FAILS) {
          const msg = `Gave up watching ${cur.id} after ${fails} consecutive poll failures: ${err.message}`;
          emit(json, { id: cur.id, status: cur.status, error: msg }, () => console.error(edim(msg)));
          process.exitCode = 1;
          return;
        }
        await new Promise((r2) => setTimeout(r2, intervalMs));
        continue;
      }
    }
    // Status chatter goes to stderr so `gemcatch watch x > out.txt` captures only
    // the result.
    if (r.status !== last && !json) {
      console.error(edim(`[${hhmmss()}] ${cur.id}: `) + ecolorStatus(r.status));
      last = r.status;
    }
    if (isResumable(r.status) && opts && opts.autoContinue && r.continuationToken) {
      if (hops >= MAX_CONTINUATION_HOPS) {
        const msg = `Stopped auto-continuing ${cur.id} after ${hops} auto-hop(s). Resume with: gemcatch continue ${cur.id}`;
        emit(json, { ...resumablePayload(cur, r), error: msg }, () => console.error(msg));
        process.exitCode = 1;
        return;
      }
      hops += 1;
      cur = store.getTask(cur.id);
      const next = await submitContinuation(cur, {
        model: opts.model,
        thinkingLevel: opts.thinkingLevel,
        maxOutputTokens: opts.maxOutputTokens,
        tier: opts.tier,
        yes: opts.yes,
        quiet: true,
      });
      cur = store.getTask(next.id);
      last = null;
      if (!json) console.error(edim(`[${hhmmss()}] ${cur.parent_id} -> ${cur.id}: continuing...`));
      if (isDone(next.r.status)) {
        prePolled = next.r;
        if (!prePolled.imagePaths) prePolled.imagePaths = parseList(cur.images_json);
      } else if (!useStream) {
        await new Promise((r2) => setTimeout(r2, intervalMs));
      }
      continue;
    }
    if (finishTerminalWatch(cur, r, json)) return;
    await new Promise((r2) => setTimeout(r2, intervalMs));
  }
}

addWatchStreamOptions(
  program
    .command('watch')
    .argument('<id>', 'task id')
    .option('-i, --interval <seconds>', 'poll interval (forces polling)', (v) => parseFloat(v))
    .option('--continue', 'auto-continue paused requires_continuation hops until finished')
    .option('--yes', 'confirm agent cost without asking if continuing an agent run')
    .option('--json', 'machine-readable output')
)
  .description('stream or poll until the task finishes, then print the result')
  .action(async (id, opts, cmd) => {
    const task = needTask(id);
    try {
      // Serve a completed result from cache -- present, not merely truthy, so an
      // empty-text completion is served instead of re-polled (and lost at 24h).
      if (isSuccess(task.status) && task.result != null) return printResult(task, cachedResult(task), opts.json);
      if (isResumable(task.status) && task.result != null && !opts.continue) {
        return printResumable(task, cachedResult(task), opts.json);
      }
      if (opts.interval != null && (!Number.isFinite(opts.interval) || opts.interval <= 0)) {
        return die(new Error(`--interval must be a positive number of seconds (got ${opts.interval})`));
      }
      await watchTask(task, opts.interval ? opts.interval * 1000 : DEFAULT_POLL_MS, opts.json, {
        autoContinue: !!opts.continue,
        yes: opts.yes,
        stream: opts.stream,
        explicitInterval: cmd.getOptionValueSource('interval') === 'cli',
      });
    } catch (err) {
      die(err);
    }
  });

// --- cancel ---------------------------------------------------------------

program
  .command('cancel')
  .argument('<id>', 'task id')
  .description('ask the API to stop an in-flight task')
  .action(async (id) => {
    const task = needTask(id);
    if (!task.interaction_id) return die(new Error(`Task ${task.id} was never submitted.`));
    if (isDone(task.status)) return die(new Error(`Task ${task.id} already ${task.status}.`));
    try {
      const r = await gemini.cancel(task.interaction_id, { isAgent: !!task.agent });
      store.setStatus(task.id, r.status);
      if (isDone(r.status)) store.releaseSpendLeaseByTask(task.id);
      console.log(`Task ${task.id}: ${colorStatus(r.status)}`);
    } catch (err) {
      die(err);
    }
  });

// --- rm -------------------------------------------------------------------

program
  .command('rm')
  .argument('<ids...>', 'task ids')
  .option('--remote', 'also delete the interaction server-side')
  .description('forget tasks locally')
  .action(async (ids, opts) => {
    let removed = 0;
    for (const raw of ids) {
      const task = needTask(raw);
      if (opts.remote && task.interaction_id) {
        try {
          await gemini.remove(task.interaction_id);
        } catch (err) {
          // Free-tier interactions vanish after 24h, so a missing remote is
          // normal -- never block the local delete on it.
          console.error(edim(`  (remote delete failed for ${task.id}: ${err.message})`));
        }
      }
      if (store.removeTask(task.id)) {
        removeImages(task);
        removed += 1;
      }
    }
    console.log(`Removed ${removed} task${removed === 1 ? '' : 's'}.`);
  });

// --- prune ----------------------------------------------------------------

program
  .command('prune')
  .option('-d, --days <n>', 'only finished tasks older than n days', (v) => parseFloat(v), 30)
  .option('--dry-run', 'list what would go, delete nothing')
  .description('drop old finished tasks (in-flight work is never touched)')
  .action((opts) => {
    // A negative (or non-numeric) --days puts the cutoff in the *future*, which
    // would match every finished task and quietly wipe the lot. Refuse it: the
    // cutoff must be at or before now.
    if (!Number.isFinite(opts.days) || opts.days < 0) {
      return die(new Error(`--days must be a non-negative number (got ${opts.days})`));
    }
    const cutoff = Date.now() - opts.days * 86400000;
    const doomed = store.prunableTasks(cutoff);
    if (!doomed.length) {
      console.log(`Nothing finished is older than ${opts.days} days.`);
      return;
    }
    if (opts.dryRun) {
      for (const t of doomed) console.log(`${t.id}  ${age(t.created_at)}  ${t.status}`);
      console.log(dim(`\n${doomed.length} task(s) would be removed.`));
      return;
    }
    const n = store.removeMany(doomed.map((t) => t.id));
    for (const t of doomed) removeImages(t);
    console.log(`Pruned ${n} task${n === 1 ? '' : 's'}.`);
  });

// --- artifacts ------------------------------------------------------------

program
  .command('artifacts')
  .argument('<id>', 'task id with a sandbox environment_id')
  .option('--path <dir>', 'remote file or directory path inside the sandbox')
  .option('--recursive', 'recursively download subdirectories as a tar archive')
  .option('--out <dir>', 'output directory or file path (default: ./<id>-artifacts)')
  .option('--json', 'machine-readable output')
  .description('download files generated in an antigravity sandbox environment')
  .action(async (id, opts) => {
    try {
      let task = needTask(id);
      if (opts.path) {
        const norm = String(opts.path).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (norm.split('/').includes('..') || norm.includes('\0')) {
          throw new Error(`unsafe --path '${opts.path}'`);
        }
      }
      if (!task.environment_id && task.interaction_id && (!isDone(task.status) || gemini.isAntigravityAgent(task.agent))) {
        await refresh(task);
        task = store.getTask(task.id);
      }
      if (!task.environment_id) {
        throw new Error(`Task ${task.id} has no sandbox environment_id (run with --agent antigravity and --env)`);
      }
      const res = await gemini.downloadEnvironmentFiles(task.environment_id, {
        path: opts.path,
        recursive: !!opts.recursive,
      });
      const isTar = tar.isTarArchive(res.buffer, res.contentType);
      if (isTar) {
        const rawOut = opts.out ? String(opts.out) : '';
        const existingDir = rawOut && fs.existsSync(rawOut) && fs.statSync(rawOut).isDirectory();
        if (rawOut && /\.tar$/i.test(rawOut) && !existingDir) {
          const destFile = path.resolve(rawOut);
          fs.mkdirSync(path.dirname(destFile), { recursive: true, mode: 0o700 });
          fs.writeFileSync(destFile, res.buffer, { mode: 0o600 });
          emit(
            opts.json,
            { id: task.id, environment_id: task.environment_id, format: 'tar', file: destFile, bytes: res.buffer.length },
            () => console.log(`Saved archive ${destFile} (${res.buffer.length} bytes).`)
          );
          return;
        }
        const outDir = path.resolve(opts.out || `${task.id}-artifacts`);
        const extracted = tar.extract(res.buffer, outDir);
        emit(
          opts.json,
          {
            id: task.id,
            environment_id: task.environment_id,
            format: 'tar',
            out: outDir,
            files: extracted.map((f) => ({ path: f.path, bytes: f.bytes })),
          },
          () => {
            if (!extracted.length) {
              console.log(`No files extracted into ${outDir}.`);
              return;
            }
            console.log(`Extracted ${extracted.length} file(s) to ${outDir}:`);
            for (const f of extracted) console.log(`  ${f.path} (${f.bytes} bytes)`);
          }
        );
        return;
      }

      const leaf = path.basename(String(opts.path || '').replace(/^\/+|\/+$/g, '')) || 'artifact';
      if (leaf === '.' || leaf === '..') {
        throw new Error(`unsafe target filename '${leaf}'`);
      }
      const outDir = path.resolve(`${task.id}-artifacts`);
      const targetOut = opts.out
        ? /[\\/]$/.test(opts.out) || (fs.existsSync(opts.out) && fs.statSync(opts.out).isDirectory())
          ? path.resolve(opts.out, leaf)
          : path.resolve(opts.out)
        : path.join(outDir, leaf);
      fs.mkdirSync(path.dirname(targetOut), { recursive: true, mode: 0o700 });
      fs.writeFileSync(targetOut, res.buffer, { mode: 0o600 });
      emit(
        opts.json,
        { id: task.id, environment_id: task.environment_id, format: 'file', file: targetOut, bytes: res.buffer.length },
        () => console.log(`Saved ${targetOut} (${res.buffer.length} bytes).`)
      );
    } catch (err) {
      die(err);
    }
  });

// --- seed -----------------------------------------------------------------

async function resolveSeedTarget(target) {
  const raw = String(target == null ? '' : target).trim();
  if (!raw) throw new Error('target task id or sandbox environment id is required');
  if (raw.startsWith('environments/')) {
    const envId = raw.slice('environments/'.length);
    if (!envId || !/^[A-Za-z0-9._-]+$/.test(envId)) {
      throw new Error(`invalid sandbox environment target '${raw}'`);
    }
    return { envId, taskId: null };
  }
  let task = store.getTask(raw);
  if (task) {
    if (!task.environment_id && task.interaction_id && (!isDone(task.status) || gemini.isAntigravityAgent(task.agent))) {
      await refresh(task);
      task = store.getTask(task.id);
    }
    if (!task.environment_id) {
      throw new Error(`Task ${task.id} has no sandbox environment_id (run with --agent antigravity and --env)`);
    }
    return { envId: task.environment_id, taskId: task.id };
  }
  if (/^[A-Za-z0-9._-]+$/.test(raw)) {
    return { envId: raw, taskId: null };
  }
  throw new Error(`invalid seed target '${raw}': provide a task id or sandbox environment id`);
}

program
  .command('seed')
  .argument('<target>', 'task id (with an environment_id) or sandbox environment id')
  .argument('<source>', 'local file or directory to upload into the sandbox')
  .option('--path <sandbox-dir>', 'target directory inside the sandbox (default: /workspace)')
  .option('--exclude <glob>', 'extra directory or file glob to exclude (repeatable)', (v, l) => (l || []).concat(v))
  .option('--gitignore', 'respect .gitignore rules when packing a directory')
  .option('--overwrite', 'overwrite existing files in the sandbox (default)')
  .option('--no-overwrite', 'fail with 409 Conflict instead of overwriting existing sandbox files')
  .option('--dry-run', 'inspect and show what would be uploaded without uploading')
  .option('--json', 'machine-readable output')
  .description('upload a local file or directory into an existing sandbox environment')
  .action(async (targetArg, source, opts, cmd) => {
    try {
      const { envId, taskId } = await resolveSeedTarget(targetArg);
      const seed = resolveSeed(source, opts.path, envId, {
        exclude: opts.exclude,
        gitignore: opts.gitignore,
        overwrite: opts.overwrite,
        explicitOverwrite: cmd.getOptionValueSource('overwrite') === 'cli',
      });
      if (seed.kind !== 'local') {
        throw new Error('gemcatch seed only accepts local files or directories, not git repository URLs');
      }
      if (opts.dryRun) {
        emit(
          opts.json,
          {
            environment_id: envId,
            ...(taskId ? { task_id: taskId } : {}),
            source: seed.source,
            target: seed.target,
            file_count: seed.fileCount,
            bytes: seed.rawBytes,
            overwrite: seed.overwrite,
            ...(seed.gitignore ? { gitignore: true } : {}),
            dry_run: true,
          },
          () => {
            const noun = seed.fileCount === 1 ? 'file' : 'files';
            const flags = [
              ...(seed.gitignore ? ['.gitignore'] : []),
              seed.overwrite ? 'overwrite' : 'no-overwrite',
            ].join(', ');
            const dest = taskId ? `${envId} (task ${taskId}):${seed.target}` : `${envId}:${seed.target}`;
            console.log(
              `Would seed ${seed.source} -> ${dest} (${seed.fileCount} ${noun}, ${sources.size(seed.rawBytes)}, ${flags}). Nothing uploaded (--dry-run).`
            );
          }
        );
        return;
      }
      const archive = tar.packDirectory(seed.source, { exclude: seed.exclude, gitignore: seed.gitignore });
      console.error(
        edim(`Seeding ${archive.fileCount} file(s) (${sources.size(archive.bytes)} archive) into ${envId}:${seed.target}...`)
      );
      await gemini.uploadEnvironmentFile(envId, seed.remotePath, archive.buffer, {
        extract: true,
        overwrite: seed.overwrite,
      });
      emit(
        opts.json,
        {
          environment_id: envId,
          ...(taskId ? { task_id: taskId } : {}),
          source: seed.source,
          target: seed.target,
          file_count: archive.fileCount,
          raw_bytes: archive.rawBytes,
          archive_bytes: archive.bytes,
          overwrite: seed.overwrite,
        },
        () => {
          const noun = archive.fileCount === 1 ? 'file' : 'files';
          const dest = taskId ? `${envId} (task ${taskId}):${seed.target}` : `${envId}:${seed.target}`;
          console.log(
            `Seeded ${archive.fileCount} ${noun} (${sources.size(archive.rawBytes)} raw, ${sources.size(archive.bytes)} archive) into ${dest}.`
          );
        }
      );
    } catch (err) {
      die(err);
    }
  });

// --- verify ---------------------------------------------------------------

function paintVerdict(v) {
  if (v === verifyMod.VERDICT_PASS) return paint('32', v.toUpperCase());
  if (v === verifyMod.VERDICT_FAIL) return paint('31', v.toUpperCase());
  return paint('33', v.toUpperCase());
}

function taskToVerifyInput(task) {
  const label = task.agent
    ? task.agent_model
      ? `${task.agent}:${task.agent_model} (${task.id})`
      : `${task.agent} (${task.id})`
    : `${task.model || gemini.DEFAULT_MODEL} (${task.id})`;
  return {
    id: task.id,
    label,
    model: task.model || null,
    agent: task.agent || null,
    prompt: task.prompt || '',
    text: task.result || '',
    citations: parseList(task.citations) || [],
  };
}

async function runCrossModelCheck({ model, prompt }) {
  const submitted = await gemini.submit(prompt, { model });
  let cur = submitted;
  for (let tries = 0; !isDone(cur.status) && tries < 120; tries += 1) {
    await new Promise((r) => setTimeout(r, Math.min(DEFAULT_POLL_MS, 500)));
    cur = await gemini.poll(submitted.interactionId, { isAgent: false });
  }
  if (!isSuccess(cur.status)) {
    throw new Error(`verification model '${model}' ended with status '${cur.status}'`);
  }
  return { text: cur.text || '' };
}

function parseModelsCsv(raw) {
  if (!raw) return [];
  return [...new Set(String(raw).split(',').map((s) => s.trim()).filter(Boolean))];
}

function renderVerifyReport(report) {
  const s = report.summary;
  console.log(`Verification verdict: ${paintVerdict(report.verdict)}${report.task_id ? ` (task ${report.task_id})` : ''}`);
  console.log(
    `Claims: ${s.claims_total} total (${s.claims_pass} pass, ${s.claims_fail} fail, ${s.claims_inconclusive} inconclusive)`
  );
  console.log(
    `Citations: ${s.citations_total} total (${s.citations_pass} pass, ${s.citations_fail} fail, ${s.citations_inconclusive} inconclusive)`
  );
  if (s.models_compared.length) {
    console.log(`Cross-model sources: ${s.models_compared.join(', ')}`);
  }
  console.log('DAG stages:');
  for (const node of report.dag.nodes) {
    console.log(`  ${node.id.padEnd(28)} ${node.status} (${node.duration_ms}ms)`);
  }
  if (report.citations.length) {
    console.log('Citation probes:');
    for (const c of report.citations) {
      const statusPart = c.http_status != null ? `HTTP ${c.http_status}` : 'no response';
      console.log(`  [${c.verdict}] ${c.url} (${statusPart}, ${c.reason}${c.error ? `: ${c.error}` : ''})`);
    }
  }
  if (report.diff.conflicts.length) {
    console.log('Cross-model conflicts:');
    for (const conf of report.diff.conflicts) {
      const details = conf.sources.map((x) => `${x.source}: ${x.rationale || x.verdict}`).join('; ');
      console.log(`  [${conf.claim_id}] ${snippet(conf.text, 72)} -> ${details}`);
    }
  }
  if (report.claims.length) {
    console.log('Claims:');
    for (const cl of report.claims) {
      console.log(`  [${cl.verdict}] ${cl.id}: ${snippet(cl.text, 80)}`);
    }
  }
}

program
  .command('verify')
  .argument('<id>', 'completed task id to verify')
  .option('--against <id>', 'compare claims and citations against another completed task id (repeatable)', (v, l) =>
    (l || []).concat(v)
  )
  .option('--models <csv>', 'comma-separated Gemini models to cross-check extracted claims')
  .option('--no-fetch', 'skip probing citation URLs (marks URL probes inconclusive)')
  .option('--timeout <ms>', 'per-URL probe timeout in milliseconds', (v) => parseInt(v, 10), verifyMod.DEFAULT_PROBE_TIMEOUT_MS)
  .option('--max-claims <n>', 'maximum claims to extract and verify', (v) => parseInt(v, 10), verifyMod.DEFAULT_MAX_CLAIMS)
  .option('--strict', 'exit with code 2 when the overall verdict is inconclusive')
  .option('--dry-run', 'preview the verification DAG plan without fetching URLs or calling models')
  .option('--json', 'machine-readable verification DAG output')
  .description('verify claims and citations via a cross-model and URL-probe DAG')
  .action(async (idArg, opts) => {
    try {
      if (!Number.isInteger(opts.timeout) || opts.timeout <= 0) {
        throw new Error(`--timeout must be a positive integer in ms (got ${opts.timeout})`);
      }
      if (!Number.isInteger(opts.maxClaims) || opts.maxClaims <= 0) {
        throw new Error(`--max-claims must be a positive integer (got ${opts.maxClaims})`);
      }
      const primaryTask = needTask(idArg);
      const primaryCitations = parseList(primaryTask.citations) || [];
      if (primaryTask.result == null && !primaryCitations.length) {
        throw new Error(
          `Task ${primaryTask.id} has no stored result or citations yet (status: ${primaryTask.status}). ` +
            `Collect it first: gemcatch watch ${primaryTask.id}`
        );
      }
      const comparisons = (opts.against || []).map((cid) => {
        const ct = needTask(cid);
        const cits = parseList(ct.citations) || [];
        if (ct.result == null && !cits.length) {
          throw new Error(`Comparison task ${ct.id} has no stored result or citations yet (status: ${ct.status}).`);
        }
        return taskToVerifyInput(ct);
      });
      const models = parseModelsCsv(opts.models);
      const primaryInput = taskToVerifyInput(primaryTask);

      if (opts.dryRun) {
        const extracted = verifyMod.extractClaimsAndCitations(primaryInput, comparisons, { maxClaims: opts.maxClaims });
        const costRows = store.completedCostRows();
        const modelCosts = Object.fromEntries(
          models
            .map((m) => [m, gemini.lookupEmpiricalCost(costRows, { model: m })])
            .filter(([, q]) => q !== null)
        );
        emit(
          opts.json,
          {
            dry_run: true,
            task_id: primaryTask.id,
            claims_count: extracted.claims.length,
            citations: extracted.citations.map((c) => c.display_url),
            against: comparisons.map((c) => c.id),
            models,
            skip_fetch: opts.fetch === false,
            ...(Object.keys(modelCosts).length ? { empirical_cost_quantiles: modelCosts } : {}),
            dag: {
              nodes: ['extract_claims_and_citations', 'probe_citations', 'cross_model_compare', 'aggregate_diff_verdict'],
              edges: [
                { from: 'extract_claims_and_citations', to: 'probe_citations' },
                { from: 'extract_claims_and_citations', to: 'cross_model_compare' },
                { from: 'extract_claims_and_citations', to: 'aggregate_diff_verdict' },
                { from: 'probe_citations', to: 'aggregate_diff_verdict' },
                { from: 'cross_model_compare', to: 'aggregate_diff_verdict' },
              ],
            },
          },
          () => {
            console.log(
              `Would verify task ${primaryTask.id}: ${extracted.claims.length} claim(s), ` +
                `${extracted.citations.length} citation URL(s)` +
                (comparisons.length ? `, against ${comparisons.map((c) => c.id).join(', ')}` : '') +
                (models.length ? `, models: ${models.join(', ')}` : '') +
                (opts.fetch === false ? ' (--no-fetch)' : '') +
                '. Nothing fetched or submitted (--dry-run).'
            );
            for (const m of models) {
              const line = empiricalCostLine(modelCosts[m], 1);
              if (line) console.log(line);
            }
          }
        );
        return;
      }

      const report = await verifyMod.runVerificationDag(primaryInput, {
        comparisons,
        models,
        skipFetch: opts.fetch === false,
        timeoutMs: opts.timeout,
        maxClaims: opts.maxClaims,
        modelRunner: runCrossModelCheck,
      });

      emit(opts.json, report, () => renderVerifyReport(report));
      if (report.verdict === verifyMod.VERDICT_FAIL) process.exitCode = 1;
      else if (opts.strict && report.verdict === verifyMod.VERDICT_INCONCLUSIVE) process.exitCode = 2;
    } catch (err) {
      die(err);
    }
  });

// --- stats ----------------------------------------------------------------

function summarizeTokenSpend(usageRows) {
  const overall = { tasks: 0, ...emptyUsageTotals() };
  const byModel = new Map();
  const byTier = new Map();
  let pricedTasks = 0;
  let unpricedTasks = 0;
  let totalUsd = 0;
  let downgradedPriorityTasks = 0;

  for (const row of usageRows || []) {
    const usage = gemini.normalizeUsage(row.usage);
    if (!usage) continue;
    overall.tasks += 1;
    addUsageTotals(overall, usage);

    // Deep Research is billed per task in estimated_spend, not per token.
    if (row.agent && !gemini.isAntigravityAgent(row.agent)) continue;

    const effectiveModel = row.agent
      ? row.agent_model || gemini.ANTIGRAVITY_MODELS[0]
      : row.model || gemini.DEFAULT_MODEL;
    const requestedTier = gemini.normalizeServiceTier(row.service_tier) || 'standard';
    const observedTier = gemini.normalizeServiceTier(row.observed_service_tier) || null;
    const effectiveTier = observedTier || requestedTier;
    if (requestedTier === 'priority' && observedTier && observedTier !== 'priority') {
      downgradedPriorityTasks += 1;
    }

    const cost = gemini.estimateTokenCost(effectiveModel, row.usage, undefined, effectiveTier);
    const price = gemini.modelTokenPrice(effectiveModel, undefined, effectiveTier);
    const stripped = String(effectiveModel).replace(/^models\//, '');
    const dep = gemini.DEPRECATED_AGENT_MODELS && gemini.DEPRECATED_AGENT_MODELS[stripped];
    const modelKey = (cost && cost.model) || (dep && dep.replacement) || stripped;

    let entry = byModel.get(modelKey);
    if (!entry) {
      entry = {
        model: modelKey,
        tasks: 0,
        ...emptyUsageTotals(),
        usd: 0,
        pricedTasks: 0,
        free_tier: cost ? cost.free_tier : price ? price.freeTier : null,
      };
      byModel.set(modelKey, entry);
    } else if (entry.free_tier === true && ((cost && cost.free_tier === false) || (price && price.freeTier === false))) {
      entry.free_tier = false;
    }
    entry.tasks += 1;
    addUsageTotals(entry, usage);

    let tierEntry = byTier.get(effectiveTier);
    if (!tierEntry) {
      tierEntry = { tier: effectiveTier, tasks: 0, pricedTasks: 0, usd: 0 };
      byTier.set(effectiveTier, tierEntry);
    }
    tierEntry.tasks += 1;

    if (cost) {
      entry.pricedTasks += 1;
      entry.usd += cost.usd;
      tierEntry.pricedTasks += 1;
      tierEntry.usd += cost.usd;
      pricedTasks += 1;
      totalUsd += cost.usd;
    } else {
      unpricedTasks += 1;
    }
  }

  if (!overall.tasks) return null;
  const models = [...byModel.values()]
    .sort((a, b) => a.model.localeCompare(b.model))
    .map((m) => ({
      model: m.model,
      tasks: m.tasks,
      input_tokens: m.input_tokens,
      output_tokens: m.output_tokens,
      thought_tokens: m.thought_tokens,
      cached_tokens: m.cached_tokens,
      total_tokens: m.total_tokens,
      estimated_usd: m.pricedTasks ? Number(m.usd.toFixed(6)) : null,
      free_tier: m.free_tier,
    }));

  const hasNonStandardTier = [...byTier.keys()].some((t) => t !== 'standard');
  const tiers = [...byTier.values()]
    .sort((a, b) => a.tier.localeCompare(b.tier))
    .map((t) => ({
      tier: t.tier,
      tasks: t.tasks,
      estimated_usd: t.pricedTasks ? Number(t.usd.toFixed(6)) : null,
    }));

  const token_spend = models.length
    ? {
        estimated_usd: pricedTasks ? Number(totalUsd.toFixed(6)) : null,
        priced_tasks: pricedTasks,
        unpriced_tasks: unpricedTasks,
        ...(hasNonStandardTier || downgradedPriorityTasks ? { by_tier: tiers } : {}),
        ...(downgradedPriorityTasks ? { downgraded_priority_tasks: downgradedPriorityTasks } : {}),
        by_model: models,
      }
    : null;

  return { token_usage: overall, token_spend };
}

program
  .command('stats')
  .option('--json', 'machine-readable output')
  .description('where the store lives, what is in it, and what the agent runs have plausibly cost')
  .action((opts) => {
    const rows = store.counts();
    const agents = store.agentCounts();
    const kinds = store.kindCounts();
    const total = rows.reduce((n, r) => n + r.n, 0);
    // Priced from the runs that actually reached the server, not from every
    // attempt: a submit that failed before it left the machine cost nothing.
    const spend = estimatedSpend(store.billedAgentCounts());
    const tokenSummary = summarizeTokenSpend(store.usageRows());
    const token_usage = tokenSummary ? tokenSummary.token_usage : null;
    const token_spend = tokenSummary ? tokenSummary.token_spend : null;
    const cost_quantiles = gemini.computeCostQuantiles(store.completedCostRows());
    const active_leases = store.listSpendLeases().length;
    emit(
      opts.json,
      {
        db: store.DB_PATH,
        total,
        by_status: rows,
        by_agent: agents,
        by_kind: kinds,
        estimated_spend: spend,
        token_usage,
        token_spend,
        cost_quantiles,
        active_leases,
      },
      () => {
        console.log(`Store: ${store.DB_PATH}`);
        console.log(`Tasks: ${total}`);
        const statusCol = Math.max(17, ...rows.map((r) => r.status.length + 2));
        for (const r of rows) console.log(`  ${colorStatus(r.status).padEnd(useColor ? statusCol + 9 : statusCol)} ${r.n}`);
        if (agents.length) {
          console.log('Agent runs:');
          for (const a of agents) console.log(`  ${a.agent.padEnd(34)} ${a.n}`);
        }
        if (kinds.length) {
          const label = kinds.some((k) => k.kind === 'plan' || k.kind === 'report') ? 'Plan chains' : 'Chains';
          console.log(`${label}: ${kinds.map((k) => `${k.n} ${k.kind}`).join(', ')}`);
        }
        if (spend && !spend.tasks) {
          console.log(
            `Estimated spend: unknown for ${spend.unpriced} agent task(s) on an agent with no published price band.`
          );
        } else if (spend) {
          const rest = spend.unpriced
            ? `, plus ${spend.unpriced} on an agent with no published band`
            : '';
          console.log(
            `Estimated spend: $${spend.low.toFixed(2)}–$${spend.high.toFixed(2)} across ${spend.tasks} billed task(s)` +
              ` (preview rates, subject to change)${rest}.`
          );
        }
        if (token_usage) {
          console.log(
            `Token usage: ${token_usage.total_tokens} total` +
              ` (${token_usage.input_tokens} in, ${token_usage.output_tokens} out` +
              (token_usage.thought_tokens ? `, ${token_usage.thought_tokens} thought` : '') +
              (token_usage.cached_tokens ? `, ${token_usage.cached_tokens} cached` : '') +
              `) across ${token_usage.tasks} task(s).`
          );
        }
        if (token_spend) {
          const parts = [];
          const hasTiers = Boolean(token_spend.by_tier && token_spend.by_tier.some((t) => t.tier !== 'standard'));
          const rateLabel = hasTiers
            ? 'tier-adjusted paid rates: flex 0.5x, priority 1.8x, standard 1.0x'
            : 'standard paid-tier rates';
          if (token_spend.estimated_usd != null) {
            parts.push(`$${token_spend.estimated_usd.toFixed(6)} across ${token_spend.priced_tasks} priced task(s) (${rateLabel})`);
          } else {
            parts.push('unknown');
          }
          if (token_spend.unpriced_tasks) parts.push(`${token_spend.unpriced_tasks} unpriced`);
          console.log(`Token spend: ${parts.join(', ')}.`);
          for (const m of token_spend.by_model) {
            const usdText = m.estimated_usd != null ? `$${m.estimated_usd.toFixed(6)}` : 'unpriced';
            const tier = m.free_tier === true ? ' (free tier available)' : '';
            console.log(`  ${m.model.padEnd(24)} ${String(m.tasks).padStart(3)} task(s)  ${m.total_tokens} tok  ${usdText}${tier}`);
          }
          if (token_spend.by_tier && token_spend.by_tier.length) {
            const tierSummary = token_spend.by_tier
              .map((t) => `${t.tier}: ${t.tasks} task(s)${t.estimated_usd != null ? ` ($${t.estimated_usd.toFixed(6)})` : ''}`)
              .join(', ');
            console.log(`  Service tiers: ${tierSummary}`);
          }
          if (token_spend.downgraded_priority_tasks) {
            console.log(
              `  Note: ${token_spend.downgraded_priority_tasks} priority task(s) downgraded to standard via x-gemini-service-tier (billed at 1.0x standard rates).`
            );
          }
        }
        if (cost_quantiles && cost_quantiles.by_target.length) {
          console.log('Cost quantiles (completed runs):');
          for (const b of cost_quantiles.by_target) {
            if (b.usd) {
              console.log(
                `  ${b.label.padEnd(32)} ${String(b.usd.count).padStart(3)} run(s)  ` +
                  `p50 $${b.usd.p50.toFixed(6)}  p75 $${b.usd.p75.toFixed(6)}  p90 $${b.usd.p90.toFixed(6)}  p95 $${b.usd.p95.toFixed(6)}`
              );
            } else if (b.tokens) {
              console.log(
                `  ${b.label.padEnd(32)} ${String(b.tokens.count).padStart(3)} run(s)  ` +
                  `p50 ${b.tokens.p50} tok  p75 ${b.tokens.p75} tok  p90 ${b.tokens.p90} tok  p95 ${b.tokens.p95} tok`
              );
            }
          }
        }
        if (active_leases > 0) {
          console.log(`Active spend leases: ${active_leases}`);
        }
      }
    );
  });

// Close the store on the way out so a one-shot command doesn't leave the
// SQLite -wal/-shm sidecars lingering. The store opens lazily, so if a command
// never touched it this is a no-op; the daemon closes explicitly too, and a
// second close is harmless.
process.on('exit', () => {
  try {
    store.close();
  } catch (_) {
    /* best effort on the way out */
  }
});

program.parseAsync(process.argv).catch(die);
