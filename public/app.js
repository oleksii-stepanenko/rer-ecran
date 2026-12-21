// RER platform screen — client
import { createEngine, estimateUsage } from './engine.js';

const $ = (id) => document.getElementById(id);
const TZ = 'Europe/Paris';
const POLL_MS = 15000; // asks the engine; the engine decides when to really call PRIM (quota)

const fmtClock = (d, secs) => new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', ...(secs ? { second: '2-digit' } : {}) }).format(d);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------------- state ----------------
const DEFAULT = {
  dwell: 15,
  perPage: 1,
  secondsClock: true,
  screens: [
    // one physical platform screen = one station + one direction (all three share a single API call)
    { line: 'A', stop: '45102', name: 'Châtelet - Les Halles', direction: 'Paris Gare de Lyon', platform: '', destinations: [], platforms: [], timeStyle: 'min', rows: 6, theme: 'ratp', stops: 'auto', alerts: 'on', title: '' },
    { line: 'A', stop: '45102', name: 'Châtelet - Les Halles', direction: 'Auber', platform: '', destinations: [], platforms: [], timeStyle: 'min', rows: 6, theme: 'ratp', stops: 'auto', alerts: 'on', title: '' },
    { line: 'B', stop: '45102', name: 'Châtelet - Les Halles', direction: '', platform: '', destinations: [], platforms: [], timeStyle: 'min', rows: 6, theme: 'ratp', stops: 'auto', alerts: 'on', title: '' },
  ],
};

