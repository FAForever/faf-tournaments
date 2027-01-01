// ----- players -----

// ---------- the ready check for single players ----------
// A solo field (1v1, solo FFA; decision 53) and a captains draft (decision 54). With a check-in
// deadline set, every player checks in on the day of the event. Whoever has not when the organizer
// locks the entrants is left out of the bracket and waits on the standby list; whoever has not when
// the organizer starts the draft is left out of the draft (nobody can make them captain or pick
// them) and ends up a substitute. The server applies it (lib/teams formTeamsGrouped, start_draft);
// this draws the button, the badges and the counts.
function playerCheckinOn() { return (T.formation === 'solo' || T.formation === 'draft') && !!T.checkInDeadline && T.status === 'signup'; }
function checkinOpenNow() { return !T.checkInOpensAt || Date.now() >= T.checkInOpensAt; }
function checkinDeadlineText() { return fmtDateTime(new Date(T.checkInDeadline).toISOString()); }
function checkinRule() {
  return T.formation === 'draft'
    ? 'Whoever has not checked in when the organizer starts the draft is left out of it.'
    : 'Whoever has not checked in when the organizer locks the entrants is left out of the bracket.';
}
// Who would be in and who out if the entrants were locked (or the draft started) now. The server's
// guard: with fewer than two checked in the requirement is ignored, so then nobody is out.
function checkinSplit() {
  const all = T.players.filter(p => !p.pending);
  const inn = all.filter(p => p.checkedIn);
  return { all, inn, out: all.filter(p => !p.checkedIn), applies: inn.length >= 2 };
}
// The player's own check-in, in their "You're signed up" panel.
function playerCheckinHTML(p) {
  if (!playerCheckinOn() || !p || p.pending) return '';
  const dl = esc(checkinDeadlineText());
  const draft = T.formation === 'draft';
  const rule = checkinRule();
  if (p.checkedIn) {
    return `<div class="ci-box ci-done"><span class="idbadge verified">Checked in \u2713</span>
      <span class="muted small">${draft ? 'You are in the draft when the organizer starts it.' : 'You are in when the organizer locks the entrants.'}</span>
      <button class="btn ghost small" id="ciUndo">Undo check-in</button></div>`;
  }
  if (!checkinOpenNow()) {
    return `<div class="ci-box"><strong>Check-in</strong> <span class="muted small">opens on <strong>${esc(fmtDate(new Date(T.checkInOpensAt).toISOString().slice(0, 10)))}</strong> (the day of the tournament) and closes at <strong>${dl}</strong>. ${rule}</span></div>`;
  }
  const late = Date.now() > T.checkInDeadline;
  return `<div class="ci-box ci-open"><button class="btn primary" id="ciGo">Check in</button>
    <span class="small">${late ? 'The deadline (' + dl + ') has passed, but ' + (draft ? 'the draft has not started' : 'the entrants are not locked') + ' yet: check in now.' : 'Before <strong>' + dl + '</strong>.'} ${rule}</span></div>`;
}

// ---------- other players' ratings (decision 75) ----------
// Forming a team, above all under a team rating cap, means knowing the others' ratings for THIS
// tournament (its board, as of its date) before they sign up. The box under the Sign up panel
// looks up FAF names or ids, several at once (server: rating_lookup), keeps the list while the page
// is open (the 4-second updates redraw the panel, so the list lives here, not in the page), takes
// your own rating in once you check it, and with a team cap adds the list up against the cap.
let _rlook = { tid: null, rows: [], msgs: [], draft: '', busy: false };
function rlookState() {
  if (_rlook.tid !== T.id) _rlook = { tid: T.id, rows: [], msgs: [], draft: '', busy: false };
  return _rlook;
}
function ratingLookupOn() { return !!(T.status === 'signup' && T.ratingType && T.ratingType !== 'none' && fafAuth.enabled && viewerLoggedIn()); }
function ratingLookupHTML() { return ratingLookupOn() ? '<div class="rating-lookup" id="ratingLookupBox">' + rlookInnerHTML() + '</div>' : ''; }
// A player joins the list (you first); looked up again, their row is replaced.
function rlookAdd(row) {
  const st = rlookState();
  const i = st.rows.findIndex(x => String(x.fafId) === String(row.fafId));
  if (i >= 0) st.rows[i] = row;
  else if (row.you) st.rows.unshift(row);
  else st.rows.push(row);
}
function rlookInnerHTML() {
  const st = rlookState();
  const board = T.ratingType === 'rc' ? 'RC' : ratingTypeLabel(T.ratingType);
  const when = T.ratingDate ? 'as of ' + fmtDate(new Date(T.ratingDate).toISOString()) : 'their current one';
  const range = T.minRating != null || T.maxRating != null;
  const rows = st.rows.map(r => {
    const num = r.rating == null ? '<span class="muted">none</span>' : String(r.rating);
    const counts = (r.counted != null && r.rating != null && r.counted !== r.rating) ? ' <span class="muted small">counts as ' + r.counted + '</span>' : '';
    const note = r.signedUp ? 'Signed up' + (r.team ? ', team ' + esc(r.team) : '')
      : r.rating == null ? 'No ' + esc(board) + ' rating ' + (T.ratingDate ? 'by that date' : 'yet')
      : r.exempt ? 'Invited: the rating range does not apply'
      : r.fits === 'below' ? '<span class="rl-bad">Below the minimum of ' + T.minRating + '</span>'
      : r.fits === 'above' ? '<span class="rl-bad">Above the maximum of ' + T.maxRating + '</span>'
      : range ? 'In the rating range' : '';
    return '<tr><td>' + esc(r.name) + (r.you ? ' <span class="muted small">(you)</span>' : '') + ' <span class="muted small mono">#' + esc(String(r.fafId)) + '</span></td>'
      + '<td class="mono">' + num + counts + '</td><td class="small">' + note + '</td>'
      + '<td class="rl-x"><button type="button" class="btn ghost small" data-rlx="' + esc(String(r.fafId)) + '" title="Take off the list">\u00d7</button></td></tr>';
  }).join('');
  let total = '';
  if (T.maxTeamRating != null && st.rows.length) {
    const inSum = st.rows.filter(r => r.counted != null);
    const sum = inSum.reduce((a, r) => a + r.counted, 0);
    const spare = T.maxTeamRating - sum;
    total = '<div class="rl-total ' + (spare < 0 ? 'over' : 'ok') + '">Together (' + inSum.length + ' player' + (inSum.length === 1 ? '' : 's') + '): <strong>' + sum
      + '</strong> of the <strong>' + T.maxTeamRating + '</strong> team cap, ' + (spare < 0 ? (-spare) + ' over.' : spare + ' to spare.')
      + (inSum.length < st.rows.length ? ' <span class="muted small">' + (st.rows.length - inSum.length) + ' without a rating not counted.</span>' : '')
      + (inSum.length > T.teamSize ? ' <span class="muted small">A team has ' + T.teamSize + ' players: take off the ones you are not counting.</span>' : '')
      + '</div>';
  }
  return '<h3 class="rl-h">Look up other players</h3>'
    + '<p class="muted small">Their <strong>' + esc(board) + '</strong> rating for this tournament (' + esc(when) + '), to plan a team. FAF names or FAF ids, several at once, separated by commas or spaces. Just a check: nobody is signed up or told.</p>'
    + '<div class="rl-form"><input type="text" id="rlIn" maxlength="200" placeholder="e.g. Jip, Blackheart, 12345" autocomplete="off" value="' + esc(st.draft) + '">'
    + '<button type="button" class="btn small" id="rlGo"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Looking up\u2026' : 'Look up') + '</button></div>'
    + (st.msgs.length ? '<div class="rl-msgs">' + st.msgs.map(m => '<div class="rl-bad small">' + esc(m) + '</div>').join('') + '</div>' : '')
    + (rows ? '<table class="rl-list"><thead><tr><th>Player</th><th>Rating</th><th></th><th></th></tr></thead><tbody>' + rows + '</tbody></table>' : '')
    + total
    + (st.rows.length ? '<a href="#" class="small" id="rlClear">Clear the list</a>' : '');
}
function paintRatingLookup() {
  const box = document.getElementById('ratingLookupBox');
  if (!box) return;
  box.innerHTML = rlookInnerHTML();
  wireRatingLookup();
}
function wireRatingLookup() {
  const box = document.getElementById('ratingLookupBox');
  if (!box) return;
  const st = rlookState();
  const inp = box.querySelector('#rlIn'), go = box.querySelector('#rlGo');
  if (inp) {
    inp.addEventListener('input', () => { st.draft = inp.value; });
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); if (go) go.click(); } });
  }
  if (go) go.onclick = async () => {
    const names = ((inp && inp.value) || '').trim();
    if (st.busy) return;
    if (!names) { st.msgs = ['Enter a FAF name or FAF id.']; paintRatingLookup(); return; }
    st.draft = names; st.busy = true; st.msgs = [];
    paintRatingLookup();
    try {
      const r = await api('/api/t/' + T.id + '/rating_lookup', { names });
      const failed = [];
      for (const x of (r.results || [])) {
        if (x.error) { st.msgs.push(x.error); failed.push(x.q); }
        else rlookAdd(x);
      }
      st.draft = failed.join(', ');   // what did not work stays in the box, to correct
    } catch (e) { st.msgs = [e.message]; }
    st.busy = false;
    paintRatingLookup();
    const again = document.getElementById('rlIn');
    if (again && st.draft) again.focus();
  };
  box.querySelectorAll('[data-rlx]').forEach(b => b.onclick = () => {
    st.rows = st.rows.filter(x => String(x.fafId) !== b.dataset.rlx);
    paintRatingLookup();
  });
  const clr = box.querySelector('#rlClear');
  if (clr) clr.onclick = e => { e.preventDefault(); st.rows = []; st.msgs = []; paintRatingLookup(); };
}

