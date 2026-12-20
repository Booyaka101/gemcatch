'use strict';

const sources = require('./sources');

const VERDICT_PASS = 'pass';
const VERDICT_FAIL = 'fail';
const VERDICT_INCONCLUSIVE = 'inconclusive';
const VALID_VERDICTS = new Set([VERDICT_PASS, VERDICT_FAIL, VERDICT_INCONCLUSIVE]);

const DEFAULT_PROBE_TIMEOUT_MS = 10000;
const DEFAULT_MAX_CLAIMS = 25;
const DEFAULT_CONCURRENCY = 4;
const MAX_BODY_BYTES = 262144;

const BLOCKED_HTTP_STATUSES = new Set([401, 403, 407, 429, 451]);
const BOT_GATE_PATTERNS = [
  /verify you are human/i,
  /just a moment\.\.\./i,
  /attention required!\s*\|\s*cloudflare/i,
  /enable javascript and cookies to continue/i,
  /cf-challenge|g-recaptcha|hcaptcha|turnstile/i,
  /access denied.*reference\s+#/i,
];

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'from', 'this', 'have', 'were', 'been',
  'will', 'would', 'could', 'should', 'into', 'over', 'under', 'about', 'after',
  'before', 'between', 'during', 'through', 'while', 'where', 'which', 'their',
  'there', 'these', 'those', 'also', 'than', 'then', 'only', 'such', 'more',
  'most', 'some', 'many', 'each', 'other', 'both', 'does', 'doing', 'done',
  'http', 'https', 'www', 'com', 'org', 'net', 'gov', 'edu',
]);

const NEGATION_RE = /\b(?:not|never|no|none|neither|without|cannot|can't|won't|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|false|incorrect|refuted|disproved|prohibited|banned|forbidden|exempt|excluded|optional|voluntary)\b/i;

// --- URL & text utilities -------------------------------------------------

function normalizeUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[.,;:!?)\]}]+$/, '');
  try {
    const u = new URL(cleaned);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    return u.toString();
  } catch (_) {
    return null;
  }
}

function tokenizeSignificant(text) {
  const raw = String(text || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9%.-]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[.-]+|[.-]+$/g, ''))
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
  return [...new Set(raw)];
}

function extractNumbers(text) {
  const matches = String(text || '').match(/\b\d+(?:[.,]\d+)?%?\b/g) || [];
  return [...new Set(matches.map((m) => m.replace(/,/g, '')))];
}

function hasNegation(text) {
  return NEGATION_RE.test(String(text || ''));
}

const HTML_ENTITIES = Object.freeze({
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
});

function isTagNameBoundary(ch) {
  return !ch || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function skipRawTextElement(lower, start, tagName) {
  const closeToken = `</${tagName}`;
  let searchFrom = start + tagName.length + 1;
  while (searchFrom < lower.length) {
    const closeIdx = lower.indexOf(closeToken, searchFrom);
    if (closeIdx === -1) return lower.length;
    if (isTagNameBoundary(lower[closeIdx + closeToken.length])) {
      const endGt = lower.indexOf('>', closeIdx + closeToken.length);
      return endGt === -1 ? lower.length : endGt + 1;
    }
    searchFrom = closeIdx + closeToken.length;
  }
  return lower.length;
}

function stripHtml(raw) {
  const s = String(raw || '');
  const lower = s.toLowerCase();
  const out = [];
  let i = 0;

  while (i < s.length) {
    if (s[i] === '<') {
      if (lower.startsWith('<script', i) && isTagNameBoundary(lower[i + 7])) {
        i = skipRawTextElement(lower, i, 'script');
        out.push(' ');
        continue;
      }
      if (lower.startsWith('<style', i) && isTagNameBoundary(lower[i + 6])) {
        i = skipRawTextElement(lower, i, 'style');
        out.push(' ');
        continue;
      }
      const closeGt = s.indexOf('>', i + 1);
      i = closeGt === -1 ? s.length : closeGt + 1;
      out.push(' ');
      continue;
    }
    const nextLt = s.indexOf('<', i);
    const end = nextLt === -1 ? s.length : nextLt;
    out.push(s.slice(i, end));
    i = end;
  }

  return out
    .join('')
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/gi, (m, k) => HTML_ENTITIES[k.toLowerCase()] || m)
    .replace(/\s+/g, ' ')
    .trim();
}

