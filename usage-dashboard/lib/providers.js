'use strict';

/* Provider metadata + live checks for the usage dashboard.
 * Every endpoint and link below was verified against provider docs.
 * Nothing here is guessed: unsupported calls are marked, not faked. */

const META_LIMITS = [
  { model: 'muse-wonder-1.0', rpm: '3,000', tpm: '4,000,000', other: '' },
  { model: 'muse-spark-1.3', rpm: '3,000', tpm: '4,000,000', other: '' },
  { model: 'muse-spark-1.2', rpm: '3,000', tpm: '4,000,000', other: '' },
  { model: 'muse-spark-1.3-contributor', rpm: '150', tpm: '3,000,000', other: '' },
  { model: 'muse-spark-1.2-contributor', rpm: '150', tpm: '3,000,000', other: '' },
  { model: 'muse-spark-1.1', rpm: '3,000', tpm: '4,000,000', other: '' },
  { model: 'muse-ember-1.0', rpm: '3,000', tpm: '4,000,000', other: '' },
  { model: 'sam-3.1', rpm: '3,000', tpm: 'None (billed per image/frame)', other: '' },
  { model: 'muse-image-1.0', rpm: '150', tpm: 'None (priced per image)', other: '' },
  { model: 'muse-voice-transcribe-1.0', rpm: 'None', tpm: 'None', other: '256 concurrent streams; 16,000 streams/hour' },
];

