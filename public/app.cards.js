// Player cards (decision 101). Nuggets: "an admin toggle, that only site admins and global tourney
// directors can use for a tourney to allow the upload of "playercards" for players that are displayed
// in the standings tab ... there needs to be a good ui for it." Built for Legend of the Stars.
// A picture per player, on the Standings tab: a small card beside the player's name in its tables and
// a gallery under them, both opening a viewer that flips through the cards. A site admin or a global
// tournament director switches them on for a tournament (Admin tab, Info); its organizers upload them
// there, and nobody else sees them until the organizers show them. Server: cards_switch, card_upload,
// card_remove, cards_show and playerCardsView, which leaves T.playerCards out while they are off.

const PCARD_TYPES = /^image\/(png|jpeg|webp)$/;
const PCARD_MAX = 5 * 1024 * 1024;           // the server's cap on one card (MAX_IMG_BYTES)
const PCARD_SEP = /[\s_\-.()[\]]/;           // what stands between the words of a file name

// The cards this viewer sees right now, by player id ({} for none). Hidden ones only for an organizer
// (not while they view the page as a player), and never in streamer mode: that is for showing the
// page on a stream, which would show them before the organizers do.
function pcardsVisible() {
  const pc = (typeof T !== 'undefined' && T) ? T.playerCards : null;
  if (!pc || !pc.cards) return {};
  if (!pc.shown && (streamerMode || !viewerIsOrganizer())) return {};
  return pc.cards;
}

// The card buttons for one row of a standings table: one per player of the team who has a card. In a
// 1v1 a player without one gets an empty space of the same size, so the names stay in line.
function pcardBtns(teamId) {
  const cards = pcardsVisible();
  if (!Object.keys(cards).length) return '';
  const tm = (T.teams || []).find(x => x.id === teamId);
  const btns = ((tm && tm.playerIds) || []).filter(pid => cards[pid]).map(pid => {
    const nm = playerName(pid);
    return '<button type="button" class="pcard-btn" data-pcard="' + esc(pid) + '" title="Player card: ' + esc(nm)
      + '" aria-label="Open the player card of ' + esc(nm) + '"><img src="' + esc(cards[pid].thumb) + '" alt="" loading="lazy" decoding="async"></button>';
  }).join('');
  return btns || (T.teamSize === 1 ? '<span class="pcard-btn pcard-none" aria-hidden="true"></span>' : '');
}

// After the Standings tab is drawn: the gallery under the tables, in the order the tables name the
// players and then everyone else by name, and the buttons in the tables wired to the viewer.
function pcardsStandings(el) {
  const cards = pcardsVisible();
  const ids = Object.keys(cards);
  if (!ids.length) return;
  const order = [];
  el.querySelectorAll('[data-pcard]').forEach(b => {
    const pid = b.getAttribute('data-pcard');
    if (pid && cards[pid] && order.indexOf(pid) < 0) order.push(pid);
  });
  const byName = (a, b) => playerName(a).localeCompare(playerName(b), undefined, { sensitivity: 'base' });
  const list = order.concat(ids.filter(pid => order.indexOf(pid) < 0).sort(byName))
    .map(pid => ({ pid, name: playerName(pid), img: cards[pid].img, thumb: cards[pid].thumb }));
  const box = document.createElement('div');
  box.className = 'panel section pcards-panel';
  box.innerHTML = '<h2>Player <span class="h2-strong">cards</span></h2>'
    + (T.playerCards.shown ? '' : '<p class="pcards-hidden small">Only organizers see these until they are shown to everyone (Admin tab, Info, Player cards).</p>')
    + '<div class="pcards-grid">' + list.map((c, i) => '<button type="button" class="pcard-tile" data-pcard-at="' + i + '" aria-label="Open the player card of ' + esc(c.name) + '">'
      + '<span class="pcard-art"><img src="' + esc(c.thumb) + '" alt="" loading="lazy" decoding="async"></span>'
      + '<span class="pcard-name">' + esc(c.name) + '</span></button>').join('') + '</div>';
  el.appendChild(box);
  box.querySelectorAll('[data-pcard-at]').forEach(b => {
    b.addEventListener('click', () => showCardViewer(list, parseInt(b.getAttribute('data-pcard-at') || '0', 10)));
  });
  el.querySelectorAll('[data-pcard]').forEach(b => {
    b.addEventListener('click', e => {
      e.stopPropagation();
      const pid = b.getAttribute('data-pcard');
      showCardViewer(list, Math.max(0, list.findIndex(c => c.pid === pid)));
    });
  });
}

