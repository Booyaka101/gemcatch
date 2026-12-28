'use strict';

const crypto = require('crypto');
const { shownUrl, redactText, unreachableFromGoogle } = require('./sources');

// Zero-dependency Gemini Interactions Webhooks verification, envelope parsing,
// and URL validation/redaction (Node 22 built-in crypto and fetch only).

const DEFAULT_JWKS_URL = 'https://generativelanguage.googleapis.com/.well-known/jwks.json';
const DEFAULT_TOLERANCE_SECONDS = 300;
const DEFAULT_JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

const DEFAULT_WEBHOOK_EVENTS = Object.freeze([
  'interaction.completed',
  'interaction.failed',
  'interaction.cancelled',
  'interaction.requires_action',
]);

const INTERACTION_WEBHOOK_EVENTS = new Set(DEFAULT_WEBHOOK_EVENTS);

const REVOCATION_MODES = Object.freeze([
  'revoke_previous_secrets_after_h24',
  'revoke_previous_secrets_immediately',
]);

const REVOCATION_ALIASES = Object.freeze({
  revoke_previous_secrets_after_h24: 'revoke_previous_secrets_after_h24',
  after_h24: 'revoke_previous_secrets_after_h24',
  '24h': 'revoke_previous_secrets_after_h24',
  revoke_previous_secrets_immediately: 'revoke_previous_secrets_immediately',
  immediately: 'revoke_previous_secrets_immediately',
  immediate: 'revoke_previous_secrets_immediately',
});

const WHSEC_RE = /whsec_[A-Za-z0-9+/=_-]{8,}/g;
const JWT_TOKEN_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MASK = '***';

// Cached JWKS responses keyed by URL: url -> { keys, fetchedAt }.
const _jwksCache = new Map();

function clearJwksCache() {
  _jwksCache.clear();
}

function fail(message, code = 'BAD_WEBHOOK') {
  const e = new Error(message);
  e.code = code;
  return e;
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v == null ? null : String(v);
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      if (Array.isArray(v)) return v.length ? String(v[0]) : null;
      return v == null ? null : String(v);
    }
  }
  return null;
}

function toRawBuffer(rawBody) {
  if (Buffer.isBuffer(rawBody)) return rawBody;
  if (rawBody instanceof Uint8Array) return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  return Buffer.from(String(rawBody == null ? '' : rawBody), 'utf8');
}

function checkTimestamp(rawTimestamp, toleranceSeconds, nowMs) {
  if (!rawTimestamp || !/^\d+$/.test(String(rawTimestamp).trim())) {
    return { ok: false, status: 400, reason: 'missing or invalid webhook-timestamp header' };
  }
  const ts = Number(String(rawTimestamp).trim());
  if (!Number.isSafeInteger(ts) || ts <= 0) {
    return { ok: false, status: 400, reason: 'invalid webhook-timestamp header' };
  }
  const tol =
    typeof toleranceSeconds === 'number' && Number.isFinite(toleranceSeconds) && toleranceSeconds >= 0
      ? toleranceSeconds
      : DEFAULT_TOLERANCE_SECONDS;
  const nowSec = Math.floor((typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()) / 1000);
  if (Math.abs(nowSec - ts) > tol) {
    return { ok: false, status: 401, reason: `webhook-timestamp outside ${tol}s tolerance window` };
  }
  return { ok: true, timestamp: ts, raw: String(rawTimestamp).trim() };
}