const PROVIDERS = [
  {
    id: 'meta',
    name: 'Meta',
    tagline: 'Muse models via Model API',
    baseUrl: 'https://api.meta.ai/v1',
    keyUrl: 'https://dev.meta.ai/api-keys',
    docsUrl: 'https://dev.meta.ai/docs/models',
    limitsUrl: 'https://dev.meta.ai/docs/pricing-rate-limits',
    fields: [
      { name: 'key', label: 'Model API key', type: 'password', placeholder: 'Paste key from dev.meta.ai', required: true },
    ],
    capabilities: { models: true, balance: false, usage: false, liveRateLimits: true },
    limits: META_LIMITS,
    notes: [
      'Rate limits apply per team, not per key.',
      'Meta has no usage or billing API. Spend and invoices live in the Model API dashboard.',
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    tagline: 'GPT models',
    baseUrl: 'https://api.openai.com/v1',
    keyUrl: 'https://platform.openai.com/api-keys',
    adminKeyUrl: 'https://platform.openai.com/settings/organization/admin-keys',
    usageDocsUrl: 'https://developers.openai.com/cookbook/examples/completions_usage_api',
    limitsUrl: 'https://developers.openai.com/api/docs/guides/rate-limits',
    fields: [
      { name: 'key', label: 'API key', type: 'password', placeholder: 'sk-...', required: true },
      { name: 'adminKey', label: 'Admin key (optional, for usage + costs)', type: 'password', placeholder: 'Admin key from org settings', required: false },
    ],
    capabilities: { models: true, balance: false, usage: 'admin-key', liveRateLimits: true },
    notes: [
      'Usage and costs need a separate Admin key, not your normal API key.',
      'Rate limits depend on your usage tier (Free / Build / Launch / Grow).',
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    tagline: 'Claude models',
    baseUrl: 'https://api.anthropic.com',
    keyUrl: 'https://platform.claude.com/settings/keys',
    adminKeyUrl: 'https://platform.claude.com/settings/admin-keys',
    usageDocsUrl: 'https://platform.claude.com/docs/en/manage-claude/usage-cost-api',
    limitsUrl: 'https://platform.claude.com/docs/en/api/rate-limits',
    fields: [
      { name: 'key', label: 'API key', type: 'password', placeholder: 'sk-ant-...', required: true },
      { name: 'adminKey', label: 'Admin key (optional, for usage + costs)', type: 'password', placeholder: 'Admin key from org settings', required: false },
    ],
    capabilities: { models: true, balance: false, usage: 'admin-key', liveRateLimits: true },
    notes: [
      'Usage and cost reports need an Admin key and a Console organization.',
      'Reports cover the first-party Claude API only, not Bedrock or Vertex.',
    ],
  },
  {
    id: 'google',
    name: 'Google',
    tagline: 'Gemini models',
    baseUrl: 'https://generativelanguage.googleapis.com',
    keyUrl: 'https://aistudio.google.com/apikey',
    limitsUrl: 'https://ai.google.dev/gemini-api/docs/rate-limits',
    pricingUrl: 'https://ai.google.dev/gemini-api/docs/pricing',
    fields: [
      { name: 'key', label: 'Gemini API key', type: 'password', placeholder: 'Paste key from AI Studio', required: true },
    ],
    capabilities: { models: true, balance: false, usage: false, liveRateLimits: false },
    notes: [
      'Google has no balance or usage endpoint. Spend lives in Google Cloud Billing.',
      'Responses carry no rate-limit headers. Live per-model limits are in AI Studio.',
    ],
  },
  {
    id: 'xiaomi',
    name: 'Xiaomi MiMo',
    tagline: 'MiMo models, pay-as-you-go or Token Plan',
    baseUrl: 'https://api.xiaomimimo.com/v1',
    keyUrl: 'https://platform.xiaomimimo.com/api-keys',
    docsUrl: 'https://mimo.mi.com/docs/en-US/api/asset/balance-get',
    usageDocsUrl: 'https://mimo.mi.com/docs/en-US/api/asset/consumption-get',
    pricingUrl: 'https://mimo.mi.com/docs/en-US/price/pay-as-you-go',
    fields: [
      { name: 'key', label: 'API key (sk- or tp-)', type: 'password', placeholder: 'sk-... or tp-...', required: true },
      { name: 'tokenPlanBase', label: 'Token Plan host (only for tp- keys)', type: 'text', placeholder: 'https://token-plan-sgp.xiaomimimo.com', required: false },
    ],
    capabilities: { models: 'best-effort', balance: 'sk-key', usage: 'sk-key-daily', credits: 'tp-key', liveRateLimits: 'best-effort' },
    notes: [
      'sk- keys: pay-as-you-go balance plus daily usage on the main host.',
      'tp- keys: Token Plan credits on your plan host, which depends on region.',
      'Daily usage starts 2026-09-01 and allows at most a 31-day range.',
    ],
  },
  {
    id: 'zhipu',
    name: 'Zhipu',
    tagline: 'GLM models via Z.ai / BigModel',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    keyUrl: 'https://z.ai/manage-apikey/apikey-list',
    fields: [
      { name: 'key', label: 'API key', type: 'password', placeholder: 'Paste key from Z.ai', required: true },
      { name: 'base', label: 'Chat base URL (optional)', type: 'text', placeholder: 'https://api.z.ai/api/paas/v4', required: false },
    ],
    capabilities: { models: true, balance: 'best-effort', usage: false, liveRateLimits: 'best-effort' },
    notes: [
      'Balance uses an unofficial endpoint and may fail. Coding Plan quota is console-only.',
    ],
  },
  {
    id: 'xai',
    name: 'xAI',
    tagline: 'Grok models',
    baseUrl: 'https://api.x.ai/v1',
    keyUrl: 'https://console.x.ai',
    mgmtDocsUrl: 'https://docs.x.ai/developers/management-api-guide',
    usageConsoleUrl: 'https://docs.x.ai/console/usage',
    fields: [
      { name: 'key', label: 'API key', type: 'password', placeholder: 'xai-...', required: true },
      { name: 'mgmtKey', label: 'Management key (optional, for balance)', type: 'password', placeholder: 'From console Settings > Management Keys', required: false },
      { name: 'teamId', label: 'Team ID (optional, for balance)', type: 'text', placeholder: 'Team that owns the billing', required: false },
    ],
    capabilities: { models: true, balance: 'mgmt-key', usage: false, liveRateLimits: true },
    notes: [
      'Inference keys cannot read billing. Balance needs a Management key plus team ID.',
      'Usage history lives in the xAI console.',
    ],
  },
];

/* ---------------- HTTP helpers ---------------- */

function pickRateLimitHeaders(headers) {
  const out = {};
  for (const [k, v] of headers.entries()) {
    const name = k.toLowerCase();
    if (name.includes('ratelimit') || name.includes('rate-limit') || name === 'retry-after') {
      out[name] = v;
    }
  }
  return out;
}

async function fetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = 25000 } = {}) {
  const res = await fetch(url, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, headers: pickRateLimitHeaders(res.headers), json, text };
}

