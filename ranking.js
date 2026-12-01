// QuackOnline - contas e ranking.
//
// Com a variavel de ambiente DATABASE_URL (Postgres, ex.: Neon), tudo fica guardado no banco.
// Sem ela (teste no proprio PC), usa a memoria: funciona igual, mas some ao reiniciar.
//
// Senhas: nunca sao guardadas. Guardamos so um "resumo" (scrypt + sal aleatorio).

'use strict';

const crypto = require('crypto');

const START_RATING = 1000;
const PROVISIONAL_GAMES = 5; // ate jogar 5 partidas o rank aparece como "?"

// Faixas de rank: cada faixa e maior que a anterior, entao subir fica cada vez mais dificil.
//   D: abaixo de 1000 | C: 1000-1149 | B: 1150-1349 | A: 1350-1599 | S: 1600 ou mais
const RANK_LIMITS = [
  ['S', 1600],
  ['A', 1350],
  ['B', 1150],
  ['C', 1000],
];

function rankLetter(rating, games) {
  if (games < PROVISIONAL_GAMES) return '?';
  for (const [letter, min] of RANK_LIMITS) if (rating >= min) return letter;
  return 'D';
}

// Quanto se ganha numa vitoria "normal": diminui conforme o rank sobe.
function winFactor(rating, games) {
  if (games < PROVISIONAL_GAMES) return 40; // primeiras partidas: anda rapido
  if (rating >= 1600) return 12; // S
  if (rating >= 1350) return 18; // A
  if (rating >= 1150) return 24; // B
  if (rating >= 1000) return 28; // C
  return 32; // D
}

const LOSS_MULTIPLIER = 1.25; // perder tira mais do que ganhar da: cair e mais facil que subir
const DRAW_POINTS = 2; // empate: quase nada para os dois
const DRAW_POINTS_UNDERDOG = 3; // quem esta bem abaixo leva 1 a mais no empate

// Chance esperada de A vencer B (Elo): ganhar de alguem mais forte vale mais,
// perder para alguem mais fraco custa mais.
function expectedScore(ratingA, ratingB) {
  return 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
}

