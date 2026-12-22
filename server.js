const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
// perMessageDeflate shrinks each state snapshot a lot on the wire (big win on mobile data)
const io = new Server(server, { cors: { origin: "*" }, perMessageDeflate: true });

// ---------- Config ----------
// (env overrides only matter for local smoke-testing; defaults are unaffected in production)
const WORLD_SIZE = Number(process.env.BC_WORLD_SIZE) || 4000;
const FOOD_COUNT = Number(process.env.BC_FOOD_COUNT) || 350;
const VIRUS_COUNT = 16;
const TICK_MS = 50; // 20 ticks/sec
const BASE_SPEED = 4.4;
const START_MASS = Number(process.env.BC_START_MASS) || 20;
const EAT_MASS_RATIO = 1.15; // must be 15% bigger to eat someone
const MAX_CELLS_PER_PLAYER = 8;
const SPLIT_MIN_MASS = Number(process.env.BC_SPLIT_MIN_MASS) || 36; // a cell needs this much mass to be allowed to split
const SPLIT_SPEED = 13;
const SPLIT_VELOCITY_DECAY = 0.9;
const MERGE_COOLDOWN_MS = 15000;
const EJECT_MIN_MASS = Number(process.env.BC_EJECT_MIN_MASS) || 32;
const EJECT_COST = 16;
// Blob clash: when two different players' blobs bump (and neither can eat the other),
// both lose CLASH_DAMAGE mass. Each pair has a short cooldown so it doesn't drain every tick.
const CLASH_DAMAGE = 6;
const CLASH_COOLDOWN_MS = 800;
const MIN_CELL_MASS = 10;
// Guns and turbo
const GUN_ORB_COUNT = 3;
const GUN_RESPAWN_MS = 10000;
const TURBO_MS = 4000;
const TURBO_MULT = 1.4;
const SHOT_SPEED = 18;        // pixels per tick (50 ms)
const SHOT_RANGE = 700;
const SHOT_COST = 8;          // mass the shooter pays
const SHOT_DAMAGE = 10;       // mass the target loses
const SHOT_REWARD = 5;        // mass the shooter gains on a hit
const FIRE_COOLDOWN_MS = 1000;
const SPAWN_PROTECT_MS = 3000;
const ORB_RADIUS = 14;
const EJECT_MASS_VALUE = 12;
const EJECT_SPEED = 16;
const VIRUS_MASS = 110;
const VIRUS_POP_RATIO = 1.15; // cell must be this much bigger (radius-wise) than virus to pop it
const KILL_FEED_TTL_MS = 6000;

function sanitizeName(name) {
  const clean = String(name ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 12);
  return clean || "Guest";
}
function radiusOf(mass) {
  return 10 + Math.sqrt(mass) * 3;
}
function randPos() {
  return { x: Math.random() * WORLD_SIZE, y: Math.random() * WORLD_SIZE };
}
function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}
function unitDir(dx, dy) {
  const d = Math.hypot(dx, dy);
  if (d < 1) {
    const angle = Math.random() * Math.PI * 2;
    return { ux: Math.cos(angle), uy: Math.sin(angle) };
  }
  return { ux: dx / d, uy: dy / d };
}
let cellIdCounter = 1;
function nextCellId() {
  return cellIdCounter++;
}

// ---------- World state ----------
let players = {}; // socket.id -> { name, color, cells:[...], targetX, targetY }
let food = [];
let viruses = [];
let pellets = []; // ejected mass, edible by anyone
let killFeed = []; // { text, time }
let gunOrbs = [];  // { x, y, on, respawnAt }
let shots = [];    // { x, y, vx, vy, traveled, owner, color }

function spawnFood(n) {
  for (let i = 0; i < n; i++) {
    const p = randPos();
    food.push({ x: p.x, y: p.y, r: 5 });
  }
}
function spawnVirus() {
  const p = randPos();
  viruses.push({ x: p.x, y: p.y, mass: VIRUS_MASS });
}
function newCell(x, y, mass, vx = 0, vy = 0) {
  return { id: nextCellId(), x, y, mass, vx, vy, spawnTime: Date.now() };
}

function newPlayer(name) {
  const p = randPos();
  return {
    name: sanitizeName(name),
    color: `hsl(${Math.floor(Math.random() * 360)},70%,55%)`,
    cells: [newCell(p.x, p.y, START_MASS)],
    targetX: p.x,
    targetY: p.y,
  };
}

function totalMass(player) {
  return player.cells.reduce((s, c) => s + c.mass, 0);
}

