# RER écran: platform departure screens for every RER and Transilien line

Covers RER A, B, C, D, E and Transilien H, J, K, L, N, P, R, U, V (522 stations). Shows, full screen, what the departure screen on the platform shows. There are two looks: **RATP platform** (light, as at Châtelet) and **dark** (big first train with the served stations).

- mission code (QIKI, ZEUS, KARE…), destination, platform (voie), long/short train
- countdown ("3 min", "À l'approche", "À quai") or clock time (14:32), delays ("Retard 4 min"), "Supprimé"
- served stations (*desserte*) of the next train
- a **queue of screens** that rotates, e.g. Châtelet A towards Chessy → Châtelet B → La Défense A

Live data comes from Île-de-France Mobilités' **PRIM** API, which is the same real-time feed IDFM publishes for its displays.

## Two ways to run it

**1. As a web page (GitHub Pages or any static hosting).** Open the page, press **S**, and paste your PRIM key under *PRIM API key*. The page then calls PRIM directly from your browser, since PRIM allows that. The key is kept in this browser's local storage only. It is not in the page, not in the repository, and never in the *Copy link* share link. Anyone opening the page uses their own key and their own quota. Without a key the page shows **DEMO** trains.

**2. On your own computer, with the key on a server.**

```bash
cp .env.example .env      # then paste your PRIM key into PRIM_API_KEY
npm start                 # → http://localhost:3000
```

The page detects the local server and uses it, so the key never reaches the browser. This suits a wall display shared by several devices, because one server shares one quota between all of them.

### Publish on GitHub Pages

The workflow in `.github/workflows/pages.yml` publishes the `public/` folder on every push to `main`. One-time setup: *Settings → Pages → Source: GitHub Actions*. The site is then at `https://<user>.github.io/<repo>/`. Never commit `.env`; `.gitignore` already excludes it.

`public/data/missions.json` (learned stopping patterns) is updated by the local server as it runs. Commit it now and then so visitors of the web page start with served-stations lists already filled in.

### Get a PRIM API key (free)
1. Create an account at <https://prim.iledefrance-mobilites.fr>.
2. In *Mon compte → Mes jetons d'authentification*, generate an API key.
3. Paste it into the page's settings (web page), or put it in `.env` as `PRIM_API_KEY=...` (local server).

In the web page, settings also has **Calls per day, per API** (1,000 for a standard key) and **Refresh timers**:

| Timer | Default | Meaning |
|---|---|---|
| Active hours, Paris time | all day | when you look at the screens, e.g. `07:00-09:30,17:30-20:00` |
| Next trains, active hours | auto | seconds between two refreshes of a station; *auto* spreads the day's quota (never under 30 s) |
| Next trains, outside | 600 s | refresh outside active hours; `0` = none |
| Traffic messages | 10 min | `0` = off |
| Stop lists, at most | 30 min | the served-stations download per line; `0` = off |

Under the timers, a table shows the **estimated calls per day for each API** with the timers as typed and the stations in your queue, and turns red if a quota would run out. With the local server, the same timers are set in `.env` (see `.env.example`). A browser can't read PRIM's quota headers, so the page counts its own calls per day, shared by all its tabs. If the same key is also used elsewhere, lower *Calls per day* to leave room for that.

## Lines and looks

- **RER A/B** screens default to the **RATP look** (light, minutes in black/yellow boxes), as at Châtelet.
- **RER C/D/E and Transilien** stations mostly have SNCF screens, so new screens for those lines default to the **dark look with clock times** (12:46). Both looks can be switched per screen.
- On SNCF lines the full train label is a train number (147402), so the RATP look shows the 4-letter mission code (ELBA) instead.
- SNCF stations announce the voie about 20 min before departure. Until then PRIM sends "unknown" and no voie is shown.
- Mission codes, served stations, delays and cancellations work the same on all lines. The served-stations list comes from what has been learned so far (`public/data/missions.json`), so it fills in over the first hours of use on a new line.

## Use

| Key | Action |
| --- | --- |
| `S` | settings: add, remove or reorder screens; pick a direction, tick destinations and platforms; choose look, minutes or clock |
| `←` `→` | previous/next screen |
| `Space` | pause rotation |
| `F` | full screen (or the ⛶ button next to the gear) |

The queue is saved in the browser and in the URL (`#q=…`). Use **Copy link to this queue** to open the same rotation on another device, such as a wall tablet.

To get one screen per platform, as on the real platform, add the same station twice and pick a different **Direction** for each. The default queue is Châtelet RER A towards Boissy/Chessy, RER A towards Saint-Germain/Cergy/Poissy, then RER B. Screens for the same station share one API call.

**Several screens at once.** In settings, *Rotation → Screens at once* shows 1 to 6 screens side by side: 2 and 3 in a row, 4 as 2 × 2, 5 and 6 as 3 × 2 (turned for a portrait display). Each tile is a complete platform screen in its own look; tiles line up and fill their space, and a tall tile shows extra trains (*Trains shown* is then the minimum). When the queue has more screens than fit, it rotates page by page (← → change page). Screens on the same station still share one API call.

