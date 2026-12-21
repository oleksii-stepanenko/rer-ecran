// RER platform screen: local server. Serves public/ and runs the board engine with the key from .env,
// so the key never reaches the browser. No dependencies, Node 18+.  Run: node server.js
// (The same page also works without this server, e.g. on GitHub Pages: there each visitor enters a key.)
import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine, PRIM_BASE } from './public/engine.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');

// ---- .env -----------------------------------------------------------------
const envFile = path.join(ROOT, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const env = process.env;
const num = (k, d) => (env[k] != null && env[k].trim() !== '' && Number.isFinite(+env[k]) ? +env[k] : d); // keeps 0
const API_KEY = env.PRIM_API_KEY || '';
const PORT = +env.PORT || 3000;
const HOST = env.HOST || '0.0.0.0'; // 127.0.0.1 to keep it on this computer only

const STATIONS = JSON.parse(readFileSync(path.join(PUBLIC, 'data/stations.json'), 'utf8'));
const MISSIONS_FILE = path.join(PUBLIC, 'data/missions.json');
const missions = new Map(existsSync(MISSIONS_FILE) ? Object.entries(JSON.parse(readFileSync(MISSIONS_FILE, 'utf8'))) : []);
let saveTimer = null;

const engine = createEngine({
  stations: STATIONS,
  missions,
  apiKey: API_KEY,
  primBase: env.PRIM_BASE_URL || PRIM_BASE,
  dailyQuota: +env.PRIM_DAILY_QUOTA || 1000, // fallback only: the real quota is read from PRIM's response headers
  refreshS: num('REFRESH_SECONDS', 30),
  activeRefreshS: num('ACTIVE_REFRESH_SECONDS', 0),     // 0 = auto
  idleRefreshS: num('IDLE_REFRESH_SECONDS', 600),      // 0 = no refresh outside active hours
  activeHours: env.ACTIVE_HOURS || '',
  etMinS: num('DESSERTE_MIN_SECONDS', 1800),
  desserte: (env.DESSERTE || 'on') !== 'off',
  alerts: (env.ALERTS || 'on') !== 'off',          // traffic messages ticker
  alertsMinS: num('ALERTS_MIN_SECONDS', 600),         // one network-wide call every 10 min = 144/day; 0 = off
  // learned patterns are saved next to stations.json, so publishing public/ ships them too
  onMissionsLearned() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => writeFile(MISSIONS_FILE, JSON.stringify(Object.fromEntries(missions))).catch(() => {}), 2000);
  },
});

// ---- http -------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

let lastRaw = 0;
http.createServer(async (req, res) => {
  try {
    let url;
    try { url = new URL(req.url, 'http://x'); decodeURIComponent(url.pathname); } catch { return send(res, 400, 'bad request', 'text/plain'); }
    // tells the page that this server holds the key (otherwise the page asks for one, as on GitHub Pages)
    if (url.pathname === '/api/info') return send(res, 200, { server: true, hasKey: !!API_KEY });
    if (url.pathname === '/api/board') {
      const line = url.searchParams.get('line');
      const stop = url.searchParams.get('stop');
      return send(res, 200, API_KEY ? await engine.board(line, stop) : engine.demoBoard(line, stop));
    }
    if (url.pathname === '/api/status') return send(res, 200, engine.status());
    if (url.pathname === '/api/raw' && API_KEY) {
      if (Date.now() - lastRaw < 10_000) return send(res, 429, { error: 'wait 10 s between raw calls' });
      if (!/^\d+$/.test(url.searchParams.get('stop') || '')) return send(res, 400, { error: 'stop=<numeric id>' });
      lastRaw = Date.now();
      // debugging helper: raw PRIM response for a station
      return send(res, 200, await engine.prim(`stop-monitoring?MonitoringRef=${encodeURIComponent(`STIF:StopArea:SP:${url.searchParams.get('stop')}:`)}`));
    }
    // static
    let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
    if (p === '/' || p === '\\') p = '/index.html';
    const file = path.join(PUBLIC, p);
    if (!file.startsWith(PUBLIC)) return send(res, 403, 'forbidden', 'text/plain');
    const data = await readFile(file).catch(() => null);
    if (!data) return send(res, 404, 'not found', 'text/plain');
    send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream');
  } catch (e) {
    send(res, e.status && e.status < 500 ? e.status : 502, { error: e.message });
  }
}).listen(PORT, HOST, () => {
  console.log(`RER écran → http://localhost:${PORT}  ${API_KEY ? '(PRIM live)' : '(no key in .env: the page will ask for one)'}`);
});
process.on('unhandledRejection', (e) => console.error('unhandled:', e));