const PCV_PREV = '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const PCV_NEXT = '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// The cards one at a time, as large as the window allows. The arrows on screen or on the keyboard, or
// a swipe, flip through them, round and round; Escape, the close button or a click beside the card
// closes it. A card shows its small copy at once and the full picture as soon as that is in.
// `list`: [{ pid, name, img, thumb }] in the order to flip through, `start`: the one to open on.
function showCardViewer(list, start) {
  if (!list || !list.length) return;
  const many = list.length > 1;
  const layer = modal('<div class="pcv" role="dialog" aria-modal="true" aria-label="Player cards" tabindex="-1">'
    + (many ? '<button type="button" class="pcv-nav pcv-prev" aria-label="Previous card" title="Previous (left arrow)">' + PCV_PREV + '</button>' : '')
    + '<figure class="pcv-fig"><img class="pcv-img" alt=""><figcaption class="pcv-cap"><span class="pcv-name"></span>'
    + (many ? '<span class="pcv-count"></span>' : '') + '</figcaption></figure>'
    + (many ? '<button type="button" class="pcv-nav pcv-next" aria-label="Next card" title="Next (right arrow)">' + PCV_NEXT + '</button>' : '')
    + '<button type="button" class="img-viewer-close" title="Close (Esc)" aria-label="Close">\u2715</button></div>', null, { stack: true, bare: true });
  layer.classList.add('pcv-layer');
  const box = /** @type {HTMLElement} */ (layer.querySelector('.pcv'));
  const fig = /** @type {HTMLElement} */ (layer.querySelector('.pcv-fig'));
  const img = /** @type {HTMLImageElement} */ (layer.querySelector('.pcv-img'));
  const nameEl = layer.querySelector('.pcv-name');
  const countEl = layer.querySelector('.pcv-count');
  const at = n => ((n % list.length) + list.length) % list.length;
  let i = 0;
  const show = (n, dir) => {
    i = at(n);
    const c = list[i];
    img.style.transform = '';
    img.alt = 'Player card: ' + c.name;
    const full = new Image();
    full.src = c.img;
    if ((full.complete && full.naturalWidth) || !c.thumb || c.thumb === c.img) img.src = c.img;
    else {
      img.src = c.thumb;
      full.onload = () => { if (list[i] === c) img.src = c.img; };
    }
    if (nameEl) nameEl.textContent = c.name;
    if (countEl) countEl.textContent = (i + 1) + ' / ' + list.length;
    fig.classList.remove('pcv-l', 'pcv-r');
    if (dir) { void fig.offsetWidth; fig.classList.add(dir > 0 ? 'pcv-r' : 'pcv-l'); }
    // the neighbours load in the background, so flipping to them does not wait
    if (many) [i + 1, i - 1].forEach(k => { const im = new Image(); im.src = list[at(k)].img; });
  };
  const prev = () => show(i - 1, -1), next = () => show(i + 1, 1);
  if (many) {
    const p = layer.querySelector('.pcv-prev'), q = layer.querySelector('.pcv-next');
    if (p) p.addEventListener('click', prev);
    if (q) q.addEventListener('click', next);
  }
  const x = layer.querySelector('.img-viewer-close');
  if (x) x.addEventListener('click', () => closeTopModal());
  // a click beside the card closes it, as in the picture viewer; on the card or a control it does not
  box.addEventListener('click', e => {
    const t = /** @type {Element} */ (e.target);
    if (t && t.closest && t.closest('.pcv-img, .pcv-nav, .pcv-cap, .img-viewer-close')) return;
    closeTopModal();
  });
  // left and right on the keyboard (Escape is the page's own: it closes the top popup)
  const onKey = e => {
    if (!document.contains(layer)) { document.removeEventListener('keydown', onKey); return; }
    if (!many || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); prev(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); next(); }
  };
  document.addEventListener('keydown', onKey);
  // a swipe on a phone
  let x0 = null, y0 = 0;
  box.addEventListener('touchstart', e => {
    if (e.touches.length === 1) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; } else x0 = null;
  }, { passive: true });
  box.addEventListener('touchend', e => {
    if (x0 === null || !many) return;
    const t = e.changedTouches[0], dx = t.clientX - x0, dy = t.clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) (dx < 0 ? next : prev)();
  });
  // the card leans toward the pointer, a little, like one held in the hand
  const calm = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (!calm) {
    img.addEventListener('mousemove', e => {
      const r = img.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const dx = (e.clientX - r.left) / r.width - 0.5, dy = (e.clientY - r.top) / r.height - 0.5;
      img.style.transform = 'rotateY(' + (dx * 12).toFixed(2) + 'deg) rotateX(' + (-dy * 12).toFixed(2) + 'deg)';
    });
    img.addEventListener('mouseleave', () => { img.style.transform = ''; });
  }
  show(start || 0, 0);
  try { box.focus({ preventScroll: true }); } catch (e) {}
}