function isReadableTextContentType(contentType) {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!ct) return true;
  if (ct.startsWith('text/')) return true;
  return ct === 'application/json' || ct === 'application/xml' || ct === 'application/xhtml+xml' || ct.endsWith('+xml') || ct.endsWith('+json');
}

function looksLikeBotGate(text) {
  const sample = String(text || '').slice(0, 8192);
  return BOT_GATE_PATTERNS.some((re) => re.test(sample));
}

function normalizeVerdict(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (VALID_VERDICTS.has(v)) return v;
  if (v === 'supported' || v === 'verified' || v === 'agree' || v === 'agrees' || v === 'true') return VERDICT_PASS;
  if (v === 'contradicted' || v === 'conflict' || v === 'conflicts' || v === 'false' || v === 'refuted') return VERDICT_FAIL;
  return VERDICT_INCONCLUSIVE;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const width = Math.max(1, Math.min(limit || DEFAULT_CONCURRENCY, items.length));
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx], idx);
      }
    })
  );
  return out;
}

// --- DAG execution engine -------------------------------------------------

async function executeDag(nodes) {
  const byId = new Map();
  for (const n of nodes) {
    if (!n || !n.id) throw new Error('DAG node requires an id');
    if (byId.has(n.id)) throw new Error(`duplicate DAG node '${n.id}'`);
    byId.set(n.id, n);
  }
  const results = new Map();
  const trace = [];
  const pending = new Set(byId.keys());
  const edges = [];

  for (const n of nodes) {
    for (const dep of n.dependsOn || []) {
      if (!byId.has(dep)) throw new Error(`DAG node '${n.id}' depends on unknown node '${dep}'`);
      edges.push({ from: dep, to: n.id });
    }
  }

  while (pending.size) {
    const ready = [...pending]
      .map((id) => byId.get(id))
      .filter((n) => (n.dependsOn || []).every((dep) => results.has(dep)));
    if (!ready.length) {
      throw new Error(`cycle detected in verification DAG involving: ${[...pending].join(', ')}`);
    }
    await Promise.all(
      ready.map(async (node) => {
        const startedAt = Date.now();
        const inputs = {};
        for (const dep of node.dependsOn || []) inputs[dep] = results.get(dep);
        const output = await node.run(inputs);
        const finishedAt = Date.now();
        results.set(node.id, output);
        pending.delete(node.id);
        trace.push({
          id: node.id,
          depends_on: [...(node.dependsOn || [])],
          status: 'completed',
          duration_ms: finishedAt - startedAt,
          summary: node.summarize ? node.summarize(output) : null,
        });
      })
    );
  }

  return { results, dag: { nodes: trace, edges } };
}

// --- Stage 1: extract claims and citations --------------------------------

function parseJsonList(raw) {
  if (!raw) return [];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return Array.isArray(raw) ? raw : [];
}

function extractCitations(text, structuredCitations) {
  const byUrl = new Map();
  const indexed = [];
  const add = (rawUrl, title, origin) => {
    const url = normalizeUrl(rawUrl);
    if (!url) return null;
    const existing = byUrl.get(url);
    if (existing) {
      if (!existing.title && title) existing.title = title;
      if (!existing.origins.includes(origin)) existing.origins.push(origin);
      return existing;
    }
    const entry = {
      url,
      display_url: sources.shownUrl(url),
      title: title ? String(title).trim() : null,
      origins: [origin],
    };
    byUrl.set(url, entry);
    return entry;
  };

  for (const c of parseJsonList(structuredCitations)) {
    if (!c || typeof c !== 'object') continue;
    const url = c.url || c.uri;
    const title = c.title || c.text || null;
    const entry = add(url, title, 'structured');
    indexed.push(entry ? entry.url : null);
  }

  const body = String(text || '');
  const mdLinkRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi;
  let m;
  while ((m = mdLinkRe.exec(body)) !== null) {
    add(m[2], m[1], 'inline_markdown');
  }

  const bareUrlRe = /https?:\/\/[^\s"'<>\\)]+/gi;
  while ((m = bareUrlRe.exec(body)) !== null) {
    add(m[0], null, 'inline_url');
  }

  return { citations: [...byUrl.values()], indexed };
}

function splitCandidateSentences(text) {
  const cleaned = String(text || '')
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/\r\n/g, '\n');
  const out = [];
  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').trim();
    if (!line || /^#{1,6}\s/.test(line) || /^https?:\/\/\S+$/i.test(line)) continue;
    // Split sentences on punctuation followed by whitespace while avoiding URL dots.
    const sentences = line.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/);
    for (const s of sentences) {
      const trimmed = s.trim();
      if (trimmed.length >= 15) out.push(trimmed);
    }
  }
  return out;
}

