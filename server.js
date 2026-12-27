import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { createGlobal } from './global.js';

const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PORT = process.env.PORT || 3000;
const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID || '';
const REDIRECT = process.env.SPOTIFY_REDIRECT_URI?.trim() || `${process.env.RENDER_EXTERNAL_URL || `http://127.0.0.1:${PORT}`}/spotify/callback`;
const SONG = 30, AFTER = 10, TTL = 2 * 60 * 60 * 1000;
const rooms = new Map(), logins = new Map();
const send = (ws, m) => ws?.readyState === 1 && ws.send(JSON.stringify(m));
const rand = () => crypto.randomBytes(16).toString('base64url');

// ---- Antworten vergleichen (Tippfehler erlaubt) ----
const norm = s => String(s || '').toLowerCase().replace(/ß/g, 'ss').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\(.*?\)|\[.*?\]| - .*$|\bfeat\.? .*$/g, '').replace(/&/g, 'und').replace(/^(the|der|die|das) /, '').replace(/[^a-z0-9]/g, '');
function distance(a, b) {
  let prev = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] !== b[j - 1]));
    prev = cur;
  }
  return prev[b.length];
}
const hit = (guess, truth) => { const g = norm(guess), t = norm(truth); return !!g && !!t && distance(g, t) <= Math.floor(t.length / 5); };

// ---- Punkte 0-5 ----
const words = s => String(s || '').replace(/\(.*?\)|\[.*?\]| - .*$|\bfeat\.? .*$/gi, ' ').split(/\s+/).map(norm).filter(Boolean);
const errors = (guess, truth) => { const g = norm(guess), t = norm(truth); return g && t ? { e: distance(g, t), n: t.length } : null; };
const within = (x, share) => !!x && x.e <= (x.n < 4 ? 0 : Math.max(1, Math.floor(x.n * share)));
const exact = (guess, truth) => errors(guess, truth)?.e === 0;
// genau ein Wort fehlt, der Rest stimmt
function oneShort(guess, truth) {
  const g = words(guess).join(' '), t = words(truth);
  return t.length > 1 && t.some((_, i) => t.filter((_, j) => j !== i).join(' ') === g);
}
function rateTitle(artist, title, artists, truth) {
  const titleOk = exact(title, truth), titleShort = oneShort(title, truth);
  const titleGood = titleOk || titleShort || within(errors(title, truth), 0.2);
  if (!titleGood && !within(errors(title, truth), 0.4)) return 0;
  const given = String(artist || '').split(/\s*(?:,|&|\/|\+|;| und | and | feat\.? | ft\.? | x )\s*/i).filter(Boolean);
  const whole = exact(artist, artists.join(' '));
  const matched = artists.filter(a => whole || exact(artist, a) || given.some(g => exact(g, a))).length;
  const all = matched === artists.length;
  const wordShort = artists.length === 1 && oneShort(artist, artists[0]);
  if (titleOk && all) return 5;
  if (titleShort && all) return 4;
  if (titleOk && (wordShort || (artists.length > 1 && matched === artists.length - 1))) return 4;
  const artistNear = matched > 0 || wordShort || artists.some(a => oneShort(artist, a) || within(errors(artist, a), 0.4) || given.some(g => within(errors(g, a), 0.4)));
  if (titleGood) return artistNear || titleOk ? 3 : 2;
  return artistNear ? 2 : 1;
}

// Zusätze (Version, Remix, Edit, Remaster …) zählen nicht. Echte Klammerteile im Titel darf man mitschreiben.
const EXTRA = /[([][^)\]]*(version|remix|mix|edit|remaster|live|mono|stereo|feat)[^)\]]*[)\]]/gi;
function rate(artist, title, artists, truth) {
  const full = String(truth).replace(EXTRA, ' ').replace(/ [-–] .*$/, '').replace(/[()[\]]/g, ' ');
  const points = Math.max(rateTitle(artist, title, artists, truth), rateTitle(artist, title, artists, full));
  if (points) return points;
  // Titel falsch, aber ein Interpret richtig: halber Punkt
  const given = String(artist || '').split(/\s*(?:,|&|\/|\+|;| und | and | feat\.? | ft\.? | x )\s*/i).filter(Boolean);
  return artists.some(a => exact(artist, a) || given.some(g => exact(g, a))) ? 0.5 : 0;
}

