// NOTE: not yet `// @ts-check` (untyped dynamic tournament objects, like lib/teams.js).
// The bounty auction (decision 103): a captains draft in which the captains buy their players with
// play money instead of picking them in turn. Nuggets: "the organizer can set a moneypool in $ (not
// real money btw) for each captain. And then there is an auction as a player draft where each
// captain can bid for players ... there needs to be a clear time and end to the draft".
//
// Every captain gets the same money; the organizer can change single captains' before the start.
// The captains take turns putting a player up (in the draft's pick order: bottom to top, snake
// first or snake last), which is an opening bid of at least $1, so every player put up is sold.
// Then any captain can raise by at least the minimum raise; every bid restarts the bidding clock,
// and when it runs out the player goes to the highest bidder. A captain always keeps $1 for each
// other empty place on the team, so no team can spend itself into a team it cannot fill. Full teams
// stop bidding and putting players up. There are exactly as many sales as empty places (or players,
// if fewer), and then it is over.
//
// Everything runs on the server's clock, like the captain vote (lib/capvote.js): sweep() applies
// whatever has run out whenever the tournament is next read or written. A captain who does not put
// anyone up in time gets the highest rated player left put up for them at $1; a lot nobody raises is
// sold at its opening bid. So the auction always ends, whoever is watching.
'use strict';

const { playerById, teamById } = require('./util');

const MIN_BID = 1;
// One second of auction time. Tests shorten it (AUCTION_SECOND_MS); nothing else should.
function secondMs() { const v = parseInt(process.env.AUCTION_SECOND_MS, 10); return v > 0 ? v : 1000; }
function numIn(v, lo, hi, dflt) { const n = parseInt(v, 10); return isFinite(n) && n >= lo && n <= hi ? n : dflt; }

// The settings, t.auction: {on, budget, minRaise, nominateSecs, bidSecs}, with their defaults.
const DEFAULTS = { budget: 1000, minRaise: 10, nominateSecs: 30, bidSecs: 15 };
function auctionCfgOf(t) {
  const a = (t && t.auction) || {};
  return {
    on: a.on ? 1 : 0,
    budget: numIn(a.budget, 10, 1000000, DEFAULTS.budget),
    minRaise: numIn(a.minRaise, 1, 1000000, DEFAULTS.minRaise),
    nominateSecs: numIn(a.nominateSecs, 10, 300, DEFAULTS.nominateSecs),
    bidSecs: numIn(a.bidSecs, 5, 120, DEFAULTS.bidSecs)
  };
}
// The settings as stored, cleaned (what set_auction keeps), or an error and nothing stored.
function cleanAuctionCfg(b, prev) {
  const out = Object.assign({}, prev || {});
  if (b.on !== undefined) out.on = b.on ? 1 : 0;
  const take = (k, lo, hi, msg) => {
    if (b[k] === undefined) return null;
    const n = numIn(b[k], lo, hi, null);
    if (n == null) return msg;
    out[k] = n;
    return null;
  };
  const err = take('budget', 10, 1000000, 'The money per captain must be $10 to $1,000,000')
    || take('minRaise', 1, 1000000, 'The minimum raise must be at least $1')
    || take('nominateSecs', 10, 300, 'The time to put a player up must be 10 to 300 seconds')
    || take('bidSecs', 5, 120, 'The bidding time must be 5 to 120 seconds');
  if (err) return { error: err };
  const c = auctionCfgOf({ auction: out });
  if (c.minRaise > c.budget) return { error: 'The minimum raise cannot be more than the money per captain' };
  return { cfg: out };
}
function auctionOn(t) { return !!(t && t.auction && t.auction.on); }

// A new auction for the teams just made (lib/teams.js buildDraft), in seed order. It waits for the
// organizer to start it, which is when single captains' money can still be changed.
function fresh(t, teamIds) {
  const c = auctionCfgOf(t);
  const money = {}, start = {};
  teamIds.forEach(id => { money[id] = c.budget; start[id] = c.budget; });
  const order = t.draftOrder === 'snake' || t.draftOrder === 'snakelast' ? t.draftOrder : 'linear';
  return {
    cfg: { budget: c.budget, minRaise: c.minRaise, nominateSecs: c.nominateSecs, bidSecs: c.bidSecs },
    order, base: teamIds.slice(), money, start,
    state: 'ready', turn: null, rot: 0, endsAt: null, lot: null, lots: 0, sales: []
  };
}