function drawPlayers(el) {
  const admin = viewerIsOrganizer();
  let html = '';

  if (T.status === 'signup') {
    const teamReg = (T.formation === 'premade' && T.teamSize > 1) && !fafAuth.enabled;
    if (teamReg) {
      const rows = [];
      for (let i = 0; i < T.teamSize; i++) {
        rows.push(`<div class="row" style="gap:10px;margin-top:8px">
          <div style="flex:2"><input type="text" class="regName" data-i="${i}" maxlength="30" placeholder="Player ${i + 1}${i === 0 ? ' (captain — that\u2019s you)' : ''}" autocomplete="off"></div>
          <div style="flex:1"><input type="number" class="regRating" data-i="${i}" min="0" max="4000" placeholder="Rating" autocomplete="off"></div>
        </div>`);
      }
      html += `<div class="panel section"><h2>Register your team</h2>
        <div class="grid2">
          <div>
            <label>Team name</label><input type="text" id="rTeam" maxlength="30" placeholder="Unique team name" autocomplete="off">
            <label>Players (${T.teamSize})</label>
            ${rows.join('')}
            <div style="margin-top:16px"><button class="btn primary" id="rGo">Register team</button></div>
          </div>
          <div class="muted small" style="align-self:end">One player registers the whole team — nobody can join your team afterwards. The first player listed becomes captain. Need a roster change later? The organizer can edit players at any time.</div>
        </div></div>`;
    } else {
      const helpText = T.competition === 'ffa' && T.teamSize === 1 ? 'Every player enters solo. Lobbies are grouped automatically.'
            : (T.formation === 'draft' && T.checkInDeadline) ? 'Check in on the day of the tournament: the captains, and the players they draft, come from the players who checked in.'
            : (T.formation === 'draft' && T.captainMode === 'vote') ? 'Once signups close, the players vote for the captains, one captain at a time; then the captains draft their teams.'
            : T.formation === 'draft' ? 'The organizer picks captains from the player list once signups close, then captains draft their teams.'
            : T.formation === 'open' ? 'After signing up here, go to the Teams tab to create or join a team.'
            : (T.formation === 'premade' && T.teamSize > 1) ? 'Sign up and enter your team name. Teammates enter the exact same name to be grouped together. You can also set or change it later on the Teams tab.'
            : (T.formation === 'solo' && T.checkInDeadline) ? 'Solo bracket: every player who checks in is an entrant.'
            : 'Solo bracket — every signup is an entrant.';
      const suNotOpen = T.signupOpensAt && new Date(T.signupOpensAt).getTime() > Date.now();
      // Which rating counts, as of when, and whether you qualify - as one bordered callout rather
      // than three grey sentences competing with the Discord help text. Players were missing it.
      const ratingCalloutHTML = () => {
        const src = ratingSourceHtml(T);
        const req = (T.minRating != null || T.maxRating != null)
          ? 'Rating requirement: <strong>' + (T.minRating != null && T.maxRating != null
              ? T.minRating + '\u2013' + T.maxRating
              : T.minRating != null ? T.minRating + ' or higher' : 'up to ' + T.maxRating)
            + '</strong>. Signups outside the range are refused (organizer invites are exempt).'
          : '';
        if (!src && !req) return '';
        return '<div class="rating-callout">'
          + (src ? '<div class="rc-src">' + src + '</div>' : '')
          + (req ? '<div class="rc-req muted small">' + req + '</div>' : '')
          + '</div>';
      };
      // "Check my rating": people cannot see their own FAF rating from here, so without this the
      // only way to find out whether they qualify is to press Sign up and be refused. The button
      // asks the same question the signup gate asks, and answers it without signing anyone up.
      const ratingCheckOn = () => !!(T.ratingType && T.ratingType !== 'none' && (viewerLoggedIn() || !fafAuth.enabled));
      const ratingCheckHTML = (opts) => {
        if (!ratingCheckOn()) return '';
        const o = opts || {};
        return `<div class="rating-check" id="ratingCheckBox">
          <button class="btn ghost${o.small ? ' small' : ''}" id="rcGo">Check my rating for this tournament</button>
          <div class="muted small rc-note">Just a check \u2014 it does not sign you up.</div>
          <div id="rcOut" class="rc-out" hidden></div>
        </div>`;
      };

      // A banned viewer should be told before they press anything. T.myBan is set for whichever
      // scope caught them (tournament, series or the site-wide official ban).
      if (T.myBan && !viewerSignedUp()) {
        const scopeTxt = T.myBan.scope === 'global' ? 'official FAF tournaments'
          : T.myBan.scope === 'series' ? 'this series' : 'this tournament';
        html += `<div class="panel section ban-notice"><h2>You can\u2019t sign up</h2>
          <p>You are currently banned from <strong>${esc(scopeTxt)}</strong>.</p>
          ${T.myBan.reason ? '<p class="muted small">Reason: ' + esc(T.myBan.reason) + '</p>' : ''}
          <p class="muted small">${T.myBan.expires
            ? 'This ban expires on <strong>' + esc(fmtDate(T.myBan.expires)) + '</strong>.'
            : 'This ban has no expiry date.'}
            ${T.myBan.scope === 'global' ? 'For more information please contact the TD team.' : 'Contact the organizers if you think this is wrong.'}</p></div>`;
      }
      if (T.viewer && T.viewer.invited && !viewerSignedUp() && !admin) {
        html += `<div class="panel section" style="border-left:3px solid var(--amber)"><h2>You're invited</h2>
          <p class="muted small">The organizer invited you to this tournament. Sign up below, or decline so they can plan around it.</p>
          <button class="btn ghost small" id="sDeclineInv">Decline invite</button></div>`;
      }
      if (suNotOpen && !admin && !viewerSignedUp()) {
        html += `<div class="panel section"><h2>Sign up</h2>
          <p class="muted small">Signups haven\u2019t opened yet \u2014 they open <strong>${esc(fmtDateTime(T.signupOpensAt))}</strong>.</p>
          ${ratingCalloutHTML()}
          ${ratingCheckHTML()}${ratingLookupHTML()}</div>`;
      } else if (viewerSignedUp() && (() => { const mine = T.players.find(pl => pl.id === T.viewer.signedUpPlayerId); return mine && mine.pending; })()) {
        html += `<div class="panel section"><h2>Sign up</h2>
          <p class="signed-in-note">Your signup request is <strong>waiting for organizer approval</strong>. You'll appear in the player list once accepted.</p>
          <button class="btn danger small" id="sWithdraw">Withdraw request</button>${ratingLookupHTML()}</div>`;
      } else if (viewerSignedUp()) {
        const myDc = (fafAuth.user && fafAuth.user.discord) || '';
        html += `<div class="panel section"><h2>Sign up</h2>
          <p class="signed-in-note">You're signed up as <strong>${esc(me())}</strong>. ${esc(helpText)}</p>
          ${playerCheckinHTML(T.players.find(pl => pl.id === T.viewer.signedUpPlayerId))}
          ${fafAuth.enabled ? (myDc
            ? '<p class="muted small">Discord: <span class="dctag">\uD83D\uDCAC ' + esc(myDc) + '</span> <a href="#" id="sDcEdit">change</a></p>'
            : `<div class="dc-nudge"><label>Discord handle ${T.requireDiscord ? '<span class="warn small">(this tournament needs it)</span>' : '<span class="muted small">(optional \u2014 so the organizer and your teammates can reach you)</span>'}</label>
                 <p class="muted small" style="margin:4px 0 6px">Enter your Discord <strong>username</strong> \u2014 the unique all-lowercase handle from Settings \u2192 My Account \u2014 not your display name.</p>
                 <div class="row" style="display:flex;gap:8px;flex-wrap:wrap"><input type="text" id="sDcAdd" maxlength="40" autocomplete="off" style="max-width:240px"><button class="btn small" id="sDcSave">Save</button></div></div>`) : ''}
          ${ratingCheckHTML({ small: 1 })}
          <button class="btn danger small" id="sWithdraw" style="margin-top:10px">Withdraw</button>${ratingLookupHTML()}</div>`;
      } else if ((viewerLoggedIn() || !fafAuth.enabled) && T.signupMode === 'invite' && !(T.viewer && T.viewer.invited) && !admin) {
        html += `<div class="panel section"><h2>Sign up</h2>
          <p class="muted small">This tournament is <strong>invite only</strong>. Ask the organizer for an invite \u2014 once invited, you can sign up here.</p>
          ${ratingCalloutHTML()}
          ${ratingCheckHTML()}${ratingLookupHTML()}</div>`;
      } else if (viewerLoggedIn() || !fafAuth.enabled) {
        // logged in (or pre-go-live): self-signup, name is your FAF identity
        html += `<div class="panel section"><h2>Sign up</h2>
          <div class="grid2">
            <div>
              ${fafAuth.enabled ? '<p class="muted small">Signing up as <strong>' + esc(me()) + '</strong> (your FAF account).</p>' : '<label>FAF name</label><input type="text" id="sName" maxlength="30" placeholder="Your in-game name" autocomplete="off">'}
              ${ratingCalloutHTML()}
              ${(T.formation === 'premade' && T.teamSize > 1) ? '<label>Team name</label><input type="text" id="sTeam" maxlength="30" placeholder="Your team name" autocomplete="off">' : ''}
              ${fafAuth.enabled ? '<label>Discord handle ' + (T.requireDiscord ? '<span class="warn small">(required for this tournament)</span>' : '<span class="muted small">(optional \u2014 so the organizer and teammates can reach you)</span>') + '</label><p class="muted small" style="margin:4px 0 6px">Your Discord <strong>username</strong> \u2014 the unique all-lowercase handle from Settings \u2192 My Account \u2014 not your display name. Saved to your account for all tournaments.</p><input type="text" id="sDiscord" maxlength="40" autocomplete="off" value="' + esc((fafAuth.user && fafAuth.user.discord) || '') + '">' : ''}
              ${(T.ratingType && T.ratingType !== 'none') ? '' : '<label>Rating</label><input type="number" id="sRating" min="0" max="4000" placeholder="e.g. 1500" autocomplete="off">'}
              ${T.signupMode === 'request' && !admin ? '<p class="muted small">This tournament is <strong>request only</strong>: an organizer approves your signup before you appear in the list.</p>' : ''}
              <div class="signup-actions"><button class="btn primary" id="sGo">${T.signupMode === 'request' && !admin ? 'Request to sign up' : 'Sign up'}${fafAuth.enabled ? ' as ' + esc(me()) : ''}</button>${ratingCheckHTML()}</div>
            </div>
            <div class="muted small" style="align-self:end">${esc(helpText)}</div>
          </div>${ratingLookupHTML()}</div>`;
      } else {
        // not logged in
        html += `<div class="panel section"><h2>Sign up</h2>
          <p class="muted small">${esc(helpText)}</p>
          <button class="btn faf" id="sLogin" style="max-width:280px">Log in with FAF to sign up</button></div>`;
      }
    }
  }

  if (admin && T.status === 'signup') {
    const pendingReqs = T.players.filter(pl => pl.pending);
    html += `<div class="panel section"><h2>Organizer <span class="h2-strong">tools</span></h2>
      <label>FAF player lookup <span class="muted small">(exact FAF name or FAF id \u2014 verified against FAF, rating pulled per this tournament's settings)</span></label>
      <div class="row" style="display:flex;gap:8px;flex-wrap:wrap">
        <input type="text" id="ogName" maxlength="40" autocomplete="off" style="max-width:240px">
        <button class="btn small" id="ogLookup">Look up</button>
      </div>
      <div id="ogResult" style="margin-top:8px"></div>
      ${(T.invites || []).length ? '<div style="margin-top:12px"><div class="ic-label">Invited (' + T.invites.length + ')</div><p class="muted small" style="margin:4px 0 6px">Pending and declined invites are cleared automatically when the tournament starts.</p>' + T.invites.map(i => {
        const chip = i.status === 'accepted' ? '<span class="invchip accepted">accepted</span>' : i.status === 'declined' ? '<span class="invchip declined">declined</span>' : '<span class="invchip pending">pending</span>';
        // invites created by qualification carry the tournament they came from
        const via = i.viaName ? '<span class="inv-via" title="Invited automatically by qualifying">via ' + esc(i.viaName) + '</span>' : '';
        return '<div class="sa-req"><div class="sa-req-main"><div class="sa-req-name">' + esc(i.name) + ' ' + chip + via + '</div></div><div class="sa-req-act">' + (i.status !== 'accepted' ? '<button class="btn ghost small" data-uninvite="' + esc(i.fafId) + '">Uninvite</button>' : '') + '</div></div>';
      }).join('') + '</div>' : ''}
      ${pendingReqs.length ? '<div style="margin-top:12px"><div class="ic-label">Signup requests (' + pendingReqs.length + ')</div>' + pendingReqs.map(pl => '<div class="sa-req"><div class="sa-req-main"><div class="sa-req-name">' + esc(pl.name) + (pl.rating != null ? ' <span class="muted mono small">' + pl.rating + '</span>' : '') + '</div></div><div class="sa-req-act"><button class="btn primary small" data-sapprove="' + pl.id + '">Accept</button><button class="btn ghost small" data-sdecline="' + pl.id + '">Decline</button></div></div>').join('') + '</div>' : ''}
    </div>`;
  }
  // the ready check: a badge per player once check-in is open (or someone already checked in)
  const ciShow = playerCheckinOn() && (checkinOpenNow() || T.players.some(pl => pl.checkedIn));
  const ciCount = T.players.filter(pl => !pl.pending && pl.checkedIn).length;
  // a captains draft under way: the players its check-in left out (decision 54)
  const draftRunning = T.formation === 'draft' && T.status === 'draft';
  html += `<div class="panel section"><h2>Players <span class="h2-strong">(${T.players.filter(pl => !pl.pending).length}${T.teamSize === 1 && T.maxTeams ? ' of ' + T.maxTeams : ''}${T.teamSize === 1 && T.minTeams ? ', min ' + T.minTeams : ''}${playerCheckinOn() ? ', ' + ciCount + ' checked in' : ''})</span></h2>
    ${playerCheckinOn() ? '<p class="muted small" style="margin:-4px 0 10px">Check-in closes <strong>' + esc(checkinDeadlineText()) + '</strong>' + (T.checkInOpensAt && !checkinOpenNow() ? ' and opens on the day of the tournament' : '') + '. ' + esc(checkinRule()) + '</p>' : ''}
    ${draftRunning && admin && T.players.some(pl => pl.noShow && !pl.teamId) ? '<p class="muted small" style="margin:-4px 0 10px">The draft left out the players who had not checked in. One who turns up late can still go in the player pool: <strong>Check in</strong> next to their name.</p>' : ''}
    <table><thead><tr><th>#</th><th>Name</th><th>Rating</th>${T.teamSize > 1 ? '<th>Team</th>' : ''}${admin ? '<th></th>' : ''}</tr></thead>
    <tbody id="pRows"></tbody></table>
    ${T.players.length ? '' : '<div class="empty">No signups yet.</div>'}</div>`;

  // On a solo field the players list IS the entrant list, so the seeding order belongs here
  // rather than buried on the Admin tab ("on the players list, could you add an option to
  // choose their seedings"). Team events keep it next to the teams, which is what gets seeded.
  if (T.teamSize === 1) html += seedPanelHTML();

  el.innerHTML = html;

  const rows = document.getElementById('pRows');
  // Always show the player list ranked by rating (highest first); unrated players sit at the
  // bottom. The "#" column is just the row position in this ranking.
  const orderedPlayers = T.players.slice().sort((a, b) => {
    const ar = a.rating, br = b.rating;
    if (ar == null && br == null) return 0;
    if (ar == null) return 1;
    if (br == null) return -1;
    return br - ar;
  });
  orderedPlayers.forEach((p, i) => {
    const tr = document.createElement('tr');
    const inTeam = p.teamId ? teamName(p.teamId) : (p.teamName || (T.subs && T.subs.includes(p.id) ? 'Substitute' : '—'));
    // identity badges
    let badge = '';
    if (p.manual) badge = ' <span class="idbadge manual" title="Added manually by organizer">M</span>';
    if (p.late) badge += ' <span class="idbadge late" title="Late signup">late</span>';
    // the ready check (decisions 53, 54): who has checked in, and after the lock or the start of
    // the draft, who was left out
    if (ciShow && !p.pending) badge += p.checkedIn ? ' <span class="idbadge verified ci-badge">checked in</span>' : ' <span class="idbadge late ci-badge">not checked in</span>';
    if (T.formation === 'solo' && T.status !== 'signup' && !p.teamId && (T.subs || []).indexOf(p.id) >= 0) {
      badge += ' <span class="idbadge late ci-badge" title="Had not checked in when the entrants were locked, so not in the bracket. An organizer can still bring them in as a replacement.">standby</span>';
    }
    if (T.formation === 'draft' && T.status !== 'signup' && p.noShow && !p.teamId) {
      badge += ' <span class="idbadge late ci-badge" title="Had not checked in when the draft started, so not in it.' + (draftRunning ? ' An organizer can still put them in the player pool.' : ' They are a substitute.') + '">did not check in</span>';
    }
    // decision 82: with a Discord name required, organizers see who has none (signed up before it was)
    if (admin && T.requireDiscord && p.fafId && !p.discord) badge += ' <span class="idbadge late" title="This tournament asks for a Discord name and this player has none on their account (signed up before it was asked, or added by an organizer)">no Discord</span>';
    // replace button: for players currently IN a team (mid-tournament drop-out replacement)
    const canReplace = admin && p.teamId;
    tr.innerHTML = `
      <td class="mono muted">${i + 1}</td>
      <td>${esc(p.name)}${p.note ? ' <span class="muted small">(' + esc(p.note) + ')</span>' : ''}${p.pending ? ' <span class="idbadge late" title="Signup request — awaiting organizer approval">pending</span>' : ''}${badge}${p.discord ? ' <span class="dctag" title="Discord — reach this player here">\uD83D\uDCAC ' + esc(p.discord) + '</span>' : ''}</td>
      <td class="mono">${p.rating != null ? p.rating : '<span class="muted">—</span>'}</td>
      ${T.teamSize > 1 ? `<td class="small muted" style="white-space:nowrap">${esc(inTeam)}</td>` : ''}
      ${admin ? `<td style="text-align:right;white-space:nowrap">
        <button class="btn ghost small" data-allrat="${p.id}" title="Show this player's rating on every leaderboard (organizers only)">Ratings</button>
        ${canReplace ? `<button class="btn ghost small" data-replace="${p.id}">Replace</button>` : ''}
        ${playerCheckinOn() && !p.pending ? `<button class="btn ghost small" data-pcheck="${p.id}" data-val="${p.checkedIn ? 0 : 1}">${p.checkedIn ? 'Un-check' : 'Check in'}</button>` : ''}
        ${draftRunning && p.noShow && !p.teamId && !p.pending ? `<button class="btn ghost small" data-pcheck="${p.id}" data-val="1" title="Turned up late: puts them in the player pool for the picks still to come">Check in</button>` : ''}
        <button class="btn ghost small" data-edit="${p.id}">Edit</button>
        ${T.status === 'signup' || ((T.status === 'draft' || T.status === 'drafted') && !p.teamId) ? `<button class="btn danger small" data-del="${p.id}">${T.status === 'signup' && T.formation === 'premade' && T.teamSize > 1 ? 'Remove team' : 'Remove'}</button>` : ''}
        ${p.fafId ? `<button class="btn danger small" data-ban="${p.id}" data-banfid="${esc(p.fafId)}" data-banname="${esc(p.name)}" title="Ban from this tournament so they can't sign up again">Ban</button>` : ''}</td>` : ''}`;
    const arb = tr.querySelector('[data-allrat]');
    if (arb) arb.onclick = () => showAllRatings(p);
    const eb = tr.querySelector('[data-edit]');
    if (eb) eb.onclick = () => editPlayer(p);
    const rb = tr.querySelector('[data-replace]');
    if (rb) rb.onclick = () => replacePlayer(p);
    const db = tr.querySelector('[data-del]');
    if (db) db.onclick = async () => {
      try { await api('/api/t/' + T.id + '/remove', { playerId: p.id, admin: adminToken() }); await refresh(); }
      catch (e) { toast(e.message, true); }
    };
    const bb = tr.querySelector('[data-ban]');
    if (bb) bb.onclick = () => banPlayerFromTournament(p);
    const pc = tr.querySelector('[data-pcheck]');
    if (pc) pc.onclick = async () => {
      try { await api('/api/t/' + T.id + '/checkin_player', { playerId: p.id, value: +pc.dataset.val, admin: adminToken() }); toast(draftRunning ? p.name + ' is in the player pool' : +pc.dataset.val ? p.name + ' checked in' : p.name + ' un-checked'); await refresh(); }
      catch (e) { toast(e.message, true); }
    };
    rows.appendChild(tr);
  });
  // the player's own check-in
  const ciGo = document.getElementById('ciGo');
  if (ciGo) ciGo.onclick = async () => {
    try { await api('/api/t/' + T.id + '/checkin_player', { value: 1 }); toast('Checked in'); await refresh(); }
    catch (e) { toast(e.message, true); }
  };
  const ciUndo = document.getElementById('ciUndo');
  if (ciUndo) ciUndo.onclick = async () => {
    try { await api('/api/t/' + T.id + '/checkin_player', { value: 0 }); toast('Check-in undone'); await refresh(); }
    catch (e) { toast(e.message, true); }
  };

  wireSeedPanel();   // no-op unless seedPanelHTML rendered above

  // restore + track signup form values across re-renders
  const bindKeep = (id, key) => {
    const inp = document.getElementById(id);
    if (!inp) return;
    inp.value = F.signup[key] || '';
    inp.oninput = () => { F.signup[key] = inp.value; };
  };
  bindKeep('sName', 'name'); bindKeep('sRating', 'rating');
  const sn = document.getElementById('sName');
  if (sn && !sn.value && me()) { sn.value = me(); F.signup.name = me(); }

  // team registration form: preserve values + submit
  const rTeam = document.getElementById('rTeam');
  if (rTeam) {
    rTeam.value = F.reg.team || '';
    rTeam.oninput = () => { F.reg.team = rTeam.value; };
    document.querySelectorAll('.regName').forEach(inp => {
      const i = parseInt(inp.dataset.i, 10);
      if (!F.reg.p[i]) F.reg.p[i] = { n: '', r: '' };
      if (i === 0 && !F.reg.p[0].n && me()) F.reg.p[0].n = me();
      inp.value = F.reg.p[i].n;
      inp.oninput = () => { F.reg.p[i].n = inp.value; };
    });
    document.querySelectorAll('.regRating').forEach(inp => {
      const i = parseInt(inp.dataset.i, 10);
      if (!F.reg.p[i]) F.reg.p[i] = { n: '', r: '' };
      inp.value = F.reg.p[i].r;
      inp.oninput = () => { F.reg.p[i].r = inp.value; };
    });
    document.getElementById('rGo').onclick = async () => {
      const teamName = rTeam.value.trim();
      if (!teamName) return toast('Enter a team name', true);
      const players = [];
      for (let i = 0; i < T.teamSize; i++) {
        const n = (F.reg.p[i] && F.reg.p[i].n || '').trim();
        const r = F.reg.p[i] && F.reg.p[i].r;
        if (!n) return toast('Enter all ' + T.teamSize + ' player names', true);
        if (r === '' || r == null) return toast('Enter a rating for ' + n, true);
        players.push({ name: n, rating: r });
      }
      try {
        await api('/api/t/' + T.id + '/signup_team', { teamName, players });
        F.reg = { team: '', p: [] };
        toast('Team "' + teamName + '" registered');
        await refresh();
      } catch (e) { toast(e.message, true); }
    };
  }

  const sLogin = document.getElementById('sLogin');
  if (sLogin) sLogin.onclick = requireLoginThen;

  // organizer tools: verified lookup -> add / invite; requests; uninvite
  const ogLookup = document.getElementById('ogLookup');
  if (ogLookup) ogLookup.onclick = async () => {
    const name = document.getElementById('ogName').value.trim();
    if (!name) return toast('Enter a FAF name or FAF id', true);
    const box = document.getElementById('ogResult');
    box.innerHTML = '<span class="muted small">Looking up\u2026</span>';
    try {
      const r = await api('/api/t/' + T.id + '/faf_lookup', { name, admin: adminToken() });
      const needManualRating = !T.ratingType || T.ratingType === 'none';
      box.innerHTML = '<div class="sa-req"><div class="sa-req-main"><div class="sa-req-name">' + esc(r.name) + ' <span class="muted mono small">id ' + esc(r.fafId) + '</span></div>' +
        '<div class="muted small">' + (r.rating != null ? 'Rating (' + esc(T.ratingType || 'global') + '): ' + r.rating : 'No fetched rating') + (r.globalRating != null && T.ratingType !== 'global' ? ' \u00b7 global: ' + r.globalRating : '') + '</div></div>' +
        '<div class="sa-req-act">' + (needManualRating ? '<input type="number" id="ogRating" min="0" max="4000" placeholder="rating" style="width:90px">' : '') +
        (T.signupMode === 'invite' ? '<button class="btn amber small" id="ogInvite">Invite</button>' : '') +
        '<button class="btn primary small" id="ogAdd">Add to tournament</button></div></div>';
      const doCall = async (path, extra) => {
        try { await api('/api/t/' + T.id + '/' + path, Object.assign({ name: r.name, admin: adminToken() }, extra || {})); toast('Done'); await refresh(); }
        catch (e) { toast(e.message, true); }
      };
      const inv = document.getElementById('ogInvite'); if (inv) inv.onclick = () => doCall('invite_player');
      const add = document.getElementById('ogAdd'); if (add) add.onclick = () => {
        const rEl = document.getElementById('ogRating');
        doCall('org_add_player', rEl ? { rating: rEl.value } : {});
      };
    } catch (e) { box.innerHTML = ''; toast(e.message, true); }
  };
  const sdi = document.getElementById('sDeclineInv');
  if (sdi) sdi.onclick = async () => {
    if (!confirm('Decline the invite to this tournament?')) return;
    try { await api('/api/t/' + T.id + '/decline_invite', {}); toast('Invite declined'); await refresh(); }
    catch (e) { toast(e.message, true); }
  };
  el.querySelectorAll('[data-uninvite]').forEach(b => b.onclick = async () => {
    try { await api('/api/t/' + T.id + '/uninvite_player', { fafId: b.dataset.uninvite, admin: adminToken() }); toast('Uninvited'); await refresh(); }
    catch (e) { toast(e.message, true); }
  });
  el.querySelectorAll('[data-sapprove]').forEach(b => b.onclick = async () => {
    try { await api('/api/t/' + T.id + '/respond_signup', { playerId: b.dataset.sapprove, accept: 1, admin: adminToken() }); toast('Accepted'); await refresh(); }
    catch (e) { toast(e.message, true); }
  });
  el.querySelectorAll('[data-sdecline]').forEach(b => b.onclick = async () => {
    try { await api('/api/t/' + T.id + '/respond_signup', { playerId: b.dataset.sdecline, accept: 0, admin: adminToken() }); toast('Declined'); await refresh(); }
    catch (e) { toast(e.message, true); }
  });

  const sWithdraw = document.getElementById('sWithdraw');
  if (sWithdraw) sWithdraw.onclick = async () => {
    const pid = T.viewer && T.viewer.signedUpPlayerId;
    if (!pid) return;
    if (!confirm('Withdraw from this tournament?')) return;
    try { await api('/api/t/' + T.id + '/remove', { playerId: pid }); toast('Withdrawn'); await refresh(); }
    catch (e) { toast(e.message, true); }
  };

  // ---- read-only rating check ----
  // Deliberately renders the verdict AND the numbers behind it: "you qualify" alone is not
  // useful to someone who is trying to work out how far off they are.
  const rcBtn = document.getElementById('rcGo');
  if (rcBtn) rcBtn.onclick = async () => {
    const out = document.getElementById('rcOut');
    rcBtn.disabled = true;
    const label = rcBtn.textContent;
    rcBtn.textContent = 'Checking\u2026';
    if (out) { out.hidden = false; out.className = 'rc-out'; out.innerHTML = '<span class="muted small">Asking FAF\u2026</span>'; }
    let r;
    try { r = await api('/api/t/' + T.id + '/check_rating', {}); }
    catch (e) {
      rcBtn.disabled = false; rcBtn.textContent = label;
      if (out) { out.className = 'rc-out bad'; out.innerHTML = esc(e.message); }
      return;
    }
    rcBtn.disabled = false; rcBtn.textContent = label;
    if (!out) return;

    if (!r.rated) { out.className = 'rc-out'; out.innerHTML = esc(r.message || 'This tournament does not use FAF ratings.'); return; }
    if (r.rating == null) { out.className = 'rc-out warn'; out.innerHTML = esc(r.message || 'No rating found.'); return; }

    const board = r.ratingType === 'rc' ? 'RC' : r.ratingType;
    const asOf = r.asOf ? ' as of <strong>' + esc(fmtDate(r.asOf)) + '</strong>' : ' (current)';
    const bits = ['<div class="rc-num">Your <strong>' + esc(board) + '</strong> rating' + asOf + ': <strong>' + r.rating + '</strong></div>'];
    if (r.capped != null) bits.push('<div class="muted small">This tournament caps ratings, so you would be seeded as ' + r.capped + '.</div>');

    const range = (r.min != null && r.max != null) ? r.min + '\u2013' + r.max
      : r.min != null ? r.min + ' or higher'
      : r.max != null ? 'up to ' + r.max : null;
    if (range) bits.push('<div class="muted small">This tournament asks for <strong>' + esc(range) + '</strong>.</div>');

    let cls = 'rc-out good', verdict;
    if (r.banned) { cls = 'rc-out bad'; verdict = esc(r.banned); }
    else if (r.eligible === false) { cls = 'rc-out bad'; verdict = esc(r.message); }
    else if (r.alreadyIn) verdict = 'You qualify \u2014 and you are already signed up.';
    else if (r.exempt && range) verdict = 'You are invited, so the rating range does not apply to you. You can sign up.';
    else verdict = range ? 'You qualify \u2014 you can sign up here.' : 'Nothing is stopping you signing up here.';

    out.className = cls;
    out.innerHTML = '<div class="rc-verdict">' + verdict + '</div>' + bits.join('');
    // your own rating joins the look-up list below (decision 75); signed up, the tournament's own
    // number counts, as in the team sums
    const myFid = fafAuth.user && fafAuth.user.fafId;
    if (myFid && ratingLookupOn()) {
      const mine = viewerSignedUp() ? T.players.find(pl => pl.id === T.viewer.signedUpPlayerId && !pl.pending) : null;
      const myTeam = mine && mine.teamId ? (T.teams || []).find(x => x.id === mine.teamId) : null;
      rlookAdd({ fafId: myFid, name: me(), you: 1, signedUp: mine ? 1 : 0,
        team: myTeam ? myTeam.name : (mine && T.formation === 'premade' && mine.teamName) || null,
        rating: mine ? (mine.ratingActual != null ? mine.ratingActual : mine.rating) : r.rating,
        counted: mine ? mine.rating : (r.capped != null ? r.capped : r.rating),
        exempt: r.exempt ? 1 : 0,
        fits: (r.min != null && r.rating < r.min) ? 'below' : (r.max != null && r.rating > r.max) ? 'above' : 'ok' });
      paintRatingLookup();
    }
  };
  wireRatingLookup();

  const go = document.getElementById('sGo');
  if (go) go.onclick = async () => {
    const nameEl = document.getElementById('sName'); // only present pre-go-live (no OAuth)
    const rEl = document.getElementById('sRating');  // absent when the rating is auto-fetched
    const body = {
      teamName: document.getElementById('sTeam') ? document.getElementById('sTeam').value : ''
    };
    if (rEl) body.rating = rEl.value;
    if (nameEl) {
      const name = (nameEl.value || '').trim();
      if (!name) return toast('Enter your FAF name', true);
      body.name = name;
    }
    if (rEl && rEl.value === '') return toast('Enter your rating — it is used for balancing and seeding', true);
    // decision 82: a tournament can ask for the Discord name; the server refuses it without one too
    const dcNeed = document.getElementById('sDiscord');
    if (T.requireDiscord && dcNeed && dcNeed.value.trim().length < 2) {
      dcNeed.focus();
      return toast('This tournament needs your Discord username to sign up', true);
    }
    try {
      const dcEl = document.getElementById('sDiscord');
      if (dcEl) {
        const cur = (fafAuth.user && fafAuth.user.discord) || '';
        if (dcEl.value.trim() !== cur) { await api('/api/my/profile', { discord: dcEl.value }); await refreshFafAuth(); }
      }
      await api('/api/t/' + T.id + '/signup', body);
      toast('Signed up — good luck, commander');
      maybeRemindDiscord();
      await refresh();
    } catch (e) { toast(e.message, true); }
  };

  const sDcSave = document.getElementById('sDcSave');
  if (sDcSave) sDcSave.onclick = async () => {
    const v = document.getElementById('sDcAdd').value.trim();
    if (!v) return toast('Enter your Discord username', true);
    try { await api('/api/my/profile', { discord: v }); await refreshFafAuth(); toast('Saved'); await refresh(); }
    catch (e) { toast(e.message, true); }
  };
  const sDcEdit = document.getElementById('sDcEdit');
  if (sDcEdit) sDcEdit.onclick = (e) => { e.preventDefault(); loginFlow(); };
}