function timingSafeEqualBuf(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

// --- Static Standard Webhooks HMAC-SHA256 verification --------------------

function verifyStaticWebhook(rawBody, headers, secret, opts) {
  const o = opts || {};
  const secretStr = typeof secret === 'string' ? secret.trim() : '';
  if (!secretStr) {
    return { valid: false, status: 401, reason: 'webhook signing secret is not configured' };
  }
  const webhookId = getHeader(headers, 'webhook-id');
  const rawTimestamp = getHeader(headers, 'webhook-timestamp');
  const sigHeader = getHeader(headers, 'webhook-signature');
  if (!webhookId || !webhookId.trim()) {
    return { valid: false, status: 400, reason: 'missing webhook-id header' };
  }
  if (!sigHeader || !sigHeader.trim()) {
    return { valid: false, status: 401, reason: 'missing webhook-signature header' };
  }
  const tsCheck = checkTimestamp(rawTimestamp, o.toleranceSeconds, o.now);
  if (!tsCheck.ok) return { valid: false, status: tsCheck.status, reason: tsCheck.reason };

  const cleanedSecret = secretStr.replace(/^whsec_/, '');
  const keyBytes = Buffer.from(cleanedSecret, 'base64');
  if (!keyBytes.length) {
    return { valid: false, status: 401, reason: 'invalid webhook signing secret' };
  }

  const id = webhookId.trim();
  const rawBuf = toRawBuffer(rawBody);
  const signedPayload = Buffer.concat([Buffer.from(`${id}.${tsCheck.raw}.`, 'utf8'), rawBuf]);
  const expected = crypto.createHmac('sha256', keyBytes).update(signedPayload).digest();

  const entries = sigHeader.trim().split(/\s+/).filter(Boolean);
  let sawV1 = false;
  for (const entry of entries) {
    if (!entry.startsWith('v1,')) continue;
    sawV1 = true;
    const sigB64 = entry.slice(3);
    if (!sigB64) continue;
    const candidate = Buffer.from(sigB64, 'base64');
    if (timingSafeEqualBuf(candidate, expected)) {
      return { valid: true, scheme: 'static_hmac', webhookId: id, timestamp: tsCheck.timestamp };
    }
  }
  if (!sawV1) {
    return { valid: false, status: 401, reason: 'no v1 HMAC signature present in webhook-signature header' };
  }
  return { valid: false, status: 401, reason: 'HMAC-SHA256 webhook signature mismatch' };
}

// --- Dynamic JWKS verification (RS256 JWT + Ed25519 v1a) ------------------

async function fetchJwks(jwksUrl, opts) {
  const o = opts || {};
  const ttlMs =
    typeof o.cacheTtlMs === 'number' && Number.isFinite(o.cacheTtlMs) && o.cacheTtlMs >= 0
      ? o.cacheTtlMs
      : DEFAULT_JWKS_CACHE_TTL_MS;
  const now = typeof o.now === 'number' && Number.isFinite(o.now) ? o.now : Date.now();
  const cached = _jwksCache.get(jwksUrl);
  if (!o.forceRefresh && cached && now - cached.fetchedAt < ttlMs) {
    return cached.keys;
  }
  const fetchImpl = o.fetch || fetch;
  let res;
  try {
    res = await fetchImpl(jwksUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(o.timeoutMs || 10000),
    });
  } catch (err) {
    throw fail(
      `failed to fetch JWKS from ${shownUrl(jwksUrl)}: ${redactWebhookText(err.message, [jwksUrl])}`,
      'JWKS_FETCH_FAILED'
    );
  }
  if (!res.ok) {
    throw fail(`JWKS endpoint returned HTTP ${res.status}`, 'JWKS_FETCH_FAILED');
  }
  let doc;
  try {
    doc = await res.json();
  } catch (_) {
    throw fail('JWKS endpoint returned invalid JSON', 'JWKS_FETCH_FAILED');
  }
  if (!doc || !Array.isArray(doc.keys)) {
    throw fail('JWKS response missing keys array', 'JWKS_FETCH_FAILED');
  }
  _jwksCache.set(jwksUrl, { keys: doc.keys, fetchedAt: now });
  return doc.keys;
}