// ---- Admin tab, Info: the Player cards panel ----

// Files dropped or picked and not uploaded yet, each with the player it is for. Kept here and not in
// the page: the poll redraws the Admin tab whenever the tournament changes (every uploaded card
// changes it), and the panel is drawn from this each time, so nothing picked is lost.
let _pcUp = null;      // { tid, items: [{ id, file, url, pid, why, big, err }], busy, done, total }
let _pcSeq = 0;
let _pcOneFor = null;  // the player the single-card upload (Add / Replace) is for

// The players a card can be for: everyone in the tournament (not signup requests), by name.
function pcardsPlayers() {
  return (T.players || []).filter(p => !p.pending).slice()
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' }));
}

// The player each file name points at ('' for none). A player's whole name standing on its own in the
// name (between separators such as _ - . or at either end), the longest such name winning, so
// "lots2026_playercard_blast_chilled" is blast_chilled even beside a player called chilled. The part
// every file name shares (lots2026_playercard_) is searched last, so it cannot outweigh the rest;
// failing all that, the name with only its letters and digits, without that shared part.
function pcardsGuess(names, players) {
  const bases = names.map(n => String(n || '').replace(/\.[a-z0-9]+$/i, '').toLowerCase());
  let pre = '';
  if (bases.length > 1) {
    pre = bases.reduce((a, b) => { let k = 0; while (k < a.length && k < b.length && a[k] === b[k]) k++; return a.slice(0, k); });
    let cut = pre.length;
    while (cut > 0 && !PCARD_SEP.test(pre[cut - 1])) cut--;
    pre = pre.slice(0, cut);
  }
  const named = players.map(p => ({ id: p.id, n: String(p.name || '').toLowerCase() })).filter(p => p.n);
  const standing = s => {
    let best = null;
    for (const p of named) {
      for (let k = s.indexOf(p.n); k >= 0; k = s.indexOf(p.n, k + 1)) {
        const end = k + p.n.length;
        if ((k === 0 || PCARD_SEP.test(s[k - 1])) && (end === s.length || PCARD_SEP.test(s[end]))) {
          if (!best || p.n.length > best.n.length) best = p;
          break;
        }
      }
    }
    return best;
  };
  const alnum = s => s.replace(/[^a-z0-9]/g, '');
  return bases.map(b => {
    const rest = b.slice(pre.length);
    const hit = standing(rest) || standing(b);
    if (hit) return hit.id;
    const a = alnum(rest);
    const loose = a ? named.find(p => alnum(p.n) === a) : null;
    return loose ? loose.id : '';
  });
}

function pcardsItem(id) { return _pcUp ? _pcUp.items.find(it => it.id === id) || null : null; }
function pcardsForget(id) {
  if (!_pcUp) return;
  const it = pcardsItem(id);
  if (it) { try { URL.revokeObjectURL(it.url); } catch (e) {} }
  _pcUp.items = _pcUp.items.filter(x => x.id !== id);
}
function pcardsClear() {
  if (_pcUp) for (const it of _pcUp.items) { try { URL.revokeObjectURL(it.url); } catch (e) {} }
  _pcUp = null;
}