function replacePlayer(outP) {
  // Two ways in: someone already on the standby list, or anyone on FAF by name or id. The second
  // exists because the person who can actually play the next match is often not someone who
  // happened to sign up as a reserve - and with an empty standby list this used to be a dead end.
  const pool = T.players.filter(p => !p.teamId && p.id !== outP.id);
  const opts = pool.slice().sort((a, b) => (b.rating || 0) - (a.rating || 0))
    .map(p => `<option value="${p.id}">${esc(p.name)}${p.rating != null ? ' (' + p.rating + ')' : ''}${p.late ? ' \u2014 late signup' : ''}</option>`).join('');
  const manualBoard = !T.ratingType || T.ratingType === 'none';
  // in the playoffs of a Swiss, someone knocked out of the Swiss can take the place instead (decision 114)
  const poSub = T.teamSize === 1 && T.status === 'running' && T.bracketType === 'swiss' && outP.teamId
    && !((T.teams.find(x => x.id === outP.teamId) || {}).eliminated) && !!playoffOpenMatchT(outP.teamId);
  modal(`<h3>Replace ${esc(outP.name)}</h3>
    ${poSub ? `<div class="rp-po"><p class="small" style="margin:0 0 6px">${esc(outP.name)} is in the playoffs. Someone knocked out of the Swiss can take the place there, keeping their own Swiss record.</p>
      <button class="btn primary small" id="rpPo">Replace with someone knocked out of the Swiss</button></div>
      <div class="muted small" style="margin:14px 0 2px">\u2026or take over ${esc(outP.name)}'s spot with someone who is not playing:</div>` : ''}
    <p class="muted small">The replacement takes over ${esc(outP.name)}'s exact spot \u2014 team, seed and every result so far stay with the slot.</p>
    ${pool.length ? `<label>From the standby list</label>
      <div style="display:flex;gap:8px;align-items:center">
        <select id="rpSel" style="flex:1">${opts}</select>
        <button class="btn primary" id="rpGo">Replace</button>
      </div>
      <div class="muted small" style="margin:14px 0 2px">\u2026or bring in someone who is not signed up:</div>`
      : '<p class="muted small" style="margin-top:10px">Nobody is on the standby list, so look the replacement up on FAF.</p>'}
    <label>FAF name or FAF id</label>
    <div style="display:flex;gap:8px;align-items:center">
      <input type="text" id="rpLook" maxlength="40" autocomplete="off" placeholder="exact FAF name, or the account id" style="flex:1">
      <button class="btn" id="rpFind">Look up</button>
    </div>
    <div id="rpFound" style="margin-top:10px"></div>
    <div class="actions"><button class="btn ghost" id="rpCancel">Cancel</button></div>`, root => {
    root.querySelector('#rpCancel').onclick = closeModal;
    const po = root.querySelector('#rpPo');
    if (po) po.onclick = () => { closeModal(); openPlayoffReplace(outP.teamId); };
    const done = async (res) => {
      closeModal();
      toast('Replaced ' + ((res && res.from) || outP.name) + ' with ' + ((res && res.name) || 'the new player'));
      await refresh();
    };

    const go = root.querySelector('#rpGo');
    if (go) go.onclick = async () => {
      try { done(await api('/api/t/' + T.id + '/replace_player', { playerId: outP.id, replacementId: root.querySelector('#rpSel').value, admin: adminToken() })); }
      catch (e) { toast(e.message, true); }
    };

    const box = root.querySelector('#rpFound');
    const look = root.querySelector('#rpLook');
    const find = async () => {
      const q = look.value.trim();
      if (!q) return toast('Enter a FAF name or FAF id', true);
      box.innerHTML = '<span class="muted small">Asking FAF\u2026</span>';
      let r;
      try { r = await api('/api/t/' + T.id + '/faf_lookup', { name: q, admin: adminToken() }); }
      catch (e) { box.innerHTML = ''; return toast(e.message, true); }
      // Say it up front rather than let the swap bounce: somebody already in a slot cannot take
      // another one, and the player being replaced cannot replace themselves.
      const already = T.players.find(p => p.fafId && String(p.fafId) === String(r.fafId));
      const blocked = (already && already.id === outP.id) ? 'That is the player being replaced.'
        : (already && already.teamId) ? r.name + ' is already playing in this tournament.' : '';
      const needRating = r.rating == null && !(already && !already.teamId);
      box.innerHTML = `<div class="sa-req"><div class="sa-req-main">
          <div class="sa-req-name">${esc(r.name)} <span class="muted mono small">id ${esc(r.fafId)}</span>${already && !already.teamId ? ' <span class="idbadge verified">on the standby list</span>' : ''}</div>
          <div class="muted small">${r.rating != null ? 'Rating (' + esc(T.ratingType || 'global') + '): ' + r.rating
            : (manualBoard ? 'This tournament takes ratings by hand.' : 'FAF has no ' + esc(T.ratingType) + ' rating for this player \u2014 enter one.')}</div>
          ${blocked ? '<div class="warn small" style="margin-top:4px">' + esc(blocked) + '</div>' : ''}
        </div>
        <div class="sa-req-act">
          ${needRating && !blocked ? '<input type="number" id="rpRating" min="0" max="4000" placeholder="rating" style="width:90px">' : ''}
          ${blocked ? '' : '<button class="btn primary small" id="rpUse">Replace with ' + esc(r.name) + '</button>'}
        </div></div>`;
      const use = box.querySelector('#rpUse');
      if (use) use.onclick = async () => {
        const body = { playerId: outP.id, lookup: r.fafId, admin: adminToken() };
        const rEl = box.querySelector('#rpRating');
        if (rEl) {
          if (rEl.value === '') return toast('Enter a rating for ' + r.name, true);
          body.rating = rEl.value;
        }
        try { done(await api('/api/t/' + T.id + '/replace_player', body)); }
        catch (e) { toast(e.message, true); }
      };
    };
    root.querySelector('#rpFind').onclick = find;
    look.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); find(); } };
    setTimeout(() => { try { (pool.length ? root.querySelector('#rpSel') : look).focus(); } catch (e) {} }, 0);
  });
}

// Organizer-only: every leaderboard rating for one player. It is INFORMATION, nothing more -
// only the tournament's configured rating decided their entry, their cap and their seed, and the
// modal says so plainly so nobody mistakes a higher board for a problem.
const RAT_BOARDS = [
  ['global', 'Global'], ['1v1', '1v1 / ladder'],
  ['2v2', '2v2 (TMM)'], ['3v3', '3v3 (TMM)'], ['4v4', '4v4 (TMM)']
];
async function showAllRatings(p, refresh) {
  const load = async (root, doRefresh) => {
    const body = root.querySelector('#arBody');
    body.innerHTML = '<div class="empty">Asking FAF\u2026</div>';
    let d;
    try {
      const at = adminToken();
      d = await api('/api/t/' + T.id + '/player_ratings?playerId=' + encodeURIComponent(p.id)
        + (at ? '&admin=' + encodeURIComponent(at) : '') + (doRefresh ? '&refresh=1' : ''));
    } catch (e) { body.innerHTML = '<div class="warn small">' + esc(e.message) + '</div>'; return; }
    if (!d.allRatings || !d.allRatings.boards) {
      body.innerHTML = '<div class="empty">' + esc(d.reason || 'No ratings available for this player.') + '</div>';
      return;
    }
    const b = d.allRatings.boards;
    const counts = d.counts;
    const asOf = d.ratingDate ? fmtDate(new Date(d.ratingDate).toISOString()) : 'their signup time';
    body.innerHTML = `<p class="muted small" style="margin:0 0 10px">As of <strong>${esc(asOf)}</strong>.
        Only <strong>${esc(ratingTypeLabel(counts))}</strong> counted for entry, the rating cap and seeding \u2014
        everything else here is for your information only.</p>
      <table class="ar-table"><thead><tr><th>Leaderboard</th><th>Rating</th><th>Games</th></tr></thead><tbody>
      ${RAT_BOARDS.map(([k, label]) => {
        const row = b[k] || {};
        const isCounted = counts === k;
        return `<tr class="${isCounted ? 'ar-counted' : ''}">
          <td>${esc(label)}${isCounted ? ' <span class="ar-chip">counts</span>' : ''}</td>
          <td class="mono">${row.rating != null ? row.rating : '<span class="muted">\u2014</span>'}</td>
          <td class="mono muted">${row.games != null ? row.games : '\u2014'}</td>
        </tr>`;
      }).join('')}
      </tbody></table>
      ${counts === 'rc' ? '<p class="muted small" style="margin-top:8px">This tournament uses the <strong>RC Rating</strong>, a blend of the 2v2/3v3/4v4/Global boards above rather than any single one.</p>' : ''}
      ${d.capped != null ? '<p class="muted small" style="margin-top:8px">Their ' + esc(ratingTypeLabel(counts)) + ' of <strong>' + d.countsRating + '</strong> is above this tournament\u2019s cap, so it counts as <strong>' + d.capped + '</strong>.</p>' : ''}`;
  };
  modal(`<h3>${esc(p.name)} <span class="muted" style="font-weight:400">\u2014 all ratings</span></h3>
    <div id="arBody"><div class="empty">Asking FAF\u2026</div></div>
    <div class="actions"><button class="btn ghost" id="arRefresh">Re-pull from FAF</button><button class="btn ghost" id="arClose">Close</button></div>`, root => {
    root.querySelector('#arClose').onclick = closeModal;
    root.querySelector('#arRefresh').onclick = () => load(root, true);
    load(root, !!refresh);
  }, { mid: true });
}

// "Remove" alone was a revolving door: the player just signed up again. This bans them from THIS
// tournament and, where removal is still allowed, takes them out in the same action - which is
// what an organizer actually means by "kick".
// The ban is written FIRST on purpose: if the removal then fails, they are banned but still
// listed, which an organizer can see and finish by hand. The other order could leave them removed
// and un-banned, i.e. free to walk straight back in.
function banPlayerFromTournament(p) {
  const removable = T.status === 'signup' || ((T.status === 'draft' || T.status === 'drafted') && !p.teamId);
  const today = new Date().toISOString().slice(0, 10);
  modal(`<h3>Ban ${esc(p.name)} from this tournament?</h3>
    <p class="muted small">They won't be able to sign up, be added or be invited to <strong>${esc(T.name)}</strong> again. Other tournaments are unaffected.</p>
    <label>Reason <span class="muted small">(optional, shown to them)</span></label>
    <input type="text" id="bpR" maxlength="300" placeholder="e.g. No show (SNO#8)">
    <label style="margin-top:10px">Ban expires <span class="muted small">(optional \u2014 blank means no expiry)</span></label>
    <input type="date" id="bpE" min="${today}">
    <p class="muted small" style="margin-top:10px">${removable
      ? 'They are signed up, so this will also <strong>remove them</strong> from the tournament.'
      : 'The bracket has started, so they stay in it \u2014 this only stops them entering again. Use Replace on the bracket if you need them out of a match.'}</p>
    <div class="actions"><button class="btn ghost" id="bpCancel">Cancel</button><button class="btn danger" id="bpGo">Ban${removable ? ' and remove' : ''}</button></div>`, root => {
    root.querySelector('#bpCancel').onclick = closeModal;
    root.querySelector('#bpGo').onclick = async () => {
      const reason = root.querySelector('#bpR').value;
      const expires = root.querySelector('#bpE').value || null;
      try {
        await api('/api/t/' + T.id + '/ban_set', { fafId: p.fafId, name: p.name, reason, expires, admin: adminToken() });
      } catch (e) { toast(e.message, true); return; }
      if (removable) {
        try { await api('/api/t/' + T.id + '/remove', { playerId: p.id, admin: adminToken() }); }
        catch (e) { toast('Banned, but removing them failed: ' + e.message, true); closeModal(); await refresh(); return; }
      }
      toast(removable ? 'Banned and removed' : 'Banned from this tournament');
      closeModal();
      await refresh();
    };
  }, { mid: true });
}

function editPlayer(p) {
  const canEditRating = !T.ratingType || T.ratingType === 'none';
  modal(`
    <h3>Edit player</h3>
    <p class="muted small">Names come from FAF and can't be changed. You can attach a note (shown in brackets after the name)${canEditRating ? ' and adjust the rating' : ''}.</p>
    <label>Note <span class="muted small">(optional, e.g. "sub for X" or "streamer")</span></label>
    <input type="text" id="epNote" maxlength="40" value="${esc(p.note || '')}" autocomplete="off">
    ${(T.formation === 'premade' && T.teamSize > 1 && T.status === 'signup')
      ? '<label>Team name <span class="muted small">(groups players with the same name; empty = substitute)</span></label><input type="text" id="epTeam" maxlength="30" value="' + esc((p.teamName || '').trim()) + '" autocomplete="off">'
      : ''}
    ${canEditRating
      ? '<label>Rating</label><input type="number" id="epRating" min="0" max="4000" value="' + (p.rating != null ? p.rating : '') + '" autocomplete="off">'
      : '<p class="muted small">Rating: <strong>' + (p.rating != null ? p.rating : '\u2014') + '</strong> \u2014 fetched from FAF, not editable.</p>'}
    <div class="actions">
      <button class="btn ghost" id="epCancel">Cancel</button>
      <button class="btn primary" id="epGo">Save</button>
    </div>`, root => {
    root.querySelector('#epCancel').onclick = closeModal;
    root.querySelector('#epGo').onclick = async () => {
      try {
        const body = { playerId: p.id, note: root.querySelector('#epNote').value, admin: adminToken() };
        const rEl = root.querySelector('#epRating');
        if (rEl) body.rating = rEl.value;
        const tEl = root.querySelector('#epTeam');
        if (tEl) body.teamName = tEl.value.trim();
        await api('/api/t/' + T.id + '/edit_player', body);
        closeModal();
        toast('Player updated');
        await refresh();
      } catch (e) { toast(e.message, true); }
    };
  });
}

// ----- teams / draft -----

function localDatetimeValue(ms) {
  const d = new Date(ms), p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}

let _faSort = 'rating';   // free-agent list sort: rating | name | new

function drawOpenTeams(el) {
  const admin = viewerIsOrganizer();
  const myPid = T.viewer && T.viewer.signedUpPlayerId;
  const myPlayer = myPid ? T.players.find(p => p.id === myPid) : null;
  const myTeam = myPlayer && myPlayer.teamId ? T.teams.find(x => x.id === myPlayer.teamId) : null;
  const size = T.teamSize;
  let html = '';

  // ---- viewer's own status / actions ----
  if (!viewerLoggedIn() && fafAuth.enabled) {
    html += `<div class="panel section"><h2>Teams</h2>
      <p class="muted small">Log in with FAF and sign up (Players tab) to create or join a team.</p>
      <button class="btn faf" id="otLogin" style="max-width:280px">Log in with FAF</button></div>`;
  } else if (!myPlayer && admin) {
    // an organizer who does not play (decision 127): how they make the teams themselves
    html += `<div class="panel section"><h2>Making the teams</h2>
      <p class="muted small">Players make their own teams here. You can make them too: add players on the <a href="#" data-goto="players">Players</a> tab (they show up under Free agents below), then <strong>+ New team from a free agent</strong> makes one of them a captain, and <strong>assign\u2192</strong> puts the others in.</p></div>`;
  } else if (!myPlayer) {
    html += `<div class="panel section"><h2>Teams</h2>
      <p class="muted small">Sign up first on the <a href="#" data-goto="players">Players</a> tab, then come back to create or join a team.</p></div>`;
  } else if (myPlayer.pending) {
    html += `<div class="panel section"><h2>Teams</h2>
      <p class="muted small">Your signup has not been accepted yet. Once an organizer accepts it, you can create or join a team here.</p></div>`;
  } else if (myTeam) {
    const mates = myTeam.playerIds.map(pid => T.players.find(p => p.id === pid)).filter(Boolean);
    const isCap = myTeam.captainId === myPlayer.id;
    const full = myTeam.playerIds.length >= size;
    html += `<div class="panel section"><h2>Your team: ${esc(myTeam.name)} ${full ? '<span class="idbadge verified">full</span>' : '<span class="idbadge late">' + myTeam.playerIds.length + '/' + size + '</span>'}</h2>
      <div class="teammates">${mates.map(m => `<div class="teammate">${esc(m.name)}${m.id === myTeam.captainId ? ' <span class="cap-tag">captain</span>' : ''}${m.rating != null ? ' <span class="muted mono">' + m.rating + '</span>' : ''}${m.discord ? ' <span class="dctag" title="Discord">\uD83D\uDCAC ' + esc(m.discord) + '</span>' : ''}</div>`).join('')}</div>
      ${full ? `<div style="margin-top:10px">${myTeam.checkedIn ? '<span class="idbadge verified">Checked in \u2713</span> <button class="btn ghost small" id="otUncheck" style="margin-left:6px">Undo check-in</button>' : '<button class="btn primary small" id="otCheckin">Check in</button> <span class="muted small" style="margin-left:8px">Any team member can check in.</span>'}</div>` : ''}
      <div style="margin-top:12px">
        <button class="btn ghost small" id="otLeave">Leave team</button>
        ${isCap && !myTeam.captainRenamed ? '<button class="btn ghost small" id="otRename" style="margin-left:6px">Rename</button>' : ''}
        ${isCap ? '<button class="btn danger small" id="otDisband" style="margin-left:6px">Disband team</button>' : ''}
      </div>
      ${isCap && !full && (myTeam.invites || []).length ? `<div style="margin-top:12px"><div class="ic-label">Invites sent (${myTeam.invites.length})</div><div class="tc-requests">${myTeam.invites.map(iv => `<div class="tc-req"><span>${esc(iv.name)} <span class="muted small">\u2014 waiting for a reply</span></span><span class="tc-req-btns"><button class="btn ghost small" data-cancel-invite="${iv.playerId}">Cancel</button></span></div>`).join('')}</div></div>` : ''}
      </div>`;
  } else {
    // signed up, no team: show any invites received, then create-or-join
    const myInvites = T.teams.filter(tm => (tm.invites || []).some(iv => iv.playerId === myPlayer.id) && tm.playerIds.length < size);
    if (myInvites.length) {
      html += `<div class="panel section" style="border-left:3px solid var(--amber)"><h2>Invites to join a team <span class="h2-strong">(${myInvites.length})</span></h2>
        <div class="tc-requests">${myInvites.map(tm => {
          const sum = (tm.playerIds.map(pid => T.players.find(p => p.id === pid)).filter(Boolean)).reduce((a, m) => a + (m.rating || 0), 0);
          return `<div class="tc-req"><span><strong>${esc(tm.name)}</strong> <span class="muted small">${tm.playerIds.length}/${size}${T.maxTeamRating != null ? ' · rating ' + sum + '/' + T.maxTeamRating : ''}</span> invited you</span>
            <span class="tc-req-btns"><button class="btn primary small" data-accept-invite="${tm.id}">Accept</button> <button class="btn ghost small" data-decline-invite="${tm.id}">Decline</button></span></div>`;
        }).join('')}</div></div>`;
    }
    html += `<div class="panel section"><h2>Create a team</h2>
      <div class="row" style="gap:8px;max-width:420px">
        <input type="text" id="otNewName" maxlength="30" placeholder="Team name" autocomplete="off" style="flex:1">
        <button class="btn primary" id="otCreate">Create</button>
      </div>
      <p class="muted small" style="margin-top:8px">You'll be captain. Teams need ${size} players to enter the bracket. Once you have a team, invite players from the pool or approve requests to join.</p></div>`;
  }

  // ---- check-in deadline (status only; the organizer sets it on the Admin tab) ----
  const canJoin = myPlayer && !myTeam && !myPlayer.pending;   // a signup request waits to be accepted first
  if (T.checkInDeadline) {
    const dl = new Date(T.checkInDeadline);
    const passed = Date.now() > T.checkInDeadline;
    html += `<div class="panel section"><h2>Check-in</h2>`;
    html += `<p class="${passed ? 'warn' : 'muted'} small">Deadline: <strong>${esc(fmtDateTime(dl.toISOString()))}</strong>${passed ? ' \u2014 passed' : ''}. Any member of a full team can check it in.</p>`;
    html += '</div>';
  }

  // ---- teams: participants / waiting list / forming ----
  const cap = T.maxTeams > 0 ? T.maxTeams : 0;
  const unitWord = size === 1 ? 'players' : 'teams';
  const minMaxNote = (T.minTeams || cap)
    ? '<p class="muted small" style="margin:-4px 0 10px">'
      + (T.minTeams ? 'Minimum ' + T.minTeams + ' ' + unitWord + (cap ? ', maximum ' + cap : '') : 'Maximum ' + cap + ' ' + unitWord)
      + ' \u2014 minimum is a target; the organizer decides whether to start or abandon.</p>'
    : '';
  const fullTeams = T.teams.filter(x => x.playerIds.length >= size);
  const useCheckin = !!T.checkInDeadline || fullTeams.some(x => x.checkedIn);
  // WHO IS IN is first come first served: checked-in teams first (when check-in is in use), then
  // by when the team completed. Rating decides SEEDING, never who makes the cut - sorting the cut
  // by rating meant a newly-finished high-rated team bumped an existing one off the list.
  // This mirrors finalizeOpenTeams exactly, so the display can't disagree with what start does.
  const seeded = fullTeams.some(x => x.seed);
  const entryKey = tm => (tm.entryKey != null ? tm.entryKey : (tm.createdAt || 0));
  // Check-in deliberately does NOT reorder this list. Checking in is a confirmation that you are
  // there, not a way to jump the queue: a waiting team that checks in used to leapfrog every
  // participant who hadn't yet, which silently undid an organizer's swap. Check-in only decides
  // who is dropped when the tournament is launched.
  const orderedFull = fullTeams.slice().sort((a, b) => {
    if (seeded) return (a.seed || 9999) - (b.seed || 9999);
    return entryKey(a) - entryKey(b);
  });
  const participants = cap ? orderedFull.slice(0, cap) : orderedFull;
  const waitlist = cap ? orderedFull.slice(cap) : [];
  // Projected seed is the rating rank AMONG THOSE ACTUALLY ENTERING, so it matches the bracket.
  const seedFor = {};
  if (seeded) { orderedFull.forEach(tm => { seedFor[tm.id] = tm.seed; }); }
  else {
    participants.slice().sort((a, b) => teamRating(b) - teamRating(a))
      .forEach((tm, i) => { seedFor[tm.id] = i + 1; });
  }
  const forming = T.teams.filter(x => x.playerIds.length < size).slice().sort((a, b) => teamRating(b) - teamRating(a));

  const teamCard = (tm) => {
    const mems = tm.playerIds.map(pid => T.players.find(p => p.id === pid)).filter(Boolean);
    const full = tm.playerIds.length >= size;
    const openSlots = size - tm.playerIds.length;
    const seedBadge = (full && seedFor[tm.id]) ? `<span class="tc-seed" title="${seeded ? 'Seed' : 'Projected seed (by rating)'}">#${seedFor[tm.id]}</span> ` : '';
    return `<div class="teamcard ${full ? 'full' : 'open'}">
      <div class="tc-head"><span class="tc-name">${seedBadge}${esc(tm.name)}</span><span class="tc-counts">${T.maxTeamRating != null ? (() => { const sum = mems.reduce((a, m) => a + (m.rating || 0), 0); return '<span class="tc-count' + (sum > T.maxTeamRating ? ' over' : '') + '" title="Combined rating / maximum">' + sum + '/' + T.maxTeamRating + '</span>'; })() : (() => { const sum = mems.reduce((a, m) => a + (m.rating || 0), 0); return '<span class="tc-count" title="Combined rating">' + sum + '</span>'; })()}<span class="tc-count ${full ? 'ok' : ''}" title="Players / team size">${tm.playerIds.length}/${size}</span></span></div>
      <div class="tc-members">${mems.map(m => `<div>${esc(m.name)}${m.rating != null ? ' <span class="muted mono">' + m.rating + '</span>' : ''}${m.id === tm.captainId ? ' <span class="cap-tag">C</span>' : ''}${m.discord ? ' <span class="dctag" title="Discord">\uD83D\uDCAC ' + esc(m.discord) + '</span>' : ''}</div>`).join('')}</div>
      ${full ? `<div class="tc-checkin">${tm.checkedIn ? '<span class="idbadge verified">checked in</span>' : '<span class="idbadge late">not checked in</span>'}</div>` : ''}
      ${canJoin && !full ? ((tm.joinRequests || []).some(r => r.playerId === myPlayer.id)
        ? `<div class="tc-pending"><span class="muted small">Request pending</span> <button class="btn ghost small" data-cancel-join="${tm.id}">Cancel</button></div>`
        : `<button class="btn amber small tc-join" data-request-join="${tm.id}">Request to join (${openSlots} open)</button>`) : ''}
      ${(((myPlayer && tm.captainId === myPlayer.id) || admin) && (tm.joinRequests || []).length) ? `<div class="tc-requests">${tm.joinRequests.map(r => `<div class="tc-req"><span>${esc(r.name)} wants to join</span><span class="tc-req-btns"><button class="btn primary small" data-approve="${tm.id}:${r.playerId}">Accept</button> <button class="btn ghost small" data-decline="${tm.id}:${r.playerId}">Decline</button></span></div>`).join('')}</div>` : ''}
      ${((admin || (myPlayer && tm.captainId === myPlayer.id)) && tm.playerIds.length > 1)
        ? `<div class="tc-cap"><button class="btn ghost small" data-setcap="${tm.id}">Change captain</button></div>` : ''}
      ${admin ? `<div class="tc-admin">${full ? `<button class="btn ghost small" data-checkin="${tm.id}" data-val="${tm.checkedIn ? 0 : 1}">${tm.checkedIn ? 'Un-check' : 'Check in'}</button>` : ''}<button class="btn ghost small" data-arename="${tm.id}">Rename</button><button class="btn danger small" data-adisband="${tm.id}">Disband</button></div>` : ''}
    </div>`;
  };

  if (!T.teams.length) {
    html += '<div class="panel section"><h2>Teams</h2><div class="empty">No teams yet. ' + (admin ? 'Make one from a free agent below, or let the players make theirs.' : 'Be the first to create one.') + '</div></div>';
    html += '<!--FREEAGENTS-->';
  } else {
    html += `<div class="panel section"><h2>Participants <span class="h2-strong">(${participants.length}${cap ? ' of ' + cap : ''}${T.minTeams ? ', min ' + T.minTeams : ''})</span></h2>${minMaxNote}`;
    html += participants.length ? `<p class="muted small" style="margin:-4px 0 10px">Places are <strong>first come, first served</strong> \u2014 by when a team filled up.${cap ? ' <strong>Sign up even if it looks full:</strong> anyone beyond the cap joins the waiting list, and teams that drop out or fail to check in are replaced from it, so waiting teams regularly get in.' : ''} The <span class="tc-seed" style="margin:0">#</span> is each team's ${seeded ? 'seed' : 'projected seed (by combined rating) — final seeds are set when the organizer locks teams'}.</p>` : '';
    html += participants.length ? '<div class="teamgrid">' + participants.map(teamCard).join('') + '</div>' : '<div class="empty">No full teams yet.</div>';
    html += '</div>';
    if (waitlist.length) {
      html += `<div class="panel section"><h2>Waiting list <span class="h2-strong">(${waitlist.length})</span></h2>
        <p class="muted small" style="margin-bottom:8px">Beyond the ${cap}-team cap, in the order they filled up. A waiting team can still check in \u2014 that keeps its place in the queue rather than moving it up. If a participant drops or misses check-in, the next waiting team takes the free slot when you start.${admin ? ' As organizer you can swap one in directly.' : ''}</p>
        <div class="teamgrid">${waitlist.map(tm => teamCard(tm) + (admin && participants.length
          ? `<div class="wl-swap"><button class="btn ghost small" data-swapin="${tm.id}">Swap in\u2026</button></div>`
          : '')).join('')}</div></div>`;
    }
    html += '<!--FREEAGENTS-->';
    if (forming.length) {
      html += `<div class="panel section"><h2>Forming <span class="h2-strong">(${forming.length})</span></h2>
        <p class="muted small" style="margin-bottom:8px">Not full yet — need ${size} players to enter.</p>
        <div class="teamgrid">${forming.map(teamCard).join('')}</div></div>`;
    }
  }

  // ---- free agents (players not on a team) ----
  // Kept prominent and explicitly sorted: these are the people captains are recruiting, so they
  // get a real card grid with a sort control rather than a wrapped list of chips. A signup request
  // not accepted yet is not a free agent (decision 127): it waits on the Players tab.
  const unteamed = T.players.filter(p => !p.teamId && !p.pending);
  // the viewer can invite if they captain a team that still has room (or is an organizer)
  const myCapTeam = (myTeam && myPlayer && myTeam.captainId === myPlayer.id && myTeam.playerIds.length < size) ? myTeam : null;
  let freeAgentsHtml = '';
  if (unteamed.length) {
    const mode = _faSort || 'rating';
    const sorted = unteamed.slice().sort((a, b) => {
      if (mode === 'name') return String(a.name || '').localeCompare(String(b.name || ''));
      if (mode === 'new') return (b.joinedAt || 0) - (a.joinedAt || 0);
      const ar = a.rating, br = b.rating;
      if (ar == null && br == null) return 0;
      if (ar == null) return 1; if (br == null) return -1; return br - ar;
    });
    const rated = unteamed.filter(p => p.rating != null);
    const avg = rated.length ? Math.round(rated.reduce((s2, p) => s2 + p.rating, 0) / rated.length) : null;
    const sortBtn = (v, lbl) => `<button class="btn ghost small fa-sort${mode === v ? ' on' : ''}" data-fasort="${v}">${lbl}</button>`;
    freeAgentsHtml = `<div class="panel section fa-panel"><div class="row" style="justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
        <h2 style="margin:0">Free agents <span class="h2-strong">(${unteamed.length})</span></h2>
        <div class="row" style="gap:6px">${sortBtn('rating', 'Rating')}${sortBtn('name', 'Name')}${sortBtn('new', 'Newest')}</div>
      </div>
      <p class="muted small" style="margin:6px 0 10px">Looking for a team${avg != null ? ' \u00b7 average rating ' + avg : ''}.${myCapTeam ? ' You captain a team with room \u2014 invite someone below.' : ''}</p>
      <div class="fa-grid">${sorted.map(p => {
        const verified = p.fafId ? ' <span class="idbadge verified">\u2713</span>' : '';
        const invitedByMine = myCapTeam && (myCapTeam.invites || []).some(iv => iv.playerId === p.id);
        const inviteBtn = myCapTeam ? (invitedByMine
            ? '<button class="btn ghost small" data-cancel-invite="' + p.id + '">Cancel invite</button>'
            : '<button class="btn amber small" data-invite="' + p.id + '">Invite</button>')
          : '';
        const assignBtn = admin ? '<a href="#" class="assign-hint" data-assign="' + p.id + '">assign\u2192</a>' : '';
        return `<div class="fa-card">
          <div class="fa-top"><span class="fa-name">${esc(p.name)}${verified}</span><span class="fa-rating mono">${p.rating != null ? p.rating : '\u2014'}</span></div>
          ${(inviteBtn || assignBtn) ? '<div class="fa-actions">' + inviteBtn + assignBtn + '</div>' : ''}
        </div>`;
      }).join('')}</div>
      ${admin ? '<p class="muted small" style="margin-top:10px">\u201cAssign\u201d puts a player straight onto a team. \u201cInvite\u201d asks them to join your own team.</p><button class="btn ghost small" id="otOrgCreate">+ New team from a free agent</button>' : ''}</div>`;
  }

  // ---- organizer: form teams / divisions ----
  if (admin) {
    const fullCount = fullTeams.length;
    const ci = fullTeams.filter(x => x.checkedIn).length;
    html += `<div class="panel section"><h2>Start</h2>
      <p class="muted small">${fullCount} full team${fullCount === 1 ? '' : 's'}${useCheckin ? ', ' + ci + ' checked in' : ''}. ${cap ? 'Up to ' + cap + ' enter as participants (signup order)' + (useCheckin ? ', minus anyone who has not checked in by the time you start' : '') + '; the rest' : 'Incomplete teams and extras'} become reserves you can sub in later.</p>
      <button class="btn amber" id="otFormTeams">Close signups &amp; lock teams</button></div>`;
  }

  html = html.replace('<!--FREEAGENTS-->', freeAgentsHtml || '');
  el.innerHTML = html || '<div class="panel"><div class="empty">Nothing here yet.</div></div>';

  // ---- wire everything ----
  el.querySelectorAll('[data-fasort]').forEach(b => b.onclick = () => { _faSort = b.dataset.fasort; drawTournament(); });
  el.querySelectorAll('[data-goto]').forEach(a => a.onclick = e => { e.preventDefault(); currentTab = a.dataset.goto; syncTabURL(); drawTournament(); });
  const otLogin = document.getElementById('otLogin'); if (otLogin) otLogin.onclick = requireLoginThen;

  const call = async (path, body, okMsg) => {
    try { await api('/api/t/' + T.id + path, body); if (okMsg) toast(okMsg); await refresh(); }
    catch (e) { toast(e.message, true); }
  };

  const otCreate = document.getElementById('otCreate');
  if (otCreate) otCreate.onclick = () => {
    const name = (document.getElementById('otNewName').value || '').trim();
    if (!name) return toast('Enter a team name', true);
    call('/create_team', { name }, 'Team created');
  };
  const otLeave = document.getElementById('otLeave');
  if (otLeave) otLeave.onclick = () => { if (confirm('Leave your team?')) call('/leave_team', {}, 'Left team'); };
  const otDisband = document.getElementById('otDisband');
  if (otDisband) otDisband.onclick = () => { if (confirm('Disband your team? Everyone goes back to the pool.')) call('/disband_team', { teamId: myTeam.id }, 'Team disbanded'); };
  const otRename = document.getElementById('otRename');
  if (otRename) otRename.onclick = () => {
    const name = prompt('New team name:', myTeam.name);
    if (name && name.trim()) call('/rename_team', { teamId: myTeam.id, name: name.trim(), admin: adminToken() }, 'Renamed');
  };
  // Organizer: swap a waiting team in for one that is currently entering.
  // Hand the captaincy to another member. Real transfer: captain rights everywhere (invites,
  // approvals, veto actions, score reporting, the captains chat room) read team.captainId.
  el.querySelectorAll('[data-setcap]').forEach(b => b.onclick = () => {
    const tm = T.teams.find(x => x.id === b.dataset.setcap);
    if (!tm) return;
    const mems = (tm.playerIds || []).map(pid => T.players.find(p => p.id === pid)).filter(Boolean);
    const others = mems.filter(p => p.id !== tm.captainId);
    if (!others.length) return toast('No one else on this team', true);
    const curName = (mems.find(p => p.id === tm.captainId) || {}).name || '\u2014';
    modal(`<h3>Change captain of ${esc(tm.name)}</h3>
      <p class="muted small">Current captain: <strong>${esc(curName)}</strong>. The new captain takes over invites, approvals, map and faction vetoes, score reporting and the captains chat straight away.</p>
      <label>New captain</label>
      <select id="scWho">${others.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select>
      <div class="actions"><button class="btn ghost" id="scCancel">Cancel</button><button class="btn primary" id="scGo">Make captain</button></div>`, root => {
      root.querySelector('#scCancel').onclick = closeModal;
      root.querySelector('#scGo').onclick = async () => {
        try {
          await api('/api/t/' + T.id + '/set_captain', { teamId: tm.id, playerId: root.querySelector('#scWho').value, admin: adminToken() });
          closeModal(); toast('Captain changed'); await refresh();
        } catch (e) { toast(e.message, true); }
      };
    });
  });

  el.querySelectorAll('[data-swapin]').forEach(b => b.onclick = () => {
    const inTeam = T.teams.find(x => x.id === b.dataset.swapin);
    if (!inTeam) return;
    const opts = participants.map(tm => `<option value="${esc(tm.id)}">${esc(tm.name)}</option>`).join('');
    modal(`<h3>Swap in ${esc(inTeam.name)}</h3>
      <p class="muted small">Pick the team it replaces. That team moves to the waiting list; everyone else keeps their place. Swapping the two back undoes it.</p>
      <label>Team to move out</label>
      <select id="swOut">${opts}</select>
      <div class="actions"><button class="btn ghost" id="swCancel">Cancel</button><button class="btn primary" id="swGo">Swap</button></div>`, root => {
      root.querySelector('#swCancel').onclick = closeModal;
      root.querySelector('#swGo').onclick = async () => {
        try {
          await api('/api/t/' + T.id + '/swap_team', { inId: inTeam.id, outId: root.querySelector('#swOut').value, admin: adminToken() });
          closeModal(); toast('Swapped'); await refresh();
        } catch (e) { toast(e.message, true); }
      };
    });
  });

  el.querySelectorAll('[data-request-join]').forEach(b => b.onclick = () => call('/request_join', { teamId: b.dataset.requestJoin }, 'Request sent — the captain will approve it'));
  el.querySelectorAll('[data-cancel-join]').forEach(b => b.onclick = () => call('/cancel_join', { teamId: b.dataset.cancelJoin }, 'Request withdrawn'));
  el.querySelectorAll('[data-invite]').forEach(b => b.onclick = () => call('/invite_to_team', { teamId: myCapTeam.id, playerId: b.dataset.invite }, 'Invite sent'));
  el.querySelectorAll('[data-cancel-invite]').forEach(b => b.onclick = () => call('/cancel_invite', { teamId: myCapTeam.id, playerId: b.dataset.cancelInvite }, 'Invite cancelled'));
  el.querySelectorAll('[data-accept-invite]').forEach(b => b.onclick = () => call('/respond_invite', { teamId: b.dataset.acceptInvite, accept: 1 }, 'Joined the team'));
  el.querySelectorAll('[data-decline-invite]').forEach(b => b.onclick = () => call('/respond_invite', { teamId: b.dataset.declineInvite, accept: 0 }, 'Invite declined'));
  el.querySelectorAll('[data-approve]').forEach(b => b.onclick = () => { const [teamId, playerId] = b.dataset.approve.split(':'); call('/respond_join', { teamId, playerId, accept: 1 }, 'Added to your team'); });
  el.querySelectorAll('[data-decline]').forEach(b => b.onclick = () => { const [teamId, playerId] = b.dataset.decline.split(':'); call('/respond_join', { teamId, playerId, accept: 0 }, 'Declined'); });
  el.querySelectorAll('[data-adisband]').forEach(b => b.onclick = () => { if (confirm('Disband this team?')) call('/disband_team', { teamId: b.dataset.adisband }, 'Team disbanded'); });
  el.querySelectorAll('[data-arename]').forEach(b => b.onclick = () => {
    const tm = T.teams.find(x => x.id === b.dataset.arename);
    const name = prompt('New team name:', tm ? tm.name : '');
    if (name && name.trim()) call('/rename_team', { teamId: b.dataset.arename, name: name.trim(), admin: adminToken() }, 'Renamed');
  });
  el.querySelectorAll('[data-assign]').forEach(c => c.onclick = () => organizerAssignPlayer(c.dataset.assign));
  const otFormTeams = document.getElementById('otFormTeams');
  if (otFormTeams) otFormTeams.onclick = () => call('/phase', { action: 'form_teams', admin: adminToken() });

  // check-in (member checks in their own full team; organizer toggles any team)
  const otCheckin = document.getElementById('otCheckin');
  if (otCheckin) otCheckin.onclick = () => call('/checkin_team', { value: 1 }, 'Checked in');
  const otUncheck = document.getElementById('otUncheck');
  if (otUncheck) otUncheck.onclick = () => call('/checkin_team', { value: 0 }, 'Check-in undone');
  el.querySelectorAll('[data-checkin]').forEach(b => b.onclick = () => call('/checkin_team', { teamId: b.dataset.checkin, value: +b.dataset.val, admin: adminToken() }, 'Updated'));

  // organizer: build a team around a free agent (#6)
  const otOrgCreate = document.getElementById('otOrgCreate');
  if (otOrgCreate) otOrgCreate.onclick = () => {
    const free = T.players.filter(p => !p.teamId && !p.pending);
    if (!free.length) return toast('No free agents to team up', true);
    modal(`<h3>New team from a free agent</h3>
      <label>Player (becomes captain)</label>
      <select id="ocPlayer">${free.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>
      <label style="margin-top:10px">Team name <span class="muted small">(optional)</span></label>
      <input type="text" id="ocName" maxlength="30" autocomplete="off">
      <div class="actions"><button class="btn ghost" id="ocCancel">Cancel</button><button class="btn primary" id="ocSave">Create</button></div>`, root => {
      root.querySelector('#ocCancel').onclick = closeModal;
      root.querySelector('#ocSave').onclick = async () => {
        const playerId = root.querySelector('#ocPlayer').value;
        const name = root.querySelector('#ocName').value.trim();
        try { await api('/api/t/' + T.id + '/org_create_team', { playerId, name, admin: adminToken() }); closeModal(); toast('Team created'); await refresh(); }
        catch (e) { toast(e.message, true); }
      };
    });
  };
}

