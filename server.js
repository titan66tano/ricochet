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

// ---------- save stats to a private GitHub data repo (so they survive restarts and you never have to run anything) ----------
const GH_TOKEN = process.env.GH_TOKEN || '', GH_REPO = process.env.GH_REPO || '';   // GH_REPO looks like  yourname/ricochet-data
const GH_API = process.env.GH_API || 'https://api.github.com';
const GH_EVERY_MS = (Number(process.env.GH_EVERY_MIN) || 10) * 60000;
let flushedSeq = 0, lastSnap = 0, inflight = null;
function ghFlush() { if (!inflight) inflight = doFlush().finally(() => { inflight = null; }); return inflight; }
async function doFlush() {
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
let nextId = 1;

const angdiff = (a, b) => Math.atan2(Math.sin(b - a), Math.cos(b - a));
const NAMES = 'jerry linda harold doris walter betty gerald edna arthur margaret frank dorothy albert helen eugene gladys norman shirley clarence mildred howard ethel leonard irene herbert thelma melvin bernice stanley marjorie milton florence harvey hazel vernon loretta lloyd wilma chester lucille sheldon agnes bernard edith cecil beatrice ralph myrtle earl phyllis wendell geraldine floyd maxine virgil rosalie otis opal burt gertrude nelson mabel russell pauline clifford ida elmer viola herman ruth lester elsie murray dolores wallace nora percy estelle gordon vera june dale joan lyle marian sid carl nancy'.split(' '); // curated, all clean
const RESERVED = ['otis', 'nancy', 'jerry', 'wanda', 'lucille'];   // fixed names for skilled bots (see PLAN Task 2) — the generator must never output these
const SKILLED = { otis: 0.85, nancy: 0.75, jerry: 0.8, wanda: 0.9, lucille: 1.0 };   // skilled bots: name -> skill score (lucille best)
// "typed-in by a real old person" bot-name generator built on the NAMES bases
function botName(room) {
  const used = new Set([...room.players.values()].map(p => p.name));
  const cap = b => {                                              // random capitalization
    const r = Math.random();
    if (r < 0.55) return b[0].toUpperCase() + b.slice(1);         // mostly Capitalized ("Martha")
    if (r < 0.80) return b;                                       // plenty all-lowercase ("tom")
    if (r < 0.95) return b.toUpperCase();                         // some ALL CAPS ("EDNA")
    return b[0].toUpperCase() + b.slice(1).split('').map(c => Math.random() < 0.3 ? c.toUpperCase() : c).join(''); // rare weird mixed caps ("MaRtha")
  };
  for (let t = 0; t < 150; t++) {
    const base = NAMES[Math.floor(Math.random() * NAMES.length)];
    if (RESERVED.includes(base)) continue;                        // skip bases reserved for skilled bots
    let pre = '', suf = '';
    const r = Math.random();
    if (r >= 0.50) {                                              // ~half the names get some decoration, nothing is most common
      const d = Math.random();
      if (d < 0.55) {                                             // number suffixes
        const k = Math.random();
        suf = k < 0.40 ? String(30 + Math.floor(Math.random() * 70))                        // age-like: "harold72"
            : k < 0.70 ? String(47 + Math.floor(Math.random() * 53))                        // year-ish: "edith52"
            : String(Math.floor(Math.random() * [10, 100, 1000][Math.floor(Math.random() * 3)])); // 1-3 random digits: "larry42"
      } else if (d < 0.80) {                                      // initial suffix: "MarthM", "BobK"
        const other = NAMES[Math.floor(Math.random() * NAMES.length)];
        suf = Math.random() < 0.5 ? other[0].toUpperCase() : String.fromCharCode(65 + Math.floor(Math.random() * 26));
      } else {                                                    // prefixes: Iam/Mr/Mrs/The/Old/Big
        pre = ['Iam', 'Mr', 'Mrs', 'The', 'Old', 'Big'][Math.floor(Math.random() * 6)];
        if (Math.random() < 0.35) suf = String(47 + Math.floor(Math.random() * 53));         // occasional combos: "IamBob47"
      }
    }
    let name = pre + cap(base) + suf;
    if (name.length > 14) {                                       // truncate the base so the suffix still fits (keep >= 2 letters)
      const cut = Math.max(2, base.length - (name.length - 14));
      name = pre + name.slice(pre.length, pre.length + cut) + suf;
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
    p.s += BOUNCE_GAIN;
    room.ev.push([0, Math.round(p.x), Math.round(p.y), p.id]);
  } else room.ev.push([2, Math.round(p.x), Math.round(p.y), p.id]); // wall: sound only
}

function kill(room, victim, killer, hz) {
  if (!victim.alive) return;
  victim.alive = false;
  if (killer) killer.kills++;
  if (killer && killer.skilled) { killer.ai.cruiseUntil = Date.now() + 4000; killer.ai.tgt = null; }   // skilled bots cruise ~4s after a kill
  if (!victim.bot) {
    stats.deaths++;
    logEv('death', { name: victim.name, survived: Math.floor(victim.t), kills: victim.kills, by: killer ? (killer.bot ? 'bot' : 'player') : 'hazard' });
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
    if (Math.abs(angdiff(p.a, want)) > 1.3 && Math.random() < 0.4) p.s = Math.max(MINS, p.s * BRAKE);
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
        if (Math.random() < 0.15) p.s = Math.max(MINS, p.s * BRAKE);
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

// skilled bots: same physics, same starting speed, only better decisions
function skilledThink(room, p) {
  const now = Date.now();
  if (now < p.ai.next) return;
  p.ai.next = now + (140 + Math.random() * 180) * (1.15 - 0.3 * p.sk);   // reacts faster than normal bots; lucille quickest, still human-ish
  let want = null;

  // hazards first: bigger lookahead than normal bots, brake more reliably when dodging
  const look = Math.max(380, p.s * 0.9);
  const lx = p.x + Math.cos(p.a) * look, ly = p.y + Math.sin(p.a) * look;
  const hzd = room.hazards.find(z => Math.hypot(z.x - lx, z.y - ly) < HAZ_R + 130 || Math.hypot(z.x - p.x, z.y - p.y) < HAZ_R + 140);
  if (hzd) {
    want = Math.atan2(p.y - hzd.y, p.x - hzd.x);
    if (Math.abs(angdiff(p.a, want)) > 1.1) p.s = Math.max(MINS, p.s * 0.9);
  }

  // fairness: never hunt very fresh spawns; if one appears right next to us, back off
  if (want === null) for (const o of room.players.values()) {
    if (o === p || !o.alive || o.t >= 3) continue;
    if (Math.hypot(o.x - p.x, o.y - p.y) < 350) { want = Math.atan2(p.y - o.y, p.x - o.x); p.ai.tgt = null; break; }
  }

  // chase with prediction — unless cruising after a kill or cooling down from a broken-off chase
  if (want === null && now >= p.ai.cruiseUntil && now >= p.ai.dropUntil) {
    let tgt = room.players.get(p.ai.tgt);
    if (tgt && (!tgt.alive || tgt.t < 3)) tgt = null;                    // target died or respawned fresh
    if (!tgt) {                                                         // acquire nearest eligible target, any tier
      let bd = 700;
      for (const o of room.players.values()) {
        if (o === p || !o.alive || o.t < 3) continue;
        const d = Math.hypot(o.x - p.x, o.y - p.y);
        if (d < bd) { bd = d; tgt = o; }
      }
      if (tgt) { p.ai.tgt = tgt.id; p.ai.chaseSince = now; }
    }
    if (tgt && now - p.ai.chaseSince > 5000) {                          // chased ~5s without a kill: break it off
      p.ai.tgt = null; p.ai.dropUntil = now + 2500; tgt = null;
    }
    if (tgt) {
      const d = Math.hypot(tgt.x - p.x, tgt.y - p.y);
      if (tgt.s > p.s * 1.1 && d < 300 && Math.random() < 0.5) {         // clearly faster ball close by: flee
        want = Math.atan2(tgt.y - p.y, tgt.x - p.x) + Math.PI;
        p.ai.tgt = null;
      } else if (p.s > tgt.s * (1.2 - 0.1 * p.sk)) {                     // enough speed margin: aim at the intercept point
        const lead = p.sk * Math.min(0.8, d / 900);                      // prediction strength scales with skill, capped so it's imperfect
        const tt = Math.min(d / Math.max(60, p.s), 1.2) * lead;          // seconds ahead we aim
        const ang = Math.atan2(tgt.y + Math.sin(tgt.a) * tgt.s * tt - p.y, tgt.x + Math.cos(tgt.a) * tgt.s * tt - p.x);
        want = ang;
        if (Math.abs(angdiff(p.a, ang)) > 1.2) p.s = Math.max(MINS, p.s * 0.88);   // brake a little before sharp turns
      }
    }
  }

  if (want === null) want = grazeWant(room, p, now, 0.6 - 0.25 * p.sk);   // graze bumpers for speed; tighter aim with skill
  p.want = want;
}

function step(room) {
  const now = Date.now();
  let maxS = 0;
  for (const p of room.players.values()) {
    if (!p.alive) { if (p.bot && now > p.respawnAt) spawn(room, p); continue; }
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
      const rate = 6 / (1 + p.s / 1200) * dt * (p.bot ? 0.7 : 1), d = angdiff(p.a, p.want);
      p.a += Math.max(-rate, Math.min(rate, d));
    }
    p.x += Math.cos(p.a) * p.s * dt; p.y += Math.sin(p.a) * p.s * dt;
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
  for (let i = bots.length; i < want; i++) {
    const b = addPlayer(room, { bot: true, name: pickName(room) });
    spawn(room, b);
  }
  for (let i = bots.length; i > want; i--) room.players.delete(bots[i - 1].id);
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
    if (tickCount % HZ === 0) balanceBots(room);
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
  if (url === '/stats') {
    const q = new URL(req.url, 'http://x').searchParams;
    if (!STATS_KEY || q.get('key') !== STATS_KEY) { res.writeHead(404); return res.end('Not found'); }
    const since = Number(q.get('since')) || 0;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ now: Date.now(), startedAt, seq: logSeq, online: rooms.reduce((n, r) => n + humans(r), 0),
      rooms: rooms.length, totals: stats, events: log.filter(e => e.n > since) }));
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
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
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
        me.lastBrake = now; me.s = Math.max(MINS, me.s * BRAKE);
      }
    }
  });

  ws.on('close', () => {
    if (!room) return;
    stats.leaves++;
    logEv('leave', { name: me.name, sessionSec: Math.floor((Date.now() - me.joinedAt) / 1000) });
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
  await Promise.race([(async () => { await inflight; await ghFlush(); })(), new Promise(r => setTimeout(r, 8000))]);
  process.exit(0);
});

console.log('stats: saving to GitHub is ' + (GH_TOKEN && GH_REPO ? 'ON (' + GH_REPO + ')' : 'OFF (set GH_TOKEN and GH_REPO to turn it on)'));
logEv('server_start', {});
setInterval(ghFlush, GH_EVERY_MS);
setTimeout(ghFlush, 15000);   // first save shortly after boot, so you can see it work

makeRoom();
server.listen(PORT, () => console.log(`Ricochet running at http://localhost:${PORT}`));