**Filters.** Each screen has a **Direction** (one choice) plus **Destinations** and **Platforms (voie)**, where you can tick several of each. Nothing ticked means all. The filters combine, e.g. *via Paris Gare de Lyon* + Boissy-Saint-Léger + Torcy. The choices offered are what is currently announced in that direction. A ticked value that isn't running right now stays listed in italics so you can untick it. At SNCF stations a train whose voie isn't announced yet stays on a platform-filtered screen, without a voie, until it gets one.

**How directions work.** PRIM's `DirectionRef` is only `Aller`/`Retour` and does not match the side of the platform. So the app groups trains by their stopping patterns: trains that pass through a common station after yours go the same way. A direction is saved as that station, e.g. *via Paris Gare de Lyon* or *via Auber* at Châtelet RER A, and is shown with its destinations. At a terminus (Saint-Lazare) every train leaves the same way, so the choices are the branches instead.

## How it works

- `public/engine.js` holds all the PRIM logic. The page runs it directly (web page); `server.js`, a zero-dependency Node server, runs the same file with the key from `.env` (local server).
  - `stop-monitoring?MonitoringRef=STIF:StopArea:SP:<id>:` gives the next trains at a station. It is cached per station, filtered to the screen's line (e.g. RER A = `STIF:Line::C01742:`).
  - `estimated-timetable?LineRef=…` gives the full stop list of every running train, which is where the served stations come from. A mission code always has the same stopping pattern, so learned patterns are saved in `public/data/missions.json`. The heavy request is then only made when an unknown mission shows up among the next trains, at most every 30 min per line.
  - **Quota.** A standard PRIM key allows **1,000 calls a day per API**, and the app uses three: *Prochains passages – requête unitaire* (`stop-monitoring`, next trains at one station), *Prochains passages – requête globale* (`estimated-timetable`, all trains of a line, for the served stations) and *Perturbations* (`disruptions_bulk`, traffic messages). The local server reads each API's `x-ratelimit-remaining-day` / `ratelimit-reset` from its responses; the web page counts its own calls. The next-trains budget sets the pace: it is spread over the time left until the reset, across the stations currently on screen. With one station that means a refresh about every 45–90 s. Countdowns keep ticking every second from the last known times. The app backs off on HTTP 429, retries network errors after 15 s, and stops polling when the browser tab is hidden. For faster refreshes, ask IDFM for a higher quota from your PRIM account.
  - **Traffic messages.** `disruptions_bulk/disruptions/v2` returns every disruption on the network in one call (in French when asked). It is fetched every 10 min (144 of its 1,000 calls a day). Active messages for the screen's line, or for its station, scroll in a band at the bottom: red when traffic is interrupted, amber when disrupted. Each screen can hide it in settings.
  - **Active hours.** Set `ACTIVE_HOURS=06:30-09:30,17:00-20:00` (Paris time) in `.env` so the budget is spent only when you look at the screens. The quota resets at midnight UTC (01:00 Paris).

  | 1 station on screen, 1,000 calls/day | refresh |
  | --- | --- |
  | all day (default) | ~90 s |
  | `ACTIVE_HOURS=06:00-24:00` | ~67 s |
  | `ACTIVE_HOURS=07:00-09:30,17:00-19:30` | 30 s (the minimum; ~600 calls used) |

  Each extra *station* in the queue multiplies the interval. Extra screens for the same station (one per direction) cost nothing.
- `public/data/stations.json` holds the stations and quay IDs, built from IDFM open data. Rebuild it with `npm run stations`.
- `GET /api/raw?stop=<id>` shows the untouched PRIM response, for debugging.
- `GET /api/status` shows the quota left, the current refresh interval per station and how many missions are known.

## Data mapping (checked against live PRIM responses, Dec 2026)

| Screen | PRIM field |
| --- | --- |
| Mission code | `JourneyNote[0].value` (e.g. `NATO`; `VehicleJourneyName` = `NATO72`) |
| Destination | `DestinationName[0].value` |
| Voie | `DeparturePlatformName.value` (`1A`, `2A`, `2B`…) |
| Time | `ExpectedDepartureTime`, with `AimedDepartureTime` for the delay |
| Status | `DepartureStatus`: `onTime` / `delayed` / `cancelled` |
| À quai | `VehicleAtStop` |
| Train long/court | `VehicleFeatureRef`: `longTrain` / `shortTrain` |
| Served stations | `estimated-timetable` calls after this station, matched on `DatedVehicleJourneyRef`; stops with `noAlighting` are skipped |

`DirectionRef` is only `Aller`/`Retour`, so directions are computed from the stopping patterns (see *Use*).

## Limits

- Times are the real-time predictions IDFM publishes. They match the platform screens closely, but the screens can update a few seconds before the API does.
- The served-stations list is only available for trains that are already running (PRIM's estimated-timetable). The first train at a terminus may show *Desserte non communiquée* until it starts its run.