// New files on the list, each matched to a player by its name where it can be. A player already
// matched to a file on the list is not matched again: that file waits for a pick.
function pcardsAddFiles(files) {
  if (!T || (_pcUp && _pcUp.busy)) return;
  const ok = files.filter(f => PCARD_TYPES.test(f.type || ''));
  if (ok.length < files.length) {
    const n = files.length - ok.length;
    toast('Left out ' + n + ' file' + (n === 1 ? '' : 's') + ' that ' + (n === 1 ? 'is' : 'are') + ' not a PNG, JPG or WebP picture', true);
  }
  if (!ok.length) return;
  if (!_pcUp || _pcUp.tid !== T.id) { pcardsClear(); _pcUp = { tid: T.id, items: [], busy: false, done: 0, total: 0 }; }
  const up = _pcUp;
  const players = pcardsPlayers();
  const guess = pcardsGuess(up.items.map(it => it.file.name).concat(ok.map(f => f.name)), players);
  const taken = {};
  for (const it of up.items) if (it.pid) taken[it.pid] = 1;
  const from = up.items.length;
  ok.forEach((f, k) => {
    let pid = guess[from + k] || '';
    let why = '';
    if (pid && taken[pid]) { why = 'Looks like ' + playerName(pid) + ', who has a file above already: pick a player, or skip it'; pid = ''; }
    if (pid) taken[pid] = 1;
    up.items.push({ id: 'f' + (++_pcSeq), file: f, url: URL.createObjectURL(f), pid, why, big: f.size > PCARD_MAX, err: '' });
  });
  pcardsPaint();
}

function pcardsReadURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('Could not read ' + file.name));
    r.readAsDataURL(file);
  });
}
// The small copy of a card the page shows in its tables and gallery, made here so nobody downloads a
// whole card for a button: 400 pixels wide as WebP, or 300 wide as PNG where the browser cannot write
// WebP (Safari). Both keep a card's transparent corners. null when it cannot be drawn: the page then
// uses the card itself.
function pcardsThumb(file) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const im = new Image();
    const done = v => { try { URL.revokeObjectURL(url); } catch (e) {} resolve(v); };
    im.onload = () => {
      try {
        const draw = w => {
          const nw = im.naturalWidth || w, nh = im.naturalHeight || w;
          const cw = Math.min(w, nw), ch = Math.max(1, Math.round(nh * cw / nw));
          const c = document.createElement('canvas');
          c.width = cw; c.height = ch;
          const g = c.getContext('2d');
          if (!g) return null;
          g.imageSmoothingQuality = 'high';
          g.drawImage(im, 0, 0, cw, ch);
          return c;
        };
        let c = draw(400);
        if (!c) return done(null);
        let d = c.toDataURL('image/webp', 0.86);
        if (d.indexOf('data:image/webp') !== 0) { c = draw(300); d = c ? c.toDataURL('image/png') : ''; }
        done(d && d.length * 0.75 < 500 * 1024 ? d : null);
      } catch (e) { done(null); }
    };
    im.onerror = () => done(null);
    im.src = url;
  });
}
async function pcardsSend(tid, pid, file) {
  const image = await pcardsReadURL(file);
  const thumb = await pcardsThumb(file);
  await api('/api/t/' + tid + '/card_upload', { admin: adminToken(), playerId: pid, image, thumb });
}

// Upload every file on the list that has a player, one after the other. What failed stays on the list
// with the reason; the rest goes.
async function pcardsUploadAll() {
  const up = _pcUp;
  if (!up || up.busy || !T || up.tid !== T.id) return;
  const todo = up.items.filter(it => it.pid && !it.big);
  if (!todo.length) return;
  up.busy = true; up.done = 0; up.total = todo.length;
  for (const it of todo) it.err = '';
  pcardsPaint();
  let ok = 0;
  for (const it of todo) {
    try { await pcardsSend(up.tid, it.pid, it.file); ok++; pcardsForget(it.id); }
    catch (e) { it.err = (e && e.message) || 'The upload failed'; }
    up.done++;
    pcardsPaint();
  }
  up.busy = false;
  for (const it of up.items.slice()) if (!it.err) pcardsForget(it.id);   // skipped, or too large
  if (_pcUp === up && !up.items.length) pcardsClear();
  const failed = todo.length - ok;
  toast(ok + ' card' + (ok === 1 ? '' : 's') + ' uploaded' + (failed ? ', ' + failed + ' failed (the reason is on the list)' : ''), !!failed);
  if (T && T.id === up.tid) { try { await refresh(); } catch (e) { pcardsPaint(); } }
  else pcardsPaint();
}
async function pcardsUploadSingle(pid, file) {
  if (!T || !file) return;
  if (!PCARD_TYPES.test(file.type || '')) { toast('Pick a PNG, JPG or WebP picture', true); return; }
  if (file.size > PCARD_MAX) { toast('That picture is over 5MB', true); return; }
  const tid = T.id, nm = playerName(pid);
  toast('Uploading the card of ' + nm + '...');
  try {
    await pcardsSend(tid, pid, file);
    toast('Card uploaded for ' + nm);
    if (T && T.id === tid) await refresh();
  } catch (e) { toast(e.message, true); }
}

