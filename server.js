// QuackOnline - servidor de salas (lobby)
// Node.js 18+. Fala WebSocket no caminho /ws. Usa o pacote "pg" para o banco do ranking.
//
// O servidor so organiza: apelidos, lista de sessoes, chat, "pronto" e o repasse do codigo
// do host. O jogo em si vai direto de um PC para o outro pelo DuckStation Netplay.

'use strict';

const http = require('http');
const crypto = require('crypto');
const ranking = require('./ranking');

// contas e ranking (banco de dados Neon pela variavel DATABASE_URL)
let store = ranking.createStore();
store.init().catch((e) => {
  console.error('Ranking: erro ao preparar o banco (', e.message, '). Usando memoria ate reiniciar.');
  store = new ranking.MemoryStore();
});

const MAX_SPECTATORS = 2; // no maximo 2 pessoas assistindo (igual ao DuckStation, core/netplay.h)
const PORT = parseInt(process.env.PORT || '8080', 10);
const MAX_USERS = 500;
const MAX_MESSAGE_BYTES = 8 * 1024;
const MAX_CHAT_LENGTH = 200;
const MAX_NICK_LENGTH = 12; // apelido curto: cabe numa linha na lista de jogadores (igual ao QuackOnline)
const MAX_SESSION_NAME = 40;
const PING_INTERVAL_MS = 25000;
const CHAT_HISTORY = 30;

// ---------------------------------------------------------------------------
// WebSocket minimo (RFC 6455): handshake, quadros de texto, ping/pong, close
// ---------------------------------------------------------------------------

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class Connection {
  constructor(socket, onMessage, onClose) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.closed = false;
    this.alive = true;

    socket.setNoDelay(true);
    socket.on('data', (data) => this._onData(data));
    socket.on('close', () => this._finish());
    socket.on('error', () => this._finish());
  }

  send(obj) {
    if (this.closed) return;
    this._sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  ping() {
    if (this.closed) return;
    if (!this.alive) {
      this.close();
      return;
    }
    this.alive = false;
    this._sendFrame(0x9, Buffer.alloc(0));
  }

  close() {
    if (this.closed) return;
    try {
      this._sendFrame(0x8, Buffer.alloc(0));
    } catch (e) {}
    this.socket.end();
    this._finish();
  }

  _finish() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.destroy();
    } catch (e) {}
    this.onClose();
  }

  _sendFrame(opcode, payload) {
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  _onData(data) {
    this.buffer = Buffer.concat([this.buffer, data]);
    if (this.buffer.length > MAX_MESSAGE_BYTES * 4) {
      this.close();
      return;
    }

    for (;;) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE_BYTES)) {
          this.close();
          return;
        }
        len = Number(big);
        offset = 10;
      }

      if (len > MAX_MESSAGE_BYTES || !masked) {
        // clientes sempre mascaram; mensagem grande demais = desconecta
        this.close();
        return;
      }

      if (this.buffer.length < offset + 4 + len) return;
      const mask = this.buffer.subarray(offset, offset + 4);
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) payload[i] = this.buffer[offset + 4 + i] ^ mask[i & 3];
      this.buffer = this.buffer.subarray(offset + 4 + len);

      if (opcode === 0x8) {
        this.close();
        return;
      } else if (opcode === 0x9) {
        this._sendFrame(0xA, payload);
      } else if (opcode === 0xA) {
        this.alive = true;
      } else if (opcode === 0x1 || opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          this.alive = true;
          let msg;
          try {
            msg = JSON.parse(text);
          } catch (e) {
            continue;
          }
          if (msg && typeof msg === 'object') this.onMessage(msg);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Estado do lobby
// ---------------------------------------------------------------------------

let nextUserId = 1;
let nextSessionId = 1;
const users = new Map(); // id -> user
const sessions = new Map(); // id -> session
const lobbyChat = [];

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  // remove caracteres de controle e espacos sobrando
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function userStatus(u) {
  if (!u.sessionId) return 'livre';
  const s = sessions.get(u.sessionId);
  if (!s) return 'livre';
  if (s.spectators.includes(u.id)) return 'assistindo';
  return s.status === 'playing' || s.status === 'starting' ? 'jogando' : 'na sala';
}

// Distancia aproximada (km) entre dois jogadores, pela localizacao do IP (cidade aproximada).
// As coordenadas nunca sao enviadas aos jogadores: so a distancia. -1 = desconhecida.
function distanceKm(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return -1;
  if (a === b) return 0;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h))));
}

// viewer: quem vai receber a lista (a distancia e calculada em relacao a ele)
function publicUser(u, viewer) {
  return {
    id: u.id,
    nick: u.nick,
    status: userStatus(u),
    build: u.build,
    country: u.country || '',
    km: distanceKm(viewer, u),
    rank: u.rank || '?',
    rating: u.rating || 0,
  };
}

function usersFor(viewer) {
  return [...users.values()].filter((u) => u.loggedIn).map((u) => publicUser(u, viewer));
}

function sessionsFor(viewer) {
  return [...sessions.values()].map((s) => publicSession(s, viewer));
}

function publicSession(s, viewer) {
  const host = users.get(s.hostId);
  return {
    id: s.id,
    name: s.name,
    host: host ? host.nick : '?',
    hostCountry: host ? host.country || '' : '',
    hostRank: host ? host.rank || '?' : '?',
    hostKm: distanceKm(viewer, host),
    game: s.game,
    serial: s.serial,
    build: s.build,
    players: s.players.length,
    maxPlayers: s.maxPlayers,
    spectators: s.spectators.length,
    status: s.status,
    hasPassword: !!s.password,
    allowSpectators: s.allowSpectators !== false,
    maxSpectators: MAX_SPECTATORS,
  };
}

// so e ranqueada se os dois jogadores escolherem "ranqueada"
function bothRanked(s) {
  return s.players.length === 2 && s.players.every((id) => s.mode[id] === 'ranked');
}

function sessionDetail(s) {
  const p1 = users.get(s.players[0]);
  const p2 = users.get(s.players[1]);
  return {
    ...publicSession(s, null),
    hostId: s.hostId,
    delay: s.delay,
    ranked: bothRanked(s), // vai ser ranqueada se comecar agora
    rankedMatch: !!s.rankedMatch, // a partida em andamento/ultima e ranqueada
    playersKm: p2 ? distanceKm(p1, p2) : -1, // distancia entre 1P e 2P (sugestao do atraso)
    members: s.players.map((id, index) => {
      const u = users.get(id);
      return {
        id,
        nick: u ? u.nick : '?',
        slot: index + 1,
        ready: !!s.ready[id],
        country: u ? u.country || '' : '',
        ping: u ? u.rtt || 0 : 0,
        rank: u ? u.rank || '?' : '?',
        rating: u ? u.rating || 0 : 0,
        mode: s.mode[id] || '', // 'ranked', 'casual' ou '' (ainda nao escolheu)
      };
    }),
    watchers: s.spectators.map((id) => {
      const u = users.get(id);
      return { id, nick: u ? u.nick : '?', country: u ? u.country || '' : '' };
    }),
    chat: s.chat,
  };
}