function decodeBase64UrlJson(segment) {
  try {
    const str = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed = JSON.parse(str);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function extractJwtToken(sigHeader) {
  if (!sigHeader) return null;
  const trimmed = String(sigHeader).trim().replace(/^Bearer\s+/i, '');
  if (JWT_TOKEN_RE.test(trimmed)) return trimmed;
  for (const part of trimmed.split(/\s+/)) {
    if (JWT_TOKEN_RE.test(part)) return part;
  }
  return null;
}

function findRsaJwk(keys, kid) {
  const candidates = (keys || []).filter(
    (k) => k && k.kty === 'RSA' && (!k.alg || k.alg === 'RS256') && (!k.use || k.use === 'sig')
  );
  if (kid) return candidates.find((k) => k.kid === kid) || null;
  return candidates.length === 1 ? candidates[0] : null;
}

function verifyBodyHashClaim(rawBuf, payload) {
  const claim = payload.body_sha256 ?? payload.sha256 ?? payload.body_hash;
  if (claim == null) return true;
  if (typeof claim !== 'string' || !claim.trim()) return false;
  const expected = crypto.createHash('sha256').update(rawBuf).digest();
  const s = claim.trim();
  if (/^[0-9a-f]{64}$/i.test(s)) {
    return timingSafeEqualBuf(Buffer.from(s, 'hex'), expected);
  }
  const asB64Url = Buffer.from(s, 'base64url');
  if (timingSafeEqualBuf(asB64Url, expected)) return true;
  const asB64 = Buffer.from(s, 'base64');
  return timingSafeEqualBuf(asB64, expected);
}

async function verifyDynamicJwt(rawBuf, headers, jwtToken, jwksUrl, opts) {
  const o = opts || {};
  const parts = jwtToken.split('.');
  const header = decodeBase64UrlJson(parts[0]);
  const payload = decodeBase64UrlJson(parts[1]);
  if (!header || !payload) {
    return { valid: false, status: 401, reason: 'malformed JWT in webhook-signature header' };
  }
  if (header.alg !== 'RS256') {
    return { valid: false, status: 401, reason: `unsupported JWT alg '${header.alg || ''}' (expected RS256)` };
  }

  const nowMs = typeof o.now === 'number' && Number.isFinite(o.now) ? o.now : Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const clockSkew = typeof o.clockSkewSeconds === 'number' && Number.isFinite(o.clockSkewSeconds) ? o.clockSkewSeconds : 0;

  if (payload.exp !== undefined) {
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || nowSec > payload.exp + clockSkew) {
      return { valid: false, status: 401, reason: 'JWT webhook signature has expired' };
    }
  }
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || nowSec + clockSkew < payload.nbf) {
      return { valid: false, status: 401, reason: 'JWT webhook signature is not yet valid' };
    }
  }

  const rawTimestamp = getHeader(headers, 'webhook-timestamp');
  if (rawTimestamp !== null) {
    const tsCheck = checkTimestamp(rawTimestamp, o.toleranceSeconds, nowMs);
    if (!tsCheck.ok) return { valid: false, status: tsCheck.status, reason: tsCheck.reason };
  }

  const expectedAud = o.audience || null;
  if (expectedAud) {
    const aud = payload.aud;
    const matched =
      (typeof aud === 'string' && aud === expectedAud) ||
      (Array.isArray(aud) && aud.includes(expectedAud));
    if (!matched) {
      return { valid: false, status: 401, reason: 'JWT audience mismatch' };
    }
  }

  if (!verifyBodyHashClaim(rawBuf, payload)) {
    return { valid: false, status: 401, reason: 'JWT body hash mismatch' };
  }

  const webhookId = getHeader(headers, 'webhook-id');
  if (payload.webhook_id && webhookId && String(payload.webhook_id) !== webhookId.trim()) {
    return { valid: false, status: 401, reason: 'JWT webhook_id claim mismatch' };
  }

  let keys;
  try {
    keys = await fetchJwks(jwksUrl, { ...o, forceRefresh: false });
  } catch (err) {
    return { valid: false, status: 401, reason: err.message };
  }

  let jwk = findRsaJwk(keys, header.kid);
  if (!jwk) {
    // Unknown kid: refetch JWKS once in case keys rotated.
    try {
      keys = await fetchJwks(jwksUrl, { ...o, forceRefresh: true });
    } catch (err) {
      return { valid: false, status: 401, reason: err.message };
    }
    jwk = findRsaJwk(keys, header.kid);
  }
  if (!jwk) {
    return { valid: false, status: 401, reason: `no matching RSA JWK found for kid '${header.kid || ''}'` };
  }

  let publicKey;
  try {
    publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  } catch (err) {
    return { valid: false, status: 401, reason: `invalid JWK public key: ${err.message}` };
  }

  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
  const signature = Buffer.from(parts[2], 'base64url');
  let ok = false;
  try {
    ok = crypto.verify('RSA-SHA256', signingInput, publicKey, signature);
  } catch (_) {
    ok = false;
  }
  if (!ok) {
    return { valid: false, status: 401, reason: 'RS256 JWT signature verification failed' };
  }
  return {
    valid: true,
    scheme: 'dynamic_rs256_jwt',
    kid: header.kid || jwk.kid || null,
    claims: payload,
    webhookId: webhookId ? webhookId.trim() : null,
  };
}

