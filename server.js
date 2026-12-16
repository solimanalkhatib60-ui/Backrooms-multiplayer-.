const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 20000
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (_req, res) => {
  const rootIndex = path.join(__dirname, 'index.html');
  const publicIndex = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(rootIndex)) {
    return res.sendFile(rootIndex);
  }
  if (fs.existsSync(publicIndex)) {
    return res.sendFile(publicIndex);
  }
  return res.status(404).send('index.html not found');
});

app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true, rooms: parties.size });
});

const MAX_PLAYERS = 4;
const DISCONNECT_GRACE_MS = 60000;
const MAX_LEVEL_INDEX = 4;
const LEVEL_ITEM_COUNTS = [4, 4, 5, 6, 6];
const TOTAL_WALL_TASKS = 3;
const PROGRESS_FILE = path.join(__dirname, 'progress.json');
const parties = new Map();
const progressStore = new Map();

function loadProgressStore() {
  try {
    if (fs.existsSync(PROGRESS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          const lvl = Math.max(0, Math.min(MAX_LEVEL_INDEX, Math.floor(Number(v) || 0)));
          progressStore.set(k, lvl);
        }
      }
    }
  } catch (_) {}
}

function saveProgressStore() {
  try {
    const obj = {};
    for (const [k, v] of progressStore.entries()) obj[k] = v;
    fs.writeFileSync(PROGRESS_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (_) {}
}

function getProfileUnlockedLevel(profileId) {
  if (!profileId) return 0;
  const val = progressStore.get(String(profileId));
  return typeof val === 'number' ? Math.max(0, Math.min(MAX_LEVEL_INDEX, val)) : 0;
}

function unlockProfileLevel(profileId, newLevel) {
  if (!profileId) return 0;
  const cleanId = String(profileId).trim().slice(0, 64);
  if (!cleanId) return 0;
  const cur = getProfileUnlockedLevel(cleanId);
  const clamped = Math.max(0, Math.min(MAX_LEVEL_INDEX, Math.floor(Number(newLevel) || 0)));
  if (clamped > cur && clamped <= cur + 1) {
    progressStore.set(cleanId, clamped);
    saveProgressStore();
    return clamped;
  }
  return cur;
}

function isLevelCompleted(party) {
  if (!party || !party.started) return false;
  const lvl = Math.max(0, Math.min(MAX_LEVEL_INDEX, Number(party.level) || 0));
  const requiredItems = LEVEL_ITEM_COUNTS[lvl] || 4;
  const itemsDone = party.collectedIds.size >= requiredItems;
  const tasksDone = lvl === 2
    ? (party.valveStep >= TOTAL_WALL_TASKS && party.fixedTasks.size >= TOTAL_WALL_TASKS)
    : (party.fixedTasks.size >= TOTAL_WALL_TASKS);
  const puzzleDone = (lvl === 1 || lvl === 4)
    ? !!party.keypadSolved
    : (lvl === 3 ? !!party.simonSolved : true);
  const hasAlivePlayer = Array.from(party.players.values()).some((p) => p.connected && p.status === 'alive');
  return itemsDone && tasksDone && puzzleDone && hasAlivePlayer;
}

loadProgressStore();

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'BR-';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return parties.has(code) ? generateCode() : code;
}


function releasePlayerStationLocks(party, socketId) {
  if (!party || !party.stationStates) return;
  for (const [stId, st] of Object.entries(party.stationStates)) {
    if (st && st.lockedBy === socketId) {
      st.lockedBy = null;
      st.lockedName = null;
      st.lockedAt = 0;
      io.to(party.code).emit('station_unlocked', { stationId: stId });
    }
  }
}

function serializePlayers(party) {
  return Array.from(party.players.values()).map((p) => ({
    id: p.id,
    token: p.token,
    name: p.name,
    isHost: p.id === party.hostId,
    x: p.x,
    y: p.y,
    z: p.z,
    yaw: p.yaw,
    flashlightOn: p.flashlightOn,
    sprinting: p.sprinting,
    noise: p.noise,
    hp: typeof p.hp === 'number' ? p.hp : 100,
    status: p.status, // 'alive' | 'downed' | 'dead'
    emote: p.emote || 'none',
    carriedProp: p.carriedProp || null,
    connected: p.connected
  }));
}
const VALID_EMOTES = new Set(['none', 'dance', 'sit', 'lie', 'wave', 'point', 'clap', 'laugh', 'fear', 'crouch']);

function broadcastPlayers(party) {
  io.to(party.code).emit('players_update', serializePlayers(party));
}

function resetCurrentLevelMissions(party) {
  party.seed = Math.floor(Math.random() * 1000000) + 1;
  party.collectedIds.clear();
  party.fixedTasks.clear();
  party.valveStep = 0;
  party.keypadSolved = false;
  party.simonSolved = false;
  party.doors = {};
  party.units = {};
  party.props = {};
  party.pickedLootIds.clear();
  if (party.droppedLoot) party.droppedLoot.clear();
  party.docsCollected = 0;
  party.sharedKeys.clear();
  party.switches = {};
  party.usedDevices = new Set();
  party.stationStates = {};
  party.entity = null;
}

function checkTeamWipe(party) {
  const connectedAlive = Array.from(party.players.values()).filter((p) => p.connected && (p.status === 'alive' || p.status === 'downed'));
  if (connectedAlive.length === 0 && party.started) {
    resetCurrentLevelMissions(party);
    io.to(party.code).emit('team_wiped', {
      level: party.level,
      seed: party.seed
    });
  }
}

io.on('connection', (socket) => {
  let currentCode = null;

  socket.on('create_party', ({ name, token, profileId, level = 0, difficulty = 'normal', unlockedLevel = 0 }) => {
    const cleanProfile = String(profileId || '').trim().slice(0, 64);
    const clientUnlocked = Math.max(0, Math.min(MAX_LEVEL_INDEX, Math.floor(Number(unlockedLevel) || 0)));
    let maxUnlocked = Math.max(getProfileUnlockedLevel(cleanProfile), clientUnlocked);
    if (cleanProfile && maxUnlocked > getProfileUnlockedLevel(cleanProfile)) {
      progressStore.set(cleanProfile, maxUnlocked);
      saveProgressStore();
    }
    const reqLevel = Math.max(0, Math.min(MAX_LEVEL_INDEX, Math.floor(Number(level) || 0)));
    if (reqLevel > maxUnlocked) {
      socket.emit('party_error', '🔒 هذه المرحلة مقفلة! أكمل المرحلة السابقة أولاً.');
      return;
    }
    const code = generateCode();
    const seed = Math.floor(Math.random() * 1000000) + 1;
    const playerToken = token || 'tok_' + socket.id;
    const party = {
      code,
      hostId: socket.id,
      level: reqLevel,
      unlockedLevel: maxUnlocked,
      difficulty: difficulty === 'hard' ? 'hard' : 'normal',
      seed,
      started: false,
      collectedIds: new Set(),
      fixedTasks: new Set(),
      valveStep: 0,
      keypadSolved: false,
      simonSolved: false,
      doors: {},
      units: {},
      props: {},
      pickedLootIds: new Set(),
      droppedLoot: new Map(),
      docsCollected: 0,
      sharedKeys: new Set(),
      switches: {},
      usedDevices: new Set(),
      stationStates: {},
      entity: null,
      players: new Map()
    };
    party.players.set(playerToken, {
      id: socket.id,
      token: playerToken,
      profileId: cleanProfile,
      name: String(name || 'المستكشف').trim().slice(0, 16) || 'المستكشف',
      x: 0, y: 1.65, z: 0, yaw: 0,
      flashlightOn: true,
      sprinting: false,
      noise: 0,
      hp: 100,
      lastHitAt: 0,
      status: 'alive',
      emote: 'none',
      carriedProp: null,
      connected: true,
      graceTimer: null
    });
    parties.set(code, party);
    currentCode = code;
    socket.join(code);

    socket.emit('party_joined', {
      code,
      isHost: true,
      seed: party.seed,
      level: party.level,
      unlockedLevel: Math.max(party.unlockedLevel || 0, party.level || 0),
      difficulty: party.difficulty,
      started: false,
      players: serializePlayers(party)
    });
  });

  socket.on('join_party', ({ code, name, token, profileId }) => {
    const cleanProfile = String(profileId || '').trim().slice(0, 64);
    let cleanCode = String(code || '').trim().toUpperCase();
    if (cleanCode && !cleanCode.startsWith('BR-') && cleanCode.length === 4) {
      cleanCode = 'BR-' + cleanCode;
    }
    const party = parties.get(cleanCode);
    if (!party) {
      socket.emit('party_error', 'لم يتم العثور على غرفة بهذا الكود.');
      return;
    }

    const playerToken = token || 'tok_' + socket.id;
    const existing = party.players.get(playerToken);

    if (existing) {
      if (existing.graceTimer) {
        clearTimeout(existing.graceTimer);
        existing.graceTimer = null;
      }
      existing.id = socket.id;
      existing.connected = true;
      if (cleanProfile) existing.profileId = cleanProfile;
      if (name) existing.name = String(name).trim().slice(0, 16) || existing.name;
      if (!party.hostId) party.hostId = socket.id;
    } else {
      if (party.players.size >= MAX_PLAYERS) {
        socket.emit('party_error', 'الغرفة ممتلئة (الحد الأقصى ' + MAX_PLAYERS + ' لاعبين).');
        return;
      }
      party.players.set(playerToken, {
        id: socket.id,
        token: playerToken,
        profileId: cleanProfile,
        name: String(name || 'صديق').trim().slice(0, 16) || 'صديق',
        x: 0, y: 1.65, z: 0, yaw: 0,
        flashlightOn: true,
        sprinting: false,
        noise: 0,
        hp: 100,
        lastHitAt: 0,
        status: 'alive',
        emote: 'none',
        carriedProp: null,
      carriedProp: null,
        connected: true,
        graceTimer: null
      });
    }

    currentCode = cleanCode;
    socket.join(cleanCode);

    socket.emit('party_joined', {
      code: cleanCode,
      isHost: party.hostId === socket.id,
      seed: party.seed,
      level: party.level,
      unlockedLevel: Math.max(party.unlockedLevel || 0, party.level || 0),
      difficulty: party.difficulty,
      started: party.started,
      collectedIds: Array.from(party.collectedIds),
      fixedTasks: Array.from(party.fixedTasks),
      valveStep: party.valveStep,
      keypadSolved: party.keypadSolved,
      simonSolved: party.simonSolved,
      doors: party.doors,
      units: party.units,
      props: party.props,
      pickedLootIds: Array.from(party.pickedLootIds),
      docsCollected: party.docsCollected || 0,
      sharedKeys: Array.from(party.sharedKeys || []),
      switches: party.switches,
      usedDevices: Array.from(party.usedDevices || []),
      stationStates: party.stationStates || {},
      players: serializePlayers(party)
    });
    broadcastPlayers(party);
  });

  socket.on('start_game', ({ level, difficulty, unlockedLevel = 0 }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || party.hostId !== socket.id) return;
    const reqLevel = Math.max(0, Math.min(MAX_LEVEL_INDEX, Math.floor(Number(level) || 0)));
    const clientUnlocked = Math.max(0, Math.min(MAX_LEVEL_INDEX, Math.floor(Number(unlockedLevel) || 0)));
    let hostMax = Math.max(party.unlockedLevel || 0, clientUnlocked);
    for (const p of party.players.values()) {
      if (p.id === socket.id && p.profileId) {
        hostMax = Math.max(hostMax, getProfileUnlockedLevel(p.profileId));
        if (hostMax > getProfileUnlockedLevel(p.profileId)) {
          progressStore.set(p.profileId, hostMax);
          saveProgressStore();
        }
        break;
      }
    }
    party.unlockedLevel = hostMax;
    if (reqLevel > hostMax) {
      socket.emit('party_error', '🔒 هذه المرحلة مقفلة! أكمل المرحلة السابقة أولاً.');
      return;
    }
    party.level = reqLevel;
    party.difficulty = difficulty === 'hard' ? 'hard' : 'normal';
    party.seed = Math.floor(Math.random() * 1000000) + 1;
    party.collectedIds.clear();
    party.fixedTasks.clear();
    party.valveStep = 0;
    party.keypadSolved = false;
    party.simonSolved = false;
    party.doors = {};
    party.units = {};
    party.props = {};
    party.pickedLootIds.clear();
  if (party.droppedLoot) party.droppedLoot.clear();
    party.docsCollected = 0;
    party.sharedKeys.clear();
    party.switches = {};
    party.usedDevices = new Set();
    party.stationStates = {};
  party.stationStates = {};
    party.entity = null;
    party.started = true;
    for (const p of party.players.values()) {
      p.status = 'alive';
      p.noise = 0;
      p.hp = 100;
      p.lastHitAt = 0;
      p.emote = 'none';
      p.hasMovedOnce = false;
    }
    io.to(party.code).emit('game_started', {
      seed: party.seed,
      level: party.level,
      unlockedLevel: Math.max(party.unlockedLevel || 0, party.level || 0),
      difficulty: party.difficulty,
      players: serializePlayers(party)
    });
  });

  function advancePartyToLevel(party, nextLevel) {
    party.level = Number(nextLevel) || 0;
    party.seed = Math.floor(Math.random() * 1000000) + 1;
    party.collectedIds.clear();
    party.fixedTasks.clear();
    party.valveStep = 0;
    party.keypadSolved = false;
    party.simonSolved = false;
    party.doors = {};
    party.units = {};
    party.props = {};
    party.pickedLootIds.clear();
  if (party.droppedLoot) party.droppedLoot.clear();
    party.docsCollected = 0;
    party.sharedKeys.clear();
    party.switches = {};
    party.usedDevices = new Set();
    party.stationStates = {};
  party.stationStates = {};
    party.entity = null;
    for (const p of party.players.values()) {
      if (p.status === 'downed' || p.status === 'dead') p.status = 'alive';
      p.hp = 100; p.lastHitAt = 0; p.emote = 'none'; p.hasMovedOnce = false;
    }
    io.to(party.code).emit('level_advanced', {
      level: party.level,
      seed: party.seed,
      players: serializePlayers(party)
    });
  }

  function unlockNextForParty(party, nextLvl) {
    party.unlockedLevel = Math.max(party.unlockedLevel || 0, nextLvl);
    for (const p of party.players.values()) {
      if (p.connected && p.profileId) {
        unlockProfileLevel(p.profileId, nextLvl);
      }
    }
  }

  socket.on('advance_level', ({ nextLevel }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || !party.started) return;
    if (!isLevelCompleted(party)) {
      socket.emit('party_error', '🔒 يجب إكمال جميع المهام والألغاز قبل فتح المرحلة التالية!');
      return;
    }
    const target = Math.floor(Number(nextLevel) || 0);
    if (target !== party.level + 1 || target > MAX_LEVEL_INDEX) return;
    unlockNextForParty(party, target);
    advancePartyToLevel(party, target);
  });

  socket.on('request_advance_level', () => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || !party.started) return;
    const requester = Array.from(party.players.values()).find((p) => p.id === socket.id);
    if (!requester || requester.status !== 'alive') return;
    if (!isLevelCompleted(party)) {
      socket.emit('party_error', '🔒 يجب إكمال جميع المهام والألغاز قبل فتح المرحلة التالية!');
      return;
    }
    if (party.level >= MAX_LEVEL_INDEX) {
      unlockNextForParty(party, MAX_LEVEL_INDEX);
      party.started = false;
      io.to(party.code).emit('team_won', { unlockedLevel: MAX_LEVEL_INDEX });
      return;
    }
    const nextLvl = party.level + 1;
    unlockNextForParty(party, nextLvl);
    advancePartyToLevel(party, nextLvl);
  });

  socket.on('team_victory', () => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || !party.started) return;
    if (party.level < MAX_LEVEL_INDEX || !isLevelCompleted(party)) return;
    unlockNextForParty(party, MAX_LEVEL_INDEX);
    party.started = false;
    io.to(party.code).emit('team_won', { unlockedLevel: MAX_LEVEL_INDEX });
  });

  socket.on('player_move', (state) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    for (const p of party.players.values()) {
      if (p.id === socket.id) {
        p.x = state.x; p.y = state.y; p.z = state.z;
        p.yaw = state.yaw;
        p.flashlightOn = !!state.flashlightOn;
        p.sprinting = !!state.sprinting;
        p.noise = Number(state.noise) || 0;
        if (typeof state.emote === 'string' && VALID_EMOTES.has(state.emote)) p.emote = state.emote;
        p.hasMovedOnce = true;
        socket.to(party.code).emit('player_moved', { id: socket.id, ...state, emote: p.emote || 'none' });
        if (party.started && party.entity && p.connected && p.status === 'alive') {
          const dist = Math.hypot(party.entity.x - p.x, party.entity.z - p.z);
          if (dist <= 1.55) {
            const now = Date.now();
            if (now - (p.lastHitAt || 0) >= 1100) {
              p.lastHitAt = now;
              const dmg = party.level === 2 ? 60 : 50;
              p.hp = Math.max(0, (typeof p.hp === 'number' ? p.hp : 100) - dmg);
              const lethal = p.hp <= 0;
              if (lethal) p.lastHitAt = now + 4500;
              io.to(party.code).emit('monster_attack_result', {
                targetId: p.id, targetName: p.name, hp: p.hp, damage: dmg, lethal,
                lvl: party.level, ex: party.entity.x, ez: party.entity.z,
                px: p.x, pz: p.z, catchDur: lethal ? 4.2 : 0.48
              });
            }
          }
        }
        break;
      }
    }
  });

  socket.on('collect_item', (itemIdx) => {
    if (!currentCode) {
      socket.emit('collect_item_failed', { itemIdx, reason: 'لست داخل غرفة لعب نشطة', alreadyCollected: false });
      return;
    }
    const party = parties.get(currentCode);
    if (!party) {
      socket.emit('collect_item_failed', { itemIdx, reason: 'الغرفة غير موجودة', alreadyCollected: false });
      return;
    }
    if (party.collectedIds.has(itemIdx)) {
      socket.emit('collect_item_failed', { itemIdx, reason: 'تم جمع هذا الغرض بالفعل من لاعب آخر', alreadyCollected: true });
      return;
    }
    party.collectedIds.add(itemIdx);
    let collectorName = 'أحد أعضاء الفريق';
    for (const p of party.players.values()) { if (p.id === socket.id) { collectorName = p.name; break; } }
    io.to(party.code).emit('item_collected', {
      itemIdx,
      collectorName,
      totalCollected: party.collectedIds.size
    });
  });

  socket.on('fix_wall_task', ({ taskIdx, valveStep }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    if (party.fixedTasks.has(taskIdx) && typeof valveStep !== 'number') return;
    party.fixedTasks.add(taskIdx);
    if (typeof valveStep === 'number') party.valveStep = valveStep;
    let fixerName = 'أحد أعضاء الفريق';
    for (const p of party.players.values()) { if (p.id === socket.id) { fixerName = p.name; break; } }
    io.to(party.code).emit('wall_task_fixed', {
      taskIdx,
      fixerName,
      valveStep: party.valveStep,
      totalFixed: party.fixedTasks.size
    });
  });

  socket.on('reset_valves', () => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    party.fixedTasks.clear();
    party.valveStep = 0;
    io.to(party.code).emit('valves_reset');
  });

  socket.on('puzzle_solved', ({ type }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    if (type === 'keypad') party.keypadSolved = true;
    if (type === 'simon') party.simonSolved = true;
    io.to(party.code).emit('puzzle_synced', { type });
  });


  socket.on('shadow_sync', (st) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || party.hostId !== socket.id) return;
    party.shadowEntity = {
      x: Number(st.x) || 0,
      z: Number(st.z) || 0,
      ry: Number(st.ry) || 0,
      visible: !!st.visible,
      mode: String(st.mode || 'dormant')
    };
    socket.to(party.code).emit('shadow_moved', party.shadowEntity);
  });

  socket.on('horror_event', (evt) => {
    if (!currentCode || !evt || !evt.type) return;
    const party = parties.get(currentCode);
    if (!party) return;
    const now = Date.now();
    if (party.lastHorrorAt && now - party.lastHorrorAt < 28000) return; // enforce >= 28s anti-stacking
    party.lastHorrorAt = now;
    socket.to(party.code).emit('horror_event_synced', {
      type: String(evt.type).slice(0, 32),
      x: Number(evt.x) || 0,
      z: Number(evt.z) || 0,
      fromId: socket.id
    });
  });

  socket.on('entity_sync', (entState) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || party.hostId !== socket.id) return;
    party.entity = {
      x: Number(entState.x) || 0,
      z: Number(entState.z) || 0,
      ry: Number(entState.ry) || 0,
      aiState: entState.aiState || 'patrol'
    };
    if (entState.e2) {
      party.entity2 = {
        x: Number(entState.e2.x) || 0,
        z: Number(entState.e2.z) || 0,
        ry: Number(entState.e2.ry) || 0,
        aiState: entState.e2.aiState || 'patrol',
        lvl: Number(entState.e2.lvl) || 0
      };
    }
    socket.to(party.code).emit('entity_moved', entState);
    if (party.started) {
      const now = Date.now();
      const monsters = [{ idx: 1, x: party.entity.x, z: party.entity.z, lvl: party.level }];
      if (party.entity2) monsters.push({ idx: 2, x: party.entity2.x, z: party.entity2.z, lvl: party.entity2.lvl });
      for (const mon of monsters) {
        let hitSomeone = false;
        for (const p of party.players.values()) {
          if (!p.connected || p.status !== 'alive' || !p.hasMovedOnce) continue;
          const dist = Math.hypot(mon.x - p.x, mon.z - p.z);
          if (dist <= 1.55 && now - (p.lastHitAt || 0) >= 1100) {
            p.lastHitAt = now;
            const dmg = mon.lvl === 2 ? 60 : 50;
            p.hp = Math.max(0, (typeof p.hp === 'number' ? p.hp : 100) - dmg);
            const lethal = p.hp <= 0;
            if (lethal) p.lastHitAt = now + 4500;
            io.to(party.code).emit('monster_attack_result', {
              targetId: p.id, targetName: p.name, hp: p.hp, damage: dmg, lethal,
              lvl: mon.lvl, ex: mon.x, ez: mon.z,
              px: p.x, pz: p.z, catchDur: lethal ? 4.2 : 0.48, monsterIdx: mon.idx
            });
            hitSomeone = true;
            break;
          }
        }
        if (hitSomeone) break;
      }
    }
  });

  socket.on('player_downed', () => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    for (const p of party.players.values()) {
      if (p.id === socket.id) {
        p.status = 'downed';
        io.to(party.code).emit('player_status_changed', { id: socket.id, name: p.name, status: 'downed' });
        checkTeamWipe(party);
        break;
      }
    }
  });

  socket.on('player_died', () => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    for (const p of party.players.values()) {
      if (p.id === socket.id) {
        if (p.status === 'dead') return;
        p.status = 'dead';
        p.hp = 0;
        io.to(party.code).emit('player_status_changed', { id: socket.id, name: p.name, status: 'dead' });
        if (party.hostId === socket.id) {
          const nextAlive = Array.from(party.players.values()).find((pl) => pl.connected && pl.status === 'alive' && pl.id !== socket.id);
          if (nextAlive) {
            party.hostId = nextAlive.id;
            io.to(party.hostId).emit('host_promoted');
          }
        }
        checkTeamWipe(party);
        break;
      }
    }
  });

  socket.on('monster_attack_player', ({ targetId, lvl, damage, ex, ez, monsterIdx }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || party.hostId !== socket.id || !party.started) return;
    const now = Date.now();
    for (const p of party.players.values()) {
      if (p.id === targetId) {
        if (!p.connected || p.status !== 'alive') return;
        if (now - (p.lastHitAt || 0) < 1100) return;
        p.lastHitAt = now;
        const dmg = Math.max(10, Math.min(100, Number(damage) || 50));
        p.hp = Math.max(0, (typeof p.hp === 'number' ? p.hp : 100) - dmg);
        const lethal = p.hp <= 0;
        if (lethal) p.lastHitAt = now + 4500;
        io.to(party.code).emit('monster_attack_result', {
          targetId: p.id,
          targetName: p.name,
          hp: p.hp,
          damage: dmg,
          lethal,
          lvl: Number(lvl) || 0,
          ex: Number(ex) || 0,
          ez: Number(ez) || 0,
          px: Number(p.x) || 0,
          pz: Number(p.z) || 0,
          catchDur: lethal ? 4.2 : 0.48,
          monsterIdx: Number(monsterIdx) === 2 ? 2 : 1
        });
        break;
      }
    }
  });

  socket.on('revive_player', ({ targetId }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    for (const p of party.players.values()) {
      if (p.id === targetId && p.status === 'downed') {
        p.status = 'alive';
        p.hp = 100;
        p.lastHitAt = 0;
        io.to(party.code).emit('player_status_changed', { id: targetId, name: p.name, status: 'alive' });
        break;
      }
    }
  });


  socket.on('toggle_door', ({ doorIdx, isOpen, unlocked }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    party.doors[doorIdx] = { isOpen: !!isOpen, unlocked: !!unlocked };
    io.to(party.code).emit('door_toggled', { doorIdx, isOpen: !!isOpen, unlocked: !!unlocked });
  });

  socket.on('toggle_unit', ({ unitIdx, isOpen, occupantId }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    party.units[unitIdx] = { isOpen: !!isOpen, occupantId: occupantId || null };
    socket.to(party.code).emit('unit_toggled', { unitIdx, isOpen: !!isOpen, occupantId: occupantId || null });
  });

  socket.on('monster_open_unit', ({ unitIdx, targetId }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || party.hostId !== socket.id) return;
    party.units[unitIdx] = { isOpen: true, occupantId: null };
    for (const p of party.players.values()) {
      if (p.id === targetId && p.status === 'hidden') {
        p.status = 'alive';
        io.to(party.code).emit('player_status_changed', { id: targetId, name: p.name, status: 'alive' });
        break;
      }
    }
    io.to(party.code).emit('monster_opened_unit', { unitIdx, targetId });
  });

  socket.on('move_prop', ({ propId, x, z, rotY, tiltZ }) => {
    if (!currentCode || !propId) return;
    const party = parties.get(currentCode);
    if (!party) return;
    party.props[propId] = { x: Number(x) || 0, z: Number(z) || 0, rotY: Number(rotY) || 0, tiltZ: Number(tiltZ) || 0 };
    socket.to(party.code).emit('prop_moved', { propId, ...party.props[propId] });
  });

  socket.on('pickup_loot', ({ lootId, lootType, lootName }) => {
    if (!currentCode) {
      socket.emit('loot_pickup_failed', { lootId, reason: 'لست داخل غرفة لعب نشطة', alreadyPicked: false });
      return;
    }
    const party = parties.get(currentCode);
    if (!party) {
      socket.emit('loot_pickup_failed', { lootId, reason: 'الغرفة غير موجودة', alreadyPicked: false });
      return;
    }
    if (party.pickedLootIds.has(lootId)) {
      socket.emit('loot_pickup_failed', { lootId, reason: 'تم التقاط هذا الغرض بالفعل من لاعب آخر', alreadyPicked: true });
      return;
    }
    party.pickedLootIds.add(lootId);
    if (party.droppedLoot) party.droppedLoot.delete(lootId);
    if (lootType === 'lore_doc') party.docsCollected = (party.docsCollected || 0) + 1;
    if (lootType && (lootType.startsWith('key') || lootType.startsWith('card') || lootType.endsWith('_key') || lootType.endsWith('_card'))) {
      party.sharedKeys.add(lootType);
    }
    let pickerName = 'أحد أعضاء الفريق';
    for (const p of party.players.values()) { if (p.id === socket.id) { pickerName = p.name; break; } }
    io.to(party.code).emit('loot_picked', {
      lootId,
      lootType: lootType || '',
      lootName: lootName || '',
      pickerId: socket.id,
      pickerName,
      docsCollected: party.docsCollected || 0,
      sharedKeys: Array.from(party.sharedKeys)
    });
  });

  socket.on('respawn_player', () => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    for (const p of party.players.values()) {
      if (p.id === socket.id) {
        if (p.status === 'alive' && Date.now() - (p.lastRespawnAt || 0) < 1000) return;
        p.lastRespawnAt = Date.now();
        p.status = 'alive';
        p.hp = 100;
        p.lastHitAt = 0;
        p.emote = 'none';
        p.hasMovedOnce = false;
        party.started = true;
        if (!party.hostId) party.hostId = socket.id;
        socket.emit('player_respawned', {
          isHost: party.hostId === socket.id,
          level: party.level,
          seed: party.seed,
          difficulty: party.difficulty,
          collectedIds: Array.from(party.collectedIds),
          fixedTasks: Array.from(party.fixedTasks),
          valveStep: party.valveStep,
          keypadSolved: party.keypadSolved,
          simonSolved: party.simonSolved,
          doors: party.doors,
          units: party.units,
          props: party.props,
          pickedLootIds: Array.from(party.pickedLootIds),
          droppedLoot: Array.from((party.droppedLoot || new Map()).values()),
          docsCollected: party.docsCollected || 0,
          sharedKeys: Array.from(party.sharedKeys),
          switches: party.switches,
          usedDevices: Array.from(party.usedDevices || []),
          stationStates: party.stationStates || {},
      stationStates: party.stationStates || {},
          players: serializePlayers(party)
        });
        io.to(party.code).emit('player_status_changed', { id: socket.id, name: p.name, status: 'alive' });
        broadcastPlayers(party);
        break;
      }
    }
  });

  socket.on('drop_loot', (lootData) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || !lootData || !lootData.id) return;
    party.pickedLootIds.delete(lootData.id);
    if (!party.droppedLoot) party.droppedLoot = new Map();
    party.droppedLoot.set(lootData.id, lootData);
    socket.to(party.code).emit('loot_dropped', lootData);
  });

  socket.on('give_item', ({ targetId, item, fromName }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    io.to(targetId).emit('item_received', { item, fromName });
  });

  socket.on('use_device', ({ deviceId, kind }) => {
    if (!currentCode || !deviceId) return;
    const party = parties.get(currentCode);
    if (!party || party.usedDevices.has(deviceId)) return;
    party.usedDevices.add(deviceId);
    let userName = 'أحد أعضاء الفريق';
    for (const p of party.players.values()) { if (p.id === socket.id) { userName = p.name; break; } }
    io.to(party.code).emit('device_used', { deviceId, kind: kind || 'device', userName });
  });

  socket.on('toggle_switch', ({ switchIdx, state }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    party.switches[switchIdx] = !!state;
    io.to(party.code).emit('switch_toggled', { switchIdx, state: !!state });
  });

  socket.on('player_emote', ({ emote }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    const cleanEmote = (typeof emote === 'string' && VALID_EMOTES.has(emote)) ? emote : 'none';
    for (const p of party.players.values()) {
      if (p.id === socket.id) {
        if (p.status !== 'alive') return;
        p.emote = cleanEmote;
        io.to(party.code).emit('player_emoted', { id: socket.id, emote: cleanEmote });
        break;
      }
    }
  });


  socket.on('station_lock', ({ stationId }) => {
    if (!currentCode || !stationId) return;
    const party = parties.get(currentCode);
    if (!party) return;
    if (!party.stationStates) party.stationStates = {};
    if (!party.stationStates[stationId]) party.stationStates[stationId] = { step: 0, data: {}, lockedBy: null, lockedName: null, lockedAt: 0, completed: false };
    const st = party.stationStates[stationId];
    const now = Date.now();
    if (st.lockedBy && st.lockedBy !== socket.id && (now - (st.lockedAt || 0) < 18000)) {
      const holderAlive = Array.from(party.players.values()).some(p => p.id === st.lockedBy && p.connected && p.status === 'alive');
      if (holderAlive) {
        socket.emit('station_lock_denied', { stationId, lockedName: st.lockedName || 'زميلك' });
        return;
      }
    }
    let myName = 'أحد أعضاء الفريق';
    for (const p of party.players.values()) { if (p.id === socket.id) { myName = p.name; break; } }
    st.lockedBy = socket.id;
    st.lockedName = myName;
    st.lockedAt = now;
    io.to(party.code).emit('station_locked', { stationId, lockedBy: socket.id, lockedName: myName });
  });

  socket.on('station_unlock', ({ stationId }) => {
    if (!currentCode || !stationId) return;
    const party = parties.get(currentCode);
    if (!party || !party.stationStates || !party.stationStates[stationId]) return;
    const st = party.stationStates[stationId];
    if (st.lockedBy === socket.id) {
      st.lockedBy = null;
      st.lockedName = null;
      st.lockedAt = 0;
      io.to(party.code).emit('station_unlocked', { stationId });
    }
  });

  socket.on('station_step', ({ stationId, step, patchData, completed, taskIdx }) => {
    if (!currentCode || !stationId) return;
    const party = parties.get(currentCode);
    if (!party) return;
    if (!party.stationStates) party.stationStates = {};
    if (!party.stationStates[stationId]) party.stationStates[stationId] = { step: 0, data: {}, lockedBy: null, lockedName: null, lockedAt: 0, completed: false };
    const st = party.stationStates[stationId];
    if (typeof step === 'number') st.step = Math.max(st.step || 0, step);
    if (patchData && typeof patchData === 'object') st.data = Object.assign({}, st.data || {}, patchData);
    if (completed) {
      st.completed = true;
      st.lockedBy = null;
      st.lockedName = null;
      st.lockedAt = 0;
      if (typeof taskIdx === 'number' && !party.fixedTasks.has(taskIdx)) {
        party.fixedTasks.add(taskIdx);
        let fixerName = 'أحد أعضاء الفريق';
        for (const p of party.players.values()) { if (p.id === socket.id) { fixerName = p.name; break; } }
        io.to(party.code).emit('wall_task_fixed', {
          taskIdx,
          fixerName,
          valveStep: party.valveStep,
          totalFixed: party.fixedTasks.size
        });
      }
    }
    let actorName = 'أحد أعضاء الفريق';
    for (const p of party.players.values()) { if (p.id === socket.id) { actorName = p.name; break; } }
    io.to(party.code).emit('station_step_synced', {
      stationId,
      step: st.step,
      data: st.data,
      completed: !!st.completed,
      actorId: socket.id,
      actorName
    });
  });

  socket.on('player_carry', ({ carriedProp }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    const cleanProp = (typeof carriedProp === 'string' && carriedProp.length <= 32) ? carriedProp : null;
    for (const p of party.players.values()) {
      if (p.id === socket.id) {
        p.carriedProp = cleanProp;
        socket.to(party.code).emit('player_carried', { id: socket.id, carriedProp: cleanProp });
        break;
      }
    }
  });

  socket.on('player_action_anim', ({ kind, duration }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    socket.to(party.code).emit('player_action_anim_synced', { id: socket.id, kind: String(kind || 'tool'), duration: Math.min(2, Number(duration) || 0.5) });
  });

  socket.on('player_hide', ({ hidden }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    for (const p of party.players.values()) {
      if (p.id === socket.id) {
        p.status = hidden ? 'hidden' : 'alive';
        io.to(party.code).emit('player_status_changed', { id: socket.id, name: p.name, status: p.status });
        break;
      }
    }
  });

  socket.on('leave_party', () => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    releasePlayerStationLocks(party, socket.id);
    for (const [tok, p] of party.players.entries()) {
      if (p.id === socket.id) {
        if (p.graceTimer) clearTimeout(p.graceTimer);
        party.players.delete(tok);
        break;
      }
    }
    socket.leave(currentCode);
    if (party.players.size === 0) {
      parties.delete(currentCode);
    } else {
      if (party.hostId === socket.id) {
        const nextP = Array.from(party.players.values()).find((p) => p.connected);
        party.hostId = nextP ? nextP.id : null;
        if (party.hostId) io.to(party.hostId).emit('host_promoted');
      }
      broadcastPlayers(party);
    }
    currentCode = null;
  });

  socket.on('disconnect', () => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    releasePlayerStationLocks(party, socket.id);
    let foundToken = null;
    for (const [tok, p] of party.players.entries()) {
      if (p.id === socket.id) {
        foundToken = tok;
        p.connected = false;
        p.graceTimer = setTimeout(() => {
          party.players.delete(tok);
          if (party.players.size === 0) parties.delete(party.code);
          else broadcastPlayers(party);
        }, DISCONNECT_GRACE_MS);
        break;
      }
    }
    if (party.hostId === socket.id) {
      const nextP = Array.from(party.players.values()).find((p) => p.connected && p.token !== foundToken);
      party.hostId = nextP ? nextP.id : null;
      if (party.hostId) io.to(party.hostId).emit('host_promoted');
    }
    broadcastPlayers(party);
    checkTeamWipe(party);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log('Backrooms 3D Co-op Server listening on port ' + PORT);
});