function broadcast(obj, filter) {
  for (const u of users.values()) {
    if (!u.loggedIn) continue;
    if (filter && !filter(u)) continue;
    u.conn.send(obj);
  }
}

function broadcastUsers() {
  for (const u of users.values()) {
    if (u.loggedIn) u.conn.send({ type: 'users', users: usersFor(u) });
  }
}

function broadcastSessions() {
  for (const u of users.values()) {
    if (u.loggedIn) u.conn.send({ type: 'sessions', sessions: sessionsFor(u) });
  }
}

function sendSessionToMembers(s) {
  const detail = sessionDetail(s);
  for (const id of [...s.players, ...s.spectators]) {
    const u = users.get(id);
    if (u) u.conn.send({ type: 'session', session: detail });
  }
}

// key/args: o QuackOnline traduz as mensagens do sistema para o idioma de cada jogador
function sessionChat(s, from, text, system, key, args) {
  const line = { from, text, system: !!system, t: Date.now() };
  if (key) {
    line.key = key;
    line.args = args || [];
  }
  s.chat.push(line);
  if (s.chat.length > CHAT_HISTORY) s.chat.shift();
  for (const id of [...s.players, ...s.spectators]) {
    const u = users.get(id);
    if (u) u.conn.send({ type: 'chat', scope: 'session', ...line });
  }
}

function lobbyChatLine(from, text, system) {
  const line = { from, text, system: !!system, t: Date.now() };
  lobbyChat.push(line);
  if (lobbyChat.length > CHAT_HISTORY) lobbyChat.shift();
  broadcast({ type: 'chat', scope: 'lobby', ...line });
}

// ---------------------------------------------------------------------------
// Entrada com apelido + senha (a conta e criada sozinha na primeira vez)
// ---------------------------------------------------------------------------

const MIN_PASSWORD = 4;

async function login(u, msg) {
  const nick = cleanText(msg.nick, MAX_NICK_LENGTH);
  if (nick.length < 2) {
    sendError(u, 'nick_short', [], 'O apelido precisa ter pelo menos 2 letras.', 'nick');
    return;
  }
  const password = typeof msg.password === 'string' ? msg.password : '';
  if (typeof msg.password !== 'string') {
    // QuackOnline antigo (sem campo de senha)
    sendError(u, 'need_update', [], 'Atualize o QuackOnline para a versão nova (com senha e ranking).', 'nick');
    return;
  }
  if (password.length < MIN_PASSWORD || password.length > 64) {
    sendError(u, 'password_short', [String(MIN_PASSWORD)], `A senha precisa ter pelo menos ${MIN_PASSWORD} caracteres.`, 'nick');
    return;
  }

  const nickKey = nick.toLowerCase();
  let player = await store.getPlayer(nickKey);
  let created = false;
  if (!player) {
    const salt = crypto.randomBytes(16).toString('hex');
    player = await store.createPlayer(nick, nickKey, salt, ranking.hashPassword(password, salt));
    if (!player) player = await store.getPlayer(nickKey); // alguem criou no mesmo instante
    else created = true;
  }
  let passwordWasReset = false;
  if (!created && !player.pass_hash) {
    // um administrador apagou a senha: a senha digitada agora vira a nova senha
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = ranking.hashPassword(password, salt);
    await store.setPassword(player.id, salt, hash);
    player.salt = salt;
    player.pass_hash = hash;
    passwordWasReset = true;
  }
  if (!created && !ranking.checkPassword(password, player.salt, player.pass_hash)) {
    sendError(u, 'wrong_login', [], 'Senha errada para esse apelido. Se o apelido não é seu, escolha outro.', 'nick');
    return;
  }
  if (u.conn.closed) return;

  // a mesma conta aberta em outro lugar: a conexao antiga sai
  for (const o of [...users.values()]) {
    if (o !== u && o.loggedIn && o.nick.toLowerCase() === nickKey) o.conn.close();
  }

  u.nick = player.nick;
  u.build = cleanText(msg.build, 40);
  u.playerId = player.id;
  setRankInfo(u, player);
  u.loggedIn = true;
  u.conn.send({
    type: 'welcome',
    you: { id: u.id, nick: u.nick, rank: u.rank, rating: u.rating, created },
    users: usersFor(u),
    sessions: sessionsFor(u),
    chat: lobbyChat,
  });
  resendPendingResults(u);
  if (passwordWasReset) {
    privateLine(u, 'Sua senha foi redefinida: a senha que você acabou de digitar é a sua nova senha.', 'password_was_reset', []);
  }
  broadcastUsers();
}

// ---------------------------------------------------------------------------
// Administradores (Render > Environment > ADMIN_NICKS, ex.: "Cadu,Frances")
// ---------------------------------------------------------------------------

const ADMIN_NICKS = new Set(
  (process.env.ADMIN_NICKS || '')
    .split(',')
    .map((n) => n.trim().toLowerCase())
    .filter(Boolean)
);

function isAdmin(u) {
  return u.loggedIn && !!u.playerId && ADMIN_NICKS.has(u.nick.toLowerCase());
}

function sendChatText(u, msg, text) {
  if (msg.scope === 'session') {
    const s = sessions.get(u.sessionId);
    if (s) sessionChat(s, u.nick, text, false);
  } else {
    lobbyChatLine(u.nick, text, false);
  }
}

// /registrar ranqueada Jonas JorgePuerto 0x1 0x4 6x0 br ua
//   tipo (ranqueada ou amistosa), os dois apelidos, os placares (gols do 1o apelido primeiro)
//   e, se quiser, as selecoes dos dois no final (codigo da bandeira: br, ar, gb-eng...)
const REGISTER_USAGE =
  'Use assim: /registrar ranqueada Jonas Jorge 0x1 0x4 6x0 Brasil Ucrania  (ou amistosa; placar com os gols do 1º apelido primeiro; seleções no final são opcionais; nome com espaço vai junto: PaisDeGales, ArabiaSaudita)';

