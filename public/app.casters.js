// The casters page, /casters (decision 107; assigning casters, decision 108): every tournament and who casts it, for the caster role,
// site admins and tournament directors. A caster signs up to cast a tournament here, or leaves one;
// organizers still add and remove casters on the tournament itself. Look A of the three shown to
// Nuggets: one card per tournament with a date tile, in sections that fold, the casters as chips,
// and a dashed amber box where a tournament has none.
// Nuggets: "there needs to be a good ui that shows upcoming tourneys, completed tourneys and drafts
// all categorized, and minimizable and clearly show who is caster where and where casters are
// missing."

// manage: the viewer is a site admin or director, who assign casters (decision 108); roster: the casters
let _cst = { list: [], me: null, filter: 'all', q: '', shown: 20, manage: false, roster: [] };

// Which sections are open, remembered per browser. Completed starts closed.
const CST_SECTION_DEFAULTS = { ongoing: true, upcoming: true, drafts: true, completed: false };
function cstSectionOpen(key) {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('faf_caster_sections') || '{}') || {}; } catch (e) { saved = {}; }
  return saved[key] !== undefined ? !!saved[key] : CST_SECTION_DEFAULTS[key] !== false;
}
function setCstSectionOpen(key, open) {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('faf_caster_sections') || '{}') || {}; } catch (e) { saved = {}; }
  saved[key] = open ? 1 : 0;
  try { localStorage.setItem('faf_caster_sections', JSON.stringify(saved)); } catch (e) {}
}

// Who may open the page, as far as the client knows (the server decides): the role, site admins
// and directors. Used for the CASTERS button in the top bar.
function mayOpenCasters() {
  const u = (typeof fafAuth !== 'undefined' && fafAuth.user) || {};
  return !!(u.caster || u.director || siteAdmin());
}

async function renderCasters() {
  setTitle('Casters');
  if (typeof stopPoll === 'function') stopPoll();
  drawTopbar('');
  const app = document.getElementById('app');
  app.innerHTML = '<div class="page cst-page"><div id="cstBody"><div class="panel"><div class="empty">Loading...</div></div></div></div>';
  let st = null;
  try { st = await (await fetch('/api/caster_status')).json(); } catch (e) {}
  if (location.pathname !== '/casters') return;   // left the page meanwhile
  const body = document.getElementById('cstBody');
  if (!body) return;
  if (!st || !st.oauth) {
    body.innerHTML = '<div class="panel"><div class="empty">FAF login is not set up on this server yet, so casters cannot be confirmed. Ask a site admin.</div></div>';
    return;
  }
  if (!st.loggedIn) {
    body.innerHTML = `<div class="panel section"><h2>Log in first</h2>
      <p class="muted small">The casters page is tied to your FAF account. Log in, then ask for the caster role here: a site admin or tournament director confirms it.</p>
      <button class="btn primary" id="cstLogin">Log in with FAF</button></div>`;
    document.getElementById('cstLogin').onclick = () => { location.href = '/auth/faf/login?returnTo=' + encodeURIComponent('/casters'); };
    return;
  }
  if (!st.allowed) {
    if (st.pending) {
      body.innerHTML = `<div class="panel section"><h2>Request sent</h2>
        <p class="muted small">Your request for the caster role is waiting for a site admin or tournament director. This page opens once it is approved.</p></div>`;
      return;
    }
    body.innerHTML = `<div class="panel section"><h2>Ask for the caster role</h2>
      <p class="muted small">Logged in as <strong>${esc(st.name || '')}</strong>. Casters see every tournament and who casts it, and can sign up to cast one. As a tournament's caster you can read everything on it, including all chats, hidden maps and vetoes. A site admin or tournament director confirms each caster.</p>
      <label>Message <span class="muted small">(optional)</span></label>
      <input type="text" id="cstMsg" maxlength="300" autocomplete="off" placeholder="Who are you, where do you cast?">
      <div style="margin-top:12px"><button class="btn primary" id="cstReq">Ask for the caster role</button></div></div>`;
    document.getElementById('cstReq').onclick = async () => {
      try {
        await api('/api/caster_request', { message: document.getElementById('cstMsg').value });
        toast('Request sent');
        renderCasters();
      } catch (e) { toast(e.message, true); }
    };
    return;
  }
  await cstLoad();
}