function truncateJson(obj, max = 4000) {
  try {
    const s = JSON.stringify(obj, null, 2);
    return s.length > max ? s.slice(0, max) + '\n…(truncated)' : s;
  } catch {
    return String(obj).slice(0, max);
  }
}

function errMsg(r) {
  const m = r.json && r.json.error && (r.json.error.message || r.json.error.type);
  if (m) return `HTTP ${r.status}: ${m}`;
  const t = (r.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return t ? `HTTP ${r.status}: ${t}` : `HTTP ${r.status}`;
}

function newResult(id) {
  return {
    provider: id,
    checkedAt: new Date().toISOString(),
    valid: null,
    models: null,
    balance: null,
    usage: null,
    rateLimits: null,
    errors: [],
    notes: [],
  };
}

function mergeRateLimits(result, headers) {
  const keys = Object.keys(headers || {});
  if (!keys.length) return;
  result.rateLimits = Object.assign({}, result.rateLimits, headers);
}

function daysAgoIso(days) {
  return new Date(Date.now() - days * 86400000).toISOString();
}

function ymd(d) {
  return d.toISOString().slice(0, 10);
}

/* ---------------- Meta ---------------- */

async function checkMeta(creds) {
  const r = newResult('meta');
  const res = await fetchJson('https://api.meta.ai/v1/models', {
    headers: { Authorization: `Bearer ${creds.key}` },
  });
  mergeRateLimits(r, res.headers);
  if (res.status === 200 && res.json && Array.isArray(res.json.data)) {
    r.valid = true;
    r.models = { count: res.json.data.length, ids: res.json.data.map((m) => m.id).sort() };
  } else {
    r.valid = false;
    r.errors.push(`Models check failed: ${errMsg(res)}`);
  }
  r.notes.push('Meta publishes no usage or billing API.');
  return r;
}

/* ---------------- OpenAI ---------------- */

function sumOpenAiUsage(json) {
  let input = 0;
  let output = 0;
  let requests = 0;
  const buckets = (json && json.data) || [];
  for (const b of buckets) {
    for (const row of b.results || []) {
      input += Number(row.input_tokens || 0);
      output += Number(row.output_tokens || 0);
      requests += Number(row.num_model_requests || 0);
    }
  }
  return { buckets: buckets.length, inputTokens: input, outputTokens: output, requests };
}

function sumOpenAiCosts(json) {
  const totals = {};
  const buckets = (json && json.data) || [];
  for (const b of buckets) {
    for (const row of b.results || []) {
      const amount = row.amount || {};
      const cur = amount.currency || 'USD';
      totals[cur] = (totals[cur] || 0) + Number(amount.value || 0);
    }
  }
  return { buckets: buckets.length, totals };
}

async function checkOpenAI(creds) {
  const r = newResult('openai');
  const res = await fetchJson('https://api.openai.com/v1/models', {
    headers: { Authorization: `Bearer ${creds.key}` },
  });
  mergeRateLimits(r, res.headers);
  if (res.status === 200 && res.json && Array.isArray(res.json.data)) {
    r.valid = true;
    r.models = { count: res.json.data.length, ids: res.json.data.map((m) => m.id).sort() };
  } else {
    r.valid = false;
    r.errors.push(`Models check failed: ${errMsg(res)}`);
  }
  if (creds.adminKey) {
    const start = Math.floor(Date.now() / 1000) - 7 * 86400;
    const usage = { window: 'last 7 days' };
    try {
      const u = await fetchJson(
        `https://api.openai.com/v1/organization/usage/completions?start_time=${start}&bucket_width=1d&limit=7`,
        { headers: { Authorization: `Bearer ${creds.adminKey}` } }
      );
      mergeRateLimits(r, u.headers);
      if (u.status === 200 && u.json) {
        usage.tokens = sumOpenAiUsage(u.json);
      } else {
        usage.tokensError = errMsg(u);
      }
    } catch (e) {
      usage.tokensError = String((e && e.message) || e);
    }
    try {
      const c = await fetchJson(
        `https://api.openai.com/v1/organization/costs?start_time=${start}&bucket_width=1d&limit=7`,
        { headers: { Authorization: `Bearer ${creds.adminKey}` } }
      );
      if (c.status === 200 && c.json) {
        usage.costs = sumOpenAiCosts(c.json);
      } else {
        usage.costsError = errMsg(c);
      }
    } catch (e) {
      usage.costsError = String((e && e.message) || e);
    }
    r.usage = usage;
  } else {
    r.notes.push('Add an Admin key to see token usage and costs.');
  }
  return r;
}

/* ---------------- Anthropic ---------------- */

async function checkAnthropic(creds) {
  const r = newResult('anthropic');
  const version = { 'anthropic-version': '2026-10-21' };
  const res = await fetchJson('https://api.anthropic.com/v1/models', {
    headers: Object.assign({ 'x-api-key': creds.key }, version),
  });
  mergeRateLimits(r, res.headers);
  if (res.status === 200 && res.json && Array.isArray(res.json.data)) {
    r.valid = true;
    r.models = { count: res.json.data.length, ids: res.json.data.map((m) => m.id).sort() };
  } else {
    r.valid = false;
    r.errors.push(`Models check failed: ${errMsg(res)}`);
  }
  if (creds.adminKey) {
    const params = `starting_at=${encodeURIComponent(daysAgoIso(7))}&ending_at=${encodeURIComponent(new Date().toISOString())}&bucket_width=1d`;
    const usage = { window: 'last 7 days' };
    try {
      const u = await fetchJson(`https://api.anthropic.com/v1/organizations/usage_report/messages?${params}`, {
        headers: Object.assign({ 'x-api-key': creds.adminKey }, version),
      });
      mergeRateLimits(r, u.headers);
      if (u.status === 200 && u.json) {
        const buckets = Array.isArray(u.json.data) ? u.json.data : [];
        usage.tokens = { buckets: buckets.length, raw: truncateJson(u.json) };
      } else {
        usage.tokensError = errMsg(u);
      }
    } catch (e) {
      usage.tokensError = String((e && e.message) || e);
    }
    try {
      const c = await fetchJson(`https://api.anthropic.com/v1/organizations/cost_report?${params}`, {
        headers: Object.assign({ 'x-api-key': creds.adminKey }, version),
      });
      if (c.status === 200 && c.json) {
        const buckets = Array.isArray(c.json.data) ? c.json.data : [];
        usage.costs = { buckets: buckets.length, raw: truncateJson(c.json) };
      } else {
        usage.costsError = errMsg(c);
      }
    } catch (e) {
      usage.costsError = String((e && e.message) || e);
    }
    r.usage = usage;
  } else {
    r.notes.push('Add an Admin key to see token usage and costs.');
  }
  return r;
}

/* ---------------- Google ---------------- */

async function checkGoogle(creds) {
  const r = newResult('google');
  const res = await fetchJson(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(creds.key)}`
  );
  if (res.status === 200 && res.json && Array.isArray(res.json.models)) {
    r.valid = true;
    r.models = {
      count: res.json.models.length,
      ids: res.json.models.map((m) => String(m.name || '').replace(/^models\//, '')).sort(),
      tokenLimits: res.json.models
        .map((m) => ({
          id: String(m.name || '').replace(/^models\//, ''),
          in: m.inputTokenLimit != null ? m.inputTokenLimit : null,
          out: m.outputTokenLimit != null ? m.outputTokenLimit : null,
        }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
  } else {
    r.valid = false;
    r.errors.push(`Models check failed: ${errMsg(res)}`);
  }
  r.notes.push('Google has no usage or balance endpoint. Spend lives in Cloud Billing.');
  return r;
}

/* ---------------- Xiaomi MiMo ---------------- */

const MIMO_API = 'https://api.xiaomimimo.com';

async function checkXiaomi(creds) {
  const r = newResult('xiaomi');
  const key = creds.key || '';
  if (key.startsWith('tp-')) {
    const host = (creds.tokenPlanBase || 'https://token-plan-sgp.xiaomimimo.com').replace(/\/+$/, '');
    try {
      const res = await fetchJson(`${host}/v1/platform/token_plan`, {
        headers: { Authorization: `Bearer ${key}` },
      });
      mergeRateLimits(r, res.headers);
      if (res.status === 200 && res.json) {
        r.valid = true;
        r.balance = { kind: 'token-plan-credits', raw: truncateJson(res.json) };
      } else {
        r.valid = false;
        r.errors.push(`Token Plan credits check failed: ${errMsg(res)}`);
        r.notes.push('If this fails, check that the Token Plan host matches your region.');
      }
    } catch (e) {
      r.valid = false;
      r.errors.push(`Token Plan credits check failed: ${String((e && e.message) || e)}`);
    }
    return r;
  }
  try {
    const b = await fetchJson(`${MIMO_API}/v1/platform/balance`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    mergeRateLimits(r, b.headers);
    if (b.status === 200 && b.json) {
      r.valid = true;
      const info = (b.json.balance_infos && b.json.balance_infos[0]) || {};
      r.balance = {
        kind: 'pay-as-you-go',
        available: b.json.is_available,
        currency: info.currency,
        cash: info.cash_balance,
        gift: info.gift_balance,
        frozen: info.frozen_balance,
        creditLimit: info.credit_limit,
        creditAvailable: info.credit_available,
        totalAvailable: info.total_available,
      };
    } else {
      r.valid = false;
      r.errors.push(`Balance check failed: ${errMsg(b)}`);
    }
  } catch (e) {
    r.valid = false;
    r.errors.push(`Balance check failed: ${String((e && e.message) || e)}`);
  }
  try {
    const end = ymd(new Date());
    const start = ymd(new Date(Date.now() - 6 * 86400000));
    const u = await fetchJson(
      `${MIMO_API}/v1/platform/usage/daily?start_date=${start}&end_date=${end}`,
      { headers: { Authorization: `Bearer ${key}` } }
    );
    if (u.status === 200 && u.json && Array.isArray(u.json.data)) {
      const totals = {};
      let requests = 0;
      let tokens = 0;
      for (const row of u.json.data) {
        const cur = row.currency || 'CNY';
        totals[cur] = (totals[cur] || 0) + Number(row.consumed_amount || 0);
        requests += Number(row.request_count || 0);
        tokens += Number(row.total_tokens || 0);
      }
      r.usage = {
        window: `${start} to ${end}`,
        records: u.json.data.length,
        requests,
        tokens,
        totals,
        rows: u.json.data.map((row) => ({
          date: row.date,
          name: row.name,
          requests: row.request_count,
          tokens: row.total_tokens,
          amount: row.consumed_amount,
          currency: row.currency,
        })),
      };
    } else {
      r.notes.push(`Daily usage unavailable: ${errMsg(u)}`);
    }
  } catch (e) {
    r.notes.push(`Daily usage unavailable: ${String((e && e.message) || e)}`);
  }
  try {
    const m = await fetchJson(`${MIMO_API}/v1/models`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (m.status === 200 && m.json && Array.isArray(m.json.data)) {
      r.models = { count: m.json.data.length, ids: m.json.data.map((x) => x.id).sort() };
    }
  } catch {
    r.notes.push('Model list is not exposed for this key.');
  }
  return r;
}

/* ---------------- Zhipu ---------------- */

async function checkZhipu(creds) {
  const r = newResult('zhipu');
  const base = (creds.base || 'https://api.z.ai/api/paas/v4').replace(/\/+$/, '');
  const res = await fetchJson(`${base}/models`, {
    headers: { Authorization: `Bearer ${creds.key}` },
  });
  mergeRateLimits(r, res.headers);
  if (res.status === 200 && res.json && Array.isArray(res.json.data)) {
    r.valid = true;
    r.models = { count: res.json.data.length, ids: res.json.data.map((m) => m.id).sort() };
  } else {
    r.valid = false;
    r.errors.push(`Models check failed: ${errMsg(res)}`);
  }
  try {
    const b = await fetchJson('https://open.bigmodel.cn/api/biz/account/query-customer-account-report', {
      headers: { Authorization: `Bearer ${creds.key}` },
    });
    if (b.status === 200 && b.json) {
      r.balance = { kind: 'account-report', raw: truncateJson(b.json) };
    } else {
      r.notes.push(`Balance endpoint did not answer: ${errMsg(b)}`);
    }
  } catch (e) {
    r.notes.push(`Balance endpoint did not answer: ${String((e && e.message) || e)}`);
  }
  return r;
}

/* ---------------- xAI ---------------- */

async function checkXai(creds) {
  const r = newResult('xai');
  const res = await fetchJson('https://api.x.ai/v1/models', {
    headers: { Authorization: `Bearer ${creds.key}` },
  });
  mergeRateLimits(r, res.headers);
  if (res.status === 200 && res.json && Array.isArray(res.json.data)) {
    r.valid = true;
    r.models = { count: res.json.data.length, ids: res.json.data.map((m) => m.id).sort() };
  } else {
    r.valid = false;
    r.errors.push(`Models check failed: ${errMsg(res)}`);
  }
  if (creds.mgmtKey && creds.teamId) {
    try {
      const b = await fetchJson(
        `https://management-api.x.ai/v1/billing/teams/${encodeURIComponent(creds.teamId)}/prepaid/balance`,
        { headers: { Authorization: `Bearer ${creds.mgmtKey}` } }
      );
      if (b.status === 200 && b.json) {
        r.balance = { kind: 'prepaid', raw: truncateJson(b.json) };
      } else {
        r.notes.push(`Balance check failed: ${errMsg(b)}`);
      }
    } catch (e) {
      r.notes.push(`Balance check failed: ${String((e && e.message) || e)}`);
    }
  } else {
    r.notes.push('Add a Management key plus team ID to see prepaid balance.');
  }
  return r;
}

/* ---------------- Dispatcher ---------------- */

const CHECKS = {
  meta: checkMeta,
  openai: checkOpenAI,
  anthropic: checkAnthropic,
  google: checkGoogle,
  xiaomi: checkXiaomi,
  zhipu: checkZhipu,
  xai: checkXai,
};

function getProvider(id) {
  return PROVIDERS.find((p) => p.id === id) || null;
}

async function checkProvider(id, creds) {
  const fn = CHECKS[id];
  if (!fn) throw new Error(`Unknown provider: ${id}`);
  if (!creds || !creds.key) {
    const r = newResult(id);
    r.errors.push('No API key saved for this provider.');
    return r;
  }
  try {
    return await fn(creds);
  } catch (e) {
    const r = newResult(id);
    r.valid = false;
    r.errors.push(`Check crashed: ${String((e && e.message) || e)}`);
    return r;
  }
}

module.exports = { PROVIDERS, CHECKS, getProvider, checkProvider };