function extractClaims(text, indexedCitations, maxClaims) {
  const cap = Number.isInteger(maxClaims) && maxClaims > 0 ? maxClaims : DEFAULT_MAX_CLAIMS;
  const sentences = splitCandidateSentences(text);
  const claims = [];
  const seen = new Set();

  for (const raw of sentences) {
    if (claims.length >= cap) break;
    const urls = [];
    const seenUrls = new Set();
    const pushUrl = (u) => {
      const norm = normalizeUrl(u);
      if (norm && !seenUrls.has(norm)) {
        seenUrls.add(norm);
        urls.push(norm);
      }
    };

    const mdRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi;
    let m;
    while ((m = mdRe.exec(raw)) !== null) pushUrl(m[2]);

    const bareRe = /https?:\/\/[^\s"'<>\\)]+/gi;
    while ((m = bareRe.exec(raw)) !== null) pushUrl(m[0]);

    const refRe = /\[(\d{1,3})\]/g;
    while ((m = refRe.exec(raw)) !== null) {
      const idx = Number(m[1]) - 1;
      if (idx >= 0 && idx < indexedCitations.length && indexedCitations[idx]) {
        pushUrl(indexedCitations[idx]);
      }
    }

    const plainText = raw
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, '$1')
      .replace(/https?:\/\/[^\s"'<>\\)]+/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (plainText.length < 15) continue;
    const normKey = plainText.toLowerCase();
    if (seen.has(normKey)) continue;
    seen.add(normKey);

    claims.push({
      id: `c${claims.length + 1}`,
      text: plainText,
      citation_urls: urls,
    });
  }

  return claims;
}

function extractClaimsAndCitations(primary, comparisons, opts) {
  const o = opts || {};
  const { citations, indexed } = extractCitations(primary.text, primary.citations);
  const claims = extractClaims(primary.text, indexed, o.maxClaims);
  const comparisonExtracts = (comparisons || []).map((comp) => ({
    label: comp.label || comp.model || comp.agent || comp.id || 'comparison',
    id: comp.id || null,
    model: comp.model || null,
    agent: comp.agent || null,
    text: comp.text || '',
    citations: extractCitations(comp.text, comp.citations).citations,
  }));
  return { citations, claims, comparisons: comparisonExtracts };
}

// --- Lexical claim-vs-text evaluator --------------------------------------

function compareClaimAgainstText(claimText, referenceText) {
  const claimTokens = tokenizeSignificant(claimText);
  const refLower = String(referenceText || '').toLowerCase();
  const refTokens = new Set(tokenizeSignificant(referenceText));
  if (!claimTokens.length || !refTokens.size) {
    return { verdict: VERDICT_INCONCLUSIVE, overlap: 0, reason: 'insufficient_tokens' };
  }

  const matched = claimTokens.filter((t) => refTokens.has(t));
  const overlap = matched.length / claimTokens.length;

  // Check sentence-level windows in reference text for numeric or polarity conflicts.
  const refSentences = splitCandidateSentences(referenceText);
  const candidateWindows = refSentences.length ? refSentences : [String(referenceText || '')];
  const claimNums = extractNumbers(claimText);
  const claimNeg = hasNegation(claimText);

  let bestWindow = null;
  let bestOverlap = 0;
  for (const win of candidateWindows) {
    const winTokens = new Set(tokenizeSignificant(win));
    const hits = claimTokens.filter((t) => winTokens.has(t)).length;
    const ratio = hits / claimTokens.length;
    if (ratio > bestOverlap) {
      bestOverlap = ratio;
      bestWindow = win;
    }
  }

  if (bestWindow && bestOverlap >= 0.35) {
    const winNums = extractNumbers(bestWindow);
    if (claimNums.length && winNums.length) {
      const sharedNums = claimNums.filter((n) => winNums.includes(n));
      const missingNums = claimNums.filter((n) => !winNums.includes(n));
      const conflictingNums = winNums.filter((n) => !claimNums.includes(n));
      if (missingNums.length && conflictingNums.length && sharedNums.length === 0) {
        return {
          verdict: VERDICT_FAIL,
          overlap: Number(bestOverlap.toFixed(3)),
          reason: 'numeric_conflict',
          detail: `claim cites [${claimNums.join(', ')}] while reference cites [${winNums.join(', ')}]`,
          evidence: bestWindow.slice(0, 240),
        };
      }
    }
    const winNeg = hasNegation(bestWindow);
    if (claimNeg !== winNeg && bestOverlap >= 0.45) {
      return {
        verdict: VERDICT_FAIL,
        overlap: Number(bestOverlap.toFixed(3)),
        reason: 'polarity_conflict',
        detail: 'opposite negation polarity on matching subject',
        evidence: bestWindow.slice(0, 240),
      };
    }
    if (bestOverlap >= 0.45) {
      return {
        verdict: VERDICT_PASS,
        overlap: Number(bestOverlap.toFixed(3)),
        reason: 'corroborated',
        evidence: bestWindow.slice(0, 240),
      };
    }
  }

  // Fallback document-level overlap check when evidence spans multiple lines.
  const docOverlap = matched.length / claimTokens.length;
  if (docOverlap >= 0.5) {
    const hasMissingNum = claimNums.length > 0 && claimNums.every((n) => !refLower.includes(n.toLowerCase()));
    if (!hasMissingNum) {
      return {
        verdict: VERDICT_PASS,
        overlap: Number(docOverlap.toFixed(3)),
        reason: 'corroborated',
      };
    }
  }

  return {
    verdict: VERDICT_INCONCLUSIVE,
    overlap: Number(Math.max(overlap, bestOverlap).toFixed(3)),
    reason: 'unverified_in_text',
  };
}

// --- Stage 2: probe citation URLs (strict inconclusive guardrail) ---------

function makeInconclusiveProbe(citation, reason, extra) {
  const e = extra || {};
  return {
    url: citation.url,
    display_url: citation.display_url,
    title: citation.title,
    verdict: VERDICT_INCONCLUSIVE,
    reachable: Boolean(e.reachable),
    http_status: e.httpStatus ?? null,
    reason,
    ...(e.error ? { error: sources.redactText(e.error, [], [citation.url]) } : {}),
    claim_checks: [],
  };
}

async function readBoundedText(res, maxBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { value, done } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        const remaining = maxBytes - total;
        chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
        total += Math.min(buf.length, remaining);
      }
    } finally {
      if (typeof reader.cancel === 'function') reader.cancel().catch(() => {});
      if (typeof reader.releaseLock === 'function') reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  return text.length > maxBytes ? text.slice(0, maxBytes) : text;
}

async function probeSingleCitation(citation, boundClaims, opts) {
  if (opts.skipFetch) {
    return makeInconclusiveProbe(citation, 'fetch_skipped');
  }
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return makeInconclusiveProbe(citation, 'network_error', { error: 'fetch implementation unavailable' });
  }
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`request timed out after ${timeoutMs}ms`)), timeoutMs);

  let res;
  try {
    res = await fetchImpl(citation.url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { Accept: 'text/html, text/plain, application/json;q=0.9, */*;q=0.1' },
    });
  } catch (err) {
    clearTimeout(timer);
    const msg = (err && err.message) || String(err);
    const isTimeout =
      (err && (err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'ABORT_ERR')) ||
      /timed?\s*out|abort/i.test(msg);
    return makeInconclusiveProbe(citation, isTimeout ? 'timeout' : 'network_error', { error: msg });
  }

  // Non-2xx, auth/WAF/rate-limit, and server errors MUST be labeled inconclusive.
  if (BLOCKED_HTTP_STATUSES.has(res.status)) {
    clearTimeout(timer);
    return makeInconclusiveProbe(citation, 'blocked', { httpStatus: res.status });
  }
  if (res.status >= 500) {
    clearTimeout(timer);
    return makeInconclusiveProbe(citation, 'server_error', { httpStatus: res.status });
  }
  if (!res.ok) {
    clearTimeout(timer);
    return makeInconclusiveProbe(citation, 'unreachable_status', { httpStatus: res.status });
  }

  const contentType = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') || '' : '';
  if (!isReadableTextContentType(contentType)) {
    clearTimeout(timer);
    return makeInconclusiveProbe(citation, 'unreadable_content', { reachable: true, httpStatus: res.status });
  }

  let rawBody;
  try {
    rawBody = await readBoundedText(res, MAX_BODY_BYTES);
  } catch (err) {
    clearTimeout(timer);
    const msg = (err && err.message) || String(err);
    const isTimeout = (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) || /timed?\s*out|abort/i.test(msg);
    return makeInconclusiveProbe(citation, isTimeout ? 'timeout' : 'network_error', { httpStatus: res.status, error: msg });
  }
  clearTimeout(timer);

  const plain = /html|xml/i.test(contentType) || /<html|<body|<head/i.test(rawBody) ? stripHtml(rawBody) : String(rawBody || '').trim();
  if (looksLikeBotGate(rawBody) || looksLikeBotGate(plain)) {
    return makeInconclusiveProbe(citation, 'blocked', { httpStatus: res.status });
  }
  if (!plain) {
    return makeInconclusiveProbe(citation, 'unreadable_content', { reachable: true, httpStatus: res.status });
  }

  const checks = [];
  if (boundClaims.length) {
    for (const claim of boundClaims) {
      const evaluated = opts.sourceEvaluator
        ? await opts.sourceEvaluator({ claim, citation, text: plain })
        : compareClaimAgainstText(claim.text, plain);
      checks.push({
        claim_id: claim.id,
        verdict: normalizeVerdict(evaluated && evaluated.verdict),
        reason: (evaluated && evaluated.reason) || 'evaluated',
        ...(evaluated && evaluated.detail ? { detail: evaluated.detail } : {}),
      });
    }
  } else if (citation.title) {
    const titleEval = compareClaimAgainstText(citation.title, plain);
    checks.push({
      claim_id: null,
      verdict: titleEval.verdict === VERDICT_FAIL ? VERDICT_INCONCLUSIVE : titleEval.verdict,
      reason: titleEval.verdict === VERDICT_PASS ? 'title_corroborated' : 'title_not_matched',
    });
  }

  let verdict = VERDICT_PASS;
  let reason = 'corroborated';
  if (checks.some((c) => c.verdict === VERDICT_FAIL)) {
    verdict = VERDICT_FAIL;
    reason = 'source_contradiction';
  } else if (!checks.length) {
    verdict = VERDICT_PASS;
    reason = 'reachable_ok';
  } else if (checks.every((c) => c.verdict === VERDICT_PASS)) {
    verdict = VERDICT_PASS;
    reason = 'corroborated';
  } else {
    verdict = VERDICT_INCONCLUSIVE;
    reason = 'unverified_in_source';
  }

  return {
    url: citation.url,
    display_url: citation.display_url,
    title: citation.title,
    verdict,
    reachable: true,
    http_status: res.status,
    reason,
    claim_checks: checks,
  };
}