async function cstLoad() {
  let data = null;
  try { data = await api('/api/casters'); }
  catch (e) {
    const body = document.getElementById('cstBody');
    if (body) body.innerHTML = '<div class="panel"><div class="empty">' + esc(e.message) + '</div></div>';
    return;
  }
  if (location.pathname !== '/casters') return;
  _cst.list = (data && data.list) || [];
  _cst.me = (data && data.me) || null;
  _cst.manage = !!(data && data.manage);
  _cst.roster = (data && data.roster) || [];
  cstDraw();
}

// ---- what a tournament is to this page ----
const cstOver = t => t.status === 'finished' || !!t.abandoned;
const cstOngoing = t => !!t.published && !t.abandoned && ['draft', 'drafted', 'running'].indexOf(t.status) >= 0;
const cstUpcoming = t => !!t.published && !t.abandoned && t.status === 'signup';
const cstMissing = t => !cstOver(t) && !(t.casters || []).length;

// The day to show: the next event day that has not passed (a day counts until 12 hours after it
// started), the last one once all have; a single-day event's date.
function cstDay(t) {
  const days = dayStartList(t);
  if (!days.length) return { v: t.eventDate || null, n: 0, of: 0 };
  const now = Date.now();
  const at = s => s.iso ? new Date(s.iso).getTime() : new Date(s.day + 'T23:59:59Z').getTime();
  let pick = days.find(s => at(s) + (s.iso ? 12 * 3600000 : 0) >= now);
  if (!pick || cstOver(t)) pick = cstOver(t) ? days[0] : days[days.length - 1];
  return { v: pick.iso || pick.day, n: pick.n, of: days.length };
}
function cstMs(v) {
  if (!v) return 0;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(v + 'T00:00:00Z') : new Date(v);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}
// weekday, day, month and time for the date tile, in the viewer's zone and clock
function cstTile(v) {
  if (!v) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(v);
  const d = dateOnly ? new Date(v + 'T00:00:00Z') : new Date(v);
  if (isNaN(d.getTime())) return null;
  const tz = dateOnly ? 'UTC' : resolvedTZ();
  const p = {};
  try { for (const x of new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: '2-digit', month: 'short', timeZone: tz }).formatToParts(d)) p[x.type] = x.value; }
  catch (e) { return null; }
  let time = '';
  if (!dateOnly) { try { time = fmtTimePart(d, tz); } catch (e) {} }
  return { wd: String(p.weekday || '').toUpperCase(), d: p.day || '', m: String(p.month || '').toUpperCase(), t: time, title: fmtDateTime(v) };
}
// "in 3 days" / "in 5 h" / "in 20 min"; null once it has started
function cstEta(v) {
  const ms = cstMs(v) - Date.now();
  if (!v || !(ms > 0)) return null;
  if (ms < 3600000) return 'in ' + Math.max(1, Math.floor(ms / 60000)) + ' min';
  if (ms < 86400000) return 'in ' + Math.floor(ms / 3600000) + ' h';
  const d = Math.floor(ms / 86400000);
  return 'in ' + d + ' day' + (d === 1 ? '' : 's');
}
function cstKind(t) {
  if (t.competition === 'ffa') return 'FFA';
  return t.teamSize + 'v' + t.teamSize + ' ' + ({ single: 'SE', double: 'DE', swiss: 'Swiss' }[t.bracketType] || '');
}
// players, and the teams once there are any (a team event's players sign up one by one)
function cstSize(t) {
  const pl = (t.players || 0) + ' player' + (t.players === 1 ? '' : 's');
  if (t.competition === 'ffa' || t.teamSize === 1 || !t.teams) return pl;
  return t.teams + ' team' + (t.teams === 1 ? '' : 's') + ' &middot; ' + pl;
}