// organizer: assign an unteamed player to a team (or create context)
function organizerAssignPlayer(playerId) {
  const size = T.teamSize;
  const teamsWithSpace = T.teams.filter(x => x.playerIds.length < size);
  const p = T.players.find(x => x.id === playerId);
  if (!p) return;
  const opts = teamsWithSpace.map(x => `<option value="${x.id}">${esc(x.name)} (${x.playerIds.length}/${size})</option>`).join('');
  modal(`<h3>Assign ${esc(p.name)}</h3>
    ${teamsWithSpace.length ? `<label>Add to team</label><select id="apSel" style="width:100%">${opts}</select>`
      : '<p class="muted small">No team has a free place yet.</p>'}
    <label style="margin-top:12px">${teamsWithSpace.length ? 'Or start' : 'Start'} a new team with ${esc(p.name)} as captain <span class="muted small">(team name optional)</span></label>
    <div class="row" style="gap:8px"><input type="text" id="apNewName" maxlength="30" autocomplete="off" placeholder="${esc(p.name + '\'s team')}" style="flex:1"><button class="btn ghost" id="apNew">New team</button></div>
    <div class="actions"><button class="btn ghost" id="apCancel">Cancel</button>${teamsWithSpace.length ? '<button class="btn primary" id="apGo">Assign</button>' : ''}</div>`, root => {
    root.querySelector('#apCancel').onclick = closeModal;
    root.querySelector('#apNew').onclick = async () => {
      try {
        await api('/api/t/' + T.id + '/org_create_team', { playerId, name: root.querySelector('#apNewName').value.trim(), admin: adminToken() });
        closeModal(); toast('Team created'); await refresh();
      } catch (e) { toast(e.message, true); }
    };
    const go = root.querySelector('#apGo');
    if (go) go.onclick = async () => {
      try {
        await api('/api/t/' + T.id + '/move_player', { playerId, teamId: root.querySelector('#apSel').value, admin: adminToken() });
        closeModal(); toast('Player assigned'); await refresh();
      } catch (e) { toast(e.message, true); }
    };
  });
}

// ----- seeding (shared) -----
// One seeding list, rendered on more than one surface: the Players tab for a solo field (which
// IS the entrant list, and where organizers look for it), and the Admin tab for everything.
// It used to be knockout-only, which meant a Swiss qualifier had no way to set seeds at all.
// Seeds are read at different moments by the two shapes - the note under the heading says which.
function seedPanelOpen() {
  return T.status === 'drafted' && viewerIsOrganizer()
    && T.competition === 'team' && (T.teams || []).length > 1;
}

// Accepted invites are the only ones that can carry a seed: a pending or declined invite has
// nobody in the field to place. Organizer-only data, so this is never reachable from a player.
function seedInviteCount() {
  return (T.invites || []).filter(i => i.status === 'accepted').length;
}

function seedPanelHTML() {
  if (!seedPanelOpen()) return '';
  const swiss = T.bracketType === 'swiss';
  const solo = T.teamSize === 1;
  const noun = solo ? 'Players' : 'Teams';
  const bySeed = (a, b) => (a.seed || 0) - (b.seed || 0);
  const seeded = T.teams.slice().sort(bySeed);
  const invited = seedInviteCount();
  // With divisions every division is seeded on its own: one list each, top division first.
  const byDiv = divisionsOnT() && T.teams.some(x => x.division);
  // What a seed actually DOES differs by format, and getting this wrong is how an organizer
  // spends an evening reordering a list that the pairer stops consulting after round 1.
  const what = (swiss && byDiv)
    ? 'Each division is seeded on its own: the top of each list is that division\u2019s seed 1. Seeds set the division\u2019s <strong>opening round\u2019s draw</strong> and break ties in its standings \u2014 from round 2 on, pairing follows records.'
    : swiss
    ? 'Seed 1 is the top seed. Seeds set the <strong>opening round\u2019s draw</strong> and break ties in the standings \u2014 from round 2 on, pairing follows records. Once the rounds start you can still rearrange round 1 by hand.'
    : (byDiv ? 'Each division is seeded on its own: the top of each list is that division\u2019s seed 1. It decides that division\u2019s bracket, and is fixed once you start it.'
      : 'Seed 1 is the top seed. This determines the bracket \u2014 fixed once you start it.');
  const item = tm => `<li class="seeditem" draggable="true" data-tid="${tm.id}">
        <span class="seednum"></span>
        <span class="seedname">${esc(tm.name)}</span>
        <span class="seedbtns"><button class="seedup" title="Move up">\u25b2</button><button class="seeddown" title="Move down">\u25bc</button></span>
      </li>`;
  let lists = '';
  if (byDiv) {
    for (let d = 1; d <= T.divisions; d++) {
      const teams = divisionTeamsOf(d).slice().sort(bySeed);
      if (teams.length) lists += '<h3 class="div-draft-h">' + esc(divisionNameOf(d)) + '</h3><ol class="seedlist" data-seedlist="' + d + '">' + teams.map(item).join('') + '</ol>';
    }
    const loose = seeded.filter(x => !((x.division || 0) >= 1 && (x.division || 0) <= T.divisions));
    if (loose.length) lists += '<h3 class="div-draft-h">Not in a division</h3><ol class="seedlist" data-seedlist="0">' + loose.map(item).join('') + '</ol>';
  } else {
    lists = '<ol id="seedList" class="seedlist" data-seedlist="all">' + seeded.map(item).join('') + '</ol>';
  }
  return `<div class="panel section"><h2>Seeding</h2>
    <p class="muted small">Drag to reorder, or use the arrows. ${what}</p>
    <div style="margin:10px 0;display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn ghost small" id="seedRandom">\ud83c\udfb2 Randomize</button>
      <button class="btn ghost small" id="seedByRating" title="Highest rating first. Unrated go last.">Order by rating</button>
      ${invited ? `<button class="btn ghost small" id="seedByInvite" title="Seed in the order the invites went out (${invited} accepted). ${noun} nobody invited keep their order and follow the invited ones.">Order by invite</button>` : ''}
    </div>
    ${lists}
    <div style="margin-top:12px"><button class="btn amber" id="seedSave">Save seeding</button> <span class="muted small" id="seedDirty"></span></div>
  </div>`;
}

