'use strict';
// LLM callers. Every caller has the signature (system, user, { timeoutMs }) -> Promise<string>.
//
// `defaultLLM` rotates over "slots" (provider + model) built from whichever keys are set. Free tiers limit
// requests PER MODEL PER MINUTE (Gemini free: 5/min/model), so every model is its own slot with its own quota:
// a slot that answers 429 rests for a minute and the call moves straight on to the next slot.
//   ANTHROPIC_API_KEY   (paid)                     models: NW_ANTHROPIC_MODELS  default claude-haiku-5-5
//   GEMINI_API_KEY      (free tier, no card)       models: NW_GEMINI_MODELS     default see below
//   GROQ_API_KEY        (free tier, no card)       models: NW_GROQ_MODELS       default llama-3.3-70b-versatile
//   OPENROUTER_API_KEY  (free ":free" models)      models: NW_OPENROUTER_MODELS (required)
// NW_PROVIDERS=gemini,groq overrides the provider order / restricts the list. Model lists are comma-separated.

const DEFAULT_MODELS = {
  anthropic: 'claude-haiku-5-5',
  // measured on a free key, 10 Dec 2026: 3.5-flash ~2 s; 3.5-flash-lite 2-6 s; flash-latest often 503. gemini-2.5-* closed to new users
  gemini: 'gemini-3.5-flash,gemini-3.5-flash-lite,gemini-flash-latest',   // fastest first; flash-lite-latest ~7 s: too slow
  groq: 'llama-3.3-70b-versatile',
  openrouter: '',
};

// A key pasted with its name ("GEMINI_API_KEY=...") or with other lines around it still works.
function keyOf(name) {
  const raw = process.env[name];
  if (!raw) return '';
  const lines = String(raw).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const named = lines.find(l => l.startsWith(name + '='));
  const v = named ? named.slice(name.length + 1) : lines[lines.length - 1];
  return v.replace(/^["']|["']$/g, '').trim();
}
// Never let a secret reach a log, an error message or /status.
const SECRET = /(sk-ant-[\w-]+|AIza[\w-]{20,}|AQ\.[\w.-]{20,}|gsk_[\w]{20,}|sk-or-[\w-]+|Bearer\s+\S+|[A-Za-z0-9_\-]{32,})/g;
const redact = s => String(s).replace(SECRET, '[redacted]');

function httpError(status, body) {
  const e = new Error('LLM HTTP ' + status + ' ' + redact(String(body).replace(/\s+/g, ' ').slice(0, 200)));
  // 400/401/403/404 (bad request, bad key, no credit, retired model) never succeed on retry; 408 / 429 / 5xx may.
  e.permanent = status < 500 && status !== 429 && status !== 408;
  e.status = status;
  return e;
}

async function anthropicCall(model, system, user, signal) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal,
    headers: { 'x-api-key': keyOf('ANTHROPIC_API_KEY'), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model, max_tokens: 4000, temperature: 0,
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],   // identical every call
      messages: [{ role: 'user', content: user }],
    }),
  });
  if (!res.ok) throw httpError(res.status, await res.text());
  const j = await res.json();
  return j.content.map(b => b.text || '').join('');
}

