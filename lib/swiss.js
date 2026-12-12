// NOTE: not yet `// @ts-check` (same reason as lib/match.js: untyped dynamic
// tournament objects). Behaviour verified by the runtime test suite.
// Swiss format: standings, round pairing, byes, completion, and the after-report
// progression hook. Imports the shared match primitives (newMatch, initMatchVetoes) from
// lib/match.js. lib/match.js calls swissAfterReport back via its injected hook, so
// there is no circular import (swiss -> match only).
//
// Two OPTIONAL layers sit on top of the classic round-count Swiss. Both are off unless
// explicitly configured, and when they are off every function here behaves exactly as it
// did before they existed:
//
//   1. RECORD CUTS (cfg.winCut / cfg.lossCut). A team leaves the stage the moment it
//      reaches either threshold instead of playing a fixed number of rounds - the format
//      used by CS/Valorant majors and by the FAF Invitational ("3 wins advance, 3 losses
//      eliminated"). cfg.rounds becomes a safety cap rather than the terminator.
//      cfg.decidingBo, if set, lengthens exactly those matches where a win qualifies
//      someone or a loss eliminates them.
//   2. STAGE 2 (t.stage2). Instead of crowning the top of the standings, the top N are
//      cut into a playoff bracket inside the SAME tournament. See stageTwoBuild below.
'use strict';

const { newMatch, initMatchVetoes, buildSingle, buildDouble, divisionChampion } = require('./match');

// Injected by the host, same idiom as lib/match.js. openStagePicks(t, field) may take over the
// stage-2 build to run an opponent pick phase first; it returns true when it did.
// removedMatches(t, ids): matches taken back (a decider or final that no longer fits), so the host
// can tidy what hung off them.
const hooks = { openStagePicks: null, removedMatches: null };
function setSwissHooks(h) { Object.assign(hooks, h); }

// ---------- divisions (King / Prince ...), decision 77 ----------
// A Swiss with divisions plays one Swiss per division: the same settings, but its own teams,
// rounds, standings and final. Everything below walks t.teams and t.matches, so a division is
// played by handing it a VIEW of the tournament that shows only that division's teams and
// matches. Everything else reads through to the tournament, every write lands on it, and a match
// made through the view goes into the tournament, in that division. The few entry points the
// host calls (pairing, after a report, the finish, the standings) run once per division.
function swissDivisionCount(t) {
  if (!t || t.swissDivision || t.bracketType !== 'swiss' || t.competition !== 'team') return 0;
  const n = parseInt(t.divisions, 10) || 0;
  return n > 1 ? n : 0;
}
function divisionView(t, d) {
  const teams = (t.teams || []).filter(x => (x.division || 0) === d);
  const own = list => {
    list.push = function () {
      for (let i = 0; i < arguments.length; i++) { arguments[i].division = d; t.matches.push(arguments[i]); }
      return Array.prototype.push.apply(this, arguments);
    };
    return list;
  };
  let matches = own((t.matches || []).filter(m => (m.division || 0) === d));
  return new Proxy(t, {
    get(target, key) {
      if (key === 'teams') return teams;
      if (key === 'matches') return matches;
      if (key === 'swissDivision') return d;
      if (key === 'swissTournament') return target;
      // its own playoffs (decision 87)
      if (key === 'stage2') return divisionStageTwo(target, d);
      return target[key];
    },
    set(target, key, value) {
      if (key === 'matches') {
        // this division's matches rewritten: every other division keeps its own
        const keep = new Set(value);
        target.matches = target.matches.filter(m => (m.division || 0) !== d || keep.has(m));
        for (const m of value) if (target.matches.indexOf(m) < 0) { m.division = d; target.matches.push(m); }
        matches = own(value.slice());
        return true;
      }
      target[key] = value;
      return true;
    }
  });
}
// The tournament itself, from a division's view or from the tournament.
function wholeOf(t) { return (t && t.swissTournament) || t; }
// With playoffs after the Swiss every division plays its own (decision 87): "For each division, there
// will first be a Swiss group stage. And then a double elimination". The settings (how many go
// through, the type, the lengths, the split) are the tournament's; what happened to a division's
// playoffs (built, who went through, how often they were redone) is its own, under stage2.divs[d].
const STAGE_TWO_OWN = { built: 1, field: 1, redraws: 1 };
function divisionStageTwo(t, d) {
  const s = t.stage2;
  if (!s || typeof s !== 'object') return s;
  return new Proxy(s, {
    get(target, key) {
      if (!STAGE_TWO_OWN[key]) return target[key];
      const own = target.divs && target.divs[d];
      return (own && own[key] !== undefined) ? own[key] : (key === 'field' ? [] : 0);
    },
    set(target, key, value) {
      if (!STAGE_TWO_OWN[key]) { target[key] = value; return true; }
      target.divs = target.divs || {};
      target.divs[d] = target.divs[d] || {};
      target.divs[d][key] = value;
      return true;
    }
  });
}
// The champion of a division that plays no final (lib/match divisionChampion asks, through the
// host): the top of its table once its Swiss is decided. With a final, the final decides.
function swissDivisionChampion(t, d) {
  const all = wholeOf(t);
  if (!all || all.bracketType !== 'swiss' || !all.cfg || all.cfg.final || stageTwoCfg(all)) return null;
  if (!((parseInt(all.divisions, 10) || 0) >= d)) return null;
  const v = divisionView(all, d);
  if (!v.teams.length || !v.matches.some(m => m.bracket === 'sw')) return null;
  if (!swissStageDone(v)) return null;
  const top = inPlay(swissStandings(v));
  return top.length ? top[0].teamId : null;
}

// ---------- optional record cuts ----------

// Normalised view of the cut config. `on` is false for every tournament that does not
// explicitly set a cut, which is the gate every new code path below tests.
function swissCuts(t) {
  const c = (t && t.cfg) || {};
  const w = parseInt(c.winCut, 10);
  const l = parseInt(c.lossCut, 10);
  const win = (w > 0) ? w : 0;
  const loss = (l > 0) ? l : 0;
  return { on: !!(win || loss), win, loss };
}

// The most rounds any single team can play under a set of cuts: it takes (win-1) wins and
// (loss-1) losses to still be alive, and the next game decides it. Used to derive a sane
// safety cap so "Round r / N" still reads correctly in the UI.
function swissCutRounds(win, loss) {
  const w = (win > 0) ? win : 0;
  const l = (loss > 0) ? loss : 0;
  if (!w && !l) return 0;
  if (!w) return l;
  if (!l) return w;
  return w + l - 1;
}

// ONE walk of the matches, shared by standings, progress and pairing, so those three can
// never disagree about a team's record. `state` is the only new concept:
//   'active'     - still playing
//   'advanced'   - hit the win cut (cuts only)
//   'eliminated' - hit the loss cut (cuts only)
//   'done'       - played its full round quota (no cuts)
//   'withdrawn'  - taken out by an organizer (decision 94): plays no more rounds, and is never a
//                  champion, a finalist or in the playoffs; its results stay, at the bottom
// `free` counts a team's free wins: its byes and its wins by forfeit. Nobody gets a bye who has had
// one of either (decision 94: "a forfeit win counts like a bye"); `byes` is the byes alone.
function swissRecord(t) {
  const cuts = swissCuts(t);
  const rec = {};
  for (const team of t.teams) {
    rec[team.id] = { teamId: team.id, seed: team.seed, wins: 0, losses: 0, gd: 0, byes: 0, free: 0, played: 0, pending: false, state: 'active' };
  }
  for (const m of t.matches) {
    if (m.bracket !== 'sw') continue;
    if (m.status === 'bye') {
      const id = m.team1 !== 'BYE' ? m.team1 : m.team2;
      if (rec[id]) { rec[id].wins++; rec[id].byes++; rec[id].free++; rec[id].gd += 1; rec[id].played++; }
    } else if (m.status === 'done') {
      const w = rec[m.winner], l = rec[m.loser];
      const ws = m.winner === m.team1 ? m.score1 : m.score2;
      const ls = m.winner === m.team1 ? m.score2 : m.score1;
      if (w) { w.wins++; w.gd += ws - ls; w.played++; if (m.forfeit && m.forfeit === m.loser) w.free++; }
      if (l) { l.losses++; l.gd -= ws - ls; l.played++; }
    } else {
      if (rec[m.team1]) rec[m.team1].pending = true;
      if (rec[m.team2]) rec[m.team2].pending = true;
    }
  }
  const quota = (t.cfg && t.cfg.rounds) || 0;
  for (const id of Object.keys(rec)) {
    const r = rec[id];
    if (cuts.on) {
      if (cuts.win && r.wins >= cuts.win) r.state = 'advanced';
      else if (cuts.loss && r.losses >= cuts.loss) r.state = 'eliminated';
      else if (quota && r.played >= quota) r.state = 'done';   // safety cap
    } else if (quota && r.played >= quota) {
      r.state = 'done';
    }
  }
  for (const team of t.teams) if (team.withdrawn && rec[team.id]) rec[team.id].state = 'withdrawn';
  return rec;
}
// The rows of a table without the teams withdrawn (decision 94): who can still be placed.
function inPlay(rows) { return rows.filter(r => r.state !== 'withdrawn'); }

// Teams still to be decided. Only meaningful with cuts on.
function swissActive(t, rec) {
  const r = rec || swissRecord(t);
  return t.teams.filter(x => r[x.id] && r[x.id].state === 'active').map(x => x.id);
}

// Everyone who cleared the win cut, best record first. This is the qualified field.
function swissAdvanced(t) {
  const rec = swissRecord(t);
  return swissSort(Object.values(rec).filter(r => r.state === 'advanced'), t, rec).map(r => r.teamId);
}

// ---------- the tiebreak between equal records ----------
// 'gd' (the default, and what every tournament has always used): game difference, then seed.
// 'beaten' (the Invitational's rule): the sum of the Swiss scores - wins - of the opponents a team
// BEAT, then a random order: "highest sum of total score (swiss score) of the opponents you beat -
// if its equal then just random order". The random order is seeded from the tournament's draw seed,
// so it is unpredictable beforehand and always the same afterwards, like the draw itself.
function swissTiebreakMode(t) { return (t && t.tiebreak === 'beaten') ? 'beaten' : 'gd'; }

// What every opponent each team has beaten in the Swiss is worth, added up; a bye beats nobody.
// An opponent counts its current wins minus its losses (decision 113, Nuggets for Legend of the
// Stars: "grimplex beat a 3-1, 3-1 and 2-3 and callasoiled a 3-2,3-1 and 2-3 ... so grimplex beat
// the "better" opponents"): a 3-1 counts 2, a 3-2 1, a 2-3 -1, where counting wins alone made a 3-1
// and a 3-2 the same. A tournament finished before that (no `beatenBy`) keeps counting wins.
function beatenScores(t, rec) {
  const net = !!(t && t.beatenBy === 'net');
  const out = {};
  for (const id of Object.keys(rec)) out[id] = 0;
  for (const m of (t.matches || [])) {
    if (m.bracket !== 'sw' || m.status !== 'done') continue;
    if (!rec[m.winner] || !rec[m.loser]) continue;
    out[m.winner] += net ? rec[m.loser].wins - rec[m.loser].losses : rec[m.loser].wins;
  }
  return out;
}
// A fixed pseudo-random number per team and tournament: the coin flip between equal records.
function tieRandom(t, teamId) {
  let x = 0x811c9dc5;
  const k = String((t && t.cfg && t.cfg.drawSeed) || (t && t.id) || 'seed') + '#tiebreak#' + teamId;
  for (let i = 0; i < k.length; i++) x = Math.imul(x ^ k.charCodeAt(i), 16777619) >>> 0;
  x ^= x >>> 16; x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}