function wireSeedPanel() {
  const lists = Array.from(document.querySelectorAll('ol.seedlist[data-seedlist]'));
  if (!lists.length) return;
  const renumber = (dirty) => {
    for (const list of lists) {
      let i = 1;
      list.querySelectorAll('.seeditem').forEach(li => { li.querySelector('.seednum').textContent = i++; });
    }
    const sd = document.getElementById('seedDirty'); if (sd) sd.textContent = dirty ? 'unsaved changes' : '';
  };
  renumber(false);
  for (const list of lists) wireSeedList(list, () => renumber(true));
  wireSeedButtons(lists);
}

// Arrows and drag-and-drop inside one list. A team never leaves its list: with divisions the list
// is its division, and moving between divisions is the Divisions panel's job.
function wireSeedList(seedList, changed) {
  seedList.querySelectorAll('.seedup').forEach(b => b.onclick = e => {
    const li = e.target.closest('.seeditem'); const prev = li.previousElementSibling;
    if (prev) { seedList.insertBefore(li, prev); changed(); }
  });
  seedList.querySelectorAll('.seeddown').forEach(b => b.onclick = e => {
    const li = e.target.closest('.seeditem'); const next = li.nextElementSibling;
    if (next) { seedList.insertBefore(next, li); changed(); }
  });
  let dragEl = null;
  seedList.querySelectorAll('.seeditem').forEach(li => {
    li.addEventListener('dragstart', () => { dragEl = li; li.classList.add('dragging'); });
    li.addEventListener('dragend', () => { if (dragEl) dragEl.classList.remove('dragging'); dragEl = null; changed(); });
  });
  seedList.addEventListener('dragover', e => {
    e.preventDefault();
    if (!dragEl || dragEl.parentNode !== seedList) return;
    const after = [...seedList.querySelectorAll('.seeditem:not(.dragging)')].reduce((closest, child) => {
      const box = child.getBoundingClientRect();
      const offset = e.clientY - box.top - box.height / 2;
      if (offset < 0 && offset > closest.offset) return { offset, el: child };
      return closest;
    }, { offset: -Infinity, el: null }).el;
    if (after == null) seedList.appendChild(dragEl);
    else seedList.insertBefore(dragEl, after);
  });
}

// Save, randomize, by rating, by invite. The saved order is the lists one after another, so with
// divisions every division keeps its own order and the seeds stay unique across the field.
function wireSeedButtons(lists) {
  // `mode` picks which of the three the server should do; only one is ever sent.
  const saveOrder = async (order, mode) => {
    const body = { admin: adminToken() };
    if (mode === 'random') body.randomize = 1;
    else if (mode === 'invite') body.inviteOrder = 1;
    else body.order = order;
    try {
      await api('/api/t/' + T.id + '/reseed', body);
      await refresh();
      toast('Seeding saved');
    } catch (e) { toast(e.message, true); }
  };
  const idsOf = list => [...list.querySelectorAll('.seeditem')].map(li => li.dataset.tid);
  const save = document.getElementById('seedSave');
  if (save) save.onclick = () => saveOrder([].concat(...lists.map(idsOf)), null);
  const rnd = document.getElementById('seedRandom');
  if (rnd) rnd.onclick = () => saveOrder(null, 'random');
  const inv = document.getElementById('seedByInvite');
  if (inv) inv.onclick = () => saveOrder(null, 'invite');
  const byr = document.getElementById('seedByRating');
  if (byr) byr.onclick = () => {
    // Rating order is recomputed here rather than stored, so it always reflects the ratings
    // showing right now (an organizer edit to a rating lands immediately). Within each list.
    const r = id => { const tm = T.teams.find(x => x.id === id); return tm ? tm.playerIds.reduce((s, pid) => { const p = T.players.find(x => x.id === pid); return s + (p && p.rating || 0); }, 0) : 0; };
    saveOrder([].concat(...lists.map(list => idsOf(list).sort((a, b) => r(b) - r(a)))), null);
  };
}

// ---- the division draft (King / Prince ...) ----
function divisionDraftIntro() {
  const n = T.divisions || 0;
  const nm = d => divisionNameOf(d);
  return 'This tournament has ' + n + ' divisions, each with its own bracket. The ' + nm(1) + ' captains draft first, and everyone they pick plays in the '
    + nm(1) + ' bracket. When their draft is over, the players nobody picked are drafted into the ' + nm(2) + ' bracket by the ' + nm(2) + ' captains'
    + (n > 2 ? ', and so on down' : '') + '. Set how each division\u2019s captains are chosen below.';
}
// How each later division's captains are chosen. The top division's are set with the controls above.
// `only`: just that division (the tab of a division whose turn has not come yet, decision 73).
function laterDivisionsHTML(only) {
  let h = '';
  for (let d = 2; d <= (T.divisions || 0); d++) {
    if (only && d !== only) continue;
    const c = (T.divCaptains || []).find(x => x.division === d) || { mode: 'rating', count: 0 };
    const vc = c.vote || {};
    h += `<div class="div-draft">
      <h3 class="div-draft-h">${esc(divisionNameOf(d))} captains</h3>
      <div class="row" style="gap:10px;align-items:flex-end;flex-wrap:wrap">
        <div style="flex:2;min-width:220px"><div class="muted small">Chosen when the ${esc(divisionNameOf(d - 1))} draft ends</div>
          <select data-divmode="${d}">
            <option value="rating"${c.mode !== 'manual' && c.mode !== 'vote' ? ' selected' : ''}>The highest rated of the players left (automatic)</option>
            <option value="manual"${c.mode === 'manual' ? ' selected' : ''}>I pick them myself at that point</option>
            ${fafAuth.enabled || c.mode === 'vote' ? '<option value="vote"' + (c.mode === 'vote' ? ' selected' : '') + '>The players left vote for them</option>' : ''}
          </select></div>
        <div style="width:160px${c.mode === 'manual' ? ';display:none' : ''}" data-divnumwrap="${d}"><div class="muted small">How many captains</div>
          <input type="number" min="2" max="64" data-divnum="${d}" value="${c.count || ''}" placeholder="e.g. 4"></div>
      </div>
      <div data-divvotewrap="${d}" style="${c.mode === 'vote' ? '' : 'display:none'}">
        <div class="cv-fields" style="display:flex;gap:16px;flex-wrap:wrap;align-items:flex-end;margin-top:10px">
          <div><div class="muted small">Who votes: the top</div><input type="number" min="1" max="999" data-dvk="${d}:voters" value="${vc.voters > 0 ? vc.voters : ''}" placeholder="everyone left" style="width:120px"> <span class="muted small">of the players left</span></div>
          <div><div class="muted small">Who can be voted for: the top</div><input type="number" min="2" max="999" data-dvk="${d}:candidates" value="${vc.candidates || ''}" placeholder="e.g. 8" style="width:110px"> <span class="muted small">of the players left</span></div>
          <div><div class="muted small">Minutes per captain</div><input type="number" min="1" max="60" data-dvk="${d}:minutes" value="${vc.minutes || 5}" style="width:90px"></div>
        </div>
        <label class="prop-cb" style="margin-top:8px"><input type="checkbox" data-dvk="${d}:live"${vc.live ? ' checked' : ''}> Show votes live</label>
        <label class="prop-cb"><input type="checkbox" data-dvk="${d}:autoStart"${vc.autoStart === 0 ? '' : ' checked'}> Start the vote as soon as the ${esc(divisionNameOf(d - 1))} draft is over (off: you start it, and can replace a candidate first)</label>
        <label class="prop-cb"><input type="checkbox" data-dvk="${d}:autoDraft"${vc.autoDraft === 0 ? '' : ' checked'}> Start the draft as soon as the vote is over</label>
        <label class="prop-cb"><input type="checkbox" data-dvk="${d}:electedNoVote"${vc.electedNoVote ? ' checked' : ''}> Captains stop voting once they are voted in</label>
        <p class="muted small">Only the players nobody has drafted vote and can be voted for.</p>
      </div>
      <div class="muted small" data-divhint="${d}" style="margin-top:6px"></div>
    </div>`;
  }
  return h;
}
// Wire those settings (saved as they change) and keep a line under each saying how many players
// will be left for it. Returns the repaint function, so the top division's controls can call it.
function wireLaterDivisions(root) {
  const modes = Array.from(root.querySelectorAll('[data-divmode]'));
  if (!modes.length) return () => {};
  const per = T.teamSize || 1;
  // with the ready check on (decision 54), only the players who have checked in will be drafted
  const ci = playerCheckinOn() ? checkinSplit() : null;
  const pool = (ci && ci.applies) ? ci.inn.length : T.players.filter(p => !p.pending).length;
  const topCount = () => {
    const sel = document.getElementById('capMode');
    if (sel && (sel.value === 'rating' || sel.value === 'vote')) return parseInt((document.getElementById('capNum') || {}).value, 10) || 0;
    return Object.keys(F.capSel || {}).length;
  };
  const paint = () => {
    // during a draft (a division's tab before its turn, decision 73): what the one drafting now leaves
    const during = (T.status === 'draft' && typeof playersLeftAfterCurrent === 'function') ? playersLeftAfterCurrent() : null;
    let left = during != null ? during : pool - topCount() * per;
    for (let d = 2; d <= (T.divisions || 0); d++) {
      const modeEl = root.querySelector('[data-divmode="' + d + '"]');
      const numEl = root.querySelector('[data-divnum="' + d + '"]');
      const hint = root.querySelector('[data-divhint="' + d + '"]');
      const wrap = root.querySelector('[data-divnumwrap="' + d + '"]');
      if (!modeEl) continue;
      const manual = modeEl.value === 'manual';
      if (wrap) wrap.style.display = manual ? 'none' : '';
      const vw = root.querySelector('[data-divvotewrap="' + d + '"]');
      if (vw) vw.style.display = modeEl.value === 'vote' ? '' : 'none';
      const k = manual ? 0 : (parseInt(numEl && numEl.value, 10) || 0);
      const leftHere = Math.max(0, left);
      if (hint) {
        if (manual) hint.textContent = leftHere + ' would be left for it. You choose its captains from them when the ' + divisionNameOf(d - 1) + ' draft ends.';
        else if (modeEl.value === 'vote') hint.textContent = leftHere + ' would be left for it' + (k >= 2 ? '; they vote for its ' + k + ' captains.' : '. Enter how many captains it gets.');
        else if (k < 2) hint.textContent = leftHere + ' would be left for it. Enter how many captains it gets, or it waits for you to choose them.';
        else hint.innerHTML = esc(leftHere + ' would be left for it (' + k + ' teams of ' + per + ' need ' + (k * per) + ').')
          + (leftHere < k ? ' <span class="warn">Not enough for ' + k + ' captains - it will wait for you instead.</span>' : '');
      }
      left -= (manual ? 0 : k * per);
    }
  };
  let timer = {};
  const save = d => {
    clearTimeout(timer[d]);
    timer[d] = setTimeout(() => {
      const modeEl = root.querySelector('[data-divmode="' + d + '"]');
      const numEl = root.querySelector('[data-divnum="' + d + '"]');
      const body = { action: 'set_captain_mode', division: d, mode: modeEl.value, admin: adminToken() };
      const n = parseInt(numEl && numEl.value, 10);
      if (isFinite(n) && n >= 2) body.count = n;
      if (modeEl.value === 'vote') {
        // the vote's settings for this division (decision 74)
        const vo = {};
        root.querySelectorAll('[data-dvk^="' + d + ':"]').forEach(i => {
          const k = i.dataset.dvk.split(':')[1];
          if (i.type === 'checkbox') vo[k] = i.checked ? 1 : 0;
          else { const x = parseInt(i.value, 10); if (k === 'voters') vo[k] = isFinite(x) ? x : 0; else if (isFinite(x)) vo[k] = x; }
        });
        body.vote = vo;
      }
      api('/api/t/' + T.id + '/phase', body).catch(e => toast(e.message, true));
    }, 400);
  };
  for (const m of modes) m.onchange = () => { paint(); save(parseInt(m.dataset.divmode, 10)); };
  root.querySelectorAll('[data-divnum]').forEach(n => { n.oninput = () => { paint(); save(parseInt(n.dataset.divnum, 10)); }; });
  root.querySelectorAll('[data-dvk]').forEach(i => { const d = parseInt(i.dataset.dvk, 10); const go = () => { paint(); save(d); }; i.addEventListener('input', go); i.addEventListener('change', go); });
  paint();
  return paint;
}
// The division above has finished; this one waits for the organizer to choose its captains. The
// controls reuse the top division's ids, so the same wiring drives both.
function waitingDivisionHTML(admin) {
  const d = T.draft.division;
  const nm = divisionNameOf(d), prev = divisionNameOf(d - 1);
  const left = T.players.filter(p => !p.teamId && !p.pending && !p.noShow).sort((a, b) => (b.rating || 0) - (a.rating || 0));
  const lastDone = (T.draftDone || []).slice(-1)[0];
  let h = `<div class="draft-turn">The <strong>${esc(prev)}</strong> draft is complete. The <strong>${esc(nm)}</strong> draft starts once its captains are chosen.</div>`;
  if (admin) {
    const c = (T.divCaptains || []).find(x => x.division === d) || { mode: 'rating', count: 0 };
    h += `<div class="panel section"><h2>${esc(nm)} <span class="h2-strong">captains</span></h2>
      <p class="muted small">${left.length} player${left.length === 1 ? ' is' : 's are'} left for the ${esc(nm)} division. The number of captains is the number of ${esc(nm)} teams; each fills a team of ${T.teamSize}.</p>
      <label>How are captains chosen?</label>
      <select id="capMode">
        <option value="manual"${c.mode === 'manual' ? ' selected' : ''}>I pick them myself</option>
        <option value="rating"${c.mode !== 'manual' && c.mode !== 'vote' ? ' selected' : ''}>Top N by rating of the players left (automatic)</option>
        ${fafAuth.enabled || c.mode === 'vote' ? '<option value="vote"' + (c.mode === 'vote' ? ' selected' : '') + '>The players left vote for them</option>' : ''}
      </select>
      <div id="capRatingWrap" style="${c.mode !== 'manual' ? '' : 'display:none'}">
        <label style="margin-top:12px">How many captains</label>
        <input type="number" id="capNum" min="2" max="64" step="1" value="${c.count || ''}" placeholder="e.g. 4" style="max-width:160px">
        <div id="capRatingNote" style="${c.mode === 'vote' ? 'display:none' : ''}"><div id="capPreview" class="cap-count"></div></div>
      </div>
      <div id="capVoteBox" style="${c.mode === 'vote' ? '' : 'display:none'}">${voteFieldsHTML(c.vote)}</div>
      <div id="capManualWrap" style="${c.mode === 'manual' ? '' : 'display:none'}">
        <p class="muted small" style="margin-top:12px">Mark who the captains are in the list below.</p>
        <div class="pool" id="capPool"></div>
        <div id="capCount" class="cap-count"></div>
      </div>
      <div style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn amber" id="startDraft" data-lvote="Start the ${esc(nm)} captain vote" data-ldraft="Start the ${esc(nm)} draft">${c.mode === 'vote' ? 'Start the ' + esc(nm) + ' captain vote' : 'Start the ' + esc(nm) + ' draft'}</button>
        ${lastDone && lastDone.picks ? '<button class="btn ghost" id="undoPickBtn">\u21b6 Undo the last ' + esc(prev) + ' pick</button>' : ''}
      </div></div>`;
  } else {
    h += `<div class="panel section"><h2>Players left <span class="h2-strong">(${left.length})</span></h2>
      <p class="muted small">They are drafted into the ${esc(nm)} bracket once the organizer has chosen its captains.</p>
      <div class="unteamed">${left.map(p => `<span class="unteamed-chip">${esc(p.name)}${p.rating != null ? ' <span class="muted mono">' + p.rating + '</span>' : ''}</span>`).join('') || '<span class="muted">Nobody.</span>'}</div></div>`;
  }
  return h + (T.players.some(p => p.noShow && !p.teamId) ? '<div class="panel section">' + draftNoShowsHTML(admin) + '</div>' : '');
}
// The players the ready check left out of a running draft (decision 54), under its player pool.
// An organizer can still put one who turns up late in the pool (wired in drawTeams).
function draftNoShowsHTML(admin) {
  const out = T.players.filter(p => p.noShow && !p.teamId).sort((a, b) => (b.rating || 0) - (a.rating || 0));
  if (!out.length) return '';
  return `<div class="ci-out"><div class="muted small">Did not check in, so not in the pool (${out.length})${admin ? '. One who turns up late can still go in:' : ':'}</div>
    <div class="unteamed">${out.map(p => `<span class="unteamed-chip">${esc(p.name)}${p.rating != null ? ' <span class="muted mono">' + p.rating + '</span>' : ''}${admin ? ' <button class="btn ghost small" data-latein="' + p.id + '" title="Turned up late: puts them in the player pool for the picks still to come">Check in</button>' : ''}</span>`).join('')}</div></div>`;
}
// The seed a team shows. With divisions, before the start every seed is unique across the field;
// the start numbers each division from 1, so the page shows the place within the division already.
function shownSeed(team) {
  if (!divisionsOnT() || !team.division || T.status === 'running' || T.status === 'finished') return team.seed;
  const list = divisionTeamsOf(team.division).slice().sort((a, b) => (a.seed || 0) - (b.seed || 0));
  const i = list.findIndex(x => x.id === team.id);
  return i >= 0 ? i + 1 : team.seed;
}

