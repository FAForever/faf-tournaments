// The Discord chat link (decision 104, lib/discord.js): the panel in Admin -> Info where site admins
// and tournament directors link the tournament's global chat with a channel or thread in the FAF
// Discord, and the marks in the chat: the bar over the global chat, the messages written on Discord.
// Nuggets: "give the TD the option to link the global chat with a specific chat / thread in the faf
// discord. So when someone writes or pings someone in the site, it should also write / ping in
// discord and the other way around."

let _dcp = { tid: null, data: null, loading: false, error: '', busy: false };

function dchatMay() { return !!(T && T.viewer && T.viewer.discordLink); }

// ---- Admin -> Info ----
function dchatAdminHTML() {
  if (!T || T.imported) return '';
  if (!dchatMay() && !(T.discordChat && viewerIsOrganizer())) return '';
  return '<div class="panel section dc-panel" id="dchatAdmin">' + dchatInner() + '</div>';
}
function dchatStatusText(st) {
  if (!st) return '';
  if (st.state === 'off') return st.error || 'Discord is not set up on this site.';
  if (st.state === 'connecting') return 'The bot is connecting to Discord' + (st.error ? ': ' + st.error : '...');
  if (st.state === 'error') return 'The bot is not working: ' + (st.error || 'no reason given');
  return '';
}
// The channels and threads the bot may use, grouped by category, for the select.
function dchatOptions(list) {
  const groups = [];
  for (const c of list || []) {
    const key = c.category || '';
    let g = groups.find(x => x.key === key);
    if (!g) { g = { key, items: [] }; groups.push(g); }
    g.items.push(c);
  }
  const opt = c => {
    const label = c.kind === 'thread' ? '#' + (c.parentName || '?') + ' > ' + c.name : '#' + c.name;
    return '<option value="' + esc(c.id) + '"' + (c.taken ? ' disabled' : '') + '>' + esc(label + (c.taken ? ' (linked with ' + c.taken + ')' : '')) + '</option>';
  };
  return '<option value="">Pick a channel or thread</option>' + groups.map(g => g.key
    ? '<optgroup label="' + esc(g.key) + '">' + g.items.map(opt).join('') + '</optgroup>'
    : g.items.map(opt).join('')).join('');
}
function dchatInner() {
  const may = dchatMay();
  const L = T.discordChat;
  const D = _dcp.tid === T.id ? _dcp.data : null;
  let h = '<h2>Discord <span class="h2-strong">chat link</span></h2>';
  if (L) {
    h += `<div class="dc-row"><span class="pill dc-on">Linked</span>
      <span class="dc-say">The global chat is linked with <a href="${esc(L.url)}" target="_blank" rel="noopener">${esc(L.where)}</a> on Discord: ${L.mentionOnly ? 'messages go there, and come back when they mention the bot.' : 'messages go both ways.'}</span>
      ${may ? '<button class="btn ghost small" id="dcUnlink"' + (_dcp.busy ? ' disabled' : '') + '>Unlink</button>' : ''}</div>`;
    if (may && L.error) h += '<div class="dc-err small">Last problem: ' + esc(L.error) + '</div>';
    if (may && D && D.status && D.status.state !== 'ready') h += '<div class="dc-err small">' + esc(dchatStatusText(D.status)) + '</div>';
  } else if (may) {
    h += '<div class="dc-row"><span class="pill dc-off">Not linked</span><span class="dc-say">Link the global chat with a channel or thread in the FAF Discord: what is written here shows there, and the other way around.</span></div>';
    if (!D) h += '<div class="muted small dc-load">' + esc(_dcp.error || 'Looking at the Discord server...') + '</div>';
    else if (!D.status || D.status.state !== 'ready') h += '<div class="dc-err small">' + esc(dchatStatusText(D.status)) + '</div>';
    else {
      h += `<div class="dc-pick"><select id="dcPick">${dchatOptions(D.channels)}</select>
        <input type="text" id="dcPaste" placeholder="or paste a link to a channel or thread" autocomplete="off">
        <button class="btn amber small" id="dcLinkGo"${_dcp.busy ? ' disabled' : ''}>Link</button></div>
        <p class="muted small">The bot is in <strong>${esc(D.status.guild || 'the FAF Discord')}</strong>. The list has the channels and threads it may use there, which the Discord admins decide. A thread that is not listed (an archived one) can be pasted as a link: right-click it in Discord, Copy Link.</p>`;
    }
  }
  // a webhook a Discord admin made, pasted when the bot may not make its own (decision 110)
  if (may && D && D.status && D.status.state === 'ready') {
    const hookOpen = /Manage Webhooks/.test((L && L.error) || '') || !!_dcp.hookOpen;
    h += `<details class="dc-hookbox"${hookOpen ? ' open' : ''}><summary>The bot is missing Manage Webhooks? Use a webhook from a Discord admin</summary>
      <p class="muted small">A Discord admin can make a webhook instead of giving the bot that permission: in the channel's settings, Integrations, Webhooks, New Webhook, then Copy Webhook URL. Made on a channel, it works for every thread in it. Paste it here: it is kept encrypted and used only to post the chat's messages there.</p>
      <div class="dc-pick"><input type="password" id="dcHook" placeholder="https://discord.com/api/webhooks/..." autocomplete="off" spellcheck="false">
        <button class="btn small" id="dcHookGo"${_dcp.busy ? ' disabled' : ''}>Use webhook</button></div>
    </details>`;
  }
  // the bot may not read every message (decision 109): only those that mention it come here
  const viaBot = (L && L.mentionOnly) ? (L.bot || 'the bot') : ((D && D.status && D.status.state === 'ready' && D.status.readsAll === 0) ? (D.status.bot || 'the bot') : '');
  if (viaBot) h += '<div class="dc-note small">Discord has not allowed the bot to read every message, so from Discord only messages that start with <strong>@' + esc(viaBot) + '</strong> come here (the mention is left out). Everything written here still shows on Discord. Once Discord allows it, restart the site and every message comes through again.</div>';
  h += '<p class="muted small dc-how">Messages show on Discord under the player&#39;s FAF name, and Discord messages show here marked Discord. @name pings a player on Discord when they have entered their Discord name on the site; otherwise it shows as @name without a ping. @everyone never pings on Discord.'
    + (may ? '' : ' Only site admins and tournament directors can link or unlink it.') + '</p>';
  return h;
}
// Draw the panel again in place, keeping what was picked or typed and where the keyboard was.
function dchatPaint() {
  const box = document.getElementById('dchatAdmin');
  if (!box || !T) return;
  const a = /** @type {HTMLElement} */ (document.activeElement);
  const keep = (a && box.contains(a) && a.id) ? '#' + a.id : null;
  const pasted = /** @type {HTMLInputElement} */ (box.querySelector('#dcPaste'));
  const picked = /** @type {HTMLSelectElement} */ (box.querySelector('#dcPick'));
  const hooked = /** @type {HTMLInputElement} */ (box.querySelector('#dcHook'));
  const pv = pasted ? pasted.value : '', sv = picked ? picked.value : '', hv = hooked ? hooked.value : '';
  box.innerHTML = dchatInner();
  const p2 = /** @type {HTMLInputElement} */ (box.querySelector('#dcPaste'));
  if (p2) p2.value = pv;
  const h2 = /** @type {HTMLInputElement} */ (box.querySelector('#dcHook'));
  if (h2) h2.value = hv;
  const s2 = /** @type {HTMLSelectElement} */ (box.querySelector('#dcPick'));
  if (s2 && sv) s2.value = sv;
  wireDchatAdmin(box);
  const back = keep ? /** @type {HTMLElement} */ (box.querySelector(keep)) : null;
  if (back) { try { back.focus({ preventScroll: true }); } catch (e) {} }
}
async function dchatLoad(force) {
  if (!dchatMay() || _dcp.loading) return;
  if (!force && _dcp.tid === T.id && (_dcp.data || _dcp.error)) return;
  const tid = T.id;
  _dcp = { tid, data: null, loading: true, error: '', busy: false };
  try {
    const tok = adminToken();
    const r = await api('/api/t/' + tid + '/discord_channels' + (tok ? '?admin=' + encodeURIComponent(tok) : ''));
    _dcp = { tid, data: r, loading: false, error: '', busy: false };
  } catch (e) {
    _dcp = { tid, data: null, loading: false, error: e.message, busy: false };
  }
  if (T && T.id === tid) dchatPaint();
}
function wireDchatAdmin(root) {
  const box = root && (root.id === 'dchatAdmin' ? root : root.querySelector('#dchatAdmin'));
  if (!box) return;
  if (dchatMay()) dchatLoad(false);
  const go = /** @type {HTMLButtonElement} */ (box.querySelector('#dcLinkGo'));
  if (go) go.onclick = async () => {
    const pasted = /** @type {HTMLInputElement} */ (box.querySelector('#dcPaste'));
    const picked = /** @type {HTMLSelectElement} */ (box.querySelector('#dcPick'));
    const v = ((pasted && pasted.value) || '').trim() || (picked && picked.value) || '';
    if (!v) { toast('Pick a channel or thread, or paste a link to one', true); return; }
    _dcp.busy = true;
    go.disabled = true;
    try {
      await api('/api/t/' + T.id + '/discord_link', { channel: v, admin: adminToken() });
      toast('The global chat is linked with Discord');
      _dcp = { tid: null, data: null, loading: false, error: '', busy: false };
      await refresh();
    } catch (e) {
      toast(e.message, true);
      _dcp.busy = false;
      go.disabled = false;
      // missing Manage Webhooks: open the box for a webhook from a Discord admin (decision 110)
      if (/Manage Webhooks/.test(e.message || '') && !_dcp.hookOpen) { _dcp.hookOpen = true; dchatPaint(); }
    }
  };
  const hookGo = /** @type {HTMLButtonElement} */ (box.querySelector('#dcHookGo'));
  const hookBox = /** @type {HTMLDetailsElement} */ (box.querySelector('.dc-hookbox'));
  if (hookBox) hookBox.ontoggle = () => { _dcp.hookOpen = hookBox.open; };
  if (hookGo) hookGo.onclick = async () => {
    const inp = /** @type {HTMLInputElement} */ (box.querySelector('#dcHook'));
    const v = ((inp && inp.value) || '').trim();
    if (!v) { toast('Paste the webhook link first', true); return; }
    hookGo.disabled = true;
    try {
      const r = await api('/api/t/' + T.id + '/discord_webhook', { url: v, admin: adminToken() });
      if (inp) inp.value = '';
      toast(r.here ? 'Webhook saved: the chat\'s messages go to Discord through it now'
        : r.seen ? 'Webhook saved: #' + (r.name || 'that channel') + ' and its threads can be linked now'
        : 'Webhook saved, but the bot cannot see that channel yet: a Discord admin has to let it (View Channel)', !r.here && !r.seen);
      _dcp.hookOpen = false;
      if (T.discordChat) await refresh();
      else dchatLoad(true);
    } catch (e) { toast(e.message, true); hookGo.disabled = false; }
  };
  const un = /** @type {HTMLButtonElement} */ (box.querySelector('#dcUnlink'));
  if (un) un.onclick = async () => {
    const L = T.discordChat;
    if (!confirm('Unlink the global chat from ' + (L ? L.where : 'Discord') + '? Messages stop going both ways; what was written stays on both.')) return;
    un.disabled = true;
    try {
      await api('/api/t/' + T.id + '/discord_unlink', { admin: adminToken() });
      toast('Unlinked from Discord');
      _dcp = { tid: null, data: null, loading: false, error: '', busy: false };
      await refresh();
    } catch (e) { toast(e.message, true); un.disabled = false; }
  };
}

// ---- in the chat ----
// Over the global chat while it is linked: where on Discord, and a link to it.
function dchatBarHTML(room) {
  const L = T && T.discordChat;
  if (room !== 'global' || !L) return '';
  return '<div class="chat-dcbar"><span class="chat-src-dc">Discord</span>Linked with <a href="' + esc(L.url) + '" target="_blank" rel="noopener">' + esc(L.where) + '</a>: '
    + (L.mentionOnly
      ? 'what is written here shows there. On Discord, start a message with @' + esc(L.bot || 'the bot') + ' to write here.'
      : 'what is written here shows there, and the other way around.') + '</div>';
}
// After the name of a message written on Discord (and its moderation, which mutes by Discord account).
function dchatMark(m) { return m && m.dc ? '<span class="chat-src-dc" title="Written on Discord">Discord</span>' : ''; }
