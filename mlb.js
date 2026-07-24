/* =======================================================================
   MLB Value Calculator
   Data sources:
   - DraftKings draftables (salaries): api.draftkings.com, CORS-open, unofficial.
   - Everything else: MLB Stats API (statsapi.mlb.com), CORS-open, unofficial.
   Draft Group ID must be entered manually — the only endpoint that lists
   today's slates (draftkings.com/lobby/getcontests) has no CORS header, so
   it can't be called from a browser. See "How do I find this?" on the page.
   ======================================================================= */

const MLB_API = 'https://statsapi.mlb.com/api/v1';
const DK_API = 'https://api.draftkings.com';
const SEASON = new Date().getFullYear();

// DraftKings' team abbreviations matched MLB's exactly in testing, but these
// cover the handful of conventions other DK slates/sports sometimes use.
const TEAM_ABBREV_ALIASES = {
  ARI: 'AZ', WAS: 'WSH', KAN: 'KC', SDP: 'SD', SFG: 'SF', TBR: 'TB', CHW: 'CWS'
};

let mlbTeams = null;
let abbrevToTeamId = {};
const rosterCache = {};            // teamId -> [{id, fullName}]
const teamOpsCache = {};           // teamId -> season OPS (number|null)
const pitcherEraCache = {};        // personId -> season ERA (number|null)
const gameStartersCache = {};      // gamePk -> {home, away} pitcher ids
const opponentStarterCache = {};   // teamId -> today's probable starter {id, fullName} | null
const pitcherL4EraCache = {};      // personId -> last-4-starts ERA (number|null)
const teamL7OpsCache = {};         // teamId -> last-7-games OPS (number|null)
const pitcherHandCache = {};       // personId -> 'L'|'R'|null
const batterPlatoonCache = {};     // "personId:vl|vr" -> OPS vs that hand (number|null)

