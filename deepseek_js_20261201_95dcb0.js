const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const WORDS_FILE = path.join(__dirname, 'words.json');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin888';

app.use(express.json());
app.use(express.static('public'));

// ==================== 单词库 ====================
let wordBank = [];
function defaultWords() {
  return ['apple','banana','orange','grape','lemon','peach','water','juice','milk','coffee',
    'book','pencil','pen','paper','school','teacher','student','class','exam','test',
    'cat','dog','bird','fish','rabbit','tiger','lion','monkey','elephant','horse',
    'red','blue','green','yellow','black','white','pink','purple','brown','gray',
    'run','jump','eat','drink','sleep','walk','swim','sing','dance','read',
    'table','chair','window','door','computer','phone','music','movie','happy','sad',
    'big','small','fast','slow','hot','cold','day','night','sun','moon',
    'star','rain','snow','wind','cloud','tree','flower','grass','river','sea'];
}
function loadWords() {
  try {
    const d = JSON.parse(fs.readFileSync(WORDS_FILE, 'utf8'));
    wordBank = Array.isArray(d) && d.length > 0 ? d : defaultWords();
  } catch {
    wordBank = defaultWords();
    saveWords();
  }
}
function saveWords() {
  try { fs.writeFileSync(WORDS_FILE, JSON.stringify(wordBank, null, 2)); } catch(e){}
}
loadWords();

// ==================== 工具函数 ====================
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function genCode() {
  const C = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 5 }, () => C[Math.floor(Math.random() * C.length)]).join('');
  } while (rooms[code]);
  return code;
}
function balancedTeam(players) {
  const r = players.filter(p => p.team === 'red').length;
  const b = players.filter(p => p.team === 'blue').length;
  if (r < b) return 'red';
  if (b < r) return 'blue';
  return Math.random() < 0.5 ? 'red' : 'blue';
}
function generateBoard(firstTeam) {
  const second = firstTeam === 'red' ? 'blue' : 'red';
  const pool = shuffle([...wordBank]);
  while (pool.length < 25) pool.push(...wordBank);
  const words = pool.slice(0, 25);
  const colors = [
    ...Array(9).fill(firstTeam),
    ...Array(8).fill(second),
    ...Array(7).fill('white'),
    'black'
  ];
  shuffle(colors);
  return words.map((w, i) => ({ word: w, color: colors[i], revealed: false }));
}

// ==================== 房间状态 ====================
const rooms = {};

function publicStateFor(room, socketId) {
  const me = room.players.find(p => p.id === socketId);
  const myIsCaptain = !!(me && me.isCaptain);
  const isActiveCaptain = !!(me && me.isCaptain && me.team === room.turn);

  const board = room.board.map(c => ({
    word: c.word,
    color: (myIsCaptain || c.revealed) ? c.color : 'hidden',
    revealed: c.revealed
  }));

  const tally = {};
  for (const idx of Object.values(room.votes)) {
    tally[idx] = (tally[idx] || 0) + 1;
  }

  return {
    code: room.code,
    state: room.state,
    phase: room.phase,
    players: room.players.map(p => ({
      id: p.id, name: p.name, team: p.team,
      isCaptain: p.isCaptain, ready: p.ready, offline: !!p.offline
    })),
    board,
    turn: room.turn,
    firstTeam: myIsCaptain ? room.firstTeam : null,
    scores: room.scores,
    myId: socketId,
    myTeam: me?.team || null,
    isCaptain: myIsCaptain,
    isActiveCaptain,
    myVote: room.votes[socketId] ?? null,
    tally,
    roundNumber: room.roundNumber,
    lastRevealed: room.lastRevealed,
    currentClue: room.currentClue,
    clueAuthor: room.clueAuthor,
    needsTurnChoice: room.needsTurnChoice,
    winner: room.winner
  };
}

function broadcast(room) {
  for (const p of room.players) {
    const s = io.sockets.sockets.get(p.id);
    if (s) s.emit('state', publicStateFor(room, p.id));
  }
}

function startGame(room) {
  room.state = 'playing';
  room.roundNumber = 1;
  room.firstTeam = Math.random() < 0.5 ? 'red' : 'blue';
  room.turn = room.firstTeam;
  room.board = generateBoard(room.firstTeam);
  room.scores = { red: 0, blue: 0 };
  room.votes = {};
  room.phase = 'describe';
  room.currentClue = '';
  room.clueAuthor = null;
  room.needsTurnChoice = false;
  room.lastRevealed = null;
  room.winner = null;

  const reds = room.players.filter(p => p.team === 'red');
  const blues = room.players.filter(p => p.team === 'blue');
  room.players.forEach(p => p.isCaptain = false);
  if (reds.length) reds[Math.floor(Math.random() * reds.length)].isCaptain = true;
  if (blues.length) blues[Math.floor(Math.random() * blues.length)].isCaptain = true;

  broadcast(room);
}