// ---- Spotify (PKCE, wie beim Disco-Bingo) ----
async function tokenRequest(room, params) {
  const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST', body: new URLSearchParams({ ...params, client_id: CLIENT_ID }) });
  if (!r.ok) return false;
  const t = await r.json();
  room.token = t.access_token; room.refresh = t.refresh_token || room.refresh; room.expires = Date.now() + t.expires_in * 1000;
  return true;
}
async function freshToken(room) {
  if (room.refresh && Date.now() > room.expires - 60000) await tokenRequest(room, { grant_type: 'refresh_token', refresh_token: room.refresh });
  return room.token;
}
function loginUrl(pin) {
  const state = rand(), verifier = crypto.randomBytes(48).toString('base64url');
  logins.set(state, { pin, verifier });
  return 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT, state, code_challenge_method: 'S256',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    scope: 'playlist-read-private playlist-read-collaborative streaming user-read-email user-read-private user-modify-playback-state' });
}
async function loadPlaylist(url, token) {
  const id = String(url).match(/playlist[/:]([a-zA-Z0-9]+)/)?.[1];
  if (!id) throw new Error('Das ist kein Spotify-Playlist-Link.');
  const songs = [];
  for (let offset = 0; offset < 300; offset += 50) {
    const r = await fetch(`https://api.spotify.com/v1/playlists/${id}/items?limit=50&offset=${offset}&market=from_token`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`Spotify gibt die Playlist nicht frei (Fehler ${r.status}).`);
    const data = await r.json();
    for (const e of data.items || []) {
      const t = e.item || e.track;
      if (t?.name && t.artists && !e.is_local && t.is_playable !== false)
        songs.push({ title: t.name, artists: t.artists.map(a => a.name), uri: t.uri, ms: t.duration_ms, cover: t.album?.images?.[0]?.url });
    }
    if (!data.next) break;
  }
  if (!songs.length) throw new Error('In der Playlist ist kein abspielbarer Song.');
  return shuffle(songs);
}

// ---- Playlists ohne Anmeldung (Hörproben) ----
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const KONSERVE = `ABBA|Dancing Queen;Nena|99 Luftballons;Queen|Don't Stop Me Now;Michael Jackson|Billie Jean;Peter Fox|Haus am See;a-ha|Take On Me;Bee Gees|Stayin' Alive;Die Ärzte|Westerland;Whitney Houston|I Wanna Dance with Somebody;Toto|Africa;Udo Jürgens|Griechischer Wein;Gloria Gaynor|I Will Survive;Falco|Rock Me Amadeus;Daft Punk|Get Lucky;Wham!|Wake Me Up Before You Go-Go;Earth, Wind & Fire|September;Herbert Grönemeyer|Männer;Britney Spears|Toxic;Oasis|Wonderwall;Outkast|Hey Ya!;Spider Murphy Gang|Skandal im Sperrbezirk;Cyndi Lauper|Girls Just Want to Have Fun;Survivor|Eye of the Tiger;Seeed|Ding;Mark Ronson|Uptown Funk`
  .split(';').map(x => { const [a, title] = x.split('|'); return { artists: [a], title }; });
async function publicPlaylist(url) {
  const m = String(url).match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(playlist|album)\/([a-zA-Z0-9]+)/);
  if (!m) throw new Error('Das ist kein Spotify-Playlist-Link.');
  const html = await (await fetch(`https://open.spotify.com/embed/${m[1]}/${m[2]}`)).text();
  const data = html.match(/id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  const list = data && JSON.parse(data).props?.pageProps?.state?.data?.entity?.trackList;
  if (!list?.length) throw new Error('Die Playlist ist nicht öffentlich lesbar. Verbinde Spotify oder nimm die Konserve.');
  return shuffle(list.map(t => ({ title: t.title, artists: t.subtitle.split(/,\s*/), preview: t.audioPreview?.url })));
}
async function preview(song) {
  if (song.preview) return song.preview;
  const r = await fetch(`https://itunes.apple.com/search?country=DE&media=music&entity=song&limit=1&term=${encodeURIComponent(song.artists[0] + ' ' + song.title)}`);
  return song.preview = (await r.json()).results?.[0]?.previewUrl;
}