async function registerCommand(u, args) {
  const usage = () => privateLine(u, REGISTER_USAGE, 'register_usage', []);
  if (args.length < 4) return usage();
  const kind = args[0].toLowerCase();
  const ranked = ['ranqueada', 'ranked', 'rank', 'clasificatoria'].includes(kind);
  const friendly = ['amistosa', 'amistoso', 'casual', 'friendly'].includes(kind);
  if (!ranked && !friendly) return usage();

  const nick1 = cleanText(args[1], MAX_NICK_LENGTH);
  const nick2 = cleanText(args[2], MAX_NICK_LENGTH);
  let rest = args.slice(3);
  let team1 = '';
  let team2 = '';
  if (rest.length >= 2 && teamFromText(rest[rest.length - 2]) && teamFromText(rest[rest.length - 1])) {
    team1 = teamFromText(rest[rest.length - 2]);
    team2 = teamFromText(rest[rest.length - 1]);
    rest = rest.slice(0, -2);
  }
  const games = [];
  for (const token of rest) {
    const m = /^(\d{1,2})[xX\-:](\d{1,2})$/.exec(token);
    if (!m) return usage();
    games.push([parseInt(m[1], 10), parseInt(m[2], 10), team1, team2]);
  }
  if (!games.length || games.length > MAX_RESULT_GAMES) return usage();
  if (!nick1 || !nick2 || nick1.toLowerCase() === nick2.toLowerCase()) return usage();

  try {
    const p1 = await store.getPlayer(nick1.toLowerCase());
    const p2 = await store.getPlayer(nick2.toLowerCase());
    if (!p1 || !p2) {
      const missing = !p1 ? nick1 : nick2;
      privateLine(u, `Não existe conta com o apelido ${missing}.`, 'reset_not_found', [missing]);
      return;
    }
    const g1 = games.reduce((t, g) => t + g[0], 0);
    const g2 = games.reduce((t, g) => t + g[1], 0);
    const list = games.map((g) => `${g[0]}x${g[1]}`).join(', ');
    const sign = (d) => (d >= 0 ? `+${d}` : `${d}`);

    if (friendly) {
      await store.applyFriendlies(p1.id, p2.id, games);
      console.log(`amistosa registrada por ${u.nick}: ${p1.nick} ${list} ${p2.nick}`);
      lobbyChatLine(
        '',
        `${u.nick} registrou amistosa(s): ${p1.nick} ${list} ${p2.nick} (gols ${g1} x ${g2}).`,
        true,
        'register_friendly',
        [u.nick, p1.nick, list, p2.nick, `${g1} x ${g2}`]
      );
      if (u.sessionId) privateLine(u, `Registrado: amistosa(s) ${p1.nick} ${list} ${p2.nick}.`, '', []);
      return;
    }

    const change = await store.applyResults(p1.id, p2.id, games);
    if (!change) {
      privateLine(u, 'Não foi possível registrar agora. Tente de novo.', 'reset_failed', []);
      return;
    }
    for (const p of [change.p1, change.p2]) {
      for (const m of users.values()) if (m.playerId === p.id) setRankInfo(m, p);
    }
    console.log(`ranqueada registrada por ${u.nick}: ${p1.nick} ${list} ${p2.nick}`);
    lobbyChatLine(
      '',
      `${u.nick} registrou ranqueada(s): ${p1.nick} ${list} ${p2.nick}. Pontos: ${p1.nick} ${sign(change.delta1)}, ${p2.nick} ${sign(change.delta2)}`,
      true,
      'register_ranked',
      [u.nick, p1.nick, list, p2.nick, sign(change.delta1), sign(change.delta2)]
    );
    if (u.sessionId) privateLine(u, `Registrado: ranqueada(s) ${p1.nick} ${list} ${p2.nick}.`, '', []);
    broadcastUsers();
  } catch (e) {
    console.error('erro ao registrar:', e.message);
    privateLine(u, 'Não foi possível registrar agora. Tente de novo.', 'reset_failed', []);
  }
}

// mensagem do sistema so para uma pessoa
function privateLine(u, text, key, args) {
  const scope = u.sessionId ? 'session' : 'lobby'; // aparece no chat que a pessoa esta vendo
  u.conn.send({ type: 'chat', scope, from: '', text, system: true, key, args: args || [], t: Date.now() });
}

// comandos que comecam com "/" no chat; retorna true se era comando (nao vai para o chat)
async function chatCommand(u, text) {
  if (!text.startsWith('/')) return false;
  const [command, ...rest] = text.slice(1).trim().split(/\s+/);
  const name = (command || '').toLowerCase();
  if (name === 'registrar' || name === 'register') {
    if (!isAdmin(u)) {
      privateLine(u, 'Esse comando é só para administradores.', 'admin_only', []);
      return true;
    }
    await registerCommand(u, rest);
    return true;
  }
  if (name !== 'resetsenha' && name !== 'resetpassword' && name !== 'resetarsenha') return false;

  if (!isAdmin(u)) {
    privateLine(u, 'Esse comando é só para administradores.', 'admin_only', []);
    return true;
  }
  const target = cleanText(rest.join(' '), MAX_NICK_LENGTH);
  if (!target) {
    privateLine(u, 'Use assim: /resetsenha apelido', 'reset_usage', []);
    return true;
  }
  try {
    const player = await store.resetPassword(target.toLowerCase());
    if (!player) {
      privateLine(u, `Não existe conta com o apelido ${target}.`, 'reset_not_found', [target]);
      return true;
    }
    console.log(`senha apagada: ${player.nick} (por ${u.nick})`);
    privateLine(
      u,
      `Senha de ${player.nick} apagada. Na próxima vez que ${player.nick} entrar, a senha digitada vira a nova senha.`,
      'reset_done',
      [player.nick]
    );
  } catch (e) {
    console.error('erro ao apagar senha:', e.message);
    privateLine(u, 'Não foi possível apagar a senha agora. Tente de novo.', 'reset_failed', []);
  }
  return true;
}

function setRankInfo(u, player) {
  const pub = ranking.publicPlayer(player);
  u.rank = pub.rank;
  u.rating = pub.rating;
  u.games = pub.games;
  u.record = { wins: pub.wins, draws: pub.draws, losses: pub.losses };
}

// ---------------------------------------------------------------------------
// Resultado das partidas: os dois jogadores informam o placar; so conta se for igual
// ---------------------------------------------------------------------------

const RESULT_TIMEOUT_MS = 10 * 60 * 1000; // tempo para os dois informarem os placares
const MAX_RESULT_GAMES = 20; // partidas por sessao do emulador
const TEAM_CODE = /^[a-z]{2}(-[a-z]{3})?$/;