function resolveVote(room) {
  const tally = {};
  for (const idx of Object.values(room.votes)) {
    tally[idx] = (tally[idx] || 0) + 1;
  }
  let max = 0, winners = [];
  for (const [idx, c] of Object.entries(tally)) {
    const i = parseInt(idx);
    if (c > max) { max = c; winners = [i]; }
    else if (c === max) winners.push(i);
  }
  if (!winners.length) return;

  const chosen = winners[Math.floor(Math.random() * winners.length)];
  const cell = room.board[chosen];
  cell.revealed = true;
  room.lastRevealed = { index: chosen, word: cell.word, color: cell.color };

  const turn = room.turn;
  const other = turn === 'red' ? 'blue' : 'red';
  let ended = false, winner = null;

  if (cell.color === 'black') {
    ended = true; winner = other;
  } else if (cell.color === turn) {
    room.scores[turn]++;
  } else if (cell.color === other) {
    room.scores[other]++;
  }

  if (!ended) {
    const allRed = room.board.filter(c => c.color === 'red').every(c => c.revealed);
    const allBlue = room.board.filter(c => c.color === 'blue').every(c => c.revealed);
    if (allRed) { ended = true; winner = 'red'; }
    else if (allBlue) { ended = true; winner = 'blue'; }
  }

  if (ended) {
    room.state = 'ended';
    room.phase = 'ended';
    room.winner = winner;
    room.votes = {};
    broadcast(room);
    return;
  }

  room.phase = 'resolve';
  room.needsTurnChoice = true;
  broadcast(room);
}

