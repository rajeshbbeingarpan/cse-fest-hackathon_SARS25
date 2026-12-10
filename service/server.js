'use strict';
// Night Watch HTTP service: GET /health, POST /decide. No dependencies (Node 22+).
//   PORT (default 8080), GEMINI_API_KEY / GROQ_API_KEY / ANTHROPIC_API_KEY, NW_* (see rule-engine/DESIGN.md)
const http = require('http');
const { validate, VError } = require('./validate');
const { Night } = require('./night');
const { defaultLLM, llmStatus } = require('../rule-engine/src/llm');
const { stats } = require('../rule-engine/src/compiler');
const STARTED = new Date().toISOString();

const nights = new Map();                         // session_id -> Night
const log = (...a) => { if (process.env.NW_QUIET !== '1') console.log(new Date().toISOString(), ...a); };
const KEEP_ENDED_MS = 30 * 60 * 1000;             // keep a finished night for late duplicates, then free it

function send(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}

async function decide(raw, arrived) {
  let body;
  try { body = JSON.parse(raw); } catch { return { status: 400, body: { error: 'MALFORMED_JSON' } }; }
  let ev;
  try { ev = validate(body); } catch (e) { if (e instanceof VError) return { status: 400, body: { error: e.code } }; throw e; }
  let night = nights.get(ev.session_id);
  if (!night) {
    if (ev.type !== 'SESSION_START') return { status: 400, body: { error: 'UNKNOWN_SESSION' } };
    night = new Night(ev.session_id, defaultLLM, log);
    nights.set(ev.session_id, night);
  }
  const out = await night.submit(ev, arrived);
  if (ev.type === 'SESSION_END' && out.status === 200 && !night.cleanup) {
    night.cleanup = setTimeout(() => nights.delete(ev.session_id), KEEP_ENDED_MS);
    night.cleanup.unref();
  }
  return out;
}

const server = http.createServer((req, res) => {
  const arrived = Date.now();
  const path = req.url.split('?')[0];
  if (req.method === 'GET' && (path === '/health' || path === '/')) return send(res, 200, { status: 'ok' });
  if (req.method === 'GET' && path === '/status') return send(res, 200, { started: STARTED, nights_in_memory: nights.size, compiled_rules: { fast_path: stats.fast, llm: stats.llm, last_compile_error: stats.lastError || null }, llm: llmStatus() });
  if (req.method !== 'POST' || path !== '/decide') return send(res, 404, { error: 'NOT_FOUND' });
  const chunks = []; let size = 0;
  req.on('data', c => { size += c.length; if (size > 5e6) req.destroy(); else chunks.push(c); });
  req.on('end', async () => {
    try {
      const out = await decide(Buffer.concat(chunks).toString('utf8'), arrived);
      send(res, out.status, out.body);
    } catch (e) {
      log('unexpected error', e);
      send(res, 500, { error: 'INTERNAL' });
    }
  });
});
server.keepAliveTimeout = 65000;                  // behind hosting proxies
server.headersTimeout = 66000;

if (require.main === module) {
  const port = Number(process.env.PORT) || 8080;
  server.listen(port, () => log(`Night Watch listening on :${port}`));
  // Free hosting (Render) sleeps after 15 idle minutes and a cold start takes ~1 min, longer than the 8 s request
  // limit. Ping our own public URL every 10 minutes so the service stays awake for the whole evaluation window.
  const self = process.env.NW_KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (self) setInterval(() => fetch(self.replace(/\/$/, '') + '/health').catch(() => {}), 10 * 60 * 1000).unref();
}
module.exports = { server, nights, decide };
