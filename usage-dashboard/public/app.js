'use strict';

/* Dashboard frontend. No framework: fetch + DOM. */

const state = { providers: [], keys: {} };

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function chip(label, value) {
  const cls = value === true ? 'yes' : (value === false ? 'no' : '');
  const text = value === true ? label : (value === false ? `no ${label}` : `${label}: ${value}`);
  return `<span class="chip ${cls}">${esc(text)}</span>`;
}

function linksHtml(p) {
  const links = [];
  if (p.keyUrl) links.push(`<a href="${esc(p.keyUrl)}" target="_blank" rel="noopener">Get key</a>`);
  if (p.adminKeyUrl) links.push(`<a href="${esc(p.adminKeyUrl)}" target="_blank" rel="noopener">Admin key</a>`);
  if (p.docsUrl) links.push(`<a href="${esc(p.docsUrl)}" target="_blank" rel="noopener">Docs</a>`);
  if (p.usageDocsUrl) links.push(`<a href="${esc(p.usageDocsUrl)}" target="_blank" rel="noopener">Usage docs</a>`);
  if (p.mgmtDocsUrl) links.push(`<a href="${esc(p.mgmtDocsUrl)}" target="_blank" rel="noopener">Management API</a>`);
  if (p.limitsUrl) links.push(`<a href="${esc(p.limitsUrl)}" target="_blank" rel="noopener">Limits</a>`);
  if (p.pricingUrl) links.push(`<a href="${esc(p.pricingUrl)}" target="_blank" rel="noopener">Pricing</a>`);
  if (p.usageConsoleUrl) links.push(`<a href="${esc(p.usageConsoleUrl)}" target="_blank" rel="noopener">Usage console</a>`);
  return links.length ? `<div class="links">${links.join('')}</div>` : '';
}

function fieldsHtml(p) {
  const saved = (state.keys[p.id] && state.keys[p.id].fields) || {};
  return p.fields.map((f) => {
    const savedMark = saved[f.name] ? ` <span class="saved">(saved ${esc(saved[f.name])})</span>` : '';
    const req = f.required ? ' required' : '';
    return `<label>${esc(f.label)}${savedMark}` +
      `<input name="${esc(f.name)}" type="${esc(f.type || 'text')}" ` +
      `placeholder="${esc(f.placeholder || '')}" autocomplete="off"${req}></label>`;
  }).join('');
}

function limitsHtml(p) {
  if (!p.limits || !p.limits.length) return '';
  const rows = p.limits.map((l) => (
    `<tr><td><code>${esc(l.model)}</code></td><td>${esc(l.rpm)}</td>` +
    `<td>${esc(l.tpm)}</td><td>${esc(l.other || '')}</td></tr>`
  )).join('');
  return `<details><summary>Documented rate limits</summary>` +
    `<table><tr><th>Model</th><th>RPM</th><th>TPM</th><th>Other</th></tr>${rows}</table></details>`;
}

function notesHtml(p) {
  if (!p.notes || !p.notes.length) return '';
  return `<ul>${p.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`;
}

function cardHtml(p) {
  const c = p.capabilities || {};
  const chips = [
    chip('models', c.models),
    chip('balance', c.balance),
    chip('usage', c.usage),
    chip('live limits', c.liveRateLimits),
  ].join('');
  return `<section class="card" id="card-${esc(p.id)}">` +
    `<h2>${esc(p.name)}</h2>` +
    `<p class="tagline">${esc(p.tagline || '')}</p>` +
    `<p class="base"><code>${esc(p.baseUrl || '')}</code></p>` +
    linksHtml(p) +
    `<div class="chips">${chips}</div>` +
    `<form class="fields" data-provider="${esc(p.id)}">${fieldsHtml(p)}` +
    `<div class="row">` +
    `<button type="submit">Save keys</button>` +
    `<button type="button" class="secondary" data-check="${esc(p.id)}">Check</button>` +
    `<button type="button" class="secondary" data-forget="${esc(p.id)}">Forget</button>` +
    `</div></form>` +
    notesHtml(p) +
    limitsHtml(p) +
    `<div class="result" id="result-${esc(p.id)}"></div>` +
    `</section>`;
}

