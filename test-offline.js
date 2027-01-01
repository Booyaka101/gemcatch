'use strict';

/**
 * Drives the real CLI end-to-end against a mock Interactions API.
 *
 * Covers what a live key would otherwise be needed for: the success path
 * (in_progress -> completed -> text), cancellation, deletion and sync.
 * Runs against the raw-fetch fallback via GEMCATCH_FORCE_REST=1, which also
 * exercises step-based text extraction -- REST responses carry no
 * output_text (the SDK synthesises that field).
 *
 * No network, no key, no tokens spent.
 */

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const assert = require('assert');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');
const tar = require('./tar');

const ANSWER = 'This week in AI: the Interactions API shipped background execution.';
// An agent's report lives in the FINAL step; the interim steps hold the plan
// and drafts and must never leak into the result.
const AGENT_ANSWER =
  'Deep Research report: the EU AI Act phases in high-risk obligations from August 2026, ' +
  'while the UK relies on regulator-led guidance.';
const AGENT_CITATIONS = [
  { title: 'EU AI Act — EUR-Lex', url: 'https://eur-lex.europa.eu/eli/reg/2024/1689' },
  { title: 'UK AI regulation white paper', url: 'https://www.gov.uk/ai-regulation-pro-innovation' },
];
// What a collaborative-planning turn comes back with: a plan, not a report.
const PLAN_TEXT =
  'Research plan:\n1. Map the EU AI Act high-risk articles and their dates.\n' +
  '2. Map the UK regulator-led approach.\n3. Compare obligation by obligation.';
// The mock accepts exactly the documented preview ids; anything else 4xxes,
// like the real API would for a bad agent id.
const KNOWN_AGENTS = new Set([
  'deep-research-preview-04-2026',
  'deep-research-max-preview-04-2026',
  'antigravity-preview-09-2026',
]);
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'gemcatch-test-'));

let seq = 0;
let envSeq = 0;
let webhookSeq = 0;
let getHits = 0;
let keyRejects = 0;
let flaky503s = 0;
let agentRejects = 0;
let prevRejects = 0;
let sseCreateHits = 0;
let sseResumeHits = 0;
let deprecatedEnvHits = 0;
const sseRequests = [];
const envDownloadRequests = [];
const envCreateRequests = [];
const envUploadRequests = [];
const flex503Counts = new Map();
const webhookRequests = [];
const mockWebhooks = new Map(); // id -> webhook resource
const interactions = new Map(); // id -> {status, pollsLeft, text, model, system, agent, deleted}
const envFiles = new Map(); // envId -> { files?: Record<string, Buffer|string>, rawTar?: Buffer }
// Every create body exactly as it arrived, for the byte-level snapshots.
const bodies = [];
// The Files API side: upload sessions by path, finished files by name.
const sessions = new Map();
const uploads = new Map();
let uploadSeq = 0;
// A 1x1 PNG, the chart a --visualize run draws; the GIF is an interim draft's.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const GIF_B64 = 'R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==';
const WEB_TOOLS = ['google_search', 'url_context', 'code_execution'];

// --- mock Interactions API ------------------------------------------------

const server = http.createServer((req, res) => {
  const send = (code, body, headers) => {
    res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, headers || {}));
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  // An upload session URL is pre-authorised, like Google's: no key on it.
  // It takes every byte and finalizes in one request.
  if (req.method === 'POST' && req.url.startsWith('/upload-session/')) {
    let n = 0;
    req.on('data', (c) => (n += c.length));
    req.on('end', () => {
      const s = sessions.get(req.url);
      assert(s, 'upload to a session that was started');
      assert.strictEqual(req.headers['x-goog-upload-command'], 'upload, finalize');
      assert.strictEqual(req.headers['x-goog-upload-offset'], '0');
      assert.strictEqual(n, s.size, 'every byte announced at start arrives');
      const name = `files/f${++uploadSeq}`;
      const file = {
        name,
        uri: `https://generativelanguage.googleapis.com/v1beta/${name}`,
        mimeType: s.mime,
        displayName: s.displayName,
        sizeBytes: String(n),
        // Real files sit in PROCESSING before they can be used.
        state: 'PROCESSING',
        broken: /BROKEN/.test(s.displayName),
        expirationTime: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
      };
      uploads.set(name, file);
      send(200, { file });
    });
    return;
  }
  if (req.headers['x-goog-api-key'] !== 'TEST_KEY') {
    keyRejects += 1;
    return send(400, [{ error: { code: 400, message: 'API key not valid. Please pass a valid API key.' } }]);
  }

  const [rawPath, rawQuery = ''] = req.url.split('?');
  const url = decodeURIComponent(rawPath);
  const query = new URLSearchParams(rawQuery);
  const sseSend = (events) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    for (const ev of events) {
      if (ev === '[DONE]') {
        res.write('data: [DONE]\n\n');
      } else {
        const lines = [];
        if (ev.event_type) lines.push(`event: ${ev.event_type}`);
        if (ev.event_id) lines.push(`id: ${ev.event_id}`);
        lines.push(`data: ${JSON.stringify(ev)}`);
        res.write(lines.join('\n') + '\n\n');
      }
    }
    res.end();
  };

  const envIdx = url.indexOf('environment-');
  if (envIdx !== -1 && url.indexOf(':download', envIdx) !== -1) {
    deprecatedEnvHits += 1;
    return send(404, { error: { code: 404, message: 'deprecated environment download endpoint must never be called' } });
  }

  // Reject environment uploads missing the mandatory /upload/ prefix (matches real API 400).
  if (req.method === 'PUT' && /^\/environments\/[^/]+\/files\//.test(url)) {
    return send(400, { error: { code: 400, message: 'Environment file uploads require the /upload/ path prefix.' } });
  }

  // Environments API: POST /v1beta/environments
  if (req.method === 'POST' && url === '/environments') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const parsed = raw ? JSON.parse(raw) : {};
      const envId = `env_${++envSeq}`;
      envCreateRequests.push({ url, body: parsed, envId });
      envFiles.set(envId, { files: {} });
      send(200, { id: envId, status: 'active', mode: parsed.mode || 'on_demand' });
    });
    return;
  }

  // Environment Files upload: PUT /upload/v1beta/environments/{envId}/files/{path}?extract=...&overwrite=...
  const envUploadMatch = /^\/upload\/environments\/([^/]+)\/files\/(.+)$/.exec(url);
  if (req.method === 'PUT' && envUploadMatch) {
    const envId = envUploadMatch[1];
    const subpath = envUploadMatch[2].replace(/^\/+|\/+$/g, '');
    const extract = query.get('extract') === 'true';
    const overwrite = query.get('overwrite') === 'true';
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      envUploadRequests.push({
        url,
        rawUrl: req.url,
        envId,
        subpath,
        extract,
        overwrite,
        contentType: req.headers['content-type'] || null,
        bytes: buf.length,
      });
      const box = envFiles.get(envId);
      if (!box) return send(404, { error: { code: 404, message: `Environment ${envId} not found.` } });
      if (!subpath) return send(400, { error: { code: 400, message: 'Target path is required.' } });
      box.files = box.files || {};

      if (extract) {
        let tarBuf = buf;
        if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
          tarBuf = zlib.gunzipSync(buf);
        }
        const tmpExtract = fs.mkdtempSync(path.join(HOME, 'mock-extract-'));
        try {
          const extracted = tar.extract(tarBuf, tmpExtract);
          const pending = [];
          for (const item of extracted) {
            const destRel = `${subpath}/${item.path}`;
            if (!overwrite && Object.prototype.hasOwnProperty.call(box.files, destRel)) {
              return send(409, { error: { code: 409, message: 'file already exists' } });
            }
            pending.push({ destRel, data: fs.readFileSync(item.fullPath) });
          }
          const written = [];
          for (const entry of pending) {
            box.files[entry.destRel] = entry.data;
            written.push({
              name: path.posix.basename(entry.destRel),
              path: entry.destRel,
              type: 'FILE',
              size_bytes: String(entry.data.length),
              mime_type: 'application/octet-stream',
            });
          }
          return send(200, { files: written });
        } finally {
          fs.rmSync(tmpExtract, { recursive: true, force: true });
        }
      }

      if (!overwrite && Object.prototype.hasOwnProperty.call(box.files, subpath)) {
        return send(409, { error: { code: 409, message: 'file already exists' } });
      }
      box.files[subpath] = buf;
      return send(200, {
        files: [
          {
            name: path.posix.basename(subpath),
            path: subpath,
            type: 'FILE',
            size_bytes: String(buf.length),
            mime_type: req.headers['content-type'] || 'application/octet-stream',
          },
        ],
      });
    });
    return;
  }

  // Non-deprecated Environment Files API: GET /v1beta/environments/{envId}/files[/{subpath}]?alt=media[&recursive=true]
  const envMatch = /^\/environments\/([^/]+)\/files(?:\/(.*))?$/.exec(url);
  if (req.method === 'GET' && envMatch) {
    envDownloadRequests.push({ url, alt: query.get('alt'), recursive: query.get('recursive') });
    if (query.get('alt') !== 'media') {
      return send(400, { error: { code: 400, message: 'alt=media is required to download environment files' } });
    }
    const envId = envMatch[1];
    const subpath = (envMatch[2] || '').replace(/^\/+|\/+$/g, '');
    const recursive = query.get('recursive') === 'true';
    const box = envFiles.get(envId);
    if (!box) return send(404, { error: { code: 404, message: `Environment ${envId} not found.` } });
    if (box.rawTar) {
      res.writeHead(200, { 'Content-Type': 'application/x-tar' });
      res.end(box.rawTar);
      return;
    }
    const allFiles = box.files || {};
    if (subpath && Object.prototype.hasOwnProperty.call(allFiles, subpath)) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(allFiles[subpath]);
      return;
    }
    const prefix = subpath ? `${subpath}/` : '';
    const entries = [];
    for (const [k, v] of Object.entries(allFiles)) {
      if (!k.startsWith(prefix)) continue;
      const rel = k.slice(prefix.length);
      if (!recursive && rel.includes('/')) continue;
      entries.push({ name: k, content: v });
    }
    if (!entries.length && subpath) {
      return send(404, { error: { code: 404, message: `Path '${subpath}' not found in environment ${envId}.` } });
    }
    const packed = tar.pack(entries);
    res.writeHead(200, { 'Content-Type': 'application/x-tar' });
    res.end(packed);
    return;
  }

  // Files API: start a resumable upload, then read the file back until ACTIVE.
  if (req.method === 'POST' && url === '/upload/files') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      assert.strictEqual(req.headers['x-goog-upload-protocol'], 'resumable');
      assert.strictEqual(req.headers['x-goog-upload-command'], 'start');
      const session = `/upload-session/${++uploadSeq}`;
      sessions.set(session, {
        size: Number(req.headers['x-goog-upload-header-content-length']),
        mime: req.headers['x-goog-upload-header-content-type'],
        displayName: JSON.parse(raw).file.display_name,
      });
      send(200, {}, { 'x-goog-upload-url': `http://127.0.0.1:${server.address().port}${session}` });
    });
    return;
  }
  if (req.method === 'GET' && url.startsWith('/files/')) {
    const file = uploads.get(url.slice(1));
    if (!file) return send(404, { error: { code: 404, message: 'File not found.' } });
    if (file.state === 'PROCESSING') file.state = file.broken ? 'FAILED' : 'ACTIVE';
    const { broken: _b, ...shown } = file;
    if (file.state === 'FAILED') shown.error = { code: 400, message: 'The document has no pages.' };
    return send(200, shown);
  }

  // Static Webhooks API: /v1beta/webhooks
  if (url === '/webhooks' || url.startsWith('/webhooks/')) {
    const rotateMatch = /^\/webhooks\/([^/:]+):rotateSigningSecret$/.exec(url);
    if (req.method === 'POST' && rotateMatch) {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const id = rotateMatch[1];
        const parsed = raw ? JSON.parse(raw) : {};
        webhookRequests.push({ method: 'POST', url, id, action: 'rotate', body: parsed });
        const existing = mockWebhooks.get(id);
        if (!existing) return send(404, { error: { code: 404, message: `Webhook ${id} not found.` } });
        if (
          parsed.revocation_behavior &&
          !['revoke_previous_secrets_after_h24', 'revoke_previous_secrets_immediately'].includes(parsed.revocation_behavior)
        ) {
          return send(400, { error: { code: 400, message: `Invalid revocation_behavior: ${parsed.revocation_behavior}` } });
        }
        const secret = `whsec_${crypto.randomBytes(24).toString('base64')}`;
        existing.signing_secrets = [{ truncated_secret: `...${secret.slice(-6)}` }];
        return send(200, { secret });
      });
      return;
    }

    if (req.method === 'POST' && url === '/webhooks') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const parsed = raw ? JSON.parse(raw) : {};
        webhookRequests.push({ method: 'POST', url, body: parsed });
        if (parsed.uri && /badwh/i.test(parsed.uri)) {
          return send(400, { error: { code: 400, message: `Webhook URI rejected: ${parsed.uri}` } });
        }
        if (!parsed.uri || !Array.isArray(parsed.subscribed_events) || !parsed.subscribed_events.length) {
          return send(400, { error: { code: 400, message: 'uri and subscribed_events are required.' } });
        }
        const id = `wh_${++webhookSeq}`;
        const secret = `whsec_${crypto.randomBytes(24).toString('base64')}`;
        const rec = {
          id,
          ...(parsed.name ? { name: parsed.name } : {}),
          uri: parsed.uri,
          state: 'enabled',
          subscribed_events: parsed.subscribed_events,
          create_time: new Date().toISOString(),
          signing_secrets: [{ truncated_secret: `...${secret.slice(-6)}` }],
        };
        mockWebhooks.set(id, rec);
        return send(200, { ...rec, new_signing_secret: secret });
      });
      return;
    }

    if (req.method === 'GET' && url === '/webhooks') {
      const pageSize = query.get('page_size') ? Number(query.get('page_size')) : null;
      webhookRequests.push({ method: 'GET', url, pageSize, pageToken: query.get('page_token') || null });
      let list = [...mockWebhooks.values()];
      if (pageSize && Number.isFinite(pageSize)) list = list.slice(0, pageSize);
      return send(200, { webhooks: list });
    }

    const whIdMatch = /^\/webhooks\/([^/]+)$/.exec(url);
    if (whIdMatch) {
      const id = whIdMatch[1];
      if (req.method === 'GET') {
        webhookRequests.push({ method: 'GET', url, id });
        const existing = mockWebhooks.get(id);
        if (!existing) return send(404, { error: { code: 404, message: `Webhook ${id} not found.` } });
        return send(200, existing);
      }
      if (req.method === 'PATCH') {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const parsed = raw ? JSON.parse(raw) : {};
          const updateMask = query.get('update_mask') || null;
          webhookRequests.push({ method: 'PATCH', url, id, updateMask, body: parsed });
          const existing = mockWebhooks.get(id);
          if (!existing) return send(404, { error: { code: 404, message: `Webhook ${id} not found.` } });
          if (parsed.uri && /badwh/i.test(parsed.uri)) {
            return send(400, { error: { code: 400, message: `Webhook URI rejected: ${parsed.uri}` } });
          }
          if (parsed.name !== undefined) existing.name = parsed.name;
          if (parsed.uri !== undefined) existing.uri = parsed.uri;
          if (parsed.state !== undefined) existing.state = parsed.state;
          if (parsed.subscribed_events !== undefined) existing.subscribed_events = parsed.subscribed_events;
          return send(200, existing);
        });
        return;
      }
      if (req.method === 'DELETE') {
        webhookRequests.push({ method: 'DELETE', url, id });
        if (!mockWebhooks.delete(id)) {
          return send(404, { error: { code: 404, message: `Webhook ${id} not found.` } });
        }
        return send(200, {});
      }
    }
    return send(404, { error: { code: 404, message: `Unknown webhook route: ${req.method} ${url}` } });
  }

  const idPart = url.replace('/interactions', '').replace(/^\//, '');

  // create
  if (req.method === 'POST' && !idPart) {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      bodies.push(raw);
      const body = JSON.parse(raw);
      assert.strictEqual(body.background, true, 'background must be true');
      // A continuation hop sends continuation_token + previous_interaction_id
      // with no input; otherwise input is a string or [text, ...attachments].
      const input = body.input;
      let prompt;
      let prevInteraction;
      if (body.continuation_token !== undefined) {
        assert(body.previous_interaction_id, 'continuation_token requires previous_interaction_id');
        assert.strictEqual(input, undefined, 'continuation hop omits input');
        prevInteraction = interactions.get(body.previous_interaction_id);
        if (prevInteraction) {
          assert.strictEqual(
            prevInteraction.continuationToken,
            body.continuation_token,
            'continuation_token matches server token'
          );
        }
        prompt = (prevInteraction && prevInteraction.prompt) || '';
      } else {
        if (typeof input !== 'string') {
          assert(Array.isArray(input) && input.length > 1, 'input is a string or a text block plus attachments');
          assert.strictEqual(input[0].type, 'text', 'the prompt comes first');
          assert.strictEqual(typeof input[0].text, 'string');
          for (const item of input.slice(1)) {
            assert(['document', 'image', 'audio', 'video'].includes(item.type), `attachment type: ${item.type}`);
            const isYt = item.type === 'video' && item.uri && /^https:\/\/(?:www\.|m\.)?youtube\.com\/|^https:\/\/youtu\.be\//i.test(item.uri);
            if (isYt) {
              assert.strictEqual(item.mime_type, undefined, 'YouTube URL block must omit mime_type');
            } else {
              assert.strictEqual(typeof item.mime_type, 'string', 'every non-YouTube attachment names its mime_type');
            }
            assert(!!item.data !== !!item.uri, 'exactly one of data or uri');
            if (item.processing !== undefined) {
              assert(['document', 'video', 'audio'].includes(item.type), `processing does not apply to ${item.type}`);
              assert.strictEqual(item.processing.type, 'static', 'processing.type must be static');
              if (item.type === 'audio') {
                assert.strictEqual(item.processing.fps, undefined, 'audio processing must not include fps');
                assert.strictEqual(item.processing.content_layers, undefined, 'audio processing must not include content_layers');
              }
            }
            if (item.uri && item.uri.includes('/v1beta/files/')) {
              const f = uploads.get(item.uri.split('/v1beta/')[1]);
              assert(f && f.state === 'ACTIVE', 'an uploaded file is referenced only once ACTIVE');
            }
          }
        }
        prompt = typeof input === 'string' ? input : input[0].text;
      }
      // An explicit tools list: known types only, MCP servers with a url and a
      // name, allowed_tools as objects, File Search stores fully qualified.
      if (body.tools !== undefined) {
        assert(body.agent, 'tools apply to an agent run here');
        assert(Array.isArray(body.tools) && body.tools.length, 'a tools list is never empty');
        for (const t of body.tools) {
          assert(WEB_TOOLS.concat('mcp_server', 'file_search').includes(t.type), `tool type: ${t.type}`);
          if (t.type === 'mcp_server') {
            assert(t.url && t.name, 'an MCP server has a url and a name');
            if (t.allowed_tools) assert(t.allowed_tools.every((a) => Array.isArray(a.tools)), 'allowed_tools: [{tools}]');
          }
          if (t.type === 'file_search') {
            assert(t.file_search_store_names.every((n) => n.startsWith('fileSearchStores/')), 'qualified store names');
          }
        }
        // BADMCP: a 400 that quotes the request back, headers and all.
        if (body.tools.some((t) => t.type === 'mcp_server' && /badmcp/.test(t.url))) {
          return send(400, { error: { code: 400, message: `MCP server unreachable: ${JSON.stringify(body.tools)}` } });
        }
      }
      // `agent` replaces `model` on create; the two are mutually exclusive and
      // exactly one must be present. The CLI enforces this before submitting,
      // so the mock asserting it catches any regression that slips one through.
      assert(!(body.agent && body.model), 'agent and model are mutually exclusive');
      assert(body.agent || body.model, 'one of agent or model is required');
      if (body.agent && !KNOWN_AGENTS.has(body.agent)) {
        agentRejects += 1;
        return send(400, { error: { code: 400, message: `Unknown agent id: ${body.agent}.` } });
      }
      // Antigravity agent_config + environment validation
      const cfg = body.agent_config;
      if (body.agent === 'antigravity-preview-09-2026') {
        if (body.tools) {
          for (const t of body.tools) {
            if (t.type === 'mcp_server') {
              assert(/^[a-z0-9_-]+$/.test(t.name), `Antigravity MCP server name must match ^[a-z0-9_-]+$: ${t.name}`);
            }
          }
        }
        if (cfg !== undefined) {
          assert.strictEqual(cfg.type, 'antigravity', 'Antigravity uses agent_config.type="antigravity"');
          assert(!('collaborative_planning' in cfg), 'Antigravity must not send collaborative_planning');
          assert(!('visualization' in cfg), 'Antigravity must not send visualization');
          if (cfg.model !== undefined) {
            const okModels = [
              'gemini-4-hydrogen',
              'gemini-helium',
              'gemini-4-carbon',
              'gemini-4-neon',
              'gemini-3.8-flash',
              'gemini-3.6-flash',
              'gemini-3.5-flash-lite',
            ];
            assert(okModels.includes(cfg.model), `valid antigravity model: ${cfg.model}`);
          }
        }
      } else if (cfg !== undefined) {
        // Collaborative planning is an agent_config field, not a top-level one,
        // and the docs send the whole block with it. An ordinary run sends no
        // agent_config at all, which is why its absence is not an error.
        assert(body.agent, 'agent_config only applies to an agent run');
        assert.strictEqual(cfg.type, 'deep-research', 'agent_config.type per the docs');
        assert('collaborative_planning' in cfg || 'visualization' in cfg, 'agent_config is sent only to say something');
        if ('collaborative_planning' in cfg) {
          assert.strictEqual(cfg.thinking_summaries, 'auto', 'agent_config.thinking_summaries per the docs');
          assert.strictEqual(typeof cfg.collaborative_planning, 'boolean', 'collaborative_planning is a boolean');
        }
        if ('visualization' in cfg) assert(['auto', 'off'].includes(cfg.visualization), 'visualization per the docs');
      }
      if (body.generation_config !== undefined) {
        assert(body.model, 'generation_config applies to model runs');
        if (body.generation_config.thinking_level !== undefined) {
          assert(
            ['low', 'medium', 'high', 'xhigh', 'minimal'].includes(body.generation_config.thinking_level),
            `valid thinking_level: ${body.generation_config.thinking_level}`
          );
        }
        if (body.generation_config.max_output_tokens !== undefined) {
          assert(
            Number.isInteger(body.generation_config.max_output_tokens) &&
              body.generation_config.max_output_tokens >= 1 &&
              body.generation_config.max_output_tokens <= 1048576,
            `valid max_output_tokens: ${body.generation_config.max_output_tokens}`
          );
        }
      }
      if (body.service_tier !== undefined) {
        assert(body.model, 'service_tier applies to model runs, not agent runs');
        assert(['standard', 'flex', 'priority'].includes(body.service_tier), `valid service_tier: ${body.service_tier}`);
      }
      if (/FLEX503/.test(prompt)) {
        const seen = flex503Counts.get(prompt) || 0;
        flex503Counts.set(prompt, seen + 1);
        if (seen < 2) {
          return send(
            503,
            { error: { code: 503, message: 'Flex inference capacity temporarily shed.' } },
            { 'Retry-After': '0' }
          );
        }
      }
      // A continuation names the interaction it follows. One the server can no
      // longer resolve -- dropped after the retention window -- is a 404, which
      // is exactly what an approve/followup of an expired turn must not walk into.
      if (body.webhook_config !== undefined) {
        assert(
          body.webhook_config && Array.isArray(body.webhook_config.uris) && body.webhook_config.uris.length > 0,
          'webhook_config must contain non-empty uris array'
        );
        if (body.webhook_config.uris.some((u) => /badwh/i.test(u))) {
          return send(400, {
            error: { code: 400, message: `Webhook unreachable: ${JSON.stringify(body.webhook_config)}` },
          });
        }
      }
      if (body.previous_interaction_id !== undefined) {
        if (!interactions.has(body.previous_interaction_id)) {
          prevRejects += 1;
          return send(404, {
            error: { code: 404, message: `Interaction ${body.previous_interaction_id} not found.` },
          });
        }
      }
      const id = `int_${++seq}`;
      const isAg = body.agent === 'antigravity-preview-09-2026';
      let environmentId = null;
      if (body.environment) {
        if (typeof body.environment === 'object') {
          assert.strictEqual(body.environment.type, 'remote', 'environment object requires type="remote"');
          assert(Array.isArray(body.environment.sources) && body.environment.sources.length > 0, 'environment object requires sources');
          for (const s of body.environment.sources) {
            assert(s.target && s.target !== '/', `environment source target cannot be root /: ${s.target}`);
            if (s.type === 'repository' && /BADREPO/.test(s.source || '')) {
              return send(400, { error: { code: 400, message: `Repository fetch failed: ${s.source}` } });
            }
          }
          environmentId = `env_${++envSeq}`;
          const seededFiles = {};
          for (const s of body.environment.sources) {
            if (s.type === 'repository') {
              const prefix = String(s.target).replace(/^\/+|\/+$/g, '');
              seededFiles[`${prefix}/README.md`] = `# Seeded from ${s.source}\n`;
            }
          }
          envFiles.set(environmentId, { files: seededFiles });
        } else {
          environmentId = body.environment === 'remote' ? `env_${++envSeq}` : body.environment;
          if (!envFiles.has(environmentId)) {
            envFiles.set(environmentId, {
              files: {
                'report.md': `# Sandbox Report for ${id}\nAll checks passed.\n`,
                'out/summary.txt': `summary from ${environmentId}`,
                'out/nested/data.json': JSON.stringify({ ok: true, id }),
              },
            });
          }
        }
      }
      const contHopIndex = prevInteraction && body.continuation_token ? (prevInteraction.contHopIndex || 0) + 1 : 0;
      const initStatus = /QUEUED/.test(prompt) ? 'queued' : 'in_progress';
      const reqCont = /REQCONT2/.test(prompt) ? contHopIndex < 2 : /REQCONT/.test(prompt) && contHopIndex === 0;
      const reqContEmpty = /REQCONT_SILENT/.test(prompt) && contHopIndex === 0;
      const incompleteCont = /INCOMPLETE_CONT/.test(prompt) && contHopIndex === 0;
      const sseMode = /SSE_/.test(prompt) || (isAg && /STREAM_AG/.test(prompt));
      const itObj = {
        status: initStatus,
        prompt,
        queuedLeft: /QUEUED/.test(prompt) ? 1 : 0,
        // SLOW stays in_progress for a couple of polls; PUSH_ONLY waits until a test
        // flips it completed for push webhook delivery; FAIL/FLAKY/EMPTY resolve immediately.
        pollsLeft: /PUSH_ONLY/.test(prompt)
          ? 999
          : /SLOW/.test(prompt)
            ? 2
            : /FAIL|FLAKY|EMPTY|WATCHWEDGE|HARDFAIL/.test(prompt)
              ? 0
              : 1,
        // FAIL and EMPTY both complete with no text; only FAIL is an error.
        text: /FAIL|EMPTY/.test(prompt)
          ? ''
          : /^Verify each claim below independently/.test(prompt)
            ? JSON.stringify({
                verdicts: [...prompt.matchAll(/^- (c\d+):/gm)].map((m) => ({
                  id: m[1],
                  verdict:
                    body.model === 'gemini-3.8-flash'
                      ? 'fail'
                      : body.model === 'gemini-3.5-flash-lite'
                        ? 'inconclusive'
                        : 'pass',
                  rationale:
                    body.model === 'gemini-3.8-flash'
                      ? 'mock conflict on claim'
                      : body.model === 'gemini-3.5-flash-lite'
                        ? 'mock uncertain evidence'
                        : 'mock verified accurate',
                })),
              })
            : ANSWER,
        fails: /FAIL/.test(prompt),
        // FLAKY answers the first two polls with a 503 before behaving.
        flakyLeft: /FLAKY/.test(prompt) ? 2 : 0,
        // WATCHWEDGE 500s a few times then recovers; HARDFAIL 500s forever. Both
        // drive the watch/daemon consecutive-failure safety bound.
        hardFailLeft: /HARDFAIL/.test(prompt) ? Infinity : /WATCHWEDGE/.test(prompt) ? 4 : 0,
        model: body.model,
        agent: body.agent,
        agentConfig: body.agent_config,
        environmentId,
        sseMode,
        sseDrop: /SSE_DROP/.test(prompt),
        sseDoneWhileDown: /SSE_DONE_WHILE_DOWN/.test(prompt),
        sseErr: /SSE_ERR/.test(prompt),
        sseResumed: false,
        generationConfig: body.generation_config,
        planning: !!(cfg && cfg.collaborative_planning),
        previousInteractionId: body.previous_interaction_id,
        // BUDGETPAUSE mimics a max_total_tokens cap being hit: the agent run
        // "safely pauses" and the interaction comes back status: incomplete.
        budgetPause: /BUDGETPAUSE/.test(prompt),
        multiHop: /MULTIHOP/.test(prompt),
        omitAgentOnGet: /OMITAGENT/.test(prompt),
        reqCont,
        reqContEmpty,
        incompleteCont,
        contHopIndex,
        continuationToken: reqCont || reqContEmpty || incompleteCont ? `ct_${id}` : undefined,
        system: body.system_instruction,
        // Echoed on every poll, as the real resource does, headers included.
        tools: body.tools,
        input: body.input,
        // CHART: the report comes back with a chart, and a draft with another.
        chart: /CHART/.test(prompt),
        jpeg: /JPEGCHART/.test(prompt),
        serviceTier: body.service_tier || null,
        downgradeToStandard: /DOWNGRADE_STANDARD/.test(prompt),
        bigUsage1M: /USAGE_1M/.test(prompt),
      };
      interactions.set(id, itObj);
      if (body.stream === true && sseMode) {
        sseCreateHits += 1;
        sseRequests.push({ method: 'POST', id, stream: true });
        if (itObj.sseErr) {
          return sseSend([
            {
              event_type: 'interaction.created',
              event_id: 'evt_1',
              interaction: { id, status: 'in_progress', ...(body.agent ? { agent: body.agent } : {}), ...(environmentId ? { environment_id: environmentId } : {}) },
            },
            {
              event_type: 'step.delta',
              event_id: 'evt_2',
              index: 0,
              delta: { type: 'thought_summary', content: { type: 'text', text: 'Inspecting workspace...\n' } },
            },
            {
              event_type: 'interaction.error',
              event_id: 'evt_3',
              error: { code: 400, message: `Sandbox failed with tools ${JSON.stringify(body.tools || [])}` },
            },
          ]);
        }
        if (itObj.sseDrop || itObj.sseDoneWhileDown) {
          if (itObj.sseDoneWhileDown) {
            itObj.status = 'completed';
            itObj.pollsLeft = 0;
          }
          return sseSend([
            {
              event_type: 'interaction.created',
              event_id: 'evt_1',
              interaction: { id, status: 'in_progress', ...(body.agent ? { agent: body.agent } : {}), ...(environmentId ? { environment_id: environmentId } : {}) },
            },
            {
              event_type: 'step.start',
              event_id: 'evt_2',
              index: 0,
              step: { type: 'thought' },
            },
            {
              event_type: 'step.delta',
              event_id: 'evt_3',
              index: 0,
              delta: { type: 'thought_summary', content: { type: 'text', text: 'Initial thought before timeout...\n' } },
            },
          ]);
        }
        itObj.status = 'completed';
        itObj.pollsLeft = 0;
        const answerText = isAg ? AGENT_ANSWER : ANSWER;
        const withTools = /SSE_TOOLS/.test(prompt);
        const withImage = /SSE_IMAGE/.test(prompt);
        const events = [
          {
            event_type: 'interaction.created',
            event_id: 'evt_1',
            interaction: { id, status: 'in_progress', ...(body.agent ? { agent: body.agent } : {}), ...(environmentId ? { environment_id: environmentId } : {}) },
          },
          {
            event_type: 'step.start',
            event_id: 'evt_2',
            index: 0,
            step: { type: 'thought' },
          },
          {
            event_type: 'step.delta',
            event_id: 'evt_3',
            index: 0,
            delta: { type: 'thought_summary', content: { type: 'text', text: 'Synthesizing answer...\n' } },
          },
        ];
        if (withTools) {
          events.push(
            { event_type: 'step.start', event_id: 'evt_t1', index: 1, step: { type: 'code_execution_call' } },
            { event_type: 'step.start', event_id: 'evt_t2', index: 2, step: { type: 'mcp_server_tool_call', server_name: 'mcp-example-com', name: 'search' } }
          );
        }
        const outIdx = withTools ? 3 : 1;
        events.push(
          { event_type: 'step.start', event_id: 'evt_4', index: outIdx, step: { type: 'model_output' } },
          { event_type: 'step.delta', event_id: 'evt_5', index: outIdx, delta: { type: 'text', text: answerText } }
        );
        if (withImage) {
          events.push({ event_type: 'step.delta', event_id: 'evt_img', index: outIdx, delta: { type: 'image', data: PNG_B64, mime_type: 'image/png' } });
        }
        events.push(
          {
            event_type: 'interaction.completed',
            event_id: 'evt_6',
            interaction: {
              id,
              status: 'completed',
              ...(body.agent ? { agent: body.agent } : {}),
              ...(environmentId ? { environment_id: environmentId } : {}),
              ...(withImage ? { steps: [{ type: 'model_output', content: [{ type: 'text', text: answerText }] }] } : {}),
              usage: { total_tokens: 77 },
            },
          },
          '[DONE]'
        );
        return sseSend(events);
      }
      const tierHeaders = itObj.downgradeToStandard
        ? { 'x-gemini-service-tier': 'standard' }
        : itObj.serviceTier
          ? { 'x-gemini-service-tier': itObj.serviceTier }
          : undefined;
      send(200, { id, status: initStatus, ...(environmentId ? { environment_id: environmentId } : {}) }, tierHeaders);
    });
    return;
  }

  // cancel
  if (req.method === 'POST' && idPart.endsWith(':cancel')) {
    const id = idPart.replace(':cancel', '');
    const it = interactions.get(id);
    if (!it) return send(404, { error: { code: 404, message: 'not found' } });
    it.status = 'cancelled';
    return send(200, { id, status: 'cancelled' });
  }

  // delete
  if (req.method === 'DELETE') {
    if (!interactions.delete(idPart)) return send(404, { error: { code: 404, message: 'not found' } });
    return send(200, {});
  }

  // poll or resumable SSE stream
  if (req.method === 'GET') {
    const isStreamGet = query.get('stream') === 'true';
    const lastEv = query.get('last_event_id') || null;
    if (!isStreamGet) getHits += 1;
    const it = interactions.get(idPart);
    if (!it) return send(404, { error: { code: 404, message: 'Interaction not found.' } });
    // WATCHWEDGE/HARDFAIL: a 500 that, with retries off, surfaces straight to
    // the watch loop and drives its consecutive-failure bound. Infinity never
    // recovers; a finite count recovers once it hits zero.
    if (it.hardFailLeft > 0) {
      it.hardFailLeft -= 1;
      return send(500, { error: { code: 500, message: 'Internal error. Please try again.' } });
    }
    if (isStreamGet && it.sseMode) {
      sseResumeHits += 1;
      sseRequests.push({ method: 'GET', id: idPart, stream: true, lastEventId: lastEv });
      it.sseResumed = true;
      it.status = 'completed';
      it.pollsLeft = 0;
      const finalTxt = it.agent ? AGENT_ANSWER : 'Streamed result after resume';
      return sseSend([
        {
          event_type: 'step.delta',
          event_id: 'evt_4',
          index: 0,
          delta: { type: 'thought', text: `Resumed after ${lastEv || 'none'}\n` },
        },
        {
          event_type: 'step.start',
          event_id: 'evt_5',
          index: 1,
          step: { type: 'model_output' },
        },
        {
          event_type: 'step.delta',
          event_id: 'evt_6',
          index: 1,
          delta: { type: 'text', text: finalTxt },
        },
        {
          event_type: 'interaction.completed',
          event_id: 'evt_7',
          interaction: {
            id: idPart,
            status: 'completed',
            ...(it.agent ? { agent: it.agent } : {}),
            ...(it.environmentId ? { environment_id: it.environmentId } : {}),
            usage: { total_tokens: 99 },
          },
        },
        '[DONE]',
      ]);
    }
    // Retry-After: 0 keeps the suite fast while still exercising the header.
    if (it.flakyLeft > 0) {
      it.flakyLeft -= 1;
      flaky503s += 1;
      return send(
        503,
        { error: { code: 503, message: 'The model is overloaded. Please try again later.' } },
        { 'Retry-After': '0' }
      );
    }
    if (it.queuedLeft > 0) {
      it.queuedLeft -= 1;
      it.status = 'in_progress';
      return send(200, { id: idPart, status: 'queued' });
    }
    if (it.status === 'in_progress' && it.pollsLeft > 0) {
      it.pollsLeft -= 1;
      return send(200, { id: idPart, status: 'in_progress' });
    }
    if (it.status === 'cancelled') return send(200, { id: idPart, status: 'cancelled' });
    if (it.fails && Array.isArray(it.input)) {
      // A failed run over an attachment echoes the input and quotes the URL it couldn't read.
      const uri = (it.input.find((i) => i.uri) || {}).uri;
      return send(200, {
        id: idPart,
        status: 'failed',
        steps: [
          { type: 'user_input', content: it.input },
          { type: 'model_output', content: [{ type: 'text', text: `Could not read ${uri}` }] },
        ],
      });
    }
    if (it.fails) return send(200, { id: idPart, status: 'failed', usage: { total_tokens: 3 } });
    if (it.agent && !it.reqCont) {
      // A max_total_tokens budget pause: the run stops part-way and the
      // interaction returns status incomplete -- terminal, with no report.
      if (it.budgetPause) {
        return send(200, {
          id: idPart,
          agent: it.agent,
          status: 'incomplete',
          usage: { total_tokens: 500 },
          steps: [
            { type: 'user_input', content: [{ type: 'text', text: it.prompt }] },
            { type: 'thought', signature: 'redacted' },
          ],
        });
      }
      // A collaborative-planning turn returns the PLAN instead of a report --
      // same step shape, no citations, nothing researched yet. A refine echoes
      // its instruction so the chain can be proven to have reached the server.
      if (it.planning) {
        const revised = it.previousInteractionId ? `\n(revised: ${it.prompt})` : '';
        return send(200, {
          id: idPart,
          agent: it.agent,
          status: 'completed',
          previous_interaction_id: it.previousInteractionId,
          tools: it.tools,
          usage: { total_tokens: 120 },
          steps: [
            { type: 'user_input', content: [{ type: 'text', text: it.prompt }] },
            { type: 'thought', signature: 'redacted' },
            { type: 'model_output', content: [{ type: 'text', text: PLAN_TEXT + revised }] },
          ],
        });
      }
      // An agent run is multi-step: plan and interim drafts first, the actual
      // report in the FINAL step (docs: interaction.steps[-1].content[0].text),
      // with citations attached. Only that final step's text is the answer.
      const draft = [{ type: 'text', text: 'Interim: research plan drafted, 12 sources fetched.' }];
      const report = [{ type: 'text', text: AGENT_ANSWER }];
      let citations = AGENT_CITATIONS;
      // CITEURI: the report quotes and cites the URL it was given.
      const cited = /CITEURI/.test(it.prompt) && Array.isArray(it.input) && (it.input.find((i) => i.uri) || {}).uri;
      if (cited) {
        report[0].text += `
From ${cited}.`;
        citations = [...AGENT_CITATIONS, { title: 'The attachment', url: cited }];
      }
      if (it.chart) {
        draft.push({ type: 'image', data: GIF_B64, mime_type: 'image/gif' });
        report.push({ type: 'image', data: PNG_B64, mime_type: it.jpeg ? 'image/jpeg' : 'image/png' });
      }
      return send(200, {
        id: idPart,
        ...(it.omitAgentOnGet ? {} : { agent: it.agent }),
        ...(it.environmentId ? { environment_id: it.environmentId } : {}),
        status: 'completed',
        previous_interaction_id: it.previousInteractionId,
        tools: it.tools,
        usage: { total_tokens: 1234 },
        steps: [
          { type: 'user_input', content: [{ type: 'text', text: it.prompt }] },
          { type: 'thought', signature: 'redacted' },
          { type: 'model_output', content: draft },
          { type: 'model_output', content: report, citations },
        ],
      });
    }
    if (it.reqCont || it.reqContEmpty) {
      const partText = it.reqContEmpty ? '' : `hop${(it.contHopIndex || 0) + 1}-`;
      return send(200, {
        id: idPart,
        ...(it.agent ? { agent: it.agent } : {}),
        status: 'requires_continuation',
        continuation_token: it.continuationToken,
        ...(it.previousInteractionId ? { previous_interaction_id: it.previousInteractionId } : {}),
        ...(it.generationConfig ? { generation_config: it.generationConfig } : {}),
        usage: { total_tokens: 65536 },
        steps: [
          ...(it.contHopIndex ? [] : [{ type: 'user_input', content: [{ type: 'text', text: it.prompt }] }]),
          { type: 'thought', signature: 'redacted' },
          ...(partText ? [{ type: 'model_output', content: [{ type: 'text', text: partText }] }] : []),
        ],
      });
    }
    if (it.incompleteCont) {
      return send(200, {
        id: idPart,
        status: 'incomplete',
        continuation_token: it.continuationToken,
        ...(it.generationConfig ? { generation_config: it.generationConfig } : {}),
        usage: { total_tokens: 32768 },
        steps: [
          { type: 'user_input', content: [{ type: 'text', text: it.prompt }] },
          { type: 'model_output', content: [{ type: 'text', text: 'inc1-' }] },
        ],
      });
    }
    if (it.contHopIndex > 0) {
      const finalHop = it.text === '' ? '' : `hop${it.contHopIndex + 1}`;
      return send(200, {
        id: idPart,
        status: 'completed',
        previous_interaction_id: it.previousInteractionId,
        ...(it.generationConfig ? { generation_config: it.generationConfig } : {}),
        usage: { total_tokens: 42 },
        steps: [
          { type: 'thought', signature: 'redacted' },
          { type: 'model_output', content: [{ type: 'text', text: finalHop }] },
        ],
      });
    }
    if (it.multiHop) {
      return send(200, {
        id: idPart,
        status: 'completed',
        ...(it.previousInteractionId ? { previous_interaction_id: it.previousInteractionId } : {}),
        ...(it.generationConfig ? { generation_config: it.generationConfig } : {}),
        usage: { total_tokens: 200000 },
        steps: [
          { type: 'user_input', content: [{ type: 'text', text: it.prompt }] },
          { type: 'thought', signature: 'sig1' },
          { type: 'model_output', content: [{ type: 'text', text: 'hop1-' }] },
          { type: 'thought', signature: 'sig2' },
          { type: 'model_output', content: [{ type: 'text', text: 'hop2-' }] },
          { type: 'model_output', content: [{ type: 'text', text: 'hop3' }] },
        ],
      });
    }
    // No output_text on REST: text must be recovered from steps. The real API
    // interleaves the echoed prompt and the model's reasoning with the answer,
    // so the mock does too -- only the model_output text may come back.
    const getTierHeaders = it.downgradeToStandard
      ? { 'x-gemini-service-tier': 'standard' }
      : it.serviceTier
        ? { 'x-gemini-service-tier': it.serviceTier }
        : undefined;
    return send(
      200,
      {
        id: idPart,
        status: 'completed',
        ...(it.previousInteractionId ? { previous_interaction_id: it.previousInteractionId } : {}),
        ...(it.generationConfig ? { generation_config: it.generationConfig } : {}),
        usage: it.bigUsage1M
          ? { input_tokens: 1000000, output_tokens: 1000000, total_tokens: 2000000 }
          : { total_tokens: 42 },
        steps: [
          { type: 'user_input', content: [{ type: 'text', text: it.prompt || 'echoed prompt' }] },
          { type: 'thought', signature: 'redacted' },
          { type: 'model_output', content: { parts: [{ text: it.text }] } },
        ],
      },
      getTierHeaders
    );
  }
  send(405, { error: { code: 405, message: 'method not allowed' } });
});

// --- harness --------------------------------------------------------------

function testEnv(extra) {
  return Object.assign(
    {},
    process.env,
    {
      GEMCATCH_HOME: HOME,
      GEMCATCH_FORCE_REST: '1',
      GEMCATCH_BASE_URL: `http://127.0.0.1:${server.address().port}/interactions`,
      GEMINI_API_KEY: 'TEST_KEY',
      GEMCATCH_POLL_MS: '30',
      GEMCATCH_UPLOAD_POLL_MS: '10',
      // The real default (15/min) would pace this suite to a crawl. The
      // limiter has its own test below, which switches it back on.
      GEMCATCH_RPM: '0',
      NO_COLOR: '1',
    },
    extra || {}
  );
}

function cli(args, extra) {
  const o = extra || {};
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'index.js')].concat(args), {
      env: testEnv(o.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => {
      const r = { stdout, stderr, code };
      if (code === 0) return resolve(r);
      const e = new Error(`exit ${code}: ${stderr.trim()}`);
      Object.assign(e, r);
      reject(e);
    });
    child.stdin.end(o.stdin === undefined ? '' : o.stdin);
  });
}

// Like cli(), but never hangs the suite: if the process doesn't exit within
// `ms` it is killed and the result carries `timedOut: true` for the caller to
// assert on. Used to prove the watch/daemon safety bounds actually fire.
function cliTimeout(args, extra, ms) {
  const o = extra || {};
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'index.js')].concat(args), {
      env: testEnv(o.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, ms);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut });
    });
    child.stdin.end(o.stdin === undefined ? '' : o.stdin);
  });
}

const out = async (args, extra) => (await cli(args, extra)).stdout;

// Open-query-close helpers: on Windows a leaked better-sqlite3 handle keeps
// tasks.db locked and the suite's final rmSync dies with EBUSY.
function qget(home, sql, ...params) {
  const d = new Database(path.join(home, 'tasks.db'), { readonly: true });
  try {
    return d.prepare(sql).get(...params);
  } finally {
    d.close();
  }
}
function qall(home, sql, ...params) {
  const d = new Database(path.join(home, 'tasks.db'), { readonly: true });
  try {
    return d.prepare(sql).all(...params);
  } finally {
    d.close();
  }
}
// Row count that treats "no db yet" as zero -- a refused submission may exit
// before the store is even created, and both outcomes are "nothing written".
function taskCount(home) {
  if (!fs.existsSync(path.join(home, 'tasks.db'))) return 0;
  return qget(home, 'SELECT COUNT(*) AS n FROM tasks').n;
}
const idOf = (text) => (text.match(/^Task (\w+) submitted\./m) || [])[1];
const planIdOf = (text) => (text.match(/^Plan task (\w+) submitted/m) || [])[1];
const approveIdOf = (text) => (text.match(/^Task (\w+) submitted \(approves/m) || [])[1];
const ok = (name) => console.log(`  ok  ${name}`);

async function submit(prompt, args, extra) {
  const text = await out(['research', prompt].concat(args || []), extra);
  const id = idOf(text);
  assert(id, `expected a task id, got: ${text}`);
  return id;
}

// --- suite ----------------------------------------------------------------

(async () => {
  // ---- pure helpers ----
  const gemini = require('./gemini');
  const status = require('./status');

  assert.strictEqual(gemini.textOf({ output_text: 'hi' }), 'hi');
  assert.strictEqual(gemini.textOf({ steps: [{ content: { parts: [{ text: 'a' }, { text: 'b' }] } }] }), 'a\nb');
  assert.strictEqual(gemini.textOf({ steps: [] }), '');
  assert.strictEqual(gemini.textOf({}), '');
  // Only model_output is the answer: the echoed prompt and the reasoning are
  // skipped, or they get prepended to the result (real bug, seen live).
  assert.strictEqual(
    gemini.textOf({
      steps: [
        { type: 'user_input', content: [{ type: 'text', text: 'the prompt' }] },
        { type: 'thought', content: [{ type: 'text', text: 'let me think' }] },
        { type: 'model_output', content: { parts: [{ text: 'the answer' }] } },
      ],
    }),
    'the answer'
  );
  ok('textOf prefers output_text, falls back to steps');

  // Agent runs: the report is the FINAL answer-bearing step; the interim
  // drafts must not be concatenated in, and citations are metadata, never text.
  const agentShaped = {
    agent: 'deep-research-preview-04-2026',
    steps: [
      { type: 'user_input', content: [{ type: 'text', text: 'the prompt' }] },
      { type: 'thought', signature: 'redacted' },
      { type: 'model_output', content: [{ type: 'text', text: 'interim draft' }] },
      {
        type: 'model_output',
        content: [{ type: 'text', text: 'the final report' }],
        citations: [{ title: 'A Source', url: 'https://example.com/a' }],
      },
    ],
  };
  assert.strictEqual(gemini.textOf(agentShaped), 'the final report');
  assert.strictEqual(gemini.textFromSteps(agentShaped.steps, { multiHop: false }), 'the final report');
  assert.strictEqual(
    gemini.textOf({
      agent: 'deep-research-preview-04-2026',
      output_text: 'interim draftthe final report',
      steps: agentShaped.steps,
    }),
    'the final report',
    'SDK output_text must not leak interim drafts on agent runs'
  );
  assert.deepStrictEqual(gemini.citationsOf(agentShaped), [{ title: 'A Source', url: 'https://example.com/a' }]);
  assert.strictEqual(gemini.citationsOf({ steps: [] }), null, 'a model run has no citations');
  ok('textOf takes the final step of an agent run; citationsOf gathers sources, textOf excludes them');

  // Long Decode multi-hop extraction joins all model_output steps in order,
  // while opts.isAgent forces final-step-only even if interaction.agent is absent.
  const multiHopSteps = [
    { type: 'user_input', content: [{ type: 'text', text: 'Write proof' }] },
    { type: 'thought', signature: 'sig1' },
    { type: 'model_output', content: [{ type: 'text', text: 'hop1-' }] },
    { type: 'thought', signature: 'sig2' },
    { type: 'model_output', content: [{ type: 'text', text: 'hop2-' }] },
    { type: 'model_output', content: [{ type: 'text', text: 'hop3' }] },
  ];
  assert.strictEqual(gemini.textFromSteps(multiHopSteps), 'hop1-hop2-hop3');
  assert.strictEqual(gemini.textOf({ steps: multiHopSteps }), 'hop1-hop2-hop3');
  assert.strictEqual(
    gemini.textOf({
      output_text: 'hop3',
      steps: [
        { type: 'model_output', content: [{ type: 'text', text: 'hop1-' }] },
        { type: 'user_input', content: [{ type: 'text', text: 'internal boundary' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'hop2-' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'hop3' }] },
      ],
    }),
    'hop1-hop2-hop3',
    'multi-hop model_output steps override a truncated SDK output_text'
  );
  assert.strictEqual(
    gemini.textOf({
      output_text: 'preferred',
      steps: [{ type: 'model_output', content: [{ type: 'text', text: 'single step' }] }],
    }),
    'preferred',
    'single-step response still prefers SDK output_text'
  );
  assert.strictEqual(gemini.textOf({ steps: multiHopSteps }, { isAgent: true }), 'hop3');
  assert.strictEqual(gemini.validateMaxOutputTokens(262144), 262144);
  assert.strictEqual(gemini.validateMaxOutputTokens('1048576'), 1048576);
  for (const badMax of [0, -5, 1048577, 1.5, '1.5', 'abc', '']) {
    assert.throws(() => gemini.validateMaxOutputTokens(badMax), /invalid --max-output-tokens/);
  }
  assert.throws(
    () => gemini.validateMaxOutputTokens(262144, 'deep-research-preview-04-2026'),
    /--max-output-tokens applies to model runs/
  );
  ok('textFromSteps joins multi-hop model_output steps while isolating agents; validateMaxOutputTokens enforces 1..1048576');

  // ONE alias table: known aliases resolve to the full preview ids, anything
  // else passes through untouched so future agent ids need no gemcatch release.
  assert.strictEqual(gemini.resolveAgent('deep-research'), 'deep-research-preview-04-2026');
  assert.strictEqual(gemini.resolveAgent('deep-research-max'), 'deep-research-max-preview-04-2026');
  assert.strictEqual(gemini.resolveAgent('some-future-agent-01-2027'), 'some-future-agent-01-2027');
  assert(gemini.AGENT_PRICE_BANDS['deep-research-preview-04-2026'], 'the standard band exists');
  assert(gemini.AGENT_PRICE_BANDS['deep-research-max-preview-04-2026'], 'the max band exists');
  ok('resolveAgent maps aliases through one table and passes unknown ids through');

  // A 4xx is a bad request and will fail identically forever; retrying it just
  // wastes the user's rate limit. Everything transient gets another go.
  for (const s of [408, 429, 500, 502, 503, 504]) {
    assert.strictEqual(gemini.shouldRetry({ httpStatus: s }), true, `${s} should retry`);
  }
  for (const s of [400, 401, 403, 404]) {
    assert.strictEqual(gemini.shouldRetry({ httpStatus: s }), false, `${s} should not retry`);
  }
  assert.strictEqual(gemini.shouldRetry({ code: 'NETWORK' }), true, 'network blips retry');
  assert.strictEqual(gemini.shouldRetry({ code: 'NO_KEY' }), false, 'a missing key is not transient');
  ok('retry policy: transient failures yes, client errors no');

  for (const s of status.TERMINAL) assert.strictEqual(status.isDone(s), true, `${s} terminal`);
  for (const s of status.RESUMABLE) {
    assert.strictEqual(status.isDone(s), true, `${s} done polling`);
    assert.strictEqual(status.isResumable(s), true, `${s} resumable`);
    assert.strictEqual(status.isSuccess(s), false, `${s} not completed`);
  }
  for (const s of status.ACTIVE) assert.strictEqual(status.isDone(s), false, `${s} active`);
  assert(status.ACTIVE.includes('queued'), 'queued is an active status');
  assert.strictEqual(status.isDone('queued'), false);
  assert.strictEqual(status.isSuccess('completed'), true);
  assert.strictEqual(status.isSuccess('failed'), false);
  ok('status helpers match the SDK InteractionStatus union');

  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  // ---- v1 -> v2 migration ----
  const legacy = path.join(HOME, 'legacy');
  fs.mkdirSync(legacy, { recursive: true });
  const legacyDb = new Database(path.join(legacy, 'tasks.db'));
  legacyDb.exec(
    "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', result TEXT, created_at INTEGER)"
  );
  legacyDb.prepare('INSERT INTO tasks (id, prompt, status, created_at) VALUES (?,?,?,?)').run('old00001', 'legacy row', 'completed', 1);
  legacyDb.close();
  const migrated = (await out(['list'], { env: { GEMCATCH_HOME: legacy } }));
  assert(migrated.includes('old00001'), `legacy row should survive migration: ${migrated}`);
  const cols = new Database(path.join(legacy, 'tasks.db')).prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  for (const c of ['model', 'tag', 'usage', 'updated_at', 'error', 'system_instruction', 'agent', 'citations']) {
    assert(cols.includes(c), `migration should add ${c}`);
  }
  ok('a v1 tasks.db migrates in place without losing rows');

  // ---- v0.3.0 -> 0.4.0 migration ----
  // A store written by 0.3.0 (all pre-agent columns, no agent/citations) must
  // upgrade in place: every row preserved, agent reported as NULL for them.
  const v030 = path.join(HOME, 'v030');
  fs.mkdirSync(v030, { recursive: true });
  const v030Db = new Database(path.join(v030, 'tasks.db'));
  v030Db.exec(
    "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', " +
      'result TEXT, created_at INTEGER, model TEXT, system_instruction TEXT, tag TEXT, error TEXT, usage TEXT, updated_at INTEGER)'
  );
  const insV030 = v030Db.prepare(
    'INSERT INTO tasks (id, prompt, status, result, created_at, model) VALUES (?,?,?,?,?,?)'
  );
  insV030.run('pre04001', 'a 0.3.0 row', 'completed', 'old answer', 100, 'gemini-3.1-flash-lite');
  insV030.run('pre04002', 'another 0.3.0 row', 'in_progress', null, 200, 'gemini-3.1-flash-lite');
  v030Db.close();
  const v030Rows = JSON.parse(await out(['list', '--json'], { env: { GEMCATCH_HOME: v030 } }));
  assert.strictEqual(v030Rows.length, 2, 'every 0.3.0 row survives the 0.4.0 migration');
  for (const r of v030Rows) assert.strictEqual(r.agent, null, `a pre-agent row reports agent as NULL: ${JSON.stringify(r)}`);
  assert.strictEqual(v030Rows.find((r) => r.id === 'pre04001').result, 'old answer', 'results are untouched');
  ok('a v0.3.0 tasks.db migrates to 0.4.0 preserving every row, agent NULL for all of them');

  // ---- research ----
  const t0 = Date.now();
  const first = await out(['research', 'summarize this week in AI', '--tag', 'ai']);
  const elapsed = Date.now() - t0;
  const id = idOf(first);
  assert(id, `expected submit line, got: ${first}`);
  assert(first.includes(`Run: gemcatch get ${id} when ready.`), 'exact brief wording');
  assert(elapsed < 3000, `research must exit <3s, took ${elapsed}ms`);
  ok(`research submitted ${id} in ${elapsed}ms and exited`);

  // ---- research --json / --model / --system ----
  const j = JSON.parse(await out(['research', 'json please', '--json', '--model', 'gemini-3.1-flash', '--system', 'be terse']));
  assert(j.id && j.interaction_id && j.status === 'in_progress', `bad json: ${JSON.stringify(j)}`);
  const rec = interactions.get(j.interaction_id);
  assert.strictEqual(rec.model, 'gemini-3.1-flash', '--model must reach the API');
  assert.strictEqual(rec.system, 'be terse', '--system must reach the API');
  ok('research --json emits ids; --model/--system reach the API');

  // ---- default model ----
  const dflt = JSON.parse(await out(['research', 'default model', '--json']));
  assert.strictEqual(interactions.get(dflt.interaction_id).model, 'gemini-helium', 'default model');
  ok('default model is gemini-helium (GA since 2026-12-18)');

  // ---- stdin + --file ----
  const viaStdin = idOf(await out(['research', '-'], { stdin: 'prompt from stdin' }));
  assert(viaStdin, 'stdin prompt should submit');
  const pf = path.join(HOME, 'p.txt');
  fs.writeFileSync(pf, 'prompt from file');
  const viaFile = idOf(await out(['research', '--file', pf]));
  assert(viaFile, '--file prompt should submit');
  const listed = await out(['list']);
  assert(listed.includes('prompt from stdin') && listed.includes('prompt from file'), 'both prompts stored');
  ok('research reads a prompt from stdin ("-") and from --file');

  // ---- empty prompt ----
  await assert.rejects(() => cli(['research']), /provide a prompt/, 'bare research should explain itself');
  ok('research with no prompt fails with a useful message');

  // ---- status ----
  assert((await out(['status', id])).includes('in_progress'), 'status should report in_progress');
  ok('status reports in_progress while running');

  // ---- get: completes, then serves from cache ----
  assert.strictEqual((await out(['get', id])).trim(), ANSWER, 'second poll flips to completed');
  const before = getHits;
  assert.strictEqual((await out(['get', id])).trim(), ANSWER, 'cached read');
  assert.strictEqual(getHits, before, 'completed result must come from SQLite, not the API');
  ok('get returns the text, then serves it from SQLite without re-polling');

  // ---- usage captured ----
  const raw = new Database(path.join(HOME, 'tasks.db')).prepare('SELECT usage FROM tasks WHERE id = ?').get(id);
  assert.strictEqual(JSON.parse(raw.usage).total_tokens, 42, 'usage should be stored');
  ok('token usage is recorded');

  // ---- id prefix ----
  assert.strictEqual((await out(['get', id.slice(0, 4)])).trim(), ANSWER, 'prefix lookup');
  ok('any unique id prefix resolves');

  // ---- list filters ----
  const jl = JSON.parse(await out(['list', '--json', '--tag', 'ai']));
  assert.strictEqual(jl.length, 1, 'tag filter');
  assert.strictEqual(jl[0].id, id);
  assert.strictEqual((JSON.parse(await out(['list', '--json', '-n', '2']))).length, 2, 'limit');
  assert((await out(['list', '--status', 'completed'])).includes(id), 'status filter');
  ok('list filters by --tag, --status and -n');

  // ---- sync ----
  const slow = await submit('SLOW one');
  const syncJson = JSON.parse(await out(['sync', '--json']));
  assert(syncJson.refreshed.some((r) => r.id === slow), 'sync should refresh in-flight tasks');
  assert(!syncJson.refreshed.some((r) => r.id === id), 'sync must skip finished tasks');
  ok('sync refreshes only in-flight tasks');

  // ---- watch ----
  const w = await submit('SLOW watch me');
  assert.strictEqual((await out(['watch', w, '-i', '0.05'])).trim(), ANSWER, 'watch prints the result');
  ok('watch polls until complete then prints the result');

  // ---- research --watch ----
  // The README promises `gemcatch research -w "..." > out.txt` captures only the
  // answer, so stdout must carry the result and nothing else.
  const rw = await cli(['research', 'SLOW watch inline', '-w']);
  assert.strictEqual(rw.stdout.trim(), ANSWER, `stdout must be answer-only: ${JSON.stringify(rw.stdout)}`);
  assert(/submitted/.test(rw.stderr), 'the submit line belongs on stderr under --watch');
  ok('research --watch puts the result on stdout and progress on stderr');

  // ---- research --watch --json ----
  const rwj = JSON.parse((await cli(['research', 'SLOW watch json', '-w', '--json'])).stdout);
  assert.strictEqual(rwj.result, ANSWER, 'json watch should emit one final object');
  assert.strictEqual(rwj.status, 'completed');
  ok('research --watch --json emits a single final result object');

  // ---- batch: N prompts, one auto tag ----
  const bfile = path.join(HOME, 'batch1.txt');
  fs.writeFileSync(bfile, 'batch alpha\nbatch beta\nbatch gamma\n');
  const bjson = JSON.parse(await out(['batch', bfile, '--json']));
  assert(/^batch-[0-9a-f]{6}$/.test(bjson.tag), `auto tag should be batch-<6hex>: ${bjson.tag}`);
  assert.strictEqual(bjson.submitted.length, 3, 'three prompts, three tasks');
  assert.strictEqual(bjson.failed.length, 0, 'none should fail');
  const bList = JSON.parse(await out(['list', '--json', '--tag', bjson.tag]));
  assert.strictEqual(bList.length, 3, 'all three visible under the one batch tag');
  ok('batch submits N tasks under a single auto-generated tag, collectable via list --tag');

  // ---- batch --json shape ----
  const bshape = JSON.parse(await out(['batch', bfile, '--json', '-t', 'shape-tag', '--force']));
  assert.deepStrictEqual(Object.keys(bshape).sort(), ['failed', 'submitted', 'tag'], 'top-level keys');
  assert.deepStrictEqual(
    Object.keys(bshape.submitted[0]).sort(),
    ['id', 'interaction_id', 'prompt', 'status'],
    'each submitted item carries id, interaction_id, status, prompt'
  );
  assert.strictEqual(bshape.submitted[0].status, 'in_progress', 'a fresh submit is in_progress');
  ok('batch --json emits { tag, submitted, failed } with typed submitted items');

  // ---- batch skips blanks and # comments ----
  const cfile = path.join(HOME, 'batch-comments.txt');
  fs.writeFileSync(cfile, '# a comment\nkeep one\n\n   \n# another\nkeep two\n');
  const cj = JSON.parse(await out(['batch', cfile, '--json']));
  assert.deepStrictEqual(cj.submitted.map((s) => s.prompt), ['keep one', 'keep two'], 'only real, trimmed prompts survive');
  ok('batch skips blank lines and # comments');

  // ---- batch --separator keeps multi-line prompts whole ----
  const sfile = path.join(HOME, 'batch-sep.txt');
  fs.writeFileSync(sfile, 'first line A\nsecond line A\n---\nlone prompt B\n');
  const sj = JSON.parse(await out(['batch', sfile, '--json', '--separator', '---']));
  assert.strictEqual(sj.submitted.length, 2, '--separator splits on the delimiter line, not every newline');
  assert(
    sj.submitted[0].prompt.includes('first line A') && sj.submitted[0].prompt.includes('\nsecond line A'),
    `a multi-line prompt must survive intact: ${JSON.stringify(sj.submitted[0].prompt)}`
  );
  ok('batch --separator splits multi-line prompts on a delimiter line');

  // ---- batch -t uses the provided tag ----
  const ct = JSON.parse(await out(['batch', bfile, '--json', '-t', 'mytag', '--force']));
  assert.strictEqual(ct.tag, 'mytag', 'a provided tag is used verbatim, no batch- prefix');
  assert.strictEqual(JSON.parse(await out(['list', '--json', '--tag', 'mytag'])).length, 3, 'tasks land under the provided tag');
  ok('batch -t mytag tags every task with the provided tag');

  // ---- batch --dry-run submits nothing ----
  const dfile = path.join(HOME, 'batch-dry.txt');
  fs.writeFileSync(dfile, 'dry one\ndry two\n');
  const dryOut = await out(['batch', dfile, '--dry-run']);
  const dryTag = (dryOut.match(/Batch (\S+):/) || [])[1];
  assert(dryTag, `dry-run should print a tag: ${dryOut}`);
  assert(dryOut.includes('dry one') && dryOut.includes('dry two'), 'dry-run lists the prompts it would submit');
  assert.strictEqual(JSON.parse(await out(['list', '--json', '--tag', dryTag])).length, 0, 'dry-run must create no tasks');
  ok('batch --dry-run lists prompts but submits nothing');

  // ---- batch --watch drives the whole batch to terminal, then tallies ----
  const wfile = path.join(HOME, 'batch-watch.txt');
  fs.writeFileSync(wfile, 'SLOW batch one\nSLOW batch two\n');
  const bw = JSON.parse((await cli(['batch', wfile, '-w', '--json'])).stdout);
  assert.strictEqual(bw.total, 2, 'the summary counts the whole batch');
  assert.strictEqual(bw.completed, 2, `--watch should drive both to completed: ${JSON.stringify(bw)}`);
  assert.strictEqual(bw.failed, 0);
  ok('batch --watch polls the whole batch to completion, then tallies');

  // ---- retry on a transient 503 ----
  const flaky = await submit('FLAKY please');
  const before503 = flaky503s;
  assert.strictEqual((await out(['get', flaky])).trim(), ANSWER, 'a transient 503 must not reach the user');
  assert.strictEqual(flaky503s - before503, 2, 'both 503s should have been retried through');
  ok('a transient 503 is retried with backoff until it succeeds');

  // ---- rate limiter ----
  // 60/min is one request per second, so three in-flight polls in a single
  // `sync` cannot finish faster than ~2s. That gap is what proves the pacing
  // is real rather than the fan-out merely being slow.
  const rlHome = path.join(HOME, 'ratelimit');
  const rlEnv = { GEMCATCH_HOME: rlHome };
  for (const p of ['SLOW rl one', 'SLOW rl two', 'SLOW rl three']) await submit(p, [], { env: rlEnv });
  const rlStart = Date.now();
  await out(['sync'], { env: Object.assign({}, rlEnv, { GEMCATCH_RPM: '60' }) });
  const rlTook = Date.now() - rlStart;
  assert(rlTook >= 1800, `3 polls at 60/min should take ~2s, took ${rlTook}ms`);
  ok(`GEMCATCH_RPM paces a wide sync (3 polls at 60/min took ${rlTook}ms)`);

  // ---- daemon ----
  const dHome = path.join(HOME, 'daemon');
  const dEnv = { GEMCATCH_HOME: dHome };
  const d1 = await submit('SLOW daemon one', [], { env: dEnv });
  const d2 = await submit('SLOW daemon two', [], { env: dEnv });
  const dRun = await cli(['daemon', '-i', '0.05', '--exit-when-idle', '--json'], { env: dEnv });
  const events = dRun.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(events[0].event, 'start', 'daemon should announce itself');
  assert.strictEqual(events[events.length - 1].event, 'stop', 'daemon should exit cleanly when idle');
  const drove = new Set(
    events.filter((e) => e.event === 'update' && e.status === 'completed').map((e) => e.id)
  );
  assert(drove.has(d1) && drove.has(d2), `daemon should drive both to completed: ${dRun.stdout}`);
  ok('daemon polls in-flight tasks to completion and exits when idle');

  // ---- the daemon is what closes the 24h expiry gap ----
  // Nobody polled these by hand, yet both answers are already on disk: `get`
  // must not touch the network. That is the entire point of the daemon.
  const beforeCached = getHits;
  assert.strictEqual((await out(['get', d1], { env: dEnv })).trim(), ANSWER, 'daemon-cached result');
  assert.strictEqual((await out(['get', d2], { env: dEnv })).trim(), ANSWER, 'daemon-cached result');
  assert.strictEqual(getHits, beforeCached, 'the daemon should have cached both before the free tier drops them');
  ok('results the daemon collected survive locally without re-polling');

  // ---- an abrupt kill loses nothing ----
  // Every poll is written to SQLite the moment it lands (better-sqlite3 is
  // synchronous, the store runs in WAL), so a daemon that is killed rather
  // than asked to stop -- SIGKILL, a Windows console close, a power cut --
  // still leaves every result it had already collected on disk. This is what
  // makes the daemon safe to run unattended, so it is worth pinning.
  const kHome = path.join(HOME, 'daemon-kill');
  const kEnv = { GEMCATCH_HOME: kHome };
  const k1 = await submit('SLOW killed daemon', [], { env: kEnv });
  const killed = spawn(process.execPath, [path.join(__dirname, 'index.js'), 'daemon', '-i', '0.05'], {
    env: testEnv(kEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // Wait for the daemon to actually finish the task rather than guessing at a
  // sleep, so a slow CI box can't turn this into a flake.
  const kDb = new Database(path.join(kHome, 'tasks.db'), { readonly: true });
  const kDeadline = Date.now() + 20000;
  let kReady = false;
  while (Date.now() < kDeadline) {
    await new Promise((r) => setTimeout(r, 50));
    const row = kDb.prepare('SELECT status FROM tasks WHERE id = ?').get(k1);
    if (row && row.status === 'completed') {
      kReady = true;
      break;
    }
  }
  kDb.close();
  assert(kReady, 'the daemon should have driven the task to completed before we kill it');
  killed.kill('SIGKILL'); // uncatchable: no graceful shutdown gets a chance to help
  await new Promise((r) => killed.on('close', r));
  const beforeKill = getHits;
  assert.strictEqual((await out(['get', k1], { env: kEnv })).trim(), ANSWER, 'result survives an abrupt kill');
  assert.strictEqual(getHits, beforeKill, 'and is served from disk, not re-polled');
  ok('a daemon killed outright still leaves every result it collected on disk');

  // ---- failure path ----
  const bad = await submit('FAIL please');
  const failed = await cli(['get', bad]).catch((e) => e);
  assert.strictEqual(failed.code, 1, 'a failed task should exit non-zero');
  assert(failed.stdout.includes('failed'), `expected failed status: ${failed.stdout}`);
  ok('a failed interaction exits non-zero and says so');

  // ---- cancel ----
  const c = await submit('SLOW cancel me');
  assert((await out(['cancel', c])).includes('cancelled'), 'cancel should report cancelled');
  await assert.rejects(() => cli(['cancel', c]), /already cancelled/, 'double cancel should refuse');
  ok('cancel stops an in-flight task and refuses twice');

  // ---- rm --remote ----
  const r1 = await submit('remove me');
  const iid = new Database(path.join(HOME, 'tasks.db')).prepare('SELECT interaction_id FROM tasks WHERE id = ?').get(r1).interaction_id;
  assert((await out(['rm', r1, '--remote'])).includes('Removed 1 task'), 'rm should confirm');
  assert(!interactions.has(iid), '--remote should delete server-side too');
  assert(!(await out(['list'])).includes(r1), 'removed task should be gone locally');
  ok('rm forgets a task locally and remotely');

  // ---- prune ----
  const dbh = new Database(path.join(HOME, 'tasks.db'));
  dbh.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(Date.now() - 40 * 86400000, id);
  dbh.close();
  const dry = await out(['prune', '--dry-run']);
  assert(dry.includes(id) && dry.includes('would be removed'), `dry-run should list ${id}: ${dry}`);
  assert((await out(['list'])).includes(id), 'dry-run must not delete');
  assert((await out(['prune'])).includes('Pruned 1 task'), 'prune should delete the old one');
  assert(!(await out(['list'])).includes(id), 'pruned task is gone');
  ok('prune drops old finished tasks; --dry-run touches nothing');

  // ---- prune leaves in-flight alone ----
  const keep = await submit('SLOW keep me');
  const dbh2 = new Database(path.join(HOME, 'tasks.db'));
  dbh2.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(1, keep);
  dbh2.close();
  await out(['prune', '-d', '0']);
  assert((await out(['list'])).includes(keep), 'in-flight tasks must survive prune');
  ok('prune never touches in-flight work');

  // ---- stats ----
  const st = JSON.parse(await out(['stats', '--json']));
  assert(st.db.endsWith('tasks.db') && typeof st.total === 'number', `bad stats: ${JSON.stringify(st)}`);
  ok('stats reports the store path and totals');

  // ---- unknown id ----
  await assert.rejects(() => cli(['get', 'nope1234']), /no task matching/, 'unknown id');
  ok('unknown id fails with a pointer to `gemcatch list`');

  // ---- bad key ----
  const keyErr = await cli(['research', 'nope'], { env: { GEMINI_API_KEY: 'WRONG' } }).catch((e) => e);
  assert.strictEqual(keyErr.code, 1, 'bad key exits non-zero');
  assert(/API key not valid/.test(keyErr.stderr), `expected real API message: ${keyErr.stderr}`);
  assert(/aistudio\.google\.com\/apikey/.test(keyErr.stderr), 'should point at the free key page');
  assert.strictEqual(keyRejects, 1, 'a 400 must be surfaced on the first try, not retried four more times');
  ok('a bad key surfaces the real API message and how to fix it, without retrying');

  // ---- missing key ----
  const noKey = await cli(['research', 'nope'], { env: { GEMINI_API_KEY: '', GOOGLE_API_KEY: '' } }).catch((e) => e);
  assert(/GEMINI_API_KEY is not set/.test(noKey.stderr), `expected no-key message: ${noKey.stderr}`);
  ok('a missing key explains how to get one');

  // ========================================================================
  // Audit fixes (0.3.0)
  // ========================================================================

  // ---- #1: a poll error mid research --watch never marks a submitted task
  // failed; it stays active and a later poll still completes it. ----
  const wwEnv = { GEMCATCH_HOME: path.join(HOME, 'watchwedge') };
  const ww = await cliTimeout(
    ['research', 'WATCHWEDGE research me', '-w'],
    { env: Object.assign({}, wwEnv, { GEMCATCH_MAX_RETRIES: '0', GEMCATCH_WATCH_MAX_FAILS: '2' }) },
    15000
  );
  assert.strictEqual(ww.timedOut, false, 'the watch must give up, not hang, on a wedged poll');
  assert.strictEqual(ww.code, 1, 'giving up on a watch exits non-zero');
  assert(/[Gg]ave up watching/.test(ww.stderr), `expected a give-up message: ${ww.stderr}`);
  const wwRow = new Database(path.join(wwEnv.GEMCATCH_HOME, 'tasks.db')).prepare('SELECT id, status FROM tasks').get();
  assert.notStrictEqual(wwRow.status, 'failed', 'a watch poll error must never mark the submitted task failed');
  assert.strictEqual(wwRow.status, 'in_progress', `the task stays active for the daemon: ${wwRow.status}`);
  // Full retries (a later get / the daemon) recover it once the blips clear.
  assert.strictEqual((await out(['get', wwRow.id], { env: wwEnv })).trim(), ANSWER, 'a later get still collects the result');
  ok('#1 a poll error during research --watch leaves the task active (not failed); a later get completes it');

  // ---- #2: a 404 on poll retires the task to incomplete, so
  // `daemon --exit-when-idle` converges instead of spinning forever. ----
  const exEnv = { GEMCATCH_HOME: path.join(HOME, 'expire404') };
  const exId = await submit('SLOW expire me', [], { env: exEnv });
  const exIid = new Database(path.join(exEnv.GEMCATCH_HOME, 'tasks.db'))
    .prepare('SELECT interaction_id FROM tasks WHERE id = ?')
    .get(exId).interaction_id;
  interactions.delete(exIid); // the free tier drops it; every poll now 404s
  const exDaemon = await cliTimeout(['daemon', '-i', '0.05', '--exit-when-idle', '--json'], { env: exEnv }, 15000);
  assert.strictEqual(exDaemon.timedOut, false, 'daemon --exit-when-idle must converge once the 404 retires the task');
  const exRow = new Database(path.join(exEnv.GEMCATCH_HOME, 'tasks.db'))
    .prepare('SELECT status, error FROM tasks WHERE id = ?')
    .get(exId);
  assert.strictEqual(exRow.status, 'incomplete', `a 404 poll should retire the task to incomplete: ${JSON.stringify(exRow)}`);
  assert(/not found/.test(exRow.error || ''), 'the retire reason should be recorded');
  ok('#2 a 404 poll retires the task to incomplete and daemon --exit-when-idle converges');

  // ---- #2 (bound): a permanently-failing poll hits the safety bound instead
  // of looping forever. ----
  const hfEnv = { GEMCATCH_HOME: path.join(HOME, 'hardfail') };
  const hfId = await submit('HARDFAIL forever', [], { env: hfEnv });
  const hf = await cliTimeout(
    ['watch', hfId],
    { env: Object.assign({}, hfEnv, { GEMCATCH_MAX_RETRIES: '0', GEMCATCH_WATCH_MAX_FAILS: '3', GEMCATCH_POLL_MS: '20' }) },
    15000
  );
  assert.strictEqual(hf.timedOut, false, 'a persistently failing watch must stop at the bound, not loop forever');
  assert.strictEqual(hf.code, 1, 'hitting the safety bound exits non-zero');
  assert(/consecutive poll failures/.test(hf.stderr), `expected the bound message: ${hf.stderr}`);
  ok('#2 a permanently-failing watch stops at the consecutive-failure bound');

  // ---- #4: prune -d <negative> is rejected and deletes nothing. ----
  const p4Env = { GEMCATCH_HOME: path.join(HOME, 'prune-neg') };
  const p4 = await submit('prune neg victim', [], { env: p4Env });
  await cliTimeout(['watch', p4, '-i', '0.02'], { env: p4Env }, 15000); // drive to completed
  const p4db = new Database(path.join(p4Env.GEMCATCH_HOME, 'tasks.db'));
  p4db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(Date.now() - 999 * 86400000, p4);
  p4db.close();
  const p4rej = await cli(['prune', '-d', '-5'], { env: p4Env }).catch((e) => e);
  assert.strictEqual(p4rej.code, 1, 'prune -d -5 should be rejected');
  assert(/--days must be a non-negative number/.test(p4rej.stderr), `expected a clear rejection: ${p4rej.stderr}`);
  assert((await out(['list'], { env: p4Env })).includes(p4), 'a rejected prune must delete nothing, even an ancient finished task');
  ok('#4 prune -d <negative> is rejected and deletes nothing');

  // ---- #5: a completed-but-empty result is served from cache, not re-polled. ----
  const emEnv = { GEMCATCH_HOME: path.join(HOME, 'empty') };
  const emId = await submit('EMPTY result please', [], { env: emEnv });
  const em1 = await cliTimeout(['watch', emId, '-i', '0.02'], { env: emEnv }, 15000);
  assert.strictEqual(em1.code, 0, `an empty completion is still a success: ${em1.stderr}`);
  const beforeEmpty = getHits;
  const em2 = await cli(['get', emId], { env: emEnv });
  assert.strictEqual(getHits, beforeEmpty, 'an empty completed result must come from SQLite, not the API');
  assert(/empty response/.test(em2.stdout), `an empty result reads as (empty response): ${JSON.stringify(em2.stdout)}`);
  ok('#5 a completed-but-empty result is served from cache without re-polling');

  // ---- #6: `#` is a comment only with trailing whitespace; "#1 ..." survives,
  // and the skipped count is reported on stderr. ----
  const c6 = path.join(HOME, 'batch-hash.txt');
  fs.writeFileSync(c6, '# a comment\n#1 cause of failures?\nkeep two\n\n# another comment\n');
  const r6 = await cli(['batch', c6, '--json', '--force']);
  const j6 = JSON.parse(r6.stdout);
  assert.deepStrictEqual(
    j6.submitted.map((s) => s.prompt),
    ['#1 cause of failures?', 'keep two'],
    'a "#1 ..." line is a prompt, not a comment; "# ..." lines are skipped'
  );
  assert(/skipped 3 blank\/comment lines/.test(r6.stderr), `the skipped count should be noted on stderr: ${r6.stderr}`);
  ok('#6 batch keeps "#1 ..." prompts, skips "# ..." comments, and reports the count');

  // ---- #7: list -n 0 returns zero rows (not all); watch -i <=0 is rejected. ----
  assert.strictEqual(JSON.parse(await out(['list', '--json', '-n', '0'])).length, 0, '-n 0 caps to zero rows, not all');
  const i7Env = { GEMCATCH_HOME: path.join(HOME, 'interval') };
  const i7 = await submit('SLOW interval victim', [], { env: i7Env });
  const ivRej = await cli(['watch', i7, '-i', '-5'], { env: i7Env }).catch((e) => e);
  assert.strictEqual(ivRej.code, 1, 'watch -i -5 should be rejected');
  assert(/--interval must be a positive number/.test(ivRej.stderr), `expected interval validation: ${ivRej.stderr}`);
  ok('#7 list -n 0 returns zero rows; watch -i <=0 is rejected');

  // ---- #8: export gathers a tag's completed prompts + results (md/json/-o). ----
  const xpEnv = { GEMCATCH_HOME: path.join(HOME, 'export') };
  const xp1 = await submit('first export question', ['-t', 'expt'], { env: xpEnv });
  const xp2 = await submit('second export question', ['-t', 'expt'], { env: xpEnv });
  await cliTimeout(['watch', xp1, '-i', '0.02'], { env: xpEnv }, 15000);
  await cliTimeout(['watch', xp2, '-i', '0.02'], { env: xpEnv }, 15000);
  const md = await out(['export', '--tag', 'expt', '--format', 'md'], { env: xpEnv });
  assert(md.includes('## first export question') && md.includes('## second export question'), `each prompt should be a heading: ${md}`);
  const answerHits = (md.match(new RegExp(ANSWER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
  assert.strictEqual(answerHits, 2, 'both completed results should appear in the export');
  assert(md.includes(xp1) && md.includes(xp2), 'each section carries its task id');
  assert(md.indexOf('first export question') < md.indexOf('second export question'), 'export reads oldest-first');
  const jx = JSON.parse(await out(['export', '--tag', 'expt', '--format', 'json'], { env: xpEnv }));
  assert.strictEqual(jx.length, 2, 'json export has one object per result');
  assert.strictEqual(jx[0].result, ANSWER, 'json export carries the result text');
  const xpFile = path.join(xpEnv.GEMCATCH_HOME, 'out.md');
  const xpo = await cli(['export', '--tag', 'expt', '-o', xpFile], { env: xpEnv });
  assert(fs.existsSync(xpFile) && fs.readFileSync(xpFile, 'utf8').includes(ANSWER), '-o writes the export to a file');
  assert(/Wrote 2 result/.test(xpo.stderr), 'the -o confirmation goes to stderr, not the file');
  ok('#8 export gathers a tag\'s completed prompts + results as md/json and to a file');

  // ---- digest: synthesize a tag's completed results through one Gemini call. ----
  const dg = await cliTimeout(['digest', '--tag', 'expt'], { env: xpEnv }, 15000);
  assert.strictEqual(dg.code, 0, `digest should succeed: ${dg.stderr}`);
  assert.strictEqual(dg.stdout.trim(), ANSWER, 'digest prints the synthesized result on stdout');
  assert(/Digesting 2 result/.test(dg.stderr), 'digest reports what it is summarizing on stderr');
  assert.strictEqual(
    JSON.parse(await out(['list', '--json', '--tag', 'expt-digest'], { env: xpEnv })).length,
    1,
    'the digest lands under <tag>-digest, not the source tag'
  );
  ok('digest feeds a tag\'s completed results through one Gemini call into a single summary');

  // ========================================================================
  // Research agents (0.4.0)
  // ========================================================================

  // ---- research --agent: alias resolves, agent (not model) reaches the API,
  // the row records the full preview id, and the report comes from the final
  // step with its citations persisted. ----
  const agEnv = { GEMCATCH_HOME: path.join(HOME, 'agent') };
  const agRun = await cli(['research', 'map the EU AI Act against the UK approach', '--agent', 'deep-research', '--yes'], { env: agEnv });
  const agId = idOf(agRun.stdout);
  assert(agId, `agent research should submit: ${agRun.stdout}`);
  assert(
    /Agent deep-research-preview-04-2026 — estimated \$1\.00–\$3\.00 for this task \(preview rates, subject to change\)\./.test(agRun.stderr),
    `the spend band must be shown even under --yes: ${agRun.stderr}`
  );
  const agRow = qget(agEnv.GEMCATCH_HOME, 'SELECT agent, model, interaction_id FROM tasks WHERE id = ?', agId);
  assert.strictEqual(agRow.agent, 'deep-research-preview-04-2026', 'the row stores the RESOLVED agent id');
  assert.strictEqual(agRow.model, null, 'an agent run stores no model');
  assert.strictEqual(interactions.get(agRow.interaction_id).agent, 'deep-research-preview-04-2026', 'the API got `agent`');
  assert.strictEqual(interactions.get(agRow.interaction_id).model, undefined, 'the API must NOT get `model`');
  await out(['get', agId], { env: agEnv }); // first poll: still in_progress
  const agGet = await out(['get', agId], { env: agEnv });
  assert(agGet.includes(AGENT_ANSWER), `get should print the final-step report: ${agGet}`);
  assert(!agGet.includes('Interim'), 'interim agent steps must not leak into the result');
  assert(agGet.includes('Sources:'), 'an agent result lists its sources');
  for (const c of AGENT_CITATIONS) assert(agGet.includes(c.url), `each citation url is printed: ${c.url}`);
  const agCits = qget(agEnv.GEMCATCH_HOME, 'SELECT citations FROM tasks WHERE id = ?', agId);
  assert.deepStrictEqual(JSON.parse(agCits.citations), AGENT_CITATIONS, 'citations are persisted as JSON');
  const agJson = JSON.parse(await out(['get', agId, '--json'], { env: agEnv }));
  assert.deepStrictEqual(agJson.citations, AGENT_CITATIONS, 'get --json carries the citations from cache');
  ok('research --agent resolves the alias, sends agent instead of model, takes the final step, keeps citations');

  // ---- list shows the agent; stats counts agent runs ----
  const agList = await out(['list'], { env: agEnv });
  assert(/AGENT/.test(agList), `list grows an AGENT column when an agent run exists: ${agList}`);
  assert(/deep-research/.test(agList), 'the agent is shown against its task');
  const agStats = JSON.parse(await out(['stats', '--json'], { env: agEnv }));
  assert.deepStrictEqual(agStats.by_agent, [{ agent: 'deep-research-preview-04-2026', n: 1 }], 'stats counts per agent');
  const agStatsHuman = await out(['stats'], { env: agEnv });
  assert(/Agent runs:/.test(agStatsHuman) && /deep-research-preview-04-2026/.test(agStatsHuman), `stats names the agent: ${agStatsHuman}`);
  ok('list shows an AGENT column and stats tallies agent runs');

  // ---- --model and --agent together: clean error, nothing submitted ----
  const mxEnv = { GEMCATCH_HOME: path.join(HOME, 'mutex') };
  const mx = await cli(['research', 'x', '--agent', 'deep-research', '--model', 'gemini-3.6-flash', '--yes'], { env: mxEnv }).catch((e) => e);
  assert.strictEqual(mx.code, 1, '--model + --agent must be rejected');
  assert(/--model and --agent are mutually exclusive/.test(mx.stderr), `expected the mutual-exclusion message: ${mx.stderr}`);
  const mxB = await cli(['batch', '-', '--agent', 'deep-research', '--model', 'gemini-3.6-flash', '--yes'], { env: mxEnv, stdin: 'q one\n' }).catch((e) => e);
  assert.strictEqual(mxB.code, 1, 'batch rejects the combination too');
  assert(/mutually exclusive/.test(mxB.stderr), `batch should explain: ${mxB.stderr}`);
  assert.strictEqual(taskCount(mxEnv.GEMCATCH_HOME), 0, 'a rejected flag combination writes no rows');
  ok('--model with --agent is a clean error and nothing is submitted');

  // ---- unknown raw agent id: passed through, the 4xx surfaces immediately ----
  const unEnv = { GEMCATCH_HOME: path.join(HOME, 'unknown-agent') };
  const beforeAgentRejects = agentRejects;
  const un = await cli(['research', 'probe', '--agent', 'brand-new-agent-01-2027', '--yes'], { env: unEnv }).catch((e) => e);
  assert.strictEqual(un.code, 1, 'an unknown agent id fails');
  assert(/Unknown agent id: brand-new-agent-01-2027/.test(un.stderr), `the API's own 4xx message surfaces: ${un.stderr}`);
  assert(/no published price band/.test(un.stderr), 'the guard is honest when it has no band for an id');
  assert.strictEqual(agentRejects - beforeAgentRejects, 1, 'a 4xx on submit is not retried');
  const unRow = qget(unEnv.GEMCATCH_HOME, 'SELECT status FROM tasks');
  assert.strictEqual(unRow.status, 'failed', 'the failed submit is recorded');
  ok('an unknown raw agent id passes through and the API 4xx surfaces immediately, unretried');

  // ---- spend guard: declined -> zero rows, non-zero exit ----
  const dcEnv = { GEMCATCH_HOME: path.join(HOME, 'declined') };
  const dc = await cli(['research', 'expensive question', '--agent', 'deep-research-max'],
    { env: Object.assign({}, dcEnv, { GEMCATCH_ASSUME_TTY: '1' }), stdin: 'n\n' }).catch((e) => e);
  assert.strictEqual(dc.code, 1, 'declining the confirmation exits non-zero');
  assert(/\$3\.00–\$7\.00/.test(dc.stderr), `the max band is quoted before asking: ${dc.stderr}`);
  assert(/Nothing submitted/.test(dc.stderr), `declining says so: ${dc.stderr}`);
  assert.strictEqual(taskCount(dcEnv.GEMCATCH_HOME), 0, 'declining must leave the tasks table untouched');
  ok('declining the confirmation writes zero rows and exits non-zero');

  // ---- spend guard: an interactive "y" submits ----
  const ycEnv = { GEMCATCH_HOME: path.join(HOME, 'confirmed') };
  const yc = await cli(['research', 'go ahead', '--agent', 'deep-research'],
    { env: Object.assign({}, ycEnv, { GEMCATCH_ASSUME_TTY: '1' }), stdin: 'y\n' });
  assert(idOf(yc.stdout), `answering y submits: ${yc.stdout}`);
  assert(/Submit\? \[y\/N\]/.test(yc.stderr), `the y/N question is asked on stderr: ${yc.stderr}`);
  ok('answering y to the confirmation submits the task');

  // ---- spend guard: non-TTY without --yes is refused ----
  const ntEnv = { GEMCATCH_HOME: path.join(HOME, 'notty') };
  const nt = await cli(['research', 'scripted', '--agent', 'deep-research'], { env: ntEnv }).catch((e) => e);
  assert.strictEqual(nt.code, 1, 'non-TTY without --yes must refuse');
  assert(/stdin is not a TTY/.test(nt.stderr) && /--yes/.test(nt.stderr), `the refusal names the fix: ${nt.stderr}`);
  assert.strictEqual(taskCount(ntEnv.GEMCATCH_HOME), 0, 'a refused submission writes no rows');
  ok('non-TTY without --yes is refused before anything is written');

  // ---- research --agent --dry-run: band printed, nothing submitted ----
  const rdEnv = { GEMCATCH_HOME: path.join(HOME, 'research-dry') };
  const rd = await out(['research', 'preview only', '--agent', 'deep-research', '--dry-run'], { env: rdEnv });
  assert(
    /Agent deep-research-preview-04-2026 — estimated \$1\.00–\$3\.00 for this task\. Nothing submitted \(--dry-run\)\./.test(rd),
    `dry-run prints the projected spend: ${rd}`
  );
  assert.strictEqual(taskCount(rdEnv.GEMCATCH_HOME), 0, 'research --dry-run submits nothing');
  ok('research --agent --dry-run prints the band and submits nothing');

  // ---- batch --agent --dry-run: N × band total, nothing submitted ----
  const bdEnv = { GEMCATCH_HOME: path.join(HOME, 'batch-dry-agent') };
  const bdFile = path.join(HOME, 'agent-batch.txt');
  fs.writeFileSync(bdFile, 'q one\nq two\nq three\n');
  const bd = await out(['batch', bdFile, '--agent', 'deep-research-max', '--dry-run'], { env: bdEnv });
  assert(
    /3 prompts × deep-research-max-preview-04-2026 — estimated \$9\.00–\$21\.00 total\. Nothing submitted \(--dry-run\)\./.test(bd),
    `batch dry-run multiplies the band by N: ${bd}`
  );
  assert.strictEqual(taskCount(bdEnv.GEMCATCH_HOME), 0, 'batch --dry-run submits nothing');
  ok('batch --agent --dry-run prints the N × band total and submits nothing');

  // ---- batch --agent --yes: every row carries the resolved agent ----
  const baEnv = { GEMCATCH_HOME: path.join(HOME, 'batch-agent') };
  const ba = await cli(['batch', bdFile, '--agent', 'deep-research', '--yes', '--json', '-t', 'agents'], { env: baEnv });
  assert(/3 prompts × deep-research-preview-04-2026 — estimated \$3\.00–\$9\.00 total/.test(ba.stderr),
    `the batch guard quotes N × band on stderr: ${ba.stderr}`);
  const baJson = JSON.parse(ba.stdout);
  assert.strictEqual(baJson.submitted.length, 3, 'all three submitted');
  const baRows = qall(baEnv.GEMCATCH_HOME, 'SELECT agent, model FROM tasks');
  for (const r of baRows) {
    assert.strictEqual(r.agent, 'deep-research-preview-04-2026', 'each batch row stores the resolved agent');
    assert.strictEqual(r.model, null, 'no model on agent rows');
  }
  ok('batch --agent --yes submits the file with the resolved agent on every row');

  // ---- an agent run that hits its budget: status incomplete is terminal, the
  // daemon retires it and converges instead of spinning. ----
  const bpEnv = { GEMCATCH_HOME: path.join(HOME, 'budget-pause') };
  const bpRun = await cli(['research', 'BUDGETPAUSE giant question', '--agent', 'deep-research', '--yes'], { env: bpEnv });
  const bpId = idOf(bpRun.stdout);
  const bpDaemon = await cliTimeout(['daemon', '-i', '0.05', '--exit-when-idle', '--json'], { env: bpEnv }, 15000);
  assert.strictEqual(bpDaemon.timedOut, false, 'the daemon must converge on an incomplete agent run, not spin');
  const bpRow = qget(bpEnv.GEMCATCH_HOME, 'SELECT status FROM tasks WHERE id = ?', bpId);
  assert.strictEqual(bpRow.status, 'incomplete', `a budget pause retires the task as incomplete: ${JSON.stringify(bpRow)}`);
  ok('an agent run paused by its token budget (status incomplete) retires cleanly; the daemon converges');

  // ---- an agent interaction 404ing after the free tier's 1-day retention
  // takes the existing retire-to-incomplete path unchanged. ----
  const axEnv = { GEMCATCH_HOME: path.join(HOME, 'agent-expire') };
  const axRun = await cli(['research', 'SLOW agent expiry', '--agent', 'deep-research', '--yes'], { env: axEnv });
  const axId = idOf(axRun.stdout);
  const axIid = qget(axEnv.GEMCATCH_HOME, 'SELECT interaction_id FROM tasks WHERE id = ?', axId).interaction_id;
  interactions.delete(axIid);
  const axDaemon = await cliTimeout(['daemon', '-i', '0.05', '--exit-when-idle', '--json'], { env: axEnv }, 15000);
  assert.strictEqual(axDaemon.timedOut, false, 'the daemon converges once the 404 retires the agent task');
  const axRow = qget(axEnv.GEMCATCH_HOME, 'SELECT status FROM tasks WHERE id = ?', axId);
  assert.strictEqual(axRow.status, 'incomplete', 'an expired agent interaction retires to incomplete');
  ok('an expired (404) agent interaction retires to incomplete exactly like a model one');

  // ========================================================================
  // Collaborative planning (0.5.0)
  // ========================================================================

  // ---- v0.4.0 -> 0.5.0 migration ----
  // A store written by 0.4.0 (agent + citations, no plan-chain columns) must
  // upgrade in place and then behave exactly as it did: every row preserved,
  // kind backfilled to 'task' by the column default, the chain columns NULL,
  // no KIND column in `list`, and a cached result still served from disk.
  const v040 = path.join(HOME, 'v040');
  fs.mkdirSync(v040, { recursive: true });
  const v040Db = new Database(path.join(v040, 'tasks.db'));
  v040Db.exec(
    "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', " +
      'result TEXT, created_at INTEGER, model TEXT, system_instruction TEXT, tag TEXT, error TEXT, usage TEXT, ' +
      'updated_at INTEGER, agent TEXT, citations TEXT)'
  );
  const insV040 = v040Db.prepare(
    'INSERT INTO tasks (id, prompt, status, result, created_at, model, agent, citations) VALUES (?,?,?,?,?,?,?,?)'
  );
  insV040.run('pre05001', 'a 0.4.0 model row', 'completed', 'old answer', 100, 'gemini-3.5-flash-lite', null, null);
  insV040.run(
    'pre05002',
    'a 0.4.0 agent row',
    'completed',
    'old report',
    200,
    null,
    'deep-research-preview-04-2026',
    JSON.stringify(AGENT_CITATIONS)
  );
  v040Db.close();
  const v040Rows = JSON.parse(await out(['list', '--json'], { env: { GEMCATCH_HOME: v040 } }));
  assert.strictEqual(v040Rows.length, 2, 'every 0.4.0 row survives the 0.5.0 migration');
  for (const r of v040Rows) {
    assert.strictEqual(r.kind, 'task', 'a pre-plan row reads back as kind task');
    assert.strictEqual(r.parent_id, null, 'a pre-plan row has no parent');
    assert.strictEqual(r.collaborative_planning, null, 'a pre-plan row sent no agent_config');
    assert.strictEqual(r.previous_interaction_id, null, 'a pre-plan row continues nothing');
  }
  assert.strictEqual(v040Rows.find((r) => r.id === 'pre05001').result, 'old answer', 'results are untouched');
  const v040List = await out(['list'], { env: { GEMCATCH_HOME: v040 } });
  assert(!/KIND/.test(v040List), `a store with no plans keeps the layout it had: ${v040List}`);
  assert(/AGENT/.test(v040List), 'the 0.4.0 AGENT column still appears');
  const v040Get = await cli(['get', 'pre05001'], { env: { GEMCATCH_HOME: v040 } });
  assert.strictEqual(v040Get.stdout.trim(), 'old answer', 'a 0.4.0 cached result still reads back');
  assert.strictEqual(v040Get.stderr, '', 'and prints no plan chatter');
  ok('a v0.4.0 tasks.db migrates to 0.5.0 preserving every row and behaving exactly as before');

  // ---- --plan with --model (or with no agent at all) is rejected ----
  const pmEnv = { GEMCATCH_HOME: path.join(HOME, 'plan-model') };
  const pm = await cli(['research', 'x', '--plan', '--model', 'gemini-3.5-flash-lite'], { env: pmEnv }).catch((e) => e);
  assert.strictEqual(pm.code, 1, '--plan with --model must be rejected');
  assert(/--plan is a research-agent feature/.test(pm.stderr), `expected the agent-only message: ${pm.stderr}`);
  const pmBare = await cli(['research', 'x', '--plan'], { env: pmEnv }).catch((e) => e);
  assert.strictEqual(pmBare.code, 1, '--plan with no agent is the same mistake');
  assert(/--plan is a research-agent feature/.test(pmBare.stderr), `bare --plan should explain: ${pmBare.stderr}`);
  const pmBatch = await cli(['batch', '-', '--plan', '--model', 'gemini-3.5-flash-lite'], { env: pmEnv, stdin: 'q\n' }).catch((e) => e);
  assert.strictEqual(pmBatch.code, 1, 'batch rejects it too');
  assert.strictEqual(taskCount(pmEnv.GEMCATCH_HOME), 0, 'a rejected flag combination writes no rows');
  ok('--plan without --agent (or with --model) is a clean error and nothing is submitted');

  // ---- research --agent --plan --dry-run: the band, the honesty note, no submit ----
  const pdEnv = { GEMCATCH_HOME: path.join(HOME, 'plan-dry') };
  const pd = await out(['research', 'preview a plan', '--agent', 'deep-research', '--plan', '--dry-run'], { env: pdEnv });
  assert(
    /Agent deep-research-preview-04-2026 \(planning turn\) — estimated \$1\.00–\$3\.00 for this task \(the docs price per task and do not price a planning turn separately\)\. Nothing submitted \(--dry-run\)\./.test(pd),
    `a planning dry-run quotes the SAME band and says the docs do not price planning separately: ${pd}`
  );
  assert(!/cheaper|less|discount/i.test(pd), 'the guard must never imply planning is cheaper');
  assert.strictEqual(taskCount(pdEnv.GEMCATCH_HOME), 0, 'a planning dry-run submits nothing');
  ok('research --agent --plan --dry-run prints the per-task band with the planning-turn note and submits nothing');

  // ---- the whole chain: plan -> get -> refine -> approve, in one store ----
  const chEnv = { GEMCATCH_HOME: path.join(HOME, 'chain') };
  const chRun = await cli(
    ['research', 'map the EU AI Act high-risk obligations against the UK approach', '--agent', 'deep-research', '--plan', '-t', 'euuk'],
    { env: Object.assign({}, chEnv, { GEMCATCH_ASSUME_TTY: '1' }), stdin: 'y\n' }
  );
  const planId = planIdOf(chRun.stdout);
  assert(planId, `--plan should submit a plan task: ${chRun.stdout}`);
  assert(
    /Agent deep-research-preview-04-2026 \(planning turn\) — estimated \$1\.00–\$3\.00 for this task \(preview rates, subject to change; the docs price per task and do not price a planning turn separately\)\./.test(chRun.stderr),
    `the planning confirmation quotes the per-task band and refuses to imply a discount: ${chRun.stderr}`
  );
  assert(chRun.stdout.includes(`Run: gemcatch get ${planId} when ready.`), 'the next step is spelled out');
  const planRow = qget(
    chEnv.GEMCATCH_HOME,
    'SELECT kind, agent, tag, collaborative_planning, parent_id, previous_interaction_id, interaction_id FROM tasks WHERE id = ?',
    planId
  );
  assert.strictEqual(planRow.kind, 'plan', "the row is stored with kind='plan'");
  assert.strictEqual(planRow.collaborative_planning, 1, 'and records the flag it was submitted with');
  assert.strictEqual(planRow.parent_id, null, 'a first plan continues nothing');
  assert.strictEqual(planRow.previous_interaction_id, null, 'and names no previous interaction');
  const planWire = interactions.get(planRow.interaction_id);
  assert.strictEqual(planWire.planning, true, 'agent_config.collaborative_planning reached the API as true');
  assert.strictEqual(planWire.previousInteractionId, undefined, 'a first plan sends no previous_interaction_id');
  ok('research --agent --plan submits a collaborative-planning turn and stores it as a plan');

  // get on a completed plan prints the plan and the literal next command
  await out(['get', planId], { env: chEnv }); // first poll: still in_progress
  const planGet = await cli(['get', planId], { env: chEnv });
  assert(planGet.stdout.includes('Research plan:'), `get should print the plan text: ${planGet.stdout}`);
  assert(!planGet.stdout.includes(AGENT_ANSWER), 'a plan turn returns no report');
  assert(
    planGet.stderr.includes(`Approve with: gemcatch approve ${planId}`) &&
      planGet.stderr.includes(`Refine with: gemcatch refine ${planId} "..."`),
    `get on a plan names both next commands: ${planGet.stderr}`
  );
  assert(!planGet.stdout.includes('Approve with:'), 'the guidance stays off stdout so `get > plan.md` is clean');
  const planJson = JSON.parse(await out(['get', planId, '--json'], { env: chEnv }));
  assert.strictEqual(planJson.kind, 'plan', 'get --json marks a plan as one');
  assert.strictEqual(planJson.approve, `gemcatch approve ${planId}`, 'and carries the approve command');
  assert.strictEqual(planJson.refine, `gemcatch refine ${planId} "<instruction>"`, 'and the refine command');
  ok('get on a completed plan prints the plan and then the approve/refine commands');

  // refine: a second plan turn, linked to the first
  const rfRun = await cli(['refine', planId, 'focus on enforcement dates, drop the history'], {
    env: Object.assign({}, chEnv, { GEMCATCH_ASSUME_TTY: '1' }),
    stdin: 'y\n',
  });
  const refineId = planIdOf(rfRun.stdout);
  assert(refineId, `refine should submit a new plan task: ${rfRun.stdout}`);
  assert(rfRun.stdout.includes(`(refines ${planId})`), 'and say what it refines');
  assert(/\(planning turn\)/.test(rfRun.stderr), 'a refine is a planning turn and is priced as one');
  const rfRow = qget(
    chEnv.GEMCATCH_HOME,
    'SELECT kind, agent, tag, collaborative_planning, parent_id, previous_interaction_id, interaction_id FROM tasks WHERE id = ?',
    refineId
  );
  assert.strictEqual(rfRow.kind, 'plan', 'a refine stores another plan row');
  assert.strictEqual(rfRow.parent_id, planId, 'linked to the plan it refines');
  assert.strictEqual(rfRow.previous_interaction_id, planRow.interaction_id, "and to that plan's interaction");
  assert.strictEqual(rfRow.agent, 'deep-research-preview-04-2026', 'the agent is inherited');
  assert.strictEqual(rfRow.tag, 'euuk', 'and so is the tag');
  const rfWire = interactions.get(rfRow.interaction_id);
  assert.strictEqual(rfWire.planning, true, 'a refine keeps collaborative_planning true');
  assert.strictEqual(rfWire.previousInteractionId, planRow.interaction_id, 'previous_interaction_id reached the API');
  await out(['get', refineId], { env: chEnv }); // first poll
  const rfGet = await out(['get', refineId], { env: chEnv });
  assert(
    rfGet.includes('(revised: focus on enforcement dates, drop the history)'),
    `the refined plan reflects the instruction the server received: ${rfGet}`
  );
  ok('refine chains a second planning turn onto the first, inheriting agent and tag');

  // approve: the report turn, priced without the planning note
  const apRun = await cli(['approve', refineId], {
    env: Object.assign({}, chEnv, { GEMCATCH_ASSUME_TTY: '1' }),
    stdin: 'y\n',
  });
  const reportId = approveIdOf(apRun.stdout);
  assert(reportId, `approve should submit the research run: ${apRun.stdout}`);
  assert(apRun.stdout.includes(`(approves plan ${refineId})`), 'and say which plan it approves');
  assert(
    /Agent deep-research-preview-04-2026 — estimated \$1\.00–\$3\.00 for this task \(preview rates, subject to change\)\./.test(apRun.stderr),
    `the approval turn quotes the ordinary band: ${apRun.stderr}`
  );
  assert(!/planning turn/.test(apRun.stderr), 'and is not a planning turn');
  const rpRow = qget(
    chEnv.GEMCATCH_HOME,
    'SELECT kind, prompt, agent, tag, collaborative_planning, parent_id, previous_interaction_id, interaction_id FROM tasks WHERE id = ?',
    reportId
  );
  assert.strictEqual(rpRow.kind, 'report', "an approved run is stored with kind='report'");
  assert.strictEqual(rpRow.collaborative_planning, 0, 'and records collaborative_planning false');
  assert.strictEqual(rpRow.parent_id, refineId, 'linked to the plan it approves');
  assert.strictEqual(rpRow.previous_interaction_id, rfRow.interaction_id, "and to that plan's interaction");
  assert.strictEqual(rpRow.tag, 'euuk', 'the tag follows the chain');
  assert(
    rpRow.prompt.startsWith('map the EU AI Act'),
    `the report is filed under the question that started the chain, not the approval line: ${rpRow.prompt}`
  );
  const rpWire = interactions.get(rpRow.interaction_id);
  assert.strictEqual(rpWire.planning, false, 'the approval turn sends collaborative_planning false');
  assert.strictEqual(rpWire.previousInteractionId, rfRow.interaction_id, 'and continues the refined plan');
  assert(/Plan looks good/.test(rpWire.prompt), 'the wire input is a short approval, not the question again');
  await out(['get', reportId], { env: chEnv }); // first poll
  const rpGet = await out(['get', reportId], { env: chEnv });
  assert(rpGet.includes(AGENT_ANSWER), `an approved run returns the report: ${rpGet}`);
  assert(rpGet.includes('Sources:'), 'with its citations');
  ok('approve submits the research run with collaborative_planning false and returns the report');

  // ---- list renders the chain indented under its root ----
  const chList = await out(['list'], { env: chEnv });
  assert(/KIND/.test(chList), `a store containing plans grows a KIND column: ${chList}`);
  const chLines = chList.trim().split('\n');
  const lineFor = (tid) => chLines.find((l) => l.startsWith(tid));
  assert(lineFor(planId) && !/└─/.test(lineFor(planId)), 'the root of the chain is not indented');
  assert(/└─ /.test(lineFor(refineId)), `a refine is indented under its plan: ${lineFor(refineId)}`);
  assert(/ {2}└─ /.test(lineFor(reportId)), `the report is indented one deeper again: ${lineFor(reportId)}`);
  assert(
    chLines.indexOf(lineFor(planId)) < chLines.indexOf(lineFor(refineId)) &&
      chLines.indexOf(lineFor(refineId)) < chLines.indexOf(lineFor(reportId)),
    'a chain reads forward in time under its root'
  );
  assert(/\breport\b/.test(lineFor(reportId)) && /\bplan\b/.test(lineFor(planId)), 'the KIND column names each turn');
  ok('list renders a plan chain indented under its root, in submission order');

  // ---- list never loses a row, even to a parent_id cycle ----
  // Nothing the CLI writes can make one, but a row unreachable from any root
  // would otherwise vanish from the listing rather than crash.
  const cyEnv = { GEMCATCH_HOME: path.join(HOME, 'cycle') };
  fs.mkdirSync(cyEnv.GEMCATCH_HOME, { recursive: true });
  const cyDb = new Database(path.join(cyEnv.GEMCATCH_HOME, 'tasks.db'));
  cyDb.exec(
    "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', " +
      'result TEXT, created_at INTEGER, model TEXT, system_instruction TEXT, tag TEXT, error TEXT, usage TEXT, ' +
      "updated_at INTEGER, agent TEXT, citations TEXT, collaborative_planning INTEGER, " +
      "previous_interaction_id TEXT, kind TEXT DEFAULT 'task', parent_id TEXT)"
  );
  const insCy = cyDb.prepare('INSERT INTO tasks (id, prompt, status, created_at, kind, parent_id) VALUES (?,?,?,?,?,?)');
  insCy.run('cyc00001', 'points at the other one', 'completed', 100, 'plan', 'cyc00002');
  insCy.run('cyc00002', 'points back at the first', 'completed', 200, 'plan', 'cyc00001');
  insCy.run('cyc00003', 'an ordinary root', 'completed', 300, 'task', null);
  cyDb.close();
  const cyList = await out(['list'], { env: cyEnv });
  for (const cid of ['cyc00001', 'cyc00002', 'cyc00003']) {
    assert(cyList.includes(cid), `every row is still rendered exactly once: ${cid} missing from ${cyList}`);
  }
  assert.strictEqual((cyList.match(/cyc00001/g) || []).length, 1, 'and exactly once');
  ok('list renders every row even when parent_id is unreachable from any root');

  // ---- export follows the chain to the report and skips the plans ----
  const chExport = await out(['export', '--tag', 'euuk'], { env: chEnv });
  assert(chExport.includes(AGENT_ANSWER), `export emits the report: ${chExport}`);
  assert(!chExport.includes('Research plan:'), 'and not the plan turns it went through');
  assert(chExport.includes('## map the EU AI Act'), 'filed under the question that started the chain');
  const chExportAll = await out(['export', '--tag', 'euuk', '--include-plans'], { env: chEnv });
  assert(chExportAll.includes('Research plan:'), '--include-plans brings the plan turns back');
  assert(chExportAll.includes(AGENT_ANSWER), 'alongside the report');
  assert(/· plan ·/.test(chExportAll), 'and labels which turn each section was');
  const chExportJson = JSON.parse(await out(['export', '--tag', 'euuk', '--format', 'json'], { env: chEnv }));
  assert.strictEqual(chExportJson.length, 1, 'the json export is the report alone');
  assert.strictEqual(chExportJson[0].kind, 'report', 'and says so');
  ok('export follows a chain to its report and skips intermediate plans unless --include-plans');

  // ---- approving the same plan twice makes a second report row ----
  const ap2 = await cli(['approve', refineId, '--yes'], { env: chEnv });
  const report2 = approveIdOf(ap2.stdout);
  assert(report2 && report2 !== reportId, `a second approve is a second run, not a silent reuse: ${ap2.stdout}`);
  const chReports = qall(chEnv.GEMCATCH_HOME, "SELECT id FROM tasks WHERE kind = 'report' AND parent_id = ?", refineId);
  assert.strictEqual(chReports.length, 2, 'both report rows are stored');
  const chList2 = await out(['list'], { env: chEnv });
  assert(chList2.includes(reportId) && chList2.includes(report2), 'and list shows both');
  ok('approving the same plan twice creates a second report row and list shows both');

  // ---- stats tallies the chain and totals what it plausibly cost ----
  // A chain bills per turn, so the running total has to count the plans too --
  // that is the number a spend-guarded tool owes its user.
  const chStats = JSON.parse(await out(['stats', '--json'], { env: chEnv }));
  assert.deepStrictEqual(
    chStats.by_kind.slice().sort((a, b) => a.kind.localeCompare(b.kind)),
    [{ kind: 'plan', n: 2 }, { kind: 'report', n: 2 }],
    `stats tallies plan and report turns: ${JSON.stringify(chStats.by_kind)}`
  );
  assert.strictEqual(chStats.estimated_spend.tasks, 4, 'every agent turn is billed, plans included');
  assert.strictEqual(chStats.estimated_spend.low, 4, '4 turns at the $1.00 floor');
  assert.strictEqual(chStats.estimated_spend.high, 12, 'and the $3.00 ceiling');
  const chStatsHuman = await out(['stats'], { env: chEnv });
  assert(/Plan chains: /.test(chStatsHuman), `the human view names the chain turns: ${chStatsHuman}`);
  assert(
    /Estimated spend: \$4\.00–\$12\.00 across 4 billed task\(s\) \(preview rates, subject to change\)\./.test(chStatsHuman),
    `and totals them with the docs' hedge: ${chStatsHuman}`
  );
  const plainStats = await out(['stats'], { env: xpEnv });
  assert(!/Plan chains|Estimated spend/.test(plainStats), `a store with no agent runs says neither: ${plainStats}`);
  ok('stats tallies plan/report turns and totals the estimated spend across every billed turn');

  // ---- the spend total must never overstate or understate what was billed ----
  // Two ways it could lie, both pinned here: pricing a run that never reached
  // the server, and quoting $0.00 for a run whose agent has no published band.
  const spEnv = { GEMCATCH_HOME: path.join(HOME, 'spend-honesty') };
  fs.mkdirSync(spEnv.GEMCATCH_HOME, { recursive: true });
  const spDb = new Database(path.join(spEnv.GEMCATCH_HOME, 'tasks.db'));
  spDb.exec(
    "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', " +
      'result TEXT, created_at INTEGER, model TEXT, system_instruction TEXT, tag TEXT, error TEXT, usage TEXT, ' +
      "updated_at INTEGER, agent TEXT, citations TEXT, collaborative_planning INTEGER, " +
      "previous_interaction_id TEXT, kind TEXT DEFAULT 'task', parent_id TEXT)"
  );
  const insSp = spDb.prepare(
    'INSERT INTO tasks (id,prompt,status,created_at,agent,kind,interaction_id) VALUES (?,?,?,?,?,?,?)'
  );
  // Reached the server: billable at $1.00-$3.00.
  insSp.run('spend001', 'a real agent run', 'completed', 100, 'deep-research-preview-04-2026', 'plan', 'int_s1');
  // Never left the machine (bad key / rejected id): interaction_id NULL, $0.
  insSp.run('spend002', 'never submitted', 'failed', 200, 'deep-research-max-preview-04-2026', 'plan', null);
  spDb.close();
  const spStats = await out(['stats'], { env: spEnv });
  assert(
    /Estimated spend: \$1\.00–\$3\.00 across 1 billed task\(s\) \(preview rates, subject to change\)\./.test(spStats),
    `a submit that never reached the server must not be priced: ${spStats}`
  );
  assert(!/\$4\.00|\$10\.00/.test(spStats), 'the failed submit must not inflate the total');
  assert(/deep-research-max-preview-04-2026\s+1/.test(spStats), 'though it is still counted as an attempt');
  ok('stats prices only the runs that reached the server, so a failed submit costs nothing');

  // An agent with no published band totals to UNKNOWN, never to $0.00 --
  // quoting zero for a run that costs real money is the exact dishonesty the
  // spend guard exists to prevent.
  const upEnv = { GEMCATCH_HOME: path.join(HOME, 'unpriced-stats') };
  fs.mkdirSync(upEnv.GEMCATCH_HOME, { recursive: true });
  const upDb = new Database(path.join(upEnv.GEMCATCH_HOME, 'tasks.db'));
  upDb.exec(
    "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', " +
      'result TEXT, created_at INTEGER, model TEXT, system_instruction TEXT, tag TEXT, error TEXT, usage TEXT, ' +
      "updated_at INTEGER, agent TEXT, citations TEXT, collaborative_planning INTEGER, " +
      "previous_interaction_id TEXT, kind TEXT DEFAULT 'task', parent_id TEXT)"
  );
  upDb.prepare('INSERT INTO tasks (id,prompt,status,created_at,agent,kind,interaction_id) VALUES (?,?,?,?,?,?,?)')
    .run('unpr0001', 'a future agent', 'completed', 100, 'future-agent-01-2027', 'report', 'int_u1');
  upDb.close();
  const upStats = await out(['stats'], { env: upEnv });
  assert(
    /Estimated spend: unknown for 1 agent task\(s\) on an agent with no published price band\./.test(upStats),
    `an unpriced agent totals to unknown, not zero: ${upStats}`
  );
  assert(!/\$0\.00/.test(upStats), 'and never quotes $0.00 for a billable run');
  const upJson = JSON.parse(await out(['stats', '--json'], { env: upEnv }));
  assert.strictEqual(upJson.estimated_spend.low, null, 'json reports an unknown total as null, not 0');
  assert.strictEqual(upJson.estimated_spend.high, null, 'both ends');
  assert.strictEqual(upJson.estimated_spend.unpriced, 1, 'and counts the unpriced run');
  ok('stats reports an unpriced agent as unknown spend rather than $0.00');

  // ---- approve --dry-run: the band, and nothing sent ----
  const beforeDry = interactions.size;
  const apDry = await out(['approve', refineId, '--dry-run'], { env: chEnv });
  assert(
    /Agent deep-research-preview-04-2026 — estimated \$1\.00–\$3\.00 for this task\. Nothing submitted \(--dry-run\)\./.test(apDry),
    `approve --dry-run prints the band: ${apDry}`
  );
  assert.strictEqual(interactions.size, beforeDry, 'approve --dry-run sends nothing');
  assert.strictEqual(
    qall(chEnv.GEMCATCH_HOME, "SELECT id FROM tasks WHERE kind = 'report'").length,
    2,
    'and writes no row'
  );
  ok('approve --dry-run prints the band, sends nothing and writes nothing');

  // ---- approve/refine in a non-TTY: --yes required, and honoured ----
  const ntaEnv = { GEMCATCH_HOME: path.join(HOME, 'plan-notty') };
  const nta = await cli(['research', 'scripted plan', '--agent', 'deep-research', '--plan', '--yes'], { env: ntaEnv });
  const ntaPlan = planIdOf(nta.stdout);
  await out(['get', ntaPlan], { env: ntaEnv });
  await out(['get', ntaPlan], { env: ntaEnv }); // drive it to completed
  const ntaRefused = await cli(['approve', ntaPlan], { env: ntaEnv }).catch((e) => e);
  assert.strictEqual(ntaRefused.code, 1, 'approve in a non-TTY without --yes must refuse');
  assert(/stdin is not a TTY/.test(ntaRefused.stderr) && /--yes/.test(ntaRefused.stderr), `the refusal names the fix: ${ntaRefused.stderr}`);
  assert.strictEqual(
    qall(ntaEnv.GEMCATCH_HOME, "SELECT id FROM tasks WHERE kind = 'report'").length,
    0,
    'a refused approve writes no row'
  );
  const ntaOk = await cli(['approve', ntaPlan, '--yes'], { env: ntaEnv });
  assert(approveIdOf(ntaOk.stdout), `--yes confirms it in a script: ${ntaOk.stdout}`);
  ok('approve refuses a non-TTY without --yes and honours --yes with it');

  // ---- approve on a task that is not a plan: fails fast, sends nothing ----
  const npEnv = { GEMCATCH_HOME: path.join(HOME, 'not-a-plan') };
  const npId = await submit('an ordinary task', [], { env: npEnv });
  const beforeNp = interactions.size;
  const np = await cli(['approve', npId, '--yes'], { env: npEnv }).catch((e) => e);
  assert.strictEqual(np.code, 1, 'approve on a non-plan exits non-zero');
  assert(/is not a plan \(kind: task\)/.test(np.stderr), `the message says what it is: ${np.stderr}`);
  assert(/--plan/.test(np.stderr), 'and how to make one');
  assert.strictEqual(interactions.size, beforeNp, 'and nothing was submitted');
  const npRefine = await cli(['refine', npId, 'do it differently', '--yes'], { env: npEnv }).catch((e) => e);
  assert.strictEqual(npRefine.code, 1, 'refine is gated the same way');
  assert(/is not a plan/.test(npRefine.stderr), `refine explains too: ${npRefine.stderr}`);
  ok('approve (and refine) on a task that is not a plan fails fast and submits nothing');

  // ---- approve on a plan that has not completed: fails fast, sends nothing ----
  const ipEnv = { GEMCATCH_HOME: path.join(HOME, 'plan-pending') };
  const ipRun = await cli(['research', 'SLOW plan still running', '--agent', 'deep-research', '--plan', '--yes'], { env: ipEnv });
  const ipId = planIdOf(ipRun.stdout);
  const beforeIp = interactions.size;
  const ip = await cli(['approve', ipId, '--yes'], { env: ipEnv }).catch((e) => e);
  assert.strictEqual(ip.code, 1, 'approve on an unfinished plan exits non-zero');
  assert(/has not completed yet \(status: in_progress\)/.test(ip.stderr), `the message names the status: ${ip.stderr}`);
  assert(new RegExp(`gemcatch watch ${ipId}`).test(ip.stderr), 'and how to wait for it');
  assert.strictEqual(interactions.size, beforeIp, 'and nothing was submitted');
  ok('approve on a plan that has not completed fails fast and submits nothing');

  // ---- a plan that ended some other way is not something to wait for ----
  // "Wait for it: gemcatch watch X" is wrong advice for a cancelled plan; it is
  // never coming back, so the message has to say so and point at a fresh plan.
  const cnEnv = { GEMCATCH_HOME: path.join(HOME, 'plan-cancelled') };
  const cnRun = await cli(['research', 'SLOW plan to cancel', '--agent', 'deep-research', '--plan', '--yes'], { env: cnEnv });
  const cnId = planIdOf(cnRun.stdout);
  await out(['cancel', cnId], { env: cnEnv });
  const beforeCn = interactions.size;
  const cn = await cli(['approve', cnId, '--yes'], { env: cnEnv }).catch((e) => e);
  assert.strictEqual(cn.code, 1, 'approving a cancelled plan exits non-zero');
  assert(new RegExp(`Plan ${cnId} ended cancelled`).test(cn.stderr), `the message names how it ended: ${cn.stderr}`);
  assert(!/Wait for it/.test(cn.stderr), 'and never tells you to wait for a plan that is finished');
  assert(/--plan/.test(cn.stderr), 'it points at submitting a fresh plan instead');
  assert.strictEqual(interactions.size, beforeCn, 'and nothing was submitted');
  ok('approve on a plan that ended cancelled says so instead of telling you to wait');

  // ---- approve on a plan the server has already dropped ----
  // Retired to `incomplete` by the 404 path: name the retention window rather
  // than send a previous_interaction_id the server is going to reject.
  const xpPlanEnv = { GEMCATCH_HOME: path.join(HOME, 'plan-expired') };
  const xpRun = await cli(['research', 'SLOW plan that expires', '--agent', 'deep-research', '--plan', '--yes'], { env: xpPlanEnv });
  const xpId = planIdOf(xpRun.stdout);
  interactions.delete(qget(xpPlanEnv.GEMCATCH_HOME, 'SELECT interaction_id FROM tasks WHERE id = ?', xpId).interaction_id);
  await cliTimeout(['daemon', '-i', '0.05', '--exit-when-idle', '--json'], { env: xpPlanEnv }, 15000);
  assert.strictEqual(
    qget(xpPlanEnv.GEMCATCH_HOME, 'SELECT status FROM tasks WHERE id = ?', xpId).status,
    'incomplete',
    'the 404 retires the plan exactly as it retires any other task'
  );
  const beforeXp = prevRejects;
  const xp = await cli(['approve', xpId, '--yes'], { env: xpPlanEnv }).catch((e) => e);
  assert.strictEqual(xp.code, 1, 'approving a dropped plan exits non-zero');
  assert(/dropped server-side/.test(xp.stderr), `the message says what happened: ${xp.stderr}`);
  assert(/1 day on the free tier \(55 days on paid\)/.test(xp.stderr), `and names the expiry: ${xp.stderr}`);
  assert.strictEqual(prevRejects - beforeXp, 0, 'and no previous_interaction_id the server would reject was sent');
  ok('approve on a plan whose interaction was dropped names the retention window and sends nothing');

  // ---- a plan that expires only AFTER it completed locally ----
  // gemcatch cannot know until the API says so, so the 404 it gets back is
  // rewritten into the same explanation instead of a bare "not found".
  const xlEnv = { GEMCATCH_HOME: path.join(HOME, 'plan-expired-late') };
  const xlRun = await cli(['research', 'a plan that outlives its interaction', '--agent', 'deep-research', '--plan', '--yes'], { env: xlEnv });
  const xlId = planIdOf(xlRun.stdout);
  await out(['get', xlId], { env: xlEnv });
  await out(['get', xlId], { env: xlEnv }); // completed and cached
  interactions.delete(qget(xlEnv.GEMCATCH_HOME, 'SELECT interaction_id FROM tasks WHERE id = ?', xlId).interaction_id);
  const beforeXl = prevRejects;
  const xl = await cli(['approve', xlId, '--yes'], { env: xlEnv }).catch((e) => e);
  assert.strictEqual(xl.code, 1, 'the API 404 surfaces as a failure');
  assert(/gone server-side/.test(xl.stderr) && /55 days on paid/.test(xl.stderr), `the 404 is explained, not passed through raw: ${xl.stderr}`);
  assert.strictEqual(prevRejects - beforeXl, 1, 'the API is what rejected it');
  ok('a plan whose interaction expires after completion explains the 404 rather than passing it through');

  // ---- batch --plan: a plan per prompt ----
  const bpFile = path.join(HOME, 'plan-batch.txt');
  fs.writeFileSync(bpFile, 'first plan question\nsecond plan question\n');
  const bplEnv = { GEMCATCH_HOME: path.join(HOME, 'batch-plan') };
  const bpl = await cli(['batch', bpFile, '--agent', 'deep-research', '--plan', '--yes', '-t', 'plans'], { env: bplEnv });
  assert(
    /2 prompts × deep-research-preview-04-2026 \(planning turn\) — estimated \$2\.00–\$6\.00 total \(preview rates, subject to change; the docs price per task and do not price a planning turn separately\)\./.test(bpl.stderr),
    `a plan batch quotes N × the per-task band with the same honesty note: ${bpl.stderr}`
  );
  assert(/approve the ones worth running/.test(bpl.stdout), `and points at the approve step: ${bpl.stdout}`);
  const bplRows = qall(bplEnv.GEMCATCH_HOME, 'SELECT kind, collaborative_planning, interaction_id FROM tasks');
  assert.strictEqual(bplRows.length, 2, 'one plan row per prompt');
  for (const r of bplRows) {
    assert.strictEqual(r.kind, 'plan', 'every batch row is a plan');
    assert.strictEqual(r.collaborative_planning, 1, 'submitted as a planning turn');
    assert.strictEqual(interactions.get(r.interaction_id).planning, true, 'and the API got the flag');
  }
  ok('batch --agent --plan submits a planning turn per prompt and points at approve');

  // ---- --plan with --watch: fine together, and the footer still appears ----
  const pwEnv = { GEMCATCH_HOME: path.join(HOME, 'plan-watch') };
  const pw = await cliTimeout(
    ['research', 'SLOW watch a plan', '--agent', 'deep-research', '--plan', '--yes', '-w'],
    { env: pwEnv },
    20000
  );
  assert.strictEqual(pw.timedOut, false, '--plan and --watch work together');
  assert.strictEqual(pw.code, 0, `a watched plan completes: ${pw.stderr}`);
  assert(pw.stdout.includes('Research plan:'), `the plan lands on stdout: ${pw.stdout}`);
  assert(/Approve with: gemcatch approve /.test(pw.stderr), `and the approve command on stderr: ${pw.stderr}`);
  ok('research --plan --watch waits for the plan and still names the approve command');

  // ========================================================================
  // Research over your own data (0.6.0)
  // ========================================================================
  const promptOfBody = (b) => (b.input === undefined ? '' : typeof b.input === 'string' ? b.input : b.input[0].text);
  // The last create body sent for this prompt, raw and parsed.
  const sentFor = (prompt) => {
    const hits = bodies.map((raw) => ({ raw, json: JSON.parse(raw) })).filter((b) => promptOfBody(b.json) === prompt);
    assert(hits.length, `no request was sent for '${prompt}'`);
    return hits[hits.length - 1];
  };
  const failOf = (args, extra) => cli(args, extra).then(
    (r) => assert.fail(`expected a non-zero exit from ${args.join(' ')}: ${r.stdout}`),
    (e) => e
  );
  {
    const sources = require('./sources');
    const oneLine = (e) => {
      assert.strictEqual(e.code, 1, `exit 1: ${e.stderr}`);
      assert.strictEqual(e.stderr.trim().split('\n').length, 1, `exactly one line: ${e.stderr}`);
      return e.stderr.trim();
    };
    const webTools = WEB_TOOLS.map((type) => ({ type }));

    const files = path.join(HOME, 'files');
    fs.mkdirSync(files, { recursive: true });
    const csv = path.join(files, 'sales.csv');
    fs.writeFileSync(csv, 'month,units\njan,10\nfeb,14\n');
    const png = path.join(files, 'whiteboard.png');
    fs.writeFileSync(png, Buffer.from(PNG_B64, 'base64'));
    const b64 = (p) => fs.readFileSync(p).toString('base64');
    // A file of exactly `size` bytes without writing them: only the size matters
    // to the inline/upload split, and the upload path streams whatever is there.
    const sized = (name, size) => {
      const p = path.join(files, name);
      fs.writeFileSync(p, '');
      fs.truncateSync(p, size);
      return p;
    };

    // ---- a plain run has no agent_config, tools, or generation_config ----
    const snapEnv = { GEMCATCH_HOME: path.join(HOME, 'snapshot'), GEMCATCH_MODEL: '' };
    await cli(['research', 'plain model question'], { env: snapEnv });
    await cli(['research', 'plain agent question', '--agent', 'deep-research', '--yes'], { env: snapEnv });
    assert.strictEqual(
      sentFor('plain model question').raw,
      '{"model":"gemini-helium","input":"plain model question","background":true}'
    );
    assert.strictEqual(
      sentFor('plain agent question').raw,
      '{"agent":"deep-research-preview-04-2026","input":"plain agent question","background":true}'
    );
    ok('snapshot: a plain model run and a plain agent run omit optional config/tool fields');

    // ---- agent-only flags need --agent, and say so in one line ----
    const naEnv = { GEMCATCH_HOME: path.join(HOME, 'no-agent') };
    const needsAgent = [
      ['--mcp', 'https://mcp.example.com/mcp'],
      ['--mcp-header', 'Authorization: Bearer SEKRIT-123'],
      ['--mcp-allow', 'search'],
      ['--mcp-name', 'crm'],
      ['--file-search', 'my-store'],
      ['--no-web'],
      ['--visualize'],
    ];
    for (const flag of needsAgent) {
      const e = await failOf(['research', 'a model question', ...flag], { env: naEnv });
      const line = oneLine(e);
      assert(line.startsWith(`Error: ${flag[0]} needs --agent`), `names the flag: ${line}`);
      assert(!/SEKRIT/.test(e.stderr + e.stdout), 'a header value is never echoed');
    }
    const naBatch = await failOf(['batch', '-', '--visualize'], { env: naEnv, stdin: 'one\n' });
    assert(oneLine(naBatch).startsWith('Error: --visualize needs --agent'), 'batch rejects it the same way');
    assert.strictEqual(taskCount(naEnv.GEMCATCH_HOME), 0, 'a rejected flag writes nothing');
    ok('--mcp, --mcp-*, --file-search, --no-web and --visualize without --agent: one line naming the flag');

    // ---- each flag alone ----
    const srcEnv = { GEMCATCH_HOME: path.join(HOME, 'sources') };
    const agentRun = (prompt, ...args) => cli(['research', prompt, '--agent', 'deep-research', '--yes', ...args], { env: srcEnv });

    await agentRun('mcp alone', '--mcp', 'https://mcp.example.com/mcp');
    let sent = sentFor('mcp alone').json;
    assert.deepStrictEqual(sent.tools, [...webTools, { type: 'mcp_server', name: 'mcp.example.com', url: 'https://mcp.example.com/mcp' }]);
    assert.strictEqual(sent.input, 'mcp alone', 'no attachments, so input stays a string');
    assert.strictEqual(sent.agent_config, undefined, 'no agent_config without --plan or --visualize');
    ok('--mcp alone keeps the three default tools and adds the server, named after its host');

    await agentRun('file search alone', '--file-search', 'my-store');
    sent = sentFor('file search alone').json;
    assert.deepStrictEqual(sent.tools, [
      ...webTools,
      { type: 'file_search', file_search_store_names: ['fileSearchStores/my-store'] },
    ]);
    ok('--file-search alone keeps the defaults and adds one file_search tool');

    await agentRun('attach alone', '--attach', csv);
    sent = sentFor('attach alone').json;
    assert.strictEqual(sent.tools, undefined, 'an attachment is not a tool: no tools field');
    assert.deepStrictEqual(sent.input, [
      { type: 'text', text: 'attach alone' },
      { type: 'document', data: b64(csv), mime_type: 'text/csv' },
    ]);
    await agentRun('attach a url', '--attach', 'https://example.com/q3/report.pdf');
    assert.deepStrictEqual(sentFor('attach a url').json.input[1], {
      type: 'document',
      uri: 'https://example.com/q3/report.pdf',
      mime_type: 'application/pdf',
    });
    ok('--attach alone: input becomes [text, ...items], a local file inline, an https URL by uri');

    await agentRun('visualize alone', '--visualize');
    sent = sentFor('visualize alone');
    assert.strictEqual(
      sent.raw,
      '{"agent":"deep-research-preview-04-2026","input":"visualize alone","background":true,' +
        '"agent_config":{"type":"deep-research","visualization":"auto"}}'
    );
    ok('--visualize alone sends agent_config {type, visualization: auto} and nothing else');

    await agentRun('no web with mcp', '--no-web', '--mcp', 'https://mcp.example.com/mcp');
    sent = sentFor('no web with mcp').json;
    assert.deepStrictEqual(sent.tools, [
      { type: 'code_execution' },
      { type: 'mcp_server', name: 'mcp.example.com', url: 'https://mcp.example.com/mcp' },
    ]);
    await agentRun('no web with a file', '--no-web', '--attach', csv);
    sent = sentFor('no web with a file').json;
    assert.deepStrictEqual(sent.tools, [{ type: 'code_execution' }], 'the web tools go, code execution stays');
    assert.strictEqual(sent.input.length, 2, 'and the file is attached');
    const nwAlone = await failOf(['research', 'no web alone', '--agent', 'deep-research', '--yes', '--no-web'], { env: srcEnv });
    assert(oneLine(nwAlone).startsWith('Error: --no-web leaves the agent nothing to read'), nwAlone.stderr);
    ok('--no-web drops google_search and url_context, keeps code_execution, and is refused with nothing else to read');

    // ---- everything at once, on a plan ----
    const combo = [
      'research', 'combined sources', '--agent', 'deep-research', '--plan', '--yes', '-t', 'combo',
      '--mcp', 'https://tools.example.com/crm', '--mcp-name', 'crm',
      '--mcp-header', 'Authorization: Bearer SEKRIT-123', '--mcp-header', 'X-Team: research',
      '--mcp-allow', 'search,fetch', '--mcp-allow', 'list',
      '--mcp', 'https://tools.example.com/wiki', '--mcp', 'https://tools.example.com/tickets',
      '--file-search', 'handbook', '--file-search', 'fileSearchStores/contracts',
      '--attach', csv, '--attach', png, '--visualize',
    ];
    const comboTools = [
      ...webTools,
      {
        type: 'mcp_server',
        name: 'crm',
        url: 'https://tools.example.com/crm',
        headers: { Authorization: 'Bearer SEKRIT-123', 'X-Team': 'research' },
        allowed_tools: [{ tools: ['search', 'fetch', 'list'] }],
      },
      { type: 'mcp_server', name: 'tools.example.com', url: 'https://tools.example.com/wiki' },
      { type: 'mcp_server', name: 'tools.example.com-2', url: 'https://tools.example.com/tickets' },
      { type: 'file_search', file_search_store_names: ['fileSearchStores/handbook', 'fileSearchStores/contracts'] },
    ];
    const comboRun = await cli(combo, { env: srcEnv });
    const comboId = planIdOf(comboRun.stdout);
    sent = sentFor('combined sources').json;
    assert.deepStrictEqual(sent, {
      agent: 'deep-research-preview-04-2026',
      input: [
        { type: 'text', text: 'combined sources' },
        { type: 'document', data: b64(csv), mime_type: 'text/csv' },
        { type: 'image', data: b64(png), mime_type: 'image/png' },
      ],
      background: true,
      tools: comboTools,
      agent_config: { type: 'deep-research', thinking_summaries: 'auto', collaborative_planning: true, visualization: 'auto' },
    });
    const comboRow = qget(srcEnv.GEMCATCH_HOME, 'SELECT * FROM tasks WHERE id = ?', comboId);
    assert.deepStrictEqual(JSON.parse(comboRow.attachments_json), [
      { source: csv, type: 'document', mime_type: 'text/csv', via: 'inline', bytes: fs.statSync(csv).size },
      { source: png, type: 'image', mime_type: 'image/png', via: 'inline', bytes: fs.statSync(png).size },
    ]);
    assert.strictEqual(comboRow.visualization, 'auto');
    ok('all flags combined: one request with tools, [text, ...files] input, and planning plus visualization in one agent_config');

    // ---- header values never reach a listing, a log or an error ----
    assert(!/SEKRIT/.test(comboRun.stdout + comboRun.stderr), 'not in the submit output');
    assert(/Authorization: \*\*\*/.test(comboRun.stderr), `the confirmation names the header, masked: ${comboRun.stderr}`);
    const listed = await out(['list', '--json'], { env: srcEnv });
    assert(!/SEKRIT/.test(listed), 'list --json masks header values');
    const listedCombo = JSON.parse(listed).find((t) => t.id === comboId);
    assert.strictEqual(JSON.parse(listedCombo.tools_json)[3].headers.Authorization, '***');
    await out(['watch', comboId], { env: srcEnv });
    const raw = await out(['get', comboId, '--raw'], { env: srcEnv });
    assert(/"tools"/.test(raw) && !/SEKRIT/.test(raw), `get --raw masks the echoed tools: ${raw.slice(0, 200)}`);
    const dry = await cli(combo.concat('--dry-run'), { env: srcEnv });
    assert(!/SEKRIT/.test(dry.stdout + dry.stderr), 'dry-run masks header values');
    assert(/Tools: google_search; url_context; code_execution; MCP crm https:\/\/tools.example.com\/crm \(Authorization: \*\*\*, X-Team: \*\*\*\) \[search, fetch, list\]/.test(dry.stdout), dry.stdout);
    const dryJson = JSON.parse(await out(combo.concat('--dry-run', '--json'), { env: srcEnv }));
    assert.deepStrictEqual(dryJson.tools[3].headers, { Authorization: '***', 'X-Team': '***' });
    assert.deepStrictEqual(dryJson.attachments.map((a) => a.via), ['inline', 'inline']);
    assert.strictEqual(dryJson.visualization, 'auto');
    const badMcp = await failOf(
      ['research', 'bad mcp', '--agent', 'deep-research', '--yes', '--mcp', 'https://badmcp.example.com/mcp',
        '--mcp-header', 'Authorization: Bearer SEKRIT-123'],
      { env: srcEnv }
    );
    assert(/MCP server unreachable/.test(badMcp.stderr) && /\*\*\*/.test(badMcp.stderr), badMcp.stderr);
    assert(!/SEKRIT/.test(badMcp.stderr), 'an API error that quotes the request back is scrubbed');
    const badRow = qall(srcEnv.GEMCATCH_HOME, "SELECT error FROM tasks WHERE prompt = 'bad mcp'")[0];
    assert(badRow.error && !/SEKRIT/.test(badRow.error), 'and so is the error stored on the row');
    ok('MCP header values are masked in the confirmation, dry-run, list --json, get --raw and API errors');

    // ---- refine and approve reuse the plan's tools and visualization, not its files ----
    const refined = await cli(['refine', comboId, 'narrow it to Q3', '--yes'], { env: srcEnv });
    const refinedId = planIdOf(refined.stdout);
    sent = sentFor('narrow it to Q3').json;
    assert.deepStrictEqual(sent.tools, comboTools, 'refine resends the same tools');
    assert.deepStrictEqual(sent.agent_config, {
      type: 'deep-research', thinking_summaries: 'auto', collaborative_planning: true, visualization: 'auto',
    });
    assert.strictEqual(sent.input, 'narrow it to Q3', 'attachments go on the first turn only');
    assert(/Authorization: \*\*\*/.test(refined.stderr) && !/SEKRIT/.test(refined.stderr), refined.stderr);
    await out(['watch', refinedId], { env: srcEnv });
    const approved = await cli(['approve', refinedId, '--yes'], { env: srcEnv });
    const approvedId = approveIdOf(approved.stdout);
    const approveIid = qget(srcEnv.GEMCATCH_HOME, 'SELECT interaction_id FROM tasks WHERE id = ?', refinedId).interaction_id;
    sent = bodies.map((r) => JSON.parse(r)).filter((b) => b.previous_interaction_id === approveIid).pop();
    assert.deepStrictEqual(sent.tools, comboTools, 'approve resends the same tools');
    assert.strictEqual(sent.agent_config.collaborative_planning, false);
    assert.strictEqual(sent.agent_config.visualization, 'auto', 'and keeps visualization');
    assert.strictEqual(typeof sent.input, 'string');
    for (const id of [refinedId, approvedId]) {
      const row = qget(srcEnv.GEMCATCH_HOME, 'SELECT * FROM tasks WHERE id = ?', id);
      assert.deepStrictEqual(JSON.parse(row.tools_json), comboTools, 'the turn records the tools it sent');
      assert.strictEqual(row.visualization, 'auto');
      assert.strictEqual(row.attachments_json, null, 'and attached nothing');
    }
    const approveDry = JSON.parse(await out(['approve', refinedId, '--dry-run', '--json'], { env: srcEnv }));
    assert.strictEqual(approveDry.tools[3].headers.Authorization, '***', 'approve --dry-run shows the inherited tools, masked');
    ok('refine and approve inherit the tools and visualization of the plan and send no attachments');

    // ---- the inline/upload split at the cumulative limit ----
    // base64 of n bytes is 4*ceil(n/3); the request limit is 100 MB, 50 MB once a
    // PDF is in it, less the headroom, and a file goes inline only if the total fits.
    const rawFor = (base64) => (base64 / 4) * 3;
    const budget = sources.INLINE_LIMIT - sources.INLINE_HEADROOM;
    const pdfBudget = sources.PDF_INLINE_LIMIT - sources.INLINE_HEADROOM;
    const big = sized('big.csv', rawFor(budget)); // exactly the budget
    const one = sized('one.csv', 1); // 4 more bytes of base64: over it
    const late = sized('late.png', 1);
    let plan = await sources.planAttachments([big, one, late]);
    assert.deepStrictEqual(plan.map((a) => a.via), ['inline', 'upload', 'upload'], 'in order: the first to cross spills, and so does the rest');
    plan = await sources.planAttachments([big, big, one]);
    assert.deepStrictEqual(plan.map((a) => a.via), ['inline', 'upload'], 'a file given twice is attached once');
    const pdfHalf = sized('half.pdf', rawFor(pdfBudget));
    plan = await sources.planAttachments([pdfHalf, one]);
    assert.deepStrictEqual(plan.map((a) => a.via), ['inline', 'upload'], 'with a PDF inline the limit is 50 MB');
    const csvHalf = sized('half.csv', 37500000); // exactly 50,000,000 of base64
    const tinyPdf = sized('tiny.pdf', 1);
    plan = await sources.planAttachments([csvHalf, tinyPdf]);
    assert.deepStrictEqual(plan.map((a) => a.via), ['inline', 'upload'], 'a PDF arriving late brings the 50 MB limit with it');
    plan = await sources.planAttachments([csvHalf, one]);
    assert.deepStrictEqual(plan.map((a) => a.via), ['inline', 'inline'], 'without a PDF 50 MB is well under the limit');
    assert.deepStrictEqual(sources.uploadAll(plan).map((a) => a.via), ['upload', 'upload']);
    ok('inline/upload split: cumulative base64 against 100 MB, or 50 MB with a PDF, in order, each file once');

    const upEnv = { GEMCATCH_HOME: path.join(HOME, 'uploads') };
    const bigPdf = sized('big.pdf', 37500000);
    const up = await cli(
      ['research', 'read these', '--agent', 'deep-research', '--yes', '--plan', '--attach', csv, '--attach', bigPdf, '--attach', late],
      { env: upEnv }
    );
    assert.strictEqual(up.stderr.split('the uploaded files expire at').length - 1, 1, `a plan is told once when its uploads expire: ${up.stderr}`);
    assert.strictEqual(up.stderr.split('Uploading ').length - 1, 2, 'one progress line per upload');
    sent = sentFor('read these').json;
    assert.deepStrictEqual(sent.input.map((i) => [i.type, i.mime_type, i.data ? 'data' : i.uri ? 'uri' : '-']), [
      ['text', undefined, '-'],
      ['document', 'text/csv', 'data'],
      ['document', 'application/pdf', 'uri'],
      ['image', 'image/png', 'uri'],
    ]);
    const uploadedPdf = uploads.get(sent.input[2].uri.split('/v1beta/')[1]);
    assert.strictEqual(Number(uploadedPdf.sizeBytes), 37500000, 'the whole file was uploaded');
    assert.strictEqual(uploadedPdf.displayName, 'big.pdf');
    const upRow = qget(upEnv.GEMCATCH_HOME, "SELECT id, attachments_json FROM tasks WHERE prompt = 'read these'");
    const upRec = JSON.parse(upRow.attachments_json);
    assert.deepStrictEqual(upRec.map((a) => a.via), ['inline', 'upload', 'upload']);
    assert(upRec[1].uri && upRec[1].expires_at > Date.now(), 'an upload records its uri and expiry');
    ok('files over the limit go through the Files API, are referenced by uri, and a plan is told when they expire');

    // An expired upload is warned about on a later turn, not refused.
    const upDb = new Database(path.join(upEnv.GEMCATCH_HOME, 'tasks.db'));
    upRec[1].expires_at = Date.now() - 1000;
    upDb.prepare('UPDATE tasks SET attachments_json = ? WHERE id = ?').run(JSON.stringify(upRec), upRow.id);
    upDb.close();
    await out(['watch', upRow.id], { env: upEnv });
    const lateRefine = await cli(['refine', upRow.id, 'and the appendix', '--yes'], { env: upEnv });
    assert(/big\.pdf expired from the Files API/.test(lateRefine.stderr), lateRefine.stderr);
    ok('a refine after an upload expired warns that it will probably fail');

    const declineEnv = { GEMCATCH_HOME: path.join(HOME, 'upload-declined'), GEMCATCH_ASSUME_TTY: '1' };
    const uploadsBefore = uploads.size;
    const declined = await failOf(['research', 'declined upload', '--agent', 'deep-research', '--attach', bigPdf], {
      env: declineEnv,
      stdin: 'n\n',
    });
    assert(/Nothing submitted/.test(declined.stderr), `the decline is reported: ${declined.stderr}`);
    assert.strictEqual(uploads.size, uploadsBefore, 'a declined confirmation uploads nothing');
    assert.strictEqual(taskCount(declineEnv.GEMCATCH_HOME), 0, 'and writes nothing');
    ok('declining the spend confirmation uploads nothing and writes nothing');

    const brokenPdf = sized('BROKEN.pdf', 1);
    const brokenEnv = { GEMCATCH_HOME: path.join(HOME, 'upload-broken') };
    const broken = await failOf(
      ['research', 'broken upload', '--agent', 'deep-research', '--yes', '--attach', bigPdf, '--attach', brokenPdf],
      { env: brokenEnv }
    );
    assert(/upload of BROKEN\.pdf failed: The document has no pages\./.test(broken.stderr), broken.stderr);
    assert.strictEqual(taskCount(brokenEnv.GEMCATCH_HOME), 0, 'a failed upload writes no row and submits nothing');
    ok('a file the Files API marks FAILED stops the run before a row is written');

    // ---- bad input, one line each, nothing written ----
    const badEnv = { GEMCATCH_HOME: path.join(HOME, 'bad-sources') };
    const notes = path.join(files, 'notes.txt');
    fs.writeFileSync(notes, 'hello');
    const tsv = path.join(files, 'table.tsv');
    fs.writeFileSync(tsv, 'a\tb\n1\t2\n');
    const empty = path.join(files, 'empty.csv');
    fs.writeFileSync(empty, '');
    const badCases = [
      [['--attach', notes], /unsupported file type '\.txt'; export it as PDF first; supported: \.pdf \.csv/],
      [['--attach', tsv], /unsupported file type '\.tsv'; export it as CSV first/],
      [['--attach', 'ftp://u:SEKRIT-pw@example.com/a.pdf?sig=SEKRIT-123'], /--attach ftp:\/\/\*\*\*:\*\*\*@example\.com\/a\.pdf\?\*\*\*: only local files/],
      [['--attach', path.join(files, 'missing.pdf')], /missing\.pdf: no such file/],
      [['--attach', files], /not a file/],
      [['--attach', empty], /the file is empty/],
      [['--attach', 'http://example.com/a.pdf'], /only local files and https URLs/],
      [['--mcp-header', 'Authorization: Bearer SEKRIT-123', '--mcp', 'https://mcp.example.com'], /--mcp-header applies to the --mcp before it/],
      [['--mcp', 'https://mcp.example.com', '--mcp-header', 'SEKRIT-123'], /--mcp-header needs 'Name: value'/],
      [['--mcp', 'https://mcp.example.com', '--mcp-header', 'Bearer SEKRIT-123:x'], /--mcp-header needs 'Name: value' \(got no header name before a colon\)/],
      [['--mcp', 'not a url'], /--mcp not a url: not a URL/],
      [['--mcp', 'ftp://mcp.example.com'], /must be an http\(s\) URL/],
      [['--mcp', 'ftp://u:SEKRIT-pw@mcp.example.com/?key=SEKRIT-123'], /--mcp ftp:\/\/\*\*\*:\*\*\*@mcp\.example\.com\/\?\*\*\*: must be an http\(s\) URL/],
      [['--mcp', 'https://u:SEKRIT-pw@[bad/?key=SEKRIT-123'], /--mcp https:\/\/\*\*\*@\[bad\/\?\*\*\*: not a URL/],
      [
        ['--mcp', 'https://mcp.example.com', '--mcp-header', 'Authorization: Bearer ${GEMCATCH_TEST_UNSET}'],
        /--mcp-header Authorization for mcp\.example\.com reads \$\{GEMCATCH_TEST_UNSET\}, which is not set/,
      ],
      [['--mcp-heade=Authorization: Bearer SEKRIT-123'], /unknown option '--mcp-heade=\.\.\.'/],
      [['--mcp', 'https://a.example.com', '--mcp-name', 'crm', '--mcp', 'https://b.example.com', '--mcp-name', 'crm'], /--mcp-name crm is used twice/],
      [
        ['--mcp', 'https://mcp.example.com', '--mcp-header', 'Authorization: Bearer SEKRIT-123', '--mcp-header', 'authorization: SEKRIT-456'],
        /--mcp-header authorization is given twice for one --mcp/,
      ],
      [['--mcp', 'https://mcp.example.com', '--mcp-allow', ' , '], /--mcp-allow for mcp\.example\.com lists no tools/],
    ];
    for (const [args, re] of badCases) {
      const e = await failOf(['research', 'bad', '--agent', 'deep-research', '--yes', ...args], { env: badEnv });
      assert(re.test(oneLine(e)), `${args.join(' ')}: ${e.stderr}`);
      assert(!/SEKRIT/.test(e.stderr), 'no header value in an error');
    }
    assert.strictEqual(taskCount(badEnv.GEMCATCH_HOME), 0, 'no bad flag writes a row');
    const local = await cli(
      ['research', 'local mcp', '--agent', 'deep-research', '--dry-run', '--mcp', 'http://localhost:8080/mcp'],
      { env: badEnv }
    );
    assert(/Note: --mcp http:\/\/localhost:8080\/mcp: Google's servers make this call/.test(local.stderr), local.stderr);
    assert(!/plain http/.test(local.stderr), 'plain http with no credentials is not worth a warning');
    const cleartext = await cli(
      ['research', 'cleartext', '--agent', 'deep-research', '--dry-run', '--mcp', 'http://mcp.example.com/mcp', '--mcp-header', 'Authorization: Bearer SEKRIT-123'],
      { env: badEnv }
    );
    assert(/Note: --mcp http:\/\/mcp\.example\.com\/mcp: plain http, so its credentials cross the network unencrypted/.test(cleartext.stderr), cleartext.stderr);
    ok('unknown types, missing, empty and non-file attachments, bad URLs, bad headers and clashing names fail in one line');

    // An explicit name is reserved before a host-derived one is picked.
    const named = sources.buildTools(
      [
        { url: 'https://a.example.com/mcp', name: null, headers: [], allow: [] },
        { url: 'https://b.example.com/mcp', name: 'a.example.com', headers: [], allow: [] },
      ],
      [],
      true
    );
    assert.deepStrictEqual(named.slice(3).map((t) => t.name), ['a.example.com-2', 'a.example.com']);
    // Credentials in the URL are masked wherever a URL is shown, and sent as given.
    const keyed = await cli(
      ['research', 'keyed', '--agent', 'deep-research', '--dry-run', '--mcp', 'http://localhost/mcp?token=SEKRIT-789'],
      { env: badEnv }
    );
    assert(/mcp\?\*\*\*/.test(keyed.stdout + keyed.stderr) && !/SEKRIT/.test(keyed.stdout + keyed.stderr), keyed.stdout + keyed.stderr);
    const keyedJson = JSON.parse(
      await out(['research', 'keyed', '--agent', 'deep-research', '--dry-run', '--json', '--mcp', 'https://m.example.com/mcp?token=SEKRIT-789'], { env: badEnv })
    );
    assert.strictEqual(keyedJson.tools[3].url, 'https://m.example.com/mcp?***', 'the whole query is masked');
    const keyTools = [{ type: 'mcp_server', url: 'https://m.example.com/mcp?token=SEKRIT-789', headers: { A: 'Bearer "SEKRIT"/1', B: '1' } }];
    assert.strictEqual(
      sources.redactText('echo {"A":"Bearer \\"SEKRIT\\"/1"} token=SEKRIT-789 page 1 of 10', keyTools),
      'echo {"A":"***"} token=*** page 1 of 10',
      'JSON-escaped values are scrubbed, and a short value is left alone rather than garbling the text'
    );
    const mcpAt = (url, headers) => [{ type: 'mcp_server', name: 'm', url, headers }];
    assert.strictEqual(sources.shownUrl('https://TOKEN-SEKRIT-1@m.example.com/mcp'), 'https://***@m.example.com/mcp');
    assert.strictEqual(sources.shownUrl('https://u:p%zz@m.example.com/mcp?a=1&flag#frag'), 'https://***:***@m.example.com/mcp?***#***');
    assert.strictEqual(sources.shownUrl('https://m.example.com/mcp'), 'https://m.example.com/mcp', 'a URL with nothing to hide is shown as given');
    const scrubbed = (text, tools, urls) => {
      const r = sources.redactText(text, tools, urls);
      assert(!/SEKRIT/.test(r), `scrubbed: ${r}`);
      return r;
    };
    scrubbed('user TOKEN-SEKRIT-1 pw p%zzSEKRIT', mcpAt('https://TOKEN-SEKRIT-1:p%zzSEKRIT@m.example.com/'));
    scrubbed('key SEKRIT-KEY-12 and SEKRIT abc def and SEKRIT-HASH-1', mcpAt('https://m.example.com/?SEKRIT-KEY-12&t=SEKRIT+abc+def#access_token=SEKRIT-HASH-1'));
    assert.strictEqual(
      scrubbed('401: token SEKRIT-TOKEN-99 rejected', mcpAt('https://m.example.com/', { Authorization: 'Bearer SEKRIT-TOKEN-99' })),
      '401: token *** rejected',
      'the credential in a Bearer value is scrubbed on its own'
    );
    assert.strictEqual(
      scrubbed('saw SEKRIT-1234-LONGER', mcpAt('https://m.example.com/', { A: 'SEKRIT-1234', B: 'SEKRIT-1234-LONGER' })),
      'saw ***',
      'the longer value goes first, so none of it is left behind'
    );
    scrubbed('GET https://s3.example.com/x.pdf?X-Amz-Signature=SEKRIT-SIG-9 403', undefined, ['https://s3.example.com/x.pdf?X-Amz-Signature=SEKRIT-SIG-9']);
    process.env.GEMCATCH_TEST_TOKEN = 'SEKRIT-ENV-42';
    const envTools = mcpAt('https://m.example.com/', { Authorization: 'Bearer ${GEMCATCH_TEST_TOKEN}' });
    assert.strictEqual(sources.withEnv(envTools)[0].headers.Authorization, 'Bearer SEKRIT-ENV-42');
    assert.strictEqual(envTools[0].headers.Authorization, 'Bearer ${GEMCATCH_TEST_TOKEN}', 'the stored template is left as it was');
    scrubbed('echo Bearer SEKRIT-ENV-42', envTools);
    scrubbed('echo SEKRIT-ENV-42', mcpAt('https://m.example.com/', { Cookie: 'session=${GEMCATCH_TEST_TOKEN}; theme=dark' }));
    delete process.env.GEMCATCH_TEST_TOKEN;
    assert.strictEqual(
      scrubbed('could not read https://s3.example.com/x.pdf?sig=SEKRIT-SIG-8, but https://other.example.com/x.pdf?page=2 is fine', undefined, ['https://s3.example.com/x.pdf?***']),
      'could not read https://s3.example.com/x.pdf?***, but https://other.example.com/x.pdf?page=2 is fine',
      'a stored, masked attachment URL masks the same resource in text and leaves other URLs alone'
    );
    assert.strictEqual(
      scrubbed('{"text":"Source:\\n[HTTPS://s3.example.com/x.pdf?sig=SEKRIT-SIG-7]"}', undefined, ['https://s3.example.com/x.pdf?***']),
      '{"text":"Source:\\n[https://s3.example.com/x.pdf?***]"}',
      'after a JSON escape, in any case, and without eating markdown'
    );
    for (const u of [
      'http://localhost/', 'http://api.localhost/', 'http://printer.local/', 'http://127.0.0.1/', 'http://2130706433/',
      'http://10.1.2.3/', 'http://172.20.0.1/', 'http://192.168.1.1/', 'http://169.254.169.254/', 'http://100.64.0.1/',
      'http://0.0.0.0/', 'http://[::1]/', 'http://[::]/', 'http://[fd00::1]/', 'http://[fe80::1]/',
      'http://[::ffff:127.0.0.1]/', 'http://[::ffff:10.0.0.1]/',
    ]) {
      assert(sources.unreachableFromGoogle(u), `${u} is local`);
    }
    for (const u of [
      'https://localhostify.com/', 'https://10.example.com/', 'https://mcp.example.com/', 'http://8.8.8.8/',
      'http://[2001:db8::1]/', 'http://172.32.0.1/', 'http://100.128.0.1/', 'http://[::ffff:8.8.8.8]/',
    ]) {
      assert(!sources.unreachableFromGoogle(u), `${u} is not local`);
    }
    ok('MCP names clash only on purpose, URL credentials are masked, scrubbing leaves short values alone and covers URL users, key-only queries, fragments, Bearer credentials, attachment URLs and ${VAR} headers; local addresses are anchored');

    // ---- an extensionless URL is typed from its Content-Type ----
    const headWith = (type, status) => async (u, init) => {
      assert.strictEqual(init.method, 'HEAD');
      return { ok: (status || 200) < 400, status: status || 200, headers: new Map([['content-type', type]]) };
    };
    plan = await sources.planAttachments(['https://arxiv.org/pdf/1706.03762'], headWith('application/pdf'));
    assert.deepStrictEqual(plan, [{ source: 'https://arxiv.org/pdf/1706.03762', type: 'document', mime_type: 'application/pdf', via: 'url' }]);
    plan = await sources.planAttachments(['https://example.com/chart'], headWith('image/jpeg; charset=binary'));
    assert.strictEqual(plan[0].type, 'image');
    for (const [fetchImpl, re] of [
      [headWith('text/html'), /can't tell its file type \(the server says text\/html\)/],
      [headWith('application/pdf', 404), /HTTP 404/],
      [async () => { throw new Error('getaddrinfo ENOTFOUND'); }, /could not reach it/],
    ]) {
      const e = await sources.planAttachments(['https://example.com/doc'], fetchImpl).catch((err) => err);
      assert(re.test(e.message), e.message);
      assert(!e.message.includes('\n'), 'one line');
    }
    const calls = [];
    const noHead = async (u, init) => {
      calls.push([init.method, init.headers && init.headers.Range]);
      if (init.method === 'HEAD') return { ok: false, status: 405, headers: new Map() };
      return { ok: true, status: 206, headers: new Map([['content-type', 'application/pdf']]) };
    };
    plan = await sources.planAttachments(['https://example.com/signed'], noHead);
    assert.strictEqual(plan[0].mime_type, 'application/pdf');
    assert.deepStrictEqual(calls, [['HEAD', undefined], ['GET', 'bytes=0-0']], 'a refused HEAD is retried as a one-byte GET');
    const unreachable = await sources
      .planAttachments(['https://u:SEKRIT-pw1@example.com/doc'], async (u) => {
        throw new TypeError(`Request cannot be constructed from a URL that includes credentials: ${u}`);
      })
      .catch((err) => err);
    assert(/could not reach it/.test(unreachable.message) && !/SEKRIT/.test(unreachable.message), unreachable.message);
    const signed = await sources.planAttachments(['https://example.com/doc?sig=SEKRIT-SIG-1'], headWith('text/html', 404)).catch((err) => err);
    assert(/--attach https:\/\/example\.com\/doc\?\*\*\*: can't tell its file type \(HTTP 404\)/.test(signed.message), signed.message);
    ok('an https URL with no extension is typed by a HEAD request (a one-byte GET if HEAD is refused), refused when it is not a supported type, and masked in the error');

    // ---- a signed attachment URL is sent as given and masked everywhere else ----
    const signedUrl = 'https://example.com/q3/report.pdf?sig=SEKRIT-SIG-2';
    const suDry = await cli(['research', 'signed url', '--agent', 'deep-research', '--dry-run', '--attach', signedUrl], { env: srcEnv });
    assert(/report\.pdf\?\*\*\* \(url\)/.test(suDry.stdout) && !/SEKRIT/.test(suDry.stdout + suDry.stderr), suDry.stdout);
    const suJson = JSON.parse(await out(['research', 'signed url', '--agent', 'deep-research', '--dry-run', '--json', '--attach', signedUrl], { env: srcEnv }));
    assert.strictEqual(suJson.attachments[0].source, 'https://example.com/q3/report.pdf?***');
    const suRun = await cli(['research', 'signed url', '--agent', 'deep-research', '--yes', '--attach', signedUrl], { env: srcEnv });
    assert(!/SEKRIT/.test(suRun.stdout + suRun.stderr), suRun.stderr);
    assert.strictEqual(sentFor('signed url').json.input[1].uri, signedUrl, 'the real URL goes on the wire');
    const suRow = qget(srcEnv.GEMCATCH_HOME, "SELECT attachments_json FROM tasks WHERE prompt = 'signed url'");
    assert(!/SEKRIT/.test(suRow.attachments_json) && /report\.pdf\?\*\*\*/.test(suRow.attachments_json), suRow.attachments_json);
    const suFail = await cli(['research', 'signed FAIL', '--agent', 'deep-research', '--yes', '--attach', signedUrl], { env: srcEnv });
    const suFailId = qget(srcEnv.GEMCATCH_HOME, "SELECT id FROM tasks WHERE prompt = 'signed FAIL'").id;
    const suGot = await cli(['get', suFailId], { env: srcEnv }).catch((e) => e);
    assert.strictEqual(suGot.code, 1, 'a failed task exits 1');
    const suRaw = await cli(['get', suFailId, '--raw'], { env: srcEnv });
    const suErr = qget(srcEnv.GEMCATCH_HOME, 'SELECT error FROM tasks WHERE id = ?', suFailId).error;
    assert(/Could not read https:\/\/example\.com\/q3\/report\.pdf\?\*\*\*/.test(suErr), `the stored failure names the file, masked: ${suErr}`);
    assert(/report\.pdf\?\*\*\*/.test(suRaw.stdout), suRaw.stdout);
    assert(!/SEKRIT/.test(suFail.stdout + suFail.stderr + suGot.stdout + suGot.stderr + suRaw.stdout + suErr), suRaw.stdout);
    const suCite = await cli(['research', 'signed CITEURI', '--agent', 'deep-research', '--yes', '-w', '--attach', signedUrl], { env: srcEnv });
    const suCiteId = qget(srcEnv.GEMCATCH_HOME, "SELECT id FROM tasks WHERE prompt = 'signed CITEURI'").id;
    const suCiteRow = qget(srcEnv.GEMCATCH_HOME, 'SELECT result, citations FROM tasks WHERE id = ?', suCiteId);
    assert(/From https:\/\/example\.com\/q3\/report\.pdf\?\*\*\*\./.test(suCite.stdout), suCite.stdout);
    assert(!/SEKRIT/.test(suCite.stdout + suCiteRow.result + suCiteRow.citations), suCiteRow.citations);
    ok('a signed --attach URL goes on the wire as given and is masked in dry-run, JSON, the store, a report, its citations, a failure and --raw');

    // ---- ${VAR} header values: the store holds the reference, the wire the value ----
    const envEnv = { GEMCATCH_HOME: path.join(HOME, 'env-headers') };
    const envArgs = ['--mcp', 'https://mcp.example.com/mcp', '--mcp-header', 'Authorization: Bearer ${GEMCATCH_CRM_TOKEN}'];
    const envRun = await cli(['research', 'env header', '--agent', 'deep-research', '--plan', '--yes', ...envArgs], {
      env: { ...envEnv, GEMCATCH_CRM_TOKEN: 'SEKRIT-ENV-77' },
    });
    const envPlanId = planIdOf(envRun.stdout);
    assert.strictEqual(sentFor('env header').json.tools[3].headers.Authorization, 'Bearer SEKRIT-ENV-77');
    const envRow = qget(envEnv.GEMCATCH_HOME, 'SELECT tools_json FROM tasks WHERE id = ?', envPlanId);
    assert(envRow.tools_json.includes('Bearer ${GEMCATCH_CRM_TOKEN}') && !/SEKRIT/.test(envRow.tools_json), envRow.tools_json);
    await out(['watch', envPlanId], { env: envEnv });
    const bodiesBefore = bodies.length;
    const noVar = await failOf(['refine', envPlanId, 'env refine', '--yes'], { env: envEnv });
    assert(/reads \$\{GEMCATCH_CRM_TOKEN\}, which is not set/.test(oneLine(noVar)), noVar.stderr);
    assert.strictEqual(bodies.length, bodiesBefore, 'nothing is sent without the variable');
    assert.strictEqual(taskCount(envEnv.GEMCATCH_HOME), 1, 'and nothing is written');
    await cli(['refine', envPlanId, 'env refine', '--yes'], { env: { ...envEnv, GEMCATCH_CRM_TOKEN: 'SEKRIT-ENV-78' } });
    assert.strictEqual(sentFor('env refine').json.tools[3].headers.Authorization, 'Bearer SEKRIT-ENV-78', 'a later turn reads the variable again');
    const envBad = await failOf(
      ['research', 'env bad', '--agent', 'deep-research', '--yes', '--mcp', 'https://badmcp.example.com/mcp', '--mcp-header', 'Authorization: Bearer ${GEMCATCH_CRM_TOKEN}'],
      { env: { ...envEnv, GEMCATCH_CRM_TOKEN: 'SEKRIT-ENV-79' } }
    );
    assert(/MCP server unreachable/.test(envBad.stderr) && !/SEKRIT/.test(envBad.stderr), envBad.stderr);
    ok('${VAR} in an --mcp-header is read at send time, never stored, required on every turn, and scrubbed from errors');

    // ---- a file that changes between planning and sending is refused ----
    const growing = path.join(files, 'growing.csv');
    fs.writeFileSync(growing, 'a,b\n');
    const growPlan = await sources.planAttachments([growing]);
    fs.appendFileSync(growing, '1,2\n');
    for (const p of [growPlan, sources.uploadAll(growPlan)]) {
      const e = await sources.materialize(p, async () => assert.fail('nothing is uploaded')).catch((err) => err);
      assert(/growing\.csv: the file changed after it was checked/.test(e.message), e.message);
    }
    if (process.platform === 'win32') {
      assert.strictEqual((await sources.planAttachments([csv, csv.toUpperCase()])).length, 1, 'Windows paths dedupe case-insensitively');
    }
    ok('a file that changed size after planning is refused before it is read or uploaded');

    // ---- list shows a SOURCES column only when something used one ----
    const srcList = await out(['list'], { env: srcEnv });
    assert(/ SOURCES /.test(srcList.split('\n')[0]), srcList.split('\n')[0]);
    const rowOf = (text, prompt) => text.split('\n').find((l) => l.includes(prompt)) || '';
    assert(/ 3 mcp,store,2 files,charts +combined sources/.test(rowOf(srcList, 'combined sources')), rowOf(srcList, 'combined sources'));
    assert(/ no-web,file +no web with a file/.test(rowOf(srcList, 'no web with a file')), rowOf(srcList, 'no web with a file'));
    const snapList = await out(['list'], { env: snapEnv });
    assert(!/SOURCES/.test(snapList), `a store with no sources has no SOURCES column: ${snapList}`);
    ok('list shows a SOURCES column only when a listed task used one');

    // ---- batch uploads the files once and attaches them to every prompt ----
    const baEnv = { GEMCATCH_HOME: path.join(HOME, 'batch-attach') };
    const baArgs = ['batch', '-', '--agent', 'deep-research', '--yes', '--attach', csv, '--mcp', 'https://mcp.example.com/mcp'];
    const baDry = await cli([...baArgs, '--dry-run'], { env: baEnv, stdin: 'batch one\nbatch two\n' });
    assert(/sales\.csv \(upload, /.test(baDry.stdout), `a batch plans its local files as uploads: ${baDry.stdout}`);
    const baLines = baDry.stdout.trim().split('\n');
    assert(baLines[0].startsWith('Tools: ') && /Nothing submitted/.test(baLines[baLines.length - 1]), `sources first, then the cost: ${baDry.stdout}`);
    const uploadsBeforeBatch = uploads.size;
    const baRun = await cli(baArgs, { env: baEnv, stdin: 'batch one\nbatch two\n' });
    assert(!/expire at/.test(baRun.stderr), `no expiry note for a run that is not a plan: ${baRun.stderr}`);
    const baConfirm = baRun.stderr.split('\n');
    const [toolsAt, costAt] = [baConfirm.findIndex((l) => l.startsWith('Tools: ')), baConfirm.findIndex((l) => /estimated/.test(l))];
    assert(toolsAt >= 0 && toolsAt < costAt, `the confirmation has the same order: ${baRun.stderr}`);
    assert.strictEqual(uploads.size - uploadsBeforeBatch, 1, 'one upload for the whole batch');
    const batchUris = new Set();
    for (const p of ['batch one', 'batch two']) {
      sent = sentFor(p).json;
      assert.deepStrictEqual([sent.input[1].type, sent.input[1].mime_type, sent.input[1].data], ['document', 'text/csv', undefined]);
      batchUris.add(sent.input[1].uri);
      assert.strictEqual(sent.tools.length, 4);
    }
    assert.strictEqual(batchUris.size, 1, 'every prompt points at the same upload');
    const soloEnv = { GEMCATCH_HOME: path.join(HOME, 'batch-solo') };
    await cli(['batch', '-', '--agent', 'deep-research', '--yes', '--attach', csv], { env: soloEnv, stdin: 'batch solo\n' });
    assert.deepStrictEqual(sentFor('batch solo').json.input[1], { type: 'document', data: b64(csv), mime_type: 'text/csv' }, 'a one-prompt batch still goes inline');
    assert.strictEqual(
      qall(baEnv.GEMCATCH_HOME, 'SELECT attachments_json FROM tasks').filter((r) => r.attachments_json).length,
      2,
      'every row records what it attached'
    );
    ok('batch uploads its local files once and sends the same attachments and tools with every prompt');

    // ---- charts from --visualize are saved, listed, exported and digested ----
    const imgEnv = { GEMCATCH_HOME: path.join(HOME, 'images') };
    const imgRun = await cli(['research', 'CHART monthly units', '--agent', 'deep-research', '--visualize', '--yes', '-w', '-t', 'charts'], {
      env: imgEnv,
    });
    const imgId = qget(imgEnv.GEMCATCH_HOME, "SELECT id FROM tasks WHERE prompt = 'CHART monthly units'").id;
    const imgPath = path.join(imgEnv.GEMCATCH_HOME, 'images', `${imgId}-1.png`);
    assert(imgRun.stdout.startsWith(AGENT_ANSWER), 'the report text comes first, unchanged');
    assert(imgRun.stdout.includes(`\n\nImages:\n  ${imgPath}\n`), `the job output lists the image: ${imgRun.stdout}`);
    assert.strictEqual(fs.readFileSync(imgPath).toString('base64'), PNG_B64, 'the image is written byte for byte');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(imgPath)), [`${imgId}-1.png`], "the interim draft's image is not saved");
    const imgRow = qget(imgEnv.GEMCATCH_HOME, 'SELECT images_json FROM tasks WHERE id = ?', imgId);
    assert.deepStrictEqual(JSON.parse(imgRow.images_json), [imgPath], 'the store records the path');
    const imgGet = await out(['get', imgId], { env: imgEnv });
    assert.strictEqual(imgGet, imgRun.stdout, 'the cached result lists it the same way');
    const imgJson = JSON.parse(await out(['get', imgId, '--json'], { env: imgEnv }));
    assert.deepStrictEqual(imgJson.images, [imgPath]);
    const plainId = qget(srcEnv.GEMCATCH_HOME, "SELECT id FROM tasks WHERE prompt = 'mcp alone'").id;
    const plainJson = JSON.parse(await out(['get', plainId, '--json'], { env: srcEnv }));
    assert(!('images' in plainJson), 'a run without images has no images key');

    const exportDir = path.join(HOME, 'export-out');
    fs.mkdirSync(exportDir);
    await cli(['export', '-t', 'charts', '-o', path.join(exportDir, 'report.md')], { env: imgEnv });
    const md = fs.readFileSync(path.join(exportDir, 'report.md'), 'utf8');
    assert(md.includes(`![${imgId} image 1](${imgId}-1.png)`), `export links the image: ${md}`);
    assert.strictEqual(fs.readFileSync(path.join(exportDir, `${imgId}-1.png`)).toString('base64'), PNG_B64, 'and copies it next to the export');
    const exJson = JSON.parse(await out(['export', '-t', 'charts', '--format', 'json'], { env: imgEnv }));
    assert.deepStrictEqual(exJson[0].images, [imgPath], 'on stdout the export points into the data dir');
    const exMd = await out(['export', '-t', 'charts'], { env: imgEnv });
    assert(exMd.includes(`](${require('url').pathToFileURL(imgPath).href})`), `a markdown export on stdout links a file URL: ${exMd}`);

    const dig = await cli(['digest', '-t', 'charts'], { env: imgEnv });
    assert(dig.stdout.includes(`Images:\n  ${imgPath}`), `the digest lists the images it summarised: ${dig.stdout}`);
    const digId = qget(imgEnv.GEMCATCH_HOME, "SELECT id FROM tasks WHERE tag = 'charts-digest'").id;
    await cli(['rm', digId], { env: imgEnv });
    assert(fs.existsSync(imgPath), "removing the digest leaves its sources' images alone");
    // A file that can't be deleted is a note, not a failed rm.
    const stuck = path.join(imgEnv.GEMCATCH_HOME, 'images', `${imgId}-2.png`);
    fs.mkdirSync(stuck);
    const imgDb = new Database(path.join(imgEnv.GEMCATCH_HOME, 'tasks.db'));
    imgDb.prepare('UPDATE tasks SET images_json = ? WHERE id = ?').run(JSON.stringify([imgPath, stuck]), imgId);
    imgDb.close();
    const rmImg = await cli(['rm', imgId], { env: imgEnv });
    assert(!fs.existsSync(imgPath), 'removing the task removes its images');
    assert(/Note: could not delete .*-2\.png/.test(rmImg.stderr) && /Removed 1 task/.test(rmImg.stdout), rmImg.stderr + rmImg.stdout);
    ok('--visualize charts are saved as <id>-<n>.png, listed in the output, the store, export and digest, and removed with the task');

    await cli(['research', 'JPEGCHART units', '--agent', 'deep-research', '--visualize', '--yes', '-w'], { env: imgEnv });
    const jpgRow = qget(imgEnv.GEMCATCH_HOME, "SELECT id, images_json FROM tasks WHERE prompt = 'JPEGCHART units'");
    const jpgPath = JSON.parse(jpgRow.images_json)[0];
    assert.strictEqual(path.basename(jpgPath), `${jpgRow.id}-1.jpg`, 'a JPEG chart is saved as .jpg');
    if (process.platform !== 'win32') {
      const mode = (p) => fs.statSync(p).mode & 0o777;
      assert.strictEqual(mode(imgEnv.GEMCATCH_HOME), 0o700, 'the data directory is private');
      assert.strictEqual(mode(path.join(imgEnv.GEMCATCH_HOME, 'tasks.db')), 0o600, 'and so is the store');
      assert.strictEqual(mode(path.dirname(jpgPath)), 0o700, 'and the images directory');
      assert.strictEqual(mode(jpgPath), 0o600, 'and each image');
    }
    const pruned = await cli(['prune', '--days', '0'], { env: imgEnv });
    assert(/Pruned/.test(pruned.stdout) && !fs.existsSync(jpgPath), `prune deletes the images of what it prunes: ${pruned.stdout}`);
    ok('a JPEG chart is saved as .jpg, the data directory, store and images are private on POSIX, and prune removes images');

    // ---- a 0.5.0 store migrates in place ----
    const v050 = path.join(HOME, 'v050');
    fs.mkdirSync(v050, { recursive: true });
    const v050Db = new Database(path.join(v050, 'tasks.db'));
    v050Db.exec(
      "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', " +
        'result TEXT, created_at INTEGER, model TEXT, system_instruction TEXT, tag TEXT, error TEXT, usage TEXT, ' +
        "updated_at INTEGER, agent TEXT, citations TEXT, collaborative_planning INTEGER, previous_interaction_id TEXT, " +
        "kind TEXT DEFAULT 'task', parent_id TEXT)"
    );
    v050Db
      .prepare('INSERT INTO tasks (id, prompt, status, result, created_at, agent, kind, collaborative_planning, interaction_id) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('pre06001', 'a 0.5.0 plan', 'completed', PLAN_TEXT, 100, 'deep-research-preview-04-2026', 'plan', 1, 'int_old_plan');
    v050Db
      .prepare('INSERT INTO tasks (id, prompt, status, result, created_at, model) VALUES (?,?,?,?,?,?)')
      .run('pre06002', 'a 0.5.0 model row', 'completed', 'old answer', 200, 'gemini-3.5-flash-lite');
    v050Db.close();
    const v050Rows = JSON.parse(await out(['list', '--json'], { env: { GEMCATCH_HOME: v050 } }));
    assert.strictEqual(v050Rows.length, 2, 'every 0.5.0 row survives');
    for (const r of v050Rows) {
      for (const col of ['tools_json', 'attachments_json', 'visualization', 'images_json']) {
        assert.strictEqual(r[col], null, `${col} is NULL on an old row`);
      }
    }
    assert.strictEqual((await out(['get', 'pre06002'], { env: { GEMCATCH_HOME: v050 } })).trim(), 'old answer');
    const v050Dry = JSON.parse(await out(['approve', 'pre06001', '--dry-run', '--json'], { env: { GEMCATCH_HOME: v050 } }));
    assert(!('tools' in v050Dry) && !('visualization' in v050Dry), 'an old plan continues with no tools field');
    ok('a v0.5.0 tasks.db migrates to 0.6.0: new columns NULL, old rows behave as before');

    for (const p of [big, one, late, pdfHalf, csvHalf, tinyPdf, bigPdf, brokenPdf]) fs.rmSync(p, { force: true });

    // ======================================================================
    // Gemini 4 Hydrogen, Office/OpenDocument slicing, model --attach, followup (0.7.0)
    // ======================================================================

    // ---- All 10 Office & OpenDocument extensions resolve with official MIMEs ----
    const expectedOffice = {
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.doc': 'application/msword',
      '.dotx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
      '.odt': 'application/vnd.oasis.opendocument.text',
      '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.ppt': 'application/vnd.ms-powerpoint',
      '.odp': 'application/vnd.oasis.opendocument.presentation',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.xls': 'application/vnd.ms-excel',
      '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
    };
    const officeFiles = {};
    for (const [ext, mime] of Object.entries(expectedOffice)) {
      const fp = path.join(files, `sample${ext}`);
      fs.writeFileSync(fp, `fake-${ext}`);
      officeFiles[ext] = fp;
      assert.deepStrictEqual(sources.MIME_BY_EXT[ext], ['document', mime], `MIME_BY_EXT for ${ext}`);
      const planned = await sources.planAttachments([fp]);
      assert.strictEqual(planned[0].type, 'document');
      assert.strictEqual(planned[0].mime_type, mime);
      assert.strictEqual(planned[0].via, 'inline');
    }
    const pptxUrlPlan = await sources.planAttachments(['https://example.com/deck'], headWith(expectedOffice['.pptx']));
    assert.strictEqual(pptxUrlPlan[0].mime_type, expectedOffice['.pptx']);
    ok('all 10 Office and OpenDocument extensions map to official MIME types as document');

    // ---- Model-run --attach + slicing + thinking_level (worked example) ----
    const v07Env = { GEMCATCH_HOME: path.join(HOME, 'v070'), GEMCATCH_MODEL: '' };
    const q4Deck = officeFiles['.pptx'];
    const deckDry = await out(
      ['research', 'Summarize deck risks', '--attach', q4Deck, '--pages', '1-10', '--thinking-level', 'high', '--dry-run'],
      { env: v07Env }
    );
    assert(
      /Attachments: .*sample\.pptx \(inline, 1 KB, pages 1-10\)/.test(deckDry) &&
        /Would submit to gemini-helium \(thinking: high\)/.test(deckDry),
      deckDry
    );
    assert.strictEqual(taskCount(v07Env.GEMCATCH_HOME), 0, 'model dry-run writes nothing');

    const deckDryJson = JSON.parse(
      await out(
        ['research', 'Summarize deck risks', '--attach', q4Deck, '--pages', '1-10', '--thinking-level', 'high', '--dry-run', '--json'],
        { env: v07Env }
      )
    );
    assert.strictEqual(deckDryJson.model, 'gemini-helium');
    assert.strictEqual(deckDryJson.thinking_level, 'high');
    assert.deepStrictEqual(deckDryJson.attachments[0].processing, {
      type: 'static',
      page_options: { start_page: 1, end_page: 10 },
    });

    const deckRun = await cli(
      ['research', 'Summarize deck risks', '--attach', q4Deck, '--pages', '1-10', '--thinking-level', 'high'],
      { env: v07Env }
    );
    const deckId = idOf(deckRun.stdout);
    assert(deckId, `model-run --attach should submit: ${deckRun.stdout}`);
    sent = sentFor('Summarize deck risks').json;
    assert.deepStrictEqual(sent, {
      model: 'gemini-helium',
      input: [
        { type: 'text', text: 'Summarize deck risks' },
        {
          type: 'document',
          data: b64(q4Deck),
          mime_type: expectedOffice['.pptx'],
          processing: { type: 'static', page_options: { start_page: 1, end_page: 10 } },
        },
      ],
      background: true,
      generation_config: { thinking_level: 'high' },
    });
    const deckRow = qget(v07Env.GEMCATCH_HOME, 'SELECT model, agent, thinking_level, attachments_json FROM tasks WHERE id = ?', deckId);
    assert.strictEqual(deckRow.model, 'gemini-helium');
    assert.strictEqual(deckRow.agent, null);
    assert.strictEqual(deckRow.thinking_level, 'high');
    assert.deepStrictEqual(JSON.parse(deckRow.attachments_json)[0].processing, {
      type: 'static',
      page_options: { start_page: 1, end_page: 10 },
    });

    // Multi-attachment positional slicing + spreadsheet slicing + large Office upload on model run
    const sheetXlsx = officeFiles['.xlsx'];
    const bigDocx = sized('big-contract.docx', sources.INLINE_LIMIT);
    await cli(
      [
        'research', 'multi slice model',
        '--attach', q4Deck, '--pages', '3',
        '--attach', sheetXlsx, '--sheet', '2', '--cells', 'a1:z99',
        '--attach', bigDocx, '--pages', '2-5',
      ],
      { env: v07Env }
    );
    sent = sentFor('multi slice model').json;
    assert.strictEqual(sent.model, 'gemini-helium');
    assert.deepStrictEqual(sent.input[1].processing, { type: 'static', page_options: { start_page: 3, end_page: 3 } });
    assert.deepStrictEqual(sent.input[2].processing, {
      type: 'static',
      spreadsheet_options: { sheet_index: 2, visible_cells: 'A1:Z99' },
    });
    assert(sent.input[3].uri && !sent.input[3].data, 'oversized .docx goes via Files API on model run');
    assert.strictEqual(sent.input[3].mime_type, expectedOffice['.docx']);
    assert.deepStrictEqual(sent.input[3].processing, { type: 'static', page_options: { start_page: 2, end_page: 5 } });
    fs.rmSync(bigDocx, { force: true });

    // Leading slice on a single --attach works, and model batch uploads --attach once + sends thinking_level
    await cli(['research', 'leading slice', '--pages', '2-4', '--attach', officeFiles['.odp']], { env: v07Env });
    assert.deepStrictEqual(sentFor('leading slice').json.input[1].processing, {
      type: 'static',
      page_options: { start_page: 2, end_page: 4 },
    });
    const mBatchUploadsBefore = uploads.size;
    await cli(
      ['batch', '-', '--attach', sheetXlsx, '--sheet', '1', '--cells', 'B2:D10', '--thinking-level', 'medium', '-t', 'mbatch'],
      { env: v07Env, stdin: 'mbatch one\nmbatch two\n' }
    );
    assert.strictEqual(uploads.size - mBatchUploadsBefore, 1, 'model batch uploads once');
    for (const p of ['mbatch one', 'mbatch two']) {
      sent = sentFor(p).json;
      assert.strictEqual(sent.model, 'gemini-helium');
      assert.deepStrictEqual(sent.generation_config, { thinking_level: 'medium' });
      assert.deepStrictEqual(sent.input[1].processing, {
        type: 'static',
        spreadsheet_options: { sheet_index: 1, visible_cells: 'B2:D10' },
      });
    }
    ok('model-run --attach (inline, upload, batch), positional slicing, and thinking_level serialize accurately');

    // ---- Slicing and thinking_level validation errors ----
    const smallPdf = path.join(files, 'tiny-slice.pdf');
    fs.writeFileSync(smallPdf, '%PDF-1.4');
    const sliceErrs = [
      [['--attach', smallPdf, '--cells', 'A1:Z99'], /--cells applies only to spreadsheets/],
      [['--attach', smallPdf, '--sheet', '1'], /--sheet applies only to spreadsheets/],
      [['--attach', csv, '--cells', 'A1:B2'], /--cells applies only to spreadsheets/],
      [['--attach', sheetXlsx, '--pages', '1-5'], /--pages applies only to PDF, Word, or presentation documents/],
      [['--attach', officeFiles['.ods'], '--pages', '1-2'], /--pages applies only to PDF, Word, or presentation documents/],
      [['--attach', png, '--pages', '1-2'], /--pages applies only to PDF, Word, or presentation documents/],
      [['--pages', '1-5'], /--pages needs --attach/],
      [['--sheet', '1'], /--sheet needs --attach/],
      [['--cells', 'A1:B2'], /--cells needs --attach/],
      [['--attach', smallPdf, '--pages', '0-5'], /positive integers/],
      [['--attach', smallPdf, '--pages', '5-2'], /end page \(2\) must be >= start page \(5\)/],
      [['--attach', smallPdf, '--pages', 'abc'], /--pages needs <start-end>/],
      [['--attach', sheetXlsx, '--sheet', '0'], /positive 1-indexed integer/],
      [['--attach', sheetXlsx, '--sheet', 'abc'], /positive 1-indexed integer/],
      [['--attach', sheetXlsx, '--cells', '1A'], /A1 cell or range/],
      [['--attach', sheetXlsx, '--cells', 'Z1:A1'], /inverted/],
      [['--pages', '1-2', '--attach', smallPdf, '--attach', q4Deck], /applies to the --attach before it/],
      [['--attach', smallPdf, '--pages', '1-2', '--pages', '3-4'], /given twice/],
      [['-m', 'gemini-4-hydrogen', '--thinking-level', 'minimal'], /minimal is not supported on gemini-4-hydrogen/],
      [['-m', 'gemini-4-carbon', '--thinking-level', 'minimal'], /minimal is not supported on gemini-4-carbon/],
      [['-m', 'gemini-3.8-flash', '--thinking-level', 'minimal'], /minimal is not supported on gemini-3\.8-flash/],
      [['--agent', 'deep-research', '--yes', '--thinking-level', 'high'], /--thinking-level applies to model runs/],
      [['--thinking-level', 'ultra'], /invalid/],
    ];
    const v07BadEnv = { GEMCATCH_HOME: path.join(HOME, 'v070-bad'), GEMCATCH_MODEL: '' };
    for (const [args, re] of sliceErrs) {
      const e = await failOf(['research', 'bad slice', ...args], { env: v07BadEnv });
      assert(re.test(e.stderr), `${args.join(' ')}: ${e.stderr}`);
    }
    assert.strictEqual(taskCount(v07BadEnv.GEMCATCH_HOME), 0, 'validation errors write zero rows');
    // minimal IS accepted on 3.x models
    await cli(['research', 'minimal 3x', '-m', 'gemini-3.5-flash-lite', '--thinking-level', 'minimal'], { env: v07Env });
    assert.deepStrictEqual(sentFor('minimal 3x').json.generation_config, { thinking_level: 'minimal' });
    ok('incompatible slices, malformed ranges, and invalid thinking_level combinations fail cleanly');

    // ---- v0.6.0 -> 0.7.0 DB migration ----
    const v060 = path.join(HOME, 'v060');
    fs.mkdirSync(v060, { recursive: true });
    const v060Db = new Database(path.join(v060, 'tasks.db'));
    v060Db.exec(
      "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', " +
        'result TEXT, created_at INTEGER, model TEXT, system_instruction TEXT, tag TEXT, error TEXT, usage TEXT, ' +
        'updated_at INTEGER, agent TEXT, citations TEXT, collaborative_planning INTEGER, previous_interaction_id TEXT, ' +
        "kind TEXT DEFAULT 'task', parent_id TEXT, tools_json TEXT, attachments_json TEXT, visualization TEXT, images_json TEXT)"
    );
    v060Db
      .prepare('INSERT INTO tasks (id, prompt, interaction_id, status, result, created_at, model, kind) VALUES (?,?,?,?,?,?,?,?)')
      .run('pre07001', 'a 0.6.0 model task', 'int_legacy_m', 'completed', '0.6 answer', 100, 'gemini-3.5-flash-lite', 'task');
    v060Db
      .prepare('INSERT INTO tasks (id, prompt, interaction_id, status, result, created_at, agent, kind) VALUES (?,?,?,?,?,?,?,?)')
      .run('pre07002', 'a 0.6.0 agent report', 'int_legacy_r', 'completed', '0.6 report', 200, 'deep-research-preview-04-2026', 'report');
    v060Db.close();
    // Put matching interactions on the mock server so followup works against migrated rows.
    interactions.set('int_legacy_m', { status: 'completed', pollsLeft: 0, text: '0.6 answer', model: 'gemini-3.5-flash-lite' });
    interactions.set('int_legacy_r', { status: 'completed', pollsLeft: 0, text: '0.6 report', agent: 'deep-research-preview-04-2026' });
    const v060Rows = JSON.parse(await out(['list', '--json'], { env: { GEMCATCH_HOME: v060 } }));
    assert.strictEqual(v060Rows.length, 2, 'every 0.6.0 row survives');
    for (const r of v060Rows) assert.strictEqual(r.thinking_level, null, 'migrated rows default thinking_level to null');
    const v060Fu = JSON.parse(await out(['followup', 'pre07001', 'migrate followup', '--json'], { env: { GEMCATCH_HOME: v060 } }));
    assert.strictEqual(v060Fu.kind, 'followup');
    assert.strictEqual(sentFor('migrate followup').json.model, 'gemini-3.5-flash-lite', 'followup on migrated task defaults to parent model');
    ok('a v0.6.0 tasks.db migrates to 0.7.0 adding thinking_level without losing rows');

    // ---- gemcatch followup: reports, tasks, plans, expiry, list & export ordering ----
    const fuEnv = { GEMCATCH_HOME: path.join(HOME, 'followup'), GEMCATCH_MODEL: '' };
    const fuPlanRun = await cli(
      ['research', 'EU vs UK AI rules', '--agent', 'deep-research', '--plan', '--yes', '-t', 'fu'],
      { env: fuEnv }
    );
    const fuPlanId = planIdOf(fuPlanRun.stdout);
    await out(['watch', fuPlanId], { env: fuEnv });

    // Unapproved plan is rejected
    const fuUnapproved = await failOf(['followup', fuPlanId, 'should reject'], { env: fuEnv });
    assert(/has not been approved yet/.test(fuUnapproved.stderr), fuUnapproved.stderr);

    // Approve plan -> completed report
    const fuApprove = await cli(['approve', fuPlanId, '--yes'], { env: fuEnv });
    const fuReportId = approveIdOf(fuApprove.stdout);
    // In-progress report is rejected
    const fuInProg = await failOf(['followup', fuReportId, 'too early'], { env: fuEnv });
    assert(/has not completed yet/.test(fuInProg.stderr), fuInProg.stderr);
    await out(['watch', fuReportId], { env: fuEnv });

    // Dry-run on completed report
    const fuDry = await out(['followup', fuReportId, 'Focus only on EMEA margins', '--thinking-level', 'xhigh', '--dry-run'], { env: fuEnv });
    assert(/Would submit follow-up on .* to gemini-helium \(thinking: xhigh\)/.test(fuDry), fuDry);
    const fuDryJson = JSON.parse(
      await out(['followup', fuReportId, 'Focus only on EMEA margins', '--dry-run', '--json'], { env: fuEnv })
    );
    assert.strictEqual(fuDryJson.kind, 'followup');
    assert.strictEqual(fuDryJson.parent_id, fuReportId);
    assert.strictEqual(fuDryJson.model, 'gemini-helium');

    // Follow-up directly on report (no -m -> defaults to gemini-helium since report has no model)
    const fu1Run = await cli(['followup', fuReportId, 'Focus only on EMEA margins', '-w'], { env: fuEnv });
    assert.strictEqual(fu1Run.stdout.trim(), ANSWER);
    const fu1Row = qget(fuEnv.GEMCATCH_HOME, "SELECT * FROM tasks WHERE prompt = 'Focus only on EMEA margins'");
    const repRow = qget(fuEnv.GEMCATCH_HOME, 'SELECT * FROM tasks WHERE id = ?', fuReportId);
    assert.strictEqual(fu1Row.kind, 'followup');
    assert.strictEqual(fu1Row.parent_id, fuReportId);
    assert.strictEqual(fu1Row.previous_interaction_id, repRow.interaction_id);
    assert.strictEqual(fu1Row.model, 'gemini-helium');
    assert.strictEqual(fu1Row.agent, null);
    assert.strictEqual(fu1Row.tag, 'fu');
    sent = sentFor('Focus only on EMEA margins').json;
    assert.deepStrictEqual(sent, {
      model: 'gemini-helium',
      input: 'Focus only on EMEA margins',
      background: true,
      previous_interaction_id: repRow.interaction_id,
    });

    // Unrelated task in the middle (to verify chain ordering groups followups under parent in export)
    const midTask = await submit('Unrelated middle question', ['-t', 'fu', '-m', 'gemini-3.8-flash'], { env: fuEnv });
    await out(['watch', midTask], { env: fuEnv });

    // Follow-up via approved plan id routes to its approved report + explicit -m & --thinking-level
    const fu2Run = await cli(
      ['followup', fuPlanId, 'Compare fines by country', '-m', 'gemini-4-neon', '--thinking-level', 'xhigh', '-w', '--json'],
      { env: fuEnv }
    );
    const fu2Json = JSON.parse(fu2Run.stdout);
    const fu2Row = qget(fuEnv.GEMCATCH_HOME, 'SELECT * FROM tasks WHERE id = ?', fu2Json.id);
    assert.strictEqual(fu2Row.parent_id, fuReportId, 'approved plan id routes to its approved report');
    assert.strictEqual(fu2Row.model, 'gemini-4-neon');
    assert.strictEqual(fu2Row.thinking_level, 'xhigh');
    assert.deepStrictEqual(sentFor('Compare fines by country').json.generation_config, { thinking_level: 'xhigh' });

    // Follow-up on a model task defaults to parent.model (gemini-3.8-flash)
    const fu3 = JSON.parse(await out(['followup', midTask, 'Follow up on middle task', '--json'], { env: fuEnv }));
    await out(['watch', fu3.id], { env: fuEnv });
    assert.strictEqual(sentFor('Follow up on middle task').json.model, 'gemini-3.8-flash');

    // list indentation and aligned KIND column for followup
    const fuList = await out(['list'], { env: fuEnv });
    const fuLines = fuList.trim().split('\n');
    const fuLine = (tid) => fuLines.find((l) => l.startsWith(tid));
    assert(/\bfollowup\b/.test(fuLine(fu1Row.id)) && /└─ Focus only on EMEA margins/.test(fuLine(fu1Row.id)), fuList);
    assert(/\bfollowup\b/.test(fuLine(fu3.id)) && /└─ Follow up on middle task/.test(fuLine(fu3.id)), fuList);
    assert(
      fuLines.indexOf(fuLine(fuReportId)) < fuLines.indexOf(fuLine(fu1Row.id)) &&
        fuLines.indexOf(fuLine(fu1Row.id)) < fuLines.indexOf(fuLine(fu2Row.id)),
      `list orders followups under their parent report:\n${fuList}`
    );

    // export groups followups directly after their parent in chain order
    const fuExportMd = await out(['export', '--tag', 'fu'], { env: fuEnv });
    assert(!fuExportMd.includes('Research plan:'), 'export omits plans by default');
    const repPos = fuExportMd.indexOf(fuReportId);
    const fu1Pos = fuExportMd.indexOf(fu1Row.id);
    const fu2Pos = fuExportMd.indexOf(fu2Row.id);
    const midPos = fuExportMd.indexOf(midTask);
    const fu3Pos = fuExportMd.indexOf(fu3.id);
    assert(repPos >= 0 && repPos < fu1Pos && fu1Pos < fu2Pos && fu2Pos < midPos && midPos < fu3Pos, `export keeps followups grouped under parent:\n${fuExportMd}`);
    assert(/· followup ·/.test(fuExportMd), 'export labels followup sections');
    const fuExportJson = JSON.parse(await out(['export', '--tag', 'fu', '--format', 'json'], { env: fuEnv }));
    assert.deepStrictEqual(
      fuExportJson.map((r) => [r.id, r.kind]),
      [
        [fuReportId, 'report'],
        [fu1Row.id, 'followup'],
        [fu2Row.id, 'followup'],
        [midTask, 'task'],
        [fu3.id, 'followup'],
      ]
    );

    // Multiple approved reports under one plan: rejected clearly
    await cli(['approve', fuPlanId, '--yes'], { env: fuEnv });
    const fuMulti = await failOf(['followup', fuPlanId, 'ambiguous plan'], { env: fuEnv });
    assert(/2 approved reports/.test(fuMulti.stderr), fuMulti.stderr);

    // Expired 404 rows: both locally retired and late server 404
    const fuExEnv = { GEMCATCH_HOME: path.join(HOME, 'followup-expired') };
    const fuExLocal = await submit('SLOW will expire', [], { env: fuExEnv });
    interactions.delete(qget(fuExEnv.GEMCATCH_HOME, 'SELECT interaction_id FROM tasks WHERE id = ?', fuExLocal).interaction_id);
    await cliTimeout(['daemon', '-i', '0.05', '--exit-when-idle', '--json'], { env: fuExEnv }, 15000);
    const fuEx1 = await failOf(['followup', fuExLocal, 'after local 404'], { env: fuExEnv });
    assert(/dropped server-side/.test(fuEx1.stderr) && /55 days on paid/.test(fuEx1.stderr), fuEx1.stderr);

    const fuExLate = await submit('completed then vanishes', [], { env: fuExEnv });
    await out(['watch', fuExLate], { env: fuExEnv });
    interactions.delete(qget(fuExEnv.GEMCATCH_HOME, 'SELECT interaction_id FROM tasks WHERE id = ?', fuExLate).interaction_id);
    const fuEx2 = await failOf(['followup', fuExLate, 'after late 404'], { env: fuExEnv });
    assert(/gone server-side/.test(fuEx2.stderr) && /55 days on paid/.test(fuEx2.stderr), fuEx2.stderr);

    // Empty instruction rejected
    const fuEmpty = await failOf(['followup', fu1Row.id, '   '], { env: fuEnv });
    assert(/provide an instruction/.test(fuEmpty.stderr), fuEmpty.stderr);
    ok('followup chains onto completed tasks/reports, rejects unapproved plans and 404 rows, and keeps list/export chain order');

    // ======================================================================
    // Gemini 4 Long Decode, queued, requires_continuation, continue (0.8.0)
    // ======================================================================

    const ldEnv = { GEMCATCH_HOME: path.join(HOME, 'long-decode'), GEMCATCH_MODEL: '' };

    // Worked example: queued -> in_progress -> completed across 3 model_output steps
    const ldWork = await cli(
      ['research', 'QUEUED MULTIHOP Write proof', '--max-output-tokens', '262144', '-w'],
      { env: ldEnv }
    );
    assert.strictEqual(ldWork.stdout.trim(), 'hop1-hop2-hop3', 'all three model_output hops join completely');
    assert(/exceeds 65536 and triggers multi-hop Long Decode/.test(ldWork.stderr), `Long Decode note on stderr: ${ldWork.stderr}`);
    assert(/queued/.test(ldWork.stderr) && /in_progress/.test(ldWork.stderr) && /completed/.test(ldWork.stderr), `watch polls queued -> in_progress -> completed: ${ldWork.stderr}`);
    assert.deepStrictEqual(sentFor('QUEUED MULTIHOP Write proof').json.generation_config, { max_output_tokens: 262144 });
    const ldWorkRow = qget(ldEnv.GEMCATCH_HOME, "SELECT id, max_output_tokens, result FROM tasks WHERE prompt = 'QUEUED MULTIHOP Write proof'");
    assert.strictEqual(ldWorkRow.max_output_tokens, 262144);
    assert.strictEqual(ldWorkRow.result, 'hop1-hop2-hop3');
    const hitsBeforeCache = getHits;
    assert.strictEqual((await out(['get', ldWorkRow.id], { env: ldEnv })).trim(), 'hop1-hop2-hop3');
    assert.strictEqual(getHits, hitsBeforeCache, 'completed Long Decode result served from SQLite cache');

    // Deep Research agent isolation over REST even when GET omits `agent` field
    const isoRun = await cli(['research', 'OMITAGENT report', '--agent', 'deep-research', '--yes', '-w'], { env: ldEnv });
    assert(isoRun.stdout.includes(AGENT_ANSWER), isoRun.stdout);
    assert(!isoRun.stdout.includes('Interim'), 'interim draft still excluded when response omits agent');
    ok('Long Decode worked example polls queued -> in_progress -> completed across 3 hops; agent final-step isolation preserved');

    // --max-output-tokens on research, batch, followup + --dry-run + merging with --thinking-level
    const dryLow = await cli(['research', 'within 64k', '--max-output-tokens', '32768', '--dry-run'], { env: ldEnv });
    assert(/max_output_tokens: 32768/.test(dryLow.stdout), dryLow.stdout);
    assert(!/exceeds 65536/.test(dryLow.stderr), 'no Long Decode warning at <= 65536');
    const dryHigh = await cli(
      ['research', 'over 64k', '--thinking-level', 'high', '--max-output-tokens', '262144', '--dry-run', '--json'],
      { env: ldEnv }
    );
    assert(/exceeds 65536/.test(dryHigh.stderr), 'Long Decode warning on > 65536 dry-run');
    const dryHighJson = JSON.parse(dryHigh.stdout);
    assert.strictEqual(dryHighJson.thinking_level, 'high');
    assert.strictEqual(dryHighJson.max_output_tokens, 262144);

    await cli(['research', 'merged gen config', '--thinking-level', 'high', '--max-output-tokens', '131072'], { env: ldEnv });
    assert.deepStrictEqual(sentFor('merged gen config').json.generation_config, {
      thinking_level: 'high',
      max_output_tokens: 131072,
    });

    const ldBatchDry = await cli(['batch', '-', '--max-output-tokens', '131072', '--dry-run', '--json'], {
      env: ldEnv,
      stdin: 'ld batch one\nld batch two\n',
    });
    assert.strictEqual(JSON.parse(ldBatchDry.stdout).max_output_tokens, 131072);
    assert(/exceeds 65536/.test(ldBatchDry.stderr));
    await cli(['batch', '-', '--max-output-tokens', '131072', '-t', 'ldb'], {
      env: ldEnv,
      stdin: 'ld batch one\nld batch two\n',
    });
    for (const p of ['ld batch one', 'ld batch two']) {
      assert.deepStrictEqual(sentFor(p).json.generation_config, { max_output_tokens: 131072 });
      assert.strictEqual(qget(ldEnv.GEMCATCH_HOME, 'SELECT max_output_tokens FROM tasks WHERE prompt = ?', p).max_output_tokens, 131072);
    }

    const ldFuDry = await cli(
      ['followup', ldWorkRow.id, 'extend section 2', '--max-output-tokens', '131072', '--dry-run', '--json'],
      { env: ldEnv }
    );
    assert.strictEqual(JSON.parse(ldFuDry.stdout).max_output_tokens, 131072);
    await cli(['followup', ldWorkRow.id, 'extend section 2', '--thinking-level', 'medium', '--max-output-tokens', '131072'], {
      env: ldEnv,
    });
    assert.deepStrictEqual(sentFor('extend section 2').json.generation_config, {
      thinking_level: 'medium',
      max_output_tokens: 131072,
    });

    // Validation errors on research, batch, followup write zero rows
    const ldBadEnv = { GEMCATCH_HOME: path.join(HOME, 'ld-bad'), GEMCATCH_MODEL: '' };
    for (const badArgs of [
      ['research', 'x', '--max-output-tokens', '0'],
      ['research', 'x', '--max-output-tokens', '1048577'],
      ['research', 'x', '--max-output-tokens', '12.5'],
      ['research', 'x', '--max-output-tokens', 'abc'],
      ['research', 'x', '--agent', 'deep-research', '--yes', '--max-output-tokens', '65536'],
      ['batch', '-', '--agent', 'deep-research', '--yes', '--max-output-tokens', '65536'],
      ['followup', ldWorkRow.id, 'ask', '--max-output-tokens', '0'],
    ]) {
      const e = await failOf(badArgs, { env: badArgs[0] === 'followup' ? ldEnv : ldBadEnv, stdin: 'q\n' });
      assert(/--max-output-tokens/.test(e.stderr), `${badArgs.join(' ')}: ${e.stderr}`);
    }
    assert.strictEqual(taskCount(ldBadEnv.GEMCATCH_HOME), 0, 'bad --max-output-tokens writes zero rows');
    ok('--max-output-tokens wires through research, batch, followup, --dry-run, and generation_config validation');

    // queued polling via status, sync, and daemon --exit-when-idle
    const qEnv = { GEMCATCH_HOME: path.join(HOME, 'queued-flow'), GEMCATCH_MODEL: '' };
    const q1 = JSON.parse(await out(['research', 'QUEUED status check', '--json'], { env: qEnv }));
    assert.strictEqual(q1.status, 'queued', 'submit captures queued status');
    assert(/queued/.test(await out(['status', q1.id], { env: qEnv })), 'status polls queued');
    const qSync = JSON.parse(await out(['sync', '--json'], { env: qEnv }));
    assert.strictEqual(qSync.refreshed[0].id, q1.id, 'sync includes queued tasks');
    const qDaemon = await cliTimeout(['daemon', '-i', '0.03', '--exit-when-idle', '--json'], { env: qEnv }, 15000);
    assert.strictEqual(qDaemon.timedOut, false);
    assert.strictEqual(qget(qEnv.GEMCATCH_HOME, 'SELECT status FROM tasks WHERE id = ?', q1.id).status, 'completed');
    ok('queued tasks stay active across status, sync, and daemon --exit-when-idle');

    // requires_continuation, continuation_token, and gemcatch continue
    const rcEnv = { GEMCATCH_HOME: path.join(HOME, 'req-cont'), GEMCATCH_MODEL: '' };
    const rcRun = await cli(
      [
        'research', 'REQCONT long derivation', '-m', 'gemini-4-carbon', '-s', 'be rigorous',
        '--thinking-level', 'high', '--max-output-tokens', '262144', '-t', 'proofs',
      ],
      { env: rcEnv }
    );
    const rcId = idOf(rcRun.stdout);
    // Watch stops cleanly on requires_continuation (surfaces partial text + continue hint, exit 0)
    const rcWatch = await cli(['watch', rcId, '-i', '0.02'], { env: rcEnv });
    assert.strictEqual(rcWatch.code, 0, 'watch on requires_continuation is not a failure');
    assert.strictEqual(rcWatch.stdout.trim(), 'hop1-');
    assert(/requires_continuation/.test(rcWatch.stderr) && new RegExp(`gemcatch continue ${rcId}`).test(rcWatch.stderr), rcWatch.stderr);
    const rcRow = qget(rcEnv.GEMCATCH_HOME, 'SELECT * FROM tasks WHERE id = ?', rcId);
    assert.strictEqual(rcRow.status, 'requires_continuation');
    assert.strictEqual(rcRow.result, 'hop1-');
    assert.strictEqual(rcRow.error, null, 'requires_continuation must not store text in error');
    assert.strictEqual(rcRow.continuation_token, `ct_${rcRow.interaction_id}`);

    // sync skips requires_continuation; daemon --exit-when-idle converges; get surfaces clear status
    assert.strictEqual((await out(['sync'], { env: rcEnv })).trim(), 'Nothing in flight.');
    const rcDaemon = await cliTimeout(['daemon', '-i', '0.02', '--exit-when-idle'], { env: rcEnv }, 10000);
    assert.strictEqual(rcDaemon.timedOut, false);
    const rcGetJson = JSON.parse(await out(['get', rcId, '--json'], { env: rcEnv }));
    assert.strictEqual(rcGetJson.status, 'requires_continuation');
    assert.strictEqual(rcGetJson.result, 'hop1-');
    assert.strictEqual(rcGetJson.continuation_token, `ct_${rcRow.interaction_id}`);
    assert.strictEqual(rcGetJson.continue, `gemcatch continue ${rcId}`);
    const rcFuBlocked = await failOf(['followup', rcId, 'too soon'], { env: rcEnv });
    assert(new RegExp(`gemcatch continue ${rcId}`).test(rcFuBlocked.stderr), rcFuBlocked.stderr);

    // continue --dry-run, then continue (fire-and-forget -> daemon -> combined result + export + list + stats)
    const rcDry = JSON.parse(await out(['continue', rcId, '--dry-run', '--json'], { env: rcEnv }));
    assert.strictEqual(rcDry.kind, 'continuation');
    assert.strictEqual(rcDry.model, 'gemini-4-carbon');
    assert.strictEqual(rcDry.thinking_level, 'high');
    assert.strictEqual(rcDry.max_output_tokens, 262144);
    assert.strictEqual(rcDry.previous_interaction_id, rcRow.interaction_id);
    assert.strictEqual(rcDry.continuation_token, rcRow.continuation_token);

    const rcCont = JSON.parse(await out(['continue', rcId, '--json'], { env: rcEnv }));
    assert.strictEqual(rcCont.kind, 'continuation');
    assert.strictEqual(rcCont.parent_id, rcId);
    const contCreate = JSON.parse(bodies[bodies.length - 1]);
    assert.strictEqual(contCreate.input, undefined, 'continuation hop omits input');
    assert.strictEqual(contCreate.previous_interaction_id, rcRow.interaction_id);
    assert.strictEqual(contCreate.continuation_token, rcRow.continuation_token);
    assert.strictEqual(contCreate.model, 'gemini-4-carbon');
    assert.strictEqual(contCreate.system_instruction, 'be rigorous');
    assert.deepStrictEqual(contCreate.generation_config, { thinking_level: 'high', max_output_tokens: 262144 });

    await cliTimeout(['daemon', '-i', '0.02', '--exit-when-idle'], { env: rcEnv }, 10000);
    assert.strictEqual((await out(['get', rcCont.id], { env: rcEnv })).trim(), 'hop1-hop2', 'combined result across hops');
    const rcExport = await out(['export', '-t', 'proofs'], { env: rcEnv });
    assert(rcExport.includes('hop1-hop2') && !rcExport.includes(rcId), 'default completed export emits only final combined hop');
    const rcList = await out(['list'], { env: rcEnv });
    assert(/requires_continuation/.test(rcList) && /continuation/.test(rcList) && /└─ REQCONT long derivation/.test(rcList), rcList);
    const rcStats = JSON.parse(await out(['stats', '--json'], { env: rcEnv }));
    assert.deepStrictEqual(rcStats.by_kind, [{ kind: 'continuation', n: 1 }]);

    // Auto-continuing 3-hop chain via continue -w, plus empty partial hop and incomplete-with-token
    const rc2Id = idOf(await out(['research', 'REQCONT2 three hops', '--max-output-tokens', '262144'], { env: rcEnv }));
    const rc2Sync1 = await cli(['sync', '--json'], { env: rcEnv });
    assert.strictEqual(JSON.parse(rc2Sync1.stdout).refreshed[0].status, 'in_progress');
    const rc2Sync2 = await cli(['sync', '--json'], { env: rcEnv });
    assert.strictEqual(JSON.parse(rc2Sync2.stdout).refreshed[0].status, 'requires_continuation');
    const rc2ContW = await cli(['continue', rc2Id, '-w'], { env: rcEnv });
    assert.strictEqual(rc2ContW.stdout.trim(), 'hop1-hop2-hop3', 'continue -w auto-continues across remaining hops');
    assert.strictEqual(
      (rc2ContW.stderr.match(/Note: --max-output-tokens/g) || []).length,
      1,
      'continue -w warns about --max-output-tokens once, not on every auto-hop'
    );

    const watchContId = idOf(await out(['research', 'REQCONT2 watch continue', '--max-output-tokens', '262144'], { env: rcEnv }));
    const watchCont = await cli(['watch', watchContId, '-i', '0.02', '--continue'], { env: rcEnv });
    assert.strictEqual(watchCont.code, 0, watchCont.stderr);
    assert.strictEqual(watchCont.stdout.trim(), 'hop1-hop2-hop3', 'watch --continue auto-continues through completion');

    const cappedId = idOf(await out(['research', 'REQCONT2 hop cap', '--max-output-tokens', '262144'], { env: rcEnv }));
    const cappedWatch = await failOf(['watch', cappedId, '-i', '0.02', '--continue'], {
      env: { ...rcEnv, GEMCATCH_MAX_HOPS: '1' },
    });
    assert(/after 1 auto-hop\(s\)/.test(cappedWatch.stderr), cappedWatch.stderr);
    assert(new RegExp(`gemcatch continue ${qget(rcEnv.GEMCATCH_HOME, 'SELECT id FROM tasks WHERE parent_id = ?', cappedId).id}`).test(cappedWatch.stderr));

    const agentPauseId = idOf(await out(['research', 'REQCONT agent pause', '-a', 'deep-research', '--yes'], { env: rcEnv }));
    await out(['get', agentPauseId], { env: rcEnv });
    await out(['get', agentPauseId], { env: rcEnv });
    const agentContModelErr = await failOf(['continue', agentPauseId, '-m', 'gemini-4-carbon', '--yes'], { env: rcEnv });
    assert(/--model cannot be used when continuing an --agent task/.test(agentContModelErr.stderr), agentContModelErr.stderr);

    const rcEmptyId = idOf(await out(['research', 'REQCONT_SILENT thinking only'], { env: rcEnv }));
    await cli(['get', rcEmptyId], { env: rcEnv });
    const rcEmptyGet = await cli(['get', rcEmptyId], { env: rcEnv });
    assert(/requires_continuation/.test(rcEmptyGet.stdout) && new RegExp(`gemcatch continue ${rcEmptyId}`).test(rcEmptyGet.stdout));
    const rcEmptyDone = await cli(['continue', rcEmptyId, '-w'], { env: rcEnv });
    assert.strictEqual(rcEmptyDone.stdout.trim(), 'hop2');

    const incId = idOf(await out(['research', 'INCOMPLETE_CONT cap', '--max-output-tokens', '32768'], { env: rcEnv }));
    await cli(['get', incId], { env: rcEnv });
    await cli(['get', incId], { env: rcEnv }).catch((e) => e); // flips to incomplete with token
    const incCont = await cli(['continue', incId, '--max-output-tokens', '131072', '-w'], { env: rcEnv });
    assert.strictEqual(incCont.stdout.trim(), 'inc1-hop2');

    // continue refusals & expired 404 hint
    const doneCont = await failOf(['continue', rcCont.id], { env: rcEnv });
    assert(/already completed/.test(doneCont.stderr) && /followup/.test(doneCont.stderr));
    const activeId = idOf(await out(['research', 'SLOW still going'], { env: rcEnv }));
    const activeCont = await failOf(['continue', activeId], { env: rcEnv });
    assert(/has not paused for continuation yet/.test(activeCont.stderr));
    const expContId = idOf(await out(['research', 'REQCONT expires'], { env: rcEnv }));
    await out(['get', expContId], { env: rcEnv });
    await out(['get', expContId], { env: rcEnv });
    interactions.delete(qget(rcEnv.GEMCATCH_HOME, 'SELECT interaction_id FROM tasks WHERE id = ?', expContId).interaction_id);
    const expContErr = await failOf(['continue', expContId], { env: rcEnv });
    assert(/gone server-side/.test(expContErr.stderr) && /55 days on paid/.test(expContErr.stderr));
    ok('requires_continuation, continuation_token, sync/watch/daemon/get status, and gemcatch continue work end to end');

    // ---- v0.7.0 -> 0.8.0 DB migration ----
    const v070 = path.join(HOME, 'v070-mig');
    fs.mkdirSync(v070, { recursive: true });
    const v070Db = new Database(path.join(v070, 'tasks.db'));
    v070Db.exec(
      "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', " +
        'result TEXT, created_at INTEGER, model TEXT, system_instruction TEXT, tag TEXT, error TEXT, usage TEXT, ' +
        'updated_at INTEGER, agent TEXT, citations TEXT, collaborative_planning INTEGER, previous_interaction_id TEXT, ' +
        "kind TEXT DEFAULT 'task', parent_id TEXT, tools_json TEXT, attachments_json TEXT, visualization TEXT, images_json TEXT, " +
        'thinking_level TEXT)'
    );
    v070Db
      .prepare('INSERT INTO tasks (id, prompt, interaction_id, status, result, created_at, model, kind, thinking_level) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('pre08001', 'a 0.7.0 task', 'int_v07_1', 'completed', '0.7 answer', 100, 'gemini-4-hydrogen', 'task', 'high');
    v070Db.close();
    const v070Rows = JSON.parse(await out(['list', '--json'], { env: { GEMCATCH_HOME: v070 } }));
    assert.strictEqual(v070Rows.length, 1);
    assert.strictEqual(v070Rows[0].max_output_tokens, null);
    assert.strictEqual(v070Rows[0].continuation_token, null);
    assert.strictEqual((await out(['get', 'pre08001'], { env: { GEMCATCH_HOME: v070 } })).trim(), '0.7 answer');
    ok('a v0.7.0 tasks.db migrates to 0.8.0 adding max_output_tokens and continuation_token without losing rows');
  }

  // ========================================================================
  // v0.10.0: SSE streaming, Antigravity agent, artifacts tar download & models
  // ========================================================================
  {
    const v09Env = { GEMCATCH_HOME: path.join(HOME, 'v090'), GEMCATCH_MODEL: '' };
    const {
      validateThinkingLevel,
      validateAgentModel,
      ANTIGRAVITY_MODELS,
    } = require('./gemini');

    // ---- Model & thinking level validation matrix ----
    assert.strictEqual(validateThinkingLevel('xhigh', 'gemini-4-hydrogen'), 'xhigh');
    assert.strictEqual(validateThinkingLevel('xhigh', 'gemini-4-neon'), 'xhigh');
    assert.strictEqual(validateThinkingLevel('high', 'gemini-4-carbon'), 'high');
    assert.strictEqual(validateThinkingLevel('high', 'gemini-4-argon'), 'high');
    assert.strictEqual(validateThinkingLevel('medium', 'gemini-3.8-flash'), 'medium');
    assert.strictEqual(validateThinkingLevel('minimal', 'gemini-3.6-flash'), 'minimal');
    assert.throws(() => validateThinkingLevel('xhigh', 'gemini-4-carbon'), /gemini-4-carbon/);
    assert.throws(() => validateThinkingLevel('xhigh', 'gemini-4-argon'), /gemini-4-argon/);
    assert.throws(() => validateThinkingLevel('xhigh', 'gemini-3.8-flash'), /gemini-3\.8-flash/);
    assert.throws(() => validateThinkingLevel('minimal', 'gemini-4-neon'), /gemini-4-neon/);
    const cliXhighBad = await failOf(
      ['research', 'xhigh carbon', '-m', 'gemini-4-carbon', '--thinking-level', 'xhigh'],
      { env: v09Env }
    );
    assert(/not supported on gemini-4-carbon/.test(cliXhighBad.stderr), cliXhighBad.stderr);
    await cli(['research', 'neon xhigh ok', '-m', 'gemini-4-neon', '--thinking-level', 'xhigh'], { env: v09Env });
    assert.strictEqual(sentFor('neon xhigh ok').json.model, 'gemini-4-neon');
    await cli(['research', 'flash 38 ok', '-m', 'gemini-3.8-flash', '--thinking-level', 'high'], { env: v09Env });
    assert.strictEqual(sentFor('flash 38 ok').json.model, 'gemini-3.8-flash');
    assert.strictEqual(validateAgentModel('gemini-helium', 'antigravity-preview-09-2026'), 'gemini-helium');
    assert.strictEqual(validateAgentModel('gemini-4-neon', 'antigravity-preview-09-2026'), 'gemini-4-neon');
    assert.strictEqual(
      validateAgentModel('gemini-4-argon', 'antigravity-preview-09-2026', { quiet: true }),
      'gemini-4-carbon',
      'deprecated gemini-4-argon maps to gemini-4-carbon'
    );
    assert.throws(() => validateAgentModel('gemini-9-unknown', 'antigravity-preview-09-2026'), /invalid --agent-model/);
    assert.strictEqual(ANTIGRAVITY_MODELS.length, 7);
    assert.strictEqual(ANTIGRAVITY_MODELS[0], 'gemini-4-hydrogen', 'antigravity default model remains gemini-4-hydrogen');
    assert(ANTIGRAVITY_MODELS.includes('gemini-helium'), 'gemini-helium allowed in ANTIGRAVITY_MODELS');
    assert(!ANTIGRAVITY_MODELS.includes('gemini-4-argon'), 'gemini-4-argon removed from displayed choices');
    ok('v0.10.0+ model matrix: xhigh restricted to hydrogen/neon, argon deprecated to carbon');

    // ---- v0.8.0 -> v0.10.0 DB migration ----
    const v080 = path.join(HOME, 'v080');
    fs.mkdirSync(v080, { recursive: true });
    const v080Db = new Database(path.join(v080, 'tasks.db'));
    v080Db.exec(
      "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', " +
        'result TEXT, created_at INTEGER, model TEXT, system_instruction TEXT, tag TEXT, error TEXT, usage TEXT, ' +
        'updated_at INTEGER, agent TEXT, citations TEXT, collaborative_planning INTEGER, previous_interaction_id TEXT, ' +
        "kind TEXT DEFAULT 'task', parent_id TEXT, tools_json TEXT, attachments_json TEXT, visualization TEXT, images_json TEXT, " +
        'thinking_level TEXT, max_output_tokens INTEGER, continuation_token TEXT)'
    );
    v080Db
      .prepare('INSERT INTO tasks (id, prompt, interaction_id, status, result, created_at, model, kind) VALUES (?,?,?,?,?,?,?,?)')
      .run('pre09001', 'a 0.8.0 task', 'int_legacy_08', 'completed', '0.8 answer', 100, 'gemini-4-hydrogen', 'task');
    v080Db.close();
    const v080Rows = JSON.parse(await out(['list', '--json'], { env: { GEMCATCH_HOME: v080 } }));
    assert.strictEqual(v080Rows.length, 1);
    assert.strictEqual(v080Rows[0].last_event_id, null);
    assert.strictEqual(v080Rows[0].environment_id, null);
    assert.strictEqual(v080Rows[0].agent_model, null);
    ok('v0.8.0 tasks.db migrates cleanly to 0.10.0 without losing existing rows');

    // ---- Resumable SSE streaming, reconnect via last_event_id, --no-stream, error redaction ----
    const sseDirect = await cli(['research', 'SSE_THOUGHT simple stream', '-w'], { env: v09Env });
    assert.strictEqual(sseDirect.stdout.trim(), ANSWER, 'SSE final answer goes cleanly to stdout');
    assert(/Synthesizing answer/.test(sseDirect.stderr), `thought summary streams to stderr: ${sseDirect.stderr}`);
    assert(!/Synthesizing answer/.test(sseDirect.stdout), 'stdout stays free of thought summaries');
    const sseDirectRow = qget(v09Env.GEMCATCH_HOME, "SELECT * FROM tasks WHERE prompt = 'SSE_THOUGHT simple stream'");
    assert.strictEqual(sseDirectRow.last_event_id, 'evt_6', 'last_event_id checkpoint persisted in SQLite');

    // Premature SSE drop after evt_3 triggers status poll + GET ?stream=true&last_event_id=evt_3 reconnect
    const beforeResumeHits = sseResumeHits;
    const sseDropRun = await cli(['research', 'SSE_DROP reconnect test', '-w'], { env: v09Env });
    assert.strictEqual(sseDropRun.stdout.trim(), 'Streamed result after resume', 'reconnected SSE recovers full text');
    assert(/Initial thought before timeout/.test(sseDropRun.stderr), 'pre-drop thought emitted to stderr');
    assert(/reconnecting stream from evt_3/.test(sseDropRun.stderr), `reconnect logged to stderr: ${sseDropRun.stderr}`);
    assert(/Resumed after evt_3/.test(sseDropRun.stderr), 'resumed thought emitted to stderr');
    assert.strictEqual(sseResumeHits, beforeResumeHits + 1, 'reconnect hit GET ?stream=true once');
    const sseDropRow = qget(v09Env.GEMCATCH_HOME, "SELECT * FROM tasks WHERE prompt = 'SSE_DROP reconnect test'");
    assert.strictEqual(sseDropRow.last_event_id, 'evt_7');

    // Stream drops after evt_2 while interaction completes server-side -> poll catches completion
    const sseDoneDown = await cli(['research', 'SSE_DONE_WHILE_DOWN race finish', '-w'], { env: v09Env });
    assert.strictEqual(sseDoneDown.stdout.trim(), ANSWER);

    // watch <id> resuming directly from SQLite last_event_id
    const resumeId = idOf(await out(['research', 'SSE_DROP resume watch'], { env: v09Env }));
    const rdb = new Database(path.join(v09Env.GEMCATCH_HOME, 'tasks.db'));
    rdb.prepare("UPDATE tasks SET last_event_id = 'evt_saved' WHERE id = ?").run(resumeId);
    rdb.close();
    const watchResumed = await cli(['watch', resumeId], { env: v09Env });
    assert.strictEqual(watchResumed.stdout.trim(), 'Streamed result after resume');
    assert(/Resumed after evt_saved/.test(watchResumed.stderr), watchResumed.stderr);

    // --no-stream forces polling instead of SSE even when SSE prompt token is present
    const noStreamBeforeSse = sseCreateHits;
    const noStreamRun = await cli(['research', 'SSE_THOUGHT poll override', '-w', '--no-stream'], { env: v09Env });
    assert.strictEqual(sseCreateHits, noStreamBeforeSse, '--no-stream must skip SSE streaming');
    assert.strictEqual(noStreamRun.stdout.trim(), ANSWER);

    // SSE interaction.error redacts MCP secrets from stderr and SQLite
    const sseErrRun = await failOf(
      [
        'research',
        'SSE_ERR leak check',
        '-a',
        'antigravity',
        '--yes',
        '-w',
        '--mcp',
        'https://mcp.example.com/mcp',
        '--mcp-header',
        'Authorization: Bearer SSE_SUPER_SECRET_TOKEN',
      ],
      { env: v09Env }
    );
    assert(!/SSE_SUPER_SECRET_TOKEN/.test(sseErrRun.stderr), `secret leaked on stderr: ${sseErrRun.stderr}`);
    assert(/\*\*\*/.test(sseErrRun.stderr), `expected redacted error: ${sseErrRun.stderr}`);
    const sseErrRow = qget(v09Env.GEMCATCH_HOME, "SELECT status, error FROM tasks WHERE prompt = 'SSE_ERR leak check'");
    assert.strictEqual(sseErrRow.status, 'failed');
    assert(!/SSE_SUPER_SECRET_TOKEN/.test(sseErrRow.error || '') && /\*\*\*/.test(sseErrRow.error || ''));
    ok('resumable SSE streaming, last_event_id checkpoints, reconnects, --no-stream, and stream secret scrubbing work end-to-end');

    // ---- Antigravity agent, validations, followups & artifact downloads ----
    const agBadCmds = [
      [['research', 'bad1', '--agent-model', 'gemini-4-carbon'], /--agent-model applies to --agent runs/],
      [['research', 'bad2', '-a', 'deep-research', '--agent-model', 'gemini-4-carbon', '--yes'], /applies to antigravity/],
      [['research', 'bad3', '-a', 'antigravity', '--agent-model', 'gemini-unknown', '--yes'], /invalid --agent-model/],
      [['research', 'bad4', '-a', 'antigravity', '--plan', '--yes'], /--plan applies to Deep Research/],
      [['research', 'bad5', '-a', 'antigravity', '--visualize', '--yes'], /--visualize applies to Deep Research/],
      [['research', 'bad6', '--env', 'remote'], /--env applies to --agent runs/],
      [['research', 'bad7', '-a', 'deep-research', '--env', 'remote', '--yes'], /--env applies to antigravity/],
      [
        ['research', 'bad8', '-a', 'antigravity', '--yes', '--mcp', 'https://mcp.example.com', '--mcp-name', 'Bad.Name'],
        /must match \^\[a-z0-9_-\]\+\$/,
      ],
    ];
    for (const [args, re] of agBadCmds) {
      const bad = await failOf(args, { env: v09Env });
      assert(re.test(bad.stderr), `${args.join(' ')}: ${bad.stderr}`);
    }

    // Dry-run & spend confirmation for antigravity
    const agDry = await out(
      ['research', 'build cli app', '-a', 'antigravity', '--agent-model', 'gemini-4-carbon', '--env', 'remote', '--dry-run'],
      { env: v09Env }
    );
    assert(/antigravity-preview-09-2026/.test(agDry) && /gemini-4-carbon/.test(agDry) && /token-billed/.test(agDry), agDry);
    const agDryJson = JSON.parse(
      await out(
        ['research', 'build cli app', '-a', 'antigravity', '--agent-model', 'gemini-4-carbon', '--dry-run', '--json'],
        { env: v09Env }
      )
    );
    assert.strictEqual(agDryJson.agent, 'antigravity-preview-09-2026');
    assert.strictEqual(agDryJson.agent_model, 'gemini-4-carbon');
    assert.strictEqual(agDryJson.environment, 'remote');

    // Submit & watch streamed Antigravity run with standalone --no-web + derived lowercase MCP name
    const agRun = await cli(
      [
        'research',
        'STREAM_AG build sandbox report',
        '-a',
        'antigravity',
        '--agent-model',
        'gemini-4-carbon',
        '--no-web',
        '--mcp',
        'https://mcp.example.com/mcp',
        '--mcp-header',
        'Authorization: Bearer AG_SECRET_VALUE_99',
        '--yes',
        '-w',
      ],
      { env: v09Env }
    );
    assert.strictEqual(agRun.stdout.trim(), AGENT_ANSWER);
    const agSent = sentFor('STREAM_AG build sandbox report').json;
    assert.strictEqual(agSent.agent, 'antigravity-preview-09-2026');
    assert.strictEqual(agSent.environment, 'remote');
    assert.deepStrictEqual(agSent.agent_config, { type: 'antigravity', model: 'gemini-4-carbon' });
    assert.strictEqual(
      agSent.tools.find((t) => t.type === 'mcp_server').name,
      'mcp-example-com',
      'derived MCP name normalized to ^[a-z0-9_-]+$ on antigravity'
    );
    const agRow = qget(v09Env.GEMCATCH_HOME, "SELECT * FROM tasks WHERE prompt = 'STREAM_AG build sandbox report'");
    assert(agRow.environment_id && /^env_/.test(agRow.environment_id), `expected persisted environment_id: ${JSON.stringify(agRow)}`);
    assert.strictEqual(agRow.agent_model, 'gemini-4-carbon');

    // list displays antigravity + env source tag + redacted MCP headers
    const agList = await out(['list'], { env: v09Env });
    assert(/\bantigravity\b/.test(agList) && /\benv\b/.test(agList), agList);

    // Chained followup on Antigravity keeps BOTH agent, previous_interaction_id, AND environment
    const agFuRejectModel = await failOf(['followup', agRow.id, 'bad model', '-m', 'gemini-4-hydrogen', '--yes'], {
      env: v09Env,
    });
    assert(/--model cannot follow up an antigravity task/.test(agFuRejectModel.stderr), agFuRejectModel.stderr);
    const agFu = JSON.parse(
      await out(
        ['followup', agRow.id, 'Add unit tests inside sandbox', '--agent-model', 'gemini-4-neon', '--yes', '--json'],
        { env: v09Env }
      )
    );
    const agFuSent = sentFor('Add unit tests inside sandbox').json;
    assert.strictEqual(agFuSent.agent, 'antigravity-preview-09-2026');
    assert.strictEqual(agFuSent.previous_interaction_id, agRow.interaction_id);
    assert.strictEqual(agFuSent.environment, agRow.environment_id);
    assert.deepStrictEqual(agFuSent.agent_config, { type: 'antigravity', model: 'gemini-4-neon' });
    await out(['watch', agFu.id], { env: v09Env });

    // Standalone --no-web works on antigravity without --mcp/--attach (sandbox tools active)
    await out(['research', 'offline script test', '-a', 'antigravity', '--no-web', '--yes', '--json'], { env: v09Env });

    // ---- artifacts command (raw file, tar extract, recursive, raw.tar save, path-traversal protection) ----
    const artDir = path.join(HOME, 'artifacts-out');
    const singleFileOut = path.join(HOME, 'single-report.md');
    const singleArt = JSON.parse(
      await out(['artifacts', agRow.id, '--path', 'report.md', '--out', singleFileOut, '--json'], { env: v09Env })
    );
    assert.strictEqual(singleArt.format, 'file');
    assert(fs.readFileSync(singleFileOut, 'utf8').includes('Sandbox Report'), 'single artifact file saved cleanly');

    const recArt = JSON.parse(
      await out(['artifacts', agRow.id, '--recursive', '--out', artDir, '--json'], { env: v09Env })
    );
    assert.strictEqual(recArt.format, 'tar');
    assert.strictEqual(
      fs.readFileSync(path.join(artDir, 'out', 'summary.txt'), 'utf8'),
      `summary from ${agRow.environment_id}`
    );
    assert.strictEqual(
      JSON.parse(fs.readFileSync(path.join(artDir, 'out', 'nested', 'data.json'), 'utf8')).ok,
      true
    );

    const rawTarOut = path.join(HOME, 'snapshot.tar');
    const rawTarRes = JSON.parse(
      await out(['artifacts', agRow.id, '--recursive', '--out', rawTarOut, '--json'], { env: v09Env })
    );
    assert.strictEqual(rawTarRes.format, 'tar');
    assert(tar.isTarArchive(fs.readFileSync(rawTarOut)), 'raw .tar output is a valid tar archive');
    assert.strictEqual(deprecatedEnvHits, 0, 'never calls deprecated /files/environment-{id}:download');

    // Reject path traversal & symlink attacks in tar archives (both unit & E2E CLI)
    const paxEntry = (key, value) => {
      const prefix = `${key}=${value}\n`;
      const baseBytes = Buffer.byteLength(prefix, 'utf8');
      let total = baseBytes + String(baseBytes).length + 1;
      while (String(total).length + 1 + baseBytes !== total) {
        total = baseBytes + String(total).length + 1;
      }
      return Buffer.from(`${total} ${prefix}`, 'utf8');
    };
    const paxValidArchive = tar.pack([
      { name: 'pax_header_utf8', type: 'x', content: paxEntry('path', 'café/résumé.txt') },
      { name: 'placeholder.txt', content: 'utf8 ok' },
    ]);
    const paxUtf8Dir = path.join(HOME, 'pax-utf8-ok');
    const paxOut = tar.extract(paxValidArchive, paxUtf8Dir);
    assert.deepStrictEqual(paxOut.map((e) => e.path), ['café/résumé.txt']);
    assert.strictEqual(fs.readFileSync(path.join(paxUtf8Dir, 'café', 'résumé.txt'), 'utf8'), 'utf8 ok');

    const maliciousArchives = [
      tar.pack([
        { name: 'good.txt', content: 'ok' },
        { name: '../escaped.txt', content: 'pwn' },
      ]),
      tar.pack([{ name: '/etc/passwd', content: 'root' }]),
      tar.pack([{ name: 'C:\\evil.txt', content: 'win' }]),
      tar.pack([{ name: 'sym', content: '', type: '2' }]),
      tar.pack([
        { name: 'pax_header_evil', type: 'x', content: paxEntry('path', '../pax_escape.txt') },
        { name: 'innocent.txt', content: 'pwn' },
      ]),
    ];
    for (const [idx, buf] of maliciousArchives.entries()) {
      const victimDir = path.join(HOME, `evil-extract-${idx}`);
      assert.throws(() => tar.extract(buf, victimDir), /refusing/i);
      assert(!fs.existsSync(victimDir), 'unsafe tar archive must leave zero partial files on disk');
    }
    const badPathArt = await failOf(['artifacts', agRow.id, '--path', '../../etc/passwd'], { env: v09Env });
    assert(/unsafe --path/.test(badPathArt.stderr), badPathArt.stderr);

    // SSE tool-step status lines on stderr + streamed delta image preservation
    const sseToolImg = await cli(
      [
        'research',
        'STREAM_AG SSE_TOOLS SSE_IMAGE build chart',
        '-a',
        'antigravity',
        '--mcp',
        'https://mcp.example.com/mcp',
        '--yes',
        '-w',
      ],
      { env: v09Env }
    );
    assert(sseToolImg.stdout.includes(AGENT_ANSWER), sseToolImg.stdout);
    assert(!sseToolImg.stdout.includes('running code_execution'), 'tool chatter never leaks to stdout');
    assert(
      /running code_execution\.\.\./.test(sseToolImg.stderr) && /running mcp:mcp-example-com\.search\.\.\./.test(sseToolImg.stderr),
      `expected live tool step status on stderr: ${sseToolImg.stderr}`
    );
    const imgRow = qget(v09Env.GEMCATCH_HOME, "SELECT images_json FROM tasks WHERE prompt = 'STREAM_AG SSE_TOOLS SSE_IMAGE build chart'");
    assert(imgRow.images_json && JSON.parse(imgRow.images_json).length === 1, `expected saved SSE delta image: ${imgRow.images_json}`);

    envFiles.set('env_evil', { rawTar: maliciousArchives[0] });
    const edb = new Database(path.join(v09Env.GEMCATCH_HOME, 'tasks.db'));
    edb.prepare('UPDATE tasks SET environment_id = ? WHERE id = ?').run('env_evil', agFu.id);
    edb.close();
    const evilCli = await failOf(['artifacts', agFu.id, '--out', path.join(HOME, 'evil-cli-dir')], { env: v09Env });
    assert(/refusing path traversal/i.test(evilCli.stderr), evilCli.stderr);
    assert(!fs.existsSync(path.join(HOME, 'evil-cli-dir')), 'CLI rejects traversal tar before writing anything');
    ok('antigravity agent, --agent-model, --env chaining, artifacts download, and tar path-traversal protection verified');
  }

  // ========================================================================
  // Audio, video, YouTube URLs, static media slicing & agent guardrails
  // ========================================================================
  {
    const sources = require('./sources');
    const files = path.join(HOME, 'files');
    fs.mkdirSync(files, { recursive: true });
    const png = path.join(files, 'whiteboard.png');
    if (!fs.existsSync(png)) fs.writeFileSync(png, Buffer.from(PNG_B64, 'base64'));
    const smallPdf = path.join(files, 'tiny-slice.pdf');
    if (!fs.existsSync(smallPdf)) fs.writeFileSync(smallPdf, '%PDF-1.4');
    const b64 = (p) => fs.readFileSync(p).toString('base64');
    const sized = (name, size) => {
      const p = path.join(files, name);
      fs.writeFileSync(p, '');
      fs.truncateSync(p, size);
      return p;
    };
    const headWith = (type, status) => async (u, init) => {
      assert.strictEqual(init.method, 'HEAD');
      return { ok: (status || 200) < 400, status: status || 200, headers: new Map([['content-type', type]]) };
    };

    // ---- Media MIME mappings + sniffed audio/webm and audio/mpeg ----
    const expectedVideo = {
      '.mp4': 'video/mp4',
      '.mpeg': 'video/mpeg',
      '.mpg': 'video/mpg',
      '.mov': 'video/mov',
      '.avi': 'video/avi',
      '.flv': 'video/x-flv',
      '.webm': 'video/webm',
      '.wmv': 'video/wmv',
      '.3gp': 'video/3gpp',
    };
    const expectedAudio = {
      '.wav': 'audio/wav',
      '.mp3': 'audio/mp3',
      '.aiff': 'audio/aiff',
      '.aac': 'audio/aac',
      '.ogg': 'audio/ogg',
      '.oga': 'audio/ogg',
      '.flac': 'audio/flac',
      '.m4a': 'audio/m4a',
      '.opus': 'audio/opus',
    };
    const mediaFiles = {};
    for (const [ext, mime] of Object.entries(expectedVideo)) {
      const fp = path.join(files, `clip${ext}`);
      fs.writeFileSync(fp, `fake-vid-${ext}`);
      mediaFiles[ext] = fp;
      assert.deepStrictEqual(sources.MIME_BY_EXT[ext], ['video', mime], `MIME_BY_EXT for ${ext}`);
      const planned = await sources.planAttachments([fp]);
      assert.strictEqual(planned[0].type, 'video');
      assert.strictEqual(planned[0].mime_type, mime);
    }
    for (const [ext, mime] of Object.entries(expectedAudio)) {
      const fp = path.join(files, `track${ext}`);
      fs.writeFileSync(fp, `fake-aud-${ext}`);
      mediaFiles[ext] = fp;
      assert.deepStrictEqual(sources.MIME_BY_EXT[ext], ['audio', mime], `MIME_BY_EXT for ${ext}`);
      const planned = await sources.planAttachments([fp]);
      assert.strictEqual(planned[0].type, 'audio');
      assert.strictEqual(planned[0].mime_type, mime);
    }
    for (const mime of ['audio/webm', 'audio/mpeg', 'audio/l16', 'audio/alaw', 'audio/mulaw']) {
      assert.strictEqual(sources.TYPE_BY_MIME[mime], 'audio', `TYPE_BY_MIME recognizes ${mime}`);
    }
    const sniffedAudioWebm = await sources.planAttachments(['https://example.com/voice'], headWith('audio/webm; codecs=opus'));
    assert.deepStrictEqual(sniffedAudioWebm, [{ source: 'https://example.com/voice', type: 'audio', mime_type: 'audio/webm', via: 'url' }]);
    const sniffedAudioMpeg = await sources.planAttachments(['https://example.com/podcast'], headWith('audio/mpeg'));
    assert.deepStrictEqual(sniffedAudioMpeg, [{ source: 'https://example.com/podcast', type: 'audio', mime_type: 'audio/mpeg', via: 'url' }]);
    ok('all documented video and audio extensions plus sniffed audio MIMEs resolve cleanly');

    // ---- YouTube URLs: planned without sniffUrl, materialized without mime_type, v preserved ----
    const noFetchAllowed = async () => {
      throw new Error('sniffUrl must never be called for YouTube URLs');
    };
    const ytUrls = [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtube.com/shorts/abcDEF123',
      'https://youtube.com/live/liveXYZ789',
      'https://youtu.be/dQw4w9WgXcQ',
      'https://m.youtube.com/watch?v=xyz98765432',
    ];
    for (const nonYt of [
      'https://notyoutube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/',
      'https://www.youtube.com/watch',
      'http://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]) {
      assert.strictEqual(sources.isYouTubeUrl(new URL(nonYt)), false, `${nonYt} is not treated as a YouTube video URL`);
    }
    const ytPlanned = await sources.planAttachments(ytUrls, noFetchAllowed);
    assert.deepStrictEqual(
      ytPlanned,
      ytUrls.map((u) => ({ source: u, type: 'video', via: 'url' }))
    );
    const ytMat = await sources.materialize(ytPlanned);
    assert.deepStrictEqual(
      ytMat.items,
      ytUrls.map((u) => ({ type: 'video', uri: u }))
    );
    assert(ytMat.items.every((item) => !('mime_type' in item)), 'YouTube items omit mime_type');
    assert.strictEqual(sources.shownUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.strictEqual(
      sources.shownUrl('https://user:SEKRIT-PW@www.youtube.com/watch?v=dQw4w9WgXcQ&token=SEKRIT-TOK#frag'),
      'https://***:***@www.youtube.com/watch?v=dQw4w9WgXcQ&***#***'
    );
    assert.strictEqual(sources.shownUrl('https://youtu.be/dQw4w9WgXcQ?si=SEKRIT-SHARE'), 'https://youtu.be/dQw4w9WgXcQ?***');
    assert.strictEqual(
      sources.redactText('Video dQw4w9WgXcQ at https://www.youtube.com/watch?v=dQw4w9WgXcQ&token=SEKRIT-TOK', [], [
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ&token=SEKRIT-TOK',
      ]),
      'Video dQw4w9WgXcQ at https://www.youtube.com/watch?v=dQw4w9WgXcQ&***',
      'video id v is not scrubbed as a secret while extra query tokens are masked'
    );
    ok('YouTube URLs bypass sniffUrl, omit mime_type, and preserve v while masking credentials');

    // ---- Static media slicing: time formats, fps, layers, dry-run, duplicate same-file clips ----
    const avEnv = { GEMCATCH_HOME: path.join(HOME, 'av-slicing'), GEMCATCH_MODEL: '' };
    const sampleVid = mediaFiles['.mp4'];
    const sampleAud = mediaFiles['.mp3'];
    const ytDemo = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

    const ytDry = await out(
      ['research', 'Extract transcript', '--attach', ytDemo, '--clip', '7:00-7:45', '--fps', '2', '--layers', 'frames,transcript,frames', '--dry-run'],
      { env: avEnv }
    );
    assert(
      /Attachments: https:\/\/www\.youtube\.com\/watch\?v=dQw4w9WgXcQ \(url, clip 420s-465s, fps 2, layers frames,transcript\)/.test(ytDry),
      ytDry
    );

    const ytDryJson = JSON.parse(
      await out(
        ['research', 'Extract transcript', '--attach', ytDemo, '--clip', '01:02:03-01:05:00', '--fps', '0.5', '--layers', 'audio,transcript', '--dry-run', '--json'],
        { env: avEnv }
      )
    );
    assert.strictEqual(ytDryJson.attachments[0].type, 'video');
    assert.strictEqual(ytDryJson.attachments[0].mime_type, undefined);
    assert.deepStrictEqual(ytDryJson.attachments[0].processing, {
      type: 'static',
      start_offset: '3723s',
      end_offset: '3900s',
      fps: 0.5,
      content_layers: ['audio', 'transcript'],
    });
    const ytDual = await sources.planAttachments(
      [
        { spec: ytDemo, clip: '0s-60s', layers: 'transcript' },
        { spec: ytDemo, clip: '7:00-7:45', fps: '2' },
        { spec: ytDemo, clip: '0s-60s', layers: 'transcript' },
      ],
      noFetchAllowed
    );
    assert.strictEqual(ytDual.length, 2, 'two distinct clips on the same YouTube URL stay separate while identical clips dedupe');

    // Submit with duplicate same-file distinct-clip attachments + audio clip + open-ended ranges
    await cli(
      [
        'research', 'Compare two segments and audio',
        '--attach', sampleVid, '--clip', '0s-60s', '--layers', 'transcript',
        '--attach', sampleVid, '--clip', '10.5s-', '--fps', '24', '--layers', 'frames,audio',
        '--attach', sampleVid, '--clip', '0s-60s', '--layers', 'transcript',
        '--attach', sampleAud, '--clip', '-30',
      ],
      { env: avEnv }
    );
    const avSent = sentFor('Compare two segments and audio').json;
    assert.strictEqual(avSent.input.length, 4, 'identical clip+slice dedupes while distinct clips on the same file stay separate');
    assert.deepStrictEqual(avSent.input[1], {
      type: 'video',
      data: b64(sampleVid),
      mime_type: 'video/mp4',
      processing: { type: 'static', start_offset: '0s', end_offset: '60s', content_layers: ['transcript'] },
    });
    assert.deepStrictEqual(avSent.input[2], {
      type: 'video',
      data: b64(sampleVid),
      mime_type: 'video/mp4',
      processing: { type: 'static', start_offset: '10.5s', fps: 24, content_layers: ['frames', 'audio'] },
    });
    assert.deepStrictEqual(avSent.input[3], {
      type: 'audio',
      data: b64(sampleAud),
      mime_type: 'audio/mp3',
      processing: { type: 'static', end_offset: '30s' },
    });

    // YouTube submission over REST + batch with --clip
    await cli(
      ['research', 'Summarize YouTube clip', '--attach', ytDemo, '--clip', '7:00-7:45', '--layers', 'transcript'],
      { env: avEnv }
    );
    const ytSent = sentFor('Summarize YouTube clip').json;
    assert.deepStrictEqual(ytSent.input[1], {
      type: 'video',
      uri: ytDemo,
      processing: { type: 'static', start_offset: '420s', end_offset: '465s', content_layers: ['transcript'] },
    });
    assert(!('mime_type' in ytSent.input[1]), 'YouTube REST payload omits mime_type');

    await cli(
      ['batch', '-', '--attach', sampleVid, '--clip', '1200s-1260s', '--fps', '1', '-t', 'avbatch'],
      { env: avEnv, stdin: 'av batch one\nav batch two\n' }
    );
    for (const p of ['av batch one', 'av batch two']) {
      const bSent = sentFor(p).json;
      assert.deepStrictEqual(bSent.input[1].processing, {
        type: 'static',
        start_offset: '1200s',
        end_offset: '1260s',
        fps: 1,
      });
    }
    ok('audio/video/YouTube static slicing, time parsing, dedupe, dry-run, and batch serialization verified');

    // ---- Static media validation errors & bounds ----
    const avBadEnv = { GEMCATCH_HOME: path.join(HOME, 'av-bad'), GEMCATCH_MODEL: '' };
    const avErrs = [
      [['--attach', sampleVid, '--fps', '0'], /--fps must be in \(0, 24\]/],
      [['--attach', sampleVid, '--fps', '-1'], /--fps must be in \(0, 24\]/],
      [['--attach', sampleVid, '--fps', '25'], /--fps must be in \(0, 24\]/],
      [['--attach', sampleVid, '--fps', 'abc'], /--fps must be a finite number/],
      [['--attach', sampleVid, '--clip', '30s-10s'], /must be > start time/],
      [['--attach', sampleVid, '--clip', '30s-30s'], /must be > start time/],
      [['--attach', sampleVid, '--clip', '-0s'], /end time must be positive/],
      [['--attach', sampleVid, '--clip', '-10-20'], /--clip needs <start>-<end>/],
      [['--attach', sampleVid, '--clip', '30s'], /--clip needs <start>-<end>/],
      [['--attach', sampleVid, '--clip', '1:75-2:00'], /out-of-range minutes or seconds/],
      [['--attach', sampleVid, '--layers', 'frames,unknown'], /unknown layer 'unknown'/],
      [['--attach', sampleVid, '--layers', ' , '], /--layers needs one or more/],
      [['--attach', sampleAud, '--fps', '2'], /--fps applies only to video attachments/],
      [['--attach', sampleAud, '--layers', 'transcript'], /--layers applies only to video attachments/],
      [['--attach', smallPdf, '--clip', '0s-10s'], /--clip applies only to video or audio attachments/],
      [['--attach', smallPdf, '--layers', 'frames'], /--layers applies only to video attachments/],
      [['--attach', png, '--clip', '0s-10s'], /--clip applies only to video or audio attachments/],
      [['--attach', sampleVid, '--pages', '1-2'], /--pages applies only to PDF, Word, or presentation documents/],
      [['--attach', ytDemo, '--pages', '1-2'], /--pages applies only to PDF, Word, or presentation documents, not 'video'/],
      [['--clip', '0s-10s'], /--clip needs --attach/],
      [['--fps', '2'], /--fps needs --attach/],
      [['--layers', 'frames'], /--layers needs --attach/],
      [['--clip', '0s-10s', '--attach', sampleVid, '--attach', sampleAud], /applies to the --attach before it/],
      [['--attach', sampleVid, '--clip', '0s-10s', '--clip', '10s-20s'], /--clip is given twice/],
    ];
    for (const [args, re] of avErrs) {
      const e = await failOf(['research', 'bad av', ...args], { env: avBadEnv });
      assert(re.test(e.stderr), `${args.join(' ')}: ${e.stderr}`);
    }
    assert.strictEqual(taskCount(avBadEnv.GEMCATCH_HOME), 0, 'invalid media slices write zero rows');
    ok('invalid clip/fps/layers bounds and incompatible media/document combinations fail cleanly');

    // ---- Agent compatibility guardrails BEFORE spend confirmation or uploads ----
    const guardEnv = { GEMCATCH_HOME: path.join(HOME, 'agent-guardrails') };
    const bigPng = sized('huge-image.png', sources.INLINE_LIMIT);
    const uploadsBeforeGuard = uploads.size;
    const guardErrs = [
      [['-a', 'antigravity', '--attach', smallPdf], /only supports inline base64 image attachments, not document/],
      [['-a', 'antigravity', '--attach', sampleAud], /only supports inline base64 image attachments, not audio/],
      [['-a', 'antigravity', '--attach', sampleVid], /only supports inline base64 image attachments, not video/],
      [['-a', 'antigravity', '--attach', ytDemo], /only supports inline base64 image attachments, not video/],
      [['-a', 'antigravity', '--attach', 'https://example.com/pic.png'], /only supports inline base64 image attachments, not image URL/],
      [['-a', 'antigravity', '--attach', bigPng], /only supports inline base64 image attachments, not oversized image/],
      [['-a', 'deep-research', '--attach', sampleAud], /does not support audio attachments.*-m gemini-4-hydrogen/],
      [['-a', 'deep-research', '--attach', sampleVid], /does not support video attachments.*-m gemini-4-hydrogen/],
      [['-a', 'deep-research', '--attach', ytDemo], /does not support video attachments.*-m gemini-4-hydrogen/],
    ];
    for (const [args, re] of guardErrs) {
      // Omit --yes intentionally: rejection must happen BEFORE confirmSpend() non-TTY check and uploads.
      const e = await failOf(['research', 'guarded run', ...args], { env: guardEnv });
      assert(re.test(e.stderr), `${args.join(' ')}: ${e.stderr}`);
      assert(!/stdin is not a TTY/.test(e.stderr), `must fail before spend guard: ${e.stderr}`);
    }
    assert.strictEqual(uploads.size, uploadsBeforeGuard, 'agent guardrail rejections upload nothing');
    assert.strictEqual(taskCount(guardEnv.GEMCATCH_HOME), 0, 'agent guardrail rejections write zero rows');
    // Inline image IS allowed on antigravity
    const agImgDry = await out(['research', 'inspect screenshot', '-a', 'antigravity', '--attach', png, '--dry-run'], { env: guardEnv });
    assert(/Attachments: .*inline/.test(agImgDry) && /antigravity-preview-09-2026/.test(agImgDry), agImgDry);
    // Direct unit check on sources.resolve for sniffed HTTPS audio on deep-research
    const sniffReject = await sources
      .resolve({ attach: { files: [{ spec: 'https://example.com/audio-stream' }], leading: {} } }, 'deep-research-preview-04-2026', headWith('audio/mp3'))
      .catch((e) => e);
    assert(/does not support audio attachments/.test(sniffReject.message), sniffReject.message);
    fs.rmSync(bigPng, { force: true });
    ok('antigravity and deep-research attachment guardrails reject unsupported media before spend or upload');
  }

  // ---- #3: the default SDK transport, exercised against a stubbed @google/genai.
  // Every test above forces GEMCATCH_FORCE_REST=1, so sdkInteractions() is
  // otherwise never covered. Inject a stub client and drive it directly. ----
  {
    const genaiPath = require.resolve('@google/genai');
    const geminiPath = require.resolve('./gemini');
    const sdkState = new Map();
    let sdkSeq = 0;
    const sdkEnvCalls = [];
    class StubGenAI {
      constructor(cfg) {
        assert(cfg && cfg.apiKey, 'the SDK client must be built with an apiKey');
        this.interactions = {
          create: async (body) => {
            assert.strictEqual(body.background, true, 'SDK submit must pass background:true');
            if (body.continuation_token !== undefined) {
              assert(body.previous_interaction_id, 'SDK continuation requires previous_interaction_id');
              assert.strictEqual(body.input, undefined, 'SDK continuation omits input');
            } else {
              assert(
                typeof body.input === 'string' || (Array.isArray(body.input) && body.input[0].type === 'text'),
                'SDK input is a plain string, or [text, ...attachments]'
              );
            }
            assert(!(body.agent && body.model), 'SDK submit must never send agent AND model');
            assert(body.agent || body.model, 'SDK submit must send one of agent or model');
            const id = `sdk_${++sdkSeq}`;
            const prompt = typeof body.input === 'string' ? body.input : body.input ? body.input[0].text : '';
            sdkState.set(id, { polls: /SLOW/.test(prompt) ? 1 : 0, boom: /BOOM/.test(prompt), agent: body.agent, input: body.input, body });
            if (body.stream === true) {
              return (async function* () {
                yield {
                  event_type: 'interaction.created',
                  event_id: 's1',
                  interaction: { id, status: 'in_progress', ...(body.agent ? { agent: body.agent } : {}) },
                };
                yield {
                  event_type: 'step.delta',
                  event_id: 's2',
                  index: 0,
                  delta: { type: 'thought_summary', content: { type: 'text', text: 'SDK thinking' } },
                };
                if (/SDK_DROP/.test(prompt)) return;
                yield {
                  event_type: 'interaction.completed',
                  event_id: 's3',
                  interaction: { id, status: 'completed', output_text: 'SDK streamed final', usage: { total_tokens: 11 } },
                };
              })();
            }
            return {
              id,
              status: 'in_progress',
              ...(body.service_tier ? { service_tier: /SDK_DOWNGRADE/.test(prompt) ? 'standard' : body.service_tier } : {}),
            };
          },
          get: async (id, params) => {
            const s = sdkState.get(id);
            if (params && params.stream === true) {
              return (async function* () {
                assert.strictEqual(params.last_event_id, 's2', 'SDK stream resume passes last_event_id');
                yield {
                  event_type: 'interaction.completed',
                  event_id: 's4',
                  interaction: { id, status: 'completed', output_text: 'SDK resumed final', usage: { total_tokens: 12 } },
                };
              })();
            }
            if (s.boom) {
              // Mimic the SDK's real failure shape: a useless stub .message plus
              // Google's true payload as a JSON string on .body -- exactly what
              // friendly() unwraps into a readable error.
              const e = new Error('400 API error occurred: {"httpMeta":{}}');
              e.status = 400;
              e.body = JSON.stringify({ error: { code: 400, message: 'Unknown model id via SDK.' } });
              throw e;
            }
            if (s.polls > 0) {
              s.polls -= 1;
              return { id, status: 'in_progress' };
            }
            // An agent run through the SDK: multi-step, report last, citations
            // attached, even if the SDK synthesized output_text across steps.
            if (s.agent) {
              return {
                id,
                agent: s.agent,
                status: 'completed',
                output_text: `interim notes${AGENT_ANSWER}`,
                usage: { total_tokens: 900 },
                steps: [
                  { type: 'user_input', content: [{ type: 'text', text: 'the question' }] },
                  { type: 'model_output', content: [{ type: 'text', text: 'interim notes' }] },
                  { type: 'model_output', content: [{ type: 'text', text: AGENT_ANSWER }], citations: AGENT_CITATIONS },
                ],
              };
            }
            // The SDK synthesises output_text; return one so shape() prefers it.
            return {
              id,
              status: 'completed',
              output_text: ANSWER,
              usage: { total_tokens: 7 },
              ...(s.body && s.body.service_tier
                ? { service_tier: /SDK_DOWNGRADE/.test(String(s.input || '')) ? 'standard' : s.body.service_tier }
                : {}),
            };
          },
        };
        this.files = {
          upload: async ({ file, config }) => {
            assert.strictEqual(typeof file, 'string', 'the SDK is handed the path and streams it');
            sdkUploads.push({ file, config });
            return { name: 'files/sdk1', state: 'PROCESSING' };
          },
          get: async ({ name }) => ({
            name,
            state: 'ACTIVE',
            uri: `https://generativelanguage.googleapis.com/v1beta/${name}`,
            expirationTime: '2026-09-26T12:00:00Z',
          }),
        };
        this.environments = {
          create: async (body) => {
            sdkEnvCalls.push({ op: 'create', body });
            return { id: 'env_sdk_1', status: 'active' };
          },
          files: {
            upload: async ({ environment, path: p, file, mime_type, extract, overwrite }) => {
              sdkEnvCalls.push({
                op: 'upload',
                environment,
                path: p,
                bytes: Buffer.from(file).length,
                mime_type,
                extract: !!extract,
                overwrite: !!overwrite,
              });
              return { files: [{ name: path.posix.basename(p), path: p, type: 'FILE', size_bytes: String(Buffer.from(file).length) }] };
            },
            download: async ({ environment, path: p }) => {
              sdkEnvCalls.push({ environment, path: p });
              return new Uint8Array(Buffer.from(`sdk-file:${environment}:${p}`, 'utf8'));
            },
          },
        };
      }
    }
    const sdkUploads = [];
    const saved = {
      key: process.env.GEMINI_API_KEY,
      force: process.env.GEMCATCH_FORCE_REST,
      rpm: process.env.GEMCATCH_RPM,
    };
    process.env.GEMINI_API_KEY = 'TEST_KEY';
    delete process.env.GEMCATCH_FORCE_REST; // let the SDK path win over the fallback
    process.env.GEMCATCH_RPM = '0'; // no pacing for these in-process calls
    process.env.GEMCATCH_UPLOAD_POLL_MS = '10';
    require.cache[genaiPath] = { id: genaiPath, filename: genaiPath, loaded: true, exports: { GoogleGenAI: StubGenAI } };
    delete require.cache[geminiPath]; // reload so sdkInteractions() memoizes the stub
    const sdk = require('./gemini');

    const s = await sdk.submit('SLOW via the sdk', {
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'high',
      maxOutputTokens: 262144,
      previousInteractionId: 'sdk_prev',
      attachments: [
        {
          type: 'document',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/sdk0',
          mime_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          processing: { type: 'static', page_options: { start_page: 1, end_page: 5 } },
        },
      ],
    });
    assert.strictEqual(s.status, 'in_progress', 'SDK submit returns in_progress');
    assert.deepStrictEqual(sdkState.get(s.interactionId).body.generation_config, {
      thinking_level: 'high',
      max_output_tokens: 262144,
    });
    const sCont = await sdk.submit('ignored', {
      model: 'gemini-4-hydrogen',
      previousInteractionId: 'sdk_prev',
      continuationToken: 'ct_sdk_1',
    });
    assert.strictEqual(sdkState.get(sCont.interactionId).body.input, undefined, 'SDK continuation omits input');
    assert.strictEqual(sdkState.get(sCont.interactionId).body.continuation_token, 'ct_sdk_1');
    assert.strictEqual(sdkState.get(s.interactionId).body.previous_interaction_id, 'sdk_prev');
    assert.deepStrictEqual(sdkState.get(s.interactionId).body.input[1].processing, {
      type: 'static',
      page_options: { start_page: 1, end_page: 5 },
    });
    assert(/^sdk_/.test(s.interactionId), `shape() must read id off the SDK response: ${s.interactionId}`);
    let p = await sdk.poll(s.interactionId);
    assert.strictEqual(p.status, 'in_progress', 'first SDK poll is still running');
    p = await sdk.poll(s.interactionId);
    assert.strictEqual(p.status, 'completed', 'second SDK poll completes');
    assert.strictEqual(p.text, ANSWER, 'shape() prefers the SDK-synthesised output_text');
    assert.strictEqual(p.usage.total_tokens, 7, 'shape() carries usage through the SDK path');

    const boom = await sdk.submit('BOOM').then((r) => sdk.poll(r.interactionId)).catch((e) => e);
    assert(/Unknown model id via SDK/.test(boom.message), `friendly() must surface the SDK's real payload: ${boom.message}`);
    assert.strictEqual(boom.httpStatus, 400, 'friendly() maps the SDK error to its HTTP status');

    // The agent path through the SDK: `agent` on create, no `model`, and the
    // final-step report with citations coming back through shape().
    const sa = await sdk.submit('deep dive', { agent: 'deep-research-preview-04-2026' });
    const sp = await sdk.poll(sa.interactionId);
    assert.strictEqual(sp.status, 'completed');
    assert.strictEqual(sp.text, AGENT_ANSWER, 'the SDK agent run yields only the final-step report');
    assert.deepStrictEqual(sp.citations, AGENT_CITATIONS, 'citations survive the SDK path');

    // SDK service_tier passthrough and observedServiceTier capture (including downgrade)
    const sTier = await sdk.submit('SDK_DOWNGRADE prio', { model: 'gemini-helium', serviceTier: 'priority' });
    assert.strictEqual(sdkState.get(sTier.interactionId).body.service_tier, 'priority');
    assert.strictEqual(sTier.observedServiceTier, 'standard', 'SDK response.service_tier downgrade captured');
    const pTier = await sdk.poll(sTier.interactionId);
    assert.strictEqual(pTier.observedServiceTier, 'standard', 'SDK poll response.service_tier captured');

    // The Files API through the SDK: path and mime handed over, PROCESSING
    // waited out, and the uri and expiry read off the File it settles on.
    const sdkFile = await sdk.upload(path.join(HOME, 'files', 'sales.csv'), 'text/csv');
    assert.deepStrictEqual(sdkUploads, [
      { file: path.join(HOME, 'files', 'sales.csv'), config: { mimeType: 'text/csv', displayName: 'sales.csv' } },
    ]);
    assert.deepStrictEqual(sdkFile, {
      uri: 'https://generativelanguage.googleapis.com/v1beta/files/sdk1',
      expiresAt: Date.parse('2026-09-26T12:00:00Z'),
    });
    const sf = await sdk.submit('with a file', {
      agent: 'deep-research-preview-04-2026',
      attachments: [{ type: 'document', uri: sdkFile.uri, mime_type: 'text/csv' }],
    });
    assert.deepStrictEqual(sdkState.get(sf.interactionId).input, [
      { type: 'text', text: 'with a file' },
      { type: 'document', uri: sdkFile.uri, mime_type: 'text/csv' },
    ]);

    const sv = await sdk.submit('with sliced youtube video', {
      model: 'gemini-4-hydrogen',
      attachments: [
        {
          type: 'video',
          uri: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          processing: {
            type: 'static',
            start_offset: '60s',
            end_offset: '120s',
            fps: 2,
            content_layers: ['frames', 'transcript'],
          },
        },
      ],
    });
    assert.deepStrictEqual(sdkState.get(sv.interactionId).body.input[1], {
      type: 'video',
      uri: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      processing: {
        type: 'static',
        start_offset: '60s',
        end_offset: '120s',
        fps: 2,
        content_layers: ['frames', 'transcript'],
      },
    });

    // SDK streaming + premature drop reconnect with last_event_id + environments.files.download
    const sdkThoughts = [];
    const sStream = await sdk.submitStream('SDK stream normal', { model: 'gemini-4-hydrogen' }, {
      onThought: (t) => sdkThoughts.push(t),
    });
    assert.strictEqual(sStream.text, 'SDK streamed final');
    assert.strictEqual(sStream.lastEventId, 's3');
    assert.deepStrictEqual(sdkThoughts, ['SDK thinking']);

    const sDrop = await sdk.submitStream('SLOW SDK_DROP reconnect', { model: 'gemini-4-hydrogen' }, {});
    assert.strictEqual(sDrop.text, 'SDK resumed final');
    assert.strictEqual(sDrop.lastEventId, 's4');

    const sdkCreatedEnv = await sdk.createEnvironment({});
    assert.strictEqual(sdkCreatedEnv.id, 'env_sdk_1');
    const sdkUp = await sdk.uploadEnvironmentFile('env_sdk_1', '/workspace', Buffer.from('tarbytes'), {
      extract: true,
      overwrite: true,
    });
    assert.strictEqual(sdkUp.files[0].path, 'workspace');

    const sdkDl = await sdk.downloadEnvironmentFiles('env_99', { path: 'out/a.txt' });
    assert.strictEqual(sdkDl.buffer.toString('utf8'), 'sdk-file:environments/env_99:out/a.txt');
    assert.deepStrictEqual(sdkEnvCalls, [
      { op: 'create', body: {} },
      {
        op: 'upload',
        environment: 'environments/env_sdk_1',
        path: 'workspace',
        bytes: 8,
        mime_type: 'application/x-tar',
        extract: true,
        overwrite: true,
      },
      { environment: 'environments/env_99', path: 'out/a.txt' },
    ]);

    // Restore: nothing after this should see the stub or the fake key.
    delete require.cache[geminiPath];
    delete require.cache[genaiPath];
    if (saved.key === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = saved.key;
    if (saved.force === undefined) delete process.env.GEMCATCH_FORCE_REST;
    else process.env.GEMCATCH_FORCE_REST = saved.force;
    if (saved.rpm === undefined) delete process.env.GEMCATCH_RPM;
    else process.env.GEMCATCH_RPM = saved.rpm;
    delete process.env.GEMCATCH_UPLOAD_POLL_MS;
    // Verify GEMCATCH_BASE_URL routes through REST even without GEMCATCH_FORCE_REST=1.
    const baseOnly = await cli(['research', 'base url without force rest', '--json'], {
      env: { GEMCATCH_HOME: path.join(HOME, 'base-only'), GEMCATCH_FORCE_REST: '' },
    });
    assert(idOf(baseOnly.stdout) || JSON.parse(baseOnly.stdout).id, 'GEMCATCH_BASE_URL works without GEMCATCH_FORCE_REST');
    ok('#3 SDK transport: submit -> poll -> completed, environments create/upload/download, GEMCATCH_BASE_URL routing and friendly() error');
  }

  // ========================================================================
  // v0.12.0: Antigravity workspace seeding (--seed / --seed-path),
  //          tar.packDirectory, /upload/ prefix, and gemini-4-argon deprecation
  // ========================================================================
  {
    const seedGemini = require('./gemini');
    const seedEnv = { GEMCATCH_HOME: path.join(HOME, 'v0120-seed'), GEMCATCH_MODEL: '' };

    // ---- 1. tar.packDirectory: POSIX walk, excludes, overrides, single-file, gzip/raw, long PAX, symlinks, maxBytes ----
    const sampleProj = path.join(HOME, 'sample-proj');
    fs.mkdirSync(path.join(sampleProj, 'src', 'utils'), { recursive: true });
    fs.mkdirSync(path.join(sampleProj, '.git', 'objects'), { recursive: true });
    fs.mkdirSync(path.join(sampleProj, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(sampleProj, '.venv', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(sampleProj, '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(sampleProj, 'README.md'), '# Sample Project\n');
    fs.writeFileSync(path.join(sampleProj, 'src', 'index.js'), 'console.log("hi");\n');
    fs.writeFileSync(path.join(sampleProj, 'src', 'utils', 'helper.py'), 'def ok():\n    return True\n');
    fs.writeFileSync(path.join(sampleProj, 'src', 'utils', '__init__.py'), '');
    fs.writeFileSync(path.join(sampleProj, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(sampleProj, '.git', 'objects', 'obj'), 'git');
    fs.writeFileSync(path.join(sampleProj, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;');
    fs.writeFileSync(path.join(sampleProj, '.venv', 'pyvenv.cfg'), 'home = /usr');
    fs.writeFileSync(path.join(sampleProj, '__pycache__', 'mod.pyc'), 'pyc');

    // Default excludes strip .git, node_modules, .venv, __pycache__; empty files survive; POSIX paths normalized.
    const packedGz = tar.packDirectory(sampleProj);
    assert.strictEqual(packedGz.gzip, true);
    assert.strictEqual(packedGz.buffer[0], 0x1f);
    assert.strictEqual(packedGz.buffer[1], 0x8b);
    assert.deepStrictEqual(packedGz.files, ['README.md', 'src/index.js', 'src/utils/__init__.py', 'src/utils/helper.py']);
    const ungzExtract = path.join(HOME, 'ungz-out');
    tar.extract(zlib.gunzipSync(packedGz.buffer), ungzExtract);
    assert.strictEqual(fs.readFileSync(path.join(ungzExtract, 'src', 'utils', 'helper.py'), 'utf8'), 'def ok():\n    return True\n');
    assert(!fs.existsSync(path.join(ungzExtract, '.git')), '.git excluded by default');
    assert(!fs.existsSync(path.join(ungzExtract, 'node_modules')), 'node_modules excluded by default');
    assert(!fs.existsSync(path.join(ungzExtract, '.venv')), '.venv excluded by default');
    assert(!fs.existsSync(path.join(ungzExtract, '__pycache__')), '__pycache__ excluded by default');

    // Uncompressed .tar mode + explicit exclude override + include override + glob exclude
    const packedRaw = tar.packDirectory(sampleProj, { gzip: false, exclude: [] });
    assert.strictEqual(tar.isTarArchive(packedRaw.buffer), true, 'gzip:false returns raw POSIX tar');
    assert(packedRaw.files.includes('.git/HEAD') && packedRaw.files.includes('node_modules/pkg/index.js'), 'exclude:[] overrides defaults');

    const globOverride = tar.packDirectory(sampleProj, { exclude: ['*.py', 'node_modules'] });
    assert(globOverride.files.includes('.git/HEAD'), 'explicit exclude overrides defaults');
    assert(!globOverride.files.some((f) => f.endsWith('.py')), 'glob pattern *.py excludes matching files');

    const unexcluded = tar.packDirectory(sampleProj, { include: ['.git'] });
    assert(unexcluded.files.includes('.git/HEAD') && !unexcluded.files.includes('node_modules/pkg/index.js'), 'include un-excludes .git while keeping other defaults');

    // Single-file wrapping
    const singlePy = path.join(HOME, 'standalone.py');
    fs.writeFileSync(singlePy, 'print(42)\n');
    const singlePacked = tar.packDirectory(singlePy, { gzip: false });
    assert.strictEqual(singlePacked.isFile, true);
    assert.deepStrictEqual(singlePacked.files, ['standalone.py']);
    const singleExDir = path.join(HOME, 'single-ex');
    tar.extract(singlePacked.buffer, singleExDir);
    assert.strictEqual(fs.readFileSync(path.join(singleExDir, 'standalone.py'), 'utf8'), 'print(42)\n');

    // Long path (>155 prefix / >100 base) round-trips via PAX 'x' record
    const longDir = path.join(HOME, 'long-proj');
    const deepSub = path.join(longDir, 'a'.repeat(80), 'b'.repeat(90));
    fs.mkdirSync(deepSub, { recursive: true });
    fs.writeFileSync(path.join(deepSub, 'very_deep_module_name.txt'), 'deep-ok');
    const longPacked = tar.packDirectory(longDir, { gzip: false });
    const longOut = path.join(HOME, 'long-out');
    tar.extract(longPacked.buffer, longOut);
    assert.strictEqual(fs.readFileSync(path.join(longOut, 'a'.repeat(80), 'b'.repeat(90), 'very_deep_module_name.txt'), 'utf8'), 'deep-ok');

    // Byte ceiling enforcement (raw & archive)
    const bigSeedDir = path.join(HOME, 'big-seed');
    fs.mkdirSync(bigSeedDir, { recursive: true });
    fs.writeFileSync(path.join(bigSeedDir, 'big.txt'), 'x'.repeat(2048));
    assert.throws(() => tar.inspectDirectory(bigSeedDir, { maxBytes: 1024 }), /exceeds maxBytes limit/);
    assert.throws(() => tar.packDirectory(bigSeedDir, { maxBytes: 1024 }), /exceeds maxBytes limit/);
    assert.throws(() => tar.packDirectory(path.join(HOME, 'does-not-exist-seed')), /not found/);
    const emptySeedDir = path.join(HOME, 'empty-seed');
    fs.mkdirSync(path.join(emptySeedDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(emptySeedDir, '.git', 'config'), 'x');
    assert.throws(() => tar.inspectDirectory(emptySeedDir), /no files found/);

    // Symlink safety: escaping symlinks refused, excluded .venv escaping symlink ignored, safe internal symlink allowed
    const outsideSecret = path.join(HOME, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP-SECRET');
    const symProj = path.join(HOME, 'sym-proj');
    fs.mkdirSync(path.join(symProj, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(symProj, 'ok.txt'), 'safe');
    let symlinksSupported = true;
    try {
      // Excluded .venv symlink pointing outside must be ignored cleanly (excludes checked first)
      fs.symlinkSync(outsideSecret, path.join(symProj, '.venv', 'bin', 'python'));
      // Safe internal symlink
      fs.symlinkSync(path.join(symProj, 'ok.txt'), path.join(symProj, 'alias.txt'));
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) symlinksSupported = false;
      else throw err;
    }
    if (symlinksSupported) {
      const safeSymPack = tar.packDirectory(symProj, { gzip: false });
      assert.deepStrictEqual(safeSymPack.files, ['alias.txt', 'ok.txt']);
      fs.symlinkSync(outsideSecret, path.join(symProj, 'leak.txt'));
      assert.throws(() => tar.inspectDirectory(symProj), /refusing escaping symlink/);
      assert.throws(() => tar.packDirectory(symProj), /refusing escaping symlink/);
      fs.rmSync(path.join(symProj, 'leak.txt'), { force: true });
      fs.symlinkSync(path.join(HOME, 'nonexistent-target'), path.join(symProj, 'broken.txt'));
      assert.throws(() => tar.inspectDirectory(symProj), /refusing (?:escaping|broken or cyclic) symlink/);
    } else if (process.platform === 'win32') {
      // Unprivileged Windows supports NTFS directory junctions without Admin/Dev Mode.
      const juncOut = path.join(HOME, 'junc-outside');
      const juncProj = path.join(HOME, 'junc-proj');
      const juncSub = path.join(juncProj, 'sub');
      fs.mkdirSync(juncOut, { recursive: true });
      fs.writeFileSync(path.join(juncOut, 'secret.txt'), 'secret');
      fs.mkdirSync(path.join(juncProj, '.venv'), { recursive: true });
      fs.mkdirSync(juncSub, { recursive: true });
      fs.writeFileSync(path.join(juncSub, 'ok.txt'), 'ok');
      fs.symlinkSync(juncOut, path.join(juncProj, '.venv', 'ignored-link'), 'junction');
      fs.symlinkSync(juncSub, path.join(juncProj, 'alias-sub'), 'junction');
      const safeJunc = tar.packDirectory(juncProj, { gzip: false });
      assert.deepStrictEqual(safeJunc.files, ['alias-sub/ok.txt', 'sub/ok.txt']);
      fs.symlinkSync(juncOut, path.join(juncProj, 'escape-dir'), 'junction');
      assert.throws(() => tar.inspectDirectory(juncProj), /refusing escaping symlink/);
      fs.rmSync(path.join(juncProj, 'escape-dir'), { force: true });
      fs.symlinkSync(juncProj, path.join(juncSub, 'loop'), 'junction');
      assert.throws(() => tar.inspectDirectory(juncProj), /refusing cyclic directory symlink/);
    } else {
      console.log('  note  symlink creation skipped (unprivileged environment)');
    }
    ok('tar.packDirectory & inspectDirectory: POSIX paths, excludes/overrides, single-file, PAX long paths, size bounds, symlinks');

    // ---- 2. gemini.js Environments REST /upload/ URL construction & buildCreateBody ----
    const savedBase = process.env.GEMCATCH_BASE_URL;
    const savedForce = process.env.GEMCATCH_FORCE_REST;
    const savedKey = process.env.GEMINI_API_KEY;
    const apiRootExpected = `http://127.0.0.1:${server.address().port}`;
    assert.strictEqual(seedGemini.API_ROOT, 'https://generativelanguage.googleapis.com/v1beta', 'default API_ROOT matches v1beta');
    assert.strictEqual(
      seedGemini.UPLOAD_ROOT,
      'https://generativelanguage.googleapis.com/upload/v1beta',
      'default UPLOAD_ROOT carries mandatory /upload/ prefix'
    );
    const repoBody = seedGemini.buildCreateBody('Inspect repo', {
      agent: 'antigravity-preview-09-2026',
      environment: {
        type: 'remote',
        sources: [{ type: 'repository', source: 'https://github.com/octocat/Spoon-Knife', target: '/workspace/spoon' }],
      },
    });
    assert.deepStrictEqual(repoBody.environment, {
      type: 'remote',
      sources: [{ type: 'repository', source: 'https://github.com/octocat/Spoon-Knife', target: '/workspace/spoon' }],
    });
    assert.throws(
      () =>
        seedGemini.buildCreateBody('bad target', {
          agent: 'antigravity-preview-09-2026',
          environment: { type: 'remote', sources: [{ type: 'repository', source: 'https://github.com/octocat/Spoon-Knife', target: '/' }] },
        }),
      /cannot be root/
    );
    // Test direct REST createEnvironment + uploadEnvironmentFile against mock server
    process.env.GEMCATCH_BASE_URL = `${apiRootExpected}/interactions`;
    process.env.GEMCATCH_FORCE_REST = '1';
    process.env.GEMINI_API_KEY = 'TEST_KEY';
    const seedGeminiPath = require.resolve('./gemini');
    delete require.cache[seedGeminiPath];
    const restGem = require('./gemini');
    assert.strictEqual(restGem.UPLOAD_ROOT, `${apiRootExpected}/upload`);
    const createdEnv = await restGem.createEnvironment({});
    assert(createdEnv.id && /^env_/.test(createdEnv.id));
    const upRes = await restGem.uploadEnvironmentFile(createdEnv.id, '/workspace/sub dir', singlePacked.buffer, {
      extract: true,
      overwrite: true,
    });
    assert.strictEqual(upRes.files[0].path, 'workspace/sub dir/standalone.py');
    const lastUp = envUploadRequests[envUploadRequests.length - 1];
    assert.strictEqual(
      lastUp.rawUrl,
      `/upload/environments/${createdEnv.id}/files/workspace/sub%20dir?extract=true&overwrite=true`,
      'REST upload uses /upload/ prefix, encoded path segments, and extract/overwrite flags'
    );
    delete require.cache[seedGeminiPath];
    if (savedBase === undefined) delete process.env.GEMCATCH_BASE_URL;
    else process.env.GEMCATCH_BASE_URL = savedBase;
    if (savedForce === undefined) delete process.env.GEMCATCH_FORCE_REST;
    else process.env.GEMCATCH_FORCE_REST = savedForce;
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedKey;
    ok('gemini.js Environments REST /upload/ URL construction and buildCreateBody repo validation verified');

    // ---- 3. CLI upfront validation errors (BEFORE spend prompt, creating, or uploading) ----
    const createsBeforeBad = envCreateRequests.length;
    const uploadsBeforeBad = envUploadRequests.length;
    const seedBadErrs = [
      [['research', 'p', '--seed', sampleProj], /--seed applies to --agent antigravity/],
      [['research', 'p', '--seed-path', '/workspace/app'], /--seed-path applies to --agent antigravity/],
      [['research', 'p', '-a', 'deep-research', '--seed', sampleProj], /--seed applies to antigravity agents/],
      [['research', 'p', '-a', 'antigravity', '--seed-path', '/workspace/app'], /--seed-path requires --seed/],
      [['research', 'p', '-a', 'antigravity', '--seed-exclude', 'dist'], /--seed-exclude requires --seed/],
      [['research', 'p', '-a', 'antigravity', '--seed', 'https://github.com/org/repo', '--seed-exclude', 'dist'], /--seed-exclude applies to local paths/],
      [['research', 'p', '-a', 'antigravity', '--seed', sampleProj, '--env', 'none'], /cannot be used with --env none/],
      [['research', 'p', '-a', 'antigravity', '--seed', sampleProj, '--seed-path', '/'], /safe sandbox subdirectory/],
      [['research', 'p', '-a', 'antigravity', '--seed', sampleProj, '--seed-path', '../escape'], /safe sandbox subdirectory/],
      [['research', 'p', '-a', 'antigravity', '--seed', 'http://github.com/org/repo'], /only local paths and https:\/\/ git URLs/],
      [['research', 'p', '-a', 'antigravity', '--seed', 'git@github.com:org/repo.git'], /only local paths and https:\/\/ git URLs/],
      [['research', 'p', '-a', 'antigravity', '--seed', 'https://github.com/org/repo', '--env', 'env_existing_1'], /git repository URL cannot be combined with an existing --env/],
      [['research', 'p', '-a', 'antigravity', '--seed', path.join(HOME, 'no-such-dir')], /seed path not found/],
      [['research', 'p', '-a', 'antigravity', '--seed', emptySeedDir], /no files found to pack/],
    ];
    for (const [args, re] of seedBadErrs) {
      // Deliberately omit --yes to prove validation fires BEFORE spend confirmation!
      const bad = await failOf(args, { env: seedEnv });
      assert(re.test(bad.stderr), `${args.join(' ')}: ${bad.stderr}`);
      assert(!/stdin is not a TTY/.test(bad.stderr), `must fail before spend guard: ${bad.stderr}`);
    }
    const maxBoundErr = await failOf(
      ['research', 'p', '-a', 'antigravity', '--seed', bigSeedDir],
      { env: { ...seedEnv, GEMCATCH_SEED_MAX_BYTES: '1024' } }
    );
    assert(/exceeds maxBytes limit/.test(maxBoundErr.stderr), maxBoundErr.stderr);
    assert(!/stdin is not a TTY/.test(maxBoundErr.stderr), 'size limit fails before spend prompt');
    assert.strictEqual(envCreateRequests.length, createsBeforeBad, 'upfront errors create zero environments');
    assert.strictEqual(envUploadRequests.length, uploadsBeforeBad, 'upfront errors upload zero archives');
    assert.strictEqual(taskCount(seedEnv.GEMCATCH_HOME), 0, 'upfront errors write zero SQLite rows');
    ok('CLI --seed validation rejects bad agent, --env none, repo+--env <id>, bad paths, and bounds before spend');

    // ---- 4. --dry-run preview & declined spend confirmation ----
    const dryLocal = await out(
      ['research', 'inspect', '-a', 'antigravity', '--seed', sampleProj, '--seed-path', '/workspace/app', '--dry-run'],
      { env: seedEnv }
    );
    assert(/Seed: .*sample-proj -> \/workspace\/app \(4 files, /.test(dryLocal), dryLocal);
    assert(/Nothing submitted \(--dry-run\)/.test(dryLocal), dryLocal);

    const dryLocalJson = JSON.parse(
      await out(['research', 'inspect', '-a', 'antigravity', '--seed', sampleProj, '--dry-run', '--json'], { env: seedEnv })
    );
    assert.deepStrictEqual(dryLocalJson.seed, {
      type: 'local',
      source: sampleProj,
      target: '/workspace',
      file_count: 4,
      bytes: dryLocalJson.seed.bytes,
    });
    assert(dryLocalJson.seed.bytes > 0);

    const dryRepo = await out(
      [
        'research',
        'inspect repo',
        '-a',
        'antigravity',
        '--seed',
        'https://x-oauth-basic:SUPERSECRETTOKEN99@github.com/octocat/Spoon-Knife',
        '--dry-run',
      ],
      { env: seedEnv }
    );
    assert(!dryRepo.includes('SUPERSECRETTOKEN99'), `dry-run must mask URL credentials: ${dryRepo}`);
    assert(/Seed: https:\/\/\*\*\*:\*\*\*@github\.com\/octocat\/Spoon-Knife -> \/workspace \(git repository\)/.test(dryRepo), dryRepo);

    // Declined interactive spend confirmation prints Seed preview and creates/uploads nothing
    const declinedSeed = await failOf(
      ['research', 'decline seed', '-a', 'antigravity', '--seed', sampleProj],
      { env: { ...seedEnv, GEMCATCH_ASSUME_TTY: '1' }, stdin: 'n\n' }
    );
    assert(/Seed: .*sample-proj -> \/workspace \(4 files, /.test(declinedSeed.stderr), declinedSeed.stderr);
    assert(/Nothing submitted/.test(declinedSeed.stderr), declinedSeed.stderr);
    assert.strictEqual(envCreateRequests.length, createsBeforeBad, '--dry-run and declined submit create zero environments');
    assert.strictEqual(envUploadRequests.length, uploadsBeforeBad, '--dry-run and declined submit upload zero archives');
    assert.strictEqual(taskCount(seedEnv.GEMCATCH_HOME), 0, '--dry-run and declined submit write zero rows');
    ok('--dry-run and spend confirmation display file count/size or masked repo URL without creating/uploading');

    // ---- 5. Worked example E2E: local --seed -> environments.create -> upload extract=true -> interactions.create -> artifacts ----
    const createsBeforeWorked = envCreateRequests.length;
    const uploadsBeforeWorked = envUploadRequests.length;
    const workedRes = await cli(
      ['research', 'Find flaky tests and write fixes', '--agent', 'antigravity', '--seed', sampleProj, '--yes'],
      { env: seedEnv }
    );
    const workedId = idOf(workedRes.stdout);
    assert(workedId, `expected task id: ${workedRes.stdout}`);
    assert(/Creating remote sandbox environment/.test(workedRes.stderr), workedRes.stderr);
    assert(/Seeding 4 file\(s\)/.test(workedRes.stderr), workedRes.stderr);
    assert.strictEqual(envCreateRequests.length, createsBeforeWorked + 1, 'creates one remote environment');
    assert.strictEqual(envUploadRequests.length, uploadsBeforeWorked + 1, 'uploads one archive');
    const workedEnvId = envCreateRequests[envCreateRequests.length - 1].envId;
    const workedUpload = envUploadRequests[envUploadRequests.length - 1];
    assert.strictEqual(workedUpload.envId, workedEnvId);
    assert.strictEqual(workedUpload.subpath, 'workspace');
    assert.strictEqual(workedUpload.extract, true);
    assert.strictEqual(workedUpload.overwrite, true);
    const workedSent = sentFor('Find flaky tests and write fixes').json;
    assert.strictEqual(workedSent.agent, 'antigravity-preview-09-2026');
    assert.strictEqual(workedSent.environment, workedEnvId);
    const workedRow = qget(seedEnv.GEMCATCH_HOME, 'SELECT environment_id FROM tasks WHERE id = ?', workedId);
    assert.strictEqual(workedRow.environment_id, workedEnvId, 'environment_id persisted in SQLite');

    // Pair with `gemcatch artifacts <id>` to prove seeded workspace files round-trip out
    const workedArtifactsDir = path.join(HOME, 'worked-artifacts');
    const workedArt = JSON.parse(
      await out(['artifacts', workedId, '--path', 'workspace', '--recursive', '--out', workedArtifactsDir, '--json'], { env: seedEnv })
    );
    assert.strictEqual(workedArt.environment_id, workedEnvId);
    assert.strictEqual(
      fs.readFileSync(path.join(workedArtifactsDir, 'workspace', 'src', 'utils', 'helper.py'), 'utf8'),
      'def ok():\n    return True\n'
    );
    assert(!fs.existsSync(path.join(workedArtifactsDir, 'workspace', '.git')), 'excluded .git never entered sandbox');
    ok('worked example: --seed -> environments.create -> upload extract=true -> submit -> artifacts round-trip verified');

    // ---- 6. Seeding into existing --env <id> (skips environments.create!) + single file + custom --seed-path ----
    const createsBeforeReuse = envCreateRequests.length;
    const reuseRes = await cli(
      [
        'research',
        'Run with extra helper file',
        '--agent',
        'antigravity',
        '--env',
        workedEnvId,
        '--seed',
        singlePy,
        '--seed-path',
        '/workspace/extras',
        '--yes',
      ],
      { env: seedEnv }
    );
    const reuseId = idOf(reuseRes.stdout);
    assert.strictEqual(envCreateRequests.length, createsBeforeReuse, 'existing --env <id> must NOT call environments:create');
    const reuseUpload = envUploadRequests[envUploadRequests.length - 1];
    assert.strictEqual(reuseUpload.envId, workedEnvId);
    assert.strictEqual(reuseUpload.subpath, 'workspace/extras');
    assert.strictEqual(reuseUpload.extract, true);
    assert.strictEqual(sentFor('Run with extra helper file').json.environment, workedEnvId);
    assert.strictEqual(qget(seedEnv.GEMCATCH_HOME, 'SELECT environment_id FROM tasks WHERE id = ?', reuseId).environment_id, workedEnvId);
    const extraArt = path.join(HOME, 'extra-artifacts');
    await out(['artifacts', reuseId, '--path', 'workspace/extras', '--recursive', '--out', extraArt], { env: seedEnv });
    assert.strictEqual(fs.readFileSync(path.join(extraArt, 'workspace', 'extras', 'standalone.py'), 'utf8'), 'print(42)\n');
    ok('seeding single file into existing --env <id> skips environments.create and extracts into --seed-path');

    // ---- 7. Git repository URL seeding + error credential redaction ----
    const createsBeforeRepo = envCreateRequests.length;
    const uploadsBeforeRepo = envUploadRequests.length;
    const repoRun = JSON.parse(
      await out(
        [
          'research',
          'Audit repository',
          '--agent',
          'antigravity',
          '--seed',
          'https://github.com/octocat/Spoon-Knife',
          '--seed-path',
          '/workspace/spoon',
          '--yes',
          '--json',
        ],
        { env: seedEnv }
      )
    );
    assert.strictEqual(envCreateRequests.length, createsBeforeRepo, 'repo URL seeding uses interaction environment config directly');
    assert.strictEqual(envUploadRequests.length, uploadsBeforeRepo, 'repo URL seeding performs zero archive uploads');
    const repoSent = sentFor('Audit repository').json;
    assert.deepStrictEqual(repoSent.environment, {
      type: 'remote',
      sources: [{ type: 'repository', source: 'https://github.com/octocat/Spoon-Knife', target: '/workspace/spoon' }],
    });
    assert(repoRun.environment_id && /^env_/.test(repoRun.environment_id), 'repo run persists server environment_id');

    const badCredRepo = await failOf(
      [
        'research',
        'failing repo',
        '--agent',
        'antigravity',
        '--seed',
        'https://x-oauth-basic:SUPERSECRETTOKEN99@github.com/octocat/BADREPO',
        '--yes',
      ],
      { env: seedEnv }
    );
    assert(!badCredRepo.stderr.includes('SUPERSECRETTOKEN99'), `error must mask repo URL secret: ${badCredRepo.stderr}`);
    ok('git repository --seed builds environment.sources repository payload and scrubs credentials on errors');

    // ---- 8. gemini-4-argon deprecation notice & mapping to gemini-4-carbon (research + legacy DB followup) ----
    const argonRun = await cli(
      ['research', 'argon compat run', '-a', 'antigravity', '--agent-model', 'gemini-4-argon', '--yes'],
      { env: seedEnv }
    );
    const argonId = idOf(argonRun.stdout);
    const notices = argonRun.stderr.match(/deprecated on 2026-12-15.*gemini-4-carbon/g) || [];
    assert.strictEqual(notices.length, 1, `expected exactly one stderr deprecation notice: ${argonRun.stderr}`);
    assert.strictEqual(sentFor('argon compat run').json.agent_config.model, 'gemini-4-carbon');
    assert.strictEqual(qget(seedEnv.GEMCATCH_HOME, 'SELECT agent_model FROM tasks WHERE id = ?', argonId).agent_model, 'gemini-4-carbon');
    await out(['watch', argonId], { env: seedEnv });

    // Legacy row with stored 'gemini-4-argon' follows up cleanly as 'gemini-4-carbon'
    const adb = new Database(path.join(seedEnv.GEMCATCH_HOME, 'tasks.db'));
    adb.prepare("UPDATE tasks SET agent_model = 'gemini-4-argon' WHERE id = ?").run(argonId);
    adb.close();
    const argonFu = await cli(['followup', argonId, 'follow up legacy argon', '--yes'], { env: seedEnv });
    assert(/deprecated on 2026-12-15.*gemini-4-carbon/.test(argonFu.stderr), argonFu.stderr);
    assert.strictEqual(sentFor('follow up legacy argon').json.agent_config.model, 'gemini-4-carbon');

    // batch + followup with --seed
    const batchBeforeCreates = envCreateRequests.length;
    await cli(
      ['batch', '-', '-a', 'antigravity', '--seed', sampleProj, '--yes'],
      { env: seedEnv, stdin: 'seed batch one\nseed batch two\n' }
    );
    assert.strictEqual(envCreateRequests.length, batchBeforeCreates + 2, 'batch with --env remote creates isolated sandbox per prompt');
    assert.notStrictEqual(
      sentFor('seed batch one').json.environment,
      sentFor('seed batch two').json.environment,
      'batch prompts receive separate seeded sandboxes'
    );
    const fuBeforeCreates = envCreateRequests.length;
    await cli(
      ['followup', argonId, 'follow up with extra file', '--seed', singlePy, '--seed-path', '/workspace/fu', '--yes'],
      { env: seedEnv }
    );
    assert.strictEqual(envCreateRequests.length, fuBeforeCreates, 'followup with --seed uploads directly into parent sandbox');
    assert.strictEqual(envUploadRequests[envUploadRequests.length - 1].subpath, 'workspace/fu');

    // --seed-exclude appends globs onto DEFAULT_EXCLUDES
    const exDryJson = JSON.parse(
      await out(
        ['research', 'ex', '-a', 'antigravity', '--seed', sampleProj, '--seed-exclude', '*.py', '--dry-run', '--json'],
        { env: seedEnv }
      )
    );
    assert.strictEqual(exDryJson.seed.file_count, 2, '--seed-exclude appends onto DEFAULT_EXCLUDES');
    ok('gemini-4-argon deprecation mapping, batch --seed, followup --seed, and --seed-exclude verified end-to-end');
  }

  // ========================================================================
  // v0.12.0 Stage 2: .gitignore packing, --seed-overwrite / 409, gemcatch seed,
  //                  stats token spend, export continuation rollups, test:live
  // ========================================================================
  {
    const s2Env = { GEMCATCH_HOME: path.join(HOME, 'v0120-stage2'), GEMCATCH_MODEL: '' };

    // ---- (a) tar.js .gitignore filtering & default gitignore:false ----
    const giProj = path.join(HOME, 'gi-proj');
    fs.mkdirSync(path.join(giProj, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(giProj, 'sub', 'deep'), { recursive: true });
    fs.writeFileSync(
      path.join(giProj, '.gitignore'),
      [
        '# comment line',
        '',
        '*.log',
        '!keep.log',
        'dist/',
        '/top.log',
        '**/*.tmp',
        '\\#hashfile.txt',
        '\\!bangfile.txt',
        'trail\\ ',
        '   ',
      ].join('\n')
    );
    fs.writeFileSync(path.join(giProj, 'sub', '.gitignore'), '!sub-keep.log\nlocal-only.txt\n');
    fs.writeFileSync(path.join(giProj, 'app.js'), 'console.log(1);\n');
    fs.writeFileSync(path.join(giProj, 'keep.log'), 'keep\n');
    fs.writeFileSync(path.join(giProj, 'drop.log'), 'drop\n');
    fs.writeFileSync(path.join(giProj, 'top.log'), 'root only\n');
    fs.writeFileSync(path.join(giProj, 'dist', 'bundle.js'), 'bundle\n');
    fs.writeFileSync(path.join(giProj, 'a.tmp'), 'tmp1\n');
    fs.writeFileSync(path.join(giProj, 'sub', 'deep', 'b.tmp'), 'tmp2\n');
    fs.writeFileSync(path.join(giProj, '#hashfile.txt'), 'hash\n');
    fs.writeFileSync(path.join(giProj, '!bangfile.txt'), 'bang\n');
    fs.writeFileSync(path.join(giProj, 'sub', 'top.log'), 'sub top\n');
    fs.writeFileSync(path.join(giProj, 'sub', 'sub-keep.log'), 'sub keep\n');
    fs.writeFileSync(path.join(giProj, 'sub', 'local-only.txt'), 'local\n');
    fs.writeFileSync(path.join(giProj, 'sub', 'ok.txt'), 'ok\n');

    // Note: trailing escaped space file only on platforms allowing trailing space filenames cleanly (non-win32)
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(giProj, 'trail '), 'trail\n');
    }

    // Default gitignore: false preserves ignored files
    const giOff = tar.inspectDirectory(giProj);
    assert(giOff.files.includes('drop.log'), 'gitignore:false default keeps drop.log');
    assert(giOff.files.includes('dist/bundle.js'), 'gitignore:false default keeps dist/bundle.js');
    assert(giOff.files.includes('sub/deep/b.tmp'), 'gitignore:false default keeps **/*.tmp');

    // gitignore: true applies nested .gitignore, comments, escaping, dist/, /top.log, **/*.tmp, !keep.log
    const giOn = tar.packDirectory(giProj, { gitignore: true, gzip: false });
    assert(giOn.files.includes('.gitignore'), '.gitignore itself is kept');
    assert(giOn.files.includes('app.js'));
    assert(giOn.files.includes('keep.log'), '!keep.log negation re-includes keep.log');
    assert(!giOn.files.includes('drop.log'), '*.log ignores drop.log');
    assert(!giOn.files.includes('top.log'), '/top.log ignores root top.log');
    assert(!giOn.files.includes('dist/bundle.js'), 'dist/ ignores dist directory');
    assert(!giOn.files.includes('a.tmp') && !giOn.files.includes('sub/deep/b.tmp'), '**/*.tmp ignores nested tmp files');
    assert(!giOn.files.includes('#hashfile.txt'), '\\# escapes leading comment character');
    assert(!giOn.files.includes('!bangfile.txt'), '\\! escapes leading negation character');
    assert(giOn.files.includes('sub/sub-keep.log'), 'nested .gitignore !sub-keep.log overrides parent *.log');
    assert(!giOn.files.includes('sub/local-only.txt'), 'nested .gitignore local-only.txt ignored');
    assert(giOn.files.includes('sub/ok.txt'));
    if (process.platform !== 'win32') {
      assert(!giOn.files.includes('trail '), 'escaped trailing space pattern matches file');
    }

    // /top.log anchored rule ignores root top.log while keeping sub/top.log
    const topProj = path.join(HOME, 'gi-top-only');
    fs.mkdirSync(path.join(topProj, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(topProj, '.gitignore'), '/top.log\n');
    fs.writeFileSync(path.join(topProj, 'top.log'), 'root\n');
    fs.writeFileSync(path.join(topProj, 'sub', 'top.log'), 'sub\n');
    const topRes = tar.inspectDirectory(topProj, { gitignore: true });
    assert(!topRes.files.includes('top.log'), '/top.log ignores root top.log');
    assert(topRes.files.includes('sub/top.log'), '/top.log does not ignore sub/top.log');

    // dist/ must NOT ignore a regular file named dist
    const distFileProj = path.join(HOME, 'gi-dist-file');
    fs.mkdirSync(distFileProj, { recursive: true });
    fs.writeFileSync(path.join(distFileProj, '.gitignore'), 'dist/\n');
    fs.writeFileSync(path.join(distFileProj, 'dist'), 'regular file named dist\n');
    const distFileRes = tar.inspectDirectory(distFileProj, { gitignore: true });
    assert(distFileRes.files.includes('dist'), 'dist/ directory rule does not ignore regular file named dist');
    ok('tar.js .gitignore: nested rules, comments, escaping, dist/, /top.log, **/*.tmp, !negation, and default gitignore:false');

    // ---- (b) --seed-gitignore & --no-seed-overwrite / --seed-overwrite validation, --dry-run, 409 vs overwrite ----
    const giBadErrs = [
      [['research', 'p', '--seed-gitignore'], /--seed-gitignore applies to --agent antigravity/],
      [['research', 'p', '--no-seed-overwrite'], /--seed-overwrite \/ --no-seed-overwrite applies to --agent antigravity/],
      [['research', 'p', '--seed-overwrite'], /--seed-overwrite \/ --no-seed-overwrite applies to --agent antigravity/],
      [['research', 'p', '-a', 'deep-research', '--seed-gitignore'], /--seed-gitignore applies to antigravity/],
      [['research', 'p', '-a', 'deep-research', '--no-seed-overwrite'], /--seed-overwrite \/ --no-seed-overwrite applies to antigravity/],
      [['research', 'p', '-a', 'antigravity', '--seed-gitignore'], /--seed-gitignore requires --seed/],
      [['research', 'p', '-a', 'antigravity', '--no-seed-overwrite'], /--seed-overwrite \/ --no-seed-overwrite requires --seed/],
      [['research', 'p', '-a', 'antigravity', '--seed', 'https://github.com/org/repo', '--seed-gitignore'], /--seed-gitignore applies to local paths/],
      [['research', 'p', '-a', 'antigravity', '--seed', 'https://github.com/org/repo', '--no-seed-overwrite'], /--seed-overwrite \/ --no-seed-overwrite applies to local paths/],
    ];
    for (const [args, re] of giBadErrs) {
      const bad = await failOf(args, { env: s2Env });
      assert(re.test(bad.stderr), `${args.join(' ')}: ${bad.stderr}`);
    }

    const dryGiHuman = await out(
      ['research', 'gi dry', '-a', 'antigravity', '--seed', giProj, '--seed-gitignore', '--no-seed-overwrite', '--dry-run'],
      { env: s2Env }
    );
    assert(/\.gitignore, no-overwrite/.test(dryGiHuman), `expected .gitignore, no-overwrite in dry-run: ${dryGiHuman}`);
    const dryGiJson = JSON.parse(
      await out(
        ['research', 'gi dry', '-a', 'antigravity', '--seed', giProj, '--seed-gitignore', '--no-seed-overwrite', '--dry-run', '--json'],
        { env: s2Env }
      )
    );
    assert.strictEqual(dryGiJson.seed.gitignore, true);
    assert.strictEqual(dryGiJson.seed.overwrite, false);
    assert.strictEqual(dryGiJson.seed.file_count, giOn.fileCount);

    // Seed initial environment with --seed-gitignore, then test 409 Conflict vs overwrite success
    const giRun = await cli(
      ['research', 'seed with gitignore', '-a', 'antigravity', '--seed', giProj, '--seed-gitignore', '--yes'],
      { env: s2Env }
    );
    const giTaskId = idOf(giRun.stdout);
    const giEnvId = qget(s2Env.GEMCATCH_HOME, 'SELECT environment_id FROM tasks WHERE id = ?', giTaskId).environment_id;
    assert(giEnvId, 'seeded task has environment_id');
    assert(Object.prototype.hasOwnProperty.call(envFiles.get(giEnvId).files, 'workspace/keep.log'), 'negated file uploaded');
    assert(!Object.prototype.hasOwnProperty.call(envFiles.get(giEnvId).files, 'workspace/drop.log'), 'gitignored file excluded');

    // Re-seeding same file into existing --env with --no-seed-overwrite hits 409 Conflict
    const conflictRun = await failOf(
      ['research', 'conflict test', '-a', 'antigravity', '--env', giEnvId, '--seed', path.join(giProj, 'app.js'), '--no-seed-overwrite', '--yes'],
      { env: s2Env }
    );
    assert(/409|already exists/i.test(conflictRun.stderr), `expected 409 conflict: ${conflictRun.stderr}`);

    // Re-seeding with --seed-overwrite updates the file cleanly
    fs.writeFileSync(path.join(giProj, 'app.js'), 'console.log(2);\n');
    await cli(
      ['research', 'overwrite test', '-a', 'antigravity', '--env', giEnvId, '--seed', path.join(giProj, 'app.js'), '--seed-overwrite', '--yes'],
      { env: s2Env }
    );
    assert.strictEqual(envFiles.get(giEnvId).files['workspace/app.js'].toString('utf8'), 'console.log(2);\n');
    ok('--seed-gitignore and --no-seed-overwrite / --seed-overwrite validation, dry-run, 409 Conflict, and overwrite verified');

    // ---- (c) gemcatch seed <task-id|env-id|environments/env-id> <source> ----
    const seedExtraDir = path.join(HOME, 'seed-cmd-dir');
    fs.mkdirSync(seedExtraDir, { recursive: true });
    fs.writeFileSync(path.join(seedExtraDir, '.gitignore'), '*.bak\n');
    fs.writeFileSync(path.join(seedExtraDir, 'data.json'), '{"v":1}\n');
    fs.writeFileSync(path.join(seedExtraDir, 'skip.bak'), 'backup\n');
    fs.writeFileSync(path.join(seedExtraDir, 'skip.log'), 'log\n');

    // Dry-run JSON by task-id
    const seedDryJson = JSON.parse(
      await out(
        ['seed', giTaskId, seedExtraDir, '--path', '/workspace/cmd', '--exclude', '*.log', '--gitignore', '--no-overwrite', '--dry-run', '--json'],
        { env: s2Env }
      )
    );
    assert.strictEqual(seedDryJson.environment_id, giEnvId);
    assert.strictEqual(seedDryJson.task_id, giTaskId);
    assert.strictEqual(seedDryJson.target, '/workspace/cmd');
    assert.strictEqual(seedDryJson.file_count, 2); // .gitignore + data.json
    assert.strictEqual(seedDryJson.overwrite, false);
    assert.strictEqual(seedDryJson.gitignore, true);
    assert.strictEqual(seedDryJson.dry_run, true);

    // Upload via task-id with --no-overwrite (first succeeds)
    const seedOk1 = JSON.parse(
      await out(
        ['seed', giTaskId, seedExtraDir, '--path', '/workspace/cmd', '--exclude', '*.log', '--gitignore', '--no-overwrite', '--json'],
        { env: s2Env }
      )
    );
    assert.strictEqual(seedOk1.environment_id, giEnvId);
    assert.strictEqual(seedOk1.file_count, 2);
    assert.strictEqual(envFiles.get(giEnvId).files['workspace/cmd/data.json'].toString('utf8'), '{"v":1}\n');
    assert(!Object.prototype.hasOwnProperty.call(envFiles.get(giEnvId).files, 'workspace/cmd/skip.bak'));
    assert(!Object.prototype.hasOwnProperty.call(envFiles.get(giEnvId).files, 'workspace/cmd/skip.log'));

    // Second upload to same target with --no-overwrite fails with 409 Conflict
    const seedConflict = await failOf(
      ['seed', giTaskId, seedExtraDir, '--path', '/workspace/cmd', '--exclude', '*.log', '--gitignore', '--no-overwrite'],
      { env: s2Env }
    );
    assert(/409|already exists/i.test(seedConflict.stderr), seedConflict.stderr);

    // Upload via raw env-id and environments/env-id
    fs.writeFileSync(path.join(seedExtraDir, 'data.json'), '{"v":2}\n');
    const seedByEnv = JSON.parse(
      await out(['seed', giEnvId, path.join(seedExtraDir, 'data.json'), '--path', '/workspace/cmd', '--json'], { env: s2Env })
    );
    assert.strictEqual(seedByEnv.environment_id, giEnvId);
    assert.strictEqual(seedByEnv.task_id, undefined);
    assert.strictEqual(envFiles.get(giEnvId).files['workspace/cmd/data.json'].toString('utf8'), '{"v":2}\n');

    fs.writeFileSync(path.join(seedExtraDir, 'data.json'), '{"v":3}\n');
    const seedByPrefixedEnv = JSON.parse(
      await out(['seed', `environments/${giEnvId}`, path.join(seedExtraDir, 'data.json'), '--path', '/workspace/cmd', '--overwrite', '--json'], { env: s2Env })
    );
    assert.strictEqual(seedByPrefixedEnv.environment_id, giEnvId);
    assert.strictEqual(envFiles.get(giEnvId).files['workspace/cmd/data.json'].toString('utf8'), '{"v":3}\n');

    // Errors on non-env task and repository URL
    const plainTaskId = await submit('plain non env task', [], { env: s2Env });
    const nonEnvErr = await failOf(['seed', plainTaskId, seedExtraDir], { env: s2Env });
    assert(/has no sandbox environment_id/.test(nonEnvErr.stderr), nonEnvErr.stderr);
    const repoSeedErr = await failOf(['seed', giTaskId, 'https://github.com/octocat/Spoon-Knife'], { env: s2Env });
    assert(/cannot be combined with an existing --env|only accepts local files or directories, not git repository URLs/.test(repoSeedErr.stderr), repoSeedErr.stderr);
    ok('gemcatch seed <task-id|env-id|environments/env-id>: --path, --exclude, --gitignore, --no-overwrite 409, --dry-run, and error cases');

    // ---- (d) stats token spend estimation ----
    const statsHome = path.join(HOME, 'stats-spend-home');
    fs.mkdirSync(statsHome, { recursive: true });
    // Initialize schema via CLI once, then insert representative usage rows
    await out(['stats', '--json'], { env: { GEMCATCH_HOME: statsHome } });
    const sdb = new Database(path.join(statsHome, 'tasks.db'));
    const ins = sdb.prepare(
      'INSERT INTO tasks (id, prompt, interaction_id, status, result, created_at, updated_at, model, agent, agent_model, kind, usage) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const now = Date.now();
    // 1. Model run (gemini-4-hydrogen) with cached + thought tokens:
    //    uncached 60k * $1.50/1M ($0.09) + cached 40k * $0.075/1M ($0.003) + (10k+5k) * $7.50/1M ($0.1125) = $0.2055
    ins.run('st_h1', 'p1', 'int_h1', 'completed', 'ok', now, now, 'gemini-4-hydrogen', null, null, 'task',
      JSON.stringify({ input_tokens: 100000, output_tokens: 10000, thought_tokens: 5000, cached_tokens: 40000, total_tokens: 115000 }));
    // 2. Antigravity run (gemini-4-neon) using camelCase SDK usage keys:
    //    uncached 40k * $3.00/1M ($0.12) + cached 10k * $0.15/1M ($0.0015) + (4k+1k) * $15.00/1M ($0.075) = $0.1965
    ins.run('st_ag1', 'p2', 'int_ag1', 'completed', 'ok', now + 1, now + 1, null, 'antigravity-preview-09-2026', 'gemini-4-neon', 'task',
      JSON.stringify({ promptTokenCount: 50000, candidatesTokenCount: 4000, thoughtsTokenCount: 1000, cachedContentTokenCount: 10000, totalTokenCount: 55000 }));
    // 3. Legacy gemini-4-argon Antigravity row -> resolves to gemini-4-carbon:
    //    20k * $4.00/1M ($0.08) + 2k * $20.00/1M ($0.04) = $0.12
    ins.run('st_arg', 'p3', 'int_arg', 'completed', 'ok', now + 2, now + 2, null, 'antigravity-preview-09-2026', 'gemini-4-argon', 'task',
      JSON.stringify({ total_input_tokens: 20000, total_output_tokens: 2000, total_tokens: 22000 }));
    // 4. Unpriced total-only row on gemini-4-hydrogen (no input/output breakdown -> unpriced)
    ins.run('st_tot', 'p4', 'int_tot', 'completed', 'ok', now + 3, now + 3, 'gemini-4-hydrogen', null, null, 'task',
      JSON.stringify({ total_tokens: 500 }));
    // 5. Unknown model row (unpriced)
    ins.run('st_unk', 'p5', 'int_unk', 'completed', 'ok', now + 4, now + 4, 'gemini-future-unknown', null, null, 'task',
      JSON.stringify({ input_tokens: 1000, output_tokens: 200, total_tokens: 1200 }));
    // 6. Deep Research run (included in token_usage and estimated_spend, excluded from token_spend)
    ins.run('st_dr1', 'p6', 'int_dr1', 'completed', 'report', now + 5, now + 5, null, 'deep-research-preview-04-2026', null, 'report',
      JSON.stringify({ input_tokens: 10000, output_tokens: 2000, total_tokens: 12000 }));
    sdb.close();

    const statsJson = JSON.parse(await out(['stats', '--json'], { env: { GEMCATCH_HOME: statsHome } }));
    assert.strictEqual(statsJson.token_usage.tasks, 6);
    assert.strictEqual(statsJson.token_usage.input_tokens, 181000);
    assert.strictEqual(statsJson.token_usage.output_tokens, 18200);
    assert.strictEqual(statsJson.token_usage.thought_tokens, 6000);
    assert.strictEqual(statsJson.token_usage.cached_tokens, 50000);
    assert.strictEqual(statsJson.token_usage.total_tokens, 205700);

    assert.strictEqual(statsJson.token_spend.priced_tasks, 3);
    assert.strictEqual(statsJson.token_spend.unpriced_tasks, 2);
    assert.strictEqual(statsJson.token_spend.estimated_usd, 0.522);
    assert.strictEqual(statsJson.token_spend.by_model.length, 4);
    assert.strictEqual(
      statsJson.token_spend.by_model.some((m) => /deep-research|argon/.test(m.model)),
      false,
      'Deep Research excluded and legacy gemini-4-argon folded into gemini-4-carbon'
    );
    const carbonRow = statsJson.token_spend.by_model.find((m) => m.model === 'gemini-4-carbon');
    assert.strictEqual(carbonRow.estimated_usd, 0.12);
    assert.strictEqual(carbonRow.free_tier, false);
    const hydroRow = statsJson.token_spend.by_model.find((m) => m.model === 'gemini-4-hydrogen');
    assert.strictEqual(hydroRow.tasks, 2);
    assert.strictEqual(hydroRow.total_tokens, 115500);
    assert.strictEqual(hydroRow.estimated_usd, 0.2055);
    assert.strictEqual(hydroRow.free_tier, true);
    const neonRow = statsJson.token_spend.by_model.find((m) => m.model === 'gemini-4-neon');
    assert.strictEqual(neonRow.estimated_usd, 0.1965);
    const unkRow = statsJson.token_spend.by_model.find((m) => m.model === 'gemini-future-unknown');
    assert.strictEqual(unkRow.estimated_usd, null);

    const statsHuman = await out(['stats'], { env: { GEMCATCH_HOME: statsHome } });
    assert(/Token usage: 205700 total \(181000 in, 18200 out, 6000 thought, 50000 cached\) across 6 task\(s\)\./.test(statsHuman), statsHuman);
    assert(/Token spend: \$0\.522000 across 3 priced task\(s\) \(standard paid-tier rates\), 2 unpriced\./.test(statsHuman), statsHuman);
    assert(/gemini-4-hydrogen.*2 task\(s\).*\$0\.205500 \(free tier available\)/.test(statsHuman), statsHuman);
    assert(/gemini-future-unknown.*1 task\(s\).*unpriced/.test(statsHuman), statsHuman);
    ok('stats --json and human token spend estimation verified across model, Antigravity, legacy argon, unpriced, and Deep Research');

    // ---- (e) export --format json continuation rollups ----
    const expHome = path.join(HOME, 'export-rollup-home');
    // Real 3-hop CLI continuation via REQCONT2
    const hop1Id = await submit('REQCONT2 three hop rollup', ['--tag', 'roll'], { env: { GEMCATCH_HOME: expHome } });
    await out(['watch', hop1Id, '--continue'], { env: { GEMCATCH_HOME: expHome } });
    // Also a normal non-continuation task in the same tag
    const plainExpId = await submit('plain export row', ['--tag', 'roll'], { env: { GEMCATCH_HOME: expHome } });
    await out(['watch', plainExpId], { env: { GEMCATCH_HOME: expHome } });

    const cliExport = JSON.parse(await out(['export', '--tag', 'roll', '--format', 'json'], { env: { GEMCATCH_HOME: expHome } }));
    const cliPlainRow = cliExport.find((r) => r.id === plainExpId);
    assert(cliPlainRow && !('continuation' in cliPlainRow), 'non-continuation row has no continuation rollup');
    const cliContRow = cliExport.find((r) => r.kind === 'continuation');
    assert(cliContRow && cliContRow.continuation, 'CLI 3-hop continuation row carries continuation rollup');
    assert.strictEqual(cliContRow.continuation.root_id, hop1Id);
    assert.strictEqual(cliContRow.continuation.hops, 3);
    assert.strictEqual(cliContRow.continuation.hop_ids.length, 3);
    assert.strictEqual(cliContRow.continuation.hop_ids[0], hop1Id);
    assert.strictEqual(cliContRow.continuation.usage.total_tokens, 65536 * 2 + 42);

    // Verify full input/output/thought/cached token summing across a 3-hop chain
    const edb = new Database(path.join(expHome, 'tasks.db'));
    const [h1, h2, h3] = cliContRow.continuation.hop_ids;
    const updUsage = edb.prepare('UPDATE tasks SET usage = ? WHERE id = ?');
    updUsage.run(JSON.stringify({ input_tokens: 100, output_tokens: 50, thought_tokens: 10, cached_tokens: 20, total_tokens: 160 }), h1);
    updUsage.run(JSON.stringify({ input_tokens: 200, output_tokens: 60, thought_tokens: 15, cached_tokens: 30, total_tokens: 275 }), h2);
    updUsage.run(JSON.stringify({ input_tokens: 300, output_tokens: 70, thought_tokens: 25, cached_tokens: 40, total_tokens: 395 }), h3);
    edb.close();

    const summedExport = JSON.parse(await out(['export', '--tag', 'roll', '--format', 'json'], { env: { GEMCATCH_HOME: expHome } }));
    const summedCont = summedExport.find((r) => r.id === h3);
    assert.deepStrictEqual(summedCont.continuation, {
      root_id: h1,
      hops: 3,
      hop_ids: [h1, h2, h3],
      usage: {
        input_tokens: 600,
        output_tokens: 180,
        thought_tokens: 50,
        cached_tokens: 90,
        total_tokens: 830,
      },
    });
    assert(!('continuation' in summedExport.find((r) => r.id === plainExpId)), 'non-continuation row unchanged');
    ok('export --format json continuation rollups sum 3-hop usage and leave non-continuation rows unchanged');

    // ---- (f) test-live-smoke.js verification (--dry-run, missing key, --suite seed against mock) ----
    const runLiveSmoke = (args, envOverrides) =>
      new Promise((resolve, reject) => {
        const env = Object.assign({}, testEnv(), envOverrides || {});
        for (const [k, v] of Object.entries(env)) {
          if (v === undefined) delete env[k];
        }
        const child = spawn(process.execPath, [path.join(__dirname, 'test-live-smoke.js')].concat(args), {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => (stdout += d));
        child.stderr.on('data', (d) => (stderr += d));
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.end();
      });

    const drySmoke = await runLiveSmoke(['--dry-run'], { GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined });
    assert.strictEqual(drySmoke.code, 0, `--dry-run must exit 0: ${drySmoke.stderr}`);
    assert(/Dry run \(all\):/.test(drySmoke.stdout), drySmoke.stdout);

    const noKeySmoke = await runLiveSmoke(['--yes'], { GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined });
    assert.strictEqual(noKeySmoke.code, 2, `missing API key must exit 2: ${noKeySmoke.stderr}`);
    assert(/GEMINI_API_KEY.*https:\/\/aistudio\.google\.com\/apikey/s.test(noKeySmoke.stderr), noKeySmoke.stderr);

    const badSuiteSmoke = await runLiveSmoke(['--suite', 'invalid-suite'], {});
    assert.strictEqual(badSuiteSmoke.code, 1, `invalid suite must exit 1: ${badSuiteSmoke.stderr}`);

    const seedSmoke = await runLiveSmoke(['--suite', 'seed', '--yes'], { GEMCATCH_HOME: undefined });
    assert.strictEqual(seedSmoke.code, 0, `live-smoke --suite seed failed (${seedSmoke.code}):\n${seedSmoke.stdout}\n${seedSmoke.stderr}`);
    assert(/Live smoke suite 'seed' passed\./.test(seedSmoke.stdout), seedSmoke.stdout);
    ok('test-live-smoke.js --dry-run (exit 0), missing key (exit 2), and --suite seed --yes against mock passed');
  }

  // ---- v0.13.0: memoization, UNIQUE spend lease, empirical cost quantiles, and verify DAG ----
  {
    const geminiMod = require('./gemini');
    const verifyMod = require('./verify');

    // ---- (1) Content-addressed SHA-256 key determinism & sensitivity ----
    const tmpKeyDir = fs.mkdtempSync(path.join(HOME, 'ckey-'));
    const attachFile = path.join(tmpKeyDir, 'report.pdf');
    fs.writeFileSync(attachFile, Buffer.from('%PDF-1.4 memoization test v1'));
    const seedDir = path.join(tmpKeyDir, 'seed-ws');
    fs.mkdirSync(seedDir, { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'app.js'), 'console.log("v1");\n');

    const baseKeySpec = {
      prompt: '  Compare EU AI Act\r\nvs UK guidance  ',
      model: 'gemini-4-hydrogen',
      systemInstruction: 'Be concise.',
      thinkingLevel: 'high',
      maxOutputTokens: 4096,
      files: [{ source: attachFile, path: attachFile, type: 'document', mime_type: 'application/pdf', via: 'inline' }],
    };
    const key1 = geminiMod.computeContentKey(baseKeySpec);
    const key2 = geminiMod.computeContentKey({
      ...baseKeySpec,
      prompt: 'Compare EU AI Act\nvs UK guidance',
      model: 'models/GEMINI-4-HYDROGEN',
    });
    assert(/^[0-9a-f]{64}$/.test(key1), `content key should be 64-char sha256 hex: ${key1}`);
    assert.strictEqual(key1, key2, 'normalized prompt and model id produce identical content keys');

    const keyDiffModel = geminiMod.computeContentKey({ ...baseKeySpec, model: 'gemini-4-neon' });
    const keyDiffSys = geminiMod.computeContentKey({ ...baseKeySpec, systemInstruction: 'Be verbose.' });
    const keyDiffOpt = geminiMod.computeContentKey({ ...baseKeySpec, thinkingLevel: 'low' });
    const keyDiffSlice = geminiMod.computeContentKey({
      ...baseKeySpec,
      files: [{ ...baseKeySpec.files[0], processing: { type: 'static', page_options: { start_page: 1, end_page: 2 } } }],
    });
    assert.notStrictEqual(key1, keyDiffModel, 'different model changes content key');
    assert.notStrictEqual(key1, keyDiffSys, 'different system instruction changes content key');
    assert.notStrictEqual(key1, keyDiffOpt, 'different thinking_level changes content key');
    assert.notStrictEqual(key1, keyDiffSlice, 'different slice changes content key');

    // Editing attachment bytes invalidates content key
    fs.writeFileSync(attachFile, Buffer.from('%PDF-1.4 memoization test v2'));
    const keyDiffBytes = geminiMod.computeContentKey(baseKeySpec);
    assert.notStrictEqual(key1, keyDiffBytes, 'modifying attached file bytes changes content key');

    // Editing local seed file bytes invalidates content key
    const seedSpec = {
      prompt: 'Audit repo',
      agent: 'antigravity',
      agentModel: 'gemini-4-carbon',
      seed: { kind: 'local', source: seedDir, target: '/workspace', overwrite: true },
    };
    const seedKey1 = geminiMod.computeContentKey(seedSpec);
    fs.writeFileSync(path.join(seedDir, 'app.js'), 'console.log("v2");\n');
    const seedKey2 = geminiMod.computeContentKey(seedSpec);
    assert.notStrictEqual(seedKey1, seedKey2, 'modifying local seed bytes changes content key');
    ok('content-addressed SHA-256 key is deterministic and sensitive to prompt, model, options, attachment bytes, and seed bytes');

    // ---- (2) Additive schema migration (0.12.0 -> 0.13.0) & direct SQLite UNIQUE spend lease unit tests ----
    const leaseHome = path.join(HOME, 'lease-unit-home');
    fs.mkdirSync(leaseHome, { recursive: true });
    // Create a 0.12.0 DB lacking content_key, estimated_cost_usd, and spend_leases table
    const preDb = new Database(path.join(leaseHome, 'tasks.db'));
    preDb.exec(
      "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', " +
        'result TEXT, created_at INTEGER, model TEXT, system_instruction TEXT, tag TEXT, error TEXT, usage TEXT, ' +
        "updated_at INTEGER, agent TEXT, citations TEXT, collaborative_planning INTEGER, previous_interaction_id TEXT, " +
        "kind TEXT DEFAULT 'task', parent_id TEXT, tools_json TEXT, attachments_json TEXT, visualization TEXT, " +
        'images_json TEXT, thinking_level TEXT, max_output_tokens INTEGER, continuation_token TEXT, ' +
        'last_event_id TEXT, environment_id TEXT, agent_model TEXT)'
    );
    preDb
      .prepare('INSERT INTO tasks (id, prompt, interaction_id, status, result, created_at, model) VALUES (?,?,?,?,?,?,?)')
      .run('old12001', 'legacy 0.12 row', 'int_legacy12', 'completed', 'old answer', Date.now() - 5000, 'gemini-4-hydrogen');
    preDb.close();

    // Load db.js in a fresh child-like require scoped to leaseHome via node -e or clean require cache
    const prevHome = process.env.GEMCATCH_HOME;
    process.env.GEMCATCH_HOME = leaseHome;
    delete require.cache[require.resolve('./db')];
    const leaseStore = require('./db');
    try {
      const legacyRow = leaseStore.getTask('old12001');
      assert.strictEqual(legacyRow.result, 'old answer', '0.12.0 row survives migration');
      assert.strictEqual(legacyRow.content_key, null);
      assert.strictEqual(legacyRow.estimated_cost_usd, null);

      // Atomic UNIQUE spend lease acquisition, contention, heartbeat, TTL expiry, and release
      const lk = 'a'.repeat(64);
      const a1 = leaseStore.acquireSpendLease(lk, { owner: 'worker-a', ttlMs: 5000, now: 1000 });
      assert.strictEqual(a1.acquired, true, 'first owner acquires spend lease');
      assert.strictEqual(a1.lease.expires_at, 6000);

      const a2 = leaseStore.acquireSpendLease(lk, { owner: 'worker-b', ttlMs: 5000, now: 2000 });
      assert.strictEqual(a2.acquired, false, 'second owner blocked by SQLite UNIQUE constraint');
      assert.strictEqual(a2.lease.owner, 'worker-a');

      // Heartbeat extends TTL
      assert.strictEqual(leaseStore.heartbeatSpendLease(lk, 'worker-b', { ttlMs: 5000, now: 4000 }), false, 'wrong owner cannot heartbeat');
      assert.strictEqual(leaseStore.heartbeatSpendLease(lk, 'worker-a', { ttlMs: 5000, now: 4000 }), true, 'active owner extends TTL');
      assert.strictEqual(leaseStore.getSpendLease(lk, 7000).expires_at, 9000, 'extended lease still active at t=7000');

      // Expired lease is atomically purged and re-acquired by worker-b
      const a3 = leaseStore.acquireSpendLease(lk, { owner: 'worker-b', ttlMs: 5000, now: 9001 });
      assert.strictEqual(a3.acquired, true, 'expired lease reclaimed atomically');
      assert.strictEqual(a3.lease.owner, 'worker-b');

      // Owner-guarded release
      assert.strictEqual(leaseStore.releaseSpendLease(lk, 'worker-a'), false, 'non-owner cannot release');
      assert.strictEqual(leaseStore.releaseSpendLease(lk, 'worker-b'), true, 'owner releases lease');
      assert.strictEqual(leaseStore.getSpendLease(lk, 9500), null, 'released lease is gone');
    } finally {
      leaseStore.close();
      delete require.cache[require.resolve('./db')];
      if (prevHome === undefined) delete process.env.GEMCATCH_HOME;
      else process.env.GEMCATCH_HOME = prevHome;
    }
    ok('0.12.0 -> 0.13.0 schema migration and atomic SQLite UNIQUE spend lease (acquire, contend, heartbeat, expire, release) verified');

    // ---- (3) CLI end-to-end memoization, --no-cache, --force, agent cache hit, batch dedupe, and concurrent spend lease race ----
    const memoHome = path.join(HOME, 'memo-cli-home');
    const memoEnv = { GEMCATCH_HOME: memoHome };

    const bodiesBeforeMemo = bodies.length;
    const firstMemo = await cli(['research', 'Memoized solar report', '-w', '--json'], { env: memoEnv });
    const firstMemoJson = JSON.parse(firstMemo.stdout);
    assert.strictEqual(firstMemoJson.status, 'completed');
    assert.strictEqual(bodies.length, bodiesBeforeMemo + 1, 'initial run submits once');

    // Second identical run hits SQLite memoization cache with ZERO API calls
    const hitMemo = await cli(['research', '  Memoized solar report  ', '--json'], { env: memoEnv });
    const hitMemoJson = JSON.parse(hitMemo.stdout);
    assert.strictEqual(hitMemoJson.cached, true, 'identical normalized prompt is served from memoization cache');
    assert.strictEqual(hitMemoJson.id, firstMemoJson.id);
    assert.strictEqual(bodies.length, bodiesBeforeMemo + 1, 'cache hit makes zero API requests');

    // Watch mode cache hit also serves immediately with zero spend
    const hitWatch = await cli(['research', 'Memoized solar report', '-w'], { env: memoEnv });
    assert.strictEqual(hitWatch.stdout.trim(), ANSWER);
    assert(/Cache hit:.*0 spend/.test(hitWatch.stderr), hitWatch.stderr);
    assert.strictEqual(bodies.length, bodiesBeforeMemo + 1);

    // Dry-run surfaces cache_hit and content_key
    const memoDry = JSON.parse(await out(['research', 'Memoized solar report', '--dry-run', '--json'], { env: memoEnv }));
    assert.strictEqual(memoDry.cache_hit.id, firstMemoJson.id);
    assert(/^[0-9a-f]{64}$/.test(memoDry.content_key));

    // --no-cache bypasses completed cache and submits fresh
    const noCacheRun = JSON.parse(await out(['research', 'Memoized solar report', '--no-cache', '--json'], { env: memoEnv }));
    assert.notStrictEqual(noCacheRun.id, firstMemoJson.id, '--no-cache submits a fresh task');
    assert.strictEqual(noCacheRun.cached, undefined);
    assert.strictEqual(bodies.length, bodiesBeforeMemo + 2);
    // Complete the --no-cache run so its lease releases
    await out(['watch', noCacheRun.id, '-i', '0.05'], { env: memoEnv });

    // Agent memoization: completed Deep Research run serves from cache WITHOUT requiring --yes on non-TTY!
    const agBodiesBefore = bodies.length;
    const agFirst = JSON.parse(
      await out(['research', 'Agent cached topic', '--agent', 'deep-research', '--yes', '-w', '--json'], { env: memoEnv })
    );
    assert.strictEqual(agFirst.status, 'completed');
    assert.strictEqual(bodies.length, agBodiesBefore + 1);
    const agCached = JSON.parse(
      await out(['research', 'Agent cached topic', '--agent', 'deep-research', '--json'], { env: memoEnv })
    );
    assert.strictEqual(agCached.cached, true, 'completed agent task hits cache with zero spend and no --yes prompt');
    assert.strictEqual(agCached.id, agFirst.id);
    assert.strictEqual(bodies.length, agBodiesBefore + 1);

    // In-flight spend lease: fire-and-forget SLOW task holds lease; second call does not double-spend; -w attaches and finishes
    const leaseBodiesBefore = bodies.length;
    const slowLease1 = JSON.parse(await out(['research', 'SLOW leased duplicate test', '--json'], { env: memoEnv }));
    assert.strictEqual(bodies.length, leaseBodiesBefore + 1);
    const slowLease2 = JSON.parse(await out(['research', 'SLOW leased duplicate test', '--json'], { env: memoEnv }));
    assert.strictEqual(slowLease2.lease_held, true, 'duplicate in-flight submit returns active spend lease');
    assert.strictEqual(slowLease2.id, slowLease1.id);
    assert.strictEqual(bodies.length, leaseBodiesBefore + 1, 'duplicate in-flight call makes zero extra API submits');

    // -w attaches to the in-flight leased task and completes it without submitting a second interaction
    const attachedWatch = await cli(['research', 'SLOW leased duplicate test', '-w'], { env: memoEnv });
    assert.strictEqual(attachedWatch.stdout.trim(), ANSWER);
    assert(/attaching watch \(no double-spend\)/i.test(attachedWatch.stderr), attachedWatch.stderr);
    assert.strictEqual(bodies.length, leaseBodiesBefore + 1, 'watch attachment made zero extra API submits');

    // Once completed, the lease row is released and the next run hits memoization cache
    const leaseDbCheck = new Database(path.join(memoHome, 'tasks.db'));
    const remainingLeases = leaseDbCheck.prepare('SELECT COUNT(*) AS n FROM spend_leases WHERE task_id = ?').get(slowLease1.id).n;
    leaseDbCheck.close();
    assert.strictEqual(remainingLeases, 0, 'completed task releases its spend lease');

    // Failed submit releases lease immediately so retry is not blocked
    const failSubmitErr = await cli(['research', 'retryable after bad key', '--json'], {
      env: { ...memoEnv, GEMINI_API_KEY: 'WRONG' },
    }).catch((e) => e);
    assert.notStrictEqual(failSubmitErr.code, 0);
    const afterFailOk = JSON.parse(await out(['research', 'retryable after bad key', '--json'], { env: memoEnv }));
    assert(afterFailOk.id && !afterFailOk.lease_held, 'failed submit released spend lease so retry succeeded');
    await out(['watch', afterFailOk.id, '-i', '0.05'], { env: memoEnv });

    // Concurrent race: two simultaneous CLI processes for the exact same prompt -> EXACTLY 1 API submit!
    const raceBodiesBefore = bodies.length;
    const [rA, rB] = await Promise.all([
      cli(['research', 'SLOW concurrent unique lease race', '--json'], { env: memoEnv }),
      cli(['research', 'SLOW concurrent unique lease race', '--json'], { env: memoEnv }),
    ]);
    const jA = JSON.parse(rA.stdout);
    const jB = JSON.parse(rB.stdout);
    assert.strictEqual(bodies.length, raceBodiesBefore + 1, 'concurrent duplicate jobs hit UNIQUE spend lease and submit exactly once');
    const winners = [jA, jB].filter((x) => !x.lease_held);
    const losers = [jA, jB].filter((x) => x.lease_held);
    assert.strictEqual(winners.length, 1, 'exactly one concurrent process acquires the spend lease');
    assert.strictEqual(losers.length, 1, 'the racing process sees lease_held=true');

    // --force bypasses active spend lease and submits a fresh request
    const forced = JSON.parse(await out(['research', 'SLOW concurrent unique lease race', '--force', '--json'], { env: memoEnv }));
    assert(!forced.lease_held && forced.id !== winners[0].id, '--force bypasses active spend lease');
    assert.strictEqual(bodies.length, raceBodiesBefore + 2);

    // Batch deduplication: cached + in-file duplicate + fresh prompt submits ONLY fresh prompt once
    const mixFile = path.join(HOME, 'batch-memo-mix.txt');
    fs.writeFileSync(mixFile, 'Memoized solar report\nBrand new batch item\nBrand new batch item\n');
    const batchBodiesBefore = bodies.length;
    const mixJson = JSON.parse(await out(['batch', mixFile, '--json'], { env: memoEnv }));
    assert.strictEqual(mixJson.submitted.length, 1, 'only the single net new prompt is submitted');
    assert.strictEqual(mixJson.cached.length, 1, 'completed prompt served from cache');
    assert.strictEqual(mixJson.in_flight.length, 1, 'duplicate prompt within same batch file deduplicated');
    assert.strictEqual(bodies.length, batchBodiesBefore + 1, 'batch made exactly 1 API request');
    ok('CLI memoization (--no-cache/--force), agent 0-spend cache hit, batch dedupe, and concurrent UNIQUE spend lease race verified');

    // ---- (4) Empirical cost quantiles (unit + stats + pre-flight --dry-run / confirmSpend) ----
    const dist = geminiMod.summarizeDistribution([0.01, 0.02, 0.03, 0.04, 0.1], 6);
    assert.strictEqual(dist.count, 5);
    assert.strictEqual(dist.min, 0.01);
    assert.strictEqual(dist.p50, 0.03);
    assert.strictEqual(dist.p75, 0.04);
    assert.strictEqual(dist.p90, 0.076);
    assert.strictEqual(dist.p95, 0.088);
    assert.strictEqual(dist.max, 0.1);
    assert.strictEqual(dist.mean, 0.04);

    const qHome = path.join(HOME, 'quantiles-home');
    await out(['stats', '--json'], { env: { GEMCATCH_HOME: qHome } });
    const qDb = new Database(path.join(qHome, 'tasks.db'));
    const qIns = qDb.prepare(
      'INSERT INTO tasks (id, prompt, interaction_id, status, result, created_at, updated_at, model, agent, agent_model, kind, usage, estimated_cost_usd) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const nowTs = Date.now();
    // 5 completed gemini-4-hydrogen tasks with escalating token usage -> known USD costs:
    // input $1.5/1M, output $7.5/1M:
    // 10k in + 2k out = 0.015 + 0.015 = $0.03
    // 20k in + 4k out = $0.06
    // 30k in + 6k out = $0.09
    // 40k in + 8k out = $0.12
    // 100k in + 20k out = $0.30
    const hydroSamples = [1, 2, 3, 4, 10];
    hydroSamples.forEach((mult, idx) => {
      qIns.run(
        `qh00000${idx}`,
        `q prompt ${idx}`,
        `int_qh_${idx}`,
        'completed',
        'ok',
        nowTs + idx,
        nowTs + idx,
        'gemini-4-hydrogen',
        null,
        null,
        'task',
        JSON.stringify({ input_tokens: 10000 * mult, output_tokens: 2000 * mult, total_tokens: 12000 * mult }),
        null
      );
    });
    // 3 completed deep-research tasks with explicit recorded estimated_cost_usd
    [1.2, 2.0, 2.8].forEach((usd, idx) => {
      qIns.run(
        `qd00000${idx}`,
        `dr q ${idx}`,
        `int_qd_${idx}`,
        'completed',
        'report',
        nowTs + 20 + idx,
        nowTs + 20 + idx,
        null,
        'deep-research-preview-04-2026',
        null,
        'task',
        null,
        usd
      );
    });
    qDb.close();

    const qStatsJson = JSON.parse(await out(['stats', '--json'], { env: { GEMCATCH_HOME: qHome } }));
    assert(qStatsJson.cost_quantiles && qStatsJson.cost_quantiles.by_target.length === 2, JSON.stringify(qStatsJson.cost_quantiles));
    const hydroQ = qStatsJson.cost_quantiles.by_target.find((b) => b.model === 'gemini-4-hydrogen');
    assert.strictEqual(hydroQ.usd.count, 5);
    assert.strictEqual(hydroQ.usd.p50, 0.09);
    assert.strictEqual(hydroQ.usd.p75, 0.12);
    assert.strictEqual(hydroQ.usd.p90, 0.228);
    assert.strictEqual(hydroQ.usd.p95, 0.264);
    const drQ = qStatsJson.cost_quantiles.by_target.find((b) => b.agent === 'deep-research-preview-04-2026');
    assert.strictEqual(drQ.usd.p50, 2.0);
    assert.strictEqual(drQ.usd.p95, 2.72);

    const qStatsHuman = await out(['stats'], { env: { GEMCATCH_HOME: qHome } });
    assert(/Cost quantiles \(completed runs\):/.test(qStatsHuman), qStatsHuman);
    assert(/gemini-4-hydrogen.*5 run\(s\).*p50 \$0\.090000.*p90 \$0\.228000.*p95 \$0\.264000/.test(qStatsHuman), qStatsHuman);

    // Pre-flight --dry-run (model + agent) and spend confirmation show empirical quantiles
    const modelDryQ = await out(['research', 'fresh estimate check', '-m', 'gemini-4-hydrogen', '--dry-run'], {
      env: { GEMCATCH_HOME: qHome },
    });
    assert(/Empirical cost \(5 completed run\(s\) on gemini-4-hydrogen\): p50 \$0\.090000/.test(modelDryQ), modelDryQ);
    const modelDryQJson = JSON.parse(
      await out(['research', 'fresh estimate check', '-m', 'gemini-4-hydrogen', '--dry-run', '--json'], {
        env: { GEMCATCH_HOME: qHome },
      })
    );
    assert.strictEqual(modelDryQJson.empirical_cost_quantiles.usd.p95, 0.264);
    const agentDryQ = await out(['research', 'fresh dr check', '--agent', 'deep-research', '--dry-run'], {
      env: { GEMCATCH_HOME: qHome },
    });
    assert(/Empirical cost \(3 completed run\(s\) on deep-research-preview-04-2026\): p50 \$2\.000000/.test(agentDryQ), agentDryQ);
    ok('empirical cost quantiles (p50/p75/p90/p95) verified in unit math, stats, and pre-flight dry-run/spend estimation');

    // ---- (5) verify DAG unit tests (injectable fetchImpl & modelRunner: pass, fail/conflict, and unreachable=inconclusive) ----
    // Linear stripHtml: drops script/style blocks even with trailing whitespace in closing tag, and decodes entities in one pass
    assert.strictEqual(
      verifyMod.stripHtml('<p>Hello<script type="text/javascript">var x=1;</script > <STYLE>.a{}</STYLE\t>World &amp;lt;ok&amp;gt; &quot;hi&quot; &#39;yo&#39;</p>'),
      'Hello World &lt;ok&gt; "hi" \'yo\'',
      'stripHtml must handle closing-tag whitespace and avoid double-unescaping entities'
    );

    const makeRes = (status, body, contentType = 'text/html') => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? contentType : null) },
      text: async () => body,
    });

    // 5a. PASS path: reachable 200 OK corroborating claim + agreeing cross-model runner
    const passReport = await verifyMod.runVerificationDag(
      {
        id: 't_pass',
        prompt: 'When do EU AI Act high-risk obligations begin?',
        model: 'gemini-4-hydrogen',
        text: 'The EU AI Act phases in high-risk obligations from August 2026 across member states [1].',
        citations: [{ title: 'EUR-Lex EU AI Act', url: 'https://example.test/eu-ai-act' }],
      },
      {
        models: ['gemini-4-neon'],
        fetchImpl: async () =>
          makeRes(200, '<html><body><p>The EU AI Act phases in high-risk obligations from August 2026 across member states.</p></body></html>'),
        modelRunner: async () => ({
          verdicts: [{ id: 'c1', verdict: 'pass', rationale: 'Confirmed August 2026 effective date.' }],
        }),
      }
    );
    assert.strictEqual(passReport.verdict, 'pass', JSON.stringify(passReport));
    assert.strictEqual(passReport.summary.claims_pass, 1);
    assert.strictEqual(passReport.summary.citations_pass, 1);
    assert.strictEqual(passReport.dag.nodes.length, 4);
    assert.strictEqual(passReport.dag.edges.length, 5);
    assert.strictEqual(passReport.diff.agreements.length, 1);

    // 5b. FAIL / CONFLICT path: cross-model conflict + contradicting reachable source
    const failReport = await verifyMod.runVerificationDag(
      {
        id: 't_fail',
        prompt: 'Check EU AI Act timeline',
        model: 'gemini-4-hydrogen',
        text: 'The EU AI Act phases in high-risk obligations from August 2026 across member states [1].',
        citations: [{ title: 'EUR-Lex EU AI Act', url: 'https://example.test/eu-ai-act-conflict' }],
      },
      {
        models: ['gemini-4-neon'],
        comparisons: [
          {
            id: 't_other',
            label: 'gemini-3.8-flash (t_other)',
            model: 'gemini-3.8-flash',
            text: 'The EU AI Act phases in high-risk obligations from January 2031 across member states.',
            citations: [{ title: 'Other source', url: 'https://example.test/other' }],
          },
        ],
        fetchImpl: async () =>
          makeRes(200, '<html><body><p>The EU AI Act phases in high-risk obligations from January 2031 across member states.</p></body></html>'),
        modelRunner: async () => ({
          verdicts: [{ id: 'c1', verdict: 'fail', rationale: 'Date contradicts official schedule.' }],
        }),
      }
    );
    assert.strictEqual(failReport.verdict, 'fail', JSON.stringify(failReport));
    assert.strictEqual(failReport.summary.claims_fail, 1);
    assert.strictEqual(failReport.summary.citations_fail, 1);
    assert.strictEqual(failReport.diff.conflicts.length, 1);
    assert.strictEqual(failReport.citations[0].reason, 'source_contradiction');

    // 5c. CRITICAL GUARDRAIL: Unreachable / timed-out / blocked / 401 / 403 / 404 / 429 / 503 / CAPTCHA / network error / --no-fetch
    // MUST ALWAYS be explicitly labeled `inconclusive` (NEVER fabricated as pass or fail!)
    const unreachableCases = [
      ['network_error', async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9'); }],
      ['timeout', async () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; }],
      ['blocked', async () => makeRes(403, 'Forbidden')],
      ['blocked', async () => makeRes(429, 'Too Many Requests')],
      ['blocked', async () => makeRes(401, 'Unauthorized')],
      ['server_error', async () => makeRes(503, 'Service Unavailable')],
      ['unreachable_status', async () => makeRes(404, 'Not Found')],
      ['blocked', async () => makeRes(200, '<html><body>Just a moment... Verify you are human</body></html>')],
    ];
    for (const [expectedReason, fakeFetch] of unreachableCases) {
      const incReport = await verifyMod.runVerificationDag(
        {
          id: 't_inc',
          prompt: 'Check citation guardrail',
          model: 'gemini-4-hydrogen',
          text: 'The EU AI Act phases in high-risk obligations from August 2026 across member states [1].',
          citations: [{ title: 'Guarded source', url: 'https://example.test/guarded?token=SEKRIT-VERIFY-99' }],
        },
        {
          fetchImpl: fakeFetch,
          models: ['gemini-4-neon'],
          modelRunner: async () => ({
            verdicts: [{ id: 'c1', verdict: 'pass', rationale: 'Model agrees, but cited URL is unreachable.' }],
          }),
        }
      );
      assert.strictEqual(incReport.citations[0].verdict, 'inconclusive', `${expectedReason} must be inconclusive, not pass/fail`);
      assert.strictEqual(incReport.citations[0].reason, expectedReason, `expected reason ${expectedReason}`);
      assert.strictEqual(incReport.claims[0].verdict, 'inconclusive', 'cited claim with unreachable URL must remain inconclusive');
      assert.strictEqual(incReport.verdict, 'inconclusive', 'overall verdict must be inconclusive, never fabricated pass/fail');
      assert(!JSON.stringify(incReport).includes('SEKRIT-VERIFY-99'), 'URL token must be masked in verify report');
    }

    // Also verify --no-fetch (skipFetch) and erroring modelRunner both yield inconclusive
    const skippedReport = await verifyMod.runVerificationDag(
      {
        id: 't_skip',
        prompt: 'Skip fetch check',
        text: 'Quantum error correction reduced logical error rates below threshold in 2026 [1].',
        citations: [{ title: 'Paper', url: 'https://example.test/paper' }],
      },
      {
        skipFetch: true,
        models: ['gemini-4-neon'],
        modelRunner: async () => { throw new Error('simulated verifier outage'); },
      }
    );
    assert.strictEqual(skippedReport.verdict, 'inconclusive');
    assert.strictEqual(skippedReport.citations[0].reason, 'fetch_skipped');
    assert.strictEqual(skippedReport.claims[0].cross_model[0].verdict, 'inconclusive');
    ok('verify.js DAG unit tests: pass, fail/conflict, and every unreachable/timeout/blocked/CAPTCHA/error=inconclusive guardrail verified');

    // ---- (6) End-to-end CLI `gemcatch verify` against local mock citation HTTP server + mock Interactions API ----
    const citationServer = http.createServer((req, res) => {
      if (req.url === '/ok-eu') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>The EU AI Act phases in high-risk obligations from August 2026 across member states.</body></html>');
      } else if (req.url === '/blocked-403') {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Access denied');
      } else if (req.url === '/slow-timeout') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('too late');
          }
        }, 2000).unref();
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
      }
    });
    await new Promise((r) => citationServer.listen(0, '127.0.0.1', r));
    const citeBase = `http://127.0.0.1:${citationServer.address().port}`;
    try {
      const vHome = path.join(HOME, 'verify-cli-home');
      await out(['stats', '--json'], { env: { GEMCATCH_HOME: vHome } });
      const vDb = new Database(path.join(vHome, 'tasks.db'));
      const vIns = vDb.prepare(
        'INSERT INTO tasks (id, prompt, interaction_id, status, result, citations, created_at, updated_at, model, kind) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      );
      const tNow = Date.now();
      vIns.run(
        'verok001',
        'EU AI Act timeline',
        'int_v1',
        'completed',
        'The EU AI Act phases in high-risk obligations from August 2026 across member states [1].',
        JSON.stringify([{ title: 'EU Official', url: `${citeBase}/ok-eu` }]),
        tNow,
        tNow,
        'gemini-4-hydrogen',
        'task'
      );
      vIns.run(
        'verag002',
        'EU AI Act timeline',
        'int_v2',
        'completed',
        'The EU AI Act phases in high-risk obligations from August 2026 across member states.',
        JSON.stringify([{ title: 'EU Official', url: `${citeBase}/ok-eu` }]),
        tNow + 1,
        tNow + 1,
        'gemini-4-neon',
        'task'
      );
      vIns.run(
        'vercf003',
        'EU AI Act timeline',
        'int_v3',
        'completed',
        'The EU AI Act phases in high-risk obligations from January 2031 across member states.',
        JSON.stringify([{ title: 'Alt Source', url: `${citeBase}/other` }]),
        tNow + 2,
        tNow + 2,
        'gemini-3.8-flash',
        'task'
      );
      vIns.run(
        'verin004',
        'Blocked & timed out citations',
        'int_v4',
        'completed',
        'The EU AI Act phases in high-risk obligations from August 2026 across member states [1][2].',
        JSON.stringify([
          { title: 'Blocked Doc', url: `${citeBase}/blocked-403` },
          { title: 'Slow Doc', url: `${citeBase}/slow-timeout` },
        ]),
        tNow + 3,
        tNow + 3,
        'gemini-4-hydrogen',
        'task'
      );
      vDb.close();

      // --dry-run plan
      const vDry = JSON.parse(
        await out(['verify', 'verok001', '--against', 'verag002', '--models', 'gemini-4-neon', '--dry-run', '--json'], {
          env: { GEMCATCH_HOME: vHome },
        })
      );
      assert.strictEqual(vDry.dry_run, true);
      assert.strictEqual(vDry.claims_count, 1);
      assert.strictEqual(vDry.dag.nodes.length, 4);

      // PASS CLI run (--against matching task + reachable local citation server)
      const vPass = JSON.parse(
        await out(['verify', 'verok001', '--against', 'verag002', '--json'], { env: { GEMCATCH_HOME: vHome } })
      );
      assert.strictEqual(vPass.verdict, 'pass');
      assert.strictEqual(vPass.diff.citations.shared.length, 1);

      // FAIL CLI run (--against conflicting task -> exits 1)
      const vFail = await cli(['verify', 'verok001', '--against', 'vercf003', '--json'], {
        env: { GEMCATCH_HOME: vHome },
      }).catch((e) => e);
      assert.strictEqual(vFail.code, 1, 'verify exits 1 on conflict/fail');
      const vFailJson = JSON.parse(vFail.stdout);
      assert.strictEqual(vFailJson.verdict, 'fail');
      assert.strictEqual(vFailJson.diff.conflicts.length, 1);

      // INCONCLUSIVE CLI run (blocked 403 + timed-out URL -> exits 0 default, exits 2 with --strict)
      const vInc = JSON.parse(
        await out(['verify', 'verin004', '--timeout', '150', '--json'], { env: { GEMCATCH_HOME: vHome } })
      );
      assert.strictEqual(vInc.verdict, 'inconclusive');
      assert.strictEqual(vInc.citations.length, 2);
      assert(vInc.citations.every((c) => c.verdict === 'inconclusive'), JSON.stringify(vInc.citations));
      assert.strictEqual(vInc.citations[0].reason, 'blocked');
      assert.strictEqual(vInc.citations[1].reason, 'timeout');

      const vStrict = await cli(['verify', 'verin004', '--timeout', '150', '--strict'], {
        env: { GEMCATCH_HOME: vHome },
      }).catch((e) => e);
      assert.strictEqual(vStrict.code, 2, 'verify --strict exits 2 on inconclusive');
      assert(/INCONCLUSIVE/.test(vStrict.stdout), vStrict.stdout);

      // Live cross-model CLI verification via mock Interactions API (--models gemini-4-neon,gemini-3.8-flash)
      const vModelsFail = await cli(['verify', 'verok001', '--models', 'gemini-4-neon,gemini-3.8-flash', '--json'], {
        env: { GEMCATCH_HOME: vHome },
      }).catch((e) => e);
      assert.strictEqual(vModelsFail.code, 1, 'verify --models detects gemini-3.8-flash conflict and exits 1');
      const vModelsJson = JSON.parse(vModelsFail.stdout);
      assert.strictEqual(vModelsJson.verdict, 'fail');
      assert.strictEqual(vModelsJson.summary.models_compared.length, 2);
      ok('CLI gemcatch verify (--dry-run, --against pass/fail, blocked/timeout=inconclusive, --strict exit 2, --models) verified');
    } finally {
      citationServer.close();
    }
  }

  // ---- v0.14.0: Gemini Helium default, full thinking/pricing support, and Flex/Priority service tiers ----
  {
    const geminiMod = require('./gemini');

    // (1) Model catalog, thinking levels, service tier validation, and pricing unit tests
    assert.strictEqual(geminiMod.DEFAULT_MODEL, 'gemini-helium', 'DEFAULT_MODEL rolled forward to gemini-helium');
    assert(geminiMod.ANTIGRAVITY_MODELS.includes('gemini-helium'), 'gemini-helium supported in ANTIGRAVITY_MODELS');
    assert.strictEqual(geminiMod.DEFAULT_ANTIGRAVITY_MODEL, 'gemini-4-hydrogen', 'Antigravity default stays gemini-4-hydrogen');
    assert.strictEqual(
      geminiMod.validateAgentModel('gemini-helium', 'antigravity-preview-09-2026'),
      'gemini-helium'
    );
    const agHeliumDry = JSON.parse(
      await out(['research', 'antigravity helium dry-run', '-a', 'antigravity', '--agent-model', 'gemini-helium', '--dry-run', '--json'], {
        env: { GEMCATCH_HOME: path.join(HOME, 'ag-helium') },
      })
    );
    assert.strictEqual(agHeliumDry.agent, 'antigravity-preview-09-2026');
    assert.strictEqual(agHeliumDry.agent_model, 'gemini-helium');
    await cli(['research', 'antigravity helium run', '-a', 'antigravity', '--agent-model', 'gemini-helium', '--yes'], {
      env: { GEMCATCH_HOME: path.join(HOME, 'ag-helium') },
    });
    assert.deepStrictEqual(sentFor('antigravity helium run').json.agent_config, {
      type: 'antigravity',
      model: 'gemini-helium',
    });
    assert.strictEqual(
      geminiMod.resolveTaskCostUsd({
        agent: 'antigravity-preview-09-2026',
        agent_model: 'gemini-helium',
        status: 'completed',
        usage: { input_tokens: 1_000_000, output_tokens: 100_000, cached_tokens: 0 },
      }),
      2.25
    );
    assert.deepStrictEqual(geminiMod.SERVICE_TIERS, ['standard', 'flex', 'priority']);
    assert.deepStrictEqual(geminiMod.MODEL_TOKEN_PRICES['gemini-helium'], {
      input: 1.5,
      output: 7.5,
      cached: 0.075,
      freeTier: true,
    });

    // Gemini Helium accepts all five thinking levels
    for (const lvl of ['minimal', 'low', 'medium', 'high', 'xhigh']) {
      assert.strictEqual(geminiMod.validateThinkingLevel(lvl, 'gemini-helium'), lvl);
      assert.strictEqual(geminiMod.validateThinkingLevel(lvl, 'models/gemini-helium'), lvl);
      assert.strictEqual(geminiMod.validateThinkingLevel(lvl, undefined), lvl);
    }
    // Older models retain their exact thinking constraints and error messages name gemini-helium
    assert.strictEqual(geminiMod.validateThinkingLevel('xhigh', 'gemini-4-hydrogen'), 'xhigh');
    assert.throws(() => geminiMod.validateThinkingLevel('minimal', 'gemini-4-hydrogen'), /gemini-4-hydrogen.*gemini-helium/);
    assert.throws(() => geminiMod.validateThinkingLevel('minimal', 'gemini-4-carbon'), /gemini-4-carbon.*gemini-helium/);
    assert.throws(() => geminiMod.validateThinkingLevel('xhigh', 'gemini-4-carbon'), /gemini-4-carbon.*gemini-helium/);

    // Service tier validation unit checks
    assert.strictEqual(geminiMod.validateServiceTier(undefined, null), undefined);
    assert.strictEqual(geminiMod.validateServiceTier('standard', null), 'standard');
    assert.strictEqual(geminiMod.validateServiceTier('flex', null), 'flex');
    assert.strictEqual(geminiMod.validateServiceTier('PRIORITY', null), 'priority');
    assert.strictEqual(geminiMod.validateServiceTier('standard', 'deep-research-preview-04-2026'), 'standard');
    assert.throws(
      () => geminiMod.validateServiceTier('turbo', null),
      (err) => err && err.code === 'BAD_SERVICE_TIER' && /invalid --tier/.test(err.message)
    );
    assert.throws(
      () => geminiMod.validateServiceTier('flex', 'deep-research-preview-04-2026'),
      (err) => err && err.code === 'BAD_SERVICE_TIER' && /--agent/.test(err.message)
    );
    assert.throws(
      () => geminiMod.validateServiceTier('priority', 'antigravity-preview-09-2026'),
      (err) => err && err.code === 'BAD_SERVICE_TIER' && /--agent/.test(err.message)
    );

    // Tier pricing multipliers: standard 1.0x, flex 0.5x (freeTier: false), priority 1.8x (freeTier: false)
    const pStd = geminiMod.modelTokenPrice('gemini-helium', undefined, 'standard');
    assert.strictEqual(pStd.input, 1.5);
    assert.strictEqual(pStd.output, 7.5);
    assert.strictEqual(pStd.cached, 0.075);
    assert.strictEqual(pStd.freeTier, true);
    const pFlex = geminiMod.modelTokenPrice('gemini-helium', undefined, 'flex');
    assert.strictEqual(pFlex.input, 0.75);
    assert.strictEqual(pFlex.output, 3.75);
    assert.strictEqual(pFlex.cached, 0.0375);
    assert.strictEqual(pFlex.freeTier, false);
    const pPrio = geminiMod.modelTokenPrice('gemini-helium', undefined, 'priority');
    assert.strictEqual(pPrio.input, 2.7);
    assert.strictEqual(pPrio.output, 13.5);
    assert.strictEqual(pPrio.cached, 0.135);
    assert.strictEqual(pPrio.freeTier, false);

    const usage1M = { input_tokens: 1000000, output_tokens: 1000000, total_tokens: 2000000 };
    assert.strictEqual(geminiMod.estimateTokenCost('gemini-helium', usage1M, undefined, 'standard').usd, 9);
    assert.strictEqual(geminiMod.estimateTokenCost('gemini-helium', usage1M, undefined, 'flex').usd, 4.5);
    assert.strictEqual(geminiMod.estimateTokenCost('gemini-helium', usage1M, undefined, 'priority').usd, 16.2);

    // resolveTaskCostUsd honors observed_service_tier over requested service_tier
    assert.strictEqual(
      geminiMod.resolveTaskCostUsd({
        model: 'gemini-helium',
        service_tier: 'priority',
        observed_service_tier: 'standard',
        usage: JSON.stringify(usage1M),
      }),
      9
    );
    assert.strictEqual(
      geminiMod.resolveTaskCostUsd({
        model: 'gemini-helium',
        service_tier: 'flex',
        observed_service_tier: null,
        usage: JSON.stringify(usage1M),
      }),
      4.5
    );

    // buildCreateBody sets service_tier only for flex/priority, omitting standard/unset
    assert(!('service_tier' in geminiMod.buildCreateBody('plain', {})), 'unset tier omitted');
    assert(!('service_tier' in geminiMod.buildCreateBody('plain', { serviceTier: 'standard' })), 'standard tier omitted');
    assert.strictEqual(geminiMod.buildCreateBody('flex prompt', { serviceTier: 'flex' }).service_tier, 'flex');
    assert.strictEqual(geminiMod.buildCreateBody('prio prompt', { serviceTier: 'priority' }).service_tier, 'priority');

    // computeContentKey separates flex vs priority vs standard, while normalizing standard === unset
    const ckUnset = geminiMod.computeContentKey({ prompt: 'tier key test', model: 'gemini-helium' });
    const ckStd = geminiMod.computeContentKey({ prompt: 'tier key test', model: 'gemini-helium', serviceTier: 'standard' });
    const ckFlex = geminiMod.computeContentKey({ prompt: 'tier key test', model: 'gemini-helium', serviceTier: 'flex' });
    const ckPrio = geminiMod.computeContentKey({ prompt: 'tier key test', model: 'gemini-helium', serviceTier: 'priority' });
    assert.strictEqual(ckUnset, ckStd, 'standard and unset produce identical content_key');
    assert.notStrictEqual(ckFlex, ckStd, 'flex and standard have distinct content_key');
    assert.notStrictEqual(ckPrio, ckStd, 'priority and standard have distinct content_key');
    assert.notStrictEqual(ckFlex, ckPrio, 'flex and priority have distinct content_key');
    ok('gemini-helium default, 5 thinking levels, service_tier validation/multipliers, and content_key isolation unit tests verified');

    // (2) Worked example --dry-run (exact stdout + JSON) & CLI validation
    const v14Home = path.join(HOME, 'v014-cli');
    const v14Env = { GEMCATCH_HOME: v14Home, GEMCATCH_MODEL: '' };
    const workedDry = await out(
      ['research', 'Compare SQLite WAL and rollback journals', '--thinking-level', 'minimal', '--tier', 'flex', '--dry-run'],
      { env: v14Env }
    );
    assert.strictEqual(
      workedDry.trim(),
      'Would submit to gemini-helium (thinking: minimal, tier: flex, 50% off standard paid rates): Compare SQLite WAL and rollback journals. Nothing submitted (--dry-run).'
    );
    const workedDryJson = JSON.parse(
      await out(['research', 'test', '--thinking-level', 'minimal', '--tier', 'flex', '--dry-run', '--json'], { env: v14Env })
    );
    assert.strictEqual(workedDryJson.model, 'gemini-helium');
    assert.strictEqual(workedDryJson.thinking_level, 'minimal');
    assert.strictEqual(workedDryJson.service_tier, 'flex');

    // Invalid --tier and --tier with --agent fail cleanly before spend confirmation, writing 0 rows
    const badTierCases = [
      [['research', 'x', '--tier', 'turbo'], /invalid --tier/],
      [['research', 'x', '--agent', 'deep-research', '--tier', 'flex'], /--tier flex applies to model runs/],
      [['research', 'x', '--agent', 'antigravity', '--tier', 'priority'], /--tier priority applies to model runs/],
      [['research', 'x', '-m', 'gemini-4-hydrogen', '--thinking-level', 'minimal'], /minimal is not supported on gemini-4-hydrogen/],
      [['research', 'x', '-m', 'gemini-4-carbon', '--thinking-level', 'minimal'], /minimal is not supported on gemini-4-carbon/],
      [['research', 'x', '-m', 'gemini-4-carbon', '--thinking-level', 'xhigh'], /xhigh is not supported on gemini-4-carbon/],
    ];
    for (const [args, re] of badTierCases) {
      const err = await failOf(args, { env: v14Env });
      assert(re.test(err.stderr), `${args.join(' ')}: ${err.stderr}`);
    }
    assert.strictEqual(taskCount(v14Home), 0, 'invalid tier / agent-tier combinations write zero rows');

    // (3) Wire payloads: flex sends service_tier:'flex', standard omits it, GEMCATCH_SERVICE_TIER env works,
    //     and Flex 503 retries NEVER fall back to standard
    await cli(['research', 'helium minimal flex wire', '--thinking-level', 'minimal', '--tier', 'flex'], { env: v14Env });
    const flexWire = sentFor('helium minimal flex wire').json;
    assert.strictEqual(flexWire.model, 'gemini-helium');
    assert.deepStrictEqual(flexWire.generation_config, { thinking_level: 'minimal' });
    assert.strictEqual(flexWire.service_tier, 'flex');

    await cli(['research', 'helium xhigh standard wire', '--thinking-level', 'xhigh', '--tier', 'standard'], { env: v14Env });
    const stdWire = sentFor('helium xhigh standard wire').json;
    assert.strictEqual(stdWire.model, 'gemini-helium');
    assert.deepStrictEqual(stdWire.generation_config, { thinking_level: 'xhigh' });
    assert(!('service_tier' in stdWire), 'standard tier omits service_tier on wire');

    // GEMCATCH_SERVICE_TIER env var + --tier standard override
    await cli(['research', 'env flex wire'], { env: { ...v14Env, GEMCATCH_SERVICE_TIER: 'flex' } });
    assert.strictEqual(sentFor('env flex wire').json.service_tier, 'flex');
    await cli(['research', 'env override std wire', '--tier', 'standard'], {
      env: { ...v14Env, GEMCATCH_SERVICE_TIER: 'flex' },
    });
    assert(!('service_tier' in sentFor('env override std wire').json), '--tier standard overrides GEMCATCH_SERVICE_TIER=flex');

    // Flex 503 retry contract: every retry keeps service_tier:'flex' (never falls back to standard)
    const bodiesBeforeFlex503 = bodies.length;
    await cli(['research', 'FLEX503 no fallback', '--tier', 'flex'], { env: v14Env });
    const flex503Attempts = bodies
      .slice(bodiesBeforeFlex503)
      .map((r) => JSON.parse(r))
      .filter((j) => j && j.input === 'FLEX503 no fallback');
    assert.strictEqual(flex503Attempts.length, 3, 'Flex 503 retried twice before succeeding on attempt 3');
    assert(
      flex503Attempts.every((j) => j.service_tier === 'flex'),
      'every Flex 503 retry preserved service_tier: "flex" (no surprise standard fallback)'
    );

    // batch --tier flex, followup --tier priority, and continue inheriting parent.service_tier (plus override)
    await cli(['batch', '-', '--tier', 'flex', '-t', 'flexbatch'], {
      env: v14Env,
      stdin: 'batch flex one\nbatch flex two\n',
    });
    assert.strictEqual(sentFor('batch flex one').json.service_tier, 'flex');
    assert.strictEqual(sentFor('batch flex two').json.service_tier, 'flex');

    const contParentId = idOf(
      await out(['research', 'REQCONT flex parent', '--tier', 'flex', '--max-output-tokens', '131072'], { env: v14Env })
    );
    await out(['watch', contParentId], { env: v14Env });
    const contChildDry = JSON.parse(await out(['continue', contParentId, '--dry-run', '--json'], { env: v14Env }));
    assert.strictEqual(contChildDry.service_tier, 'flex', 'continue inherits parent.service_tier');
    const contChild = JSON.parse(await out(['continue', contParentId, '--json'], { env: v14Env }));
    const contSent = bodies
      .map((r) => JSON.parse(r))
      .find((j) => j && j.continuation_token && j.service_tier === 'flex');
    assert(contSent, 'continue sends inherited service_tier: flex on wire');
    assert.strictEqual(
      qget(v14Home, 'SELECT service_tier FROM tasks WHERE id = ?', contChild.id).service_tier,
      'flex'
    );
    const contOverrideDry = JSON.parse(
      await out(['continue', contParentId, '--tier', 'priority', '--dry-run', '--json'], { env: v14Env })
    );
    assert.strictEqual(contOverrideDry.service_tier, 'priority', 'continue --tier overrides parent.service_tier');
    const contStdOverrideDry = JSON.parse(
      await out(['continue', contParentId, '--tier', 'standard', '--dry-run', '--json'], { env: v14Env })
    );
    assert.strictEqual(contStdOverrideDry.service_tier, 'standard', 'continue --tier standard overrides parent flex');

    // Followup with --tier priority
    const fuDoneId = idOf(await out(['research', 'tier followup base'], { env: v14Env }));
    await out(['watch', fuDoneId], { env: v14Env });
    await cli(['followup', fuDoneId, 'tier followup child', '--tier', 'priority'], { env: v14Env });
    assert.strictEqual(sentFor('tier followup child').json.service_tier, 'priority');

    // CLI memoization cache-key isolation across tiers
    const cacheFlex1 = JSON.parse(
      await out(['research', 'tier cache prompt', '--tier', 'flex', '-w', '--json'], { env: v14Env })
    );
    assert(!cacheFlex1.cached, 'first flex run executes');
    const cacheFlex2 = JSON.parse(
      await out(['research', 'tier cache prompt', '--tier', 'flex', '--json'], { env: v14Env })
    );
    assert.strictEqual(cacheFlex2.cached, true, 'identical flex prompt hits memoization cache');
    const cachePrio = JSON.parse(
      await out(['research', 'tier cache prompt', '--tier', 'priority', '--json'], { env: v14Env })
    );
    assert(!cachePrio.cached, 'priority run does not collide with flex cache hit');
    const cacheStd = JSON.parse(await out(['research', 'tier cache prompt', '--json'], { env: v14Env }));
    assert(!cacheStd.cached, 'standard run does not collide with flex/priority cache hits');
    ok('CLI --tier (research, batch, followup, continue inheritance, GEMCATCH_SERVICE_TIER, Flex 503 contract, cache isolation) verified');

    // (4) Worked example stats: Flex 0.5x ($4.50), Priority 1.8x ($16.20), and Priority downgraded to standard ($9.00)
    const flexStatsHome = path.join(HOME, 'v014-flex-stats');
    const flexStatsEnv = { GEMCATCH_HOME: flexStatsHome, GEMCATCH_MODEL: '' };
    await out(['research', 'USAGE_1M flex worked example', '--tier', 'flex', '-w'], { env: flexStatsEnv });
    const flexStats = JSON.parse(await out(['stats', '--json'], { env: flexStatsEnv }));
    assert.strictEqual(flexStats.token_spend.estimated_usd, 4.5, 'Flex 1M in + 1M out on helium === $4.50');
    assert.strictEqual(flexStats.cost_quantiles.overall.usd.p50, 4.5, 'cost_quantiles reflects $4.50');
    assert.strictEqual(flexStats.cost_quantiles.by_target[0].model, 'gemini-helium');
    assert.strictEqual(flexStats.cost_quantiles.by_target[0].usd.p50, 4.5);

    const prioStatsHome = path.join(HOME, 'v014-prio-stats');
    const prioStatsEnv = { GEMCATCH_HOME: prioStatsHome, GEMCATCH_MODEL: '' };
    const prioId = idOf(await out(['research', 'USAGE_1M priority full', '--tier', 'priority'], { env: prioStatsEnv }));
    await out(['watch', prioId], { env: prioStatsEnv });
    const prioRow = qget(prioStatsHome, 'SELECT service_tier, observed_service_tier, estimated_cost_usd FROM tasks WHERE id = ?', prioId);
    assert.strictEqual(prioRow.service_tier, 'priority');
    assert.strictEqual(prioRow.observed_service_tier, 'priority');
    assert.strictEqual(prioRow.estimated_cost_usd, 16.2);

    const downId = idOf(
      await out(['research', 'USAGE_1M DOWNGRADE_STANDARD priority run', '--tier', 'priority'], { env: prioStatsEnv })
    );
    await out(['watch', downId], { env: prioStatsEnv });
    const downRow = qget(prioStatsHome, 'SELECT service_tier, observed_service_tier, estimated_cost_usd FROM tasks WHERE id = ?', downId);
    assert.strictEqual(downRow.service_tier, 'priority');
    assert.strictEqual(downRow.observed_service_tier, 'standard');
    assert.strictEqual(downRow.estimated_cost_usd, 9, 'downgraded priority bills at 1.0x ($9.00)');

    const prioStatsJson = JSON.parse(await out(['stats', '--json'], { env: prioStatsEnv }));
    assert.strictEqual(prioStatsJson.token_spend.estimated_usd, 25.2, '$16.20 priority + $9.00 downgraded standard');
    assert.strictEqual(prioStatsJson.token_spend.downgraded_priority_tasks, 1);
    assert.strictEqual(prioStatsJson.cost_quantiles.overall.usd.min, 9);
    assert.strictEqual(prioStatsJson.cost_quantiles.overall.usd.max, 16.2);
    const prioStatsHuman = await out(['stats'], { env: prioStatsEnv });
    assert(/1 priority task\(s\) downgraded to standard via x-gemini-service-tier/.test(prioStatsHuman), prioStatsHuman);
    assert(/Service tiers:/.test(prioStatsHuman), prioStatsHuman);
    ok('Flex 0.5x ($4.50), Priority 1.8x ($16.20), and x-gemini-service-tier Priority->standard downgrade ($9.00) billing verified in DB, stats, and cost_quantiles');

    // (5) v0.13.0 -> v0.14.0 additive SQLite migration
    const v13Home = path.join(HOME, 'v013-migrate');
    fs.mkdirSync(v13Home, { recursive: true });
    const v13Db = new Database(path.join(v13Home, 'tasks.db'));
    v13Db.exec(
      "CREATE TABLE tasks (id TEXT PRIMARY KEY, prompt TEXT, interaction_id TEXT, status TEXT DEFAULT 'pending', " +
        'result TEXT, created_at INTEGER, model TEXT, system_instruction TEXT, tag TEXT, error TEXT, usage TEXT, ' +
        'updated_at INTEGER, agent TEXT, citations TEXT, collaborative_planning INTEGER, previous_interaction_id TEXT, ' +
        "kind TEXT DEFAULT 'task', parent_id TEXT, tools_json TEXT, attachments_json TEXT, visualization TEXT, " +
        'images_json TEXT, thinking_level TEXT, max_output_tokens INTEGER, continuation_token TEXT, ' +
        'last_event_id TEXT, environment_id TEXT, agent_model TEXT, content_key TEXT, estimated_cost_usd REAL)'
    );
    v13Db
      .prepare(
        'INSERT INTO tasks (id, prompt, interaction_id, status, result, created_at, model, kind, usage, estimated_cost_usd) ' +
          'VALUES (?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        'old13001',
        'legacy 0.13 row',
        'int_legacy13',
        'completed',
        'legacy 0.13 answer',
        Date.now() - 5000,
        'gemini-4-hydrogen',
        'task',
        JSON.stringify({ input_tokens: 100000, output_tokens: 10000, total_tokens: 110000 }),
        0.225
      );
    v13Db.close();
    const v13List = JSON.parse(await out(['list', '--json'], { env: { GEMCATCH_HOME: v13Home } }));
    assert.strictEqual(v13List.length, 1);
    assert.strictEqual(v13List[0].id, 'old13001');
    assert.strictEqual(v13List[0].service_tier, null);
    assert.strictEqual(v13List[0].observed_service_tier, null);
    const v13Stats = JSON.parse(await out(['stats', '--json'], { env: { GEMCATCH_HOME: v13Home } }));
    assert.strictEqual(v13Stats.token_spend.estimated_usd, 0.225);
    assert.strictEqual(v13Stats.cost_quantiles.overall.usd.p50, 0.225);
    ok('v0.13.0 -> v0.14.0 additive schema migration preserves rows and defaults service_tier/observed_service_tier to NULL');
  }

  // --- Native Gemini Webhooks (--webhook, gemcatch webhooks, daemon --listen) ---
  {
    const webhooksMod = require('./webhooks');
    const geminiMod = require('./gemini');

    // Helpers for signing Standard Webhooks HMAC-SHA256, RS256 JWT, and Ed25519 v1a
    const signHmac = (secret, id, ts, bodyStr) => {
      const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
      const sig = crypto.createHmac('sha256', key).update(`${id}.${ts}.${bodyStr}`).digest('base64');
      return `v1,${sig}`;
    };
    const signRs256Jwt = (privateKey, header, payload) => {
      const h = Buffer.from(JSON.stringify(header)).toString('base64url');
      const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url');
      return `${h}.${p}.${sig}`;
    };

    // 1. Unit tests: verifyStaticWebhook
    const rawSecretBytes = crypto.randomBytes(32);
    const staticSecret = `whsec_${rawSecretBytes.toString('base64')}`;
    const otherSecret = `whsec_${crypto.randomBytes(32).toString('base64')}`;
    const sampleBody = JSON.stringify({
      type: 'interaction.completed',
      version: '1',
      timestamp: '2026-12-28T15:00:00Z',
      data: { id: 'int_static_1' },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const goodHeaders = {
      'webhook-id': 'msg_01',
      'webhook-timestamp': String(nowSec),
      'webhook-signature': signHmac(staticSecret, 'msg_01', nowSec, sampleBody),
    };
    assert.strictEqual(webhooksMod.verifyStaticWebhook(sampleBody, goodHeaders, staticSecret).valid, true);
    // Multi-signature header during secret rotation (second v1 matches)
    const rotatedHeaders = {
      ...goodHeaders,
      'webhook-signature': `${signHmac(otherSecret, 'msg_01', nowSec, sampleBody)} ${goodHeaders['webhook-signature']}`,
    };
    assert.strictEqual(webhooksMod.verifyStaticWebhook(sampleBody, rotatedHeaders, staticSecret).valid, true);
    // Tampered body, wrong secret, stale timestamp, missing headers
    assert.strictEqual(webhooksMod.verifyStaticWebhook(sampleBody + ' ', goodHeaders, staticSecret).valid, false);
    assert.strictEqual(webhooksMod.verifyStaticWebhook(sampleBody, goodHeaders, otherSecret).valid, false);
    const staleHeaders = {
      'webhook-id': 'msg_02',
      'webhook-timestamp': String(nowSec - 600),
      'webhook-signature': signHmac(staticSecret, 'msg_02', nowSec - 600, sampleBody),
    };
    assert.strictEqual(webhooksMod.verifyStaticWebhook(sampleBody, staleHeaders, staticSecret).valid, false);
    assert.strictEqual(webhooksMod.verifyStaticWebhook(sampleBody, { 'webhook-id': 'msg_03' }, staticSecret).valid, false);
    // Truncated signature length must fail closed without throwing from timingSafeEqual
    assert.strictEqual(
      webhooksMod.verifyStaticWebhook(sampleBody, { ...goodHeaders, 'webhook-signature': 'v1,AAAA' }, staticSecret).valid,
      false
    );

    // 2. Unit tests: verifyDynamicWebhook (RSA-2048 JWKS + kid rotation + Ed25519 v1a)
    const rsa1 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsa2 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ed1 = crypto.generateKeyPairSync('ed25519');
    const jwkRsa1 = { ...rsa1.publicKey.export({ format: 'jwk' }), kid: 'rsa-k1', use: 'sig', alg: 'RS256' };
    const jwkRsa2 = { ...rsa2.publicKey.export({ format: 'jwk' }), kid: 'rsa-k2', use: 'sig', alg: 'RS256' };
    const jwkEd1 = { ...ed1.publicKey.export({ format: 'jwk' }), kid: 'ed-k1', use: 'sig', alg: 'EdDSA' };

    let jwksKeys = [jwkRsa1, jwkEd1];
    let jwksFetchCount = 0;
    const jwksServer = http.createServer((req, res) => {
      jwksFetchCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: jwksKeys }));
    });
    await new Promise((r) => jwksServer.listen(0, '127.0.0.1', r));
    const jwksUrl = `http://127.0.0.1:${jwksServer.address().port}/.well-known/jwks.json`;

    try {
      webhooksMod.clearJwksCache();
      const bodyHash = crypto.createHash('sha256').update(sampleBody).digest('hex');
      const jwtOk = signRs256Jwt(
        rsa1.privateKey,
        { alg: 'RS256', typ: 'JWT', kid: 'rsa-k1' },
        { iss: 'https://generativelanguage.googleapis.com', aud: 'https://hooks.example.com/gemini', exp: nowSec + 300, body_sha256: bodyHash }
      );
      const dynOk = await webhooksMod.verifyDynamicWebhook(
        sampleBody,
        { 'webhook-id': 'msg_dyn_1', 'webhook-timestamp': String(nowSec), 'webhook-signature': jwtOk },
        { jwksUrl, audience: 'https://hooks.example.com/gemini' }
      );
      assert.strictEqual(dynOk.valid, true);
      assert.strictEqual(dynOk.scheme, 'dynamic_rs256_jwt');
      assert.strictEqual(jwksFetchCount, 1, 'JWKS fetched once and cached');

      // Audience mismatch rejected
      const dynBadAud = await webhooksMod.verifyDynamicWebhook(
        sampleBody,
        { 'webhook-signature': jwtOk },
        { jwksUrl, audience: 'https://wrong.example.com' }
      );
      assert.strictEqual(dynBadAud.valid, false);
      // Tampered body fails body_sha256 check, and empty body_sha256 must fail closed (not fall through)
      const dynTamperBody = await webhooksMod.verifyDynamicWebhook(
        sampleBody + 'x',
        { 'webhook-signature': jwtOk },
        { jwksUrl, audience: 'https://hooks.example.com/gemini' }
      );
      assert.strictEqual(dynTamperBody.valid, false);
      const jwtEmptyHash = signRs256Jwt(
        rsa1.privateKey,
        { alg: 'RS256', kid: 'rsa-k1' },
        { aud: 'https://hooks.example.com/gemini', exp: nowSec + 300, body_sha256: '' }
      );
      assert.strictEqual(
        (await webhooksMod.verifyDynamicWebhook(sampleBody, { 'webhook-signature': jwtEmptyHash }, { jwksUrl })).valid,
        false
      );
      // Expired JWT rejected
      const jwtExpired = signRs256Jwt(
        rsa1.privateKey,
        { alg: 'RS256', kid: 'rsa-k1' },
        { aud: 'https://hooks.example.com/gemini', exp: nowSec - 10 }
      );
      assert.strictEqual((await webhooksMod.verifyDynamicWebhook(sampleBody, { 'webhook-signature': jwtExpired }, { jwksUrl })).valid, false);
      // alg=none rejected
      const fakeNone = `${Buffer.from(JSON.stringify({ alg: 'none', kid: 'rsa-k1' })).toString('base64url')}.${Buffer.from(JSON.stringify({ exp: nowSec + 300 })).toString('base64url')}.sig`;
      assert.strictEqual((await webhooksMod.verifyDynamicWebhook(sampleBody, { 'webhook-signature': fakeNone }, { jwksUrl })).valid, false);

      // Unknown kid triggers ONE JWKS refetch after rotation
      jwksKeys = [jwkRsa1, jwkRsa2, jwkEd1];
      const jwtRotated = signRs256Jwt(
        rsa2.privateKey,
        { alg: 'RS256', kid: 'rsa-k2' },
        { aud: 'https://hooks.example.com/gemini', exp: nowSec + 300, body_sha256: bodyHash }
      );
      const dynRot = await webhooksMod.verifyDynamicWebhook(
        sampleBody,
        { 'webhook-signature': jwtRotated },
        { jwksUrl, audience: 'https://hooks.example.com/gemini' }
      );
      assert.strictEqual(dynRot.valid, true);
      assert.strictEqual(dynRot.kid, 'rsa-k2');
      assert.strictEqual(jwksFetchCount, 2, 'unknown kid refetched JWKS once');

      // Ed25519 v1a dynamic signature verification
      const edSig = crypto.sign(null, Buffer.from(`msg_ed_1.${nowSec}.${sampleBody}`, 'utf8'), ed1.privateKey).toString('base64');
      const edOk = await webhooksMod.verifyDynamicWebhook(
        sampleBody,
        { 'webhook-id': 'msg_ed_1', 'webhook-timestamp': String(nowSec), 'webhook-signature': `v1a,${edSig}` },
        { jwksUrl }
      );
      assert.strictEqual(edOk.valid, true);
      assert.strictEqual(edOk.scheme, 'dynamic_ed25519');
      const edTampered = await webhooksMod.verifyDynamicWebhook(
        sampleBody + '!',
        { 'webhook-id': 'msg_ed_1', 'webhook-timestamp': String(nowSec), 'webhook-signature': `v1a,${edSig}` },
        { jwksUrl }
      );
      assert.strictEqual(edTampered.valid, false);

      // 3. Unit tests: parseWebhookEnvelope, buildCreateBody, computeContentKey exclusion, DB index
      for (const evType of ['interaction.completed', 'interaction.failed', 'interaction.cancelled', 'interaction.requires_action']) {
        const parsed = webhooksMod.parseWebhookEnvelope(
          JSON.stringify({ type: evType, version: '1', timestamp: '2026-12-28T15:00:00Z', data: { id: 'int_env_1' } })
        );
        assert.strictEqual(parsed.isInteractionEvent, true);
        assert.strictEqual(parsed.interactionId, 'int_env_1');
      }
      const nonInt = webhooksMod.parseWebhookEnvelope(
        JSON.stringify({ type: 'batch.succeeded', version: '1', timestamp: '2026-12-28T15:00:00Z', data: { id: 'batch_99' } })
      );
      assert.strictEqual(nonInt.isInteractionEvent, false);
      assert.strictEqual(nonInt.interactionId, null);
      assert.throws(() => webhooksMod.parseWebhookEnvelope('{bad json'), /not valid JSON/);
      assert.throws(() => webhooksMod.parseWebhookEnvelope(JSON.stringify({ type: 'interaction.completed', data: {} })), /data\.id/);

      const modelBody = geminiMod.buildCreateBody('hello', {
        webhookConfig: { uris: ['https://hooks.example.com/a'], user_metadata: { team: 'infra' } },
      });
      assert.deepStrictEqual(modelBody.webhook_config, { uris: ['https://hooks.example.com/a'], user_metadata: { team: 'infra' } });
      const agentBody = geminiMod.buildCreateBody('hello', {
        agent: 'deep-research-preview-04-2026',
        webhookConfig: { uris: ['https://hooks.example.com/b'] },
      });
      assert.deepStrictEqual(agentBody.webhook_config, { uris: ['https://hooks.example.com/b'] });
      const plainBody = geminiMod.buildCreateBody('hello', {});
      assert.strictEqual('webhook_config' in plainBody, false, 'plain create body omits webhook_config');

      const ckA = geminiMod.computeContentKey({
        prompt: 'Audit Postgres 18 async I/O tradeoffs',
        model: 'gemini-4-hydrogen',
        webhookConfig: { uris: ['https://hooks.example.com/one'] },
      });
      const ckB = geminiMod.computeContentKey({
        prompt: 'Audit Postgres 18 async I/O tradeoffs',
        model: 'gemini-4-hydrogen',
        webhookConfig: { uris: ['https://hooks.example.com/two'], user_metadata: { env: 'prod' } },
      });
      assert.strictEqual(ckA, ckB, 'webhookConfig must NOT affect memoization content_key');

      ok('webhooks.js verification (HMAC-SHA256, RS256 JWKS + kid rotation, Ed25519 v1a), envelope parsing, and content_key isolation verified');

      // 4. CLI --webhook / --webhook-meta: dry-run, redaction, validation, research, batch, cache reuse
      const whHome = path.join(HOME, 'webhooks-cli-home');
      const dryHuman = await out(
        [
          'research',
          'Audit Postgres 18 async I/O tradeoffs',
          '--webhook',
          'https://hooks.example.com/gemini-webhook',
          '--webhook-meta',
          'team=infra',
          '--dry-run',
        ],
        { env: { GEMCATCH_HOME: whHome } }
      );
      assert(dryHuman.includes('Webhook: https://hooks.example.com/gemini-webhook (team=infra)'), dryHuman);
      assert(dryHuman.includes('Nothing submitted (--dry-run).'), dryHuman);

      const secretWhUrl = 'https://alice:SuperSecretPass99@hooks.example.com/cb?token=QuerySecretToken88#FragSecret77';
      const dryMask = await out(['research', 'mask test', '--webhook', secretWhUrl, '--dry-run', '--json'], {
        env: { GEMCATCH_HOME: whHome },
      });
      assert(!dryMask.includes('SuperSecretPass99'), 'password masked in dry-run JSON');
      assert(!dryMask.includes('QuerySecretToken88'), 'query token masked in dry-run JSON');
      assert(!dryMask.includes('FragSecret77'), 'fragment masked in dry-run JSON');
      const dryMaskJson = JSON.parse(dryMask);
      assert.strictEqual(dryMaskJson.webhook_config.uris[0], 'https://***:***@hooks.example.com/cb?***#***');

      // Reject non-localhost http:// and orphan --webhook-meta
      const badProto = await cli(['research', 'test', '--webhook', 'http://hooks.example.com/cb'], {
        env: { GEMCATCH_HOME: whHome },
      }).catch((e) => e);
      assert.strictEqual(badProto.code, 1);
      assert(/must use https:\/\//.test(badProto.stderr), badProto.stderr);

      const orphanMeta = await cli(['research', 'test', '--webhook-meta', 'team=infra'], {
        env: { GEMCATCH_HOME: whHome },
      }).catch((e) => e);
      assert.strictEqual(orphanMeta.code, 1);
      assert(/requires at least one --webhook/.test(orphanMeta.stderr), orphanMeta.stderr);

      // Localhost http:// allowed with warning on stderr
      const localDry = await cli(['research', 'local test', '--webhook', 'http://127.0.0.1:8788/gemini-webhook', '--dry-run'], {
        env: { GEMCATCH_HOME: whHome },
      });
      assert(/plain http:\/\/ on localhost/.test(localDry.stderr), localDry.stderr);

      // API 400 error quoting webhook_config redacts query credentials
      const badWhErr = await cli(
        ['research', 'badwh test', '--webhook', 'https://badwh.example.com/cb?token=SuperSecretQuery999'],
        { env: { GEMCATCH_HOME: whHome } }
      ).catch((e) => e);
      assert.strictEqual(badWhErr.code, 1);
      assert(!badWhErr.stderr.includes('SuperSecretQuery999'), `error must redact webhook query token: ${badWhErr.stderr}`);

      // Live submit with --webhook + --webhook-meta (model + agent + batch), plus memoization reuse across webhook URIs
      const bodiesBefore = bodies.length;
      const subWh = JSON.parse(
        await out(
          [
            'research',
            'Webhook memoize prompt',
            '--webhook',
            'https://hooks.example.com/one',
            '--webhook',
            'https://hooks.example.com/two',
            '--webhook-meta',
            'team=infra',
            '--webhook-meta',
            'env=prod',
            '--json',
          ],
          { env: { GEMCATCH_HOME: whHome } }
        )
      );
      const sentBody = JSON.parse(bodies[bodiesBefore]);
      assert.deepStrictEqual(sentBody.webhook_config, {
        uris: ['https://hooks.example.com/one', 'https://hooks.example.com/two'],
        user_metadata: { team: 'infra', env: 'prod' },
      });
      // Complete task via get, then re-run same prompt with a DIFFERENT --webhook -> cache hit (0 spend)!
      await out(['get', subWh.id], { env: { GEMCATCH_HOME: whHome } });
      await out(['get', subWh.id], { env: { GEMCATCH_HOME: whHome } });
      const cachedHit = JSON.parse(
        await out(['research', 'Webhook memoize prompt', '--webhook', 'https://hooks.example.com/different', '--json'], {
          env: { GEMCATCH_HOME: whHome },
        })
      );
      assert.strictEqual(cachedHit.cached, true, 'memoized result reused across different --webhook URLs');
      assert.strictEqual(cachedHit.id, subWh.id);

      // Batch with --webhook
      const batchFile = path.join(HOME, 'wh-batch.txt');
      fs.writeFileSync(batchFile, 'Batch webhook prompt 1\nBatch webhook prompt 2\n');
      const bodiesBeforeBatch = bodies.length;
      const batchRes = JSON.parse(
        await out(
          ['batch', batchFile, '--webhook', 'https://hooks.example.com/batch-hook', '--webhook-meta', 'job=nightly', '--json'],
          { env: { GEMCATCH_HOME: whHome } }
        )
      );
      assert.strictEqual(batchRes.submitted.length, 2);
      const batchWire = JSON.parse(bodies[bodiesBeforeBatch]);
      assert.deepStrictEqual(batchWire.webhook_config, {
        uris: ['https://hooks.example.com/batch-hook'],
        user_metadata: { job: 'nightly' },
      });
      ok('CLI --webhook and --webhook-meta on research/batch, redaction, validation, and cache-key exclusion verified');

      // 5. CLI gemcatch webhooks CRUD + rotate-secret
      const whCreateRes = await cli(
        ['webhooks', 'create', secretWhUrl, '--name', 'prod-hook', '--json'],
        { env: { GEMCATCH_HOME: whHome } }
      );
      assert(/Save this signing secret now/.test(whCreateRes.stderr), 'create warns once about signing secret');
      assert(!whCreateRes.stdout.includes('SuperSecretPass99'), 'create masks URL password');
      assert(!whCreateRes.stdout.includes('QuerySecretToken88'), 'create masks URL query');
      const createdWh = JSON.parse(whCreateRes.stdout);
      assert(createdWh.id && createdWh.id.startsWith('wh_'));
      assert(createdWh.new_signing_secret && createdWh.new_signing_secret.startsWith('whsec_'));
      assert.deepStrictEqual(createdWh.subscribed_events, [
        'interaction.completed',
        'interaction.failed',
        'interaction.cancelled',
        'interaction.requires_action',
      ]);

      const listedWh = JSON.parse(await out(['webhooks', 'list', '--json'], { env: { GEMCATCH_HOME: whHome } }));
      assert.strictEqual(listedWh.webhooks.length, 1);
      assert.strictEqual(listedWh.webhooks[0].id, createdWh.id);
      assert(!JSON.stringify(listedWh).includes('SuperSecretPass99'), 'list masks URL password');

      const gotWh = JSON.parse(await out(['webhooks', 'get', createdWh.id, '--json'], { env: { GEMCATCH_HOME: whHome } }));
      assert.strictEqual(gotWh.id, createdWh.id);
      assert.strictEqual(gotWh.name, 'prod-hook');

      const updatedWh = JSON.parse(
        await out(
          ['webhooks', 'update', createdWh.id, '--name', 'prod-hook-v2', '--state', 'disabled', '--events', 'interaction.completed,interaction.failed', '--json'],
          { env: { GEMCATCH_HOME: whHome } }
        )
      );
      assert.strictEqual(updatedWh.name, 'prod-hook-v2');
      assert.strictEqual(updatedWh.state, 'disabled');
      assert.deepStrictEqual(updatedWh.subscribed_events, ['interaction.completed', 'interaction.failed']);

      const rotatedRes = await cli(
        ['webhooks', 'rotate-secret', createdWh.id, '--revocation', 'revoke_previous_secrets_immediately', '--json'],
        { env: { GEMCATCH_HOME: whHome } }
      );
      assert(/Save this signing secret now/.test(rotatedRes.stderr), 'rotate-secret warns once about signing secret');
      const rotatedJson = JSON.parse(rotatedRes.stdout);
      assert(rotatedJson.secret && rotatedJson.secret.startsWith('whsec_'));
      const lastRotReq = webhookRequests.filter((r) => r.action === 'rotate').pop();
      assert.strictEqual(lastRotReq.body.revocation_behavior, 'revoke_previous_secrets_immediately');

      const deletedWh = JSON.parse(await out(['webhooks', 'delete', createdWh.id, '--json'], { env: { GEMCATCH_HOME: whHome } }));
      assert.strictEqual(deletedWh.deleted, true);
      const listAfterDel = JSON.parse(await out(['webhooks', 'list', '--json'], { env: { GEMCATCH_HOME: whHome } }));
      assert.strictEqual(listAfterDel.webhooks.length, 0);
      ok('CLI gemcatch webhooks CRUD (create, list, get, update, rotate-secret, delete) verified');

      // 6. End-to-end push-driven gemcatch daemon --listen 127.0.0.1:0 -i 3600
      const daemonHome = path.join(HOME, 'webhooks-daemon-home');
      const taskA = JSON.parse(await out(['research', 'PUSH_ONLY task A static hmac', '--json'], { env: { GEMCATCH_HOME: daemonHome } }));
      const taskB = JSON.parse(await out(['research', 'PUSH_ONLY task B dynamic rs256', '--json'], { env: { GEMCATCH_HOME: daemonHome } }));

      // Verify idx_tasks_interaction_id index and active spend leases exist before push delivery
      const preDb = new Database(path.join(daemonHome, 'tasks.db'));
      const idxRow = preDb.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_tasks_interaction_id'").get();
      assert(idxRow, 'idx_tasks_interaction_id index exists in tasks.db');
      const preLeases = preDb.prepare('SELECT task_id FROM spend_leases').all().map((r) => r.task_id);
      assert(preLeases.includes(taskA.id) && preLeases.includes(taskB.id), 'spend leases active before push completion');
      preDb.close();

      // Reset JWKS server to only rsa-k1 before spawning daemon (we will rotate to rsa-k2 mid-run!)
      jwksKeys = [jwkRsa1];

      const daemonProc = spawn(
        process.execPath,
        [path.join(__dirname, 'index.js'), 'daemon', '--listen', '127.0.0.1:0', '-i', '3600', '--json'],
        {
          env: {
            ...process.env,
            GEMINI_API_KEY: 'TEST_KEY',
            GEMCATCH_BASE_URL: `http://127.0.0.1:${server.address().port}/interactions`,
            GEMCATCH_FORCE_REST: '1',
            GEMCATCH_RPM: '0',
            GEMCATCH_HOME: daemonHome,
            GEMCATCH_WEBHOOK_SECRET: staticSecret,
            GEMCATCH_WEBHOOK_AUDIENCE: 'https://hooks.example.com/gemini',
            GEMCATCH_JWKS_URL: jwksUrl,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );

      let daemonStderr = '';
      let stdoutBuf = '';
      const daemonEvents = [];
      const eventWaiters = [];
      daemonProc.stderr.on('data', (c) => (daemonStderr += c.toString('utf8')));
      daemonProc.stdout.on('data', (c) => {
        stdoutBuf += c.toString('utf8');
        let nl;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          const ev = JSON.parse(line);
          daemonEvents.push(ev);
          for (let i = eventWaiters.length - 1; i >= 0; i -= 1) {
            if (eventWaiters[i].pred(ev)) {
              const w = eventWaiters.splice(i, 1)[0];
              w.resolve(ev);
            }
          }
        }
      });
      const waitForEvent = (pred, timeoutMs = 5000) => {
        const hit = daemonEvents.find(pred);
        if (hit) return Promise.resolve(hit);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error(`timed out waiting for daemon event; got: ${JSON.stringify(daemonEvents)} stderr: ${daemonStderr}`));
          }, timeoutMs);
          eventWaiters.push({
            pred,
            resolve: (ev) => {
              clearTimeout(timer);
              resolve(ev);
            },
          });
        });
      };

      try {
        const startEv = await waitForEvent((e) => e.event === 'start');
        assert(startEv.listen && startEv.listen.startsWith('127.0.0.1:'), `daemon bound listen address: ${JSON.stringify(startEv)}`);
        assert.strictEqual(startEv.webhook_path, '/gemini-webhook');
        assert(!JSON.stringify(startEv).includes(staticSecret), 'daemon start event must never leak secret');
        const hookUrl = `http://${startEv.listen}${startEv.webhook_path}`;

        // Security & protocol rejection checks
        const postHook = (body, headers = {}, targetUrl = hookUrl, method = 'POST') =>
          fetch(targetUrl, {
            method,
            headers: { 'Content-Type': 'application/json', ...headers },
            ...(method === 'POST' ? { body } : {}),
          });

        const payloadA = JSON.stringify({
          type: 'interaction.completed',
          version: '1',
          timestamp: new Date().toISOString(),
          data: { id: taskA.interaction_id },
        });
        const tNowSec = Math.floor(Date.now() / 1000);

        // Unsigned POST -> 401
        assert.strictEqual((await postHook(payloadA)).status, 401, 'unsigned POST rejected with 401');
        // Wrong secret -> 401
        assert.strictEqual(
          (await postHook(payloadA, {
            'webhook-id': 'rej_1',
            'webhook-timestamp': String(tNowSec),
            'webhook-signature': signHmac(otherSecret, 'rej_1', tNowSec, payloadA),
          })).status,
          401,
          'wrong secret rejected with 401'
        );
        // Tampered body -> 401
        assert.strictEqual(
          (await postHook(payloadA + ' ', {
            'webhook-id': 'rej_2',
            'webhook-timestamp': String(tNowSec),
            'webhook-signature': signHmac(staticSecret, 'rej_2', tNowSec, payloadA),
          })).status,
          401,
          'tampered body rejected with 401'
        );
        // Stale timestamp (>300s) -> 401
        const staleTs = tNowSec - 600;
        assert.strictEqual(
          (await postHook(payloadA, {
            'webhook-id': 'rej_3',
            'webhook-timestamp': String(staleTs),
            'webhook-signature': signHmac(staticSecret, 'rej_3', staleTs, payloadA),
          })).status,
          401,
          'stale timestamp rejected with 401'
        );
        // Wrong audience JWT -> 401
        const badAudJwt = signRs256Jwt(
          rsa1.privateKey,
          { alg: 'RS256', kid: 'rsa-k1' },
          { aud: 'https://wrong.example.com', exp: tNowSec + 300 }
        );
        assert.strictEqual(
          (await postHook(payloadA, { 'webhook-signature': badAudJwt })).status,
          401,
          'wrong audience JWT rejected with 401'
        );
        // Body size cap (>256 KiB) -> 413
        const hugeBody = 'x'.repeat(260 * 1024);
        assert.strictEqual((await postHook(hugeBody)).status, 413, 'oversized payload rejected with 413');
        // Wrong path / method
        assert.strictEqual((await postHook(payloadA, {}, `http://${startEv.listen}/wrong`)).status, 404);
        assert.strictEqual((await postHook('', {}, hookUrl, 'GET')).status, 405);
        // Signed invalid JSON -> 400
        const badJson = '{not-json';
        assert.strictEqual(
          (await postHook(badJson, {
            'webhook-id': 'rej_4',
            'webhook-timestamp': String(tNowSec),
            'webhook-signature': signHmac(staticSecret, 'rej_4', tNowSec, badJson),
          })).status,
          400,
          'signed invalid JSON rejected with 400'
        );

        // Unknown interaction_id and non-interaction event -> graceful 200 ACK, no crash
        const unknownPayload = JSON.stringify({
          type: 'interaction.completed',
          version: '1',
          timestamp: new Date().toISOString(),
          data: { id: 'int_unknown_999' },
        });
        const unkRes = await postHook(unknownPayload, {
          'webhook-id': 'ign_1',
          'webhook-timestamp': String(tNowSec),
          'webhook-signature': signHmac(staticSecret, 'ign_1', tNowSec, unknownPayload),
        });
        assert.strictEqual(unkRes.status, 200);
        assert.deepStrictEqual(await unkRes.json(), { status: 'received' });

        const batchEventPayload = JSON.stringify({
          type: 'batch.succeeded',
          version: '1',
          timestamp: new Date().toISOString(),
          data: { id: 'batch_42' },
        });
        const batchEvRes = await postHook(batchEventPayload, {
          'webhook-id': 'ign_2',
          'webhook-timestamp': String(tNowSec),
          'webhook-signature': signHmac(staticSecret, 'ign_2', tNowSec, batchEventPayload),
        });
        assert.strictEqual(batchEvRes.status, 200);
        assert.deepStrictEqual(await batchEvRes.json(), { status: 'received' });

        // Live static HMAC delivery for task A (sub-second capture while -i 3600 sleeps!)
        const itA = interactions.get(taskA.interaction_id);
        itA.pollsLeft = 0;
        const pushStartA = Date.now();
        const hmacHeadersA = {
          'webhook-id': 'live_a_1',
          'webhook-timestamp': String(tNowSec),
          'webhook-signature': signHmac(staticSecret, 'live_a_1', tNowSec, payloadA),
        };
        const [ackA1, ackA2] = await Promise.all([
          postHook(payloadA, hmacHeadersA),
          postHook(payloadA, hmacHeadersA),
        ]);
        assert.strictEqual(ackA1.status, 200);
        assert.strictEqual(ackA2.status, 200);
        const updA = await waitForEvent((e) => e.event === 'update' && e.id === taskA.id);
        const elapsedA = Date.now() - pushStartA;
        assert.strictEqual(updA.status, 'completed');
        assert.strictEqual(updA.source, 'webhook');
        assert.strictEqual(updA.error, null);
        assert(elapsedA < 5000, `static webhook capture took ${elapsedA}ms (must happen immediately before 3600s poll)`);

        // Live dynamic RS256 JWT delivery (with kid rotation to rsa-k2!) for task B
        jwksKeys = [jwkRsa1, jwkRsa2];
        const itB = interactions.get(taskB.interaction_id);
        itB.pollsLeft = 0;
        const payloadB = JSON.stringify({
          type: 'interaction.completed',
          version: '1',
          timestamp: new Date().toISOString(),
          data: { id: taskB.interaction_id },
        });
        const hashB = crypto.createHash('sha256').update(payloadB).digest('hex');
        const jwtB = signRs256Jwt(
          rsa2.privateKey,
          { alg: 'RS256', typ: 'JWT', kid: 'rsa-k2' },
          { aud: 'https://hooks.example.com/gemini', exp: tNowSec + 300, body_sha256: hashB }
        );
        const pushStartB = Date.now();
        const ackB = await postHook(payloadB, {
          'webhook-id': 'live_b_1',
          'webhook-timestamp': String(tNowSec),
          'webhook-signature': jwtB,
        });
        assert.strictEqual(ackB.status, 200);
        assert.deepStrictEqual(await ackB.json(), { status: 'received' });
        const updB = await waitForEvent((e) => e.event === 'update' && e.id === taskB.id);
        const elapsedB = Date.now() - pushStartB;
        assert.strictEqual(updB.status, 'completed');
        assert.strictEqual(updB.source, 'webhook');
        assert.strictEqual(updB.error, null);
        assert(elapsedB < 5000, `dynamic RS256 webhook capture took ${elapsedB}ms`);

        // Verify SQLite cached both results and released both spend leases
        const postDb = new Database(path.join(daemonHome, 'tasks.db'));
        const rowA = postDb.prepare('SELECT status, result FROM tasks WHERE id = ?').get(taskA.id);
        const rowB = postDb.prepare('SELECT status, result FROM tasks WHERE id = ?').get(taskB.id);
        assert.strictEqual(rowA.status, 'completed');
        assert.strictEqual(rowA.result, ANSWER);
        assert.strictEqual(rowB.status, 'completed');
        assert.strictEqual(rowB.result, ANSWER);
        const remainingLeases = postDb.prepare('SELECT * FROM spend_leases').all();
        assert.strictEqual(remainingLeases.length, 0, 'both spend leases released upon webhook completion');
        postDb.close();

        // Shut down daemon cleanly
        const exitPromise = new Promise((resolve) => daemonProc.once('close', (code) => resolve(code)));
        daemonProc.kill('SIGTERM');
        const exitCode = await exitPromise;
        // On Windows, proc.kill('SIGTERM') terminates the child immediately; on POSIX it emits stop and exits 0.
        if (process.platform !== 'win32') {
          assert.strictEqual(exitCode, 0, `daemon exited cleanly on SIGTERM (code ${exitCode})`);
          assert(daemonEvents.some((e) => e.event === 'stop'), 'daemon emitted stop event');
        }
        assert(!daemonStderr.includes(staticSecret), 'daemon stderr must never leak webhook secret');
        ok(`push-driven daemon --listen (static HMAC in ${elapsedA}ms, dynamic RS256 JWKS rotation in ${elapsedB}ms, rejections, lease release) verified`);
      } finally {
        if (daemonProc.exitCode === null) daemonProc.kill();
      }
    } finally {
      jwksServer.close();
    }
  }

  server.close();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log('\nAll offline tests passed.');
})().catch((e) => {
  server.close();
  try {
    fs.rmSync(HOME, { recursive: true, force: true });
  } catch (_) {
    /* best effort */
  }
  console.error('\nFAILED:', e.message);
  if (e.stdout) console.error('stdout:', e.stdout);
  if (e.stderr) console.error('stderr:', e.stderr);
  process.exit(1);
});
