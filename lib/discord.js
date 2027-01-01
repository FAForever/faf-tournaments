// NOTE: not yet `// @ts-check` (Discord's payloads are untyped JSON, like the tournament objects).
// The Discord bot (decision 104): one connection to Discord for the whole site, so a tournament's
// global chat can be linked with a channel or thread in the FAF Discord and messages go both ways.
// Nuggets: "give the TD the option to link the global chat with a specific chat / thread in the faf
// discord. So when someone writes or pings someone in the site, it should also write / ping in
// discord and the other way around."
//
// What this file does: the gateway (Discord's WebSocket: hello, identify, heartbeat, resume,
// reconnect), the REST API with its rate limits, a cache of the server's channels, threads and roles
// (from the gateway), which channels the bot may use (its permissions there), the webhook that posts
// the site's messages under each player's name, and the member search behind the pings. The bridge
// itself (which tournament, the chat, the pings) is in server.js.
//
// No packages: Node 22 and later have a WebSocket client built in, and fetch.
'use strict';

const API_DEFAULT = 'https://discord.com/api/v10';
// GUILDS (channels, threads, roles), GUILD_MESSAGES, MESSAGE_CONTENT (what people write: a
// privileged intent, switched on on the bot's page in the Developer Portal once Discord allows it).
// Without MESSAGE_CONTENT (decision 109: Discord turned the request down) the bot still gets every
// message, but with what was written only in those that mention it: INTENTS_BASE. It asks for
// MESSAGE_CONTENT at every start and, refused (4014), connects again without it, so the day Discord
// allows it a restart is all it takes.
const INTENTS = (1 << 0) | (1 << 9) | (1 << 15);
const INTENTS_BASE = (1 << 0) | (1 << 9);
const PERM = {
  ADMIN: 1n << 3n, VIEW: 1n << 10n, SEND: 1n << 11n, HISTORY: 1n << 16n, WEBHOOKS: 1n << 29n, SEND_THREADS: 1n << 38n
};
const ALL_PERMS = (1n << 53n) - 1n;
// channel types
const T_TEXT = 0, T_CATEGORY = 4, T_NEWS = 5, T_NEWS_THREAD = 10, T_THREAD = 11, T_PRIVATE_THREAD = 12, T_FORUM = 15, T_MEDIA = 16;
const HOOK_NAME = 'FAF Tournaments';

