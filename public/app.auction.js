// The Auction tab: the bounty auction of a captains draft (decision 103, lib/auction.js). Nuggets: "i
// want a bounty system as a draft system ... the organizer can set a moneypool in $ (not real money
// btw) for each captain. And then there is an auction as a player draft where each captain can bid
// for players", and: "The auction prob needs it own tab with a good lucking and thought out ui".
//
// The tab has the auction's head (its rules, how far it is, the organizer's controls), the stage
// (whose turn it is to put a player up, or the player up for bidding with the high bid, the clock and
// the bid buttons), the teams (money left, roster with prices, who is on turn, who holds the high
// bid), the player pool (where the captain on turn puts a player up) and the sales. While it runs
// the tab looks at the auction once a second (GET /api/t/<id>/auction), not only at the 4 s refresh,
// and the clock counts down on the server's time.

let _auc = { loop: null, clock: null, busy: false, refreshing: false, ui: {}, lotSeen: null, lastBid: null };

function aucMoney(n) { return '$' + String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
// the auction of the division drafting now (not while its captains are still being chosen)
function aucLive() { return (T && T.draft && T.draft.auction && !T.draft.waiting && !T.draft.voting) ? T.draft.auction : null; }
function aucRunning(A) { return !!A && (A.state === 'nominate' || A.state === 'bidding' || A.state === 'paused'); }
function aucTeam(id) { return (T.teams || []).find(x => x.id === id) || null; }
function aucTeamName(id) { const tm = aucTeam(id); return tm ? tm.name : '?'; }
function aucPlayer(id) { return (T.players || []).find(p => p.id === id) || null; }
function aucMine(A) { const id = T.viewer && T.viewer.teamId; return id && A && A.base.indexOf(id) >= 0 ? id : null; }
// the earlier divisions' auctions, over (King before Prince)
function aucDone() { return (T.draftDone || []).filter(d => d.auction).map(d => Object.assign({ division: d.division || 0 }, d.auction)); }

// The tab is there for a captains draft that is, or was, a bounty auction.
function auctionTabOn() {
  if (!T || T.formation !== 'draft' || (T.teamSize || 0) < 2) return false;
  return !!((T.draft && T.draft.auction) || aucDone().length || (T.auction && T.auction.on));
}
function aucLabel(A) {
  const d = A && A.division;
  return (d && divisionsOnT() ? divisionNameOf(d) + ' auction' : 'Bounty auction');
}
function aucOrderText(o) {
  return o === 'snake' ? 'snake first, captain 1 starts' : o === 'snakelast' ? 'snake last, the last captain starts' : 'bottom seed to top, every round';
}
// How many of the places there are to fill are filled: this auction's sales of all it will have.
function aucProgress(A) {
  const open = A.base.reduce((n, id) => n + ((A.teams && A.teams[id]) ? A.teams[id].open : 0), 0);
  const pool = (T.players || []).filter(p => !p.teamId && !p.pending && !p.noShow).length;
  const total = A.sales.length + (A.state === 'done' ? 0 : Math.min(open, pool));
  return { done: A.sales.length, total };
}
function aucLeft(A) {
  if (!A) return 0;
  if (A.state === 'paused') return Math.max(0, A.left || 0);
  if (A.state !== 'nominate' && A.state !== 'bidding') return 0;
  return Math.max(0, (A.endsAt || 0) - srvNow());
}
function aucClockText(ms) { const s = Math.ceil(ms / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
const AUC_RING = 2 * Math.PI * 19;
function aucClockHTML(A) {
  const left = aucLeft(A), total = Math.max(1, A.total || 1);
  const off = AUC_RING * (1 - Math.min(1, left / total));
  return '<div class="auc-clock' + (A.state === 'paused' ? ' paused' : '') + '" data-auc-clock><svg viewBox="0 0 44 44" aria-hidden="true">'
    + '<circle class="auc-ring-bg" cx="22" cy="22" r="19"/><circle class="auc-ring" cx="22" cy="22" r="19" style="stroke-dasharray:' + AUC_RING.toFixed(1) + ';stroke-dashoffset:' + off.toFixed(1) + '"/></svg>'
    + '<span class="auc-clock-t">' + aucClockText(left) + '</span></div>';
}
// The countdown, between the updates: text, ring, and red for the last 5 seconds.
function aucPaintClocks() {
  const A = aucLive();
  document.querySelectorAll('[data-auc-clock]').forEach(el => {
    if (!A) return;
    const left = aucLeft(A), total = Math.max(1, A.total || 1);
    const t = el.querySelector('.auc-clock-t');
    if (t) t.textContent = aucClockText(left);
    const ring = el.querySelector('.auc-ring');
    if (ring) ring.style.strokeDashoffset = (AUC_RING * (1 - Math.min(1, left / total))).toFixed(1);
    el.classList.toggle('late', A.state !== 'paused' && left <= 5000);
  });
}

// ---- the tab ----
function drawAuction(el) {
  const admin = viewerIsOrganizer();
  const A = (T.draft && T.draft.auction) ? T.draft.auction : null;
  const done = aucDone().slice().reverse();
  let html = '';
  if (A && !T.draft.waiting && !T.draft.voting) html += aucLiveHTML(A, admin);
  else html += aucBeforeHTML();
  for (const D of done) html += aucResultsHTML(D);
  // remember what was typed and where the keyboard was: the tab is drawn again on every update
  const a = document.activeElement;
  const keep = a && el.contains(a) && a.id ? '#' + a.id : (a && a.dataset && a.dataset.aucmoney ? '[data-aucmoney="' + a.dataset.aucmoney + '"]' : null);
  el.innerHTML = '<div class="auc">' + html + '</div>';
  wireAuction(el);
  if (keep) { const back = el.querySelector(keep); if (back) { try { back.focus({ preventScroll: true }); } catch (e) {} } }
  aucStart();
}

// Before the auction: its rules, while signups run or the captains are still being chosen.
function aucBeforeHTML() {
  const c = T.auction || {};
  const later = T.draft && (T.draft.waiting || T.draft.voting);
  return `<div class="panel section auc-head"><div class="auc-headrow"><h2>Bounty <span class="h2-strong">auction</span></h2><span class="auc-pill ready">${later ? 'Next' : 'Soon'}</span></div>
    <p class="auc-lead">The captains do not pick their players in turn: they buy them. Every captain gets <strong>${esc(aucMoney(c.budget || 1000))}</strong> of play money.</p>
    <ol class="auc-how">
      <li>The captains take turns putting a player up for bidding (${esc(aucOrderText(T.draftOrder))}), with an opening bid of at least $1. They have ${c.nominateSecs || 30} seconds to choose; otherwise the highest rated player left is put up for them.</li>
      <li>Any captain can bid more, at least ${esc(aucMoney(c.minRaise || 10))} more each time. Every bid gives the others ${c.bidSecs || 15} seconds to answer.</li>
      <li>When the clock runs out, the player joins the team with the highest bid, which pays it. Whoever is put up is sold.</li>
      <li>A captain always keeps $1 for each empty place, so every team can be filled. Full teams stop bidding.</li>
      <li>It is over when every team is full: about as many players as there are empty places.</li>
    </ol>
    <p class="muted small">${later ? 'It starts once the captains are chosen, when the organizer starts it.' : 'It starts after signups close and the captains are chosen, when the organizer starts it.'}</p></div>`;
}

function aucLiveHTML(A, admin) {
  const me = aucMine(A);
  const pr = aucProgress(A);
  const pill = A.state === 'ready' ? ['ready', 'Ready'] : A.state === 'paused' ? ['paused', 'Paused'] : A.state === 'done' ? ['done', 'Over'] : ['live', 'Live'];
  const pct = pr.total ? Math.round(100 * pr.done / pr.total) : 0;
  const rules = [aucMoney(A.cfg.budget) + ' each', 'raises of ' + aucMoney(A.cfg.minRaise) + ' or more', A.cfg.nominateSecs + ' s to put a player up', A.cfg.bidSecs + ' s of bidding after each bid', 'turns: ' + aucOrderText(A.order)];
  let html = `<div class="panel section auc-head"><div class="auc-headrow"><h2>${esc(aucLabel(A).replace(/ auction$/, ''))} <span class="h2-strong">auction</span></h2><span class="auc-pill ${pill[0]}">${pill[1]}</span></div>
    <div class="auc-rules">${rules.map(r => '<span>' + esc(r) + '</span>').join('')}</div>
    <div class="auc-progress"><div class="auc-bar"><span style="width:${pct}%"></span></div><span class="mono small">${pr.done} of ${pr.total} sold</span></div>
    ${admin ? aucControlsHTML(A) : ''}</div>`;
  html += `<div class="auc-main"><div class="auc-col">${aucStageHTML(A, admin, me)}</div><div class="auc-teams">${A.base.map(id => aucTeamHTML(A, id, admin, me)).join('')}</div></div>`;
  html += `<div class="auc-lower">${A.state === 'done' ? '' : aucPoolHTML(A, admin, me)}${aucSalesHTML(A)}</div>`;
  return html;
}

// The organizer's controls, for the state the auction is in.
function aucControlsHTML(A) {
  const lot = A.lot, last = A.sales.length ? A.sales[A.sales.length - 1] : null;
  const pn = id => { const p = aucPlayer(id); return p ? p.name : '?'; };
  const b = [];
  if (A.state === 'nominate' || A.state === 'bidding') b.push('<button class="btn ghost" data-aucctl="pause">Pause</button>');
  if (A.state === 'paused') b.push('<button class="btn amber" data-aucctl="resume">Resume</button>');
  if (lot) {
    b.push('<button class="btn" data-aucctl="sell" data-auccf="' + esc('Sell ' + pn(lot.playerId) + ' to ' + aucTeamName(lot.bidder) + ' for ' + aucMoney(lot.bid) + ' now?') + '">Sell now (' + esc(aucMoney(lot.bid)) + ')</button>');
    b.push('<button class="btn ghost" data-aucctl="takeback" data-auccf="' + esc('Take ' + pn(lot.playerId) + ' back unsold? ' + aucTeamName(lot.by) + ' puts a player up again.') + '">Take ' + esc(pn(lot.playerId)) + ' back</button>');
  } else if (last && A.state !== 'ready') {
    b.push('<button class="btn ghost" data-aucctl="undo" data-auccf="' + esc('Undo the sale of ' + pn(last.playerId) + ' to ' + aucTeamName(last.teamId) + ' (' + aucMoney(last.price) + ')? The money goes back and ' + aucTeamName(last.by) + ' puts a player up again.') + '">\u21b6 Undo the last sale (' + esc(pn(last.playerId)) + ')</button>');
  }
  if (!b.length) return '';
  return '<div class="auc-ctl"><span class="muted small">Organizer:</span>' + b.join('') + '</div>';
}

function aucStageHTML(A, admin, me) {
  const ui = _auc.ui;
  if (A.state === 'ready') {
    const odd = A.base.some(id => A.start[id] !== A.cfg.budget);
    return `<div class="panel auc-stage auc-ready"><div class="auc-kicker">Ready</div>
      <div class="auc-big">The auction starts when the organizer starts it.</div>
      <p class="muted">Every captain starts with <strong>${esc(aucMoney(A.cfg.budget))}</strong>${odd ? ' (some with more or less: see their cards)' : ''}. First to put a player up: <strong>${esc(aucTeamName(A.base[A.order === 'snake' ? 0 : A.base.length - 1]))}</strong>.</p>
      ${admin ? '<button class="btn amber auc-go" data-aucctl="start">Start the auction</button><p class="muted small">You can change single captains\u2019 money on their cards first.</p>' : ''}</div>`;
  }
  if (A.state === 'done') {
    const spent = A.sales.reduce((n, s) => n + s.price, 0);
    const top = A.sales.slice().sort((a, b) => b.price - a.price)[0];
    return `<div class="panel auc-stage auc-over"><div class="auc-kicker">Over</div>
      <div class="auc-big">The auction is over.</div>
      <div class="auc-facts"><div><span class="auc-fact">${esc(aucMoney(spent))}</span><span class="muted small">spent in ${A.sales.length} sale${A.sales.length === 1 ? '' : 's'}</span></div>
      ${top ? '<div><span class="auc-fact">' + esc(aucMoney(top.price)) + '</span><span class="muted small">the record: ' + esc((aucPlayer(top.playerId) || {}).name || '?') + ' to ' + esc(aucTeamName(top.teamId)) + '</span></div>' : ''}</div></div>`;
  }
  const st = A.state === 'paused' ? A.was : A.state;
  const paused = A.state === 'paused' ? '<div class="auc-paused">Paused by the organizer</div>' : '';
  if (st === 'nominate') {
    const mine = me && me === A.turn;
    const max = A.teams && A.teams[A.turn] ? A.teams[A.turn].max : 0;
    const openVal = ui.open && parseInt(ui.open, 10) >= 1 ? ui.open : '1';
    const openRow = `<div class="auc-open-row"><label for="aucOpen">Opening bid</label><div class="auc-amt"><span>$</span><input type="number" id="aucOpen" min="1" max="${max}" step="1" value="${esc(openVal)}"></div><span class="muted small">up to ${esc(aucMoney(max))}</span></div>`;
    return `<div class="panel auc-stage auc-nom${mine ? ' auc-myturn' : ''}">${paused}<div class="auc-stage-top"><div class="auc-kicker">Up next</div>${aucClockHTML(A)}</div>
      <div class="auc-big">${mine ? 'Your turn: put a player up' : '<strong>' + esc(aucTeamName(A.turn)) + '</strong> puts a player up'}</div>
      ${mine ? '<p class="auc-tip">Whoever you put up is sold: if nobody bids more, they join your team for your opening bid.</p>' + openRow + aucQuickPickHTML()
        : admin ? '<p class="muted small">Organizer: you can put a player up for ' + esc(aucTeamName(A.turn)) + '.</p>' + openRow + aucQuickPickHTML()
        : '<p class="muted small">If nobody is chosen in time, the highest rated player left is put up for them at $1.</p>'}</div>`;
  }
  // bidding
  const L = A.lot;
  const p = aucPlayer(L.playerId) || {};
  const minNext = L.bid + A.cfg.minRaise;
  const mineInfo = me && A.teams ? A.teams[me] : null;
  const canBid = !!(me && mineInfo && me !== L.bidder && mineInfo.open > 0 && mineInfo.max >= minNext);
  let box = '';
  if (A.state === 'paused') box = '';
  else if (canBid) {
    const steps = [minNext, L.bid + 5 * A.cfg.minRaise, L.bid + 10 * A.cfg.minRaise].filter((v, i, a) => v <= mineInfo.max && a.indexOf(v) === i);
    const custom = ui.bidLot === L.n && ui.bid ? ui.bid : '';
    box = `<div class="auc-bidbox"><div class="auc-quick">${steps.map((v, i) => '<button class="btn ' + (i === 0 ? 'amber' : '') + ' auc-qb" data-aucbid="' + v + '">' + (i === 0 ? 'Bid ' : '') + esc(aucMoney(v)) + '</button>').join('')}</div>
      <div class="auc-custom"><div class="auc-amt"><span>$</span><input type="number" id="aucBidAmt" min="${minNext}" max="${mineInfo.max}" step="1" placeholder="${minNext}" value="${esc(custom)}"></div><button class="btn" id="aucBidGo">Bid</button></div>
      <div class="muted small">You can bid up to ${esc(aucMoney(mineInfo.max))} (${esc(aucMoney(A.money[me]))} left, $1 kept for each other empty place).</div></div>`;
  } else if (me && me === L.bidder) box = '<div class="auc-bidbox"><div class="auc-hold">Your bid is the highest.</div></div>';
  else if (me && mineInfo && mineInfo.open <= 0) box = '<div class="auc-bidbox"><div class="muted">Your team is full.</div></div>';
  else if (me && mineInfo) box = '<div class="auc-bidbox"><div class="muted">You cannot raise: you have ' + esc(aucMoney(A.money[me])) + ' for ' + mineInfo.open + ' empty place' + (mineInfo.open === 1 ? '' : 's') + '.</div></div>';
  if (admin && A.state !== 'paused') {
    const can = A.base.filter(id => id !== L.bidder && A.teams && A.teams[id] && A.teams[id].open > 0 && A.teams[id].max >= minNext);
    if (can.length) {
      const sel = ui.forTeam && can.indexOf(ui.forTeam) >= 0 ? ui.forTeam : can[0];
      box += `<div class="auc-forbox"><span class="muted small">Organizer, bid for</span><select id="aucForTeam">${can.map(id => '<option value="' + esc(id) + '"' + (id === sel ? ' selected' : '') + '>' + esc(aucTeamName(id)) + ' (up to ' + esc(aucMoney(A.teams[id].max)) + ')</option>').join('')}</select>
        <div class="auc-amt"><span>$</span><input type="number" id="aucForAmt" min="${minNext}" step="1" placeholder="${minNext}" value="${esc(ui.forLot === L.n && ui.forAmt ? ui.forAmt : '')}"></div><button class="btn small" id="aucForGo">Bid for them</button></div>`;
    }
  }
  const bids = L.bids.slice().reverse().slice(0, 8);
  const bump = _auc.lastBid && _auc.lastBid.n === L.n && _auc.lastBid.bid !== L.bid;
  _auc.lastBid = { n: L.n, bid: L.bid };
  return `<div class="panel auc-stage auc-block">${paused}<div class="auc-stage-top"><div class="auc-kicker">Up for bidding</div>${aucClockHTML(A)}</div>
    <div class="auc-lot"><div class="auc-player"><div class="auc-pname">${esc(p.name || '?')}</div>
      <div class="muted small">${p.rating != null ? 'rating <span class="mono">' + p.rating + '</span> \u00b7 ' : ''}put up by ${esc(aucTeamName(L.by))}${L.auto ? ' (by the clock)' : ''}</div></div>
      <div class="auc-high"><div class="auc-hlbl">High bid</div><div class="auc-hamt${bump ? ' bump' : ''}">${esc(aucMoney(L.bid))}</div><div class="auc-hby">${esc(aucTeamName(L.bidder))}${me && me === L.bidder ? ' (you)' : ''}</div></div></div>
    ${box}
    <div class="auc-bids">${bids.map((x, i) => '<div class="auc-bidrow' + (i === 0 ? ' top' : '') + '"><span>' + esc(aucTeamName(x.teamId)) + '</span><span class="mono">' + esc(aucMoney(x.amount)) + '</span></div>').join('')}</div></div>`;
}

// The highest rated players left, to put one up without going down to the pool; the pool has them all.
function aucQuickPickHTML() {
  const free = (T.players || []).filter(p => !p.teamId && !p.pending && !p.noShow).sort((a, b) => (b.rating || 0) - (a.rating || 0));
  if (!free.length) return '';
  return '<div class="auc-quickpick">' + free.slice(0, 6).map(p => '<button type="button" class="auc-pick" data-aucput="' + esc(p.id) + '"><span class="auc-pick-n">' + esc(p.name) + '</span>'
    + (p.rating != null ? '<span class="mono small muted">' + p.rating + '</span>' : '') + '<span class="auc-pick-go">Put up</span></button>').join('')
    + '</div>' + (free.length > 6 ? '<p class="muted small">Anyone else: in the pool below.</p>' : '');
}

// One team: its money, what it has bought, and what it can still bid.
function aucTeamHTML(A, id, admin, me) {
  const tm = aucTeam(id);
  if (!tm) return '';
  const info = (A.teams && A.teams[id]) || { open: 0, max: 0 };
  const price = {};
  A.sales.forEach(s => { price[s.playerId] = s.price; });
  const start = A.start[id] || A.cfg.budget;
  const left = A.money[id] || 0;
  const st = A.state === 'paused' ? A.was : A.state;
  const turn = st === 'nominate' && A.turn === id;
  const high = st === 'bidding' && A.lot && A.lot.bidder === id;
  const badges = (me === id ? '<span class="auc-tag you">You</span>' : '') + (turn ? '<span class="auc-tag turn">Puts up</span>' : '')
    + (high ? '<span class="auc-tag high">High bid</span>' : '') + (info.open <= 0 ? '<span class="auc-tag full">Full</span>' : '');
  const rows = tm.playerIds.map(pid => {
    const p = aucPlayer(pid) || {};
    const cap = pid === tm.captainId;
    return '<div class="auc-slot' + (cap ? ' cap' : '') + '"><span class="auc-sn">' + esc(p.name || '?') + '</span><span class="mono small">' + (cap ? 'captain' : price[pid] != null ? esc(aucMoney(price[pid])) : '') + '</span></div>';
  }).join('') + Array.from({ length: info.open }, () => '<div class="auc-slot open"><span>open</span></div>').join('');
  const edit = admin && (A.state === 'ready' || (A.state === 'paused' && !A.lot));
  return `<div class="auc-team${turn ? ' turn' : ''}${high ? ' high' : ''}${me === id ? ' mine' : ''}${info.open <= 0 ? ' full' : ''}">
    <div class="auc-tt"><span class="auc-tname">${esc(tm.name)}</span><span class="auc-tags">${badges}</span></div>
    <div class="auc-money"><span class="auc-mamt">${esc(aucMoney(left))}</span><span class="muted small">of ${esc(aucMoney(start))}</span></div>
    <div class="auc-mbar"><span style="width:${Math.max(0, Math.min(100, Math.round(100 * left / Math.max(1, start))))}%"></span></div>
    <div class="auc-roster">${rows}</div>
    ${info.open > 0 && A.state !== 'done' ? '<div class="muted small auc-max">Highest bid possible: ' + esc(aucMoney(info.max)) + '</div>' : ''}
    ${edit ? '<div class="auc-medit"><div class="auc-amt"><span>$</span><input type="number" min="' + Math.max(1, info.open) + '" step="1" data-aucmoney="' + esc(id) + '" value="' + esc(_auc.ui['m:' + id] != null ? _auc.ui['m:' + id] : String(left)) + '"></div><button class="btn small ghost" data-aucmoneygo="' + esc(id) + '">Set money</button></div>' : ''}
  </div>`;
}

// The players left. The captain on turn (or an organizer for them) puts one up from here.
function aucPoolHTML(A, admin, me) {
  const free = (T.players || []).filter(p => !p.teamId && !p.pending && !p.noShow).sort((a, b) => (b.rating || 0) - (a.rating || 0));
  const can = A.state === 'nominate' && ((me && me === A.turn) || admin);
  const q = (_auc.ui.search || '').toLowerCase();
  return `<div class="panel section auc-pool"><div class="auc-pool-head"><h2>Player <span class="h2-strong">pool (${free.length})</span></h2>
    <input type="text" id="aucSearch" placeholder="Search" autocomplete="off" value="${esc(_auc.ui.search || '')}"></div>
    ${free.length ? `<table class="auc-table"><thead><tr><th style="width:36px">#</th><th>Player</th><th style="width:80px">Rating</th>${can ? '<th style="width:110px"></th>' : ''}</tr></thead><tbody>
    ${free.map((p, i) => `<tr data-aucname="${esc(p.name.toLowerCase())}"${q && p.name.toLowerCase().indexOf(q) < 0 ? ' hidden' : ''}><td class="mono muted">${i + 1}</td><td>${esc(p.name)}</td><td class="mono">${p.rating != null ? p.rating : '-'}</td>
      ${can ? '<td style="text-align:right"><button class="btn amber small" data-aucput="' + esc(p.id) + '">Put up</button></td>' : ''}</tr>`).join('')}</tbody></table>` : '<div class="empty">Nobody is left.</div>'}</div>`;
}

function aucSalesHTML(A) {
  if (!A.sales.length) return '<div class="panel section auc-sales"><h2>Sales</h2><div class="empty">Nobody has been sold yet.</div></div>';
  const rows = A.sales.slice().reverse().map(s => {
    const p = aucPlayer(s.playerId) || {};
    return `<tr><td class="mono muted">${s.n}</td><td>${esc(p.name || '?')}${p.rating != null ? ' <span class="muted mono small">' + p.rating + '</span>' : ''}</td><td>${esc(aucTeamName(s.teamId))}</td>
      <td class="mono auc-price">${esc(aucMoney(s.price))}</td><td class="muted small">${esc(aucTeamName(s.by))}${s.auto ? ' (clock)' : ''}</td></tr>`;
  }).join('');
  return `<div class="panel section auc-sales"><h2>Sales <span class="h2-strong">(${A.sales.length})</span></h2>
    <table class="auc-table"><thead><tr><th style="width:36px">#</th><th>Player</th><th>Bought by</th><th style="width:90px">Price</th><th>Put up by</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

// An earlier division's auction, over: what every team paid for whom.
function aucResultsHTML(D) {
  return `<div class="panel section auc-done"><h2>${esc(aucLabel(D).replace(/ auction$/, ''))} <span class="h2-strong">auction, over</span></h2>
    <div class="auc-teams auc-teams-done">${D.base.map(id => aucTeamHTML(Object.assign({}, D, { state: 'done', teams: {} }), id, false, null)).join('')}</div></div>`
    + aucSalesHTML(D);
}

// ---- actions ----
async function aucPost(sub, body) {
  try {
    const r = await api('/api/t/' + T.id + '/' + sub, Object.assign({ admin: adminToken() }, body || {}));
    if (r && r.auction) aucTake({ status: T.status, auction: r.auction });
    return r;
  } catch (e) { toast(e.message, true); return null; }
}
function wireAuction(el) {
  const A = aucLive();
  el.querySelectorAll('[data-aucctl]').forEach(b => b.onclick = async () => {
    if (b.dataset.auccf && !confirm(b.dataset.auccf)) return;
    await aucPost('auction_ctl', { op: b.dataset.aucctl });
  });
  el.querySelectorAll('[data-aucput]').forEach(b => b.onclick = async () => {
    const amt = parseInt(((el.querySelector('#aucOpen') || {}).value || '1'), 10) || 1;
    const r = await aucPost('auction_nominate', { playerId: b.dataset.aucput, amount: amt });
    if (r) { _auc.ui.open = '1'; }
  });
  const bidNow = async amount => {
    if (!A || !A.lot) return;
    const r = await aucPost('auction_bid', { lot: A.lot.n, amount });
    if (r) { _auc.ui.bid = ''; }
  };
  el.querySelectorAll('[data-aucbid]').forEach(b => b.onclick = () => bidNow(parseInt(b.dataset.aucbid, 10)));
  const go = el.querySelector('#aucBidGo'), amt = el.querySelector('#aucBidAmt');
  if (go && amt) {
    go.onclick = () => bidNow(parseInt(amt.value, 10));
    amt.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); bidNow(parseInt(amt.value, 10)); } };
  }
  const fgo = el.querySelector('#aucForGo');
  if (fgo) fgo.onclick = async () => {
    const team = (el.querySelector('#aucForTeam') || {}).value;
    const v = parseInt((el.querySelector('#aucForAmt') || {}).value, 10);
    if (!A || !A.lot) return;
    const r = await aucPost('auction_bid', { lot: A.lot.n, amount: v, teamId: team });
    if (r) _auc.ui.forAmt = '';
  };
  el.querySelectorAll('[data-aucmoneygo]').forEach(b => b.onclick = async () => {
    const id = b.dataset.aucmoneygo;
    const inp = el.querySelector('[data-aucmoney="' + id + '"]');
    const r = await aucPost('auction_money', { teamId: id, amount: inp ? inp.value : '' });
    if (r) { delete _auc.ui['m:' + id]; toast('Money set: ' + aucTeamName(id) + ' ' + aucMoney(r.auction.money[id])); }
  });
  // what is typed survives the updates
  const keepVal = (sel, key, extra) => { const i = el.querySelector(sel); if (i) i.addEventListener('input', () => { _auc.ui[key] = i.value; if (extra) extra(); }); };
  keepVal('#aucOpen', 'open');
  keepVal('#aucBidAmt', 'bid', () => { _auc.ui.bidLot = A && A.lot ? A.lot.n : null; });
  keepVal('#aucForAmt', 'forAmt', () => { _auc.ui.forLot = A && A.lot ? A.lot.n : null; });
  const ft = el.querySelector('#aucForTeam');
  if (ft) ft.onchange = () => { _auc.ui.forTeam = ft.value; };
  el.querySelectorAll('[data-aucmoney]').forEach(i => i.addEventListener('input', () => { _auc.ui['m:' + i.dataset.aucmoney] = i.value; }));
  const s = el.querySelector('#aucSearch');
  if (s) s.addEventListener('input', () => {
    _auc.ui.search = s.value;
    const q = s.value.trim().toLowerCase();
    el.querySelectorAll('[data-aucname]').forEach(tr => { tr.hidden = !!q && tr.dataset.aucname.indexOf(q) < 0; });
  });
}

// ---- keeping up ----
// A fresh look at the auction (the once-a-second one, or the answer to an action). A sale, a new
// division or the end changes more than the auction (rosters, the draft): then the whole tournament
// is loaded again; otherwise the auction is put into T and the tab drawn again.
function aucTake(r) {
  if (!T || !T.draft) return;
  const old = T.draft.auction, nu = r && r.auction;
  if (!nu || !old || r.status !== T.status || (nu.division || 0) !== (T.draft.division || 0) || nu.sales.length !== old.sales.length || (nu.state === 'done') !== (old.state === 'done')) {
    aucRefresh();
    return;
  }
  if (JSON.stringify(nu) === JSON.stringify(old)) return;
  T.draft.auction = nu;
  // started, paused or the like: the whole page (the tab's live dot, the banner), otherwise this tab
  if (aucRunning(old) !== aucRunning(nu) || old.state !== nu.state || old.turn !== nu.turn) { redrawInPlace(); return; }
  if (currentTab === 'auction') { const body = document.getElementById('tabBody'); if (body) drawAuction(body); }
}
async function aucRefresh() {
  if (_auc.refreshing) return;
  _auc.refreshing = true;
  try { await refresh(); } catch (e) {} finally { _auc.refreshing = false; }
}
async function aucTick() {
  if (!T || !T.id || document.hidden || currentTab !== 'auction' || _auc.busy) return;
  const A = aucLive();
  if (!aucRunning(A)) return;
  if (document.getElementById('modalRoot').innerHTML) return;
  _auc.busy = true;
  try {
    const r = await api('/api/t/' + T.id + '/auction');
    noteServerClock(r);
    aucTake(r);
  } catch (e) {} finally { _auc.busy = false; }
}
function aucStart() {
  if (!_auc.loop) _auc.loop = setInterval(aucTick, 1000);
  if (!_auc.clock) _auc.clock = setInterval(aucPaintClocks, 250);
}

// ---- the settings, in the Captains & draft panel during signups ----
function aucSettingsHTML() {
  if ((T.teamSize || 0) < 2) return '';
  const c = T.auction || {};
  const on = !!c.on;
  const v = (k, d) => (c[k] != null ? c[k] : d);
  return `<div class="auc-set"><label style="margin-top:16px">How do the captains get their players?</label>
    <select id="aucMode"><option value="picks"${on ? '' : ' selected'}>They pick them in turn (the pick order)</option><option value="auction"${on ? ' selected' : ''}>Bounty auction: they buy them with play money</option></select>
    <div id="aucSetBox"${on ? '' : ' hidden'}>
      <div class="auc-set-grid">
        <label>Money per captain ($)<input type="number" id="aucBudget" min="10" max="1000000" step="1" value="${v('budget', 1000)}"></label>
        <label>Minimum raise ($)<input type="number" id="aucRaise" min="1" step="1" value="${v('minRaise', 10)}"></label>
        <label>Seconds to put a player up<input type="number" id="aucNomS" min="10" max="300" step="1" value="${v('nominateSecs', 30)}"></label>
        <label>Seconds of bidding after a bid<input type="number" id="aucBidS" min="5" max="120" step="1" value="${v('bidSecs', 15)}"></label>
      </div>
      <p class="muted small">The captains take turns putting a player up (in the pick order) and bid for them; the highest bid buys the player. It runs on its own Auction tab, where you start it once the captains are chosen, and where you can give single captains more or less money first.</p>
    </div></div>`;
}
function wireAucSettings(root) {
  const mode = root.querySelector('#aucMode');
  if (!mode) return;
  const box = root.querySelector('#aucSetBox');
  const ids = ['aucBudget', 'aucRaise', 'aucNomS', 'aucBidS'];
  const val = id => { const x = root.querySelector('#' + id); return x ? x.value : ''; };
  const inRange = () => ids.every(id => { const x = root.querySelector('#' + id); const n = parseInt(x && x.value, 10); return x && isFinite(n) && n >= parseInt(x.min, 10) && (!x.max || n <= parseInt(x.max, 10)); });
  let timer = null;
  const save = async again => {
    const on = mode.value === 'auction';
    const body = { admin: adminToken(), on: on ? 1 : 0 };
    if (on) Object.assign(body, { budget: val('aucBudget'), minRaise: val('aucRaise'), nominateSecs: val('aucNomS'), bidSecs: val('aucBidS') });
    try {
      const r = await api('/api/t/' + T.id + '/set_auction', body);
      T.auction = r.auction;
      if (again) await refresh();   // the Auction tab comes or goes with it
    } catch (e) { toast(e.message, true); }
  };
  mode.onchange = () => { if (box) box.hidden = mode.value !== 'auction'; save(true); };
  ids.forEach(id => {
    const x = root.querySelector('#' + id);
    if (!x) return;
    // while typing: saved once the numbers make sense; on leaving the field: saved, or the reason said
    x.addEventListener('input', () => { clearTimeout(timer); if (inRange()) timer = setTimeout(() => save(false), 600); });
    x.addEventListener('change', () => { clearTimeout(timer); save(false); });
  });
}

// ---- elsewhere on the page ----
// The banner at the top: a captain's turn to put a player up, or a player they can still bid on.
function aucTurnInfo() {
  const A = aucLive();
  if (!A || currentTab === 'auction') return null;
  const me = aucMine(A);
  if (!me) return null;
  if (A.state === 'nominate' && A.turn === me) return { text: 'Your turn to put a player up in the bounty auction.', tab: 'auction', cta: 'Go to the auction' };
  if (A.state === 'bidding' && A.lot && A.lot.bidder !== me && A.teams && A.teams[me] && A.teams[me].open > 0 && A.teams[me].max >= A.lot.bid + A.cfg.minRaise) {
    const p = aucPlayer(A.lot.playerId);
    return { text: 'Bounty auction: ' + (p ? p.name : 'a player') + ' is up, high bid ' + aucMoney(A.lot.bid) + ' by ' + aucTeamName(A.lot.bidder) + '.', tab: 'auction', cta: 'Bid' };
  }
  return null;
}
// One line for the Overview and the Draft tab: where the auction stands.
function aucStatusText(A) {
  if (A.state === 'ready') return 'ready: it starts when the organizer starts it';
  if (A.state === 'done') return 'over';
  const st = A.state === 'paused' ? A.was : A.state;
  const pre = A.state === 'paused' ? 'paused - ' : '';
  if (st === 'nominate') return pre + aucTeamName(A.turn) + ' puts a player up';
  const p = A.lot ? aucPlayer(A.lot.playerId) : null;
  return pre + (p ? p.name : 'a player') + ' is up, high bid ' + aucMoney(A.lot ? A.lot.bid : 0) + ' by ' + aucTeamName(A.lot ? A.lot.bidder : null);
}
function aucLineHTML() {
  const A = aucLive();
  if (!A) return '';
  return '<div class="draft-turn auc-line"><strong>' + esc(aucLabel(A)) + '</strong>: ' + esc(aucStatusText(A)) + '. Follow it in the <a href="#" data-goto="auction">Auction</a> tab.</div>';
}