async function probeCitations(citations, claims, opts) {
  const o = opts || {};
  const claimsByUrl = new Map();
  for (const c of claims || []) {
    for (const u of c.citation_urls || []) {
      if (!claimsByUrl.has(u)) claimsByUrl.set(u, []);
      claimsByUrl.get(u).push(c);
    }
  }
  return mapLimit(citations || [], o.concurrency || DEFAULT_CONCURRENCY, (cit) =>
    probeSingleCitation(cit, claimsByUrl.get(cit.url) || [], o)
  );
}

// --- Stage 3: cross-model & cross-run comparison --------------------------

function buildCrossModelPrompt(primary, claims) {
  const claimLines = claims.map((c) => `- ${c.id}: ${c.text}`).join('\n');
  return [
    'Verify each claim below independently for factual accuracy.',
    'Return ONLY valid JSON matching this schema:',
    '{"verdicts":[{"id":"c1","verdict":"pass|fail|inconclusive","rationale":"short reason"}]}',
    'Rules: use "pass" when accurate, "fail" when factually contradicted, and "inconclusive" when uncertain or unverifiable.',
    '',
    `Original prompt: ${primary.prompt || '(not provided)'}`,
    '',
    'Claims:',
    claimLines,
  ].join('\n');
}

function parseModelVerdictResponse(raw, claims) {
  let obj = raw;
  if (typeof raw === 'string') {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
    const candidate = fenced ? fenced[1].trim() : raw.trim();
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    try {
      obj = JSON.parse(start !== -1 && end > start ? candidate.slice(start, end + 1) : candidate);
    } catch (_) {
      return claims.map((c) => ({
        claim_id: c.id,
        verdict: VERDICT_INCONCLUSIVE,
        rationale: 'unparseable model verification response',
      }));
    }
  }
  const list = Array.isArray(obj && obj.verdicts) ? obj.verdicts : Array.isArray(obj) ? obj : [];
  const byId = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = item.id || item.claim_id;
    if (id) byId.set(String(id), item);
  }
  return claims.map((c) => {
    const hit = byId.get(c.id);
    if (!hit) {
      return { claim_id: c.id, verdict: VERDICT_INCONCLUSIVE, rationale: 'claim omitted by verifier model' };
    }
    return {
      claim_id: c.id,
      verdict: normalizeVerdict(hit.verdict),
      rationale: hit.rationale || hit.reason || null,
    };
  });
}