function isThread(ch) { return !!ch && (ch.type === T_NEWS_THREAD || ch.type === T_THREAD || ch.type === T_PRIVATE_THREAD); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
// Snowflakes as strings: a longer one is newer; equal lengths compare as text.
function snowGt(a, b) {
  if (!b) return !!a;
  if (!a) return false;
  return a.length !== b.length ? a.length > b.length : a > b;
}

// ---- text both ways (pure, used by the bridge) ----
// A Discord name as typed on the site, for comparing: no "@" in front, lower case.
function normName(s) { return String(s || '').trim().replace(/^@+/, '').toLowerCase(); }
// Discord's own markup typed on the site must not become a ping or a link to something else: a
// zero-width space after the "<" (and after the "@" of @everyone / @here) keeps it as text.
function quiet(s) {
  return String(s || '').replace(/<(?=[@#:/]|a:|t:)/g, '<\u200b').replace(/@(everyone|here)\b/gi, '@\u200b$1');
}
const MENTION = /(^|\s)@([^\s@]{1,40})/g;   // the site's @name, as server.js and the page read it
// A site message for Discord. `resolve(token)` answers {id} (ping that Discord account), {name}
// (write "@name", no ping) or null (leave what was typed).
function toDiscordText(text, resolve) {
  const s = String(text || '');
  let out = '', last = 0, m;
  MENTION.lastIndex = 0;
  while ((m = MENTION.exec(s))) {
    const at = m.index + m[1].length;
    out += quiet(s.slice(last, at));
    const tok = m[2];
    const r = /^(everyone|here)$/i.test(tok) ? null : resolve(tok);
    out += r && r.id ? '<@' + r.id + '>' : '@' + (/^(everyone|here)$/i.test(tok) ? '\u200b' : '') + quiet(r && r.name ? r.name : tok);
    last = at + 1 + tok.length;
  }
  return out + quiet(s.slice(last));
}
// A text over Discord's limit (2000 characters) as several messages, in order (decision 128): each
// part ends at the last line break in its second half, else the last space there, else at the
// limit (never between the two halves of an emoji).
function splitForDiscord(text, max) {
  const lim = max || 2000;
  const out = [];
  let s = String(text || '');
  while (s.length > lim) {
    let cut = s.lastIndexOf('\n', lim);
    if (cut < lim / 2) cut = s.lastIndexOf(' ', lim);
    if (cut < lim / 2) {
      cut = lim;
      const c = s.charCodeAt(cut - 1);
      if (c >= 0xd800 && c <= 0xdbff) cut--;
    }
    const part = s.slice(0, cut).replace(/\s+$/, '');
    if (part) out.push(part);
    s = s.slice(cut).replace(/^[ \t]*\n?/, '');
  }
  if (s.trim()) out.push(s);
  return out.length ? out : [''];
}
// A Discord message for the site: mentions, roles, channels, emoji, times and commands as text.
function fromDiscordText(content, look) {
  const L = look || {};
  const nm = (f, id, dflt) => (f && f(id)) || dflt;
  return String(content || '')
    .replace(/<@!?(\d+)>/g, (w, id) => '@' + nm(L.user, id, 'someone'))
    .replace(/<@&(\d+)>/g, (w, id) => '@' + nm(L.role, id, 'role'))
    .replace(/<#(\d+)>/g, (w, id) => '#' + nm(L.channel, id, 'channel'))
    .replace(/<a?:([A-Za-z0-9_~]+):\d+>/g, ':$1:')
    .replace(/<t:(-?\d{1,13})(?::[tTdDfFR])?>/g, (w, sec) => {
      const d = new Date(parseInt(sec, 10) * 1000);
      return isNaN(d.getTime()) ? w : d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    })
    .replace(/<\/([\w -]{1,64}):\d+>/g, '/$1');
}
// The member a typed Discord name means, from a member search: the username first (legacy
// "Name#1234" with its number), then a display name or server nickname that only one of them has.
function pickMember(list, typed) {
  const n = normName(typed);
  if (!n) return null;
  const parts = n.split('#');
  const base = parts[0], disc = parts[1] || '';
  const lc = s => String(s || '').toLowerCase();
  const arr = (list || []).filter(m => m && m.user && !m.user.bot);
  const hit = arr.find(m => lc(m.user.username) === base && (!disc || disc === '0' || m.user.discriminator === disc));
  if (hit) return hit.user.id;
  if (disc && disc !== '0') return null;   // an old "Name#1234" means that account, not a display name
  const by = arr.filter(m => lc(m.nick) === base || lc(m.user.global_name) === base);
  return by.length === 1 ? by[0].user.id : null;
}
// A webhook posts under any name, but Discord refuses some: none with "discord" or "clyde" in it,
// at most 80 characters.
function hookUsername(name) {
  const s = String(name || '').replace(/[@#:`]/g, '').replace(/discord/gi, 'dc').replace(/clyde/gi, 'clyd').trim().slice(0, 80);
  return s.length >= 1 ? s : 'FAF player';
}
// "https://discord.com/channels/<server>/<channel or thread>[/<message>]" or a bare id.
function parseTarget(s) {
  const v = String(s || '').trim();
  if (/^\d{15,22}$/.test(v)) return { id: v };
  const m = /discord(?:app)?\.com\/channels\/(\d{15,22}|@me)\/(\d{15,22})/.exec(v);
  return m ? { guildId: m[1], id: m[2] } : null;
}

// ---- the bot ----
// opts: {token, guildId?, api?, hookStore?: {get(id), set(id, h), drop(id)}, on: {ready(fresh),
// message(d), update(d), remove(channelId, ids), gone(channelId), status()}, log(text)}
function createBot(opts) {
  const token = String(opts.token || '');
  const api = String(opts.api || API_DEFAULT).replace(/\/+$/, '');
  const on = opts.on || {};
  const log = opts.log || (() => {});
  const S = { state: 'connecting', error: '', botId: '', botName: '', appId: '', guildId: String(opts.guildId || ''), guildName: '', readyAt: 0 };
  const G = { channels: new Map(), threads: new Map(), roles: new Map(), me: null };
  let ws = null, seq = null, session = null, resumeUrl = null, gwUrl = null;
  let hbFirst = null, hbTimer = null, hbAcked = true, reconnectTimer = null, backoff = 0, stopped = false, fresh = false, closing = false;
  let adopt = false;   // no server set and the bot in none yet: the first one it is added to
  let content = true;  // asks for (and so far has) MESSAGE_CONTENT; false once Discord refused it (4014)
  const queues = new Map(), blocked = new Map();
  let globalUntil = 0;
  // the webhooks, by the channel they are in: {id, token}; the caller keeps them (sealed, in db.json)
  const mem = {};
  const store = opts.hookStore || { get: id => mem[id] || null, set: (id, h) => { mem[id] = h; }, drop: id => { delete mem[id]; } };
  const members = new Map();        // typed name -> {id, at}

  function setState(st, err) {
    const changed = S.state !== st || (err !== undefined && S.error !== err);
    S.state = st;
    if (err !== undefined) S.error = err;
    if (changed && on.status) { try { on.status(); } catch (e) {} }
  }
  function fail(msg) {
    log('Discord: ' + msg);
    setState('error', msg);
    stopped = true;
    try { if (ws) ws.close(1000); } catch (e) {}
  }

  // ---- REST: one queue per route; a 429 or an empty bucket waits as long as Discord says ----
  function bucketOf(method, path) { return method + ' ' + path.split('?')[0].replace(/\/messages\/\d+/, '/messages/:id'); }
  function restError(status, message, code) { const e = new Error(message); e.status = status; e.code = code; return e; }
  async function send(method, path, body, key, attempt) {
    for (;;) {
      const wait = Math.max((blocked.get(key) || 0), globalUntil) - Date.now();
      if (wait <= 0) break;
      await sleep(wait);
    }
    let r;
    try {
      r = await fetch(api + path, {
        method,
        headers: Object.assign({ Authorization: 'Bot ' + token, 'User-Agent': 'DiscordBot (https://github.com/FAForever/faf-tournaments, 1.0)' },
          body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000)
      });
    } catch (e) {
      throw restError(0, 'Discord did not answer (' + ((e && e.message) || e) + ')');
    }
    const remaining = r.headers.get('x-ratelimit-remaining');
    const after = parseFloat(r.headers.get('x-ratelimit-reset-after') || '');
    if (remaining === '0' && after > 0) blocked.set(key, Date.now() + after * 1000);
    if (r.status === 429) {
      let j = {};
      try { j = await r.json(); } catch (e) {}
      const ms = Math.max(50, (parseFloat(j.retry_after) || parseFloat(r.headers.get('retry-after') || '') || 1) * 1000);
      if (j.global) globalUntil = Date.now() + ms; else blocked.set(key, Date.now() + ms);
      if (attempt < 4) return send(method, path, body, key, attempt + 1);
      throw restError(429, 'Discord is limiting how fast the bot may post');
    }
    if (r.status === 204) return null;
    const text = await r.text();
    let j = null;
    try { j = text ? JSON.parse(text) : null; } catch (e) {}
    if (!r.ok) throw restError(r.status, (j && j.message) || ('HTTP ' + r.status), j && j.code);
    return j;
  }
  function rest(method, path, body) {
    const key = bucketOf(method, path);
    const prev = queues.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => send(method, path, body, key, 0));
    queues.set(key, run);
    run.catch(() => {}).then(() => { if (queues.get(key) === run) queues.delete(key); });
    return run;
  }

  // ---- the gateway ----
  function wsSend(p) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(p)); } catch (e) {} }
  function beat() { hbAcked = false; wsSend({ op: 1, d: seq }); }
  function stopHeartbeat() { clearTimeout(hbFirst); clearInterval(hbTimer); hbFirst = hbTimer = null; }
  function startHeartbeat(ms) {
    stopHeartbeat();
    hbAcked = true;
    const every = Math.max(1000, parseInt(ms, 10) || 41250);
    hbFirst = setTimeout(() => {
      beat();
      // no answer to the last one: the connection is dead without saying so; start again
      hbTimer = setInterval(() => { if (!hbAcked) return drop(); beat(); }, every);
    }, Math.floor(every * Math.random()));
  }
  // close this connection and connect again (resuming the session when there is one)
  function drop() {
    const sock = ws;
    if (!sock) return;
    closing = true;
    try { sock.close(4000); } catch (e) {}
    onClose(sock, 4000);
  }
  async function connect() {
    if (stopped) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    let url = (session && resumeUrl) || gwUrl;
    if (!url) {
      try {
        const g = await rest('GET', '/gateway/bot');
        gwUrl = String((g && g.url) || 'wss://gateway.discord.gg');
        url = gwUrl;
      } catch (e) {
        if (e.status === 401) return fail('Discord refused the bot token (DISCORD_BOT_TOKEN).');
        return later('Discord could not be reached: ' + e.message);
      }
    }
    if (stopped) return;
    let sock;
    try { sock = new WebSocket(url.replace(/\/+$/, '') + '/?v=10&encoding=json'); }
    catch (e) { return later('Could not open the connection to Discord: ' + ((e && e.message) || e)); }
    ws = sock;
    closing = false;
    sock.onmessage = ev => { if (ws === sock) onPacket(ev.data); };
    sock.onclose = ev => onClose(sock, ev.code);
    sock.onerror = () => {};   // the close follows
  }
  function later(msg) {
    if (stopped) return;
    backoff = Math.min(60000, backoff ? backoff * 2 : 1000);
    setState('connecting', msg || '');
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, backoff + Math.floor(Math.random() * 500));
  }
  const FATAL = {
    4004: 'Discord refused the bot token (DISCORD_BOT_TOKEN).',
    4010: 'Discord refused the connection (invalid shard).',
    4011: 'Discord wants the bot sharded: it is in too many servers.',
    4012: 'Discord refused the API version.',
    4013: 'Discord refused the intents the bot asked for.',
    4014: 'Discord did not allow the intents the bot asked for.'
  };
  function onClose(sock, code) {
    if (sock !== ws) return;   // an old connection, already replaced
    ws = null;
    stopHeartbeat();
    if (stopped) return;
    // Message Content not allowed (decision 109): connect again without it, reading only what
    // mentions the bot; not an error
    if (code === 4014 && content) {
      content = false;
      session = null; seq = null; resumeUrl = null;
      log('Discord: the bot may not read message content, so from Discord it copies only messages that mention it.');
      backoff = 0;
      return later('');
    }
    if (FATAL[code]) return fail(FATAL[code]);
    if (code === 4007 || code === 4009) { session = null; seq = null; resumeUrl = null; }
    later(closing ? '' : 'The connection to Discord dropped (' + code + '); connecting again.');
  }
  function onPacket(raw) {
    let p;
    try { p = JSON.parse(raw); } catch (e) { return; }
    if (p.s != null) seq = p.s;
    if (p.op === 10) {
      startHeartbeat(p.d && p.d.heartbeat_interval);
      if (session) wsSend({ op: 6, d: { token, session_id: session, seq } });
      else wsSend({ op: 2, d: { token, intents: content ? INTENTS : INTENTS_BASE, properties: { os: process.platform, browser: 'faf-tournaments', device: 'faf-tournaments' } } });
    } else if (p.op === 11) {
      hbAcked = true;
    } else if (p.op === 1) {
      beat();
    } else if (p.op === 7) {
      drop();
    } else if (p.op === 9) {
      // a session that cannot be resumed: start a new one after a moment
      if (!p.d) { session = null; seq = null; resumeUrl = null; }
      const sock = ws;   // only this connection: a later one may be healthy
      setTimeout(() => { if (ws && ws === sock) drop(); }, 1000 + Math.floor(Math.random() * 4000));
    } else if (p.op === 0) {
      try { dispatch(p.t, p.d || {}); } catch (e) { log('Discord: ' + (e && e.stack || e)); }
    }
  }
  function loadGuild(d) {
    S.guildName = d.name || '';
    G.channels.clear(); G.threads.clear(); G.roles.clear();
    for (const r of d.roles || []) G.roles.set(r.id, r);
    for (const c of d.channels || []) G.channels.set(c.id, c);
    for (const th of d.threads || []) G.threads.set(th.id, th);
    G.me = (d.members || []).find(m => m.user && m.user.id === S.botId) || G.me;
  }
  function dispatch(t, d) {
    if (t === 'READY') {
      session = d.session_id || null;
      resumeUrl = d.resume_gateway_url || null;
      S.botId = (d.user && d.user.id) || '';
      S.botName = (d.user && (d.user.global_name || d.user.username)) || '';
      S.appId = (d.application && d.application.id) || S.botId;
      backoff = 0;
      fresh = true;
      // the server: the one set, or the only one the bot is in (or, in none yet, the first it joins)
      const gs = d.guilds || [];
      adopt = false;
      if (!opts.guildId) {
        if (gs.length === 1) S.guildId = gs[0].id;
        else {
          S.guildId = '';
          adopt = !gs.length;
          setState('error', gs.length ? 'The bot is in ' + gs.length + ' Discord servers: set DISCORD_GUILD_ID to the FAF one.' : 'The bot is not in any Discord server yet: a server admin has to add it.');
        }
      } else if (!gs.some(g => g.id === S.guildId)) {
        setState('error', 'The bot is not in the Discord server set in DISCORD_GUILD_ID: a server admin has to add it.');
      }
      return;
    }
    if (t === 'RESUMED') { backoff = 0; setState('ready', ''); if (on.ready) on.ready(false); return; }
    if (t === 'GUILD_CREATE') {
      if (adopt && !S.guildId && !d.unavailable) { S.guildId = d.id; adopt = false; }
      if (d.id !== S.guildId || d.unavailable) return;
      loadGuild(d);
      S.readyAt = Date.now();
      setState('ready', '');
      const wasFresh = fresh;
      fresh = false;
      if (!G.me) refreshMe().catch(() => {});
      if (on.ready) on.ready(wasFresh);
      return;
    }
    const gid = d.guild_id || (t.indexOf('GUILD_') === 0 ? d.id : '');
    if (t === 'GUILD_UPDATE') { if (d.id === S.guildId) { S.guildName = d.name || S.guildName; for (const r of d.roles || []) G.roles.set(r.id, r); } return; }
    if (t === 'GUILD_DELETE') {
      if (d.id === S.guildId && !d.unavailable) setState('error', 'The bot was removed from the Discord server.');
      return;
    }
    if (gid && gid !== S.guildId) return;
    switch (t) {
      case 'GUILD_ROLE_CREATE': case 'GUILD_ROLE_UPDATE': if (d.role) G.roles.set(d.role.id, d.role); break;
      case 'GUILD_ROLE_DELETE': G.roles.delete(d.role_id); break;
      case 'GUILD_MEMBER_UPDATE': if (d.user && d.user.id === S.botId) G.me = Object.assign({}, G.me || {}, d); break;
      case 'CHANNEL_CREATE': case 'CHANNEL_UPDATE': G.channels.set(d.id, d); break;
      case 'CHANNEL_DELETE': G.channels.delete(d.id); if (on.gone) on.gone(d.id); break;
      case 'THREAD_CREATE': case 'THREAD_UPDATE': G.threads.set(d.id, d); break;
      case 'THREAD_DELETE': G.threads.delete(d.id); if (on.gone) on.gone(d.id); break;
      case 'THREAD_LIST_SYNC': for (const th of d.threads || []) G.threads.set(th.id, th); break;
      case 'MESSAGE_CREATE': if (on.message) on.message(d); break;
      case 'MESSAGE_UPDATE': if (on.update) on.update(d); break;
      case 'MESSAGE_DELETE': if (on.remove) on.remove(d.channel_id, [d.id]); break;
      case 'MESSAGE_DELETE_BULK': if (on.remove) on.remove(d.channel_id, d.ids || []); break;
    }
  }
  async function refreshMe() {
    if (!S.guildId || !S.botId) return;
    const m = await rest('GET', '/guilds/' + S.guildId + '/members/' + S.botId);
    if (m) G.me = m;
  }

  // ---- what the bot may do where ----
  function chanOf(id) { return G.channels.get(id) || G.threads.get(id) || null; }
  function permsIn(ch) {
    if (!ch) return 0n;
    if (isThread(ch)) return permsIn(G.channels.get(ch.parent_id));
    const me = G.me;
    if (!me) return 0n;
    const roles = me.roles || [];
    const everyone = G.roles.get(S.guildId);
    let p = BigInt((everyone && everyone.permissions) || 0);
    for (const rid of roles) { const r = G.roles.get(rid); if (r) p |= BigInt(r.permissions || 0); }
    if (p & PERM.ADMIN) return ALL_PERMS;
    const ow = ch.permission_overwrites || [];
    const e = ow.find(o => o.id === S.guildId);
    if (e) { p &= ~BigInt(e.deny || 0); p |= BigInt(e.allow || 0); }
    let deny = 0n, allow = 0n;
    for (const o of ow) {
      if (String(o.type) === '0' && o.id !== S.guildId && roles.indexOf(o.id) >= 0) { deny |= BigInt(o.deny || 0); allow |= BigInt(o.allow || 0); }
    }
    p &= ~deny; p |= allow;
    const mine = ow.find(o => String(o.type) === '1' && o.id === S.botId);
    if (mine) { p &= ~BigInt(mine.deny || 0); p |= BigInt(mine.allow || 0); }
    return p;
  }
  const NEED = PERM.VIEW | PERM.HISTORY | PERM.WEBHOOKS;
  // with a webhook a Discord admin made for its channel (decision 110), Manage Webhooks is not needed
  const NEED_READ = PERM.VIEW | PERM.HISTORY;
  const hostOf = ch => (isThread(ch) ? ch.parent_id : ch.id);
  // A channel or thread the site's chat can be linked with: a text or announcement channel, or a
  // public thread in one (or a forum post), where the bot can see, read back and use webhooks.
  function usable(ch) {
    if (!ch) return 'That channel is not in the Discord server, or the bot cannot see it.';
    if (ch.type === T_PRIVATE_THREAD) return 'Private threads cannot be linked: use a public thread.';
    if (!isThread(ch) && ch.type !== T_TEXT && ch.type !== T_NEWS) return 'Only text channels and their threads can be linked.';
    if (isThread(ch)) {
      const parent = G.channels.get(ch.parent_id);
      if (!parent || [T_TEXT, T_NEWS, T_FORUM, T_MEDIA].indexOf(parent.type) < 0) return 'That thread is not in a text or forum channel.';
      if (ch.thread_metadata && ch.thread_metadata.locked) return 'That thread is locked.';
    }
    const p = permsIn(ch);
    const need = store.get(hostOf(ch)) ? NEED_READ : NEED;
    if ((p & need) !== need) {
      const miss = [];
      if (!(p & PERM.VIEW)) miss.push('View Channel');
      if (!(p & PERM.HISTORY)) miss.push('Read Message History');
      if ((need & PERM.WEBHOOKS) && !(p & PERM.WEBHOOKS)) miss.push('Manage Webhooks');
      return 'The bot is missing ' + miss.join(', ') + ' in that channel.'
        + (miss.length === 1 && miss[0] === 'Manage Webhooks' ? ' A Discord admin can give it that there, or make a webhook in that channel for a site admin to add in Site admin -> Discord.' : '');
    }
    return '';
  }
  function describe(ch) {
    const parent = isThread(ch) ? G.channels.get(ch.parent_id) : null;
    const catOf = c => { const k = c && c.parent_id ? G.channels.get(c.parent_id) : null; return k && k.type === T_CATEGORY ? k : null; };
    const host = parent || ch;
    const cat = catOf(host);
    return {
      id: ch.id, kind: isThread(ch) ? 'thread' : 'channel', name: ch.name || '', parentId: parent ? parent.id : ch.id,
      parentName: parent ? (parent.name || '') : '', category: cat ? (cat.name || '') : '',
      pos: [cat ? (cat.position || 0) : -1, host.position || 0, parent ? 1 : 0]
    };
  }
  // Every channel and active thread the chat can be linked with, in the server's order.
  function linkable() {
    const out = [];
    for (const ch of G.channels.values()) if (!usable(ch)) out.push(describe(ch));
    for (const th of G.threads.values()) if (!usable(th) && !(th.thread_metadata && th.thread_metadata.archived)) out.push(describe(th));
    const cmp = (a, b) => a.pos[0] - b.pos[0] || a.pos[1] - b.pos[1] || a.pos[2] - b.pos[2] || (a.kind === 'thread' ? a.name.localeCompare(b.name) : 0);
    return out.sort(cmp).map(x => { delete x.pos; return x; });
  }
  // What a TD typed or picked: an id or a link, checked; a thread not in the cache (archived) is asked for.
  async function resolveTarget(s) {
    const t = parseTarget(s);
    if (!t) return { error: 'Pick a channel or thread, or paste a link to one (right-click it in Discord: Copy Link).' };
    if (t.guildId && t.guildId !== S.guildId) return { error: 'That link is to another Discord server.' };
    let ch = chanOf(t.id);
    if (!ch) {
      try { ch = await rest('GET', '/channels/' + t.id); } catch (e) { return { error: 'The bot cannot find that channel or thread (' + e.message + ').' }; }
      if (!ch || ch.guild_id !== S.guildId) return { error: 'That channel is not in the FAF Discord server.' };
      if (isThread(ch)) G.threads.set(ch.id, ch);
    }
    const why = usable(ch);
    return why ? { error: why } : describe(ch);
  }

  // ---- the webhook: the site's messages under each player's name ----
  async function webhookFor(parentId) {
    const known = store.get(parentId);
    if (known) return known;
    const list = await rest('GET', '/channels/' + parentId + '/webhooks');
    let h = (list || []).find(w => w && w.token && ((w.application_id && w.application_id === S.appId) || (w.user && w.user.id === S.botId)));
    if (!h) h = await rest('POST', '/channels/' + parentId + '/webhooks', { name: HOOK_NAME });
    const hook = { id: h.id, token: h.token };
    store.set(parentId, hook);
    return hook;
  }
  // A webhook a Discord admin made for the bot (decision 110), from its link: checked with Discord and
  // handed back for the caller to keep (a site admin adds it in the console; the store seals it). Kept,
  // it is used for its channel and every thread in it, instead of one the bot makes (which needs
  // Manage Webhooks). Only the id and token are taken from the link; Discord is asked at the usual address.
  async function checkHook(link) {
    const m = /\/webhooks\/(\d{15,22})\/([A-Za-z0-9_-]{20,200})(?:[/?#]|$)/.exec(String(link || '').trim());
    if (!m) return { error: 'That is not a Discord webhook link (they look like https://discord.com/api/webhooks/...).' };
    let w;
    try { w = await rest('GET', '/webhooks/' + m[1] + '/' + m[2]); }
    catch (e) { return { error: (e.status === 404 || e.code === 10015) ? 'Discord does not know that webhook: it may have been deleted.' : 'Discord could not check that webhook (' + e.message + ').' }; }
    if (!w || !w.channel_id) return { error: 'Discord could not check that webhook.' };
    if (w.guild_id && S.guildId && String(w.guild_id) !== S.guildId) return { error: 'That webhook is in another Discord server.' };
    return Object.assign({ channelId: w.channel_id, id: m[1], token: m[2] }, channelInfo(w.channel_id));
  }
  // A channel's name, and whether the bot may see it, from what the gateway told it.
  function channelInfo(id) {
    const ch = G.channels.get(String(id || ''));
    return { name: ch ? (ch.name || '') : '', seen: !!ch && !!(permsIn(ch) & PERM.VIEW) };
  }
  // Post to a linked place ({parentId, threadId}); the webhook made again if someone deleted it.
  async function post(where, body) {
    for (let attempt = 0; ; attempt++) {
      let h;
      try { h = await webhookFor(where.parentId); }
      catch (e) {
        // the webhook (a Discord admin's, decision 110) was deleted and the bot may not make its own
        if (attempt > 0 && (e.status === 403 || e.code === 50013 || e.code === 50001)) {
          throw Object.assign(new Error('The webhook there was deleted, and the bot is missing Manage Webhooks to make its own: a site admin can add a new webhook in Site admin -> Discord'), { status: 403, code: 50013 });
        }
        throw e;
      }
      try {
        return await rest('POST', '/webhooks/' + h.id + '/' + h.token + '?wait=true' + (where.threadId ? '&thread_id=' + where.threadId : ''), body);
      } catch (e) {
        if (attempt === 0 && (e.status === 404 || e.code === 10015)) { store.drop(where.parentId); continue; }
        throw e;
      }
    }
  }
  async function unpost(where, messageId) {
    const h = store.get(where.parentId);
    if (!h) return;
    await rest('DELETE', '/webhooks/' + h.id + '/' + h.token + '/messages/' + messageId + (where.threadId ? '?thread_id=' + where.threadId : ''));
  }
  // Join a linked thread, so its messages reach the bot whatever Discord's rules on threads are.
  async function joinThread(id) { await rest('PUT', '/channels/' + id + '/thread-members/@me'); }
  // The newest messages after `afterId` (oldest first), for catching up after a restart.
  async function after(channelId, afterId, limit) {
    const list = await rest('GET', '/channels/' + channelId + '/messages?' + (afterId ? 'after=' + afterId + '&' : '') + 'limit=' + (limit || 50));
    return (list || []).slice().sort((a, b) => (snowGt(a.id, b.id) ? 1 : -1));
  }
  // The Discord account a typed Discord name means, in the FAF server (null: none, or not sure).
  async function memberId(typed) {
    const n = normName(typed);
    if (!n || !S.guildId) return null;
    const c = members.get(n);
    if (c && Date.now() - c.at < (c.id ? 30 : 10) * 60000) return c.id;
    let list;
    try { list = await rest('GET', '/guilds/' + S.guildId + '/members/search?query=' + encodeURIComponent(n.split('#')[0]) + '&limit=25'); }
    catch (e) { return null; }   // not remembered: asked again next time
    const id = pickMember(list, n);
    members.set(n, { id, at: Date.now() });
    return id;
  }

  return {
    start() { stopped = false; connect(); },
    stop() { stopped = true; clearTimeout(reconnectTimer); stopHeartbeat(); const s = ws; ws = null; try { if (s) s.close(1000); } catch (e) {} },
    ready() { return S.state === 'ready'; },
    status() { return { state: S.state, error: S.error, bot: S.botName, guild: S.guildName, guildId: S.guildId, appId: S.appId, readsAll: content ? 1 : 0 }; },
    // whether it reads every message (MESSAGE_CONTENT) or only those that mention it (decision 109)
    readsAll() { return content; },
    checkHook,
    channelInfo,
    guildId() { return S.guildId; },
    botId() { return S.botId; },
    channelName(id) { const c = chanOf(id); return c ? c.name || '' : ''; },
    roleName(id) { const r = G.roles.get(id); return r ? r.name || '' : ''; },
    linkable, resolveTarget, refreshMe, post, unpost, after, memberId, rest, joinThread, prepare: webhookFor
  };
}

module.exports = {
  createBot, INTENTS, INTENTS_BASE, PERM, HOOK_NAME,
  normName, quiet, toDiscordText, fromDiscordText, splitForDiscord, pickMember, hookUsername, parseTarget, snowGt, isThread
};