// score = 1 vitoria, 0.5 empate, 0 derrota
function pointsChange(ratingA, ratingB, scoreA, gamesA) {
  const expected = expectedScore(ratingA, ratingB);
  const k = winFactor(ratingA, gamesA);
  if (scoreA === 1) return Math.max(1, Math.round(k * (1 - expected)));
  if (scoreA === 0) return -Math.max(1, Math.round(k * LOSS_MULTIPLIER * expected));
  return ratingB - ratingA >= 100 ? DRAW_POINTS_UNDERDOG : DRAW_POINTS;
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

function checkPassword(password, salt, hash) {
  const test = Buffer.from(hashPassword(password, salt), 'hex');
  const real = Buffer.from(hash, 'hex');
  return test.length === real.length && crypto.timingSafeEqual(test, real);
}

function publicPlayer(p) {
  return {
    id: p.id,
    nick: p.nick,
    rating: p.rating,
    games: p.games,
    wins: p.wins,
    draws: p.draws,
    losses: p.losses,
    goalsFor: p.goals_for || 0,
    goalsAgainst: p.goals_against || 0,
    goalDiff: (p.goals_for || 0) - (p.goals_against || 0),
    rank: rankLetter(p.rating, p.games),
  };
}

// ---------------------------------------------------------------------------
// Armazenamento em memoria (testes / sem banco)
// ---------------------------------------------------------------------------

class MemoryStore {
  constructor() {
    this.players = new Map(); // nick_key -> player
    this.nextId = 1;
    this.matches = [];
    this.friendlies = [];
    this.persistent = false;
  }

  async init() {}

  async getPlayer(nickKey) {
    return this.players.get(nickKey) || null;
  }

  async createPlayer(nick, nickKey, salt, hash) {
    if (this.players.has(nickKey)) return null;
    const p = {
      id: this.nextId++,
      nick,
      nick_key: nickKey,
      salt,
      pass_hash: hash,
      rating: START_RATING,
      games: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      goals_for: 0,
      goals_against: 0,
    };
    this.players.set(nickKey, p);
    return p;
  }

  // administrador apagou a senha: a proxima senha digitada vira a nova
  async resetPassword(nickKey) {
    const p = this.players.get(nickKey);
    if (!p) return null;
    p.salt = '';
    p.pass_hash = '';
    return p;
  }

  async setPassword(id, salt, hash) {
    for (const p of this.players.values()) {
      if (p.id === id) {
        p.salt = salt;
        p.pass_hash = hash;
      }
    }
  }

  // games = [[gols1, gols2], ...]: cada partida conta separado, uma depois da outra
  async applyResults(id1, id2, games) {
    const all = [...this.players.values()];
    const a = all.find((p) => p.id === id1);
    const b = all.find((p) => p.id === id2);
    if (!a || !b) return null;
    return applySeries(a, b, games, (match) => this.matches.push(match));
  }

  async applyFriendlies(id1, id2, games) {
    const all = [...this.players.values()];
    const a = all.find((p) => p.id === id1);
    const b = all.find((p) => p.id === id2);
    if (!a || !b) return null;
    return applyFriendlySeries(a, b, games, (m) => {
      m.id = this.friendlies.length + 1;
      m.nick1 = a.nick;
      m.nick2 = b.nick;
      this.friendlies.push(m);
    });
  }

  async friendlyTotals(limit) {
    return [...this.players.values()].filter((p) => p.f_games > 0).sort(sortFriendly).slice(0, limit);
  }

  // ultimos amistosos (de todos, ou so de um jogador)
  async recentFriendlies(limit, playerId) {
    return this.friendlies
      .filter((m) => !playerId || m.p1 === playerId || m.p2 === playerId)
      .slice(-limit)
      .reverse();
  }

  async top(limit) {
    return [...this.players.values()]
      .filter((p) => p.games > 0)
      .sort(
        (x, y) =>
          y.rating - x.rating || y.goals_for - y.goals_against - (x.goals_for - x.goals_against) || y.wins - x.wins
      )
      .slice(0, limit);
  }
}

// conta o resultado nos dois jogadores (usado pelos dois armazenamentos)
function applyToPlayers(a, b, goals1, goals2, saveMatch, team1 = '', team2 = '') {
  const scoreA = goals1 > goals2 ? 1 : goals1 < goals2 ? 0 : 0.5;
  let deltaA = pointsChange(a.rating, b.rating, scoreA, a.games);
  let deltaB = pointsChange(b.rating, a.rating, 1 - scoreA, b.games);
  if (a.rating + deltaA < 0) deltaA = -a.rating; // nunca abaixo de zero
  if (b.rating + deltaB < 0) deltaB = -b.rating;
  a.rating += deltaA;
  b.rating += deltaB;
  a.games++;
  b.games++;
  a.goals_for = (a.goals_for || 0) + goals1;
  a.goals_against = (a.goals_against || 0) + goals2;
  b.goals_for = (b.goals_for || 0) + goals2;
  b.goals_against = (b.goals_against || 0) + goals1;
  if (scoreA === 1) {
    a.wins++;
    b.losses++;
  } else if (scoreA === 0) {
    a.losses++;
    b.wins++;
  } else {
    a.draws++;
    b.draws++;
  }
  saveMatch({ p1: a.id, p2: b.id, goals1, goals2, team1, team2, delta1: deltaA, delta2: deltaB, at: new Date() });
  return { p1: a, p2: b, delta1: deltaA, delta2: deltaB };
}

// varias partidas seguidas entre os mesmos dois jogadores
function applySeries(a, b, games, saveMatch) {
  let delta1 = 0;
  let delta2 = 0;
  for (const [g1, g2, t1, t2] of games) {
    const r = applyToPlayers(a, b, g1, g2, saveMatch, t1 || '', t2 || '');
    delta1 += r.delta1;
    delta2 += r.delta2;
  }
  return { p1: a, p2: b, delta1, delta2 };
}

// ---------------------------------------------------------------------------
// Amistosos: so controle pessoal (vitorias, empates, derrotas, gols), sem pontos de rank
// ---------------------------------------------------------------------------

const FRIENDLY_FIELDS = ['f_games', 'f_wins', 'f_draws', 'f_losses', 'f_goals_for', 'f_goals_against'];

function applyFriendlySeries(a, b, games, saveFriendly) {
  for (const p of [a, b]) for (const f of FRIENDLY_FIELDS) p[f] = p[f] || 0;
  for (const [g1, g2, t1, t2] of games) {
    a.f_games++;
    b.f_games++;
    a.f_goals_for += g1;
    a.f_goals_against += g2;
    b.f_goals_for += g2;
    b.f_goals_against += g1;
    if (g1 > g2) {
      a.f_wins++;
      b.f_losses++;
    } else if (g2 > g1) {
      a.f_losses++;
      b.f_wins++;
    } else {
      a.f_draws++;
      b.f_draws++;
    }
    saveFriendly({ p1: a.id, p2: b.id, goals1: g1, goals2: g2, team1: t1 || '', team2: t2 || '', at: new Date() });
  }
  return { p1: a, p2: b };
}

function publicFriendlyPlayer(p) {
  const gf = p.f_goals_for || 0;
  const ga = p.f_goals_against || 0;
  return {
    id: p.id,
    nick: p.nick,
    games: p.f_games || 0,
    wins: p.f_wins || 0,
    draws: p.f_draws || 0,
    losses: p.f_losses || 0,
    goalsFor: gf,
    goalsAgainst: ga,
    goalDiff: gf - ga,
  };
}

function publicFriendlyMatch(m) {
  return {
    id: m.id,
    nick1: m.nick1,
    nick2: m.nick2,
    goals1: m.goals1,
    goals2: m.goals2,
    team1: m.team1 || '',
    team2: m.team2 || '',
    at: new Date(m.played_at || m.at).getTime(),
  };
}

function sortFriendly(x, y) {
  return (
    (y.f_wins || 0) - (x.f_wins || 0) ||
    (y.f_goals_for || 0) - (y.f_goals_against || 0) - ((x.f_goals_for || 0) - (x.f_goals_against || 0)) ||
    (y.f_games || 0) - (x.f_games || 0)
  );
}

// ---------------------------------------------------------------------------
// Armazenamento no Postgres (Neon)
// ---------------------------------------------------------------------------

class PostgresStore {
  constructor(url) {
    const { Pool } = require('pg');
    // o "channel_binding" do Neon nao e necessario e pode atrapalhar algumas versoes do driver
    const parsed = new URL(url);
    parsed.searchParams.delete('channel_binding');
    parsed.searchParams.delete('sslmode'); // o SSL vai configurado abaixo
    const cleaned = parsed.toString();
    this.pool = new Pool({
      connectionString: cleaned,
      ssl: { rejectUnauthorized: true },
      max: 3,
      idleTimeoutMillis: 10000, // fecha conexoes paradas: o Neon pode "dormir" e nao gasta o plano gratis
      connectionTimeoutMillis: 20000, // na primeira consulta o Neon pode levar uns segundos para acordar
    });
    this.pool.on('error', (e) => console.error('banco de dados:', e.message));
    this.persistent = true;
  }

  async init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS players (
        id SERIAL PRIMARY KEY,
        nick TEXT NOT NULL,
        nick_key TEXT NOT NULL UNIQUE,
        salt TEXT NOT NULL,
        pass_hash TEXT NOT NULL,
        rating INTEGER NOT NULL DEFAULT ${START_RATING},
        games INTEGER NOT NULL DEFAULT 0,
        wins INTEGER NOT NULL DEFAULT 0,
        draws INTEGER NOT NULL DEFAULT 0,
        losses INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS matches (
        id SERIAL PRIMARY KEY,
        p1 INTEGER NOT NULL REFERENCES players(id),
        p2 INTEGER NOT NULL REFERENCES players(id),
        goals1 INTEGER NOT NULL,
        goals2 INTEGER NOT NULL,
        delta1 INTEGER NOT NULL,
        delta2 INTEGER NOT NULL,
        played_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ALTER TABLE players ADD COLUMN IF NOT EXISTS goals_for INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS goals_against INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS f_games INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS f_wins INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS f_draws INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS f_losses INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS f_goals_for INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE players ADD COLUMN IF NOT EXISTS f_goals_against INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE matches ADD COLUMN IF NOT EXISTS team1 TEXT NOT NULL DEFAULT '';
      ALTER TABLE matches ADD COLUMN IF NOT EXISTS team2 TEXT NOT NULL DEFAULT '';
      CREATE TABLE IF NOT EXISTS friendlies (
        id SERIAL PRIMARY KEY,
        p1 INTEGER NOT NULL REFERENCES players(id),
        p2 INTEGER NOT NULL REFERENCES players(id),
        goals1 INTEGER NOT NULL,
        goals2 INTEGER NOT NULL,
        team1 TEXT NOT NULL DEFAULT '',
        team2 TEXT NOT NULL DEFAULT '',
        played_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS friendlies_p1 ON friendlies (p1);
      CREATE INDEX IF NOT EXISTS friendlies_p2 ON friendlies (p2);
    `);
  }

  async getPlayer(nickKey) {
    const r = await this.pool.query('SELECT * FROM players WHERE nick_key = $1', [nickKey]);
    return r.rows[0] || null;
  }

  async createPlayer(nick, nickKey, salt, hash) {
    const r = await this.pool.query(
      `INSERT INTO players (nick, nick_key, salt, pass_hash) VALUES ($1, $2, $3, $4)
       ON CONFLICT (nick_key) DO NOTHING RETURNING *`,
      [nick, nickKey, salt, hash]
    );
    return r.rows[0] || null;
  }

  async resetPassword(nickKey) {
    const r = await this.pool.query(
      "UPDATE players SET salt = '', pass_hash = '' WHERE nick_key = $1 RETURNING *",
      [nickKey]
    );
    return r.rows[0] || null;
  }

  async setPassword(id, salt, hash) {
    await this.pool.query('UPDATE players SET salt = $2, pass_hash = $3 WHERE id = $1', [id, salt, hash]);
  }

  async applyResults(id1, id2, games) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query('SELECT * FROM players WHERE id = ANY($1) ORDER BY id FOR UPDATE', [[id1, id2]]);
      const a = r.rows.find((p) => p.id === id1);
      const b = r.rows.find((p) => p.id === id2);
      if (!a || !b) {
        await client.query('ROLLBACK');
        return null;
      }
      const matches = [];
      const result = applySeries(a, b, games, (m) => matches.push(m));
      for (const p of [a, b]) {
        await client.query(
          `UPDATE players SET rating = $2, games = $3, wins = $4, draws = $5, losses = $6,
             goals_for = $7, goals_against = $8 WHERE id = $1`,
          [p.id, p.rating, p.games, p.wins, p.draws, p.losses, p.goals_for, p.goals_against]
        );
      }
      for (const match of matches) {
        await client.query(
          'INSERT INTO matches (p1, p2, goals1, goals2, delta1, delta2, team1, team2) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [match.p1, match.p2, match.goals1, match.goals2, match.delta1, match.delta2, match.team1, match.team2]
        );
      }
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async top(limit) {
    const r = await this.pool.query(
      'SELECT * FROM players WHERE games > 0 ORDER BY rating DESC, (goals_for - goals_against) DESC, wins DESC LIMIT $1',
      [limit]
    );
    return r.rows;
  }
  async applyFriendlies(id1, id2, games) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query('SELECT * FROM players WHERE id = ANY($1) ORDER BY id FOR UPDATE', [[id1, id2]]);
      const a = r.rows.find((p) => p.id === id1);
      const b = r.rows.find((p) => p.id === id2);
      if (!a || !b) {
        await client.query('ROLLBACK');
        return null;
      }
      const list = [];
      const result = applyFriendlySeries(a, b, games, (m) => list.push(m));
      for (const p of [a, b]) {
        await client.query(
          `UPDATE players SET f_games = $2, f_wins = $3, f_draws = $4, f_losses = $5,
             f_goals_for = $6, f_goals_against = $7 WHERE id = $1`,
          [p.id, p.f_games, p.f_wins, p.f_draws, p.f_losses, p.f_goals_for, p.f_goals_against]
        );
      }
      for (const m of list) {
        await client.query(
          'INSERT INTO friendlies (p1, p2, goals1, goals2, team1, team2) VALUES ($1, $2, $3, $4, $5, $6)',
          [m.p1, m.p2, m.goals1, m.goals2, m.team1, m.team2]
        );
      }
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async friendlyTotals(limit) {
    const r = await this.pool.query(
      `SELECT * FROM players WHERE f_games > 0
         ORDER BY f_wins DESC, (f_goals_for - f_goals_against) DESC, f_games DESC LIMIT $1`,
      [limit]
    );
    return r.rows;
  }

  async recentFriendlies(limit, playerId) {
    const r = await this.pool.query(
      `SELECT f.*, a.nick AS nick1, b.nick AS nick2 FROM friendlies f
         JOIN players a ON a.id = f.p1 JOIN players b ON b.id = f.p2
         WHERE ($2::int IS NULL OR f.p1 = $2 OR f.p2 = $2)
         ORDER BY f.id DESC LIMIT $1`,
      [limit, playerId || null]
    );
    return r.rows;
  }
}

function createStore() {
  const url = process.env.DATABASE_URL;
  if (url) {
    try {
      const store = new PostgresStore(url);
      console.log('Ranking: usando o banco de dados (DATABASE_URL).');
      return store;
    } catch (e) {
      console.error('Ranking: nao foi possivel usar o banco (', e.message, '). Usando memoria.');
    }
  } else {
    console.log('Ranking: sem DATABASE_URL, usando memoria (os pontos somem ao reiniciar).');
  }
  return new MemoryStore();
}

module.exports = {
  publicFriendlyPlayer,
  publicFriendlyMatch,
  createStore,
  MemoryStore,
  hashPassword,
  checkPassword,
  publicPlayer,
  rankLetter,
  pointsChange,
  PROVISIONAL_GAMES,
};