async function verifyDynamicEd25519(rawBuf, headers, sigHeader, jwksUrl, opts) {
  const o = opts || {};
  const webhookId = getHeader(headers, 'webhook-id');
  const rawTimestamp = getHeader(headers, 'webhook-timestamp');
  if (!webhookId || !webhookId.trim()) {
    return { valid: false, status: 400, reason: 'missing webhook-id header' };
  }
  const tsCheck = checkTimestamp(rawTimestamp, o.toleranceSeconds, o.now);
  if (!tsCheck.ok) return { valid: false, status: tsCheck.status, reason: tsCheck.reason };

  const id = webhookId.trim();
  const signedPayload = Buffer.concat([Buffer.from(`${id}.${tsCheck.raw}.`, 'utf8'), rawBuf]);
  const sigs = sigHeader
    .trim()
    .split(/\s+/)
    .filter((entry) => entry.startsWith('v1a,'))
    .map((entry) => Buffer.from(entry.slice(4), 'base64'))
    .filter((b) => b.length > 0);

  if (!sigs.length) {
    return { valid: false, status: 401, reason: 'no v1a asymmetric signature found' };
  }

  const tryKeys = (keys) => {
    const edKeys = (keys || []).filter((k) => k && k.kty === 'OKP' && k.crv === 'Ed25519');
    for (const jwk of edKeys) {
      let pub;
      try {
        pub = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      } catch (_) {
        continue;
      }
      for (const sig of sigs) {
        try {
          if (crypto.verify(null, signedPayload, pub, sig)) {
            return jwk;
          }
        } catch (_) {
          /* try next key/sig */
        }
      }
    }
    return null;
  };

  let keys;
  try {
    keys = await fetchJwks(jwksUrl, { ...o, forceRefresh: false });
  } catch (err) {
    return { valid: false, status: 401, reason: err.message };
  }
  let matched = tryKeys(keys);
  if (!matched) {
    try {
      keys = await fetchJwks(jwksUrl, { ...o, forceRefresh: true });
    } catch (err) {
      return { valid: false, status: 401, reason: err.message };
    }
    matched = tryKeys(keys);
  }
  if (!matched) {
    return { valid: false, status: 401, reason: 'Ed25519 dynamic webhook signature verification failed' };
  }
  return {
    valid: true,
    scheme: 'dynamic_ed25519',
    kid: matched.kid || null,
    webhookId: id,
    timestamp: tsCheck.timestamp,
  };
}

async function verifyDynamicWebhook(rawBody, headers, opts) {
  const o = opts || {};
  const sigHeader = getHeader(headers, 'webhook-signature');
  if (!sigHeader || !sigHeader.trim()) {
    return { valid: false, status: 401, reason: 'missing webhook-signature header' };
  }
  const jwksUrl = o.jwksUrl || process.env.GEMCATCH_JWKS_URL || DEFAULT_JWKS_URL;
  const rawBuf = toRawBuffer(rawBody);

  const jwtToken = extractJwtToken(sigHeader);
  if (jwtToken) {
    return verifyDynamicJwt(rawBuf, headers, jwtToken, jwksUrl, o);
  }
  if (sigHeader.trim().split(/\s+/).some((e) => e.startsWith('v1a,'))) {
    return verifyDynamicEd25519(rawBuf, headers, sigHeader, jwksUrl, o);
  }
  return { valid: false, status: 401, reason: 'unsupported dynamic webhook-signature format' };
}

// Fail-closed dispatcher for the daemon HTTP receiver: accepts ONLY a valid
// static HMAC-SHA256 signature or a valid dynamic JWKS signature.
async function verifyWebhookRequest(rawBody, headers, opts) {
  const o = opts || {};
  const sigHeader = getHeader(headers, 'webhook-signature');
  if (!sigHeader || !sigHeader.trim()) {
    return { valid: false, status: 401, reason: 'missing webhook-signature header' };
  }

  const tokens = sigHeader.trim().split(/\s+/).filter(Boolean);
  const hasStaticV1 = tokens.some((t) => t.startsWith('v1,'));
  const hasDynamic = Boolean(extractJwtToken(sigHeader)) || tokens.some((t) => t.startsWith('v1a,'));

  let staticErr = null;
  if (hasStaticV1) {
    if (o.secret) {
      const res = verifyStaticWebhook(rawBody, headers, o.secret, o);
      if (res.valid) return res;
      staticErr = res;
    } else {
      staticErr = {
        valid: false,
        status: 401,
        reason: 'static v1 webhook signature received but no signing secret is configured',
      };
    }
  }

  if (hasDynamic) {
    return verifyDynamicWebhook(rawBody, headers, o);
  }

  return staticErr || { valid: false, status: 401, reason: 'unrecognized or invalid webhook-signature header' };
}

// --- Thin envelope parsing ------------------------------------------------