// nomes das selecoes do WE4 (pt, en, es) -> codigo da bandeira, para o /registrar aceitar o nome
const TEAM_NAMES = new Map([
  ['gb-eng', ['Inglaterra', 'England']],
  ['gb-sct', ['Escócia', 'Scotland', 'Escocia']],
  ['gb-wls', ['País de Gales', 'Wales', 'Gales']],
  ['gb-nir', ['Irlanda do Norte', 'Northern Ireland', 'Irlanda del Norte']],
  ['ie', ['Irlanda', 'Ireland']],
  ['pt', ['Portugal']],
  ['es', ['Espanha', 'Spain', 'España']],
  ['fr', ['França', 'France', 'Francia']],
  ['be', ['Bélgica', 'Belgium']],
  ['nl', ['Holanda', 'Netherlands']],
  ['ch', ['Suíça', 'Switzerland', 'Suiza']],
  ['it', ['Itália', 'Italy', 'Italia']],
  ['de', ['Alemanha', 'Germany', 'Alemania']],
  ['dk', ['Dinamarca', 'Denmark']],
  ['no', ['Noruega', 'Norway']],
  ['se', ['Suécia', 'Sweden', 'Suecia']],
  ['fi', ['Finlândia', 'Finland', 'Finlandia']],
  ['pl', ['Polônia', 'Poland', 'Polonia']],
  ['cz', ['República Tcheca', 'Czech Republic', 'República Checa']],
  ['sk', ['Eslováquia', 'Slovakia', 'Eslovaquia']],
  ['at', ['Áustria', 'Austria']],
  ['hu', ['Hungria', 'Hungary', 'Hungría']],
  ['ro', ['Romênia', 'Romania', 'Rumania']],
  ['bg', ['Bulgária', 'Bulgaria']],
  ['rs', ['Iugoslávia', 'Yugoslavia']],
  ['hr', ['Croácia', 'Croatia', 'Croacia']],
  ['si', ['Eslovênia', 'Slovenia', 'Eslovenia']],
  ['gr', ['Grécia', 'Greece', 'Grecia']],
  ['tr', ['Turquia', 'Turkey', 'Turquía']],
  ['ru', ['Rússia', 'Russia', 'Rusia']],
  ['ua', ['Ucrânia', 'Ukraine', 'Ucrania']],
  ['il', ['Israel']],
  ['ma', ['Marrocos', 'Morocco', 'Marruecos']],
  ['tn', ['Tunísia', 'Tunisia', 'Túnez']],
  ['eg', ['Egito', 'Egypt', 'Egipto']],
  ['ng', ['Nigéria', 'Nigeria']],
  ['cm', ['Camarões', 'Cameroon', 'Camerún']],
  ['za', ['África do Sul', 'South Africa', 'Sudáfrica']],
  ['us', ['Estados Unidos', 'United States']],
  ['mx', ['México', 'Mexico']],
  ['jm', ['Jamaica']],
  ['ca', ['Canadá', 'Canada']],
  ['co', ['Colômbia', 'Colombia']],
  ['br', ['Brasil', 'Brazil']],
  ['ar', ['Argentina']],
  ['uy', ['Uruguai', 'Uruguay']],
  ['cl', ['Chile']],
  ['py', ['Paraguai', 'Paraguay']],
  ['pe', ['Peru', 'Perú']],
  ['ec', ['Equador', 'Ecuador']],
  ['jp', ['Japão', 'Japan', 'Japón']],
  ['kr', ['Coreia do Sul', 'South Korea', 'Corea del Sur']],
  ['cn', ['China']],
  ['sa', ['Arábia Saudita', 'Saudi Arabia', 'Arabia Saudita']],
  ['ir', ['Irã', 'Iran', 'Irán']],
  ['au', ['Austrália', 'Australia']]
]);
const EXTRA_TEAM_NAMES = { gales: 'gb-wls', eua: 'us', usa: 'us', coreia: 'kr', korea: 'kr', iugoslavia: 'rs', servia: 'rs', tchecia: 'cz', holland: 'nl', paisesbaixos: 'nl' };

// "Brasil", "brasil", "BRASIL", "pais-de-gales", "PaisDeGales", "br" -> codigo
function teamFromText(text) {
  const raw = String(text || '').toLowerCase();
  if (TEAM_CODE.test(raw) && [...TEAM_NAMES.keys()].includes(raw)) return raw;
  const key = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]/g, '');
  if (!key) return '';
  if (EXTRA_TEAM_NAMES[key]) return EXTRA_TEAM_NAMES[key];
  for (const [code, names] of TEAM_NAMES) {
    for (const n of names) {
      if (n.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]/g, '') === key) return code;
    }
  }
  return TEAM_CODE.test(raw) ? raw : '';
}
let nextResultId = 1;

// fim da partida (host ou convidado fechou o DuckStation): a sessao volta a esperar e pede o placar
function endMatch(s) {
  const wasPlaying = s.status === 'playing' && s.match && s.match.playerIds.length === 2;
  s.status = 'waiting';
  s.hostCode = '';
  for (const id of s.players) s.ready[id] = false;
  sessionChat(s, '', 'A partida terminou.', true, 'match_ended');
  sendSessionToMembers(s);
  if (wasPlaying) askResult(s); // os dois informam o placar (ranqueada: ranking; amistosa: so historico)
  s.match = null;
  broadcastSessions();
  broadcastUsers();
}

// resultados esperando o placar, por id (continuam valendo mesmo se a sala fechar)
const openResults = new Map();

function onlineByPlayer(playerId) {
  return [...users.values()].filter((m) => m.loggedIn && m.playerId === playerId);
}

function reportMessage(r) {
  return {
    type: 'report_result',
    id: r.id,
    p1: { nick: r.nicks[0] },
    p2: { nick: r.nicks[1] },
    timeout: Math.max(1, Math.round((r.deadline - Date.now()) / 1000)),
    maxGames: MAX_RESULT_GAMES,
    ranked: r.ranked,
  };
}

// quem entrar de novo (caiu, reabriu o QuackOnline) com placar pendente recebe a janela outra vez
function resendPendingResults(u) {
  for (const s of openResults.values()) {
    const r = s.result;
    if (r && r.playerIds.includes(u.playerId) && !r.reports.has(u.playerId)) u.conn.send(reportMessage(r));
  }
}

// aviso do resultado: no chat da sala e, para quem nao esta nela, so para o jogador
function resultLine(s, r, text, system, key, args) {
  const alive = sessions.get(s.id) === s;
  if (alive) sessionChat(s, '', text, true, key, args);
  for (const pid of r.playerIds) {
    for (const m of onlineByPlayer(pid)) {
      if (!alive || m.sessionId !== s.id) privateLine(m, text, key, args);
    }
  }
}

function askResult(s) {
  if (!s.match || s.match.playerIds.length !== 2) return;
  if (s.result) finishResult(s, 'timeout');

  const r = {
    id: nextResultId++,
    playerIds: [...s.match.playerIds],
    nicks: [...s.match.nicks],
    reports: new Map(),
    timer: null,
    deadline: Date.now() + RESULT_TIMEOUT_MS,
    ranked: !!s.rankedMatch,
  };
  r.timer = setTimeout(() => finishResult(s, 'timeout'), RESULT_TIMEOUT_MS);
  s.result = r;
  openResults.set(r.id, s);
  for (const pid of r.playerIds) for (const m of onlineByPlayer(pid)) m.conn.send(reportMessage(r));
}

// amistosa: so o historico pessoal (sem pontos de rank)
function finishFriendly(s, r, outcome, info) {
  if (outcome === 'timeout') {
    resultLine(s, r, 'Amistosa: o placar não foi informado pelos dois, então não foi para o histórico.', true, 'friendly_timeout');
    return;
  }
  if (outcome === 'mismatch') {
    resultLine(s, r, 'Amistosa: os placares enviados não batem, então não foram para o histórico.', true, 'friendly_mismatch');
    return;
  }
  const games = info.goals;
  const g1 = games.reduce((t, g) => t + g[0], 0);
  const g2 = games.reduce((t, g) => t + g[1], 0);
  if (games.length === 1) {
    resultLine(
      s,
      r,
      `Amistosa registrada no histórico: ${r.nicks[0]} ${g1} x ${g2} ${r.nicks[1]}`,
      true,
      'friendly_ok',
      [r.nicks[0], String(g1), String(g2), r.nicks[1]]
    );
    return;
  }
  const w1 = games.filter((g) => g[0] > g[1]).length;
  const w2 = games.filter((g) => g[1] > g[0]).length;
  const dr = games.length - w1 - w2;
  resultLine(
    s,
    r,
    `Amistosas registradas no histórico (${games.length} partidas): ${r.nicks[0]} ${w1} vitória(s), ${r.nicks[1]} ${w2} vitória(s), ${dr} empate(s). Gols: ${g1} x ${g2}`,
    true,
    'friendly_ok_multi',
    [r.nicks[0], r.nicks[1], String(games.length), String(w1), String(w2), String(dr), `${g1} x ${g2}`]
  );
}