// The numbers the 'beaten' tiebreak ranks on, for showing on the standings table.
function swissTiebreakValues(t) {
  if (swissTiebreakMode(t) !== 'beaten') return null;
  return beatenScores(t, swissRecord(t));
}

// Wins first, then FEWER LOSSES, then game difference, then seed. The losses term only ever
// separates teams on the same wins, and there it is the one that matters: every qualifier has
// three wins, and a 3-0 is a better run than a 3-2 whatever the game difference says. Without it
// a 3-2 who won its three Bo3 deciders 2-0 (+4) out-ranked a 3-0 who won its one 2-1 (+3), and got the
// better playoff seed - and, with the opponent pick on, the pick that went with it.
// `t` selects the tiebreak; `recAll` is the full record (every team), which the 'beaten' tiebreak
// needs even when `rows` is only part of the table. Without `t` it is the default order.
function swissSort(rows, t, recAll) {
  // a team withdrawn (decision 94) below every team still in it
  const gone = r => (r.state === 'withdrawn' ? 1 : 0);
  if (swissTiebreakMode(t) !== 'beaten') {
    return rows.slice().sort((a, b) => gone(a) - gone(b) || b.wins - a.wins || a.losses - b.losses || b.gd - a.gd || a.seed - b.seed);
  }
  const sb = beatenScores(t, recAll || swissRecord(t));
  const rnd = {};
  for (const r of rows) rnd[r.teamId] = tieRandom(t, r.teamId);
  return rows.slice().sort((a, b) => gone(a) - gone(b) || b.wins - a.wins || a.losses - b.losses
    || (sb[b.teamId] || 0) - (sb[a.teamId] || 0) || rnd[a.teamId] - rnd[b.teamId] || a.seed - b.seed);
}

function swissStandings(t) {
  const n = swissDivisionCount(t);
  const rec = swissRecord(t);
  if (n) {
    // one table per division, the top division first; a team in no division (only before the
    // start) after them
    let out = [];
    for (let d = 1; d <= n; d++) out = out.concat(swissStandings(divisionView(t, d)));
    const seen = new Set(out.map(r => r.teamId));
    return out.concat(swissSort(Object.values(rec).filter(r => !seen.has(r.teamId)), t, rec));
  }
  return swissSort(Object.values(rec), t, rec);
}

// A match is "deciding" when a win qualifies someone or a loss knocks them out. Those are the
// matches LotS plays longer. Returns the tournament Bo unless cuts AND a decidingBo are set.
function swissBoFor(t, rec, aId, bId) {
  const cfg = t.cfg || {};
  const cuts = swissCuts(t);
  const dec = parseInt(cfg.decidingBo, 10);
  if (!cuts.on || !(dec > 0)) return cfg.bo;
  const onTheLine = id => {
    const r = rec[id];
    if (!r) return false;
    if (cuts.win && r.wins === cuts.win - 1) return true;    // a win qualifies them
    if (cuts.loss && r.losses === cuts.loss - 1) return true; // a loss eliminates them
    return false;
  };
  return (onTheLine(aId) || onTheLine(bId)) ? dec : cfg.bo;
}

// Perfect matching inside one score group, avoiding pairs that have already met.
// Exhaustive with backtracking, because a greedy walk corners itself: in a 1-1 group every
// player has exactly one forbidden partner, and picking wrong early forces a rematch at the
// end. Score groups never exceed half the field (8 in a 16-player stage), so this is instant.
// Cost of a rematch, large enough that ONE rematch always outranks every possible same-stream
// pairing in a group. That makes the search lexicographic: never repeat a matchup if there is
// any way not to, and only then worry about crossing the streams.
const REMATCH_COST = 1000;

/**
 * Perfect matching inside one score group.
 *   forbidden[a|b]   - these two have already played. Avoided at almost any price.
 *   discouraged[a|b] - these two arrived in this group from the same place (see pairAcross).
 *                      Avoided, but never at the cost of a rematch.
 * Exhaustive with backtracking, because a greedy walk corners itself: in a 1-1 group every
 * player has exactly one forbidden partner, and picking wrong early forces a rematch at the end.
 * Score groups never exceed half the field (8 in a 16-player stage), so this is instant.
 */
function matchGroup(ids, forbidden, discouraged) {
  const n = ids.length;
  if (n % 2 === 1) return null;
  if (!n) return [];
  const dis = discouraged || {};
  const pairCost = (a, b) => (forbidden[a + '|' + b] ? REMATCH_COST : 0) + (dis[a + '|' + b] ? 1 : 0);
  // Iterative deepening on total cost: a perfect draw first, then the least-bad one. A small
  // field eventually runs out of fresh opponents (an 8-player 3/3 stage does), and drawing a
  // round with one repeat beats refusing to draw it at all.
  const ceiling = REMATCH_COST * n + n;
  for (let allow = 0; allow <= ceiling; allow = (allow < n ? allow + 1 : allow + REMATCH_COST)) {
    const used = new Array(n).fill(false);
    const out = [];
    const walk = (count, spent) => {
      if (count === n) return true;
      let i = 0;
      while (i < n && used[i]) i++;
      if (i >= n) return true;
      used[i] = true;
      for (let j = i + 1; j < n; j++) {
        if (used[j]) continue;
        const cost = pairCost(ids[i], ids[j]);
        if (spent + cost > allow) continue;
        used[j] = true;
        out.push([ids[i], ids[j]]);
        if (walk(count + 2, spent + cost)) return true;
        out.pop();
        used[j] = false;
      }
      used[i] = false;
      return false;
    };
    if (walk(0, 0)) return out;
  }
  return null;
}

// ---------- the draw ----------
// Pairing used to be fully deterministic: the same field produced the same draw every single
// time. The format asks for equal-score opponents drawn RANDOMLY, so the group is shuffled
// before matching. The shuffle is seeded from the tournament's own draw seed plus the round
// number, which means it is unpredictable in advance but reproducible afterwards - an organizer
// can always show that a round was drawn the way the record says it was.
function drawRng(t, round) {
  let x = 0;
  // each division draws from its own stream (decision 77); without divisions the key is unchanged
  const key = String((t.cfg && t.cfg.drawSeed) || t.id || 'seed') + (t.swissDivision ? '#d' + t.swissDivision : '') + '#' + round;
  for (let i = 0; i < key.length; i++) x = (x * 31 + key.charCodeAt(i)) >>> 0;
  if (!x) x = 0x9e3779b9;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}
function shuffled(arr, rnd) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const tmp = a[i]; a[i] = a[j]; a[j] = tmp;
  }
  return a;
}

// Each team's record as it stood going INTO `round` - which stream they arrived in this score
// group from. Two players on 2-2 are not in the same situation if one fell from 2-1 and the
// other climbed from 1-2, and the deciding round is meant to put those two against each other.
function recordsBefore(t, round) {
  const out = {};
  for (const team of t.teams) out[team.id] = { wins: 0, losses: 0 };
  for (const m of t.matches) {
    if (m.bracket !== 'sw' || m.round >= round) continue;
    if (m.status === 'bye') {
      const id = m.team1 !== 'BYE' ? m.team1 : m.team2;
      if (out[id]) out[id].wins++;
    } else if (m.status === 'done') {
      if (out[m.winner]) out[m.winner].wins++;
      if (out[m.loser]) out[m.loser].losses++;
    }
  }
  const key = {};
  for (const id of Object.keys(out)) key[id] = out[id].wins + '-' + out[id].losses;
  return key;
}

// Draw one round of a record-cut Swiss: split the active field into score groups, float the
// odd player down a group (standard Swiss practice), and find a rematch-free pairing inside
// each group.
function pairRoundByRecord(t, r, rec, standings, played) {
  const active = standings.filter(s => rec[s.teamId].state === 'active').map(s => s.teamId);
  if (!active.length) return;
  const rnd = drawRng(t, r);
  // The deciding round is the one where the last score group is the merge of two streams: the
  // players who FELL into it and the players who CLIMBED into it. That round pairs across the
  // two, which is the "2-2 from the upper side plays the 2-2 from the lower side" rule.
  // Earlier rounds are left as a plain random draw among equal scores, exactly as specified.
  const lastRound = (t.cfg && t.cfg.rounds) ? (r >= t.cfg.rounds && r > 1) : false;
  // NOT the record entering this round - by then everyone left is on the same one, so it tells
  // you nothing. It is the record entering the PREVIOUS round that says which side they came
  // from: at round 5 a 2-2 was either 2-1 and lost, or 1-2 and won.
  const origin = lastRound ? recordsBefore(t, r - 1) : null;
  const recKey = id => rec[id].wins + '-' + rec[id].losses;
  const grouped = list => {
    const gs = [];
    for (const id of list) {
      const k = recKey(id);
      let g = gs[gs.length - 1];
      if (!g || g.k !== k) { g = { k, ids: [] }; gs.push(g); }
      g.ids.push(id);
    }
    // An odd group sends its lowest-ranked player down to the next one. That can make the next
    // group odd in turn, which is correct - the imbalance cascades to the bottom of the table.
    for (let i = 0; i < gs.length - 1; i++) {
      if (gs[i].ids.length % 2 === 1) gs[i + 1].ids.unshift(gs[i].ids.pop());
    }
    return gs;
  };
  let groups = grouped(active);
  const last = groups[groups.length - 1];
  if (last.ids.length % 2 === 1) {
    // Bye: lowest-ranked player who has not had one yet. Under cuts a bye is a free win, so
    // it goes to whoever has had the least luck so far, and never twice to the same team.
    // Random among those who have not had one yet, rather than always the bottom of the table.
    const noBye = last.ids.filter(id => !rec[id].free);
    let byeTeam;
    const higher = [];
    if (!noBye.length) {
      // Everyone at the bottom has had one: the bye goes up the table instead, to the lowest record
      // that has a team without one, random among them, and the rest are grouped again (decision
      // 89: "One team should NEVER get 2 bye"). Only when every team still playing has had one does
      // a team get a second: the only way to settle them in this round.
      for (let i = active.length - 1; i >= 0; i--) {
        if (rec[active[i]].free) continue;
        const k = recKey(active[i]);
        for (const id of active) if (recKey(id) === k && !rec[id].free) higher.push(id);
        break;
      }
    }
    if (higher.length) {
      byeTeam = shuffled(higher, rnd)[0];
      groups = grouped(active.filter(id => id !== byeTeam));
    } else {
      const from = noBye.length ? noBye : last.ids;
      const chosen = shuffled(from, rnd)[0];
      let pick = last.ids.indexOf(chosen);
      if (pick < 0) pick = last.ids.length - 1;
      byeTeam = last.ids.splice(pick, 1)[0];
      if (!last.ids.length) groups.pop();
    }
    const bm = newMatch(t, 'sw', r, 99, t.cfg.bo);
    bm.team1 = byeTeam; bm.team2 = 'BYE'; bm.status = 'bye'; bm.winner = byeTeam; bm.loser = 'BYE';
  }
  let idx = 0;
  for (const g of groups) {
    // Random among equal scores: shuffle before matching, so the draw is not the standings order.
    // The shuffle runs on a CANONICAL order (seed), not on the standings order it arrived in.
    // Fisher-Yates on a different starting order gives a different permutation from the same
    // random stream, and the standings order is sorted by game difference - so without this the
    // draw, while still uniform, moved when a score changed even though nobody's win/loss did.
    // That is not bias, but it made "the draw depends on wins, losses and the seed, and nothing
    // else" untrue, and it was noticed: "worried that it may be also picking based on game diff".
    // Group MEMBERSHIP is still decided by record, and the float-down above still uses standings
    // order - game difference decides who changes group, never who plays whom inside one.
    const bySeed = g.ids.slice().sort((a, b) => (rec[a].seed || 0) - (rec[b].seed || 0));
    const pool = shuffled(bySeed, rnd);
    let discouraged = null;
    if (origin) {
      // same stream = same record going into this round. Discouraged, never forbidden: a
      // rematch is always the worse outcome, and matchGroup weighs them in that order.
      discouraged = {};
      for (let i = 0; i < pool.length; i++) {
        for (let j = i + 1; j < pool.length; j++) {
          if (origin[pool[i]] === origin[pool[j]]) {
            discouraged[pool[i] + '|' + pool[j]] = 1;
            discouraged[pool[j] + '|' + pool[i]] = 1;
          }
        }
      }
    }
    const pairs = matchGroup(pool, played, discouraged) || [];
    for (const [a, b] of pairs) {
      const m = newMatch(t, 'sw', r, idx++, swissBoFor(t, rec, a, b));
      m.team1 = a; m.team2 = b; m.status = 'ready';
      initMatchVetoes(t, m);
    }
  }
}