function computeCitationDiff(primaryLabel, primaryCitations, comparisonExtracts) {
  const sourcesMap = new Map();
  sourcesMap.set(primaryLabel, new Set((primaryCitations || []).map((c) => c.url)));
  for (const comp of comparisonExtracts || []) {
    sourcesMap.set(comp.label, new Set((comp.citations || []).map((c) => c.url)));
  }
  const allUrls = new Set();
  for (const s of sourcesMap.values()) for (const u of s) allUrls.add(u);

  const shared = [];
  const uniqueBySource = {};
  for (const label of sourcesMap.keys()) uniqueBySource[label] = [];

  for (const u of [...allUrls].sort()) {
    const citing = [...sourcesMap.entries()].filter(([, set]) => set.has(u)).map(([label]) => label);
    if (citing.length > 1) {
      shared.push({ url: u, display_url: sources.shownUrl(u), cited_by: citing });
    } else if (citing.length === 1) {
      uniqueBySource[citing[0]].push(sources.shownUrl(u));
    }
  }

  return { shared, unique_by_source: uniqueBySource };
}

async function crossModelCompare(primary, extracted, opts) {
  const o = opts || {};
  const claims = extracted.claims || [];
  const modelResults = [];

  // 1. Compare against existing local runs (`--against`).
  for (const comp of extracted.comparisons || []) {
    const verdicts = claims.map((c) => {
      const cmp = compareClaimAgainstText(c.text, comp.text);
      return {
        claim_id: c.id,
        verdict: cmp.verdict,
        rationale: cmp.detail || cmp.reason,
        overlap: cmp.overlap,
      };
    });
    modelResults.push({
      source: comp.label,
      kind: 'task',
      task_id: comp.id,
      model: comp.model,
      agent: comp.agent,
      verdicts,
    });
  }

  // 2. Compare via cross-model runner (`--models` / injectable hook).
  const models = Array.isArray(o.models) ? o.models.filter(Boolean) : [];
  if (models.length && claims.length) {
    const prompt = buildCrossModelPrompt(primary, claims);
    const runner = o.modelRunner;
    const ran = await mapLimit(models, o.concurrency || DEFAULT_CONCURRENCY, async (model) => {
      if (typeof runner !== 'function') {
        return {
          source: model,
          kind: 'model',
          model,
          error: 'no modelRunner configured',
          verdicts: claims.map((c) => ({
            claim_id: c.id,
            verdict: VERDICT_INCONCLUSIVE,
            rationale: 'model verification runner unavailable',
          })),
        };
      }
      try {
        const res = await runner({ model, prompt, claims, primary });
        const rawPayload = res && typeof res === 'object' && 'verdicts' in res ? res : res && typeof res === 'object' && 'text' in res ? res.text : res;
        return {
          source: model,
          kind: 'model',
          model,
          ...(res && res.taskId ? { task_id: res.taskId } : {}),
          verdicts: parseModelVerdictResponse(rawPayload, claims),
        };
      } catch (err) {
        return {
          source: model,
          kind: 'model',
          model,
          error: (err && err.message) || String(err),
          verdicts: claims.map((c) => ({
            claim_id: c.id,
            verdict: VERDICT_INCONCLUSIVE,
            rationale: `model verification failed: ${(err && err.message) || String(err)}`,
          })),
        };
      }
    });
    modelResults.push(...ran);
  }

  const primaryLabel = primary.label || primary.model || primary.agent || primary.id || 'primary';
  const citationDiff = computeCitationDiff(primaryLabel, extracted.citations, extracted.comparisons);
  return { model_results: modelResults, citation_diff: citationDiff };
}

