// Global-Modus: jeder spielt für sich, alle Punkte landen in der ewigen Tabelle
import fs from 'fs';
import crypto from 'crypto';

const PLAYLISTS = ['2si7ChS6Y0hPBt4FsobXpg', '414ImOZ0R7hRgmA7DX17bb', '21GcJ5Kh7lh2G5VdVq1zqZ'];
const PER_ROUND = 5, TOTAL = 2 * PER_ROUND, LIMIT = 45000; // 30 s Song + Puffer fürs Netz
const FILE = process.env.GLOBAL_FILE || './global-scores.json';
const REDIS = process.env.UPSTASH_REDIS_REST_URL, AUTH = { Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}` };

export function createGlobal({ send, rate, publicPlaylist, preview, norm, shuffle }) {
  let table, pool, loaded = 0;
  const games = new Map(), audio = new Map();

  // ---- Tabelle speichern ----
  const readTable = () => table ||= (async () => {
    if (REDIS) {
      const r = await fetch(`${REDIS}/get/watt-global`, { headers: AUTH });
      if (!r.ok) throw new Error('Die Tabelle ist gerade nicht erreichbar.');
      return JSON.parse((await r.json()).result || '{}');
    }
    return fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {};
  })().catch(e => { table = null; throw e; });
  async function writeTable(t) {
    if (!REDIS) return fs.writeFileSync(FILE, JSON.stringify(t));
    const r = await fetch(`${REDIS}/set/watt-global`, { method: 'POST', headers: AUTH, body: JSON.stringify(t) });
    if (!r.ok) throw new Error('Deine Punkte konnten nicht gespeichert werden.');
  }

  // ---- Songs aus allen Playlists, ohne Doppelte ----
  async function songs() {
    if (pool && Date.now() - loaded < 3600000) return pool;
    const lists = await Promise.allSettled(PLAYLISTS.map(id => publicPlaylist(`https://open.spotify.com/playlist/${id}`)));
    const all = lists.flatMap(l => l.status === 'fulfilled' ? l.value : []);
    const unique = [...new Map(all.map(s => [`${norm(s.artists[0])}|${norm(s.title)}`, s])).values()];
    console.log(`Global: ${all.length} Songs gelesen, ${all.length - unique.length} Doppelte entfernt, ${unique.length} im Topf.`);
    if (unique.length < TOTAL) throw new Error('Die Global-Playlists sind gerade nicht lesbar.');
    loaded = Date.now();
    return pool = unique;
  }

  const mine = (t, id) => Object.values(t).find(p => p.id === id);
  async function top(ws, id) {
    const t = await readTable();
    send(ws, { type: 'gtop', name: mine(t, id)?.name, top: Object.values(t).filter(p => p.points !== null)
      .sort((a, b) => b.points - a.points).slice(0, 100).map(p => ({ name: p.name, points: p.points })) });
  }

  // Name gehört zu einem Gerät; Umbenennen nimmt die Punkte mit
  async function claim(id, raw) {
    const name = String(raw || '').trim().slice(0, 18), t = await readTable();
    if (!name) throw new Error('Gib erst deinen Namen ein.');
    const k = 'n:' + name.toLowerCase();
    if (t[k] && t[k].id !== id) throw new Error('Der Name ist schon vergeben.');
    const old = Object.keys(t).find(x => t[x].id === id);
    const entry = { id, name, points: old ? t[old].points : null };
    if (old) delete t[old];
    t[k] = entry;
    await writeTable(t);
    return name;
  }

  async function next(ws, g) {
    if (g.busy) return;
    g.busy = true;
    try {
      while (!g.url) { // Songs ohne Hörprobe überspringen
        g.song = g.queue.pop();
        if (!g.song) throw new Error('Keine Hörproben mehr, starte bitte neu.');
        g.url = await preview(g.song).catch(() => null);
      }
      audio.delete(g.key); g.key = crypto.randomBytes(12).toString('hex'); audio.set(g.key, g.url);
      const n = g.results.length;
      send(ws, { type: 'gsong', key: g.key, round: n < PER_ROUND ? 1 : 2, n: n % PER_ROUND + 1, total: g.total });
    } finally { g.busy = false; }
  }

  async function guess(ws, id, g, m) {
    if (!g.url || !g.began || g.busy) return;
    const artist = String(m.artist || '').slice(0, 80), title = String(m.title || '').slice(0, 80);
    const s = g.song, late = Date.now() - g.began > LIMIT;
    const points = late ? 0 : rate(artist, title, [...s.artists, s.artists.join(' ')], s.title);
    g.results.push({ title: s.title, artist: s.artists.join(', '), points });
    g.total += points; g.url = null; g.began = 0; audio.delete(g.key);
    const done = g.results.length >= TOTAL;
    if (done) {
      games.delete(id);
      const t = await readTable(), me = mine(t, id);
      if (me) { me.points = (me.points || 0) + g.total; await writeTable(t); }
    }
    send(ws, { type: 'gres', ...g.results.at(-1), total: g.total, done, results: done ? g.results : null });
  }

  setInterval(() => { for (const [id, g] of games) if (Date.now() - g.created > 3600000) { audio.delete(g.key); games.delete(id); } }, 600000);

  return {
    async message(ws, m) {
      const id = String(m.id || '');
      if (id.length < 16 || id.length > 64) return;
      if (m.type === 'gtop') return top(ws, id);
      if (m.type === 'gstart') {
        await claim(id, m.name);
        let g = games.get(id); // laufendes Spiel geht weiter, kein Neuwürfeln
        if (!g) games.set(id, g = { queue: shuffle([...await songs()]), results: [], total: 0, created: Date.now() });
        return next(ws, g);
      }
      const g = games.get(id);
      if (!g) return send(ws, { type: 'glost' });
      if (m.type === 'gnext') return next(ws, g);
      if (m.type === 'gplay') g.began ||= Date.now();
      if (m.type === 'gguess') return guess(ws, id, g, m);
    },
    // Hörprobe über den eigenen Server: verrät den Song nicht und lässt sich rückwärts drehen
    async audio(key, res) {
      const url = audio.get(key), r = url && await fetch(url).catch(() => null);
      if (!r?.ok) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
      res.end(Buffer.from(await r.arrayBuffer()));
    }
  };
}