function finishResult(s, outcome, info) {
  const r = s.result;
  if (!r) return;
  clearTimeout(r.timer);
  s.result = null;
  openResults.delete(r.id);
  for (const pid of r.playerIds) {
    for (const m of onlineByPlayer(pid)) m.conn.send({ type: 'result_closed', id: r.id });
  }
  if (!r.ranked) {
    finishFriendly(s, r, outcome, info);
    if (sessions.get(s.id) === s) sendSessionToMembers(s);
    return;
  }
  if (outcome === 'timeout') {
    resultLine(s, r, 'Resultado não informado pelos dois jogadores: a partida não contou para o ranking.', true, 'result_timeout');
  } else if (outcome === 'mismatch') {
    resultLine(s, r, 'Os resultados enviados não batem: a partida não contou para o ranking.', true, 'result_mismatch');
  } else if (outcome === 'ok') {
    const games = info.goals;
    const d1 = info.change.delta1;
    const d2 = info.change.delta2;
    const sign = (d) => (d >= 0 ? `+${d}` : `${d}`);
    if (games.length > 1) {
      // varias partidas: placar somado e vitorias de cada um
      const g1 = games.reduce((t, g) => t + g[0], 0);
      const g2 = games.reduce((t, g) => t + g[1], 0);
      const w1 = games.filter((g) => g[0] > g[1]).length;
      const w2 = games.filter((g) => g[1] > g[0]).length;
      const dr = games.length - w1 - w2;
      resultLine(
        s,
        r,
        `Resultados confirmados (${games.length} partidas): ${r.nicks[0]} ${w1} vitória(s), ${r.nicks[1]} ${w2} vitória(s), ${dr} empate(s). Gols: ${g1} x ${g2}. Pontos: ${r.nicks[0]} ${sign(d1)}, ${r.nicks[1]} ${sign(d2)}`,
        true,
        'result_ok_multi',
        [r.nicks[0], r.nicks[1], String(games.length), String(w1), String(w2), String(dr), `${g1} x ${g2}`, sign(d1), sign(d2)]
      );
      if (sessions.get(s.id) === s) sendSessionToMembers(s);
      return;
    }
    const [g1, g2] = games[0];
    resultLine(
      s,
      r,
      `Resultado confirmado: ${r.nicks[0]} ${g1} x ${g2} ${r.nicks[1]} (${sign(d1)} / ${sign(d2)} pontos)`,
      true,
      'result_ok',
      [r.nicks[0], String(g1), String(g2), r.nicks[1], sign(d1), sign(d2)]
    );
  }
  if (sessions.get(s.id) === s) sendSessionToMembers(s);
}

async function receiveResult(u, msg) {
  const s = openResults.get(parseInt(msg.id, 10));
  if (!s || !s.result || s.result.id !== parseInt(msg.id, 10)) return;
  const r = s.result;
  if (!u.playerId || !r.playerIds.includes(u.playerId)) return;
  // lista de placares (varias partidas antes de fechar o emulador); a versao antiga manda so g1/g2
  const raw = Array.isArray(msg.games) ? msg.games : [[msg.g1, msg.g2]];
  if (raw.length < 1 || raw.length > MAX_RESULT_GAMES) return;
  const games = [];
  for (const game of raw) {
    if (!Array.isArray(game) || (game.length !== 2 && game.length !== 4)) return;
    const g1 = parseInt(game[0], 10);
    const g2 = parseInt(game[1], 10);
    if (!Number.isInteger(g1) || !Number.isInteger(g2) || g1 < 0 || g2 < 0 || g1 > 99 || g2 > 99) return;
    // selecao de cada um (codigo da bandeira, ex.: "br", "gb-eng"); vazio = nao informada
    const team = (t) => (typeof t === 'string' && TEAM_CODE.test(t) ? t : '');
    games.push([g1, g2, team(game[2]), team(game[3])]);
  }

  r.reports.set(u.playerId, games);
  if (r.reports.size < 2) {
    resultLine(s, r, `${u.nick} enviou o resultado. Esperando o outro jogador...`, true, 'result_waiting', [u.nick]);
    return;
  }

  const [a, b] = r.playerIds.map((pid) => r.reports.get(pid));
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    finishResult(s, 'mismatch');
    return;
  }

  clearTimeout(r.timer);
  try {
    if (!r.ranked) {
      const done = await store.applyFriendlies(r.playerIds[0], r.playerIds[1], a);
      if (s.result === r) finishResult(s, done ? 'ok' : 'mismatch', { goals: a });
      return;
    }
    const change = await store.applyResults(r.playerIds[0], r.playerIds[1], a);
    if (!change) {
      finishResult(s, 'mismatch');
      return;
    }
    // atualiza a letra/pontos de quem esta online
    for (const p of [change.p1, change.p2]) {
      for (const m of users.values()) if (m.playerId === p.id) setRankInfo(m, p);
    }
    if (s.result === r) finishResult(s, 'ok', { goals: a, change });
    broadcastUsers();
    broadcastSessions();
  } catch (e) {
    console.error('erro ao gravar resultado:', e.message);
    if (s.result === r) finishResult(s, 'timeout');
  }
}

async function sendRanking(u) {
  try {
    const list = await store.top(50);
    const totals = await store.friendlyTotals(50);
    const recent = await store.recentFriendlies(50);
    const mine = u.playerId ? await store.recentFriendlies(50, u.playerId) : [];
    u.conn.send({
      type: 'ranking',
      list: list.map(ranking.publicPlayer),
      persistent: !!store.persistent,
      friendlies: {
        totals: totals.map(ranking.publicFriendlyPlayer),
        recent: recent.map(ranking.publicFriendlyMatch),
        mine: mine.map(ranking.publicFriendlyMatch),
      },
    });
  } catch (e) {
    console.error('erro ao ler ranking:', e.message);
    sendError(u, 'ranking_failed', [], 'Não foi possível carregar o ranking agora.');
  }
}

// ---------------------------------------------------------------------------
// Salas e desafios
// ---------------------------------------------------------------------------

function createSession(u, msg) {
  if (u.sessionId) leaveSession(u);
  cancelChallenge(u, 'cancelled');
  const name = cleanText(msg.name, MAX_SESSION_NAME) || `Sala de ${u.nick}`;
  const s = {
    id: nextSessionId++,
    name,
    hostId: u.id,
    password: cleanText(msg.password, 30),
    game: cleanText(msg.game, 80),
    serial: cleanText(msg.serial, 20),
    build: u.build,
    maxPlayers: 2,
    delay: 2, // atraso de entrada (quadros), o host escolhe na sessao
    allowSpectators: msg.allowSpectators !== false, // o host decide se outras pessoas podem assistir
    players: [u.id],
    spectators: [],
    ready: { [u.id]: false },
    mode: {}, // escolha de cada jogador: 'ranked' ou 'casual'
    rankedMatch: false,
    status: 'waiting',
    hostCode: '',
    chat: [],
  };
  sessions.set(s.id, s);
  u.sessionId = s.id;
  sessionChat(s, '', `${u.nick} criou a sessão.`, true, 'created', [u.nick]);
  sendSessionToMembers(s);
  broadcastSessions();
  broadcastUsers();
  return s;
}