function swissPairRound(t, r) {
  const nDiv = swissDivisionCount(t);
  if (nDiv) {
    // every division draws its own round from its own table
    for (let d = 1; d <= nDiv; d++) swissPairRound(divisionView(t, d), r);
    return;
  }
  // Opening matchups pinned before the stage started (see swissPlanRound1). Consumed here so
  // the cut path and the plain path both honour them, and cleared either way so a stale plan
  // can never be applied to a later round.
  if (r === 1 && t.plannedR1) {
    const plan = t.plannedR1;
    t.plannedR1 = null;
    if (applyPlannedRound1(t, plan)) return;
    // the field changed since it was pinned: fall through to the normal draw
  }
  const cuts = swissCuts(t);
  const rec = swissRecord(t);
  const standings = swissSort(Object.values(rec), t, rec);
  const played = {};
  for (const m of t.matches) {
    if (m.bracket === 'sw' && m.team1 && m.team2 && m.team1 !== 'BYE' && m.team2 !== 'BYE') {
      played[m.team1 + '|' + m.team2] = 1;
      played[m.team2 + '|' + m.team1] = 1;
    }
  }
  if (cuts.on) return pairRoundByRecord(t, r, rec, standings, played);
  // the rounds after this one have to stay possible without a rematch too (decision 88); a team
  // withdrawn plays no more rounds (decision 94)
  const order = inPlay(standings).map(s => s.teamId);
  const byeHad = {};
  for (const id of order) if (rec[id].free) byeHad[id] = 1;
  const draw = classicDraw(order, rec, played, { left: (parseInt(t.cfg.rounds, 10) || 0) - r, all: order, met: played, byeHad, whole: true });
  if (draw.bye) {
    const bm = newMatch(t, 'sw', r, 99, t.cfg.bo);
    bm.team1 = draw.bye; bm.team2 = 'BYE'; bm.status = 'bye'; bm.winner = draw.bye; bm.loser = 'BYE';
  }
  let idx = 0;
  for (const [a, b] of draw.pairs) {
    const m = newMatch(t, 'sw', r, idx++, swissBoFor(t, rec, a, b));
    m.team1 = a; m.team2 = b; m.status = 'ready';
    initMatchVetoes(t, m);
  }
}

// ---------- the classic draw: down the table, never a rematch that can be avoided (decision 80) ----------
// Every team plays the next one down the table it has not met yet, and the bye goes to the lowest
// team that has not had one. That walk used to be greedy - take the first such opponent and move
// on - and greedy corners itself at the bottom of the table: Prince round 2 (Setons, 21 Nov) paired
// the top four 1v2, 3v4 and left the last two, who had met in round 1, to meet again, although a
// round without a rematch existed. "The pairing should always avoid rematches": the walk now looks
// ahead, taking the next team down only when the rest of the round can still be paired without a
// rematch, the bye included (the next lowest without a bye takes it when that is what it takes).
// Whenever the greedy walk found a round without a rematch, this finds the same round. Only when no
// such round exists at all does it allow rematches, as few as it can.
//
// The pairs of `ids` (best first), down the table, with at most `allow` rematches; null when there
// is no such round, or when the search ran out of steps (`budget`, which only a very large field
// could ever use up). With `accept`, only a round it agrees to (the look-ahead, decision 88).
function pairDownTable(ids, played, allow, budget, accept) {
  const n = ids.length;
  if (n % 2 === 1) return null;
  const used = new Array(n).fill(false);
  const fresh = ids.map((a, i) => ids.map((b, j) => j).filter(j => j !== i && !played[a + '|' + ids[j]]));
  const out = [];
  // with no rematch left to spend, every team still to pair needs someone left it has not met
  const deadEnd = () => {
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      budget.left -= fresh[i].length;
      if (!fresh[i].some(j => !used[j])) return true;
    }
    return false;
  };
  const walk = spent => {
    if (--budget.left < 0) return false;
    let i = 0;
    while (i < n && used[i]) i++;
    if (i >= n) return accept ? accept(out) : true;
    if (spent >= allow && deadEnd()) return false;
    used[i] = true;
    for (let j = i + 1; j < n; j++) {
      if (used[j]) continue;
      const cost = played[ids[i] + '|' + ids[j]] ? 1 : 0;
      if (spent + cost > allow) continue;
      used[j] = true;
      out.push([ids[i], ids[j]]);
      if (walk(spent + cost)) return true;
      out.pop();
      used[j] = false;
      if (budget.left < 0) break;
    }
    used[i] = false;
    return false;
  };
  return walk(0) ? out : null;
}
// The round for a table (`order`, best first): { bye, pairs }. `ahead` (decision 88): { left: the
// rounds after this one, all: every team of the stage, met: who has played whom (and the matches of
// this round already fixed), byeHad: who has had a bye, whole: this draws the whole round }. The
// round taken is then the first one down the table after which the rest can still be drawn without
// a rematch; only when there is none (more rounds than fresh opponents) the first without a rematch
// now, as before.
function classicDraw(order, rec, played, ahead) {
  // who may take the bye: the lowest in the table who has not had one, then the next one up; a
  // second bye only when everyone has had one
  let byes = [null];
  if (order.length % 2 === 1) {
    const none = order.filter(id => !(rec[id] && rec[id].free)).reverse();
    byes = none.length ? none : order.slice().reverse();
  }
  const budget = { left: 300000 };
  if (ahead && ahead.left >= 0) {
    const look = { left: 300000 };
    const byeOK = skip => {
      const ok = {};
      for (const id of ahead.all) ok[id] = !(ahead.byeHad && ahead.byeHad[id]) && id !== skip;
      return ok;
    };
    // How many rounds, this one included, can be drawn without a rematch at all: each takes a fresh
    // opponent (or the bye) from every team. With more rounds than the field allows, the rematches
    // are left to the extra rounds at the end.
    let k = ahead.left + 1;
    if (ahead.whole) {
      const odd = ahead.all.length % 2 === 1;
      for (const id of ahead.all) {
        let f = (odd && !(ahead.byeHad && ahead.byeHad[id])) ? 1 : 0;
        for (const y of ahead.all) if (y !== id && !ahead.met[id + '|' + y]) f++;
        if (f < k) k = f;
      }
    }
    // pointless when even those cannot be drawn without a rematch
    const can = (ahead.whole && k >= 1) ? roundsStayFresh(ahead.all, ahead.met, byeOK(null), k, look) : (k >= 1 ? null : false);
    if (can !== false) {
      for (const bye of byes) {
        const ok = byeOK(bye);
        const accept = pairs => {
          if (look.left < 0) return true;   // out of steps: as before
          const met = Object.assign({}, ahead.met);
          for (const [a, b] of pairs) { met[a + '|' + b] = 1; met[b + '|' + a] = 1; }
          return roundsStayFresh(ahead.all, met, ok, k - 1, look) !== false;
        };
        const pairs = pairDownTable(bye ? order.filter(id => id !== bye) : order, played, 0, budget, accept);
        if (pairs) return { bye, pairs };
        if (budget.left < 0) break;
      }
      // none down the table in time (a long Swiss on a big field): the round the look-ahead found,
      // which has no rematch and leaves none after it
      if (can && can.first) return can.first;
    }
  }
  for (let allow = 0; allow <= order.length / 2; allow++) {
    for (const bye of byes) {
      const pairs = pairDownTable(bye ? order.filter(id => id !== bye) : order, played, allow, budget);
      if (pairs) return { bye, pairs };
      if (budget.left < 0) break;
    }
    if (budget.left < 0) break;
  }
  // out of steps: the greedy walk, exactly as it always was
  const pool = order.slice();
  let bye = null;
  if (pool.length % 2 === 1) {
    let byeIdx = pool.length - 1;
    for (let i = pool.length - 1; i >= 0; i--) if (rec[pool[i]] && rec[pool[i]].free === 0) { byeIdx = i; break; }
    bye = pool.splice(byeIdx, 1)[0];
  }
  const pairs = [];
  while (pool.length) {
    const a = pool.shift();
    let j = 0;
    while (j < pool.length - 1 && played[a + '|' + pool[j]]) j++;
    pairs.push([a, pool.splice(j, 1)[0]]);
  }
  return { bye, pairs };
}

// ---------- never a rematch while one can be avoided (decision 88) ----------
// Nuggets: "There should never be a rematch unless round count exceeds team count. So if i have 8
// teams and make it 7 rounds, there should be NO rematches." A round without a rematch is not
// enough: what is drawn now can leave the last rounds nobody new to play (with 6 teams and 5 rounds
// one stage in eight ended in a rematch, with 8 teams and 7 rounds one in fourteen), and fast
// pairing, which pairs whoever comes free first, cornered itself in about every second stage of 3
// to 5 rounds. So the draw and fast pairing look ahead: they pair two teams only when every round
// still to come can be played without a rematch (fast pairing since decision 89 with
// `levelsStayFresh` below, its rounds being played at different times). The searches have a step
// budget (`budget`, shared, { left }): null when it ran out, and the callers then go on as before.