function parseWebhookEnvelope(rawBody) {
  const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody == null ? '' : rawBody);
  let obj;
  try {
    obj = JSON.parse(rawText);
  } catch (_) {
    throw fail('webhook payload is not valid JSON', 'BAD_WEBHOOK_PAYLOAD');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw fail('webhook payload must be a JSON object', 'BAD_WEBHOOK_PAYLOAD');
  }
  if (typeof obj.type !== 'string' || !obj.type.trim()) {
    throw fail('webhook payload missing string field "type"', 'BAD_WEBHOOK_PAYLOAD');
  }
  if (!obj.data || typeof obj.data !== 'object' || Array.isArray(obj.data)) {
    throw fail('webhook payload missing object field "data"', 'BAD_WEBHOOK_PAYLOAD');
  }
  if (obj.version !== undefined && typeof obj.version !== 'string' && typeof obj.version !== 'number') {
    throw fail('webhook payload field "version" must be a string or number', 'BAD_WEBHOOK_PAYLOAD');
  }
  if (obj.timestamp !== undefined && typeof obj.timestamp !== 'string' && typeof obj.timestamp !== 'number') {
    throw fail('webhook payload field "timestamp" must be a string or number', 'BAD_WEBHOOK_PAYLOAD');
  }
  const type = obj.type.trim();
  const isInteractionEvent = INTERACTION_WEBHOOK_EVENTS.has(type);
  let interactionId = null;
  if (isInteractionEvent) {
    if (typeof obj.data.id !== 'string' || !obj.data.id.trim()) {
      throw fail(`webhook event '${type}' missing string field "data.id"`, 'BAD_WEBHOOK_PAYLOAD');
    }
    interactionId = obj.data.id.trim();
  }
  return {
    type,
    version: obj.version !== undefined ? String(obj.version) : null,
    timestamp: obj.timestamp !== undefined ? String(obj.timestamp) : null,
    data: obj.data,
    interactionId,
    isInteractionEvent,
    raw: obj,
  };
}

// --- URL validation, metadata parsing, and redaction ----------------------