const CHALLENGE_TIMEOUT_MS = 30 * 1000;
const challenges = new Map();
let nextChallengeId = 1;

function finishChallenge(c) {
  clearTimeout(c.timer);
  challenges.delete(c.id);
  const from = users.get(c.fromId);
  const to = users.get(c.toId);
  if (from && from.challengeOut === c.id) from.challengeOut = 0;
  if (to && to.challengeFrom === c.id) to.challengeFrom = 0;
}

function expireChallenge(id) {
  const c = challenges.get(id);
  if (!c) return;
  finishChallenge(c);
  const from = users.get(c.fromId);
  const to = users.get(c.toId);
  if (from) from.conn.send({ type: 'challenge_result', result: 'expired', nick: to ? to.nick : '?' });
  if (to) to.conn.send({ type: 'challenge_closed', id });
}

// cancela o desafio que "u" fez (ou recebeu, se ele sair)
function cancelChallenge(u, reason) {
  const out = challenges.get(u.challengeOut);
  if (out) {
    finishChallenge(out);
    const to = users.get(out.toId);
    if (to) to.conn.send({ type: 'challenge_closed', id: out.id });
  }
  const incoming = challenges.get(u.challengeFrom);
  if (incoming && reason === 'left') {
    finishChallenge(incoming);
    const from = users.get(incoming.fromId);
    if (from) from.conn.send({ type: 'challenge_result', result: 'left', nick: u.nick });
  }
}

function sendError(u, key, args, text, code) {
  const msg = { type: 'error', key, args: args || [], text };
  if (code) msg.code = code;
  u.conn.send(msg);
}

function leaveSession(u, reason) {
  const s = sessions.get(u.sessionId);
  u.sessionId = 0;
  if (!s) return;

  const wasHost = s.hostId === u.id;
  s.players = s.players.filter((id) => id !== u.id);
  s.spectators = s.spectators.filter((id) => id !== u.id);
  delete s.ready[u.id];
  delete s.mode[u.id];

  if (wasHost || s.players.length === 0) {
    // sem host a sessao acaba
    for (const id of [...s.players, ...s.spectators]) {
      const m = users.get(id);
      if (!m) continue;
      m.sessionId = 0;
      m.conn.send({
        type: 'session',
        session: null,
        reason: reason || `${u.nick} (host) saiu. A sessão foi fechada.`,
        reasonKey: reason ? 'host_disconnected' : 'host_left',
        reasonArgs: [u.nick],
      });
    }
    sessions.delete(s.id);
  } else {
    if (s.status !== 'playing') s.status = 'waiting';
    sessionChat(s, '', `${u.nick} saiu da sessão.`, true, 'left_session', [u.nick]);
    sendSessionToMembers(s);
  }

  u.conn.send({ type: 'session', session: null });
}

// ---------------------------------------------------------------------------
// Mensagens dos clientes
// ---------------------------------------------------------------------------