// Can `k` more rounds be drawn among `ids` without a rematch? A round pairs every team with one it
// has not met (`met`, 'a|b'); in an odd field one team has the bye instead, a team that has not had
// one (`byeOK`), so nobody gets two. false / null, or true, or { first }: the first round of the
// rounds it found ({ pairs, bye }) when it had to search for them.
function roundsStayFresh(ids, met, byeOK, k, budget) {
  if (k <= 0 || ids.length < 2) return true;
  const odd = ids.length % 2 === 1;
  const n = ids.length + (odd ? 1 : 0);   // in an odd field the bye is one more "team"
  const free = [];
  for (let i = 0; i < n; i++) free.push(new Array(n).fill(false));
  for (let i = 0; i < ids.length; i++) {
    for (let j = 0; j < ids.length; j++) if (i !== j && !met[ids[i] + '|' + ids[j]]) free[i][j] = true;
    if (odd && byeOK[ids[i]]) { free[i][n - 1] = true; free[n - 1][i] = true; }
  }
  const deg = new Array(n).fill(0);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (free[i][j]) deg[i]++;
  let first = null;
  // one round after the other: a pairing of everyone (`mate`), taken out, then the next
  const round = left => {
    let low = Infinity;
    for (let i = 0; i < n; i++) low = Math.min(low, deg[i]);
    if (low < left) return false;
    // everyone with fresh opponents in at least half the field, the rounds after the next counted
    // too: every round can be drawn whatever came before (Dirac), no search
    if (low >= n / 2 + left - 1) return true;
    return fill(left, new Array(n).fill(-1));
  };
  const fill = (left, mate) => {
    if (--budget.left < 0) return null;
    // the one still to pair with the fewest fresh partners
    let i = -1, best = Infinity;
    for (let x = 0; x < n; x++) {
      if (mate[x] >= 0) continue;
      let c = 0;
      for (let y = 0; y < n; y++) if (y !== x && mate[y] < 0 && free[x][y]) c++;
      if (c < best) { best = c; i = x; if (!c) break; }
    }
    if (i < 0) {
      const pairs = [];
      for (let x = 0; x < n; x++) if (mate[x] > x) pairs.push([x, mate[x]]);
      const top = left === k;
      if (top) first = pairs;
      if (left === 1) return true;
      for (const [x, y] of pairs) { free[x][y] = free[y][x] = false; deg[x]--; deg[y]--; }
      const r = round(left - 1);
      for (const [x, y] of pairs) { free[x][y] = free[y][x] = true; deg[x]++; deg[y]++; }
      if (top && r === false) first = null;
      return r;
    }
    if (!best) return false;
    for (let j = 0; j < n; j++) {
      if (j === i || mate[j] >= 0 || !free[i][j]) continue;
      mate[i] = j; mate[j] = i;
      const r = fill(left, mate);
      mate[i] = -1; mate[j] = -1;
      if (r !== false) return r;
    }
    return false;
  };
  const r = round(k);
  if (r !== true || !first) return r;
  // the first round in ids: its pairs, and the team paired with the bye
  const out = { pairs: [], bye: null };
  for (const [x, y] of first) {
    if (odd && y === n - 1) out.bye = ids[x];
    else if (odd && x === n - 1) out.bye = ids[y];
    else out.pairs.push([ids[x], ids[y]]);
  }
  return { first: out };
}

// ---------- fast pairing keeps to the rounds (decision 89) ----------
// Nuggets: "Of course it should still have rounds, but it just means the next round starts as soon
// as 2 viable teams are available." and "At the end of the tourney every team should have the same
// game amount, even with fast pairing. Some simply end faster or have to wait." Fast pairing used to
// pair whoever was free: a team waiting for an opponent got one that was already a round ahead, and
// in an odd field the odd team waited instead of having a bye (one extra bye at the very end, to
// whoever was left over). Now every team plays round 1, 2, ... in order: its next match is against a
// team that has finished the same round, as soon as both are free, without waiting for the rest of
// the round. In an odd field every round has a bye, to the team with the lowest score that has not
// had one ("Bye should also in fast-pairing go to lowest score team"), never a second ("One team
// should NEVER get 2 bye").

// Every team plays the rounds in order; `count[id]` is how many it has played or is playing. Can
// every round up to `upTo` still be completed without a rematch (`met`, 'a|b'), each round pairing
// the teams on the same count, in an odd field one of them with the bye - a team that may still have
// one (`byeOK`), so nobody gets two? false / null (out of steps, `budget`) / { rounds }: the rounds it
// had to fill in on the way, lowest first, each { round, pairs, bye } (rounds that every team still
// has to play are checked by `roundsStayFresh` and not listed). With `perRound` (a team withdrawn,
// decision 94) a round has a bye when the teams still to place in it are an odd number, not when the
// field is: the rounds the team took part in had one team more, and a bye given before it left can
// leave a round one team short.
function levelsStayFresh(ids, count, met, byeOK, upTo, budget, perRound) {
  const n = ids.length;
  const odd = n % 2 === 1;
  const fresh = ids.map((a, i) => ids.map((b, j) => i !== j && !met[a + '|' + b]));
  const cnt = ids.map(id => count[id] || 0);
  const can = ids.map(id => !!byeOK[id]);
  const path = [];
  let sol = null;
  // a round after `c` (up to `upTo`) that still has a bye to give
  const byeAfter = c => {
    if (!perRound) return odd;
    for (let q = c + 1; q <= upTo; q++) {
      let k = 0;
      for (let i = 0; i < n; i++) if (cnt[i] < q) k++;
      if (k % 2 === 1) return true;
    }
    return false;
  };
  // the lowest round still open, then the next
  const level = () => {
    let lo = Infinity;
    for (let i = 0; i < n; i++) if (cnt[i] < upTo && cnt[i] < lo) lo = cnt[i];
    if (lo === Infinity) { sol = path.slice(); return true; }
    // quick no: a team with fewer fresh opponents (and a bye it may still have) than rounds to play,
    // or fewer teams that may still have a bye than rounds whose bye is open
    let byesDue = 0, byesLeft = 0;
    for (let i = 0; i < n; i++) {
      if (cnt[i] >= upTo) continue;
      const b = can[i] && byeAfter(cnt[i]);
      let f = b ? 1 : 0;
      for (let j = 0; j < n; j++) if (fresh[i][j]) f++;
      if (f < upTo - cnt[i]) return false;
      if (b) byesLeft++;
    }
    if (odd || perRound) {
      for (let q = lo + 1; q <= upTo; q++) {
        let k = 0;
        for (let i = 0; i < n; i++) if (cnt[i] < q) k++;
        if (k % 2 === 1) byesDue++;
      }
      if (byesDue > byesLeft) return false;
    }
    const U = [];
    for (let i = 0; i < n; i++) if (cnt[i] === lo) U.push(i);
    if (U.length === n) {
      // everyone on the same round: what is left are whole rounds
      const m = {}, ok = {};
      for (let i = 0; i < n; i++) {
        ok[ids[i]] = can[i];
        for (let j = 0; j < n; j++) if (i !== j && !fresh[i][j]) m[ids[i] + '|' + ids[j]] = 1;
      }
      const r = roundsStayFresh(ids, m, ok, upTo - lo, budget);
      if (r === false || r === null) return r;
      sol = path.slice();
      return true;
    }
    // the teams on the lowest round still to play it: paired among themselves, one of them with the
    // bye when they are an odd number (only an odd field has byes)
    if (U.length % 2 === 1 && !odd && !perRound) return false;
    const mate = new Array(n).fill(-2);   // -2: not placed yet, -1: the bye, else the opponent
    const fill = byeLeft => {
      if (--budget.left < 0) return null;
      // the one still to place with the fewest fresh partners
      let i = -1, best = Infinity;
      for (const x of U) {
        if (mate[x] !== -2) continue;
        let c = (byeLeft && can[x]) ? 1 : 0;
        for (const y of U) if (y !== x && mate[y] === -2 && fresh[x][y]) c++;
        if (c < best) { best = c; i = x; if (!c) break; }
      }
      if (i < 0) {
        // the round is complete: its matches are taken out, then the next round
        const pairs = [];
        let bye = -1;
        for (const x of U) { if (mate[x] === -1) bye = x; else if (mate[x] > x) pairs.push([x, mate[x]]); }
        for (const [x, y] of pairs) fresh[x][y] = fresh[y][x] = false;
        for (const x of U) cnt[x]++;
        if (bye >= 0) can[bye] = false;
        path.push({ round: lo + 1, pairs: pairs.map(([x, y]) => [ids[x], ids[y]]), bye: bye >= 0 ? ids[bye] : null });
        const r = level();
        path.pop();
        if (bye >= 0) can[bye] = true;
        for (const x of U) cnt[x]--;
        for (const [x, y] of pairs) fresh[x][y] = fresh[y][x] = true;
        return r;
      }
      if (!best) return false;
      for (const j of U) {
        if (j === i || mate[j] !== -2 || !fresh[i][j]) continue;
        mate[i] = j; mate[j] = i;
        const r = fill(byeLeft);
        mate[i] = -2; mate[j] = -2;
        if (r !== false) return r;
      }
      if (byeLeft && can[i]) {
        mate[i] = -1;
        const r = fill(false);
        mate[i] = -2;
        if (r !== false) return r;
      }
      return false;
    };
    return fill(U.length % 2 === 1);
  };
  const r = level();
  return r === true ? { rounds: sol } : r;
}