// The auction of the draft running now, or null (none, or its division is not drafting yet).
function auctionOf(t) {
  return (t && t.status === 'draft' && t.draft && t.draft.auction && !t.draft.waiting && !t.draft.voting) ? t.draft.auction : null;
}
function openOf(t, teamId) {
  const tm = teamById(t, teamId);
  return tm ? Math.max(0, (parseInt(t.teamSize, 10) || 0) - tm.playerIds.length) : 0;
}
// The most a team can bid: its money, less $1 for each other empty place.
function maxBidOf(t, A, teamId) {
  const open = openOf(t, teamId);
  return open > 0 ? Math.max(0, (A.money[teamId] || 0) - MIN_BID * (open - 1)) : 0;
}
function poolOf(t) { return (t.players || []).filter(p => !p.teamId && !p.pending && !p.noShow); }
// highest rated first, equal ratings by signup
function bestOf(t, list) {
  const at = {};
  (t.players || []).forEach((p, i) => { at[p.id] = i; });
  return list.slice().sort((a, b) => (b.rating || 0) - (a.rating || 0) || at[a.id] - at[b.id])[0] || null;
}
// The team on slot i of the rotation: the draft's pick order, round after round.
function slotAt(A, i) {
  const n = A.base.length;
  const round = Math.floor(i / n), pos = i - round * n;
  if (A.order === 'snake') return round % 2 === 0 ? pos : n - 1 - pos;
  if (A.order === 'snakelast') return round % 2 === 0 ? n - 1 - pos : pos;
  return n - 1 - pos;
}
// The next team that still has an empty place, from slot `from` on.
function nextTurn(t, A, from) {
  const n = A.base.length;
  for (let i = from; i < from + 2 * n; i++) {
    const id = A.base[slotAt(A, i)];
    if (openOf(t, id) > 0) return { id, rot: i };
  }
  return null;
}
function over(t, A) { return !poolOf(t).length || !A.base.some(id => openOf(t, id) > 0); }
function teamName(t, id) { const tm = teamById(t, id); return tm ? tm.name : '?'; }

function finish(t, A, at, events) {
  A.state = 'done';
  A.turn = null; A.lot = null; A.endsAt = null; A.endedAt = at;
  delete A.left; delete A.was; delete A.total;
  events.push({ kind: 'done' });
}
// The next captain's turn to put a player up, from slot `from` of the rotation; or the end.
function openTurn(t, A, from, at, events) {
  const nt = over(t, A) ? null : nextTurn(t, A, from);
  if (!nt) return finish(t, A, at, events);
  A.state = 'nominate';
  A.turn = nt.id; A.rot = nt.rot; A.lot = null;
  clockTo(A, at, A.cfg.nominateSecs);
}
// A clock of `secs` from `at`. `total` lets the page draw how much of it is left.
function clockTo(A, at, secs) { A.total = secs * secondMs(); A.endsAt = at + A.total; }

function start(t, A, now, events) {
  if (A.state !== 'ready') return 'The auction has already started';
  A.startedAt = now;
  events.push({ kind: 'started' });
  openTurn(t, A, 0, now, events);
  return null;
}

// The captain on turn puts a player up, opening at `amount`.
function nominate(t, A, teamId, playerId, amount, at, events, auto) {
  if (A.state === 'paused') return 'The auction is paused';
  if (A.state !== 'nominate') {
    return A.state === 'ready' ? 'The auction has not started yet' : A.state === 'done' ? 'The auction is over' : 'A player is up for bidding already';
  }
  if (teamId !== A.turn) return 'It is not your turn to put a player up';
  const p = playerById(t, playerId);
  if (!p || p.teamId || p.pending || p.noShow) return 'That player is not in the pool';
  const amt = amount == null || amount === '' ? MIN_BID : parseInt(amount, 10);
  if (!(amt >= MIN_BID)) return 'The opening bid must be at least $' + MIN_BID;
  const max = maxBidOf(t, A, teamId);
  if (amt > max) return 'The most ' + teamName(t, teamId) + ' can bid is $' + max + ' ($' + MIN_BID + ' stays for each other empty place)';
  A.lots = (A.lots || 0) + 1;
  A.lot = { n: A.lots, playerId: p.id, by: teamId, bid: amt, bidder: teamId, bids: [{ teamId, amount: amt, at }], startedAt: at };
  if (auto) A.lot.auto = 1;
  A.state = 'bidding';
  clockTo(A, at, A.cfg.bidSecs);
  events.push({ kind: 'nominated', lot: A.lot, auto: !!auto });
  settleIfAlone(t, A, at, events);
  return null;
}
function canOutbid(t, A, teamId) {
  const L = A.lot;
  return !!L && teamId !== L.bidder && openOf(t, teamId) > 0 && maxBidOf(t, A, teamId) >= L.bid + A.cfg.minRaise;
}
// Nobody else can bid any more (full, or not the money for the minimum raise): sold right away.
function settleIfAlone(t, A, at, events) {
  if (A.state === 'bidding' && A.lot && !A.base.some(id => canOutbid(t, A, id))) sell(t, A, at, events, 'alone');
}