// --- Stage 4: aggregate diff & final verdict ------------------------------

function aggregateDiffVerdict(extracted, probes, crossModel) {
  const probeByUrl = new Map((probes || []).map((p) => [p.url, p]));
  const modelResults = (crossModel && crossModel.model_results) || [];
  const agreements = [];
  const conflicts = [];
  const inconclusiveDiffs = [];

  const claimReports = (extracted.claims || []).map((claim) => {
    const citationSignals = (claim.citation_urls || [])
      .map((u) => {
        const probe = probeByUrl.get(u);
        if (!probe) return null;
        const specific = (probe.claim_checks || []).find((ch) => ch.claim_id === claim.id);
        return {
          url: probe.display_url,
          verdict: specific ? specific.verdict : probe.verdict,
          reason: specific ? specific.reason : probe.reason,
          http_status: probe.http_status,
        };
      })
      .filter(Boolean);

    const modelSignals = modelResults.map((mr) => {
      const hit = (mr.verdicts || []).find((v) => v.claim_id === claim.id);
      return {
        source: mr.source,
        kind: mr.kind,
        verdict: hit ? hit.verdict : VERDICT_INCONCLUSIVE,
        rationale: hit ? hit.rationale : 'no verdict returned',
      };
    });

    const hasFail =
      citationSignals.some((s) => s.verdict === VERDICT_FAIL) ||
      modelSignals.some((s) => s.verdict === VERDICT_FAIL);
    const hasInconclusiveCitation = citationSignals.some((s) => s.verdict === VERDICT_INCONCLUSIVE);
    const hasPass =
      citationSignals.some((s) => s.verdict === VERDICT_PASS) ||
      modelSignals.some((s) => s.verdict === VERDICT_PASS);

    let verdict;
    if (hasFail) verdict = VERDICT_FAIL;
    else if (hasInconclusiveCitation) verdict = VERDICT_INCONCLUSIVE;
    else if (hasPass) verdict = VERDICT_PASS;
    else verdict = VERDICT_INCONCLUSIVE;

    if (modelSignals.length) {
      if (modelSignals.some((s) => s.verdict === VERDICT_FAIL)) {
        conflicts.push({
          claim_id: claim.id,
          text: claim.text,
          sources: modelSignals.filter((s) => s.verdict === VERDICT_FAIL),
        });
      } else if (modelSignals.every((s) => s.verdict === VERDICT_PASS)) {
        agreements.push({ claim_id: claim.id, text: claim.text, sources: modelSignals.map((s) => s.source) });
      } else {
        inconclusiveDiffs.push({ claim_id: claim.id, text: claim.text, sources: modelSignals });
      }
    }

    return {
      id: claim.id,
      text: claim.text,
      verdict,
      citations: citationSignals,
      cross_model: modelSignals,
    };
  });

  const citationReports = (probes || []).map((p) => ({
    url: p.display_url,
    title: p.title,
    verdict: p.verdict,
    reachable: p.reachable,
    http_status: p.http_status,
    reason: p.reason,
    ...(p.error ? { error: p.error } : {}),
  }));

  const countBy = (arr, v) => arr.filter((x) => x.verdict === v).length;
  const summary = {
    claims_total: claimReports.length,
    claims_pass: countBy(claimReports, VERDICT_PASS),
    claims_fail: countBy(claimReports, VERDICT_FAIL),
    claims_inconclusive: countBy(claimReports, VERDICT_INCONCLUSIVE),
    citations_total: citationReports.length,
    citations_pass: countBy(citationReports, VERDICT_PASS),
    citations_fail: countBy(citationReports, VERDICT_FAIL),
    citations_inconclusive: countBy(citationReports, VERDICT_INCONCLUSIVE),
    models_compared: modelResults.map((m) => m.source),
  };

  let overallVerdict;
  if (summary.claims_fail > 0 || summary.citations_fail > 0) {
    overallVerdict = VERDICT_FAIL;
  } else if (
    summary.claims_inconclusive > 0 ||
    summary.citations_inconclusive > 0 ||
    (summary.claims_total === 0 && summary.citations_total === 0)
  ) {
    overallVerdict = VERDICT_INCONCLUSIVE;
  } else {
    overallVerdict = VERDICT_PASS;
  }

  return {
    verdict: overallVerdict,
    summary,
    claims: claimReports,
    citations: citationReports,
    diff: {
      models: modelResults.map((m) => ({
        source: m.source,
        kind: m.kind,
        ...(m.task_id ? { task_id: m.task_id } : {}),
        ...(m.error ? { error: m.error } : {}),
      })),
      agreements,
      conflicts,
      inconclusive: inconclusiveDiffs,
      citations: (crossModel && crossModel.citation_diff) || { shared: [], unique_by_source: {} },
    },
  };
}