// The draft's turn line: who picks, and the undo the viewer may make.
function draftTurnHTML(admin) {
  const d = T.draft;
  const turnTeamId = d.order[d.current];
  // the team that made the most recent pick (authoritative: previous slot in the pick order)
  const lastTeamId = d.current > 0 ? d.order[d.current - 1] : null;
  let canUndo = false, undoName = '', undoLabel = '';
  if (lastTeamId) {
    undoName = teamName(lastTeamId);
    if (admin) canUndo = true;                                             // organizer: anytime
    else if (T.viewer && T.viewer.teamId === lastTeamId) canUndo = true;   // captain: only if they were last to pick
    undoLabel = 'Undo ' + undoName + '\u2019s last pick';
  } else if (admin && d.division && (T.draftDone || []).some(x => x.picks > 0)) {
    // nobody has picked in this division yet: the last pick made was the division above's
    canUndo = true;
    undoLabel = 'Undo the last ' + divisionNameOf(d.division - 1) + ' pick';
  }
  const divLbl = (d.division && divisionsOnT()) ? '<strong>' + esc(divisionNameOf(d.division)) + ' draft</strong> \u00b7 ' : '';
  return `<div class="draft-turn">${divLbl}Pick ${d.current + 1} of ${d.order.length} - <strong>${esc(teamName(turnTeamId))}</strong> is picking.
      ${capToken() && !admin ? '<span class="muted small"> If it\u2019s your team\u2019s turn, the pick buttons below work for you.</span>' : ''}
      ${canUndo ? '<button class="btn ghost small" id="undoPickBtn" style="margin-left:10px">\u21b6 ' + esc(undoLabel) + '</button>' : ''}
    </div>`;
}
function draftPickOrderHTML() {
  const d = T.draft;
  const orderChips = d.order.map((tid, i) => {
    const cls = i < d.current ? 'po-done' : i === d.current ? 'po-now' : '';
    return `<span class="po-chip ${cls}"><span class="po-num">${i + 1}</span>${esc(teamName(tid))}</span>`;
  }).join('');
  return `<div class="panel section"><h2>Pick order</h2><div class="pickorder">${orderChips}</div></div>`;
}
function draftPoolPanelHTML(admin, head) {
  return `<div class="panel section">${head || '<h2>Player pool</h2>'}<div class="pool" id="draftPool"></div>${draftNoShowsHTML(admin)}</div>`;
}
// The team cards: one grid per division (only division `only` when given), or one grid.
function teamGridsHTML(only) {
  let html = '';
  if (T.teams.length) {
    if (divisionsOnT() && T.teams.some(x => x.division)) {
      // one grid per division, top division first
      for (let dv = 1; dv <= T.divisions; dv++) {
        if (only && dv !== only) continue;
        const k = divisionTeamsOf(dv).length;
        if (k) html += `<div class="panel section"><h2>${esc(divisionNameOf(dv))} <span class="h2-strong">(${k})</span></h2><div class="teamgrid" data-tgrid="${dv}"></div></div>`;
      }
      const loose = T.teams.filter(x => !((x.division || 0) >= 1 && (x.division || 0) <= T.divisions)).length;
      if (loose && !only) html += `<div class="panel section"><h2>Not in a division <span class="h2-strong">(${loose})</span></h2><div class="teamgrid" data-tgrid="0"></div></div>`;
    } else {
      html += `<div class="panel section"><h2>${T.teamSize === 1 ? 'Entrants' : 'Teams'}</h2><div class="teamgrid" id="tGrid" data-tgrid="all"></div></div>`;
    }
  }
  return html;
}
// The substitutes (standby on a solo field): everyone not on a team once teams are made.
function subsPanelHTML() {
  let html = '';
  if (T.subs && T.subs.length) {
    const subPs = T.subs.map(id => T.players.find(p => p.id === id)).filter(Boolean)
      .sort((a, b) => (a.noShow ? 1 : 0) - (b.noShow ? 1 : 0) || (b.rating || 0) - (a.rating || 0));
    const anyR = subPs.some(p => p.rating != null);
    const soloStandby = T.formation === 'solo';   // on a solo field these are the players who did not check in
    html += `<div class="panel section"><h2>${soloStandby ? 'Standby' : 'Substitutes'} <span class="h2-strong">(${subPs.length})</span></h2>
      ${soloStandby ? '<p class="muted small">Had not checked in when the entrants were locked, so they are not in the bracket. An organizer can still bring one in as a replacement (Players tab).</p>' : ''}
      <table><thead><tr><th style="width:40px">#</th><th>Name</th>${anyR ? '<th style="width:90px">Rating</th>' : ''}</tr></thead><tbody>` +
      subPs.map((p, i) => `<tr><td class="mono muted">${i + 1}</td><td>${esc(p.name)}${p.fafId ? ' <span class="idbadge verified">\u2713</span>' : ''}${p.noShow ? ' <span class="idbadge late ci-badge" title="Had not checked in when the draft started">did not check in</span>' : ''}${p.discord ? ' <span class="dctag" title="Discord \u2014 reach this player here">\uD83D\uDCAC ' + esc(p.discord) + '</span>' : ''}</td>${anyR ? '<td class="mono">' + (p.rating != null ? p.rating : '\u2014') + '</td>' : ''}</tr>`).join('') +
      '</tbody></table></div>';
  }

  return html;
}
// The organizer's divisions panel: split, or move a team (drafted, team single/double elim).
function divisionsPanelHTML(admin) {
  let html = '';
  // Divisions (King/Prince) - team brackets (single/double elim, or a Swiss, decision 77, with its
  // playoffs if it has them, decision 87), before the start
  const swissPlayoffs = T.bracketType === 'swiss' && !!(T.plan && T.plan.stage2);
  if (T.status === 'drafted' && admin && T.competition === 'team' && (T.bracketType === 'single' || T.bracketType === 'double' || T.bracketType === 'swiss')) {
    const divs = divisionsOnT() ? T.divisions : 0;
    const fromDraft = T.formation === 'draft' && T.draft && (T.draft.division || (T.draftDone || []).length);
    html += `<div class="panel section"><h2>Divisions</h2>
      <p class="muted small">${fromDraft
        ? 'The draft decided the divisions: every team plays in the division its captain drafted for. You can still move a team below.'
        : 'Optionally split the teams into divisions (e.g. King and Prince). Each plays its own ' + (T.bracketType === 'swiss' ? (swissPlayoffs ? 'Swiss and its own playoffs' : 'Swiss') : 'bracket') + ', on its own tab, with its own champion. Split by combined team rating, then adjust below.'}</p>
      <div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">
        <span class="muted small">Split into</span>
        <select id="divCount" style="width:auto">${[1, 2, 3, 4].map(n => '<option value="' + n + '"' + ((divs || 1) === n ? ' selected' : '') + '>' + (n === 1 ? 'One bracket (no split)' : n + ' divisions') + '</option>').join('')}</select>
        <span id="divTopWrap" class="muted small" style="display:${(divs || 1) === 2 ? 'inline-flex' : 'none'};align-items:center;gap:6px">with the
          <input type="number" id="divTop" min="1" max="${Math.max(1, T.teams.length - 1)}" value="${T.divisionTop || ''}" placeholder="half" style="width:70px;margin:0">
          best in ${esc(divisionNameOf(1))}</span>
        <button class="btn ghost small" id="divApply">Apply split</button>
      </div>`;
    if (divs) {
      const loose = T.teams.filter(x => !((x.division || 0) >= 1 && (x.division || 0) <= divs));
      const col = (dv, list, title) => {
        let h = `<div class="divcol"><h3>${esc(title)} <span class="muted mono">(${list.length})</span></h3>`;
        for (const tm of list.slice().sort((a, b) => teamRating(b) - teamRating(a))) {
          const opts = (dv ? [] : ['<option value="0" selected>-</option>']);
          for (let dd = 1; dd <= divs; dd++) opts.push('<option value="' + dd + '"' + (dd === dv ? ' selected' : '') + '>' + esc(divisionNameOf(dd)) + '</option>');
          h += `<div class="divteam"><span>${esc(tm.name)} <span class="muted mono">${teamRating(tm)}</span></span>
            <select data-divteam="${tm.id}" style="width:auto">${opts.join('')}</select></div>`;
        }
        return h + '</div>';
      };
      html += '<div class="divgrid" style="margin-top:14px">';
      for (let dv = 1; dv <= divs; dv++) html += col(dv, divisionTeamsOf(dv), divisionNameOf(dv));
      if (loose.length) html += col(0, loose, 'Not in a division');
      html += '</div>';
    }
    html += '</div>';
  }

  return html;
}
// The organizer's start panel once the teams are made.
function readyPanelHTML(admin) {
  let html = '';
  if (T.status === 'drafted' && admin) {
    const canUndoLast = T.draft && T.draft.current > 0 && !T.draft.auction;
    html += `<div class="panel section"><h2>Ready</h2>
      <p class="muted small">${T.competition === 'ffa' ? 'Starting creates the round-1 FFA lobbies.' : 'Starting opens the best-of configuration for each round.'}</p>
      <button class="btn primary" id="startBracket">Start ${T.competition === 'ffa' || T.bracketType === 'swiss' ? 'rounds' : 'bracket'}</button>
      <button class="btn ghost" id="reopen" style="margin-left:10px">Reopen signups</button>
      ${canUndoLast ? '<button class="btn ghost" id="undoLastDrafted" style="margin-left:10px">\u21b6 Undo last pick</button>' : ''}</div>`;
  }

  return html;
}
// `opts.merged`: a captains draft's one tab (decision 73), `opts.division` the division it shows.
function drawTeams(el, opts) {
  const o = opts || {};
  const admin = viewerIsOrganizer();
  let html = '';

  // OPEN formation during signups: players form teams themselves; organizer manages.
  if (T.status === 'signup' && T.formation === 'open') {
    return drawOpenTeams(el);
  }

  if (T.status === 'signup') {
    if (admin) {
      if (T.formation === 'draft') {
        const capMode = T.captainMode === 'rating' || T.captainMode === 'vote' ? T.captainMode : 'manual';
        const capN = T.captainCount || 0;
        // Rating mode resolves at draft start, so show a live preview of who it would pick now.
        const capRanked = T.players.filter(p => !p.pending).slice().sort((a, b) => (b.rating || 0) - (a.rating || 0));
        const capWould = capN >= 2 ? capRanked.slice(0, capN) : [];
        const divs = divisionsOnT() ? T.divisions : 0;
        // the ready check (decision 54): who is in the draft and who is left out when it starts
        const ci = playerCheckinOn() ? checkinSplit() : null;
        const ciWhen = ci ? ' (' + (T.checkInOpensAt && !checkinOpenNow() ? 'opens on the day of the tournament, ' : '') + 'closes ' + esc(checkinDeadlineText()) + ')' : '';
        const ciText = !ci ? '' : ci.applies
          ? '<p class="small ci-sum"><strong>Check-in is on</strong>' + ciWhen + '. ' + (ci.out.length
              ? ci.inn.length + ' of ' + ci.all.length + ' players have checked in. Starting the draft leaves out the ' + ci.out.length + ' who have not (' + ci.out.map(p => esc(p.name)).join(', ') + '): nobody can make them captain or pick them, and they end up as substitutes.'
              : 'All ' + ci.all.length + ' players have checked in.') + '</p>'
          : '<p class="small ci-sum"><strong>Check-in is on</strong>' + ciWhen + ', but ' + (ci.inn.length ? 'only one player has' : 'nobody has') + ' checked in yet. Starting the draft now lets everyone signed up in (it never leaves fewer than two).</p>';
        html += `<div class="panel section"><h2>Captains &amp; draft</h2>
          ${divs ? '<p class="muted small">' + esc(divisionDraftIntro()) + '</p>' : ''}
          <p class="muted small">The number of captains is the number of teams. Pick order: ${draftOrderText(T.draftOrder)}. Each captain fills a team of ${T.teamSize}.</p>
          ${ciText}
          ${divs ? '<h3 class="div-draft-h">' + esc(divisionNameOf(1)) + ' captains</h3>' : ''}
          <label>How are captains chosen?</label>
          <select id="capMode">
            <option value="manual"${capMode === 'manual' ? ' selected' : ''}>I pick them myself</option>
            <option value="rating"${capMode === 'rating' ? ' selected' : ''}>Top N by rating (automatic)</option>
            ${fafAuth.enabled || capMode === 'vote' ? '<option value="vote"' + (capMode === 'vote' ? ' selected' : '') + '>The players vote for them</option>' : ''}
          </select>
          <div id="capRatingWrap" style="${capMode !== 'manual' ? '' : 'display:none'}">
            <label style="margin-top:12px">How many captains</label>
            <input type="number" id="capNum" min="2" max="64" step="1" value="${capN || ''}" placeholder="e.g. 8" style="max-width:160px">
            <div id="capRatingNote" style="${capMode === 'rating' ? '' : 'display:none'}">
            <p class="muted small" style="margin-top:6px">Editable until you start the draft. The highest-rated players become captains, worked out at the moment the draft starts, so late signups and rating corrections are included.${ci ? ' With check-in on, only the players who have checked in count.' : ''}</p>
            <div id="capPreview" class="cap-count"></div>
            </div>
          </div>
          <div id="capVoteBox" style="${capMode === 'vote' ? '' : 'display:none'}">${voteFieldsHTML(T.voteCfg)}</div>
          <div id="capManualWrap" style="${capMode === 'manual' ? '' : 'display:none'}">
            <p class="muted small" style="margin-top:12px">Mark who the captains are in the list below.</p>
            <div class="pool" id="capPool"></div>
            <div id="capCount" class="cap-count"></div>
          </div>
          ${divs ? laterDivisionsHTML() : ''}
          ${typeof aucSettingsHTML === 'function' ? aucSettingsHTML() : ''}
          ${(() => {
            const lv = divs ? 'Close signups &amp; start the ' + esc(divisionNameOf(1)) + ' captain vote' : 'Close signups &amp; start the captain vote';
            const ld = divs ? 'Close signups &amp; start the ' + esc(divisionNameOf(1)) + ' draft' : 'Close signups &amp; start draft';
            return '<div style="margin-top:16px"><button class="btn amber" id="startDraft" data-lvote="' + lv + '" data-ldraft="' + ld + '">' + (capMode === 'vote' ? lv : ld) + '</button></div></div>';
          })()}`;
      } else {
        // the ready check (decision 53): who is in and who is left out when this is pressed
        const ci = playerCheckinOn() ? checkinSplit() : null;
        const ciText = !ci ? '' : ci.applies
          ? '<p class="small"><strong>Check-in is on.</strong> The ' + ci.inn.length + ' players who checked in become entrants' + (ci.out.length
              ? '; the ' + ci.out.length + ' who have not (' + ci.out.map(p => esc(p.name)).join(', ') + ') are left out and go on the standby list.'
              : '.') + '</p>'
          : '<p class="small"><strong>Check-in is on</strong>, but ' + (ci.inn.length ? 'only one player has' : 'nobody has') + ' checked in yet. Locking now lets everyone signed up in (it never leaves fewer than two).</p>';
        html += `<div class="panel section"><h2>Form ${T.teamSize === 1 ? 'entrants' : 'teams'}</h2>
          <p class="muted small">${T.teamSize === 1 ? (ci ? 'Check-in closes ' + esc(checkinDeadlineText()) + '.' : 'Every signed-up player becomes an entrant.') : 'Teams are grouped by the team name players entered at signup. Players without a team name become substitutes.'}</p>
          ${ciText}
          <button class="btn amber" id="formTeams">Close signups &amp; lock ${T.teamSize === 1 ? 'entrants' : 'teams'}</button></div>`;
      }
    } else if (!(T.formation === 'premade' && T.teamSize > 1)) {
      html += '<div class="panel section"><div class="empty">Teams appear here once the organizer closes signups.</div></div>';
    }
    // Premade: teams take shape during signups — show them live, and let a signed-up
    // player set or change their team name here (previously withdraw + re-signup was
    // the only way, which cost people their slot).
    if (T.formation === 'premade' && T.teamSize > 1) {
      const myPid = T.viewer && T.viewer.signedUpPlayerId;
      const myP = myPid ? T.players.find(p => p.id === myPid) : null;
      if (myP) {
        const cur = (myP.teamName || '').trim();
        html += `<div class="panel section"><h2>Your team name</h2>
          <p class="muted small">${cur ? 'You entered <strong>' + esc(cur) + '</strong>. Teammates must enter the exact same name to be grouped with you.' : 'You haven\u2019t entered a team name yet \u2014 without one you become a substitute when signups close. Enter the exact name your teammates use to join their team, or a new name to start one.'}</p>
          <div class="row" style="display:flex;gap:8px;flex-wrap:wrap">
            <input type="text" id="pmName" maxlength="30" autocomplete="off" style="max-width:240px" value="${esc(cur)}" placeholder="Team name">
            <button class="btn primary small" id="pmSave">Save</button>
          </div></div>`;
      }
      // live grouping preview (players still pending approval are excluded)
      const eligible = T.players.filter(p => !p.pending);
      const groups = {};
      for (const p of eligible) {
        const key = (p.teamName || '').trim().toLowerCase();
        if (!key) continue;
        (groups[key] = groups[key] || []).push(p);
      }
      const keys = Object.keys(groups).sort((a, b) => groups[b].length - groups[a].length || a.localeCompare(b));
      const noTeam = eligible.filter(p => !(p.teamName || '').trim());
      if (keys.length) {
        html += `<div class="panel section"><h2>Forming <span class="h2-strong">(${keys.length})</span></h2>
          <p class="muted small" style="margin-bottom:8px">Grouped by team name as entered at signup. Teams need exactly ${T.teamSize} players; extras and players without a full team become substitutes when signups close.</p>
          <div class="teamgrid">`;
        for (const k of keys) {
          const mems = groups[k].slice().sort((a, b) => (b.rating || 0) - (a.rating || 0));
          const dispName = (mems[0].teamName || '').trim();
          const n = mems.length, sz = T.teamSize;
          const cls = n === sz ? 'full' : 'open';
          const over = n > sz;
          html += `<div class="teamcard ${cls}">
            <div class="tc-head"><span class="tc-name">${esc(dispName)}</span><span class="tc-counts">${T.maxTeamRating != null ? (() => { const sum = mems.reduce((a, m) => a + (m.rating || 0), 0); return '<span class="tc-count' + (sum > T.maxTeamRating ? ' over' : '') + '" title="Combined rating / maximum">' + sum + '/' + T.maxTeamRating + '</span>'; })() : ''}<span class="tc-count ${n === sz ? 'ok' : ''}" title="Players / team size">${n}/${sz}${over ? ' \u26A0' : ''}</span></span></div>
            <div class="tc-members">${mems.map(m => `<div><span class="tc-mem-name">${esc(m.name)}</span>${m.rating != null ? ' <span class="muted mono">' + m.rating + '</span>' : ''}${m.discord ? ' <span class="dctag" title="Discord">\uD83D\uDCAC ' + esc(m.discord) + '</span>' : ''}${admin ? ' <a href="#" class="muted small" data-pmedit="' + m.id + '">edit</a>' : ''}</div>`).join('')}</div>
            ${over ? '<div class="warn small" style="margin-top:6px">Too many players \u2014 only the first ' + sz + ' by signup order enter; the rest become substitutes.</div>' : ''}
          </div>`;
        }
        html += '</div></div>';
      }
      if (noTeam.length) {
        const noTeamSorted = noTeam.slice().sort((a, b) => {
          const ar = a.rating, br = b.rating;
          if (ar == null && br == null) return 0;
          if (ar == null) return 1;
          if (br == null) return -1;
          return br - ar;
        });
        html += `<div class="panel section"><h2>No team name yet <span class="h2-strong">(${noTeam.length})</span></h2>
          <p class="muted small" style="margin-bottom:8px">These players become substitutes unless they enter a team name before signups close.</p>
          <div class="unteamed">${noTeamSorted.map(p => `<span class="unteamed-chip">${esc(p.name)}${p.rating != null ? ' <span class="muted mono">' + p.rating + '</span>' : ''}${admin ? ' <a href="#" class="assign-hint" data-pmedit="' + p.id + '">set team\u2192</a>' : ''}</span>`).join('')}</div></div>`;
      }
      if (!keys.length && !noTeam.length && !myP) {
        html += '<div class="panel section"><div class="empty">No signups yet.</div></div>';
      }
    }
  }

  if (o.merged && T.status !== 'signup') {
    // a captains draft's one tab (decision 73): its own order, teams above the pool
    html += draftTabBodyHTML(o.division || 0, admin);
  } else {
    if (T.status === 'draft' && T.draft && T.draft.waiting) {
      // the division above has finished drafting; this one waits for its captains
      html += waitingDivisionHTML(admin);
    } else if (T.status === 'draft' && T.draft) {
      html += draftTurnHTML(admin) + draftPickOrderHTML() + draftPoolPanelHTML(admin);
    }
    html += teamGridsHTML(0) + subsPanelHTML() + divisionsPanelHTML(admin) + readyPanelHTML(admin);
  }

  el.innerHTML = html || '<div class="panel"><div class="empty">Nothing here yet.</div></div>';

  // A later division waiting for its captains reuses the same controls; its captains come from
  // the players nobody has drafted, and its setting is stored for that division.
  const waitingDiv = (T.status === 'draft' && T.draft && T.draft.waiting) ? T.draft.division : 0;
  const capCandidates = waitingDiv ? T.players.filter(p => !p.teamId && !p.pending && !p.noShow) : T.players;
  // the ready check (decision 54): with it on and two or more checked in, only they count
  const ciSplit = (!waitingDiv && playerCheckinOn()) ? checkinSplit() : null;
  const ciOn = !!(ciSplit && ciSplit.applies);
  const ciOut = {};
  if (ciOn) for (const p of ciSplit.out) ciOut[p.id] = 1;
  // the settings for division 2 and below, on the signup panel
  const paintDivHints = wireLaterDivisions(el);
  // captain-selection mode (manual vs top-N-by-rating)
  // how the captains get their players: picks, or the bounty auction (decision 103)
  if (typeof wireAucSettings === 'function') wireAucSettings(el);
  const capModeSel = document.getElementById('capMode');
  if (capModeSel) {
    const ratingWrap = document.getElementById('capRatingWrap');
    const manualWrap = document.getElementById('capManualWrap');
    const numEl = document.getElementById('capNum');
    const prevEl = document.getElementById('capPreview');
    const ranked = (ciOn ? ciSplit.inn : capCandidates.filter(p => !p.pending)).slice().sort((a, b) => (b.rating || 0) - (a.rating || 0));
    const have = waitingDiv ? ' left' : ciOn ? ' checked in' : ' signed up';
    const paintPreview = () => {
      if (!prevEl) return;
      const n = parseInt(numEl.value, 10);
      if (!isFinite(n) || n < 2) { prevEl.innerHTML = '<span class="muted">Enter a number (2 or more) to preview.</span>'; return; }
      if (ranked.length < n) {
        prevEl.innerHTML = '<span class="warn">Only ' + ranked.length + (waitingDiv ? ' left for this division' : have + ' so far') + '; ' + (n - ranked.length) + ' more needed before the draft can start.</span>';
        return;
      }
      const need = n * T.teamSize;
      const short = ranked.length < need ? ' <span class="warn">' + ranked.length + have + '; ' + (need - ranked.length) + ' more needed to fill all ' + n + ' teams.</span>' : '';
      prevEl.innerHTML = 'Captains right now would be: ' + ranked.slice(0, n).map(p => '<strong>' + esc(p.name) + '</strong> (' + (p.rating != null ? p.rating : '\u2014') + ')').join(', ') + '.' + short;
    };
    let capCfgTimer = null;
    const persistCfg = () => {
      clearTimeout(capCfgTimer);
      capCfgTimer = setTimeout(() => {
        const body = { action: 'set_captain_mode', mode: capModeSel.value, admin: adminToken() };
        if (waitingDiv) body.division = waitingDiv;
        const n = parseInt(numEl.value, 10);
        if (isFinite(n) && n >= 2) body.count = n;
        if (capModeSel.value === 'vote') { const vf = readVoteFields(); if (vf) body.vote = vf; }
        api('/api/t/' + T.id + '/phase', body).catch(() => {});
      }, 400);
    };
    capModeSel.onchange = () => {
      const mode = capModeSel.value;
      if (ratingWrap) ratingWrap.style.display = mode !== 'manual' ? '' : 'none';
      if (manualWrap) manualWrap.style.display = mode === 'manual' ? '' : 'none';
      const rn = document.getElementById('capRatingNote');
      if (rn) rn.style.display = mode === 'rating' ? '' : 'none';
      const vb = document.getElementById('capVoteBox');
      if (vb) vb.style.display = mode === 'vote' ? '' : 'none';
      const sb = document.getElementById('startDraft');
      if (sb && sb.dataset.lvote) sb.innerHTML = mode === 'vote' ? sb.dataset.lvote : sb.dataset.ldraft;
      paintPreview(); persistCfg();
      if (typeof paintDivHints === 'function') paintDivHints();
    };
    // the vote's own settings are saved with the captain mode (decision 74)
    const cvWrap = document.getElementById('capVoteWrap');
    if (cvWrap) cvWrap.querySelectorAll('input').forEach(i => { i.addEventListener('input', persistCfg); i.addEventListener('change', persistCfg); });
    if (numEl) numEl.oninput = () => { paintPreview(); persistCfg(); if (typeof paintDivHints === 'function') paintDivHints(); };
    paintPreview();
  }

  const capPool = document.getElementById('capPool');
  if (capPool) {
    // seed selection from the server's pendingCaptains (persisted across reloads)
    if (Object.keys(F.capSel).length === 0 && (T.pendingCaptains || []).length) {
      for (const id of T.pendingCaptains) F.capSel[id] = 1;
    }
    // a waiting division picks its captains from the players left; drop any stale marks
    if (waitingDiv) for (const id of Object.keys(F.capSel)) { if (!capCandidates.some(p => p.id === id)) delete F.capSel[id]; }
    const nPlayers = ciOn ? ciSplit.inn.length : capCandidates.length;
    const updateCount = () => {
      const n = Object.keys(F.capSel).length;
      const el = document.getElementById('capCount');
      if (!el) return;
      if (typeof paintDivHints === 'function') paintDivHints();
      // a marked captain the check-in would leave out stops the draft from starting: say so here
      const awol = Object.keys(F.capSel).filter(id => ciOut[id]).map(id => (T.players.find(p => p.id === id) || {}).name).filter(Boolean);
      const awolTxt = awol.length ? ' <span class="warn">' + esc(awol.join(', ')) + (awol.length === 1 ? ' has' : ' have') + ' not checked in, so cannot be captain: check them in on the Players tab, or mark another captain.</span>' : '';
      if (n < 2) { el.innerHTML = '<span class="muted">Mark at least 2 captains.</span>' + awolTxt; return; }
      const perTeam = T.teamSize;
      const needed = n * perTeam;
      const preview = 'Bracket preview: <strong>' + n + '</strong> team' + (n === 1 ? '' : 's') + ' (' + n + ' captain' + (n === 1 ? '' : 's') + ', ' + perTeam + ' per team = ' + needed + ' players needed).';
      const have = nPlayers >= needed ? '' : ' <span class="warn">You have ' + nPlayers + (waitingDiv ? ' left' : ciOn ? ' checked in' : ' signed up') + '; ' + (needed - nPlayers) + ' more needed to fill all teams.</span>';
      el.innerHTML = preview + have + awolTxt;
    };
    // debounced persistence of the captain set to the server
    let capSaveTimer = null;
    const persistCaptains = () => {
      clearTimeout(capSaveTimer);
      capSaveTimer = setTimeout(() => {
        api('/api/t/' + T.id + '/phase', { action: 'set_captains', captainIds: Object.keys(F.capSel), admin: adminToken() }).catch(() => {});
      }, 400);
    };
    const tbl = document.createElement('table');
    tbl.innerHTML = '<thead><tr><th style="width:40px">#</th><th>Name</th><th style="width:90px">Rating</th><th style="width:110px">Captain</th></tr></thead>';
    const tb = document.createElement('tbody');
    const sorted = capCandidates.slice().sort((a, b) => (b.rating || 0) - (a.rating || 0));
    // who has checked in, next to each name, once check-in is open (or someone already has)
    const ciBadges = !!ciSplit && (checkinOpenNow() || ciSplit.inn.length > 0);
    sorted.forEach((p, i) => {
      const tr = document.createElement('tr');
      const ciB = (ciBadges && !p.pending) ? (p.checkedIn ? ' <span class="idbadge verified ci-badge">checked in</span>' : ' <span class="idbadge late ci-badge">not checked in</span>') : '';
      tr.innerHTML = `<td class="mono muted">${i + 1}</td><td>${esc(p.name)}${ciB}</td><td class="mono">${p.rating != null ? p.rating : '\u2014'}</td>
        <td class="capcell"></td>`;
      const paint = () => {
        const on = !!F.capSel[p.id];
        tr.className = 'pickrow' + (on ? ' on' : '');
        tr.querySelector('.capcell').innerHTML = on ? '<span class="cap-yes">CAPTAIN</span>' : '<span class="cap-no">click to set</span>';
      };
      paint();
      tr.onclick = () => {
        if (F.capSel[p.id]) delete F.capSel[p.id]; else F.capSel[p.id] = 1;
        paint(); updateCount(); persistCaptains();
      };
      tb.appendChild(tr);
    });
    tbl.appendChild(tb);
    capPool.appendChild(tbl);
    updateCount();
  }

  const startDraftBtn = document.getElementById('startDraft');
  if (startDraftBtn) startDraftBtn.onclick = async () => {
    const modeEl = document.getElementById('capMode');
    const rating = modeEl && modeEl.value === 'rating';
    const body = { action: 'start_draft', admin: adminToken() };
    const forDiv = waitingDiv ? { division: waitingDiv } : {};
    // the ready check (decision 54): starting leaves out whoever has not checked in. Say who first.
    const leftOutOk = () => {
      const out = ciOn ? ciSplit.out : [];
      return !out.length || confirm('Start the draft? ' + out.length + ' player' + (out.length === 1 ? ' has' : 's have') + ' not checked in and will be left out of it: ' + out.map(p => p.name).join(', ') + '.');
    };
    if (modeEl && modeEl.value === 'vote') {
      // the captain vote (decision 74): its settings saved first, then it starts
      const n = parseInt((document.getElementById('capNum') || {}).value, 10);
      if (!isFinite(n) || n < 2) return toast('Enter how many captains (2 or more)', true);
      if (!leftOutOk()) return;
      try {
        await api('/api/t/' + T.id + '/phase', Object.assign({ action: 'set_captain_mode', mode: 'vote', count: n, vote: readVoteFields() || undefined, admin: adminToken() }, forDiv));
        await api('/api/t/' + T.id + '/phase', { action: 'start_vote', admin: adminToken() });
        F.capSel = {};
        await refresh();
      } catch (e) { toast(e.message, true); }
      return;
    }
    if (rating) {
      const n = parseInt((document.getElementById('capNum') || {}).value, 10);
      if (!isFinite(n) || n < 2) return toast('Enter how many captains (2 or more)', true);
      if (ciOn && ciSplit.inn.length < n) return toast('Only ' + ciSplit.inn.length + ' players have checked in; need at least ' + n + ' for ' + n + ' captains', true);
      if (!leftOutOk()) return;
      // Make sure the number the organizer is looking at is the one the server uses, even if
      // the debounced save hasn't fired yet.
      try { await api('/api/t/' + T.id + '/phase', Object.assign({ action: 'set_captain_mode', mode: 'rating', count: n, admin: adminToken() }, forDiv)); }
      catch (e) { return toast(e.message, true); }
    } else {
      const ids = Object.keys(F.capSel);
      if (ids.length < 2) return toast('Mark at least 2 captains', true);
      const awol = ids.filter(id => ciOut[id]).map(id => (T.players.find(p => p.id === id) || {}).name).filter(Boolean);
      if (awol.length) return toast(awol.join(', ') + (awol.length === 1 ? ' has' : ' have') + ' not checked in, so cannot be captain. Check them in on the Players tab, or mark another captain.', true);
      if (!leftOutOk()) return;
      body.captainIds = ids;
      // a waiting division starts from the captains marked here, whatever its stored setting was
      if (waitingDiv) {
        try { await api('/api/t/' + T.id + '/phase', { action: 'set_captain_mode', mode: 'manual', division: waitingDiv, admin: adminToken() }); }
        catch (e) { return toast(e.message, true); }
      }
    }
    try {
      await api('/api/t/' + T.id + '/phase', body);
      F.capSel = {};
      await refresh();
    } catch (e) { toast(e.message, true); }
  };

  const ft = document.getElementById('formTeams');
  if (ft) ft.onclick = async () => {
    // locking leaves the players who have not checked in out of the bracket: say who, first
    if (playerCheckinOn()) {
      const { out, applies } = checkinSplit();
      if (applies && out.length
        && !confirm('Lock the entrants? ' + out.length + ' player' + (out.length === 1 ? ' has' : 's have') + ' not checked in and will not be in the bracket: ' + out.map(p => p.name).join(', ') + '.')) return;
    }
    try { await api('/api/t/' + T.id + '/phase', { action: 'form_teams', admin: adminToken() }); await refresh(); }
    catch (e) { toast(e.message, true); }
  };

  // premade: player sets/changes their own team name during signup
  const pmSave = document.getElementById('pmSave');
  if (pmSave) pmSave.onclick = async () => {
    const v = document.getElementById('pmName').value.trim();
    try {
      await api('/api/t/' + T.id + '/set_team_name', { teamName: v });
      toast(v ? 'Team name saved' : 'Team name cleared');
      await refresh();
    } catch (e) { toast(e.message, true); }
  };
  // premade: organizer edits any player's team name from the preview
  el.querySelectorAll('[data-pmedit]').forEach(a => a.onclick = (e) => {
    e.preventDefault();
    const p = T.players.find(x => x.id === a.dataset.pmedit);
    if (!p) return;
    modal(`<h3>Team name \u2014 ${esc(p.name)}</h3>
      <label>Team name <span class="muted small">(empty makes them a substitute)</span></label>
      <input type="text" id="pmeName" maxlength="30" autocomplete="off" value="${esc((p.teamName || '').trim())}">
      <div class="actions"><button class="btn ghost" id="pmeCancel">Cancel</button><button class="btn primary" id="pmeGo">Save</button></div>`, root => {
      root.querySelector('#pmeCancel').onclick = closeModal;
      root.querySelector('#pmeGo').onclick = async () => {
        try {
          await api('/api/t/' + T.id + '/set_team_name', { playerId: p.id, teamName: root.querySelector('#pmeName').value.trim(), admin: adminToken() });
          closeModal(); toast('Saved'); await refresh();
        } catch (e2) { toast(e2.message, true); }
      };
    });
  });

  // a player the check-in left out of the draft turns up late: an organizer puts them in the pool
  el.querySelectorAll('[data-latein]').forEach(btn => btn.onclick = async () => {
    const p = T.players.find(x => x.id === btn.dataset.latein);
    try {
      await api('/api/t/' + T.id + '/checkin_player', { playerId: btn.dataset.latein, value: 1, admin: adminToken() });
      toast((p ? p.name : 'They') + ' is in the player pool');
      await refresh();
    } catch (e) { toast(e.message, true); }
  });

  const undoBtn = document.getElementById('undoPickBtn');
  if (undoBtn) undoBtn.onclick = async () => {
    try {
      await api('/api/t/' + T.id + '/undo_pick', { token: myToken() });
      await refresh();
      toast('Pick undone');
    } catch (e) { toast(e.message, true); }
  };

  const dp = document.getElementById('draftPool');
  if (dp) {
    const turnTeam = T.draft ? T.draft.order[T.draft.current] : null;
    // a bounty auction (decision 103) has no picks: its players are bought on the Auction tab
    const canPick = !(T.draft && T.draft.auction) && (viewerIsAdmin() || (T.viewer && T.viewer.teamId && T.viewer.teamId === turnTeam));
    // the pool: not the players the check-in left out, nor requests never approved
    const free = T.players.filter(p => !p.teamId && !p.pending && !p.noShow).sort((a, b) => (b.rating || 0) - (a.rating || 0));
    if (!free.length) {
      dp.innerHTML = '<div class="empty">Pool is empty.</div>';
    } else {
      const tbl = document.createElement('table');
      tbl.innerHTML = '<thead><tr><th style="width:40px">#</th><th>Name</th><th style="width:90px">Rating</th><th style="width:90px"></th></tr></thead>';
      const tb = document.createElement('tbody');
      free.forEach((p, i) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td class="mono muted">${i + 1}</td><td>${esc(p.name)}</td><td class="mono">${p.rating != null ? p.rating : '\u2014'}</td>
          <td style="text-align:right">${canPick ? '<button class="btn amber small">Pick</button>' : ''}</td>`;
        const btn = tr.querySelector('button');
        if (btn) btn.onclick = async () => {
          try { await api('/api/t/' + T.id + '/pick', { playerId: p.id, token: myToken() }); await refresh(); }
          catch (e) { toast(e.message, true); }
        };
        tb.appendChild(tr);
      });
      tbl.appendChild(tb);
      dp.appendChild(tbl);
    }
  }

  for (const tg of el.querySelectorAll('[data-tgrid]')) {
    const ratingOf = pid => { const p = T.players.find(x => x.id === pid); return p && p.rating != null ? p.rating : null; };
    // does ANY team have a rating? if not, hide the per-player rating column and TOTAL row
    const anyRatings = T.players.some(p => p.rating != null);
    const which = tg.dataset.tgrid;
    const inGrid = which === 'all' ? T.teams
      : (which === '0' ? T.teams.filter(x => !((x.division || 0) >= 1 && (x.division || 0) <= T.divisions)) : divisionTeamsOf(parseInt(which, 10)));
    for (const team of inGrid.slice().sort((a, b) => a.seed - b.seed)) {
      const card = document.createElement('div');
      card.className = 'teamcard' + (((team.eliminated && !streamerMode) || team.withdrawn) ? ' elim' : '');

      // imported tournaments have no individual players/ratings — just show the team name
      if (T.imported) {
        card.innerHTML = `<h3><span>${esc(team.name)}</span><span class="seedtag">SEED ${shownSeed(team)}</span></h3>` +
          (team.finalRank ? `<div class="teamtotal"><span>PLACED</span><span class="mono">#${team.finalRank}</span></div>` : '');
        tg.appendChild(card);
        continue;
      }

      const openSlots = (T.status === 'draft' || T.status === 'signup') ? Math.max(0, T.teamSize - team.playerIds.length) : 0;
      const total = team.playerIds.reduce((sum, pid) => sum + (ratingOf(pid) || 0), 0);
      const canRename = admin || !!(T.viewer && T.viewer.teamId === team.id && T.teamSize > 1 && !team.captainRenamed);
      // taking a team out of a running Swiss (decision 94): the organizer, while its Swiss is on
      const canWithdraw = admin && T.status === 'running' && T.bracketType === 'swiss' && T.competition === 'team' && !team.withdrawn && swissOnFor(team);
      // replacing it in the playoffs by someone knocked out of the Swiss (decision 114)
      const canSubIn = admin && T.status === 'running' && T.bracketType === 'swiss' && !team.eliminated && !!playoffOpenMatchT(team.id);
      card.innerHTML = `<h3><span>${esc(team.name)}${team.withdrawn ? ' <span class="tc-out" title="' + esc('Withdrawn from the Swiss after round ' + (team.withdrawn.round || 0)) + '">WITHDRAWN</span>' : ''}${team.playoffReplacedBy ? ' <span class="tc-out" title="' + esc('Replaced in the playoffs by ' + teamName(team.playoffReplacedBy)) + '">REPLACED</span>' : ''}</span><span class="seedtag">SEED ${shownSeed(team)}</span>${canRename ? '<button class="btn ghost small" data-rename="' + team.id + '" style="margin-left:6px">Rename</button>' : ''}</h3>
        <ul>${team.playerIds.map(pid => {
          const r = ratingOf(pid);
          return `<li style="display:flex;justify-content:space-between;gap:8px"><span>${esc(playerName(pid))}${pid === team.captainId && T.teamSize > 1 ? '<span class="captag">CAPTAIN</span>' : ''}</span>${anyRatings ? '<span class="mono muted">' + (r != null ? r : '\u2014') + '</span>' : ''}</li>`;
        }).join('')}${
          Array(openSlots).fill('<li class="openslot">\u2014 open \u2014</li>').join('')}</ul>${
        anyRatings ? '<div class="teamtotal"><span>TOTAL</span><span class="mono' + (T.maxTeamRating != null && total > T.maxTeamRating ? ' warn' : '') + '">' + total + (T.maxTeamRating != null ? ' / ' + T.maxTeamRating : '') + '</span></div>' : ''}${
        canWithdraw ? '<div class="tc-actions"><button class="btn ghost small tc-withdraw" data-withdraw="' + team.id + '" title="It plays no more rounds of the Swiss">Withdraw</button></div>' : ''}${
        canSubIn ? '<div class="tc-actions"><button class="btn ghost small tc-subin" data-subin="' + team.id + '" title="Someone knocked out of the Swiss takes this place in the playoffs">Replace in the playoffs</button></div>' : ''}`;
      tg.appendChild(card);
    }
    tg.querySelectorAll('[data-withdraw]').forEach(b => b.onclick = () => openWithdraw(b.dataset.withdraw));
    tg.querySelectorAll('[data-subin]').forEach(b => b.onclick = () => openPlayoffReplace(b.dataset.subin));
    tg.querySelectorAll('[data-rename]').forEach(b => b.onclick = async () => {
      const tm = T.teams.find(x => x.id === b.dataset.rename);
      const name = prompt('New team name:', tm ? tm.name : '');
      if (!name || !name.trim()) return;
      try { await api('/api/t/' + T.id + '/rename_team', { teamId: b.dataset.rename, name: name.trim(), admin: adminToken() }); await refresh(); toast('Renamed'); }
      catch (e) { toast(e.message, true); }
    });
  }

  const divCount = document.getElementById('divCount');
  if (divCount) divCount.onchange = () => {
    const w = document.getElementById('divTopWrap');
    if (w) w.style.display = divCount.value === '2' ? 'inline-flex' : 'none';
  };
  const divApply = document.getElementById('divApply');
  if (divApply) divApply.onclick = async () => {
    const n = parseInt(document.getElementById('divCount').value, 10) || 1;
    const body = { divisions: n, admin: adminToken() };
    const topEl = document.getElementById('divTop');
    if (n === 2 && topEl && topEl.value) body.top = parseInt(topEl.value, 10) || 0;
    try { await api('/api/t/' + T.id + '/split_divisions', body); await refresh(); toast(n > 1 ? 'Split into ' + n + ' divisions' : 'One bracket'); }
    catch (e) { toast(e.message, true); }
  };
  document.querySelectorAll('[data-divteam]').forEach(sel => sel.onchange = async () => {
    const dv = parseInt(sel.value, 10);
    if (!dv) return;   // "-" is where a team without a division starts; it is not a choice
    try { await api('/api/t/' + T.id + '/set_division', { teamId: sel.dataset.divteam, division: dv, admin: adminToken() }); await refresh(); }
    catch (e) { toast(e.message, true); }
  });

  const sb = document.getElementById('startBracket');
  if (sb) sb.onclick = openStartConfig;
  const undoLast = document.getElementById('undoLastDrafted');
  if (undoLast) undoLast.onclick = async () => {
    try { await api('/api/t/' + T.id + '/undo_pick', { token: myToken() }); await refresh(); toast('Pick undone \u2014 draft reopened'); }
    catch (e) { toast(e.message, true); }
  };
  const ro = document.getElementById('reopen');
  if (ro) ro.onclick = async () => {
    // what reopening does depends on how the teams were made (decision 127)
    const what = T.formation === 'open'
      ? 'The teams stay as they are, unlocked, and the teams set aside at the lock come back.'
      : T.formation === 'draft'
        ? 'The draft is reset: the teams and every pick go, and the draft starts again from the beginning.'
        : 'The entrants are unlocked, and are locked again when you close the signups.';
    if (!confirm('Reopen signups? ' + what)) return;
    try { await api('/api/t/' + T.id + '/phase', { action: 'reopen_signups', admin: adminToken() }); await refresh(); }
    catch (e) { toast(e.message, true); }
  };
}