function isoDaysFromNow(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

let rawHitters = [];   // deduped DK draftables, non-pitchers
let rawPitchers = [];  // deduped DK draftables, SP only
let games = [];        // [{id, label}]
let selectedGameIds = new Set();

let hitterResults = [];
let pitcherResults = [];
let hittersSkipped = 0;
let pitchersSkipped = 0;
let hitterSort = { key: 'score', dir: -1 };
let pitcherSort = { key: 'score', dir: -1 };

function $(id) { return document.getElementById(id); }

async function mlbGet(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('MLB API returned ' + res.status);
  return res.json();
}
async function dkGet(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('DraftKings API returned ' + res.status);
  return res.json();
}
async function weatherGet(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Weather API returned ' + res.status);
  return res.json();
}

// Curated brand colors, keyed by MLB team id — no API exposes these, so they're hand-set
// from public team branding. "primary" favors on-page legibility over strict brand-primary.
const TEAM_COLORS = {
  108: { primary: '#BA0021' }, 109: { primary: '#A71930' }, 110: { primary: '#DF4601' },
  111: { primary: '#BD3039' }, 112: { primary: '#0E3386' }, 113: { primary: '#C6011F' },
  114: { primary: '#E31937' }, 115: { primary: '#33006F' }, 116: { primary: '#FA4616' },
  117: { primary: '#EB6E1F' }, 118: { primary: '#004687' }, 119: { primary: '#005A9C' },
  120: { primary: '#AB0003' }, 121: { primary: '#FF5910' }, 133: { primary: '#EFB21E' },
  134: { primary: '#FDB827' }, 135: { primary: '#FFC425' }, 136: { primary: '#005C5C' },
  137: { primary: '#FD5A1E' }, 138: { primary: '#C41E3A' }, 139: { primary: '#F5D130' },
  140: { primary: '#C0111F' }, 141: { primary: '#134A8E' }, 142: { primary: '#D31145' },
  143: { primary: '#E81828' }, 144: { primary: '#CE1141' }, 145: { primary: '#C4CED4' },
  146: { primary: '#00A3E0' }, 147: { primary: '#0C2340' }, 158: { primary: '#B6922E' }
};

function teamLogoUrl(teamId) { return 'https://www.mlbstatic.com/team-logos/' + teamId + '.svg'; }

// Ballpark coordinates for the rain check below, plus a dome/retractable-roof flag so those
// parks never show a rain icon regardless of forecast. ATH and TB are playing at temporary
// venues as of this writing (Sacramento, and a non-domed stand-in) -- worth double-checking
// if either franchise's home situation changes.
const TEAM_VENUES = {
  108: { lat: 33.8003, lon: -117.8827, dome: false }, 109: { lat: 33.4455, lon: -112.0667, dome: true },
  110: { lat: 39.2839, lon: -76.6218, dome: false }, 111: { lat: 42.3467, lon: -71.0972, dome: false },
  112: { lat: 41.9484, lon: -87.6553, dome: false }, 113: { lat: 39.0975, lon: -84.5061, dome: false },
  114: { lat: 41.4962, lon: -81.6852, dome: false }, 115: { lat: 39.7559, lon: -104.9942, dome: false },
  116: { lat: 42.3390, lon: -83.0485, dome: false }, 117: { lat: 29.7573, lon: -95.3555, dome: true },
  118: { lat: 39.0517, lon: -94.4803, dome: false }, 119: { lat: 34.0739, lon: -118.2400, dome: false },
  120: { lat: 38.8730, lon: -77.0074, dome: false }, 121: { lat: 40.7571, lon: -73.8458, dome: false },
  133: { lat: 38.5802, lon: -121.5140, dome: false }, 134: { lat: 40.4469, lon: -80.0057, dome: false },
  135: { lat: 32.7073, lon: -117.1566, dome: false }, 136: { lat: 47.5914, lon: -122.3325, dome: true },
  137: { lat: 37.7786, lon: -122.3893, dome: false }, 138: { lat: 38.6226, lon: -90.1928, dome: false },
  139: { lat: 27.9759, lon: -82.5033, dome: false }, 140: { lat: 32.7473, lon: -97.0842, dome: true },
  141: { lat: 43.6414, lon: -79.3894, dome: true }, 142: { lat: 44.9817, lon: -93.2777, dome: false },
  143: { lat: 39.9061, lon: -75.1665, dome: false }, 144: { lat: 33.8907, lon: -84.4677, dome: false },
  145: { lat: 41.8299, lon: -87.6338, dome: false }, 146: { lat: 25.7781, lon: -80.2196, dome: true },
  147: { lat: 40.8296, lon: -73.9262, dome: false }, 158: { lat: 43.0280, lon: -87.9712, dome: true }
};

const rainCache = {}; // "teamId:startTime" -> boolean

// Rain-icon threshold: >=40% precipitation probability within 2 hours of first pitch.
async function checkRainRisk(homeTeamId, startTimeIso) {
  const venue = TEAM_VENUES[homeTeamId];
  if (!venue || venue.dome || !startTimeIso) return false;
  const key = homeTeamId + ':' + startTimeIso;
  if (rainCache[key] !== undefined) return rainCache[key];
  try {
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + venue.lat + '&longitude=' + venue.lon +
      '&hourly=precipitation_probability&forecast_days=2&timezone=UTC';
    const data = await weatherGet(url);
    const startMs = new Date(startTimeIso).getTime();
    let maxProb = 0;
    (data.hourly.time || []).forEach((t, i) => {
      const diffHours = Math.abs(new Date(t + 'Z').getTime() - startMs) / 3600000;
      if (diffHours <= 2) maxProb = Math.max(maxProb, data.hourly.precipitation_probability[i] || 0);
    });
    const risk = maxProb >= 40;
    rainCache[key] = risk;
    return risk;
  } catch (e) {
    return false;
  }
}

function splitMatchupLabel(label) {
  const parts = (label || '').split(' @ ').map(s => s.trim());
  return parts.length === 2 ? parts : null;
}

// Runs `worker` over `items` with at most `concurrency` in flight at once,
// calling onProgress(done, total) after each completes. Needed because a
// full slate is hundreds of players — sequential awaits would take minutes.
async function runPool(items, concurrency, worker, onProgress) {
  let idx = 0, done = 0;
  const results = new Array(items.length);
  async function lane() {
    while (idx < items.length) {
      const i = idx++;
      try { results[i] = await worker(items[i], i); }
      catch (e) { results[i] = null; }
      done++;
      if (onProgress) onProgress(done, items.length);
    }
  }
  const lanes = Array.from({ length: Math.min(concurrency, items.length) }, lane);
  await Promise.all(lanes);
  return results;
}

function ipToOuts(ipStr) {
  if (ipStr === undefined || ipStr === null) return 0;
  const parts = String(ipStr).split('.');
  const whole = parseInt(parts[0], 10) || 0;
  const thirds = parts[1] ? parseInt(parts[1], 10) : 0;
  return whole * 3 + thirds;
}

function hitterDkPoints(st) {
  const singles = st.hits - st.doubles - st.triples - st.homeRuns;
  return 3 * singles + 5 * st.doubles + 8 * st.triples + 10 * st.homeRuns +
    2 * st.rbi + 2 * st.runs + 2 * st.baseOnBalls + 2 * st.hitByPitch + 5 * st.stolenBases;
}

function pitcherDkPoints(st) {
  const outs = ipToOuts(st.inningsPitched);
  const cg = st.completeGames || 0, sho = st.shutouts || 0;
  const noHitter = (cg > 0 && st.hits === 0) ? 1 : 0;
  return (outs / 3) * 2.25 + 2 * st.strikeOuts + 4 * (st.wins || 0) - 2 * st.earnedRuns -
    0.6 * st.hits - 0.6 * st.baseOnBalls - 0.6 * st.hitByPitch + 2.5 * cg + 2.5 * sho + 5 * noHitter;
}

function sampleStats(values) {
  const v = values.filter(x => x !== null && x !== undefined && !isNaN(x));
  if (!v.length) return { mean: 0, sd: 1 };
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const variance = v.reduce((a, b) => a + (b - mean) * (b - mean), 0) / v.length;
  return { mean, sd: Math.sqrt(variance) || 1 };
}
function z(value, stats) {
  if (value === null || value === undefined || isNaN(value)) return 0;
  return (value - stats.mean) / stats.sd;
}

function normalizeName(s) {
  // Strip combining diacritics (U+0300-U+036F) after NFD decomposition, e.g. "Sanchez" with
  // an accent becomes plain "sanchez", so DraftKings names match MLB roster names either way.
  const combiningRangeStart = String.fromCharCode(768);  // 0x0300
  const combiningRangeEnd = String.fromCharCode(879);    // 0x036F
  const COMBINING_MARKS = new RegExp('[' + combiningRangeStart + '-' + combiningRangeEnd + ']', 'g');
  return s.normalize('NFD').replace(COMBINING_MARKS, '').toLowerCase().trim();
}

async function getMlbTeams() {
  if (mlbTeams) return mlbTeams;
  const data = await mlbGet(MLB_API + '/teams?sportId=1');
  mlbTeams = data.teams;
  abbrevToTeamId = {};
  mlbTeams.forEach(t => { abbrevToTeamId[t.abbreviation] = t.id; });
  return mlbTeams;
}

function resolveTeamId(dkAbbrev) {
  const abbrev = TEAM_ABBREV_ALIASES[dkAbbrev] || dkAbbrev;
  return abbrevToTeamId[abbrev] || null;
}

async function getRoster(teamId) {
  if (rosterCache[teamId]) return rosterCache[teamId];
  const data = await mlbGet(MLB_API + '/teams/' + teamId + '/roster?rosterType=active');
  const roster = (data.roster || []).map(r => ({ id: r.person.id, fullName: r.person.fullName }));
  rosterCache[teamId] = roster;
  return roster;
}

async function matchPlayer(displayName, teamId) {
  const roster = await getRoster(teamId);
  const norm = normalizeName(displayName);
  let p = roster.find(r => normalizeName(r.fullName) === norm);
  if (!p) p = roster.find(r => normalizeName(r.fullName).includes(norm) || norm.includes(normalizeName(r.fullName)));
  return p || null;
}

async function getTeamOps(teamId) {
  if (teamOpsCache[teamId] !== undefined) return teamOpsCache[teamId];
  const data = await mlbGet(MLB_API + '/teams/' + teamId + '/stats?stats=season&group=hitting&season=' + SEASON);
  const opsStr = data.stats && data.stats[0] && data.stats[0].splits[0] && data.stats[0].splits[0].stat.ops;
  const val = opsStr ? parseFloat(opsStr) : null;
  teamOpsCache[teamId] = val;
  return val;
}

async function getPitcherSeasonEra(personId) {
  if (pitcherEraCache[personId] !== undefined) return pitcherEraCache[personId];
  const data = await mlbGet(MLB_API + '/people/' + personId + '/stats?stats=season&group=pitching&season=' + SEASON);
  const splits = data.stats && data.stats[0] && data.stats[0].splits;
  const eraStr = splits && splits[0] && splits[0].stat.era;
  const val = eraStr ? parseFloat(eraStr) : null;
  pitcherEraCache[personId] = val;
  return val;
}

async function getGameStarters(gamePk) {
  if (gameStartersCache[gamePk]) return gameStartersCache[gamePk];
  const box = await mlbGet(MLB_API + '/game/' + gamePk + '/boxscore');
  const result = {
    home: box.teams.home.pitchers && box.teams.home.pitchers[0],
    away: box.teams.away.pitchers && box.teams.away.pitchers[0]
  };
  gameStartersCache[gamePk] = result;
  return result;
}

// DK's competition.name is "AWAY @ HOME" — whichever side isn't the player's own team is the opponent.
function getOpponentAbbrev(dk) {
  if (!dk.competition || !dk.competition.name) return null;
  const parts = dk.competition.name.split(' @ ').map(s => s.trim());
  if (parts.length !== 2) return null;
  const [away, home] = parts;
  if (dk.teamAbbreviation === away) return home;
  if (dk.teamAbbreviation === home) return away;
  return null;
}

async function getTeamProbableStarter(teamId) {
  if (opponentStarterCache[teamId] !== undefined) return opponentStarterCache[teamId];
  const sched = await mlbGet(MLB_API + '/schedule?sportId=1&teamId=' + teamId + '&startDate=' + isoDaysFromNow(0) + '&endDate=' + isoDaysFromNow(2) + '&hydrate=probablePitcher');
  let result = null;
  for (const date of (sched.dates || [])) {
    for (const g of date.games) {
      const isHome = g.teams.home.team.id === teamId;
      const side = isHome ? g.teams.home : g.teams.away;
      if (side.probablePitcher && side.probablePitcher.id) { result = side.probablePitcher; break; }
    }
    if (result) break;
  }
  opponentStarterCache[teamId] = result;
  return result;
}

async function getPitcherLast4Era(personId) {
  if (pitcherL4EraCache[personId] !== undefined) return pitcherL4EraCache[personId];
  const data = await mlbGet(MLB_API + '/people/' + personId + '/stats?stats=gameLog&group=pitching&season=' + SEASON);
  const splits = (data.stats && data.stats[0] && data.stats[0].splits) || [];
  const starts = splits.filter(s => s.stat && s.stat.gamesStarted === 1).slice(-4);
  let er = 0, outs = 0;
  starts.forEach(s => { er += s.stat.earnedRuns; outs += ipToOuts(s.stat.inningsPitched); });
  const era = (starts.length && outs > 0) ? (er * 27) / outs : null;
  pitcherL4EraCache[personId] = era;
  return era;
}

async function getPitcherHand(personId) {
  if (pitcherHandCache[personId] !== undefined) return pitcherHandCache[personId];
  const data = await mlbGet(MLB_API + '/people/' + personId);
  const person = data.people && data.people[0];
  const hand = (person && person.pitchHand && person.pitchHand.code) || null;
  pitcherHandCache[personId] = hand;
  return hand;
}

// sitCodes=vl/vr must be paired with stats=statSplits specifically -- stats=season or
// stats=career silently ignore sitCodes and just return unfiltered totals (verified live).
async function getBatterOpsVsHand(personId, pitcherHand) {
  const sitCode = pitcherHand === 'L' ? 'vl' : 'vr';
  const key = personId + ':' + sitCode;
  if (batterPlatoonCache[key] !== undefined) return batterPlatoonCache[key];

  let result = null;
  try {
    const data = await mlbGet(MLB_API + '/people/' + personId + '/stats?stats=statSplits&group=hitting&sitCodes=' + sitCode + '&season=' + SEASON);
    const stat = data.stats && data.stats[0] && data.stats[0].splits[0] && data.stats[0].splits[0].stat;
    if (stat && stat.atBats >= 15 && stat.ops) {
      result = parseFloat(stat.ops);
    } else {
      // This season's sample against that handedness is too thin to trust -- fall back to career.
      const careerData = await mlbGet(MLB_API + '/people/' + personId + '/stats?stats=careerStatSplits&group=hitting&sitCodes=' + sitCode);
      const careerStat = careerData.stats && careerData.stats[0] && careerData.stats[0].splits[0] && careerData.stats[0].splits[0].stat;
      if (careerStat && careerStat.ops) result = parseFloat(careerStat.ops);
    }
  } catch (e) { result = null; }
  batterPlatoonCache[key] = result;
  return result;
}

async function getTeamL7Ops(teamId) {
  if (teamL7OpsCache[teamId] !== undefined) return teamL7OpsCache[teamId];
  const sched = await mlbGet(MLB_API + '/schedule?sportId=1&teamId=' + teamId + '&startDate=' + isoDaysFromNow(-7) + '&endDate=' + isoDaysFromNow(0));
  const gamesList = [];
  const seen = new Set();
  (sched.dates || []).forEach(date => {
    date.games.forEach(g => {
      if (g.status.abstractGameState === 'Final' && !seen.has(g.gamePk)) { seen.add(g.gamePk); gamesList.push(g); }
    });
  });
  let h = 0, ab = 0, bb = 0, hbp = 0, sf = 0, tb = 0;
  for (const g of gamesList) {
    const box = await mlbGet(MLB_API + '/game/' + g.gamePk + '/boxscore');
    const isHome = g.teams.home.team.id === teamId;
    const bat = (isHome ? box.teams.home : box.teams.away).teamStats.batting;
    h += bat.hits; ab += bat.atBats; bb += bat.baseOnBalls; hbp += bat.hitByPitch; sf += bat.sacFlies; tb += bat.totalBases;
  }
  const obpDen = ab + bb + hbp + sf;
  const ops = (obpDen > 0 && ab > 0) ? ((h + bb + hbp) / obpDen) + (tb / ab) : null;
  teamL7OpsCache[teamId] = ops;
  return ops;
}

/* ------------------------- Slate list (via server.py) ------------------------- */

async function loadSlateList() {
  const select = $('slateSelect');
  const status = $('slateListStatus');
  select.innerHTML = '<option value="">Loading…</option>';
  status.textContent = '';
  try {
    const res = await fetch('/api/slates?sport=MLB');
    if (!res.ok) throw new Error('server returned ' + res.status);
    const data = await res.json();
    if (!data.slates || !data.slates.length) {
      select.innerHTML = '<option value="">No Classic slates found right now</option>';
      status.textContent = 'Nothing on the board yet today — try the manual Draft Group ID option below, or refresh later.';
      return;
    }
    select.innerHTML = '<option value="">Choose a slate…</option>' + data.slates.map(function (s) {
      return '<option value="' + s.draftGroupId + '">' + s.startLabel + ' start — ' +
        s.contestCount + ' contests (ID ' + s.draftGroupId + ')</option>';
    }).join('');
    status.textContent = data.slates.length + ' Classic slate(s) found for today.';
  } catch (err) {
    select.innerHTML = '<option value="">Slate list unavailable</option>';
    status.textContent = 'Could not reach the local slate list. Make sure you started this with "python server.py" ' +
      'and opened it at http://localhost:8000 — not by double-clicking the file. ' +
      'You can still enter a Draft Group ID manually below.';
  }
}

function onSlateSelected() {
  const value = $('slateSelect').value;
  if (value) $('draftGroupId').value = value;
}

/* ---------------------------- Load slate ---------------------------- */

async function loadSlate() {
  const idInput = $('draftGroupId');
  const status = $('loadStatus');
  const btn = $('loadSlateBtn');
  const id = idInput.value.trim();
  if (!id) { status.textContent = 'Enter a Draft Group ID first.'; return; }

  btn.disabled = true;
  status.textContent = 'Fetching salaries…';
  try {
    const [dkData] = await Promise.all([
      dkGet(DK_API + '/draftgroups/v1/draftgroups/' + id + '/draftables'),
      getMlbTeams()
    ]);

    const seen = new Set();
    const deduped = [];
    (dkData.draftables || []).forEach(p => {
      if (seen.has(p.playerDkId)) return;
      seen.add(p.playerDkId);
      deduped.push(p);
    });

    rawPitchers = deduped.filter(p => p.position === 'SP');
    rawHitters = deduped.filter(p => p.position !== 'SP' && p.position !== 'RP' && p.position !== 'P');

    const gameMap = new Map();
    deduped.forEach(p => {
      const c = p.competition;
      if (c && !gameMap.has(c.competitionId)) gameMap.set(c.competitionId, { label: c.name, startTime: c.startTime });
    });
    games = Array.from(gameMap, ([id, info]) => ({ id, label: info.label, startTime: info.startTime }));
    selectedGameIds = new Set(games.map(g => g.id));

    renderGameChips();
    updateScopeStatus();
    $('gamesCard').classList.remove('hidden');
    status.textContent = '✓ Loaded ' + rawHitters.length + ' hitters and ' + rawPitchers.length +
      ' SP-eligible pitchers across ' + games.length + ' games.';
  } catch (err) {
    status.textContent = 'Failed to load slate: ' + err.message + ' — double check the Draft Group ID.';
  } finally {
    btn.disabled = false;
  }
}

function renderGameChips() {
  const grid = $('gamesGrid');
  grid.innerHTML = '';
  games.forEach(g => {
    const parts = splitMatchupLabel(g.label);
    const away = parts ? parts[0] : null;
    const home = parts ? parts[1] : null;
    const awayId = away ? resolveTeamId(away) : null;
    const homeId = home ? resolveTeamId(home) : null;
    const awayColor = (awayId && TEAM_COLORS[awayId]) ? TEAM_COLORS[awayId].primary : '#4fb0c6';
    const homeColor = (homeId && TEAM_COLORS[homeId]) ? TEAM_COLORS[homeId].primary : '#4fb0c6';

    const wrap = document.createElement('label');
    wrap.className = 'game-chip';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'chip-checkbox';
    cb.checked = true;
    cb.addEventListener('change', () => {
      if (cb.checked) selectedGameIds.add(g.id); else selectedGameIds.delete(g.id);
      updateScopeStatus();
    });

    const awaySide = document.createElement('div');
    awaySide.className = 'chip-side chip-away';
    awaySide.style.setProperty('--chip-color', awayColor);
    awaySide.innerHTML = (awayId ? '<img class="chip-logo" src="' + teamLogoUrl(awayId) + '" alt="">' : '') +
      '<span class="chip-abbr">' + (away || '?') + '</span>';

    const homeSide = document.createElement('div');
    homeSide.className = 'chip-side chip-home';
    homeSide.style.setProperty('--chip-color', homeColor);
    homeSide.innerHTML = (homeId ? '<img class="chip-logo" src="' + teamLogoUrl(homeId) + '" alt="">' : '') +
      '<span class="chip-abbr">' + (home || '?') + '</span>';

    wrap.appendChild(cb);
    wrap.appendChild(awaySide);
    wrap.appendChild(homeSide);
    grid.appendChild(wrap);

    if (homeId && g.startTime) {
      checkRainRisk(homeId, g.startTime).then(risk => {
        if (!risk) return;
        const rain = document.createElement('span');
        rain.className = 'chip-rain';
        rain.title = 'Rain possible within ~2 hours of first pitch';
        rain.textContent = '\u{1F327}\u{FE0F}';
        wrap.appendChild(rain);
      });
    }
  });
}

function setAllGames(on) {
  selectedGameIds = new Set(on ? games.map(g => g.id) : []);
  document.querySelectorAll('#gamesGrid input[type="checkbox"]').forEach(cb => { cb.checked = on; });
  updateScopeStatus();
}

function updateScopeStatus() {
  const h = rawHitters.filter(p => p.competition && selectedGameIds.has(p.competition.competitionId)).length;
  const p = rawPitchers.filter(pl => pl.competition && selectedGameIds.has(pl.competition.competitionId)).length;
  const estSeconds = Math.round((h * 1.7 + p * 1.0));
  $('scopeStatus').textContent = h + ' hitters, ' + p + ' SP-eligible pitchers selected — roughly ' + estSeconds + 's to process.';
}

/* ------------------------------ Process ------------------------------ */

async function processHitter(dk) {
  const teamId = resolveTeamId(dk.teamAbbreviation);
  if (!teamId) return null;
  const person = await matchPlayer(dk.displayName, teamId);
  if (!person) return null;

  const data = await mlbGet(MLB_API + '/people/' + person.id + '/stats?stats=gameLog&group=hitting&season=' + SEASON);
  const splits = ((data.stats && data.stats[0] && data.stats[0].splits) || []).slice(-7);
  if (!splits.length) return null;

  let h = 0, ab = 0, bb = 0, hbp = 0, sf = 0, tb = 0, dkPts = 0;
  const oppPitcherIds = new Set();
  for (const s of splits) {
    const st = s.stat;
    h += st.hits; ab += st.atBats; bb += st.baseOnBalls; hbp += st.hitByPitch; sf += st.sacFlies; tb += st.totalBases;
    dkPts += hitterDkPoints(st);
    if (s.game && s.game.gamePk) {
      const starters = await getGameStarters(s.game.gamePk);
      const oppStarter = s.isHome ? starters.away : starters.home;
      if (oppStarter) oppPitcherIds.add(oppStarter);
    }
  }
  const obpDen = ab + bb + hbp + sf;
  const ops = (obpDen > 0 && ab > 0) ? ((h + bb + hbp) / obpDen) + (tb / ab) : null;
  const dkPtsPerGame = dkPts / splits.length;

  let eraSum = 0, eraCount = 0;
  for (const pid of oppPitcherIds) {
    const era = await getPitcherSeasonEra(pid);
    if (era !== null) { eraSum += era; eraCount++; }
  }
  const avgOppEra = eraCount > 0 ? eraSum / eraCount : null;

  // Today's specific matchup — separate from avgOppEra above, and opposite in meaning:
  // avgOppEra is a retrospective skill signal (did they hit against tough pitching?);
  // this is a forward-looking difficulty signal for today specifically.
  let todayOppName = null, todayOppEra = null, platoonHand = null, platoonOps = null;
  const oppAbbrev = getOpponentAbbrev(dk);
  const oppTeamId = oppAbbrev ? resolveTeamId(oppAbbrev) : null;
  if (oppTeamId) {
    const starter = await getTeamProbableStarter(oppTeamId);
    if (starter) {
      todayOppName = starter.fullName;
      todayOppEra = await getPitcherLast4Era(starter.id);
      platoonHand = await getPitcherHand(starter.id);
      if (platoonHand) platoonOps = await getBatterOpsVsHand(person.id, platoonHand);
    }
  }

  return {
    name: dk.displayName, team: dk.teamAbbreviation, teamId: teamId, position: dk.position, salary: dk.salary,
    gamesCounted: splits.length, ops, dkPtsPerGame, avgOppEra, todayOppName, todayOppEra,
    platoonHand, platoonOps,
    valuePer1k: dk.salary > 0 ? dkPtsPerGame / (dk.salary / 1000) : null
  };
}

async function processPitcher(dk) {
  const teamId = resolveTeamId(dk.teamAbbreviation);
  if (!teamId) return null;
  const person = await matchPlayer(dk.displayName, teamId);
  if (!person) return null;

  // DraftKings tags every rotation-capable arm as "SP", not just today's confirmed starter --
  // filter to just today's actual starter here, before doing any of the expensive work below.
  const todayStarter = await getTeamProbableStarter(teamId);
  if (!todayStarter || todayStarter.id !== person.id) return null;

  const data = await mlbGet(MLB_API + '/people/' + person.id + '/stats?stats=gameLog&group=pitching&season=' + SEASON);
  const splits = (data.stats && data.stats[0] && data.stats[0].splits) || [];
  const starts = splits.filter(s => s.stat && s.stat.gamesStarted === 1).slice(-3);
  if (!starts.length) return null;

  let er = 0, outs = 0, dkPts = 0;
  const oppTeamIds = new Set();
  for (const s of starts) {
    er += s.stat.earnedRuns; outs += ipToOuts(s.stat.inningsPitched);
    dkPts += pitcherDkPoints(s.stat);
    if (s.opponent && s.opponent.id) oppTeamIds.add(s.opponent.id);
  }
  const era = outs > 0 ? (er * 27) / outs : null;
  const dkPtsPerGame = dkPts / starts.length;

  let opsSum = 0, opsCount = 0;
  for (const tid of oppTeamIds) {
    const ops = await getTeamOps(tid);
    if (ops !== null) { opsSum += ops; opsCount++; }
  }
  const avgOppOps = opsCount > 0 ? opsSum / opsCount : null;

  // Today's specific matchup — separate from avgOppOps above, and opposite in meaning:
  // avgOppOps is a retrospective skill signal (did they pitch well against strong offenses?);
  // this is a forward-looking difficulty signal for today specifically.
  let todayOppTeam = null, todayOppOps = null;
  const oppAbbrev = getOpponentAbbrev(dk);
  const oppTeamId = oppAbbrev ? resolveTeamId(oppAbbrev) : null;
  if (oppTeamId) {
    todayOppTeam = oppAbbrev;
    todayOppOps = await getTeamL7Ops(oppTeamId);
  }

  return {
    name: dk.displayName, team: dk.teamAbbreviation, teamId: teamId, salary: dk.salary,
    startsCounted: starts.length, era, dkPtsPerGame, avgOppOps, todayOppTeam, todayOppOps,
    valuePer1k: dk.salary > 0 ? dkPtsPerGame / (dk.salary / 1000) : null
  };
}

async function processSlate() {
  const btn = $('processBtn');
  const status = $('processStatus');
  const track = $('progressTrack');
  const fill = $('progressFill');

  const hittersInScope = rawHitters.filter(p => p.competition && selectedGameIds.has(p.competition.competitionId));
  const pitchersInScope = rawPitchers.filter(p => p.competition && selectedGameIds.has(p.competition.competitionId));

  btn.disabled = true;
  track.classList.remove('hidden');
  fill.style.width = '0%';
  const total = hittersInScope.length + pitchersInScope.length;
  let doneCount = 0;
  function bump() { doneCount++; fill.style.width = Math.round((doneCount / total) * 100) + '%'; }

  status.textContent = 'Processing ' + hittersInScope.length + ' hitters…';
  const hitterRaw = await runPool(hittersInScope, 6, processHitter, () => bump());
  hitterResults = hitterRaw.filter(Boolean);
  hittersSkipped = hittersInScope.length - hitterResults.length;

  status.textContent = 'Processing ' + pitchersInScope.length + ' pitchers…';
  const pitcherRaw = await runPool(pitchersInScope, 6, processPitcher, () => bump());
  pitcherResults = pitcherRaw.filter(Boolean);
  pitchersSkipped = pitchersInScope.length - pitcherResults.length;

  scoreHitters();
  scorePitchers();
  renderHitters();
  renderPitchers();
  attachSortHandlers();

  $('advCard').classList.remove('hidden');
  $('hittersSection').classList.remove('hidden');
  $('pitchersSection').classList.remove('hidden');
  $('hittersSkipNote').textContent = hittersSkipped > 0 ?
    hittersSkipped + ' player(s) skipped (name not matched to MLB roster, or no recent games logged).' : '';
  $('pitchersSkipNote').textContent = pitchersSkipped > 0 ?
    pitchersSkipped + ' pitcher(s) skipped — not today\'s confirmed starter for their team (DraftKings tags every rotation arm as "SP", not just who\'s actually pitching today), not matched to an MLB roster, or no starts logged in their last 3 outings. If a team you expect is missing entirely, MLB likely hasn\'t announced their starter yet — try again closer to game time.' : '';

  status.textContent = '✓ Done — ' + hitterResults.length + ' hitters and ' + pitcherResults.length + ' pitchers ranked.';
  track.classList.add('hidden');
  btn.disabled = false;
}

function weights(prefix, keys) {
  const raw = keys.map(k => parseFloat($(prefix + k).value) || 0);
  const sum = raw.reduce((a, b) => a + b, 0) || 1;
  return keys.reduce((acc, k, i) => { acc[k] = raw[i] / sum; return acc; }, {});
}

function scoreHitters() {
  const w = weights('hw', ['Value', 'Ops', 'Sos', 'Matchup', 'Platoon']);
  const valueStats = sampleStats(hitterResults.map(r => r.valuePer1k));
  const opsStats = sampleStats(hitterResults.map(r => r.ops));
  const eraStats = sampleStats(hitterResults.map(r => r.avgOppEra));
  const todayEraStats = sampleStats(hitterResults.map(r => r.todayOppEra));
  const platoonStats = sampleStats(hitterResults.map(r => r.platoonOps));
  hitterResults.forEach(r => {
    // Sos (avgOppEra, retrospective): lower = tougher pitching faced historically = skill signal, boosts score.
    // Matchup (todayOppEra, today only): HIGHER = weaker pitcher today = easier matchup, boosts score.
    // Platoon (platoonOps): this batter's own OPS specifically vs today's starter's throwing hand --
    // higher = this batter historically hits that handedness well, boosts score.
    r.score = w.Value * z(r.valuePer1k, valueStats) + w.Ops * z(r.ops, opsStats) -
      w.Sos * z(r.avgOppEra, eraStats) + w.Matchup * z(r.todayOppEra, todayEraStats) +
      w.Platoon * z(r.platoonOps, platoonStats);
  });
}

function scorePitchers() {
  const w = weights('pw', ['Value', 'Era', 'Sos', 'Matchup']);
  const valueStats = sampleStats(pitcherResults.map(r => r.valuePer1k));
  const eraStats = sampleStats(pitcherResults.map(r => r.era));
  const opsStats = sampleStats(pitcherResults.map(r => r.avgOppOps));
  const todayOpsStats = sampleStats(pitcherResults.map(r => r.todayOppOps));
  pitcherResults.forEach(r => {
    // Sos (avgOppOps, retrospective): higher = tougher offenses faced historically = skill signal, boosts score.
    // Matchup (todayOppOps, today only): HIGHER = hotter offense today = harder matchup, hurts score.
    // Same underlying stat (opponent OPS), opposite sign, because one looks back and one looks forward.
    r.score = w.Value * z(r.valuePer1k, valueStats) - w.Era * z(r.era, eraStats) +
      w.Sos * z(r.avgOppOps, opsStats) - w.Matchup * z(r.todayOppOps, todayOpsStats);
  });
}

/* ------------------------------ Render ------------------------------ */

function fmtNum(x, d) { return (x === null || x === undefined || isNaN(x)) ? '—' : x.toFixed(d); }

function sortRows(rows, sort) {
  const copy = rows.slice();
  copy.sort((a, b) => {
    const av = a[sort.key], bv = b[sort.key];
    if (av === null || av === undefined) return 1;
    if (bv === null || bv === undefined) return -1;
    if (typeof av === 'string') return sort.dir * av.localeCompare(bv);
    return sort.dir * (av - bv);
  });
  return copy;
}

function renderHitters() {
  const search = $('hitterSearch').value.trim().toLowerCase();
  const pos = $('hitterPos').value;
  let rows = hitterResults.filter(r =>
    (!search || r.name.toLowerCase().includes(search)) &&
    (!pos || r.position === pos)
  );
  rows = sortRows(rows, hitterSort);

  const tbody = $('hittersBody');
  tbody.innerHTML = '';
  rows.forEach(r => {
    const tr = document.createElement('tr');
    if (r.teamId && TEAM_COLORS[r.teamId]) tr.style.setProperty('--row-color', TEAM_COLORS[r.teamId].primary);
    tr.innerHTML =
      '<td>' + (r.teamId ? '<img class="row-logo" src="' + teamLogoUrl(r.teamId) + '" alt="">' : '') + '</td>' +
      '<td>' + r.name + '</td>' +
      '<td>' + r.team + '</td>' +
      '<td>' + r.position + '</td>' +
      '<td class="num">$' + r.salary.toLocaleString() + '</td>' +
      '<td class="num">' + fmtNum(r.ops, 3) + '</td>' +
      '<td class="num">' + fmtNum(r.dkPtsPerGame, 1) + '</td>' +
      '<td class="num">' + fmtNum(r.avgOppEra, 2) + '</td>' +
      '<td>' + (r.todayOppName || '—') + '</td>' +
      '<td class="num">' + fmtNum(r.todayOppEra, 2) + '</td>' +
      '<td>' + (r.platoonHand || '—') + '</td>' +
      '<td class="num">' + fmtNum(r.platoonOps, 3) + '</td>' +
      '<td class="num">' + fmtNum(r.valuePer1k, 2) + '</td>' +
      '<td class="num">' + fmtNum(r.score, 2) + '</td>';
    tbody.appendChild(tr);
  });
}

function renderPitchers() {
  const search = $('pitcherSearch').value.trim().toLowerCase();
  let rows = pitcherResults.filter(r => !search || r.name.toLowerCase().includes(search));
  rows = sortRows(rows, pitcherSort);

  const tbody = $('pitchersBody');
  tbody.innerHTML = '';
  rows.forEach(r => {
    const tr = document.createElement('tr');
    if (r.teamId && TEAM_COLORS[r.teamId]) tr.style.setProperty('--row-color', TEAM_COLORS[r.teamId].primary);
    tr.innerHTML =
      '<td>' + (r.teamId ? '<img class="row-logo" src="' + teamLogoUrl(r.teamId) + '" alt="">' : '') + '</td>' +
      '<td>' + r.name + '</td>' +
      '<td>' + r.team + '</td>' +
      '<td class="num">$' + r.salary.toLocaleString() + '</td>' +
      '<td class="num">' + fmtNum(r.era, 2) + '</td>' +
      '<td class="num">' + fmtNum(r.dkPtsPerGame, 1) + '</td>' +
      '<td class="num">' + fmtNum(r.avgOppOps, 3) + '</td>' +
      '<td>' + (r.todayOppTeam || '—') + '</td>' +
      '<td class="num">' + fmtNum(r.todayOppOps, 3) + '</td>' +
      '<td class="num">' + fmtNum(r.valuePer1k, 2) + '</td>' +
      '<td class="num">' + fmtNum(r.score, 2) + '</td>';
    tbody.appendChild(tr);
  });
}

loadSlateList();

function attachSortHandlers() {
  document.querySelectorAll('#hittersTable th[data-key]').forEach(th => {
    th.addEventListener('click', () => {
      const key = th.dataset.key;
      hitterSort.dir = (hitterSort.key === key) ? -hitterSort.dir : -1;
      hitterSort.key = key;
      renderHitters();
    });
  });
  document.querySelectorAll('#pitchersTable th[data-key]').forEach(th => {
    th.addEventListener('click', () => {
      const key = th.dataset.key;
      pitcherSort.dir = (pitcherSort.key === key) ? -pitcherSort.dir : -1;
      pitcherSort.key = key;
      renderPitchers();
    });
  });
}