// --- Public DAG runner ----------------------------------------------------

async function runVerificationDag(primary, opts) {
  const o = opts || {};
  const comparisons = Array.isArray(o.comparisons) ? o.comparisons : [];

  const nodes = [
    {
      id: 'extract_claims_and_citations',
      dependsOn: [],
      run: async () => extractClaimsAndCitations(primary, comparisons, { maxClaims: o.maxClaims }),
      summarize: (out) => ({ claims: out.claims.length, citations: out.citations.length }),
    },
    {
      id: 'probe_citations',
      dependsOn: ['extract_claims_and_citations'],
      run: async (inp) => {
        const ext = inp.extract_claims_and_citations;
        return probeCitations(ext.citations, ext.claims, {
          skipFetch: Boolean(o.skipFetch),
          fetchImpl: o.fetchImpl,
          timeoutMs: o.timeoutMs,
          concurrency: o.concurrency,
          sourceEvaluator: o.sourceEvaluator,
        });
      },
      summarize: (out) => ({
        probed: out.length,
        pass: out.filter((p) => p.verdict === VERDICT_PASS).length,
        fail: out.filter((p) => p.verdict === VERDICT_FAIL).length,
        inconclusive: out.filter((p) => p.verdict === VERDICT_INCONCLUSIVE).length,
      }),
    },
    {
      id: 'cross_model_compare',
      dependsOn: ['extract_claims_and_citations'],
      run: async (inp) =>
        crossModelCompare(primary, inp.extract_claims_and_citations, {
          models: o.models,
          modelRunner: o.modelRunner,
          concurrency: o.concurrency,
        }),
      summarize: (out) => ({ sources_compared: out.model_results.length }),
    },
    {
      id: 'aggregate_diff_verdict',
      dependsOn: ['extract_claims_and_citations', 'probe_citations', 'cross_model_compare'],
      run: async (inp) =>
        aggregateDiffVerdict(
          inp.extract_claims_and_citations,
          inp.probe_citations,
          inp.cross_model_compare
        ),
      summarize: (out) => ({ verdict: out.verdict }),
    },
  ];

  const { results, dag } = await executeDag(nodes);
  const aggregated = results.get('aggregate_diff_verdict');
  return {
    ...(primary.id ? { task_id: primary.id } : {}),
    ...aggregated,
    dag,
  };
}

module.exports = {
  VERDICT_PASS,
  VERDICT_FAIL,
  VERDICT_INCONCLUSIVE,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_MAX_CLAIMS,
  BLOCKED_HTTP_STATUSES,
  normalizeUrl,
  stripHtml,
  mapLimit,
  parseJsonList,
  executeDag,
  extractCitations,
  extractClaims,
  extractClaimsAndCitations,
  compareClaimAgainstText,
  probeCitations,
  crossModelCompare,
  aggregateDiffVerdict,
  runVerificationDag,
};