// The Swiss of a team's division has started and nothing after it (a final, deciders, playoffs)
// exists yet (decision 94).
function swissOnFor(tm) {
  const d = (tm && tm.division) || 0;
  const ms = (T.matches || []).filter(m => (m.division || 0) === d);
  return ms.some(m => m.bracket === 'sw') && !ms.some(m => m.bracket !== 'sw');
}
// Withdraw a team from the Swiss (decision 94): "mark a team as forfeit because they didnt show up".
// It plays no more rounds; its match still open is a win by forfeit for the opponent.
function openWithdraw(teamId) {
  const tm = T.teams.find(x => x.id === teamId);
  if (!tm) return;
  const open = (T.matches || []).find(m => m.bracket === 'sw' && (m.team1 === tm.id || m.team2 === tm.id)
    && (m.status === 'ready' || m.status === 'live' || m.status === 'waiting') && m.team1 && m.team2 && m.team1 !== 'BYE' && m.team2 !== 'BYE');
  const opp = open ? (open.team1 === tm.id ? open.team2 : open.team1) : null;
  modal(`<h3>Withdraw ${esc(tm.name)}?</h3>
    <p>It plays no more rounds of the Swiss.${opp ? ' Its round ' + open.round + ' match is a win by forfeit for <strong>' + esc(teamName(opp)) + '</strong>.' : ''}</p>
    <p class="muted small">Its results so far stay in the standings, at the bottom. This cannot be undone.</p>
    <div class="actions"><button class="btn ghost" id="wdCancel">Cancel</button><button class="btn danger" id="wdGo">Withdraw ${esc(tm.name)}</button></div>`, root => {
    root.querySelector('#wdCancel').onclick = closeModal;
    const go = root.querySelector('#wdGo');
    go.onclick = async () => {
      go.disabled = true;
      try { await api('/api/t/' + T.id + '/swiss_withdraw', { teamId: tm.id, admin: adminToken() }); closeModal(); toast(tm.name + ' withdrawn'); await refresh(); }
      catch (e) { go.disabled = false; toast(e.message, true); }
    };
  });
}

// ---- replacing someone in the playoffs of a Swiss (decision 114) ----
const PLAYOFF_BRACKETS = { wb: 1, lb: 1, gf: 1, '3p': 1 };
// The playoff match a team still has to play, or null.
function playoffOpenMatchT(teamId) {
  return (T.matches || []).find(m => PLAYOFF_BRACKETS[m.bracket] && m.status !== 'done' && m.status !== 'bye'
    && (m.team1 === teamId || m.team2 === teamId)) || null;
}
// Who can come in for `out`: its division's teams that never played in the playoffs (knocked out
// of the Swiss), or were replaced in them, in the order of the Swiss table.
function playoffBenchT(out) {
  const played = {};
  for (const m of (T.matches || [])) if (PLAYOFF_BRACKETS[m.bracket]) { if (m.team1) played[m.team1] = 1; if (m.team2) played[m.team2] = 1; }
  const order = Array.isArray(T.swissOrder) ? T.swissOrder : [];
  const pos = id => { const i = order.indexOf(id); return i < 0 ? 1e9 : i; };
  return (T.teams || []).filter(x => x.id !== out.id && (x.division || 0) === (out.division || 0) && (!played[x.id] || x.playoffReplacedBy))
    .sort((a, b) => pos(a.id) - pos(b.id) || (a.seed || 0) - (b.seed || 0));
}
function openPlayoffReplace(teamId) {
  const out = T.teams.find(x => x.id === teamId);
  const m = out ? playoffOpenMatchT(out.id) : null;
  if (!out || !m) return;
  const rec = {};
  for (const r of swissTable(T)) rec[r.id] = r;
  const bench = playoffBenchT(out);
  const opp = m.team1 === out.id ? m.team2 : m.team1;
  const started = m.status === 'live' || (Array.isArray(m.games) && m.games.length > 0) || !!m.pendingReport;
  const opts = bench.map(x => '<option value="' + esc(x.id) + '">' + esc(x.name)
    + (x.playoffReplacedBy ? ' (replaced in the playoffs)' : rec[x.id] ? ' (' + rec[x.id].w + '-' + rec[x.id].l + ' in the Swiss)' : '') + '</option>').join('');
  modal(`<h3>Replace ${esc(out.name)} in the playoffs</h3>
    <p class="muted small">Someone knocked out of the Swiss takes ${esc(out.name)}'s place: the playoff seed and the next match${opp ? ', against <strong>' + esc(teamName(opp)) + '</strong>' : ''}. Both keep their own Swiss record. ${esc(out.name)} leaves the playoffs, and the map and faction vetoes of that match start again.</p>
    ${started ? '<p class="warn small">That match has started. Enter its result first, then replace them for the next one.</p>' : ''}
    ${bench.length ? `<label>Who comes in</label>
      <div style="display:flex;gap:8px;align-items:center"><select id="prpSel" style="flex:1">${opts}</select>
        <button class="btn primary" id="prpGo"${started ? ' disabled' : ''}>Put them in</button></div>`
      : '<p class="muted small">Nobody is left to bring in.</p>'}
    <p class="muted small" style="margin-top:10px">Redoing the playoffs builds them again from the Swiss table, which undoes this.</p>
    <div class="actions"><button class="btn ghost" id="prpCancel">Cancel</button></div>`, root => {
    root.querySelector('#prpCancel').onclick = closeModal;
    const go = /** @type {HTMLButtonElement} */ (root.querySelector('#prpGo'));
    if (go) go.onclick = async () => {
      const sel = /** @type {HTMLSelectElement} */ (root.querySelector('#prpSel'));
      const inTeam = T.teams.find(x => x.id === sel.value);
      go.disabled = true;
      try {
        await api('/api/t/' + T.id + '/playoff_replace', { teamId: out.id, replacementId: sel.value, admin: adminToken() });
        closeModal();
        toast((inTeam ? inTeam.name : 'The replacement') + ' takes ' + out.name + '\u2019s place in the playoffs');
        await refresh();
      } catch (e) { go.disabled = false; toast(e.message, true); }
    };
  });
}