function cstCard(t) {
  const day = cstDay(t);
  const tile = cstTile(day.v);
  const over = cstOver(t);
  const casters = t.casters || [];
  const myId = _cst.me && _cst.me.fafId;
  const cls = over ? 'done' : (cstOngoing(t) ? 'live' : (casters.length ? 'ok' : 'miss'));
  // site admins and directors (decision 108): a cross on each caster to take them off, and Assign
  const manage = _cst.manage && !over;
  const chips = (casters.length
    ? '<span class="cst-chips">' + casters.map(c => '<span class="cst-chip' + (c.fafId === myId ? ' you' : '') + '" title="FAF id ' + esc(c.fafId) + '">' + esc(c.name) + (c.fafId === myId ? ' <i>(you)</i>' : '')
      + (manage ? '<button type="button" class="cst-x" data-cstunassign="' + esc(t.id) + '" data-fid="' + esc(c.fafId) + '" title="Take ' + esc(c.name) + ' off as caster" aria-label="Take ' + esc(c.name) + ' off as caster">&times;</button>' : '')
      + '</span>').join('') + '</span>'
    : (over ? '<span class="cst-none">Not cast</span>' : '<span class="cst-missing">No casters yet</span>'))
    + (manage ? '<button type="button" class="btn ghost small cst-assign" data-cstassign="' + esc(t.id) + '">+ Assign</button>' : '');
  const metaParts = [esc(cstKind(t)), cstSize(t)];
  if (day.of) metaParts.push(day.n > 1 && !over ? 'day ' + day.n + ' of ' + day.of : day.of + ' days');
  if (t.seriesName) metaParts.push('<span class="tseries">' + esc(t.seriesName) + '</span>');
  const state = t.published
    ? '<span class="pill ' + esc(statusPillClass(t)) + '">' + esc(statusPillLabel(t)) + '</span>'
    : '<span class="idbadge late cst-draftbadge" title="Not published yet: players cannot see it">draft &middot; not public</span>';
  const eta = !over ? cstEta(day.v) : null;
  let act = '';
  if (t.mine && !over) act = '<button class="btn ghost small" data-cstleave="' + esc(t.id) + '">Leave</button>';
  else if (t.canJoin) act = '<button class="btn amber small" data-cstjoin="' + esc(t.id) + '">Cast this</button>';
  else if (t.plays && !over) act = '<button class="btn ghost small" disabled title="You play in this tournament, so you cannot cast it">You play here</button>';
  return `<div class="cst-card ${cls}${t.mine ? ' mine' : ''}" data-cstid="${esc(t.id)}">
    <div class="cst-date"${tile ? ' title="' + esc(tile.title) + '"' : ''}>${tile
      ? '<span class="cd-wd">' + esc(tile.wd) + '</span><span class="cd-d">' + esc(tile.d) + '</span><span class="cd-m">' + esc(tile.m) + '</span>' + (tile.t ? '<span class="cd-t">' + esc(tile.t) + '</span>' : '')
      : '<span class="cd-tba">Date<br>not set</span>'}</div>
    <div class="cst-main">
      <div class="tname"><a href="/t/${esc(t.id)}">${esc(t.name)}</a>${t.category ? ' <span class="catbox ' + (t.category === 'official' ? 'official' : 'community') + '">' + (t.category === 'official' ? 'OFFICIAL' : 'COMMUNITY') + '</span>' : ''}</div>
      <div class="tlist-meta">${metaParts.join(' &middot; ')}</div>
      <div class="cst-crow"><span class="cst-clabel">Casters</span>${chips}</div>
    </div>
    <div class="cst-side">${state}${eta ? '<span class="countchip">' + esc(eta) + '</span>' : ''}${act}</div>
  </div>`;
}

function cstMatches(t) {
  const f = _cst.filter;
  if (f === 'missing' && !cstMissing(t)) return false;
  if (f === 'mine' && !t.mine) return false;
  const q = _cst.q.trim().toLowerCase();
  if (q && String(t.name || '').toLowerCase().indexOf(q) < 0 && String(t.seriesName || '').toLowerCase().indexOf(q) < 0) return false;
  return true;
}