// A bid of `amount` by a team for lot `lotN` (the lot it saw: a bid for a player sold meanwhile is
// refused, never moved to the next one).
function bid(t, A, teamId, lotN, amount, at, events) {
  if (A.state === 'paused') return 'The auction is paused';
  if (A.state !== 'bidding' || !A.lot) return 'Nobody is up for bidding';
  if (lotN != null && lotN !== '' && parseInt(lotN, 10) !== A.lot.n) return 'That player has been sold already';
  if (at >= A.endsAt) return 'Bidding on that player has closed';
  if (A.base.indexOf(teamId) < 0) return 'Only the captains of this draft can bid';
  if (teamId === A.lot.bidder) return 'You have the high bid already';
  if (openOf(t, teamId) <= 0) return 'Your team is full';
  const amt = parseInt(amount, 10);
  const min = A.lot.bid + A.cfg.minRaise;
  if (!(amt >= min)) return 'Bid at least $' + min;
  const max = maxBidOf(t, A, teamId);
  if (amt > max) return 'The most ' + teamName(t, teamId) + ' can bid is $' + max + ' ($' + MIN_BID + ' stays for each other empty place)';
  A.lot.bid = amt; A.lot.bidder = teamId;
  A.lot.bids.push({ teamId, amount: amt, at });
  clockTo(A, at, A.cfg.bidSecs);
  events.push({ kind: 'bid', lot: A.lot });
  settleIfAlone(t, A, at, events);
  return null;
}

function sell(t, A, at, events, why) {
  const L = A.lot;
  const p = playerById(t, L.playerId), team = teamById(t, L.bidder);
  A.lot = null;
  if (p && team && !p.teamId) {
    p.teamId = team.id;
    team.playerIds.push(p.id);
    A.money[team.id] = (A.money[team.id] || 0) - L.bid;
    const sale = { n: L.n, playerId: p.id, teamId: team.id, price: L.bid, by: L.by, rot: A.rot, at, bids: L.bids.length };
    if (L.auto) sale.auto = 1;
    A.sales.push(sale);
    t.draft.current = A.sales.length;
    events.push({ kind: 'sold', sale, why });
  }
  openTurn(t, A, A.rot + 1, at, events);
}

// The captain on turn let the clock run out: the highest rated player left is put up for them at $1.
function autoNominate(t, A, at, events) {
  const best = bestOf(t, poolOf(t));
  if (!best) return finish(t, A, at, events);
  const err = nominate(t, A, A.turn, best.id, MIN_BID, at, events, true);
  if (err) finish(t, A, at, events);   // cannot happen (the $1 per place is always kept); never hang
}

// Apply the clock to tournament t: whatever has run out, in order, each at its own end time.
function sweep(t, now) {
  const events = [];
  const A = auctionOf(t);
  if (!A) return events;
  for (let guard = 0; guard < 10000; guard++) {
    if (A.state === 'nominate' && A.endsAt <= now) { autoNominate(t, A, A.endsAt, events); continue; }
    if (A.state === 'bidding' && A.endsAt <= now) { sell(t, A, A.endsAt, events, 'time'); continue; }
    break;
  }
  return events;
}