async function myPlaylists(token) {
  const list = [];
  for (let offset = 0; offset < 200; offset += 50) {
    const r = await fetch(`https://api.spotify.com/v1/me/playlists?limit=50&offset=${offset}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`Deine Playlists konnten nicht geladen werden (Fehler ${r.status}).`);
    const data = await r.json();
    for (const x of data.items || []) if (x?.id) list.push({ id: x.id, name: x.name, count: (x.items || x.tracks)?.total });
    if (!data.next) break;
  }
  return list;
}

// ---- Räume ----
const sockets = room => [...new Set([room.host, ...[...room.players.values()].map(p => p.ws)])];
function publish(room) {
  const list = [...room.players.values()].sort((a, b) => b.score - a.score);
  const base = { type: 'state', pin: room.pin, phase: room.phase, song: room.n, fast: room.fast, global: room.global, left: Math.max(0, Math.ceil((room.ends - Date.now()) / 1000)),
    gameLeft: room.deadline ? Math.max(0, Math.ceil((room.deadline - Date.now()) / 1000)) : room.minutes * 60,
    history: room.phase === 'end' ? room.history : null,
    players: list.map(p => ({ name: p.name, score: p.score, done: !!p.answer })) };
  for (const ws of sockets(room)) {
    const me = [...room.players.values()].find(p => p.ws === ws);
    send(ws, { ...base, me: me?.name, host: ws === room.host, connected: !!room.token, loaded: room.songs.length, login: ws === room.host && CLIENT_ID && !room.token ? room.login : null });
  }
}
function later(room, seconds, fn) {
  clearTimeout(room.timer); room.ends = Date.now() + seconds * 1000;
  room.timer = setTimeout(fn, seconds * 1000);
}
function finish(room) { clearTimeout(room.timer); clearTimeout(room.clock); room.phase = 'end'; publish(room); }
function score(room) {
  if (!['playing', 'closing'].includes(room.phase)) return;
  clearTimeout(room.timer);
  const song = room.songs[room.index], artists = [...song.artists, song.artists.join(' ')];
  const answers = [...room.players.values()].filter(p => p.answer).map(p => {
    const { artist, title, at } = p.answer;
    return { p, artist, title, at, points: rate(artist, title, artists, song.title) };
  }).sort((x, y) => y.points - x.points || x.at - y.at);
  // Zeitbonus nach Zeit statt Rang, nur ab 4 Punkten: bis 10 s +2, bis 20 s +1
  for (const x of answers) {
    const sec = (x.at - room.began) / 1000;
    x.bonus = x.points < 4 ? 0 : sec <= 10 ? 2 : sec <= 20 ? 1 : 0;
    x.points += x.bonus; x.p.score += x.points;
  }
  room.fast = answers.filter(x => x.bonus).length;
  room.history.push({ title: song.title, artist: song.artists.join(', '), answers: answers.map(x => ({ name: x.p.name, artist: x.artist, title: x.title, bonus: x.bonus, points: x.points })) });
  if (Date.now() >= room.deadline || room.index + 1 >= room.songs.length) return finish(room);
  room.phase = 'wait'; publish(room);
  // Global: nächste Platte kommt von selbst
  if (room.global) later(room, 5, () => start(room).catch(() => finish(room)));
}
async function start(room) {
  if (room.phase !== 'wait' || room.busy) return;
  room.busy = true;
  let song, url;
  try {
    // Songs ohne Hörprobe werden übersprungen
    while ((song = room.songs[++room.index])) if ((!room.global && song.uri) || (url = await preview(song).catch(() => null))) break;
  } finally { room.busy = false; }
  if (room.phase !== 'wait') return;
  if (!song) { if (room.history.length) return finish(room); room.index = -1; throw new Error('Keine abspielbaren Songs gefunden.'); }
  for (const p of room.players.values()) p.answer = null;
  if (!room.deadline) { // Spielzeit läuft ab dem ersten Countdown
    room.deadline = Date.now() + room.minutes * 60000;
    room.clock = setTimeout(() => room.phase === 'wait' && finish(room), room.minutes * 60000);
  }
  const first = room.n === 0;
  const go = () => {
    room.began = Date.now(); room.phase = 'playing'; later(room, SONG, () => score(room)); publish(room);
    const msg = { type: 'play', uri: room.global ? null : song.uri, ms: song.ms, url };
    for (const ws of room.global ? sockets(room) : [room.host]) send(ws, msg);
  };
  room.n++;
  if (room.global && !first) return go(); // Countdown nur beim Spielstart
  room.phase = 'count'; publish(room);
  later(room, 3.5, go);
}
function reset(room) {
  clearTimeout(room.timer); clearTimeout(room.clock);
  Object.assign(room, { phase: 'setup', songs: [], history: [], index: -1, n: 0, deadline: 0, ends: 0 });
  for (const p of room.players.values()) { p.score = 0; p.answer = null; }
}
function closeRoom(room) {
  clearTimeout(room.timer); clearTimeout(room.clock);
  for (const ws of sockets(room)) send(ws, { type: 'closed' });
  rooms.delete(room.pin);
}
setInterval(() => { for (const r of rooms.values()) if (Date.now() - r.created > TTL) closeRoom(r); for (const [k, l] of logins) if (!rooms.has(l.pin)) logins.delete(k); }, 15 * 60 * 1000);

const TYPES = { '.html': 'text/html; charset=utf-8', '.webp': 'image/webp', '.mp3': 'audio/mpeg' };
const solo = createGlobal({ send, rate, publicPlaylist, preview, norm, shuffle });
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/spotify/callback') {
    const login = logins.get(url.searchParams.get('state')), room = login && rooms.get(login.pin);
    const ok = !!room && await tokenRequest(room, { grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: REDIRECT, code_verifier: login.verifier }).catch(() => false);
    if (ok) logins.delete(url.searchParams.get('state'));
    if (ok) publish(room);
    res.writeHead(ok ? 200 : 400, { 'Content-Type': TYPES['.html'] });
    return res.end(ok ? '<p>Spotify verbunden. Fenster schließen.</p><script>window.close()</script>' : '<p>Spotify-Login fehlgeschlagen.</p>');
  }
  if (url.pathname.startsWith('/global/audio/')) return solo.audio(url.pathname.split('/').pop(), res);
  const file = path.join(PUB, path.normalize(url.pathname === '/' ? '/index.html' : url.pathname));
  if (!file.startsWith(PUB) || !TYPES[path.extname(file)] || !fs.existsSync(file)) { res.writeHead(404); return res.end('Nicht gefunden'); }
  const size = fs.statSync(file).size, range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const start = range ? Math.min(+range[1], size - 1) : 0, end = range?.[2] ? Math.max(start, Math.min(+range[2], size - 1)) : size - 1;
  res.writeHead(range ? 206 : 200, { 'Content-Type': TYPES[path.extname(file)], 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
    ...(range && { 'Content-Range': `bytes ${start}-${end}/${size}` }) });
  fs.createReadStream(file, { start, end }).pipe(res);
});

new WebSocketServer({ server, maxPayload: 4096 }).on('connection', socket => {
  let room = null, player = null;
  socket.on('message', async raw => {
    try {
      const m = JSON.parse(raw);
      if (/^g(top|start|next|play|guess)$/.test(m.type)) return await solo.message(socket, m);
      if (m.type === 'create') {
        let pin; do pin = String(crypto.randomInt(1000, 10000)); while (rooms.has(pin));
        room = { pin, key: rand(), host: socket, players: new Map(), minutes: 10, created: Date.now() };
        reset(room); rooms.set(pin, room); room.login = loginUrl(pin);
        send(socket, { type: 'hosted', pin, key: room.key }); return publish(room);
      }
      if (m.type === 'drop') { // Seite wurde neu geladen: alten Raum löschen
        const r = rooms.get(String(m.pin));
        if (r && r.key === m.key) closeRoom(r);
        return;
      }
      if (m.type === 'rehost') {
        const r = rooms.get(String(m.pin));
        if (!r || r.key !== m.key) return send(socket, { type: 'closed' });
        const me = [...r.players.values()].find(p => p.ws === r.host);
        room = r; r.host = socket; if (me) { me.ws = socket; player = me; }
        return publish(r);
      }
      if (m.type === 'join') {
        const r = rooms.get(String(m.pin)), name = String(m.name || '').trim().slice(0, 18);
        if (!name) return send(socket, { type: 'error', text: 'Gib erst deinen Namen ein.' });
        const old = r?.players.get(name.toLowerCase());
        if (!r || (r.phase === 'setup' && !old)) return send(socket, { type: 'nc' });
        if (old && old.id !== m.id) return send(socket, { type: 'error', text: 'Der Name ist schon vergeben.' });
        player = old || { name, id: rand(), score: 0, answer: null };
        player.ws = socket; room = r; r.players.set(name.toLowerCase(), player);
        send(socket, { type: 'joined', pin: r.pin, name, id: player.id }); return publish(r);
      }
      if (!room || rooms.get(room.pin) !== room) return;
      if (m.type === 'buzz' && player && ['playing', 'closing'].includes(room.phase) && !player.answer && `${m.artist || ''}${m.title || ''}`.trim()) {
        player.answer = { artist: String(m.artist || '').slice(0, 80), title: String(m.title || '').slice(0, 80), at: Date.now() };
        if ([...room.players.values()].every(p => p.answer)) return score(room);
        return publish(room);
      }
      if (m.type === 'leave' && player && socket !== room.host) { room.players.delete(player.name.toLowerCase()); publish(room); room = player = null; return; }
      if (socket !== room.host) return;
      if (m.type === 'token') return send(socket, { type: 'token', token: await freshToken(room) });
      if (m.type === 'playlists' && room.token) return send(socket, { type: 'playlists', list: await myPlaylists(await freshToken(room)) });
      if (m.type === 'load' && room.phase === 'setup') {
        room.songs = m.konserve ? shuffle(KONSERVE.map(s => ({ ...s })))
          : room.token ? await loadPlaylist(m.url, await freshToken(room)) : await publicPlaylist(m.url);
        return publish(room);
      }
      if (m.type === 'open' && room.phase === 'setup') {
        room.global = m.mode === 'global';
        const name = String(m.name || '').trim().slice(0, 18);
        if (!name) throw new Error('Gib erst deinen Namen ein.');
        if (!room.songs.length) throw new Error('Pack erst den Plattenkoffer.');
        for (const [k, p] of room.players) if (p.ws === socket) room.players.delete(k);
        if (room.players.has(name.toLowerCase())) throw new Error('Der Name ist schon vergeben.');
        player = { name, id: rand(), score: 0, answer: null, ws: socket }; room.players.set(name.toLowerCase(), player);
        room.minutes = [3, 5, 10, 15, 20].includes(+m.minutes) ? +m.minutes : 10;
        room.phase = 'wait'; return publish(room);
      }
      if (m.type === 'start') return await start(room);
      if (m.type === 'again' && room.phase === 'end') { reset(room); room.login = loginUrl(room.pin); return publish(room); }
      if (m.type === 'close') return closeRoom(room);
    } catch (e) { send(socket, { type: 'error', text: e.message }); }
  });
});
server.listen(PORT, () => console.log(`Läuft auf Port ${PORT}. Spotify Redirect URI: ${REDIRECT}`));