// One step of fast pairing: a bye or a match made ('bye' / 'match'), or nothing to do until the next
// result (null).
function fastPairStep(t) {
  const R = parseInt(t.cfg.rounds, 10) || 0;
  const rec = swissRecord(t);
  // a team withdrawn plays no more rounds (decision 94); the rounds it took part in had one team more,
  // so whether a round has a bye goes by the teams still to place in it (`perRound`), not by the field
  const perRound = t.teams.some(x => x.withdrawn);
  const ids = t.teams.filter(x => !x.withdrawn).map(x => x.id);
  const odd = ids.length % 2 === 1;
  const pos = {};
  swissSort(Object.values(rec), t, rec).forEach((x, i) => { pos[x.teamId] = i; });   // the table, best first
  const count = {}, byeOK = {};
  for (const id of ids) { count[id] = rec[id].played + (rec[id].pending ? 1 : 0); byeOK[id] = !rec[id].free; }
  // round q: the teams still to be placed in it (they have played or are playing fewer rounds)
  const toPlace = q => ids.filter(id => count[id] < q);
  // a free team waits for its next round, the one after the rounds it has played: the teams behind
  // first, then by the table
  const free = ids.filter(id => !rec[id].pending && rec[id].played < R).sort((a, b) => (count[a] - count[b]) || (pos[a] - pos[b]));
  if (!free.length) return null;
  const met = {};
  for (const m of t.matches) {
    if (m.bracket === 'sw' && m.team1 && m.team2 && m.team1 !== 'BYE' && m.team2 !== 'BYE') { met[m.team1 + '|' + m.team2] = 1; met[m.team2 + '|' + m.team1] = 1; }
  }
  // as many rounds as every team has fresh opponents for (and in an odd field a bye) can be played
  // without a rematch (decision 88); rounds beyond that are more than this field has
  let upTo = R;
  const byeLater = c => {
    if (!perRound) return odd;
    for (let q = c + 1; q <= R; q++) if (toPlace(q).length % 2 === 1) return true;
    return false;
  };
  for (const x of ids) {
    if (count[x] >= R) continue;
    let f = (byeLater(count[x]) && byeOK[x]) ? 1 : 0;
    for (const y of ids) if (y !== x && !met[x + '|' + y]) f++;
    upTo = Math.min(upTo, count[x] + f);
  }
  // a way to finish every round without a rematch, if there is one (null: out of steps)
  const ahead = levelsStayFresh(ids, count, met, byeOK, upTo, { left: 200000 }, perRound);
  const sure = {};
  if (ahead) {
    for (const rd of ahead.rounds) {
      if (rd.bye) sure[rd.round + '|bye|' + rd.bye] = 1;
      for (const [a, b] of rd.pairs) sure[rd.round + '|' + a + '|' + b] = sure[rd.round + '|' + b + '|' + a] = 1;
    }
  }
  const checks = { left: 60000 };
  // can every round still be finished without a rematch after this? A move of the way found above is
  // sure; not sure counts as no. When there is no such way anyway, as before.
  const stays = (round, pairs, bye) => {
    if (!ahead) return true;
    if ((!bye || sure[round + '|bye|' + bye]) && pairs.every(([a, b]) => sure[round + '|' + a + '|' + b])) return true;
    const c = Object.assign({}, count), m = Object.assign({}, met), ok = Object.assign({}, byeOK);
    for (const [a, b] of pairs) { c[a]++; c[b]++; m[a + '|' + b] = 1; m[b + '|' + a] = 1; }
    if (bye) { c[bye]++; ok[bye] = false; }
    const step = { left: Math.min(4000, checks.left) };
    const r = levelsStayFresh(ids, c, m, ok, upTo, step, perRound);
    checks.left -= Math.min(4000, checks.left) - Math.max(0, step.left);
    return !!r;
  };
  // whether round q's bye is still to give (an odd number of teams still to place in it)
  const byeOpen = q => (odd || perRound) && toPlace(q).length % 2 === 1;
  // 1. A round's bye: to a free team that has had none, the lowest first, once no team that may still
  // have it can finish the round before with fewer wins.
  for (const x of free.slice().sort((a, b) => pos[b] - pos[a])) {
    const q = count[x] + 1;
    if (!byeOK[x] || !byeOpen(q)) continue;
    if (toPlace(q).some(y => y !== x && byeOK[y] && rec[y].wins < rec[x].wins)) continue;
    if (!stays(q, [], x)) continue;
    swissGiveBye(t, x, q);
    return 'bye';
  }
  // 2. A match: the first free team against the first free team on the same round it has not met.
  // While a round's bye is open, a team that may still turn out the lowest waits until that is clear
  // (it plays once another team that will be there for the bye surely ends the round before on as
  // few wins or fewer), and a match is only made when it leaves the bye possible for every team that
  // may still turn out the lowest. (A later round's bye can still be pushed up a place by the matches
  // of this one: when the lowest's bye would force a rematch, the next lowest has it, as round by
  // round.)
  const most = (id, q) => rec[id].wins + Math.max(0, q - 1 - rec[id].played);
  const clear = (x, q, partner) => {
    if (!byeOK[x] || !byeOpen(q)) return true;
    return toPlace(q).some(z => z !== x && z !== partner && byeOK[z] && count[z] === q - 1 && most(z, q) <= rec[x].wins);
  };
  const lowest = q => {
    if (!byeOpen(q)) return [];
    const el = toPlace(q).filter(id => byeOK[id]);
    return el.filter(z => el.every(y => y === z || rec[z].wins <= most(y, q)));
  };
  for (const x of free) {
    const q = count[x] + 1;
    for (const y of free) {
      if (y === x || count[y] !== count[x] || met[x + '|' + y]) continue;
      if (!clear(x, q, y) || !clear(y, q, x)) continue;
      if (!stays(q, [[x, y]], null)) continue;
      if (lowest(q).some(z => z !== x && z !== y && !stays(q, [[x, y]], z))) continue;
      const m = newMatch(t, 'sw', q, 98, swissBoFor(t, rec, x, y));
      m.team1 = x; m.team2 = y; m.status = 'ready';
      initMatchVetoes(t, m);
      return 'match';
    }
  }
  // 3. Nobody else is coming for the lowest round still open (every team still to play it is free):
  // the rest of it is drawn as the round-by-round Swiss draws a round, the bye to the lowest without
  // one, down the table, without a rematch when there is a way (decisions 80 and 88), else with as few
  // as can be.
  let q0 = Infinity;
  for (const id of ids) if (count[id] < R) q0 = Math.min(q0, count[id] + 1);
  const rest = toPlace(q0);
  if (!rest.length || rest.some(id => rec[id].pending)) return null;
  const rows = rest.slice().sort((a, b) => pos[a] - pos[b]);
  let pick = null;
  if (ahead !== false) {
    let byes = [null];
    if (rows.length % 2 === 1) {
      const none = rows.filter(id => byeOK[id]).reverse();
      byes = none.length ? none : rows.slice().reverse();   // every one of them has had one: no way round it
    }
    const look = { left: 300000 }, walk = { left: 300000 };
    for (const bye of byes) {
      const accept = pairs => {
        if (look.left < 0) return true;   // out of steps: as before
        const c = Object.assign({}, count), m = Object.assign({}, met), ok = Object.assign({}, byeOK);
        for (const [a, b] of pairs) { c[a]++; c[b]++; m[a + '|' + b] = 1; m[b + '|' + a] = 1; }
        if (bye) { c[bye]++; ok[bye] = false; }
        return levelsStayFresh(ids, c, m, ok, upTo, look, perRound) !== false;
      };
      const pairs = pairDownTable(bye ? rows.filter(id => id !== bye) : rows, met, 0, walk, accept);
      if (pairs) { pick = { bye, pairs }; break; }
      if (walk.left < 0) break;
    }
  }
  if (!pick) pick = classicDraw(rows, rec, met);
  if (pick.bye) swissGiveBye(t, pick.bye, q0);
  for (const [a, b] of pick.pairs) {
    const m = newMatch(t, 'sw', q0, 98, swissBoFor(t, rec, a, b));
    m.team1 = a; m.team2 = b; m.status = 'ready';
    // a repeat the field could not avoid: marked, so the host never takes it back
    if (met[a + '|' + b]) m.repeat = 1;
    initMatchVetoes(t, m);
  }
  return pick.pairs.length ? 'match' : 'bye';
}

// ---------- arranging round 1 by hand ----------
// Round 1 has no records to pair on, so it is drawn by seed and comes out the same every time.
// Some formats want the opening matchups chosen instead ("I need to be able to pick the first
// set of matchups"), so an organizer can rearrange them - but only while the round is untouched.

// Round 1 is still safe to rewrite: nothing reported, nothing live, no veto acted on.
function swissRound1Open(t) {
  const r1 = (t.matches || []).filter(m => m.bracket === 'sw' && m.round === 1);
  if (!r1.length) return false;
  for (const m of r1) {
    if (m.status === 'done' || m.status === 'live') return false;
    if (Array.isArray(m.games) && m.games.length) return false;
    if (m.veto && ((m.veto.banned || []).length || (m.veto.picks || []).length)) return false;
    if (m.pendingReport) return false;
  }
  return true;
}

/**
 * Replace round 1 with the given pairs. Returns an error string, or null on success, plus the
 * ids of the matches it removed so the host can tidy anything keyed on them.
 * `pairs` is [[teamId, teamId], ...]; any team left over takes the bye.
 */
// Validate a proposed round 1 against the CURRENT field. Split out because the same check has
// to run twice: once when an organizer pins the matchups before the stage starts, and again
// when the stage actually starts, by which time the field may have changed.
// Returns { err } or { clean, left } - `left` being the at most one player who takes the bye.
function r1Check(t, pairs) {
  const ids = {};
  for (const team of t.teams) ids[team.id] = 0;
  const clean = [];
  for (const p of (pairs || [])) {
    if (!Array.isArray(p) || p.length !== 2) return { err: 'Every matchup needs exactly two players' };
    const [a, b] = p;
    if (a === b) return { err: 'A player cannot be matched against themselves' };
    for (const x of [a, b]) {
      if (!(x in ids)) return { err: 'Unknown player in the matchups' };
      if (ids[x]) return { err: 'A player appears in more than one matchup' };
      ids[x] = 1;
    }
    clean.push([a, b]);
  }
  const left = t.teams.filter(x => !ids[x.id]).map(x => x.id);
  if (left.length > 1) return { err: left.length + ' players are not in any matchup' };
  if (left.length === 1 && t.teams.length % 2 === 0) return { err: 'One player is not in any matchup' };
  if (!clean.length && !left.length) return { err: 'No matchups given' };
  return { clean, left };
}

// Pin the opening matchups BEFORE the stage starts. The editor used to exist only once round 1
// had been drawn, which left a race an organizer could not win: start the stage, and a player
// who opens their veto in the next few seconds locks the matchups for good. Planning ahead
// removes the race rather than papering over it.
function swissPlanRound1(t, pairs) {
  const v = r1Check(t, pairs);
  if (v.err) return v.err;
  t.plannedR1 = v.clean.map(p => p.slice());
  return null;
}
function swissShufflePlan(t) {
  const rnd = drawRng(t, 'plan-' + Date.now());
  const pool = shuffled(t.teams.map(x => x.id), rnd);
  const pairs = [];
  while (pool.length > 1) pairs.push([pool.shift(), pool.shift()]);
  t.plannedR1 = pairs;
  return null;
}
// Build round 1 from a plan. Returns false when the plan no longer fits the field - an
// organizer who reopened signups and added a player must get the normal draw, not a round
// that silently leaves somebody out.
function applyPlannedRound1(t, pairs) {
  const v = r1Check(t, pairs);
  if (v.err) return false;
  let idx = 0;
  for (const [a, b] of v.clean) {
    const m = newMatch(t, 'sw', 1, idx++, t.cfg.bo);
    m.team1 = a; m.team2 = b; m.status = 'ready';
    initMatchVetoes(t, m);
  }
  if (v.left.length === 1) {
    const bm = newMatch(t, 'sw', 1, 99, t.cfg.bo);
    bm.team1 = v.left[0]; bm.team2 = 'BYE'; bm.status = 'bye'; bm.winner = v.left[0]; bm.loser = 'BYE';
  }
  return true;
}