// The player up for bidding goes back to the pool; the same captain puts someone up again.
function takeBack(t, A, now, events, why) {
  const st = A.state === 'paused' ? A.was : A.state;
  if (st !== 'bidding' || !A.lot) return 'Nobody is up for bidding';
  const L = A.lot;
  A.lot = null;
  if (A.state === 'paused') { A.was = 'nominate'; A.left = A.total = A.cfg.nominateSecs * secondMs(); }
  else { A.state = 'nominate'; clockTo(A, now, A.cfg.nominateSecs); }
  events.push({ kind: 'takenBack', lot: L, why });
  return null;
}
// The last sale undone: the player back in the pool, the money back, the turn back to whoever put
// that player up. Not while a player is up (take that lot back first). A finished draft reopens.
function undoSale(t, A, now, events) {
  if (A.lot) return 'Take back the player up for bidding first';
  const s = A.sales[A.sales.length - 1];
  if (!s) return 'Nothing to undo yet';
  A.sales.pop();
  const p = playerById(t, s.playerId), team = teamById(t, s.teamId);
  if (p && p.teamId === s.teamId) p.teamId = null;
  if (team) team.playerIds = team.playerIds.filter(id => id !== s.playerId);
  A.money[s.teamId] = (A.money[s.teamId] || 0) + s.price;
  t.draft.current = A.sales.length;
  if (t.status === 'drafted') { t.status = 'draft'; delete t.draft.done; t.subs = []; }
  A.turn = s.by; A.rot = s.rot; delete A.endedAt;
  if (A.state === 'paused') { A.was = 'nominate'; A.left = A.total = A.cfg.nominateSecs * secondMs(); }
  else { A.state = 'nominate'; clockTo(A, now, A.cfg.nominateSecs); }
  events.push({ kind: 'undone', sale: s });
  return null;
}

// The organizer's controls: start, pause, resume, sell now, take back the lot, undo the last sale.
function control(t, A, op, now, events) {
  if (op === 'start') return start(t, A, now, events);
  if (op === 'pause') {
    if (A.state !== 'nominate' && A.state !== 'bidding') return 'The auction is not running';
    A.left = Math.max(0, A.endsAt - now);
    A.was = A.state;
    A.state = 'paused';
    A.endsAt = null;
    events.push({ kind: 'paused' });
    return null;
  }
  if (op === 'resume') {
    if (A.state !== 'paused') return 'The auction is not paused';
    // never less than 5 seconds after a pause, so everyone can see where it stands again
    A.endsAt = now + Math.max(A.left || 0, Math.min(5, A.was === 'bidding' ? A.cfg.bidSecs : A.cfg.nominateSecs) * secondMs());
    A.state = A.was;
    delete A.left; delete A.was;
    events.push({ kind: 'resumed' });
    return null;
  }
  if (op === 'sell') {
    const st = A.state === 'paused' ? A.was : A.state;
    if (st !== 'bidding' || !A.lot) return 'Nobody is up for bidding';
    if (A.state === 'paused') { A.state = 'bidding'; delete A.left; delete A.was; }
    sell(t, A, now, events, 'organizer');
    return null;
  }
  if (op === 'takeback') return takeBack(t, A, now, events);
  if (op === 'undo') return undoSale(t, A, now, events);
  return 'Unknown control';
}

// A captain's money, set by the organizer before the start (their money for the whole auction) or
// while it is paused between players (what they have left). Never below $1 per empty place.
function setMoney(t, A, teamId, amount) {
  if (A.base.indexOf(teamId) < 0) return 'That team is not in this auction';
  if (!(A.state === 'ready' || (A.state === 'paused' && !A.lot))) return 'Pause the auction between players to change the money';
  const amt = parseInt(amount, 10);
  const need = MIN_BID * openOf(t, teamId);
  if (!(amt >= need && amt <= 10000000)) return 'The money must be $' + need + ' to $10,000,000 ($' + MIN_BID + ' for each empty place at least)';
  A.money[teamId] = amt;
  if (A.state === 'ready') A.start[teamId] = amt;
  return null;
}

// A player left the tournament during the auction: if they were up for bidding, that lot is taken
// back; if the pool is empty now, the auction is over.
function playerRemoved(t, pid, now) {
  const events = [];
  const A = t.draft && t.draft.auction;
  if (!A || A.state === 'ready' || A.state === 'done') return events;
  if (A.lot && A.lot.playerId === pid) takeBack(t, A, now, events, 'removed');
  if (over(t, A)) finish(t, A, now, events);
  return events;
}

module.exports = {
  MIN_BID, DEFAULTS, secondMs, auctionCfgOf, cleanAuctionCfg, auctionOn, fresh, auctionOf, openOf, maxBidOf,
  start, nominate, bid, sweep, control, setMoney, playerRemoved
};