// OpenAI-compatible chat completions (Gemini's compatibility endpoint, Groq, OpenRouter).
const COMPAT = {
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', key: 'GEMINI_API_KEY', json: true, extra: { reasoning_effort: 'low' } },
  groq: { url: 'https://api.groq.com/openai/v1/chat/completions', key: 'GROQ_API_KEY', json: true, extra: {} },
  openrouter: { url: 'https://openrouter.ai/api/v1/chat/completions', key: 'OPENROUTER_API_KEY', json: false, extra: {} },
};
async function compatCall(provider, model, system, user, signal) {
  const p = COMPAT[provider];
  const body = { model, temperature: 0, max_tokens: 8000, ...p.extra,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
  if (p.json) body.response_format = { type: 'json_object' };
  const res = await fetch(p.url, {
    method: 'POST', signal,
    headers: { authorization: 'Bearer ' + keyOf(p.key), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw httpError(res.status, await res.text());
  const j = await res.json();
  const c = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (typeof c !== 'string' || !c.trim()) throw new Error(`${provider}/${model}: empty reply (finish_reason ${j.choices && j.choices[0] && j.choices[0].finish_reason})`);
  return c;
}

const KEYS = { anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', groq: 'GROQ_API_KEY', openrouter: 'OPENROUTER_API_KEY' };
function slots() {
  const order = (process.env.NW_PROVIDERS || 'anthropic,gemini,groq,openrouter').split(',').map(s => s.trim()).filter(Boolean);
  const out = [];
  for (const prov of order) {
    if (!KEYS[prov] || !keyOf(KEYS[prov])) continue;
    const models = (process.env[`NW_${prov.toUpperCase()}_MODELS`] || DEFAULT_MODELS[prov]).split(',').map(s => s.trim()).filter(Boolean);
    for (const model of models) out.push({ name: `${prov}/${model}`, prov, model });
  }
  return out;
}
const activeProviders = () => slots().map(s => ({ providerName: s.name }));   // for logs / tests

const restUntil = new Map();   // slot name -> time it may be used again (rate limited / overloaded)
const dead = new Set();        // slot names that failed permanently (no credit, bad key, retired model)
const HEDGE_MS = Number(process.env.NW_HEDGE_MS) || 2500;
const lastError = { at: null, message: null };
// for /status: slot names and health only, never keys
function llmStatus() {
  const now = Date.now();
  return { slots: slots().map(s => ({ name: s.name, dead: dead.has(s.name), resting_s: Math.max(0, Math.round(((restUntil.get(s.name) || 0) - now) / 1000)) })), last_error: lastError };
}

function callSlot(s, system, user, timeoutMs, signal) {
  const sig = AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]);
  return s.prov === 'anthropic' ? anthropicCall(s.model, system, user, sig) : compatCall(s.prov, s.model, system, user, sig);
}

// Hedged call: start the preferred ready slot; if it has not answered within HEDGE_MS (or fails), start the next
// slot as well. The first good answer wins and the others are cancelled. Slots are tried in preference order
// (fastest first); rate-limited / overloaded slots rest and are only used as a last resort.
function defaultLLM(system, user, opts = {}) {
  const all = slots().filter(s => !dead.has(s.name));
  if (!all.length) return Promise.reject(Object.assign(new Error('no usable LLM (set GEMINI_API_KEY, GROQ_API_KEY or ANTHROPIC_API_KEY)'), { permanent: true }));
  const deadline = Date.now() + (opts.timeoutMs || 6000);
  const now = Date.now();
  const queue = all.filter(s => (restUntil.get(s.name) || 0) <= now).concat(all.filter(s => (restUntil.get(s.name) || 0) > now));
  const ctrl = new AbortController();
  return new Promise((resolve, reject) => {
    let running = 0, settled = false, last = null, timer = null;
    const finish = (ok, v) => {
      if (settled) return; settled = true; clearTimeout(timer); ctrl.abort();
      if (ok) resolve(v);
      else {
        const e = last || new Error('LLM: out of time');
        e.permanent = slots().every(s => dead.has(s.name));   // retryable unless every slot is gone
        reject(e);
      }
    };
    const launch = () => {
      clearTimeout(timer);
      const left = deadline - Date.now();
      if (settled) return;
      if (!queue.length || left < 500) { if (!running) finish(false); return; }
      const s = queue.shift(), t0 = Date.now();
      running++;
      callSlot(s, system, user, left, ctrl.signal).then(out => {
        running--;
        restUntil.delete(s.name);
        if (process.env.NW_LLM_DEBUG) console.error(`[llm] ${s.name} ok ${Date.now() - t0} ms`);
        finish(true, out);
      }, err => {
        running--;
        if (settled) return;                                     // a loser cancelled after the winner answered
        // fetch timeouts are DOMExceptions with a read-only message: always wrap.
        // Only HTTP responses with permanent=true (e.g. 401/403/404) are permanent; timeouts/network errors are transient.
        const e = Object.assign(new Error(`${s.name}: ${err.name === 'TimeoutError' || err.name === 'AbortError' ? 'timed out' : redact(err.message)}`), { status: err.status, permanent: err.permanent ?? false });
        if (process.env.NW_LLM_DEBUG) console.error(`[llm] ${s.name} FAIL ${Date.now() - t0} ms ${e.message.slice(0, 120)}`);
        last = e; lastError.at = new Date().toISOString(); lastError.message = e.message.slice(0, 300);
        if (e.status === 429) restUntil.set(s.name, Date.now() + 60000);
        else if (e.status === 503 || e.status === 529) restUntil.set(s.name, Date.now() + 15000);
        else if (e.permanent && (e.status !== 400 || /credit balance/i.test(e.message))) dead.add(s.name);
        launch();                                                // failed: try the next slot now
      });
      if (queue.length) timer = setTimeout(launch, HEDGE_MS);   // slow: hedge with the next slot too
    };
    launch();
  });
}

module.exports = { defaultLLM, activeProviders, slots, llmStatus, redact, keyOf };
