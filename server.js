// Ricochet server. Authoritative physics, bots, parallel rooms of up to 30 players.
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const SIZE = 3000;          // square arena
const R = 18;               // ball radius
const MAX_HUMANS = 30;      // per room; extra players start a new room
const TARGET_POP = 20;      // bots fill the room up to this many total
const HZ = 30, DT = 1 / HZ;
const BASE = 460, BOT_BASE = 230, MINS = 110, ACCEL = 6, BOUNCE_GAIN = 22; // no max speed
const TURN_FALLOFF = 1800;  // higher = tighter turns at high speed for players (was 1200)
const BRAKE = 0.8;          // each space tap keeps 80% of speed
const HAZ_R = 70, HAZ_V = 90; // yellow hazard balls: radius, speed
const BUMPERS = 24;        // grey circles per room
const WIN_RATIO = 1.15;     // must be 15% faster to shatter someone

const rooms = [];

// ---------- stats: kept in memory; a collector script on your own PC pulls it and saves it to files ----------
const STATS_KEY = process.env.STATS_KEY || '';   // set this in Render's Environment tab; with no key, /stats is off
const startedAt = Date.now();
const stats = { joins: 0, deaths: 0, leaves: 0, peakOnline: 0 };
const log = []; let logSeq = 0;                  // last 5000 events, each with a rising number n
function logEv(type, data) { log.push(Object.assign({ n: ++logSeq, t: Date.now(), type }, data)); if (log.length > 5000) log.shift(); }

// ---------- local saving (the Pi): set DATA_DIR and everything is saved there instead of GitHub ----------
const DATA_DIR = process.env.DATA_DIR || '';
const DAYS_DIR = path.join(DATA_DIR, 'data'), LB_FILE = path.join(DATA_DIR, 'leaderboard.json');
if (DATA_DIR) fs.mkdirSync(DAYS_DIR, { recursive: true });

// ---------- save stats to a private GitHub data repo (so they survive restarts and you never have to run anything) ----------
const GH_TOKEN = process.env.GH_TOKEN || '', GH_REPO = process.env.GH_REPO || '';   // GH_REPO looks like  yourname/ricochet-data
const GH_API = process.env.GH_API || 'https://api.github.com';
const GH_EVERY_MS = DATA_DIR ? 60000 : (Number(process.env.GH_EVERY_MIN) || 10) * 60000;
let flushedSeq = 0, lastSnap = 0, inflight = null;
function ghFlush() { if (!inflight) inflight = doFlush().finally(() => { inflight = null; }); return inflight; }
async function doFlush() {
  if (DATA_DIR) return localFlush();
  if (!GH_TOKEN || !GH_REPO || typeof fetch !== 'function') return;
  const now = Date.now(), fresh = log.filter(e => e.n > flushedSeq);
  if (!fresh.length && now - lastSnap < 3600000) return;       // nothing new: only write a snapshot once an hour
  const lines = fresh.map(e => JSON.stringify(e));
  lines.push(JSON.stringify({ type: 'snap', t: now, startedAt, online: rooms.reduce((n, r) => n + humans(r), 0), rooms: rooms.length, ...stats }));
  const hdr = { Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'ricochet-stats', 'X-GitHub-Api-Version': '2022-11-28' };
  try {
    let file = `data/${new Date(now).toISOString().slice(0, 10)}.jsonl`, sha, old = '';
    let g = await fetch(`${GH_API}/repos/${GH_REPO}/contents/${file}`, { headers: hdr });
    if (g.status === 200) {
      const j = await g.json();
      if (j.size > 800000 || j.encoding !== 'base64') file = file.replace('.jsonl', `-${now}.jsonl`);   // big day: start a new file
      else { sha = j.sha; old = Buffer.from(j.content, 'base64').toString('utf8'); }
    } else if (g.status !== 404) throw new Error('GET ' + g.status);
    const body = { message: 'stats ' + new Date(now).toISOString(), content: Buffer.from(old + lines.join('\n') + '\n').toString('base64') };
    if (sha) body.sha = sha;
    const p = await fetch(`${GH_API}/repos/${GH_REPO}/contents/${file}`, { method: 'PUT', headers: { ...hdr, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!p.ok) throw new Error('PUT ' + p.status);
    if (fresh.length) flushedSeq = fresh[fresh.length - 1].n;
    lastSnap = now;
  } catch (e) { console.log('stats save failed (will retry):', e.message); }   // events stay queued until it works
}

function localFlush() {
  const now = Date.now(), fresh = log.filter(e => e.n > flushedSeq), snap = now - lastSnap >= 3600000;
  if (!fresh.length && !snap) return;
  const lines = fresh.map(e => JSON.stringify(e));
  if (snap) lines.push(JSON.stringify({ type: 'snap', t: now, startedAt, online: rooms.reduce((n, r) => n + humans(r), 0), rooms: rooms.length, ...stats }));
  try {
    // the leading newline keeps a line cut off by a power failure (or copied from GitHub) apart from new ones
    fs.appendFileSync(path.join(DAYS_DIR, new Date(now).toISOString().slice(0, 10) + '.jsonl'), '\n' + lines.join('\n') + '\n');
    if (fresh.length) flushedSeq = fresh[fresh.length - 1].n;
    if (snap) lastSnap = now;
  } catch (e) { console.log('stats save failed (will retry):', e.message); }
}

// ---------- the private stats page ----------
const dayFiles = () => fs.readdirSync(DAYS_DIR).filter(f => f.endsWith('.jsonl')).sort();
const esc = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
async function statsPage(res, key) {
  localFlush();
  let joins = 0; const names = new Set(), bots = {}, recent = [];
  const round = e => { recent.push(e); if (recent.length > 100) recent.shift(); };
  for (const f of dayFiles()) {
    const rl = require('readline').createInterface({ input: fs.createReadStream(path.join(DAYS_DIR, f)), crlfDelay: Infinity });
    for await (const line of rl) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'join') { joins++; names.add(e.name); }
      else if (e.type === 'death' && !e.bot) round(e);
      else if (e.type === 'leave' && e.alive) round(e);
      else if (e.type === 'death') { const b = bots[e.name] || (bots[e.name] = { n: 0, time: 0, kills: 0 }); b.n++; b.time += e.survived; b.kills += e.kills; }
    }
  }
  const table = (head, rows) => '<table><tr>' + head.map(h => '<th>' + h + '</th>').join('') + '</tr>' + rows.map(r => '<tr>' + r.map(c => '<td>' + esc(c) + '</td>').join('') + '</tr>').join('') + '</table>';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>Ricochet stats</title><style>body{font-family:sans-serif;margin:20px}td,th{border:1px solid #ccc;padding:4px 10px;text-align:left}table{border-collapse:collapse}</style>' +
    '<h2>Players</h2><p>Online now: ' + rooms.reduce((n, r) => n + humans(r), 0) + '<br>Total joins: ' + joins + '<br>Different names: ' + names.size + '</p>' +
    '<p><a href="stats/download?key=' + encodeURIComponent(key) + '">Download all raw data</a></p>' +
    '<h2>Last 100 player rounds</h2>' + table(['When (Central)', 'Name', 'Seconds', 'Kills', 'Ended by'],
      recent.reverse().map(e => [new Date(e.t).toLocaleString('en-US', { timeZone: 'America/Chicago' }), e.name, e.survived, e.kills, e.type === 'leave' ? 'left the game' : e.killer || 'hazard'])) +
    '<h2>Named bots</h2>' + table(['Bot', 'Rounds', 'Average seconds', 'Average kills'],
      Object.entries(bots).map(([n, b]) => [n, b.n, Math.round(b.time / b.n), (b.kills / b.n).toFixed(1)])));
}
function statsDownload(res) {
  localFlush();
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Content-Disposition': 'attachment; filename="ricochet-stats.jsonl"', 'Cache-Control': 'no-store' });
  for (const f of dayFiles()) res.write(fs.readFileSync(path.join(DAYS_DIR, f)));
  res.end();
}