function handleMessage(u, msg) {
  const type = msg.type;

  if (type === 'bye') {
    // o QuackOnline esta fechando: sai na hora da lista
    u.conn.close();
    return;
  }

  if (type === 'ping') {
    u.conn.send({ type: 'pong', t: msg.t });
    // o QuackOnline manda junto o ping que mediu na vez anterior (para sugerir o atraso de entrada)
    const rtt = Math.round(Number(msg.rtt) || 0);
    if (rtt > 0 && rtt < 5000 && rtt !== u.rtt) {
      u.rtt = rtt;
      const s = sessions.get(u.sessionId);
      if (s && s.players.includes(u.id) && s.status === 'waiting') sendSessionToMembers(s);
    }
    return;
  }

  if (!u.loggedIn) {
    if (type !== 'hello' || u.loggingIn) return;
    u.loggingIn = true;
    login(u, msg)
      .catch((e) => {
        console.error('erro no login:', e.message);
        sendError(u, 'login_failed', [], 'Não foi possível entrar agora. Tente de novo em alguns segundos.', 'nick');
      })
      .finally(() => {
        u.loggingIn = false;
      });
    return;
  }

  switch (type) {
    case 'chat': {
      const text = cleanText(msg.text, MAX_CHAT_LENGTH);
      if (!text) return;
      if (text.startsWith('/')) {
        chatCommand(u, text)
          .then((handled) => {
            if (!handled) sendChatText(u, msg, text);
          })
          .catch((e) => console.error('erro no comando:', e.message));
        return;
      }
      sendChatText(u, msg, text);
      return;
    }

    case 'create_session': {
      createSession(u, msg);
      return;
    }

    case 'result': {
      receiveResult(u, msg).catch((e) => console.error('erro no resultado:', e.message));
      return;
    }

    case 'ranking': {
      sendRanking(u);
      return;
    }

    case 'challenge': {
      // desafio direto (como no Fightcade): "u" desafia "target"
      const target = users.get(parseInt(msg.to, 10));
      if (!target || !target.loggedIn || target === u) return;
      if (target.build !== u.build) {
        sendError(u, 'other_version', [target.build], `Esse jogador usa outra versão (${target.build}).`);
        return;
      }
      if (target.sessionId) {
        sendError(u, 'challenge_busy', [target.nick], `${target.nick} já está numa sala.`);
        return;
      }
      if (target.challengeFrom && challenges.has(target.challengeFrom)) {
        sendError(u, 'challenge_pending', [target.nick], `${target.nick} já está respondendo outro desafio.`);
        return;
      }
      cancelChallenge(u, 'cancelled');
      const c = {
        id: nextChallengeId++,
        fromId: u.id,
        toId: target.id,
        game: cleanText(msg.game, 80),
        timer: setTimeout(() => expireChallenge(c.id), CHALLENGE_TIMEOUT_MS),
      };
      challenges.set(c.id, c);
      u.challengeOut = c.id;
      target.challengeFrom = c.id;
      target.conn.send({
        type: 'challenged',
        id: c.id,
        from: { id: u.id, nick: u.nick, country: u.country || '' },
        game: c.game,
        km: distanceKm(u, target),
        timeout: CHALLENGE_TIMEOUT_MS / 1000,
      });
      u.conn.send({ type: 'challenge_sent', id: c.id, to: { id: target.id, nick: target.nick } });
      return;
    }

    case 'challenge_cancel': {
      cancelChallenge(u, 'cancelled');
      return;
    }

    case 'challenge_reply': {
      const c = challenges.get(parseInt(msg.id, 10));
      if (!c || c.toId !== u.id) return;
      const from = users.get(c.fromId);
      finishChallenge(c);
      if (!from || !from.loggedIn) return;
      if (!msg.accept) {
        from.conn.send({ type: 'challenge_result', result: 'declined', nick: u.nick });
        return;
      }
      if (from.sessionId && sessions.get(from.sessionId) && sessions.get(from.sessionId).status !== 'waiting') {
        u.conn.send({ type: 'challenge_result', result: 'busy', nick: from.nick });
        return;
      }
      // aceito: cria a sala com quem desafiou como host e coloca quem aceitou como 2P (ja pronto)
      const s = createSession(from, {
        name: `${from.nick} x ${u.nick}`,
        password: '',
        game: c.game,
        serial: '',
        allowSpectators: true,
      });
      if (u.sessionId) leaveSession(u);
      u.sessionId = s.id;
      s.players.push(u.id);
      s.ready[u.id] = true;
      sessionChat(s, '', `${u.nick} aceitou o desafio!`, true, 'challenge_accepted', [u.nick]);
      sendSessionToMembers(s);
      broadcastSessions();
      broadcastUsers();
      return;
    }

    case 'join_session': {
      const s = sessions.get(parseInt(msg.id, 10));
      if (!s) {
        sendError(u, 'session_gone', [], 'Essa sessão não existe mais.');
        return;
      }
      if (s.build !== u.build) {
        sendError(u, 'other_version', [s.build], `Essa sessão usa outra versão (${s.build}). Atualize o QuackOnline/DuckStation.`);
        return;
      }
      if (s.password && cleanText(msg.password, 30) !== s.password) {
        sendError(u, 'wrong_password', [], 'Senha errada.', 'password');
        return;
      }
      const spectate = !!msg.spectate;
      if (!spectate && s.players.length >= s.maxPlayers) {
        sendError(u, 'session_full', [], 'A sessão está cheia. Você pode entrar para assistir.');
        return;
      }
      if (spectate && s.allowSpectators === false) {
        sendError(u, 'spectators_off', [], 'O host não permite assistir esta partida.');
        return;
      }
      // limite de espectadores (igual ao netplay do DuckStation)
      if (spectate && s.spectators.length >= MAX_SPECTATORS) {
        sendError(u, 'spectators_full', [String(MAX_SPECTATORS)], `Esta partida já tem ${MAX_SPECTATORS} pessoas assistindo (o máximo).`);
        return;
      }
      if (u.sessionId) leaveSession(u);

      u.sessionId = s.id;
      if (spectate) {
        s.spectators.push(u.id);
        sessionChat(s, '', `${u.nick} entrou para assistir.`, true, 'joined_watch', [u.nick]);
      } else {
        s.players.push(u.id);
        s.ready[u.id] = false;
        sessionChat(s, '', `${u.nick} entrou na sessão.`, true, 'joined', [u.nick]);
      }
      sendSessionToMembers(s);
      broadcastSessions();
      broadcastUsers();

      // espectador chegando com a partida ja rolando: entra direto no DuckStation
      if (spectate && s.status === 'playing' && s.hostCode) {
        u.conn.send({ type: 'launch', role: 'spectator', hostCode: s.hostCode, delay: s.delay, session: sessionDetail(s) });
      }
      return;
    }

    case 'leave_session': {
      if (u.sessionId) leaveSession(u);
      broadcastSessions();
      broadcastUsers();
      return;
    }

    case 'set_delay': {
      // so o host escolhe o atraso de entrada, antes de iniciar
      const s = sessions.get(u.sessionId);
      if (!s || s.hostId !== u.id || s.status !== 'waiting') return;
      // acima de 4 quadros o jogo fica pior em qualquer distancia
      const delay = Math.max(0, Math.min(4, Math.round(Number(msg.delay))));
      if (!Number.isFinite(delay) || delay === s.delay) return;
      s.delay = delay;
      sessionChat(s, '', `Atraso de entrada: ${delay} quadros.`, true, 'delay_set', [String(delay)]);
      sendSessionToMembers(s);
      return;
    }

    case 'set_spectators': {
      // o host liga/desliga "permitir assistir"; ao desligar, quem estava assistindo sai da sessao
      const s = sessions.get(u.sessionId);
      if (!s || s.hostId !== u.id) return;
      const allow = !!msg.allow;
      if (allow === (s.allowSpectators !== false)) return;
      s.allowSpectators = allow;
      if (!allow) {
        for (const id of s.spectators) {
          const m = users.get(id);
          if (!m) continue;
          m.sessionId = 0;
          m.conn.send({
            type: 'session',
            session: null,
            reason: 'O host desativou a opção de assistir.',
            reasonKey: 'spectators_removed',
            reasonArgs: [],
          });
        }
        s.spectators = [];
      }
      sessionChat(
        s,
        '',
        allow ? 'Agora outras pessoas podem assistir.' : 'O host desativou a opção de assistir.',
        true,
        allow ? 'spectators_on_msg' : 'spectators_removed'
      );
      sendSessionToMembers(s);
      broadcastSessions();
      broadcastUsers();
      return;
    }

    case 'set_mode': {
      // cada jogador escolhe ranqueada ou amistosa antes de comecar
      const s = sessions.get(u.sessionId);
      if (!s || !s.players.includes(u.id) || s.status !== 'waiting') return;
      const mode = msg.ranked ? 'ranked' : 'casual';
      if (s.mode[u.id] === mode) return;
      s.mode[u.id] = mode;
      // mudou a escolha: o outro precisa confirmar "pronto" de novo
      for (const id of s.players) if (id !== s.hostId && id !== u.id) s.ready[id] = false;
      if (mode === 'ranked') sessionChat(s, '', `${u.nick} quer partida RANQUEADA.`, true, 'mode_ranked', [u.nick]);
      else sessionChat(s, '', `${u.nick} quer partida AMISTOSA.`, true, 'mode_casual', [u.nick]);
      sendSessionToMembers(s);
      return;
    }

    case 'set_ready': {
      const s = sessions.get(u.sessionId);
      if (!s || !s.players.includes(u.id)) return;
      s.ready[u.id] = !!msg.ready;
      sendSessionToMembers(s);
      return;
    }

    case 'start_session': {
      const s = sessions.get(u.sessionId);
      if (!s || s.hostId !== u.id) return;
      if (s.players.length < 2) {
        sendError(u, 'wait_second', [], 'Espere o segundo jogador entrar.');
        return;
      }
      const noMode = s.players.filter((id) => !s.mode[id]);
      if (noMode.length) {
        sendError(u, 'choose_mode', [], 'Os dois jogadores precisam escolher: ranqueada ou amistosa.');
        return;
      }
      const notReady = s.players.filter((id) => id !== s.hostId && !s.ready[id]);
      if (notReady.length) {
        sendError(u, 'not_ready', [], 'O outro jogador ainda não marcou "pronto".');
        return;
      }
      s.rankedMatch = bothRanked(s);
      s.status = 'starting';
      s.hostCode = '';
      if (s.rankedMatch) sessionChat(s, '', 'Partida RANQUEADA: no final os dois informam o placar.', true, 'match_is_ranked');
      else sessionChat(s, '', 'Partida AMISTOSA: não conta para o ranking.', true, 'match_is_casual');
      sessionChat(s, '', 'Abrindo o DuckStation do host...', true, 'opening_host');
      sendSessionToMembers(s);
      broadcastSessions();
      broadcastUsers();
      u.conn.send({ type: 'launch', role: 'host', delay: s.delay, session: sessionDetail(s) });
      return;
    }

    case 'host_code': {
      // o DuckStation do host criou a sessao do netplay: repassa o codigo para os outros
      const s = sessions.get(u.sessionId);
      const code = cleanText(msg.code, 64);
      if (!s || s.hostId !== u.id || !code) return;
      s.hostCode = code;
      s.status = 'playing';
      // quem esta jogando (pela conta): vale mesmo se alguem cair e voltar durante a partida
      {
        const players = s.players.map((id) => users.get(id)).filter((m) => m && m.playerId);
        s.match = { playerIds: players.map((m) => m.playerId), nicks: players.map((m) => m.nick) };
      }
      sessionChat(s, '', 'Host pronto. Abrindo o DuckStation dos outros jogadores...', true, 'host_ready');
      for (const id of s.players) {
        if (id === s.hostId) continue;
        const m = users.get(id);
        if (m) m.conn.send({ type: 'launch', role: 'guest', hostCode: code, delay: s.delay, session: sessionDetail(s) });
      }
      for (const id of s.spectators) {
        const m = users.get(id);
        if (m) m.conn.send({ type: 'launch', role: 'spectator', hostCode: code, delay: s.delay, session: sessionDetail(s) });
      }
      sendSessionToMembers(s);
      broadcastSessions();
      broadcastUsers();
      return;
    }

    case 'game_ended': {
      // o host fechou o DuckStation: a partida acabou
      const s = sessions.get(u.sessionId);
      if (!s || s.hostId !== u.id) return;
      endMatch(s);
      return;
    }

    case 'player_closed': {
      // o convidado fechou o DuckStation (no X, por exemplo): a partida tambem acabou
      const s = sessions.get(u.sessionId);
      if (!s || s.status !== 'playing' || !s.match || !s.match.playerIds.includes(u.playerId)) return;
      endMatch(s);
      return;
    }

    case 'launch_failed': {
      const s = sessions.get(u.sessionId);
      if (!s) return;
      {
        const why = cleanText(msg.text, 120);
        if (why) sessionChat(s, '', `${u.nick}: ${why}`, true, 'launch_failed', [u.nick, why]);
        else sessionChat(s, '', `${u.nick}: não conseguiu abrir o DuckStation.`, true, 'launch_failed_default', [u.nick]);
      }
      if (s.hostId === u.id) {
        s.status = 'waiting';
        s.hostCode = '';
        sendSessionToMembers(s);
        broadcastSessions();
        broadcastUsers();
      }
      return;
    }

    default:
      return;
  }
}