// ==================== Socket 事件 ====================
io.on('connection', socket => {

  socket.on('createRoom', ({ name }, cb) => {
    name = String(name || '').trim();
    if (!name) return cb?.({ error: '请输入昵称' });
    const code = genCode();
    rooms[code] = {
      code, hostId: socket.id, players: [], state: 'lobby', phase: 'lobby',
      board: [], turn: null, firstTeam: null, scores: { red: 0, blue: 0 },
      votes: {}, roundNumber: 0, lastRevealed: null, needsTurnChoice: false,
      currentClue: '', clueAuthor: null, winner: null
    };
    doJoin(socket, rooms[code], name, cb);
  });

  socket.on('joinRoom', ({ code, name }, cb) => {
    name = String(name || '').trim();
    code = String(code || '').toUpperCase().trim();
    if (!name) return cb?.({ error: '请输入昵称' });
    const room = rooms[code];
    if (!room) return cb?.({ error: '房间不存在' });
    if (room.state !== 'lobby') return cb?.({ error: '游戏已开始，无法加入' });
    doJoin(socket, room, name, cb);
  });

  function doJoin(socket, room, name, cb) {
    if (room.players.length >= 10) return cb?.({ error: '房间已满（最多10人）' });
    if (room.players.some(p => p.name === name)) return cb?.({ error: '昵称已被占用' });
    const team = balancedTeam(room.players);
    const p = { id: socket.id, name, team, isCaptain: false, ready: false, offline: false };
    room.players.push(p);
    socket.join(room.code);
    socket.data.code = room.code;
    cb?.({ ok: true, code: room.code });
    broadcast(room);
  }

  socket.on('toggleReady', cb => {
    const room = rooms[socket.data.code];
    if (!room || room.state !== 'lobby') return cb?.({ error: '无效' });
    const p = room.players.find(x => x.id === socket.id);
    if (!p) return cb?.({ error: '无效' });
    p.ready = !p.ready;
    broadcast(room);
    if (room.players.length >= 4 && room.players.length % 2 === 0 &&
        room.players.every(x => x.ready && !x.offline)) {
      startGame(room);
    }
    cb?.({ ok: true });
  });

  socket.on('submitClue', ({ clue }, cb) => {
    const room = rooms[socket.data.code];
    if (!room || room.state !== 'playing') return cb?.({ error: '无效' });
    const p = room.players.find(x => x.id === socket.id);
    if (!p || !p.isCaptain || p.team !== room.turn) return cb?.({ error: '只有当前回合队长可描述' });
    if (room.phase !== 'describe') return cb?.({ error: '当前不在描述阶段' });
    clue = String(clue || '').trim().slice(0, 100);
    if (!clue) return cb?.({ error: '线索不能为空' });
    room.currentClue = clue;
    room.clueAuthor = p.name;
    room.phase = 'vote';
    room.votes = {};
    broadcast(room);
    cb?.({ ok: true });
  });

  socket.on('vote', ({ index }, cb) => {
    const room = rooms[socket.data.code];
    if (!room || room.state !== 'playing') return cb?.({ error: '无效' });
    const p = room.players.find(x => x.id === socket.id);
    if (!p) return cb?.({ error: '无效' });
    if (p.team !== room.turn) return cb?.({ error: '不是你的回合' });
    if (room.phase !== 'vote') return cb?.({ error: '当前不在投票阶段' });

    const voters = room.players.filter(x => x.team === room.turn && !x.isCaptain && !x.offline);
    const captainFallback = p.isCaptain && voters.length === 0;
    if (p.isCaptain && !captainFallback) return cb?.({ error: '队长不能投票' });

    const idx = parseInt(index);
    const cell = room.board[idx];
    if (!cell || cell.revealed) return cb?.({ error: '该单词不可选' });

    room.votes[socket.id] = idx;
    const allVoted = voters.length > 0
      ? voters.every(v => room.votes[v.id] !== undefined)
      : room.votes[socket.id] !== undefined;

    if (allVoted) resolveVote(room);
    else broadcast(room);
    cb?.({ ok: true });
  });

  socket.on('turnChoice', ({ choice }, cb) => {
    const room = rooms[socket.data.code];
    if (!room || room.state !== 'playing') return cb?.({ error: '无效' });
    const p = room.players.find(x => x.id === socket.id);
    if (!p || !p.isCaptain || p.team !== room.turn) return cb?.({ error: '只有当前队长可选择' });
    if (!room.needsTurnChoice) return cb?.({ error: '当前无需选择' });

    if (choice === 'switch') room.turn = room.turn === 'red' ? 'blue' : 'red';
    room.needsTurnChoice = false;
    room.phase = 'describe';
    room.votes = {};
    room.currentClue = '';
    room.clueAuthor = null;
    room.roundNumber++;
    broadcast(room);
    cb?.({ ok: true });
  });

  socket.on('restart', () => {
    const room = rooms[socket.data.code];
    if (!room || socket.id !== room.hostId) return;
    room.state = 'lobby';
    room.phase = 'lobby';
    room.players.forEach(p => { p.ready = false; p.isCaptain = false; });
    Object.assign(room, {
      board: [], turn: null, firstTeam: null, scores: { red: 0, blue: 0 },
      votes: {}, roundNumber: 0, lastRevealed: null, needsTurnChoice: false,
      currentClue: '', clueAuthor: null, winner: null
    });
    broadcast(room);
  });

  socket.on('disconnect', () => {
    const room = rooms[socket.data.code];
    if (!room) return;
    const p = room.players.find(x => x.id === socket.id);
    if (!p) return;

    if (room.state === 'lobby') {
      room.players = room.players.filter(x => x.id !== socket.id);
      if (!room.players.length) { delete rooms[room.code]; return; }
      if (room.hostId === socket.id) room.hostId = room.players[0].id;
      broadcast(room);
    } else {
      p.offline = true;
      if (p.isCaptain) {
        const same = room.players.filter(x => x.team === p.team && x.id !== p.id && !x.offline);
        if (same.length) { p.isCaptain = false; same[0].isCaptain = true; }
      }
      if (room.phase === 'vote') {
        const voters = room.players.filter(x => x.team === room.turn && !x.isCaptain && !x.offline);
        const allVoted = voters.length > 0 && voters.every(v => room.votes[v.id] !== undefined);
        if (allVoted) resolveVote(room);
        else broadcast(room);
      } else broadcast(room);
    }
  });
});

// ==================== 单词管理 API ====================
app.get('/api/words', (req, res) => res.json(wordBank));

app.post('/api/words', (req, res) => {
  const { password, words } = req.body || {};
  if (password !== ADMIN_PASSWORD) return res.status(403).json({ error: '密码错误' });
  if (!Array.isArray(words)) return res.status(400).json({ error: '数据格式错误' });
  wordBank = [...new Set(words.map(w => String(w).trim()).filter(Boolean))];
  saveWords();
  res.json({ ok: true, count: wordBank.length });
});

server.listen(PORT, () => {
  console.log(`✅ 服务器已启动: http://localhost:${PORT}`);
  console.log(`🔧 管理后台: http://localhost:${PORT}/admin.html`);
  console.log(`🔑 管理密码: ${ADMIN_PASSWORD}`);
});