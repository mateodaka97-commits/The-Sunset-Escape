const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

const MAX_PLAYERS = 8, TICK_MS = 83, MAX_SPEED = 20, GRACE_MS = 30000, LIVES = 3;
const app = express();
app.use(express.static('public'));
app.get('/', (req, res) => res.sendFile(__dirname + '/index.html')); // index.html next to server.js
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4096 });
const rooms = new Map();

const clean = n => String(n || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 16) || 'Player';
const newCode = () => {
  let c;
  do c = Array.from({ length: 5 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[crypto.randomInt(31)]).join('');
  while (rooms.has(c));
  return c;
};
const pub = p => ({ id: p.id, name: p.name, ready: p.ready, online: !!p.sid, coins: p.coins, lives: p.lives, dist: Math.round(p.dist) });
const lobby = r => io.to(r.code).emit('room', { code: r.code, host: r.host, state: r.state, players: [...r.players.values()].map(pub) });

function addCoins(r, upTo) {
  const added = [];
  while (r.nextZ < upTo) {
    const coin = [r.coinId++, 10.5 + crypto.randomInt(3) * 1.3, r.nextZ];
    r.coins.set(coin[0], coin);
    added.push(coin);
    r.nextZ += 6;
  }
  return added;
}
function checkOver(r) {
  if (r.state !== 'playing' || [...r.players.values()].some(p => p.lives > 0)) return;
  r.state = 'over';
  io.to(r.code).emit('results', [...r.players.values()].map(pub).sort((a, b) => b.dist - a.dist || b.coins - a.coins));
}
function remove(r, p) {
  clearTimeout(p.timer);
  r.players.delete(p.id);
  if (!r.players.size) return rooms.delete(r.code);
  if (r.host === p.id) r.host = r.players.keys().next().value;
  checkOver(r);
  lobby(r);
}

io.on('connection', socket => {
  let r = null, p = null;
  const on = (ev, fn) => socket.on(ev, (data, ack) => fn(data, typeof ack === 'function' ? ack : () => {}));

  function enter(room, player, ack) {
    r = room; p = player; p.sid = socket.id; p.sent = '';
    clearTimeout(p.timer);
    socket.join(r.code);
    ack({ ok: true, code: r.code, id: p.id, token: p.token, state: r.state, coins: [...r.coins.values()], pos: p.pos });
    lobby(r);
  }
  function join(room, name, ack) {
    const player = { id: room.nextId++, token: crypto.randomUUID(), name: clean(name), ready: false,
      pos: [11.7, 0, 0, 0, 0], coins: 0, lives: LIVES, dist: 0, last: Date.now(), hit: 0 };
    room.players.set(player.id, player);
    enter(room, player, ack);
  }

  on('create', (d, ack) => {
    if (r) return ack({ error: 'already_in_room' });
    const room = { code: newCode(), players: new Map(), state: 'lobby', nextId: 1, host: 1, coins: new Map(), coinId: 0, nextZ: 12 };
    rooms.set(room.code, room);
    join(room, d?.name, ack);
  });
  on('join', (d, ack) => {
    const room = rooms.get(String(d?.code || '').toUpperCase());
    if (r) return ack({ error: 'already_in_room' });
    if (!room) return ack({ error: 'not_found' });
    if (room.state !== 'lobby') return ack({ error: 'already_started' });
    if (room.players.size >= MAX_PLAYERS) return ack({ error: 'full' });
    join(room, d.name, ack);
  });
  on('resume', (d, ack) => {
    const room = rooms.get(String(d?.code || ''));
    const player = room && [...room.players.values()].find(x => x.token === d.token);
    if (r || !player) return ack({ error: 'expired' });
    if (player.sid) io.sockets.sockets.get(player.sid)?.disconnect(true);
    enter(room, player, ack);
  });
  on('ready', value => { if (p && r.state === 'lobby') { p.ready = !!value; lobby(r); } });
  on('start', (_, ack) => {
    if (!p || r.host !== p.id || r.state !== 'lobby') return ack({ error: 'not_allowed' });
    if ([...r.players.values()].some(x => x.id !== r.host && !x.ready)) return ack({ error: 'not_ready' });
    r.state = 'playing'; r.coins.clear(); r.nextZ = 12;
    for (const x of r.players.values()) Object.assign(x, { pos: [11.7, 0, 0, 0, 0], coins: 0, lives: LIVES, dist: 0, last: Date.now(), sent: '' });
    io.to(r.code).emit('start', { coins: addCoins(r, 150) });
    lobby(r); ack({ ok: true });
  });
  // [x, y, z, rotationY, animation: 0 idle, 1 run, 2 jump, 3 slide]
  on('move', d => {
    if (!p || r.state !== 'playing' || p.lives <= 0 || !Array.isArray(d) || d.length !== 5 || !d.every(Number.isFinite)) return;
    const now = Date.now(), dt = (now - p.last) / 1000;
    if (dt < 0.04) return;
    const step = Math.hypot(d[0] - p.pos[0], d[2] - p.pos[2]);
    if (step > MAX_SPEED * Math.min(dt, 31) + 1) return socket.emit('correct', p.pos);
    p.pos = d; p.last = now; p.dist += step;
    const added = addCoins(r, d[2] + 150);
    if (added.length) io.to(r.code).emit('coins', added);
  });
  on('coin', id => {
    const c = p && r.state === 'playing' && p.lives > 0 && r.coins.get(id);
    if (!c || Math.hypot(c[1] - p.pos[0], c[2] - p.pos[2]) > 3.2) return;
    r.coins.delete(id); p.coins++;
    io.to(r.code).emit('taken', [id, p.id, p.coins]);
  });
  on('caught', () => {
    if (!p || r.state !== 'playing' || p.lives <= 0 || Date.now() - p.hit < 3000) return;
    p.hit = Date.now(); p.lives--;
    io.to(r.code).emit('caught', [p.id, p.lives]);
    checkOver(r);
  });
  on('rematch', () => {
    if (!p || r.host !== p.id || r.state !== 'over') return;
    r.state = 'lobby';
    for (const x of r.players.values()) { x.ready = false; x.lives = LIVES; }
    lobby(r);
  });
  on('leave', () => { if (p) { socket.leave(r.code); remove(r, p); r = p = null; } });
  socket.on('disconnect', () => {
    if (!p || p.sid !== socket.id) return;
    p.sid = null;
    const room = r, player = p;
    player.timer = setTimeout(() => remove(room, player), GRACE_MS);
    lobby(room);
  });
});

// one compact snapshot per room, only players that changed
setInterval(() => {
  for (const r of rooms.values()) {
    if (r.state !== 'playing') continue;
    const snap = [];
    for (const p of r.players.values()) {
      const row = [p.id, ...p.pos.map(v => Math.round(v * 100) / 100)], key = row.join();
      if (key !== p.sent) { p.sent = key; snap.push(row); }
    }
    if (snap.length) io.to(r.code).volatile.emit('snap', snap);
  }
}, TICK_MS);

server.listen(process.env.PORT || 3000, () => console.log('Server ready'));