function swissSetRound1(t, pairs, removedOut) {
  if (!swissRound1Open(t)) return 'Round 1 has already started - the matchups are locked in';
  const v = r1Check(t, pairs);
  if (v.err) return v.err;
  const clean = v.clean, left = v.left;

  const removed = (t.matches || []).filter(m => m.bracket === 'sw' && m.round === 1).map(m => m.id);
  if (Array.isArray(removedOut)) for (const id of removed) removedOut.push(id);
  t.matches = (t.matches || []).filter(m => !(m.bracket === 'sw' && m.round === 1));
  let idx = 0;
  for (const [a, b] of clean) {
    const m = newMatch(t, 'sw', 1, idx++, t.cfg.bo);
    m.team1 = a; m.team2 = b; m.status = 'ready';
    initMatchVetoes(t, m);
  }
  if (left.length === 1) {
    const bm = newMatch(t, 'sw', 1, 99, t.cfg.bo);
    bm.team1 = left[0]; bm.team2 = 'BYE'; bm.status = 'bye'; bm.winner = left[0]; bm.loser = 'BYE';
  }
  return null;
}

// A fresh random round 1, for the "shuffle" button.
function swissShuffleRound1(t, removedOut) {
  const rnd = drawRng(t, 'r1-' + Date.now());
  const pool = shuffled(t.teams.map(x => x.id), rnd);
  const pairs = [];
  while (pool.length >= 2) pairs.push([pool.shift(), pool.shift()]);
  return swissSetRound1(t, pairs, removedOut);
}

// ---------- changing the matchups of the round being played (decision 81) ----------
// "There needs to be an option for the TD to manually adjust this or fix this somehow. There should
// NEVER be rematches in swiss!" (Prince round 3 of Setons, drawn before decision 80, paired two teams
// who had met in round 1.) The latest round of a Swiss can be paired again by an organizer: the teams
// of its matches nobody has started, and the bye, by hand or by the draw. Started matches stay as they
// are. Never two teams who have already played each other, and never a second bye while a team in it
// has not had one.

// Nothing has happened in it yet: no result, no live score, no game, no score waiting for the
// opponent, no map or faction choice (the host's matchTouched, the other way round).
function swissMatchUntouched(m) {
  if (swissMatchStarted(m)) return false;
  if (m.veto && ((m.veto.stepIndex || 0) > 0 || (m.veto.banned || []).length || (m.veto.picks || []).length)) return false;
  if (m.fveto && m.fveto.games) {
    for (const g of Object.values(m.fveto.games)) {
      for (const side of [g && g.t1, g && g.t2]) if (side && ((side.bans || []).length || (side.picks || []).length)) return false;
    }
  }
  return true;
}
// What round r of this Swiss (a division's view with divisions) leaves to pair again, or { err }:
//   ids    the teams of its matches not started and its bye, in the order of the table going into r
//   pairs  how they are paired now, bye  who has the bye now (or null)
//   keep   its matches that have started, rec  the records going into r, met  who has played whom
function swissRoundSetup(t, r) {
  if (!t.cfg || t.cfg.fast) return { err: 'With fast pairing every round is paired as its teams come free, so its matchups cannot be changed by hand' };
  const last = swissMaxRound(t);
  if (!(r >= 2)) return { err: 'Round 1 has nothing to repeat; its matchups are set on the round 1 editor before the first result' };
  if (r !== last) return { err: 'Only the latest round can be changed (round ' + last + ')' };
  const inRound = t.matches.filter(m => m.bracket === 'sw' && m.round === r);
  const byeM = inRound.find(m => m.status === 'bye');
  const open = inRound.filter(m => m.status !== 'bye' && swissMatchUntouched(m));
  const keep = inRound.filter(m => m !== byeM && open.indexOf(m) < 0);
  if (!open.length) return { err: 'Every match of round ' + r + ' has started, so its matchups can no longer change' };
  // the table going into round r: its teams, the matches of the rounds before
  const before = Object.create(t);
  Object.defineProperty(before, 'matches', { value: t.matches.filter(m => m.bracket !== 'sw' || m.round < r), writable: true, enumerable: true });
  const rec = swissRecord(before);
  const order = swissSort(Object.values(rec), before, rec).map(x => x.teamId);
  const mine = new Set(open.flatMap(m => [m.team1, m.team2]).concat(byeM ? [byeM.team1] : []));
  return {
    round: r, ids: order.filter(id => mine.has(id)), keep, rec, met: swissPlayedPairs(before),
    pairs: open.map(m => [m.team1, m.team2]), bye: byeM ? byeM.team1 : null
  };
}
// A new pairing of round r (`pairs`, and `bye` when one is left over): null if it is fine, or why not.
function swissCheckRound(t, r, pairs, bye) {
  const s = swissRoundSetup(t, r);
  if (s.err) return s.err;
  const nm = id => ((t.teams || []).find(x => x.id === id) || {}).name || '?';
  const want = new Set(s.ids), seen = new Set();
  if (!Array.isArray(pairs)) return 'No matchups given';
  for (const p of pairs) {
    if (!Array.isArray(p) || p.length !== 2) return 'Every matchup needs exactly two teams';
    if (p[0] === p[1]) return 'A team cannot play itself';
    for (const x of p) {
      if (!want.has(x)) return 'Only the teams of the matches not started yet (and the bye) can be paired again';
      if (seen.has(x)) return nm(x) + ' is in two matchups';
      seen.add(x);
    }
  }
  const left = s.ids.filter(id => !seen.has(id));
  if (left.length > 1 || (left.length === 1 && left[0] !== bye) || (bye && left.indexOf(bye) < 0)) {
    return s.ids.length % 2 ? 'One team has the bye, every other team plays exactly once' : 'Every team plays exactly once';
  }
  for (const [a, b] of pairs) {
    if (s.met[a + '|' + b]) {
      const old = t.matches.find(m => m.bracket === 'sw' && m.round < r && ((m.team1 === a && m.team2 === b) || (m.team1 === b && m.team2 === a)));
      return nm(a) + ' and ' + nm(b) + ' already played each other' + (old ? ' in round ' + old.round : '') + '. A Swiss never repeats a matchup.';
    }
  }
  if (bye && s.rec[bye] && s.rec[bye].free) {
    const none = s.ids.filter(id => !(s.rec[id] && s.rec[id].free));
    if (none.length) return nm(bye) + (s.rec[bye].byes ? ' already had a bye. It goes to a team that has not had one: '
      : ' already won a match by forfeit, which counts as a bye. It goes to a team that has had neither: ') + none.map(nm).join(', ') + '.';
  }
  return null;
}
// Pair round r again (checked first). `removedOut` gets the ids of the matches it replaced.
function swissSetRound(t, r, pairs, bye, removedOut) {
  const err = swissCheckRound(t, r, pairs, bye);
  if (err) return err;
  const s = swissRoundSetup(t, r);
  const gone = t.matches.filter(m => m.bracket === 'sw' && m.round === r && s.keep.indexOf(m) < 0);
  const ids = new Set(gone.map(m => m.id));
  t.matches = t.matches.filter(m => !ids.has(m.id));
  if (Array.isArray(removedOut)) for (const id of ids) removedOut.push(id);
  const used = new Set(s.keep.map(m => m.index));
  let idx = 0;
  for (const [a, b] of pairs) {
    while (used.has(idx)) idx++;
    const m = newMatch(t, 'sw', r, idx++, swissBoFor(t, s.rec, a, b));
    m.team1 = a; m.team2 = b; m.status = 'ready';
    initMatchVetoes(t, m);
  }
  if (bye) swissGiveBye(t, bye, r);
  return null;
}
// The draw for what round r leaves to pair: down the table going into it, without a rematch.
function swissSuggestRound(t, r) {
  const s = swissRoundSetup(t, r);
  if (s.err) return { err: s.err };
  // the matches of the round that have started stay, so they count as played for what comes after
  const met = Object.assign({}, s.met);
  for (const m of s.keep) if (m.team1 && m.team2) { met[m.team1 + '|' + m.team2] = 1; met[m.team2 + '|' + m.team1] = 1; }
  const byeHad = {};
  for (const id of Object.keys(s.rec)) if (s.rec[id].free) byeHad[id] = 1;
  const d = classicDraw(s.ids, s.rec, s.met, { left: (parseInt(t.cfg.rounds, 10) || 0) - r, all: t.teams.filter(x => !x.withdrawn).map(x => x.id), met, byeHad });
  return { pairs: d.pairs, bye: d.bye || null };
}

function swissMaxRound(t) {
  let r = 0;
  for (const m of t.matches) if (m.bracket === 'sw' && m.round > r) r = m.round;
  return r;
}

// Kept as-is for callers that only care about played/pending. Derived from the same walk
// as standings so the two can never drift.
function swissProgress(t) {
  const rec = swissRecord(t);
  const st = {};
  for (const team of t.teams) st[team.id] = { played: rec[team.id].played, pending: rec[team.id].pending };
  return st;
}

function swissGiveBye(t, teamId, round) {
  const bm = newMatch(t, 'sw', round, 99, t.cfg.bo);
  bm.team1 = teamId; bm.team2 = 'BYE'; bm.status = 'bye'; bm.winner = teamId; bm.loser = 'BYE';
}

// ---------- stage 2 ----------
// t.stage2 = { type:'single'|'double', cutTo:N, rounds:[bo...]|wb/lb/gf, lbHandicap, built }
// The playoff bracket is built from the qualified field only, using a separate seed field so
// the Swiss seeds (which came from rating) are left untouched and still readable.

function stageTwoCfg(t) {
  const s = t && t.stage2;
  if (!s || !s.cutTo) return null;
  return s;
}

// Who goes through. With cuts on that is everyone who cleared the win cut, in standings
// order; without cuts it is simply the top N of the standings.
function stageTwoField(t) {
  const s = stageTwoCfg(t);
  if (!s) return [];
  const cuts = swissCuts(t);
  const n = Math.max(2, parseInt(s.cutTo, 10) || 0);
  if (cuts.on && cuts.win) {
    const adv = swissAdvanced(t);
    if (adv.length >= n) return adv.slice(0, n);
    // Short field (forfeits): top up from the standings so the bracket can still be built.
    const rest = inPlay(swissStandings(t)).map(r => r.teamId).filter(id => adv.indexOf(id) < 0);
    return adv.concat(rest).slice(0, n);
  }
  return inPlay(swissStandings(t)).map(r => r.teamId).slice(0, n);
}

function stageTwoBuild(t, slots) {
  const s = stageTwoCfg(t);
  if (!s || s.built) return false;
  const field = stageTwoField(t);
  if (field.length < 2) return false;
  field.forEach((id, i) => {
    const tm = t.teams.find(x => x.id === id);
    if (tm) tm.stage2Seed = i + 1;
  });
  const opts = { only: field, seedKey: 'stage2Seed' };
  if (Array.isArray(slots) && slots.length) opts.slots = slots;
  if (s.type === 'double') {
    // split (decision 86): the bottom half of the playoff seeds start in the losers bracket
    buildDouble(t, {
      wb: s.wb, lb: s.lb, gf: s.gf, lbHandicap: s.lbHandicap ? 1 : 0, split: s.split ? 1 : 0
    }, 0, opts);
  } else {
    // thirdPlace: the two beaten semi-finalists play for 3rd (lib/match addThirdPlace)
    buildSingle(t, { rounds: s.rounds, thirdPlace: s.thirdPlace ? 1 : 0, thirdBo: s.thirdBo || 0 }, 0, opts);
  }
  s.built = Date.now();
  s.field = field.slice();
  return true;
}