// ----- start-bracket config -----

function log2i(n) { let r = 0; while ((1 << r) < n) r++; return r; }
function nextPow2(n) { let p = 1; while (p < n) p *= 2; return p; }

function openStartConfig() {
  const n = T.teams.length;
  if (n < 2) return toast('Need at least 2 teams', true);

  const start = async (config) => {
    try {
      await api('/api/t/' + T.id + '/phase', { action: 'start_bracket', config, admin: adminToken() });
      closeModal();
      currentTab = 'bracket';
      syncTabURL();
      await refresh();
    } catch (e) { toast(e.message, true); }
  };

  if (T.competition === 'ffa') {
    return modal(`
      <h3>Start FFA rounds</h3>
      <p class="muted small">${n} entrants → round 1 gets ${Math.ceil(n / T.ffaCfg.perMatch)} lobb${Math.ceil(n / T.ffaCfg.perMatch) === 1 ? 'y' : 'ies'} of up to ${T.ffaCfg.perMatch}. ${T.ffaCfg.advance === 2 ? 'Top 2 advance from each lobby.' : 'Winners advance.'}</p>
      <div class="actions"><button class="btn ghost" id="cfgCancel">Cancel</button><button class="btn primary" id="cfgGo">Start</button></div>`,
      root => {
        root.querySelector('#cfgCancel').onclick = closeModal; if (typeof lockStartDialog === 'function') lockStartDialog(root);
        root.querySelector('#cfgGo').onclick = () => start({});
      });
  }

  // With divisions the lengths are set for the largest division; the others play the tail.
  const divs = divisionsOnT() ? T.divisions : 0;
  const sizes = [];
  for (let d = 1; d <= divs; d++) sizes.push(divisionTeamsOf(d).length);
  const R = log2i(nextPow2(divs ? Math.max.apply(null, sizes.concat([2])) : n));
  const divNote = divs ? '<p class="muted small">' + esc(sizes.map((k, i) => divisionNameOf(i + 1) + ' ' + k).join(', ') + ' teams.')
    + ' The lengths below are for the biggest division; a smaller one plays them counted back from the final: its final is the final below, its semi-finals the semi-finals below, and so on.</p>' : '';

  // A qualifying bracket, then playoffs (decision 84): its rounds, then the playoffs' lengths.
  const ep = (!divs && (T.bracketType === 'single' || T.bracketType === 'double')) ? elimPlanT() : null;
  if (ep) {
    if (n <= ep.cut) return toast('The playoffs take the last ' + ep.cut + ', so the qualifying bracket needs more than ' + ep.cut + ' teams (it has ' + n + ')', true);
    const dbl = T.bracketType === 'double';
    if (dbl && n < 3) return toast('Double elimination needs at least 3 teams', true);
    const sh = stageOneShapeT(nextPow2(n), dbl, ep.cut);
    const p = T.plan || {};
    const pr = !!T.perRoundBo;
    const wl = dbl ? p.wbList : p.roundsList;
    const qwD = r => (pr && Array.isArray(wl) && wl[r - 1] != null) ? wl[r - 1] : (dbl ? (p.wb || 3) : (p.early || 3));
    const qlD = q => (pr && Array.isArray(p.lbList) && p.lbList[q - 1] != null) ? p.lbList[q - 1] : (p.lb || 3);
    const row = (lbl, sel) => `<div class="row" style="align-items:center;margin:6px 0"><div style="flex:1">${esc(lbl)}</div><div style="width:110px">${sel}</div></div>`;
    const wRows = [], lRows = [];
    for (let r = 1; r <= sh.wbRounds; r++) wRows.push(row('Round ' + r + (r === sh.wbRounds ? ' (its winners go to the playoffs)' : ''), boSelect('bo_qw' + r, qwD(r))));
    for (let q = 1; q <= sh.lbRounds; q++) lRows.push(row('Round ' + q + (q === sh.lbRounds ? ' (its winners go to the playoffs)' : ''), boSelect('bo_ql' + q, qlD(q))));
    const poDbl = ep.type === 'double';
    return modal(`
      <h3>Bracket setup: qualifying bracket, then playoffs</h3>
      <p class="muted small">${n} teams. The ${dbl ? 'double' : 'single'} elimination bracket is played until ${ep.cut} are left; those ${ep.cut} then start again at 0 losses in a ${ep.type} elimination playoff bracket, built here when the qualifying bracket is over (the unbeaten seeded first).</p>
      <label>${dbl ? 'Qualifying bracket, winners side' : 'Qualifying bracket'}</label>${wRows.join('')}
      ${dbl ? '<label>Qualifying bracket, losers side</label>' + lRows.join('') : ''}
      <label>Playoffs (${ep.cut} teams, ${ep.type} elimination)</label>
      ${row(poDbl ? 'Winners bracket rounds' : 'Rounds before the final', boSelect('bo_po', ep.bo))}
      ${poDbl ? row('Losers bracket rounds', boSelect('bo_polb', ep.lbBo || 3)) : ''}
      ${row(poDbl ? 'Grand final' : 'Final', boSelect('bo_pofin', ep.fin))}
      ${(!poDbl && ep.cut >= 4) ? `<label style="display:flex;align-items:center;gap:9px;cursor:pointer;text-transform:none;font-family:var(--body);font-size:13px;color:var(--text);margin-top:10px">
        <input type="checkbox" id="cfgPoThird"${ep.third ? ' checked' : ''}> 3rd place match in the playoffs</label>` : ''}
      <div class="actions"><button class="btn ghost" id="cfgCancel">Cancel</button><button class="btn primary" id="cfgGo">Generate bracket</button></div>`,
      root => {
        root.querySelector('#cfgCancel').onclick = closeModal; if (typeof lockStartDialog === 'function') lockStartDialog(root);
        root.querySelector('#cfgGo').onclick = () => {
          const v = id => parseInt(root.querySelector('#' + id).value, 10);
          const cfg = { stage2: 1, s2CutTo: ep.cut, s2Type: ep.type, s2Bo: v('bo_po'), s2LbBo: poDbl ? v('bo_polb') : 3, s2Final: v('bo_pofin'), s2Gf: v('bo_pofin') };
          const third = root.querySelector('#cfgPoThird');
          cfg.s2Third = (third && third.checked) ? 1 : 0;
          const wb = [];
          for (let r = 1; r <= sh.wbRounds; r++) wb.push(v('bo_qw' + r));
          if (dbl) { cfg.wb = wb; cfg.lb = []; for (let q = 1; q <= sh.lbRounds; q++) cfg.lb.push(v('bo_ql' + q)); }
          else cfg.rounds = wb;
          start(cfg);
        };
      });
  }

  if (T.bracketType === 'single') {
    const rows = [];
    for (let r = 1; r <= R; r++) {
      const lbl = r === R ? 'Final' : r === R - 1 ? 'Semifinals' : r === R - 2 ? 'Quarterfinals' : 'Round ' + r;
      const p = T.plan || {};
      const dflt = (T.perRoundBo && Array.isArray(p.roundsList) && p.roundsList[r - 1] != null)
        ? p.roundsList[r - 1]
        : (r === R ? (p.final || 5) : r === R - 1 ? (p.semi || 3) : (p.early || 3));
      rows.push(`<div class="row" style="align-items:center;margin:6px 0"><div style="flex:1">${lbl}</div><div style="width:110px">${boSelect('bo_r' + r, dflt)}</div></div>`);
    }
    // A 3rd place match needs two real semi-finals, so four players, and no divisions.
    const thirdOK = n >= 4 && !((T.divisions || 0) > 1);
    return modal(`
      <h3>Bracket setup — single elimination</h3>
      <p class="muted small">${n} teams, ${R} round${R > 1 ? 's' : ''}. Set the best-of per round.</p>
      ${divNote}
      ${rows.join('')}
      ${thirdOK ? `<label style="display:flex;align-items:center;gap:9px;cursor:pointer;text-transform:none;font-family:var(--body);font-size:13px;color:var(--text);margin-top:10px">
        <input type="checkbox" id="cfgThird"${T.plan && T.plan.thirdPlace ? ' checked' : ''}> 3rd place match: the two beaten semi-finalists play for 3rd (same length as the semi-finals)
      </label>` : ''}
      <div class="actions"><button class="btn ghost" id="cfgCancel">Cancel</button><button class="btn primary" id="cfgGo">Generate bracket</button></div>`,
      root => {
        root.querySelector('#cfgCancel').onclick = closeModal; if (typeof lockStartDialog === 'function') lockStartDialog(root);
        root.querySelector('#cfgGo').onclick = () => {
          const rounds = [];
          for (let r = 1; r <= R; r++) rounds.push(parseInt(root.querySelector('#bo_r' + r).value, 10));
          const third = root.querySelector('#cfgThird');
          start({ rounds, thirdPlace: third && third.checked ? 1 : 0 });
        };
      });
  }

  if (T.bracketType === 'double') {
    if (n < 3) return toast('Double elimination needs at least 3 teams', true);
    const lbR = 2 * R - 2;
    const wbRows = [], lbRows = [];
    const p = T.plan || {};
    const pr = !!T.perRoundBo;
    const wbDflt = r => (pr && Array.isArray(p.wbList) && p.wbList[r - 1] != null) ? p.wbList[r - 1] : (r === R ? (p.wbFinal || 3) : (p.wb || 3));
    const lbDflt = q => (pr && Array.isArray(p.lbList) && p.lbList[q - 1] != null) ? p.lbList[q - 1] : (q === lbR ? (p.lbFinal || 3) : (p.lb || 3));
    for (let r = 1; r <= R; r++) {
      const lbl = r === R ? 'Final' : r === R - 1 ? 'Semis' : 'Round ' + r;
      wbRows.push(`<div class="row" style="align-items:center;margin:6px 0"><div style="flex:1">${lbl}</div><div style="width:110px">${boSelect('bo_wb' + r, wbDflt(r))}</div></div>`);
    }
    for (let q = 1; q <= lbR; q++) {
      const lbl = q === lbR ? 'Final' : 'Round ' + q;
      lbRows.push(`<div class="row" style="align-items:center;margin:6px 0"><div style="flex:1">${lbl}</div><div style="width:110px">${boSelect('bo_lb' + q, lbDflt(q))}</div></div>`);
    }
    return modal(`
      <h3>Bracket setup — double elimination</h3>
      <p class="muted small">${n} teams. Winners bracket: ${R} rounds, losers bracket: ${lbR} rounds.</p>
      ${divNote}
      <label>Winners bracket</label>${wbRows.join('')}
      <label>Losers bracket</label>${lbRows.join('')}
      <label>Grand final</label>
      <div class="row" style="align-items:center;margin:6px 0"><div style="flex:1">Grand final</div><div style="width:110px">${boSelect('bo_gf', (T.plan && T.plan.gf) || 5)}</div></div>
      <label style="display:flex;align-items:center;gap:9px;cursor:pointer;text-transform:none;font-family:var(--body);font-size:13px;color:var(--text)">
        <input type="checkbox" id="cfgHcap" ${T.plan && !T.plan.lbHandicap ? '' : 'checked'}> Upper bracket finalist starts the grand final 1-0 up
      </label>
      <div class="actions"><button class="btn ghost" id="cfgCancel">Cancel</button><button class="btn primary" id="cfgGo">Generate bracket</button></div>`,
      root => {
        root.querySelector('#cfgCancel').onclick = closeModal; if (typeof lockStartDialog === 'function') lockStartDialog(root);
        root.querySelector('#cfgGo').onclick = () => {
          const wb = [], lb = [];
          for (let r = 1; r <= R; r++) wb.push(parseInt(root.querySelector('#bo_wb' + r).value, 10));
          for (let q = 1; q <= lbR; q++) lb.push(parseInt(root.querySelector('#bo_lb' + q).value, 10));
          start({ wb, lb, gf: parseInt(root.querySelector('#bo_gf').value, 10), lbHandicap: root.querySelector('#cfgHcap').checked });
        };
      });
  }

  // swiss
  const sp = T.plan || {};
  // the rounds planned on the hosting form or the Format panel (decision 61), else enough rounds to
  // find a winner for this field
  const planR = swissRoundsSet(T);
  const defR = planR || Math.max(1, R);
  // With divisions (decision 77) every division plays its own Swiss with these settings, so the
  // smallest one is the field that runs out of fresh opponents first.
  const nField = divs ? Math.min.apply(null, sizes) : n;
  // each team can meet every other team once: n - 1 rounds, or n with an odd field (a bye each)
  const freshR = nField % 2 ? nField : nField - 1;
  // Record cuts and stage 2 are decided on the create form / format panel, not here. The
  // dialog reflects them so nobody starts a LotS bracket wondering where the settings went.
  const cutW = parseInt(sp.winCut, 10) || 0;
  const cutL = parseInt(sp.lossCut, 10) || 0;
  const cutsOn = !!(cutW || cutL);
  const cutRounds = (cutW && cutL) ? (cutW + cutL - 1) : (cutW || cutL);
  const s2On = !!sp.stage2;
  const s2Cut = parseInt(sp.s2CutTo, 10) || 8;
  const cutBits = [];
  if (cutW) cutBits.push(cutW + ' win' + (cutW === 1 ? '' : 's') + ' advances');
  if (cutL) cutBits.push(cutL + ' loss' + (cutL === 1 ? '' : 'es') + ' eliminates');
  const comfy = cutsOn ? Math.pow(2, Math.max(cutW, cutL) + 1) : 0;
  return modal(`
    <h3>Swiss setup</h3>
    <p class="muted small">${divs ? esc(sizes.map((k, i) => divisionNameOf(i + 1) + ' ' + k).join(', ') + ' teams. Every division plays its own Swiss with these settings: ' + (s2On ? 'its own rounds and table, then its own playoffs' : 'its own rounds, table and final') + ', on its own tab.') : n + ' teams.'} ${cutsOn
      ? 'Teams leave the stage the moment they hit either mark; pairings stay inside a score group and rematches are avoided.'
      : 'Everyone plays every round; pairings by standings, rematches avoided.'}</p>
    ${cutsOn ? `<div class="infocell" style="margin:0 0 12px">
      <div class="mono small muted">FORMAT</div>
      <div>${esc(cutBits.join(' \u00b7 '))}</div>
      <div class="muted small" style="margin-top:4px">At most ${cutRounds} round${cutRounds === 1 ? '' : 's'} per team${sp.decidingBo ? ' \u00b7 Bo' + sp.decidingBo + ' when a win qualifies or a loss eliminates' : ''}</div>
      ${nField < comfy ? `<div class="muted small" style="margin-top:6px">${nField} teams is a small field for this - below ${comfy} the draw can run out of fresh opponents and may have to repeat a pairing.</div>` : ''}
      ${nextPow2(nField) !== nField ? `<div class="muted small" style="margin-top:6px">${nField} is not a power of two, so some rounds need a bye. A bye is a free win, so the number reaching ${cutW || '-'} wins can vary.</div>` : ''}
    </div>` : ''}
    ${s2On ? `<div class="infocell" style="margin:0 0 12px">
      <div class="mono small muted">SECOND STAGE</div>
      <div>${divs ? (sizes.every(k => k === s2Cut) ? 'All ' + s2Cut : 'The top ' + s2Cut) + ' of every division go through to its own' : (s2Cut === n ? 'All ' + n : 'Top ' + s2Cut) + ' go through to a'} ${sp.s2Type === 'double' ? 'double' : 'single'}-elimination playoff bracket${sp.s2Type !== 'double' && sp.s2Third && !divs ? ' with a 3rd place match' : ''}${swissSplitOn(T) ? ': ' + esc(swissSplitText(s2Cut)) : ''}</div>
      ${divs && sizes.some(k => k < s2Cut) ? `<div class="small warn" style="margin-top:4px">${esc(divisionNameOf(sizes.findIndex(k => k < s2Cut) + 1))} has only ${sizes.find(k => k < s2Cut)} teams: lower the number going through on the Format panel first.</div>` : ''}
      <div class="muted small" style="margin-top:4px">Built automatically in this same tournament when the Swiss stage ends.</div>
    </div>` : ''}
    <div id="swRoundsWrap" style="display:${cutsOn ? 'none' : ''}">
      <label>Number of rounds</label>
      <input type="number" id="swRounds" min="1" max="15" value="${defR}" autocomplete="off">
      <div class="muted small" id="swRoundsNote" style="margin-top:4px"></div>
    </div>
    <label>Each match is</label>
    <select id="swBo"><option value="1"${sp.bo === 1 ? ' selected' : ''}>Bo1</option><option value="3"${sp.bo !== 1 ? ' selected' : ''}>Bo3</option></select>
    <div id="swFinalWrap" style="display:${s2On ? 'none' : ''}">
      <label style="display:flex;align-items:center;gap:9px;cursor:pointer;text-transform:none;font-family:var(--body);font-size:13px;color:var(--text);margin-top:16px">
        <input type="checkbox" id="swFinal" ${sp.final === 0 ? '' : 'checked'}> Final between the top 2 after the last round
      </label>
      <div id="swFinalBoWrap"><label>Final is</label>${boSelect('swFinalBo', sp.finalBo || 5)}</div>
    </div>
    <label style="display:${cutsOn ? 'none' : 'flex'};align-items:center;gap:9px;cursor:pointer;text-transform:none;font-family:var(--body);font-size:13px;color:var(--text)">
      <input type="checkbox" id="swFast" ${sp.fast ? 'checked' : ''}> Fast pairing - a team's next round starts as soon as another team has finished the same round
    </label>
    <div class="actions"><button class="btn ghost" id="cfgCancel">Cancel</button><button class="btn primary" id="cfgGo">Start round 1</button></div>`,
    root => {
      const fin = root.querySelector('#swFinal');
      fin.onchange = () => { root.querySelector('#swFinalBoWrap').style.display = fin.checked ? '' : 'none'; };
      // where the number came from, and a field too small for it (decision 61)
      const rIn = root.querySelector('#swRounds');
      const rNote = root.querySelector('#swRoundsNote');
      const syncRounds = () => {
        const v = parseInt(rIn.value, 10) || 0;
        const bits = [];
        if (planR && v === planR) bits.push('As planned on the Format panel.');
        if (freshR >= 1 && v > freshR) bits.push((divs ? 'The smallest division (' + nField + ' teams)' : n + ' teams') + ' can only play ' + freshR + ' round' + (freshR === 1 ? '' : 's') + ' without someone meeting the same opponent twice.');
        // every round of an odd field has a bye, and nobody gets two (decision 89): the start refuses more
        // (always with the line above: an odd field meets everyone in as many rounds as it has teams)
        const over = cutsOn ? null : (divs ? sizes.map((k, i) => ({ k, nm: divisionNameOf(i + 1) })) : [{ k: n, nm: '' }]).find(f => f.k % 2 === 1 && v > f.k);
        if (over) bits.push((over.nm ? over.nm + ' has ' + over.k + ' teams, so at most ' : 'With ' + over.k + ' teams at most ') + over.k + ' rounds: every round has a bye, and nobody gets a second one.');
        rNote.textContent = bits.join(' ');
        rNote.className = 'small ' + (freshR >= 1 && v > freshR ? 'warn' : 'muted');
      };
      rIn.addEventListener('input', syncRounds);
      syncRounds();
      root.querySelector('#cfgCancel').onclick = closeModal; if (typeof lockStartDialog === 'function') lockStartDialog(root);
      root.querySelector('#cfgGo').onclick = () => {
        const cfg = {
          rounds: parseInt(root.querySelector('#swRounds').value, 10) || defR,
          bo: parseInt(root.querySelector('#swBo').value, 10),
          final: s2On ? false : fin.checked,
          finalBo: parseInt(root.querySelector('#swFinalBo').value, 10),
          fast: cutsOn ? false : root.querySelector('#swFast').checked
        };
        // pass the configured extras through explicitly so the server never has to guess
        if (cutsOn) { cfg.winCut = cutW; cfg.lossCut = cutL; cfg.decidingBo = parseInt(sp.decidingBo, 10) || 0; }
        if (s2On) {
          cfg.stage2 = 1; cfg.s2CutTo = s2Cut; cfg.s2Type = sp.s2Type || 'single';
          cfg.s2Bo = parseInt(sp.s2Bo, 10) || 3; cfg.s2Final = parseInt(sp.s2Final, 10) || 5; cfg.s2Gf = parseInt(sp.s2Gf, 10) || 5;
          cfg.s2Third = sp.s2Third ? 1 : 0;
          cfg.s2Split = swissSplitOn(T) ? 1 : 0;
        }
        start(cfg);
      };
    });
}