function addKill(text) {
  killFeed.push({ text, time: Date.now() });
  if (killFeed.length > 30) killFeed.shift();
}

// ---------- Rooms ----------
// Each room has its own world. The globals below always point at the
// "current" room while withRoom() runs, so the game logic stays the same.
const rooms = new Map();
let curRoom = null;
const MAX_PLAYERS_PER_ROOM = 30;
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I to avoid confusion

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 5 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join("");
  } while (rooms.has(code));
  return code;
}

function newGunOrb() {
  return {
    x: 200 + Math.random() * (WORLD_SIZE - 400),
    y: 200 + Math.random() * (WORLD_SIZE - 400),
    on: true,
    respawnAt: 0,
  };
}

function withRoom(room, fn) {
  curRoom = room;
  players = room.players;
  food = room.food;
  viruses = room.viruses;
  pellets = room.pellets;
  killFeed = room.killFeed;
  gunOrbs = room.gunOrbs;
  shots = room.shots;
  const result = fn();
  room.food = food;
  room.viruses = viruses;
  room.pellets = pellets;
  room.killFeed = killFeed;
  room.gunOrbs = gunOrbs;
  room.shots = shots;
  return result;
}

function createRoomObj(code, isPublic) {
  const room = {
    code, isPublic, players: {}, food: [], viruses: [], pellets: [], killFeed: [],
    gunOrbs: Array.from({ length: GUN_ORB_COUNT }, newGunOrb),
    shots: [],
  };
  rooms.set(code, room);
  withRoom(room, () => {
    spawnFood(FOOD_COUNT);
    for (let i = 0; i < VIRUS_COUNT; i++) spawnVirus();
  });
  return room;
}
createRoomObj("PUBLIC", true);

function leaveRoom(socket) {
  const code = socket.data.room;
  if (!code) return;
  const room = rooms.get(code);
  socket.leave(code);
  socket.data.room = null;
  if (!room) return;
  withRoom(room, () => {
    delete players[socket.id];
  });
  if (code !== "PUBLIC" && Object.keys(room.players).length === 0) rooms.delete(code);
}

function joinRoom(socket, room, name) {
  // already alive in this room: ignore the duplicate join
  if (socket.data.room === room.code && room.players[socket.id] && room.players[socket.id].cells.length > 0) {
    return { ok: true, code: room.code };
  }
  if (Object.keys(room.players).length >= MAX_PLAYERS_PER_ROOM) {
    return { ok: false, error: "This room is full." };
  }
  leaveRoom(socket);
  socket.join(room.code);
  socket.data.room = room.code;
  withRoom(room, () => {
    players[socket.id] = newPlayer(name);
    Object.assign(players[socket.id], {
      gun: 0,
      turboUntil: 0,
      protectUntil: Date.now() + SPAWN_PROTECT_MS,
      lastFire: 0,
    });
  });
  return { ok: true, code: room.code };
}

function roomCount(room) {
  return Object.keys(room.players).length;
}

// No code given = Quick Play: drop the player into a random public room that has space.
// If every public room is full (or none exist), open a new public room.
function quickMatchRoom() {
  const open = [...rooms.values()].filter((r) => r.isPublic && roomCount(r) < MAX_PLAYERS_PER_ROOM);
  if (open.length === 0) return createRoomObj(makeCode(), true);
  return open[Math.floor(Math.random() * open.length)];
}

function act(socket, fn) {
  const room = rooms.get(socket.data.room);
  if (!room) return;
  withRoom(room, fn);
}