// The panel, or '' when there is nothing for this viewer: player cards are off and they cannot
// switch them on (T.viewer.cardsSwitch mirrors the server's rule). drawAdmin places it on Info.
function pcardsAdminHTML() {
  if (!T || T.imported) return '';
  if (!T.playerCards && !(T.viewer && T.viewer.cardsSwitch)) return '';
  return '<div class="panel section pca-panel" id="pcardsAdmin">' + pcardsAdminInner() + '</div>';
}
function pcardsAdminInner() {
  const pc = T.playerCards;
  const canSwitch = !!(T.viewer && T.viewer.cardsSwitch);
  const up = (_pcUp && _pcUp.tid === T.id) ? _pcUp : null;
  const off = up && up.busy ? ' disabled' : '';
  let h = '<h2>Player <span class="h2-strong">cards</span></h2>';
  if (canSwitch) {
    h += `<div class="pca-row">${pc ? '<span class="pill pca-on">On</span>' : '<span class="pill pca-off">Off</span>'}
      <span class="muted small pca-say">${pc
        ? 'Switching off takes the cards off the Standings tab and keeps them, for switching on again.'
        : 'A card picture for each player, shown beside their name on the Standings tab and in a gallery there. Switch on and this tournament&#39;s organizers can upload them here.'}
        Only site admins and tournament directors can switch this.</span>
      <button class="btn small ${pc ? 'ghost' : 'amber'}" id="pcaSwitch" data-on="${pc ? 0 : 1}"${off}>${pc ? 'Switch off' : 'Switch on'}</button></div>`;
  }
  if (!pc) return h;
  const cards = pc.cards || {};
  const players = pcardsPlayers();
  const have = players.filter(p => cards[p.id]).length;
  h += `<div class="pca-row">${pc.shown ? '<span class="pill pca-on">Shown</span>' : '<span class="pill pca-off">Hidden</span>'}
      <span class="muted small pca-say">${pc.shown
        ? 'Everyone sees the cards on the Standings tab.'
        : 'Only organizers see the cards, on the Standings tab to check them, until you show them to everyone.'}</span>
      <button class="btn small ${pc.shown ? 'ghost' : 'amber'}" id="pcaShow" data-on="${pc.shown ? 0 : 1}"${off}>${pc.shown ? 'Hide them again' : 'Show the cards to everyone'}</button></div>`;
  h += `<div class="pca-drop" id="pcaDrop">
      <div class="pca-drop-t">Drop card pictures here</div>
      <div class="muted small">or <button type="button" class="btn small" id="pcaPick"${off}>Choose files</button></div>
      <div class="muted small pca-drop-n">PNG, JPG or WebP, up to 5MB each. Files named after the players, like <span class="mono">lots2026_playercard_zlo.png</span>, are matched to them for you, and you check every match before anything is uploaded.</div>
      <input type="file" id="pcaFiles" accept="image/png,image/jpeg,image/webp" multiple hidden>
      <input type="file" id="pcaOne" accept="image/png,image/jpeg,image/webp" hidden>
    </div>`;
  if (up && up.items.length) h += pcardsReviewHTML(up, players, cards);
  if (!players.length) return h + '<p class="muted small" style="margin:14px 0 0">Nobody is in the tournament yet.</p>';
  h += `<div class="pca-count small muted">${have} of ${players.length} player${players.length === 1 ? ' has' : 's have'} a card</div>
    <div class="pca-grid">${players.map(p => {
      const c = cards[p.id];
      return `<div class="pca-tile${c ? '' : ' pca-tile-none'}">
        ${c ? `<button type="button" class="pca-art" data-pca-view="${esc(p.id)}" title="Open the card"><img src="${esc(c.thumb)}" alt="" loading="lazy" decoding="async"></button>`
            : '<div class="pca-art pca-empty">No card</div>'}
        <div class="pca-name" title="${esc(p.name)}">${esc(p.name)}</div>
        <div class="pca-acts"><button type="button" class="btn small ghost" data-pca-one="${esc(p.id)}"${off}>${c ? 'Replace' : 'Add'}</button>${c ? `<button type="button" class="btn small danger" data-pca-del="${esc(p.id)}"${off}>Remove</button>` : ''}</div>
      </div>`;
    }).join('')}</div>`;
  return h;
}
// The files waiting to be uploaded, each with its player, and what uploading it will do.
function pcardsReviewHTML(up, players, cards) {
  const count = {};
  for (const it of up.items) if (it.pid && !it.big) count[it.pid] = (count[it.pid] || 0) + 1;
  const ready = up.items.filter(it => it.pid && !it.big).length;
  const clash = Object.keys(count).some(pid => count[pid] > 1);
  const note = it => {
    if (it.err) return ['bad', it.err];
    if (it.big) return ['bad', 'Over 5MB, too large to upload'];
    if (!it.pid) return ['warn', it.why || 'No player found in the file name: pick one, or skip it'];
    if (count[it.pid] > 1) return ['bad', playerName(it.pid) + ' is picked for another file too'];
    if (cards[it.pid]) return ['warn', 'Replaces the card ' + playerName(it.pid) + ' has now'];
    return ['ok', 'New card for ' + playerName(it.pid)];
  };
  const dis = up.busy ? ' disabled' : '';
  const rows = up.items.map(it => {
    const n = note(it);
    return `<div class="pca-rv-row">
      <img src="${esc(it.url)}" alt="">
      <div class="pca-rv-file"><div class="mono small">${esc(it.file.name)}</div><div class="pca-note ${n[0]}">${esc(n[1])}</div></div>
      <select data-pca-pick="${it.id}" aria-label="Player for ${esc(it.file.name)}"${dis || (it.big ? ' disabled' : '')}>
        <option value="">Skip this file</option>${players.map(p => `<option value="${esc(p.id)}"${p.id === it.pid ? ' selected' : ''}>${esc(p.name)}${cards[p.id] ? ' (has a card)' : ''}</option>`).join('')}
      </select>
      <button type="button" class="btn ghost small" data-pca-drop="${it.id}" title="Take this file off the list" aria-label="Take ${esc(it.file.name)} off the list"${dis}>\u2715</button>
    </div>`;
  }).join('');
  const matched = up.items.filter(it => it.pid).length;
  const head = up.items.length + ' file' + (up.items.length === 1 ? '' : 's') + ': ' + matched + ' with a player'
    + (up.items.length - matched ? ', ' + (up.items.length - matched) + ' without' : '');
  const acts = up.busy
    ? `<span class="small">Uploading ${Math.min(up.done + 1, up.total)} of ${up.total}...</span><span class="pca-bar"><span style="width:${Math.round(100 * up.done / Math.max(1, up.total))}%"></span></span>`
    : `<button type="button" class="btn amber" id="pcaGo"${ready && !clash ? '' : ' disabled'}>Upload ${ready} card${ready === 1 ? '' : 's'}</button>
       <button type="button" class="btn ghost" id="pcaCancel">Cancel</button>
       ${clash ? '<span class="pca-note bad">One file per player: change or skip one of them.</span>' : ''}`;
  return `<div class="pca-review"><div class="pca-rv-head small">${esc(head)}</div>${rows}<div class="pca-rv-acts">${acts}</div></div>`;
}
// Draw the panel again from the state above, in place: the "Jump to" links hold on to the panel itself.
// The keyboard stays where it was: a player picked with the arrow keys redraws the list under it.
function pcardsPaint() {
  const box = document.getElementById('pcardsAdmin');
  if (!box || !T || currentTab !== 'admin') return;
  if (!T.playerCards && !(T.viewer && T.viewer.cardsSwitch)) return;
  const a = /** @type {HTMLElement} */ (document.activeElement);
  const keep = (a && box.contains(a)) ? (a.dataset && a.dataset.pcaPick ? '[data-pca-pick="' + a.dataset.pcaPick + '"]' : (a.id ? '#' + a.id : null)) : null;
  box.innerHTML = pcardsAdminInner();
  wirePcardsAdmin(box);
  const back = keep ? /** @type {HTMLElement} */ (box.querySelector(keep)) : null;
  if (back) { try { back.focus({ preventScroll: true }); } catch (e) {} }
}

