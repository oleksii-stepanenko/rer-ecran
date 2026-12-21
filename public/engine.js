// RER platform screen: board engine, shared by the Node server (server.js) and the static page (GitHub Pages).
// It talks to IDFM PRIM, turns stop-monitoring into departure boards, learns mission stopping patterns
// and spreads the daily quota over the stations in use. No Node or DOM APIs: plain fetch + Intl.

export const PRIM_BASE = 'https://prim.iledefrance-mobilites.fr/marketplace';

// SIRI-lite JSON wraps values as {value} or [{value}]
const v = (x) => {
  if (x == null) return null;
  if (Array.isArray(x)) return x.length ? v(x[0]) : null;
  if (typeof x === 'object') return x.value ?? null;
  return x;
};
const list = (x) => [].concat(x ?? []);
const str = (x) => { const y = v(x); return y == null ? '' : String(y); };
const quayId = (ref) => (ref || '').match(/:Q:(\d+):?/)?.[1] || (ref || '').match(/:(\d+):?$/)?.[1] || null;

export function parseWindows(txt = '') {
  const w = [];
  for (const part of String(txt).split(',')) {
    const m = part.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
    if (m) w.push([+m[1] * 60 + +m[2], +m[3] * 60 + +m[4]]);
  }
  return w.length ? w : [[0, 1440]];
}
const parisFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const parisMinutes = (t) => {
  const p = parisFmt.formatToParts(new Date(t));
  return +p.find((x) => x.type === 'hour').value * 60 + +p.find((x) => x.type === 'minute').value;
};
// next midnight UTC (= 01:00 / 02:00 Paris), when the PRIM day quota resets
const nextUtcMidnight = (t = Date.now()) => { const d = new Date(t); d.setUTCHours(24, 0, 0, 0); return d.getTime(); };

/**
 * Daily calls per API for given timers, assuming the screens are on (tab visible) all day.
 *   stations = different stations in the queue, lines = different lines.
 * sm (next trains) is exact for the timers; et (stop lists) is a ceiling, reached only while
 * unknown missions keep appearing; dis (traffic messages) is exact.
 */
export function estimateUsage({ stations, lines, activeHours = '', activeRefreshS = 0, refreshS = 30, idleRefreshS = 600, etMinS = 1800, alertsMinS = 600, dailyQuota = 1000 }) {
  const w = parseWindows(activeHours);
  let activeMin = 0;
  for (let m = 0; m < 1440; m++) if (w.some(([a, b]) => (a <= b ? m >= a && m < b : m >= a || m < b))) activeMin++;
  const A = activeMin * 60, I = 86400 - A;
  const per = (secs, every) => (every > 0 && Number.isFinite(every) ? secs / every : 0);
  const idleOf = (sec) => (idleRefreshS ? Math.max(sec, idleRefreshS) : 0);
  const smIdle = stations * per(I, idleRefreshS);
  const auto = !(activeRefreshS > 0);
  const activeEvery = A === 0 ? null
    : auto ? Math.max(refreshS, (stations * A) / Math.max(1, dailyQuota - 5 - smIdle)) : activeRefreshS;
  return {
    activeHoursPerDay: A / 3600,
    activeEvery, // seconds between two refreshes of one station during active hours
    idleEvery: idleRefreshS || null,
    auto,
    sm: Math.round(stations * per(A, activeEvery) + smIdle),
    et: etMinS ? Math.round(lines * (per(A, etMinS) + per(I, idleOf(etMinS)))) : 0,
    dis: alertsMinS ? Math.round(per(A, alertsMinS) + per(I, idleOf(alertsMinS))) : 0,
  };
}