// ---------- Socket handling ----------
io.on("connection", (socket) => {
  // join a room by code; no code = the public Quick Play room
  socket.on("join", (payload, ack) => {
    const name = typeof payload === "string" ? payload : payload && payload.name;
    const code = String((payload && payload.code) || "").toUpperCase().trim();
    if (!code) return ack && ack(joinRoom(socket, quickMatchRoom(), name));
    const room = rooms.get(code);
    if (!room) return ack && ack({ ok: false, error: "Room not found. Check the code." });
    ack && ack(joinRoom(socket, room, name));
  });

  // create a private room with a unique code and join it
  socket.on("createRoom", (payload, ack) => {
    const name = typeof payload === "string" ? payload : payload && payload.name;
    const room = createRoomObj(makeCode(), false);
    ack && ack(joinRoom(socket, room, name));
  });

  socket.on("leave", () => leaveRoom(socket));

  // fire a shot toward the aim point (world coordinates), needs a gun charge
  socket.on("fire", (data) =>
    act(socket, () => {
      const p = players[socket.id];
      if (!p || p.cells.length === 0 || p.gun < 1) return;
      if (!data || !Number.isFinite(data.x) || !Number.isFinite(data.y)) return;
      const now = Date.now();
      if (now - p.lastFire < FIRE_COOLDOWN_MS) return;
      const big = p.cells.reduce((a, b) => (b.mass > a.mass ? b : a));
      if (big.mass < SHOT_COST + MIN_CELL_MASS) return;
      p.gun = 0;
      p.lastFire = now;
      big.mass -= SHOT_COST;
      const dx = data.x - big.x, dy = data.y - big.y, d = Math.hypot(dx, dy) || 1;
      shots.push({ x: big.x, y: big.y, vx: (dx / d) * SHOT_SPEED, vy: (dy / d) * SHOT_SPEED, traveled: 0, owner: socket.id, color: p.color });
    })
  );

  socket.on("input", (data) =>
    act(socket, () => {
      const p = players[socket.id];
      if (!p || p.cells.length === 0) return;
      if (!data || !Number.isFinite(data.x) || !Number.isFinite(data.y)) return;
      p.targetX = data.x;
      p.targetY = data.y;
    })
  );

  socket.on("split", () =>
    act(socket, () => {
      const p = players[socket.id];
      if (!p || p.cells.length === 0) return;
      const room = MAX_CELLS_PER_PLAYER - p.cells.length;
      if (room <= 0) return;
      const splittable = p.cells.filter((c) => c.mass >= SPLIT_MIN_MASS).slice(0, room);
      for (const c of splittable) {
        const { ux, uy } = unitDir(p.targetX - c.x, p.targetY - c.y);
        const newMass = c.mass / 2;
        c.mass = newMass;
        const nc = newCell(c.x + ux * 5, c.y + uy * 5, newMass, ux * SPLIT_SPEED, uy * SPLIT_SPEED);
        p.cells.push(nc);
      }
    })
  );

  socket.on("eject", () =>
    act(socket, () => {
      const p = players[socket.id];
      if (!p || p.cells.length === 0) return;
      for (const c of p.cells) {
        if (c.mass < EJECT_MIN_MASS) continue;
        const { ux, uy } = unitDir(p.targetX - c.x, p.targetY - c.y);
        c.mass -= EJECT_COST;
        pellets.push({
          x: c.x + ux * (radiusOf(c.mass) + 6),
          y: c.y + uy * (radiusOf(c.mass) + 6),
          vx: ux * EJECT_SPEED,
          vy: uy * EJECT_SPEED,
          mass: EJECT_MASS_VALUE,
          color: p.color,
        });
      }
    })
  );

  socket.on("disconnect", () => leaveRoom(socket));
});