// ---------- all-time leaderboard (top 10 single rounds by kills, top 10 by time) ----------
// kept in memory and saved to leaderboard.json in the same GitHub data repo, so it survives Render restarts
const LB_N = 10;
let lb = { kills: [], time: [] }, lbDirty = false, lbSha = null, lbLoaded = !DATA_DIR && !(GH_TOKEN && GH_REPO);
const cmpKills = (a, b) => b.kills - a.kills || b.survived - a.survived;
const cmpTime = (a, b) => b.survived - a.survived || b.kills - a.kills;
function lbIns(list, e, cmp) {
  if (list.some(x => x.t === e.t && x.name === e.name && x.kills === e.kills && x.survived === e.survived)) return false;   // already there
  if (list.length >= LB_N && cmp(e, list[list.length - 1]) >= 0) return false;
  list.push(e); list.sort(cmp); list.length = Math.min(list.length, LB_N); return true;
}
function lbAdd(name, survived, kills) {   // call once per finished round of a real player
  const e = { name, survived, kills, t: Date.now() };
  const a = kills > 0 && lbIns(lb.kills, e, cmpKills), b = survived > 0 && lbIns(lb.time, e, cmpTime);
  if (a || b) lbDirty = true;
}
const lbHdr = () => ({ Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'ricochet-stats', 'X-GitHub-Api-Version': '2022-11-28' });
async function lbLoad() {
  if (DATA_DIR) {
    try {
      const d = JSON.parse(fs.readFileSync(LB_FILE, 'utf8'));
      for (const e of d.kills || []) lbIns(lb.kills, e, cmpKills);
      for (const e of d.time || []) lbIns(lb.time, e, cmpTime);
      lbLoaded = true;
    } catch (e) {
      if (e.code === 'ENOENT') lbLoaded = true;   // no file yet
      else { console.log('leaderboard load failed (will retry):', e.message); setTimeout(lbLoad, 30000); }
    }
    return;
  }
  if (lbLoaded || !GH_TOKEN || !GH_REPO || typeof fetch !== 'function') return;
  try {
    const g = await fetch(`${GH_API}/repos/${GH_REPO}/contents/leaderboard.json`, { headers: lbHdr() });
    if (g.status === 200) {
      const j = await g.json(); lbSha = j.sha;
      const d = JSON.parse(Buffer.from(j.content, 'base64').toString('utf8'));
      for (const e of d.kills || []) lbIns(lb.kills, e, cmpKills);
      for (const e of d.time || []) lbIns(lb.time, e, cmpTime);
    } else if (g.status !== 404) throw new Error('GET ' + g.status);
    lbLoaded = true;
  } catch (e) { console.log('leaderboard load failed (will retry):', e.message); setTimeout(lbLoad, 30000); }
}
async function lbSave() {
  if (DATA_DIR) {
    if (!lbDirty || !lbLoaded) return;
    try {   // write a temp file then rename, so a power cut can't leave half a leaderboard
      fs.writeFileSync(LB_FILE + '.tmp', JSON.stringify(lb, null, 1));
      fs.renameSync(LB_FILE + '.tmp', LB_FILE);
      lbDirty = false;
    } catch (e) { console.log('leaderboard save failed (will retry):', e.message); }
    return;
  }
  if (!lbDirty || !lbLoaded || !GH_TOKEN || !GH_REPO || typeof fetch !== 'function') return;
  lbDirty = false;
  try {
    const body = { message: 'leaderboard ' + new Date().toISOString(), content: Buffer.from(JSON.stringify(lb, null, 1)).toString('base64') };
    if (lbSha) body.sha = lbSha;
    const p = await fetch(`${GH_API}/repos/${GH_REPO}/contents/leaderboard.json`, { method: 'PUT', headers: { ...lbHdr(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!p.ok) { if (p.status === 409 || p.status === 422) { lbLoaded = false; lbLoad(); } throw new Error('PUT ' + p.status); }
    lbSha = (await p.json()).content.sha;
  } catch (e) { lbDirty = true; console.log('leaderboard save failed (will retry):', e.message); }
}
let nextId = 1;

const angdiff = (a, b) => Math.atan2(Math.sin(b - a), Math.cos(b - a));
const CORE_NAMES = 'jerry linda harold doris walter betty gerald edna arthur margaret frank dorothy albert helen eugene gladys norman shirley clarence mildred howard ethel leonard irene herbert thelma melvin bernice stanley marjorie milton florence harvey hazel vernon loretta lloyd wilma chester lucille sheldon agnes bernard edith cecil beatrice ralph myrtle earl phyllis wendell geraldine floyd maxine virgil rosalie otis opal burt gertrude nelson mabel russell pauline clifford ida elmer viola herman ruth lester elsie murray dolores wallace nora percy estelle gordon vera june dale joan lyle marian sid carl nancy'.split(' '); // curated, all clean
// larger bank of old-timey first names, nicknames and grandparent words; merged with the core list (duplicates removed)
const MORE_NAMES = `james john robert michael william david richard charles joseph thomas donald ronald kenneth george paul edward raymond roger dennis larry jerome gene don ron ken jim bob bill tom joe jack harry henry fred ted ray roy lou al art ed ernie eddie johnny bobby billy jimmy tommy ronnie donnie danny barry gary terry perry marvin morris maurice leroy leon lewis louis lawrence lyndon curtis clyde clifton clinton cliff wilbur willard winston woodrow elwood elbert ellis emmett ernest everett felix forrest francis gilbert glenn gus guy homer horace hubert hugh irving isaac ivan jacob jasper jesse joel julius karl kermit lamar lonnie luther mack marion marshall martin mason maynard merle morgan mortimer nathan ned neil newton nolan oscar otto owen patrick pete peter philip quincy randall reginald rex rodney roland rufus rupert sam samuel silas sylvester theodore thurman tobias tony travis troy truman tyrone wade walt warren wayne wesley wilfred willie wilson zeke abe abner alfred alvin amos andy archie barney basil benny bert bertram boyd bruce buck bud buddy burl byron calvin carroll chuck claude clay clem colin dewey dexter dwight dudley eli elias elliott emil emory erwin fletcher garland garrett gideon grover harlan harley harris hiram hollis horton hoyt ira jed jules
alice ann anna annie anita arlene audrey beverly bonnie brenda carol carolyn carrie catherine charlotte cheryl christine clara claire connie constance cora darlene deborah delores denise diane dixie dora eileen eleanor elaine eliza ella ellen eloise elva emily emma erma esther eunice eva evelyn fern flora frances freda genevieve georgia gloria grace gwen hattie hilda inez jackie jane janie jessie josephine joyce juanita judith judy julia kathleen kathryn katie kay lana laura lois lola lorraine lottie louise lucy lydia mae marcia margie maria marilyn marlene martha marva mary maureen mavis minnie miriam molly muriel naomi nellie nettie nina norma olga olive pamela pat patsy patty pearl peggy penny polly rita roberta robin rosa rose rosemary roxie ruby sadie sally sara sarah sophie stella sue sylvia tillie velma verna veronica virginia vivian willa winifred yvonne zelda zola
nana papa grandpa granny gramps pops meemaw pawpaw`.split(/\s+/).filter(Boolean);
const NAMES = [...new Set(CORE_NAMES.concat(MORE_NAMES))];
const RESERVED = ['otis', 'nancy', 'jerry', 'wanda', 'lucille'];   // fixed names for skilled bots (see PLAN Task 2) — the generator must never output these
const SKILLED = { otis: 0.76, nancy: 0.64, jerry: 0.70, wanda: 0.84, lucille: 1.0 };   // skilled bots: name -> skill score (lucille best)
// "typed-in by a real old person" bot-name generator built on the NAMES bases
const PREFIXES = ['Iam', 'Mr', 'Mrs', 'The', 'Old', 'Big', 'Papa', 'Grandpa', 'Gramps', 'Granny', 'Nana', 'Uncle', 'Aunt', 'Dr', 'Doc', 'Miss', 'Ms', 'Sir', 'Lady', 'Little', 'Lil', 'Just', 'Its', 'Hey', 'Capt', 'Coach', 'Sgt', 'Rev', 'Judge', 'Pop', 'Ol', 'Real', 'Mighty', 'Young', 'Sweet', 'Happy', 'Lucky', 'Retired'];
const SUFFIX_WORDS = ['Jr', 'Sr', 'III', 'II', 'Man', 'Boy', 'Gal', 'Pa', 'Ma', 'Vet', 'Fish', 'Golf', 'Bingo', 'Fan'];
const MIDDLES = ['Jo', 'Lou', 'Sue', 'Ann', 'Mae', 'Bob', 'Ray', 'Joe', 'Jean', 'Lee', 'Beth', 'May', 'Dean', 'Earl'];   // "EdnaMae", "BettyLou"
const STATES = ['TX', 'FL', 'OH', 'MO', 'NY', 'CA', 'IL', 'AZ', 'MI', 'PA', 'KY', 'TN', 'GA', 'NC'];
const rnd = n => Math.floor(Math.random() * n), pick = a => a[rnd(a.length)];
function botName(room) {
  const used = new Set([...room.players.values()].map(p => p.name));
  const num = () => {                                             // number suffixes, the way old people pick them
    const k = Math.random();
    const n = k < 0.30 ? String(40 + rnd(60))                     // age-like: "harold72"
            : k < 0.50 ? String(30 + rnd(36))                     // 2-digit birth year: "edith38"
            : k < 0.62 ? String(1930 + rnd(36))                   // full birth year: "walter1941"
            : k < 0.70 ? pick(['1', '2', '3', '7', '11', '12', '21', '77', '99', '00', '01', '123'])
            : String(rnd(1000));                                  // 1-3 random digits: "larry42"
    return ['69', '420', '666'].includes(n) ? '47' : n;
  };
  for (let t = 0; t < 150; t++) {
    const base = pick(NAMES);
    if (RESERVED.includes(base)) continue;                        // skip bases reserved for skilled bots
    const m = Math.random(), mode = m < 0.55 ? 'title' : m < 0.80 ? 'lower' : m < 0.95 ? 'upper' : 'mixed';
    let body = mode === 'lower' ? base : mode === 'upper' ? base.toUpperCase() : base[0].toUpperCase() + base.slice(1);
    if (mode === 'mixed') body = body[0] + body.slice(1).split('').map(c => Math.random() < 0.3 ? c.toUpperCase() : c).join('');   // "MaRtha"
    const W = w => mode === 'lower' ? w.toLowerCase() : mode === 'upper' ? w.toUpperCase() : w;   // decoration words follow the same typing style
    const initial = () => Math.random() < 0.5 ? pick(NAMES)[0].toUpperCase() : String.fromCharCode(65 + rnd(26));
    let pre = '', suf = '';
    const d = Math.random();
    if (d < 0.36) { /* nothing is the most common single outcome */ }
    else if (d < 0.56) suf = num();                               // "harold72"
    else if (d < 0.64) suf = initial();                           // "MarthM", "BobK"
    else if (d < 0.78) { pre = W(pick(PREFIXES)); if (Math.random() < 0.3) suf = num(); }   // "IamBob47", "MrWalter", "GrampsEarl"
    else if (d < 0.84) suf = W(pick(SUFFIX_WORDS));               // "HaroldJr", "frankgolf"
    else if (d < 0.89) suf = W(pick(MIDDLES)) + (Math.random() < 0.25 ? num() : '');        // "EdnaMae", "BettyLou", "JimBob"
    else if (d < 0.92) suf = W(pick(STATES));                     // "WalterTX"
    else if (d < 0.96) suf = pick(['_', '_', '-']) + (Math.random() < 0.5 ? num() : initial());   // "harold_72", "Martha-K"
    else if (d < 0.98 && body.length >= 4) body = Math.random() < 0.5 ? body + body.slice(-1) : body[0] + body[2] + body[1] + body.slice(3);   // typo: "Marthaa", "Mratha"
    else suf = num() + pick(['x', 'xx', 'z']);                    // "bob52xx"
    if (pre && pre.toLowerCase() === base) continue;              // no "PapaPapa"
    let name = pre + body + suf;
    if (name.length > 14) {                                       // truncate the base so the decoration still fits (keep >= 2 letters)
      const cut = body.length - (name.length - 14);
      if (cut < 2) continue;
      name = pre + body.slice(0, cut) + suf;
    }
    if (name.length > 14 || isBad(name)) continue;                // safety net
    if (used.has(name) || RESERVED.includes(name.toLowerCase())) continue;
    return name;
  }
  // graceful fallback after many failed tries: plain unused name, like the old logic
  const free = NAMES.filter(n => !used.has(n) && !RESERVED.includes(n));
  const pool = free.length ? free : NAMES.filter(n => !RESERVED.includes(n));
  return pool[Math.floor(Math.random() * pool.length)];
}
function pickName(room) { return botName(room); }                 // every regular bot uses the generator

const BAD_SUB = 'fuck shit bitch cunt pussy penis vagina whore slut nigg fagg retard rapist nazi hitler porn cock twat wank bastard dildo blowjob boob nipple jizz molest pedo genital testicle scrotum clitoris orgasm erotic horny masturbat cumshot asshole'.split(' ');   // blocked anywhere in a name
const BAD_TOK = new Set('ass arse anus anal tit tits cum sex sexy rape dick dik fag dyke kkk hoe thot coon spic kike chink gook nig nude nudes'.split(' ')); // blocked as a whole word
function isBad(name) {
  const leet = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '_': ' ', '-': ' ' };
  const norm = name.toLowerCase().replace(/[01345786_\-]/g, c => leet[c] || '').replace(/[^a-z ]/g, '');
  return BAD_SUB.some(w => norm.replace(/ /g, '').includes(w)) || norm.split(' ').some(t => BAD_TOK.has(t));
}
function cleanName(raw) {
  const name = String(raw || '').replace(/[^A-Za-z0-9 _\-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
  if (!name) return { name: '', bad: false };
  return isBad(name) ? { name: '', bad: true } : { name, bad: false };
}
const humans = r => [...r.players.values()].filter(p => !p.bot).length;

function makeRoom() {
  const bumpers = [];
  for (let tries = 0; bumpers.length < BUMPERS && tries < 4000; tries++) {
    const r = 45 + Math.random() * 30;
    const x = 300 + Math.random() * (SIZE - 600), y = 300 + Math.random() * (SIZE - 600);
    if (bumpers.every(b => Math.hypot(b.x - x, b.y - y) > b.r + r + 220))
      bumpers.push({ x: Math.round(x), y: Math.round(y), r: Math.round(r) });
  }
  const hazards = [];
  for (let i = 0; i < 3; i++) {
    const a = Math.random() * 6.283;
    hazards.push({ x: 400 + Math.random() * (SIZE - 800), y: 400 + Math.random() * (SIZE - 800), vx: Math.cos(a) * HAZ_V, vy: Math.sin(a) * HAZ_V });
  }
  const room = { players: new Map(), bumpers, hazards, ev: [] };
  rooms.push(room);
  // seed the five skilled bots FIRST: balanceBots removes last-added bots when shrinking,
  // so inserting them first makes the skilled ones the last to go
  for (const name of Object.keys(SKILLED)) spawn(room, addPlayer(room, { bot: true, skilled: true, sk: SKILLED[name], name }));
  return room;
}

function spawn(room, p) {
  for (let i = 0; i < 40; i++) {
    const x = 150 + Math.random() * (SIZE - 300), y = 150 + Math.random() * (SIZE - 300);
    const clear = room.bumpers.every(b => Math.hypot(b.x - x, b.y - y) > b.r + 120) &&
      room.hazards.every(z => Math.hypot(z.x - x, z.y - y) > HAZ_R + 200) &&
      [...room.players.values()].every(o => o === p || !o.alive || Math.hypot(o.x - x, o.y - y) > 250);
    if (clear || i === 39) { p.x = x; p.y = y; break; }
  }
  p.a = Math.random() * Math.PI * 2; p.s = p.bot ? BOT_BASE : BASE; p.t = 0; p.alive = true; p.want = null; p.kills = 0; p.lastB = -1;
  p.humanKills = 0; p.botKills = 0; p.bounces = 0; p.brakes = 0; p.maxSpeed = p.s;   // per-life stats for the report
}

function addPlayer(room, props) {
  const p = Object.assign({ id: nextId++, name: 'Player', bot: false, ws: null, alive: false,
    x: 0, y: 0, a: 0, s: BASE, t: 0, want: null, kills: 0, lastB: -1, lastBrake: 0, respawnAt: 0,
    ai: { next: 0, b: null, until: 0, side: 1, tgt: null, chaseSince: 0, cruiseUntil: 0, dropUntil: 0 } }, props);
  room.players.set(p.id, p);
  return p;
}

function reflect(room, p, nx, ny, gain = true) {
  const vx = Math.cos(p.a) * p.s, vy = Math.sin(p.a) * p.s;
  const dot = vx * nx + vy * ny;
  if (dot >= 0) return;
  const rx = vx - 2 * dot * nx, ry = vy - 2 * dot * ny;
  p.a = Math.atan2(ry, rx);
  if (gain) { // only bumpers and balls add speed and sparks; walls just redirect
    p.s += BOUNCE_GAIN; p.bounces++;
    room.ev.push([0, Math.round(p.x), Math.round(p.y), p.id]);
  } else room.ev.push([2, Math.round(p.x), Math.round(p.y), p.id]); // wall: sound only
}

function kill(room, victim, killer, hz) {
  if (!victim.alive) return;
  victim.alive = false;
  if (killer) { killer.kills++; if (victim.bot) killer.botKills++; else killer.humanKills++; }
  if (killer && killer.skilled) { killer.ai.cruiseUntil = Date.now() + 3000 + Math.random() * 1500; killer.ai.tgt = null; }   // skilled bots cruise ~4s after a kill
  const killerType = !killer ? 'hazard' : !killer.bot ? 'player' : killer.skilled ? 'named bot' : 'filler bot';
  if (!victim.bot) { stats.deaths++; lbAdd(victim.name, Math.floor(victim.t), victim.kills); }
  if (!victim.bot || victim.skilled) {   // real players and the five named bots are logged (random filler bots are not)
    logEv('death', { name: victim.name, bot: victim.bot, survived: Math.floor(victim.t), kills: victim.kills,
      humanKills: victim.humanKills, botKills: victim.botKills, maxSpeed: Math.round(victim.maxSpeed), bounces: victim.bounces, brakes: victim.brakes,
      killer: killer ? killer.name : null, killerType, by: killer ? (killer.bot ? 'bot' : 'player') : 'hazard' });
  }
  room.ev.push([1, Math.round(victim.x), Math.round(victim.y), victim.id, killer ? killer.id : 0]);
  if (victim.ws && victim.ws.readyState === 1)
    victim.ws.send(JSON.stringify({ k: 'd', t: Math.floor(victim.t), by: killer ? killer.name : 'a hazard',
      kc: victim.kills, kid: killer ? killer.id : null, hz: hz === undefined ? null : hz }));
  if (victim.bot) victim.respawnAt = Date.now() + 1500;
}

function botThink(room, p) {
  const now = Date.now();
  if (now < p.ai.next) return;                 // react every ~0.1-0.2s, like a person
  p.ai.next = now + 220 + Math.random() * 250;
  const look = Math.max(300, p.s * 0.7);
  const lx = p.x + Math.cos(p.a) * look, ly = p.y + Math.sin(p.a) * look;
  let want = null;
  const hzd = Math.random() < 0.8 ? room.hazards.find(z => Math.hypot(z.x - lx, z.y - ly) < HAZ_R + 100 || Math.hypot(z.x - p.x, z.y - p.y) < HAZ_R + 120) : null;
  if (hzd) {                                   // dodge yellow hazards
    want = Math.atan2(p.y - hzd.y, p.x - hzd.x);
    if (Math.abs(angdiff(p.a, want)) > 1.3 && Math.random() < 0.4) { p.s = Math.max(MINS, p.s * BRAKE); p.brakes++; }
  } else {
    let best = null, bd = 320;
    for (const o of room.players.values()) {
      if (o === p || !o.alive) continue;
      const d = Math.hypot(o.x - p.x, o.y - p.y);
      if (d < bd) { bd = d; best = o; }
    }
    if (best) {
      const ang = Math.atan2(best.y - p.y, best.x - p.x);
      if (best.s > p.s * 1.1 && bd < 300 && Math.random() < 0.6) {      // flee a faster ball
        want = ang + Math.PI;
        if (Math.random() < 0.15) { p.s = Math.max(MINS, p.s * BRAKE); p.brakes++; }
      } else if (p.s > best.s * 1.35 && Math.random() < 0.35) want = ang + (Math.random() - 0.5) * 0.8; // sometimes chase a much slower ball
    }
  }
  if (want === null) want = grazeWant(room, p, now, 0.6);   // otherwise go bounce off bumpers to build speed
  p.want = want;
}

// pick a bumper and the angle to graze it; aim = how far off the bounce line (smaller = tighter)
function grazeWant(room, p, now, aim) {
  let b = p.ai.b;
  if (!b || now > p.ai.until || Math.hypot(b.x - p.x, b.y - p.y) < b.r + R + 40) {
    let bestScore = Infinity;
    for (const c of room.bumpers) {
      if (c === p.ai.b) continue;
      const sc = Math.hypot(c.x - p.x, c.y - p.y) + 500 * Math.abs(angdiff(p.a, Math.atan2(c.y - p.y, c.x - p.x))) + Math.random() * 300;
      if (sc < bestScore) { bestScore = sc; b = c; }
    }
    p.ai.b = b; p.ai.until = now + 3000; p.ai.side = Math.random() < 0.5 ? -1 : 1;
  }
  if (!b) return null;
  const dist = Math.max(b.r, Math.hypot(b.x - p.x, b.y - p.y));
  return Math.atan2(b.y - p.y, b.x - p.x) + Math.asin(Math.min(1, b.r * aim / dist)) * p.ai.side;
}

// graze bumpers for speed (skilled version): never re-target the bumper just hit (it gives no boost),
// and swing past on whichever side needs the smaller turn
function grazeSkilled(room, p, now, aim) {
  let b = p.ai.b;
  const last = room.bumpers[p.lastB];
  if (!b || b === last || now > p.ai.until || Math.hypot(b.x - p.x, b.y - p.y) < b.r + R + 40) {
    let bestScore = Infinity, pick = null;
    for (const c of room.bumpers) {
      if (c === p.ai.b || c === last) continue;
      const d = Math.hypot(c.x - p.x, c.y - p.y);
      if (d < c.r + R + 60) continue;
      const sc = d + 500 * Math.abs(angdiff(p.a, Math.atan2(c.y - p.y, c.x - p.x))) + Math.random() * 200;
      if (sc < bestScore) { bestScore = sc; pick = c; }
    }
    b = pick || b;
    p.ai.b = b; p.ai.until = now + 2500;
    if (b) p.ai.side = angdiff(Math.atan2(b.y - p.y, b.x - p.x), p.a) >= 0 ? 1 : -1;
  }
  if (!b) return null;
  const dist = Math.max(b.r, Math.hypot(b.x - p.x, b.y - p.y));
  return Math.atan2(b.y - p.y, b.x - p.x) + Math.asin(Math.min(1, b.r * aim / dist)) * p.ai.side;
}

// skilled bots: same physics, same starting speed, only better decisions. Every edge scales with p.sk via q (lucille 1.0 is the top),
// so the strongest bot stands out over time without any hidden bonus.
function skilledThink(room, p) {
  const now = Date.now(), ai = p.ai, q = (p.sk - 0.6) / 0.4;           // q: 0.15 (weakest skilled bot) .. 1.0 (lucille)
  if (now < ai.next) return;
  ai.next = now + (100 + Math.random() * 160) * (1.3 - 0.5 * q);      // human-ish reaction, a bit quicker than normal bots (they use 220-470ms)
  let want = null;

  // 1) hazards: predict where each slow yellow ball will be when we get there, then swing around the side of it
  const look = Math.max(340 + 60 * q, p.s * (0.8 + 0.15 * q)), hm = 80 + 80 * q;               // lookahead and safety margin grow with skill
  let hz = null, hzClose = false;
  for (const z of room.hazards) {
    const dist = Math.hypot(z.x - p.x, z.y - p.y);
    if (dist < HAZ_R + R + hm + 40) { hz = z; hzClose = dist < HAZ_R + R + 70; break; }
    for (const f of [0.4, 0.7, 1]) {
      const reach = look * f, te = reach / Math.max(60, p.s);
      if (Math.hypot(z.x + z.vx * te - (p.x + Math.cos(p.a) * reach), z.y + z.vy * te - (p.y + Math.sin(p.a) * reach)) < HAZ_R + R + hm) { hz = z; break; }
    }
    if (hz) break;
  }
  if (hz) {
    const toH = Math.atan2(hz.y - p.y, hz.x - p.x);
    want = hzClose ? toH + Math.PI : toH + (angdiff(p.a, toH) >= 0 ? -1 : 1) * (Math.PI / 2 + 0.3);
    if (hzClose && Math.abs(angdiff(p.a, want)) > 1.6) { p.s = Math.max(MINS, p.s * 0.9); p.brakes++; }   // only a small brake, and only in a real emergency
  }

  // 2) threats: any clearly faster ball heading my way (human, normal bot or another skilled bot) makes me run away
  if (want === null) {
    let thr = null, worst = 0;
    for (const o of room.players.values()) {
      if (o === p || !o.alive || o.s < p.s * 1.12) continue;
      const dx = p.x - o.x, dy = p.y - o.y, d = Math.hypot(dx, dy);
      const range = (230 + 0.5 * o.s) * (0.75 + 0.35 * q);
      if (d > range) continue;
      if (Math.abs(angdiff(o.a, Math.atan2(dy, dx))) > 1.0 && d > 170) continue;   // not aimed at me
      if (range - d > worst) { worst = range - d; thr = o; }
    }
    if (thr && Math.random() < 0.45 + 0.55 * q) {                         // how reliably a bot notices and reacts is the big skill difference: lucille almost never misses
      want = Math.atan2(p.y - thr.y, p.x - thr.x);                        // run straight away from it (testing showed this beats sidestepping by a wide margin)
      ai.tgt = null;
    }
  }

  // 3) fairness: never hunt very fresh spawns; if one appears right next to us, back off
  if (want === null) for (const o of room.players.values()) {
    if (o === p || !o.alive || o.t >= 3) continue;
    if (Math.hypot(o.x - p.x, o.y - p.y) < 350) { want = Math.atan2(p.y - o.y, p.x - o.x); ai.tgt = null; break; }
  }

  // 4) chase a ball I can actually beat (15% speed edge needed to shatter it) — unless cruising after a kill or cooling down after a broken-off chase
  if (want === null && now >= ai.cruiseUntil && now >= ai.dropUntil) {
    const need = 1.26 - 0.09 * q;                                        // speed edge required to start a chase
    let tgt = room.players.get(ai.tgt);
    if (tgt && (!tgt.alive || tgt.t < 3 || p.s < tgt.s * need * 0.95)) { tgt = null; ai.tgt = null; }   // died, respawned fresh, or no longer slow enough
    if (!tgt) {
      let bs = Infinity;
      const radius = 500 + 350 * q;
      for (const o of room.players.values()) {
        if (o === p || !o.alive || o.t < 3 || p.s < o.s * need) continue;
        const d = Math.hypot(o.x - p.x, o.y - p.y);
        if (d > radius) continue;
        const sc = d + 250 * Math.abs(angdiff(p.a, Math.atan2(o.y - p.y, o.x - p.x)));
        if (sc < bs) { bs = sc; tgt = o; }
      }
      if (tgt) { ai.tgt = tgt.id; ai.chaseSince = now; ai.chaseLimit = (3000 + Math.random() * 3000) * (0.85 + 0.3 * q); }
    }
    if (tgt && now - ai.chaseSince > ai.chaseLimit) {                     // sometimes break the chase off
      ai.tgt = null; ai.dropUntil = now + 2000 + Math.random() * 1500; tgt = null;
    }
    if (tgt) {
      // intercept: solve for the time t where I (at my speed) meet the target moving in a straight line; aim only part-way for lower skill
      const rx = tgt.x - p.x, ry = tgt.y - p.y, vx = Math.cos(tgt.a) * tgt.s, vy = Math.sin(tgt.a) * tgt.s;
      const qa = vx * vx + vy * vy - p.s * p.s, qb = 2 * (rx * vx + ry * vy), qc = rx * rx + ry * ry;
      let t = Math.hypot(rx, ry) / Math.max(60, p.s);
      const disc = qb * qb - 4 * qa * qc;
      if (Math.abs(qa) > 1e-6 && disc >= 0) {
        const r1 = (-qb - Math.sqrt(disc)) / (2 * qa), r2 = (-qb + Math.sqrt(disc)) / (2 * qa);
        const cand = [r1, r2].filter(x => x > 0);
        if (cand.length) t = Math.min(...cand);
      }
      const tt = Math.min(t, 1.5) * (0.45 + 0.5 * q);
      const ang = Math.atan2(ry + vy * tt, rx + vx * tt);
      want = ang;
      const d = Math.hypot(rx, ry);
      if (Math.abs(angdiff(p.a, ang)) > 1.5 && p.s > 420 && d > 250 && now - (ai.lb || 0) > 900) { p.s *= 0.94; ai.lb = now; p.brakes++; }   // tiny brake before a sharp turn, not a standstill
    }
  }

  if (want === null) want = grazeSkilled(room, p, now, 0.6 - 0.35 * q);   // graze bumpers for speed; tighter aim with skill
  p.want = want;
}

function step(room) {
  const now = Date.now();
  let maxS = 0;
  for (const p of room.players.values()) {
    if (!p.alive) {
      if (p.bot && now > p.respawnAt) {
        if (!p.skilled && Math.random() < 0.35) p.name = botName(room);   // regular bots sometimes come back as a "different person"
        spawn(room, p);
      }
      continue;
    }
    if (p.bot) { if (p.skilled) skilledThink(room, p); else botThink(room, p); }
    maxS = Math.max(maxS, p.s);
  }
  const n = Math.min(10, Math.max(1, Math.ceil(maxS * DT / 14))); // substeps so fast balls can't tunnel
  for (let i = 0; i < n; i++) sub(room, DT / n);
}

function sub(room, dt) {
  for (const p of room.players.values()) {
    if (!p.alive) continue;
    p.t += dt;
    p.s += ACCEL * dt;
    if (p.want !== null) {
      const rate = 6 / (1 + p.s / (p.bot ? 1200 : TURN_FALLOFF)) * dt * (p.bot ? 0.7 : 1), d = angdiff(p.a, p.want); // humans keep more turning ability at high speed; bots unchanged
      p.a += Math.max(-rate, Math.min(rate, d));
    }
    p.x += Math.cos(p.a) * p.s * dt; p.y += Math.sin(p.a) * p.s * dt;
    if (p.s > p.maxSpeed) p.maxSpeed = p.s;
    if (p.x < R) { p.x = R; reflect(room, p, 1, 0, false); }
    if (p.x > SIZE - R) { p.x = SIZE - R; reflect(room, p, -1, 0, false); }
    if (p.y < R) { p.y = R; reflect(room, p, 0, 1, false); }
    if (p.y > SIZE - R) { p.y = SIZE - R; reflect(room, p, 0, -1, false); }
    for (const [bi, b] of room.bumpers.entries()) {
      const dx = p.x - b.x, dy = p.y - b.y, d = Math.hypot(dx, dy);
      if (d < b.r + R && d > 0) {
        p.x = b.x + dx / d * (b.r + R); p.y = b.y + dy / d * (b.r + R);
        const fresh = p.lastB !== bi; p.lastB = bi; // hitting the same circle again acts like a plain wall
        reflect(room, p, dx / d, dy / d, fresh);
      }
    }
  }
  room.hazards.forEach((z, i) => {
    z.x += z.vx * dt; z.y += z.vy * dt;
    if (z.x < HAZ_R) { z.x = HAZ_R; z.vx = Math.abs(z.vx); }
    if (z.x > SIZE - HAZ_R) { z.x = SIZE - HAZ_R; z.vx = -Math.abs(z.vx); }
    if (z.y < HAZ_R) { z.y = HAZ_R; z.vy = Math.abs(z.vy); }
    if (z.y > SIZE - HAZ_R) { z.y = SIZE - HAZ_R; z.vy = -Math.abs(z.vy); }
    for (const b of room.bumpers) {
      const dx = z.x - b.x, dy = z.y - b.y, d = Math.hypot(dx, dy);
      if (d < b.r + HAZ_R && d > 0) {
        const nx = dx / d, ny = dy / d, dot = z.vx * nx + z.vy * ny;
        z.x = b.x + nx * (b.r + HAZ_R); z.y = b.y + ny * (b.r + HAZ_R);
        if (dot < 0) { z.vx -= 2 * dot * nx; z.vy -= 2 * dot * ny; }
      }
    }
    for (const p of room.players.values())
      if (p.alive && Math.hypot(p.x - z.x, p.y - z.y) < HAZ_R + R) kill(room, p, null, i);
  });
  const alive = [...room.players.values()].filter(p => p.alive);
  for (let i = 0; i < alive.length; i++) for (let j = i + 1; j < alive.length; j++) {
    const a = alive[i], b = alive[j];
    if (!a.alive || !b.alive) continue;
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
    if (d >= R * 2 || d === 0) continue;
    if (a.s > b.s * WIN_RATIO) kill(room, b, a);
    else if (b.s > a.s * WIN_RATIO) kill(room, a, b);
    else {
      const nx = dx / d, ny = dy / d, push = (R * 2 - d) / 2;
      a.x -= nx * push; a.y -= ny * push; b.x += nx * push; b.y += ny * push;
      reflect(room, a, -nx, -ny); reflect(room, b, nx, ny);
    }
  }
}

function balanceBots(room) {
  const bots = [...room.players.values()].filter(p => p.bot);
  const want = Math.max(0, TARGET_POP - humans(room));
  // shrinking: normal bots go first (newest first), then skilled bots weakest first, so lucille is the last one standing
  const rank = b => b.skilled ? 1000 + b.sk : -b.id;
  bots.sort((a, b) => rank(a) - rank(b));
  for (let i = bots.length; i > want; i--) room.players.delete(bots.shift().id);
  // growing: bring back any missing skilled bots first (strongest first), then fill up with normal bots
  const have = new Set(bots.filter(b => b.skilled).map(b => b.name));
  const missing = Object.keys(SKILLED).filter(n => !have.has(n)).sort((a, b) => SKILLED[b] - SKILLED[a]);
  for (let n = bots.length; n < want; n++) {
    const name = missing.shift();
    const b = name ? addPlayer(room, { bot: true, skilled: true, sk: SKILLED[name], name })
                   : addPlayer(room, { bot: true, name: pickName(room) });
    spawn(room, b);
  }
}

// every so often a regular bot "leaves" and balanceBots brings in someone new, so the crowd keeps rotating
function churnBots(room) {
  if (Math.random() > 1 / 25) return;                             // about one swap per room every ~25s
  const normals = [...room.players.values()].filter(p => p.bot && !p.skilled);
  if (normals.length > 3) room.players.delete(normals[rnd(normals.length)].id);
}

function snapshot(room) {
  const list = [];
  const haz = room.hazards.map(z => [Math.round(z.x), Math.round(z.y)]);
  for (const p of room.players.values())
    if (p.alive) list.push([p.id, Math.round(p.x), Math.round(p.y), Math.round(p.a * 100) / 100,
      Math.round(p.s), Math.floor(p.t), p.bot ? 1 : 0, p.name, p.kills]);
  for (const p of room.players.values()) {
    if (p.bot || !p.ws || p.ws.readyState !== 1) continue;
    const ev = room.ev.filter(e => e[0] === 1 || e[3] === p.id);
    p.ws.send(JSON.stringify({ k: 's', ts: Math.round(tickCount * 1000 / HZ), p: list, h: haz, e: ev }));
  }
  room.ev = [];
}

let tickCount = 0;
function tickAll() {
  tickCount++;
  for (const room of rooms) {
    if (tickCount % HZ === 0) { churnBots(room); balanceBots(room); }
    step(room); snapshot(room);
  }
}
let nextT = Date.now();
(function loop() {
  const now = Date.now();
  for (let n = 0; nextT <= now && n < 3; n++) { tickAll(); nextT += 1000 / HZ; }
  if (nextT < now) nextT = now;
  setTimeout(loop, Math.max(1, nextT - Date.now()));
})();

// ---------- HTTP + WebSocket ----------
const PUB = path.join(__dirname, 'public'), SOUNDS = path.join(PUB, 'sounds');
const MIME = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg' };
const server = http.createServer((req, res) => {
  let url = '/';
  try { url = decodeURIComponent(req.url.split('?')[0]); } catch {}
  if (url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(path.join(PUB, 'index.html')).pipe(res);
  }
  if (DATA_DIR && (url === '/stats' || url === '/stats/download')) {
    const key = new URL(req.url, 'http://x').searchParams.get('key');
    if (!STATS_KEY || key !== STATS_KEY) { res.writeHead(404); return res.end('Not found'); }
    if (url === '/stats/download') return statsDownload(res);
    return statsPage(res, key).catch(e => { console.log('stats page failed:', e.message); res.end(); });
  }
  if (url === '/stats') {
    const q = new URL(req.url, 'http://x').searchParams;
    if (!STATS_KEY || q.get('key') !== STATS_KEY) { res.writeHead(404); return res.end('Not found'); }
    const since = Number(q.get('since')) || 0;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ now: Date.now(), startedAt, seq: logSeq, online: rooms.reduce((n, r) => n + humans(r), 0),
      rooms: rooms.length, totals: stats, events: log.filter(e => e.n > since) }));
  }
  if (url === '/leaderboard') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(lb));
  }
  if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (url === '/sounds/list') {
    let files = [];
    try { files = fs.readdirSync(SOUNDS).filter(f => MIME[path.extname(f).toLowerCase()]); } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    return res.end(JSON.stringify(files));
  }
  if (url.startsWith('/sounds/')) {
    const file = path.normalize(path.join(SOUNDS, url.slice(8)));
    const type = MIME[path.extname(file).toLowerCase()];
    if (type && file.startsWith(SOUNDS + path.sep) && fs.existsSync(file)) {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=3600' }); // browsers keep the files for an hour, so repeat visits skip the download
      return fs.createReadStream(file).pipe(res);
    }
  }
  res.writeHead(404); res.end('Not found');
});

