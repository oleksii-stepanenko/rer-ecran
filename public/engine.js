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
 * opts:
 *   stations      data/stations.json content
 *   missions      Map of learned patterns ("line|mission|destination" -> calls)
 *   apiKey        PRIM key ('' = demo)
 *   primBase      PRIM base URL
 *   dailyQuota    calls per day of this key (fallback when PRIM's headers can't be read)
 *   reserve       calls kept aside for learning missions
 *   refreshS      fastest refresh of one station
 *   idleRefreshS  refresh outside active hours
 *   activeHours   "06:30-09:30,17:00-20:00" (Paris time); empty = all day
 *   etMinS        at most one estimated-timetable call per line per this many seconds
 *   desserte      learn served stations (true/false)
 *   counter       { calls(): number, add(): void } — calls made today by this key, when headers are unreadable
 *   etTried       { get(line): ms, set(line, ms) } — persisted, so reloads don't repeat the heavy call
 *   onMissionsLearned()  called after new patterns were learned (to save them)
 */
export function createEngine(opts) {
  const o = {
    primBase: PRIM_BASE, dailyQuota: 1000, reserve: 30, refreshS: 30, idleRefreshS: 600,
    activeHours: '', etMinS: 1800, desserte: true, missions: new Map(), onMissionsLearned: () => {},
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
  // On a server PRIM's x-ratelimit-* headers give the real numbers. A browser can't read them (PRIM doesn't
  // expose them to pages), so there the calls are counted locally per UTC day.
  const usage = { calls: 0, errors: 0, last429: 0, limit: null, remaining: null, resetAt: null, counted: false };
  function readQuota(h) {
    const rem = h.get('x-ratelimit-remaining-day') ?? h.get('ratelimit-remaining');
    const lim = h.get('x-ratelimit-limit-day') ?? h.get('ratelimit-limit');
    const reset = h.get('ratelimit-reset');
    if (rem != null && rem !== '') usage.remaining = +rem;
    if (lim != null && lim !== '') usage.limit = +lim;
    if (reset != null && reset !== '') usage.resetAt = Date.now() + +reset * 1000;
  }
  function remaining() {
    if (usage.remaining != null && usage.resetAt > Date.now()) return usage.remaining;
    if (o.counter) { usage.counted = true; return Math.max(0, o.dailyQuota - o.counter.calls()); }
    return usage.remaining ?? o.dailyQuota;
  }
  const resetAt = () => (usage.resetAt > Date.now() ? usage.resetAt : nextUtcMidnight());
  function budgetPerSecond() {
    const usable = remaining() - o.reserve;
    if (usable <= 0) return 0;
    return usable / Math.max(activeSecondsUntil(resetAt()), 60);
  }
  const backoffFactor = () => (Date.now() - usage.last429 < 300_000 ? 4 : 1);

  async function prim(pathAndQuery) {
    usage.calls++;
    o.counter?.add();
    const r = await fetch(`${o.primBase}/${pathAndQuery}`, {
      headers: { apikey: o.apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(30000),
    });
    readQuota(r.headers);
    if (r.status === 429) { usage.last429 = Date.now(); usage.remaining = 0; usage.resetAt ??= nextUtcMidnight(); }
    if (!r.ok) {
      usage.errors++;
      const body = (await r.text()).slice(0, 300);
      const msg = r.status === 401 || r.status === 403 ? 'PRIM refused the API key' : r.status === 429 ? 'PRIM daily quota used up' : `PRIM HTTP ${r.status}: ${body}`;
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
  function minInterval() {
    const perSec = budgetPerSecond();
    let s = perSec > 0 ? activeStations() / perSec : (resetAt() - Date.now()) / 1000;
    if (!isActiveNow()) s = Math.max(s, o.idleRefreshS);
    return Math.max(o.refreshS, s) * backoffFactor() * 1000;
  }

  async function getStopVisits(stopId) {
    let c = boardCache.get(stopId);
    if (!c) boardCache.set(stopId, (c = {}));
    c.lastWanted = Date.now();
    const due = !c.tried || Date.now() - c.tried >= minInterval();
    if (due && !c.pending && (remaining() > 0 || !c.data)) {
      c.tried = Date.now();
      c.pending = prim(`stop-monitoring?MonitoringRef=${encodeURIComponent(`STIF:StopArea:SP:${stopId}:`)}`)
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
    if (!c.data && c.pending) await c.pending; // first load waits; later loads return the cached board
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
    if (c.tried && Date.now() - c.tried < o.etMinS * 1000 * backoffFactor()) return Promise.resolve();
    if (remaining() <= 2) return Promise.resolve(); // the reserve is kept for this
    c.tried = Date.now();
    o.etTried?.set(lineCode, c.tried);
    c.pending = prim(`estimated-timetable?LineRef=${encodeURIComponent(line.lineRef)}`)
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
    return {
      line: lineCode,
      station: { id: station.id, name: station.name },
      updatedAt: c.at ? new Date(c.at).toISOString() : null,
      nextRefreshSeconds: Math.round(minInterval() / 1000),
      error: c.err || null,
      departures,
    };
  }

  function status() {
    return {
      hasKey: !!o.apiKey,
      usage: { ...usage, remaining: remaining(), limit: usage.limit ?? o.dailyQuota, resetAt: resetAt() },
      activeNow: isActiveNow(),
      activeHours: o.activeHours || 'all day',
      minIntervalSeconds: Math.round(minInterval() / 1000),
      activeStations: activeStations(),
      knownMissions: missions.size,
      desserte: o.desserte,
    };
  }

  return { board, status, prim, demoBoard: (l, s) => ({ line: l, ...demoBoard(lookup(l, s)) }) };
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