async function refreshKeys() {
  const res = await fetch('/api/keys');
  const data = await res.json();
  state.keys = data.keys || {};
}

async function boot() {
  const res = await fetch('/api/providers');
  const data = await res.json();
  state.providers = data.providers || [];
  await refreshKeys();
  document.getElementById('cards').innerHTML = state.providers.map(cardHtml).join('');
}

function kvHtml(obj) {
  return `<ul>${Object.entries(obj).map(([k, v]) => {
    if (v == null || v === '') return '';
    if (typeof v === 'object') return `<li>${esc(k)}: <code>${esc(JSON.stringify(v))}</code></li>`;
    return `<li>${esc(k)}: <strong>${esc(v)}</strong></li>`;
  }).join('')}</ul>}`;
}

function usageHtml(u) {
  if (!u) return '';
  let html = `<h3>Usage (${esc(u.window || '')})</h3>`;
  if (u.tokensError) html += `<p class="error">${esc(u.tokensError)}</p>`;
  if (u.costsError) html += `<p class="error">${esc(u.costsError)}</p>`;
  if (u.tokens) {
    if (u.tokens.raw) {
      html += `<p>${esc(u.tokens.buckets)} daily buckets.</p>` +
        `<details><summary>Raw usage JSON</summary><pre>${esc(u.tokens.raw)}</pre></details>`;
    } else {
      html += kvHtml(u.tokens);
    }
  }
  if (u.costs) {
    if (u.costs.raw) {
      html += `<p>${esc(u.costs.buckets)} daily buckets.</p>` +
        `<details><summary>Raw costs JSON</summary><pre>${esc(u.costs.raw)}</pre></details>`;
    } else {
      html += kvHtml(u.costs);
    }
  }
  if (u.rows && u.rows.length) {
    const rows = u.rows.map((row) => (
      `<tr><td>${esc(row.date || '')}</td><td>${esc(row.name || '')}</td>` +
      `<td>${esc(row.requests == null ? '' : row.requests)}</td>` +
      `<td>${esc(row.tokens == null ? '' : row.tokens)}</td>` +
      `<td>${esc(row.amount == null ? '' : row.amount)} ${esc(row.currency || '')}</td></tr>`
    )).join('');
    html += `<details open><summary>Daily rows (${u.rows.length})</summary>` +
      `<table><tr><th>Date</th><th>Model</th><th>Requests</th><th>Tokens</th><th>Spent</th></tr>${rows}</table></details>`;
  } else if (u.records != null) {
    html += kvHtml({ records: u.records, requests: u.requests, tokens: u.tokens, totals: u.totals });
  }
  return html;
}

function resultHtml(r) {
  if (!r || r.skipped) return '<p class="saved">No key saved, skipped.</p>';
  let html = '';
  if (r.valid === true) html += '<p class="status good">Key works.</p>';
  else if (r.valid === false) html += '<p class="status bad">Key does not work.</p>';
  else html += '<p class="status">Checked.</p>';
  if (r.checkedAt) html += `<p class="saved">Checked at ${esc(r.checkedAt)}</p>`;
  for (const e of r.errors || []) html += `<p class="error">${esc(e)}</p>`;
  if (r.models) {
    html += `<h3>Models (${esc(r.models.count)})</h3>`;
    if (r.models.tokenLimits) {
      const rows = r.models.tokenLimits.map((m) => (
        `<tr><td><code>${esc(m.id)}</code></td><td>${esc(m.in == null ? '' : m.in)}</td>` +
        `<td>${esc(m.out == null ? '' : m.out)}</td></tr>`
      )).join('');
      html += `<details open><summary>Model token limits</summary>` +
        `<table><tr><th>Model</th><th>Input tokens</th><th>Output tokens</th></tr>${rows}</table></details>`;
    } else {
      const ids = (r.models.ids || []).slice(0, 60).map((id) => `<li><code>${esc(id)}</code></li>`).join('');
      const more = (r.models.ids || []).length > 60 ? '<li>…</li>' : '';
      html += `<details><summary>Model list</summary><ul>${ids}${more}</ul></details>`;
    }
  }
  if (r.balance) {
    html += '<h3>Balance</h3>';
    if (r.balance.raw) {
      html += `<details open><summary>Raw balance JSON</summary><pre>${esc(r.balance.raw)}</pre></details>`;
    } else {
      html += kvHtml(r.balance);
    }
  }
  html += usageHtml(r.usage);
  if (r.rateLimits && Object.keys(r.rateLimits).length) {
    html += '<h3>Live rate-limit headers</h3>' + kvHtml(r.rateLimits);
  }
  for (const n of r.notes || []) html += `<p class="note">${esc(n)}</p>`;
  return html;
}