const wss = new WebSocketServer({ server, maxPayload: 256 });
wss.on('connection', ws => {
  if (ws._socket) ws._socket.setNoDelay(true);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => {}); // without this, an oversized or bad message can crash the whole server
  let room = null, me = null, msgCount = 0, windowStart = Date.now();

  function join(raw) {
    const c = cleanName(raw);
    if (!room) {
      room = rooms.find(r => humans(r) < MAX_HUMANS) || makeRoom();
      me = addPlayer(room, { ws, name: c.name || pickName(room), joinedAt: Date.now() });
      balanceBots(room);
      const online = rooms.reduce((n, r) => n + humans(r), 0);
      stats.joins++; stats.peakOnline = Math.max(stats.peakOnline, online);
      logEv('join', { name: me.name, online });
      ws.send(JSON.stringify({ k: 'w', id: me.id, size: SIZE, r: R, bumpers: room.bumpers, minS: MINS, hr: HAZ_R }));
    } else if (c.name) me.name = c.name;
    else if (c.bad) me.name = pickName(room);
    ws.send(JSON.stringify({ k: 'nm', name: me.name, bad: c.bad }));
    spawn(room, me);
  }

  ws.on('message', raw => {
    const now = Date.now();
    if (now - windowStart > 1000) { windowStart = now; msgCount = 0; }
    if (++msgCount > 60) return; // rate limit
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.k !== 'string') return;
    if (m.k === 'j') {
      if (me && me.alive) return;
      join(m.name);
    } else if (me && me.alive) {
      if (m.k === 'i') { const x = Math.max(-1, Math.min(1, Number(m.x) || 0)), y = Math.max(-1, Math.min(1, Number(m.y) || 0)); me.want = (x || y) ? Math.atan2(y, x) : null; }
      else if (m.k === 'b' && now - me.lastBrake > 80) {
        me.lastBrake = now; me.s = Math.max(MINS, me.s * BRAKE); me.brakes++;
      }
    }
  });

  ws.on('close', () => {
    if (!room) return;
    stats.leaves++;
    const lv = { name: me.name, sessionSec: Math.floor((Date.now() - me.joinedAt) / 1000) };
    if (me.alive) {   // quit in the middle of a round: save that round too
      Object.assign(lv, { alive: true, survived: Math.floor(me.t), kills: me.kills, humanKills: me.humanKills, botKills: me.botKills,
        maxSpeed: Math.round(me.maxSpeed), bounces: me.bounces, brakes: me.brakes });
      lbAdd(me.name, Math.floor(me.t), me.kills);
    }
    logEv('leave', lv);
    room.players.delete(me.id);
    if (humans(room) === 0 && rooms.length > 1) rooms.splice(rooms.indexOf(room), 1);
    else balanceBots(room);
  });
});

