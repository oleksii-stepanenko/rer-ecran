// Builds public/data/stations.json from IDFM open data (no API key needed).
// Usage: node scripts/build-stations.mjs
import { writeFile, mkdir } from 'node:fs/promises';

const BASE = 'https://data.iledefrance-mobilites.fr/api/explore/v2.1/catalog/datasets';
// code -> IDFM line id, mode, line colour (from IDFM's line referential)
const LINES = {
  A: ['C01742', 'RER', '#ff1400'],
  B: ['C01743', 'RER', '#3c91dc'],
  C: ['C01727', 'RER', '#ffbe00'],
  D: ['C01728', 'RER', '#00643c'],
  E: ['C01729', 'RER', '#a0006e'],
  H: ['C01737', 'Transilien', '#6e491e'],
  J: ['C01739', 'Transilien', '#d2d200'],
  K: ['C01738', 'Transilien', '#6e6e00'],
  L: ['C01740', 'Transilien', '#d282be'],
  N: ['C01736', 'Transilien', '#00a092'],
  P: ['C01730', 'Transilien', '#ff5a00'],
  R: ['C01731', 'Transilien', '#ff82b4'],
  U: ['C01741', 'Transilien', '#a50034'],
  V: ['C02711', 'Transilien', '#6e6e00'],
};

async function q(dataset, params) {
  const url = `${BASE}/${dataset}/records?` + new URLSearchParams(params);
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url);
    if (r.ok) return (await r.json()).results;
    if (attempt >= 3) throw new Error(`${dataset}: HTTP ${r.status}`);
    await new Promise((res) => setTimeout(res, 1000 * (attempt + 1)));
  }
}

const out = { generatedAt: new Date().toISOString(), lines: {} };
for (const [code, [id, mode, color]] of Object.entries(LINES)) {
  const stops = await q('arrets-lignes', {
    where: `id="IDFM:${id}"`, limit: 100,
    select: 'stop_id,stop_name,nom_commune,stop_lat,stop_lon',
  });
  // quays of all stations in one go (batches of 25 stop areas)
  const zdas = [...new Set(stops.map((s) => s.stop_id.split(':').pop()))];
  const quays = new Map();
  for (let i = 0; i < zdas.length; i += 25) {
    const batch = zdas.slice(i, i + 25);
    const where = `zdaid in (${batch.map((z) => `"${z}"`).join(',')})`;
    const rows = [];
    for (let offset = 0; ; offset += 100) {   // the API returns at most 100 rows per call
      const page = await q('arrets', { where, limit: 100, offset, select: 'arrid,zdaid' });
      rows.push(...page);
      if (page.length < 100) break;
    }
    for (const r of rows) (quays.get(r.zdaid) || quays.set(r.zdaid, []).get(r.zdaid)).push(r.arrid);
  }
  const seen = new Set();
  const stations = [];
  for (const s of stops) {
    const zda = s.stop_id.split(':').pop();
    if (seen.has(zda)) continue;
    seen.add(zda);
    stations.push({ id: zda, name: s.stop_name, town: s.nom_commune, lat: +s.stop_lat, lon: +s.stop_lon, quays: quays.get(zda) || [] });
  }
  stations.sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  out.lines[code] = { lineRef: `STIF:Line::${id}:`, mode, color, stations };
  console.log(`${mode} ${code}: ${stations.length} stations, ${stations.reduce((n, s) => n + s.quays.length, 0)} quays`);
}
await mkdir(new URL('../public/data/', import.meta.url), { recursive: true });
await writeFile(new URL('../public/data/stations.json', import.meta.url), JSON.stringify(out, null, 1));
