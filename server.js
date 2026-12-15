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
const parties = new Map();

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'BR-';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return parties.has(code) ? generateCode() : code;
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
    connected: p.connected
  }));
}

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
  party.pickedLootIds.clear();
  party.docsCollected = 0;
  party.sharedKeys.clear();
  party.switches = {};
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

  socket.on('create_party', ({ name, token, level = 0, difficulty = 'normal' }) => {
    const code = generateCode();
    const seed = Math.floor(Math.random() * 1000000) + 1;
    const playerToken = token || 'tok_' + socket.id;
    const party = {
      code,
      hostId: socket.id,
      level: Number(level) || 0,
      difficulty: difficulty === 'hard' ? 'hard' : 'normal',
      seed,
      started: false,
      collectedIds: new Set(),
      fixedTasks: new Set(),
      valveStep: 0,
      keypadSolved: false,
      simonSolved: false,
      doors: {},
      pickedLootIds: new Set(),
      docsCollected: 0,
      sharedKeys: new Set(),
      switches: {},
      entity: null,
      players: new Map()
    };
    party.players.set(playerToken, {
      id: socket.id,
      token: playerToken,
      name: String(name || 'المستكشف').trim().slice(0, 16) || 'المستكشف',
      x: 0, y: 1.65, z: 0, yaw: 0,
      flashlightOn: true,
      sprinting: false,
      noise: 0,
      hp: 100,
      lastHitAt: 0,
      status: 'alive',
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
      difficulty: party.difficulty,
      started: false,
      players: serializePlayers(party)
    });
  });

  socket.on('join_party', ({ code, name, token }) => {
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
        name: String(name || 'صديق').trim().slice(0, 16) || 'صديق',
        x: 0, y: 1.65, z: 0, yaw: 0,
        flashlightOn: true,
        sprinting: false,
        noise: 0,
        hp: 100,
        lastHitAt: 0,
        status: 'alive',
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
      difficulty: party.difficulty,
      started: party.started,
      collectedIds: Array.from(party.collectedIds),
      fixedTasks: Array.from(party.fixedTasks),
      valveStep: party.valveStep,
      keypadSolved: party.keypadSolved,
      simonSolved: party.simonSolved,
      doors: party.doors,
      pickedLootIds: Array.from(party.pickedLootIds),
      docsCollected: party.docsCollected || 0,
      sharedKeys: Array.from(party.sharedKeys || []),
      switches: party.switches,
      players: serializePlayers(party)
    });
    broadcastPlayers(party);
  });

  socket.on('start_game', ({ level, difficulty }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || party.hostId !== socket.id) return;
    party.level = Number(level) || 0;
    party.difficulty = difficulty === 'hard' ? 'hard' : 'normal';
    party.seed = Math.floor(Math.random() * 1000000) + 1;
    party.collectedIds.clear();
    party.fixedTasks.clear();
    party.valveStep = 0;
    party.keypadSolved = false;
    party.simonSolved = false;
    party.doors = {};
    party.pickedLootIds.clear();
    party.docsCollected = 0;
    party.sharedKeys.clear();
    party.switches = {};
    party.entity = null;
    party.started = true;
    for (const p of party.players.values()) {
      p.status = 'alive';
      p.noise = 0;
      p.hp = 100;
      p.lastHitAt = 0;
      p.hasMovedOnce = false;
    }
    io.to(party.code).emit('game_started', {
      seed: party.seed,
      level: party.level,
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
    party.pickedLootIds.clear();
    party.docsCollected = 0;
    party.sharedKeys.clear();
    party.switches = {};
    party.entity = null;
    for (const p of party.players.values()) {
      if (p.status === 'downed' || p.status === 'dead') p.status = 'alive';
      p.hp = 100; p.lastHitAt = 0; p.hasMovedOnce = false;
    }
    io.to(party.code).emit('level_advanced', {
      level: party.level,
      seed: party.seed,
      players: serializePlayers(party)
    });
  }

  socket.on('advance_level', ({ nextLevel }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || !party.started) return;
    if (Number(nextLevel) <= party.level) return;
    advancePartyToLevel(party, nextLevel);
  });

  socket.on('request_advance_level', () => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || !party.started) return;
    if (party.level >= 4) {
      party.started = false;
      io.to(party.code).emit('team_won');
      return;
    }
    advancePartyToLevel(party, party.level + 1);
  });

  socket.on('team_victory', () => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    party.started = false;
    io.to(party.code).emit('team_won');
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
        p.hasMovedOnce = true;
        socket.to(party.code).emit('player_moved', { id: socket.id, ...state });
        if (party.started && party.entity && p.connected && p.status === 'alive') {
          const dist = Math.hypot(party.entity.x - p.x, party.entity.z - p.z);
          if (dist <= 1.55) {
            const now = Date.now();
            if (now - (p.lastHitAt || 0) >= 1100) {
              p.lastHitAt = now;
              const dmg = party.level === 2 ? 60 : 50;
              p.hp = Math.max(0, (typeof p.hp === 'number' ? p.hp : 100) - dmg);
              const lethal = p.hp <= 0;
              io.to(party.code).emit('monster_attack_result', {
                targetId: p.id, targetName: p.name, hp: p.hp, damage: dmg, lethal,
                lvl: party.level, ex: party.entity.x, ez: party.entity.z
              });
            }
          }
        }
        break;
      }
    }
  });

  socket.on('collect_item', (itemIdx) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || party.collectedIds.has(itemIdx)) return;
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
    socket.to(party.code).emit('entity_moved', entState);
    if (party.started) {
      const now = Date.now();
      for (const p of party.players.values()) {
        if (!p.connected || p.status !== 'alive' || !p.hasMovedOnce) continue;
        const dist = Math.hypot(party.entity.x - p.x, party.entity.z - p.z);
        if (dist <= 1.55 && now - (p.lastHitAt || 0) >= 1100) {
          p.lastHitAt = now;
          const dmg = party.level === 2 ? 60 : 50;
          p.hp = Math.max(0, (typeof p.hp === 'number' ? p.hp : 100) - dmg);
          const lethal = p.hp <= 0;
          io.to(party.code).emit('monster_attack_result', {
            targetId: p.id, targetName: p.name, hp: p.hp, damage: dmg, lethal,
            lvl: party.level, ex: party.entity.x, ez: party.entity.z
          });
          break;
        }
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

  socket.on('monster_attack_player', ({ targetId, lvl, damage, ex, ez }) => {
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
        io.to(party.code).emit('monster_attack_result', {
          targetId: p.id,
          targetName: p.name,
          hp: p.hp,
          damage: dmg,
          lethal,
          lvl: Number(lvl) || 0,
          ex: Number(ex) || 0,
          ez: Number(ez) || 0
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

  socket.on('pickup_loot', ({ lootId, lootType, lootName }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party || party.pickedLootIds.has(lootId)) return;
    party.pickedLootIds.add(lootId);
    if (lootType === 'lore_doc') party.docsCollected = (party.docsCollected || 0) + 1;
    if (lootType && (lootType.startsWith('key') || lootType.startsWith('card'))) {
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
        p.status = 'alive';
        p.hp = 100;
        p.lastHitAt = 0;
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
          pickedLootIds: Array.from(party.pickedLootIds),
          docsCollected: party.docsCollected || 0,
          sharedKeys: Array.from(party.sharedKeys),
          switches: party.switches,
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
    if (!party) return;
    if (lootData && lootData.id) party.pickedLootIds.delete(lootData.id);
    io.to(party.code).emit('loot_dropped', lootData);
  });

  socket.on('give_item', ({ targetId, item, fromName }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    io.to(targetId).emit('item_received', { item, fromName });
  });

  socket.on('toggle_switch', ({ switchIdx, state }) => {
    if (!currentCode) return;
    const party = parties.get(currentCode);
    if (!party) return;
    party.switches[switchIdx] = !!state;
    io.to(party.code).emit('switch_toggled', { switchIdx, state: !!state });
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