// heartbeat: drop dead connections so ghost players don't hold slots, and keep the proxy from idling sockets out
setInterval(() => {
  for (const c of wss.clients) {
    if (!c.isAlive) { c.terminate(); continue; }
    c.isAlive = false; c.ping();
  }
}, 25000);

// when the host restarts us: close clients politely, save any unsaved stats, then exit
process.on('SIGTERM', async () => {
  for (const c of wss.clients) c.close(1001, 'restart');
  await Promise.race([(async () => { await inflight; await ghFlush(); await lbSave(); })(), new Promise(r => setTimeout(r, 8000))]);
  process.exit(0);
});

console.log(DATA_DIR ? 'stats: saving on this computer in ' + DATA_DIR : 'stats: saving to GitHub is ' + (GH_TOKEN && GH_REPO ? 'ON (' + GH_REPO + ')' : 'OFF (set GH_TOKEN and GH_REPO to turn it on)'));
logEv('server_start', {});
setInterval(ghFlush, GH_EVERY_MS);
setTimeout(ghFlush, 15000);
setInterval(lbSave, 2 * 60000);   // leaderboard is tiny, save it every 2 minutes when it changed
lbLoad();   // first save shortly after boot, so you can see it work

makeRoom();
server.listen(PORT, () => console.log(`Ricochet running at http://localhost:${PORT}`));