// ---------------------------------------------------------------------------
// Pais pelo IP (para a bandeira). Usa o servico gratuito ip-api.com com cache em memoria.
// ---------------------------------------------------------------------------

const countryCache = new Map();

function clientIp(req) {
  // no Render o IP real vem no cabecalho x-forwarded-for
  const forwarded = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  let ip = forwarded || req.socket.remoteAddress || '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip;
}

function isPrivateIp(ip) {
  return (
    !ip ||
    ip === '::1' ||
    ip.startsWith('127.') ||
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    ip.startsWith('fc') ||
    ip.startsWith('fd') ||
    ip.startsWith('fe80')
  );
}

function fetchJson(url) {
  const lib = url.startsWith('https:') ? require('https') : http;
  return new Promise((resolve) => {
    const req = lib.get(url, { timeout: 5000, headers: { 'User-Agent': 'QuackOnline-lobby' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 4000) req.destroy();
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

// Pais + localizacao aproximada (cidade) pelo IP. Retorna { country, lat, lon } ou null.
async function lookupGeo(ip) {
  if (isPrivateIp(ip)) return null;
  const cached = countryCache.get(ip);
  if (cached && cached.geo && Date.now() - cached.t < 24 * 3600 * 1000) return cached.geo;

  let geo = null;
  // 1o servico: ip-api.com
  const a = await fetchJson(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,countryCode,lat,lon`);
  if (a && a.status === 'success' && /^[A-Z]{2}$/.test(a.countryCode))
    geo = { country: a.countryCode, lat: Number(a.lat), lon: Number(a.lon) };
  // 2o servico (reserva): ipwho.is
  if (!geo) {
    const b = await fetchJson(`https://ipwho.is/${encodeURIComponent(ip)}?fields=success,country_code,latitude,longitude`);
    if (b && b.success && /^[A-Z]{2}$/.test(b.country_code))
      geo = { country: b.country_code, lat: Number(b.latitude), lon: Number(b.longitude) };
  }
  if (geo && (!Number.isFinite(geo.lat) || !Number.isFinite(geo.lon))) {
    geo.lat = null;
    geo.lon = null;
  }
  console.log(`pais: ${geo ? geo.country : '(desconhecido)'}`);

  if (countryCache.size > 5000) countryCache.clear();
  countryCache.set(ip, { geo, t: Date.now() });
  return geo;
}

// ---------------------------------------------------------------------------
// HTTP + upgrade para WebSocket
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  // pagina simples (tambem serve para "acordar" o servidor em hospedagens gratuitas)
  const body = JSON.stringify({
    name: 'QuackOnline lobby',
    version: 19,
    ok: true,
    users: [...users.values()].filter((u) => u.loggedIn).length,
    sessions: sessions.size,
  });
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const url = (req.url || '').split('?')[0];
  if (url !== '/ws' || !key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }
  if (users.size >= MAX_USERS) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    return;
  }

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const ip = clientIp(req);
  const user = {
    id: nextUserId++,
    nick: '',
    build: '',
    loggedIn: false,
    sessionId: 0,
    conn: null,
    country: '',
    ip,
    challengeOut: 0, // desafio que ele fez
    challengeFrom: 0, // desafio que ele recebeu
  };
  // pais do jogador pelo IP (bandeira na lista); o IP fica so na memoria enquanto ele esta conectado
  lookupGeo(ip).then((geo) => {
    if (!geo || !users.has(user.id)) return;
    user.country = geo.country;
    user.lat = geo.lat;
    user.lon = geo.lon;
    if (user.loggedIn) {
      broadcastUsers();
      broadcastSessions();
      const s = sessions.get(user.sessionId);
      if (s) sendSessionToMembers(s);
    }
  });
  user.conn = new Connection(
    socket,
    (msg) => {
      try {
        handleMessage(user, msg);
      } catch (e) {
        console.error('erro ao tratar mensagem:', e);
      }
    },
    () => {
      const wasLoggedIn = user.loggedIn;
      cancelChallenge(user, 'left');
      if (user.sessionId) leaveSession(user, `${user.nick} (host) desconectou. A sessão foi fechada.`);
      users.delete(user.id);
      if (wasLoggedIn) {
        broadcastSessions();
        broadcastUsers();
      }
    }
  );
  users.set(user.id, user);
});

setInterval(() => {
  for (const u of users.values()) u.conn.ping();
}, PING_INTERVAL_MS);

server.listen(PORT, () => {
  console.log(`QuackOnline lobby ouvindo na porta ${PORT} (WebSocket em /ws)`);
});