// ---------- Game loop ----------
function tickWorld() {
  const now = Date.now();

  // ----- move player cells -----
  for (const id in players) {
    const p = players[id];
    for (const c of p.cells) {
      const dx = p.targetX - c.x;
      const dy = p.targetY - c.y;
      const dd = Math.hypot(dx, dy);
      const speed = Math.max(1.6, BASE_SPEED - Math.sqrt(c.mass) * 0.14) * (p.turboUntil > now ? TURBO_MULT : 1);
      if (dd > 1) {
        c.x += (dx / dd) * speed;
        c.y += (dy / dd) * speed;
      }
      // split momentum, decaying each tick
      if (Math.abs(c.vx) > 0.05 || Math.abs(c.vy) > 0.05) {
        c.x += c.vx;
        c.y += c.vy;
        c.vx *= SPLIT_VELOCITY_DECAY;
        c.vy *= SPLIT_VELOCITY_DECAY;
      }
      c.x = Math.max(0, Math.min(WORLD_SIZE, c.x));
      c.y = Math.max(0, Math.min(WORLD_SIZE, c.y));
    }
  }

  // ----- move pellets -----
  for (const pl of pellets) {
    pl.x += pl.vx;
    pl.y += pl.vy;
    pl.vx *= 0.92;
    pl.vy *= 0.92;
    pl.x = Math.max(0, Math.min(WORLD_SIZE, pl.x));
    pl.y = Math.max(0, Math.min(WORLD_SIZE, pl.y));
  }

  // ----- eat food -----
  for (const id in players) {
    const p = players[id];
    for (const c of p.cells) {
      const r = radiusOf(c.mass);
      for (let i = food.length - 1; i >= 0; i--) {
        const f = food[i];
        if (dist(c, f) < r) {
          c.mass += 1;
          food.splice(i, 1);
        }
      }
    }
  }
  if (food.length < FOOD_COUNT) spawnFood(FOOD_COUNT - food.length);

  // ----- eat pellets -----
  for (const id in players) {
    const p = players[id];
    for (const c of p.cells) {
      const r = radiusOf(c.mass);
      for (let i = pellets.length - 1; i >= 0; i--) {
        const pl = pellets[i];
        if (dist(c, pl) < r) {
          c.mass += pl.mass;
          pellets.splice(i, 1);
        }
      }
    }
  }

  // ----- viruses: pop big cells that touch them -----
  for (const id in players) {
    const p = players[id];
    for (let ci = p.cells.length - 1; ci >= 0; ci--) {
      const c = p.cells[ci];
      const r = radiusOf(c.mass);
      for (let vi = viruses.length - 1; vi >= 0; vi--) {
        const v = viruses[vi];
        const vr = radiusOf(v.mass);
        if (r < vr * VIRUS_POP_RATIO) continue;
        if (dist(c, v) >= r) continue;

        // pop: split this cell into several pieces, consuming the virus
        const room = MAX_CELLS_PER_PLAYER - p.cells.length + 1; // +1 since c itself is being replaced
        const pieces = Math.max(2, Math.min(5, room));
        const totalMassAfter = c.mass + v.mass;
        const pieceMass = totalMassAfter / pieces;
        p.cells.splice(ci, 1);
        for (let k = 0; k < pieces; k++) {
          const angle = (Math.PI * 2 * k) / pieces + Math.random() * 0.3;
          const vx = Math.cos(angle) * SPLIT_SPEED;
          const vy = Math.sin(angle) * SPLIT_SPEED;
          p.cells.push(newCell(c.x, c.y, pieceMass, vx, vy));
        }
        viruses.splice(vi, 1);
        spawnVirus();
        break; // this cell is gone, move to next cell
      }
    }
  }

  // ----- player vs player cell eating -----
  const ids = Object.keys(players);
  for (let i = 0; i < ids.length; i++) {
    const a = players[ids[i]];
    for (let j = 0; j < ids.length; j++) {
      if (i === j) continue;
      const b = players[ids[j]];
      for (let ai = a.cells.length - 1; ai >= 0; ai--) {
        const ca = a.cells[ai];
        if (!ca) continue;
        const ra = radiusOf(ca.mass);
        for (let bi = b.cells.length - 1; bi >= 0; bi--) {
          const cb = b.cells[bi];
          if (!cb) continue;
          if (ca.mass <= cb.mass * EAT_MASS_RATIO) continue;
          const rb = radiusOf(cb.mass);
          if (dist(ca, cb) < ra - rb * 0.3) {
            ca.mass += cb.mass;
            b.cells.splice(bi, 1);
            if (b.cells.length === 0) {
              addKill(`${a.name} ate ${b.name}`);
            }
          }
        }
      }
    }
  }

  // ----- blob clash: touching blobs of different players bump, both lose mass -----
  for (let i = 0; i < ids.length; i++) {
    const a = players[ids[i]];
    for (let j = i + 1; j < ids.length; j++) {
      const b = players[ids[j]];
      for (const ca of a.cells) {
        for (const cb of b.cells) {
          if (dist(ca, cb) >= radiusOf(ca.mass) + radiusOf(cb.mass)) continue;
          // if one side can eat the other, that is eating, not a clash
          if (ca.mass > cb.mass * EAT_MASS_RATIO || cb.mass > ca.mass * EAT_MASS_RATIO) continue;
          if (now - (ca.lastClash || 0) < CLASH_COOLDOWN_MS || now - (cb.lastClash || 0) < CLASH_COOLDOWN_MS) continue;
          ca.mass = Math.max(MIN_CELL_MASS, ca.mass - CLASH_DAMAGE);
          cb.mass = Math.max(MIN_CELL_MASS, cb.mass - CLASH_DAMAGE);
          ca.lastClash = now;
          cb.lastClash = now;
        }
      }
    }
  }

  // ----- gun orbs: pick up (gives a gun charge + turbo), respawn later -----
  for (const o of gunOrbs) {
    if (!o.on) {
      if (now >= o.respawnAt) o.on = true;
      continue;
    }
    for (const id in players) {
      const p = players[id];
      if (p.gun > 0 || p.cells.length === 0) continue;
      const hit = p.cells.some((c) => Math.hypot(c.x - o.x, c.y - o.y) < radiusOf(c.mass) + ORB_RADIUS);
      if (hit) {
        p.gun = 1;
        p.turboUntil = now + TURBO_MS;
        o.on = false;
        o.respawnAt = now + GUN_RESPAWN_MS;
        break;
      }
    }
  }

  // ----- shots: fly, hit other players, expire -----
  for (const s of shots) {
    s.x += s.vx;
    s.y += s.vy;
    s.traveled += SHOT_SPEED;
    if (s.traveled > SHOT_RANGE) { s.dead = true; continue; }
    for (const id in players) {
      if (id === s.owner) continue;
      const target = players[id];
      if (target.protectUntil > now || target.cells.length === 0) continue;
      const ci = target.cells.findIndex((c) => Math.hypot(c.x - s.x, c.y - s.y) < radiusOf(c.mass));
      if (ci === -1) continue;
      const c = target.cells[ci];
      s.dead = true;
      c.mass -= SHOT_DAMAGE;
      const shooter = players[s.owner];
      if (shooter && shooter.cells.length) {
        const big = shooter.cells.reduce((a, b) => (b.mass > a.mass ? b : a));
        big.mass += SHOT_REWARD;
      }
      if (c.mass < MIN_CELL_MASS) {
        // eliminated: dropped below the minimum mass, so this blob is removed
        target.cells.splice(ci, 1);
        addKill(`${shooter ? shooter.name : "Someone"} shot ${target.name}`);
      }
      break;
    }
  }
  shots = shots.filter((s) => !s.dead);

  // ----- same-player cell merging -----
  for (const id in players) {
    const p = players[id];
    for (let i = p.cells.length - 1; i >= 0; i--) {
      const c1 = p.cells[i];
      if (!c1) continue;
      for (let j = i - 1; j >= 0; j--) {
        const c2 = p.cells[j];
        if (!c2) continue;
        const readyToMerge =
          now - c1.spawnTime > MERGE_COOLDOWN_MS && now - c2.spawnTime > MERGE_COOLDOWN_MS;
        if (!readyToMerge) continue;
        const r1 = radiusOf(c1.mass);
        const r2 = radiusOf(c2.mass);
        if (dist(c1, c2) < Math.max(r1, r2) * 0.6) {
          c2.mass += c1.mass;
          c2.x = (c1.x + c2.x) / 2;
          c2.y = (c1.y + c2.y) / 2;
          c2.spawnTime = Math.min(c1.spawnTime, c2.spawnTime);
          p.cells.splice(i, 1);
          break;
        }
      }
    }
  }

  // ----- prune old kill feed entries -----
  killFeed = killFeed.filter((k) => now - k.time < KILL_FEED_TTL_MS);

  // ----- leaderboard -----
  const leaderboard = Object.values(players)
    .filter((p) => p.cells.length > 0)
    .map((p) => ({ name: p.name, mass: Math.round(totalMass(p)) }))
    .sort((a, b) => b.mass - a.mass)
    .slice(0, 5);

  // compact snapshot: fewer fields and rounded numbers = much less data per tick
  const slimPlayers = {};
  for (const id in players) {
    const p = players[id];
    slimPlayers[id] = {
      name: p.name,
      color: p.color,
      cells: p.cells.map((c) => ({ id: c.id, x: Math.round(c.x), y: Math.round(c.y), mass: Math.round(c.mass * 10) / 10 })),
      gun: p.gun || 0,
      turbo: Math.max(0, (p.turboUntil || 0) - now),
      prot: (p.protectUntil || 0) > now,
    };
  }
  io.to(curRoom.code).emit("state", {
    players: slimPlayers,
    food: food.map((f) => [Math.round(f.x), Math.round(f.y)]),
    viruses: viruses.map((v) => ({ x: Math.round(v.x), y: Math.round(v.y), mass: v.mass })),
    pellets: pellets.map((pl) => ({ x: Math.round(pl.x), y: Math.round(pl.y), mass: pl.mass, color: pl.color })),
    leaderboard,
    killFeed,
    worldSize: WORLD_SIZE,
    gunOrbs: gunOrbs.filter((o) => o.on).map((o) => ({ x: Math.round(o.x), y: Math.round(o.y) })),
    shots: shots.map((s) => ({ x: Math.round(s.x), y: Math.round(s.y), own: s.owner })),
  });
}

function tick() {
  // run the simulation once for every room, each with its own world
  for (const room of rooms.values()) withRoom(room, tickWorld);
}
setInterval(tick, TICK_MS);


app.get("/", (req, res) => res.send("Blob Clash server is running."));
app.get("/health", (req, res) => {
  let total = 0;
  for (const r of rooms.values()) total += Object.keys(r.players).length;
  res.json({ ok: true, rooms: rooms.size, players: total });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log("Blob Clash server listening on port", PORT));