/**
 * opts:
 *   stations      data/stations.json content
 *   missions      Map of learned patterns ("line|mission|destination" -> calls)
 *   apiKey        PRIM key ('' = demo)
 *   primBase      PRIM base URL
 *   dailyQuota    calls per day of this key *per API* (fallback when PRIM's headers can't be read)
 *   refreshS      fastest automatic refresh of one station (floor of "auto")
 *   activeRefreshS  fixed refresh during active hours, seconds (0 = auto: spread the quota)
 *   idleRefreshS  refresh outside active hours, seconds (0 = none outside active hours)
 *   activeHours   "06:30-09:30,17:00-20:00" (Paris time); empty = all day
 *   etMinS        at most one estimated-timetable call per line per this many seconds
 *   desserte      learn served stations (true/false)
 *   alerts        fetch traffic messages (true/false); alertsMinS = seconds between two fetches (0 = off)
 *   counter       { calls(api): number, add(api): void } — calls made today per API, when headers are unreadable
 *   etTried       { get(k): ms, set(k, ms) } — persisted, so reloads don't repeat the heavy calls
 *   onMissionsLearned()  called after new patterns were learned (to save them)
 */
export function createEngine(opts) {
  const o = {
    primBase: PRIM_BASE, dailyQuota: 1000, refreshS: 30, activeRefreshS: 0, idleRefreshS: 600,
    activeHours: '', etMinS: 1800, desserte: true, alerts: true, alertsMinS: 600, missions: new Map(), onMissionsLearned: () => {},
    ...opts,
  };
  const STATIONS = o.stations;
  const missions = o.missions;
  const windows = parseWindows(o.activeHours);
  const quayToName = new Map();
  const stationById = new Map();
  for (const line of Object.values(STATIONS.lines)) {
    for (const s of line.stations) {
      stationById.set(s.id, s);
      for (const q of s.quays || []) quayToName.set(q, s.name);
    }
  }

  // ---- active hours ----
  const inWindow = (m) => windows.some(([a, b]) => (a <= b ? m >= a && m < b : m >= a || m < b));
  const isActiveNow = () => inWindow(parisMinutes(Date.now()));
  let activeMemo = { at: 0, t: 0, n: 0 };
  function activeSecondsUntil(t) {
    if (Date.now() - activeMemo.at < 30_000 && activeMemo.t === t) return activeMemo.n;
    let n = 0;
    for (let x = Date.now(); x < t; x += 60_000) if (inWindow(parisMinutes(x))) n += 60;
    activeMemo = { at: Date.now(), t, n };
    return n;
  }

  // ---- quota ----
  // Each PRIM API has its own daily quota (1,000 calls on a standard key):
  //   sm  = stop-monitoring        ("Prochains passages – requête unitaire": next trains at one station)
  //   et  = estimated-timetable    ("Prochains passages – requête globale": all trains of a line)
  //   dis = disruptions_bulk       ("Perturbations": traffic messages, whole network)
  // On a server PRIM's x-ratelimit-* headers give the real numbers. A browser can't read them (PRIM doesn't
  // expose them to pages), so there the calls are counted locally per UTC day.
  const API_NAMES = { sm: 'next trains (unitary)', et: 'line stop lists (global)', dis: 'traffic messages' };
  const usage = Object.fromEntries(Object.keys(API_NAMES).map((k) => [k, { calls: 0, errors: 0, last429: 0, limit: null, remaining: null, resetAt: null }]));
  function readQuota(u, h) {
    const rem = h.get('x-ratelimit-remaining-day') ?? h.get('ratelimit-remaining');
    const lim = h.get('x-ratelimit-limit-day') ?? h.get('ratelimit-limit');
    const reset = h.get('ratelimit-reset');
    if (rem != null && rem !== '') u.remaining = +rem;
    if (lim != null && lim !== '') u.limit = +lim;
    if (reset != null && reset !== '') u.resetAt = Date.now() + +reset * 1000;
  }
  function remaining(api) {
    const u = usage[api];
    if (u.remaining != null && u.resetAt > Date.now()) return u.remaining;
    if (o.counter) return Math.max(0, o.dailyQuota - o.counter.calls(api));
    return o.dailyQuota;
  }
  const resetAt = (api = 'sm') => (usage[api].resetAt > Date.now() ? usage[api].resetAt : nextUtcMidnight());
  function budgetPerSecond() {
    const usable = remaining('sm') - 5;
    if (usable <= 0) return 0;
    return usable / Math.max(activeSecondsUntil(resetAt('sm')), 60);
  }
  const backoffFactor = (api = 'sm') => (Date.now() - usage[api].last429 < 300_000 ? 4 : 1);

  async function prim(api, pathAndQuery) {
    const u = usage[api];
    u.calls++;
    o.counter?.add(api);
    const r = await fetch(`${o.primBase}/${pathAndQuery}`, {
      headers: { apikey: o.apiKey, Accept: 'application/json', 'Accept-Language': 'fr-FR,fr' },
      signal: AbortSignal.timeout(30000),
    });
    readQuota(u, r.headers);
    if (r.status === 429) { u.last429 = Date.now(); u.remaining = 0; u.resetAt ??= nextUtcMidnight(); }
    if (!r.ok) {
      u.errors++;
      const body = (await r.text()).slice(0, 300);
      const msg = r.status === 401 || r.status === 403 ? `PRIM refused the API key (${API_NAMES[api]})` : r.status === 429 ? `PRIM daily quota used up (${API_NAMES[api]})` : `PRIM HTTP ${r.status}: ${body}`;
      throw Object.assign(new Error(msg), { status: r.status });
    }
    return r.json();
  }

  // ---- station boards (stop-monitoring), cached per station ----
  const boardCache = new Map(); // stopId -> {at, tried, data, err, pending, lastWanted}
  function activeStations() {
    const now = Date.now();
    let n = 0;
    for (const c of boardCache.values()) if (now - (c.lastWanted || 0) < 120_000) n++;
    return Math.max(n, 1);
  }
  // Outside active hours everything slows to the idle interval (or stops when it is 0).
  const slowed = (sec) => (isActiveNow() ? sec : o.idleRefreshS ? Math.max(sec, o.idleRefreshS) : Infinity);
  function minInterval() {
    let s;
    if (o.activeRefreshS > 0) s = o.activeRefreshS;
    else {
      const perSec = budgetPerSecond();
      s = Math.max(o.refreshS, perSec > 0 ? activeStations() / perSec : (resetAt('sm') - Date.now()) / 1000);
    }
    return slowed(s) * backoffFactor() * 1000;
  }

  async function getStopVisits(stopId) {
    let c = boardCache.get(stopId);
    if (!c) boardCache.set(stopId, (c = {}));
    c.lastWanted = Date.now();
    const due = !c.tried || Date.now() - c.tried >= minInterval();
    if (due && !c.pending && (remaining('sm') > 0 || !c.data)) {
      c.tried = Date.now();
      c.pending = prim('sm', `stop-monitoring?MonitoringRef=${encodeURIComponent(`STIF:StopArea:SP:${stopId}:`)}`)
        .then((j) => {
          const del = list(j?.Siri?.ServiceDelivery?.StopMonitoringDelivery);
          c.data = del.flatMap((d) => list(d?.MonitoredStopVisit));
          c.at = Date.now();
          c.err = null;
        })
        .catch((e) => {
          if (e.status) { c.err = e.message; return; }
          // no answer at all (network down, DNS, TLS, timeout): PRIM didn't count it, so try again in 15 s
          c.err = 'network error reaching PRIM, retrying';
          c.tried = Date.now() - minInterval() + 15_000;
        })
        .finally(() => { c.pending = null; });
    }
    // first load waits; a board older than a minute (nobody looked at it for a while) waits up to 3 s for the
    // fresh one; otherwise the cached board is returned straight away and refreshed in the background
    if (c.pending && !c.data) await c.pending;
    else if (c.pending && Date.now() - c.at > 60_000) await Promise.race([c.pending, new Promise((r) => setTimeout(r, 3000))]);
    return c;
  }

  // ---- desserte: a mission code always has the same stopping pattern ----
  const missionKey = (lineCode, mission, destination) => `${lineCode}|${mission}|${destination}`;
  const etCache = new Map(); // lineCode -> {at, tried, journeys: Map(ref -> calls), pending, err}
  function parseCalls(vj) {
    return list(vj.EstimatedCalls?.EstimatedCall)
      .sort((a, b) => (+a.Order || 0) - (+b.Order || 0))
      .map((ec) => {
        // StopPointRef is usually the stop area (STIF:StopArea:SP:<id>:), sometimes a quay (…:Q:<id>:)
        const ref = str(ec.StopPointRef);
        const area = ref.match(/:SP:(\d+):?/)?.[1] || null;
        const quay = ref.match(/:Q:(\d+):?/)?.[1] || quayId(str(ec.DepartureStopAssignment?.ExpectedQuayRef || ec.ArrivalStopAssignment?.ExpectedQuayRef));
        return {
          area,
          quay,
          name: str(ec.StopPointName) || stationById.get(area)?.name || quayToName.get(quay) || null,
          noAlight: /noAlighting|passThru/i.test(str(ec.ArrivalBoardingActivity)),
          cancelled: /cancel/i.test(str(ec.DepartureStatus) + str(ec.ArrivalStatus)),
        };
      });
  }

  function fetchJourneys(lineCode) {
    const line = STATIONS.lines[lineCode];
    let c = etCache.get(lineCode);
    if (!c) etCache.set(lineCode, (c = { journeys: new Map(), tried: o.etTried?.get(lineCode) || 0 }));
    if (c.pending) return c.pending;
    // the last-call time survives reloads but the data doesn't: after a reload, load once right away
    // (unless that last call was under a minute ago, so reload loops can't burn the quota)
    const etWait = c.at ? slowed(o.etMinS) : 60;
    if (c.tried && Date.now() - c.tried < etWait * 1000 * backoffFactor('et')) return Promise.resolve();
    if (remaining('et') <= 0) return Promise.resolve();
    c.tried = Date.now();
    o.etTried?.set(lineCode, c.tried);
    c.pending = prim('et', `estimated-timetable?LineRef=${encodeURIComponent(line.lineRef)}`)
      .then((j) => {
        const journeys = new Map();
        let learned = 0;
        const frames = list(j?.Siri?.ServiceDelivery?.EstimatedTimetableDelivery).flatMap((d) => list(d?.EstimatedJourneyVersionFrame));
        for (const f of frames) {
          for (const vj of list(f?.EstimatedVehicleJourney)) {
            try {
              const ref = str(vj.DatedVehicleJourneyRef) || str(vj.FramedVehicleJourneyRef?.DatedVehicleJourneyRef);
              const calls = parseCalls(vj);
              if (ref) journeys.set(ref, calls);
              const mission = str(vj.JourneyNote);
              const dest = str(vj.DestinationName);
              if (mission && dest && calls.length) {
                // keep the longest list seen: a train that has just left gives its whole pattern
                const k = missionKey(lineCode, mission, dest);
                const pattern = calls.filter((x) => !x.cancelled).map(({ area, quay, name, noAlight }) => ({ area, quay, name, noAlight }));
                if (!missions.has(k) || missions.get(k).length < pattern.length) { missions.set(k, pattern); learned++; }
              }
            } catch { /* skip malformed journey */ }
          }
        }
        c.journeys = journeys;
        c.at = Date.now();
        c.err = null;
        if (learned) o.onMissionsLearned();
      })
      .catch((e) => { c.err = e.message; })
      .finally(() => { c.pending = null; });
    return c.pending;
  }

  // ---- traffic messages (disruptions_bulk: one call covers the whole network) ----
  const dis = { at: 0, tried: o.etTried?.get('_alerts') || 0, pending: null, byLine: new Map(), err: null };
  const decode = (t = '') => t
    .replace(/<br\s*\/?>|<\/p>|<\/li>/gi, ' ').replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
  function fetchAlerts() {
    if (dis.pending) return dis.pending;
    const disWait = dis.at ? slowed(o.alertsMinS) : 60; // first load after a reload: right away (see fetchJourneys)
    if (dis.tried && Date.now() - dis.tried < disWait * 1000 * backoffFactor('dis')) return Promise.resolve();
    if (remaining('dis') <= 0) return Promise.resolve();
    dis.tried = Date.now();
    o.etTried?.set('_alerts', dis.tried);
    dis.pending = prim('dis', 'disruptions_bulk/disruptions/v2')
      .then((j) => {
        const byId = new Map(list(j?.disruptions).map((d) => [d.id, d]));
        const byLine = new Map(); // "C01742" -> { line: Set(ids), stops: Map(zda -> Set(ids)) }
        for (const l of list(j?.lines)) {
          const code = String(l.id || '').match(/C\d{5}/)?.[0];
          if (!code) continue;
          const e = { line: new Set(), stops: new Map(), all: byId };
          for (const io of list(l.impactedObjects)) {
            const ids = list(io.disruptionIds);
            if (io.type === 'line') ids.forEach((x) => e.line.add(x));
            const zda = String(io.id || '').match(/StopPlace:(\d+)/)?.[1];
            if (zda) { const set = e.stops.get(zda) || new Set(); ids.forEach((x) => set.add(x)); e.stops.set(zda, set); }
          }
          byLine.set(code, e);
        }
        dis.byLine = byLine;
        dis.at = Date.now();
        dis.err = null;
      })
      .catch((e) => { dis.err = e.message; })
      .finally(() => { dis.pending = null; });
    return dis.pending;
  }
  // PRIM periods are Paris local time, "20261221T042643"
  const parisStamp = () => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date()).map((x) => [x.type, x.value]));
    return `${p.year}${p.month}${p.day}T${p.hour}${p.minute}${p.second}`;
  };
  const SEVERITY = { BLOQUANTE: 3, PERTURBEE: 2, INFORMATION: 1 };
  function alertsFor(line, station) {
    const code = line.lineRef.match(/C\d{5}/)?.[0];
    const e = dis.byLine.get(code);
    if (!e) return [];
    const ids = new Set([...e.line, ...(e.stops.get(station.id) || [])]);
    const now = parisStamp();
    const out = [];
    for (const id of ids) {
      const d = e.all.get(id);
      if (!d || !list(d.applicationPeriods).some((p) => p.begin <= now && now <= p.end)) continue;
      out.push({
        id,
        severity: String(d.severity || '').toUpperCase(), // BLOQUANTE (service stopped) | PERTURBEE | INFORMATION
        cause: d.cause || '',
        title: decode(d.title),
        text: decode(d.message || d.shortMessage),
        here: e.stops.get(station.id)?.has(id) || false,
      });
    }
    return out.sort((a, b) => (SEVERITY[b.severity] || 0) - (SEVERITY[a.severity] || 0) || b.here - a.here);
  }

  function stopsAfter(calls, station) {
    if (!calls) return null;
    const quays = new Set(station.quays || []);
    const here = (x) => x.area === station.id || quays.has(x.quay);
    let i = calls.findIndex(here);
    if (i < 0) i = calls.findIndex((x) => x.name === station.name);
    if (i < 0) return null;
    const names = [];
    for (const x of calls.slice(i + 1)) {
      if (x.cancelled || x.noAlight || !x.name || here(x)) continue;
      if (names[names.length - 1] !== x.name) names.push(x.name);
    }
    return names;
  }

  function normalize(visit, station) {
    const mvj = visit.MonitoredVehicleJourney || {};
    const call = mvj.MonitoredCall || {};
    const ref = str(mvj.FramedVehicleJourneyRef?.DatedVehicleJourneyRef) || null;
    const features = list(mvj.VehicleFeatureRef).map(str).join(' ').toLowerCase();
    const status = (str(call.DepartureStatus) || str(call.ArrivalStatus)).toLowerCase();
    const destRef = str(mvj.DestinationRef);
    return {
      ref,
      mission: str(mvj.JourneyNote) || str(mvj.VehicleJourneyName),
      code: str(mvj.VehicleJourneyName) || str(mvj.TrainNumbers?.TrainNumberRef), // NANI12, as on RATP screens
      trainNumber: str(mvj.TrainNumbers?.TrainNumberRef),
      destination: str(mvj.DestinationName) || str(call.DestinationDisplay),
      direction: str(mvj.DirectionName) || str(mvj.DirectionRef),
      // SNCF stations announce the voie ~20 min ahead; until then PRIM sends "unknown"
      platform: [str(call.DeparturePlatformName), str(call.ArrivalPlatformName)].find((x) => x && !/^(unknown|inconnue?|-)$/i.test(x)) || '',
      expected: str(call.ExpectedDepartureTime) || str(call.ExpectedArrivalTime) || null,
      aimed: str(call.AimedDepartureTime) || str(call.AimedArrivalTime) || null,
      status, // ontime | delayed | cancelled | early | noreport | arrived ...
      atStop: call.VehicleAtStop === true || call.VehicleAtStop === 'true',
      length: /long/.test(features) ? 'long' : /short|court/.test(features) ? 'court' : '',
      terminatesHere: (station.quays || []).includes(quayId(destRef)) || destRef.includes(`:${station.id}:`),
      stops: null,
    };
  }

  function lookup(lineCode, stopId) {
    const line = Object.hasOwn(STATIONS.lines, lineCode) ? STATIONS.lines[lineCode] : null;
    const station = line?.stations.find((s) => s.id === stopId);
    if (!line || !station) throw Object.assign(new Error('unknown line/station'), { status: 400 });
    return { line, station };
  }

  async function board(lineCode, stopId) {
    const { line, station } = lookup(lineCode, stopId);
    const c = await getStopVisits(stopId);
    const now = Date.now();
    const deps = (c.data || [])
      .filter((x) => str(x?.MonitoredVehicleJourney?.LineRef) === line.lineRef)
      .map((x) => { try { return normalize(x, station); } catch { return null; } })
      .filter(Boolean)
      .filter((d) => (d.expected || d.aimed) && Date.parse(d.expected || d.aimed) > now - 5 * 60_000)
      .filter((d) => !d.terminatesHere)
      .sort((a, b) => Date.parse(a.expected || a.aimed) - Date.parse(b.expected || b.aimed));
    // de-duplicate the same journey reported on several quays
    const seen = new Set();
    const departures = deps.filter((d) => (d.ref ? !seen.has(d.ref) && seen.add(d.ref) : true));

    const attach = () => {
      const journeys = etCache.get(lineCode)?.journeys;
      for (const d of departures) {
        d.stops = stopsAfter(journeys?.get(d.ref), station) ??
          stopsAfter(missions.get(missionKey(lineCode, d.mission, d.destination)), station);
      }
    };
    attach();
    // learn unknown missions among the next trains (one heavy request, rate-limited per line)
    if (o.desserte && departures.slice(0, 4).some((d) => d.stops == null && d.status !== 'cancelled' && d.mission)) {
      const p = fetchJourneys(lineCode);
      if (!etCache.get(lineCode)?.at) await Promise.race([p, new Promise((r) => setTimeout(r, 2500))]);
      attach();
    }
    let alerts = null;
    if (o.alerts && o.alertsMinS > 0) {
      const p = fetchAlerts();
      if (!dis.at) await Promise.race([p, new Promise((r) => setTimeout(r, 2500))]);
      alerts = dis.at ? alertsFor(line, station) : null;
    }
    return {
      line: lineCode,
      station: { id: station.id, name: station.name },
      updatedAt: c.at ? new Date(c.at).toISOString() : null,
      nextRefreshSeconds: Math.round(minInterval() / 1000),
      error: c.err || null,
      alerts,
      alertsError: o.alerts && o.alertsMinS > 0 ? dis.err : null,
      departures,
    };
  }

  function status() {
    return {
      hasKey: !!o.apiKey,
      // per API: { name, calls, remaining, limit, resetAt }; usage.remaining/limit = next trains (the one that sets the pace)
      apis: Object.fromEntries(Object.entries(usage).map(([k, u]) => [k, { name: API_NAMES[k], calls: u.calls, errors: u.errors, remaining: remaining(k), limit: u.limit ?? o.dailyQuota, resetAt: resetAt(k) }])),
      usage: { remaining: remaining('sm'), limit: usage.sm.limit ?? o.dailyQuota, counted: !!o.counter && !(usage.sm.remaining != null && usage.sm.resetAt > Date.now()) },
      activeNow: isActiveNow(),
      activeHours: o.activeHours || 'all day',
      minIntervalSeconds: Number.isFinite(minInterval()) ? Math.round(minInterval() / 1000) : null, // null = paused (outside active hours)
      activeStations: activeStations(),
      knownMissions: missions.size,
      desserte: o.desserte,
      alerts: o.alerts && o.alertsMinS > 0,
      timers: { activeHours: o.activeHours, activeRefreshS: o.activeRefreshS, refreshS: o.refreshS, idleRefreshS: o.idleRefreshS, etMinS: o.desserte ? o.etMinS : 0, alertsMinS: o.alerts ? o.alertsMinS : 0, dailyQuota: o.dailyQuota },
    };
  }

  return { board, status, prim: (path) => prim('sm', path), demoBoard: (l, s) => ({ line: l, ...demoBoard(lookup(l, s)) }) };
}