const b64urlEncode = (str) => btoa(String.fromCharCode(...new TextEncoder().encode(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDecode = (b) => new TextDecoder().decode(Uint8Array.from(atob(b.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));

// Accept only well-formed state (it can come from a shared link)
function sanitize(x) {
  if (!x || typeof x !== 'object' || !Array.isArray(x.screens)) return null;
  const str = (v, max = 80) => (typeof v === 'string' ? v.slice(0, max) : '');
  const strList = (a) => (Array.isArray(a) ? [...new Set(a.map((x) => str(x)).filter(Boolean))].slice(0, 40) : []);
  return {
    dwell: Math.min(600, Math.max(3, +x.dwell || 15)),
    perPage: Math.min(6, Math.max(1, Math.round(+x.perPage) || 1)),
    secondsClock: x.secondsClock !== false,
    screens: x.screens
      .filter((sc) => sc && /^[A-Z]$/.test(sc.line) && /^\d+$/.test(String(sc.stop)))
      .slice(0, 50)
      .map((sc) => ({
        line: sc.line, stop: String(sc.stop), name: str(sc.name) || String(sc.stop),
        direction: str(sc.direction), platform: '',
        destinations: strList(sc.destinations),
        platforms: strList(sc.platforms ?? (sc.platform ? [sc.platform] : [])),
        timeStyle: sc.timeStyle === 'clock' ? 'clock' : 'min',
        rows: Math.min(12, Math.max(2, +sc.rows || 6)),
        theme: sc.theme === 'dark' ? 'dark' : 'ratp',
        stops: ['on', 'off'].includes(sc.stops) ? sc.stops : 'auto',
        alerts: sc.alerts === 'off' ? 'off' : 'on',
        title: str(sc.title, 120),
      })),
  };
}
function loadState() {
  const m = location.hash.match(/[#&]q=([A-Za-z0-9_\-]+)/);
  if (m) { try { const st = sanitize(JSON.parse(b64urlDecode(m[1]))); if (st) return st; } catch {} }
  try { const st = sanitize(JSON.parse(localStorage.getItem('rer-ecran'))); if (st) return st; } catch {}
  return structuredClone(DEFAULT);
}
let state = loadState();
const save = () => {
  localStorage.setItem('rer-ecran', JSON.stringify(state));
  history.replaceState(null, '', '#q=' + b64urlEncode(JSON.stringify(state)));
};

// line code -> { mode: 'RER' | 'Transilien', color, stations: [{id, name, town}] }
let lines = {};
const lineColor = (code) => lines[code]?.color || '#888';
// dark text on light line colours (RER C, Transilien J…), white otherwise
function inkFor(hex) {
  const n = parseInt(hex.slice(1), 16);
  const lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.62 ? '#1d1d3a' : '#ffffff';
}
const badgeStyle = (code) => `background:${lineColor(code)};color:${inkFor(lineColor(code))}`;
const boards = new Map(); // key -> {data, fetchedAt}
const keyOf = (s) => `${s.line}:${s.stop}`;
let idx = 0;
let paused = false;
let shownAt = Date.now();

// ---------------- data ----------------
const inflight = new Map();
function fetchBoard(s) {
  const k = keyOf(s);
  const prev = boards.get(k);
  if (prev && Date.now() - prev.fetchedAt < POLL_MS) return Promise.resolve(prev);
  if (!inflight.has(k)) inflight.set(k, doFetch(s, k, prev).finally(() => inflight.delete(k)));
  return inflight.get(k);
}
async function doFetch(s, k, prev) {
  try {
    const data = await source.board(s.line, s.stop);
    const b = { data, fetchedAt: Date.now() };
    boards.set(k, b);
    return b;
  } catch (e) {
    const b = { data: prev?.data || null, fetchedAt: Date.now(), error: String(e.message || e) };
    boards.set(k, b);
    return b;
  }
}

// ---------------- directions ----------------
// PRIM's DirectionRef is only "Aller"/"Retour" and doesn't tell which side of the platform a train leaves from.
// So a direction is defined by the trains themselves: trains that pass through a common station after this one
// go the same way. A direction is saved as that station ("via Paris Gare de Lyon"), which stays valid all day.
const prettyName = (n) => n.replace(/^Marne-la-Vallée Chessy$/, 'Marne-la-Vallée–Chessy').replace(/Charles de Gaulle/, 'CDG').replace(/\bSaint-/g, 'St-');

function directionGroups(deps) {
  const known = deps.filter((d) => d.stops?.length);
  const parent = known.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  // stops a train passes *through* (not where it ends): sharing one of those = same direction
  const through = known.map((d) => new Set(d.stops.slice(0, -1)));
  const all = known.map((d) => new Set(d.stops));
  for (let i = 0; i < known.length; i++) {
    for (let j = i + 1; j < known.length; j++) {
      if ([...through[i]].some((x) => all[j].has(x)) || [...through[j]].some((x) => all[i].has(x))) parent[find(i)] = find(j);
    }
  }
  const groups = new Map();
  known.forEach((d, i) => {
    const g = groups.get(find(i)) || groups.set(find(i), []).get(find(i));
    g.push(d);
  });
  return [...groups.values()].map((trains) => {
    // key = the stop most trains pass, earliest along the way (e.g. "Paris Gare de Lyon" eastbound from Châtelet)
    const score = new Map();
    for (const d of trains) d.stops.forEach((x, k) => { const v = score.get(x) || { n: 0, pos: 0 }; v.n++; v.pos += k; score.set(x, v); });
    const key = [...score.entries()].sort((a, b) => b[1].n - a[1].n || a[1].pos / a[1].n - b[1].pos / b[1].n)[0][0];
    const count = new Map();
    for (const d of trains) count.set(d.destination, (count.get(d.destination) || 0) + 1);
    const dests = [...count.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
    return { key, dests: new Set(dests), members: new Set(trains), label: dests.slice(0, 4).map(prettyName).join(' • ') };
  });
}

function inDirection(d, key, groups) {
  if (!key) return true;
  if (d.destination === key) return true;
  const own = groups.find((x) => x.members.has(d));
  if (own) return own.key === key || d.stops.includes(key);
  if (d.stops?.length) return d.stops.includes(key);
  // stopping pattern unknown: same destination as a known train of that direction,
  // or the only direction there is (terminus such as Saint-Lazare)
  const g = groups.find((x) => x.key === key) || groups.find((x) => [...x.dests].some((n) => n === key));
  return !!g && (g.dests.has(d.destination) || groups.length === 1);
}

function applyFilters(s, deps) {
  // demo trains are random: a direction or destination filter would leave the screen empty
  if (deps[0]?.ref?.startsWith('demo-')) return deps;
  return filterBy(s, deps, true);
}
// direction, then the multi-selections (empty list = all). Trains whose voie isn't announced yet (SNCF stations,
// ~20 min before departure) stay visible on a platform screen, without a voie, as on the real screens.
function filterBy(s, deps, usePicks) {
  const groups = s.direction ? directionGroups(deps) : [];
  const dests = usePicks ? s.destinations || [] : [];
  const plats = usePicks ? s.platforms || [] : [];
  return deps.filter((d) =>
    (!s.direction || inDirection(d, s.direction, groups)) &&
    (!dests.length || dests.includes(d.destination)) &&
    (!plats.length || !d.platform || plats.includes(d.platform)));
}

// ---------------- rendering ----------------
function timeLabel(d, style, now) {
  if (d.status === 'cancelled') return { main: 'Supprimé', cls: 'cancelled' };
  const t = Date.parse(d.expected || d.aimed);
  const mins = Math.floor((t - now) / 60000);
  const delayMin = d.aimed && d.expected ? Math.round((Date.parse(d.expected) - Date.parse(d.aimed)) / 60000) : 0;
  let sub = '';
  if (d.status === 'delayed' || delayMin >= 2) sub = delayMin > 0 ? `Retard ${delayMin} min` : 'Retardé';
  if (d.atStop) return { main: 'À quai', cls: 'atstop', sub };
  if (t - now < 60000) return { main: "À l'approche", cls: 'approach', sub };
  if (style === 'clock' || mins >= 60) return { main: fmtClock(new Date(t)), cls: delayMin >= 2 ? 'delayed' : '', sub, aimed: delayMin >= 2 ? fmtClock(new Date(Date.parse(d.aimed))) : '' };
  return { main: `${mins}<small> min</small>`, cls: delayMin >= 2 ? 'delayed' : '', sub };
}

function missionBox(d) {
  return `<span class="mission">${esc(d.mission || '····')}</span>`;
}

const setHTML = (el, html) => { if (el._html === html) return false; el._html = html; el.innerHTML = html; return true; };

// ---------------- tiles: 1 to 6 screens at once ----------------
// The queue is shown page by page: page = state.perPage consecutive screens, idx = first screen of the page.
const perPage = () => Math.max(1, Math.min(state.perPage || 1, state.screens.length || 1));
const pageCount = () => Math.max(1, Math.ceil(state.screens.length / perPage()));
// columns x rows for n tiles: wide window -> side by side first; tall window (portrait tablet) -> stacked first
function gridShape(n) {
  const wide = innerWidth >= innerHeight;
  const [c, r] = { 1: [1, 1], 2: [2, 1], 3: [3, 1], 4: [2, 2], 5: [3, 2], 6: [3, 2] }[n] || [1, 1];
  return wide ? [c, r] : [r, c];
}
const tiles = []; // { cell, tile, P: { rTitle, rList, ... } }
function ensureTiles(n) {
  const grid = $('grid');
  while (tiles.length < n) {
    const cell = $('tileTpl').content.firstElementChild.cloneNode(true);
    const P = {};
    cell.querySelectorAll('[data-r]').forEach((el) => { P[el.dataset.r] = el; });
    grid.appendChild(cell);
    tiles.push({ cell, tile: cell.querySelector('.tile'), P });
  }
  while (tiles.length > n) tiles.pop().cell.remove();
  const [cols, rows] = gridShape(n);
  grid.dataset.n = n;
  grid.style.setProperty('--cols', cols);
  grid.style.setProperty('--rows', rows);
}

function render() {
  const now = Date.now();
  const n = perPage();
  ensureTiles(n);
  if (!state.screens.length) {
    const { tile, P } = tiles[0];
    tile.dataset.theme = 'dark';
    P.station.textContent = 'No screens — press S to add one';
    P.clock.textContent = fmtClock(new Date(now), state.secondsClock);
    setHTML(P.fLeft, ''); setHTML(P.fRight, ''); setHTML(P.rows, ''); setHTML($('queue'), ''); setHTML($('meta'), '');
    P.alerts.hidden = true;
    return;
  }
  const shown = [];
  tiles.forEach((t, i) => {
    const s = state.screens[idx + i];
    t.cell.hidden = !s; // last page may not be full
    if (s) shown.push({ s, b: renderTile(t, s, now) });
  });

  // the page chrome (footer, progress bar) takes the first screen's line and look
  const s0 = shown[0].s;
  document.body.dataset.theme = s0.theme || 'ratp';
  document.body.style.setProperty('--line', lineColor(s0.line));
  document.body.style.setProperty('--line-ink', inkFor(lineColor(s0.line)));

  // queue dots: the screens on this page are highlighted
  setHTML($('queue'), state.screens.map((x, i) =>
    `<span class="dot ${i >= idx && i < idx + n ? 'on' : ''}" data-i="${i}"><b style="${badgeStyle(x.line)}">${esc(x.line)}</b>${esc(short(x.name))}${x.direction ? ' · via ' + esc(short(prettyName(x.direction))) : ''}${x.platforms?.length ? ' · v' + esc(x.platforms.join(',')) : ''}${x.destinations?.length ? ' · ' + x.destinations.length + ' dest.' : ''}</span>`).join(''));

  // meta: demo flag, first error on the page, oldest update time on the page
  const datas = shown.map((x) => x.b?.data);
  const errs = shown.map(({ s, b }) => {
    const e = b?.error || b?.data?.error || (s.alerts !== 'off' && b?.data?.alertsError ? `traffic info: ${b.data.alertsError}` : '');
    return e && (n > 1 ? `${s.line}: ${e}` : e);
  }).filter(Boolean);
  const times = datas.map((d) => (d?.updatedAt ? Date.parse(d.updatedAt) : null));
  const upd = times.every(Boolean) ? fmtClock(new Date(Math.min(...times)), true) : '—';
  const err = errs[0] || '';
  setHTML($('meta'), `${datas.some((d) => d?.demo) ? '<span class="demo">DÉMO · press S to enter a PRIM key</span> ' : ''}${err ? `<span class="err" title="${esc(errs.join('\n'))}">⚠ ${esc(err.slice(0, 60))}</span> ` : ''}MAJ ${upd}${n > 1 && pageCount() > 1 ? ` · page ${Math.floor(idx / n) + 1}/${pageCount()}` : ''}${paused ? ' · ⏸' : ''}`);
}

// one platform screen into one tile; returns its board
function renderTile({ tile, P }, s, now) {
  tile.dataset.theme = s.theme || 'ratp';
  tile.style.setProperty('--line', lineColor(s.line));
  tile.style.setProperty('--line-ink', inkFor(lineColor(s.line)));
  P.clock.textContent = fmtClock(new Date(now), state.secondsClock);
  P.rMode.textContent = lines[s.line]?.mode === 'Transilien' ? 'TRAIN' : 'RER';
  P.rMode.classList.toggle('train', lines[s.line]?.mode === 'Transilien');
  P.badge.textContent = s.line;
  P.rLine.textContent = s.line;
  P.rClock.textContent = fmtClock(new Date(now), false);
  const b = boards.get(keyOf(s));
  const data = b?.data;
  P.station.textContent = data?.station?.name || s.name;
  P.filter.textContent = filterText(s, data);

  // several screens at once: a tall tile shows as many trains as fit (at least "Trains shown")
  let rows = s.rows || 6;
  if (perPage() > 1) {
    if ((s.theme || 'ratp') === 'ratp' && P.rList.clientHeight) {
      const u = parseFloat(getComputedStyle(P.rList).fontSize) || 1;
      rows = Math.max(rows, Math.min(12, Math.floor(P.rList.clientHeight / (8 * u))));
    } else if (P.rows.clientHeight && P.rows.firstElementChild?.offsetHeight) {
      // dark look: big first train + list rows of fixed height
      rows = Math.max(rows, 1 + Math.min(24, Math.floor(P.rows.clientHeight / P.rows.firstElementChild.offsetHeight)));
    }
  }
  const deps = data ? applyFilters(s, data.departures)
    .filter((d) => Date.parse(d.expected || d.aimed) > now - 30000 || d.atStop)
    .slice(0, rows) : [];

  renderAlerts(s, data, P);
  if ((s.theme || 'ratp') === 'ratp') { renderRatp(s, data, deps, now, P); return b; }

  if (!data) {
    setHTML(P.fLeft, `<div class="empty">Chargement…</div>`); setHTML(P.fRight, ''); setHTML(P.rows, '');
    return b;
  }
  if (!deps.length) {
    setHTML(P.fLeft, `<div class="empty">Aucun train annoncé</div>`); setHTML(P.fRight, ''); setHTML(P.rows, '');
    return b;
  }
  const [d0, ...rest] = deps;
  const t0 = timeLabel(d0, s.timeStyle, now);
  const stops = d0.stops;
  const stopsHtml = stops && stops.length
    ? (() => {
        // long lists scroll continuously (list + blank line, repeated) like the real screens
        const li = (x) => `<li><span>${esc(x)}</span></li>`;
        const roll = stops.length > 8;
        const once = stops.map(li).join('') + (roll ? '<li class="gap"></li>' : '');
        return `<ol class="desserte ${roll ? 'scroll' : ''}" style="--n:${stops.length + 1}">${once}${roll ? once : ''}</ol>`;
      })()
    : stops && d0.status !== 'cancelled' ? `<div class="desserte-none">Desserte non communiquée</div>` : '';

  setHTML(P.fLeft, `
      <div class="f-head">
        ${missionBox(d0)}
        <span class="f-dest">${esc(d0.destination)}</span>
      </div>
      <div class="f-info">
        ${d0.platform ? `<span class="voie">Voie <b>${esc(d0.platform)}</b></span>` : ''}
        ${d0.length ? `<span class="len">Train ${d0.length}</span>` : ''}
        ${t0.sub ? `<span class="warn">${esc(t0.sub)}</span>` : ''}
      </div>
      <div class="f-time ${t0.cls}">${t0.aimed ? `<s>${t0.aimed}</s> ` : ''}${t0.main}</div>`);
  // keyed on the train too, so the list restarts from the top when the next train changes
  setHTML(P.fRight, s.stops === 'off' ? '' : `<div data-ref="${esc(d0.ref)}">${stopsHtml}</div>`);

  setHTML(P.rows, rest.map((d) => {
    const t = timeLabel(d, s.timeStyle, now);
    return `<div class="row ${t.cls}">
      ${missionBox(d)}
      <span class="r-dest">${esc(d.destination)}${t.sub ? ` <em>${esc(t.sub)}</em>` : ''}</span>
      <span class="r-voie">${d.platform ? `Voie ${esc(d.platform)}` : ''}</span>
      <span class="r-time">${t.aimed ? `<s>${t.aimed}</s> ` : ''}${t.main}</span>
    </div>`;
  }).join(''));
  return b;
}

// ---------- RATP platform look (light screen, list of trains, black/yellow minute boxes) ----------
// "Marne-la-Vallée Chessy" -> "Marne-la-Vallée–Chessy", "Saint-" -> "St-" for the header
const titleName = (n) => n.replace(/^Marne-la-Vallée Chessy$/, 'Marne-la-Vallée–Chessy').replace(/Charles de Gaulle/, 'CDG').replace(/\bSaint-/g, 'St-');

// rows use the short forms seen on RATP screens
const rowName = (n) => n.replace(/^Marne-la-Vallée Chessy$/, 'Marne-la-Vallée').replace(/Charles de Gaulle/, 'CDG');

function ratpTime(d, s, now) {
  if (d.status === 'cancelled') return '<span class="r-word">supprimé</span>';
  if (d.atStop) return '<span class="r-word">à quai</span>';
  const t = Date.parse(d.expected || d.aimed);
  const mins = Math.floor((t - now) / 60000);
  if (t - now < 60000) return '<span class="r-word">à l\'approche</span>';
  if (s.timeStyle === 'clock' || mins >= 60) return `<b class="r-hhmm">${fmtClock(new Date(t))}</b>`;
  return `<b>${mins}</b><i>min</i>`;
}

function renderRatp(s, data, deps, now, P) {
  // header: what this platform serves (custom text, or the destinations seen on it, most frequent first)
  let title = s.title;
  if (!title && data) {
    const count = new Map();
    for (const d of applyFilters(s, data.departures)) count.set(d.destination, (count.get(d.destination) || 0) + 1);
    title = [...count.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([n]) => titleName(n)).join(' • ');
  }
  setHTML(P.rTitle, `<span class="r-dir">${esc(title || s.name)}</span><span class="r-station">${esc(data?.station?.name || s.name)}${s.direction ? ` · via ${esc(s.direction)}` : ''}${s.platforms?.length ? ` · voie ${esc(s.platforms.join(', '))}` : ''}</span>`);

  if (!data || !deps.length) {
    setHTML(P.rList, `<div class="r-empty">${data ? 'Aucun train annoncé' : 'Chargement…'}</div>`);
    return;
  }
  const showStops = s.stops === 'on';
  setHTML(P.rList, deps.map((d, i) => {
    const stops = showStops && i === 0 && d.stops?.length
      ? `<div class="r-stops"><span>${d.stops.map(esc).join(' • ')}</span></div>` : '';
    return `<div class="r-row ${d.status === 'cancelled' ? 'cancelled' : ''}">
      <span class="r-mis">${esc(/^[A-Z]{3,}\d*$/.test(d.code || '') ? d.code : d.mission || d.code)}</span>
      <span class="r-dest">${esc(rowName(d.destination))}</span>
      <span class="r-time">${ratpTime(d, s, now)}</span>
      ${stops}
    </div>`;
  }).join(''));
}

// "Boissy-St-Léger • Marne-la-Vallée–Chessy" for the chosen direction (falls back to "via X")
function directionLabel(s, data) {
  const g = data && directionGroups(data.departures).find((x) => x.key === s.direction);
  return g ? g.label : `via ${s.direction}`;
}

function filterText(s, data) {
  return [
    s.direction && `Direction ${directionLabel(s, data)}`,
    s.destinations?.length && `Vers ${s.destinations.map(prettyName).join(', ')}`,
    s.platforms?.length && `Voie ${s.platforms.join(', ')}`,
  ].filter(Boolean).join(' · ');
}

const short = (n = '') => n.length > 22 ? n.slice(0, 20) + '…' : n;

// ---------------- rotation (page by page) ----------------
// go(i): show the page holding screen i
function go(i) {
  const n = state.screens.length;
  if (!n) { render(); return; }
  const per = perPage();
  i = ((i % n) + n) % n;
  idx = Math.floor(i / per) * per;
  shownAt = Date.now();
  state.screens.slice(idx, idx + per).forEach((s) => fetchBoard(s).then(render));
  render();
}
// step pages forward/back, wrapping around
function goPage(delta) {
  const per = perPage();
  const pages = pageCount();
  go((((Math.floor(idx / per) + delta) % pages) + pages) % pages * per);
}

function tick() {
  const dwell = (state.dwell || 15) * 1000;
  const el = Date.now() - shownAt;
  const rotating = pageCount() > 1 && !paused;
  $('progress').style.width = rotating ? `${Math.min(100, (el / dwell) * 100)}%` : '0';
  if (rotating && el >= dwell) goPage(1);
  render();
}

async function poll() {
  const n = state.screens.length;
  // hidden tab = nobody looking: stop asking, the server then stops calling PRIM for these stations
  if (!n || document.hidden) return;
  // this page + the next one, so rotation is instant
  const per = perPage();
  const next = (Math.floor(idx / per) + 1) % pageCount() * per;
  const want = new Set([...state.screens.slice(idx, idx + per), ...state.screens.slice(next, next + per)]);
  await Promise.all([...want].map(fetchBoard));
  updateFilterOptions();
  render();
}

// ---------------- settings ----------------
function fillLineList() {
  const groups = {};
  for (const [code, l] of Object.entries(lines)) (groups[l.mode] ||= []).push(code);
  $('addLine').innerHTML = Object.entries(groups).map(([mode, codes]) =>
    `<optgroup label="${esc(mode)}">${codes.map((c) => `<option value="${esc(c)}">${esc(mode === 'RER' ? 'RER' : 'Ligne')} ${esc(c)}</option>`).join('')}</optgroup>`).join('');
}
function fillStationList() {
  const line = $('addLine').value;
  $('stationList').innerHTML = (lines[line]?.stations || []).map((s) => `<option value="${esc(s.name)}">${esc(s.town)}</option>`).join('');
}

function renderQueueList() {
  const list = $('queueList');
  list.innerHTML = '';
  const tpl = $('itemTpl');
  state.screens.forEach((s, i) => {
    const el = tpl.content.firstElementChild.cloneNode(true);
    el.dataset.i = i;
    el.querySelector('.mini-badge').textContent = s.line;
    el.querySelector('.mini-badge').style.cssText = badgeStyle(s.line);
    el.querySelector('.qname').textContent = s.name;
    for (const inp of el.querySelectorAll('[data-k]')) {
      const k = inp.dataset.k;
      if (inp.tagName === 'SELECT' && k === 'direction' && s[k]) {
        inp.insertAdjacentHTML('beforeend', `<option>${esc(s[k])}</option>`);
      }
      inp.value = s[k] ?? '';
      inp.addEventListener('change', () => {
        s[k] = inp.type === 'number' ? +inp.value : inp.value;
        save(); render();
        if (k === 'direction') updateFilterOptions();
      });
    }
    for (const box of el.querySelectorAll('[data-multi]')) {
      box.addEventListener('change', () => {
        s[box.dataset.multi] = [...box.querySelectorAll('input:checked')].map((x) => x.value);
        save(); render(); updateFilterOptions();
      });
    }
    el.querySelectorAll('[data-act]').forEach((btn) => btn.addEventListener('click', () => {
      const a = btn.dataset.act;
      const current = state.screens[idx];
      if (a === 'del') state.screens.splice(i, 1);
      if (a === 'up' && i > 0) [state.screens[i - 1], state.screens[i]] = [state.screens[i], state.screens[i - 1]];
      if (a === 'down' && i < state.screens.length - 1) [state.screens[i + 1], state.screens[i]] = [state.screens[i], state.screens[i + 1]];
      // stay on the screen being displayed if it still exists
      const j = state.screens.indexOf(current);
      save(); renderQueueList(); go(j >= 0 ? j : Math.min(idx, state.screens.length - 1));
    }));
    list.appendChild(el);
  });
  updateFilterOptions();
  showUsage();
  // load data for every screen so direction/platform choices are populated
  state.screens.forEach((s) => fetchBoard(s).then(updateFilterOptions));
}

function updateFilterOptions() {
  if ($('settings').hidden) return;
  document.querySelectorAll('#queueList .qitem').forEach((el) => {
    const s = state.screens[+el.dataset.i];
    const data = s && boards.get(keyOf(s))?.data;
    if (!data) return;

    // direction (single)
    const groups = directionGroups(data.departures);
    const sel = el.querySelector('[data-k=direction]');
    const html = ['<option value="">Both directions</option>',
      ...groups.map((g) => `<option value="${esc(g.key)}">${esc(g.label)}  (via ${esc(g.key)})</option>`)];
    if (s.direction && !groups.some((g) => g.key === s.direction)) html.push(`<option value="${esc(s.direction)}">via ${esc(s.direction)}</option>`);
    const sig = html.join('');
    if (sel.dataset.sig !== sig && document.activeElement !== sel) { // don't disturb an open select
      sel.dataset.sig = sig;
      sel.innerHTML = sig;
      sel.value = s.direction || '';
    }

    // destinations + platforms (multi): choices = what runs in the chosen direction, most frequent first
    const deps = filterBy(s, data.departures, false);
    const count = (key) => {
      const m = new Map();
      for (const d of deps) if (d[key]) m.set(d[key], (m.get(d[key]) || 0) + 1);
      return m;
    };
    const destCount = count('destination');
    const platCount = count('platform');
    fillChips(el.querySelector('[data-multi=destinations]'), [...destCount.keys()].sort((a, b) => destCount.get(b) - destCount.get(a)), s.destinations || [], prettyName);
    fillChips(el.querySelector('[data-multi=platforms]'), [...platCount.keys()].sort((a, b) => a.localeCompare(b, 'fr', { numeric: true })), s.platforms || [], (x) => x);
  });
}

function fillChips(box, values, picked, label) {
  // ticked values that aren't running right now stay listed (in italics) so they can be unticked
  const all = [...values, ...picked.filter((x) => !values.includes(x))];
  // rebuild only when the set of choices changes; ticks are synced in place so clicks are never lost
  const sig = JSON.stringify([values, all]);
  if (box.dataset.sig !== sig) {
    box.dataset.sig = sig;
    box.innerHTML = all.length
      ? all.map((v) => `<label class="chip ${values.includes(v) ? '' : 'stale'}"><input type="checkbox" value="${esc(v)}">${esc(label(v))}</label>`).join('')
      : '<span class="multi-label"><em>none announced right now</em></span>';
  }
  for (const i of box.querySelectorAll('input')) i.checked = picked.includes(i.value);
}

function openSettings() {
  $('settings').hidden = false;
  $('dwell').value = state.dwell;
  $('perPage').value = String(state.perPage || 1);
  $('secondsClock').checked = !!state.secondsClock;
  renderQueueList();
  fillApiBox();
  showStatus();
}

function showStatus() {
  source.status().then((st) => {
    const left = Object.values(st.apis || {}).map((a) => `${a.name} ${a.remaining}/${a.limit}`).join(' · ');
    $('status').textContent = st.hasKey
      ? `PRIM live${source.mode === 'server' ? ' (key on the server)' : ''} · calls left today: ${left}${st.usage.counted ? ' (counted by this browser)' : ''} · ${st.minIntervalSeconds == null ? 'paused outside active hours' : `each station refreshes every ${st.minIntervalSeconds}s`} (${st.activeStations} in use) · ${st.knownMissions} missions known`
      : 'Demo mode: enter a PRIM API key below for real times';
  }).catch(() => {});
}

function bindUI() {
  $('openSettings').onclick = openSettings;
  $('closeSettings').onclick = () => { $('settings').hidden = true; };
  $('settings').addEventListener('click', (e) => { if (e.target.id === 'settings') $('settings').hidden = true; });
  $('addLine').onchange = fillStationList;
  $('addBtn').onclick = () => {
    const line = $('addLine').value;
    const q = $('addStation').value.trim().toLowerCase();
    const list = lines[line]?.stations || [];
    const st = list.find((s) => s.name.toLowerCase() === q) || list.find((s) => s.name.toLowerCase().includes(q));
    if (!q || !st) { $('addStation').setCustomValidity('Unknown station on this line'); $('addStation').reportValidity(); return; }
    $('addStation').setCustomValidity('');
    // RER A/B: RATP-style screens; RER C/D/E and Transilien stations mostly have SNCF screens (dark, clock times)
    const ratp = line === 'A' || line === 'B';
    state.screens.push({ line, stop: st.id, name: st.name, direction: '', platform: '', destinations: [], platforms: [], timeStyle: ratp ? 'min' : 'clock', rows: 6, theme: ratp ? 'ratp' : 'dark', stops: 'auto', alerts: 'on', title: '' });
    $('addStation').value = '';
    save(); renderQueueList(); go(state.screens.length - 1);
  };
  $('addStation').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('addBtn').click(); });
  $('dwell').onchange = () => { state.dwell = Math.max(3, +$('dwell').value || 15); save(); };
  $('perPage').onchange = () => { state.perPage = +$('perPage').value || 1; save(); go(idx); };
  // the grid shape depends on the window's orientation
  addEventListener('resize', () => { ensureTiles(perPage()); });
  $('secondsClock').onchange = () => { state.secondsClock = $('secondsClock').checked; save(); render(); };
  // full screen (Safari on iPad still needs the webkit-prefixed calls; iPhone has no full screen for pages)
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
  const fsCan = document.fullscreenEnabled || document.webkitFullscreenEnabled;
  if (!fsCan) $('fullscreen').hidden = true;
  $('fullscreen').onclick = () => { toggleFullscreen(); $('fullscreen').blur(); };
  const onFs = () => {
    document.body.classList.toggle('is-fullscreen', !!fsEl());
    $('fullscreen').title = fsEl() ? 'Exit full screen (F or Esc)' : 'Full screen (F)';
  };
  document.addEventListener('fullscreenchange', onFs);
  document.addEventListener('webkitfullscreenchange', onFs);
  let idleTimer;
  const wake = () => { document.body.classList.remove('idle'); clearTimeout(idleTimer); idleTimer = setTimeout(() => document.body.classList.add('idle'), 3000); };
  document.addEventListener('mousemove', wake);
  document.addEventListener('touchstart', wake, { passive: true });
  wake();
  $('apiSave').onclick = () => applyApiBox(false);
  $('tmSave').onclick = () => applyApiBox(false);
  document.querySelectorAll('.tm, #apiQuota').forEach((el) => el.addEventListener('input', showUsage));
  $('apiClear').onclick = () => applyApiBox(true);
  $('apiKey').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyApiBox(false); });
  $('copyLink').onclick = async () => {
    save();
    await navigator.clipboard?.writeText(location.href).catch(() => {});
    $('copyLink').textContent = 'Copied ✓';
    setTimeout(() => { $('copyLink').textContent = 'Copy link to this queue'; }, 1500);
  };
  $('queue').addEventListener('click', (e) => {
    const dot = e.target.closest('.dot');
    if (dot) go(+dot.dataset.i);
  });
  document.addEventListener('keydown', (e) => {
    if (e.target.matches?.('input, select')) { if (e.key === 'Escape') e.target.blur(); return; }
    if (e.key === 'ArrowRight') goPage(1);
    else if (e.key === 'ArrowLeft') goPage(-1);
    else if (e.key === ' ') { paused = !paused; shownAt = Date.now(); render(); e.preventDefault(); }
    else if (e.key.toLowerCase() === 's') ($('settings').hidden ? openSettings() : ($('settings').hidden = true));
    else if (e.key === 'Escape') $('settings').hidden = true;
    else if (e.key.toLowerCase() === 'f') toggleFullscreen();
  });
  window.addEventListener('hashchange', () => {
    state = loadState();
    if (!$('settings').hidden) renderQueueList(); // the open panel must edit the new queue, not the old one
    go(0);
  });
}

function toggleFullscreen() {
  const d = document, el = d.documentElement;
  const on = d.fullscreenElement || d.webkitFullscreenElement;
  const p = on ? (d.exitFullscreen || d.webkitExitFullscreen)?.call(d) : (el.requestFullscreen || el.webkitRequestFullscreen)?.call(el);
  Promise.resolve(p).catch(() => {});
}

// ---------------- traffic messages ticker ----------------
// Like the band at the bottom of the real screens: active disruptions of this line (or this station),
// worst first. It scrolls when longer than the screen.
const SEV_LABEL = { BLOQUANTE: 'Trafic interrompu', PERTURBEE: 'Trafic perturbé', INFORMATION: 'Info' };
function renderAlerts(s, data, P) {
  const list = s.alerts === 'off' ? [] : data?.alerts || [];
  const box = P.alerts;
  box.hidden = !list.length;
  box.dataset.sev = list[0]?.severity || '';
  // the label (worst severity) stays put; only the messages scroll
  P.alertsLabel.textContent = list.length ? SEV_LABEL[list[0].severity] || list[0].cause || 'Info' : '';
  const text = list.map((a) => `<span class="al" data-sev="${esc(a.severity)}">${esc(a.title)}${a.text && a.text !== a.title ? ` — ${esc(a.text)}` : ''}</span>`).join('<span class="al-sep">•</span>');
  if (setHTML(P.alertsText, text)) {
    // restart the scroll only when the text changed; speed ~ 9 characters per second
    const el = P.alertsText;
    el.style.animation = 'none';
    requestAnimationFrame(() => {
      const long = el.scrollWidth > box.clientWidth - 40;
      el.classList.toggle('scroll', long);
      el.style.animation = '';
      if (long) el.style.animationDuration = `${Math.max(20, el.textContent.length / 9)}s`;
    });
  }
}

// ---------------- data source ----------------
// "server": the local Node server holds the key (.env) and calls PRIM; the browser never sees the key.
// "browser": static hosting (GitHub Pages) or a server without a key: this page calls PRIM itself
//            with the key entered in settings, kept in localStorage only (never in the #q= link).
const LS = { api: 'rer-ecran-api', quota: 'rer-ecran-quota', et: 'rer-ecran-et', missions: 'rer-ecran-missions' };
const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full or blocked */ } };
const apiCfg = () => ({ key: '', quota: 1000, hours: '', active: 0, idle: 600, alertsMin: 10, etMin: 30, ...lsGet(LS.api, {}) });

let source = { mode: 'demo', board: () => Promise.reject(new Error('loading')), status: () => Promise.resolve({ hasKey: false, usage: {} }) };
let stationsData = null;
let seedMissions = {};

async function setupSource() {
  let info = null;
  // GitHub Pages never has the server
  if (!/\.github\.io$/.test(location.hostname)) try {
    const r = await fetch('api/info', { signal: AbortSignal.timeout(3000) });
    if (r.ok && /json/.test(r.headers.get('content-type') || '')) info = await r.json();
  } catch { /* static hosting */ }
  if (!stationsData) {
    stationsData = await (await fetch('data/stations.json')).json();
    seedMissions = await fetch('data/missions.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  }
  lines = stationsData.lines;
  if (info?.server && info.hasKey) {
    const get = async (url) => {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.status);
      return j;
    };
    source = {
      mode: 'server',
      board: (line, stop) => get(`api/board?line=${encodeURIComponent(line)}&stop=${encodeURIComponent(stop)}`),
      status: () => get('api/status'),
    };
    return;
  }
  makeBrowserSource();
}

function makeBrowserSource() {
  const cfg = apiCfg();
  // learned patterns: shipped ones + what this browser learned (longest wins)
  const missions = new Map(Object.entries(seedMissions));
  for (const [k, p] of Object.entries(lsGet(LS.missions, {}))) if (!missions.has(k) || missions.get(k).length < p.length) missions.set(k, p);
  const utcDay = () => new Date().toISOString().slice(0, 10);
  const engine = createEngine({
    stations: stationsData,
    missions,
    apiKey: cfg.key,
    dailyQuota: +cfg.quota || 1000,
    activeHours: cfg.hours,
    activeRefreshS: +cfg.active || 0,
    idleRefreshS: +cfg.idle,
    alertsMinS: +cfg.alertsMin * 60,
    etMinS: +cfg.etMin * 60,
    desserte: +cfg.etMin > 0,
    // calls made today with this key, shared by all tabs of this site (PRIM's own counters aren't readable here)
    counter: {
      calls: (api) => { const q = lsGet(LS.quota, {}); return (q.day === utcDay() && q.calls?.[api]) || 0; },
      add: (api) => {
        const q = lsGet(LS.quota, {});
        const calls = q.day === utcDay() && typeof q.calls === 'object' ? q.calls : {};
        calls[api] = (calls[api] || 0) + 1;
        lsSet(LS.quota, { day: utcDay(), calls });
      },
    },
    // the heavy per-line call is remembered across reloads
    etTried: {
      get: (line) => lsGet(LS.et, {})[line] || 0,
      set: (line, t) => lsSet(LS.et, { ...lsGet(LS.et, {}), [line]: t }),
    },
    onMissionsLearned() {
      const own = {};
      for (const [k, p] of missions) if (!seedMissions[k] || seedMissions[k].length < p.length) own[k] = p;
      lsSet(LS.missions, own);
    },
  });
  source = {
    mode: cfg.key ? 'browser' : 'demo',
    board: async (line, stop) => (cfg.key ? engine.board(line, stop) : engine.demoBoard(line, stop)),
    status: async () => engine.status(),
  };
}

function fillApiBox() {
  const cfg = apiCfg();
  $('apiBox').dataset.mode = source.mode;
  $('timersBox').dataset.mode = source.mode;
  if (source.mode === 'server') {
    $('apiHint').textContent = 'The PRIM key is set on the server (.env), so nothing to enter here.';
    $('tmHint').textContent = 'With the local server, the timers are set in .env: ACTIVE_HOURS, ACTIVE_REFRESH_SECONDS (0 = auto), IDLE_REFRESH_SECONDS (0 = none), ALERTS_MIN_SECONDS (0 = off), DESSERTE_MIN_SECONDS. Restart the server after a change.';
    source.status().then((st) => { serverTimers = { ...st.timers, dailyQuota: st.apis?.sm?.limit ?? st.timers.dailyQuota }; showUsage(); }).catch(() => {});
    return;
  }
  $('apiKey').value = cfg.key;
  $('apiQuota').value = cfg.quota;
  $('apiHours').value = cfg.hours;
  $('tmActive').value = cfg.active || '';
  $('tmIdle').value = cfg.idle;
  $('tmAlerts').value = cfg.alertsMin;
  $('tmEt').value = cfg.etMin;
  showUsage();
}

// timers as typed (not yet saved), in engine units
let serverTimers = null;
function typedTimers() {
  if (source.mode === 'server') return serverTimers;
  const n = (id, d) => { const v = $(id).value.trim(); return v === '' || !Number.isFinite(+v) ? d : Math.max(0, +v); };
  return {
    activeHours: $('apiHours').value.trim(),
    activeRefreshS: n('tmActive', 0) ? Math.max(10, n('tmActive', 0)) : 0,
    refreshS: 30,
    idleRefreshS: n('tmIdle', 0),
    alertsMinS: n('tmAlerts', 0) * 60,
    etMinS: n('tmEt', 0) * 60,
    dailyQuota: n('apiQuota', 1000) || 1000,
  };
}

// estimated calls per day for the queue as it is, with the timers as typed
function showUsage() {
  const t = typedTimers();
  if (!t) { setHTML($('usage'), ''); return; }
  const stations = new Set(state.screens.map((x) => x.stop)).size;
  const lineCount = new Set(state.screens.map((x) => x.line)).size;
  const e = estimateUsage({ ...t, stations, lines: lineCount });
  const fmtS = (x) => (x == null ? '—' : x >= 120 ? `${Math.round(x / 60)} min` : `${Math.round(x)} s`);
  const q = t.dailyQuota;
  const row = (name, n, sub, ceiling, fills) => {
    const pct = Math.min(100, (n / q) * 100);
    const cls = n > q ? 'over' : n > q * 0.85 && !fills ? 'warn' : ''; // "auto" is meant to use the whole quota
    return `<tr class="${cls}"><td>${name}<br><small>${sub}</small></td><td class="n">${ceiling ? '≤ ' : ''}${n.toLocaleString('fr-FR')} / ${q.toLocaleString('fr-FR')}</td><td><div class="bar"><i style="width:${pct}%"></i></div></td></tr>`;
  };
  const activeTxt = e.activeHoursPerDay >= 24 ? 'all day' : `${+e.activeHoursPerDay.toFixed(2)} h of active hours`;
  setHTML($('usage'), `<table>
    <tr><th>API (each has its own daily quota)</th><th class="n">calls / day</th><th></th></tr>
    ${row('Next trains — requête unitaire', e.sm, `${stations} station${stations > 1 ? 's' : ''} · ${activeTxt}: every ${fmtS(e.activeEvery)}${e.auto ? ' (auto)' : ''}${e.activeHoursPerDay < 24 ? ` · outside: ${e.idleEvery ? 'every ' + fmtS(e.idleEvery) : 'none'}` : ''}`, false, e.auto)}
    ${row('Stop lists — requête globale', e.et, t.etMinS ? `${lineCount} line${lineCount > 1 ? 's' : ''} · at most every ${fmtS(t.etMinS)}, only while new missions appear` : 'off', true)}
    ${row('Traffic messages — Perturbations', e.dis, t.alertsMinS ? `whole network in one call · every ${fmtS(t.alertsMinS)}` : 'off')}
  </table>
  <p class="note">For screens shown all day. A hidden tab or closed page makes no calls. ${e.sm > q ? '<b>Next trains would run out before the end of the day: lower the refresh rate, shorten the active hours or remove stations.</b>' : ''}</p>`);
}

function applyApiBox(clear) {
  const cfg = apiCfg();
  if (clear) cfg.key = '';
  else {
    cfg.key = $('apiKey').value.trim();
    const t = typedTimers();
    cfg.quota = Math.max(50, Math.round(t.dailyQuota));
    cfg.hours = t.activeHours;
    cfg.active = t.activeRefreshS;
    cfg.idle = t.idleRefreshS;
    cfg.alertsMin = t.alertsMinS / 60;
    cfg.etMin = t.etMinS / 60;
  }
  lsSet(LS.api, cfg);
  makeBrowserSource();
  boards.clear();
  fillApiBox();
  showStatus();
  poll();
  render();
}

// ---------------- boot ----------------
(async function init() {
  bindUI();
  try { await setupSource(); } catch (e) { console.error(e); }
  fillLineList();
  fillStationList();
  save();
  go(0);
  poll();
  setInterval(poll, 5000);
  setInterval(tick, 1000);
})();
