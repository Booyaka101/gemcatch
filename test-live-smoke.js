#!/usr/bin/env node
'use strict';

/**
 * Live smoke test runner for gemcatch against Google's Interactions and
 * Environments APIs (or a local mock via GEMCATCH_BASE_URL).
 *
 * Usage:
 *   node test-live-smoke.js --dry-run [--suite all|seed|model|stream|long-decode|media] [--free-only]
 *   node test-live-smoke.js --yes [--suite <name>] [--free-only]
 *
 * Requires GEMINI_API_KEY (or GOOGLE_API_KEY) unless --dry-run is set, and
 * requires --yes or GEMCATCH_LIVE_SMOKE=1 when targeting non-local endpoints.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');

const SUITES = Object.freeze(['seed', 'stream', 'model', 'long-decode', 'media']);
const VALID_SUITES = new Set(['all', ...SUITES]);
const FREE_MODEL = 'gemini-4-hydrogen';
const PAID_THINKING_MODEL = 'gemini-4-neon';
const YOUTUBE_SAMPLE_URL = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
const REPO_SAMPLE_URL = 'https://github.com/octocat/Spoon-Knife';

function parseArgs(argv) {
  const opts = { dryRun: false, suite: 'all', yes: false, freeOnly: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--yes') {
      opts.yes = true;
    } else if (arg === '--free-only') {
      opts.freeOnly = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--suite' || arg.startsWith('--suite=')) {
      const val = arg === '--suite' ? argv[++i] : arg.slice('--suite='.length);
      if (val === undefined || val === '') {
        throw new Error(`--suite requires a value (${['all', ...SUITES].join('|')})`);
      }
      if (!VALID_SUITES.has(val)) {
        throw new Error(`invalid --suite '${val}' (expected one of: ${['all', ...SUITES].join(', ')})`);
      }
      opts.suite = val;
    } else {
      throw new Error(`unknown argument '${arg}' (try --help)`);
    }
  }
  return opts;
}

function isLocalBaseUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch (_) {
    return false;
  }
}

function usage() {
  return [
    'Usage: node test-live-smoke.js [options]',
    '',
    'Options:',
    '  --dry-run                Print planned scenarios and exit 0 (no API key needed)',
    '  --suite <name>           Run one suite or all (all|seed|model|stream|long-decode|media)',
    '  --yes                    Confirm live API execution (or set GEMCATCH_LIVE_SMOKE=1)',
    '  --free-only              Restrict model choices to free-tier models (gemini-4-hydrogen)',
    '  -h, --help               Show this help text',
  ].join('\n');
}

function selectedSuites(suite) {
  return suite === 'all' ? [...SUITES] : [suite];
}

function scenarioPlan(suite, freeOnly) {
  const model = FREE_MODEL;
  const thinkingModel = freeOnly ? FREE_MODEL : PAID_THINKING_MODEL;
  const argonMode = freeOnly ? '--dry-run (free-only guard)' : '-w --yes';
  const map = {
    seed: [
      'seed: create temp project with .gitignore + ignored files',
      `seed: research -a antigravity --seed <dir> --seed-gitignore${freeOnly ? ` --agent-model ${FREE_MODEL}` : ''} -w --yes`,
      'seed: artifacts <taskId> --path workspace --recursive --json (verify .gitignore respected)',
      'seed: gemcatch seed <taskId> <extraFile> --no-overwrite (first succeeds, second fails with 409)',
      'seed: followup <taskId> ... --seed <file> --seed-path /workspace/fu -w --yes',
      `seed: research -a antigravity --seed ${REPO_SAMPLE_URL} --seed-path /workspace/spoon -w --yes`,
      `seed: research -a antigravity --agent-model gemini-4-argon ${argonMode} (deprecation -> gemini-4-carbon)`,
    ],
    stream: [
      `stream: research "Reply with OK" -m ${model} -w --yes (SSE stream)`,
      'stream: get <taskId> --json (cached SQLite result verification)',
    ],
    model: [
      `model: research -m ${thinkingModel} --thinking-level xhigh -w --yes`,
      `model: stats --json (token_usage and token_spend assertion for ${thinkingModel})`,
    ],
    'long-decode': [
      `long-decode: research -m ${model} --max-output-tokens 70000 -t <tag> -w --yes`,
      'long-decode: watch <taskId> --continue (if requires_continuation)',
      'long-decode: export --tag <tag> --format json (row and continuation rollup verification)',
    ],
    media: [
      `media: research -m ${model} --attach ${YOUTUBE_SAMPLE_URL} --clip 0s-15s --dry-run --json`,
      `media: research -m ${model} --attach ${YOUTUBE_SAMPLE_URL} --clip 0s-15s -w --yes`,
    ],
  };
  return selectedSuites(suite).flatMap((name) => map[name]);
}

const ok = (name) => console.log(`  ok  ${name}`);
const taskIdFromStderr = (stderr) => (String(stderr).match(/^Task (\w+) submitted\b/m) || [])[1];

function spawnCli(homeDir, args, extra) {
  const o = extra || {};
  const env = Object.assign({}, process.env, { GEMCATCH_HOME: homeDir, NO_COLOR: '1' }, o.env || {});
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'index.js')].concat(args), {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(o.stdin === undefined ? '' : o.stdin);
  });
}

async function cli(homeDir, args, extra) {
  const r = await spawnCli(homeDir, args, extra);
  if (r.code === 0) return r;
  const err = new Error(`gemcatch ${args.join(' ')} exited ${r.code}: ${r.stderr.trim()}`);
  Object.assign(err, r);
  throw err;
}

async function failCli(homeDir, args, extra) {
  const r = await spawnCli(homeDir, args, extra);
  if (r.code !== 0) return r;
  throw new Error(`expected non-zero exit for: gemcatch ${args.join(' ')}\nstdout: ${r.stdout}`);
}

async function runSeedSuite(ctx) {
  const projDir = path.join(ctx.tmpRoot, 'seed-proj');
  const extrasDir = path.join(ctx.tmpRoot, 'seed-extras');
  const artDir = path.join(ctx.tmpRoot, 'seed-artifacts');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(extrasDir, { recursive: true });

  fs.writeFileSync(path.join(projDir, '.gitignore'), '*.ignored\nsecret.txt\n');
  fs.writeFileSync(path.join(projDir, 'main.py'), 'print("hello from seed")\n');
  fs.writeFileSync(path.join(projDir, 'skip.ignored'), 'do not upload\n');
  fs.writeFileSync(path.join(projDir, 'secret.txt'), 'top secret\n');

  const extraFile = path.join(extrasDir, 'extra.txt');
  const fuFile = path.join(extrasDir, 'followup-note.txt');
  fs.writeFileSync(extraFile, 'extra standalone seed\n');
  fs.writeFileSync(fuFile, 'followup workspace file\n');

  const modelFlag = ctx.opts.freeOnly ? ['--agent-model', FREE_MODEL] : [];
  const seeded = await cli(ctx.homeDir, [
    'research',
    'List the files in /workspace and reply briefly.',
    '-a',
    'antigravity',
    '--seed',
    projDir,
    '--seed-gitignore',
    ...modelFlag,
    '-w',
    '--yes',
  ]);
  const taskId = taskIdFromStderr(seeded.stderr);
  assert(taskId, `expected task id in stderr: ${seeded.stderr}`);
  assert(seeded.stdout.trim().length > 0, 'seed research produced non-empty output');
  ok('seed: research -a antigravity --seed --seed-gitignore -w --yes');

  const artRes = await cli(ctx.homeDir, [
    'artifacts',
    taskId,
    '--path',
    'workspace',
    '--recursive',
    '--out',
    artDir,
    '--json',
  ]);
  const artJson = JSON.parse(artRes.stdout);
  assert(artJson.environment_id, 'artifacts --json reports environment_id');
  assert(Array.isArray(artJson.files) && artJson.files.length >= 1, 'artifacts extracted seeded files');
  const artPaths = artJson.files.map((f) => f.path);
  assert(
    artPaths.some((p) => p === 'workspace/main.py' || p === 'main.py'),
    `expected main.py in artifacts, got: ${artPaths.join(', ')}`
  );
  assert(
    !artPaths.some((p) => p.endsWith('skip.ignored') || p.endsWith('secret.txt')),
    `gitignored files should not be seeded: ${artPaths.join(', ')}`
  );
  ok('seed: artifacts --recursive verified .gitignore exclusions');

  const firstSeed = await cli(ctx.homeDir, ['seed', taskId, extraFile, '--no-overwrite', '--json']);
  const firstSeedJson = JSON.parse(firstSeed.stdout);
  assert.strictEqual(firstSeedJson.task_id, taskId);
  assert.strictEqual(firstSeedJson.overwrite, false);
  assert.strictEqual(firstSeedJson.file_count, 1);

  const dupSeed = await failCli(ctx.homeDir, ['seed', taskId, extraFile, '--no-overwrite']);
  assert(/409|already exists|conflict/i.test(dupSeed.stderr), `expected 409 error, got: ${dupSeed.stderr}`);
  ok('seed: standalone gemcatch seed --no-overwrite (first succeeds, duplicate fails 409)');

  const fuRes = await cli(ctx.homeDir, [
    'followup',
    taskId,
    'Confirm you see /workspace/fu/followup-note.txt and reply with OK.',
    '--seed',
    fuFile,
    '--seed-path',
    '/workspace/fu',
    '-w',
    '--yes',
  ]);
  assert(taskIdFromStderr(fuRes.stderr), `expected followup task id: ${fuRes.stderr}`);
  assert(fuRes.stdout.trim().length > 0, 'followup --seed produced output');
  ok('seed: followup --seed');

  const repoRes = await cli(ctx.homeDir, [
    'research',
    'Inspect /workspace/spoon/README.md and reply in one sentence.',
    '-a',
    'antigravity',
    '--seed',
    REPO_SAMPLE_URL,
    '--seed-path',
    '/workspace/spoon',
    ...modelFlag,
    '-w',
    '--yes',
  ]);
  const repoTaskId = taskIdFromStderr(repoRes.stderr);
  assert(repoTaskId, `expected repo task id: ${repoRes.stderr}`);
  const repoGet = JSON.parse((await cli(ctx.homeDir, ['get', repoTaskId, '--json'])).stdout);
  assert(repoGet.environment_id, 'repo --seed persisted environment_id');
  ok('seed: repository --seed');

  if (ctx.opts.freeOnly) {
    const argonDry = await cli(ctx.homeDir, [
      'research',
      'Argon deprecation check.',
      '-a',
      'antigravity',
      '--agent-model',
      'gemini-4-argon',
      '--dry-run',
      '--json',
    ]);
    assert(/deprecated.*gemini-4-carbon/i.test(argonDry.stderr), `expected deprecation notice: ${argonDry.stderr}`);
    assert.strictEqual(JSON.parse(argonDry.stdout).agent_model, 'gemini-4-carbon');
    ok('seed: --agent-model gemini-4-argon deprecation mapping (--dry-run under --free-only)');
  } else {
    const argonLive = await cli(ctx.homeDir, [
      'research',
      'Reply with OK.',
      '-a',
      'antigravity',
      '--agent-model',
      'gemini-4-argon',
      '-w',
      '--yes',
    ]);
    assert(/deprecated.*gemini-4-carbon/i.test(argonLive.stderr), `expected deprecation notice: ${argonLive.stderr}`);
    assert(argonLive.stdout.trim().length > 0, 'argon live run produced output');
    ok('seed: --agent-model gemini-4-argon deprecation mapping');
  }
}

async function runStreamSuite(ctx) {
  const res = await cli(ctx.homeDir, ['research', 'Reply with OK', '-m', FREE_MODEL, '-w', '--yes']);
  const taskId = taskIdFromStderr(res.stderr);
  assert(taskId, `expected task id in stderr: ${res.stderr}`);
  assert(res.stdout.trim().length > 0, 'streamed research returned output');

  const cached = JSON.parse((await cli(ctx.homeDir, ['get', taskId, '--json'])).stdout);
  assert.strictEqual(cached.id, taskId);
  assert.strictEqual(cached.status, 'completed');
  assert(typeof cached.result === 'string' && cached.result.length > 0, 'cached get returned result');
  ok('stream: SSE streaming research -w and cached get');
}

async function runModelSuite(ctx) {
  const chosenModel = ctx.opts.freeOnly ? FREE_MODEL : PAID_THINKING_MODEL;
  const res = await cli(ctx.homeDir, [
    'research',
    'Compute 17 * 23 and reply with just the number.',
    '-m',
    chosenModel,
    '--thinking-level',
    'xhigh',
    '-w',
    '--yes',
  ]);
  const taskId = taskIdFromStderr(res.stderr);
  assert(taskId, `expected task id in stderr: ${res.stderr}`);
  assert(res.stdout.trim().length > 0, 'model run returned output');

  const stats = JSON.parse((await cli(ctx.homeDir, ['stats', '--json'])).stdout);
  assert(stats.total >= 1, 'stats reports at least 1 task');
  assert(stats.token_usage && stats.token_usage.total_tokens > 0, 'stats reports token_usage');
  assert(stats.token_spend && Array.isArray(stats.token_spend.by_model), 'stats reports token_spend.by_model');
  const entry = stats.token_spend.by_model.find((m) => m.model === chosenModel);
  assert(entry, `expected ${chosenModel} in token_spend.by_model`);
  if (stats.token_spend.priced_tasks > 0) {
    assert(typeof stats.token_spend.estimated_usd === 'number', 'priced tasks produce numeric estimated_usd');
  }
  ok(`model: ${chosenModel} --thinking-level xhigh + stats --json token spend`);
}

async function runLongDecodeSuite(ctx) {
  const tag = `live-long-decode-${Date.now()}`;
  const res = await cli(ctx.homeDir, [
    'research',
    'Write a short 3-bullet summary of HTTP status codes 200, 404, and 500.',
    '-m',
    FREE_MODEL,
    '--max-output-tokens',
    '70000',
    '-t',
    tag,
    '-w',
    '--yes',
  ]);
  const taskId = taskIdFromStderr(res.stderr);
  assert(taskId, `expected task id in stderr: ${res.stderr}`);

  const current = JSON.parse((await cli(ctx.homeDir, ['get', taskId, '--json'])).stdout);
  if (current.status === 'requires_continuation') {
    await cli(ctx.homeDir, ['watch', taskId, '--continue']);
  }

  const exported = JSON.parse((await cli(ctx.homeDir, ['export', '--tag', tag, '--format', 'json'])).stdout);
  assert(Array.isArray(exported) && exported.length >= 1, 'export --format json returned at least one row');
  const lastRow = exported[exported.length - 1];
  assert.strictEqual(lastRow.status, 'completed');
  assert(typeof lastRow.result === 'string' && lastRow.result.length > 0, 'exported row has non-empty result');
  if (lastRow.kind === 'continuation') {
    assert(lastRow.continuation && lastRow.continuation.root_id, 'continuation row has root_id');
    assert(lastRow.continuation.hops >= 2, 'continuation row has >= 2 hops');
    assert(Array.isArray(lastRow.continuation.hop_ids), 'continuation row has hop_ids');
  }
  ok('long-decode: --max-output-tokens + export --format json');
}

async function runMediaSuite(ctx) {
  const dry = await cli(ctx.homeDir, [
    'research',
    'Describe what happens in this 15-second clip.',
    '-m',
    FREE_MODEL,
    '--attach',
    YOUTUBE_SAMPLE_URL,
    '--clip',
    '0s-15s',
    '--dry-run',
    '--json',
  ]);
  const dryJson = JSON.parse(dry.stdout);
  assert.strictEqual(dryJson.dry_run, true);
  assert(Array.isArray(dryJson.attachments) && dryJson.attachments.length === 1, 'media dry-run includes attachment');
  assert.strictEqual(dryJson.attachments[0].processing.start_offset, '0s');
  assert.strictEqual(dryJson.attachments[0].processing.end_offset, '15s');

  const live = await cli(ctx.homeDir, [
    'research',
    'What is shown in the first 15 seconds of this video? Reply in one sentence.',
    '-m',
    FREE_MODEL,
    '--attach',
    YOUTUBE_SAMPLE_URL,
    '--clip',
    '0s-15s',
    '-w',
    '--yes',
  ]);
  const taskId = taskIdFromStderr(live.stderr);
  assert(taskId, `expected task id in stderr: ${live.stderr}`);
  assert(live.stdout.trim().length > 0, 'media live check returned output');
  const fetched = JSON.parse((await cli(ctx.homeDir, ['get', taskId, '--json'])).stdout);
  assert.strictEqual(fetched.status, 'completed');
  ok('media: YouTube --attach with --clip 0s-15s dry-run and live check');
}

const SUITE_RUNNERS = {
  seed: runSeedSuite,
  stream: runStreamSuite,
  model: runModelSuite,
  'long-decode': runLongDecodeSuite,
  media: runMediaSuite,
};

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }

  if (opts.help) {
    console.log(usage());
    return;
  }

  if (opts.dryRun) {
    const plan = scenarioPlan(opts.suite, opts.freeOnly);
    console.log(`Dry run (${opts.suite}${opts.freeOnly ? ', free-only' : ''}): ${plan.length} scenario(s) planned:`);
    plan.forEach((step, idx) => console.log(`  ${idx + 1}. ${step}`));
    return;
  }

  const key = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  if (!key) {
    console.error('Error: GEMINI_API_KEY (or GOOGLE_API_KEY) is required to run live smoke tests.');
    console.error('Get a key at https://aistudio.google.com/apikey and set GEMINI_API_KEY (or pass --dry-run).');
    process.exit(2);
  }

  const localTarget = isLocalBaseUrl(process.env.GEMCATCH_BASE_URL);
  if (!opts.yes && process.env.GEMCATCH_LIVE_SMOKE !== '1' && !localTarget) {
    console.error(
      'Error: Live smoke tests hit real Google APIs. Pass --yes (or set GEMCATCH_LIVE_SMOKE=1) to confirm, or --dry-run to preview.'
    );
    process.exit(1);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gemcatch-live-smoke-'));
  const homeDir = path.join(tmpRoot, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const ctx = { tmpRoot, homeDir, opts };

  try {
    const list = selectedSuites(opts.suite);
    console.log(`Running live smoke suite (${opts.suite}${opts.freeOnly ? ', free-only' : ''})...`);
    for (const name of list) {
      await SUITE_RUNNERS[name](ctx);
    }
    console.log(`\nLive smoke suite '${opts.suite}' passed.`);
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (_) {
      /* best effort cleanup */
    }
  }
}

main().catch((err) => {
  console.error(`\nFAILED: ${err.message}`);
  if (err.stdout) console.error('stdout:', err.stdout);
  if (err.stderr) console.error('stderr:', err.stderr);
  process.exit(1);
});