function isLocalHostname(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function validateWebhookUrl(raw, flagName = '--webhook') {
  const s = String(raw || '').trim();
  if (!s) throw fail(`${flagName} requires a URL`);
  let url;
  try {
    url = new URL(s);
  } catch (_) {
    throw fail(`${flagName} ${shownUrl(s)}: not a valid URL`);
  }
  const shown = shownUrl(s);
  const warnings = [];
  if (url.protocol === 'https:') {
    if (unreachableFromGoogle(s)) {
      warnings.push(
        `${flagName} ${shown}: Google's servers deliver webhooks, so a local or private address will not be reachable without a tunnel`
      );
    }
  } else if (url.protocol === 'http:' && isLocalHostname(url.hostname)) {
    warnings.push(
      `${flagName} ${shown}: plain http:// on localhost is allowed for local dev/testing only; production webhooks require https://`
    );
  } else {
    throw fail(`${flagName} ${shown}: webhook URL must use https:// (http:// is allowed only for 127.0.0.1 or localhost)`);
  }
  return { url: s, shown, warnings };
}

function parseWebhookMeta(entries) {
  if (!entries || !entries.length) return undefined;
  const meta = {};
  for (const raw of entries) {
    const s = String(raw);
    const eq = s.indexOf('=');
    const key = eq > 0 ? s.slice(0, eq).trim() : '';
    if (eq <= 0 || !key) {
      throw fail("--webhook-meta needs 'key=value' with a non-empty key");
    }
    meta[key] = s.slice(eq + 1);
  }
  return meta;
}

function parseWebhookEvents(raw) {
  if (raw === undefined || raw === null) return [...DEFAULT_WEBHOOK_EVENTS];
  const events = String(raw)
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  if (!events.length) {
    throw fail('--events must list at least one event name');
  }
  return [...new Set(events)];
}

function normalizeRevocationMode(raw) {
  if (raw === undefined || raw === null) return undefined;
  const key = String(raw).trim().toLowerCase();
  const mapped = REVOCATION_ALIASES[key];
  if (!mapped) {
    throw fail(`invalid --revocation '${raw}' (choose from: ${REVOCATION_MODES.join(', ')})`);
  }
  return mapped;
}

function resolveWebhookOptions(opts) {
  const o = opts || {};
  const rawUris = Array.isArray(o.webhook) ? o.webhook : o.webhook ? [o.webhook] : [];
  const rawMeta = Array.isArray(o.webhookMeta) ? o.webhookMeta : o.webhookMeta ? [o.webhookMeta] : [];
  if (!rawUris.length) {
    if (rawMeta.length) throw fail('--webhook-meta requires at least one --webhook <url>');
    return { webhookConfig: undefined, shownUris: [], userMetadata: undefined, warnings: [] };
  }
  const uris = [];
  const shownUris = [];
  const warnings = [];
  const seen = new Set();
  for (const raw of rawUris) {
    const v = validateWebhookUrl(raw, '--webhook');
    if (seen.has(v.url)) continue;
    seen.add(v.url);
    uris.push(v.url);
    shownUris.push(v.shown);
    warnings.push(...v.warnings);
  }
  const userMetadata = parseWebhookMeta(rawMeta);
  const webhookConfig = {
    uris,
    ...(userMetadata ? { user_metadata: userMetadata } : {}),
  };
  return { webhookConfig, shownUris, userMetadata, warnings };
}

function describeWebhook(resolved) {
  if (!resolved || !resolved.shownUris || !resolved.shownUris.length) return [];
  const metaPairs = resolved.userMetadata
    ? Object.entries(resolved.userMetadata)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')
    : '';
  const suffix = metaPairs ? ` (${metaPairs})` : '';
  return [`Webhook: ${resolved.shownUris.join(', ')}${suffix}`];
}

function previewWebhook(resolved) {
  if (!resolved || !resolved.shownUris || !resolved.shownUris.length) return {};
  return {
    webhook_config: {
      uris: resolved.shownUris.slice(),
      ...(resolved.userMetadata ? { user_metadata: { ...resolved.userMetadata } } : {}),
    },
  };
}

function redactWebhookText(text, uris, extraSecrets) {
  let s = redactText(String(text == null ? '' : text), [], uris || []);
  s = s.replace(WHSEC_RE, MASK);
  for (const secret of extraSecrets || []) {
    const val = typeof secret === 'string' ? secret.trim() : '';
    if (val.length < 8) continue;
    for (const form of new Set([val, val.replace(/^whsec_/, '')])) {
      if (form.length >= 8) s = s.split(form).join(MASK);
    }
  }
  return s;
}

function maskWebhookResource(wh) {
  if (!wh || typeof wh !== 'object') return wh;
  const out = { ...wh };
  if (typeof out.uri === 'string') out.uri = shownUrl(out.uri);
  return out;
}

function parseListenAddress(raw) {
  const s = String(raw || '').trim();
  if (!s) throw fail('--listen requires <host:port> or <port> (e.g. 127.0.0.1:8788)');
  let host = '127.0.0.1';
  let portStr;
  if (/^\d+$/.test(s)) {
    portStr = s;
  } else if (s.startsWith('[')) {
    const m = /^\[([^\]]+)\]:(\d+)$/.exec(s);
    if (!m) throw fail(`invalid --listen address '${s}' (expected [ipv6]:port)`);
    host = m[1];
    portStr = m[2];
  } else {
    const idx = s.lastIndexOf(':');
    if (idx === -1) throw fail(`invalid --listen address '${s}' (expected host:port or port)`);
    host = s.slice(0, idx).trim() || '127.0.0.1';
    portStr = s.slice(idx + 1).trim();
  }
  if (!/^\d+$/.test(portStr)) throw fail(`invalid --listen port in '${s}'`);
  const port = Number(portStr);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw fail(`invalid --listen port ${port} (must be 0..65535)`);
  }
  return { host, port };
}

function normalizeWebhookPath(raw) {
  const s = String(raw || '/gemini-webhook').trim();
  if (!s) return '/gemini-webhook';
  return s.startsWith('/') ? s : `/${s}`;
}

module.exports = {
  DEFAULT_JWKS_URL,
  DEFAULT_TOLERANCE_SECONDS,
  DEFAULT_JWKS_CACHE_TTL_MS,
  MAX_WEBHOOK_BODY_BYTES,
  DEFAULT_WEBHOOK_EVENTS,
  INTERACTION_WEBHOOK_EVENTS,
  REVOCATION_MODES,
  clearJwksCache,
  verifyStaticWebhook,
  verifyDynamicWebhook,
  verifyWebhookRequest,
  parseWebhookEnvelope,
  validateWebhookUrl,
  parseWebhookMeta,
  parseWebhookEvents,
  normalizeRevocationMode,
  resolveWebhookOptions,
  describeWebhook,
  previewWebhook,
  redactWebhookText,
  maskWebhookResource,
  parseListenAddress,
  normalizeWebhookPath,
};