function wirePcardsAdmin(root) {
  const box = root && (root.id === 'pcardsAdmin' ? root : root.querySelector('#pcardsAdmin'));
  if (!box) return;
  const tid = T.id;
  const $ = sel => box.querySelector(sel);
  const sw = $('#pcaSwitch');
  if (sw) sw.onclick = async () => {
    const on = sw.dataset.on === '1';
    try {
      await api('/api/t/' + tid + '/cards_switch', { admin: adminToken(), on: on ? 1 : 0 });
      toast(on ? 'Player cards are on' : 'Player cards are off');
      await refresh();
    } catch (e) { toast(e.message, true); }
  };
  const show = $('#pcaShow');
  if (show) show.onclick = async () => {
    const on = show.dataset.on === '1';
    if (on && !confirm('Show the player cards to everyone now?')) return;
    try {
      await api('/api/t/' + tid + '/cards_show', { admin: adminToken(), on: on ? 1 : 0 });
      toast(on ? 'The player cards are shown to everyone' : 'The player cards are hidden again');
      await refresh();
    } catch (e) { toast(e.message, true); }
  };
  const many = $('#pcaFiles'), one = $('#pcaOne');
  const pick = $('#pcaPick');
  if (pick && many) pick.onclick = () => many.click();
  if (many) many.onchange = () => { const fs = Array.from(many.files || []); many.value = ''; pcardsAddFiles(fs); };
  // Files dropped anywhere on the panel count, not only on the drop zone: a near miss would otherwise
  // open the picture in the browser instead of the page. Handlers, not listeners: the panel itself
  // stays when it is drawn again (pcardsPaint), and listeners would pile up on it.
  const files = e => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') >= 0);
  const zone = () => box.querySelector('#pcaDrop');
  box.ondragover = e => { if (!zone() || !files(e)) return; e.preventDefault(); const z = zone(); if (z) z.classList.add('over'); };
  box.ondragleave = e => { if (!box.contains(/** @type {Node} */ (e.relatedTarget))) { const z = zone(); if (z) z.classList.remove('over'); } };
  box.ondrop = e => {
    if (!zone() || !files(e)) return;
    e.preventDefault();
    const z = zone(); if (z) z.classList.remove('over');
    if (_pcUp && _pcUp.busy) { toast('Wait for the upload to finish', true); return; }
    pcardsAddFiles(Array.from((e.dataTransfer && e.dataTransfer.files) || []));
  };
  box.querySelectorAll('[data-pca-pick]').forEach(s => s.onchange = () => {
    const it = pcardsItem(s.dataset.pcaPick);
    if (it) { it.pid = s.value; it.why = ''; it.err = ''; }
    pcardsPaint();
  });
  box.querySelectorAll('[data-pca-drop]').forEach(b => b.onclick = () => {
    pcardsForget(b.dataset.pcaDrop);
    if (_pcUp && !_pcUp.items.length) pcardsClear();
    pcardsPaint();
  });
  const go = $('#pcaGo');
  if (go) go.onclick = () => pcardsUploadAll();
  const cancel = $('#pcaCancel');
  if (cancel) cancel.onclick = () => { pcardsClear(); pcardsPaint(); };
  box.querySelectorAll('[data-pca-one]').forEach(b => b.onclick = () => { _pcOneFor = b.dataset.pcaOne; if (one) one.click(); });
  if (one) one.onchange = () => {
    const f = one.files && one.files[0];
    one.value = '';
    const pid = _pcOneFor;
    _pcOneFor = null;
    if (f && pid) pcardsUploadSingle(pid, f);
  };
  box.querySelectorAll('[data-pca-del]').forEach(b => b.onclick = async () => {
    const pid = b.dataset.pcaDel;
    if (!confirm('Remove the player card of ' + playerName(pid) + '? Its picture is deleted.')) return;
    try {
      await api('/api/t/' + tid + '/card_remove', { admin: adminToken(), playerId: pid });
      toast('Card removed');
      await refresh();
    } catch (e) { toast(e.message, true); }
  });
  box.querySelectorAll('[data-pca-view]').forEach(b => b.onclick = () => {
    const cards = (T.playerCards && T.playerCards.cards) || {};
    const list = pcardsPlayers().filter(p => cards[p.id]).map(p => ({ pid: p.id, name: p.name, img: cards[p.id].img, thumb: cards[p.id].thumb }));
    showCardViewer(list, Math.max(0, list.findIndex(c => c.pid === b.dataset.pcaView)));
  });
}