// ---- demo data (no API key) ----
const DEMO_MISSIONS = ['QIKI', 'ZEUS', 'TOCA', 'UOVA', 'NELY', 'XUTI', 'BOBI', 'POPI'];
function demoBoard({ line, station }) {
  const others = line.stations.filter((s) => s.id !== station.id);
  const now = Date.now();
  const slot = Math.floor(now / 180000); // schedule shifts every 3 min, stable in between
  const departures = [];
  for (let i = 0; i < 8; i++) {
    const n = slot + i;
    const rnd = (k) => { const x = Math.sin(n * 9301 + k * 49297) * 233280; return x - Math.floor(x); };
    const dest = others[Math.floor(rnd(1) * others.length)];
    const aimed = new Date((slot * 180000) + i * 180000 + 60000);
    const delay = rnd(2) < 0.2 ? Math.ceil(rnd(3) * 6) * 60000 : 0;
    // plausible served stations: those lying geographically between here and the destination
    const ax = station.lon, ay = station.lat, bx = dest.lon - ax, by = dest.lat - ay, L2 = bx * bx + by * by || 1;
    const stops = others
      .map((s) => { const t = ((s.lon - ax) * bx + (s.lat - ay) * by) / L2; const dx = ax + t * bx - s.lon, dy = ay + t * by - s.lat; return { s, t, d: Math.hypot(dx, dy) }; })
      .filter((x) => x.t > 0 && x.t <= 1 && x.d < 0.03)
      .sort((p, q) => p.t - q.t)
      .map((x) => x.s.name);
    if (stops[stops.length - 1] !== dest.name) stops.push(dest.name);
    departures.push({
      ref: `demo-${n}`,
      mission: DEMO_MISSIONS[n % 8],
      code: `${DEMO_MISSIONS[n % 8]}${10 + (n % 80)}`,
      destination: dest.name,
      direction: rnd(5) < 0.5 ? 'Direction 1' : 'Direction 2',
      platform: rnd(5) < 0.5 ? '1' : '2',
      expected: new Date(aimed.getTime() + delay).toISOString(),
      aimed: aimed.toISOString(),
      status: rnd(6) < 0.06 ? 'cancelled' : delay ? 'delayed' : 'onTime',
      atStop: aimed.getTime() + delay - now < 60000 && aimed.getTime() + delay - now > -30000,
      length: rnd(7) < 0.5 ? 'long' : 'court',
      stops: [...new Set(stops)],
    });
  }
  return {
    demo: true,
    station: { id: station.id, name: station.name },
    updatedAt: new Date().toISOString(), error: null,
    departures: departures.filter((d) => Date.parse(d.expected) > now - 60000),
  };
}