// ---------- deciders for the final (decision 80) ----------
// The final is the top two of the table. When teams finish level on record for a place in it, the
// tiebreak used to pick who went through: "its unfair if one team 2-1 gets picked over the other
// so it should be decided by a deciding game". Now the teams level on record with the second place
// play deciders (bracket 'dc', as long as a Swiss round) for the place(s) left, and the final waits
// for them:
//   2 teams for 1 place   one decider, the winner goes through;
//   3 teams for 2 places  the best two play, the winner goes through; the loser plays the third
//                         for the other place, so nobody reaches the final without a win;
//   anything else         a knockout among them (two halves for two places).
// "Best" is the table's own order (game difference, then seed, or the beaten tiebreak): it decides
// who meets whom and who waits a round, never who goes through - unless that order makes a decider a
// rematch of the Swiss that another order avoids (decision 96, deciderOrder): then the first such
// order. Nothing about the deciders is stored but the matches themselves:
// who plays which one is worked out from the table and the decider results each time, and a decider
// or final that no longer fits them (a result was corrected) is taken back while it has not started.

// A match that must never be taken back: a result, a live score, a game or a score on record.
function swissMatchStarted(m) {
  return !!m && (m.status === 'done' || m.status === 'live' || !!m.pendingReport || (Array.isArray(m.games) && m.games.length > 0));
}
// Take matches back that have not started (the host tidies what hung off them: chat, pools).
function takeBack(t, list) {
  const gone = new Set(list.filter(m => !swissMatchStarted(m)).map(m => m.id));
  if (!gone.size) return;
  t.matches = t.matches.filter(m => !gone.has(m.id));
  if (hooks.removedMatches) hooks.removedMatches(wholeOf(t), Array.from(gone));
}
const sameTwo = (m, ids) => !!ids && ids.length === 2 && ((m.team1 === ids[0] && m.team2 === ids[1]) || (m.team1 === ids[1] && m.team2 === ids[0]));
// The teams level on record with the second place of a finished table, if there are more of them
// than places left in the final: { ids (table order), spots, above (in the final already), rec }.
function deciderField(standings) {
  if (standings.length < 3) return null;
  const cut = standings[1];
  const level = r => r.wins === cut.wins && r.losses === cut.losses;
  const first = standings.findIndex(level);
  const ids = standings.filter(level).map(r => r.teamId);
  const spots = 2 - first;
  if (ids.length <= spots) return null;
  return { ids, spots, above: standings.slice(0, first).map(r => r.teamId), rec: cut.wins + '-' + cut.losses };
}
// Seed order of a bracket of P (a power of two): [1, 4, 2, 3] for 4.
function bracketOrder(P) {
  let order = [1];
  while (order.length < P) {
    const next = [], m = order.length * 2;
    for (const s of order) { next.push(s); next.push(m + 1 - s); }
    order = next;
  }
  return order;
}
// A knockout among `ids` (best first): its games { key, round, src } and where its winner comes
// from. A source is a team id, { w: key } or { l: key } (the winner / loser of that game). The best
// wait a round when the number is no power of two.
function knockout(ids, tag) {
  let P = 1;
  while (P < ids.length) P *= 2;
  let slots = bracketOrder(P).map(s => (s <= ids.length ? ids[s - 1] : null));
  const games = [];
  for (let r = 1; slots.length > 1; r++) {
    const next = [];
    for (let i = 0; i < slots.length; i += 2) {
      const a = slots[i], b = slots[i + 1];
      if (a == null || b == null) { next.push(a == null ? b : a); continue; }
      const key = tag + r + '.' + (i / 2);
      games.push({ key, round: r, src: [a, b] });
      next.push({ w: key });
    }
    slots = next;
  }
  return { games, winner: slots[0] };
}
// The deciders for a field in a given order: { games, out } - `out` the sources of the places in
// the final.
function deciderShape(ids, spots) {
  if (spots === 1) {
    const k = knockout(ids, 'k');
    return { games: k.games, out: [k.winner] };
  }
  if (ids.length === 3) {
    return { games: [{ key: 'a1', round: 1, src: [ids[0], ids[1]] }, { key: 'b2', round: 2, src: [{ l: 'a1' }, ids[2]] }], out: [{ w: 'a1' }, { w: 'b2' }] };
  }
  const A = [], B = [];
  ids.forEach((id, i) => ((i % 4 === 0 || i % 4 === 3) ? A : B).push(id));
  const ka = knockout(A, 'a'), kb = knockout(B, 'b');
  return { games: ka.games.concat(kb.games), out: [ka.winner, kb.winner] };
}
const ORDER_SEEN = new Map();
// The order the deciders are drawn in (decision 96, Nuggets: "the decider doesnt take into account
// what teams played in the swiss rounds"): the table's own order, unless a decider whose two teams
// are known from the start is then a rematch of the Swiss and another order of the same teams has
// fewer of those. Of the orders with the fewest, the first in table order: the better team keeps the
// better place (a round's wait, a second chance) wherever it can. Two teams level who already met
// still play their one decider: there is no other. Worked out once per field (the page asks for it
// at every view), by its places and the pairs of it who met.
function deciderOrder(field, played) {
  const ids = field.ids, n = ids.length;
  const metIn = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (played[ids[i] + '|' + ids[j]]) metIn.push(i + '-' + j);
  // nobody met (the table's order has no rematch) or everybody did (no order has fewer): the table's
  if (!metIn.length || metIn.length === n * (n - 1) / 2) return ids.slice();
  const sig = field.spots + '|' + ids.join(',') + '|' + metIn.join(',');
  if (ORDER_SEEN.has(sig)) return ORDER_SEEN.get(sig).slice();
  const shape = deciderShape(ids.map((x, i) => '#' + i), field.spots);
  const at = ids.map(() => []);   // at[p]: the earlier places that place p meets in a known decider
  for (const g of shape.games) {
    if (typeof g.src[0] !== 'string' || typeof g.src[1] !== 'string') continue;
    const p = +g.src[0].slice(1), q = +g.src[1].slice(1);
    at[Math.max(p, q)].push(Math.min(p, q));
  }
  const met = (x, y) => !!played[x + '|' + y];
  // places filled best first, the best team still free first: the first order found with fewer
  // rematches than any before it; stops at none, or after 50000 steps (a big field) with the best so far
  let best = null, bestN = Infinity, budget = 50000;
  const cur = [], used = ids.map(() => false);
  const walk = (p, k) => {
    if (k >= bestN || budget-- <= 0) return;
    if (p === n) { best = cur.slice(); bestN = k; return; }
    for (let i = 0; i < n && bestN > 0; i++) {
      if (used[i]) continue;
      let add = 0;
      for (const q of at[p]) if (met(ids[i], cur[q])) add++;
      used[i] = true; cur.push(ids[i]);
      walk(p + 1, k + add);
      cur.pop(); used[i] = false;
    }
  };
  walk(0, 0);
  const order = best || ids.slice();
  if (ORDER_SEEN.size >= 500) ORDER_SEEN.clear();
  ORDER_SEEN.set(sig, order.slice());
  return order;
}
// How deciders were drawn before decision 96: the table's order, four teams paired 1-4 and 2-3
// unless one of those was a rematch, then 1-3 and 2-4, then 1-2 and 3-4. Kept for deciders drawn
// that way and already under way when the site was updated.
function deciderOrderBefore96(field, played) {
  const ids = field.ids.slice();
  if (ids.length !== 4) return ids;
  const [a, b, c, d] = ids;
  const met = (x, y) => !!played[x + '|' + y];
  const options = [[a, b, c, d], [a, b, d, c], [a, c, d, b]];
  return options.find(o => !met(o[0], o[3]) && !met(o[1], o[2])) || options[0];
}
// Every decider started is the game of its key in this plan, between the same two teams.
function planFits(plan, ds) {
  const byKey = {};
  for (const m of ds) if (m.dkey) byKey[m.dkey] = m;
  const teamOf = s => {
    if (typeof s === 'string') return s;
    const m = s && byKey[s.w || s.l];
    if (!m || m.status !== 'done' || !m.winner) return null;
    return s.w ? m.winner : m.loser;
  };
  for (const m of ds) {
    if (!swissMatchStarted(m)) continue;
    const g = plan.games.find(x => x.key === m.dkey);
    const want = g ? g.src.map(teamOf) : [];
    if (!g || !want[0] || !want[1] || !sameTwo(m, want)) return false;
  }
  return true;
}
// The deciders for a field: { games, out, order }. Once one has started, the plan keeps the order it
// was drawn in: this rule's, or the one before it for deciders drawn before the update.
function deciderPlan(field, played, ds) {
  const list = ds || [];
  const started = list.some(swissMatchStarted);
  const orders = [deciderOrder(field, played)];
  if (started) orders.push(deciderOrderBefore96(field, played));
  for (const order of orders) {
    const plan = Object.assign(deciderShape(order, field.spots), { order });
    if (!started || planFits(plan, list)) return plan;
  }
  const order = deciderOrderBefore96(field, played);
  return Object.assign(deciderShape(order, field.spots), { order });
}
function swissPlayedPairs(t) {
  const played = {};
  for (const m of t.matches) {
    if (m.bracket === 'sw' && m.team1 && m.team2 && m.team1 !== 'BYE' && m.team2 !== 'BYE') {
      played[m.team1 + '|' + m.team2] = 1;
      played[m.team2 + '|' + m.team1] = 1;
    }
  }
  return played;
}
// The two finalists of a finished Swiss, best first, or null while deciders are still to be played.
// Draws every decider whose two teams are known and is not drawn yet; takes back one not started
// that no longer fits.
function swissFinalists(t) {
  const standings = inPlay(swissStandings(t));
  if (standings.length < 2) return null;
  const ds = t.matches.filter(m => m.bracket === 'dc');
  const field = deciderField(standings);
  if (!field) {
    takeBack(t, ds);
    return [standings[0].teamId, standings[1].teamId];
  }
  const plan = deciderPlan(field, swissPlayedPairs(t), ds);
  const pos = {}, perRound = {};
  for (const g of plan.games) { pos[g.key] = perRound[g.round] || 0; perRound[g.round] = pos[g.key] + 1; }
  const byKey = {}, keep = new Set();
  const teamOf = s => {
    if (typeof s === 'string') return s;
    const m = s && byKey[s.w || s.l];
    if (!m || m.status !== 'done' || !m.winner) return null;
    return s.w ? m.winner : m.loser;
  };
  // earlier rounds first: a game's teams come from games of earlier rounds
  for (const g of plan.games.slice().sort((x, y) => x.round - y.round || pos[x.key] - pos[y.key])) {
    const want = g.src.map(teamOf);
    const have = ds.find(m => m.dkey === g.key && !keep.has(m));
    if (have && (swissMatchStarted(have) || (want[0] && want[1] && sameTwo(have, want)))) { byKey[g.key] = have; keep.add(have); continue; }
    if (!want[0] || !want[1]) continue;
    const m = newMatch(t, 'dc', g.round, pos[g.key], t.cfg.bo);
    m.team1 = want[0]; m.team2 = want[1]; m.status = 'ready'; m.dkey = g.key;
    initMatchVetoes(t, m);
    byKey[g.key] = m; keep.add(m);
  }
  takeBack(t, ds.filter(m => !keep.has(m)));
  const won = plan.out.map(teamOf);
  if (won.some(x => !x)) return null;
  const at = {};
  standings.forEach((r, i) => { at[r.teamId] = i; });
  return field.above.concat(won).sort((a, b) => at[a] - at[b]);
}
// Who plays (or played) deciders for the final, division by division: [{ division, ids, spots,
// above, rec }], or null. For the page and the log.
function swissDeciderInfo(t) {
  if (!t || t.bracketType !== 'swiss' || !t.cfg || !t.cfg.final || stageTwoCfg(t)) return null;
  const n = swissDivisionCount(t);
  const out = [];
  for (let d = n ? 1 : 0; d <= n; d++) {
    const v = n ? divisionView(t, d) : t;
    if (!v.teams.length || !v.matches.some(m => m.bracket === 'sw') || !swissStageDone(v)) continue;
    // a final drawn before deciders existed was drawn from the top two, and stays so
    const gf = v.matches.find(m => m.bracket === 'gf');
    if (gf && !gf.fromTable) continue;
    const f = deciderField(inPlay(swissStandings(v)));
    // the order they are paired in (decision 96): the page's sentence says who plays whom
    if (f) out.push(Object.assign({ division: d }, f, { order: deciderPlan(f, swissPlayedPairs(v), v.matches.filter(m => m.bracket === 'dc')).order }));
  }
  return out.length ? out : null;
}