async function checkOne(id, button) {
  const box = document.getElementById(`result-${id}`);
  box.innerHTML = '<p class="saved">Checking…</p>';
  if (button) button.disabled = true;
  try {
    const res = await fetch(`/api/check/${encodeURIComponent(id)}`);
    const data = await res.json();
    box.innerHTML = res.ok ? resultHtml(data) : `<p class="error">${esc(data.error || 'Check failed')}</p>`;
  } catch (e) {
    box.innerHTML = `<p class="error">${esc(String((e && e.message) || e))}</p>`;
  } finally {
    if (button) button.disabled = false;
  }
}

async function checkAll(button) {
  button.disabled = true;
  button.textContent = 'Checking…';
  try {
    const res = await fetch('/api/check-all');
    const data = await res.json();
    for (const p of state.providers) {
      const box = document.getElementById(`result-${p.id}`);
      if (box) box.innerHTML = resultHtml(data.results && data.results[p.id]);
    }
  } catch (e) {
    alert(`Check all failed: ${String((e && e.message) || e)}`);
  } finally {
    button.disabled = false;
    button.textContent = 'Check all';
  }
}

document.addEventListener('submit', async (ev) => {
  const form = ev.target.closest('form.fields');
  if (!form) return;
  ev.preventDefault();
  const id = form.getAttribute('data-provider');
  const values = {};
  for (const input of form.querySelectorAll('input[name]')) {
    if (input.value.trim()) values[input.name] = input.value.trim();
  }
  const btn = form.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const res = await fetch('/api/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: id, values }),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Save failed');
      return;
    }
    state.keys = data.keys || {};
    for (const input of form.querySelectorAll('input[name]')) input.value = '';
    const p = state.providers.find((x) => x.id === id);
    if (p) {
      const fresh = document.createElement('div');
      fresh.innerHTML = cardHtml(p);
      document.getElementById(`card-${id}`).replaceWith(fresh.firstChild);
    }
  } catch (e) {
    alert(`Save failed: ${String((e && e.message) || e)}`);
  } finally {
    btn.disabled = false;
  }
});

document.addEventListener('click', async (ev) => {
  const check = ev.target.closest('[data-check]');
  if (check) {
    await checkOne(check.getAttribute('data-check'), check);
    return;
  }
  const forget = ev.target.closest('[data-forget]');
  if (forget) {
    const id = forget.getAttribute('data-forget');
    if (!confirm(`Forget saved keys for ${id}?`)) return;
    await fetch(`/api/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await boot();
    return;
  }
  if (ev.target.closest('#check-all')) {
    await checkAll(ev.target.closest('#check-all'));
  }
});

boot().catch((e) => {
  document.getElementById('cards').innerHTML = `<p class="error">Failed to load: ${esc(String((e && e.message) || e))}</p>`;
});

const THEMES = ['cream', 'dark', 'aura'];

function applyTheme(theme) {
  if (!THEMES.includes(theme)) theme = 'cream';
  if (theme === 'cream') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
  const sel = document.getElementById('theme-select');
  if (sel) sel.value = theme;
  try {
    localStorage.setItem('theme', theme);
  } catch {
    /* private mode: theme just won't persist */
  }
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem('theme');
  } catch {
    saved = null;
  }
  if (saved === 'light') saved = 'cream';
  if (!THEMES.includes(saved)) {
    saved = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'cream';
  }
  applyTheme(saved);
  document.getElementById('theme-select').addEventListener('change', (ev) => {
    applyTheme(ev.target.value);
  });
}

initTheme();