function cstDraw() {
  const body = document.getElementById('cstBody');
  if (!body) return;
  const all = _cst.list;
  const soonest = (a, b) => {
    const am = cstMs(cstDay(a).v), bm = cstMs(cstDay(b).v);
    if (!am && !bm) return (b.createdAt || 0) - (a.createdAt || 0);
    if (!am) return 1;
    if (!bm) return -1;
    return am - bm;
  };
  const latest = (a, b) => (cstMs(b.eventDate) || b.createdAt || 0) - (cstMs(a.eventDate) || a.createdAt || 0);
  const shown = all.filter(cstMatches);
  const sections = [
    { key: 'ongoing', title: 'Ongoing', items: shown.filter(cstOngoing).sort(soonest), any: all.some(cstOngoing), empty: 'Nothing is running.' },
    { key: 'upcoming', title: 'Upcoming', items: shown.filter(cstUpcoming).sort(soonest), any: true, empty: 'Nothing coming up.' },
    { key: 'drafts', title: 'Drafts', items: shown.filter(t => !t.published).sort(soonest), any: all.some(t => !t.published),
      note: 'Not published yet: players cannot see these. You can sign up to cast one already.', draft: true },
    { key: 'completed', title: 'Completed', items: shown.filter(t => t.published && cstOver(t)).sort(latest), any: all.some(t => t.published && cstOver(t)), empty: 'Nothing finished yet.' }
  ].filter(s => s.any);

  const missing = all.filter(t => t.published && cstMissing(t)).length;
  const youCast = all.filter(t => t.mine && !cstOver(t)).length;
  const ongoing = all.filter(cstOngoing).length;
  const nMissing = all.filter(cstMissing).length, nMine = all.filter(t => t.mine).length;
  const filtered = _cst.filter !== 'all' || !!_cst.q.trim();

  body.innerHTML = `<div class="cst-top">
      <div><h1>Casters</h1><p class="muted small">Every tournament and who casts it. Sign up where casters are missing: as a tournament's caster you can read everything on it, including all chats, hidden maps and vetoes.</p></div>
      <div class="cst-stats">
        <div class="cst-stat warn"><b>${missing}</b><span>without casters</span></div>
        <div class="cst-stat you"><b>${youCast}</b><span>you cast</span></div>
        <div class="cst-stat live"><b>${ongoing}</b><span>ongoing</span></div>
      </div>
    </div>
    <div class="cst-bar">
      <span class="hb-seg">
        <button type="button" class="hb-chip${_cst.filter === 'all' ? ' on' : ''}" data-cstf="all">All</button>
        <button type="button" class="hb-chip${_cst.filter === 'missing' ? ' on' : ''}" data-cstf="missing">Without casters (${nMissing})</button>
        <button type="button" class="hb-chip${_cst.filter === 'mine' ? ' on' : ''}" data-cstf="mine">Mine (${nMine})</button>
      </span>
      <input type="text" class="hb-search" id="cstQ" placeholder="Search tournaments" autocomplete="off" value="${esc(_cst.q)}">
    </div>
    ${sections.map(s => {
      const open = cstSectionOpen(s.key);
      const miss = s.key === 'completed' ? 0 : s.items.filter(cstMissing).length;
      const items = s.key === 'completed' ? s.items.slice(0, _cst.shown) : s.items;
      const more = s.key === 'completed' && s.items.length > items.length
        ? '<div class="cst-more"><button type="button" class="btn ghost small" id="cstMore">Show ' + Math.min(20, s.items.length - items.length) + ' more (' + (s.items.length - items.length) + ' left)</button></div>' : '';
      return `<div class="panel section cst-sec${s.draft ? ' draft-panel' : ''}" data-cstsec="${s.key}">
        <h2 class="collapsy" data-csttoggle="${s.key}" role="button" tabindex="0" aria-expanded="${open ? 'true' : 'false'}">
          <span class="collapsy-caret">${open ? '&#9662;' : '&#9656;'}</span> ${esc(s.title)} <span class="h2-strong">(${s.items.length})</span>${miss ? ' <span class="cst-hmiss">' + miss + ' without casters</span>' : ''}
        </h2>
        <div class="sec-body"${open ? '' : ' hidden'}>
          ${s.note ? '<p class="muted small sec-note">' + esc(s.note) + '</p>' : ''}
          ${items.length ? items.map(cstCard).join('') : '<div class="empty">' + esc(filtered ? 'Nothing here matches.' : (s.empty || 'Nothing here.')) + '</div>'}
          ${more}
        </div>
      </div>`;
    }).join('')}`;

  body.querySelectorAll('[data-cstf]').forEach(b => b.onclick = () => { _cst.filter = b.dataset.cstf; cstDraw(); });
  const q = document.getElementById('cstQ');
  if (q) q.oninput = () => {
    _cst.q = q.value;
    const pos = q.selectionStart;
    cstDraw();
    const q2 = document.getElementById('cstQ');
    if (q2) { q2.focus(); try { q2.setSelectionRange(pos, pos); } catch (e) {} }
  };
  body.querySelectorAll('[data-csttoggle]').forEach(h => {
    const toggle = () => { setCstSectionOpen(h.dataset.csttoggle, !cstSectionOpen(h.dataset.csttoggle)); cstDraw(); };
    h.onclick = toggle;
    h.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } };
  });
  const more = document.getElementById('cstMore');
  if (more) more.onclick = () => { _cst.shown += 20; cstDraw(); };
  body.querySelectorAll('[data-cstjoin]').forEach(b => b.onclick = async () => {
    b.disabled = true;
    try { await api('/api/t/' + b.dataset.cstjoin + '/caster_join', {}); toast('You cast this tournament now'); }
    catch (e) { toast(e.message, true); }
    cstLoad();
  });
  // ---- site admins and directors assign casters (decision 108) ----
  body.querySelectorAll('[data-cstassign]').forEach(b => b.onclick = () => {
    const t = _cst.list.find(x => x.id === b.dataset.cstassign);
    if (!t) return;
    const free = _cst.roster.filter(c => (t.assignable || []).indexOf(c.fafId) >= 0);
    modal(`<h3>Assign a caster</h3><p>Who casts <strong>${esc(t.name)}</strong>? They get its caster access straight away.</p>
      ${free.length
        ? '<select id="cstPick">' + free.map(c => '<option value="' + esc(c.fafId) + '">' + esc(c.name) + '</option>').join('') + '</select>'
        : '<p class="muted small" id="cstNone">Every caster casts this tournament already or plays in it. Casters are added in Site admin -> Requests -> Casters.</p>'}
      <div class="actions"><button class="btn ghost" id="cstAsNo">Cancel</button>${free.length ? '<button class="btn amber" id="cstAsGo">Assign</button>' : ''}</div>`, root => {
      root.querySelector('#cstAsNo').onclick = closeModal;
      const go = root.querySelector('#cstAsGo');
      if (go) go.onclick = async () => {
        const sel = root.querySelector('#cstPick');
        const c = free.find(x => x.fafId === sel.value);
        go.disabled = true;
        try { await api('/api/t/' + t.id + '/caster_assign', { fafId: sel.value }); closeModal(); toast((c ? c.name : 'They') + ' casts ' + t.name + ' now'); }
        catch (e) { toast(e.message, true); go.disabled = false; return; }
        cstLoad();
      };
    });
  });
  body.querySelectorAll('[data-cstunassign]').forEach(b => b.onclick = () => {
    const t = _cst.list.find(x => x.id === b.dataset.cstunassign);
    const c = t && (t.casters || []).find(x => x.fafId === b.dataset.fid);
    if (!t || !c) return;
    modal(`<h3>Take a caster off</h3><p>Take <strong>${esc(c.name)}</strong> off as caster of <strong>${esc(t.name)}</strong>? They lose their caster access to it.</p>
      <div class="actions"><button class="btn ghost" id="cstUnNo">Keep them</button><button class="btn danger" id="cstUnGo">Take off</button></div>`, root => {
      root.querySelector('#cstUnNo').onclick = closeModal;
      root.querySelector('#cstUnGo').onclick = async () => {
        try { await api('/api/t/' + t.id + '/caster_unassign', { fafId: c.fafId }); closeModal(); toast(c.name + ' no longer casts it'); }
        catch (e) { toast(e.message, true); }
        cstLoad();
      };
    });
  });
  body.querySelectorAll('[data-cstleave]').forEach(b => b.onclick = () => {
    const t = _cst.list.find(x => x.id === b.dataset.cstleave);
    modal(`<h3>Stop casting</h3><p>Stop casting <strong>${esc(t ? t.name : '')}</strong>? You lose your caster access to it, and its organizers see that you left.</p>
      <div class="actions"><button class="btn ghost" id="cstNo">Keep casting</button><button class="btn danger" id="cstYes">Stop casting</button></div>`, root => {
      root.querySelector('#cstNo').onclick = closeModal;
      root.querySelector('#cstYes').onclick = async () => {
        try { await api('/api/t/' + b.dataset.cstleave + '/caster_leave', {}); closeModal(); toast('You stopped casting it'); }
        catch (e) { toast(e.message, true); }
        cstLoad();
      };
    });
  });
}