// ---------- a team withdrawn (decision 94) ----------
// With fast pairing a round can be under way when a team withdraws, its bye already given while that
// team still counted. If the team takes no part in that round, the round now has an even number of
// teams and needs no bye: the bye is taken back and its team is paired instead - unless it has begun
// a later round already, or taking it back would leave the rounds still to play no way round a
// rematch that keeping it avoids (then the round keeps it, and the team left without an opponent
// gets a bye too, the lowest without a free win). Round by round the team always has its place in
// the round under way (its match, which becomes a forfeit, or its bye), so nothing is taken back
// there. Returns the byes taken back.
function swissTakeBackByes(t) {
  const n = swissDivisionCount(t);
  if (n) {
    let out = [];
    for (let d = 1; d <= n; d++) out = out.concat(swissTakeBackByes(divisionView(t, d)));
    return out;
  }
  if (!t.cfg || !t.cfg.fast || swissCuts(t).on) return [];
  const R = parseInt(t.cfg.rounds, 10) || 0;
  const ids = t.teams.filter(x => !x.withdrawn).map(x => x.id);
  const gone = t.teams.filter(x => x.withdrawn).map(x => x.id);
  const back = [];
  for (let guard = 0; guard < 50; guard++) {
    const sw = t.matches.filter(m => m.bracket === 'sw');
    const inRound = (id, q) => sw.some(m => m.round === q && (m.team1 === id || m.team2 === id));
    let cand = null;
    for (const q of Array.from(new Set(sw.map(m => m.round))).sort((a, b) => a - b)) {
      if ((ids.length + gone.filter(id => inRound(id, q)).length) % 2 === 1) continue;
      cand = sw.find(m => m.round === q && m.status === 'bye' && back.indexOf(m) < 0 && gone.indexOf(m.team1) < 0
        && !sw.some(x => x.round > q && (x.team1 === m.team1 || x.team2 === m.team1)));
      if (cand) break;
    }
    if (!cand) break;
    // the rounds still to play, with the bye kept and without it: can they be finished without a rematch?
    const rec = swissRecord(t);
    const met = swissPlayedPairs(t);
    const state = (without) => {
      const count = {}, ok = {};
      for (const id of ids) {
        const off = without === id ? 1 : 0;
        count[id] = rec[id].played - off + (rec[id].pending ? 1 : 0);
        ok[id] = !(rec[id].free - off);
      }
      return { count, ok };
    };
    const fine = s0 => {
      const r = levelsStayFresh(ids, s0.count, met, s0.ok, R, { left: 200000 }, true);
      return r !== false;
    };
    const take = fine(state(cand.team1));
    if (!take && fine(state(null))) break;
    back.push(cand);
    takeBack(t, [cand]);
  }
  return back;
}

// ---------- completion ----------

function swissStageDone(t) {
  const cuts = swissCuts(t);
  const rec = swissRecord(t);
  if (cuts.on) {
    // decided when nobody is still active and nothing is outstanding
    for (const team of t.teams) {
      const r = rec[team.id];
      if (r.state === 'active') return false;
      if (r.pending) return false;
    }
    return true;
  }
  // a team withdrawn (decision 94) plays no more rounds: done once it has no match left
  return !t.teams.some(x => (x.withdrawn ? rec[x.id].pending : rec[x.id].played < t.cfg.rounds));
}

// With divisions every division finishes on its own; true when all of them are done.
function swissFinishIfDone(t) {
  const n = swissDivisionCount(t);
  if (!n) return finishOne(t);
  let all = true;
  for (let d = 1; d <= n; d++) if (!finishOne(divisionView(t, d))) all = false;
  return all;
}
function finishOne(t) {
  if (!swissStageDone(t)) {
    // A corrected result reopened the stage: deciders and a final drawn from the old table go
    // (not one that has started: the host refuses such a correction).
    if (t.cfg && t.cfg.final) takeBack(t, t.matches.filter(m => m.bracket === 'dc' || (m.bracket === 'gf' && m.fromTable)));
    return false;
  }
  const s2 = stageTwoCfg(t);
  if (s2) {
    // When the playoff field picks its own matchups, the host opens that phase first and calls
    // stageTwoBuild itself once every pick is in. hooks.openStagePicks returns true if it took
    // over; nothing here knows how the pick phase works, only that it may exist.
    if (s2.pickPhase && !s2.split && !s2.built && hooks.openStagePicks && hooks.openStagePicks(t, stageTwoField(t))) return true;
    stageTwoBuild(t);        // no-op once built; the bracket crowns the champion from here
    return true;
  }
  if (t.cfg.final) {
    // The top two play the final; when the second place is shared, after the deciders. A final
    // drawn before deciders existed (no fromTable) stays exactly as it was drawn.
    let gf = t.matches.find(m => m.bracket === 'gf');
    if (gf && !gf.fromTable) return true;
    const fin = swissFinalists(t);
    if (gf && !swissMatchStarted(gf) && !sameTwo(gf, fin)) { takeBack(t, [gf]); gf = null; }
    if (!gf && fin) {
      gf = newMatch(t, 'gf', 1, 0, t.cfg.finalBo);
      gf.team1 = fin[0]; gf.team2 = fin[1]; gf.status = 'ready'; gf.fromTable = 1;
      // its map and faction vetoes, as every other match gets them once its two teams are known: the
      // final never did (decision 98, Nuggets: "after the deciders the veto for the final was broken.
      // Noone could veto as no veto was shown")
      initMatchVetoes(t, gf);
    }
  } else if (t.swissDivision) {
    // a division without a final: the top of its table is its champion (swissDivisionChampion).
    // The tournament is over once every division is, and its champion is the top division's.
    const all = wholeOf(t);
    const n = parseInt(all.divisions, 10) || 0;
    let done = n > 0;
    for (let d = 1; d <= n; d++) if (!divisionChampion(all, d)) done = false;
    if (done) {
      all.championTeamId = divisionChampion(all, 1);
      all.status = 'finished';
    }
  } else {
    // the top of the table wins, worked out again after a corrected result (decision 95: one can
    // now change any round, so it can change who is top)
    const top = inPlay(swissStandings(t));
    t.championTeamId = top.length ? top[0].teamId : null;
    t.status = 'finished';
  }
  return true;
}

function swissAfterReport(t) {
  const n = swissDivisionCount(t);
  if (n) {
    // every division moves on by itself: a round, a pairing or a final where it is due
    for (let d = 1; d <= n; d++) swissAfterReport(divisionView(t, d));
    return;
  }
  if (swissFinishIfDone(t)) return;
  const cuts = swissCuts(t);

  if (cuts.on) {
    // Record cuts pair a whole round at a time. Everyone still active plays in every round,
    // so the score groups stay aligned and the draw can always stay inside a group. Eager
    // pairing cannot do that: it would pair whichever two players happened to finish first,
    // which in practice means re-pairing the two who just played each other.
    const maxR = swissMaxRound(t);
    const open = t.matches.some(m => m.bracket === 'sw' && m.round === maxR &&
      (m.status === 'ready' || m.status === 'live' || m.status === 'waiting'));
    if (open) return;
    const rec = swissRecord(t);
    const active = t.teams.filter(x => rec[x.id].state === 'active');
    if (active.length && maxR < t.cfg.rounds) swissPairRound(t, maxR + 1);
    swissFinishIfDone(t);
    return;
  }

  if (t.cfg.fast) {
    // Fast pairing keeps to the rounds (decision 89): a team plays its next round as soon as another
    // team that has finished the same round is free for it (one it has not met), without waiting for
    // the rest of the round; in an odd field every round has a bye, to the lowest score. Never two
    // teams who have already played each other while another team of that round is still to come
    // (decision 62), and never a match that leaves the rounds after it no way round a rematch
    // (decision 88).
    for (let guard = 0; guard < 400; guard++) {
      if (!fastPairStep(t)) break;
    }
    swissFinishIfDone(t);
    return;
  }

  // classic: next round only when the current one is fully done
  const maxR = swissMaxRound(t);
  const open = t.matches.some(m => m.bracket === 'sw' && m.round === maxR &&
    (m.status === 'ready' || m.status === 'live' || m.status === 'waiting'));
  if (open) return;
  if (maxR < t.cfg.rounds) { swissPairRound(t, maxR + 1); return; }
  swissFinishIfDone(t);
}

module.exports = {
  swissStandings, swissPairRound, swissMaxRound, swissProgress, swissGiveBye,
  swissFinishIfDone, swissAfterReport,
  swissCuts, swissCutRounds, swissRecord, swissActive, swissAdvanced, swissBoFor,
  swissPlanRound1, swissShufflePlan, r1Check, swissTiebreakMode, swissTiebreakValues,
  swissStageDone, stageTwoCfg, stageTwoField, stageTwoBuild, setSwissHooks,
  swissRound1Open, swissSetRound1, swissShuffleRound1, recordsBefore,
  swissDivisionCount, swissDivisionView: divisionView, swissDivisionChampion,
  swissDeciderInfo, swissMatchStarted,
  swissRoundSetup, swissCheckRound, swissSetRound, swissSuggestRound, swissMatchUntouched,
  roundsStayFresh, levelsStayFresh, swissTakeBackByes,
};
