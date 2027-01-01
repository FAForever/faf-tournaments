// FAF Tourney — zero-dependency tournament manager
// Node 18+ only. No npm install needed.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const challonge = require('./challonge');
// Leaf helpers now live in lib/util.js (see that file). Destructured here so
// existing call sites are unchanged.
const {
  uid, now, shuffle, cleanName, intIn, cleanDate,
  json, bad, readBody, b64url, randToken, pkcePair,
  playerById, teamById, matchById,
} = require('./lib/util');
// Pure bracket math (seeding, sizing, Bo validation) lives in lib/bracket.js.
const { BO_OK, seedOrder, nextPow2, log2i, seededSlots, cleanBoList } = require('./lib/bracket');
// Match core + veto engine (one cohesive unit) live in lib/match.js.
const {
  poolById, poolForMatch, poolKeysFor, poolRoundKey, poolMapIds, cleanSequence, cleanVeto, abRating, decideTeamA,
  initVeto, vetoCurrentStep, vetoAdvance, initMatchVetoes,
  FACTIONS, factionVetoOn, initFactionVeto, newFactionGame, factionSideKey, factionGameOpen, factionGameWait, factionNextStep, factionResolve, factionViewFor,
  newMatch, routeVal, setSlot, evaluate, finalizeMatch, undoMatch, backfillMatchLinks,
  buildSingle, buildDouble, thirdPlaceMatch, addThirdPlace, removeThirdPlace, thirdPlaceStarted,
  divisionsOn, divisionFinal, divisionChampion, allDivisionsDone,
  stageOneShape, buildStageOne,
} = require('./lib/match');
// Swiss and FFA formats (import the shared match primitives internally).
const { PRESETS, presetById, presetsFor } = require('./lib/presets');
const PICKS = require('./lib/picks');
// Predictions (pick'em): stages, the bracket graph, validation and scoring.
const PRED = require('./lib/predict');
// Per-day start times of a multi-day event, and moving an event by whole days.
const SCHED = require('./lib/schedule');
const LINKS = require('./lib/links');
const LIVE = require('./lib/livestreams');
const { swissPairRound, swissAfterReport, swissStandings,
        swissCuts, swissCutRounds, swissRecord, swissAdvanced, swissPlanRound1, swissShufflePlan,
        stageTwoCfg, stageTwoField, stageTwoBuild, swissStageDone, swissFinishIfDone,
        swissTiebreakMode, swissTiebreakValues,
        swissRound1Open, swissSetRound1, swissShuffleRound1,
        swissDivisionChampion, swissDeciderInfo, swissMatchStarted,
        swissDivisionView, swissSetRound, swissSuggestRound, swissTakeBackByes } = require('./lib/swiss');
const { ffaCreateRound, ffaAfterReport, ffaRank } = require('./lib/ffa');
// Team formation and map lookups.
const { buildDraft, finishDraftIfDone, finalizeOpenTeams, formTeamsGrouped,
        divisionCaptainCfg, divisionPool, startNextDivision, splitIntoDivisions, draftable, draftNoShows,
        finishedPlainDraft, continueInDivisions, canUndoContinue, undoContinueInDivisions } = require('./lib/teams');
const { mapById, publicMapView, secretNumbers, revealedSecrets, maskedMapView } = require('./lib/maps');
// Captains chosen by a vote of the players, one captain at a time (decision 74).
const CAPVOTE = require('./lib/capvote');
const AUCTION = require('./lib/auction');
const DISCORD = require('./lib/discord');
// Wire the Swiss progression hook into the match core (see lib/match.js). Must come
// after the swiss require above, since swissAfterReport is now imported, not hoisted.
// A result in a fast-pairing Swiss first takes back a repeat the old fast pairing made (decision 62).
// Deciders for a Swiss final drawn by this result go in the log, with who plays them and why (decision 80),
// and so does a rematch in a round it drew (only when no round without one exists, decision 81).
// A team withdrawn without a match to forfeit moves the Swiss on the same way (decision 94).
function swissMoveOn(t) {
  dropFastRepeats(t);
  const had = new Set((t.matches || []).filter(m => m.bracket === 'dc' || m.bracket === 'sw').map(m => m.id));
  swissAfterReport(t);
  logNewDeciders(t, had);
  logForcedRematches(t, had);
}
require('./lib/match').setHooks({ swissAfterReport: swissMoveOn });
require('./lib/swiss').setSwissHooks({ openStagePicks, removedMatches: tidyRemovedMatches });
// A qualifying bracket that has played down to its last N builds their playoffs (decision 84).
require('./lib/match').setHooks({ afterFinalize: (t) => { buildElimPlayoffs(t); autoStopIfReached(t); PRED.stampLocks(t, PRED_CTX); } });
// A Swiss division without a final is won by the top of its table (decision 77).
require('./lib/match').setHooks({ divisionChampion: swissDivisionChampion });

const PORT = parseInt(process.env.PORT || '8090', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
// Map preview images live in their own directory so they can be relocated to another
// drive later (or served from a CDN) without touching db.json, which stores only filenames.
const MAP_IMG_DIR = process.env.MAP_IMG_DIR || path.join(DATA_DIR, 'map-images');
const MAX_IMG_BYTES = 5 * 1024 * 1024; // 5MB per image
// Description/briefing images live in their own directory so they can be relocated to
// another drive independently (DESC_IMG_DIR). Capped per tournament.
const DESC_IMG_DIR = process.env.DESC_IMG_DIR || path.join(DATA_DIR, 'desc-images');
const MAX_DESC_IMAGES = 10;
// FAQ/Rules article images (own directory, relocatable like the others).
const ARTICLE_IMG_DIR = process.env.ARTICLE_IMG_DIR || path.join(DATA_DIR, 'article-images');
// Player cards (decision 101): a card picture per player and a small copy of it for the page, in
// their own directory like the others.
const CARD_IMG_DIR = process.env.CARD_IMG_DIR || path.join(DATA_DIR, 'card-images');
const MAX_CARD_THUMB_BYTES = 512 * 1024;
const PUBLIC_DIR = path.join(__dirname, 'public');
// Site-wide admin password. Set via ADMIN_PASSWORD environment variable in the
// Dockhand stack — NOT in this repo, so it is never visible on GitHub.
const GADMIN = process.env.ADMIN_PASSWORD || '';

// ===== FAF login (OAuth2 / OpenID Connect via Ory Hydra) =====
// All three must be set for FAF login to be active; otherwise the feature stays dormant
// and the name-only login remains the sole option.
//   FAF_CLIENT_ID     — the OAuth client id FAF assigns you (a UUID)
//   FAF_CLIENT_SECRET — the client secret FAF stores for you (never in the repo)
//   FAF_REDIRECT_URI  — must EXACTLY match what FAF registered, e.g.
//                       https://tournaments.doodlepros.com/auth/faf/callback
const FAF_CLIENT_ID = process.env.FAF_CLIENT_ID || '';
const FAF_CLIENT_SECRET = process.env.FAF_CLIENT_SECRET || '';
const FAF_REDIRECT_URI = process.env.FAF_REDIRECT_URI || '';
const FAF_OAUTH_ON = !!(FAF_CLIENT_ID && FAF_CLIENT_SECRET && FAF_REDIRECT_URI);
// Production by default. FAF's test cluster runs its own Hydra and API (hydra.faforever.xyz,
// api.faforever.xyz), and a login issued by one is not accepted by the other.
const FAF_HYDRA_HOST = process.env.FAF_HYDRA_HOST || 'hydra.faforever.com';
const FAF_API_HOST = process.env.FAF_API_HOST || 'api.faforever.com';
const FAF_HYDRA = 'https://' + FAF_HYDRA_HOST;
const FAF_API = 'https://' + FAF_API_HOST;
const FAF_SCOPES = 'openid offline public_profile';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const OAUTH_PENDING_TTL_MS = 10 * 60 * 1000;     // login must complete within 10 min
const BOOT = String(Date.now()); // cache-buster, changes every container restart

// ---------- storage ----------

let db = { tournaments: {} };

function loadDB() {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!db.tournaments) db.tournaments = {};
  } catch (e) {
    db = { tournaments: {} };
  }
  if (!db.sessions) db.sessions = {};
  if (!db.oauthPending) db.oauthPending = {};
  if (!Array.isArray(db.auditLog)) db.auditLog = [];
  if (!Array.isArray(db.hostRequests)) db.hostRequests = [];
  if (!db.hostAllowed || typeof db.hostAllowed !== 'object') db.hostAllowed = {};
  if (!Array.isArray(db.editorRequests)) db.editorRequests = [];
  if (!db.editorAllowed || typeof db.editorAllowed !== 'object') db.editorAllowed = {};
  if (!Array.isArray(db.importerRequests)) db.importerRequests = [];
  if (!db.importerAllowed || typeof db.importerAllowed !== 'object') db.importerAllowed = {};   // fafId -> {name, at, by}: may use the Challonge importer, nothing else
  if (!Array.isArray(db.casterRequests)) db.casterRequests = [];
  if (!db.casterAllowed || typeof db.casterAllowed !== 'object') db.casterAllowed = {};   // fafId -> {name, at, by}: the caster role (decision 107): the /casters page, signing up to cast
  if (!db.siteAdmins || typeof db.siteAdmins !== 'object') db.siteAdmins = {};  // fafId -> {name, at, by}: FAF accounts linked as site admins
  if (!db.directors || typeof db.directors !== 'object') db.directors = {};   // fafId -> {name, at, by}: global TDs over all official tournaments
  if (!db.tourneyBans || typeof db.tourneyBans !== 'object') db.tourneyBans = {};  // fafId -> {name, reason, expires, at, by}
  if (!Array.isArray(db.articles)) db.articles = [];
  if (!db.profiles || typeof db.profiles !== 'object') db.profiles = {};   // per-FAF-account profile (e.g. discord handle)
  if (!db.discordHooks || typeof db.discordHooks !== 'object') db.discordHooks = {};   // channel id -> {id, enc}: the Discord bot's webhooks (decision 104; the token sealed)
  // Tournament series: a lightweight grouping label. Editions are fully independent of one
  // another (no qualification, no fixed cadence) — a series just links them for browsing.
  if (!db.series || typeof db.series !== 'object') db.series = {};   // id -> {id,name,description,at,by}
  // migrate v1 records so old test tournaments don't crash the client
  let changed = false;
  for (const t of Object.values(db.tournaments)) {
    if (!t.competition) {
      t.competition = 'team';
      t.bracketType = 'single';
      t.formation = t.format === 'premade' ? 'premade' : 'draft';
      t.draftOrder = 'snake';
    }
    if (!t.maps) t.maps = {};
    if (!Array.isArray(t.mapDb)) t.mapDb = [];
    if (!Array.isArray(t.mapPools)) t.mapPools = [];
    if (!t.poolAssign || typeof t.poolAssign !== 'object') t.poolAssign = {};
    // the 'beaten' tiebreak counts an opponent's wins minus its losses (decision 113); one finished
    // before keeps counting wins, so its table stays as it was
    if (t.beatenBy === undefined && t.status !== 'finished') t.beatenBy = 'net';
    // per-game results (decision 122): on for a tournament not started yet; one already running or
    // over keeps the scores it was reported with
    if (t.gameResults === undefined) t.gameResults = (!t.imported && ['signup', 'draft', 'drafted'].indexOf(t.status) >= 0) ? 1 : 0;
    if (t.lobbyOptions === undefined) t.lobbyOptions = '';
    if (t.mods === undefined) t.mods = '';
    if (t.imported === undefined) t.imported = false;
    if (t.veto === undefined) t.veto = { enabled: false, mode: 'upfront' };
    if (!t.lateToken) t.lateToken = uid(12);
    if (!Array.isArray(t.organizerFafIds)) t.organizerFafIds = [];
    if (!Array.isArray(t.pendingCaptains)) t.pendingCaptains = [];
    // "Premade teams" now uses the create-team / request-to-join / invite system (the 'open'
    // formation). Migrate any legacy premade tournament to 'open'; while still in signup, drop
    // the free-text team names players typed, since teams now form through the UI.
    if (t.formation === 'premade') {
      t.formation = 'open';
      if (t.status === 'signup') { for (const p of (t.players || [])) { if (p.teamName) delete p.teamName; } }
    }
    if (t.divisions === undefined) t.divisions = 0;
    for (const tm of (t.teams || [])) { if (tm.division === undefined) tm.division = 0; }
    // Self-heal open-teams data: drop any team member ids that no longer point at a real player
    // (a past withdrawal that did not detach cleanly left ghost slots, e.g. 2/2 with 1 member).
    if (Array.isArray(t.teams) && Array.isArray(t.players)) {
      const _alive = new Set(t.players.map(p => p.id));
      for (const tm of t.teams) {
        if (Array.isArray(tm.playerIds)) tm.playerIds = tm.playerIds.filter(pid => _alive.has(pid));
        if (Array.isArray(tm.invites)) tm.invites = tm.invites.filter(iv => _alive.has(iv.playerId));
        if (Array.isArray(tm.joinRequests)) tm.joinRequests = tm.joinRequests.filter(r => _alive.has(r.playerId));
        if (tm.captainId && !_alive.has(tm.captainId)) tm.captainId = tm.playerIds[0] || null;
      }
      if (t.status === 'signup') t.teams = t.teams.filter(tm => (tm.playerIds || []).length > 0);
    }
    for (const m of (t.matches || [])) {
      if (!m.bracket) m.bracket = 'wb';
      if (!m.bo) m.bo = t.bestOf || 3;
    }
    if (backfillMatchLinks(t)) changed = true;
  }
  // Sessions created before token encryption hold plaintext access/refresh tokens. Re-wrap them
  // in place on first boot. Without a key (OAuth not configured) they are left untouched rather
  // than destroyed - there is nothing to protect them with and nothing using them either.
  // Teams from before completion stamping: treat their creation time as their entry time, so
  // existing signups keep a sensible first-come order instead of all sorting as 0.
  for (const t of Object.values(db.tournaments || {})) {
    if (!Array.isArray(t.teams)) continue;
    const size = t.teamSize || 1;
    for (const tm of t.teams) {
      if (tm.fullAt === undefined && (tm.playerIds || []).length >= size) { tm.fullAt = tm.createdAt || 0; changed = true; }
    }
  }

  if (TOKEN_KEY) {
    for (const sid of Object.keys(db.sessions || {})) {
      const s = db.sessions[sid];
      if (!s || !s.faf || s.faf.enc) continue;
      if (!s.faf.access && !s.faf.refresh) continue;
      setSessTokens(s, s.faf.access || null, s.faf.refresh || null, s.faf.exp || 0);
      changed = true;
    }
  }
  if (changed) { try { saveDB(); } catch (e) {} }
}

let saveTimer = null;
// Stamp the moment a team became complete. That - not when the team was first created - is when
// it claimed a slot, so it is the fair key for first-come-first-served: a half-built team that
// only fills up at the last minute must not jump ahead of one that completed days earlier.
// Done centrally rather than at each of the eight places membership changes, so no future
// caller can forget it. Runs before the debounce guard so same-tick changes are still ordered.
function stampTeamCompletion() {
  for (const t of Object.values(db.tournaments || {})) {
    if (t.status !== 'signup' || !Array.isArray(t.teams)) continue;
    const size = t.teamSize || 1;
    for (const tm of t.teams) {
      const full = (tm.playerIds || []).length >= size;
      if (full && !tm.fullAt) tm.fullAt = now();
      else if (!full && tm.fullAt) tm.fullAt = null;   // dropped below size: loses its place
    }
  }
}

// Effective first-come-first-served key for a team. An organizer swap sets entryOrder, which
// overrides it; otherwise it is when the team completed, falling back to when it was created.
function teamEntryKey(tm) {
  if (tm.entryOrder != null) return tm.entryOrder;
  return tm.fullAt || tm.createdAt || 0;
}

function saveDB() {
  try { stampTeamCompletion(); } catch (e) {}
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeDB();
  }, 150);
}

// A failed save used to be one log line nobody reads, while the site kept running from memory and
// lost everything since its start on the next restart or deploy. The last failure is now kept:
// /healthz says so in its text (still 200, so a liveness probe never restarts the pod and throws
// the unsaved data away), and site admins and directors see a red banner on every page.
let saveFailure = null;   // { code, message, at } while saving fails, null once a save works
function writeDB() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(MAP_IMG_DIR, { recursive: true });
    fs.mkdirSync(DESC_IMG_DIR, { recursive: true });
    fs.mkdirSync(ARTICLE_IMG_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
    saveFailure = null;
  } catch (e) {
    saveFailure = { code: e.code || 'ERROR', message: e.message, at: Date.now() };
    console.error('save failed:', e.message);
  }
}
// The same check before anything is saved, so a data folder the server cannot write to shows up
// the moment it starts rather than with the first change somebody makes.
function probeDataDirs() {
  for (const dir of [DATA_DIR, MAP_IMG_DIR, DESC_IMG_DIR, ARTICLE_IMG_DIR]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, '.write-test');
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
    } catch (e) {
      saveFailure = { code: e.code || 'ERROR', message: 'cannot write to ' + dir + ': ' + e.message, at: Date.now() };
      console.error('DATA FOLDER NOT WRITABLE - nothing will be saved:', saveFailure.message);
      return;
    }
  }
}

// ---------- FAF token encryption ----------
// A logged-in session carries the player's FAF access + refresh tokens so the server can read
// their rating on their behalf. Those are live credentials, so they are encrypted at rest:
// db.json (and any backup or copy of it) holds ciphertext only.
//
// The key is derived from FAF_CLIENT_SECRET, which is already required for OAuth to work at all
// and already lives only in the container environment, never on disk beside the data. Nothing new
// to configure. Consequence: rotating the FAF client secret makes existing session tokens
// undecryptable, which logs everyone out (they just log in again). Losing the key is never worse
// than that - tokens are disposable, no tournament data depends on them.
const TOKEN_KEY = FAF_CLIENT_SECRET
  ? crypto.createHash('sha256').update('faf-tourney:session-tokens:v1:' + FAF_CLIENT_SECRET).digest()
  : null;

// { access, refresh } -> "v1:iv:tag:ciphertext" (base64url). Null key (no OAuth configured) or
// nothing worth storing returns null, and the caller simply stores no tokens.
function encTokens(access, refresh) {
  if (!TOKEN_KEY || (!access && !refresh)) return null;
  try {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', TOKEN_KEY, iv);
    const body = Buffer.concat([c.update(JSON.stringify({ a: access || null, r: refresh || null }), 'utf8'), c.final()]);
    return 'v1:' + b64url(iv) + ':' + b64url(c.getAuthTag()) + ':' + b64url(body);
  } catch (e) { return null; }
}

// Inverse. Any failure (rotated secret, corrupted value, truncated file) returns empty tokens
// rather than throwing: callers already treat a missing token as "log out and back in", which is
// the correct outcome when we genuinely can no longer read the credential.
function decTokens(blob) {
  if (!TOKEN_KEY || typeof blob !== 'string' || blob.slice(0, 3) !== 'v1:') return { access: null, refresh: null };
  try {
    const p = blob.split(':');
    if (p.length !== 4) return { access: null, refresh: null };
    const d = crypto.createDecipheriv('aes-256-gcm', TOKEN_KEY, Buffer.from(p[1], 'base64url'));
    d.setAuthTag(Buffer.from(p[2], 'base64url'));
    const out = JSON.parse(Buffer.concat([d.update(Buffer.from(p[3], 'base64url')), d.final()]).toString('utf8'));
    return { access: out.a || null, refresh: out.r || null };
  } catch (e) { return { access: null, refresh: null }; }
}

// Read a session's tokens, transparently handling both the encrypted form and the legacy
// plaintext one (a session created before this change and not yet migrated).
function sessTokens(sess) {
  if (!sess || !sess.faf) return { access: null, refresh: null };
  if (sess.faf.enc) return decTokens(sess.faf.enc);
  return { access: sess.faf.access || null, refresh: sess.faf.refresh || null };
}

// Write tokens back in encrypted form, clearing any legacy plaintext fields.
function setSessTokens(sess, access, refresh, exp) {
  if (!sess) return;
  const enc = encTokens(access, refresh);
  sess.faf = enc ? { enc, exp } : { access, refresh, exp };
  return sess.faf;
}

// ---------- helpers ----------

function getT(id) { return db.tournaments[id] || null; }
// Admin rights via token. The site admin password (GADMIN) is its own identity and always
// works. The tournament's organizer-link token, however, only grants rights to a LOGGED-IN
// account while FAF login is on — an anonymous visitor holding the link can view, not act.
// (With FAF login off, legacy behaviour is unchanged: the token alone is enough.)
// The tournament's admin token is the LEGACY organizer credential: what the old "organizer link"
// carried, and what the creator's browser is handed at creation. The link was removed from the UI,
// but the token went on granting full organizer rights - and map access, and a seat via
// claim_organizer - to anyone holding it: anyone sent an old link, and any organizer who had since
// been removed. With FAF login on, organizers are recognised by their FAF account and ONLY by that,
// so the token grants nothing. With login off it is the only credential that exists, so it keeps
// working there. Every place that honours the token asks this one helper.
function adminTokenGrants(t, token) {
  return !FAF_OAUTH_ON && !!token && token === t.adminToken;
}
function isAdmin(t, token, req) {
  if (isSiteAdmin(req)) return true;        // linked site-admin session
  return adminTokenGrants(t, token);
}
// Approved articles editor: a FAF account the site admin confirmed for FAQ/Rules editing only.
function editorSession(req) {
  const sess = currentSession(req);
  return (sess && db.editorAllowed[sess.fafId]) ? sess : null;
}
// A FAF account approved to use the Challonge importer (importer access only).
function isImporter(req) {
  const sess = currentSession(req);
  return !!(sess && db.importerAllowed[sess.fafId]);
}
// The caster role (decision 107): a FAF account a site admin or director confirmed as a caster. It
// opens the /casters overview and lets them sign up to cast a tournament themselves. Not the same as
// being one tournament's caster (t.casterFafIds, isCaster), which is what signing up makes them.
function hasCasterRole(req) {
  const sess = currentSession(req);
  return !!(sess && sess.fafId && db.casterAllowed[sess.fafId]);
}
// Who may use /casters: the role, site admins (powers on) and the global tournament directors.
function mayUseCasters(req) { return hasCasterRole(req) || isSiteAdmin(req) || isDirector(req); }
// Who may assign a caster to a tournament, or take one off, from /casters (decision 108): site
// admins and tournament directors, on any tournament the page lists.
function mayAssignCasters(req) { return isSiteAdmin(req) || isDirector(req); }
// The drafts /casters shows, the same for everyone who may use it: what a tournament director sees
// (not someone's proposal still being written, which a site admin would see elsewhere).
function casterDraftCtx(req) {
  const sess = currentSession(req);
  return { fid: (sess && sess.fafId) || null, siteAdmin: false, director: true };
}
// Who may add the actual winners of an imported tournament for the Hall of Fame (decision 60):
// site admins and the global tournament directors.
function mayAddImportedWinners(req) { return isSiteAdmin(req) || isDirector(req); }

// ---------- audit log ----------
// A short, honest record of the things worth being able to answer later: who made this, and
// who deleted that. Capped so db.json can't grow without bound.
const AUDIT_MAX = 5000;
function clientIp(req) {
  if (!req || !req.headers) return '';        // system-initiated (e.g. scheduled publish)
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || '';
}
// Who is doing this? Prefer a real FAF identity; fall back to how they authenticated.
function actorOf(req, token) {
  const sess = currentSession(req);
  if (sess) return { kind: 'faf', fafId: sess.fafId, name: sess.fafName || ('FAF ' + sess.fafId) };
  if (token) return { kind: 'token', fafId: null, name: 'Organizer link' };
  return { kind: 'anon', fafId: null, name: 'Anonymous' };
}
function audit(req, action, opts) {
  opts = opts || {};
  const a = opts.actor || actorOf(req, opts.token);
  db.auditLog.push({
    id: uid(8),
    at: Date.now(),
    action: action,
    actorKind: a.kind,
    actorFafId: a.fafId || null,
    actorName: a.name || '',
    ip: clientIp(req),
    tournamentId: opts.tournamentId || null,
    tournamentName: opts.tournamentName || '',
    detail: opts.detail || ''
  });
  if (db.auditLog.length > AUDIT_MAX) db.auditLog = db.auditLog.slice(-AUDIT_MAX);
  // Tournament-scoped audit entries also land in that tournament's own log,
  // so the per-tournament Log tab gets them for free.
  if (opts.tournamentId && db.tournaments[opts.tournamentId]) {
    tpush(db.tournaments[opts.tournamentId], a.name || 'Anonymous', action.replace(/_/g, ' ') + (opts.detail ? ': ' + opts.detail : ''));
  }
}

// The Discord name on a FAF account, or '' (decision 82: two characters at least, as Discord asks).
function discordOf(fafId) {
  const d = String(((db.profiles || {})[fafId] || {}).discord || '').trim();
  return d.length >= 2 ? d : '';
}
function tTeamName(t, id) { const tm = (t.teams || []).find(x => x.id === id); return tm ? tm.name : '?'; }

// ---------- per-tournament activity log (Log tab, organizers + site admin only) ----------
const TLOG_MAX = 1000;
function tpush(t, by, text) {
  t.log = t.log || [];
  t.log.push({ at: Date.now(), by: String(by || 'Anonymous').slice(0, 60), text: String(text || '').slice(0, 300) });
  if (t.log.length > TLOG_MAX) t.log = t.log.slice(-TLOG_MAX);
}
// Convenience: resolve the actor from the request/token and log in one call.
function tlog(t, req, token, text) {
  const a = actorOf(req, token);
  tpush(t, a.name, text);
}

// ---------- who may host ----------
// Before FAF login is configured, anyone can create (the legacy flow). Once it's on, a FAF
// account must be approved by the site admin — that's what stops spam and accidents.
function canHost(req, token) {
  if (isSiteAdmin(req)) return true;                    // site admin always can
  if (!FAF_OAUTH_ON) return true;                       // pre-login: unchanged, open to all
  const sess = currentSession(req);
  if (!sess) return false;
  if (db.directors && db.directors[sess.fafId]) return true;   // global directors can always host
  if (db.siteAdmins && db.siteAdmins[sess.fafId]) return true;  // site admins can always host
  return !!db.hostAllowed[sess.fafId];
}

// A tournament's authorized organizers: the creator's FAF id plus anyone an organizer added in the
// Organizers panel (organizer links are gone - see adminTokenGrants). Site admin always counts.
// A tournament is "official" only when explicitly tagged so (site admin sets this).
function isOfficial(t) { return t && t.category === 'official'; }
// Series name colours. A fixed palette rather than free-form hex, so a series can never end up
// unreadable against the dark theme. New series get one picked from their name, so a list of
// series isn't a wall of identical headings; the owner can change it.
function cleanSeriesCategory(c) {
  return (c === 'official' || c === 'community') ? c : null;
}
// A series counts as ACTIVE while any of its editions is still open or being played. Finished and
// abandoned editions don't count, so dormant series sink to the bottom of the list.
function seriesActivity(seriesId) {
  let active = 0, lastMs = 0, total = 0;
  for (const t of Object.values(db.tournaments || {})) {
    if (t.seriesId !== seriesId || t.archived || t.published === false) continue;
    total++;
    const ms = tourneyMs(t);
    if (ms > lastMs) lastMs = ms;
    if (!t.abandoned && ['signup', 'draft', 'drafted', 'running'].indexOf(t.status) >= 0) active++;
  }
  return { active, lastMs, total };
}

const SERIES_COLORS = ['amber', 'blue', 'green', 'red', 'purple', 'plain'];
function cleanSeriesColor(c) {
  const v = String(c || '').toLowerCase();
  return SERIES_COLORS.indexOf(v) >= 0 ? v : null;
}
function autoSeriesColor(name) {
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return SERIES_COLORS[h % (SERIES_COLORS.length - 1)];   // never auto-pick 'plain'
}
// Chats close a couple of days after the event so nobody can dig up an old tournament and ping
// its organizers or players. Reading stays open; only posting stops.
const CHAT_LOCK_MS = 2 * 24 * 60 * 60 * 1000;
function chatLockAt(t) {
  // No finish stamp yet means we can't know when the clock started - never lock on a guess,
  // otherwise 0 + 2 days lands in 1970 and closes the chat the instant a tournament ends.
  if (!t || t.status !== 'finished' || !t.finishedAt) return null;
  return t.finishedAt + CHAT_LOCK_MS;
}
function chatLocked(t) {
  const at = chatLockAt(t);
  return !!(at && Date.now() >= at);
}
// Stamp when a tournament finished. Finishing happens deep in the bracket engine, so this is
// applied wherever we notice it instead of threading a callback through every format.
function noteFinished(t) {
  if (t && t.status === 'finished' && !t.finishedAt) { t.finishedAt = now(); return true; }
  return false;
}
// ---- multi-day events ----
// Events used to be a single moment. A weekend cup, or one spanning two weekends, could only be
// advertised as one day or as the whole block - which reads as "we also play midweek" and puts
// people off. `eventDays` lists the days it ACTUALLY runs; `eventDate` stays exactly what it
// always was, the single start moment everything sorts, counts down and gates check-in by, so
// nothing that reads it needs to change. Empty or one day behaves precisely as before.
function cleanEventDays(v) {
  if (!Array.isArray(v)) return null;
  const seen = {}, out = [];
  for (const raw of v.slice(0, 80)) {
    const d = String(raw || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    if (isNaN(Date.parse(d + 'T00:00:00Z'))) continue;
    if (seen[d]) continue;
    seen[d] = 1; out.push(d);
  }
  out.sort();
  return out.slice(0, 31);
}
// Keep the pair consistent no matter what a client sends: the EARLIEST selected day is the event
// date's day, keeping whatever time was set. Without this the countdown and the check-in window
// could point at a day the event does not run on.
function applyEventDays(t, days) {
  const clean = cleanEventDays(days);
  if (clean === null) return;                 // field absent: leave the schedule alone
  if (!clean.length) { t.eventDays = null; return; }
  t.eventDays = clean;
  const cur = t.eventDate ? String(t.eventDate) : '';
  const time = (cur.length > 10) ? cur.slice(10) : 'T00:00:00.000Z';
  const rebuilt = clean[0] + time;
  t.eventDate = isNaN(Date.parse(rebuilt)) ? (clean[0] + 'T00:00:00.000Z') : new Date(rebuilt).toISOString();
}

// Midnight UTC on the tournament's event date - check-in can't happen before this. Null when no
// event date is set, in which case check-in is open whenever the organizer allows it.
function checkInOpensAt(t) {
  if (!t || !t.eventDate) return null;
  const d = String(t.eventDate).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const ms = Date.parse(d + 'T00:00:00Z');
  return isNaN(ms) ? null : ms;
}
// Can a player check in right now (signups still open, a deadline set, its day reached)? The
// reminders use it, so nobody is told to check in days before the button would let them.
function checkInOpenNow(t) {
  if (!t || t.status !== 'signup' || !t.checkInDeadline) return false;
  const gate = checkInOpensAt(t);
  return !gate || Date.now() >= gate;
}
// Headline prize: a currency plus a plain number, kept separate from the free-text rewards so it
// can be shown on its own and reused elsewhere (calendars, listings).
const PRIZE_CURRENCIES = ['USD', 'EUR', 'RUB'];
// ---------- rewards by place (decision 58) ----------
// One row per place: the place (1, 2, 3, or a label such as 5-8 or MVP), the reward, and the cash
// for it. The Overview draws them like a podium: a medal-coloured place, the reward, the cash on
// the right. The free-text Rewards stays for everything else. Plain text only: no links, no markdown.
const PLACE_MAX = 16;
function cleanPlaceLabel(v) {
  const s = String(v == null ? '' : v).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 12);
  let m = /^#?\s*(\d{1,3})\s*(?:st|nd|rd|th|\.)?(?:\s*place)?$/i.exec(s);
  if (m) return String(parseInt(m[1], 10));
  m = /^(\d{1,3})\s*(?:st|nd|rd|th)?\s*[-\u2013]\s*(\d{1,3})\s*(?:st|nd|rd|th)?$/i.exec(s);
  if (m) return parseInt(m[1], 10) + '-' + parseInt(m[2], 10);
  return s;
}
// { rows, error }: every row needs its place, and cash is a number (or empty).
function cleanRewardPlaces(v) {
  if (v === null || v === '' || v === undefined) return { rows: [], error: null };
  if (!Array.isArray(v)) return { rows: [], error: 'Rewards by place must be a list' };
  if (v.length > PLACE_MAX) return { rows: [], error: 'At most ' + PLACE_MAX + ' places' };
  const rows = [];
  for (const r of v) {
    if (!r || typeof r !== 'object') continue;
    const place = cleanPlaceLabel(r.place);
    const text = cleanName(r.text || '', 200) || '';
    const raw = (r.amount === '' || r.amount === null || r.amount === undefined) ? null : r.amount;
    const a = raw === null ? null : Number(raw);
    if (raw !== null && (!isFinite(a) || a < 0 || a > 10000000)) return { rows: [], error: 'The cash for place ' + (place || '?') + ' must be a number' };
    if (!text && a === null) continue;   // an empty row (a place number alone says nothing)
    if (!place) return { rows: [], error: 'Every reward needs its place (1, 2, 3, or a label like 5-8)' };
    rows.push({ place, text, amount: a === null ? null : Math.round(a * 100) / 100 });
  }
  return { rows, error: null };
}
function cleanRewardCur(c) { const u = String(c || '').toUpperCase(); return PRIZE_CURRENCIES.indexOf(u) >= 0 ? u : null; }
function cleanPrize(cur, amt) {
  const c = PRIZE_CURRENCIES.indexOf(String(cur || '').toUpperCase()) >= 0 ? String(cur).toUpperCase() : null;
  const n = (amt === '' || amt === null || amt === undefined) ? null : Number(amt);
  if (!c || n === null || !isFinite(n) || n < 0) return { currency: null, amount: null };
  return { currency: c, amount: Math.round(n * 100) / 100 };
}
// ---------- Swiss record cuts + stage 2 (opt-in) ----------
// These are the LotS / Invitational knobs. EVERY field defaults to off, and start_bracket
// only writes them onto t.cfg / t.stage2 when they are actually asked for, so a Swiss
// tournament that ignores them is byte-identical to one created before they existed.
//   winCut/lossCut - leave the stage on record instead of a round count (0 = off)
//   decidingBo     - longer series when a win qualifies or a loss eliminates (0 = off)
//   stage2         - cut the qualified field into a playoff bracket in the same tournament
const S2_TYPES = ['single', 'double'];
function cleanSwissExtras(src, prev) {
  const p = prev || {};
  const s = src || {};
  const n = (v, d, lo, hi) => { const x = parseInt(v, 10); return (x >= lo && x <= hi) ? x : d; };
  const boOr = (v, d) => { const x = parseInt(v, 10); return BO_OK.indexOf(x) >= 0 ? x : d; };
  const pick = (key, dflt, fn) => (s[key] !== undefined ? fn(s[key]) : (p[key] !== undefined ? fn(p[key]) : dflt));
  const out = {
    winCut: pick('winCut', 0, v => n(v, 0, 0, 15)),
    lossCut: pick('lossCut', 0, v => n(v, 0, 0, 15)),
    decidingBo: pick('decidingBo', 0, v => boOr(v, 0)),
    stage2: pick('stage2', 0, v => (v ? 1 : 0)),
    s2Type: pick('s2Type', 'single', v => (S2_TYPES.indexOf(String(v)) >= 0 ? String(v) : 'single')),
    s2CutTo: pick('s2CutTo', 8, v => n(v, 8, 2, 64)),
    s2Bo: pick('s2Bo', 3, v => boOr(v, 3)),
    s2Final: pick('s2Final', 5, v => boOr(v, 5)),
    s2Gf: pick('s2Gf', 5, v => boOr(v, 5)),
    s2Hcap: pick('s2Hcap', 0, v => (v ? 1 : 0)),
    // single-elimination playoffs only: the two beaten semi-finalists play for 3rd
    s2Third: pick('s2Third', 0, v => (v ? 1 : 0))
  };
  // double-elimination playoffs only: the bottom half of the playoff seeds start in the losers
  // bracket (decision 86). On the plan only when on, so every other plan stays as it was.
  if (out.stage2 && out.s2Type === 'double' && pick('s2Split', 0, v => (v ? 1 : 0))) out.s2Split = 1;
  // A cut of 1 loss is just single elimination and a cut of 1 win is a one-round event; both
  // are legal but pointless, so they are left alone rather than "corrected" behind the organizer.
  return out;
}

// The number of Swiss rounds planned before the start (decision 61): 1-15, or 0 for automatic,
// which the start turns into enough rounds to find a winner for the field it has. On the plan only
// when set, so every tournament planned before this keeps exactly the plan it had. Record cuts
// derive their own count and override it, as they do at the start.
function cleanSwissRounds(v) { return intIn(v, 1, 15, 0); }

// Turn the stored extras into the t.stage2 record the swiss engine consumes. Returns null
// when stage 2 is off, which is what clears it on a re-generate.
// Who picks their playoff opponent when a Swiss stage feeds a bracket: 'half' (the top half of
// the playoff seeds, the original rule) or 'unbeaten' (only those who went through without a
// loss; everyone else is drawn). Anything else is 'half', which is what every tournament created
// before the choice existed has always done.
// 'bottom' (hybrid): only the unbeaten pick, and only from the lowest record that went through
// (the 3-0s choose among the 3-2s); whoever nobody picked is paired by seed, and the seeds come from
// the standings then the sum of the scores of the opponents beaten - the option sets that tiebreak.
function cleanPickMode(v) { return (v === 'unbeaten' || v === 'bottom') ? v : 'half'; }
// A captains draft's pick order (lib/teams.js buildDraft): 'linear' bottom seed to top every round,
// 'snake' captain 1 first (1..N, N..1, ...), 'snakelast' the last captain first (N..1, 1..N, ...).
// Decision 102, Nuggets: "We also need "snake first" and "snake last"" - snake first is the old snake.
function cleanDraftOrder(v) { return (v === 'snake' || v === 'snakelast') ? v : 'linear'; }
// The option that implies a tiebreak. One helper, so create, the Format panel and the Playoffs panel agree.
function tiebreakForPick(pickOn, mode, tiebreak) {
  return (pickOn && mode === 'bottom') ? 'beaten' : (tiebreak === 'beaten' ? 'beaten' : 'gd');
}

function buildStageTwo(ex, cfgSrc) {
  // ex.pickPhase and ex.pickMode are threaded in by the caller from t.pickOpponents / t.pickMode
  if (!ex.stage2) return null;
  const c = cfgSrc || {};
  const cut = ex.s2CutTo;
  const R = Math.max(1, log2i(nextPow2(cut)));
  const spread = last => { const a = []; for (let i = 0; i < R; i++) a.push(i === R - 1 ? last : ex.s2Bo); return a; };
  if (ex.s2Type === 'double') {
    // split (decision 86): the top half start in a winners bracket one round shorter, the bottom
    // half in the losers bracket, and the seeds do not pick (their first match is set by the split)
    if (ex.s2Split && cut >= 4) {
      const Rs = Math.max(2, R);
      // every winners and losers round at the playoff length, the grand final at its own
      const fill = len => Array.from({ length: len }, () => ex.s2Bo);
      return {
        type: 'double', cutTo: cut, split: 1,
        wb: cleanBoList(Array.isArray(c.s2wb) && c.s2wb.length ? c.s2wb : fill(Rs - 1), Rs - 1),
        lb: cleanBoList(Array.isArray(c.s2lb) && c.s2lb.length ? c.s2lb : fill(2 * Rs - 2), 2 * Rs - 2),
        gf: ex.s2Gf, lbHandicap: ex.s2Hcap ? 1 : 0, pickPhase: 0,
        pickMode: cleanPickMode(ex.pickMode), built: 0, field: []
      };
    }
    return {
      type: 'double', cutTo: cut,
      wb: cleanBoList(Array.isArray(c.s2wb) && c.s2wb.length ? c.s2wb : spread(ex.s2Bo), R),
      lb: cleanBoList(Array.isArray(c.s2lb) && c.s2lb.length ? c.s2lb : spread(ex.s2Bo), Math.max(2 * R - 2, 1)),
      gf: ex.s2Gf, lbHandicap: ex.s2Hcap ? 1 : 0, pickPhase: ex.pickPhase ? 1 : 0,
      pickMode: cleanPickMode(ex.pickMode), built: 0, field: []
    };
  }
  const single = {
    type: 'single', cutTo: cut,
    rounds: cleanBoList(Array.isArray(c.s2rounds) && c.s2rounds.length ? c.s2rounds : spread(ex.s2Final), R),
    pickPhase: ex.pickPhase ? 1 : 0, pickMode: cleanPickMode(ex.pickMode), built: 0, field: []
  };
  // Only written when asked for, so a stage without it stays exactly as it always was.
  if (ex.s2Third && cut >= 4) single.thirdPlace = 1;
  return single;
}

// ---------- divisions (King / Prince ...) ----------
// A tournament can be split into 2-4 divisions, each its own bracket on its own tab. t.divisions
// holds the number, and is also the PLAN before any team exists: with a captains draft the
// division-1 captains draft first, and whoever they leave is drafted into the next division by
// its own captains; any other formation is split by combined rating when teams are locked.
// Division 1 is the top one. Its champion is the tournament's (t.championTeamId); each division's
// champion is the winner of its final, read from the bracket rather than stored.
const DIVISION_DEFAULT_NAMES = ['King', 'Prince', 'Duke', 'Baron'];
function cleanDivisions(v) { const n = parseInt(v, 10); return (n >= 2 && n <= 4) ? n : 0; }
function cleanDivisionNames(v) {
  if (!Array.isArray(v)) return null;
  const out = v.slice(0, 4).map(x => cleanName(x, 24) || '');
  return out.some(Boolean) ? out : null;
}
function divisionName(t, d) {
  const set = Array.isArray(t && t.divisionNames) ? t.divisionNames : [];
  return set[d - 1] || DIVISION_DEFAULT_NAMES[d - 1] || ('Division ' + d);
}
// Divisions are separate brackets, so they exist for team competition: single or double
// elimination, or a Swiss, where every division plays its own Swiss and final (decision 77). An FFA
// has no bracket.
function divisionsAllowed(competition, bracketType) {
  return competition === 'team' && (bracketType === 'single' || bracketType === 'double' || bracketType === 'swiss');
}
// A Swiss with divisions and playoffs after it (decision 87): every division plays its own playoffs,
// seeded from its own table, so nobody picks an opponent in them.
const SWISS_DIVS_NO_PICKS = 'With divisions every division plays its own playoffs, seeded from its own Swiss table, so the seeds cannot choose their playoff opponents: turn the opponent pick off, or play one Swiss.';
// Why the bottom half of the playoffs cannot start in the losers bracket (decision 86), or null.
function swissSplitProblem(ex, pickOn) {
  if (!ex || !ex.stage2 || !ex.s2Split) return null;
  if ((parseInt(ex.s2CutTo, 10) || 0) < 4) return 'Starting the bottom half in the losers bracket needs at least 4 teams in the playoffs';
  if (pickOn) return 'The seeds cannot choose their playoff opponents when the bottom half start in the losers bracket: turn one of them off';
  return null;
}
function divisionTeams(t, d) { return (t.teams || []).filter(x => (x.division || 0) === d); }
// "King", "King and Prince", "King, Prince and Duke"
function divisionListOf(t, ds) {
  const names = ds.map(d => divisionName(t, d));
  return names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names.join('');
}
// The tournament's champion: with divisions, the top division's.
function tournamentChampion(t) { return divisionsOn(t) ? divisionChampion(t, 1) : (t.championTeamId || null); }
// ---- the Hall of Fame (decisions 60 and 123) ----
// The FAF accounts a player counts as: the one they signed up with, the one a site admin or a
// tournament director linked to a player who signed up by name, or the several linked to an entry
// of an imported Challonge tournament (an entry can be a team).
function hofAccounts(p) {
  if (!p) return [];
  if (p.fafId) return [{ fafId: String(p.fafId), name: (p.fafLinked && p.fafLinked.name) || p.name }];
  return Array.isArray(p.links) ? p.links.filter(x => x && x.fafId).map(x => ({ fafId: String(x.fafId), name: x.name })) : [];
}
// The winning teams of a finished tournament: with divisions, every division's (decision 123),
// named after it; without, the champion.
function hofChampions(t) {
  if (divisionsOn(t)) {
    const out = [];
    for (let d = 1; d <= (parseInt(t.divisions, 10) || 0); d++) {
      const id = divisionChampion(t, d);
      if (id) out.push({ teamId: id, label: t.name + ' (' + divisionName(t, d) + ')' });
    }
    return out;
  }
  return t.championTeamId ? [{ teamId: t.championTeamId, label: t.name }] : [];
}
// FAF names looked up for linking (decision 123), so a review and the link that follows ask FAF once
const FAF_LINK_CACHE = new Map();   // lower-case name -> { at, found }
async function fafLinkResolve(q, token) {
  const key = String(q).toLowerCase();
  const hit = FAF_LINK_CACHE.get(key);
  if (hit && Date.now() - hit.at < 10 * 60000) return hit.found;
  const found = await fafResolve(q, token);
  if (found && found.error) return found;
  if (FAF_LINK_CACHE.size > 5000) FAF_LINK_CACHE.clear();
  FAF_LINK_CACHE.set(key, { at: Date.now(), found: found || null });
  return found || null;
}
// Every team in a division, and every division big enough for its bracket. Null when it can start.
function divisionStartCheck(t, divs, min) {
  const loose = (t.teams || []).filter(x => !((x.division || 0) >= 1 && (x.division || 0) <= divs));
  if (loose.length) {
    return loose.length + (loose.length === 1 ? ' team is' : ' teams are') + ' not in any division yet ('
      + loose.map(x => x.name).join(', ') + ') - put them in one on the Teams tab';
  }
  for (let d = 1; d <= divs; d++) {
    const k = divisionTeams(t, d).length;
    if (k < min) {
      return 'The ' + divisionName(t, d) + ' division needs at least ' + min + ' teams to play a bracket (it has ' + k
        + '). Move teams into it on the Teams tab, or play the tournament as one bracket.';
    }
  }
  return null;
}
function largestDivision(t, divs) {
  let n = 0;
  for (let d = 1; d <= divs; d++) n = Math.max(n, divisionTeams(t, d).length);
  return n;
}
// Round lengths are set once, for the largest division. A smaller division plays them aligned back
// from the final: its final is the final's length, its semi-finals the semi-finals', and so on.
function divisionCfg(t, cfg, d) {
  const Rd = Math.max(1, log2i(nextPow2(divisionTeams(t, d).length)));
  if (t.bracketType === 'double') {
    return Object.assign({}, cfg, { wb: cfg.wb.slice(-Rd), lb: cfg.lb.slice(-Math.max(2 * Rd - 2, 1)) });
  }
  return Object.assign({}, cfg, { rounds: cfg.rounds.slice(-Rd) });
}
// Seeds are unique across the whole field until the start; each division then plays seeds 1..n.
function numberDivisionSeeds(t, divs) {
  for (let d = 1; d <= divs; d++) {
    divisionTeams(t, d).sort((a, b) => (a.seed || 0) - (b.seed || 0)).forEach((tm, i) => { tm.seed = i + 1; });
  }
}
// Say in the log when one division's draft hands over to the next.
function noteDraftChain(t, divBefore) {
  const d = t.draft;
  if (!d || !d.division || !(d.division > (divBefore || 0)) || t.status !== 'draft') return;
  const prev = divisionName(t, d.division - 1), next = divisionName(t, d.division);
  // by vote (decision 74): said here, before the vote's own messages (sweepCapVote starts it)
  if (d.voting || d.voteNext || (d.waiting && divisionCaptainCfg(t, d.division).mode === 'vote')) {
    tpush(t, 'System', 'The ' + prev + ' draft is complete. The ' + next + ' captains are chosen by vote of the players left'
      + (CAPVOTE.voteCfgOf(t, d.division).autoStart ? '.' : ', once the organizer starts it.'));
  } else if (d.waiting) {
    tpush(t, 'System', 'The ' + prev + ' draft is complete. The ' + next + ' draft is waiting for its captains to be chosen.');
  } else if (d.auto) {
    const caps = divisionTeams(t, d.division).map(tm => { const p = playerById(t, tm.captainId); return p ? p.name : tm.name; });
    tpush(t, 'System', 'The ' + prev + ' draft is complete. The ' + next + (d.auction ? ' bounty auction is ready' : ' draft starts now') + ', captained by '
      + caps.join(', ') + ' (the ' + caps.length + ' highest rated of the players left)' + (d.auction ? '. It starts when the organizer starts it.' : '.'));
  }
}

// What a captain vote did (lib/capvote.js), for the log. Round counts are public once a round is
// over; a ballot is never logged.
function capVoteWho(t, id) { const p = id ? playerById(t, id) : null; return p ? p.name : '?'; }
function capVoteLabel(t, v) { return (v.division && divisionsOn(t) ? divisionName(t, v.division) + ' captain vote' : 'Captain vote'); }
function noteVoteEvents(t, events) {
  for (const e of events) {
    const v = e.v;
    if (e.kind === 'started') {
      tpush(t, 'System', capVoteLabel(t, v) + ' started: ' + v.cfg.count + ' captains, one at a time, ' + v.cfg.minutes + ' minute' + (v.cfg.minutes === 1 ? '' : 's') + ' each. '
        + v.voterIds.length + ' player' + (v.voterIds.length === 1 ? '' : 's') + ' vote; ' + v.candidateIds.length + ' can be voted for' + (v.cfg.live ? ' (votes shown live)' : '')
        + (v.cfg.electedNoVote ? '; the captains voted in stop voting' : '') + '.');
    } else if (e.kind === 'seat') {
      const r = e.res, of = ' of ' + v.cfg.count + ': ';
      const n = r.counts[r.winner] || 0;
      const why = r.how === 'votes' ? n + ' of ' + r.votes + ' vote' + (r.votes === 1 ? '' : 's')
        : r.how === 'tie' ? 'tied on ' + n + ' vote' + (n === 1 ? '' : 's') + ', the higher rating wins'
        : r.how === 'none' ? 'nobody voted, so the highest rated candidate'
        : r.how === 'only' ? 'the only candidate left'
        : 'no candidate left, so the highest rated player left';
      tpush(t, 'System', capVoteLabel(t, v) + ', captain ' + (r.seat + 1) + of + capVoteWho(t, r.winner) + ' (' + why + ').');
    } else if (e.kind === 'done') {
      if (!v.cfg.autoDraft) tpush(t, 'System', capVoteLabel(t, v) + ' is over: ' + v.seats.map(id => capVoteWho(t, id)).join(', ') + '. The draft starts when the organizer starts it.');
    } else if (e.kind === 'drafting') {
      tpush(t, 'System', 'The captains are ' + v.seats.map(id => capVoteWho(t, id)).join(', ') + ' (by vote, in seed order). '
        + (t.draft && t.draft.auction ? 'The bounty auction is ready: it starts when the organizer starts it.' : 'The draft starts now.'));
    } else if (e.kind === 'failedBack') {
      tpush(t, 'System', capVoteLabel(t, v) + " stopped: there was nobody left for a captain's place. "
        + (v.division > 1 ? 'The organizer chooses how the ' + divisionName(t, v.division) + ' captains are picked.' : 'Signups are open again.'));
    } else if (e.kind === 'autoFail') {
      tpush(t, 'System', 'The ' + divisionName(t, e.division) + ' captain vote could not start: ' + e.error + '. The organizer chooses how to go on.');
    } else if (e.kind === 'seatFreed') {
      tpush(t, 'System', capVoteLabel(t, v) + ': captain ' + (e.seat + 1) + ' left the tournament, so that place is voted again.');
    }
  }
}
// Apply the vote clock to t (closing what ran out, starting what follows); true if anything changed.
function sweepCapVote(t) {
  if (!t.capVotes && !(t.draft && t.draft.voteNext)) return false;
  const ev = CAPVOTE.sweep(t, Date.now());
  if (!ev.length) return false;
  noteVoteEvents(t, ev);
  return true;
}

// ---------- the bounty auction (decision 103, lib/auction.js) ----------
function auctionLabel(t) {
  const d = t.draft && t.draft.division;
  return (d && divisionsOn(t) ? divisionName(t, d) + ' bounty auction' : 'Bounty auction');
}
function dollars(n) { return '$' + String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
// What the auction did, for the log. Bids are not logged one by one: the sale says what it came to.
function noteAuctionEvents(t, events, names) {
  const L = auctionLabel(t);
  const who = id => { const p = playerById(t, id); return p ? p.name : ((names && names[id]) || '?'); };
  for (const e of events) {
    if (e.kind === 'started') {
      const A = t.draft.auction;
      const odd = A.base.filter(id => A.start[id] !== A.cfg.budget).map(id => tTeamName(t, id) + ' ' + dollars(A.start[id]));
      tpush(t, 'System', L + ' started: ' + A.base.length + ' captains with ' + dollars(A.cfg.budget) + ' each' + (odd.length ? ' (' + odd.join(', ') + ')' : '')
        + ', minimum raise ' + dollars(A.cfg.minRaise) + ', ' + A.cfg.nominateSecs + ' s to put a player up, ' + A.cfg.bidSecs + ' s of bidding after each bid.');
    } else if (e.kind === 'nominated' && e.auto) {
      tpush(t, 'System', L + ': ' + tTeamName(t, e.lot.by) + ' did not put anyone up in time, so the highest rated player left, ' + who(e.lot.playerId) + ', is up for ' + dollars(e.lot.bid) + '.');
    } else if (e.kind === 'sold') {
      const s = e.sale;
      tpush(t, 'System', L + ': ' + who(s.playerId) + ' to ' + tTeamName(t, s.teamId) + ' for ' + dollars(s.price)
        + (s.by !== s.teamId ? ', put up by ' + tTeamName(t, s.by) : '')
        + (e.why === 'alone' ? ' (nobody else could bid)' : e.why === 'organizer' ? ' (bidding ended by an organizer)' : '') + '.');
    } else if (e.kind === 'takenBack') {
      tpush(t, 'System', L + ': ' + who(e.lot.playerId) + (e.why === 'removed' ? ' left the tournament while up for bidding' : ' was taken back unsold') + '; ' + tTeamName(t, e.lot.by) + ' puts a player up again.');
    } else if (e.kind === 'undone') {
      tpush(t, 'System', L + ': the sale of ' + who(e.sale.playerId) + ' to ' + tTeamName(t, e.sale.teamId) + ' (' + dollars(e.sale.price) + ') was undone; '
        + tTeamName(t, e.sale.by) + ' puts a player up again.');
    } else if (e.kind === 'done') {
      tpush(t, 'System', L + ' is over.');
    }
  }
}
// After the auction moved: log it, and when it is over hand on (the draft is done, or the next division drafts).
function afterAuction(t, events) {
  if (!events.length) return false;
  const divBefore = (t.draft && t.draft.division) || 0;
  noteAuctionEvents(t, events);
  if (events.some(e => e.kind === 'done')) {
    finishDraftIfDone(t);
    noteDraftChain(t, divBefore);
    sweepCapVote(t);
  }
  return true;
}
// Apply the auction's clock to t; true if anything changed.
function sweepAuction(t) {
  if (!(t.draft && t.draft.auction)) return false;
  return afterAuction(t, AUCTION.sweep(t, Date.now()));
}
// The auction as the page gets it: all of it is public, plus each team's empty places and highest bid.
function auctionView(t) {
  const A = t.draft && t.draft.auction;
  if (!A) return null;
  const teams = {};
  for (const id of A.base) teams[id] = { open: AUCTION.openOf(t, id), max: AUCTION.maxBidOf(t, A, id) };
  return Object.assign({}, A, { teams, minBid: AUCTION.MIN_BID, division: t.draft.division || 0 });
}

// ---------- predictions ----------
// The engine is lib/predict.js; these are the two things it needs from the host, and the views.
// A Swiss that has not started yet: the format its start will use, from the stored plan, with the
// same defaults start_bracket applies.
function predictSwissPlan(t) {
  const ex = cleanSwissExtras({}, t.plan || {});
  // with divisions the start works the rounds out for the biggest one (decision 77)
  const n = divisionsOn(t) ? largestDivision(t, t.divisions) : (t.teams || []).length;
  const defR = Math.max(1, log2i(nextPow2(Math.max(2, n))));
  const rounds = swissCutRounds(ex.winCut, ex.lossCut) || intIn((t.plan || {}).rounds, 1, 15, defR);
  return { win: ex.winCut, loss: ex.lossCut, rounds, final: (!ex.stage2 && t.plan && t.plan.final) ? 1 : 0, stage2: ex.stage2 ? 1 : 0 };
}
const PRED_CTX = {
  divisionCheck: t => divisionStartCheck(t, parseInt(t.divisions, 10) || 0, t.bracketType === 'double' ? 3 : 2),
  swissPlan: predictSwissPlan,
  divisionName: (t, d) => divisionName(t, d)
};
// 1 = predicted, 'stale' = made for a draw that has changed since, 'part' = some of an open
// stage still unpicked (a 3rd place match added at the start, say), 0 = nothing yet.
function predictMineState(p, s) {
  if (!p) return 0;
  if (p.layout && s.layout && p.layout !== s.layout) return 'stale';
  if (s.state === 'open' && s.kind !== 'champion') {
    const c = PRED.cleanPicks(null, s, p.picks);
    if (c.count < c.total) return 'part';
  }
  return 1;
}
// The prize's picture (decision 111), kept with the description pictures: its address, or ''.
function predictPrizeImg(pr) { return (pr && pr.prizeImg) ? '/desc-images/' + encodeURIComponent(pr.prizeImg) : ''; }
// The few facts the tournament page needs on every poll: whether to show the tab, what is open,
// and whether this viewer has predicted. Nobody's picks.
function predictSummary(t, sess) {
  const stages = PRED.stagesOf(t, PRED_CTX);
  if (!stages.length) return null;
  const pr = t.predict || {};
  const preds = t.predictions || {};
  const mine = (sess && sess.fafId && preds[String(sess.fafId)]) || null;
  const out = { on: pr.off ? 0 : 1, prize: pr.prize || '', prizeImg: predictPrizeImg(pr), count: Object.keys(preds).length, stages: [], mine: {} };
  for (const s of stages) {
    out.stages.push({ key: s.key, label: s.label, state: s.state });
    const st = predictMineState(mine && mine[s.key], s);
    if (st) out.mine[s.key] = st;
  }
  return out;
}
// The Predictions tab: every stage with what is needed to pick it, the viewer's own prediction,
// the board, and - once a stage has locked - anyone's picks on request (?of=fafId).
function predictionsView(t, sess, organizer, ofFid) {
  const stages = PRED.stagesOf(t, PRED_CTX);
  const pr = t.predict || {};
  const preds = t.predictions || {};
  const meFid = (sess && sess.fafId) ? String(sess.fafId) : null;
  const mine = meFid ? preds[meFid] : null;
  const ofPred = (ofFid && preds[ofFid]) ? preds[ofFid] : null;
  const out = {
    on: pr.off ? 0 : 1, prize: pr.prize || '', prizeImg: predictPrizeImg(pr), loggedIn: meFid ? 1 : 0, me: meFid, organizer: organizer ? 1 : 0,
    count: Object.keys(preds).length, finished: t.status === 'finished' ? 1 : 0, stages: [], board: [],
    of: ofPred ? { fafId: ofFid, name: ofPred.name || ('FAF ' + ofFid) } : null
  };
  const rec = t.bracketType === 'swiss' ? swissRecord(t) : null;
  for (const s of stages) {
    const o = { key: s.key, kind: s.kind, label: s.label, state: s.state, why: s.why || '', by: s.by || null, at: s.at || null, projected: s.projected ? 1 : 0 };
    if (s.kind === 'bracket' && s.graph) {
      o.positions = s.graph.order.map(p => ({ k: p.k, d: p.d, b: p.b, r: p.r, i: p.i, s: p.s.map(x => (x.t !== undefined ? { t: x.t } : { f: x.f, w: x.w })) }));
      o.total = PRED.pickableKeys(s.graph).length;
      if (!s.projected) {
        o.actual = {};
        for (const p of s.graph.order) {
          const m = p.m;
          o.actual[p.k] = { w: (m.status === 'done' || m.status === 'bye') ? (m.winner || null) : null, o: [m.team1 || null, m.team2 || null], st: m.status };
        }
      }
    } else if (s.kind === 'records') {
      o.teams = s.teams; o.choices = s.choices; o.plan = s.plan; o.total = s.teams.length;
      if (rec && (t.status === 'running' || t.status === 'finished')) {
        o.actual = {};
        for (const id of s.teams) { const r = rec[id]; if (r) o.actual[id] = { w: r.wins, l: r.losses, st: r.state }; }
      }
    } else if (s.kind === 'champion') {
      o.teams = s.teams; o.total = 1;
      o.actual = { champion: t.status === 'finished' ? (t.championTeamId || null) : null };
    }
    const keys = s.state === 'locked' ? PRED.stageKeys(t, s) : null;
    const pack = p => {
      const v = { at: p.at || 0, picks: p.picks || {}, stale: (p.layout && s.layout && p.layout !== s.layout) ? 1 : 0 };
      if (keys) { const sc = PRED.score(t, s, p, keys); v.marks = sc.marks; delete sc.marks; v.score = sc; }
      return v;
    };
    if (mine && mine[s.key]) o.mine = pack(mine[s.key]);
    // someone else's picks: never before the stage has locked
    if (ofPred && ofPred[s.key] && s.state === 'locked') o.of = pack(ofPred[s.key]);
    out.stages.push(o);
  }
  out.board = PRED.board(t, stages);
  return out;
}

// ---------- stopping a qualifier early ----------
// A qualifier exists to decide who goes through, not to crown anyone, so once the field is down
// to the number that qualifies there is nothing left worth playing. t.stopAtAlive declares that
// number UP FRONT: the bracket then says so from the moment it is generated, and the tournament
// ends by itself when the count is reached. Absent (0) = nothing here runs, and the tournament
// behaves exactly as it always has.
function aliveTeamCount(t) {
  return (t.teams || []).filter(x => !x.eliminated).length;
}

// The one place standings are locked. The manual button and the automatic stop both come here,
// so they can never drift apart.
function lockStandingsEarly(t, byName, auto) {
  const sp = survivorSplit(t);
  const alive = sp.wb.concat(sp.lb);
  if (!alive.length) return null;
  const nm = id => { const tm = teamById(t, id); return tm ? tm.name : id; };
  t.status = 'finished';
  t.finishedAt = now();
  t.earlyFinish = {
    at: now(), by: byName, auto: auto ? 1 : 0,
    target: auto ? (t.stopAtAlive || 0) : 0,
    alive: alive.length,
    wb: sp.wb.slice(), lb: sp.lb.slice(),
    names: alive.map(nm),
    // matches that will now never be played, so the bracket can say so instead of showing
    // them as if they were still coming
    unplayed: (t.matches || []).filter(m => m.status === 'ready' || m.status === 'waiting' || m.status === 'live').map(m => m.id)
  };
  return t.earlyFinish;
}

// Called after every finalised match (via the lib/match afterFinalize hook).
function autoStopIfReached(t) {
  const target = parseInt(t && t.stopAtAlive, 10) || 0;
  if (!target) return false;
  if (t.status !== 'running') return false;
  if (t.competition === 'ffa' || t.bracketType === 'swiss') return false;
  const alive = aliveTeamCount(t);
  if (alive > target) return false;
  const rec = lockStandingsEarly(t, 'Automatic', true);
  if (!rec) return false;
  const overshot = rec.alive < target;
  tpush(t, 'System', 'This tournament ended automatically: it was set to stop once '
    + target + ' were left, and ' + rec.alive + ' ' + (rec.alive === 1 ? 'is' : 'are') + ' still standing ('
    + rec.names.join(', ') + ').'
    + (overshot ? ' Two results landed close together, so the count went one past the target.' : ''));
  audit(null, 'finish_early', {
    tournamentId: t.id, tournamentName: t.name,
    actor: { kind: 'system', fafId: null, name: 'Automatic stop' },
    detail: rec.alive + ' still standing (target ' + target + ')'
  });
  sweepQualifications();
  return true;
}

// ---------- opponent pick phase ----------
// Opt-in per tournament (t.pickOpponents). The top half of the seeds choose who they play in
// round one instead of the bracket deciding. Without the flag none of this runs.
// Why a field can be refused, phrased so the fix is obvious.
const PICK_FIELD_MSG = n => 'Opponent picking needs a full bracket (4, 8, 16, 32...) so every seed has exactly one opponent to choose. You have ' +
  n + ' team' + (n === 1 ? '' : 's') + ' - either adjust the field, or turn opponent picking off on the Format panel and start normally.';
function pickClockMs(t) {
  const mins = parseInt(t && t.pickMinutes, 10) || 0;
  return mins > 0 ? mins * 60000 : null;
}
// The team this viewer PLAYS on, by FAF identity. "It is your pick" is decided on this, never on
// teamsIManage: an organizer may act for every team, and deciding "your turn" on that told every
// organizer and site admin it was THEIR pick whenever anyone was on the clock.
function ownTeamIds(t, req) {
  const sess = currentSession(req);
  if (!sess) return [];
  const me = (t.players || []).find(p => p.fafId === sess.fafId);
  return (me && me.teamId) ? [me.teamId] : [];
}
function teamsIManage(t, req, token) {
  // Every team this viewer can act for: their own, plus all of them for an organizer.
  const out = [];
  if (canOrganize(t, req, { admin: token })) return (t.teams || []).map(x => x.id);
  const sess = currentSession(req);
  if (!sess) return out;
  const me = (t.players || []).find(p => p.fafId === sess.fafId);
  if (me && me.teamId) out.push(me.teamId);
  return out;
}
// Called by lib/swiss when a stage-2 bracket is due and its field picks its own matchups.
// Returns true when the pick phase owns the build - including when one is ALREADY running for
// the playoffs. That second case used to return false, and lib/swiss then built a seeded bracket
// behind the pick phase's back: correcting any Swiss result while the playoff picks were open
// did exactly that, and the picks that followed were silently thrown away.
function openStagePicks(t, field) {
  if (PICKS.pickPhaseOf(t)) return t.pickFor === 'stage2';
  if (!PICKS.fullBracket((field || []).length)) {
    // Mid-event is the worst possible moment to refuse, so the playoff bracket is built the
    // normal way and the reason is said out loud rather than silently swallowed.
    tpush(t, 'System', 'Opponent picking was skipped: it needs a full bracket (4, 8, 16, 32...) and '
      + (field || []).length + ' came through. The playoff bracket is seeded from the standings instead.');
    return false;
  }
  const nm = id => { const tm = teamById(t, id); return tm ? tm.name : id; };
  const s2mode = t.stage2 ? t.stage2.pickMode : null;
  if (s2mode === 'unbeaten' || s2mode === 'bottom') {
    const rec = swissRecord(t);
    const records = {};
    for (const id of field) records[id] = rec[id] ? (rec[id].wins + '-' + rec[id].losses) : '';
    const pickers = field.filter(id => rec[id] && rec[id].losses === 0);
    const opts = { perPickMs: pickClockMs(t), mode: 'unbeaten', pickers, records, drawKey: playoffDrawKey(t) };
    if (s2mode === 'bottom') {
      // The pool is the lowest record that went through - the most losses in the playoff field.
      // lib/picks tops it up from the bottom seeds if it is ever smaller than the number picking.
      const worst = Math.max.apply(null, field.map(id => (rec[id] ? rec[id].losses : 0)));
      opts.pool = field.filter(id => rec[id] && rec[id].losses === worst);
      opts.poolRule = 'bottom';
      opts.rest = 'seed';
    }
    if (!PICKS.startPickPhase(t, field, opts)) return false;
    t.pickFor = 'stage2';
    const ph = PICKS.pickPhaseOf(t);
    const restText = s2mode === 'bottom'
      ? ' Everyone else is then paired by seed, the best remaining seed against the lowest.'
      : ' The rest are then drawn, different records against each other where possible.';
    if (!ph.order.length) {
      tpush(t, 'System', 'The Swiss stage is over. Nobody went through unbeaten, so there are no picks: every playoff matchup is '
        + (s2mode === 'bottom' ? 'seeded.' : 'drawn.'));
      buildAfterPicks(t);
      return true;
    }
    const from = s2mode === 'bottom' ? ' from the ' + (ph.pool || []).map(id => records[id]).filter((v, i, a) => a.indexOf(v) === i).join(' / ') + 's' : '';
    tpush(t, 'System', 'The Swiss stage is over. ' + (ph.order.length === 1
      ? nm(ph.order[0]) + ' went through unbeaten and now chooses a playoff opponent' + from + '.'
      : 'The ' + ph.order.length + ' players who went through unbeaten (' + ph.order.map(nm).join(', ')
        + ') now choose their playoff opponent' + from + ', in seed order.')
      + restText);
    return true;
  }
  if (!PICKS.startPickPhase(t, field, { perPickMs: pickClockMs(t) })) return false;
  t.pickFor = 'stage2';
  tpush(t, 'System', 'The Swiss stage is over. The top ' + Math.floor(field.length / 2) +
    ' seeds now choose their playoff opponent, in seed order.');
  return true;
}
// Apply lapsed pick clocks, then build the bracket if every pick is in. Safe to call anywhere.
function sweepPicks(t) {
  const ph = PICKS.pickPhaseOf(t);
  if (!ph) return false;
  let changed = false;
  const auto = PICKS.sweepPickDeadlines(t);
  for (const a of auto) {
    changed = true;
    const nm = id => { const tm = teamById(t, id); return tm ? tm.name : id; };
    tpush(t, 'System', nm(a.by) + ' ran out of time and was given ' + nm(a.target) + ' (the standard bracket matchup).');
  }
  if (ph.status === 'done' && !ph.applied) changed = buildAfterPicks(t) || changed;
  return changed;
}
function buildAfterPicks(t) {
  const ph = PICKS.pickPhaseOf(t);
  if (!ph || ph.status !== 'done' || ph.applied) return false;
  const slots = PICKS.pickedSlots(t);
  // The draw of whoever nobody picked is kept on the record, so it can be shown and checked.
  if (ph.mode === 'unbeaten') ph.drawn = PICKS.drawRemainder(t);
  ph.applied = now();
  if (t.pickFor === 'stage2') {
    stageTwoBuild(t, slots);
  } else {
    // start_bracket already validated and stored t.cfg; the picks only change round one.
    if (elimStaged(t)) { buildStageOne(t, stageOneCfg(t), t.stage2.cutTo, { slots }); buildElimPlayoffs(t); }
    else if (t.bracketType === 'double') buildDouble(t, t.cfg, 0, { slots });
    else buildSingle(t, t.cfg, 0, { slots });
    syncPlanFromMatches(t);
    if (t.status !== 'finished') t.status = 'running';
  }
  const nm = id => { const tm = teamById(t, id); return tm ? tm.name : id; };
  const vs = pr => nm(pr[0]) + ' vs ' + nm(pr[1]);
  const chosen = ph.order.filter(k => ph.picks[k]).map(k => [k, ph.picks[k]]);
  if (ph.mode === 'unbeaten') {
    const drawn = (ph.drawn || []).map(vs).join(' \u00b7 ');
    const how = ph.rest === 'seed' ? 'Seeded' : 'Drawn';
    tpush(t, 'System', chosen.length
      ? 'All opponents chosen: ' + chosen.map(vs).join(' \u00b7 ') + '.' + (drawn ? ' ' + how + ': ' + drawn + '.' : '')
      : 'Playoff matchups ' + how.toLowerCase() + ': ' + drawn + '.');
  } else {
    tpush(t, 'System', 'All opponents chosen: ' + chosen.map(vs).join(' \u00b7 ') + '.');
  }
  return true;
}

// ---------- the playoff setup of a Swiss stage ----------
// Everything below exists so the playoffs of a Swiss stage stay changeable until they are
// actually being played: who picks can be decided while the Swiss runs, and once the playoffs
// exist they can be set up again - a fresh pick phase, a fresh draw - until the first playoff
// match starts. "Just worried we can't undo it when the games are over."

// 'off' | 'half' | 'unbeaten' - what happens when the Swiss stage ends.
function playoffPickSetting(t) {
  const s2 = t && t.stage2;
  if (!s2 || !s2.pickPhase) return 'off';
  return cleanPickMode(s2.pickMode);
}
// The matches of the playoff bracket. On a Swiss with a second stage every elimination match
// belongs to it: the classic top-2 final ('gf') is switched off whenever stage 2 is on. The 3rd
// place match ('3p') is part of the playoffs too, so a redo takes it down and builds it again.
function playoffMatches(t) {
  return (t.matches || []).filter(m => m.bracket === 'wb' || m.bracket === 'lb' || m.bracket === 'gf' || m.bracket === '3p');
}
// ---- per-game results (decision 122) ----
// Games as sent with a report: { map, winner (a team id, or 'draw'), replay }, in the order played.
// Counted on from the score before them (from1, from2: a grand final's head start included) and
// numbered from `base` games already decided: a draw keeps its number for the game played again.
// A player may only name a map that is no secret any more; a replay is required for a game won when
// `needReplay`. Returns { rows, w1, w2 } (the score after them) or { error }.
function cleanGameRows(t, m, rows, o) {
  if (!Array.isArray(rows)) return { error: 'No games were given' };
  if (rows.length > 30) return { error: 'Too many games' };
  const maxW = Math.ceil((m.bo || 1) / 2);
  let w1 = o.from1, w2 = o.from2, n = o.base;
  const revealed = o.player ? revealedSecrets(t) : null;
  const out = [];
  for (const r0 of rows) {
    const r = (r0 && typeof r0 === 'object') ? r0 : {};
    const no = n + 1;
    if (w1 >= maxW || w2 >= maxW) return { error: 'The series was already decided before game ' + no };
    const win = r.winner === 'draw' ? null : String(r.winner || '');
    if (win !== null && win !== m.team1 && win !== m.team2) return { error: 'Choose who won game ' + no };
    const replay = String(r.replay || '').replace(/\D/g, '').slice(0, 24);
    if (o.needReplay && win !== null && !replay) return { error: 'Give the replay ID of game ' + no };
    let map = r.map ? String(r.map).slice(0, 40) : null;
    if (map) {
      const src = mapById(t, map);
      if (!src) return { error: 'Game ' + no + ': that map is not in this tournament' };
      if (revealed && src.secret && !revealed[map]) return { error: 'Game ' + no + ': that map is not known yet' };
    }
    out.push({ n: no, map, winner: win, replay });
    if (win === m.team1) w1++;
    else if (win === m.team2) w2++;
    if (win !== null) n++;
  }
  return { rows: out, w1, w2 };
}

// Has anything happened in this match that a redo would destroy? A result, a live score, a
// pending report, or a single map or faction choice.
// ---- taking back a bracket start (decision 127) ----
// What starting a bracket changes (found by diffing every format before and after): these fields,
// and the teams' seeds and places. Kept at the start, put back when it is taken back.
const UNSTART_KEYS = ['status', 'plan', 'cfg', 'matches', 'rounds', 'stage2', 'pickPhase', 'pickFor', 'plannedR1', 'invites', 'championTeamId', 'finishedAt', 'earlyFinish'];
const UNSTART_TEAM_KEYS = ['seed', 'stage2Seed', 'eliminated', 'out', 'division'];
function startSnapshot(t) {
  const vals = {};
  for (const k of UNSTART_KEYS) if (Object.prototype.hasOwnProperty.call(t, k)) vals[k] = JSON.parse(JSON.stringify(t[k] === undefined ? null : t[k]));
  return {
    at: Date.now(), vals,
    teams: (t.teams || []).map(tm => { const o = { id: tm.id }; for (const k of UNSTART_TEAM_KEYS) if (Object.prototype.hasOwnProperty.call(tm, k)) o[k] = JSON.parse(JSON.stringify(tm[k] === undefined ? null : tm[k])); return o; }),
    predictLocked: (t.predict && t.predict.locked) ? JSON.parse(JSON.stringify(t.predict.locked)) : null
  };
}
// Why a start cannot be taken back, or null: only while nothing in the bracket has happened - no
// result, no score sent, no veto or roll begun, no match time, nobody writing in a match chat, no
// seed having picked an opponent.
function unstartBlocker(t) {
  const picking = t.status === 'drafted' && t.pickPhase && t.pickPhase.status === 'open';
  if (t.status !== 'running' && !picking) return 'The bracket has not started';
  if (!t.preStart) return 'This bracket was started before a start could be taken back';
  if (picking && Object.keys(t.pickPhase.picks || {}).length) return 'A seed has already picked an opponent';
  for (const m of (t.matches || [])) {
    if (matchTouched(m)) return 'A match has already been played, reported or vetoed';
    if (m.veto && m.veto.roll && Object.keys(m.veto.roll.n || {}).length) return 'Players have already rolled for a veto';
    if (m.time || m.timeProp) return 'A match time has been set';
  }
  for (const k of Object.keys(t.chat || {})) {
    if (k.indexOf('match:') === 0 && (t.chat[k] || []).some(x => !x.sys)) return 'Players have written in a match chat';
  }
  return null;
}
function matchTouched(m) {
  if (m.status === 'done' || m.status === 'live') return true;
  if (Array.isArray(m.games) && m.games.length) return true;
  if (m.pendingReport) return true;
  if (m.veto && ((m.veto.stepIndex || 0) > 0 || (m.veto.banned || []).length || (m.veto.picks || []).length)) return true;
  if (m.fveto && m.fveto.games) {
    for (const g of Object.values(m.fveto.games)) {
      for (const side of [g && g.t1, g && g.t2]) {
        if (side && ((side.bans || []).length || (side.picks || []).length)) return true;
      }
    }
  }
  return false;
}
// ---------- fast pairing repeats (decision 62) ----------
// Fast pairing used to put the two teams who had just played straight back against each other
// while the others were still playing. A repeat made that way that nobody has started yet (no
// veto step, no game, no score) is taken back and the free teams are paired again under the fixed
// rule: on the next result, or the next time the tournament is opened, whichever comes first. A
// repeat the fixed rule could not avoid is marked (`repeat: 1`) and stays.
function fastRepeatsToUndo(t) {
  if (!t || t.bracketType !== 'swiss' || t.status !== 'running' || !t.cfg || !t.cfg.fast) return [];
  const met = {};
  for (const m of (t.matches || [])) {
    if (m.bracket === 'sw' && m.status === 'done' && m.team1 && m.team2) { met[m.team1 + '|' + m.team2] = 1; met[m.team2 + '|' + m.team1] = 1; }
  }
  return (t.matches || []).filter(m => m.bracket === 'sw' && m.index === 98 && m.status === 'ready' && !m.repeat
    && m.team1 && m.team2 && met[m.team1 + '|' + m.team2] && !matchTouched(m));
}
function dropFastRepeats(t) {
  const gone = fastRepeatsToUndo(t);
  if (!gone.length) return 0;
  const ids = {};
  for (const m of gone) ids[m.id] = 1;
  t.matches = t.matches.filter(m => !ids[m.id]);
  for (const id of Object.keys(ids)) {
    // the same tidying as a redo of the playoffs: those rooms and settings can never be reached again
    if (t.chat) delete t.chat['match:' + id];
    if (t.chatRev) delete t.chatRev['match:' + id];
    if (t.chatPings) delete t.chatPings['match:' + id];
    if (t.poolAssign) delete t.poolAssign['match:' + id];
  }
  tpush(t, 'System', 'Took back ' + gone.map(m => tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2)).join(', ')
    + ': fast pairing had paired them again although they had already played. Nobody had started it, so they get a new opponent instead.');
  return gone.length;
}
// Matches the Swiss engine took back (a decider or final for a Swiss final that a corrected result
// no longer fits, decision 80): the same tidying as a redo of the playoffs.
function tidyRemovedMatches(t, ids) {
  for (const id of ids || []) {
    if (t.chat) delete t.chat['match:' + id];
    if (t.chatRev) delete t.chatRev['match:' + id];
    if (t.chatPings) delete t.chatPings['match:' + id];
    if (t.poolAssign) delete t.poolAssign['match:' + id];
  }
}
// ---------- deciders for a Swiss final (decision 80) ----------
// One sentence: who finished level for a place in the final, and how the deciders settle it. They
// are drawn in `f.order`: the table's order unless that makes a decider a rematch of the Swiss that
// another order avoids (decision 96), and then the sentence says so.
function deciderNote(t, f) {
  const nm = id => tTeamName(t, id);
  const list = ids => (ids.length > 1 ? ids.slice(0, -1).map(nm).join(', ') + ' and ' + nm(ids[ids.length - 1]) : ids.map(nm).join(''));
  const lead = list(f.ids) + ' finished level on ' + f.rec + ' for ' + (f.spots === 1 ? 'the last place' : 'both places') + ' in the final';
  const n = f.ids.length;
  const o = (Array.isArray(f.order) && f.order.length === n) ? f.order : f.ids;
  const why = o.some((id, i) => id !== f.ids[i]) ? ' They are paired to avoid rematches from the Swiss where possible.' : '';
  if (f.spots === 1 && n === 2) return lead + ', so they play a decider: the winner goes to the final.';
  if (f.spots === 1 && n === 3) return lead + ': ' + nm(o[1]) + ' plays ' + nm(o[2]) + ', and the winner plays ' + nm(o[0]) + ' for it.' + why;
  if (f.spots === 1 && n === 4) return lead + ': two deciders, then the two winners play for it.' + why;
  if (f.spots === 2 && n === 3) return lead + ': ' + nm(o[0]) + ' plays ' + nm(o[1]) + ' and the winner goes to the final; the loser plays ' + nm(o[2]) + ' for the other place.' + why;
  if (f.spots === 2 && n === 4) return lead + ': two deciders, and both winners go to the final.' + why;
  return lead + ', so they play deciders for ' + (f.spots === 1 ? 'it' : 'them') + '.' + why;
}
// For the page: who plays (or played) deciders, per division, with that sentence.
function swissDecidersView(t) {
  const list = swissDeciderInfo(t);
  return list ? list.map(f => Object.assign({}, f, { note: deciderNote(t, f) })) : null;
}
// After a result: a division whose first deciders were just drawn (or drawn again, after a
// correction) says so in the log. `had` holds the ids of the deciders there were before.
function logNewDeciders(t, had) {
  const list = swissDeciderInfo(t);
  if (!list) return;
  for (const f of list) {
    const d = f.division || 0;
    if (!(t.matches || []).some(m => m.bracket === 'dc' && m.round === 1 && (m.division || 0) === d && !had.has(m.id))) continue;
    tpush(t, 'System', (d && divisionsOn(t) ? 'The ' + divisionName(t, d) + ' Swiss is over. ' : 'The Swiss stage is over. ') + deciderNote(t, f));
  }
}
// After a result: a round drawn with a rematch says so in the log. The draw only ever does that when
// no round without one exists for those teams (decision 81), so the format asked for more rounds than
// the field has opponents for.
function logForcedRematches(t, had) {
  if (!t.cfg || t.cfg.fast) return;   // fast pairing marks its own (repeat), at the very end of the stage
  const met = {};
  for (const m of (t.matches || [])) {
    if (m.bracket !== 'sw' || !had.has(m.id) || !m.team1 || !m.team2 || m.team2 === 'BYE') continue;
    met[(m.division || 0) + '|' + m.team1 + '|' + m.team2] = met[(m.division || 0) + '|' + m.team2 + '|' + m.team1] = m.round;
  }
  for (const m of (t.matches || [])) {
    if (m.bracket !== 'sw' || had.has(m.id) || !m.team1 || !m.team2 || m.team2 === 'BYE') continue;
    const k = met[(m.division || 0) + '|' + m.team1 + '|' + m.team2];
    if (k) tpush(t, 'System', (m.division && divisionsOn(t) ? divisionName(t, m.division) + ' r' : 'R') + 'ound ' + m.round + ' has a rematch, '
      + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + ' (they played in round ' + k + '): no round without one exists for these teams.');
  }
}
// Opening the tournament: take such repeats back and pair whoever is free again.
function sweepFastRepeats(t) {
  if (!dropFastRepeats(t)) return false;
  swissAfterReport(t);
  return true;
}
// The playoffs exist in some form: a pick phase for them, or the bracket itself.
function playoffsMade(t) {
  const s2 = stageTwoCfg(t);
  if (!s2) return false;
  return !!(s2.built || (PICKS.pickPhaseOf(t) && t.pickFor === 'stage2'));
}
function playoffsLocked(t) {
  return playoffMatches(t).some(matchTouched);
}
// Seed of the draw of the players nobody picked. A redo bumps the counter, so it draws afresh.
function playoffDrawKey(t) {
  return String((t.cfg && t.cfg.drawSeed) || t.id) + '#playoffs#' + ((t.stage2 && t.stage2.redraws) || 0);
}
// What the playoffs are made FROM: who went through, in seed order, on what record. When a
// corrected Swiss result leaves this unchanged, nothing the playoffs depend on has moved.
function playoffSig(t) {
  const rec = swissRecord(t);
  return JSON.stringify(stageTwoField(t).map(id => id + ':' + (rec[id] ? rec[id].wins + '-' + rec[id].losses : '?')));
}
// Take the playoffs back to "not made yet". keepPicks leaves the pick phase in place (used by
// undoing the last pick after the bracket was already built from it); otherwise the pick phase
// goes too and the next draw is a fresh one. Refuses nothing - callers check playoffsLocked first.
function resetPlayoffs(t, keepPicks) {
  const s2 = stageTwoCfg(t);
  if (!s2) return { removed: 0 };
  const gone = playoffMatches(t);
  // A TD who lengthened a playoff round on the day keeps that length through a redo.
  const firstBo = (br, r) => { const m = gone.find(x => x.bracket === br && x.round === r); return m ? m.bo : null; };
  if (gone.length) {
    if (s2.type === 'double') {
      if (Array.isArray(s2.wb)) s2.wb = s2.wb.map((bo, i) => firstBo('wb', i + 1) || bo);
      if (Array.isArray(s2.lb)) s2.lb = s2.lb.map((bo, i) => firstBo('lb', i + 1) || bo);
      const gf = gone.find(x => x.bracket === 'gf');
      if (gf) s2.gf = gf.bo;
    } else if (Array.isArray(s2.rounds)) {
      s2.rounds = s2.rounds.map((bo, i) => firstBo('wb', i + 1) || bo);
      const third = gone.find(x => x.bracket === '3p');
      if (third) s2.thirdBo = third.bo;
    }
  }
  const ids = {};
  for (const m of gone) ids[m.id] = 1;
  t.matches = (t.matches || []).filter(m => !ids[m.id]);
  let dropped = 0;
  for (const id of Object.keys(ids)) {
    // those match rooms and per-match settings can never be reached again
    if (t.chat) delete t.chat['match:' + id];
    if (t.chatRev) delete t.chatRev['match:' + id];
    if (t.chatPings) delete t.chatPings['match:' + id];
    if (t.poolAssign && t.poolAssign['match:' + id]) { delete t.poolAssign['match:' + id]; dropped++; }
  }
  for (const tm of (t.teams || [])) {
    delete tm.stage2Seed;
    // a replacement in the playoffs (decision 114) goes with them: built again from the Swiss table
    if (tm.out && tm.out.replaced) { tm.eliminated = false; tm.out = null; }
    delete tm.playoffReplacedBy;
  }
  s2.built = 0;
  s2.field = [];
  if (!keepPicks) {
    if (t.pickFor === 'stage2') { t.pickPhase = null; t.pickFor = null; }
    s2.redraws = (s2.redraws || 0) + 1;
  }
  return { removed: gone.length, droppedPools: dropped };
}
// Store who picks, on the tournament AND on the stage-2 record the Swiss engine reads, so the two
// can never disagree. A pick phase already running takes the new clock straight away.
function applyPlayoffPick(t, pick, minutes) {
  t.pickOpponents = pick === 'off' ? 0 : 1;
  if (pick !== 'off') t.pickMode = pick;
  t.pickMinutes = minutes;
  if (t.stage2) {
    t.stage2.pickPhase = t.pickOpponents;
    t.stage2.pickMode = cleanPickMode(t.pickMode);
  }
  const ph = PICKS.pickPhaseOf(t);
  if (ph && t.pickFor === 'stage2' && ph.status === 'open') {
    const ms = pickClockMs(t);
    if (ms !== (ph.perPickMs || null)) {
      ph.perPickMs = ms;
      // a clock that was not running starts now; a changed one keeps the turn's start time
      ph.turnStartedAt = ms ? (ph.turnStartedAt || now()) : null;
    }
  }
}
// For the client: where the playoffs of a Swiss stage stand, and what can still be done to them.
// With divisions (decision 87) every division's own under `divs`, and the line itself says whether
// any division's playoffs are made, built or locked, and whether every division's Swiss is done.
function playoffStatus(t) {
  if (!t || t.bracketType !== 'swiss' || !stageTwoCfg(t)) return null;
  const scopes = playoffScopes(t);
  if (scopes.length === 1) return Object.assign({ pick: playoffPickSetting(t) }, playoffStatusOf(t, t));
  const divs = scopes.map(sc => Object.assign({ division: sc.d }, playoffStatusOf(t, sc.v)));
  const any = k => (divs.some(x => x[k]) ? 1 : 0);
  return {
    pick: playoffPickSetting(t), made: any('made'), built: any('built'), locked: any('locked'),
    swissDone: divs.every(x => x.swissDone) ? 1 : 0, redraws: divs.reduce((a, x) => a + x.redraws, 0), divs
  };
}
function playoffStatusOf(t, v) {
  const made = playoffsMade(v);
  const s2 = stageTwoCfg(v);
  return {
    made: made ? 1 : 0,
    built: s2.built ? 1 : 0,
    locked: (made && playoffsLocked(v)) ? 1 : 0,
    swissDone: (t.status === 'running' || t.status === 'finished') && swissStageDone(v) ? 1 : 0,
    redraws: s2.redraws || 0
  };
}
// A Swiss with divisions plays one set of playoffs per division (decision 87): what to walk, a view
// of each division, or the tournament itself.
function playoffScopes(t) {
  const n = (t && t.bracketType === 'swiss' && divisionsOn(t)) ? (parseInt(t.divisions, 10) || 0) : 0;
  if (!n) return [{ d: 0, v: t }];
  const out = [];
  for (let d = 1; d <= n; d++) out.push({ d, v: swissDivisionView(t, d) });
  return out;
}
// After an organizer corrects a Swiss result: if the playoffs were already made and the result
// changed who went through, their seeds or their records, the playoffs are made again from the
// corrected table. The report handler refuses the correction outright once a playoff match has
// started, so by the time this runs a redo can never destroy a played match.
function settlePlayoffsAfterCorrection(t, sigBefore) {
  if (!sigBefore) return false;
  if (elimStaged(t)) return settleElimPlayoffs(t, sigBefore);
  const done = swissStageDone(t);
  if (done && playoffSig(t) === sigBefore) return false;
  resetPlayoffs(t);
  if (done) swissFinishIfDone(t);
  // The correction itself is already in the log under the organizer's name; this says what followed.
  // With divisions t is the division's view (decision 87): only its own playoffs move.
  const dn = t.swissDivision ? divisionName(t, t.swissDivision) + ' ' : '';
  tpush(t, 'System', done
    ? 'A ' + dn + 'Swiss result was corrected and it changed who went through or on what record, so the ' + dn + 'playoffs have been set up again from the corrected standings.'
    : 'A ' + dn + 'Swiss result was reopened, so the ' + dn + 'playoffs have been taken down. They are set up again as soon as the ' + dn + 'Swiss stage is finished.');
  return true;
}

// ---------- match times (decision 83) ----------
// hybrid's pro league: "players can schedule their game within a week". With t.matchTimes on, the
// two sides of a match agree its time on the site: one proposes (m.timeProp), the other accepts it
// (m.time) or proposes another. An organizer can set or move any time (for casting, or when the
// players cannot agree), and a time an organizer set stays until an organizer moves it. With
// t.timeApproval an agreed time waits for an organizer's OK (m.time.ok 0). Each round can have a
// window (t.roundWin[key] = { from, by }, ISO or null): players pick times inside it, organizers
// anywhere, and a match still unplayed after its round's "by" is late.
function roundTimeKey(m) { return (m.division ? 'd' + m.division + ':' : '') + m.bracket + ':' + m.round; }
function roundWindowOf(t, m) { return (t.roundWin || {})[roundTimeKey(m)] || null; }
// "Sat 2 Jan 2027, 18:00 UTC": chat lines and the log are plain text, so they say it in UTC; the
// page shows every time in the viewer's own zone.
function timeText(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const W = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p2 = n => (n < 10 ? '0' : '') + n;
  return W[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + M[d.getUTCMonth()] + ' ' + d.getUTCFullYear() + ', '
    + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ' UTC';
}
// A time as sent by a page: an ISO instant, or null. Whole minutes.
function cleanWhen(v) {
  if (v == null || v === '') return null;
  const ms = Date.parse(String(v));
  if (isNaN(ms) || ms < Date.UTC(2020, 0, 1) || ms > Date.UTC(2100, 0, 1)) return undefined;
  return new Date(Math.round(ms / 60000) * 60000).toISOString();
}
// The match can still get a time: both sides known, not started.
function timeOpen(m) {
  return !!(m && m.status === 'ready' && m.team1 && m.team2 && m.team1 !== 'BYE' && m.team2 !== 'BYE'
    && !m.pendingReport && !(Array.isArray(m.games) && m.games.length));
}
// Why a player may not pick this time for this match, or null.
function timeWindowRefusal(t, m, iso) {
  const ms = Date.parse(iso);
  if (ms < Date.now() + 60000) return 'Pick a time in the future';
  if (ms > Date.now() + 366 * 86400000) return 'Pick a time within the next year';
  const w = roundWindowOf(t, m);
  if (w && w.from && ms < Date.parse(w.from)) return 'This round is played from ' + timeText(w.from) + ' on';
  if (w && w.by && ms > Date.parse(w.by)) return 'This round has to be played by ' + timeText(w.by);
  return null;
}
// A system line in the match's own chat: the proposals, answers and changes are where the players
// already talk about them.
function matchChatLine(t, m, who, text) {
  const room = 'match:' + m.id;
  t.chat = t.chat || {};
  t.chat[room] = t.chat[room] || [];
  t.chat[room].push({ id: uid(8), at: now(), fafId: null, who: who || 'System', sys: 1, text: String(text).slice(0, 400) });
  if (t.chat[room].length > CHAT_MAX) t.chat[room] = t.chat[room].slice(-CHAT_MAX);
}
// An organizer's reason in a chat line, as a sentence of its own: " A player is ill."
function noteSentence(note) {
  const x = String(note || '').trim();
  if (!x) return '';
  return ' ' + x.charAt(0).toUpperCase() + x.slice(1) + (/[.!?]$/.test(x) ? '' : '.');
}
// The matches whose time waits for an organizer, and those past their round's play-by date.
function timesWaiting(t) {
  if (!t.matchTimes) return [];
  return (t.matches || []).filter(m => m.time && !m.time.ok && m.status !== 'done' && m.status !== 'bye');
}
function timesLate(t) {
  if (!t.matchTimes || t.status !== 'running') return [];
  const nowMs = Date.now();
  return (t.matches || []).filter(m => {
    if (m.status === 'done' || m.status === 'bye' || !m.team1 || !m.team2 || m.team1 === 'BYE' || m.team2 === 'BYE') return false;
    const w = roundWindowOf(t, m);
    return !!(w && w.by && Date.parse(w.by) < nowMs);
  });
}

// ---------- a qualifying bracket, then playoffs (decision 84) ----------
// hybrid's pro league: "double/single elim bracket going down to top 4 ... and then a top 4 se/de
// bracket played on 1 day". Single or double elimination is played down to the last N (a power of
// two) as a qualifying bracket ('qw' / 'ql' matches, lib/match buildStageOne). Those N then start
// again at 0 losses in a playoff bracket in the same tournament: t.stage2 with elim: 1 and the usual
// 'wb' / 'lb' / 'gf' / '3p' matches, seeded from how they stood (the unbeaten first, each group by
// seed). The Swiss playoffs' own helpers (playoffMatches, playoffsLocked, resetPlayoffs) serve both.
const ELIM_CUTS = [2, 4, 8, 16, 32];
function elimStaged(t) {
  return !!(t && t.competition !== 'ffa' && (t.bracketType === 'single' || t.bracketType === 'double')
    && t.stage2 && t.stage2.elim && t.stage2.cutTo);
}
// Planned (the plan, before the start) or running (t.stage2).
function elimPlayoffsPlanned(t) {
  if (!t || t.competition === 'ffa' || (t.bracketType !== 'single' && t.bracketType !== 'double')) return false;
  if (t.stage2) return !!t.stage2.elim;
  return !!(t.plan && t.plan.stage2);
}
function cleanElimCut(v) { const n = parseInt(v, 10); return ELIM_CUTS.indexOf(n) >= 0 ? n : 4; }
// The playoff settings of a single / double elimination plan. Written only when they are on, so
// every other plan stays exactly as it was.
function cleanElimExtras(src, prev) {
  const s = src || {}, p = prev || {};
  const on = s.stage2 !== undefined ? !!s.stage2 : !!p.stage2;
  if (!on) return {};
  const boOr = (v, d) => { const x = parseInt(v, 10); return BO_OK.indexOf(x) >= 0 ? x : d; };
  const pick = (key, dflt, fn) => (s[key] !== undefined ? fn(s[key]) : (p[key] !== undefined ? fn(p[key]) : dflt));
  const type = pick('s2Type', 'single', v => (v === 'double' ? 'double' : 'single'));
  const out = {
    stage2: 1,
    s2CutTo: pick('s2CutTo', 4, cleanElimCut),
    s2Type: type,
    s2Bo: pick('s2Bo', 3, v => boOr(v, 3)),          // every playoff round (the upper bracket in double)
    s2LbBo: pick('s2LbBo', 3, v => boOr(v, 3)),      // the lower bracket (double)
    s2Final: pick('s2Final', 5, v => boOr(v, 5)),    // the final (single)
    s2Gf: pick('s2Gf', 5, v => boOr(v, 5)),          // the grand final (double)
    s2Hcap: pick('s2Hcap', 0, v => (v ? 1 : 0))
  };
  if (type === 'single' && pick('s2Third', 0, v => (v ? 1 : 0))) out.s2Third = 1;
  return out;
}
// Why these settings cannot be played, or null. `n` is the field when it is known.
function elimPlayoffsProblem(ex, t, n) {
  if (!ex || !ex.stage2) return null;
  if (ex.s2Type === 'double' && ex.s2CutTo < 4) return 'Double elimination playoffs need at least 4 teams: let 4 or more through, or make them single elimination';
  if (t && (parseInt(t.stopAtAlive, 10) || 0)) return 'Choose one: end the tournament early, or playoffs for the last ' + ex.s2CutTo + '. Turn one of them off on the Format panel.';
  if (t && divisionsOn(t)) return 'Playoffs after the qualifying bracket do not go with divisions: every division plays its own bracket to a champion.';
  if (n != null && n <= ex.s2CutTo) return 'The playoffs take the last ' + ex.s2CutTo + ', so the qualifying bracket needs more than ' + ex.s2CutTo + ' teams (it has ' + n + ')';
  return null;
}
// The record of the playoffs: the shape the Swiss playoffs use (buildStageTwo), plus elim: 1 and
// the lower bracket's own length. `c` may carry per-round lists (s2wb / s2lb / s2rounds).
function buildElimStageTwo(ex, c) {
  const cc = c || {};
  const cut = cleanElimCut(ex.s2CutTo);
  const R = Math.max(1, log2i(cut));
  const list = (arr, len, dflt, last) => cleanBoList(Array.isArray(arr) && arr.length ? arr
    : Array.from({ length: len }, (x, i) => (i === len - 1 && last ? last : dflt)), len);
  if (ex.s2Type === 'double' && cut >= 4) {
    return {
      type: 'double', cutTo: cut, elim: 1,
      wb: list(cc.s2wb, R, ex.s2Bo), lb: list(cc.s2lb, 2 * R - 2, ex.s2LbBo || ex.s2Bo), gf: ex.s2Gf || 5,
      lbHandicap: ex.s2Hcap ? 1 : 0, built: 0, field: []
    };
  }
  const single = { type: 'single', cutTo: cut, elim: 1, rounds: list(cc.s2rounds, R, ex.s2Bo, ex.s2Final), built: 0, field: [] };
  if (ex.s2Third && cut >= 4) single.thirdPlace = 1;
  return single;
}
// The lengths the qualifying bracket is built with (and rebuilt with after an opponent pick phase).
function stageOneCfg(t) {
  const c = t.cfg || {};
  return { double: t.bracketType === 'double', wb: c.wb || c.rounds || [], lb: c.lb || [] };
}
function stageOneMatches(t) { return (t.matches || []).filter(m => m.bracket === 'qw' || m.bracket === 'ql'); }
function stageOneDone(t) {
  const ms = stageOneMatches(t);
  return ms.length > 0 && ms.every(m => m.status === 'done' || m.status === 'bye');
}
function stageOneLosses(t, id) {
  let n = 0;
  for (const m of stageOneMatches(t)) if (m.status === 'done' && m.loser === id) n++;
  return n;
}
// Who goes to the playoffs: everyone the qualifying bracket did not knock out, the unbeaten first,
// each group in seed order.
function elimPlayoffField(t) {
  return (t.teams || []).filter(x => !x.eliminated)
    .map(x => ({ id: x.id, l: stageOneLosses(t, x.id), s: x.seed || 9999 }))
    .sort((a, b) => a.l - b.l || a.s - b.s).map(x => x.id);
}
// What the playoffs are made from: when a corrected result leaves it unchanged, they stay.
function elimPlayoffSig(t) { return JSON.stringify(elimPlayoffField(t).map(id => id + ':' + stageOneLosses(t, id))); }
// Build the playoffs once the qualifying bracket is over (the after-finalize hook, every result).
function buildElimPlayoffs(t) {
  if (!elimStaged(t)) return false;
  const s2 = t.stage2;
  if (s2.built || !stageOneDone(t)) return false;
  const field = elimPlayoffField(t);
  if (field.length < 2) return false;
  field.forEach((id, i) => { const tm = teamById(t, id); if (tm) tm.stage2Seed = i + 1; });
  const opts = { only: field, seedKey: 'stage2Seed' };
  if (s2.type === 'double' && field.length >= 3) {
    buildDouble(t, { wb: s2.wb || [], lb: s2.lb || [], gf: s2.gf || 5, lbHandicap: s2.lbHandicap ? 1 : 0 }, 0, opts);
  } else {
    buildSingle(t, { rounds: s2.rounds || [], thirdPlace: s2.thirdPlace ? 1 : 0, thirdBo: s2.thirdBo || 0 }, 0, opts);
  }
  s2.built = Date.now();
  s2.field = field.slice();
  const nm = id => tTeamName(t, id);
  const ones = field.filter(id => stageOneLosses(t, id) > 0).length;
  tpush(t, 'System', 'The qualifying bracket is over. ' + field.length + ' go to the playoffs, seeded '
    + field.map((id, i) => (i + 1) + ' ' + nm(id)).join(', ')
    + (ones && ones < field.length ? ' (the unbeaten first)' : '') + '. Everyone starts the playoffs at 0 losses.');
  return true;
}
function settleElimPlayoffs(t, sigBefore) {
  const done = stageOneDone(t);
  if (done && t.stage2.built && elimPlayoffSig(t) === sigBefore) return false;
  resetPlayoffs(t);
  if (done) buildElimPlayoffs(t);
  tpush(t, 'System', done
    ? 'A result of the qualifying bracket was corrected and it changed who went to the playoffs or how they are seeded, so the playoffs have been set up again.'
    : 'A result of the qualifying bracket was reopened, so the playoffs have been taken down. They are set up again as soon as the qualifying bracket is finished.');
  return true;
}

// ---------- qualification (parent / child tournaments) ----------
// A parent lists the qualifiers that feed it:
//   t.qualifiers = [ { id, tournamentId, rule:{type:'top'|'points', n}, applied, qualified:[], unreachable:[] } ]
// The link lives only on the parent; a child derives "feeds into X" by lookup, so the two sides
// can never disagree. Qualifying does NOT sign anyone up - it sends a normal invite to accept.

// Rank a FINISHED tournament's entrants best-first, so "top N" means something in every format.
function tournamentRanking(t) {
  if (!t) return [];
  if (t.competition === 'ffa') {
    try { const r = ffaRank(t, (t.teams || []).map(x => x.id)); return Array.isArray(r) ? r.slice() : []; }
    catch (e) { return []; }
  }
  if (t.bracketType === 'swiss') {
    try {
      const standings = (swissStandings(t) || []).map(r => r.teamId).filter(Boolean);
      // Two-stage: the playoff bracket decides the top of the table, the Swiss standings
      // order everyone who did not make the cut. Single-stage swiss is unchanged.
      const s2 = stageTwoCfg(t);
      if (divisionsOn(t)) {
        // decision 77: division by division, the top one first; each division's champion heads
        // its own table (its final, or the top of the table), the rest follow the table. With
        // playoffs (decision 87) a division's playoff places come first, then the rest of its table.
        const out = [];
        for (let d = 1; d <= t.divisions; d++) {
          const own = s2 ? stageTwoCfg(swissDivisionView(t, d)) : null;
          const champ = divisionChampion(t, d);
          const head = (own && own.built) ? eliminationRankingOf(t, d) : (champ ? [champ] : []);
          for (const id of head) if (out.indexOf(id) < 0) out.push(id);
          for (const id of standings) {
            if (out.indexOf(id) < 0 && ((teamById(t, id) || {}).division || 0) === d) out.push(id);
          }
        }
        for (const id of standings) if (out.indexOf(id) < 0) out.push(id);
        return out;
      }
      if (s2 && s2.built) {
        const top = eliminationRanking(t);
        return top.concat(standings.filter(id => top.indexOf(id) < 0));
      }
      return standings;
    } catch (e) { return []; }
  }
  return eliminationRanking(t);
}

// Elimination: champion first, then by how late each team was knocked out. The stage key matches
// the bracket's own ordering, so surviving longer always ranks higher. Only bracket matches count,
// so a Swiss stage feeding a playoff bracket does not pollute the playoff ranking.
// With divisions every division is ranked on its own and the lists follow each other, top
// division first: the whole of the King bracket places above the whole of the Prince bracket.
function eliminationRanking(t) {
  if (!divisionsOn(t)) return eliminationRankingOf(t, null);
  const out = [];
  for (let d = 1; d <= t.divisions; d++) {
    for (const id of eliminationRankingOf(t, d)) if (out.indexOf(id) < 0) out.push(id);
  }
  return out;
}
function eliminationRankingOf(t, division) {
  // A qualifying bracket's losses (decision 84) rank below every playoff place.
  const BR = { wb: 1, lb: 1, gf: 1, qw: 1, ql: 1 };
  const inDiv = m => division == null || (m.division || 0) === division;
  const stage = m => (m.bracket === 'qw' || m.bracket === 'ql')
    ? -100000 + ((m.round || 0) * 10) + (m.bracket === 'ql' ? 1 : 0)
    : (m.bracket === 'gf' ? 1000 : 0) + ((m.round || 0) * 10) + (m.bracket === 'lb' ? 1 : 0);
  const out = {};
  for (const m of (t.matches || [])) {
    if (!BR[m.bracket] || !inDiv(m)) continue;
    if (m.status !== 'done' || !m.loser || m.loser === 'BYE') continue;
    const k = stage(m);
    if (out[m.loser] == null || k > out[m.loser]) out[m.loser] = k;   // their FINAL loss
  }
  // A played 3rd place match splits the two beaten semi-finalists: its winner is 3rd, its loser
  // 4th - both still behind the beaten finalist, both ahead of everyone out before the semis.
  const third = division == null ? thirdPlaceMatch(t, 0) : null;
  if (third && (third.status === 'done' || third.status === 'bye')) {
    const semi = stage({ bracket: 'wb', round: third.round - 1 });
    if (third.winner && third.winner !== 'BYE') out[third.winner] = semi + 6;
    if (third.loser && third.loser !== 'BYE') out[third.loser] = semi + 5;
  }
  const champ = division == null ? t.championTeamId : divisionChampion(t, division);
  const seedOf = id => { const tm = (t.teams || []).find(x => x.id === id); return (tm && tm.seed) || 9999; };
  const losers = Object.keys(out).filter(id => id !== champ)
    .sort((a, b) => out[b] - out[a] || seedOf(a) - seedOf(b));
  const ranked = [];
  if (champ) ranked.push(champ);
  else {
    // A tournament stopped early has no champion. Whoever is still standing outranks everyone
    // who was knocked out, winners-bracket survivors first - that is exactly the Q1/Q2 order.
    const sp = survivorSplit(t);
    const mine = id => division == null || ((teamById(t, id) || {}).division || 0) === division;
    for (const id of sp.wb.concat(sp.lb)) if (mine(id) && ranked.indexOf(id) < 0) ranked.push(id);
  }
  for (const id of losers) if (ranked.indexOf(id) < 0) ranked.push(id);
  return ranked;
}

// Who is still standing, and which side of a double-elim bracket they are on. A team with no
// bracket loss is in the winners bracket; one loss puts them in the losers bracket. This is what
// makes "top 2 of winners = Q1, top 2 of losers = Q2" expressible.
// With a qualifying bracket (decision 84) the losses that count are the current stage's: its own
// until the playoffs exist, then the playoffs', where everyone started again at 0.
function bracketLosses(t, teamId) {
  const staged = elimStaged(t);
  const keys = (staged && !t.stage2.built) ? { qw: 1, ql: 1 } : { wb: 1, lb: 1, gf: 1 };
  let n = 0;
  for (const m of (t.matches || [])) {
    if (!keys[m.bracket]) continue;
    if (m.status === 'done' && m.loser === teamId) n++;
  }
  return n;
}
function survivorSplit(t) {
  const bySeed = (a, b) => (a.seed || 9999) - (b.seed || 9999);
  const alive = (t.teams || []).filter(x => !x.eliminated);
  const dbl = (elimStaged(t) && t.stage2.built) ? t.stage2.type === 'double' : t.bracketType === 'double';
  if (!dbl) return { wb: alive.slice().sort(bySeed).map(x => x.id), lb: [] };
  const wb = [], lb = [];
  for (const tm of alive) (bracketLosses(t, tm.id) === 0 ? wb : lb).push(tm);
  return { wb: wb.sort(bySeed).map(x => x.id), lb: lb.sort(bySeed).map(x => x.id) };
}

function qualifyingTeamIds(child, rule) {
  if (!child || child.status !== 'finished') return [];
  const r = rule || {};
  if (r.type === 'points') {
    const min = Number(r.n) || 0;
    if (child.bracketType === 'swiss') {
      try { return (swissStandings(child) || []).filter(x => x.state !== 'withdrawn' && (x.wins || 0) >= min).map(x => x.teamId).filter(Boolean); }
      catch (e) { return []; }
    }
    if (child.competition === 'ffa') {
      const totals = child.ffaTotals || child.points || null;
      const ranked = tournamentRanking(child);
      if (!totals) return ranked;
      return ranked.filter(id => (Number(totals[id]) || 0) >= min);
    }
    return [];
  }
  return tournamentRanking(child).slice(0, Math.max(1, Number(r.n) || 1));
}

// For a team tournament the TEAM qualifies, so every member is invited; solo = that player.
function qualifiedFafIds(child, teamId) {
  const tm = (child.teams || []).find(x => x.id === teamId);
  const ids = [];
  if (tm) for (const pid of (tm.playerIds || [])) {
    const p = (child.players || []).find(x => x.id === pid);
    if (p && p.fafId) ids.push({ fafId: p.fafId, name: p.name || ('FAF ' + p.fafId) });
  }
  return ids;
}

// Put the teams that arrived through a qualifier at a fixed block of seeds (LotS wants its four
// qualifiers at 13-16). Only runs when a link actually asks for it, so every other tournament
// seeds exactly as before. The order inside the block is the order they qualified, which for an
// early-stopped double elim is winners-bracket survivors first.
function pinQualifierSeeds(t) {
  const links = (t.qualifiers || []).filter(q => (parseInt(q.seedFrom, 10) || 0) > 0);
  if (!links.length || !(t.teams || []).length) return false;
  const want = [];
  for (const link of links) {
    const from = parseInt(link.seedFrom, 10) || 0;
    const inv = (t.invites || []).filter(i => i.via === link.tournamentId);
    inv.forEach((i, idx) => {
      const p = (t.players || []).find(pl => pl.fafId === i.fafId);
      if (!p || !p.teamId) return;
      if (want.some(w => w.teamId === p.teamId)) return;
      want.push({ teamId: p.teamId, seed: from + want.filter(w => w.link === link.id).length, link: link.id });
    });
  }
  if (!want.length) return false;
  const total = t.teams.length;
  const order = new Array(total).fill(null);
  const used = {};
  for (const w of want.slice().sort((a, b) => a.seed - b.seed)) {
    let idx = Math.max(0, w.seed - 1);
    while (idx < total && order[idx]) idx++;
    if (idx >= total) continue;
    order[idx] = w.teamId; used[w.teamId] = 1;
  }
  const rest = t.teams.filter(x => !used[x.id]).sort((a, b) => (a.seed || 0) - (b.seed || 0));
  let ri = 0;
  for (let i = 0; i < total; i++) if (!order[i]) order[i] = rest[ri++].id;
  order.forEach((id, i) => { const tm = teamById(t, id); if (tm) tm.seed = i + 1; });
  return true;
}

// Seed order taken from the order the invites went out. An invitational's invite list IS its
// ranking ("so that i can do it in order of invites"), and retyping it by hand into the seed
// list is exactly the error-prone step worth removing. A team's place is its EARLIEST invited
// member, so this reads the same for a solo field as for squads. Anyone who was never invited -
// an organizer add, an open signup on a mixed field - keeps their current relative order and
// follows the invited, rather than being shuffled somewhere arbitrary.
// Returns null when nobody in the field was invited, so the caller can say so instead of
// silently reordering on no information.
function inviteSeedOrder(t) {
  const invAt = {};
  (t.invites || []).forEach((iv, i) => {
    if (!iv || iv.fafId == null) return;
    const key = String(iv.fafId);
    // `at` is the invite timestamp; the array index is the tiebreak for invites sent in the
    // same millisecond (a qualifier sweep invites its whole field in one pass).
    const at = (iv.at != null) ? iv.at : 0;
    const cur = invAt[key];
    if (!cur || at < cur.at || (at === cur.at && i < cur.i)) invAt[key] = { at, i };
  });
  if (!Object.keys(invAt).length) return null;

  const byPlayer = {};
  for (const p of (t.players || [])) {
    if (p.fafId == null) continue;
    const hit = invAt[String(p.fafId)];
    if (hit) byPlayer[p.id] = hit;
  }
  const rows = (t.teams || []).map((tm, i) => {
    let best = null;
    for (const pid of (tm.playerIds || [])) {
      const hit = byPlayer[pid];
      if (hit && (!best || hit.at < best.at || (hit.at === best.at && hit.i < best.i))) best = hit;
    }
    return { id: tm.id, inv: best, seed: (tm.seed != null ? tm.seed : i + 1), i };
  });
  if (!rows.some(r => r.inv)) return null;
  rows.sort((a, b) => {
    if (!a.inv !== !b.inv) return a.inv ? -1 : 1;          // uninvited go last
    if (a.inv && b.inv) {
      if (a.inv.at !== b.inv.at) return a.inv.at - b.inv.at;
      if (a.inv.i !== b.inv.i) return a.inv.i - b.inv.i;
    }
    return a.seed - b.seed || a.i - b.i;                   // stable within a tie
  });
  return rows.map(r => r.id);
}

// Lazy sweep (same idiom as scheduled publishing): apply any link whose child has finished.
function sweepQualifications() {
  let changed = false;
  for (const par of Object.values(db.tournaments || {})) {
    if (!Array.isArray(par.qualifiers) || !par.qualifiers.length) continue;
    for (const link of par.qualifiers) {
      if (link.applied) continue;
      const child = db.tournaments[link.tournamentId];
      if (!child || child.status !== 'finished') continue;
      const teamIds = qualifyingTeamIds(child, link.rule);
      par.invites = par.invites || [];
      const named = []; let invited = 0; const unreachable = [];
      for (const tid of teamIds) {
        const tm = (child.teams || []).find(x => x.id === tid);
        named.push(tm ? tm.name : tid);
        const who = qualifiedFafIds(child, tid);
        // Invites are addressed to FAF accounts; a manually-added entrant has none.
        if (!who.length) { unreachable.push(tm ? tm.name : tid); continue; }
        for (const w of who) {
          if (par.invites.some(i => i.fafId === w.fafId)) continue;
          par.invites.push({ fafId: w.fafId, name: w.name, at: now(), via: child.id, viaName: child.name });
          invited++;
        }
      }
      link.applied = now(); link.qualified = named; link.unreachable = unreachable;
      changed = true;
      tpush(par, 'System', 'qualification from "' + child.name + '": ' + named.length + ' qualified' +
        (named.length ? ' (' + named.join(', ') + ')' : '') + ', ' + invited + ' invite(s) sent' +
        (unreachable.length ? '; no FAF account for ' + unreachable.join(', ') : ''));
      audit(null, 'qualifiers_invited', {
        tournamentId: par.id, tournamentName: par.name,
        actor: { kind: 'system', fafId: null, name: 'Qualification' },
        detail: named.length + ' from ' + child.name
      });
    }
  }
  if (changed) saveDB();
  return changed;
}

// Who may rename/delete a series: site admins, directors, whoever created it, and anyone who
// organizes one of the tournaments in it (they're running an edition, so they own the grouping).
function canManageSeries(req, ser) {
  if (!ser) return false;
  if (isSiteAdmin(req) || isDirector(req)) return true;
  const sess = currentSession(req);
  if (!sess) return false;
  if (ser.byFafId && ser.byFafId === sess.fafId) return true;
  for (const t of Object.values(db.tournaments || {})) {
    if (t.seriesId !== ser.id) continue;
    if (Array.isArray(t.organizerFafIds) && t.organizerFafIds.indexOf(sess.fafId) >= 0) return true;
  }
  return false;
}

// Which parent (if any) this tournament feeds - derived, never stored twice.
function feedsIntoFor(t) {
  for (const par of Object.values(db.tournaments || {})) {
    if (!Array.isArray(par.qualifiers)) continue;
    const link = par.qualifiers.find(q => q.tournamentId === t.id);
    if (link) return { parentId: par.id, parentName: par.name, rule: link.rule || null, applied: link.applied || null };
  }
  return null;
}

// Sort key for a tournament by its event date, falling back to creation time.
function tourneyMs(t) {
  if (!t) return 0;
  const v = t.eventDate || t.challongeDate || null;
  const ms = v ? new Date(v).getTime() : NaN;
  return isNaN(ms) ? (t.createdAt || 0) : ms;
}
// ---------- allowed link sites (decision 51) ----------
// The sites user-written text may link to or load pictures from. Absent = the defaults (FAF and
// Discord) until a director or site admin edits the list on the console.
function linkSites() {
  return Array.isArray(db.linkSites) ? db.linkSites : LINKS.DEFAULT_SITES.slice();
}
// The refusal for a save whose text (markdown) or URLs point anywhere else; null when it is fine.
function linkRefusal(texts, urls) {
  const sites = linkSites();
  const bad = LINKS.blockedHosts(texts || [], sites);
  for (const u of (urls || [])) {
    const h = LINKS.hostOf(u);
    if (h && !LINKS.siteAllowed(h, sites) && bad.indexOf(h) < 0) bad.push(h);
  }
  return bad.length ? LINKS.refusal(bad, sites) : null;
}

// ---------- publishing needs a second account (decision 51) ----------
// With FAF login on, nobody publishes their own tournament: an organizer REQUESTS it, and a
// tournament director or site admin who neither requested it nor wrote any of it approves it, or
// rejects it with a reason. A single stolen account can therefore not put anything in front of
// the public. Without FAF login there are no accounts to tell apart, so the legacy one-click
// publish stays (that mode runs on organizer links and has no identities at all).
const APPROVALS_ON = FAF_OAUTH_ON;
// What the public will read, condensed: an approval is for exactly this. A change after the
// request (or after a scheduled approval) makes it stale, so nobody approves one version and
// publishes another.
function contentFp(t) {
  const pick = {
    name: t.name || '', category: t.category || '', description: t.description || '', rewards: t.rewards || '',
    sponsors: t.sponsors || '', lobbyOptions: t.lobbyOptions || '', mods: t.mods || '',
    streams: (t.streams || []).map(x => [x.url || '', x.info || '']), prize: t.prize || null,
    images: (t.descImages || []).slice(),
    news: (t.news || []).map(n => [n.id, n.body || '']),
    maps: (t.mapDb || []).map(m => [m.id, m.name || '', m.description || '', m.image || '']),
    pools: (t.mapPools || []).map(p => [p.id, p.name || '']),
    divisions: t.divisionNames || null,
    predictPrize: (t.predict && t.predict.prize) || ''
  };
  // Added only when present, so a tournament without them keeps the fingerprint it had: a pending
  // request must not turn stale because the server was updated.
  if (Array.isArray(t.rewardPlaces) && t.rewardPlaces.length) pick.places = [t.rewardCur || '', t.rewardPlaces.map(r => [r.place, r.text, r.amount])];
  if (t.predict && t.predict.prizeImg) pick.predictPrizeImg = t.predict.prizeImg;
  return crypto.createHash('sha256').update(JSON.stringify(pick)).digest('hex').slice(0, 24);
}
// Every account that changed what the public will read while this was a draft. The creator is
// the first. None of them may approve it: "a second account" means one that did not write it.
function noteContentEditor(t, req) {
  const sess = currentSession(req);
  if (!sess || !sess.fafId) return;
  t.contentEditors = t.contentEditors || {};
  t.contentEditors[sess.fafId] = { name: sess.fafName || ('FAF ' + sess.fafId), at: Date.now() };
}
function isApprover(req) { return isSiteAdmin(req) || isDirector(req); }
// Somebody made a director or site admin in the last 3 days cannot approve yet. Otherwise one
// stolen director account could appoint a second account of its own and approve its own
// tournaments with it. The appointment is in the Logs meanwhile, for everyone else to see.
const APPROVER_WAIT_MS = 3 * 86400000;
// Since when this viewer holds a role that approves (the older one if both), or null.
function approverSince(req) {
  const sess = currentSession(req);
  if (!sess || !sess.fafId) return null;
  const at = [];
  if (isDirector(req)) at.push(Number(db.directors[sess.fafId].at) || 0);
  if (isSiteAdmin(req) && db.siteAdmins[sess.fafId]) at.push(Number(db.siteAdmins[sess.fafId].at) || 0);
  return at.length ? Math.min.apply(null, at) : null;
}
// When a new director or site admin may start approving (ISO), or null when they already may.
function approverFrom(req) {
  const since = approverSince(req);
  return (since && Date.now() - since < APPROVER_WAIT_MS) ? new Date(since + APPROVER_WAIT_MS).toISOString() : null;
}
// Why this viewer may NOT approve the pending request, or null when they may.
function approveBlocker(t, req) {
  const sess = currentSession(req);
  if (!sess || !sess.fafId) return 'login';
  if (!isApprover(req)) return 'role';
  const r = t.publishReq;
  if (!r) return 'none';
  if (String(r.by) === String(sess.fafId)) return 'requested';
  // a proposal's TD (decision 59): taking it over was their yes, publishing needs a second one
  if (t.proposal && t.proposal.state === 'taken' && String(t.proposal.takenBy) === String(sess.fafId)) return 'took';
  if (t.contentEditors && t.contentEditors[sess.fafId]) return 'edited';
  if (approverFrom(req)) return 'new';
  return null;
}
// A draft's publishing state for the home page: asked (requested; and whether this viewer may
// approve it), changed since it was requested, approved for a time, or rejected. Undefined when none of these.
function draftPubState(t, req) {
  const r = t.publishReq;
  if (r) {
    const stale = r.fp !== contentFp(t);
    return { s: stale ? 'stale' : 'asked', can: (!stale && !approveBlocker(t, req)) ? 1 : 0, at: r.at, by: r.byName };
  }
  if (t.publishApproval && t.publishAt) return { s: t.publishApproval.fp !== contentFp(t) ? 'stale' : 'approved', at: t.publishAt };
  if (t.publishRejected) return { s: 'rejected', by: t.publishRejected.byName };
  return undefined;
}
// The console's Approvals tab: every draft somebody requested to publish, plus the latest decisions.
function publishingQueue(req) {
  const sess = currentSession(req);
  const pending = [], decided = [];
  for (const t of Object.values(db.tournaments)) {
    if (t.archived) continue;
    const base = { id: t.id, name: t.name, category: t.category || null };
    if (t.published === false && t.publishReq) {
      const r = t.publishReq;
      const stale = r.fp !== contentFp(t);
      const why = approveBlocker(t, req);
      pending.push(Object.assign(base, { by: r.byName, at: r.at, publishAt: r.publishAt || null, stale: stale ? 1 : 0,
        can: (!stale && !why) ? 1 : 0, why: why || null, from: why === 'new' ? approverFrom(req) : null, imported: t.imported ? 1 : 0,
        writers: Object.values(t.contentEditors || {}).map(e => e.name) }));
    }
    if (t.publishApproval) {
      const ap = t.publishApproval;
      decided.push(Object.assign({}, base, { result: 'approved', by: ap.byName, at: ap.at, reqBy: ap.reqByName, publishAt: ap.publishAt || null, published: t.published !== false ? 1 : 0 }));
    }
    if (t.publishRejected) {
      const rj = t.publishRejected;
      decided.push(Object.assign({}, base, { result: 'rejected', by: rj.byName, at: rj.at, reqBy: rj.reqByName || '', reason: rj.reason }));
    }
  }
  pending.sort((a, b) => a.at - b.at);
  decided.sort((a, b) => b.at - a.at);
  return { pending, decided: decided.slice(0, 30), me: (sess && sess.fafId) || null };
}
// Drafts waiting for a decision that this viewer could make right now.
function approvableFor(req) {
  if (!APPROVALS_ON || !isApprover(req)) return [];
  return Object.values(db.tournaments).filter(t => !t.archived && t.published === false && t.publishReq
    && !approveBlocker(t, req) && t.publishReq.fp === contentFp(t));
}

// ---------- tournament proposals (decision 59) ----------
// Anyone with a FAF account can PROPOSE a tournament: build it like any other (format, rating
// limits, maps, mods, rewards) as a draft, then send it to the TD team. A tournament director takes
// it over ("I will TD this") or declines it with a reason; when nobody has within the timeout (28
// days unless the TD team set another), it comes back to the proposer as well. Taken over, it is
// that director's to run, and it still needs a SECOND director to approve publishing (decision 51):
// the one who took it over cannot. While it waits nothing in it can change, so what a director
// reads is what they take over. The proposer can ask that the maps and/or the format stay as
// proposed; only they (or a site admin, with a reason) can lift that afterwards.
//   t.proposal = { by, byName, at, state: 'draft' | 'proposed' | 'taken', proposedAt,
//     lockMaps, lockFormat (1 = the TD may not change them), keep (1 = the proposer stays an
//     organizer after the takeover), note (to the TD team), takenBy, takenByName, takenAt,
//     takeNote, prevOrganizers, last: { act, by, byName, at, reason }, history: [...] }
const PROPOSALS_ON = FAF_OAUTH_ON;
const PROPOSAL_DAYS = 28;
const PROPOSAL_MAX_OPEN = 5;
// what a proposal waiting for the TD team still accepts (everything else changes it)
const PROPOSAL_OPEN_SUBS = ['proposal_withdraw', 'proposal_take', 'proposal_decline', 'news_read', 'check_rating', 'rating_lookup', 'faf_lookup', 'check_renames'];
// what the proposer's locks cover once a TD runs it: the settings, not running the event
const PROPOSAL_MAP_SUBS = ['map_save', 'map_delete', 'map_secret', 'pool_save', 'pool_delete', 'pool_assign', 'copy_maps', 'pool_copy_sequence', 'set_maps', 'fveto_config'];
const PROPOSAL_FORMAT_SUBS = ['edit_format', 'set_plan_round_bo', 'set_round_bo', 'set_match_bo', 'third_place', 'playoff_setup', 'set_stop_at'];
function proposalDays() {
  const d = parseInt(db.proposalCfg && db.proposalCfg.days, 10);
  return (d >= 7 && d <= 90) ? d : PROPOSAL_DAYS;
}
function proposalDeadline(t) {
  const p = t && t.proposal;
  return (p && p.state === 'proposed') ? (Number(p.proposedAt) || 0) + proposalDays() * 86400000 : null;
}
function isProposer(t, req) {
  const sess = currentSession(req);
  return !!(t && t.proposal && sess && sess.fafId && String(sess.fafId) === String(t.proposal.by));
}
function propWho(req) {
  const sess = currentSession(req);
  return (sess && sess.fafId) ? { by: sess.fafId, byName: sess.fafName || ('FAF ' + sess.fafId) } : { by: null, byName: 'System' };
}
function propHistory(t, act, who, reason, at) {
  const p = t.proposal;
  p.history = Array.isArray(p.history) ? p.history : [];
  p.history.push({ act, by: who.by, byName: who.byName, at: at || Date.now(), reason: reason || '' });
  if (p.history.length > 30) p.history = p.history.slice(-30);
}
// Proposals nobody took over in time go back to their proposer. No timer, like scheduled
// publishing: applied whenever tournaments are listed or opened.
function sweepProposals() {
  if (!PROPOSALS_ON) return false;
  const now = Date.now();
  let changed = false;
  for (const t of Object.values(db.tournaments)) {
    const p = t.proposal;
    if (!p || p.state !== 'proposed' || t.archived) continue;
    const until = proposalDeadline(t);
    if (until === null || now < until) continue;
    const reason = 'no tournament director took it over within ' + proposalDays() + ' days';
    p.state = 'draft';
    p.last = { act: 'timeout', by: null, byName: 'System', at: until, reason };
    propHistory(t, 'timeout', { by: null, byName: 'System' }, reason, until);
    audit(null, 'proposal_timeout', { tournamentId: t.id, tournamentName: t.name, actor: { kind: 'system', fafId: null, name: 'Timeout' },
      detail: 'back to ' + p.byName + ': ' + reason });
    changed = true;
  }
  if (changed) saveDB();
  return changed;
}
// Why the proposer's lock refuses this change, or null. Binds everyone but the proposer.
function proposalLockRefusal(t, req, area) {
  const p = t && t.proposal;
  if (!p || p.state !== 'taken') return null;
  if (area === 'maps' ? !p.lockMaps : !p.lockFormat) return null;
  if (isProposer(t, req)) return null;
  return area === 'maps'
    ? p.byName + ' proposed this tournament and asked that its maps, map pools and vetoes stay as proposed. Only they can lift that (Proposal box above the tabs), or a site admin.'
    : p.byName + ' proposed this tournament and asked that its format stay as proposed: bracket type, team size, match lengths, divisions, 3rd place, the playoff and early-end settings. Only they can lift that (Proposal box above the tabs), or a site admin.';
}
// The start dialog's lengths, from the plan, for a format the proposer locked: the same defaults
// the dialog offers, so the bracket that starts is the one that was proposed.
function planStartConfig(t) {
  const n = (t.teams || []).length;
  const p = t.plan || {};
  const divs = divisionsOn(t) ? t.divisions : 0;
  const R = log2i(nextPow2(divs ? largestDivision(t, divs) : n));
  const per = !!t.perRoundBo;
  const at = (list, i, fb) => (per && Array.isArray(list) && list[i] != null) ? list[i] : fb;
  // a qualifying bracket before playoffs (decision 84): its rounds, all at the early lengths, and the playoffs
  if ((t.bracketType === 'single' || t.bracketType === 'double') && p.stage2 && !divs) {
    const ex = cleanElimExtras(p, null);
    const sh = stageOneShape(nextPow2(n), t.bracketType === 'double', ex.s2CutTo);
    const c = Object.assign({}, ex);
    if (t.bracketType === 'single') {
      c.rounds = [];
      for (let r = 1; r <= sh.wbRounds; r++) c.rounds.push(at(p.roundsList, r - 1, p.early || 3));
    } else {
      c.wb = []; c.lb = [];
      for (let r = 1; r <= sh.wbRounds; r++) c.wb.push(at(p.wbList, r - 1, p.wb || 3));
      for (let q = 1; q <= sh.lbRounds; q++) c.lb.push(at(p.lbList, q - 1, p.lb || 3));
    }
    return c;
  }
  if (t.bracketType === 'single') {
    const rounds = [];
    for (let r = 1; r <= R; r++) rounds.push(at(p.roundsList, r - 1, r === R ? (p.final || 5) : r === R - 1 ? (p.semi || 3) : (p.early || 3)));
    return { rounds, thirdPlace: p.thirdPlace ? 1 : 0 };
  }
  if (t.bracketType === 'double') {
    const wb = [], lb = [];
    const lbR = 2 * R - 2;
    for (let r = 1; r <= R; r++) wb.push(at(p.wbList, r - 1, r === R ? (p.wbFinal || 3) : (p.wb || 3)));
    for (let q = 1; q <= lbR; q++) lb.push(at(p.lbList, q - 1, q === lbR ? (p.lbFinal || 3) : (p.lb || 3)));
    return { wb, lb, gf: p.gf || 5, lbHandicap: (t.plan && !t.plan.lbHandicap) ? 0 : 1 };
  }
  const cutsOn = !!(p.winCut || p.lossCut);
  const c = { rounds: cleanSwissRounds(p.rounds) || Math.max(1, R), bo: p.bo === 1 ? 1 : 3, final: p.stage2 ? 0 : (p.final === 0 ? 0 : 1), finalBo: p.finalBo || 5, fast: cutsOn ? 0 : (p.fast ? 1 : 0) };
  if (cutsOn) { c.winCut = p.winCut; c.lossCut = p.lossCut; c.decidingBo = parseInt(p.decidingBo, 10) || 0; }
  if (p.stage2) {
    c.stage2 = 1; c.s2CutTo = parseInt(p.s2CutTo, 10) || 8; c.s2Type = p.s2Type || 'single';
    c.s2Bo = parseInt(p.s2Bo, 10) || 3; c.s2Final = parseInt(p.s2Final, 10) || 5; c.s2Gf = parseInt(p.s2Gf, 10) || 5; c.s2Third = p.s2Third ? 1 : 0;
  }
  return c;
}
// Open proposals (a draft or waiting) of one account, for the limit.
function openProposalsOf(fid, states) {
  return Object.values(db.tournaments).filter(t => t.proposal && !t.archived && t.published === false
    && String(t.proposal.by) === String(fid) && (states || ['draft', 'proposed']).indexOf(t.proposal.state) >= 0).length;
}
// For the page: where the proposal stands and what this viewer may do with it. The public only
// gets the credit, once it is published.
function proposalView(t, req, organizer) {
  const p = t.proposal;
  if (!p) return undefined;
  const sess = currentSession(req);
  const fid = sess && sess.fafId;
  const mine = !!(fid && String(fid) === String(p.by));
  const named = namedOrganizer(t, req);
  const approver = PROPOSALS_ON && isApprover(req);
  if (!organizer && !mine && !approver) return (t.published !== false && p.state === 'taken') ? { credit: p.byName } : undefined;
  return {
    state: p.state, byName: p.byName, at: p.at || null, proposedAt: p.proposedAt || null, until: proposalDeadline(t), days: proposalDays(),
    lockMaps: p.lockMaps ? 1 : 0, lockFormat: p.lockFormat ? 1 : 0, keep: p.keep ? 1 : 0, note: p.note || '',
    takenByName: p.takenByName || null, takenAt: p.takenAt || null, takeNote: p.takeNote || '',
    last: p.last ? { act: p.last.act, byName: p.last.byName, at: p.last.at, reason: p.last.reason || '' } : null,
    history: (p.history || []).map(h => ({ act: h.act, byName: h.byName, at: h.at, reason: h.reason || '' })),
    mine: mine ? 1 : 0, organizer: named ? 1 : 0,
    canSubmit: (PROPOSALS_ON && named && p.state === 'draft' && t.published === false) ? 1 : 0,
    canWithdraw: ((named || mine) && p.state === 'proposed') ? 1 : 0,
    canDecide: (approver && p.state === 'proposed' && !mine && !named) ? 1 : 0,
    canDrop: (named && p.state === 'draft' && canHost(req)) ? 1 : 0,
    canRelease: (p.state === 'taken' && t.published === false && t.status === 'signup' && ((organizer && approver) || isSiteAdmin(req))) ? 1 : 0,
    canUnlock: (p.state === 'taken' && (p.lockMaps || p.lockFormat) && (mine || isSiteAdmin(req))) ? 1 : 0,
    // this account closed the "taken over" box for this takeover (decision 79)
    closed: (p.state === 'taken' && fid && ((db.profiles[fid] || {}).closedProps || {})[t.id] === String(p.takenAt)) ? 1 : 0,
    credit: p.byName
  };
}
// One row of the home page list.
function proposalListState(t, ctx) {
  const p = t.proposal;
  const mine = !!(ctx && ctx.fid && String(ctx.fid) === String(p.by));
  const named = !!(ctx && ctx.fid && (t.organizerFafIds || []).indexOf(ctx.fid) >= 0);
  return { s: p.state, by: p.byName, at: p.proposedAt || p.at || 0, until: proposalDeadline(t), taken: p.takenByName || null,
    last: p.last ? { act: p.last.act, at: p.last.at } : null, mine: mine ? 1 : 0,
    can: (p.state === 'proposed' && ctx && (ctx.siteAdmin || ctx.director) && !mine && !named) ? 1 : 0 };
}
// What a director reads before deciding (the console's Proposals tab). Map pools included: a
// proposal is reviewed as a whole, so directors see its maps while it waits.
function proposalSummary(t, fid) {
  const p = t.proposal;
  const mapName = id => { const m = (t.mapDb || []).find(x => x.id === id); return m ? m.name : '?'; };
  const cut = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n) + '...' : s; };
  return {
    id: t.id, name: t.name, by: p.byName, proposedAt: p.proposedAt || null, until: proposalDeadline(t), note: p.note || '',
    lockMaps: p.lockMaps ? 1 : 0, lockFormat: p.lockFormat ? 1 : 0, keep: p.keep ? 1 : 0,
    mine: (fid && (String(fid) === String(p.by) || (t.organizerFafIds || []).indexOf(fid) >= 0)) ? 1 : 0,
    competition: t.competition, teamSize: t.teamSize, formation: t.formation, bracketType: t.bracketType, plan: t.plan || null,
    ffaCfg: t.ffaCfg || null, divisions: t.divisions || 0, divisionNames: t.divisionNames || null, stopAtAlive: t.stopAtAlive || 0,
    pickOpponents: t.pickOpponents ? 1 : 0, pickMode: t.pickMode || null, tiebreak: t.tiebreak || null, seeding: t.seeding,
    eventDate: t.eventDate || null, eventDays: (t.eventDays && t.eventDays.length) ? t.eventDays.slice() : null,
    signupMode: t.signupMode || 'open', requireDiscord: t.requireDiscord ? 1 : 0, maxTeams: t.maxTeams || 0, minTeams: t.minTeams || 0, checkInDeadline: t.checkInDeadline || null,
    ratingType: t.ratingType || 'global', minRating: t.minRating != null ? t.minRating : null, maxRating: t.maxRating != null ? t.maxRating : null,
    maxTeamRating: t.maxTeamRating != null ? t.maxTeamRating : null, ratingCap: t.ratingCap != null ? t.ratingCap : null,
    playerReporting: t.playerReporting === false ? 0 : 1,
    veto: t.veto && t.veto.enabled ? { mode: t.veto.mode || 'upfront', abMode: t.veto.abMode || 'lowerA' } : null,
    fveto: t.fveto && t.fveto.enabled ? { bans: t.fveto.bans, picks: t.fveto.picks } : null,
    maps: (t.mapDb || []).length,
    pools: (t.mapPools || []).map(pl => ({ name: pl.name || 'Pool', bo: pl.bo || 1, published: pl.published ? 1 : 0, maps: (pl.mapIds || []).map(mapName) })),
    mods: cut(t.mods, 300), lobbyOptions: cut(t.lobbyOptions, 600), description: cut(t.description, 900),
    rewards: cut(t.rewards, 400), rewardPlaces: (t.rewardPlaces || []).slice(), rewardCur: t.rewardCur || null,
    prize: (t.prize && t.prize.currency && t.prize.amount != null) ? t.prize : null,
    streams: (t.streams || []).length
  };
}
// The console's Proposals tab: what waits (oldest first), and what was decided lately.
function proposalQueue(req) {
  sweepProposals();
  const sess = currentSession(req);
  const fid = (sess && sess.fafId) || null;
  const pending = [], recent = [];
  const since = Date.now() - 60 * 86400000;
  for (const t of Object.values(db.tournaments)) {
    const p = t.proposal;
    if (!p || t.archived) continue;
    if (p.state === 'proposed') pending.push(proposalSummary(t, fid));
    for (const h of (p.history || [])) {
      if (h.act === 'proposed' || (h.at || 0) < since) continue;
      recent.push({ id: t.id, name: t.name, act: h.act, byName: h.byName, at: h.at, reason: h.reason || '', proposer: p.byName });
    }
  }
  pending.sort((a, b) => (a.proposedAt || 0) - (b.proposedAt || 0));
  recent.sort((a, b) => b.at - a.at);
  return { pending, recent: recent.slice(0, 40), days: proposalDays(), daysDefault: PROPOSAL_DAYS };
}
// Proposals this TD could decide on now (for the bar at the top).
function proposalsFor(req) {
  if (!PROPOSALS_ON || !isApprover(req)) return [];
  const sess = currentSession(req);
  const fid = sess && sess.fafId;
  return Object.values(db.tournaments).filter(t => t.proposal && t.proposal.state === 'proposed' && !t.archived
    && String(t.proposal.by) !== String(fid) && (t.organizerFafIds || []).indexOf(fid) < 0);
}

// Scheduled publishing: a draft can carry publishAt (UTC ISO). There is no background timer in
// this app, so we sweep lazily whenever tournaments are listed or opened — that covers every way
// a tournament can become visible. Returns true if anything changed (caller saves).
function sweepScheduledPublishes() {
  const now = Date.now();
  let changed = false;
  // stamp finish times we haven't recorded yet (also backfills tournaments finished before this
  // existed - they simply start their two days from now)
  for (const t of Object.values(db.tournaments || {})) if (noteFinished(t)) changed = true;
  for (const t of Object.values(db.tournaments || {})) {
    if (t.published !== false || !t.publishAt) continue;
    const at = new Date(t.publishAt).getTime();
    if (!isNaN(at) && now >= at) {
      // With approvals, only a schedule a second account approved fires, and only for the content
      // that was approved. A schedule set before approvals existed waits for a request.
      const ap = t.publishApproval;
      if (APPROVALS_ON && (!ap || ap.publishAt !== t.publishAt || ap.fp !== contentFp(t))) continue;
      t.published = true;
      t.publishedAt = new Date(now).toISOString();
      t.publishAt = null;
      changed = true;
      audit(null, 'tournament_published', {
        tournamentId: t.id, tournamentName: t.name,
        actor: { kind: 'system', fafId: null, name: 'Scheduled' },
        detail: APPROVALS_ON ? 'on schedule, approved by ' + ap.byName + ' (requested by ' + ap.reqByName + ')' : 'auto-published on schedule'
      });
    }
  }
  if (changed) saveDB();
  return changed;
}
// Site admin: a FAF account linked as site admin. The ADMIN_PASSWORD (GADMIN) is no longer an
// identity of its own — it is only a bootstrap that links the CURRENT logged-in account (see
// the /api/siteadmin link endpoint). So every site-admin check is now session-based.
// Is this account ON the site-admin list? This is the raw fact, and it is what the stand-down
// toggle itself checks - otherwise standing down would lock you out of standing back up.
function isSiteAdminAccount(req) {
  const sess = currentSession(req);
  return !!(sess && sess.fafId && db.siteAdmins && db.siteAdmins[sess.fafId]);
}
// Has this site admin voluntarily switched their powers off? Site admins compete in tournaments
// too, and seeing every unpublished map pool is an advantage they cannot un-see. The toggle lets
// them put the powers down and pick them back up whenever they like. Stored on the account, not
// in the browser, so it holds across devices AND so it is the SERVER that stops honouring the
// powers - a client-side flag would only hide the buttons, which is not the same thing.
function siteAdminStoodDown(req) {
  const sess = currentSession(req);
  if (!sess || !sess.fafId) return false;
  const rec = db.siteAdmins && db.siteAdmins[sess.fafId];
  return !!(rec && rec.standDown);
}
// The effective answer, and the ONE thing every permission check in the app asks.
function isSiteAdmin(req) {
  if (!isSiteAdminAccount(req)) return false;
  return !siteAdminStoodDown(req);
}
// Global tournament directors: organizer rights on every OFFICIAL tournament.
function isDirector(req) {
  const sess = currentSession(req);
  return !!(sess && sess.fafId && db.directors && db.directors[sess.fafId]);
}
// Who may see a tournament that has not been published yet. A draft is invisible in every
// listing, which is why a global tournament director had to be added as an organizer of an
// official event before they could even FIND it - they always had the rights (see isOrganizer
// below), just no way to reach the page. Directors get OFFICIAL tournaments only: a community
// organizer's draft stays private to them.
// Resolve the viewer once per request with draftViewerCtx and pass it in - these run inside
// filters over every tournament in the database, and currentSession() re-parses cookies.
function draftViewerCtx(req) {
  const sess = currentSession(req);
  return {
    fid: (sess && sess.fafId) || null,
    siteAdmin: isSiteAdmin(req),
    director: isDirector(req)
  };
}
// Organizer RIGHTS from a precomputed ctx. Mirrors isOrganizer(t, req) exactly - a director
// counts on OFFICIAL tournaments only - without re-resolving the session, so it is safe inside a
// filter or map over every tournament. Keep the two in step if either changes.
function ctxCanManage(t, ctx) {
  if (!t || !ctx) return false;
  if (ctx.siteAdmin) return true;
  if (ctx.director && isOfficial(t)) return true;
  return !!(ctx.fid && Array.isArray(t.organizerFafIds) && t.organizerFafIds.indexOf(ctx.fid) >= 0);
}
// Draft VISIBILITY, which is deliberately WIDER than rights: a global tournament director can
// see every draft on the site, community ones included, so they can keep an eye on what is being
// prepared. On a community draft they get a plain viewer's page - no Admin tab, no Log, no
// secrets, no mutations - because isOrganizer() still says no. Look, don't touch.
function canSeeDraft(t, ctx) {
  if (!t || !ctx) return false;
  // proposals (decision 59): the proposer keeps seeing theirs after handing it over, and one not
  // sent to the TD team yet is the proposer's own business, not a director's
  if (t.proposal && ctx.fid && String(t.proposal.by) === String(ctx.fid)) return true;
  if (t.proposal && t.proposal.state === 'draft' && !ctxCanManage(t, ctx)) return false;
  if (ctx.director) return true;          // any category, view only unless also official
  return ctxCanManage(t, ctx);
}
// Should this tournament appear in a listing for this viewer at all?
function listVisible(t, ctx) { return t.published !== false || canSeeDraft(t, ctx); }
// The viewer's own part in a tournament, for the home page tags and "My tournaments": a NAMED
// organizer (a director's rights over every official event do not make it theirs), a player
// whose signup counts (a pending request does not), or a caster. Null when none applies.
// A draft as it stands, minus what changes without anyone editing it (its chats and log), to tell
// whether a request changed it (decision 126).
function draftShape(t) {
  try { return JSON.stringify(t, (k, v) => (k === 'chat' || k === 'chatReads' || k === 'chatPings' || k === 'log' || k === 'editedAt') ? undefined : v); }
  catch (e) { return ''; }
}
// The names of a tournament's organizers, as its Admin tab names them.
function organizerNamesOf(t) {
  const names = t.organizerNames || {};
  return (t.organizerFafIds || []).map(fid => {
    const viaPlayer = (t.players || []).find(p => p.fafId === fid);
    return names[fid] || (t.organizerFafIds[0] === fid && t.createdByName) || (viaPlayer && viaPlayer.name)
      || (db.hostAllowed[fid] && db.hostAllowed[fid].name) || ('FAF ' + fid);
  });
}
function viewerRolesIn(t, ctx) {
  const fid = ctx && ctx.fid;
  if (!fid || !t) return null;
  const r = {};
  if (Array.isArray(t.organizerFafIds) && t.organizerFafIds.indexOf(fid) >= 0) r.org = 1;
  if ((t.players || []).some(p => p.fafId === fid && !p.pending)) r.player = 1;
  if (Array.isArray(t.casterFafIds) && t.casterFafIds.indexOf(fid) >= 0) r.caster = 1;
  return Object.keys(r).length ? r : null;
}

function isOrganizer(t, req) {
  const sess = currentSession(req);
  if (sess && Array.isArray(t.organizerFafIds) && sess.fafId && t.organizerFafIds.indexOf(sess.fafId) >= 0) return true;
  if (isOfficial(t) && isDirector(req)) return true;   // global TD over all official tournaments
  return false;
}
// Active tournament ban for a FAF id (expired bans return null). Blocks official tournaments only.
// ---------- bans ----------
// Three scopes, one record shape: { name, reason, expires, at, by }.
//   global      db.tourneyBans      - OFFICIAL tournaments only, set by site admins / directors
//   series      series.bans         - every tournament in that series, set by its managers
//   tournament  t.bans              - one tournament, set by its organizers
// An expiry of null means "no expiry"; an expired record simply stops applying, it is not deleted,
// so the history of who banned whom and why survives.
function banActive(rec) {
  if (!rec) return null;
  if (rec.expires && Date.now() > new Date(rec.expires).getTime()) return null;
  return rec;
}
// Build/merge one ban record. Keeps the original `at` so "banned since" doesn't reset on an edit.
function makeBanRecord(prev, fafId, name, reason, expires, byName) {
  return {
    name: cleanName(name, 60) || (prev && prev.name) || ('FAF ' + fafId),
    reason: cleanName(reason, 300) || (prev && prev.reason) || '',
    expires: expires || null,
    at: (prev && prev.at) || Date.now(),
    by: byName || (prev && prev.by) || ''
  };
}
function banListOf(store) {
  return Object.keys(store || {}).map(fid => ({
    fafId: fid,
    name: (store[fid].name) || fid,
    reason: store[fid].reason || '',
    expires: store[fid].expires || null,
    at: store[fid].at || 0,
    by: store[fid].by || '',
    expired: banActive(store[fid]) ? 0 : 1
  })).sort((x, y) => y.at - x.at);
}
function parseBanExpiry(v) {
  if (!v) return { ok: true, value: null };
  const d = new Date(v);
  if (isNaN(d.getTime())) return { ok: false };
  return { ok: true, value: d.toISOString() };
}

function activeBan(fafId) {
  if (!fafId || !db.tourneyBans) return null;
  return banActive(db.tourneyBans[fafId]);
}
function seriesOf(t) { return (t && t.seriesId && db.series) ? (db.series[t.seriesId] || null) : null; }
function activeSeriesBan(t, fafId) {
  const ser = seriesOf(t);
  return (ser && fafId) ? banActive(ser.bans && ser.bans[fafId]) : null;
}
function activeTourneyBan(t, fafId) {
  return (t && fafId) ? banActive(t.bans && t.bans[fafId]) : null;
}

// THE gate. Every way into a tournament asks this and nothing re-derives it: self-signup, the
// late-signup link, an organizer adding by FAF name, and an organizer inviting. Checked widest
// scope first so the message names the broadest reason they are out.
// Returns { scope, ban } or null.
function findEntryBan(t, fafId) {
  if (!t || !fafId) return null;
  if (isOfficial(t)) { const g = activeBan(fafId); if (g) return { scope: 'global', ban: g }; }
  const s = activeSeriesBan(t, fafId); if (s) return { scope: 'series', ban: s };
  const l = activeTourneyBan(t, fafId); if (l) return { scope: 'tournament', ban: l };
  return null;
}
function banUntilText(ban) {
  return ban.expires ? ' Expires on: ' + new Date(ban.expires).toISOString().slice(0, 10) + '.' : ' This ban has no expiry date.';
}
// Phrased for the banned person themselves.
function banRefusalSelf(hit, t) {
  const ser = seriesOf(t);
  if (hit.scope === 'global') {
    return 'You are currently banned from official FAF tournaments.' + banUntilText(hit.ban) +
      ' For more information regarding your ban please contact the TD team.';
  }
  if (hit.scope === 'series') {
    return 'You are currently banned from the "' + ((ser && ser.name) || 'this') + '" series.' + banUntilText(hit.ban) +
      (hit.ban.reason ? ' Reason: ' + hit.ban.reason + '.' : '') + ' Contact the organizers if you think this is wrong.';
  }
  return 'You are currently banned from this tournament.' + banUntilText(hit.ban) +
    (hit.ban.reason ? ' Reason: ' + hit.ban.reason + '.' : '') + ' Contact the organizers if you think this is wrong.';
}
// Phrased for an organizer trying to add or invite that person. Deliberately tells them how to
// undo it rather than silently letting the add through - a ban nobody can see overriding is worse
// than one with a clear escape hatch.
function banRefusalOrganizer(hit, t, who) {
  const ser = seriesOf(t);
  const until = hit.ban.expires ? ' (until ' + new Date(hit.ban.expires).toISOString().slice(0, 10) + ')' : ' (no expiry)';
  const reason = hit.ban.reason ? ' Reason: ' + hit.ban.reason + '.' : '';
  if (hit.scope === 'global') {
    return who + ' is banned from official tournaments' + until + '.' + reason + ' Only a site admin or tournament director can lift that.';
  }
  if (hit.scope === 'series') {
    return who + ' is banned from the "' + ((ser && ser.name) || 'this') + '" series' + until + '.' + reason + ' Lift the series ban first, on the series page.';
  }
  return who + ' is banned from this tournament' + until + '.' + reason + ' Lift the ban first, under Admin tab \u2192 People.';
}
// Combined check most mutating endpoints use: site-admin token OR a logged-in authorized organizer.
// ---------- map access is NARROWER than organizer rights ----------
// A global tournament director has organizer rights on every official tournament (isOrganizer
// returns true for them), but they also COMPETE in those tournaments. Seeing an unpublished map
// pool before it goes public is a real competitive advantage, and nobody agreed to give it to
// them by making them a director. So map prep is gated separately:
//
//   named organizer of THIS tournament  - yes (they built it)
//   organizer share-link token          - yes (same thing, via the link)
//   caster                              - yes to VIEW only; they do not compete, and the role
//                                         exists to see everything (they cannot edit anything)
//   site admin                          - yes, because a broken pool has to be diagnosable
//   global tournament director          - NO, unless they are also a named organizer here
//
// Every map read and every map write goes through these two helpers. If you add a map surface,
// add it here rather than reaching for canOrganize.
function namedOrganizer(t, req) {
  const sess = currentSession(req);
  return !!(sess && sess.fafId && Array.isArray(t.organizerFafIds) && t.organizerFafIds.indexOf(sess.fafId) >= 0);
}
// May this viewer CHANGE the maps and pools?
function canManageMaps(t, req, body) {
  const tok = body && body.admin;
  if (isSiteAdmin(req)) return true;
  if (namedOrganizer(t, req)) return true;
  // the legacy token only counts with FAF login off - see adminTokenGrants
  if (adminTokenGrants(t, tok)) return true;
  return false;
}
// May this viewer SEE the map prep (unpublished maps, unpublished pools)?
function canSeeMapPrep(t, tok, req) {
  if (canManageMaps(t, req, { admin: tok })) return true;
  // a proposal waiting for the TD team is read as a whole, maps included (decision 59)
  if (t.proposal && t.proposal.state === 'proposed' && PROPOSALS_ON && isApprover(req)) return true;
  return isCaster(t, req);
}

function canOrganize(t, req, body) {
  if (isAdmin(t, body && body.admin, req)) return true;   // site admin, or organizer token (logged in)
  if (isOrganizer(t, req)) return true;              // logged-in claimed organizer
  return false;
}
// ---------- site-admin access requests (hosting / editor / importer / caster) ----------
// The four queues share a shape ({ id, fafId, fafName, status }) and one console tab, so
// alerts treat them as a single stream. Returns only requests still awaiting a decision.
function pendingAccessRequests() {
  const out = [];
  const groups = [['hosting', db.hostRequests], ['editor', db.editorRequests], ['importer', db.importerRequests], ['caster', db.casterRequests]];
  for (const g of groups) {
    for (const r of (g[1] || [])) {
      if (r && r.status === 'pending') out.push({ id: r.id, kind: g[0], name: r.fafName || '' });
    }
  }
  return out;
}

// A pool can be scheduled to reveal itself (e.g. maps go public the morning of the event). There
// is no background timer, mirroring how tournament scheduled publishing works: the sweep runs
// whenever the tournament is read, which covers every way a pool becomes visible.
function sweepPoolPublishes(t) {
  if (!t || !Array.isArray(t.mapPools)) return false;
  const now = Date.now();
  let changed = false;
  for (const pool of t.mapPools) {
    if (pool.published || !pool.publishAt) continue;
    const at = new Date(pool.publishAt).getTime();
    if (isNaN(at) || now < at) continue;
    pool.published = 1;
    pool.publishAt = null;
    // Same rule as a manual publish: a visible pool's maps must be visible too.
    for (const id of (pool.mapIds || [])) { const mp = mapById(t, id); if (mp && !mp.published) mp.published = true; }
    tpush(t, 'Scheduled', 'pool "' + pool.name + '" published on schedule');
    changed = true;
  }
  return changed;
}

// ---------- structured map spec ----------
// Spawn layout as data rather than free text, so it renders consistently and can be filtered on
// later. Everything is optional: an unset field is simply omitted when the description is shown,
// which is why empty arrays are stored as empty rather than as a literal "none".
const MAP_SPAWN_MAX = 16;
const MAP_SIZES = ['5x5', '10x10', '20x20', '40x40', '81x81'];
function cleanSpawnList(v) {
  if (!Array.isArray(v)) return [];
  const seen = {}, out = [];
  for (const x of v) {
    const n = parseInt(x, 10);
    if (!isFinite(n) || n < 1 || n > MAP_SPAWN_MAX || seen[n]) continue;
    seen[n] = 1; out.push(n);
  }
  return out.sort((a, b) => a - b);
}
function cleanMapSpec(v) {
  if (!v || typeof v !== 'object') return null;
  const spec = {
    t1: cleanSpawnList(v.t1),
    t2: cleanSpawnList(v.t2),
    closed: cleanSpawnList(v.closed),
    closedMex: cleanSpawnList(v.closedMex),
    size: MAP_SIZES.indexOf(String(v.size || '')) >= 0 ? String(v.size) : ''
  };
  // Nothing set at all -> store null rather than an object of empties.
  if (!spec.t1.length && !spec.t2.length && !spec.closed.length && !spec.closedMex.length && !spec.size) return null;
  return spec;
}

// ---------- map database ----------
// Each map: { id, name, image (filename in MAP_IMG_DIR or null), description, published }
// map ids -> display objects (for serialization); unknown ids are dropped
// what maps can appear in the veto pool / round pools: published ones (organizers see all)
// validate + persist an uploaded base64 image, return the stored filename (or throw)
const IMG_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp' };
function saveMapImage(dataUrl) {
  // accepts a data URL: data:image/png;base64,....
  const m = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('Invalid image data');
  const mime = m[1].toLowerCase();
  const ext = IMG_EXT[mime];
  if (!ext) throw new Error('Only image files are allowed (png, jpg, gif, webp, bmp)');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_IMG_BYTES) throw new Error('Image exceeds 5MB');
  if (buf.length === 0) throw new Error('Empty image');
  const fname = 'map_' + uid(10) + '.' + ext;
  fs.mkdirSync(MAP_IMG_DIR, { recursive: true });
  fs.writeFileSync(path.join(MAP_IMG_DIR, fname), buf);
  return fname;
}
function deleteMapImage(fname) {
  if (!fname) return;
  try { fs.unlinkSync(path.join(MAP_IMG_DIR, path.basename(fname))); } catch (e) {}
}
// Duplicate a stored map image on disk so two tournaments don't share one file (a delete
// in one shouldn't blank the other). Returns the new filename, or null if the source is gone.
function copyMapImageFile(fname) {
  if (!fname) return null;
  const src = path.join(MAP_IMG_DIR, path.basename(fname));
  if (!fs.existsSync(src)) return null;
  const ext = (path.extname(src) || '.png').slice(1);
  const dest = 'map_' + uid(10) + '.' + ext;
  fs.mkdirSync(MAP_IMG_DIR, { recursive: true });
  fs.copyFileSync(src, path.join(MAP_IMG_DIR, dest));
  return dest;
}

// --- description/briefing images (separate directory, see DESC_IMG_DIR) ---
function saveDescImage(dataUrl) {
  const m = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('Invalid image data');
  const mime = m[1].toLowerCase();
  const ext = IMG_EXT[mime];
  if (!ext) throw new Error('Only image files are allowed (png, jpg, gif, webp, bmp)');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_IMG_BYTES) throw new Error('Image exceeds 5MB');
  if (buf.length === 0) throw new Error('Empty image');
  const fname = 'desc_' + uid(10) + '.' + ext;
  fs.mkdirSync(DESC_IMG_DIR, { recursive: true });
  fs.writeFileSync(path.join(DESC_IMG_DIR, fname), buf);
  return fname;
}
function deleteDescImage(fname) {
  if (!fname) return;
  try { fs.unlinkSync(path.join(DESC_IMG_DIR, path.basename(fname))); } catch (e) {}
}

// --- FAQ/Rules article images (separate directory) ---
function saveArticleImage(dataUrl) {
  const m = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('Invalid image data');
  const ext = IMG_EXT[m[1].toLowerCase()];
  if (!ext) throw new Error('Only image files are allowed (png, jpg, gif, webp, bmp)');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_IMG_BYTES) throw new Error('Image exceeds 5MB');
  if (buf.length === 0) throw new Error('Empty image');
  const fname = 'art_' + uid(10) + '.' + ext;
  fs.mkdirSync(ARTICLE_IMG_DIR, { recursive: true });
  fs.writeFileSync(path.join(ARTICLE_IMG_DIR, fname), buf);
  return fname;
}
function deleteArticleImage(fname) {
  if (!fname) return;
  try { fs.unlinkSync(path.join(ARTICLE_IMG_DIR, path.basename(fname))); } catch (e) {}
}

// --- player cards (decision 101, separate directory, see CARD_IMG_DIR) ---
// The picture as uploaded (up to 5MB) and the small copy the page shows in its lists, made in the
// browser (up to 512KB). Their names are random, so a card nobody has been shown cannot be found.
function saveCardImage(dataUrl, maxBytes, small) {
  const m = /^data:([^;]+);base64,(.+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('Invalid image data');
  const ext = IMG_EXT[m[1].toLowerCase()];
  if (!ext) throw new Error('Only image files are allowed (png, jpg, gif, webp, bmp)');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > maxBytes) throw new Error(small ? 'The small copy of the card exceeds 512KB' : 'The card exceeds 5MB');
  if (buf.length === 0) throw new Error('Empty image');
  const fname = 'card_' + uid(12) + (small ? '_s' : '') + '.' + ext;
  fs.mkdirSync(CARD_IMG_DIR, { recursive: true });
  fs.writeFileSync(path.join(CARD_IMG_DIR, fname), buf);
  return fname;
}
function deleteCardImage(fname) {
  if (!fname) return;
  try { fs.unlinkSync(path.join(CARD_IMG_DIR, path.basename(fname))); } catch (e) {}
}
// A card belongs to the PERSON, not the slot: a substitute takes over the slot of the player they
// replace, id and all (replace_player), and must not inherit that player's card. So it is filed
// under the FAF account, or the player id for an entry without one.
function cardKey(p) { return p.fafId ? 'f:' + p.fafId : 'p:' + p.id; }
// What the page gets: null while they are off; organizers always get the cards, everyone else
// once the organizers have shown them. By player id, for the players in the tournament now.
function playerCardsView(t, organizer) {
  const pc = t.playerCards;
  if (!pc || !pc.on) return null;
  const cards = {};
  if (pc.shown || organizer) {
    for (const p of (t.players || [])) {
      const c = !p.pending && pc.cards && pc.cards[cardKey(p)];
      if (c && c.img) cards[p.id] = { img: '/card-images/' + c.img, thumb: '/card-images/' + (c.thumb || c.img) };
    }
  }
  return { on: 1, shown: pc.shown ? 1 : 0, cards };
}

// find the pool object by id
// resolve which pool a match should use: match-specific → round → tournament default (first pool)
// the map ids available for a match's veto (its pool's maps)

// Sanitize an ordered ban/pick step list.

// Veto config: just the on/off switch and when the veto is resolved. The ban/pick ORDER
// lives on each map pool (its length is tied to that pool's size), so pools of different
// sizes can each have their own order even at the same best-of.

// The rating that decides A/B for a team. For team tournaments this is the CAPTAIN's rating,
// not the team average — the captain is the one doing the banning and picking.

// Decide Team A for a match under the tournament's A/B rule. Returns null when the organizer
// must set it by hand ('manual'), which holds the veto until they do.

// The team the logged-in viewer is the CAPTAIN of (matched by FAF identity).
// Rating cap: players keep their true rating in ratingActual; p.rating is the value used
// everywhere (seeding, team sums, A/B, display) and is clamped to t.ratingCap if set. This
// keeps every downstream reader unchanged and lets the cap be changed live.
function cappedRating(t, raw) {
  if (raw == null) return null;
  if (t.ratingCap != null && raw > t.ratingCap) return t.ratingCap;
  return raw;
}
function applyRatingCap(t, p) {
  if (p.ratingActual == null && p.rating != null) p.ratingActual = p.rating;
  if (p.ratingActual != null) p.rating = cappedRating(t, p.ratingActual);
}
function recomputeAllRatings(t) {
  for (const p of (t.players || [])) applyRatingCap(t, p);
}

// Caster access: a FAF account granted read access to everything on this tournament (every chat
// room, hidden maps and pools, all vetoes) with zero organizer powers - no admin tab, no log, no
// mutations. Granted per tournament by its organizers, the same way co-organizers are.
// This replaced a share link (`?streamer=<token>`); access is now bound to an account so the
// desktop client can rely on it and so a leaked URL grants nothing.
function isCaster(t, req) {
  const sess = currentSession(req);
  if (!sess || !sess.fafId) return false;
  return Array.isArray(t.casterFafIds) && t.casterFafIds.indexOf(sess.fafId) >= 0;
}

function teamOfSession(t, req) {
  const sess = currentSession(req);
  if (!sess || !sess.fafId) return null;
  for (const team of t.teams) {
    const cap = playerById(t, team.captainId);
    if (cap && cap.fafId && cap.fafId === sess.fafId) return team;
  }
  return null;
}
// The team a logged-in viewer PLAYS ON (captain or roster member), by FAF identity.
function playerTeamOfSession(t, req) {
  const sess = currentSession(req);
  if (!sess || !sess.fafId) return null;
  const mine = t.players.find(p => p.fafId && p.fafId === sess.fafId);
  if (!mine || !mine.teamId) return null;
  return teamById(t, mine.teamId);
}

// Rebuild the stored per-round Bo arrays from the actual matches, so the format summary and
// later reads reflect per-round edits. Rounds are per-round uniform by design, so the first
// match in each round represents that round's Bo.
function syncPlanFromMatches(t) {
  if (!Array.isArray(t.matches) || !t.matches.length) return;
  // With divisions the largest division carries every round length (the smaller ones play the
  // tail of the same list), so the plan is read from it.
  let ms = t.matches;
  if (divisionsOn(t)) {
    let best = 0, bestR = -1;
    for (let d = 1; d <= t.divisions; d++) {
      const R = t.matches.filter(x => x.bracket === 'wb' && (x.division || 0) === d).reduce((a, x) => Math.max(a, x.round || 0), 0);
      if (R > bestR) { bestR = R; best = d; }
    }
    ms = t.matches.filter(x => (x.division || 0) === best);
  }
  const firstBo = (bracket, round) => {
    const any = ms.find(x => x.bracket === bracket && x.round === round);
    return any ? any.bo : null;
  };
  const roundsOf = (bracket) => {
    const rs = [...new Set(ms.filter(x => x.bracket === bracket).map(x => x.round))].sort((a, b) => a - b);
    return rs.map(r => firstBo(bracket, r)).filter(v => v != null);
  };
  t.plan = t.plan || {};
  // with a qualifying bracket (decision 84) the plan's lists are its rounds; the playoffs keep theirs
  // on t.stage2
  const staged = elimStaged(t);
  if (t.bracketType === 'single') {
    t.plan.roundsList = roundsOf(staged ? 'qw' : 'wb');
  } else if (t.bracketType === 'double') {
    t.plan.wbList = roundsOf(staged ? 'qw' : 'wb');
    t.plan.lbList = roundsOf(staged ? 'ql' : 'lb');
    const gf = staged ? null : ms.find(x => x.bracket === 'gf');
    if (gf) t.plan.gf = gf.bo;
  }
}

// With divisions every label says which division it is in: "Prince Round 2 Match 1".
function matchLabel(t, m) {
  if (!m) return '';
  const core = matchLabelCore(t, m);
  return (m.division && divisionsOn(t)) ? divisionName(t, m.division) + ' ' + core : core;
}
// A round's name from its key, for the log: "d1:wb:2" -> "Prince WB Round 2" (decision 83).
function roundKeyText(t, key) {
  const mm = /^(?:d([1-4]):)?([a-z0-9]+):(\d+)$/.exec(key);
  if (!mm) return key;
  return matchLabel(t, { bracket: mm[2], round: +mm[3], index: 0, division: mm[1] ? +mm[1] : 0 }).replace(/ (Match|Lobby) 1$/, '');
}
function matchLabelCore(t, m) {
  if (!m) return '';
  // A two-stage tournament is Swiss on top of a real bracket, so its bracket matches are
  // labelled like a bracket, not like a swiss final.
  const twoStage = !!(t.stage2 && t.stage2.cutTo && (t.bracketType === 'swiss' || t.stage2.elim));
  // the qualifying bracket before playoffs (decision 84)
  if (m.bracket === 'qw' || m.bracket === 'ql') {
    const qp = m.bracket === 'ql' ? 'LB ' : (t.bracketType === 'double' ? 'WB ' : '');
    return 'Qualifying ' + qp + 'Round ' + m.round + ' Match ' + (m.index + 1);
  }
  if (m.bracket === 'gf') {
    if (twoStage) return t.stage2.type === 'double' ? 'Grand Final' : 'Final';
    return t.bracketType === 'swiss' ? 'Final' : 'Grand Final';
  }
  if (m.bracket === 'sw') return 'Round ' + m.round + ' Match ' + (m.index + 1);
  // a decider for the Swiss final (decision 80): "Decider", "Decider 2", "Decider Match 2"
  if (m.bracket === 'dc') {
    const several = (t.matches || []).filter(x => x.bracket === 'dc' && x.round === m.round && (x.division || 0) === (m.division || 0)).length > 1;
    return 'Decider' + (m.round > 1 ? ' ' + m.round : '') + (several ? ' Match ' + (m.index + 1) : '');
  }
  if (m.bracket === 'ffa') return 'Round ' + m.round + ' Lobby ' + (m.index + 1);
  if (m.bracket === '3p') return twoStage ? 'Playoffs 3rd place match' : '3rd place match';
  if (twoStage) {
    const deepest = Math.max.apply(null, t.matches.filter(x => x.bracket === m.bracket).map(x => x.round).concat([0]));
    const pre = m.bracket === 'lb' ? 'LB ' : (t.stage2.type === 'double' ? 'WB ' : '');
    if (m.bracket !== 'lb' && m.round === deepest && t.stage2.type === 'single') return 'Playoffs Final';
    return 'Playoffs ' + pre + 'Round ' + m.round + ' Match ' + (m.index + 1);
  }
  const p = m.bracket === 'lb' ? 'LB ' : (t.bracketType === 'double' ? 'WB ' : '');
  return p + 'Round ' + m.round + ' Match ' + (m.index + 1);
}

// ---------- tournament chat ----------
// Rooms: 'global' (everyone in the tournament + organizer) and 'match:<id>' (the two
// participating teams' members + organizer). Rooms are created lazily. A match room becomes
// reachable for a team as soon as that team is slotted into the match, so advancing to a
// new match (e.g. dropping to losers') adds its chat automatically.
const CHAT_MAX = 500;      // messages kept per room
// A player's message is cut at 500 characters. An organizer's is not cut (decision 128, Nuggets:
// "Organizers should not have a chat length limit"), and neither is a message from Discord ("All
// discord messages should be displayed in full"). CHAT_ORG_MAX only guards against a runaway paste:
// a request carries at most 200 KB.
const CHAT_MSG_LEN = 500;
const CHAT_ORG_MAX = 40000;

function chatMuted(t, fafId) {
  return !!(t.chatMutes && fafId && t.chatMutes[fafId]);
}
// Which teams a logged-in viewer plays on / captains (by FAF identity).
function viewerTeamIds(t, req) {
  const sess = currentSession(req);
  if (!sess || !sess.fafId) return [];
  const ids = [];
  for (const tm of (t.teams || [])) {
    if ((tm.playerIds || []).some(pid => { const p = playerById(t, pid); return p && p.fafId === sess.fafId; })) ids.push(tm.id);
    else if (tm.captainId) { const c = playerById(t, tm.captainId); if (c && c.fafId === sess.fafId) ids.push(tm.id); }
  }
  return ids;
}
// Two private rooms:
//   `captains` - organizers, casters and team captains. Coordinating a round without fifty
//                players joining in.
//   `staff`    - organizers and casters ONLY. For decisions the captains shouldn't be in on.
// In a 1v1 tournament every entrant is their own captain, so `captains` is effectively everyone
// there; `staff` stays genuinely private either way.
function isTournamentStaff(t, req, token) {
  if (isAdmin(t, token, req) || isOrganizer(t, req)) return true;
  return isCaster(t, req);
}
function isCaptainsRoomMember(t, req, token) {
  if (isTournamentStaff(t, req, token)) return true;
  const sess = currentSession(req);
  if (!sess || !sess.fafId) return false;
  return (t.teams || []).some(tm => {
    if (!tm.captainId) return false;
    const c = playerById(t, tm.captainId);
    return !!(c && c.fafId === sess.fafId);
  });
}

// Can this request read/write the given room? organizer => everything.
function chatAccess(t, req, room, token) {
  if (isAdmin(t, token, req) || isOrganizer(t, req)) return true;
  if (room === 'captains') return isCaptainsRoomMember(t, req, token);
  if (room === 'staff') return isTournamentStaff(t, req, token);
  if (isCaster(t, req)) return room === 'global' || (room.indexOf('match:') === 0 && !!matchById(t, room.slice(6)));
  const sess = currentSession(req);
  if (!sess || !sess.fafId) return false;
  // must be a participant of the tournament at all
  const signedUp = (t.players || []).some(p => p.fafId === sess.fafId);
  if (room === 'global') return signedUp;
  if (room.indexOf('match:') === 0) {
    const m = matchById(t, room.slice(6));
    if (!m) return false;
    const mine = viewerTeamIds(t, req);
    return mine.indexOf(m.team1) >= 0 || mine.indexOf(m.team2) >= 0;
  }
  return false;
}
// The roll for Team A / Team B (decision 116): 1-100 at random. TEST_ROLLS (comma-separated) is for
// the tests only: those numbers are used first, in turn.
const TEST_ROLLS = String(process.env.TEST_ROLLS || '').split(',').map(x => parseInt(x, 10)).filter(x => x >= 1 && x <= 100);
function vetoRollNumber() { return TEST_ROLLS.length ? TEST_ROLLS.shift() : 1 + Math.floor(Math.random() * 100); }
// A line from the site in a chat, like a !roll (decision 116: the rolls for Team A / Team B). It
// counts as unread for everyone but `fafId` (the one who rolled).
function chatSysPush(t, room, text, fafId) {
  t.chat = t.chat || {};
  t.chat[room] = t.chat[room] || [];
  t.chat[room].push({ id: uid(8), at: now(), fafId: fafId || null, who: 'FAF Tournaments', sys: 1, text: String(text || '').slice(0, CHAT_MSG_LEN) });
  if (t.chat[room].length > CHAT_MAX) t.chat[room] = t.chat[room].slice(-CHAT_MAX);
}
// The list of rooms a viewer can see, with labels and unread counts.
function chatRoomsFor(t, req, token) {
  const organizer = isAdmin(t, token, req) || isOrganizer(t, req);
  const streamer = !organizer && isCaster(t, req);
  const rooms = [];
  const store = t.chat || {};
  const rsess = currentSession(req);
  const myPings = (rsess && t.userPings && t.userPings[rsess.fafId]) || {};
  const mySeen = (rsess && t.chatSeen && t.chatSeen[rsess.fafId]) || {};
  // Organizers read every match chat, so the players talking there made a wall of unread markers
  // (decision 115, Nuggets: "Only organizer pings must be checked, not random chats"): for them a
  // match chat counts no unread messages; a ping or an @mention still calls them there, and a
  // match they play in themselves counts as for any player.
  const ownTeams = organizer ? viewerTeamIds(t, req) : [];
  const push = (id, label, done, quiet) => {
    const msgs = (store[id] || []);
    const seen = mySeen[id] || 0;
    // messages since this viewer last opened the room, ignoring their own
    const unread = (rsess && !quiet) ? msgs.filter(mm => mm.at > seen && mm.fafId !== rsess.fafId).length : 0;
    rooms.push({
      id, label, count: msgs.length,
      last: msgs.length ? msgs[msgs.length - 1].at : 0,
      unread: unread,
      ping: (t.chatPings && t.chatPings[id]) ? 1 : 0,   // organizer attention flag
      pingAt: (t.chatPings && t.chatPings[id] && t.chatPings[id].at) || 0,
      mention: myPings[id] ? 1 : 0,                     // this viewer was @mentioned here
      done: done ? 1 : 0                                // match finished (for grouping)
    });
  };
  // global first
  if (organizer || streamer || (currentSession(req) && (t.players || []).some(p => { const sess = currentSession(req); return sess && p.fafId === sess.fafId; }))) {
    push('global', 'Global \u2014 everyone', false);
  }
  // Staff room, straight after Global so it is easy to find. Only listed for people who may use it.
  if (isCaptainsRoomMember(t, req, token)) push('captains', 'Captains \u2014 organizers, casters & captains', false);
  if (isTournamentStaff(t, req, token)) push('staff', 'Staff \u2014 organizers & casters only', false);
  const mine = (organizer || streamer) ? null : viewerTeamIds(t, req);
  for (const m of (t.matches || [])) {
    // a match chat exists only once BOTH sides are known, real teams (not empty, BYE, or an
    // unresolved feeder placeholder) — otherwise the list fills with "? vs ?" rooms.
    const t1 = teamById(t, m.team1), t2 = teamById(t, m.team2);
    if (!t1 || !t2 || m.team1 === 'BYE' || m.team2 === 'BYE') continue;
    const canSee = organizer || streamer || (mine && (mine.indexOf(m.team1) >= 0 || mine.indexOf(m.team2) >= 0));
    if (!canSee) continue;
    const own = ownTeams.indexOf(m.team1) >= 0 || ownTeams.indexOf(m.team2) >= 0;
    push('match:' + m.id, matchLabel(t, m) + ' \u2014 ' + t1.name + ' vs ' + t2.name, m.status === 'done', organizer && !own);
  }
  return rooms;
}

// The player an @name in a chat means: that exact name, else the first whose name starts with it.
// Only players with a FAF account (the ones who can be pinged).
function chatMentionPlayer(t, token) {
  const q = String(token || '').toLowerCase();
  if (!q || q === 'everyone') return null;
  const ps = (t.players || []).filter(p => p.fafId && p.name);
  return ps.find(p => p.name.toLowerCase() === q) || ps.find(p => p.name.toLowerCase().startsWith(q)) || null;
}

// ---------- the Discord chat link (decision 104, lib/discord.js) ----------
// A tournament's global chat linked with a channel or thread in the FAF Discord, both ways. Nuggets:
// "give the TD the option to link the global chat with a specific chat / thread in the faf discord.
// So when someone writes or pings someone in the site, it should also write / ping in discord and
// the other way around"; "For pinging just use the discord name that people entered. If no name is
// entered, just write @Fafname without it being an actual ping"; site admins and directors link it.
//
// What comes from Discord is sealed at rest and kept at most 30 days (decision 105), as Discord's
// developer policy asks of a bot that reads message content:
//   t.discord = {x: sealed {channelId (the channel, or the thread), parentId (where the webhook is),
//     threadId, kind, name, parentName, guildId, lastId (the newest Discord message seen), error?,
//     errorAt?}, at, by, kind}; opened by dcLink(t), written by dcPut(t, L).
//   A message from Discord: {id, at, fafId: null, dch, dcu, dcx: sealed {who, text, m, u, replyTo?},
//     edited?}: dch / dcu are keyed hashes of its id and its author's id, for finding it again.
//   A site message posted there: dcOut, and for 30 days dcmh (keyed hash of its copy's id), dcmx
//     (that id, sealed), dcmAt; or dcFail. A quote of a Discord message: replyTo {id, x: sealed {who, text}, at}.
//   Someone from Discord muted on the site: t.chatMutes['dch:' + hash] = {at, nameX (sealed), dc: 1}.
//   The webhooks: db.discordHooks[hash of the channel id] = {x: sealed {id, token}}; one a site admin
//     added (decision 110): {x: sealed {id, token, ch: the channel id}, admin: 1, by, at}.
// chat_read opens all of it for the page (chatPlainMsg); logs and notes name no channel.
let dcBot = null;
// The keys come from the bot token, which is in the environment only. A new token makes what was
// sealed with the old one unreadable: those copies are deleted, and the link has to be made again.
const DC_KEY = process.env.DISCORD_BOT_TOKEN ? crypto.createHash('sha256').update('faf-tourney:discord-data:v1:' + process.env.DISCORD_BOT_TOKEN).digest() : null;
const DC_HKEY = process.env.DISCORD_BOT_TOKEN ? crypto.createHash('sha256').update('faf-tourney:discord-ids:v1:' + process.env.DISCORD_BOT_TOKEN).digest() : null;
// How long a copy from Discord is kept: under 30 days (the sweep runs every 15 minutes). Tests shorten it.
const DC_KEEP_MS = parseInt(process.env.DISCORD_KEEP_MS, 10) > 0 ? parseInt(process.env.DISCORD_KEEP_MS, 10) : 30 * 86400000 - 3600000;
function dcSeal(s) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', DC_KEY, iv);
  const body = Buffer.concat([c.update(String(s), 'utf8'), c.final()]);
  return 'v1:' + b64url(iv) + ':' + b64url(c.getAuthTag()) + ':' + b64url(body);
}
function dcUnseal(blob) {
  try {
    const p = String(blob || '').split(':');
    if (p.length !== 4 || p[0] !== 'v1' || !DC_KEY) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', DC_KEY, Buffer.from(p[1], 'base64url'));
    d.setAuthTag(Buffer.from(p[2], 'base64url'));
    return Buffer.concat([d.update(Buffer.from(p[3], 'base64url')), d.final()]).toString('utf8');
  } catch (e) { return null; }
}
function dcSealJSON(o) { return dcSeal(JSON.stringify(o)); }
function dcOpenJSON(blob) { const s = dcUnseal(blob); if (s == null) return null; try { return JSON.parse(s); } catch (e) { return null; } }
// a Discord id as stored for finding it again: a keyed hash, not the id
function dcHash(kind, id) { return DC_HKEY ? crypto.createHmac('sha256', DC_HKEY).update(kind + ':' + String(id)).digest('base64url').slice(0, 22) : ''; }
const dcHookStore = {
  get: id => { const h = db.discordHooks[dcHash('c', id)]; const o = h ? dcOpenJSON(h.x) : null; return o && o.token ? { id: o.id, token: o.token } : null; },
  // meta {by, at}: a webhook a Discord admin made, added by a site admin (decision 110)
  set: (id, h, meta) => {
    db.discordHooks[dcHash('c', id)] = meta
      ? { x: dcSealJSON({ id: h.id, token: h.token, ch: String(id) }), admin: 1, by: meta.by || '', at: meta.at || now() }
      : { x: dcSealJSON({ id: h.id, token: h.token }) };
    saveDB();
  },
  drop: id => { delete db.discordHooks[dcHash('c', id)]; saveDB(); },
  // the ones site admins added: [{key, channelId, by, at}]
  added: () => Object.keys(db.discordHooks || {}).map(key => {
    const h = db.discordHooks[key];
    const o = h && h.admin ? dcOpenJSON(h.x) : null;
    return o && o.ch ? { key, channelId: o.ch, by: h.by || '', at: h.at || 0 } : null;
  }).filter(Boolean).sort((a, b) => b.at - a.at)
};
// Site admin -> Discord (decision 110): the bot's state and the webhooks site admins added, each
// with the tournaments whose chat is linked in its channel or the channel's threads.
function dcConsoleView() {
  if (!dcBot) return { set: 0 };
  const st = dcBot.status();
  const links = [];
  for (const t of Object.values(db.tournaments)) {
    const L = t && t.discord ? dcLink(t) : null;
    if (L) links.push({ parentId: L.parentId, name: t.name || t.id, id: t.id });
  }
  return {
    set: 1, state: st.state, error: st.error || '', bot: st.bot || '', guild: st.guild || '', readsAll: st.readsAll ? 1 : 0,
    hooks: dcHookStore.added().map(h => {
      const info = dcBot.channelInfo(h.channelId);
      return { key: h.key, name: info.name, seen: info.seen ? 1 : 0, by: h.by, at: h.at,
        linked: links.filter(l => l.parentId === h.channelId).map(l => ({ id: l.id, name: l.name })) };
    })
  };
}
// The link of t, opened (and remembered while its sealed form is the same); null: none, or unreadable.
const dcLinks = new Map();
function dcLink(t) {
  if (!t || !t.discord || !t.discord.x) return null;
  const c = dcLinks.get(t.id);
  if (c && c.x === t.discord.x) return c.L;
  const L = dcOpenJSON(t.discord.x);
  if (!L) return null;
  L.at = t.discord.at;
  L.by = t.discord.by;
  dcLinks.set(t.id, { x: t.discord.x, L });
  return L;
}
function dcPut(t, L) {
  const x = dcSealJSON({ channelId: L.channelId, parentId: L.parentId, threadId: L.threadId || null, kind: L.kind, name: L.name, parentName: L.parentName || '',
    guildId: L.guildId, lastId: L.lastId || null, error: L.error || undefined, errorAt: L.errorAt || undefined });
  t.discord = { x, at: L.at, by: L.by, kind: L.kind };
  dcLinks.set(t.id, { x, L });
}
function dcUnlinkT(t) { delete t.discord; dcLinks.delete(t.id); }
function siteOrigin() {
  const s = process.env.SITE_URL || FAF_REDIRECT_URI || '';
  try { return s ? new URL(s).origin : ''; } catch (e) { return ''; }
}
function mayLinkDiscord(t, req, token) { return isSiteAdmin(req) || (isDirector(req) && (isAdmin(t, token, req) || isOrganizer(t, req))); }
function dcWhere(L) { return L.kind === 'thread' ? '#' + (L.parentName || '?') + ' > ' + (L.name || '?') : '#' + (L.name || '?'); }
function dcUrl(L) { return 'https://discord.com/channels/' + L.guildId + '/' + L.channelId; }
// The tournament whose global chat is linked with this channel or thread, while its chat is open.
function dcLinkedT(channelId) {
  if (!channelId) return null;
  for (const t of Object.values(db.tournaments)) {
    if (!t || !t.discord || chatLocked(t)) continue;
    const L = dcLink(t);
    if (L && L.channelId === channelId) return t;
  }
  return null;
}
function dcGlobal(t) { t.chat = t.chat || {}; t.chat.global = t.chat.global || []; return t.chat.global; }
// never before the last message: a poll "since" the newest one misses nothing
function dcNextAt(list) { const last = list.length ? list[list.length - 1].at : 0; return Math.max(now(), last + 1); }
function dcTrim(t) { if (t.chat.global.length > CHAT_MAX) t.chat.global = t.chat.global.slice(-CHAT_MAX); }
// open chat panels load the room again (a message changed or went)
function dcRev(t) { t.chatRev = t.chatRev || {}; t.chatRev.global = (t.chatRev.global || 0) + 1; }
// a line about the link in the site's global chat (it names no channel: that would be Discord's data at rest)
function dcNote(t, text) {
  const list = dcGlobal(t);
  list.push({ id: uid(8), at: dcNextAt(list), fafId: null, who: 'Discord', sys: 1, info: 1, text });
  dcTrim(t);
}
function dcSeen(t, id) { const L = dcLink(t); if (L && DISCORD.snowGt(id, L.lastId)) { L.lastId = String(id); dcPut(t, L); } }
// what goes to Discord: what people wrote and the rolls; not the organizer pings or these notes
function dcSendable(m) { return !!m && !m.dcx && !m.dc && !m.ping && !m.info; }
// A stored chat message as the page gets it: what came from Discord opened, the internals left out.
function chatPlainMsg(m) {
  if (!m) return m;
  if (m.dcx) {
    const o = dcOpenJSON(m.dcx);
    const out = { id: m.id, at: m.at, fafId: null, who: o ? o.who : 'Discord', text: o ? o.text : '(a message from Discord that can no longer be read)', dc: { m: o ? o.m : '', u: o ? o.u : '' } };
    if (o && o.replyTo) out.replyTo = o.replyTo;
    if (m.edited) out.edited = 1;
    return out;
  }
  if (!m.dcmx && !m.dcmh && !(m.replyTo && m.replyTo.x)) return m;
  const out = Object.assign({}, m);
  delete out.dcmh; delete out.dcmx; delete out.dcmAt; delete out.dcmhs; delete out.dcmxs;
  if (m.dcmx) { const id = dcUnseal(m.dcmx); if (id) out.dcm = id; }
  if (m.replyTo && m.replyTo.x) {
    const o = dcOpenJSON(m.replyTo.x);
    out.replyTo = { id: m.replyTo.id, who: o ? o.who : '', text: o ? o.text : '' };
  }
  return out;
}
// A quote of a chat message for a reply: of a message from Discord, sealed (decision 105).
function chatQuote(parent) {
  const pp = chatPlainMsg(parent);
  const q = { who: pp.who || '', text: String(pp.text || '').slice(0, 140) };
  if (parent.dcx && DC_KEY) return { id: parent.id, x: dcSealJSON(q), at: parent.at };
  return Object.assign({ id: parent.id }, q);
}
function dcAuthorName(d) {
  const a = (d && d.author) || {};
  return String((d && d.member && d.member.nick) || a.global_name || a.username || 'someone').slice(0, 40);
}
function dcText(d) {
  const users = {};
  for (const u of (d.mentions || [])) users[u.id] = (u.member && u.member.nick) || u.global_name || u.username;
  // a mention of the bot itself is how a message gets to the site when the bot may not read the
  // rest (decision 109): it is not part of what was said
  let content = String(d.content || '');
  const botId = dcBot ? dcBot.botId() : '';
  if (botId) content = content.replace(new RegExp('[ \\t]*<@!?' + botId + '>[ \\t]*', 'g'), ' ');
  let text = DISCORD.fromDiscordText(content, { user: id => users[id], role: id => dcBot ? dcBot.roleName(id) : '', channel: id => dcBot ? dcBot.channelName(id) : '' }).trim();
  const extra = [];
  for (const a of (d.attachments || [])) extra.push('[file: ' + String(a.filename || 'file').slice(0, 60) + ']');
  for (const st of (d.sticker_items || [])) extra.push('[sticker: ' + String(st.name || '').slice(0, 40) + ']');
  if (extra.length) text = (text ? text + ' ' : '') + extra.join(' ');
  return text;   // in full (decision 128): Discord itself keeps a message to 4000 characters
}
// The players in t whose Discord name (as they gave it) is this Discord account: its username, or
// else its display name or nickname.
function dcFafIdsFor(t, user) {
  if (!user || user.bot) return [];
  const typedOf = p => DISCORD.normName(discordOf(p.fafId)).split('#')[0];
  const ps = (t.players || []).filter(p => p.fafId && typedOf(p));
  const un = DISCORD.normName(user.username);
  let hit = ps.filter(p => typedOf(p) === un);
  if (!hit.length) {
    const other = [user.global_name, user.member && user.member.nick].map(DISCORD.normName).filter(Boolean);
    hit = ps.filter(p => other.indexOf(typedOf(p)) >= 0);
  }
  return Array.from(new Set(hit.map(p => p.fafId)));
}
// A Discord message into the site's global chat, sealed, with its reply and its pings. False: had it already.
function dcAdd(t, d) {
  const list = dcGlobal(t);
  const h = dcHash('m', d.id);
  if (list.some(m => m.dch === h)) return false;
  // a message older than the copies are kept (caught up after a long time away): not copied at all
  if (d.timestamp && Date.parse(d.timestamp) < now() - DC_KEEP_MS) return false;
  const text = dcText(d);
  if (!text) return false;
  const author = String((d.author && d.author.id) || '');
  const inner = { who: dcAuthorName(d), text, m: String(d.id), u: author };
  const ref = d.message_reference && d.message_reference.message_id;
  if (ref) {
    const rh = dcHash('m', ref);
    const parent = list.find(m => m.dch === rh || m.dcmh === rh || (m.dcmhs || []).indexOf(rh) >= 0);
    if (parent) { const pp = chatPlainMsg(parent); inner.replyTo = { id: parent.id, who: pp.who || '', text: String(pp.text || '').slice(0, 140) }; }
    else if (d.referenced_message) inner.replyTo = { id: '', who: dcAuthorName(d.referenced_message), text: dcText(d.referenced_message).slice(0, 140) };
  }
  list.push({ id: uid(8), at: dcNextAt(list), fafId: null, dch: h, dcu: dcHash('u', author), dcx: dcSealJSON(inner) });
  dcTrim(t);
  // pings: a Discord mention of someone whose Discord name a player gave, and an @name typed as text
  const ids = new Set();
  for (const u of (d.mentions || [])) for (const fid of dcFafIdsFor(t, u)) ids.add(fid);
  String(d.content || '').replace(/<[^>]*>/g, ' ').replace(/(?:^|\s)@([^\s@]{1,40})/g, (w, tok) => { const p = chatMentionPlayer(t, tok); if (p) ids.add(p.fafId); return w; });
  if (ids.size) {
    t.userPings = t.userPings || {};
    for (const fid of ids) { t.userPings[fid] = t.userPings[fid] || {}; t.userPings[fid].global = now(); }
  }
  return true;
}
function dcOnMessage(d) {
  const t = dcLinkedT(d.channel_id);
  if (!t) return;
  dcSeen(t, d.id);
  // the site's own copies and other bots are not shown; neither are joins, pins and the like, nor
  // someone an organizer muted on the site
  const skip = d.webhook_id || (d.author && d.author.bot) || (d.type !== 0 && d.type !== 19)
    || (t.chatMutes && d.author && t.chatMutes['dch:' + dcHash('u', d.author.id)]);
  if (!skip) dcAdd(t, d);
  saveDB();
}
function dcOnUpdate(d) {
  if (d.content === undefined) return;   // an embed appearing under a link, not an edit
  const t = dcLinkedT(d.channel_id);
  if (!t) return;
  const h = dcHash('m', d.id);
  const m = dcGlobal(t).find(x => x.dch === h);
  const o = m ? dcOpenJSON(m.dcx) : null;
  if (!o) return;
  const text = dcText(d);
  if (!text || text === o.text) return;
  o.text = text;
  m.dcx = dcSealJSON(o);
  m.edited = 1;
  dcRev(t);
  saveDB();
}
function dcOnRemove(channelId, ids) {
  const t = dcLinkedT(channelId);
  if (!t) return;
  const gone = new Set((ids || []).map(id => dcHash('m', id)));
  const list = dcGlobal(t);
  const keep = list.filter(m => !((m.dch && gone.has(m.dch)) || (m.dcmh && gone.has(m.dcmh)) || (m.dcmhs || []).some(h => gone.has(h))));
  if (keep.length === list.length) return;
  t.chat.global = keep;
  dcRev(t);
  saveDB();
}
// A linked channel or thread (or the channel a linked thread is in) was deleted in Discord.
function dcOnGone(channelId) {
  delete db.discordHooks[dcHash('c', channelId)];
  for (const t of Object.values(db.tournaments)) {
    const L = dcLink(t);
    if (!L || (L.channelId !== channelId && L.parentId !== channelId)) continue;
    dcUnlinkT(t);
    tpush(t, 'System', 'The Discord ' + L.kind + ' of the global chat was deleted, so the chat is not linked with Discord any more.');
    dcNote(t, 'The Discord ' + L.kind + ' was deleted: the global chat is not linked with Discord any more.');
  }
  saveDB();
}
function dcProblem(t, L, e) {
  const code = e && e.code, st = e && e.status;
  const msg = (st === 403 || code === 50001 || code === 50013) ? 'The bot may not post in ' + dcWhere(L) + ' any more (' + e.message + ').'
    : (code === 10003 || code === 10015 || st === 404) ? 'Discord could not find ' + dcWhere(L) + ' (' + ((e && e.message) || '') + ').'
    : 'Discord: ' + ((e && e.message) || e);
  if (!L.error) tpush(t, 'System', 'Discord chat link: the bot could not post there (' + (st || code || 'no answer') + '). Admin -> Info says more.');
  L.error = msg;
  L.errorAt = now();
  if (dcLink(t) === L) dcPut(t, L);
}
// The site's messages go to Discord one after the other, per tournament.
const dcChains = new Map();
function dcQueue(t, msgId) {
  if (!dcBot || !t || !t.discord) return;
  const tid = t.id;
  const next = (dcChains.get(tid) || Promise.resolve()).then(() => dcSend(tid, msgId))
    .catch(e => console.log('Discord: sending failed: ' + ((e && e.message) || e)));
  dcChains.set(tid, next);
  next.then(() => { if (dcChains.get(tid) === next) dcChains.delete(tid); });
}
async function dcSend(tid, msgId) {
  const t = db.tournaments[tid];
  const L = dcLink(t);
  if (!L || chatLocked(t) || !dcBot.ready()) return;   // not ready: sent when it is back
  const m = dcGlobal(t).find(x => x.id === msgId);
  if (!m || m.dcOut || m.dcmh || m.dcFail || !dcSendable(m) || (m.at || 0) < (L.at || 0)) return;
  // the pings: an @name that is a player who gave a Discord name the server has; else "@FafName"
  const look = {}, ids = [];
  if (!m.sys) {
    const toks = [];
    String(m.text || '').replace(/(?:^|\s)@([^\s@]{1,40})/g, (w, tok) => { toks.push(tok); return w; });
    for (const tok of toks) {
      if (look[tok] !== undefined) continue;
      const p = chatMentionPlayer(t, tok);
      if (!p) { look[tok] = null; continue; }
      const dn = discordOf(p.fafId);
      const id = dn ? await dcBot.memberId(dn) : null;
      look[tok] = id ? { id } : { name: p.name };
      if (id && ids.indexOf(id) < 0) ids.push(id);
    }
  }
  const quote = chatPlainMsg(m).replyTo;
  const content = m.sys ? DISCORD.quiet(m.text)
    : (quote ? '> ' + DISCORD.quiet(quote.who) + ': ' + DISCORD.quiet(String(quote.text || '').replace(/\s+/g, ' ').slice(0, 100)) + '\n' : '')
      + DISCORD.toDiscordText(m.text, tok => look[tok] || null);
  // over Discord's 2000 characters (an organizer's message, decision 128): several messages, one after the other
  const parts = DISCORD.splitForDiscord(content, 2000);
  const username = DISCORD.hookUsername(m.sys ? DISCORD.HOOK_NAME : m.who);
  if (dcLink(t) !== L) return;
  const sent = [];
  let fail = null;
  for (const part of parts) {
    if (dcLink(t) !== L) break;
    try {
      const r = await dcBot.post({ parentId: L.parentId, threadId: L.threadId }, { content: part, username, allowed_mentions: { parse: [], users: ids.slice(0, 100) } });
      sent.push(r && r.id ? String(r.id) : '');
    } catch (e) { fail = e; break; }
  }
  if (sent.length) {
    m.dcOut = 1;   // sent: kept after its copies' ids go (30 days), so it is never sent twice
    const got = sent.filter(Boolean);
    if (got.length) { m.dcmh = dcHash('m', got[0]); m.dcmx = dcSeal(got[0]); m.dcmAt = now(); }
    if (got.length > 1) { m.dcmhs = got.slice(1).map(id => dcHash('m', id)); m.dcmxs = dcSealJSON(got.slice(1)); }
  }
  if (fail) {
    if (!sent.length) m.dcFail = 1;
    dcProblem(t, L, fail);
  } else if (L.error && dcLink(t) === L) { delete L.error; delete L.errorAt; dcPut(t, L); }
  saveDB();
}
// A line from the site to a linked place (link, unlink), under the bot's own name.
async function dcAnnounce(L, text) {
  if (!dcBot || !dcBot.ready()) return;
  try { await dcBot.post({ parentId: L.parentId, threadId: L.threadId }, { content: text, username: DISCORD.HOOK_NAME, allowed_mentions: { parse: [] } }); }
  catch (e) { console.log('Discord: ' + ((e && e.message) || e)); }
}
// Connected (or back): after a restart, what was said on Discord meanwhile; then the site's
// messages that did not get there.
async function dcOnReady(fresh) {
  try {
    for (const t of Object.values(db.tournaments)) {
      if (!t || !t.discord || chatLocked(t)) continue;
      const L = dcLink(t);
      if (!L) continue;
      if (fresh && L.threadId) { try { await dcBot.joinThread(L.threadId); } catch (e) {} }
      if (fresh && L.lastId) {
        try {
          const list = await dcBot.after(L.channelId, L.lastId, 50);
          for (const d of list) { if (dcLink(t) !== L) break; dcOnMessage(Object.assign({ channel_id: L.channelId }, d)); }
        } catch (e) { dcProblem(t, L, e); saveDB(); }
      }
      const since = Math.max(L.at || 0, now() - 30 * 60000);
      for (const m of dcGlobal(t)) if ((m.at || 0) >= since && dcSendable(m) && !m.dcOut && !m.dcmh && !m.dcFail) dcQueue(t, m.id);
    }
  } catch (e) { console.log('Discord: ' + ((e && e.stack) || e)); }
}
// What the page gets: where it is linked; the last problem only for those who may change it.
function dcView(t, withError) {
  const L = dcLink(t);
  if (!dcBot || !L) return null;
  const v = { kind: L.kind, name: L.name, parentName: L.parentName || '', where: dcWhere(L), url: dcUrl(L), at: L.at };
  if (withError && L.error) v.error = L.error;
  // the bot may not read every message (decision 109): only those that mention it come here
  if (dcBot.ready() && !dcBot.readsAll()) { v.mentionOnly = 1; v.bot = dcBot.status().bot || DISCORD.HOOK_NAME; }
  return v;
}
// Discord's data no longer than needed (decision 105): copies from Discord after DC_KEEP_MS (and
// any that cannot be read any more), the ids of the site's copies there, quotes of Discord messages;
// when the chat closes, the link and the Discord mutes; a link that cannot be read (a new bot token).
function dcSweepT(t, at) {
  if (!t) return false;
  const cut = at - DC_KEEP_MS;
  let changed = false;
  const list = t.chat && t.chat.global;
  if (list && list.length) {
    const keep = [];
    for (const m of list) {
      if (m.dcx && (m.at < cut || (DC_KEY && !dcUnseal(m.dcx)))) { changed = true; continue; }
      if ((m.dcmx || m.dcmh) && (m.dcmAt || m.at) < cut) { delete m.dcmx; delete m.dcmh; delete m.dcmAt; delete m.dcmxs; delete m.dcmhs; changed = true; }
      if (m.replyTo && m.replyTo.x && (m.replyTo.at || 0) < cut) { m.replyTo = { id: '', who: '', text: '(a message from Discord, removed after 30 days)' }; changed = true; }
      keep.push(m);
    }
    if (keep.length !== list.length) { t.chat.global = keep; dcRev(t); }
  }
  const closed = chatLocked(t);
  for (const k of Object.keys(t.chatMutes || {})) {
    if (k.indexOf('dch:') === 0 && (closed || (DC_KEY && !dcUnseal(t.chatMutes[k].nameX)))) { delete t.chatMutes[k]; changed = true; }
  }
  if (t.discord && closed) {
    dcUnlinkT(t);
    tpush(t, 'System', 'The Discord chat link ended with the chat.');
    changed = true;
  } else if (t.discord && DC_KEY && !dcLink(t)) {
    dcUnlinkT(t);
    tpush(t, 'System', 'The Discord chat link was reset: it could not be read with the bot\u2019s new token. Link the chat again.');
    dcNote(t, 'The global chat is no longer linked with Discord.');
    changed = true;
  }
  return changed;
}
function dcSweepAll() {
  let changed = false;
  const at = now();
  for (const t of Object.values(db.tournaments)) if (dcSweepT(t, at)) changed = true;
  // webhooks sealed with an old bot token: the bot asks Discord for them again when it needs them
  if (DC_KEY) for (const k of Object.keys(db.discordHooks || {})) if (!dcOpenJSON(db.discordHooks[k].x)) { delete db.discordHooks[k]; changed = true; }
  if (changed) saveDB();
}

// A pool assignment key as the log says it: 'sw:3' "sw round 3", 'sw:3@3' "sw round 3 (its Bo3
// matches)" (decision 112), 'match:<id>' "match <id>".
function poolKeyText(key) {
  const k = /^(.*)@(\d+)$/.exec(String(key || ''));
  const base = (k ? k[1] : String(key || '')).replace(':', ' round ').replace('match round ', 'match ');
  return k ? base + ' (its Bo' + k[2] + ' matches)' : base;
}

function teamOfCaptainToken(t, token) {
  if (!token) return null;
  for (const team of t.teams) if (team.captainToken === token) return team;
  return null;
}


function publicView(t) {
  return {
    id: t.id, name: t.name, description: t.description, rewards: t.rewards || '', prize: t.prize || { currency: null, amount: null }, sponsors: t.sponsors || '', category: t.category || null,
    rewardPlaces: (t.rewardPlaces || []).map(r => ({ place: r.place, text: r.text, amount: r.amount })), rewardCur: t.rewardCur || null,
    published: t.published !== false ? 1 : 0, publishAt: t.publishAt || null, archived: t.archived ? 1 : 0, abandoned: t.abandoned ? 1 : 0,
    seriesId: t.seriesId || null,
    survivors: (t.status === 'running' || t.status === 'finished') && t.bracketType !== 'swiss' && t.competition !== 'ffa'
      ? survivorSplit(t) : null,
    earlyFinish: t.earlyFinish || null,
    qualifiers: (t.qualifiers || []).map(q => {
      const c = db.tournaments[q.tournamentId];
      return {
        id: q.id, tournamentId: q.tournamentId,
        name: c ? c.name : '(deleted tournament)', status: c ? c.status : null,
        rule: q.rule || null, applied: q.applied || null, seedFrom: q.seedFrom || 0,
        qualified: q.qualified || [], unreachable: q.unreachable || []
      };
    }),
    feedsInto: feedsIntoFor(t),
    seriesName: (t.seriesId && db.series[t.seriesId]) ? db.series[t.seriesId].name : null,
    seriesColor: (t.seriesId && db.series[t.seriesId]) ? (db.series[t.seriesId].color || autoSeriesColor(db.series[t.seriesId].name)) : null,
    signupOpensAt: t.signupOpensAt || null,
    signupClosesAt: t.signupClosesAt || null,
    minTeams: t.minTeams || 0,
    descImages: (t.descImages || []).slice(),
    news: (t.news || []).slice().sort((a, b) => (b.at || 0) - (a.at || 0)),
    streams: (t.streams || []).slice(),
    // Name plus Discord handle (from the organizer's profile) so players can reach them when the
    // organizer isn't around in chat. Objects, but a plain name string is still derivable.
    organizersPublic: (t.organizerFafIds || []).filter(fid => !(t.organizerHidden && t.organizerHidden[fid])).map(fid => {
      const names = t.organizerNames || {};
      const viaPlayer = (t.players || []).find(pp => pp.fafId === fid);
      const nm = names[fid] || (t.organizerFafIds[0] === fid && t.createdByName) || (viaPlayer && viaPlayer.name) || 'Organizer';
      const prof = (db.profiles && db.profiles[fid]) || {};
      return { name: nm, discord: prof.discord || '' };
    }),
    minRating: t.minRating != null ? t.minRating : null,
    maxRating: t.maxRating != null ? t.maxRating : null,
    maxTeamRating: t.maxTeamRating != null ? t.maxTeamRating : null,
    ratingCap: t.ratingCap != null ? t.ratingCap : null,
    checkInDeadline: t.checkInDeadline || null,
    checkInOpensAt: checkInOpensAt(t),
    chatLockAt: chatLockAt(t),
    chatLocked: chatLocked(t) ? 1 : 0,
    lobbyOptions: t.lobbyOptions || '', mods: t.mods || '',
    competition: t.competition, formation: t.formation,
    teamSize: t.teamSize, draftOrder: t.draftOrder,
    bracketType: t.bracketType, ffaCfg: t.ffaCfg || null,
    plan: t.plan || null, maxTeams: t.maxTeams || 0, perRoundBo: t.perRoundBo ? 1 : 0,
    cfg: t.cfg || null, stage2: t.stage2 || null, preset: t.preset || null, presetName: t.presetName || null,
    pickOpponents: t.pickOpponents ? 1 : 0, pickMinutes: t.pickMinutes || 0, pickMode: cleanPickMode(t.pickMode),
    playoffs: playoffStatus(t),
    // The Swiss table in the server's own order, so the page never re-derives a tiebreak it could
    // get wrong (the 'beaten' one has a seeded coin flip in it), plus the numbers behind it.
    tiebreak: swissTiebreakMode(t),
    beatenBy: t.beatenBy === 'net' ? 'net' : 'wins',
    swissOrder: (t.bracketType === 'swiss' && t.competition === 'team' && (t.status === 'running' || t.status === 'finished'))
      ? swissStandings(t).map(r => r.teamId) : null,
    swissSB: (t.bracketType === 'swiss' && t.competition === 'team') ? swissTiebreakValues(t) : null,
    // who plays deciders for the final, and why (decision 80)
    swissDeciders: (t.bracketType === 'swiss' && t.competition === 'team' && (t.status === 'running' || t.status === 'finished')) ? swissDecidersView(t) : null,
    stopAtAlive: t.stopAtAlive || 0, aliveCount: aliveTeamCount(t),
    swissR1Open: (t.bracketType === 'swiss' && t.status === 'running' && !divisionsOn(t) && swissRound1Open(t)) ? 1 : 0,
    seeding: t.seeding, ratingType: t.ratingType || 'global', ratingDate: t.ratingDate || null,
    signupMode: t.signupMode || 'open',
    requireDiscord: t.requireDiscord ? 1 : 0,
    matchTimes: t.matchTimes ? 1 : 0, timeApproval: t.timeApproval ? 1 : 0, roundWin: t.roundWin || null,
    playerReporting: t.playerReporting === undefined ? 1 : (t.playerReporting ? 1 : 0),
    gameResults: t.gameResults ? 1 : 0,
    veto: t.veto || { enabled: false, mode: 'upfront' },
    plannedR1: Array.isArray(t.plannedR1) ? t.plannedR1.map(p => p.slice()) : null,
    status: t.status, createdAt: t.createdAt,
    eventDate: t.eventDate || null,
    eventDays: (t.eventDays && t.eventDays.length) ? t.eventDays.slice() : null,
    dayTimesMode: t.dayTimesMode || null,
    dayTimes: (t.dayTimes && Object.keys(t.dayTimes).length) ? Object.assign({}, t.dayTimes) : null,
    challongeDate: t.challongeDate || null,
    rounds: t.rounds || 0,
    maps: t.maps || {},
    mapDb: (t.mapDb || []).map(publicMapView),
    mapPools: (t.mapPools || []).map(p => ({ id: p.id, name: p.name, mapIds: (p.mapIds || []).slice(), sequence: (p.sequence || []).slice(), bo: p.bo || ((p.sequence || []).filter(x => x.action === 'pick').length + 1), published: p.published ? 1 : 0, publishAt: p.publishAt || null })),
    poolAssign: t.poolAssign || {},
    players: t.players,
    teams: t.teams.map(x => ({
      id: x.id, name: x.name, seed: x.seed, stage2Seed: x.stage2Seed || 0,
      captainId: x.captainId, playerIds: x.playerIds,
      division: x.division || 0,
      checkedIn: x.checkedIn ? 1 : 0, createdAt: x.createdAt || 0,
      entryKey: teamEntryKey(x),
      captainRenamed: x.captainRenamed ? 1 : 0,
      joinRequests: (x.joinRequests || []).map(r => ({ playerId: r.playerId, name: r.name, at: r.at || 0 })),
      invites: (x.invites || []).map(iv => ({ playerId: iv.playerId, name: iv.name, at: iv.at || 0 })),
      eliminated: x.eliminated || false,
      out: x.out || null,
      // replaced in the playoffs (decision 114): by whom
      playoffReplacedBy: x.playoffReplacedBy || null,
      // taken out of the Swiss by an organizer (decision 94): after how many rounds
      withdrawn: x.withdrawn ? { round: x.withdrawn.round || 0, at: x.withdrawn.at || 0 } : null,
      finalRank: x.finalRank || null
    })),
    // the winners added by hand for the Hall of Fame (decision 60), on an imported tournament only
    hofWinners: t.imported ? (t.hofWinners || []).map(w => ({ fafId: w.fafId, name: w.name })) : undefined,
    draft: t.draft,
    matches: t.matches,
    championTeamId: tournamentChampion(t),
    subs: t.subs || [],
    pendingCaptains: t.pendingCaptains || [],
    fveto: t.fveto ? { enabled: t.fveto.enabled ? 1 : 0, bans: t.fveto.bans, picks: t.fveto.picks } : null,
    captainMode: t.captainMode || 'manual',
    captainCount: t.captainCount || 0,
    voteCfg: (() => { const c = CAPVOTE.voteCfgOf(t, 1); delete c.include; delete c.exclude; return c; })(),
    divisions: t.divisions || 0,
    // the names in use (King, Prince... or the organizer's own), and the custom ones as typed
    divisionNames: DIVISION_DEFAULT_NAMES.map((x, i) => divisionName(t, i + 1)),
    divisionNamesSet: Array.isArray(t.divisionNames) ? t.divisionNames.slice() : null,
    // each division's champion, division 1 first (null until its final is won)
    divisionChampions: divisionsOn(t) ? Array.from({ length: t.divisions }, (x, i) => divisionChampion(t, i + 1)) : null,
    // how the captains of division 2 and below are chosen
    divCaptains: divisionsOn(t) ? Array.from({ length: t.divisions - 1 }, (x, i) => {
      const vc = CAPVOTE.voteCfgOf(t, i + 2);
      delete vc.include; delete vc.exclude; delete vc.count;
      return Object.assign({ division: i + 2 }, divisionCaptainCfg(t, i + 2), { vote: vc });
    }) : null,
    // division drafts already finished, so the page can offer to take back their last pick
    draftDone: (t.draftDone || []).map(d => ({ division: d.division || 0, picks: d.current || 0, later: d.later ? 1 : 0, auction: d.auction || undefined })),
    imported: t.imported || false,
    // Challonge imports: source format, per-group tables, final placements, and whether the event
    // had no reproducible bracket (free-for-all / round robin / group-only).
    importedType: t.importedType || null,
    importedGroups: t.importedGroups || [],
    importedStandings: t.importedStandings || [],
    standingsOnly: t.standingsOnly ? 1 : 0,
    hasOrganizer: (Array.isArray(t.organizerFafIds) && t.organizerFafIds.length > 0) ? 1 : 0,
    createdByName: t.createdByName || '',
    source: t.source || null,
    sourceUrl: t.sourceUrl || null
  };
}

// ---------- generic elimination engine ----------
// slot values: null = pending, 'BYE' = confirmed empty, otherwise teamId

// Initialize the veto state for a match, if the tournament has vetoes enabled.
// The sequence is chosen by the match's BO; maps come from the match's assigned pool.
// A/B is set at generation (higher seed = A) and the organizer can reassign before it opens.

// which team's turn is it, and what action, at the current step? returns {team, action}|null

// advance the veto after a ban/pick; completes when the sequence is exhausted.






// undo a done match (admin correction). returns error string or null

// ---------- bracket construction ----------



// Reconstruct winnerTo/loserTo on existing brackets that were generated before those
// links were stored (older tournaments in db.json). Imported tournaments already carry
// their own links, so skip them. Idempotent: only runs when links are absent.





// per-team progress: how many swiss matches completed (incl. byes), any pending?




// ---------- FFA ----------


// total points per team across all FFA matches






// ---------- teams & draft ----------





// Finalize OPEN teams: only teams filled to exactly teamSize enter; incomplete teams and
// un-teamed players become reserves (subs). Existing teams are kept and seeded by combined rating.


// ---------- API plumbing ----------

// ---------- FAF OAuth helpers ----------

const https = require('https');

// Minimal HTTPS request helper (zero-dep, mirrors challonge.js style).
// opts: { host, path, method, headers }, body: string|null. Resolves { status, text }.
function httpsRequest(opts, body) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: opts.host, path: opts.path, method: opts.method || 'GET', headers: opts.headers || {}
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: data }));
    });
    req.on('error', e => reject(new Error('Network error contacting ' + opts.host + ': ' + e.message)));
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Request to ' + opts.host + ' timed out')); });
    if (body) req.write(body);
    req.end();
  });
}

// pending logins: state -> { verifier, exp, returnTo }
function prunePending() {
  const now = Date.now();
  for (const k of Object.keys(db.oauthPending)) {
    if (!db.oauthPending[k] || db.oauthPending[k].exp < now) delete db.oauthPending[k];
  }
}

// sessions: token -> { fafId, fafName, exp }
function pruneSessions() {
  const now = Date.now();
  for (const k of Object.keys(db.sessions)) {
    if (!db.sessions[k] || db.sessions[k].exp < now) delete db.sessions[k];
  }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}
const SESSION_COOKIE = 'faf_sid';
function setSessionCookie(res, token, maxAgeMs) {
  // httpOnly (JS can't read it -> XSS can't steal it), Secure (HTTPS only), SameSite=Lax (survives the OAuth redirect back)
  const parts = [
    SESSION_COOKIE + '=' + encodeURIComponent(token),
    'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax',
    'Max-Age=' + Math.floor((maxAgeMs || SESSION_TTL_MS) / 1000)
  ];
  appendHeader(res, 'Set-Cookie', parts.join('; '));
}
function clearSessionCookie(res) {
  appendHeader(res, 'Set-Cookie', SESSION_COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
}
// support multiple Set-Cookie headers alongside other writeHead headers
function appendHeader(res, name, value) {
  const existing = res.getHeader(name);
  if (existing === undefined) res.setHeader(name, value);
  else if (Array.isArray(existing)) res.setHeader(name, existing.concat(value));
  else res.setHeader(name, [existing, value]);
}
// ---------- Bearer token sessions (desktop client) ----------
// The desktop client is a public OAuth client: it holds a FAF access token but can never receive
// our httpOnly cookie, so it authenticates with `Authorization: Bearer <faf access token>`.
// The token is validated against FAF itself, and the resulting session object has the same shape
// as a cookie session, so every downstream check (isSiteAdmin, canHost, canOrganize, fafValidToken)
// works unchanged. Nothing is written to db.json - these sessions live only for the request.
//
// Difference worth knowing: a Bearer session exists only while the client is making a request, so
// the server cannot act on that player's behalf while they are offline. Every current use of a
// token is inside a request handler, so this costs nothing today.
const BEARER_TTL_MS = 60 * 1000;      // re-validate a token with FAF at most once a minute
const bearerCache = new Map();        // token -> { sess, exp }

function bearerTokenOf(req) {
  const h = (req && req.headers && req.headers.authorization) || '';
  const m = /^Bearer\s+(.+)$/i.exec(String(h).trim());
  return m ? m[1].trim() : null;
}

async function resolveBearerSession(req) {
  const token = bearerTokenOf(req);
  if (!token) return null;
  const now = Date.now();
  const hit = bearerCache.get(token);
  if (hit && hit.exp > now) return hit.sess;
  // Cheap guard against an unbounded map if a client ever churns tokens.
  if (bearerCache.size > 500) {
    for (const [k, v] of bearerCache) if (v.exp <= now) bearerCache.delete(k);
    if (bearerCache.size > 500) bearerCache.clear();
  }
  let ident = null;
  try { ident = await fafFetchIdentity(token); } catch (e) { ident = null; }
  if (!ident || !ident.fafId) {
    // Cache the rejection briefly too, so a bad or expired token can't hammer FAF on every request.
    bearerCache.set(token, { sess: null, exp: now + 10000 });
    return null;
  }
  const sess = {
    fafId: String(ident.fafId),
    fafName: ident.fafName || ('FAF ' + ident.fafId),
    exp: now + BEARER_TTL_MS,
    bearer: 1,
    // fafValidToken reads this. The client always sends a current token, so there is nothing to
    // refresh: hand back the token it arrived with.
    faf: { access: token, refresh: null, exp: now + BEARER_TTL_MS }
  };
  bearerCache.set(token, { sess, exp: now + BEARER_TTL_MS });
  return sess;
}

// Resolved once per request by the server entry point and cached on `req`, which keeps
// currentSession() synchronous and leaves all 55 of its call sites untouched.
async function attachSession(req) {
  if (req._sessionResolved) return req._session || null;
  req._sessionResolved = 1;
  req._session = bearerTokenOf(req) ? await resolveBearerSession(req) : null;
  return req._session;
}

function currentSession(req) {
  // A Bearer session resolved by attachSession wins; otherwise fall back to the cookie.
  if (req && req._session) return req._session;
  const c = parseCookies(req);
  const tok = c[SESSION_COOKIE];
  if (!tok) return null;
  const sess = db.sessions[tok];
  if (!sess || sess.exp < Date.now()) return null;
  return sess;
}

function redirect(res, location) {
  res.writeHead(302, { 'Location': location, 'Cache-Control': 'no-store' });
  res.end();
}

// Resolve the FAF display name from an access token.
// Hydra's /userinfo returns only { sub } (the numeric FAF id). The username comes from the
// FAF API /me endpoint, which the `public_profile` scope grants access to. The exact JSON
// shape is confirmed on first real login; we read the common fields defensively.
async function fafFetchIdentity(accessToken) {
  // 1) userinfo -> stable subject id (always present)
  let fafId = null;
  try {
    const ui = await httpsRequest({
      host: FAF_HYDRA_HOST, path: '/userinfo', method: 'GET',
      headers: { 'Authorization': 'Bearer ' + accessToken, 'Accept': 'application/json' }
    });
    if (ui.status === 200) { const j = JSON.parse(ui.text); fafId = j.sub || null; }
  } catch (e) { /* fall through */ }

  // 2) FAF API /me -> username (+ id). JSON:API shape: { data: { id, attributes: { userName, ... } } }
  let fafName = null;
  try {
    const me = await httpsRequest({
      host: FAF_API_HOST, path: '/me', method: 'GET',
      headers: { 'Authorization': 'Bearer ' + accessToken, 'Accept': 'application/json' }
    });
    if (me.status === 200) {
      const j = JSON.parse(me.text);
      const a = (j && j.data && j.data.attributes) ? j.data.attributes : (j || {});
      fafName = a.userName || a.username || a.login || a.displayName || a.name || null;
      if (!fafId) fafId = (j && j.data && j.data.id) || a.userId || a.id || fafId;
    }
  } catch (e) { /* fall through */ }

  return { fafId: fafId ? String(fafId) : null, fafName: fafName ? String(fafName) : null };
}

// FAF leaderboard ids (from /data/leaderboard): global=1, ladder_1v1=2, tmm_2v2=3, tmm_3v3=6, tmm_4v4_full_share=4.
// FAF leaderboard technicalName per rating category (the working downloader filters by this).
// per-session cooldown for the read-only rating check (in memory; resets on restart)
let _checkRateSeen = {};
// Looking up other players' ratings (decision 75): each name is one to a few FAF API calls, made
// with the asker's own FAF token, so an account may look up LOOKUP_BUDGET names per
// LOOKUP_WINDOW_MS, at most LOOKUP_MAX at a time (in memory; resets on restart).
const LOOKUP_MAX = 8, LOOKUP_BUDGET = 40, LOOKUP_WINDOW_MS = 10 * 60000;
let _lookupLog = {};
// null when this account may look up n more names now (and counts them), else why not
function lookupBudget(fid, n, at) {
  const recent = (_lookupLog[fid] || []).filter(x => at - x < LOOKUP_WINDOW_MS);
  if (recent.length + n > LOOKUP_BUDGET) {
    const free = recent.length ? Math.max(1, Math.ceil((recent[0] + LOOKUP_WINDOW_MS - at) / 60000)) : 1;
    _lookupLog[fid] = recent;
    return 'You can look up ' + LOOKUP_BUDGET + ' players every ' + (LOOKUP_WINDOW_MS / 60000) + ' minutes'
      + (recent.length < LOOKUP_BUDGET ? ' (' + (LOOKUP_BUDGET - recent.length) + ' left now)' : '')
      + '. Try again in ' + free + ' minute' + (free === 1 ? '' : 's') + '.';
  }
  for (let i = 0; i < n; i++) recent.push(at);
  _lookupLog[fid] = recent;
  return null;
}
const FAF_LEADERBOARD_NAME = { global: 'global', '1v1': 'ladder_1v1', '2v2': 'tmm_2v2', '3v3': 'tmm_3v3', '4v4': 'tmm_4v4_full_share' };

// End of the given UTC day, formatted like the downloader: "YYYY-MM-DDT23:59:59Z".
function fafDayEndIso(ms) {
  const d = new Date(ms), p = n => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + 'T23:59:59Z';
}
function rsqlQuote(v) { return '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'; }

// Return a currently-valid FAF access token for this session, refreshing via the stored
// refresh token if it has expired. Null if the session predates token storage (re-login needed).
async function fafValidToken(sess) {
  if (!sess || !sess.faf) return null;
  // Tokens are stored encrypted; decrypt once here, at the only point that reads them.
  const cur = sessTokens(sess);
  if (cur.access && sess.faf.exp && Date.now() < sess.faf.exp - 30000) return cur.access;
  if (!cur.refresh) return cur.access || null;
  try {
    const form = new URLSearchParams({
      grant_type: 'refresh_token', refresh_token: cur.refresh,
      client_id: FAF_CLIENT_ID, client_secret: FAF_CLIENT_SECRET
    }).toString();
    const r = await httpsRequest({
      host: FAF_HYDRA_HOST, path: '/oauth2/token', method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' }
    }, form);
    if (r.status !== 200) return cur.access || null;
    const j = JSON.parse(r.text);
    const access = j.access_token || cur.access;
    const refresh = j.refresh_token || cur.refresh;
    setSessTokens(sess, access, refresh, Date.now() + ((j.expires_in || 3600) * 1000));
    saveDB();
    return access;
  } catch (e) { return cur.access || null; }
}

// One journal lookup, mirroring the FAF downloader's Rating-lookup tab. rating = the entry's
// `rating` attribute if present, else round(mean - 3*deviation); newest entry on/before the cutoff.
// With page[totals], meta.page.totalRecords = number of journal entries up to the cutoff, i.e.
// the player's rated-game count on that board as of that date (each entry is one rated game).
async function fafJournalRating(playerFilter, lbName, cutoffIso, token) {
  const filter = playerFilter + ';leaderboard.technicalName==' + rsqlQuote(lbName) + ';createTime=le=' + rsqlQuote(cutoffIso);
  const path = '/data/leaderboardRatingJournal?filter=' + encodeURIComponent(filter) + '&sort=-createTime&page%5Bsize%5D=1&page%5Btotals%5D&include=leaderboard';
  const headers = { 'Accept': 'application/vnd.api+json' };
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const r = await httpsRequest({ host: FAF_API_HOST, path, method: 'GET', headers });
  let rating = null, games = null;
  try {
    if (r.status === 200) {
      const j = JSON.parse(r.text);
      const row = (j.data || [])[0];
      if (row && row.attributes) {
        const a = row.attributes;
        if (a.rating != null && isFinite(Number(a.rating))) rating = Math.round(Number(a.rating));
        else {
          const mean = Number(a.meanAfter), dev = Number(a.deviationAfter);
          if (isFinite(mean) && isFinite(dev)) rating = Math.max(0, Math.round(mean - 3 * dev));
        }
      }
      // the journal entry carries the running game count (proven live via the downloader);
      // page-totals meta is the backup
      if (row && row.attributes && row.attributes.totalGames != null && isFinite(Number(row.attributes.totalGames))) {
        games = Number(row.attributes.totalGames);
      }
      if (games == null) {
        const tot = j.meta && j.meta.page && j.meta.page.totalRecords;
        if (tot != null && isFinite(Number(tot))) games = Number(tot);
      }
    }
  } catch (e) {}
  return { filter, status: r.status, rating, games, body: (r.text || '').slice(0, 500) };
}

// Player path via gamePlayerStats (the downloader's confirmed filter), with a direct player.id
// fallback. Returns a detailed probe object used by the signup rating fetch.
async function fafRatingProbe(fafId, ratingType, asOfMs, token) {
  const lbName = FAF_LEADERBOARD_NAME[ratingType];
  const out = { fafId, ratingType, leaderboard: lbName || null, cutoff: null, hasToken: !!token, attempts: [], rating: null };
  if (!lbName || !fafId) return out;
  const cutoffIso = fafDayEndIso(asOfMs || Date.now());
  out.cutoff = cutoffIso;
  const filters = ['gamePlayerStats.player.id==' + fafId, 'player.id==' + fafId];
  for (const pf of filters) {
    let a;
    try { a = await fafJournalRating(pf, lbName, cutoffIso, token); }
    catch (e) { a = { filter: pf, status: 'error', rating: null, body: String(e && e.message) }; }
    out.attempts.push(a);
    if (a.rating != null) { out.rating = a.rating; break; }
  }
  return out;
}

async function fafFetchRating(fafId, ratingType, asOfMs, token) {
  try {
    if (ratingType === 'rc') return (await fafRcProbe(fafId, asOfMs, token)).rating;
    return (await fafRatingProbe(fafId, ratingType, asOfMs, token)).rating;
  }
  catch (e) { return null; }
}

// Does this rating clear the tournament's limits? ONE helper, used by both the signup gate and
// the read-only "check my rating" button. If these ever diverged, the check could tell someone
// they qualify and the signup then refuse them, which is worse than having no check at all.
// Note the limits are tested against the RAW rating: the rating cap only affects seeding.
function ratingLimitVerdict(t, rating, exempt) {
  if (exempt) return { ok: true, exempt: true };
  if (rating == null) return { ok: true, unrated: true };
  if (t.minRating != null && rating < t.minRating) return { ok: false, why: 'below', limit: t.minRating, rating };
  if (t.maxRating != null && rating > t.maxRating) return { ok: false, why: 'above', limit: t.maxRating, rating };
  return { ok: true, rating };
}
function ratingLimitMessage(t, v) {
  if (v.ok) return '';
  return v.why === 'below'
    ? 'You can\u2019t sign up here: your rating (' + v.rating + ') is below this tournament\u2019s minimum of ' + v.limit + '.'
    : 'You can\u2019t sign up here: your rating (' + v.rating + ') is above this tournament\u2019s maximum of ' + v.limit + '.';
}

// Look up a FAF player by exact login. Returns { fafId, name } or null. Needs a token.
async function fafLookupPlayer(login, token) {
  const path = '/data/player?filter=' + encodeURIComponent('login==' + rsqlQuote(login)) + '&page%5Bsize%5D=1';
  const headers = { 'Accept': 'application/vnd.api+json' };
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const r = await httpsRequest({ host: FAF_API_HOST, path, method: 'GET', headers });
  if (r.status !== 200) return { error: 'FAF lookup failed (' + r.status + ')' };
  let row;
  try { row = (JSON.parse(r.text).data || [])[0]; } catch (e) { return { error: 'FAF lookup failed' }; }
  if (!row) return null;
  return { fafId: String(row.id), name: (row.attributes && row.attributes.login) || login };
}

// Reverse lookup: FAF id -> login. Used when someone is added by raw id so we can store a real
// name instead of showing "FAF 123456" forever.
// opts.strict: report "FAF could not be asked" as { error } instead of folding it into null, so a
// caller that is about to tell an organizer "no such account" does not say it during an outage.
// Existing callers pass nothing and keep the old contract (the rename check counts null as
// UNCHECKED, which is exactly right for it).
async function fafLookupById(fafId, token, opts) {
  const strict = !!(opts && opts.strict);
  const id = String(fafId || '').replace(/\D/g, '');
  if (!id) return null;
  const headers = { 'Accept': 'application/vnd.api+json' };
  if (token) headers['Authorization'] = 'Bearer ' + token;
  try {
    const r = await httpsRequest({ host: FAF_API_HOST, path: '/data/player/' + id, method: 'GET', headers });
    if (r.status !== 200) return (strict && r.status !== 404) ? { error: 'FAF lookup failed (' + r.status + ')' } : null;
    const row = JSON.parse(r.text).data;
    const login = row && row.attributes && row.attributes.login;
    return login ? { fafId: id, name: login } : null;
  } catch (e) { return strict ? { error: 'FAF could not be reached \u2014 try again in a moment' } : null; }
}

// One rule for "a FAF name or a FAF id", so every box that says it takes either actually does:
// a bare number is an id, anything else is an exact login. Returns { fafId, name } when FAF knows
// the account, { error } when FAF could not be asked, and null when it answered "no such player".
async function fafResolve(input, token) {
  const q = String(input == null ? '' : input).trim();
  if (!q) return null;
  if (/^\d+$/.test(q)) return fafLookupById(q, token, { strict: true });
  return fafLookupPlayer(q, token);
}
function fafNotFound(q) {
  return /^\d+$/.test(String(q)) ? 'No FAF account with id ' + q + ' \u2014 check the number'
    : 'No FAF player named \u201c' + q + '\u201d \u2014 names are exact';
}

// A FAF display name is stamped onto a player at signup and was then never looked at again, so
// anyone who renamed on FAF afterwards kept appearing under their old name - in the player list,
// the bracket, the 1v1 team that was named after them, and every organizer's view. There is no
// rename webhook from FAF, so we resync opportunistically from the live session: whenever that
// account touches a tournament they are signed up to. Returns true if anything changed (the
// caller saves), so a normal request writes nothing.
function syncFafName(t, req) {
  const sess = currentSession(req);
  if (!t || !sess || !sess.fafId || !sess.fafName) return false;
  const p = (t.players || []).find(x => x.fafId === sess.fafId);
  // a player linked to their FAF account afterwards (decision 123) keeps the name they played under
  if (!p || p.fafLinked) return false;
  return !!applyFafRename(t, p, sess.fafName, 'system');
}

// Apply one rename EVERYWHERE this tournament shows that player's name. There are two ways in -
// the opportunistic resync above, and the organizer's rename check - and they have to leave the
// tournament in the same state, so there is exactly one definition of what a rename touches.
// `by` is who gets the credit in the log. Returns the old name, or null if there was nothing
// to do (unknown player, blank name, already current).
function applyFafRename(t, p, newName, by) {
  const to = String(newName == null ? '' : newName).trim();
  if (!p || !p.name || !to || p.name === to) return null;
  const old = p.name;
  p.name = to;
  // A solo team is named after its player (and a draft team "Team <player>"). Follow the rename,
  // but never touch a name the captain has spent their one rename on - that name is theirs now.
  for (const team of (t.teams || [])) {
    if (team.captainId !== p.id || team.captainRenamed) continue;
    if (team.name === old) team.name = to;
    else if (team.name === 'Team ' + old) team.name = 'Team ' + to;
  }
  // organizer display names are a snapshot too
  if (t.organizerNames && t.organizerNames[p.fafId] === old) t.organizerNames[p.fafId] = to;
  // ...and so is the name stamped on their invite, which the organizer is still looking at
  for (const inv of (t.invites || [])) {
    if (String(inv.fafId) === String(p.fafId) && inv.name === old) inv.name = to;
  }
  // Chat history is deliberately NOT rewritten: each message records who said it at the time.
  tpush(t, by || 'system', old + ' is now known as ' + to + ' (renamed on FAF)');
  return old;
}

// Live FAF logins for a set of players, a few at a time. Organizer-triggered and bounded, so a
// 128-player field is 128 lookups in batches of 4 rather than a burst at FAF. A lookup that
// fails is reported as UNCHECKED, never as "unchanged" - quietly hiding a rename behind a
// network error is the one outcome that would make the whole check untrustworthy.
async function fafCurrentNames(players, token) {
  const out = { names: {}, failed: [] };
  const queue = players.slice();
  const worker = async () => {
    while (queue.length) {
      const p = queue.shift();
      let hit = null;
      try { hit = await fafLookupById(p.fafId, token); } catch (e) { hit = null; }
      if (hit && hit.name) out.names[p.id] = hit.name;
      else out.failed.push(p.id);
    }
  };
  await Promise.all([0, 1, 2, 3].map(worker));
  return out;
}

// Best-effort display name for a FAF id from data we already hold (no network): a linked profile,
// any tournament they've played in, or a live session.
function knownNameFor(fafId) {
  const fid = String(fafId || '');
  if (!fid) return null;
  const prof = db.profiles && db.profiles[fid];
  if (prof && prof.name) return prof.name;
  for (const t of Object.values(db.tournaments || {})) {
    const p = (t.players || []).find(x => x.fafId === fid);
    if (p && p.name) return p.name;
    if (t.organizerNames && t.organizerNames[fid] && !/^FAF \d+$/.test(t.organizerNames[fid])) return t.organizerNames[fid];
  }
  for (const sess of Object.values(db.sessions || {})) {
    if (sess && sess.fafId === fid && sess.fafName) return sess.fafName;
  }
  return null;
}

// Rating for a player per this tournament's settings (null for 'none' — organizer supplies it).
async function ratingPerSettings(t, fafId, token) {
  if (!t.ratingType || t.ratingType === 'none') return null;
  if (t.ratingType === 'rc') return (await fafRcProbe(fafId, t.ratingDate, token)).rating;
  return (await fafRatingProbe(fafId, t.ratingType, t.ratingDate, token)).rating;
}

// ---- the RC Rating ----
// The player's highest rating among 2v2 / 3v3 / 4v4 / Global; 1v1 is excluded. Global counts in full
// (decision 119: it used to count 50 less).
// If the top board has fewer than 300 games, the next-highest boards' ratings are blended in,
// weighted by the games taken from each, until 300 games are covered (or history runs out).
const RC_BOARDS = ['2v2', '3v3', '4v4', 'global'];
const RC_TARGET_GAMES = 300;

function computeRC(boards) {
  // boards: [{ rating, games }]; ignore empty boards
  const usable = boards.filter(x => x && x.rating != null && x.games > 0)
    .sort((a, b) => b.rating - a.rating);
  if (!usable.length) return null;
  let sum = 0, used = 0;
  for (const x of usable) {
    if (used >= RC_TARGET_GAMES) break;
    const g = Math.min(x.games, RC_TARGET_GAMES - used);
    sum += x.rating * g;
    used += g;
  }
  // fewer than 300 total games: average over the history that exists
  return Math.round(sum / used);
}

// Every leaderboard at once, for the organizer-only "all ratings" breakdown. This is COSMETIC:
// nothing here feeds entry checks, the rating cap or seeding - only t.ratingType's board does,
// and that is fetched separately by the signup path. Failures are therefore never fatal; a board
// the player has never played simply comes back null.
const ALL_RATING_BOARDS = ['global', '1v1', '2v2', '3v3', '4v4'];
async function fafAllRatings(fafId, asOfMs, token) {
  const out = {};
  if (!fafId || !token) return out;
  const cutoffIso = fafDayEndIso(asOfMs || Date.now());
  // In parallel: five boards run sequentially would add several seconds to a signup.
  const results = await Promise.all(ALL_RATING_BOARDS.map(async key => {
    try {
      const lb = FAF_LEADERBOARD_NAME[key];
      let a = await fafJournalRating('gamePlayerStats.player.id==' + fafId, lb, cutoffIso, token);
      if (a.rating == null && a.status !== 200) a = await fafJournalRating('player.id==' + fafId, lb, cutoffIso, token);
      return { key, rating: a.rating, games: (a.games != null && isFinite(a.games)) ? a.games : null };
    } catch (e) { return { key, rating: null, games: null }; }
  }));
  for (const r of results) out[r.key] = { rating: r.rating, games: r.games };
  return { boards: out, at: Date.now(), asOf: asOfMs || null };
}

async function fafRcProbe(fafId, asOfMs, token) {
  const out = { fafId, ratingType: 'rc', cutoff: null, boards: {}, rating: null };
  if (!fafId) return out;
  const cutoffIso = fafDayEndIso(asOfMs || Date.now());
  out.cutoff = cutoffIso;
  const collected = [];
  for (const key of RC_BOARDS) {
    const lbName = FAF_LEADERBOARD_NAME[key];
    let a = null;
    try {
      a = await fafJournalRating('gamePlayerStats.player.id==' + fafId, lbName, cutoffIso, token);
      if (a.rating == null && a.status !== 200) a = await fafJournalRating('player.id==' + fafId, lbName, cutoffIso, token);
    } catch (e) { a = { status: 'error', rating: null, games: null }; }
    let rating = a.rating, games = a.games;
    // count unknown (shouldn't happen — the journal entry carries totalGames): assume a full
    // history so the board still counts (top board alone) rather than vanishing from the blend
    if (rating != null && (games == null || !isFinite(games))) games = RC_TARGET_GAMES;
    out.boards[key] = { rating, games, status: a.status };
    if (rating != null) collected.push({ rating, games });
  }
  out.rating = computeRC(collected);
  return out;
}

// ---------- auth routes ----------
async function handleAuth(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['auth','faf',...]
  const sub = parts[2] || '';

  // status endpoint always works (tells the client whether to show the FAF button + who's logged in)
  if (sub === 'me') {
    const sess = currentSession(req);
    const prof = sess ? (db.profiles[sess.fafId] || {}) : {};
    return json(res, 200, {
      enabled: FAF_OAUTH_ON,
      // publishing needs a second account (decision 51) and the sites text may link to
      approvals: APPROVALS_ON ? 1 : 0,
      // proposals to the TD team (decision 59): on with FAF login, and how long one waits
      proposals: PROPOSALS_ON ? 1 : 0, proposalDays: proposalDays(),
      linkSites: linkSites(),
      // siteAdmin is the EFFECTIVE flag (false while stood down) so every existing client check
      // stays correct without being touched. siteAdminAccount + adminStandDown exist only so the
      // toggle itself can be drawn while the powers are off.
      user: sess ? { fafId: sess.fafId, fafName: sess.fafName, discord: prof.discord || '', editor: db.editorAllowed[sess.fafId] ? 1 : 0, importer: db.importerAllowed[sess.fafId] ? 1 : 0, caster: db.casterAllowed[sess.fafId] ? 1 : 0, director: (db.directors && db.directors[sess.fafId]) ? 1 : 0, siteAdmin: isSiteAdmin(req) ? 1 : 0, siteAdminAccount: isSiteAdminAccount(req) ? 1 : 0, adminStandDown: siteAdminStoodDown(req) ? 1 : 0, allowed: (db.hostAllowed[sess.fafId] || (db.directors && db.directors[sess.fafId]) || (db.siteAdmins && db.siteAdmins[sess.fafId])) ? 1 : 0,
        // the server cannot save (see writeDB): the people who can get it fixed must see it
        saveFailing: (saveFailure && (isSiteAdmin(req) || (db.directors && db.directors[sess.fafId]))) ? { code: saveFailure.code, at: saveFailure.at } : undefined } : null
    });
  }

  // Stand down / pick back up. Guarded by the RAW account check, so a stood-down admin can
  // always reverse it. Nothing else in the app may use isSiteAdminAccount for a permission.
  if (sub === 'stand_down' && req.method === 'POST') {
    if (!isSiteAdminAccount(req)) return json(res, 403, { error: 'Site admin only' });
    const sess = currentSession(req);
    const b = await readBody(req, 4096);
    const on = !!b.on;
    const rec = db.siteAdmins[sess.fafId];
    if (!!rec.standDown === on) return json(res, 200, { ok: true, standDown: on ? 1 : 0 });
    rec.standDown = on ? 1 : 0;
    saveDB();
    audit(req, on ? 'admin_stand_down' : 'admin_stand_up', {
      actor: { kind: 'faf', fafId: sess.fafId, name: sess.fafName || sess.fafId },
      detail: on ? 'site admin powers switched OFF by themselves' : 'site admin powers switched back ON'
    });
    return json(res, 200, { ok: true, standDown: on ? 1 : 0 });
  }

  if (!FAF_OAUTH_ON) return json(res, 503, { error: 'FAF login is not configured on this server yet.' });

  if (sub === 'login') {
    prunePending();
    const state = randToken(24);
    const { verifier, challenge } = pkcePair();
    const returnTo = (url.searchParams.get('returnTo') || '/').slice(0, 300);
    db.oauthPending[state] = { verifier, exp: Date.now() + OAUTH_PENDING_TTL_MS, returnTo };
    saveDB();
    const auth = FAF_HYDRA + '/oauth2/auth?' + new URLSearchParams({
      response_type: 'code',
      client_id: FAF_CLIENT_ID,
      redirect_uri: FAF_REDIRECT_URI,
      scope: FAF_SCOPES,
      state: state,
      code_challenge: challenge,
      code_challenge_method: 'S256'
    }).toString();
    return redirect(res, auth);
  }

  if (sub === 'callback') {
    prunePending();
    const err = url.searchParams.get('error');
    if (err) return redirect(res, '/?login=denied');
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (!code || !state) return redirect(res, '/?login=error');
    const pending = db.oauthPending[state];
    if (!pending) return redirect(res, '/?login=expired');
    delete db.oauthPending[state];
    saveDB();

    // exchange the code for tokens (client_secret_post + PKCE verifier)
    let tokenResp;
    try {
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: FAF_REDIRECT_URI,
        client_id: FAF_CLIENT_ID,
        client_secret: FAF_CLIENT_SECRET,
        code_verifier: pending.verifier
      }).toString();
      tokenResp = await httpsRequest({
        host: FAF_HYDRA_HOST, path: '/oauth2/token', method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' }
      }, form);
    } catch (e) {
      return redirect(res, '/?login=error');
    }
    if (tokenResp.status !== 200) return redirect(res, '/?login=error');
    let tok;
    try { tok = JSON.parse(tokenResp.text); } catch (e) { return redirect(res, '/?login=error'); }
    const accessToken = tok.access_token;
    if (!accessToken) return redirect(res, '/?login=error');

    // resolve identity
    const ident = await fafFetchIdentity(accessToken);
    if (!ident.fafId && !ident.fafName) return redirect(res, '/?login=error');

    // create a server-side session, hand the browser an httpOnly cookie.
    // Keep the FAF token bundle so we can read the player's own data (e.g. rating) on their behalf.
    pruneSessions();
    const sid = randToken(32);
    db.sessions[sid] = { fafId: ident.fafId, fafName: ident.fafName, exp: Date.now() + SESSION_TTL_MS };
    setSessTokens(db.sessions[sid], accessToken, tok.refresh_token || null, Date.now() + ((tok.expires_in || 3600) * 1000));
    saveDB();
    setSessionCookie(res, sid, SESSION_TTL_MS);
    const dest = (pending.returnTo && pending.returnTo.charAt(0) === '/') ? pending.returnTo : '/';
    return redirect(res, dest + (dest.indexOf('?') >= 0 ? '&' : '?') + 'login=ok');
  }

  if (sub === 'logout') {
    const c = parseCookies(req);
    const tok = c[SESSION_COOKIE];
    if (tok && db.sessions[tok]) { delete db.sessions[tok]; saveDB(); }
    clearSessionCookie(res);
    // GET (link) redirects home; POST (fetch) gets JSON
    if (req.method === 'POST') return json(res, 200, { ok: true });
    return redirect(res, '/');
  }

  return json(res, 404, { error: 'Unknown auth route' });
}

// ---------- API ----------

// Every POST to a draft tournament: if what the public will read changed, the account that did it
// is noted as one of its writers (see noteContentEditor). Done around the whole handler so no
// endpoint that changes content - present or future - can forget it.
async function handleAPIWatched(req, res, url) {
  const m = (APPROVALS_ON && req.method === 'POST') ? /^\/api\/t\/([^/]+)\/[^/]+$/.exec(url.pathname) : null;
  const t0 = m ? db.tournaments[decodeURIComponent(m[1])] : null;
  const before = (t0 && t0.published === false) ? contentFp(t0) : null;
  const out = await handleAPI(req, res, url);
  if (before !== null) {
    const t = db.tournaments[t0.id];
    if (t && t.published === false && contentFp(t) !== before) { noteContentEditor(t, req); saveDB(); }
  }
  return out;
}

async function handleAPI(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const method = req.method;

  if (parts.length === 2 && parts[1] === 'tournaments' && method === 'POST') {
    const b = await readBody(req);
    // Hosting requires a FAF login (unless FAF login isn't configured yet, in which case
    // the legacy flow still applies so the site keeps working before go-live).
    const hostSess = currentSession(req);
    if (FAF_OAUTH_ON && !hostSess && !isSiteAdmin(req)) return json(res, 401, { error: 'Log in with FAF to host a tournament' });
    // A proposal (decision 59) needs no hosting rights: any FAF account may build one and send it
    // to the TD team. A few open ones per account, and not from someone banned from official events.
    const asProposal = !!b.proposal;
    if (asProposal) {
      if (!PROPOSALS_ON) return bad(res, 'Proposals need FAF login on this site');
      if (!hostSess || !hostSess.fafId) return json(res, 401, { error: 'Log in with FAF to propose a tournament' });
      const ban = activeBan(hostSess.fafId);
      if (ban) return json(res, 403, { error: 'You are banned from official tournaments' + (ban.expires ? ' until ' + String(ban.expires).slice(0, 10) : '') + ', so you cannot propose one.' });
      const open = openProposalsOf(hostSess.fafId);
      if (open >= PROPOSAL_MAX_OPEN) return bad(res, 'You have ' + open + ' proposals already (being written or waiting for the TD team). Send, finish or delete one first.');
    } else if (!canHost(req, b.admin)) {
      const pending = (db.hostRequests || []).some(r => r.fafId === (hostSess && hostSess.fafId) && r.status === 'pending');
      return json(res, 403, {
        error: pending
          ? 'Your request to host is still waiting on the site admin.'
          : 'Your FAF account is not approved to host tournaments yet. Request access from the home page.',
        needsHostApproval: 1
      });
    }
    const name = cleanName(b.name, 60);
    if (!name) return bad(res, 'Name required');
    // Links only to allowed sites (decision 51), in every text and every livestream row.
    {
      const refusedLinks = linkRefusal([b.description, b.rewards, b.sponsors, b.lobbyOptions, b.mods],
        Array.isArray(b.streams) ? b.streams.map(x => String((x && x.url) || '').trim()) : []);
      if (refusedLinks) return bad(res, refusedLinks);
    }
    // A named preset (LotS, Invitational) is restricted to global tournament directors. This
    // check is the restriction - the create form only hides the option, which stops nobody who
    // can open a browser console. The preset id is recorded on the tournament so the format it
    // claims to be is verifiable afterwards.
    let preset = null;
    if (b.presetId) {
      preset = presetById(b.presetId);
      if (!preset) return bad(res, 'Unknown format preset');
      if (preset.directorOnly && !(isSiteAdmin(req) || isDirector(req))) {
        return json(res, 403, { error: 'The ' + preset.name + ' format can only be hosted by a global tournament director' });
      }
    }
    let category = (b.category === 'official' || b.category === 'community') ? b.category : null;
    if (preset && preset.forceCategory) category = preset.forceCategory;
    // a proposal is the proposer's draft until a director takes it over and decides
    if (asProposal) category = 'community';
    if (!category) return bad(res, 'Choose whether this is an Official or Community tournament');
    const competition = b.competition === 'ffa' ? 'ffa' : 'team';
    let teamSize, formation, bracketType = 'single', ffaCfg = null, draftOrder = 'linear', plan = null;
    const pb = b.plan || {};
    const bo = (v, d) => BO_OK.indexOf(parseInt(v, 10)) >= 0 ? parseInt(v, 10) : d;
    if (competition === 'team') {
      teamSize = intIn(b.teamSize, 1, 6, 2);
      // "Premade teams" in the UI now uses the create-team / request-to-join / invite system,
      // which is the 'open' formation internally. Only 'draft' and 'open' remain as real modes.
      formation = (teamSize === 1) ? 'solo'
        : (b.formation === 'draft' ? 'draft' : 'open');
      bracketType = ['single', 'double', 'swiss'].indexOf(b.bracketType) >= 0 ? b.bracketType : 'single';
      draftOrder = cleanDraftOrder(b.draftOrder);
      if (bracketType === 'single') {
        plan = { early: bo(pb.early, 3), semi: bo(pb.semi, 3), final: bo(pb.final, 5) };
        if (pb.thirdPlace) plan.thirdPlace = 1;
        Object.assign(plan, cleanElimExtras(pb, null));   // playoffs after a qualifying bracket (decision 84)
      } else if (bracketType === 'double') {
        plan = { wb: bo(pb.wb, 3), wbFinal: bo(pb.wbFinal, 3), lb: bo(pb.lb, 3), lbFinal: bo(pb.lbFinal, 3), gf: bo(pb.gf, 5), lbHandicap: pb.lbHandicap ? 1 : 0 };
        Object.assign(plan, cleanElimExtras(pb, null));
      } else {
        plan = Object.assign({ bo: (parseInt(pb.bo, 10) === 1) ? 1 : 3, final: pb.final ? 1 : 0, finalBo: bo(pb.finalBo, 5), fast: pb.fast ? 1 : 0 }, cleanSwissExtras(pb, null));
        const planRounds = cleanSwissRounds(pb.rounds);
        if (planRounds) plan.rounds = planRounds;
      }
    } else {
      teamSize = intIn(b.teamSize, 1, 3, 1);
      formation = (teamSize === 1) ? 'solo' : 'open';
      const mode = b.mode === 'points' ? 'points' : 'elim';
      ffaCfg = {
        perMatch: intIn(b.perMatch, 2, 16, Math.min(6, Math.floor(16 / teamSize))),
        advance: intIn(b.advance, 1, 4, 1),
        mode,
        rounds: intIn(b.rounds, 1, 10, 3),
        cutTo: intIn(b.cutTo, 0, 64, 0),
        finalSize: intIn(b.finalSize, 0, 16, 0)
      };
      if (ffaCfg.cutTo === 1) ffaCfg.cutTo = 2;
      if (ffaCfg.finalSize === 1) ffaCfg.finalSize = 2;
    }
    // a Swiss with divisions (decision 77) and playoffs: every division its own, nobody picks (decision 87)
    if (competition === 'team' && bracketType === 'swiss' && cleanDivisions(b.divisions) >= 2 && plan && plan.stage2 && b.pickOpponents) return bad(res, SWISS_DIVS_NO_PICKS);
    if (competition === 'team' && bracketType === 'swiss' && plan) {
      const why = swissSplitProblem(plan, !!b.pickOpponents);
      if (why) return bad(res, why);
    }
    // nor has a qualifying bracket, which cannot end early either (decision 84)
    if (competition === 'team' && (bracketType === 'single' || bracketType === 'double') && plan && plan.stage2) {
      const why = elimPlayoffsProblem(plan, { stopAtAlive: intIn(b.stopAtAlive, 0, 128, 0), divisions: cleanDivisions(b.divisions) }, null);
      if (why) return bad(res, why);
    }
    const maxTeams = intIn(b.maxTeams, 0, 128, 0);
    const places = cleanRewardPlaces(b.rewardPlaces);
    if (places.error) return bad(res, places.error);
    const t = {
      id: uid(5), adminToken: uid(12), lateToken: uid(12),
      name, description: cleanName(b.description, 20000),
      rewards: cleanName(b.rewards, 2000), sponsors: cleanName(b.sponsors, 2000),
      prize: cleanPrize(b.prizeCurrency, b.prizeAmount),
      streams: (Array.isArray(b.streams) ? b.streams.map(x => ({ url: String((x && x.url) || '').trim().slice(0, 300), info: cleanName((x && x.info) || '', 120) || '' })).filter(x => /^https?:\/\/[^\s"'<>]+$/.test(x.url)).slice(0, 10) : []),
      category,
      published: false, archived: false, descImages: [],
      // optional: attach to an existing series right away (unknown ids are simply ignored)
      seriesId: (b.seriesId && db.series[String(b.seriesId)]) ? String(b.seriesId) : null,
      lobbyOptions: cleanName(b.lobbyOptions, 20000),
      mods: cleanName(b.mods, 500),
      competition, formation, teamSize, draftOrder, bracketType, ffaCfg,
      plan, maxTeams,
      // King / Prince: 0 = one bracket, 2-4 = that many divisions (team brackets: elimination or Swiss)
      divisions: divisionsAllowed(competition, bracketType) ? cleanDivisions(b.divisions) : 0,
      divisionNames: cleanDivisionNames(b.divisionNames) || undefined,
      preset: preset ? preset.id : null, presetName: preset ? preset.name : null,
      // opponent pick phase: off unless asked for (0 minutes = no clock, picks wait forever)
      pickOpponents: b.pickOpponents ? 1 : 0,
      pickMinutes: intIn(b.pickMinutes, 0, 1440, 0),
      pickMode: cleanPickMode(b.pickMode),
      // Swiss: how equal records are ordered ('gd' game difference, or 'beaten' - see lib/swiss.js).
      // The "3-0s pick from the 3-2s" option always seeds by the beaten score.
      tiebreak: tiebreakForPick(!!b.pickOpponents, cleanPickMode(b.pickMode), b.tiebreak),
      beatenBy: 'net',   // decision 113
      // each game of a series is reported with its map, its winner and its replay (decision 122)
      gameResults: (b.gameResults === 0 || b.gameResults === false) ? 0 : 1,
      // declared up front so the bracket can say so from the start (0 = play it out)
      stopAtAlive: intIn(b.stopAtAlive, 0, 128, 0),
      cfg: null, maps: {}, mapDb: [], mapPools: [], poolAssign: {},
      seeding: (['rating', 'random', 'manual'].indexOf(b.seeding) >= 0) ? b.seeding : 'rating',
      ratingType: (['global', '1v1', '2v2', '3v3', '4v4', 'rc'].indexOf(b.ratingType) >= 0) ? b.ratingType : (b.ratingType === 'none' ? 'none' : 'global'),
      ratingDate: b.ratingDate ? (new Date(b.ratingDate).getTime() || null) : null,
      signupMode: (['open', 'invite', 'request'].indexOf(b.signupMode) >= 0) ? b.signupMode : 'open',
      // players must give their Discord name to sign up (decision 82)
      requireDiscord: b.requireDiscord ? 1 : 0,
      // players agree their own match times; with timeApproval an organizer okays them (decision 83)
      matchTimes: b.matchTimes ? 1 : 0,
      timeApproval: (b.matchTimes && b.timeApproval) ? 1 : 0,
      playerReporting: b.playerReporting === undefined ? true : !!b.playerReporting,
      invites: [],
      veto: cleanVeto(b.veto),
      eventDate: cleanDate(b.eventDate),
      eventDays: cleanEventDays(b.eventDays) || null,
      // multi-day: does every day start at the event time, or does each have its own (lib/schedule)
      dayTimesMode: SCHED.cleanDayTimesMode(b.dayTimesMode),
      dayTimes: SCHED.cleanDayTimes(b.dayTimes, cleanEventDays(b.eventDays)),
      signupOpensAt: cleanDate(b.signupOpensAt),
      signupClosesAt: cleanDate(b.signupClosesAt),
      // Check-in deadline is stored as epoch ms (unlike the ISO date fields around it).
      checkInDeadline: (() => { const d = cleanDate(b.checkInDeadline); const ms = d ? new Date(d).getTime() : NaN; return isNaN(ms) ? null : ms; })(),
      minTeams: intIn(b.minTeams, 0, 128, 0),
      status: 'signup', createdAt: now(),
      minRating: (parseInt(b.minRating, 10) >= 0) ? parseInt(b.minRating, 10) : null,
      maxRating: (parseInt(b.maxRating, 10) > 0) ? parseInt(b.maxRating, 10) : null,
      maxTeamRating: (parseInt(b.maxTeamRating, 10) > 0) ? parseInt(b.maxTeamRating, 10) : null,
      ratingCap: (parseInt(b.ratingCap, 10) > 0) ? parseInt(b.ratingCap, 10) : null,
      organizerFafIds: (hostSess && hostSess.fafId) ? [hostSess.fafId] : [],
      organizerNames: (hostSess && hostSess.fafId) ? { [hostSess.fafId]: hostSess.fafName || '' } : {},
      createdByName: (hostSess && hostSess.fafName) || '',
      players: [], teams: [], matches: [], rounds: 0, draft: null, subs: []
    };
    // rewards by place (decision 58): only written when there are some, so other data keeps its shape
    if (places.rows.length) {
      t.rewardPlaces = places.rows;
      const rc = cleanRewardCur(b.rewardCur);
      if (rc) t.rewardCur = rc;
    }
    if (asProposal) {
      t.proposal = { by: hostSess.fafId, byName: hostSess.fafName || ('FAF ' + hostSess.fafId), at: Date.now(), state: 'draft',
        lockMaps: 0, lockFormat: 0, keep: 0, note: '', history: [] };
    }
    if (APPROVALS_ON) noteContentEditor(t, req);   // the creator wrote it, so cannot approve it
    db.tournaments[t.id] = t;
    saveDB();
    audit(req, 'tournament_created', { tournamentId: t.id, tournamentName: t.name, token: b.admin, detail: asProposal ? 'as a proposal for the TD team' : '' });
    return json(res, 200, { id: t.id, adminToken: t.adminToken });
  }

  // Link the CURRENT logged-in FAF account as a site admin by entering the master password.
  // This is the only place the password is accepted, and it always re-adds you (even if
  // another admin removed you) — so the password holder can never be locked out.
  if (parts.length === 2 && parts[1] === 'siteadmin' && method === 'POST') {
    const b = await readBody(req);
    if (!GADMIN) return bad(res, 'Site admin is not configured on the server (ADMIN_PASSWORD env var not set)');
    const sess = currentSession(req);
    if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF first, then enter the site-admin password to link this account.' });
    if (b.password !== GADMIN) return json(res, 403, { error: 'Wrong password' });
    if (!db.siteAdmins[sess.fafId]) {
      db.siteAdmins[sess.fafId] = { name: sess.fafName || ('FAF ' + sess.fafId), at: Date.now(), by: 'password' };
      saveDB();
      audit(req, 'siteadmin_linked', { actor: { kind: 'faf', fafId: sess.fafId, name: sess.fafName }, detail: 'via password' });
    }
    // The password links the account; it deliberately does NOT undo a stand-down. Standing back
    // up is a conscious click, not a side effect of typing a password for something else.
    const down = siteAdminStoodDown(req);
    return json(res, 200, { ok: true, siteAdmin: down ? 0 : 1, standDown: down ? 1 : 0,
      note: down ? 'This account is linked, but you have your site-admin powers switched off. Turn them back on from the header when you want them.' : undefined });
  }

  // ---- hosting access (only meaningful once FAF login is configured) ----

  // Where does the logged-in user stand? Drives the "request access" button.
  if (parts.length === 2 && parts[1] === 'host_status' && method === 'GET') {
    const sess = currentSession(req);
    if (!FAF_OAUTH_ON) return json(res, 200, { oauth: 0, allowed: 1, pending: 0, loggedIn: sess ? 1 : 0 });
    if (!sess) return json(res, 200, { oauth: 1, allowed: 0, pending: 0, loggedIn: 0 });
    const pending = (db.hostRequests || []).some(r => r.fafId === sess.fafId && r.status === 'pending');
    return json(res, 200, {
      oauth: 1,
      allowed: (db.hostAllowed[sess.fafId] || (db.directors && db.directors[sess.fafId])) ? 1 : 0,
      pending: pending ? 1 : 0,
      loggedIn: 1,
      name: sess.fafName || ''
    });
  }

  // Ask the site admin for hosting rights.
  if (parts.length === 2 && parts[1] === 'host_request' && method === 'POST') {
    const b = await readBody(req);
    const sess = currentSession(req);
    if (!sess) return json(res, 401, { error: 'Log in with FAF first' });
    if (db.hostAllowed[sess.fafId]) return bad(res, 'You can already host tournaments');
    const existing = (db.hostRequests || []).find(r => r.fafId === sess.fafId && r.status === 'pending');
    if (existing) return bad(res, 'You already have a request waiting');
    db.hostRequests.push({
      id: uid(8),
      fafId: sess.fafId,
      fafName: sess.fafName || ('FAF ' + sess.fafId),
      message: cleanName(b.message, 300) || '',
      at: Date.now(),
      status: 'pending',
      decidedAt: null,
      decidedBy: null
    });
    saveDB();
    audit(req, 'host_access_requested', { detail: sess.fafName || sess.fafId });
    return json(res, 200, { ok: true });
  }

  // ---- articles editor access (mirrors hosting access; needs FAF login) ----

  if (parts.length === 2 && parts[1] === 'editor_status' && method === 'GET') {
    const sess = currentSession(req);
    if (!FAF_OAUTH_ON) return json(res, 200, { oauth: 0, allowed: 0, pending: 0, loggedIn: sess ? 1 : 0 });
    if (!sess) return json(res, 200, { oauth: 1, allowed: 0, pending: 0, loggedIn: 0 });
    const pending = (db.editorRequests || []).some(r => r.fafId === sess.fafId && r.status === 'pending');
    return json(res, 200, {
      oauth: 1,
      allowed: db.editorAllowed[sess.fafId] ? 1 : 0,
      pending: pending ? 1 : 0,
      loggedIn: 1,
      name: sess.fafName || ''
    });
  }

  if (parts.length === 2 && parts[1] === 'editor_request' && method === 'POST') {
    const b = await readBody(req);
    const sess = currentSession(req);
    if (!FAF_OAUTH_ON) return bad(res, 'FAF login is not configured on this server yet');
    if (!sess) return json(res, 401, { error: 'Log in with FAF first' });
    if (db.editorAllowed[sess.fafId]) return bad(res, 'You already have articles access');
    const existing = (db.editorRequests || []).find(r => r.fafId === sess.fafId && r.status === 'pending');
    if (existing) return bad(res, 'You already have a request waiting');
    db.editorRequests.push({
      id: uid(8),
      fafId: sess.fafId,
      fafName: sess.fafName || ('FAF ' + sess.fafId),
      message: cleanName(b.message, 300) || '',
      at: Date.now(),
      status: 'pending',
      decidedAt: null,
      decidedBy: null
    });
    saveDB();
    audit(req, 'editor_access_requested', { detail: sess.fafName || sess.fafId });
    return json(res, 200, { ok: true });
  }

  // ---- Challonge importer access (mirrors editor access; needs FAF login) ----

  if (parts.length === 2 && parts[1] === 'importer_status' && method === 'GET') {
    const sess = currentSession(req);
    if (!FAF_OAUTH_ON) return json(res, 200, { oauth: 0, allowed: 0, pending: 0, loggedIn: sess ? 1 : 0 });
    if (!sess) return json(res, 200, { oauth: 1, allowed: 0, pending: 0, loggedIn: 0 });
    const pending = (db.importerRequests || []).some(r => r.fafId === sess.fafId && r.status === 'pending');
    return json(res, 200, {
      oauth: 1,
      allowed: db.importerAllowed[sess.fafId] ? 1 : 0,
      pending: pending ? 1 : 0,
      loggedIn: 1,
      name: sess.fafName || ''
    });
  }

  if (parts.length === 2 && parts[1] === 'importer_request' && method === 'POST') {
    const b = await readBody(req);
    const sess = currentSession(req);
    if (!FAF_OAUTH_ON) return bad(res, 'FAF login is not configured on this server yet');
    if (!sess) return json(res, 401, { error: 'Log in with FAF first' });
    if (db.importerAllowed[sess.fafId]) return bad(res, 'You already have importer access');
    const existing = (db.importerRequests || []).find(r => r.fafId === sess.fafId && r.status === 'pending');
    if (existing) return bad(res, 'You already have a request waiting');
    db.importerRequests.push({
      id: uid(8),
      fafId: sess.fafId,
      fafName: sess.fafName || ('FAF ' + sess.fafId),
      message: cleanName(b.message, 300) || '',
      at: Date.now(),
      status: 'pending',
      decidedAt: null,
      decidedBy: null
    });
    saveDB();
    audit(req, 'importer_access_requested', { detail: sess.fafName || sess.fafId });
    return json(res, 200, { ok: true });
  }

  // ---- the caster role (decision 107; like importer access, needs FAF login) ----
  // `allowed` is whether this account may use /casters at all (the role, or a site admin or
  // director), `role` whether it has the caster role itself.
  if (parts.length === 2 && parts[1] === 'caster_status' && method === 'GET') {
    const sess = currentSession(req);
    if (!FAF_OAUTH_ON) return json(res, 200, { oauth: 0, allowed: 0, role: 0, pending: 0, loggedIn: sess ? 1 : 0 });
    if (!sess) return json(res, 200, { oauth: 1, allowed: 0, role: 0, pending: 0, loggedIn: 0 });
    const pending = (db.casterRequests || []).some(r => r.fafId === sess.fafId && r.status === 'pending');
    return json(res, 200, {
      oauth: 1,
      allowed: mayUseCasters(req) ? 1 : 0,
      role: db.casterAllowed[sess.fafId] ? 1 : 0,
      pending: pending ? 1 : 0,
      loggedIn: 1,
      name: sess.fafName || ''
    });
  }

  if (parts.length === 2 && parts[1] === 'caster_request' && method === 'POST') {
    const b = await readBody(req);
    const sess = currentSession(req);
    if (!FAF_OAUTH_ON) return bad(res, 'FAF login is not configured on this server yet');
    if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF first' });
    if (db.casterAllowed[sess.fafId]) return bad(res, 'You are a caster already');
    if (mayUseCasters(req)) return bad(res, 'Site admins and tournament directors can use the casters page already');
    const existing = (db.casterRequests || []).find(r => r.fafId === sess.fafId && r.status === 'pending');
    if (existing) return bad(res, 'You already have a request waiting');
    db.casterRequests.push({
      id: uid(8),
      fafId: sess.fafId,
      fafName: sess.fafName || ('FAF ' + sess.fafId),
      message: cleanName(b.message, 300) || '',
      at: Date.now(),
      status: 'pending',
      decidedAt: null,
      decidedBy: null
    });
    saveDB();
    audit(req, 'caster_access_requested', { detail: sess.fafName || sess.fafId });
    return json(res, 200, { ok: true });
  }

  // FAF player lookup for the site-admin/director tools (ban list, director list) and for
  // organizers resolving a name to add a co-organizer. Uses the caller's own FAF token.
  if (parts.length === 2 && parts[1] === 'admin_lookup' && method === 'POST') {
    const b = await readBody(req);
    // site admins and directors may always look up; an organizer may look up for their own
    // tournament (b.tournamentId), since they're allowed to add co-organizers to it.
    let okAdmin = isSiteAdmin(req) || isDirector(req);
    if (!okAdmin && b.tournamentId) {
      const ot = db.tournaments[b.tournamentId];
      if (ot && isOrganizer(ot, req)) okAdmin = true;
    }
    // ...and whoever can manage a series, so they can look someone up to ban from it
    if (!okAdmin && b.seriesId) {
      const os = db.series[b.seriesId];
      if (os && canManageSeries(req, os)) okAdmin = true;
    }
    if (!okAdmin) return json(res, 403, { error: 'Organizer, director, or site admin only' });
    const login = cleanName(b.name, 40);
    if (!login) return bad(res, 'Enter a FAF name');
    // A bare number is a FAF id: resolve it to the real login so callers store a name, not "FAF 123".
    if (/^\d+$/.test(login)) {
      const tk = await fafValidToken(currentSession(req));
      const byId = await fafLookupById(login, tk);
      if (byId) return json(res, 200, { ok: true, fafId: byId.fafId, name: byId.name });
      const known = knownNameFor(login);
      return json(res, 200, { ok: true, fafId: login, name: known || ('FAF ' + login) });
    }
    const token = await fafValidToken(currentSession(req));
    if (!token) return json(res, 409, { error: 'This lookup needs your FAF login. Log out and back in, then retry.', needsRelogin: 1 });
    const found = await fafLookupPlayer(login, token);
    if (found && found.error) return bad(res, found.error);
    if (!found) return bad(res, 'No FAF player named \u201c' + login + '\u201d \u2014 names are exact');
    return json(res, 200, { ok: true, fafId: found.fafId, name: found.name });
  }

  // ---- site admin data + decisions ----
  if (parts.length === 3 && parts[1] === 'siteadmin' && method === 'POST') {
    const b = await readBody(req, 8 * 1024 * 1024);   // article_image carries base64 images up to 5MB
    const fullAdmin = isSiteAdmin(req);
    const editorSess = fullAdmin ? null : editorSession(req);
    const editor = !!editorSess;
    // A global tournament director gets a subset of the console (logs, archived, articles,
    // tournament bans) — but NOT hosting requests, editor management, or the director list.
    const director = !fullAdmin && !editor && isDirector(req);
    if (!fullAdmin && !editor && !director) return json(res, 403, { error: b.password ? 'Wrong password' : 'Site admin, director, or approved editor only' });
    const act = parts[2];
    // Editors get the articles surface and nothing else.
    const EDITOR_ACTS = ['data', 'article_save', 'article_image', 'article_delete'];
    if (editor && EDITOR_ACTS.indexOf(act) < 0) return json(res, 403, { error: 'Site admin only' });
    // What a tournament director gets on this console: everything except the SITE ADMIN list.
    // That is the one genuine escalation left - a site admin can do anything at all, including
    // removing directors and re-linking via the master password - so it stays site-admin only.
    // Everything else here (access requests, the TD roster, bans, articles, logs, archived) is
    // at or below what a director already holds: organizer rights on every official tournament,
    // and the power to appoint other directors.
    const DIRECTOR_ACTS = ['data', 'article_save', 'article_image', 'article_delete', 'ban_set', 'ban_remove',
                           'director_grant', 'director_revoke',
                           // the whole Requests tab: hosting, article editors, Challonge importers
                           'decide', 'revoke', 'grant',
                           'editor_decide', 'editor_revoke', 'editor_grant',
                           'importer_decide', 'importer_revoke', 'importer_grant',
                           // the caster role (decision 107)
                           'caster_decide', 'caster_revoke', 'caster_grant',
                           // the sites user text may link to (decision 51)
                           'link_add', 'link_remove',
                           // how long a proposal waits for the TD team (decision 59)
                           'proposal_days'];
    if (director && DIRECTOR_ACTS.indexOf(act) < 0) return json(res, 403, { error: 'Directors can\u2019t do that \u2014 site admin only' });
    if (editor && act === 'data') {
      return json(res, 200, { role: 'editor', articles: (db.articles || []).slice().sort((a, c) => (a.order || 0) - (c.order || 0) || (a.createdAt || 0) - (c.createdAt || 0)).map(a => Object.assign({}, a, { archived: a.archived ? 1 : 0 })) });
    }

    if (act === 'data') {
      const bansList = banListOf(db.tourneyBans);
      const allowed = Object.keys(db.hostAllowed).map(fid => ({
        fafId: fid, name: db.hostAllowed[fid].name || '', at: db.hostAllowed[fid].at || 0, by: db.hostAllowed[fid].by || ''
      })).sort((x, y) => y.at - x.at);
      const editorAllowed = Object.keys(db.editorAllowed).map(fid => ({
        fafId: fid, name: db.editorAllowed[fid].name || '', at: db.editorAllowed[fid].at || 0, by: db.editorAllowed[fid].by || ''
      })).sort((x, y) => y.at - x.at);
      const importerAllowed = Object.keys(db.importerAllowed).map(fid => ({
        fafId: fid, name: db.importerAllowed[fid].name || '', at: db.importerAllowed[fid].at || 0, by: db.importerAllowed[fid].by || ''
      })).sort((x, y) => y.at - x.at);
      const casterAllowed = Object.keys(db.casterAllowed).map(fid => ({
        fafId: fid, name: db.casterAllowed[fid].name || '', at: db.casterAllowed[fid].at || 0, by: db.casterAllowed[fid].by || ''
      })).sort((x, y) => y.at - x.at);

      if (director) {
        return json(res, 200, {
          role: 'director', oauth: FAF_OAUTH_ON ? 1 : 0,
          logs: db.auditLog.slice().reverse().slice(0, 500),
          archived: Object.values(db.tournaments).filter(t => t.archived).map(t => ({ id: t.id, name: t.name, status: t.status, at: t.archivedAt || 0, players: (t.players || []).length })).sort((x, y) => y.at - x.at),
          articles: (db.articles || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0) || (a.createdAt || 0) - (b.createdAt || 0)),
          bans: bansList,
          // The TD team manages its own roster and the access-request queues. This list stays
          // EXPLICIT rather than "everything minus siteAdmins": an allow-list fails closed, so a
          // key added to the admin payload later is not silently handed to directors as well.
          directors: Object.keys(db.directors || {}).map(fid => ({ fafId: fid, name: db.directors[fid].name || fid, at: db.directors[fid].at || 0, by: db.directors[fid].by || '' })).sort((x, y) => y.at - x.at),
          requests: (db.hostRequests || []).slice().reverse(),
          allowed,
          editorRequests: (db.editorRequests || []).slice().reverse(),
          editorAllowed,
          importerRequests: (db.importerRequests || []).slice().reverse(),
          importerAllowed,
          casterRequests: (db.casterRequests || []).slice().reverse(),
          casterAllowed,
          publishing: publishingQueue(req),
          proposals: PROPOSALS_ON ? proposalQueue(req) : null,
          linkSites: linkSites(), linkSitesDefault: LINKS.DEFAULT_SITES,
          me: (currentSession(req) || {}).fafId || null
          // deliberately NOT siteAdmins - see the DIRECTOR_ACTS note above
        });
      }
      return json(res, 200, {
        role: 'admin',
        oauth: FAF_OAUTH_ON ? 1 : 0,
        logs: db.auditLog.slice().reverse().slice(0, 500),   // newest first
        requests: (db.hostRequests || []).slice().reverse(),
        allowed,
        editorRequests: (db.editorRequests || []).slice().reverse(),
        editorAllowed,
        importerRequests: (db.importerRequests || []).slice().reverse(),
        importerAllowed,
        casterRequests: (db.casterRequests || []).slice().reverse(),
        casterAllowed,
        archived: Object.values(db.tournaments).filter(t => t.archived).map(t => ({
          id: t.id, name: t.name, status: t.status, at: t.archivedAt || 0, players: (t.players || []).length
        })).sort((x, y) => y.at - x.at),
        articles: (db.articles || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0) || (a.createdAt || 0) - (b.createdAt || 0)),
        directors: Object.keys(db.directors || {}).map(fid => ({ fafId: fid, name: db.directors[fid].name || fid, at: db.directors[fid].at || 0, by: db.directors[fid].by || '' })).sort((x, y) => y.at - x.at),
        siteAdmins: Object.keys(db.siteAdmins || {}).map(fid => ({ fafId: fid, name: db.siteAdmins[fid].name || fid, at: db.siteAdmins[fid].at || 0, by: db.siteAdmins[fid].by || '', standDown: db.siteAdmins[fid].standDown ? 1 : 0 })).sort((x, y) => y.at - x.at),
        me: (currentSession(req) || {}).fafId || null,
        bans: bansList,
        publishing: publishingQueue(req),
        proposals: PROPOSALS_ON ? proposalQueue(req) : null,
        linkSites: linkSites(), linkSitesDefault: LINKS.DEFAULT_SITES,
        // "live now" on the Livestream panel (decision 57): site admins only, secrets never sent
        live: LIVE.settings(),
        // the Discord bot and the webhooks site admins added (decision 110): site admins only
        discord: dcConsoleView()
      });
    }

    // How long a proposal waits for the TD team before it goes back to its proposer (decision 59).
    if (act === 'proposal_days') {
      const d = parseInt(b.days, 10);
      if (!(d >= 7 && d <= 90)) return bad(res, 'Between 7 and 90 days');
      const was = proposalDays();
      if (d === PROPOSAL_DAYS) delete db.proposalCfg; else db.proposalCfg = { days: d };
      saveDB();
      if (d !== was) audit(req, 'proposal_days_changed', { detail: was + ' -> ' + d + ' days' });
      return json(res, 200, { ok: true, days: proposalDays() });
    }

    // ---- webhooks from Discord admins (decision 110): site admins only (not in DIRECTOR_ACTS) ----
    // Where the bot may not make its own webhook (no Manage Webhooks), a Discord admin makes one in the
    // channel and a site admin adds its link here: checked with Discord, kept sealed, and used for that
    // channel and every thread in it. The log names the channel, never the link.
    if (act === 'discord_hook_add') {
      if (!dcBot) return bad(res, 'Discord is not set up on this site');
      if (!dcBot.ready()) return bad(res, 'The Discord bot is not connected right now' + (dcBot.status().error ? ': ' + dcBot.status().error : ''));
      const r = await dcBot.checkHook(String(b.url || '').slice(0, 400));
      if (r.error) return bad(res, r.error);
      dcHookStore.set(r.channelId, { id: r.id, token: r.token }, { by: actorOf(req).name || '', at: now() });
      // links in that channel or its threads that could not post work again (the next send says if not)
      for (const x of Object.values(db.tournaments)) {
        if (!x || !x.discord) continue;
        const L = dcLink(x);
        if (L && L.parentId === r.channelId && /^The bot may not post in /.test(L.error || '')) { delete L.error; delete L.errorAt; dcPut(x, L); }
      }
      saveDB();
      audit(req, 'discord_webhook_added', { detail: r.name ? '#' + r.name : 'a channel the bot cannot see' });
      const view = dcConsoleView();
      const mine = (view.hooks || []).find(h => h.key === dcHash('c', r.channelId));
      return json(res, 200, { ok: true, name: r.name, seen: r.seen ? 1 : 0, linked: mine ? mine.linked.length : 0, discord: view });
    }
    if (act === 'discord_hook_remove') {
      const key = String(b.key || '');
      const h = Object.prototype.hasOwnProperty.call(db.discordHooks || {}, key) ? db.discordHooks[key] : null;
      if (!h || !h.admin) return bad(res, 'That webhook is not on the list any more');
      const o = dcOpenJSON(h.x);
      const name = (o && o.ch && dcBot) ? dcBot.channelInfo(o.ch).name : '';
      delete db.discordHooks[key];
      saveDB();
      audit(req, 'discord_webhook_removed', { detail: name ? '#' + name : 'a channel the bot cannot see' });
      return json(res, 200, { ok: true, discord: dcConsoleView() });
    }

    // ---- "live now" settings (decision 57): site admins only (not in DIRECTOR_ACTS) ----
    // Credentials for Twitch and YouTube, how often to ask, and the window around each event day.
    // Kept in db.liveCfg; the server's environment is the fallback. A secret is write-only: the
    // console is told whether one is set and its last 4 characters, never the value, and the log
    // says what changed, never to what.
    if (act === 'live_save') {
      const cur = Object.assign({}, db.liveCfg || {});
      const next = Object.assign({}, cur);
      const changed = [];
      const ID_RE = /^[A-Za-z0-9]{1,64}$/;
      const KEY_RE = /^[A-Za-z0-9_-]{10,100}$/;
      if (b.twitchId !== undefined) {
        const v = String(b.twitchId || '').trim();
        if (v && !ID_RE.test(v)) return bad(res, 'A Twitch client id is letters and digits only');
        if (v !== (cur.twitchId || '')) { if (v) next.twitchId = v; else delete next.twitchId; changed.push('Twitch client id'); }
      }
      if (b.clearTwitchSecret) {
        if (cur.twitchSecret) { delete next.twitchSecret; changed.push('Twitch client secret (removed)'); }
      } else if (b.twitchSecret) {
        const v = String(b.twitchSecret).trim();
        if (!ID_RE.test(v)) return bad(res, 'A Twitch client secret is letters and digits only');
        if (v !== cur.twitchSecret) { next.twitchSecret = v; changed.push('Twitch client secret (replaced)'); }
      }
      if (b.clearYtKey) {
        if (cur.ytKey) { delete next.ytKey; changed.push('YouTube API key (removed)'); }
      } else if (b.ytKey) {
        const v = String(b.ytKey).trim();
        if (!KEY_RE.test(v)) return bad(res, 'That does not look like a Google API key (letters, digits, - and _)');
        if (v !== cur.ytKey) { next.ytKey = v; changed.push('YouTube API key (replaced)'); }
      }
      const eff = LIVE.settings();   // what is in force now (saved, else environment, else default)
      const num = (k, label, unit) => {
        if (b[k] === undefined || b[k] === null || b[k] === '') return null;
        const n = parseInt(b[k], 10);
        const lim = LIVE.LIMITS[k];
        if (!isFinite(n) || n < lim[0] || n > lim[1]) return label + ' must be between ' + lim[0] + ' and ' + lim[1] + ' ' + unit;
        const was = eff[k];
        if (n !== was) { next[k] = n; changed.push(label + ' ' + was + ' -> ' + n + ' ' + unit); }
        return null;
      };
      const numErr = num('twitchEvery', 'Twitch check interval', 's') || num('ytEvery', 'YouTube check interval', 's')
        || num('before', 'hours before a day starts', 'h') || num('after', 'hours after a day starts', 'h');
      if (numErr) return bad(res, numErr.charAt(0).toUpperCase() + numErr.slice(1));
      if (b.off !== undefined && !!b.off !== !!cur.off) {
        if (b.off) next.off = 1; else delete next.off;
        changed.push(b.off ? 'switched off' : 'switched on');
      }
      if (!changed.length) return json(res, 200, { ok: true, changed: 0, live: LIVE.settings() });
      if (Object.keys(next).length) db.liveCfg = next; else delete db.liveCfg;
      LIVE.configure(db.liveCfg || {});
      saveDB();
      audit(req, 'live_settings_changed', { detail: changed.join(', ') });
      return json(res, 200, { ok: true, changed: changed.length, live: LIVE.settings() });
    }
    // Try credentials before (or after) saving them: the form's values, else the saved ones.
    if (act === 'live_test') {
      const which = b.which === 'youtube' ? 'youtube' : 'twitch';
      const r = await LIVE.test(which, {
        twitchId: String(b.twitchId || '').trim(), twitchSecret: String(b.twitchSecret || '').trim(), ytKey: String(b.ytKey || '').trim()
      });
      return json(res, 200, r);
    }

    // The sites user text may link to (decision 51). Directors and site admins, logged.
    if (act === 'link_add' || act === 'link_remove') {
      const site = LINKS.cleanSite(b.site);
      if (!site) return bad(res, 'Enter a website, like twitch.tv');
      const list = linkSites().slice();
      const at = list.indexOf(site);
      if (act === 'link_add') {
        if (at >= 0) return bad(res, site + ' is already allowed');
        list.push(site);
        list.sort();
      } else {
        if (at < 0) return bad(res, site + ' is not on the list');
        list.splice(at, 1);
      }
      db.linkSites = list;
      saveDB();
      audit(req, act === 'link_add' ? 'link_site_added' : 'link_site_removed', { detail: site });
      return json(res, 200, { ok: true, sites: list });
    }

    if (act === 'decide') {
      const r = (db.hostRequests || []).find(x => x.id === b.id);
      if (!r) return bad(res, 'Request not found');
      if (r.status !== 'pending') return bad(res, 'That request was already decided');
      r.status = b.approve ? 'approved' : 'denied';
      r.decidedAt = Date.now();
      r.decidedBy = 'site admin';
      if (b.approve) db.hostAllowed[r.fafId] = { name: r.fafName, at: Date.now(), by: 'site admin' };
      saveDB();
      audit(req, b.approve ? 'host_access_granted' : 'host_access_denied', {
        actor: { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: r.fafName + ' (' + r.fafId + ')'
      });
      return json(res, 200, { ok: true });
    }

    if (act === 'revoke') {
      const entry = db.hostAllowed[b.fafId];
      if (!entry) return bad(res, 'That account is not on the list');
      delete db.hostAllowed[b.fafId];
      saveDB();
      audit(req, 'host_access_revoked', {
        actor: { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: (entry.name || '') + ' (' + b.fafId + ')'
      });
      return json(res, 200, { ok: true });
    }

    if (act === 'article_save') {
      const title = cleanName(b.title, 120);
      if (!title) return bad(res, 'Title required');
      const body2 = String(b.body || '').slice(0, 20000);
      { const refusedLinks = linkRefusal([body2]); if (refusedLinks) return bad(res, refusedLinks); }
      // Optional parent for sub-pages. A parent must be a real top-level article (no
      // grandchildren) and an article can't be its own parent.
      let parentId = b.parentId ? String(b.parentId) : null;
      if (parentId) {
        const par = (db.articles || []).find(x => x.id === parentId);
        if (!par || par.id === b.id) parentId = null;
        else if (par.parentId) return bad(res, 'Sub-pages can only be one level deep');
      }
      if (b.id) {
        const a = (db.articles || []).find(x => x.id === b.id);
        if (!a) return bad(res, 'Article not found');
        // don't let an article that already has children become a child itself
        if (parentId && (db.articles || []).some(x => x.parentId === a.id)) return bad(res, 'This page has sub-pages, so it can\u2019t become a sub-page itself');
        a.title = title; a.body = body2; a.updatedAt = Date.now();
        if (b.parentId !== undefined) a.parentId = parentId;
      } else {
        db.articles.push({ id: 'art' + uid(6), title, body: body2, parentId: parentId, order: db.articles.length, createdAt: Date.now(), updatedAt: Date.now() });
      }
      saveDB();
      audit(req, 'article_saved', {
        actor: editor ? { kind: 'editor', fafId: editorSess.fafId, name: editorSess.fafName || ('FAF ' + editorSess.fafId) } : { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: title + (b.id ? ' (edited)' : ' (created)') + (editor ? ' by articles editor' : '')
      });
      return json(res, 200, { ok: true });
    }

    if (act === 'article_image') {
      let fname;
      try { fname = saveArticleImage(b.image); } catch (e) { return bad(res, e.message); }
      return json(res, 200, { ok: true, file: fname, url: '/article-images/' + fname });
    }

    if (act === 'article_delete') {
      const art = (db.articles || []).find(a => a.id === b.id);
      if (!art) return json(res, 200, { ok: true });
      art.archived = b.restore ? 0 : 1;
      art.archivedAt = b.restore ? null : Date.now();
      saveDB();
      audit(req, b.restore ? 'article_restored' : 'article_archived', {
        actor: editor ? { kind: 'editor', fafId: editorSess.fafId, name: editorSess.fafName || ('FAF ' + editorSess.fafId) } : { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: art.title + (editor ? ' by articles editor' : '')
      });
      return json(res, 200, { ok: true });
    }

    // grant directly by FAF id, without a request
    if (act === 'grant') {
      const fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      if (db.hostAllowed[fid]) return bad(res, 'Already allowed');
      db.hostAllowed[fid] = { name: cleanName(b.name, 60) || ('FAF ' + fid), at: Date.now(), by: 'site admin' };
      saveDB();
      audit(req, 'host_access_granted', {
        actor: { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: (db.hostAllowed[fid].name) + ' (' + fid + ') \u2014 added directly'
      });
      return json(res, 200, { ok: true });
    }

    // ---- articles editor management (full admin only; editors were filtered out above) ----

    if (act === 'editor_decide') {
      const r = (db.editorRequests || []).find(x => x.id === b.id);
      if (!r) return bad(res, 'Request not found');
      if (r.status !== 'pending') return bad(res, 'That request was already decided');
      r.status = b.approve ? 'approved' : 'denied';
      r.decidedAt = Date.now();
      r.decidedBy = 'site admin';
      if (b.approve) db.editorAllowed[r.fafId] = { name: r.fafName, at: Date.now(), by: 'site admin' };
      saveDB();
      audit(req, b.approve ? 'editor_access_granted' : 'editor_access_denied', {
        actor: { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: r.fafName + ' (' + r.fafId + ')'
      });
      return json(res, 200, { ok: true });
    }

    if (act === 'editor_revoke') {
      const fid = String(b.fafId || '').trim();
      if (!db.editorAllowed[fid]) return bad(res, 'Not an editor');
      const name = db.editorAllowed[fid].name || fid;
      delete db.editorAllowed[fid];
      saveDB();
      audit(req, 'editor_access_revoked', {
        actor: { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: name + ' (' + fid + ')'
      });
      return json(res, 200, { ok: true });
    }

    if (act === 'editor_grant') {
      const fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      if (db.editorAllowed[fid]) return bad(res, 'Already an editor');
      db.editorAllowed[fid] = { name: cleanName(b.name, 60) || ('FAF ' + fid), at: Date.now(), by: 'site admin' };
      saveDB();
      audit(req, 'editor_access_granted', {
        actor: { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: (db.editorAllowed[fid].name) + ' (' + fid + ') \u2014 added directly'
      });
      return json(res, 200, { ok: true });
    }

    // ---- Challonge importer management (full admin only) ----

    if (act === 'importer_decide') {
      const r = (db.importerRequests || []).find(x => x.id === b.id);
      if (!r) return bad(res, 'Request not found');
      if (r.status !== 'pending') return bad(res, 'That request was already decided');
      r.status = b.approve ? 'approved' : 'denied';
      r.decidedAt = Date.now();
      r.decidedBy = 'site admin';
      if (b.approve) db.importerAllowed[r.fafId] = { name: r.fafName, at: Date.now(), by: 'site admin' };
      saveDB();
      audit(req, b.approve ? 'importer_access_granted' : 'importer_access_denied', {
        actor: { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: r.fafName + ' (' + r.fafId + ')'
      });
      return json(res, 200, { ok: true });
    }

    if (act === 'importer_revoke') {
      const fid = String(b.fafId || '').trim();
      if (!db.importerAllowed[fid]) return bad(res, 'Not an importer');
      const name = db.importerAllowed[fid].name || fid;
      delete db.importerAllowed[fid];
      saveDB();
      audit(req, 'importer_access_revoked', {
        actor: { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: name + ' (' + fid + ')'
      });
      return json(res, 200, { ok: true });
    }

    if (act === 'importer_grant') {
      const fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      if (db.importerAllowed[fid]) return bad(res, 'Already an importer');
      db.importerAllowed[fid] = { name: cleanName(b.name, 60) || ('FAF ' + fid), at: Date.now(), by: 'site admin' };
      saveDB();
      audit(req, 'importer_access_granted', {
        actor: { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: (db.importerAllowed[fid].name) + ' (' + fid + ') \u2014 added directly'
      });
      return json(res, 200, { ok: true });
    }

    // ---- the caster role (decision 107): site admins and directors, logged as who did it ----

    if (act === 'caster_decide') {
      const r = (db.casterRequests || []).find(x => x.id === b.id);
      if (!r) return bad(res, 'Request not found');
      if (r.status !== 'pending') return bad(res, 'That request was already decided');
      const by = actorOf(req, b.password);
      r.status = b.approve ? 'approved' : 'denied';
      r.decidedAt = Date.now();
      r.decidedBy = by.name;
      if (b.approve) db.casterAllowed[r.fafId] = { name: r.fafName, at: Date.now(), by: by.name };
      saveDB();
      audit(req, b.approve ? 'caster_access_granted' : 'caster_access_denied', { actor: by, detail: r.fafName + ' (' + r.fafId + ')' });
      return json(res, 200, { ok: true });
    }

    if (act === 'caster_revoke') {
      const fid = String(b.fafId || '').trim();
      if (!db.casterAllowed[fid]) return bad(res, 'Not a caster');
      const name = db.casterAllowed[fid].name || fid;
      delete db.casterAllowed[fid];
      saveDB();
      // the tournaments they already cast keep them: their organizers decide about those
      audit(req, 'caster_access_revoked', { actor: actorOf(req, b.password), detail: name + ' (' + fid + ')' });
      return json(res, 200, { ok: true });
    }

    if (act === 'caster_grant') {
      const fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      if (db.casterAllowed[fid]) return bad(res, 'Already a caster');
      const by = actorOf(req, b.password);
      db.casterAllowed[fid] = { name: cleanName(b.name, 60) || ('FAF ' + fid), at: Date.now(), by: by.name };
      // a request waiting from the same account is answered by this
      for (const r of (db.casterRequests || [])) {
        if (r.fafId === fid && r.status === 'pending') { r.status = 'approved'; r.decidedAt = Date.now(); r.decidedBy = by.name; }
      }
      saveDB();
      audit(req, 'caster_access_granted', { actor: by, detail: db.casterAllowed[fid].name + ' (' + fid + '), added directly' });
      return json(res, 200, { ok: true });
    }

    // ---- global tournament directors (site admin only) ----
    // ---- site admins (site admin only): add/remove other site admins by FAF id ----
    if (act === 'siteadmin_grant') {
      if (!fullAdmin) return json(res, 403, { error: 'Site admin only' });
      const fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      if (db.siteAdmins[fid]) return bad(res, 'Already a site admin');
      const me = (currentSession(req) || {});
      db.siteAdmins[fid] = { name: cleanName(b.name, 60) || ('FAF ' + fid), at: Date.now(), by: me.fafName || 'site admin' };
      saveDB();
      audit(req, 'siteadmin_granted', { actor: actorOf(req, null), detail: db.siteAdmins[fid].name + ' (' + fid + ')' });
      return json(res, 200, { ok: true });
    }
    if (act === 'siteadmin_revoke') {
      if (!fullAdmin) return json(res, 403, { error: 'Site admin only' });
      const fid = String(b.fafId || '').trim();
      if (!db.siteAdmins[fid]) return bad(res, 'Not a site admin');
      // You can remove anyone (including yourself); the password can always re-link. But keep at
      // least a soft guard against removing the very last admin by accident.
      if (Object.keys(db.siteAdmins).length <= 1) return bad(res, 'Can\u2019t remove the last site admin. Add another first (the password can always re-link you).');
      const nm = db.siteAdmins[fid].name || fid;
      delete db.siteAdmins[fid];
      saveDB();
      audit(req, 'siteadmin_revoked', { actor: actorOf(req, null), detail: nm + ' (' + fid + ')' });
      return json(res, 200, { ok: true });
    }

    // Directors manage their own roster (site admins too, of course). The audit actor used to be
    // the hardcoded string "Site admin" on both of these, so the log could not tell you WHO
    // appointed a director - harmless while only one role could do it, wrong now that a director
    // can. actorOf(req) names the real account.
    if (act === 'director_grant') {
      if (!fullAdmin && !director) return json(res, 403, { error: 'Site admin or tournament director only' });
      const fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      if (db.directors[fid]) return bad(res, 'Already a director');
      const actor = actorOf(req, null);
      db.directors[fid] = { name: cleanName(b.name, 60) || ('FAF ' + fid), at: Date.now(), by: actor.name || (fullAdmin ? 'site admin' : 'director') };
      if (!db.hostAllowed[fid]) db.hostAllowed[fid] = { name: db.directors[fid].name, at: Date.now(), by: 'director grant' };
      saveDB();
      audit(req, 'director_granted', { actor: actor, detail: db.directors[fid].name + ' (' + fid + ')' });
      return json(res, 200, { ok: true });
    }
    if (act === 'director_revoke') {
      if (!fullAdmin && !director) return json(res, 403, { error: 'Site admin or tournament director only' });
      const fid = String(b.fafId || '').trim();
      if (!db.directors[fid]) return bad(res, 'Not a director');
      // Soft guard, mirroring the site-admin one: never let the console end up with no directors
      // at all, which would leave every official tournament without its global organizers.
      if (Object.keys(db.directors).length <= 1) return bad(res, 'Can\u2019t remove the last tournament director. Add another first.');
      const nm = db.directors[fid].name || fid;
      delete db.directors[fid];
      saveDB();
      audit(req, 'director_revoked', { actor: actorOf(req, null), detail: nm + ' (' + fid + ')' });
      return json(res, 200, { ok: true });
    }

    // ---- tournament bans (site admin OR director) ----
    if (act === 'ban_set') {
      const fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      const exp = parseBanExpiry(b.expires);
      if (!exp.ok) return bad(res, 'Invalid expiry date');
      const existed = !!db.tourneyBans[fid];
      db.tourneyBans[fid] = makeBanRecord(db.tourneyBans[fid], fid, b.name, b.reason, exp.value, actorOf(req, b.password).name || 'Site admin');
      saveDB();
      audit(req, existed ? 'tourney_ban_updated' : 'tourney_ban_set', { actor: actorOf(req, b.password), detail: db.tourneyBans[fid].name + ' (' + fid + ')' + (exp.value ? ' until ' + exp.value.slice(0, 10) : ' (no expiry)') });
      return json(res, 200, { ok: true });
    }
    if (act === 'ban_remove') {
      const fid = String(b.fafId || '').trim();
      if (!db.tourneyBans[fid]) return bad(res, 'Not banned');
      const nm = db.tourneyBans[fid].name || fid;
      delete db.tourneyBans[fid];
      saveDB();
      audit(req, 'tourney_ban_removed', { actor: actorOf(req, b.password), detail: nm + ' (' + fid + ')' });
      return json(res, 200, { ok: true });
    }

    return bad(res, 'Unknown site admin action');
  }

  // import a completed tournament from Challonge (site admin only)
  if (parts.length === 2 && parts[1] === 'import_challonge' && method === 'POST') {
    const b = await readBody(req);
    if (!isSiteAdmin(req) && !isImporter(req)) return json(res, 403, { error: 'Not authorized to import \u2014 ask a site admin for importer access' });
    let cid = String(b.tournament || '').trim();
    if (!cid) return bad(res, 'Enter a Challonge tournament URL or ID');
    // accept a full URL or bare id: challonge.com/abc123 or challonge.com/subdomain/abc123
    const m = cid.match(/challonge\.com\/([^\/?#]+(?:\/[^\/?#]+)?)/i);
    if (m) cid = m[1];
    cid = cid.replace(/^\/+|\/+$/g, '');
    // subdomain tournaments use "subdomain-id" in the API
    if (cid.indexOf('/') >= 0) { const pp = cid.split('/'); cid = pp[0] + '-' + pp[1]; }
    const apiKey = String(b.apiKey || '').trim();
    if (!apiKey) return bad(res, 'Enter your Challonge API key');
    try {
      const raw = await challonge.fetchTournament(cid, apiKey);
      const conv = challonge.convert(raw, {});
      // avoid duplicate import of the same Challonge URL
      for (const ex of Object.values(db.tournaments)) {
        if (ex.imported && ex.sourceUrl && conv.sourceUrl && ex.sourceUrl === conv.sourceUrl) {
          return bad(res, 'That Challonge tournament has already been imported.');
        }
      }
      // An import is a new public page too: with approvals it arrives as a draft the importer has
      // already requested to publish, and a director who did not import it approves it (decision 51).
      const imSess = currentSession(req);
      if (APPROVALS_ON && imSess && imSess.fafId) {
        conv.published = false;
        noteContentEditor(conv, req);
        conv.publishReq = { by: imSess.fafId, byName: imSess.fafName || ('FAF ' + imSess.fafId), at: Date.now(), fp: contentFp(conv), publishAt: null };
      }
      db.tournaments[conv.id] = conv;
      saveDB();
      if (conv.publishReq) audit(req, 'tournament_publish_requested', { tournamentId: conv.id, tournamentName: conv.name, detail: 'imported from Challonge' });
      return json(res, 200, { ok: true, id: conv.id, name: conv.name, needsApproval: conv.publishReq ? 1 : 0 });
    } catch (e) {
      return bad(res, e.message || 'Import failed');
    }
  }

  // Tournaments the logged-in user organizes (or is a director over) — sources for "copy".
  if (parts.length === 2 && parts[1] === 'my_tournaments' && method === 'GET') {
    const sess = currentSession(req);
    if (!sess) return json(res, 200, { tournaments: [] });
    const mine = Object.values(db.tournaments).filter(t => !t.archived && (
      (Array.isArray(t.organizerFafIds) && t.organizerFafIds.indexOf(sess.fafId) >= 0) ||
      (isOfficial(t) && db.directors[sess.fafId])
    )).sort((a, c) => (c.createdAt || 0) - (a.createdAt || 0)).map(t => {
      // canCopyMaps is deliberately narrower than "appears in this list": a director sees every
      // official tournament here (they organize them) but may only copy maps out of the ones
      // they actually run. The counts are zeroed too, so the list does not leak pool sizes.
      const may = canManageMaps(t, req, {});
      return { id: t.id, name: t.name, category: t.category || null, status: t.status, eventDate: t.eventDate || null,
        mapCount: may ? (t.mapDb || []).length : 0, poolCount: may ? (t.mapPools || []).length : 0,
        canCopyMaps: may ? 1 : 0 };
    });
    return json(res, 200, { tournaments: mine });
  }

  // Named format presets (LotS, Invitational). Everyone can see that they exist; only global
  // tournament directors and site admins get the settings, and only they may create with one.
  if (parts.length === 2 && parts[1] === 'presets' && method === 'GET') {
    const may = isSiteAdmin(req) || isDirector(req);
    return json(res, 200, { presets: presetsFor(may), may: !!may });
  }

  // ---------- tournament series ----------
  // A series is only a grouping label: editions are independent tournaments that share a name.
  // Anyone can read; site admins and directors create and edit them.
  if (parts.length === 2 && parts[1] === 'series' && method === 'GET') {
    sweepScheduledPublishes();
    const sctx = draftViewerCtx(req);
    const out = Object.values(db.series).map(s => {
      const eds = Object.values(db.tournaments).filter(t => t.seriesId === s.id && !t.archived && listVisible(t, sctx));
      const latest = eds.slice().sort((a, c) => (tourneyMs(c) - tourneyMs(a)))[0] || null;
      const act = seriesActivity(s.id);
      return {
        id: s.id, name: s.name, description: s.description || '',
        color: s.color || autoSeriesColor(s.name),
        category: s.category || null,
        editions: eds.length,
        activeCount: act.active,
        lastMs: act.lastMs,
        latestName: latest ? latest.name : null,
        latestId: latest ? latest.id : null,
        latestDate: latest ? (latest.eventDate || null) : null
      };
    // running series first, then by most recent activity (newest at the top), so dormant series
    // fall to the bottom instead of being mixed in.
    }).sort((a, b) => (b.activeCount > 0) - (a.activeCount > 0) || b.lastMs - a.lastMs || String(a.name).localeCompare(String(b.name)));
    return json(res, 200, { series: out });
  }

  if (parts.length === 3 && parts[1] === 'series' && method === 'GET') {
    sweepScheduledPublishes();
    const s = db.series[parts[2]];
    if (!s) return json(res, 404, { error: 'Series not found' });
    // This used to let a director see EVERY draft in a series, community ones included.
    const dctx = draftViewerCtx(req);
    const eds = Object.values(db.tournaments)
      .filter(t => t.seriesId === s.id && !t.archived)
      .filter(t => listVisible(t, dctx))
      .sort((a, c) => tourneyMs(c) - tourneyMs(a))
      .map(t => ({
        id: t.id, name: t.name, status: t.status, category: t.category || null,
        published: t.published !== false ? 1 : 0,
        canManage: ctxCanManage(t, dctx) ? 1 : 0,
        competition: t.competition, bracketType: t.bracketType, teamSize: t.teamSize,
        players: (t.players || []).length, teams: (t.teams || []).length,
        eventDate: t.eventDate || null, eventDays: (t.eventDays && t.eventDays.length) ? t.eventDays.slice() : null, abandoned: t.abandoned ? 1 : 0,
        // needed by statusPillLabel: `status` is 'signup' from creation, including while waiting
        // for a scheduled opening, so without this the series page says "Signups open" too early
        signupOpensAt: t.signupOpensAt || null,
        championTeamId: tournamentChampion(t),
        champion: tournamentChampion(t) ? ((t.teams || []).find(x => x.id === tournamentChampion(t)) || {}).name || null : null
      }));
    const canEdit = canManageSeries(req, s);
    return json(res, 200, {
      series: { id: s.id, name: s.name, description: s.description || '', color: s.color || autoSeriesColor(s.name), category: s.category || null },
      editions: eds,
      canEdit,
      bans: canEdit ? banListOf(s.bans) : undefined   // who is banned is managers' business
    });
  }

  if (parts.length === 2 && parts[1] === 'series' && method === 'POST') {
    const b = await readBody(req);
    // Anyone allowed to host a tournament may create a series (that already covers site admins,
    // directors and the approved-host list). Renaming or deleting an existing series is limited
    // to whoever created it, plus site admins and directors — so a host can't rename or delete
    // somebody else's (e.g. an official) series.
    if (!canHost(req, null)) return json(res, 403, { error: 'Tournament hosting permission required' });
    const act = String(b.action || 'create');
    const sess = currentSession(req);
    const canManage = (s2) => canManageSeries(req, s2);
    if (act === 'create') {
      const name = cleanName(b.name, 80);
      if (!name) return bad(res, 'Enter a series name');
      { const refusedLinks = linkRefusal([b.description]); if (refusedLinks) return bad(res, refusedLinks); }
      if (Object.values(db.series).some(s2 => s2.name.toLowerCase() === name.toLowerCase())) return bad(res, 'A series with that name already exists');
      const id = uid(8);
      db.series[id] = {
        id, name, description: cleanName(b.description, 4000) || '',
        color: cleanSeriesColor(b.color) || autoSeriesColor(name),
        category: cleanSeriesCategory(b.category),
        at: now(), by: actorOf(req, null).name, byFafId: (sess && sess.fafId) || null
      };
      saveDB();
      audit(req, 'series_created', { detail: name });
      return json(res, 200, { ok: true, id });
    }
    // ---- per-series bans (whoever can manage the series) ----
    // Same record and the same expiry behaviour as a global ban, but scoped to every tournament
    // carrying this seriesId - the natural unit for a recurring event with a repeat offender.
    if (act === 'ban_set' || act === 'ban_remove') {
      const ser = db.series[String(b.id || '')];
      if (!ser) return bad(res, 'Series not found');
      if (!canManage(ser)) return json(res, 403, { error: 'Only the series owner, a director or a site admin can do that' });
      const fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      ser.bans = ser.bans || {};
      if (act === 'ban_remove') {
        if (!ser.bans[fid]) return bad(res, 'Not banned from this series');
        const nm = ser.bans[fid].name || fid;
        delete ser.bans[fid];
        saveDB();
        audit(req, 'series_ban_removed', { detail: nm + ' (' + fid + ') from series ' + ser.name });
        return json(res, 200, { ok: true });
      }
      const exp = parseBanExpiry(b.expires);
      if (!exp.ok) return bad(res, 'Invalid expiry date');
      const existed = !!ser.bans[fid];
      ser.bans[fid] = makeBanRecord(ser.bans[fid], fid, b.name, b.reason, exp.value, actorOf(req, null).name);
      saveDB();
      audit(req, existed ? 'series_ban_updated' : 'series_ban_set', {
        detail: ser.bans[fid].name + ' (' + fid + ') from series ' + ser.name +
          (exp.value ? ' until ' + exp.value.slice(0, 10) : ' (no expiry)')
      });
      return json(res, 200, { ok: true });
    }

    if (act === 'update') {
      const s2 = db.series[String(b.id || '')];
      if (!s2) return bad(res, 'Series not found');
      if (!canManage(s2)) return json(res, 403, { error: 'Only an organizer of a tournament in this series (or its creator, a director, or a site admin) can edit it' });
      { const refusedLinks = linkRefusal([b.description]); if (refusedLinks) return bad(res, refusedLinks); }
      if (b.name !== undefined) { const n = cleanName(b.name, 80); if (!n) return bad(res, 'Enter a series name'); s2.name = n; }
      if (b.description !== undefined) s2.description = cleanName(b.description, 4000) || '';
      if (b.color !== undefined) { const c = cleanSeriesColor(b.color); if (c) s2.color = c; }
      if (b.category !== undefined) s2.category = cleanSeriesCategory(b.category);
      saveDB();
      audit(req, 'series_updated', { detail: s2.name });
      return json(res, 200, { ok: true });
    }
    if (act === 'delete') {
      const s2 = db.series[String(b.id || '')];
      if (!s2) return bad(res, 'Series not found');
      if (!canManage(s2)) return json(res, 403, { error: 'Only an organizer of a tournament in this series (or its creator, a director, or a site admin) can delete it' });
      for (const t of Object.values(db.tournaments)) if (t.seriesId === s2.id) t.seriesId = null;
      delete db.series[s2.id];
      saveDB();
      audit(req, 'series_deleted', { detail: s2.name });
      return json(res, 200, { ok: true });
    }
    return bad(res, 'Unknown action');
  }

  if (parts.length === 2 && parts[1] === 'tournaments' && method === 'GET') {
    sweepScheduledPublishes();   // flip any drafts whose scheduled publish time has passed
    sweepProposals();            // proposals whose time with the TD team ran out go back (decision 59)
    sweepQualifications();       // invite qualifiers from any child that has finished
    const dctx = draftViewerCtx(req);
    const list = Object.values(db.tournaments)
      .filter(t => !t.archived && listVisible(t, dctx))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(t => ({
        id: t.id, name: t.name, status: t.status, category: t.category || null,
        published: t.published !== false ? 1 : 0,
        publishAt: t.publishAt || null,
        // a director sees community drafts but cannot manage them - the client needs to say so
        canManage: ctxCanManage(t, dctx) ? 1 : 0,
        competition: t.competition, bracketType: t.bracketType,
        teamSize: t.teamSize, players: t.players.length,
        teams: t.teams.length, createdAt: t.createdAt,
        imported: t.imported || false,
        eventDate: t.eventDate || null,
        eventDays: (t.eventDays && t.eventDays.length) ? t.eventDays.slice() : null,
        signupClosesAt: t.signupClosesAt || null,
        minTeams: t.minTeams || 0,
        challongeDate: t.challongeDate || null,
        abandoned: t.abandoned ? 1 : 0,
        signupOpensAt: t.signupOpensAt || null,
        minRating: t.minRating != null ? t.minRating : null,
        maxRating: t.maxRating != null ? t.maxRating : null,
        maxTeamRating: t.maxTeamRating != null ? t.maxTeamRating : null,
        ratingCap: t.ratingCap != null ? t.ratingCap : null,
        prize: (t.prize && t.prize.currency && t.prize.amount != null) ? t.prize : null,
        // the home page filters by series and the calendar shows each day's own start time
        seriesId: (t.seriesId && db.series[t.seriesId]) ? t.seriesId : null,
        seriesName: (t.seriesId && db.series[t.seriesId]) ? db.series[t.seriesId].name : null,
        dayTimesMode: t.dayTimesMode || null,
        dayTimes: (t.dayTimes && Object.keys(t.dayTimes).length) ? Object.assign({}, t.dayTimes) : null,
        // what the viewer is here: organizer (named, not via a director's blanket rights), player
        // or caster. Absent for everyone else, which is most rows for most viewers.
        me: viewerRolesIn(t, dctx) || undefined,
        // a draft's publishing state (decision 51): only drafts the viewer can see reach here
        pub: (APPROVALS_ON && t.published === false) ? draftPubState(t, req) : undefined,
        // a proposal's state (decision 59), while it is not published
        prop: (PROPOSALS_ON && t.proposal && t.published === false) ? proposalListState(t, dctx) : undefined,
        // the drafts table (decision 126): who organizes a draft (for those who may manage it: who
        // organizes is organizers' and site admins' business) and when anything last happened in it
        orgs: (t.published === false && ctxCanManage(t, dctx)) ? organizerNamesOf(t) : undefined,
        edited: t.published === false ? Math.max(t.editedAt || 0, ((t.log || [])[(t.log || []).length - 1] || {}).at || 0, t.createdAt || 0) : undefined
      }));
    return json(res, 200, list);
  }

  // ---- the /casters page (decision 107): every tournament and who casts it ----
  // For the caster role, site admins and directors. Drafts as a tournament director sees them (not
  // someone else's proposal still being written); imported tournaments are history with nothing
  // to cast. `canJoin`: the viewer may sign up to cast it (not over, not playing in it, not yet a
  // caster), the rule caster_join enforces.
  if (parts.length === 2 && parts[1] === 'casters' && method === 'GET') {
    const sess = currentSession(req);
    if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF first' });
    if (!mayUseCasters(req)) return json(res, 403, { error: 'Only casters, site admins and tournament directors can open this page' });
    sweepScheduledPublishes();
    sweepProposals();
    const fid = sess.fafId;
    const ctx = casterDraftCtx(req);
    // site admins and directors assign casters (decision 108): the casters (the role) to pick from,
    // and per tournament who of them may still be put on it (not casting it, not playing in it)
    const manage = mayAssignCasters(req);
    const roster = manage ? Object.keys(db.casterAllowed).map(cf => ({ fafId: cf, name: db.casterAllowed[cf].name || ('FAF ' + cf) }))
      .sort((x, y) => String(x.name).localeCompare(String(y.name))) : null;
    const list = Object.values(db.tournaments)
      .filter(t => !t.archived && !t.imported && (t.published !== false || canSeeDraft(t, ctx)))
      .map(t => {
        const cnames = t.casterNames || {};
        const casters = (t.casterFafIds || []).map(cf => ({ fafId: cf, name: cnames[cf] || ('FAF ' + cf) }));
        const mine = casters.some(c => c.fafId === fid);
        const plays = (t.players || []).some(p => p.fafId === fid);
        const over = t.status === 'finished' || !!t.abandoned;
        return {
          id: t.id, name: t.name, status: t.status, category: t.category || null,
          published: t.published !== false ? 1 : 0, abandoned: t.abandoned ? 1 : 0,
          competition: t.competition, bracketType: t.bracketType, teamSize: t.teamSize,
          players: (t.players || []).length, teams: (t.teams || []).length, createdAt: t.createdAt || 0,
          eventDate: t.eventDate || null,
          eventDays: (t.eventDays && t.eventDays.length) ? t.eventDays.slice() : null,
          dayTimesMode: t.dayTimesMode || null,
          dayTimes: (t.dayTimes && Object.keys(t.dayTimes).length) ? Object.assign({}, t.dayTimes) : null,
          signupOpensAt: t.signupOpensAt || null, signupClosesAt: t.signupClosesAt || null,
          seriesName: (t.seriesId && db.series[t.seriesId]) ? db.series[t.seriesId].name : null,
          casters,
          mine: mine ? 1 : 0,
          plays: plays ? 1 : 0,
          canJoin: (!over && !plays && !mine) ? 1 : 0,
          assignable: (manage && !over) ? roster.map(c => c.fafId).filter(cf => !casters.some(c => c.fafId === cf) && !(t.players || []).some(p => p.fafId === cf)) : undefined
        };
      });
    return json(res, 200, { me: { fafId: fid, name: sess.fafName || '' }, role: hasCasterRole(req) ? 1 : 0, manage: manage ? 1 : 0, roster: roster || undefined, list });
  }

  if (parts.length === 2 && parts[1] === 'halloffame' && method === 'GET') {
    // Players only, keyed by FAF id, across every published, non-archived tournament. A team's
    // win counts for every player on it - that is what a player's tally means. With divisions every
    // division's winning team gets a win (decision 123: the Prince division's winners got none).
    // ?q= finds a player by name (part of it) or by exact FAF id, ?page= pages through 100 at a time;
    // `rank` is always the place on the whole board. Only FAF accounts count: a player who signed up
    // with theirs, or one a site admin or a tournament director linked to theirs afterwards (decision
    // 123: tournaments from before FAF login, and imported Challonge entries, which may be teams, so
    // several accounts). An imported tournament also counts the winners added on its Admin tab
    // (decision 60). `since` is the first tournament that counts; `won` lists each player's wins,
    // each with its date and who won it with them (decision 124: a name opens them on the page).
    const players = {};   // fafId -> { fafId, name, wins, entered, won }
    let since = null;
    const rowFor = (fid, name) => {
      if (!players[fid]) players[fid] = { fafId: fid, name, wins: 0, entered: 0, won: [] };
      return players[fid];
    };
    for (const t of Object.values(db.tournaments)) {
      if (t.published === false || t.archived) continue;
      const entered = {}, won = {};
      const enter = acc => {
        if (!acc || !acc.fafId || entered[acc.fafId]) return;
        entered[acc.fafId] = 1;
        const r = rowFor(String(acc.fafId), acc.name);
        r.entered++;
        if (acc.name) r.name = acc.name;
      };
      const win = (acc, info) => {
        if (!acc || !acc.fafId || won[acc.fafId]) return;
        enter(acc);
        won[acc.fafId] = 1;
        const r = rowFor(String(acc.fafId), acc.name);
        r.wins++;
        r.won.push(Object.assign({ id: t.id }, info));
      };
      for (const p of (t.players || [])) for (const acc of hofAccounts(p)) enter(acc);
      if (t.imported) for (const w of (t.hofWinners || [])) if (w && w.fafId) enter({ fafId: String(w.fafId), name: w.name });
      if (t.status === 'finished') {
        // Who won it together (decision 124): everyone on the winning team, so a player's wins can say
        // who with. A player without a FAF account is named as they played; an imported entry without
        // one is a Challonge entry, not a player, so it is left out.
        const date = t.imported ? String(t.challongeDate || '') : String(t.eventDate || (t.finishedAt ? new Date(t.finishedAt).toISOString() : ''));
        const groups = hofChampions(t).map(c => {
          const champ = (t.teams || []).find(x => x.id === c.teamId);
          const members = [];
          const add = acc => { if (!acc.fafId || !members.some(x => x.fafId === acc.fafId)) members.push(acc); };
          for (const pid of (champ ? champ.playerIds || [] : [])) {
            const p = (t.players || []).find(x => x.id === pid);
            if (!p) continue;
            const accs = hofAccounts(p);
            if (accs.length) accs.forEach(add);
            else if (!t.imported) add({ fafId: null, name: p.name });
          }
          return { label: c.label, team: champ ? champ.name : '', members, add };
        });
        // an imported tournament's winners added by hand (decision 60) won it with its champion
        const hand = t.imported ? (t.hofWinners || []).filter(w => w && w.fafId).map(w => ({ fafId: String(w.fafId), name: w.name })) : [];
        if (hand.length && !groups.length) {
          const members = [];
          groups.push({ label: t.name, team: '', members, add: acc => { if (!members.some(x => x.fafId === acc.fafId)) members.push(acc); } });
        }
        hand.forEach(acc => groups[0].add(acc));
        for (const g of groups) {
          for (const acc of g.members) {
            if (!acc.fafId) continue;
            win(acc, { name: g.label, date, team: g.members.length > 1 ? (g.team || '') : '', mates: g.members.filter(x => x !== acc).map(x => x.name || '') });
          }
        }
      }
      if (Object.keys(entered).length) {
        const at = t.imported ? (Date.parse(t.challongeDate || '') || t.createdAt) : t.createdAt;
        if (at && (since === null || at < since)) since = at;
      }
    }
    const all = Object.values(players)
      .filter(p => p.wins > 0 || p.entered > 0)
      .sort((a, b) => b.wins - a.wins || b.entered - a.entered || String(a.name || '').localeCompare(String(b.name || '')));
    all.forEach((p, i) => { p.rank = i + 1; });
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 60);
    const hits = q ? all.filter(p => String(p.name || '').toLowerCase().indexOf(q) >= 0 || String(p.fafId) === q) : all;
    const PER = 100;
    const pages = Math.max(1, Math.ceil(hits.length / PER));
    let page = parseInt(url.searchParams.get('page'), 10) || 1;
    page = Math.min(Math.max(1, page), pages);
    return json(res, 200, { players: hits.slice((page - 1) * PER, page * PER), total: hits.length, all: all.length, page, pages, perPage: PER, q,
      since: since ? new Date(since).toISOString().slice(0, 10) : null });
  }

  if (parts.length === 2 && parts[1] === 'articles' && method === 'GET') {
    const archivedIds = new Set((db.articles || []).filter(a => a.archived).map(a => a.id));
    const arts = (db.articles || []).filter(a => !a.archived && !(a.parentId && archivedIds.has(a.parentId)))
      .slice().sort((a, b) => (a.order || 0) - (b.order || 0) || (a.createdAt || 0) - (b.createdAt || 0));
    return json(res, 200, arts);
  }

  if (parts.length === 3 && parts[1] === 'my' && parts[2] === 'profile' && method === 'POST') {
    const sess = currentSession(req);
    if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF first' });
    const b = await readBody(req);
    // permissive: Discord handles are 2-32 chars (legacy Name#1234 allowed); strip HTML-dangerous chars
    const discord = String(b.discord || '').trim().replace(/[<>"'&\\]/g, '').slice(0, 40);
    // A tournament this account is in that asks for a Discord name (decision 82) keeps it: it can be
    // changed, not removed, until the player withdraws or the tournament is over.
    if (discord.length < 2) {
      const needs = Object.values(db.tournaments || {}).find(x => x && x.requireDiscord && x.status !== 'finished' && !x.archived && !x.abandoned
        && (x.players || []).some(p => p.fafId === sess.fafId));
      if (needs) return bad(res, needs.name + ' needs your Discord username (2 characters or more) while you are signed up there. You can change it, but not remove it.');
    }
    if (!db.profiles[sess.fafId]) db.profiles[sess.fafId] = {};
    db.profiles[sess.fafId].discord = discord;   // empty string clears it
    db.profiles[sess.fafId].updatedAt = Date.now();
    saveDB();
    return json(res, 200, { ok: true, discord });
  }

  if (parts.length === 3 && parts[1] === 'my' && parts[2] === 'pending' && method === 'GET') {
    const sess = currentSession(req);
    const out = [];
    if (sess && sess.fafId) {
      for (const t of Object.values(db.tournaments)) {
        if (t.archived || t.published === false) continue;
        // this loop already visits every tournament, so it is the cheapest place to catch a
        // FAF rename across all of them rather than only the one being viewed
        if (syncFafName(t, req)) saveDB();
        const meP = (t.players || []).find(p => p.fafId === sess.fafId);
        // invited but not signed up yet
        if (!meP && t.status === 'signup' && (t.invites || []).some(i => i.fafId === sess.fafId)) {
          out.push({ tId: t.id, tName: t.name, type: 'invite', tab: 'players', text: 'You are invited \u2014 sign up now' });
        }
        // organizer: signup requests waiting for review
        if (Array.isArray(t.organizerFafIds) && t.organizerFafIds.indexOf(sess.fafId) >= 0) {
          const nReq = (t.players || []).filter(p => p.pending).length;
          if (nReq) out.push({ tId: t.id, tName: t.name, type: 'requests', tab: t.formation === 'draft' ? 'teams' : 'players', text: nReq + ' signup request' + (nReq === 1 ? ' awaits' : 's await') + ' your review' });
          // match times (decision 83): agreed times waiting for an OK, and matches past their play-by date
          const nOk = timesWaiting(t).length, nLate = timesLate(t).length;
          if (nOk) out.push({ tId: t.id, tName: t.name, type: 'times', tab: 'schedule', text: nOk + ' match time' + (nOk === 1 ? ' waits' : 's wait') + ' for your OK' });
          if (nLate) out.push({ tId: t.id, tName: t.name, type: 'late', tab: 'schedule', text: nLate + ' match' + (nLate === 1 ? ' is' : 'es are') + ' past the play-by date' });
        }
        if (!meP) continue;
        // score submissions awaiting MY team's confirmation
        if (meP.teamId && Array.isArray(t.matches)) {
          for (const m of t.matches) {
            if (!m.pendingReport) continue;
            const other = m.pendingReport.byTeam === m.team1 ? m.team2 : m.team1;
            if (other === meP.teamId) {
              out.push({ tId: t.id, tName: t.name, type: 'confirm', tab: 'bracket', text: 'Confirm the reported score (' + m.pendingReport.score1 + '\u2013' + m.pendingReport.score2 + ')' });
              break;
            }
          }
        }
        // match times (decision 83): a time the other side proposed, or a match with none yet
        if (t.matchTimes && meP.teamId && t.status === 'running') {
          for (const m of (t.matches || [])) {
            if (!timeOpen(m) || (m.team1 !== meP.teamId && m.team2 !== meP.teamId)) continue;
            const opp = tTeamName(t, m.team1 === meP.teamId ? m.team2 : m.team1);
            if (m.timeProp && m.timeProp.team !== meP.teamId) {
              out.push({ tId: t.id, tName: t.name, type: 'time', tab: 'schedule', text: opp + ' proposed a time for your match: accept it or propose another' });
            } else if (!m.time && !m.timeProp) {
              const w = roundWindowOf(t, m);
              out.push({ tId: t.id, tName: t.name, type: 'time', tab: 'schedule', text: 'Agree a time for your match vs ' + opp + (w && w.by ? ' (play by ' + timeText(w.by) + ')' : '') });
            }
          }
        }
        const capTeam = (t.teams || []).find(tm => tm.captainId === meP.id);
        const myTeam = meP.teamId ? (t.teams || []).find(tm => tm.id === meP.teamId) : null;
        // join requests awaiting the captain
        if (capTeam && t.status === 'signup' && (capTeam.joinRequests || []).length) {
          const n = capTeam.joinRequests.length;
          out.push({ tId: t.id, tName: t.name, type: 'join', tab: 'teams', text: n + ' player' + (n === 1 ? '' : 's') + ' want to join ' + capTeam.name });
        }
        // captains-draft pick on the clock (on the tab of the division that drafts, decision 73)
        const draftTab = (t.draft && t.draft.division > 1 && divisionsOn(t)) ? 'teams' + t.draft.division : 'teams';
        if (t.status === 'draft' && t.draft && t.draft.order && capTeam && t.draft.order[t.draft.current] === capTeam.id) {
          out.push({ tId: t.id, tName: t.name, type: 'draft', tab: draftTab, text: "It's your pick in the captains draft" });
        }
        // a captain vote (decision 74) this player has not voted in yet this round
        if (t.status === 'draft' && t.draft && t.draft.voting) {
          if (sweepCapVote(t)) saveDB();
          const cvv = CAPVOTE.currentVote(t);
          if (cvv && cvv.state === 'open' && cvv.round && CAPVOTE.votesNow(cvv, meP.id) && !cvv.round.ballots[meP.id]) {
            out.push({ tId: t.id, tName: t.name, type: 'vote', tab: draftTab, text: 'Vote for captain ' + (cvv.round.seat + 1) + ' of ' + cvv.cfg.count });
          }
        }
        // the bounty auction (decision 103): this captain's turn to put a player up
        if (t.draft && t.draft.auction) {
          if (sweepAuction(t)) saveDB();
          const au = AUCTION.auctionOf(t);
          if (au && au.state === 'nominate' && capTeam && au.turn === capTeam.id) {
            out.push({ tId: t.id, tName: t.name, type: 'auction', tab: 'auction', text: 'Put a player up in the bounty auction' });
          }
        }
        // map-veto step
        if (capTeam && Array.isArray(t.matches)) {
          for (const m of t.matches) {
            // A match with a result can't be vetoed any more, even if older stored data still
            // has done:false on its veto (it was settled by a forfeit or an organizer score).
            if (m.status === 'done') continue;
            const v = m.veto; if (!v || v.done || !v.teamA || !v.teamB) continue;
            const step = v.sequence[v.stepIndex]; if (!step) continue;
            const turn = step.team === 'A' ? v.teamA : v.teamB;
            if (turn === capTeam.id) { out.push({ tId: t.id, tName: t.name, type: 'veto', tab: 'vetoes', text: 'Your turn to ' + (step.action === 'ban' ? 'ban' : 'pick') + ' a map' }); break; }
          }
        }
        // faction-veto choices (1v1). Same reasoning as the map veto above - only this player
        // can make them, an organizer deliberately cannot do it for them, and nothing else in
        // the product told them it was outstanding.
        if (capTeam && factionVetoOn(t) && Array.isArray(t.matches)) {
          const owedGames = [];
          for (const m of t.matches) {
            if (m.status === 'done' || !m.fveto || !m.fveto.games) continue;
            const side = factionSideKey(m, capTeam.id);
            if (!side) continue;
            for (const g of Object.keys(m.fveto.games).sort((a, b) => Number(a) - Number(b))) {
              const mine = m.fveto.games[g][side];
              // only the open game: after the map veto, one game at a time (decision 55)
              if (mine && !mine.done && factionNextStep(m.fveto, mine) && factionGameOpen(m, g)) owedGames.push(g);
            }
          }
          if (owedGames.length) out.push({ tId: t.id, tName: t.name, type: 'fveto', tab: 'vetoes',
            text: owedGames.length === 1 ? 'Set your factions for game ' + owedGames[0] : 'Set your factions for ' + owedGames.length + ' games' });
        }
        // check-in before the deadline (any member of a full, unchecked team), once it has opened
        if (myTeam && checkInOpenNow(t) && Date.now() < t.checkInDeadline && myTeam.playerIds.length >= t.teamSize && !myTeam.checkedIn) {
          out.push({ tId: t.id, tName: t.name, type: 'checkin', tab: 'teams', text: 'Check in ' + myTeam.name + ' before the deadline' });
        }
        // the same for a 1v1 or solo FFA player (decision 53) and a captains-draft player (54)
        if ((t.formation === 'solo' || t.formation === 'draft') && !meP.pending && !meP.checkedIn && checkInOpenNow(t) && Date.now() < t.checkInDeadline) {
          out.push({ tId: t.id, tName: t.name, type: 'checkin', tab: t.formation === 'draft' ? 'teams' : 'players',
            text: 'Check in before the deadline, or you are left out of the ' + (t.formation === 'draft' ? 'draft' : 'bracket') });
        }
      }
    }

    // Site-admin access requests. These are the only pending items that aren't tournament-scoped,
    // and the only dismissible ones: they sit in the console until decided, so an admin who isn't
    // ready to decide can silence the alert. A request arriving AFTER a dismissal un-silences it,
    // which is the point - the alert exists because three hosting requests went unnoticed.
    let alert = null;
    // Directors now review these queues too, so the nudge that exists because three hosting
    // requests once went unnoticed has to reach them as well.
    if (sess && sess.fafId && (isSiteAdmin(req) || isDirector(req))) {
      const pend = pendingAccessRequests();
      const seen = ((db.profiles[sess.fafId] || {}).seenRequests) || {};
      const fresh = pend.filter(r => !seen[r.id]);
      if (fresh.length) {
        const n = pend.length;
        alert = {
          type: 'access', dismissible: 1,
          text: n + ' access request' + (n === 1 ? '' : 's') + ' waiting for review' +
            (fresh.length < n ? ' (' + fresh.length + ' new)' : '')
        };
      }
    }
    // Drafts waiting for a publishing decision this viewer can make (decision 51). Silenced the
    // same way as the access requests: dismissed until a NEW one arrives.
    let approvals = null;
    if (sess && sess.fafId && APPROVALS_ON && isApprover(req)) {
      const pend = approvableFor(req);
      const seenP = ((db.profiles[sess.fafId] || {}).seenPublish) || {};
      const fresh = pend.filter(t => !seenP[t.id + ':' + t.publishReq.at]);
      if (fresh.length) {
        const n = pend.length;
        approvals = { dismissible: 1, n,
          text: n + ' tournament' + (n === 1 ? ' is' : 's are') + ' waiting for your approval to be published' +
            (fresh.length < n ? ' (' + fresh.length + ' new)' : '') };
      }
    }
    // Proposals (decision 59): directors hear that some wait (silenced until a new one comes in,
    // like the approvals); a proposer hears what became of theirs, for 3 days.
    let proposals = null;
    if (sess && sess.fafId && PROPOSALS_ON) {
      sweepProposals();
      if (isApprover(req)) {
        const pend = proposalsFor(req);
        const seenQ = ((db.profiles[sess.fafId] || {}).seenProposals) || {};
        const fresh = pend.filter(t => !seenQ[t.id + ':' + t.proposal.proposedAt]);
        if (fresh.length) {
          const n = pend.length;
          proposals = { dismissible: 1, n,
            text: n + ' tournament proposal' + (n === 1 ? ' is' : 's are') + ' waiting for a tournament director' + (fresh.length < n ? ' (' + fresh.length + ' new)' : '') };
        }
      }
      for (const t of Object.values(db.tournaments)) {
        const p = t.proposal;
        if (!p || t.archived || String(p.by) !== String(sess.fafId)) continue;
        const recent = at => Date.now() - (Number(at) || 0) <= 3 * 86400000;
        if (p.state === 'taken' && recent(p.takenAt)) {
          out.push({ tId: t.id, tName: t.name, type: 'prop', tab: 'overview', text: p.takenByName + ' took over your proposal' + (p.takeNote ? ': ' + p.takeNote : '') });
        } else if (p.state === 'draft' && p.last && recent(p.last.at)) {
          const L = p.last;
          if (L.act === 'declined') out.push({ tId: t.id, tName: t.name, type: 'prop', tab: 'overview', text: L.byName + ' declined your proposal: ' + L.reason });
          else if (L.act === 'timeout') out.push({ tId: t.id, tName: t.name, type: 'prop', tab: 'overview', text: 'Your proposal came back: ' + L.reason });
          else if (L.act === 'released') out.push({ tId: t.id, tName: t.name, type: 'prop', tab: 'overview', text: L.byName + ' gave your proposal back: ' + L.reason });
        }
      }
    }
    // An organizer whose publish request was rejected hears about it wherever they are, for 3 days
    // (the draft's own banner keeps saying it until they request again).
    if (sess && sess.fafId && APPROVALS_ON) {
      for (const t of Object.values(db.tournaments)) {
        if (t.archived || t.published !== false || !t.publishRejected) continue;
        if (Date.now() - (Number(t.publishRejected.at) || 0) > 3 * 86400000) continue;
        if (!Array.isArray(t.organizerFafIds) || t.organizerFafIds.indexOf(sess.fafId) < 0) continue;
        out.push({ tId: t.id, tName: t.name, type: 'pubrej', tab: 'overview', text: 'Publishing was rejected by ' + t.publishRejected.byName + ': ' + t.publishRejected.reason });
      }
    }
    return json(res, 200, { pending: out, alert, approvals, proposals });
  }

  // Silence the access-request alert until a NEW request arrives. Only ids that are still
  // pending are stored, so decided requests drop out and the map can't grow without bound.
  if (parts.length === 3 && parts[1] === 'my' && parts[2] === 'dismiss_requests' && method === 'POST') {
    const sess = currentSession(req);
    if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF first' });
    if (!isSiteAdmin(req) && !isDirector(req)) return json(res, 403, { error: 'Site admin or tournament director only' });
    db.profiles[sess.fafId] = db.profiles[sess.fafId] || {};
    const b = await readBody(req);
    // the proposals alert (decision 59), keyed by proposal and when it was sent
    if (b && b.kind === 'proposals') {
      const seenQ = {};
      for (const t of proposalsFor(req)) seenQ[t.id + ':' + t.proposal.proposedAt] = 1;
      db.profiles[sess.fafId].seenProposals = seenQ;
      saveDB();
      return json(res, 200, { ok: true, dismissed: Object.keys(seenQ).length });
    }
    // the publishing alert (decision 51) has its own memory, keyed by request
    if (b && b.kind === 'approvals') {
      const seenP = {};
      for (const t of approvableFor(req)) seenP[t.id + ':' + t.publishReq.at] = 1;
      db.profiles[sess.fafId].seenPublish = seenP;
      saveDB();
      return json(res, 200, { ok: true, dismissed: Object.keys(seenP).length });
    }
    const seen = {};
    for (const r of pendingAccessRequests()) seen[r.id] = 1;
    db.profiles[sess.fafId].seenRequests = seen;
    saveDB();
    return json(res, 200, { ok: true, dismissed: Object.keys(seen).length });
  }

  if (parts.length >= 3 && parts[1] === 't') {
    const t = getT(parts[2]);
    if (!t) return json(res, 404, { error: 'Tournament not found' });
    const sub = parts[3] || '';
    // a captain vote runs on the server's clock (decision 74): close whatever ran out before anything else
    if (sweepCapVote(t)) saveDB();
    // and so does a bounty auction (decision 103)
    if (sweepAuction(t)) saveDB();
    // A draft remembers when it was last changed, for the drafts table's Edited column (decision 126):
    // any request that changes it, whatever the action (the log does not record every edit).
    if (method === 'POST' && t.published === false) {
      const before = draftShape(t);
      res.on('finish', () => {
        if (db.tournaments[t.id] === t && t.published === false && draftShape(t) !== before) { t.editedAt = Date.now(); saveDB(); }
      });
    }

    if (method === 'GET' && !sub) {
      const tok = url.searchParams.get('token');
      sweepQualifications();   // opening a parent applies any qualifier whose child just finished
      let dirty = noteFinished(t);          // record when it ended (starts the chat-lock clock)
      if (sweepPoolPublishes(t)) dirty = true;   // reveal any pool whose scheduled time has passed
      if (syncFafName(t, req)) dirty = true;     // they renamed on FAF since signing up
      if (sweepPicks(t)) dirty = true;           // a pick clock ran out while nobody was looking
      if (sweepFastRepeats(t)) dirty = true;     // a repeat the old fast pairing made (decision 62)
      if (t.proposal && t.proposal.state === 'proposed') sweepProposals();   // its time with the TD team ran out
      if (dirty) saveDB();
      const view = publicView(t);
      // "Live now" and the viewers of each livestream, on the tournament's days only (decision 56).
      // Absent without Twitch / YouTube credentials, and outside those days. Links to sites that
      // are not allowed are shown as plain text, so they are not checked either.
      const liveSites = linkSites();
      const streamLive = LIVE.statusFor(t, Date.now(), u => LINKS.siteAllowed(LINKS.hostOf(u), liveSites));
      if (streamLive) view.streamLive = streamLive;
      const capTeam = teamOfCaptainToken(t, tok) || teamOfSession(t, req);
      const sess = currentSession(req);
      const organizer = isAdmin(t, tok, req) || isOrganizer(t, req);
      // a proposal (decision 59): where it stands and what this viewer may do; the public, the credit
      const propV = proposalView(t, req, organizer);
      if (propV) view.proposal = propV;
      // player cards (decision 101): absent unless switched on, the cards themselves only once shown
      const cardsV = playerCardsView(t, organizer);
      if (cardsV) view.playerCards = cardsV;
      // The pick phase is viewer-specific (it has to say "your pick"), so it is attached here
      // rather than in publicView. Absent entirely when the tournament does not pick opponents.
      // "Your pick" means the viewer's OWN team is on the clock. An organizer still gets the pick
      // buttons ("pick on behalf of") - the page offers those to organizers separately.
      view.picks = PICKS.pickView(t, ownTeamIds(t, req));
      if (view.picks) view.picks.forWhat = t.pickFor || 'main';
      const streamer = !organizer && isCaster(t, req);
      // Who organizes a tournament is visible to its organizers and site admins only.
      if (!organizer) delete view.createdByName;
      if (organizer) {
        const names = t.organizerNames || {};
        view.organizers = (t.organizerFafIds || []).map(fid => {
          const viaPlayer = (t.players || []).find(p => p.fafId === fid);
          const name = names[fid]
            || (t.organizerFafIds[0] === fid && t.createdByName)
            || (viaPlayer && viaPlayer.name)
            || (db.hostAllowed[fid] && db.hostAllowed[fid].name)
            || ('FAF ' + fid);
          return { fafId: fid, name, hidden: (t.organizerHidden && t.organizerHidden[fid]) ? 1 : 0 };
        });
        view.chatPingCount = Object.keys(t.chatPings || {}).length;
        const cnames = t.casterNames || {};
        view.casters = (t.casterFafIds || []).map(fid => ({ fafId: fid, name: cnames[fid] || ('FAF ' + fid) }));
      }
      // is the logged-in viewer already signed up (by FAF id)?
      let signedUpId = null;
      if (sess && sess.fafId) {
        const mine = t.players.find(p => p.fafId === sess.fafId);
        if (mine) signedUpId = mine.id;
      }
      // Captain votes (decision 74): what this viewer may see of them, and the server's clock for
      // the countdown, only while a round's clock runs: it differs on every request, so it would turn
      // every unchanged poll's empty 304 into a full answer (the ETag is the body's hash). An
      // organizer also gets who would vote and be voted for if a vote started now.
      const runningVote = CAPVOTE.currentVote(t);
      if (runningVote && runningVote.state === 'open' && runningVote.round) view.serverNow = Date.now();
      // a bounty auction (decision 103): its clock the same way, and each team's room and highest bid
      const runningAuc = AUCTION.auctionOf(t);
      if (runningAuc && (runningAuc.state === 'nominate' || runningAuc.state === 'bidding')) view.serverNow = Date.now();
      if (t.draft && t.draft.auction) view.draft = Object.assign({}, view.draft, { auction: auctionView(t) });
      if (t.auction) view.auction = AUCTION.auctionCfgOf(t);
      const cv = CAPVOTE.viewFor(t, signedUpId);
      if (cv) view.capVotes = cv;
      if (organizer && t.formation === 'draft') {
        const prev = {};
        const nDiv = divisionsOn(t) ? t.divisions : 0;
        for (let d = nDiv ? 1 : 0; d <= (nDiv || 0); d++) {
          if (d > 1 && !(t.status === 'draft' && t.draft && t.draft.waiting && t.draft.division === d)) continue;
          if (d <= 1 && t.status !== 'signup') continue;
          const L = CAPVOTE.voteLists(t, d);
          prev[CAPVOTE.vkey(d)] = { voters: L.voters.map(p => p.id), candidates: L.candidates.map(p => p.id),
            include: L.cfg.include.filter(id => playerById(t, id)), exclude: L.cfg.exclude.filter(id => playerById(t, id)),
            problems: L.problems, error: CAPVOTE.voteStartError(t, d, L) };
        }
        view.votePreview = prev;
      }
      // how many chat rooms have an unread @mention for this viewer (for the CHAT tab badge)
      view.myMentionCount = (sess && sess.fafId && t.userPings && t.userPings[sess.fafId])
        ? Object.keys(t.userPings[sess.fafId]).length : 0;
      // Unread per room for this viewer, so every place that links a chat can show a marker
      // without fetching the room list. Total is derived for the CHAT tab.
      view.unreadByRoom = {};
      view.myUnreadCount = 0;
      const myRooms = (sess && sess.fafId) || organizer ? chatRoomsFor(t, req, tok) : [];
      if (sess && sess.fafId) {
        for (const r of myRooms) {
          if (!r.unread) continue;
          view.unreadByRoom[r.id] = r.unread;
          view.myUnreadCount += r.unread;
        }
      }
      // The chat dock on the right (public/app.dock.js) opens chats by itself, so it needs to know
      // which rooms are this viewer's and what is happening in them. A player gets every room
      // they are in (a handful). Organizers and casters can read every match room, so they get the
      // shared rooms plus only the match rooms that want them: an organizer ping or an @mention.
      // An organizer who also plays in their own event still gets their own match (`mine`).
      const myTeamsHere = (organizer || streamer) ? viewerTeamIds(t, req) : [];
      const ownMatch = (r) => {
        if (!myTeamsHere.length || r.id.indexOf('match:') !== 0) return false;
        const mm = matchById(t, r.id.slice(6));
        return !!(mm && (myTeamsHere.indexOf(mm.team1) >= 0 || myTeamsHere.indexOf(mm.team2) >= 0));
      };
      view.chatDock = myRooms
        .filter(r => !(organizer || streamer) || r.id.indexOf('match:') !== 0 || (organizer && r.ping) || r.mention || ownMatch(r))
        .map(r => ({ id: r.id, label: r.label, done: r.done, unread: r.unread, last: r.last, mention: r.mention, ping: organizer ? r.ping : 0, pingAt: organizer ? r.pingAt : 0, mine: (organizer || streamer) && ownMatch(r) ? 1 : undefined }));
      // Discord handles are contact info: visible to organizers and fellow signed-up players,
      // never to the anonymous public. Copy the player objects so the db is never mutated.
      const canSeeContacts = organizer || !!signedUpId;
      // who linked a player to a FAF account (decision 123) is for organizers and the people who link
      const seeLinker = organizer || mayAddImportedWinners(req);
      view.players = t.players
        .filter(p => !p.pending || organizer || (sess && p.fafId === sess.fafId))   // pending requests: organizer + the requester only
        .map(p => {
          const c = Object.assign({}, p);
          // Organizer-only, and served solely by /player_ratings. Never ship it in the tournament
          // payload: it would be readable by every viewer and would bloat the response.
          delete c.allRatings;
          if (!seeLinker) { if (c.fafLinked) c.fafLinked = { name: c.fafLinked.name }; delete c.linked; }
          if (canSeeContacts && p.fafId && db.profiles[p.fafId] && db.profiles[p.fafId].discord) c.discord = db.profiles[p.fafId].discord;
          return c;
        });
      // team the viewer is a MEMBER of (reporting rights), as opposed to captain-of (viewer.teamId)
      let memberTeamId = null;
      if (sess && sess.fafId) {
        const mineM = t.players.find(p => p.fafId === sess.fafId);
        if (mineM && mineM.teamId) memberTeamId = mineM.teamId;
      }
      view.tlog = organizer ? (t.log || []).slice(-300).reverse() : undefined;
      // whether the bracket start can be taken back now (decision 127)
      view.canUnstart = (organizer && !unstartBlocker(t)) ? 1 : 0;
      // Publishing with a second account (decision 51): where this draft stands, for its
      // organizers and for the people who may approve it. Nobody else sees who requested or wrote.
      const approver = isApprover(req);
      if (APPROVALS_ON && t.published === false && (organizer || approver)) {
        const fp = contentFp(t);
        const r = t.publishReq, ap = t.publishApproval, rj = t.publishRejected;
        const why = r ? approveBlocker(t, req) : null;
        view.pub = {
          req: r ? { byName: r.byName, at: r.at, publishAt: r.publishAt || null, stale: r.fp !== fp ? 1 : 0, mine: (sess && String(r.by) === String(sess.fafId)) ? 1 : 0 } : null,
          approved: (ap && t.publishAt) ? { byName: ap.byName, at: ap.at, reqByName: ap.reqByName, publishAt: t.publishAt, stale: ap.fp !== fp ? 1 : 0 } : null,
          rejected: rj ? { byName: rj.byName, at: rj.at, reason: rj.reason } : null,
          oldSchedule: (!ap && t.publishAt) ? t.publishAt : null,
          approver: approver ? 1 : 0,
          canApprove: (r && !why && r.fp === fp) ? 1 : 0,
          why: why || null,
          from: why === 'new' ? approverFrom(req) : null,
          writers: Object.values(t.contentEditors || {}).map(e => e.name),
          fp: approver ? fp : undefined
        };
      }
      if (APPROVALS_ON && t.published !== false && organizer && t.publishApproval) {
        const ap = t.publishApproval;
        view.pubRecord = { byName: ap.byName, at: ap.at, reqByName: ap.reqByName, reqAt: ap.reqAt };
      }
      view.chatMutes = organizer ? Object.keys(t.chatMutes || {}).map(fid => ({ fafId: fid, at: t.chatMutes[fid].at || 0,
        name: t.chatMutes[fid].nameX ? (dcUnseal(t.chatMutes[fid].nameX) || 'someone from Discord') : (t.chatMutes[fid].name || fid) })) : undefined;
      view.chatMutedMe = (sess && chatMuted(t, sess.fafId)) ? 1 : 0;
      // Who is banned from this tournament is organizer business, not a public list.
      view.bans = organizer ? banListOf(t.bans) : undefined;
      // ...but the person themselves must be told why they cannot sign up, so the page can say so
      // instead of only failing at the button.
      view.myBan = (() => {
        const fid = sess && sess.fafId;
        const hit = fid ? findEntryBan(t, fid) : null;
        if (!hit) return null;
        return { scope: hit.scope, reason: hit.ban.reason || '', expires: hit.ban.expires || null };
      })();
      view.invites = organizer ? (t.invites || []).map(i => ({
        fafId: i.fafId, name: i.name, at: i.at,
        via: i.via || null, viaName: i.viaName || null,   // set when the invite came from a qualifier
        status: (t.players || []).some(pl => pl.fafId === i.fafId) ? 'accepted' : (i.declined ? 'declined' : 'pending')
      })) : undefined;
      view.viewer = {
        // Mirrors the SERVER's rule (report, pick and edit_date all accept isAdmin || isOrganizer).
        // It used to be token-only, so an organizer added by FAF id never saw Correct, the
        // pick-on-behalf control or the date editor - and renewing the token when an organizer is
        // removed would have taken them from everyone else as well.
        admin: organizer ? 1 : 0,
        organizer: organizer ? 1 : 0,
        teamId: capTeam ? capTeam.id : null,
        loggedIn: sess ? 1 : 0,
        fafId: sess ? sess.fafId : null,
        fafName: sess ? sess.fafName : null,
        signedUpPlayerId: signedUpId,
        memberTeamId: memberTeamId,
        invited: (sess && (t.invites || []).some(i => i.fafId === sess.fafId)) ? 1 : 0,
        oauthEnabled: FAF_OAUTH_ON ? 1 : 0,
        caster: streamer ? 1 : 0,
        streamer: streamer ? 1 : 0,   // deprecated alias for `caster`
        newsReadAt: (sess && db.profiles[sess.fafId] && db.profiles[sess.fafId].newsRead && db.profiles[sess.fafId].newsRead[t.id]) || 0,
        // map prep is narrower than organizer rights - the client must not offer a Maps tab
        // that every action inside would refuse
        maps: canManageMaps(t, req, { admin: tok }) ? 1 : 0,
        mapsView: canSeeMapPrep(t, tok, req) ? 1 : 0,
        // adding the actual winners of an imported tournament (decision 60)
        hofWinners: (t.imported && mayAddImportedWinners(req)) ? 1 : 0,
        // linking the players of a finished tournament to their FAF accounts (decision 123)
        // (only where someone counts for nobody yet, or was linked: modern signups all have accounts)
        fafLink: (t.status === 'finished' && mayAddImportedWinners(req)
          && (t.players || []).some(p => !p.pending && (!p.fafId || p.fafLinked))) ? 1 : 0
      };
      // may switch player cards on or off (decision 101), the rule cards_switch applies
      if (isSiteAdmin(req) || (isDirector(req) && organizer)) view.viewer.cardsSwitch = 1;
      // the Discord chat link (decision 104): where the global chat is linked, and who may change it
      const mayDc = !!dcBot && mayLinkDiscord(t, req, tok);
      const dcv = dcView(t, mayDc);
      if (dcv) view.discordChat = dcv;
      if (mayDc) view.viewer.discordLink = 1;
      // Hide prep from non-organizers: unpublished maps and unpublished pools.
      // Exception: a map that's already on screen somewhere (in a live veto or a round's
      // map pool) must keep its name, or players would see a raw id.
      // Map prep uses its OWN rule, not `organizer`: a director organizes every official
      // tournament but must not see its pool unless they actually run it.
      if (!canSeeMapPrep(t, tok, req)) {
        const inPlay = {};
        for (const m of (view.matches || [])) {
          // a game's map, played or reported (decision 122)
          for (const g of (m.games || []).concat((m.pendingReport && m.pendingReport.games) || [])) if (g && g.map) inPlay[g.map] = 1;
          if (!m.veto) continue;
          for (const id of (m.veto.remaining || [])) inPlay[id] = 1;
          for (const x of (m.veto.banned || [])) inPlay[x.map] = 1;
          for (const g of (m.veto.picks || [])) inPlay[g.map] = 1;
          if (m.veto.decider) inPlay[m.veto.decider.map] = 1;
        }
        for (const key of Object.keys(view.maps || {})) {
          for (const id of (view.maps[key] || [])) inPlay[id] = 1;
        }
        // maps inside a published pool are public by definition
        for (const p of (view.mapPools || [])) {
          if (p.published) for (const id of (p.mapIds || [])) inPlay[id] = 1;
        }
        view.mapDb = (view.mapDb || []).filter(m => m.published || inPlay[m.id]);
        view.mapPools = (view.mapPools || []).filter(p => p.published);

        // Secret maps: the name, picture, description and spec are withheld until the map is
        // actually going to be played - a player sees "Hidden Map 3" and a blank tile, and the
        // veto board is still fully usable because every id is intact.
        // This happens HERE, not in the client, and that is the entire feature: the real name
        // never reaches the browser, so reading the JSON or opening devtools reveals nothing.
        // Image filenames are random tokens we generated, so a null image cannot be guessed back.
        const revealed = revealedSecrets(t);
        const secretNo = secretNumbers(t);
        view.mapDb = (view.mapDb || []).map(mv => {
          const src = mapById(t, mv.id);
          if (!src || !src.secret || revealed[mv.id]) return mv;
          return maskedMapView(src, secretNo[mv.id]);
        });
      }
      // Faction vetoes are secret until both sides finish. Replace each match's raw record with
      // the slice THIS viewer may see: a competitor gets their own choices, everyone else
      // (organizers, casters, admins and spectators alike) gets only completion flags until the
      // result exists. Enforced here rather than in the UI, so opening devtools reveals nothing.
      // The match object is shallow-copied first - view.matches aliases the stored array.
      if (Array.isArray(view.matches)) {
        view.matches = view.matches.map(m => {
          if (!m || !m.fveto) return m;
          const mySide = capTeam ? factionSideKey(m, capTeam.id) : null;
          const copy = Object.assign({}, m);
          copy.fveto = factionViewFor(m, mySide);
          return copy;
        });
      }
      // Match times (decision 83): a proposal is the business of the two sides and the organizers,
      // and so is an agreed time still waiting for an organizer's OK. Everyone else sees a time once
      // it stands.
      if (Array.isArray(view.matches) && t.matchTimes && !organizer) {
        const myT = memberTeamId || (capTeam && capTeam.id) || null;
        view.matches = view.matches.map(m => {
          if (!m || (!m.timeProp && !(m.time && !m.time.ok))) return m;
          if (myT && (m.team1 === myT || m.team2 === myT)) return m;
          const copy = Object.assign({}, m);
          delete copy.timeProp;
          if (copy.time && !copy.time.ok) delete copy.time;
          return copy;
        });
      }
      // Predictions: whether there is a tab and what is open in it. Never anyone's picks.
      view.predict = predictSummary(t, sess);
      return json(res, 200, view);
    }

    // imported tournaments are display-only: only GET and site-admin delete are allowed, plus the
    // publishing steps (with approvals an import arrives as a draft, decision 51) and adding its
    // actual winners for the Hall of Fame (decision 60)
    if (t.imported && method === 'POST' && sub !== 'delete' && sub !== 'edit_date' && !/^publish_(request|withdraw|approve|reject)$/.test(sub)
      && !/^import_winner_(add|remove)$/.test(sub) && !/^faf_link_(lookup|save|remove)$/.test(sub)) {
      return bad(res, 'Imported tournaments are read-only.');
    }
    // Proposals (decision 59). One waiting for the TD team cannot change, so what a director takes
    // over is what they read; once taken over, what the proposer locked stays as proposed.
    if (t.proposal && method === 'POST') {
      if (t.proposal.state === 'proposed') sweepProposals();
      // (a site admin can still delete one, e.g. junk)
      if (t.proposal.state === 'proposed' && PROPOSAL_OPEN_SUBS.indexOf(sub) < 0 && !(sub === 'delete' && isSiteAdmin(req))) {
        return json(res, 409, { error: 'This proposal is waiting for the TD team, so nothing in it can change. Withdraw it to change something.' });
      }
      const area = PROPOSAL_MAP_SUBS.indexOf(sub) >= 0 ? 'maps' : PROPOSAL_FORMAT_SUBS.indexOf(sub) >= 0 ? 'format' : null;
      const lock = area ? proposalLockRefusal(t, req, area) : null;
      if (lock) return json(res, 403, { error: lock });
    }

    // The bounty auction alone (decision 103), for the page's once-a-second look while it runs: the
    // whole tournament every second would be a lot to send to everyone watching.
    if (method === 'GET' && sub === 'auction') {
      return json(res, 200, { serverNow: Date.now(), status: t.status, auction: auctionView(t) });
    }

    if (method === 'GET' && sub === 'predictions') {
      const organizer = isAdmin(t, url.searchParams.get('admin'), req) || isOrganizer(t, req);
      return json(res, 200, predictionsView(t, currentSession(req), organizer, String(url.searchParams.get('of') || '')));
    }

    if (method === 'GET' && sub === 'secrets') {
      if (!isAdmin(t, url.searchParams.get('admin'), req) && !isOrganizer(t, req)) return json(res, 403, { error: 'Organizer rights required' });
      // The admin token is not served with FAF login on: it grants nothing there, and nothing on
      // the page uses it any more.
      return json(res, 200, FAF_OAUTH_ON ? { lateToken: t.lateToken }
        : { adminToken: t.adminToken, lateToken: t.lateToken });
    }

    // ---- chat: list rooms, read a room, post, moderate ----
    // Organizer-only rating breakdown for one player. Returns what was stored at signup, or
    // fetches it live (using the ASKING organizer's FAF token) when it is missing or a refresh
    // is asked for. Purely informational - it never writes p.rating, so it cannot change who is
    // in, what the cap did, or the seeding.
    if (sub === 'player_ratings' && method === 'GET') {
      const tok = url.searchParams.get('token') || url.searchParams.get('admin');
      if (!(isAdmin(t, tok, req) || isOrganizer(t, req))) {
        return json(res, 403, { error: 'Organizer rights required' });
      }
      const p = (t.players || []).find(x => x.id === url.searchParams.get('playerId'));
      if (!p) return json(res, 404, { error: 'Player not found' });
      const wantFresh = url.searchParams.get('refresh') === '1';
      if (!p.allRatings || wantFresh) {
        if (!p.fafId) return json(res, 200, { playerId: p.id, name: p.name, counts: t.ratingType || 'none', allRatings: null, reason: 'This player has no FAF account linked (added manually).' });
        const tk = await fafValidToken(currentSession(req));
        if (!tk) return json(res, 409, { error: 'Log out and log back in (top-right) so the site can query FAF on your behalf, then try again.' });
        try {
          const fresh = await fafAllRatings(p.fafId, t.ratingDate, tk);
          if (fresh && fresh.boards) { p.allRatings = fresh; saveDB(); }
        } catch (e) { return json(res, 200, { playerId: p.id, name: p.name, counts: t.ratingType || 'none', allRatings: null, reason: 'FAF could not be reached just now.' }); }
      }
      return json(res, 200, {
        playerId: p.id, name: p.name,
        counts: t.ratingType || 'none',          // which board actually decided their entry
        countsRating: p.ratingActual != null ? p.ratingActual : p.rating,
        capped: (t.ratingCap != null && p.ratingActual != null && p.ratingActual > t.ratingCap) ? t.ratingCap : null,
        ratingDate: t.ratingDate || null,
        allRatings: p.allRatings || null
      });
    }

    if (sub === 'chat_rooms' && method === 'GET') {
      const tok = url.searchParams.get('token');
      return json(res, 200, { rooms: chatRoomsFor(t, req, tok), muted: chatMuted(t, (currentSession(req) || {}).fafId) ? 1 : 0 });
    }

    // The Discord chat link (decision 104): the bot's state and where the chat can be linked.
    if (sub === 'discord_channels' && method === 'GET') {
      const dtok = url.searchParams.get('admin') || url.searchParams.get('token');
      if (!mayLinkDiscord(t, req, dtok)) return json(res, 403, { error: 'Only site admins and tournament directors can link the chat with Discord' });
      if (!dcBot) return json(res, 200, { status: { state: 'off', error: 'Discord is not set up on this site (DISCORD_BOT_TOKEN).' }, channels: [], link: null });
      if (dcBot.ready()) { try { await dcBot.refreshMe(); } catch (e) {} }   // its roles may have changed
      const taken = {};
      for (const x of Object.values(db.tournaments)) { const xl = x && x.id !== t.id && !chatLocked(x) ? dcLink(x) : null; if (xl) taken[xl.channelId] = x.name; }
      const channels = dcBot.ready() ? dcBot.linkable().map(c => (taken[c.id] ? Object.assign(c, { taken: taken[c.id] }) : c)) : [];
      return json(res, 200, { status: dcBot.status(), channels, link: dcView(t, true) });
    }

    if (sub === 'chat_read' && method === 'GET') {
      const tok = url.searchParams.get('token');
      const room = String(url.searchParams.get('room') || '');
      if (!chatAccess(t, req, room, tok)) return json(res, 403, { error: 'No access to this chat' });
      const since = parseInt(url.searchParams.get('since'), 10) || 0;
      if (room === 'global' && dcSweepT(t, now())) saveDB();   // Discord's copies past their 30 days (decision 105)
      const all = (t.chat && t.chat[room]) || [];
      const msgs = (since ? all.filter(mm => mm.at > since) : all.slice(-200)).map(chatPlainMsg);
      // an organizer reading the room acknowledges any pending organizer ping
      if (t.chatPings && t.chatPings[room] && (isAdmin(t, tok, req) || isOrganizer(t, req))) {
        delete t.chatPings[room];
        saveDB();
      }
      // remember how far this reader has got, so we can show an unread marker elsewhere
      const seenSess = currentSession(req);
      if (seenSess && seenSess.fafId) {
        const last = all.length ? all[all.length - 1].at : 0;
        t.chatSeen = t.chatSeen || {};
        t.chatSeen[seenSess.fafId] = t.chatSeen[seenSess.fafId] || {};
        if ((t.chatSeen[seenSess.fafId][room] || 0) < last) {
          t.chatSeen[seenSess.fafId][room] = last;
          saveDB();
        }
      }
      // the reader acknowledges any @mention ping addressed to them in this room
      const rsess = currentSession(req);
      if (rsess && t.userPings && t.userPings[rsess.fafId] && t.userPings[rsess.fafId][room]) {
        delete t.userPings[rsess.fafId][room];
        if (!Object.keys(t.userPings[rsess.fafId]).length) delete t.userPings[rsess.fafId];
        saveDB();
      }
      return json(res, 200, { room, messages: msgs, muted: chatMuted(t, (currentSession(req) || {}).fafId) ? 1 : 0, rev: (t.chatRev && t.chatRev[room]) || 0 });
    }

    if (method !== 'POST') return bad(res, 'Unsupported');
    // allow up to ~8MB so map image uploads (base64 of a 5MB file ≈ 6.7MB) fit; the real
    // per-image 5MB cap is enforced when decoding in saveMapImage.
    const b = await readBody(req, 8 * 1024 * 1024);

    // These three read the body, so they come after it: above it they answered 500 ("Cannot access
    // 'b' before initialization") from the day they were added, 1 and 2 Sep.
    // ---- per-tournament bans (organizers of THIS tournament) ----
    // The gap this closes: an organizer could already remove someone, but nothing stopped them
    // signing straight back up.
    if (sub === 'ban_set') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      const exp = parseBanExpiry(b.expires);
      if (!exp.ok) return bad(res, 'Invalid expiry date');
      t.bans = t.bans || {};
      const existed = !!t.bans[fid];
      t.bans[fid] = makeBanRecord(t.bans[fid], fid, b.name, b.reason, exp.value, actorOf(req, b.admin).name);
      tlog(t, req, b.admin, (existed ? 'updated the tournament ban on ' : 'banned ') + t.bans[fid].name +
        ' from this tournament' + (exp.value ? ' until ' + exp.value.slice(0, 10) : ' (no expiry)') +
        (t.bans[fid].reason ? ' - ' + t.bans[fid].reason : ''));
      saveDB();
      return json(res, 200, { ok: true });
    }
    if (sub === 'ban_remove') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const fid = String(b.fafId || '').trim();
      if (!t.bans || !t.bans[fid]) return bad(res, 'Not banned from this tournament');
      const nm = t.bans[fid].name || fid;
      delete t.bans[fid];
      tlog(t, req, b.admin, 'lifted the tournament ban on ' + nm);
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Re-pull every signed-up player's rating onto whatever board currently counts. Needed after
    // changing ratingType or ratingDate, which deliberately do not rewrite history on their own.
    // Uses the requesting organizer's FAF token; a player whose rating cannot be fetched keeps
    // the one they have rather than being wiped to null.
    if (sub === 'repull_ratings') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (!t.ratingType || t.ratingType === 'none') return bad(res, 'This tournament does not pull ratings from FAF');
      const tk = await fafValidToken(currentSession(req));
      if (!tk) return json(res, 409, { error: 'Log out and log back in (top-right) so the site can query FAF on your behalf, then try again.' });
      let done = 0, failed = [];
      for (const p of (t.players || [])) {
        if (!p.fafId) { failed.push(p.name + ' (no FAF account)'); continue; }
        let r = null;
        try {
          r = (t.ratingType === 'rc')
            ? (await fafRcProbe(p.fafId, t.ratingDate, tk)).rating
            : (await fafRatingProbe(p.fafId, t.ratingType, t.ratingDate, tk)).rating;
        } catch (e) { r = null; }
        if (r == null) { failed.push(p.name); continue; }
        p.rating = r; p.ratingActual = r;
        applyRatingCap(t, p);
        try { p.allRatings = await fafAllRatings(p.fafId, t.ratingDate, tk); } catch (e) {}
        done++;
      }
      tlog(t, req, b.admin, 're-pulled ratings for ' + done + ' player' + (done === 1 ? '' : 's') + ' on the ' + t.ratingType + ' board' + (failed.length ? ' (' + failed.length + ' could not be fetched)' : ''));
      saveDB();
      return json(res, 200, { ok: true, updated: done, failed });
    }

    // Players linked to their FAF accounts afterwards, for the Hall of Fame (decision 123, Nuggets: "An
    // option to link players an all tournaments that didnt count yet. Including the ones imported from
    // challonge"). A finished tournament whose players signed up by name (before FAF login) or came
    // from Challonge counts nobody; a site admin or a tournament director looks their names up on FAF
    // (faf_link_lookup), checks the matches and links them (faf_link_save): a player who signed up by
    // name gets one account, an imported entry one or more (a team). Never a typed account: every name
    // is checked against FAF. faf_link_remove takes a link back.
    if (sub === 'faf_link_lookup' || sub === 'faf_link_save' || sub === 'faf_link_remove') {
      if (!mayAddImportedWinners(req)) return json(res, 403, { error: 'Only site admins and tournament directors can link players to FAF accounts' });
      if (t.status !== 'finished') return bad(res, 'Players are linked to FAF accounts once the tournament is over');
      // the names, each once whatever its capitals (FAF's names are)
      const linkNames = list => {
        const out = [];
        for (const x of (Array.isArray(list) ? list : [])) {
          const n = cleanName(String(x == null ? '' : x), 40);
          if (n && !out.some(y => y.toLowerCase() === n.toLowerCase())) out.push(n);
        }
        return out;
      };
      if (sub === 'faf_link_remove') {
        const p = (t.players || []).find(x => x.id === b.playerId);
        if (!p || !(p.fafLinked || (Array.isArray(p.links) && p.links.length))) return bad(res, 'That player has no linked FAF account');
        const was = hofAccounts(p).map(x => x.name).join(', ');
        if (p.fafLinked) { delete p.fafId; delete p.fafLinked; } else { delete p.links; delete p.linked; }
        saveDB();
        tlog(t, req, b.admin, 'unlinked ' + p.name + ' from ' + was + ' (Hall of Fame)');
        audit(req, 'faf_unlinked', { tournamentId: t.id, tournamentName: t.name, detail: p.name + ': ' + was });
        return json(res, 200, { ok: true });
      }
      const token = await fafValidToken(currentSession(req));
      if (!token) return json(res, 409, { error: 'Looking up FAF accounts needs your FAF login. Log out and back in, then retry.', needsRelogin: 1 });
      if (sub === 'faf_link_lookup') {
        const names = linkNames(b.names);
        if (!names.length) return bad(res, 'No names to look up');
        if (names.length > 60) return bad(res, 'At most 60 names at a time');
        const results = new Array(names.length);
        let next = 0, down = false;
        const worker = async () => {
          while (next < names.length) {
            const i = next++;
            const q = names[i];
            let found;
            try { found = await fafLinkResolve(q, token); } catch (e) { down = true; results[i] = { q, error: 'FAF could not be reached' }; continue; }
            results[i] = found && found.error ? { q, error: found.error } : found ? { q, fafId: String(found.fafId), name: found.name } : { q, missing: 1 };
          }
        };
        await Promise.all([worker(), worker(), worker(), worker()]);
        if (down && results.every(r => r.error)) return bad(res, 'FAF could not be reached - try again in a moment');
        return json(res, 200, { ok: true, results });
      }
      // faf_link_save
      const links = Array.isArray(b.links) ? b.links.slice(0, 300) : [];
      if (!links.length) return bad(res, 'Nothing to link');
      const used = {};   // fafId -> the player who counts as it here
      for (const p of (t.players || [])) for (const acc of hofAccounts(p)) used[acc.fafId] = p;
      const saved = [], failed = [];
      for (const l of links) {
        const p = (t.players || []).find(x => x.id === (l && l.playerId));
        if (!p) { failed.push({ playerId: l && l.playerId, error: 'Not a player of this tournament' }); continue; }
        if (p.fafId && !p.fafLinked) { failed.push({ playerId: p.id, error: p.name + ' signed up with their FAF account' }); continue; }
        const names = linkNames(l.names);
        if (!names.length) { failed.push({ playerId: p.id, error: 'No FAF name for ' + p.name }); continue; }
        if (names.length > 8) { failed.push({ playerId: p.id, error: 'At most 8 accounts for ' + p.name }); continue; }
        if (!t.imported && names.length > 1) { failed.push({ playerId: p.id, error: p.name + ' is one player: one FAF account' }); continue; }
        const accs = [];
        let err = null;
        for (const q of names) {
          let found;
          try { found = await fafLinkResolve(q, token); } catch (e) { err = 'FAF could not be reached'; break; }
          if (found && found.error) { err = found.error; break; }
          if (!found) { err = fafNotFound(q); break; }
          const other = used[String(found.fafId)];
          if (other && other !== p) { err = found.name + ' is already in this tournament as ' + other.name; break; }
          if (!accs.some(x => x.fafId === String(found.fafId))) accs.push({ fafId: String(found.fafId), name: found.name });
        }
        if (err) { failed.push({ playerId: p.id, error: err }); continue; }
        for (const acc of hofAccounts(p)) if (used[acc.fafId] === p) delete used[acc.fafId];
        if (t.imported) { p.links = accs; p.linked = { by: actorOf(req, b.admin).name || '', at: Date.now() }; }
        else { p.fafId = accs[0].fafId; p.fafLinked = { name: accs[0].name, by: actorOf(req, b.admin).name || '', at: Date.now() }; }
        for (const acc of accs) used[acc.fafId] = p;
        saved.push(p.name + ' = ' + accs.map(x => x.name).join(' + '));
      }
      if (saved.length) {
        saveDB();
        tlog(t, req, b.admin, 'linked ' + saved.length + ' player' + (saved.length === 1 ? '' : 's') + ' to FAF accounts (Hall of Fame): ' + saved.join(', '));
        audit(req, 'faf_linked', { tournamentId: t.id, tournamentName: t.name, detail: saved.join(', ') });
      }
      return json(res, 200, { ok: true, saved: saved.length, failed });
    }

    // The actual winners of an imported tournament, for the Hall of Fame (decision 60). Challonge
    // only knew the entries, so nobody from an import counts until a site admin or a tournament
    // director adds the FAF accounts that won it: verified against FAF, never a free-typed name.
    if (sub === 'import_winner_add' || sub === 'import_winner_remove') {
      if (!t.imported) return bad(res, 'Only an imported tournament gets its winners added by hand');
      if (!mayAddImportedWinners(req)) return json(res, 403, { error: 'Only site admins and tournament directors can add the winners of an imported tournament' });
      const list = Array.isArray(t.hofWinners) ? t.hofWinners : [];
      if (sub === 'import_winner_remove') {
        const w = list.find(x => String(x.fafId) === String(b.fafId == null ? '' : b.fafId).trim());
        if (!w) return bad(res, 'That account is not one of the winners');
        t.hofWinners = list.filter(x => x !== w);
        if (!t.hofWinners.length) delete t.hofWinners;
        saveDB();
        tlog(t, req, b.admin, 'removed ' + w.name + ' from the winners (Hall of Fame)');
        audit(req, 'import_winner_removed', { tournamentId: t.id, tournamentName: t.name, detail: w.name + ' (' + w.fafId + ')' });
        return json(res, 200, { ok: true });
      }
      if (list.length >= 8) return bad(res, 'At most 8 winners');
      const q = cleanName(String(b.player == null ? '' : b.player), 40);
      if (!q) return bad(res, 'Enter a FAF name or FAF id');
      const token = await fafValidToken(currentSession(req));
      if (!token) return json(res, 409, { error: 'Looking up a FAF account needs your FAF login. Log out and back in, then retry.', needsRelogin: 1 });
      let found;
      try { found = await fafResolve(q, token); } catch (e) { return bad(res, 'FAF could not be reached - try again in a moment'); }
      if (found && found.error) return bad(res, found.error);
      if (!found) return bad(res, fafNotFound(q));
      if (list.some(x => String(x.fafId) === String(found.fafId))) return bad(res, found.name + ' is already one of the winners');
      t.hofWinners = list.concat([{ fafId: String(found.fafId), name: found.name, by: actorOf(req, b.admin).name || '', at: Date.now() }]);
      saveDB();
      tlog(t, req, b.admin, 'added ' + found.name + ' as a winner (Hall of Fame)');
      audit(req, 'import_winner_added', { tournamentId: t.id, tournamentName: t.name, detail: found.name + ' (' + found.fafId + ')' });
      return json(res, 200, { ok: true, fafId: String(found.fafId), name: found.name });
    }

    if (sub === 'reseed') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.status !== 'drafted') return bad(res, 'Seeds can only be changed after teams are formed and before the bracket starts');
      if (!t.teams.length) return bad(res, 'No teams to seed');
      if (b.randomize) {
        const ids = t.teams.map(x => x.id);
        shuffle(ids);
        ids.forEach((id, i) => { const tm = teamById(t, id); if (tm) tm.seed = i + 1; });
        tlog(t, req, b.admin, 'randomised the seeding');
        saveDB();
        return json(res, 200, { ok: true });
      }
      // One button for "seed them in the order I invited them" - see inviteSeedOrder.
      if (b.inviteOrder) {
        const byInvite = inviteSeedOrder(t);
        if (!byInvite) return bad(res, 'Nobody in this field was invited, so there is no invite order to seed by');
        byInvite.forEach((id, i) => { const tm = teamById(t, id); if (tm) tm.seed = i + 1; });
        tlog(t, req, b.admin, 'seeded the field in invite order');
        saveDB();
        return json(res, 200, { ok: true });
      }
      const order = Array.isArray(b.order) ? b.order : null;
      if (!order) return bad(res, 'Provide an ordered list of team IDs');
      // validate: same set of team IDs, no dupes
      const have = t.teams.map(x => x.id).sort().join(',');
      const got = order.slice().sort().join(',');
      if (have !== got) return bad(res, 'Seed order must include every team exactly once');
      order.forEach((id, i) => { const tm = teamById(t, id); if (tm) tm.seed = i + 1; });
      tlog(t, req, b.admin, 'changed the seeding by hand');
      saveDB();
      return json(res, 200, { ok: true });
    }

    // ---- FAF renames ----
    // A FAF name is stamped on a player at signup and FAF has no rename webhook, so someone who
    // renames afterwards keeps showing under their old name until they next open the tournament.
    // This is the organizer's version of that resync, and it is deliberately TWO steps: the old
    // name is sometimes the wanted one (a caster's on-stream name, a known alias, a bracket
    // already screenshotted), so the check writes nothing and the organizer picks.
    if (sub === 'check_renames') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const token = await fafValidToken(currentSession(req));
      if (!token) return json(res, 409, { error: 'Checking names needs your FAF login. Log out and back in, then retry.', needsRelogin: 1 });
      // Players added by hand have no FAF account behind them; there is nothing to check and
      // saying so is better than letting the organizer read "all current" as covering them.
      const manual = (t.players || []).filter(p => !p.fafId || !p.name).length;
      const have = (t.players || []).filter(p => p.fafId && p.name);
      if (!have.length) return json(res, 200, { ok: true, checked: 0, changed: [], failed: 0, manual });
      const live = await fafCurrentNames(have, token);
      const changed = [];
      for (const p of have) {
        const to = live.names[p.id];
        if (!to || to === p.name) continue;
        // Show the blast radius: the entry named after them moves too, and an organizer who
        // cannot see that in advance finds out by way of a bracket that changed under them.
        const team = (t.teams || []).find(x => x.captainId === p.id && !x.captainRenamed
          && (x.name === p.name || x.name === 'Team ' + p.name));
        changed.push({ playerId: p.id, fafId: p.fafId, from: p.name, to, team: team ? team.name : null });
      }
      return json(res, 200, { ok: true, checked: have.length, changed, failed: live.failed.length, manual });
    }

    if (sub === 'apply_renames') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const ids = Array.isArray(b.playerIds) ? b.playerIds.map(String) : null;
      if (!ids || !ids.length) return bad(res, 'Pick at least one player to update');
      const token = await fafValidToken(currentSession(req));
      if (!token) return json(res, 409, { error: 'Updating names needs your FAF login. Log out and back in, then retry.', needsRelogin: 1 });
      const want = (t.players || []).filter(p => p.fafId && p.name && ids.indexOf(String(p.id)) >= 0);
      if (!want.length) return bad(res, 'None of those players are in this tournament');
      // Re-read from FAF rather than writing whatever the browser was shown: the check may be
      // minutes old, and a name the organizer never saw must not arrive from a stale page.
      const live = await fafCurrentNames(want, token);
      const actor = actorOf(req, b.admin).name;
      const updated = [];
      for (const p of want) {
        const to = live.names[p.id];
        if (!to) continue;
        const old = applyFafRename(t, p, to, actor);
        if (old) updated.push({ playerId: p.id, from: old, to });
      }
      if (updated.length) saveDB();
      return json(res, 200, {
        ok: true, updated,
        unchanged: want.length - updated.length - live.failed.length,
        failed: live.failed.length
      });
    }

    if (sub === 'edit_date') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      t.eventDate = cleanDate(b.eventDate); // null clears it
      if (b.eventDays !== undefined) applyEventDays(t, b.eventDays);
      if (b.signupOpensAt !== undefined) t.signupOpensAt = cleanDate(b.signupOpensAt);
      if (b.signupClosesAt !== undefined) t.signupClosesAt = cleanDate(b.signupClosesAt);
      if (b.name !== undefined) { const nm = cleanName(b.name, 60); if (nm) t.name = nm; }
      if (b.minTeams !== undefined) t.minTeams = intIn(b.minTeams, 0, 128, 0);
      if (b.maxTeams !== undefined) t.maxTeams = intIn(b.maxTeams, 0, 128, 0);
      tlog(t, req, b.admin, 'changed the event date' + (t.eventDate ? ' to ' + t.eventDate : ' (cleared)'));
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'delete') {
      const siteAdmin = isSiteAdmin(req);
      if (!siteAdmin) {
        // Non-site-admins never hard-delete: they archive. Archiving hides the tournament from
        // the public and can be restored (or permanently removed) by the site admin.
        if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
        if (t.archived) return json(res, 200, { ok: true, archived: true });
        t.archived = true; t.archivedAt = now();
        saveDB();
        audit(req, 'tournament_archived', { tournamentId: t.id, tournamentName: t.name, token: b.admin, detail: 'archived by organizer (restorable by site admin)' });
        return json(res, 200, { ok: true, archived: true });
      }
      const name = t.name, tid = t.id;
      delete db.tournaments[tid];
      saveDB();
      audit(req, 'tournament_deleted', {
        tournamentId: tid, tournamentName: name, token: b.admin,
        detail: siteAdmin ? 'removed by site admin' : 'removed by organizer during signups'
      });
      return json(res, 200, { ok: true });
    }

    // Mark a tournament as abandoned (e.g. too few signups): it stays visible under
    // Completed with an ABANDONED badge instead of pretending it finished. Reversible.
    if (sub === 'abandon') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      t.abandoned = b.undo ? 0 : 1;
      t.abandonedAt = b.undo ? null : now();
      saveDB();
      audit(req, b.undo ? 'tournament_unabandoned' : 'tournament_abandoned', { tournamentId: t.id, tournamentName: t.name, token: b.admin, detail: b.undo ? '' : 'marked abandoned (too few signups or similar)' });
      return json(res, 200, { ok: true, abandoned: t.abandoned });
    }

    if (sub === 'restore') {
      if (!isSiteAdmin(req)) return json(res, 403, { error: 'Site admin only' });
      t.archived = false; t.archivedAt = null;
      saveDB();
      audit(req, 'tournament_restored', { tournamentId: t.id, tournamentName: t.name, token: b.admin, detail: 'restored by site admin' });
      return json(res, 200, { ok: true });
    }

    // add a qualifier feeding THIS tournament: { tournamentId, ruleType:'top'|'points', n }
    if (sub === 'qualifier_add') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const cid = String(b.tournamentId || '').trim();
      const child = db.tournaments[cid];
      if (!child) return bad(res, 'Tournament not found');
      if (cid === t.id) return bad(res, 'A tournament cannot qualify into itself');
      if (Array.isArray(child.qualifiers) && child.qualifiers.some(q => q.tournamentId === t.id)) {
        return bad(res, 'That tournament already draws its qualifiers from this one');
      }
      t.qualifiers = t.qualifiers || [];
      if (t.qualifiers.some(q => q.tournamentId === cid)) return bad(res, 'That qualifier is already linked');
      const type = b.ruleType === 'points' ? 'points' : 'top';
      const n = Math.max(1, parseInt(b.n, 10) || 1);
      // seedFrom (0 = off): pin the arrivals to a fixed block of seeds in this tournament.
      const seedFrom = intIn(b.seedFrom, 0, 128, 0);
      const link = { id: uid(8), tournamentId: cid, rule: { type, n }, seedFrom, applied: null, qualified: [], unreachable: [] };
      t.qualifiers.push(link);
      saveDB();
      tlog(t, req, b.admin, 'added "' + child.name + '" as a qualifier (' + (type === 'points' ? n + '+ points' : 'top ' + n) + ')');
      sweepQualifications();   // the child may already be finished
      return json(res, 200, { ok: true, id: link.id });
    }

    // Change a link's seed block without unlinking it (the invites already sent are kept).
    if (sub === 'qualifier_seed') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const link = (t.qualifiers || []).find(q => q.id === String(b.id || ''));
      if (!link) return bad(res, 'Qualifier link not found');
      link.seedFrom = intIn(b.seedFrom, 0, 128, 0);
      const child = db.tournaments[link.tournamentId];
      tlog(t, req, b.admin, link.seedFrom
        ? 'qualifiers from "' + ((child && child.name) || link.tournamentId) + '" will take seeds ' + link.seedFrom + ' and down'
        : 'qualifiers from "' + ((child && child.name) || link.tournamentId) + '" are seeded normally');
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'qualifier_remove') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const i = (t.qualifiers || []).findIndex(q => q.id === String(b.id || ''));
      if (i < 0) return bad(res, 'Qualifier link not found');
      const gone = t.qualifiers.splice(i, 1)[0];
      const child = db.tournaments[gone.tournamentId];
      saveDB();
      tlog(t, req, b.admin, 'removed the qualifier link to "' + (child ? child.name : gone.tournamentId) + '" (invites already sent are kept)');
      return json(res, 200, { ok: true });
    }

    if (sub === 'set_series') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const sid = String(b.seriesId || '').trim();
      if (!sid) {
        t.seriesId = null;
        saveDB();
        tlog(t, req, b.admin, 'removed this tournament from its series');
        return json(res, 200, { ok: true, seriesId: null });
      }
      const s = db.series[sid];
      if (!s) return bad(res, 'Series not found');
      t.seriesId = sid;
      saveDB();
      tlog(t, req, b.admin, 'added this tournament to the "' + s.name + '" series');
      return json(res, 200, { ok: true, seriesId: sid });
    }

    // ---- publishing with a second account (decision 51; APPROVALS_ON = FAF login) ----
    // An organizer requests; a director or site admin who did not request it and did not write any of it
    // approves (now, or the requested time) or rejects with a reason. Everything lands in the
    // tournament's Log and the site audit log, with both names.
    // ---------- proposals (decision 59) ----------
    if (/^proposal_/.test(sub)) {
      if (!PROPOSALS_ON) return bad(res, 'Proposals need FAF login on this site');
      const sess = currentSession(req);
      if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF first' });
      const who = { by: sess.fafId, byName: sess.fafName || ('FAF ' + sess.fafId) };
      const named = namedOrganizer(t, req);
      const p = t.proposal;
      const tn = { tournamentId: t.id, tournamentName: t.name };

      // Send it to the TD team (also turns a host's own draft into a proposal).
      if (sub === 'proposal_submit') {
        if (!named) return json(res, 403, { error: 'Only its organizers can propose it' });
        if (t.published !== false) return bad(res, 'It is published already');
        if (t.archived) return bad(res, 'It is archived');
        if (p && p.state === 'proposed') return bad(res, 'It is already waiting for the TD team');
        if (p && p.state === 'taken') return bad(res, p.takenByName + ' has already taken it over');
        if (t.publishReq || (t.publishApproval && t.publishAt)) return bad(res, 'Publishing it is already requested. Withdraw that first: a proposal is published by the director who takes it over.');
        const proposer = p ? p.by : sess.fafId;
        const waiting = openProposalsOf(proposer, ['proposed']);
        if (waiting >= PROPOSAL_MAX_OPEN) return bad(res, waiting + ' proposals are waiting for the TD team already. Wait for an answer on one first.');
        if (!p) t.proposal = { by: who.by, byName: who.byName, at: Date.now(), state: 'draft', lockMaps: 0, lockFormat: 0, keep: 0, note: '', history: [] };
        const q = t.proposal;
        q.lockMaps = b.lockMaps ? 1 : 0;
        q.lockFormat = b.lockFormat ? 1 : 0;
        q.keep = b.keep ? 1 : 0;
        q.note = cleanName(b.note || '', 1000) || '';
        q.state = 'proposed';
        q.proposedAt = Date.now();
        delete q.last;
        propHistory(t, 'proposed', who);
        delete t.publishRejected;
        saveDB();
        const locks = [q.lockMaps ? 'maps' : '', q.lockFormat ? 'format' : ''].filter(Boolean);
        audit(req, 'proposal_submitted', Object.assign({ detail: 'waits for a tournament director until ' + new Date(proposalDeadline(t)).toISOString().slice(0, 10)
          + (locks.length ? '; the TD may not change the ' + locks.join(' or the ') : '; the TD may change anything')
          + (q.keep ? '; the proposer stays an organizer' : '; the proposer hands it over') }, tn));
        return json(res, 200, { ok: true, until: proposalDeadline(t) });
      }
      if (!p) return bad(res, 'This tournament is not a proposal');

      // Take it back while it waits (to change something).
      if (sub === 'proposal_withdraw') {
        if (!named && !isProposer(t, req)) return json(res, 403, { error: 'Only its proposer or organizers can withdraw it' });
        if (p.state !== 'proposed') return bad(res, 'It is not waiting for the TD team');
        p.state = 'draft';
        p.last = { act: 'withdrawn', by: who.by, byName: who.byName, at: Date.now(), reason: '' };
        propHistory(t, 'withdrawn', who);
        saveDB();
        audit(req, 'proposal_withdrawn', tn);
        return json(res, 200, { ok: true });
      }

      // A director: "I will TD this", or no, with the reason.
      if (sub === 'proposal_take' || sub === 'proposal_decline') {
        if (!isApprover(req)) return json(res, 403, { error: 'Only a tournament director or a site admin can decide on a proposal' });
        if (p.state !== 'proposed') {
          return bad(res, p.state === 'taken' ? p.takenByName + ' has already taken it over' : 'It is not waiting for the TD team any more');
        }
        if (isProposer(t, req) || named) return json(res, 403, { error: 'You proposed it yourself, so another tournament director decides on it' });
        if (sub === 'proposal_decline') {
          const reason = cleanName(b.reason, 300);
          if (!reason) return bad(res, 'Say what is missing or has to change, so the proposer can fix it');
          p.state = 'draft';
          p.last = { act: 'declined', by: who.by, byName: who.byName, at: Date.now(), reason };
          propHistory(t, 'declined', who, reason);
          saveDB();
          audit(req, 'proposal_declined', Object.assign({ detail: reason + ' (proposed by ' + p.byName + ')' }, tn));
          return json(res, 200, { ok: true });
        }
        const category = b.category === 'community' ? 'community' : 'official';
        const note = cleanName(b.note || '', 300) || '';
        // The proposer's side either stays (they asked to) or hands it over; either way they keep
        // seeing it, and get it back with their organizers if the director gives it back.
        p.prevOrganizers = { ids: (t.organizerFafIds || []).slice(), names: Object.assign({}, t.organizerNames || {}), category: t.category || null };
        if (!p.keep) {
          for (const fid of (t.organizerFafIds || [])) if (t.organizerHidden) delete t.organizerHidden[fid];
          t.organizerFafIds = [];
          t.organizerNames = {};
        }
        t.organizerFafIds = t.organizerFafIds || [];
        if (t.organizerFafIds.indexOf(who.by) < 0) t.organizerFafIds.push(who.by);
        t.organizerNames = t.organizerNames || {};
        t.organizerNames[who.by] = who.byName;
        t.category = category;
        p.state = 'taken';
        p.takenBy = who.by; p.takenByName = who.byName; p.takenAt = Date.now(); p.takeNote = note;
        delete p.last;
        propHistory(t, 'taken', who, note);
        delete t.publishReq; delete t.publishApproval; delete t.publishRejected;
        t.publishAt = null;
        saveDB();
        audit(req, 'proposal_taken', Object.assign({ detail: 'proposed by ' + p.byName + '; runs as ' + category
          + (p.keep ? '; the proposer stays an organizer' : '; the proposer handed it over') + (note ? ': ' + note : '') }, tn));
        return json(res, 200, { ok: true, category });
      }

      // The director gives it back (not for them after all): the proposer's draft again, with the
      // organizers it had, and the reason.
      if (sub === 'proposal_release') {
        if (p.state !== 'taken') return bad(res, 'Nobody has taken it over');
        // a director with organizer rights here (the one who took it over; on an official one, any)
        if (!((canOrganize(t, req, b) && isApprover(req)) || isSiteAdmin(req))) return json(res, 403, { error: 'Only a director running it, or a site admin, can give it back' });
        if (t.published !== false) return bad(res, 'It is published already, so it can no longer be given back');
        if (t.status !== 'signup') return bad(res, 'It has started, so it can no longer be given back');
        const reason = cleanName(b.reason, 300);
        if (!reason) return bad(res, 'Say why, so the proposer knows');
        const prev = p.prevOrganizers || { ids: [p.by], names: { [p.by]: p.byName }, category: 'community' };
        t.organizerFafIds = (prev.ids && prev.ids.length) ? prev.ids.slice() : [p.by];
        t.organizerNames = Object.assign({}, prev.names || {});
        t.category = prev.category === 'official' ? 'official' : 'community';
        p.state = 'draft';
        p.last = { act: 'released', by: who.by, byName: who.byName, at: Date.now(), reason };
        delete p.takenBy; delete p.takenByName; delete p.takenAt; delete p.takeNote; delete p.prevOrganizers;
        propHistory(t, 'released', who, reason);
        delete t.publishReq; delete t.publishApproval; delete t.publishRejected;
        t.publishAt = null;
        saveDB();
        audit(req, 'proposal_released', Object.assign({ detail: 'back to ' + p.byName + ': ' + reason }, tn));
        return json(res, 200, { ok: true });
      }

      // Lift what the proposer locked: the proposer any time, a site admin with a reason.
      if (sub === 'proposal_unlock') {
        if (p.state !== 'taken') return bad(res, 'Nothing is locked before a director takes it over');
        const mine = isProposer(t, req);
        if (!mine && !isSiteAdmin(req)) return json(res, 403, { error: 'Only ' + p.byName + ', who proposed it, can lift that (or a site admin)' });
        const which = b.which === 'format' ? 'format' : 'maps';
        if (which === 'maps' ? !p.lockMaps : !p.lockFormat) return bad(res, 'The ' + (which === 'maps' ? 'maps are' : 'format is') + ' not locked');
        const reason = cleanName(b.reason || '', 300) || '';
        if (!mine && !reason) return bad(res, 'Say why: ' + p.byName + ' asked for this to stay as proposed');
        if (which === 'maps') p.lockMaps = 0; else p.lockFormat = 0;
        propHistory(t, which === 'maps' ? 'unlocked maps' : 'unlocked format', who, reason);
        saveDB();
        audit(req, 'proposal_unlocked', Object.assign({ detail: 'the ' + (which === 'maps' ? 'maps' : 'format') + ' may be changed now' + (mine ? '' : ' (proposed by ' + p.byName + ')') + (reason ? ': ' + reason : '') }, tn));
        return json(res, 200, { ok: true });
      }

      // A host who proposed their own draft and wants to run it after all.
      if (sub === 'proposal_drop') {
        if (!named) return json(res, 403, { error: 'Only its organizers can do that' });
        if (p.state !== 'draft') return bad(res, p.state === 'proposed' ? 'Withdraw it from the TD team first' : 'A director has taken it over');
        if (!canHost(req)) return json(res, 403, { error: 'Your account is not approved to host, so this stays a proposal' });
        delete t.proposal;
        saveDB();
        audit(req, 'proposal_dropped', Object.assign({ detail: 'an ordinary draft again' }, tn));
        return json(res, 200, { ok: true });
      }
      // Close the "taken over" box for this account (decision 79): it stays closed on every device,
      // for this takeover; taken over again after a give-back, it shows again. Only the account's
      // own memory changes, so anyone who sees the box may close it.
      if (sub === 'proposal_close') {
        if (p.state !== 'taken') return bad(res, 'Only the box of a proposal a director has taken over can be closed');
        const prof = db.profiles[who.by] = db.profiles[who.by] || {};
        const keep = {};
        for (const tid of Object.keys(prof.closedProps || {})) {
          // what is still closed and still matters: the same takeover of a tournament that exists
          const o = db.tournaments[tid];
          if (o && o.proposal && o.proposal.state === 'taken' && String(o.proposal.takenAt) === prof.closedProps[tid]) keep[tid] = prof.closedProps[tid];
        }
        keep[t.id] = String(p.takenAt);
        prof.closedProps = keep;
        saveDB();
        return json(res, 200, { ok: true });
      }
      return bad(res, 'Unknown proposal action');
    }

    if (sub === 'publish_request') {
      if (!APPROVALS_ON) return bad(res, 'Approvals need FAF login - publish directly');
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const sess = currentSession(req);
      if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF first' });
      if (t.published !== false) return bad(res, 'This tournament is already published');
      if (t.proposal && t.proposal.state !== 'taken') {
        return bad(res, 'This is a proposal: propose it to the TD team, and the tournament director who takes it over publishes it'
          + (canHost(req) ? ' (or turn it back into your own draft to host it yourself)' : '') + '.');
      }
      const prob = SCHED.scheduleProblem(t);
      if (prob) return bad(res, prob);
      // A time in the future is kept with the request; an old schedule (set before approvals
      // existed) carries over when none is given. A time already passed means "as soon as approved".
      let publishAt = null;
      const asked = b.publishAt ? cleanDate(b.publishAt) : (!t.publishApproval && t.publishAt ? t.publishAt : null);
      if (b.publishAt && (!asked || isNaN(new Date(asked).getTime()))) return bad(res, 'Invalid publish date');
      if (asked && new Date(asked).getTime() > Date.now()) publishAt = asked;
      const again = !!(t.publishReq || t.publishApproval);
      t.publishReq = { by: sess.fafId, byName: sess.fafName || ('FAF ' + sess.fafId), at: Date.now(), fp: contentFp(t), publishAt };
      delete t.publishRejected;
      delete t.publishApproval;      // a new request replaces an approved schedule
      t.publishAt = null;            // schedules only exist once approved
      saveDB();
      audit(req, 'tournament_publish_requested', { tournamentId: t.id, tournamentName: t.name,
        detail: (publishAt ? 'to publish on ' + publishAt : 'to publish as soon as it is approved') + (again ? ' (requested again)' : '') });
      return json(res, 200, { ok: true, publishAt });
    }
    if (sub === 'publish_withdraw') {
      if (!APPROVALS_ON) return bad(res, 'Approvals need FAF login');
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.published !== false) return bad(res, 'This tournament is already published');
      const approvedAt = (t.publishApproval && t.publishAt) ? t.publishAt : null;
      // a schedule set before approvals existed never fires now, but it can still be dropped
      const oldAt = (!t.publishApproval && !t.publishReq && t.publishAt) ? t.publishAt : null;
      if (!t.publishReq && !approvedAt && !oldAt) return bad(res, 'There is no request to withdraw');
      delete t.publishReq;
      delete t.publishApproval;
      t.publishAt = null;
      saveDB();
      audit(req, 'tournament_publish_withdrawn', { tournamentId: t.id, tournamentName: t.name,
        detail: approvedAt ? 'the approved publish on ' + approvedAt + ' is cancelled'
          : oldAt ? 'the old schedule for ' + oldAt + ' is cancelled' : 'the request is withdrawn' });
      return json(res, 200, { ok: true });
    }
    if (sub === 'publish_approve' || sub === 'publish_reject') {
      if (!APPROVALS_ON) return bad(res, 'Approvals need FAF login');
      const sess = currentSession(req);
      if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF first' });
      if (!isApprover(req)) return json(res, 403, { error: 'Only a tournament director or a site admin can approve publishing' });
      if (t.published !== false) return bad(res, 'This tournament is already published');
      const r = t.publishReq;
      if (!r) return bad(res, 'Nobody has requested publishing this tournament');
      const why = approveBlocker(t, req);
      if (why === 'requested') return json(res, 403, { error: sub === 'publish_reject'
        ? 'You requested this yourself - withdraw the request instead'
        : 'You requested this yourself, so another tournament director has to approve it' });
      if (sub === 'publish_reject') {
        const reason = cleanName(b.reason, 300);
        if (!reason) return bad(res, 'Say why, so the organizers know what to fix');
        t.publishRejected = { by: sess.fafId, byName: sess.fafName || ('FAF ' + sess.fafId), at: Date.now(), reason, reqByName: r.byName };
        delete t.publishReq;
        saveDB();
        audit(req, 'tournament_publish_rejected', { tournamentId: t.id, tournamentName: t.name, detail: reason + ' (requested by ' + r.byName + ')' });
        return json(res, 200, { ok: true });
      }
      if (why === 'edited') return json(res, 403, { error: 'You changed this tournament yourself, so another tournament director has to approve it' });
      if (why === 'took') return json(res, 403, { error: 'You took this proposal over, so a second tournament director has to approve publishing it' });
      if (why === 'new') return json(res, 403, { error: 'You got this role less than 3 days ago, so you can approve publishing from ' + approverFrom(req) + '. Until then another tournament director has to.' });
      if (why) return json(res, 403, { error: 'You cannot approve this' });
      const fp = contentFp(t);
      if (r.fp !== fp) return bad(res, 'This tournament changed after ' + r.byName + ' requested publishing. An organizer has to request it again, so what you approve is what was requested.');
      if (String(b.fp || '') !== fp) return bad(res, 'This tournament changed while you were looking at it. Reload it and check it again before approving.');
      const prob = SCHED.scheduleProblem(t);
      if (prob) return bad(res, prob);
      const later = r.publishAt && new Date(r.publishAt).getTime() > Date.now() ? r.publishAt : null;
      t.publishApproval = { by: sess.fafId, byName: sess.fafName || ('FAF ' + sess.fafId), at: Date.now(),
        reqBy: r.by, reqByName: r.byName, reqAt: r.at, fp, publishAt: later };
      delete t.publishReq;
      delete t.publishRejected;
      if (later) {
        t.publishAt = later;
        saveDB();
        audit(req, 'tournament_publish_approved', { tournamentId: t.id, tournamentName: t.name, detail: 'publishes on ' + later + ' (requested by ' + r.byName + ')' });
        return json(res, 200, { ok: true, publishAt: later });
      }
      t.published = true;
      t.publishedAt = new Date().toISOString();
      t.publishAt = null;
      saveDB();
      audit(req, 'tournament_publish_approved', { tournamentId: t.id, tournamentName: t.name, detail: 'published now (requested by ' + r.byName + ')' });
      return json(res, 200, { ok: true, published: 1 });
    }

    if (sub === 'publish') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      // With FAF login on, one account never publishes on its own (see publish_request above).
      if (APPROVALS_ON) return json(res, 403, { error: 'Publishing needs a second account: request it, and a tournament director who did not write it approves it' });
      // A multi-day event must say whether each day has its own start time before anyone sees it
      // (lib/schedule). Checked for publishing now and for scheduling it alike.
      if (!b.cancelSchedule && t.published === false) {
        const prob = SCHED.scheduleProblem(t);
        if (prob) return bad(res, prob);
      }
      // publishAt: schedule instead of publishing now. Empty/absent clears any schedule and
      // publishes immediately (the existing behaviour).
      if (b.publishAt !== undefined && b.publishAt) {
        const when = cleanDate(b.publishAt);
        if (!when) return bad(res, 'Invalid publish date');
        const ms = new Date(when).getTime();
        if (isNaN(ms)) return bad(res, 'Invalid publish date');
        if (ms <= Date.now()) {
          t.published = true; t.publishAt = null;
          saveDB();
          audit(req, 'tournament_published', { tournamentId: t.id, tournamentName: t.name, token: b.admin });
          return json(res, 200, { ok: true, published: 1 });
        }
        t.publishAt = when;
        saveDB();
        audit(req, 'tournament_publish_scheduled', { tournamentId: t.id, tournamentName: t.name, token: b.admin, detail: 'scheduled for ' + when });
        return json(res, 200, { ok: true, publishAt: when });
      }
      if (b.cancelSchedule) {
        t.publishAt = null;
        saveDB();
        audit(req, 'tournament_publish_unscheduled', { tournamentId: t.id, tournamentName: t.name, token: b.admin });
        return json(res, 200, { ok: true, publishAt: null });
      }
      t.published = true;
      t.publishAt = null;
      saveDB();
      audit(req, 'tournament_published', { tournamentId: t.id, tournamentName: t.name, token: b.admin });
      return json(res, 200, { ok: true, published: 1 });
    }

    // Move the event by whole days: the home page calendar's drag and drop. The whole timeline
    // moves with it (event days, per-day times, signup window, check-in; see lib/schedule.js), and
    // only before the tournament starts. `days` shifts a dated event; `date` gives an undated one
    // its day (or moves a dated one so it starts on that day).
    if (sub === 'move_date') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.imported) return bad(res, 'An imported tournament keeps its original date');
      if (t.abandoned) return bad(res, 'This tournament is marked as abandoned');
      if (t.status !== 'signup') return bad(res, 'This tournament has already started, so its date can no longer be moved');
      let n = 0;
      if (b.date !== undefined && b.date !== null && b.date !== '') {
        const ymd = String(b.date).slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd) || isNaN(Date.parse(ymd + 'T00:00:00Z'))) return bad(res, 'Invalid date');
        if (!t.eventDate) {
          t.eventDate = ymd;
          t.eventDays = null;
          tlog(t, req, b.admin, 'set the event date to ' + ymd);
          saveDB();
          return json(res, 200, { ok: true, eventDate: t.eventDate, eventDays: null });
        }
        n = SCHED.daysBetween(String(t.eventDate).slice(0, 10), ymd);
      } else {
        n = Number(b.days);
        if (!Number.isInteger(n)) return bad(res, 'Say how many days to move it by');
      }
      if (!t.eventDate) return bad(res, 'This tournament has no date yet');
      if (Math.abs(n) > 3660) return bad(res, 'That is more than ten years away');
      if (!n) return json(res, 200, { ok: true, unchanged: 1, eventDate: t.eventDate, eventDays: t.eventDays || null });
      const mv = SCHED.shiftSchedule(t, n);
      tlog(t, req, b.admin, 'moved the event ' + Math.abs(n) + ' day' + (Math.abs(n) === 1 ? '' : 's') + ' ' + (n > 0 ? 'later' : 'earlier') + ' (' + mv.from + ' to ' + mv.to + ')');
      saveDB();
      return json(res, 200, { ok: true, days: n, eventDate: t.eventDate, eventDays: t.eventDays || null });
    }

    if (sub === 'signup') {
      if (!FAF_OAUTH_ON && t.formation === 'premade' && t.teamSize > 1) return bad(res, 'This tournament uses whole-team registration \u2014 one player registers the full team');
      // signup mode gates (self-signups only; organizer direct-add uses org_add_player)
      const sessMode = currentSession(req);
      if (t.signupMode === 'invite' && !canOrganize(t, req, b)) {
        const inv = sessMode && (t.invites || []).some(i => i.fafId === sessMode.fafId);
        if (!inv) return json(res, 403, { error: 'This tournament is invite-only. Ask the organizer for an invite.' });
      }

      const sess = currentSession(req);
      const adminAdding = isAdmin(t, b.admin, req) || canOrganize(t, req, b);
      // Late signups (after signups close) require the organizer's late-signup token OR organizer rights.
      const lateOk = (b.lateToken && b.lateToken === t.lateToken) || adminAdding;
      if (t.status !== 'signup' && !lateOk) return bad(res, 'Signups are closed');
      // Scheduled signup opening: before that moment only organizers can add players.
      if (t.signupOpensAt && Date.now() < new Date(t.signupOpensAt).getTime() && !adminAdding) {
        return bad(res, 'Signups haven\u2019t opened yet \u2014 they open ' + new Date(t.signupOpensAt).toUTCString().replace(':00 GMT', ' UTC') + '.');
      }
      if (t.signupClosesAt && Date.now() > new Date(t.signupClosesAt).getTime() && !adminAdding && !lateOk) {
        return bad(res, 'Signups have closed for this tournament.');
      }

      let name, fafId = null, manual = false;
      if (!FAF_OAUTH_ON && adminAdding && b.name) {
        // Legacy (no FAF login): organizer could add an unverified player by name.
        // With FAF login on, this path is gone — everyone signs up as their own FAF identity.
        name = cleanName(b.name, 30);
        manual = true;
      } else {
        // self-signup: identity comes from the FAF login session
        if (FAF_OAUTH_ON && !sess) return json(res, 401, { error: 'Log in with FAF to sign up' });
        if (sess) { name = sess.fafName; fafId = sess.fafId; }
        else { name = cleanName(b.name, 30); } // pre-go-live fallback (no OAuth configured)
      }
      if (!name) return bad(res, 'Could not determine your name \u2014 please log in again');

      if (t.maxTeams > 0 && t.formation === 'solo' && t.players.length >= t.maxTeams && !lateOk) {
        return bad(res, 'The tournament is full (' + t.maxTeams + ' entrants)');
      }
      // no duplicates: by FAF id if we have one, else by name
      if (fafId && t.players.some(p => p.fafId === fafId)) return bad(res, 'You are already signed up');
      if (t.players.some(p => p.name.toLowerCase() === name.toLowerCase())) return bad(res, manual ? 'That name is already signed up' : 'You are already signed up');
      // A tournament can ask every player for their Discord name (decision 82): without one, no signup.
      // It lives on the FAF account (/api/my/profile), so it is given once for every tournament. A name
      // typed by an organizer (FAF login off) has no account, so no fafId, and is not held to it.
      if (t.requireDiscord && fafId && !discordOf(fafId)) {
        return bad(res, 'This tournament needs your Discord name to sign up. Enter your Discord username and sign up again.');
      }

      let rating;
      if (t.ratingType && t.ratingType !== 'none') {
        // Rating is fetched from FAF (as the signing-up player) as of the tournament's date.
        // If it can't be fetched, the signup is refused rather than creating an unrated entry.
        if (!fafId) return bad(res, 'Your FAF identity is missing \u2014 please log in again');
        const token = await fafValidToken(sess);
        if (!token) return json(res, 409, { error: 'This tournament pulls your rating from FAF. Please log out and log back in (top-right), then sign up again.', needsRelogin: 1 });
        const probe = (t.ratingType === 'rc')
          ? await fafRcProbe(fafId, t.ratingDate, token)
          : await fafRatingProbe(fafId, t.ratingType, t.ratingDate, token);
        if (probe.rating == null) {
          const parts2 = probe.attempts || Object.values(probe.boards || {});
          const any200 = parts2.some(a => a.status === 200);
          if (any200) return bad(res, t.ratingType === 'rc'
            ? 'FAF has no rated 2v2/3v3/4v4/Global games for your account as of the tournament date, so no RC Rating can be calculated.'
            : 'FAF has no ' + t.ratingType + ' rating for your account as of the tournament date \u2014 you may not have played ranked ' + t.ratingType + ' games by then.');
          return bad(res, 'Could not fetch your rating from FAF right now \u2014 please try again in a moment.');
        }
        rating = probe.rating;
      } else {
        rating = parseInt(b.rating, 10);
        if (!(rating >= 0 && rating <= 4000)) return bad(res, 'Enter a FAF rating (0\u20134000)');
      }
      // Rating requirements apply to self-signups only. Organizer adds and invited
      // accounts bypass them (an invite IS the organizer's decision).
      // Bans block every path in (self-signup, organizer add, invite acceptance, late link).
      // Nobody can override one from here; the ban has to be lifted at whichever scope set it.
      {
        const banFid = manual ? null : (fafId || (sess && sess.fafId));
        const hit = banFid ? findEntryBan(t, banFid) : null;
        if (hit) return bad(res, adminAdding ? banRefusalOrganizer(hit, t, name) : banRefusalSelf(hit, t));
      }
      const invitedHere = !!(sess && (t.invites || []).some(i => i.fafId === sess.fafId));
      {
        const v = ratingLimitVerdict(t, rating, adminAdding || invitedHere);
        if (!v.ok) return bad(res, ratingLimitMessage(t, v));
      }
      const p = {
        id: 'p' + uid(4), name, rating: (rating != null ? rating : null), ratingActual: (rating != null ? rating : null), fafId: fafId, manual: manual,
        late: (t.status !== 'signup') ? 1 : 0,
        teamName: (t.formation === 'premade') ? cleanName(b.teamName, 30) : '',
        teamId: null, signedAt: now()
      };
      if (t.signupMode === 'request' && !canOrganize(t, req, b)) p.pending = 1;
      applyRatingCap(t, p);
      // Organizer-only extra: every board's rating as of the same cutoff. Deliberately AFTER all
      // the entry checks and wrapped so it can never refuse or delay a signup - `p.rating` above
      // is the only number that decides anything.
      if (fafId && t.ratingType && t.ratingType !== 'none') {
        try {
          const tk = await fafValidToken(sess);
          if (tk) p.allRatings = await fafAllRatings(fafId, t.ratingDate, tk);
        } catch (e) { /* cosmetic only */ }
      }
      t.players.push(p);
      tlog(t, req, b.admin, (adminAdding && p.name !== (actorOf(req, b.admin).name) ? 'added player ' + p.name : p.name + ' signed up') + (p.rating != null ? ' (rating ' + p.rating + ')' : '') + (p.pending ? ' \u2014 awaiting approval' : '') + (p.late ? ' \u2014 late signup' : ''));
      saveDB();
      return json(res, 200, { ok: true, playerId: p.id, pending: p.pending ? 1 : 0 });
    }

    // Read-only rating check. People cannot see their own FAF rating from here, so they have no
    // way to know whether they qualify until they press Sign up and get refused. This answers the
    // question WITHOUT signing anyone up: it creates no player, writes nothing, and returns the
    // same verdict the signup gate would reach, from the same helper.
    if (sub === 'check_rating') {
      const sess = currentSession(req);
      if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF to check your rating' });
      if (!t.ratingType || t.ratingType === 'none') {
        return json(res, 200, { ok: true, rated: 0, message: 'This tournament does not use FAF ratings.' });
      }
      const fid = sess.fafId;
      // A light per-session cooldown: this hits the FAF API and the button is one click away.
      _checkRateSeen = _checkRateSeen || {};
      const key = fid + '|' + t.id;
      const last = _checkRateSeen[key] || 0;
      if (Date.now() - last < 4000) return bad(res, 'Just a moment \u2014 checking again so soon would hammer FAF. Try in a few seconds.');
      _checkRateSeen[key] = Date.now();

      const token = await fafValidToken(sess);
      if (!token) return json(res, 409, { error: 'Checking your rating needs your FAF login. Please log out and log back in (top-right), then try again.', needsRelogin: 1 });
      let probe;
      try {
        probe = (t.ratingType === 'rc')
          ? await fafRcProbe(fid, t.ratingDate, token)
          : await fafRatingProbe(fid, t.ratingType, t.ratingDate, token);
      } catch (e) { probe = null; }
      if (!probe || probe.rating == null) {
        const parts = (probe && (probe.attempts || Object.values(probe.boards || {}))) || [];
        const any200 = parts.some(a2 => a2.status === 200);
        return json(res, 200, {
          ok: true, rated: 1, rating: null,
          ratingType: t.ratingType, asOf: t.ratingDate || null,
          eligible: null,
          message: any200
            ? (t.ratingType === 'rc'
                ? 'FAF has no rated 2v2/3v3/4v4/Global games for your account as of this tournament\u2019s date, so no RC Rating can be worked out.'
                : 'FAF has no ' + t.ratingType + ' rating for your account as of this tournament\u2019s date \u2014 you may not have played ranked ' + t.ratingType + ' games by then.')
            : 'Could not reach FAF for your rating just now. Try again in a moment.'
        });
      }
      const rating = probe.rating;
      // Everything that would actually stop them, in the order the signup gate applies it.
      const hit = findEntryBan(t, fid);
      const invitedHere = (t.invites || []).some(i => i.fafId === fid);
      const already = (t.players || []).some(pl => pl.fafId === fid);
      const v = ratingLimitVerdict(t, rating, invitedHere);
      const capped = cappedRating(t, rating);
      return json(res, 200, {
        ok: true, rated: 1,
        rating: rating,
        capped: (capped !== rating) ? capped : null,
        ratingType: t.ratingType,
        asOf: t.ratingDate || null,
        min: t.minRating != null ? t.minRating : null,
        max: t.maxRating != null ? t.maxRating : null,
        exempt: !!invitedHere,
        alreadyIn: !!already,
        banned: hit ? banRefusalSelf(hit, t) : null,
        eligible: hit ? false : v.ok,
        message: hit ? banRefusalSelf(hit, t) : (v.ok ? '' : ratingLimitMessage(t, v))
      });
    }

    // Other players' ratings for this tournament (decision 75). Forming a team under a team rating
    // cap means knowing your teammates' ratings before they sign up, and FAF's site shows only
    // current ratings, not this tournament's board as of its date. FAF names or ids, several at a
    // time; for each, the rating this tournament would use, the value that counts for team sums
    // (its per-player cap applied), whether it is inside the rating range, and whether they are
    // already signed up (then the tournament's own number, and their team). Read-only, like
    // check_rating. It never says whether someone is banned or invited: that is between them and
    // the organizers. Uses the asker's own FAF token.
    if (sub === 'rating_lookup') {
      const sess = currentSession(req);
      if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF to look up ratings' });
      if (!t.ratingType || t.ratingType === 'none') return bad(res, 'This tournament does not use FAF ratings');
      if (t.status !== 'signup') return bad(res, 'Signups are closed');
      const raw = Array.isArray(b.names) ? b.names : String(b.names == null ? '' : b.names).split(/[\s,;]+/);
      const qs = [], seenQ = {};
      for (const x of raw) {
        const q = cleanName(String(x == null ? '' : x), 40);
        if (q && !seenQ[q.toLowerCase()]) { seenQ[q.toLowerCase()] = 1; qs.push(q); }
      }
      if (!qs.length) return bad(res, 'Enter a FAF name or FAF id');
      if (qs.length > LOOKUP_MAX) return bad(res, 'Up to ' + LOOKUP_MAX + ' players at a time');
      const token = await fafValidToken(sess);
      if (!token) return json(res, 409, { error: 'Looking up ratings needs your FAF login. Please log out and log back in (top-right), then try again.', needsRelogin: 1 });
      const limit = lookupBudget(sess.fafId, qs.length, Date.now());
      if (limit) return json(res, 429, { error: limit });
      const one = async q => {
        let found;
        try { found = await fafResolve(q, token); } catch (e) { found = { error: 'unreachable' }; }
        // messages of its own (the shared fafNotFound / fafResolve ones are worded for the organizers' boxes)
        if (found && found.error) return { q, error: 'FAF did not answer for ' + q + ' just now. Try again in a moment.' };
        if (!found) return { q, error: /^\d+$/.test(q) ? 'No FAF account with id ' + q + '.' : 'No FAF player named "' + q + '" (names are exact).' };
        const out = { q, fafId: found.fafId, name: found.name, you: String(found.fafId) === String(sess.fafId) ? 1 : 0, signedUp: 0, team: null };
        // signed up (not a request still waiting, which only organizers see): the tournament's own
        // number, the one its team sums use
        const pl = (t.players || []).find(x => x.fafId && String(x.fafId) === String(found.fafId) && !x.pending);
        if (pl) {
          out.signedUp = 1;
          out.rating = pl.ratingActual != null ? pl.ratingActual : (pl.rating != null ? pl.rating : null);
          out.counted = pl.rating != null ? pl.rating : null;
          const tm = pl.teamId ? teamById(t, pl.teamId) : null;
          out.team = tm ? tm.name : ((t.formation === 'premade' && pl.teamName) ? pl.teamName : null);
          return out;
        }
        // as check_rating asks it: no rating because FAF has none for them, or because FAF did not answer
        let probe;
        try {
          probe = t.ratingType === 'rc' ? await fafRcProbe(found.fafId, t.ratingDate, token)
            : await fafRatingProbe(found.fafId, t.ratingType, t.ratingDate, token);
        } catch (e) { probe = null; }
        if (!probe || probe.rating == null) {
          const parts = (probe && (probe.attempts || Object.values(probe.boards || {}))) || [];
          if (!parts.some(a => a.status === 200)) return Object.assign(out, { error: 'Could not reach FAF for ' + found.name + "'s rating just now. Try again in a moment." });
        }
        out.rating = probe.rating == null ? null : probe.rating;
        out.counted = cappedRating(t, out.rating);
        const v = ratingLimitVerdict(t, out.rating, false);
        out.fits = out.rating == null ? null : (v.ok ? 'ok' : v.why);
        return out;
      };
      // three at a time: FAF answers each in a fraction of a second, and this keeps a full batch quick
      const results = new Array(qs.length);
      let next = 0;
      await Promise.all([0, 1, 2].map(async () => { while (next < qs.length) { const i = next++; results[i] = await one(qs[i]); } }));
      return json(res, 200, {
        ok: true, ratingType: t.ratingType, asOf: t.ratingDate || null,
        min: t.minRating != null ? t.minRating : null, max: t.maxRating != null ? t.maxRating : null,
        ratingCap: t.ratingCap != null ? t.ratingCap : null, teamCap: t.maxTeamRating != null ? t.maxTeamRating : null,
        results
      });
    }

    if (sub === 'signup_team') {
      if (FAF_OAUTH_ON) return bad(res, 'Whole-team registration is off. Each player signs up individually with their own FAF account, then teams are formed on the Teams tab.');
      if (t.status !== 'signup') return bad(res, 'Signups are closed');
      if (t.formation !== 'premade' || t.teamSize < 2) return bad(res, 'This tournament uses solo signups');
      const teamName = cleanName(b.teamName, 30);
      if (!teamName) return bad(res, 'Team name required');
      if (t.maxTeams > 0) {
        const names = {};
        for (const p of t.players) if (p.teamName) names[p.teamName.toLowerCase()] = 1;
        if (Object.keys(names).length >= t.maxTeams) return bad(res, 'The tournament is full (' + t.maxTeams + ' teams)');
      }
      if (t.players.some(p => (p.teamName || '').toLowerCase() === teamName.toLowerCase())) {
        return bad(res, 'A team named "' + teamName + '" already exists \u2014 pick a different name');
      }
      const arr = Array.isArray(b.players) ? b.players : [];
      if (arr.length !== t.teamSize) return bad(res, 'Enter all ' + t.teamSize + ' players');
      const seen = {};
      const cleaned = [];
      for (const it of arr) {
        const pname = cleanName(it && it.name, 30);
        if (!pname) return bad(res, 'Every player needs a name');
        const low = pname.toLowerCase();
        if (seen[low]) return bad(res, 'Duplicate player in your list: ' + pname);
        seen[low] = 1;
        if (t.players.some(p => p.name.toLowerCase() === low)) return bad(res, pname + ' is already signed up in another team');
        const rating = parseInt(it && it.rating, 10);
        if (!(rating >= 0 && rating <= 4000)) return bad(res, 'Enter a rating (0\u20134000) for ' + pname);
        cleaned.push({ name: pname, rating });
      }
      for (const it of cleaned) {
        const ip = { id: 'p' + uid(4), name: it.name, rating: it.rating, ratingActual: it.rating, teamName, teamId: null, signedAt: now() };
        applyRatingCap(t, ip);
        t.players.push(ip);
      }
      tlog(t, req, b.admin, 'registered team ' + cleanName(b.teamName, 30));
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Premade: a signed-up player sets or changes their team name while signups are open.
    // Entering the same name as someone else is how teammates group up, so matching an
    // existing name is deliberate and allowed. Empty clears it (player becomes a sub).
    if (sub === 'set_team_name') {
      if (t.formation !== 'premade' || t.teamSize < 2) return bad(res, 'This tournament does not use team names');
      if (t.status !== 'signup') return bad(res, 'Signups are closed \u2014 ask the organizer to move players instead');
      let p = null;
      if (b.playerId !== undefined) {
        if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
        p = playerById(t, b.playerId);
        if (!p) return bad(res, 'Player not found');
      } else {
        const sess = currentSession(req);
        if (sess) p = t.players.find(x => x.fafId === sess.fafId);
        if (!p) return bad(res, 'Sign up first, then set your team name');
      }
      p.teamName = cleanName(b.teamName, 30) || '';
      tlog(t, req, b.admin, (b.playerId !== undefined ? 'set team name of ' + p.name : p.name + ' set their team name') + (p.teamName ? ' to "' + p.teamName + '"' : ' to none (substitute)'));
      saveDB();
      return json(res, 200, { ok: true, teamName: p.teamName });
    }

    if (sub === 'remove') {
      const p0 = playerById(t, b.playerId);
      // a player may withdraw themselves (by FAF id) while signups are open; organizers can remove anyone
      const sess = currentSession(req);
      const selfWithdraw = p0 && sess && p0.fafId && p0.fafId === sess.fafId && t.status === 'signup';
      if (!selfWithdraw && !canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const p = p0;
      if (!p) return json(res, 200, { ok: true });
      tlog(t, req, b.admin, selfWithdraw ? p.name + ' withdrew' : 'removed player ' + p.name);
      if (t.status === 'signup') {
        if (t.formation === 'premade' && t.teamSize > 1 && p.teamName) {
          const key = p.teamName.toLowerCase();
          t.players = t.players.filter(x => (x.teamName || '').toLowerCase() !== key);
        } else {
          t.players = t.players.filter(x => x.id !== b.playerId);
        }
        // Open-teams cleanup: a withdrawing player must be pulled out of any team they were on,
        // or the team keeps a ghost slot (shows 2/2 with one real member and nobody can join).
        if (Array.isArray(t.teams)) {
          for (const tm of t.teams) {
            const was = tm.playerIds.length;
            tm.playerIds = tm.playerIds.filter(pid => pid !== p.id);
            if (tm.invites) tm.invites = tm.invites.filter(iv => iv.playerId !== p.id);
            if (tm.joinRequests) tm.joinRequests = tm.joinRequests.filter(r => r.playerId !== p.id);
            if (tm.playerIds.length !== was) {
              if (!tm.playerIds.length) {
                // team is now empty — remove it entirely
                tm._remove = true;
              } else if (tm.captainId === p.id) {
                // captain left — hand the armband to the next remaining member
                tm.captainId = tm.playerIds[0];
              }
            }
          }
          t.teams = t.teams.filter(tm => !tm._remove);
        }
      } else if ((t.status === 'draft' || t.status === 'drafted') && !p.teamId) {
        // resignation of an undrafted player mid-draft
        t.players = t.players.filter(x => x.id !== p.id);
        t.subs = (t.subs || []).filter(pid => pid !== p.id);
        // in a captain vote (decision 74): their vote goes, so do the votes for them, and a
        // captain already elected frees the place for another round
        if (t.capVotes) noteVoteEvents(t, CAPVOTE.playerRemoved(t, p.id, Date.now()));
        // in a bounty auction (decision 103): put up for bidding, they are taken back unsold
        if (t.draft && t.draft.auction) noteAuctionEvents(t, AUCTION.playerRemoved(t, p.id, Date.now()), { [p.id]: p.name });
        if (t.status === 'draft' && t.draft && !t.draft.done) {
          // if fewer players remain than scheduled picks, trim the tail of the pick order
          // (only players the draft can take count: not those the check-in left out)
          const available = t.players.filter(draftable).length;
          const remaining = t.draft.order.length - t.draft.current;
          if (remaining > available) t.draft.order.length = t.draft.current + available;
          const divBefore = t.draft.division || 0;
          finishDraftIfDone(t);
          noteDraftChain(t, divBefore);
          sweepCapVote(t);
        }
      } else {
        return bad(res, 'Players already on a team can\u2019t be removed \u2014 use Edit to substitute them instead');
      }
      clearJoinRequests(p.id);
      saveDB();
      return json(res, 200, { ok: true });
    }

    // edit player (admin, any time) — this is also the substitution mechanism:
    // rename the dropped player to the sub's FAF name and fix the rating
    // ===== open-team management (formation === 'open') =====
    // helper checks live here so they can reference the request session
    if (['create_team', 'join_team', 'leave_team', 'disband_team', 'move_player', 'set_captain', 'checkin_team', 'org_create_team', 'request_join', 'respond_join', 'cancel_join', 'invite_to_team', 'cancel_invite', 'respond_invite'].indexOf(sub) >= 0) {
      if (t.formation !== 'open') return bad(res, 'This tournament does not use open team signups');
      if (t.status !== 'signup') return bad(res, 'Teams are locked once the tournament starts');
    }

    // the player acting (their own signed-up record), by FAF identity or explicit id for organizers
    function actingPlayer(reqBody) {
      const sess = currentSession(req);
      if (sess && sess.fafId) {
        const mine = t.players.find(p => p.fafId === sess.fafId);
        if (mine) return mine;
      }
      // A raw playerId is only trusted pre-go-live (no FAF login) or from an organizer.
      // Without this check anyone could act as any player just by sending their id.
      if (reqBody && reqBody.playerId && (!FAF_OAUTH_ON || canOrganize(t, req, reqBody))) return playerById(t, reqBody.playerId);
      return null;
    }

    // A signup request not accepted yet is not a player yet (decision 127): such a player was able to
    // make or join a team, and when the signups closed (which drops the requests) their team stayed
    // in, with players who were no longer there.
    const PENDING_SELF = 'Your signup has not been accepted yet: an organizer has to accept it first';
    const pendingOther = p => p.name + '\u2019s signup has not been accepted yet: accept it on the Players tab first';

    // drop a player's pending join requests everywhere (they got a team, withdrew, or were removed)
    function clearJoinRequests(playerId) {
      (t.teams || []).forEach(tm => { if (tm.joinRequests) tm.joinRequests = tm.joinRequests.filter(r => r.playerId !== playerId); if (tm.invites) tm.invites = tm.invites.filter(iv => iv.playerId !== playerId); });
    }

    if (sub === 'create_team') {
      const me = actingPlayer(b);
      if (!me) return json(res, 401, { error: 'Sign up first, then create a team' });
      if (me.pending) return bad(res, PENDING_SELF);
      if (me.teamId) return bad(res, 'Leave your current team first');
      const name = cleanName(b.name, 30);
      if (!name) return bad(res, 'Team name required');
      if (t.teams.some(x => (x.name || '').toLowerCase() === name.toLowerCase())) return bad(res, 'That team name is taken');
      // No hard cap here: teams beyond maxTeams are allowed and become the waiting list.
      // maxTeams caps PARTICIPANTS, resolved at launch (see finalizeOpenTeams).
      const team = { id: 't' + uid(4), name, seed: 0, captainId: me.id, playerIds: [me.id], captainToken: uid(10), eliminated: false, out: null, createdAt: now(), checkedIn: false };
      t.teams.push(team);
      me.teamId = team.id;
      clearJoinRequests(me.id);
      tlog(t, req, b.admin, me.name + ' created team "' + name + '"');
      saveDB();
      return json(res, 200, { ok: true, teamId: team.id });
    }

    if (sub === 'checkin_team') {
      // Any member of a full team can check it in (the captain may be running late).
      // Organizers can check in / un-check any team by id.
      const organizer = canOrganize(t, req, b);
      let team;
      if (organizer && b.teamId) team = teamById(t, b.teamId);
      else {
        const me = actingPlayer(b);
        if (!me || !me.teamId) return json(res, 401, { error: 'Join a team first' });
        team = teamById(t, me.teamId);
      }
      if (!team) return bad(res, 'Team not found');
      if (team.playerIds.length < t.teamSize) return bad(res, 'Only a full team can check in');
      // Check-in is for the day of the event. Trying earlier is the common confusion, so say
      // exactly when it opens rather than just refusing. Organizers can always check a team in.
      if (!canOrganize(t, req, b)) {
        const gate = checkInOpensAt(t);
        if (gate && Date.now() < gate) {
          return bad(res, 'Check-in opens on the day of the tournament (' + new Date(gate).toISOString().slice(0, 10) + ' UTC). Come back then \u2014 your signup is safe until it opens.');
        }
      }
      team.checkedIn = (b.value === undefined) ? true : !!b.value;
      team.checkedInAt = team.checkedIn ? now() : null;
      tlog(t, req, b.admin, (team.checkedIn ? 'checked in' : 'un-checked') + ' team "' + team.name + '"');
      saveDB();
      return json(res, 200, { ok: true, checkedIn: team.checkedIn });
    }

    // The ready check for single players: a solo field (1v1, solo FFA; decision 53) and a captains
    // draft (decision 54). A player checks themselves in, an organizer checks in or un-checks
    // anyone. Only with a check-in deadline set, and only while signups are open - locking the
    // entrants (lib/teams formTeamsGrouped) or starting the draft (start_draft) is what applies it.
    if (sub === 'checkin_player') {
      if (t.formation !== 'solo' && t.formation !== 'draft') return bad(res, t.formation === 'open' ? 'Teams check in on the Teams tab' : 'This tournament has no player check-in');
      const organizer = canOrganize(t, req, b);
      // A draft under way: the check-in was applied when it started. A player it left out who turns
      // up late can still be let in by an organizer: back into the pool, for the picks still to come.
      if (t.formation === 'draft' && t.status === 'draft') {
        const lp = (organizer && b.playerId) ? playerById(t, b.playerId) : actingPlayer(b);
        if (!organizer) return bad(res, (lp && lp.noShow) ? 'The draft has started without you. An organizer can still put you in the player pool.' : 'The draft has already started');
        if (!lp) return bad(res, 'Player not found');
        if (lp.pending) return bad(res, 'The signup of ' + lp.name + ' was never approved');
        if (!lp.noShow || lp.teamId) return bad(res, lp.name + ' is already in the draft');
        if (b.value !== undefined && !b.value) return bad(res, 'The draft has already started');
        delete lp.noShow;
        lp.checkedIn = true;
        lp.checkedInAt = now();
        tlog(t, req, b.admin, 'checked in ' + lp.name + ' late (back in the draft pool)');
        saveDB();
        return json(res, 200, { ok: true, checkedIn: 1 });
      }
      if (!t.checkInDeadline) return bad(res, 'This tournament has no check-in');
      if (t.status !== 'signup') return bad(res, t.formation === 'draft' ? 'The draft has already started' : 'The entrants are already locked');
      const p = (organizer && b.playerId) ? playerById(t, b.playerId) : actingPlayer(b);
      if (!p) return json(res, 401, { error: 'Sign up first' });
      if (p.pending) return bad(res, organizer ? 'Accept the signup request first' : 'Your signup has not been approved yet');
      // Same rule as the teams': check-in is for the day of the event, and saying when beats refusing.
      if (!organizer) {
        const gate = checkInOpensAt(t);
        if (gate && Date.now() < gate) {
          return bad(res, 'Check-in opens on the day of the tournament (' + new Date(gate).toISOString().slice(0, 10) + ' UTC). Come back then - your signup is safe until it opens.');
        }
      }
      const on = (b.value === undefined) ? true : !!b.value;
      p.checkedIn = on;
      p.checkedInAt = on ? now() : null;
      const self = (() => { const s = currentSession(req); return !!(s && p.fafId && s.fafId === p.fafId); })();
      tlog(t, req, b.admin, (on ? 'checked in' : 'un-checked') + (self ? '' : ' ' + p.name));
      saveDB();
      return json(res, 200, { ok: true, checkedIn: on ? 1 : 0 });
    }

    if (sub === 'org_create_team') {
      // Organizer manually forms a team around an unteamed player (they become captain).
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const p = playerById(t, b.playerId);
      if (!p) return bad(res, 'Player not found');
      if (p.teamId) return bad(res, 'That player is already on a team');
      if (p.pending) return bad(res, pendingOther(p));
      const name = cleanName(b.name, 30) || (p.name + "'s team");
      if (t.teams.some(x => (x.name || '').toLowerCase() === name.toLowerCase())) return bad(res, 'That team name is taken');
      const team = { id: 't' + uid(4), name, seed: 0, captainId: p.id, playerIds: [p.id], captainToken: uid(10), eliminated: false, out: null, createdAt: now(), checkedIn: false };
      t.teams.push(team);
      p.teamId = team.id;
      clearJoinRequests(p.id);
      saveDB();
      return json(res, 200, { ok: true, teamId: team.id });
    }

    if (sub === 'join_team') {
      // Instant self-join is gone: players request, the captain approves.
      return bad(res, 'Send a join request — the team captain approves it.');
    }

    // Would adding this player push the team past the max combined rating? Returns the
    // offending numbers or null. Only meaningful when maxTeamRating is set.
    const teamCapViolation = (team, joiner) => {
      if (t.maxTeamRating == null || !joiner || joiner.rating == null) return null;
      const cur = team.playerIds.reduce((sum, pid) => {
        const m = playerById(t, pid);
        return sum + ((m && m.rating) || 0);
      }, 0);
      if (cur + joiner.rating > t.maxTeamRating) return { cur, would: cur + joiner.rating, cap: t.maxTeamRating };
      return null;
    };

    if (sub === 'request_join') {
      const me = actingPlayer(b);
      if (!me) return json(res, 401, { error: 'Sign up first' });
      if (me.pending) return bad(res, PENDING_SELF);
      if (me.teamId) return bad(res, 'Leave your current team first');
      const team = teamById(t, b.teamId);
      if (!team) return bad(res, 'Team not found');
      if (team.playerIds.length >= t.teamSize) return bad(res, 'That team is full');
      const cap = teamCapViolation(team, me);
      if (cap) return bad(res, 'You can\u2019t join this team: its combined rating would become ' + cap.would + ', over the maximum of ' + cap.cap + ' (currently ' + cap.cur + ').');
      team.joinRequests = team.joinRequests || [];
      if (team.joinRequests.some(r => r.playerId === me.id)) return json(res, 200, { ok: true, already: 1 });
      team.joinRequests.push({ playerId: me.id, name: me.name, at: now() });
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'cancel_join') {
      const me = actingPlayer(b);
      if (!me) return json(res, 401, { error: 'Sign up first' });
      const team = teamById(t, b.teamId);
      if (!team) return bad(res, 'Team not found');
      team.joinRequests = (team.joinRequests || []).filter(r => r.playerId !== me.id);
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'respond_join') {
      const team = teamById(t, b.teamId);
      if (!team) return bad(res, 'Team not found');
      const me = actingPlayer(b);
      const isCap = !!(me && team.captainId === me.id);
      if (!isCap && !canOrganize(t, req, b)) return json(res, 403, { error: 'Only the team captain or an organizer can respond to join requests' });
      team.joinRequests = team.joinRequests || [];
      const idx = team.joinRequests.findIndex(r => r.playerId === b.playerId);
      if (idx < 0) return bad(res, 'That request is no longer pending');
      const jr = team.joinRequests.splice(idx, 1)[0];
      if (b.accept) {
        const p = playerById(t, jr.playerId);
        if (!p) return bad(res, 'That player is no longer signed up');
        if (p.pending) { team.joinRequests.splice(idx, 0, jr); return bad(res, pendingOther(p)); }
        if (p.teamId) return bad(res, 'That player already joined another team');
        if (team.playerIds.length >= t.teamSize) return bad(res, 'Your team is already full');
        // captains are bound by the team rating cap; organizers may override it
        if (!canOrganize(t, req, b)) {
          const cap = teamCapViolation(team, p);
          if (cap) return bad(res, 'Accepting would put the team\u2019s combined rating at ' + cap.would + ', over the maximum of ' + cap.cap + '.');
        }
        team.playerIds.push(p.id);
        p.teamId = team.id;
        // once they're on a team, drop their pending requests everywhere
        t.teams.forEach(tm => { if (tm.joinRequests) tm.joinRequests = tm.joinRequests.filter(r => r.playerId !== p.id); });
        tlog(t, req, b.admin, p.name + ' joined team "' + team.name + '" (accepted)');
      } else {
        const pd = playerById(t, jr.playerId);
        tlog(t, req, b.admin, 'declined join request of ' + (pd ? pd.name : '?') + ' for team "' + team.name + '"');
      }
      saveDB();
      return json(res, 200, { ok: true });
    }

    // ---- captain-initiated invites (mirror of join requests, other direction) ----
    if (sub === 'invite_to_team') {
      const team = teamById(t, b.teamId);
      if (!team) return bad(res, 'Team not found');
      const me = actingPlayer(b);
      const isCap = !!(me && team.captainId === me.id);
      if (!isCap && !canOrganize(t, req, b)) return json(res, 403, { error: 'Only the team captain or an organizer can invite players' });
      const target = playerById(t, b.playerId);
      if (!target) return bad(res, 'Player not found');
      if (target.teamId) return bad(res, 'That player is already on a team');
      if (target.pending) return bad(res, pendingOther(target));
      if (team.playerIds.length >= t.teamSize) return bad(res, 'Your team is already full');
      team.invites = team.invites || [];
      if (team.invites.some(iv => iv.playerId === target.id)) return json(res, 200, { ok: true, already: 1 });
      team.invites.push({ playerId: target.id, name: target.name, at: now() });
      tlog(t, req, b.admin, 'invited ' + target.name + ' to team "' + team.name + '"');
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'cancel_invite') {
      const team = teamById(t, b.teamId);
      if (!team) return bad(res, 'Team not found');
      const me = actingPlayer(b);
      const isCap = !!(me && team.captainId === me.id);
      if (!isCap && !canOrganize(t, req, b)) return json(res, 403, { error: 'Only the captain or an organizer can cancel an invite' });
      team.invites = (team.invites || []).filter(iv => iv.playerId !== b.playerId);
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'respond_invite') {
      // the invited player accepts or declines
      const me = actingPlayer(b);
      if (!me) return json(res, 401, { error: 'Sign up first' });
      const team = teamById(t, b.teamId);
      if (!team) return bad(res, 'Team not found');
      team.invites = team.invites || [];
      const idx = team.invites.findIndex(iv => iv.playerId === me.id);
      if (idx < 0) return bad(res, 'That invite is no longer available');
      team.invites.splice(idx, 1);
      if (b.accept) {
        if (me.pending) { team.invites.splice(idx, 0, { playerId: me.id, name: me.name, at: now() }); return bad(res, PENDING_SELF); }
        if (me.teamId) return bad(res, 'Leave your current team first');
        if (team.playerIds.length >= t.teamSize) return bad(res, 'That team is now full');
        const cap = teamCapViolation(team, me);
        if (cap) return bad(res, 'You can\u2019t join: the team\u2019s combined rating would become ' + cap.would + ', over the maximum of ' + cap.cap + '.');
        team.playerIds.push(me.id);
        me.teamId = team.id;
        // clear this player's other pending requests and invites
        t.teams.forEach(tm => {
          if (tm.joinRequests) tm.joinRequests = tm.joinRequests.filter(r => r.playerId !== me.id);
          if (tm.invites) tm.invites = tm.invites.filter(iv => iv.playerId !== me.id);
        });
        tlog(t, req, b.admin, me.name + ' joined team "' + team.name + '" (invite accepted)');
      } else {
        tlog(t, req, b.admin, me.name + ' declined the invite to team "' + team.name + '"');
      }
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'leave_team') {
      // a player leaves their own team; an organizer may remove a specified player
      const organizer = canOrganize(t, req, b);
      let target = actingPlayer(b);
      if (organizer && b.targetPlayerId) target = playerById(t, b.targetPlayerId);
      if (!target) return json(res, 401, { error: 'Not signed in' });
      const team = teamById(t, target.teamId);
      if (!team) return bad(res, 'You are not on a team');
      // remove the player
      team.playerIds = team.playerIds.filter(id => id !== target.id);
      target.teamId = null;
      if (team.playerIds.length === 0) {
        // last member left -> team dissolves
        t.teams = t.teams.filter(x => x.id !== team.id);
      } else if (team.captainId === target.id) {
        // captain left -> pass captaincy to the next member; team survives
        team.captainId = team.playerIds[0];
      }
      tlog(t, req, b.admin, (organizer && b.targetPlayerId ? 'removed ' + target.name + ' from' : target.name + ' left') + ' team "' + team.name + '"');
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'disband_team') {
      const organizer = canOrganize(t, req, b);
      const team = teamById(t, b.teamId);
      if (!team) return bad(res, 'Team not found');
      // only the captain or an organizer can disband
      const me = actingPlayer(b);
      const isCap = me && team.captainId === me.id;
      if (!isCap && !organizer) return json(res, 403, { error: 'Only the team captain or organizer can disband' });
      for (const pid of team.playerIds) { const p = playerById(t, pid); if (p) p.teamId = null; }
      t.teams = t.teams.filter(x => x.id !== team.id);
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'rename_team') {
      const team = teamById(t, b.teamId);
      if (!team) return bad(res, 'Team not found');
      const name = cleanName(b.name, 30);
      if (!name) return bad(res, 'Team name required');
      if (t.teams.some(x => x.id !== team.id && (x.name || '').toLowerCase() === name.toLowerCase())) return bad(res, 'That team name is taken');

      const organizer = canOrganize(t, req, b);   // site admin or organizer
      const me = actingPlayer(b);
      const isCap = !!(me && team.captainId === me.id);

      if (organizer) {
        // organizers and site admins can always rename any team, as often as needed.
        team.name = name;
        audit(req, 'team_renamed', { tournamentId: t.id, tournamentName: t.name, token: b.token || b.admin, detail: 'organizer renamed team ' + team.id + ' \u2192 ' + name });
      } else if (isCap) {
        // captains get a single rename, and only in team games (more than one player per team).
        if (!(t.teamSize > 1)) return json(res, 403, { error: 'Only an organizer can rename in this tournament' });
        if (team.captainRenamed) return bad(res, 'You have already used your one team rename \u2014 ask an organizer for any further change');
        team.name = name;
        team.captainRenamed = true;
        audit(req, 'team_renamed', { tournamentId: t.id, tournamentName: t.name, detail: 'captain renamed team ' + team.id + ' \u2192 ' + name });
      } else {
        return json(res, 403, { error: 'Only the team captain or an organizer can rename this team' });
      }
      saveDB();
      return json(res, 200, { ok: true });
    }

    // organizer: move a player to a specific team (with space) or to the pool (teamId=null)
    if (sub === 'move_player') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const p = playerById(t, b.playerId);
      if (!p) return bad(res, 'Player not found');
      if (b.teamId && p.pending) return bad(res, pendingOther(p));
      // remove from current team first
      if (p.teamId) {
        const cur = teamById(t, p.teamId);
        if (cur) {
          cur.playerIds = cur.playerIds.filter(id => id !== p.id);
          if (cur.playerIds.length === 0) t.teams = t.teams.filter(x => x.id !== cur.id);
          else if (cur.captainId === p.id) cur.captainId = cur.playerIds[0];
        }
        p.teamId = null;
      }
      if (b.teamId) {
        const dest = teamById(t, b.teamId);
        if (!dest) return bad(res, 'Destination team not found');
        if (dest.playerIds.length >= t.teamSize) return bad(res, 'That team is full');
        dest.playerIds.push(p.id);
        p.teamId = dest.id;
        clearJoinRequests(p.id);
        tlog(t, req, b.admin, 'moved ' + p.name + ' to team "' + dest.name + '"');
      } else {
        tlog(t, req, b.admin, 'moved ' + p.name + ' out of their team (to the pool)');
      }
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Hand the captaincy to another member of the team. An organizer may do this for any team;
    // the current captain may do it for their own. This is a real transfer, not a label: captain
    // rights are looked up from team.captainId everywhere (drafting, invites, veto actions, score
    // reporting, the captains chat room), so they all follow immediately.
    if (sub === 'set_captain') {
      const team = teamById(t, b.teamId);
      if (!team) return bad(res, 'Team not found');
      const organizer = canOrganize(t, req, b);
      // Resolve the ACTING player from the session only. Passing `b` here would let
      // actingPlayer fall back to b.playerId, which in this action is the incoming captain.
      const me = actingPlayer({});
      const isCap = !!(me && team.captainId === me.id);
      if (!organizer && !isCap) return json(res, 403, { error: 'Only the current captain or an organizer can hand over the captaincy' });
      if (t.status !== 'signup' && !organizer) return bad(res, 'The bracket has started \u2014 ask an organizer to change the captain');
      if (team.playerIds.indexOf(b.playerId) < 0) return bad(res, 'That player is not on this team');
      if (team.captainId === b.playerId) return bad(res, 'They are already the captain');
      const nextCap = playerById(t, b.playerId);
      const prevCap = team.captainId ? playerById(t, team.captainId) : null;
      team.captainId = b.playerId;
      saveDB();
      tlog(t, req, b.admin, 'made ' + ((nextCap && nextCap.name) || b.playerId) + ' captain of "' + team.name + '"'
        + (prevCap ? ' (was ' + prevCap.name + ')' : ''));
      return json(res, 200, { ok: true, captainId: team.captainId });
    }

    // Manual matchup override: put a specific team (or BYE/empty) into a match slot.
    // Only allowed on a match that hasn't been played yet, to fix seeding/placement edge cases.
    if (sub === 'set_match_team') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const m = matchById(t, b.matchId);
      if (!m) return bad(res, 'Match not found');
      if (m.status === 'done') return bad(res, 'That match is already played');
      if (m.bracket === 'ffa') return bad(res, 'Use the FFA controls for FFA lobbies');
      const slot = (parseInt(b.slot, 10) === 2) ? 2 : 1;
      let val = null;
      if (b.teamId === 'BYE') val = 'BYE';
      else if (b.teamId) { const tm = teamById(t, b.teamId); if (!tm) return bad(res, 'Team not found'); val = tm.id; }
      // set the slot directly and re-evaluate readiness
      m.status = 'waiting'; m.winner = null; m.loser = null;
      if (slot === 1) m.team1 = val; else m.team2 = val;
      // if both slots decided, mark ready (or bye)
      const other = slot === 1 ? m.team2 : m.team1;
      if (val !== null && other !== null) evaluate(t, m);
      saveDB();
      return json(res, 200, { ok: true });
    }

    // ===== a team withdrawn from a Swiss (decision 94) =====
    // "Is there a way in swiss to mark a team as forfeit because they didnt show up?" It plays no
    // more rounds: its match still open is a forfeit win for the opponent, the pairing leaves it out
    // from then on (fast pairing too), and its results stay, at the bottom of the table, marked. It is
    // never a finalist, a champion or in the playoffs. There is no way back.
    if (sub === 'swiss_withdraw') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.bracketType !== 'swiss' || t.competition !== 'team' || t.status !== 'running') return bad(res, 'Only a team in a running Swiss can be withdrawn');
      const tm = teamById(t, b.teamId);
      if (!tm) return bad(res, 'Team not found');
      if (tm.withdrawn) return bad(res, tm.name + ' has already withdrawn');
      const v = divisionsOn(t) ? swissDivisionView(t, tm.division || 0) : t;
      if (!(v.matches || []).some(m => m.bracket === 'sw')) return bad(res, 'The Swiss has not started');
      if (swissStageDone(v) || v.matches.some(m => m.bracket !== 'sw')) {
        return bad(res, 'The Swiss is over for ' + tm.name + '. A match after it is settled on the match: Report, then mark it as a forfeit.');
      }
      const open = t.matches.filter(m => m.bracket === 'sw' && (m.team1 === tm.id || m.team2 === tm.id)
        && (m.status === 'ready' || m.status === 'live' || m.status === 'waiting') && m.team1 && m.team2 && m.team1 !== 'BYE' && m.team2 !== 'BYE');
      tm.withdrawn = { at: Date.now(), by: actorOf(req, b.admin).name, round: 0 };
      // fast pairing: a bye of a round under way that no longer needs one goes back, its team plays
      const back = swissTakeBackByes(t).map(m => tTeamName(t, m.team1 !== 'BYE' ? m.team1 : m.team2) + ' (round ' + m.round + ')');
      const won = [];
      for (const m of open) {
        const opp = m.team1 === tm.id ? m.team2 : m.team1;
        const maxW = Math.ceil(m.bo / 2);
        m.forfeit = tm.id;
        m.pendingReport = null;
        won.push(tTeamName(t, opp) + ' (round ' + m.round + ')');
        // the pairing runs from here, with the team already out of it
        finalizeMatch(t, m, m.team1 === tm.id ? -1 : maxW, m.team1 === tm.id ? maxW : -1, opp);
      }
      if (!open.length || back.length) swissMoveOn(t);
      const rec = swissRecord(t)[tm.id];
      tm.withdrawn.round = rec ? rec.played : 0;
      audit(req, 'team_withdrawn', { tournamentId: t.id, tournamentName: t.name, token: b.admin,
        detail: tm.name + ' withdrew from the Swiss after round ' + tm.withdrawn.round + (won.length ? '; a win by forfeit for ' + won.join(', ') : '')
          + (back.length ? '; the bye of ' + back.join(', ') + ' was no longer needed and was taken back' : '') + '. It plays no more rounds.' });
      PRED.stampLocks(t, PRED_CTX);
      saveDB();
      return json(res, 200, { ok: true, forfeits: won.length });
    }

    // ---- a player in the playoffs of a Swiss replaced by one knocked out in the Swiss (decision 114) ----
    // Legend of the Stars: "I might need a feature where I can replace a player in the playoffs from
    // a player who already got knocked out in swiss" (a finalist fell ill). The one coming in takes
    // the other's place, playoff seed and next match; both keep their own Swiss record. The one
    // replaced leaves the playoffs, shown as replaced at that round, and their played playoff
    // matches stay as they were. Only while that match has not started; its map and faction vetoes
    // start again. Someone replaced can be brought back the same way.
    if (sub === 'playoff_replace') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.bracketType !== 'swiss' || t.status !== 'running') return bad(res, 'Only the playoffs of a running Swiss stage');
      const out = teamById(t, String(b.teamId || ''));
      const inn = teamById(t, String(b.replacementId || ''));
      if (!out || !inn) return bad(res, 'Pick who is replaced and who comes in');
      if (out.id === inn.id) return bad(res, 'Pick someone else to come in');
      const sc = playoffScopes(t).find(x => { const c = stageTwoCfg(x.v); return c && c.built && (c.field || []).indexOf(out.id) >= 0; });
      if (!sc) return bad(res, out.name + ' is not in the playoffs');
      const s2 = stageTwoCfg(sc.v);
      if (out.eliminated || out.playoffReplacedBy) return bad(res, out.name + ' is already out of the playoffs');
      const pms = playoffMatches(sc.v);
      const openOf = id => pms.find(m => m.status !== 'done' && m.status !== 'bye' && (m.team1 === id || m.team2 === id));
      const cur = openOf(out.id);
      if (!cur) return bad(res, out.name + ' has no playoff match left to play');
      if (cur.status === 'live' || (Array.isArray(cur.games) && cur.games.length) || cur.pendingReport) {
        return bad(res, out.name + '\u2019s match has started. Enter its result first, then replace them for the next one.');
      }
      if ((inn.division || 0) !== (out.division || 0)) return bad(res, 'Pick someone from the same division');
      const wasIn = (s2.field || []).indexOf(inn.id) >= 0;
      if (openOf(inn.id)) return bad(res, inn.name + ' is in the playoffs');
      if (wasIn && !inn.playoffReplacedBy) return bad(res, inn.name + ' already played in the playoffs');
      // the match, its vetoes started again for the one coming in
      if (cur.team1 === out.id) cur.team1 = inn.id;
      if (cur.team2 === out.id) cur.team2 = inn.id;
      cur.veto = null;
      cur.fveto = null;
      initMatchVetoes(t, cur);
      inn.stage2Seed = out.stage2Seed;
      inn.eliminated = false;
      inn.out = null;
      delete inn.playoffReplacedBy;
      out.eliminated = true;
      out.out = { bracket: cur.bracket, round: cur.round, replaced: 1 };
      out.playoffReplacedBy = inn.id;
      if (!wasIn) s2.field.push(inn.id);
      const opp = cur.team1 === inn.id ? cur.team2 : cur.team1;
      tlog(t, req, b.admin, 'replaced ' + out.name + ' with ' + inn.name + ' in the playoffs' + (opp ? ' (their next match is against ' + tTeamName(t, opp) + ')' : ''));
      audit(req, 'playoff_replaced', { tournamentId: t.id, tournamentName: t.name, token: b.admin, detail: out.name + ' replaced by ' + inn.name + ' in the playoffs' });
      PRED.stampLocks(t, PRED_CTX);
      saveDB();
      return json(res, 200, { ok: true, match: cur.id });
    }

    // ===== opponent picking =====
    // A picker acts for their own team; an organizer may act for anyone (someone is asleep, or
    // asked in Discord). Every pick is logged with who actually made it.
    if (sub === 'pick_opponent') {
      const ph = PICKS.pickPhaseOf(t);
      if (!ph) return bad(res, 'This tournament is not picking opponents');
      if (sweepPicks(t)) saveDB();
      if (ph.status !== 'open') return bad(res, 'Every opponent has already been chosen');
      const turn = PICKS.currentPicker(t);
      if (!turn) return bad(res, 'Every opponent has already been chosen');
      const isOrg = canOrganize(t, req, b);
      const mine = teamsIManage(t, req, b.admin);
      if (!isOrg && mine.indexOf(turn) < 0) {
        const tm = teamById(t, turn);
        return json(res, 403, { error: 'It is ' + ((tm && tm.name) || 'another seed') + "'s pick right now" });
      }
      const target = String(b.teamId || '');
      const free = PICKS.availableTargets(t);
      if (free.indexOf(target) < 0) return bad(res, 'That opponent is not available to pick');
      const who = actorOf(req, b.admin).name;
      PICKS.recordPick(t, turn, target, who, false);
      const nm = id => { const tm = teamById(t, id); return tm ? tm.name : id; };
      tlog(t, req, b.admin, 'picked ' + nm(target) + ' as the opponent for ' + nm(turn));
      tpush(t, 'System', nm(turn) + ' chose ' + nm(target) + '.');
      buildAfterPicks(t);
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Undo the most recent pick (organizer only). While the phase is open that is all it does.
    // For the playoffs of a Swiss stage it also works AFTER the last pick has built the bracket -
    // the last pick is the one most likely to be a mis-click, and it is the one that builds the
    // bracket instantly - as long as no playoff match has started. The bracket comes down and
    // that pick is open again.
    if (sub === 'undo_pick_opponent') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const ph = PICKS.pickPhaseOf(t);
      if (!ph) return bad(res, 'This tournament is not picking opponents');
      const last = ph.log[ph.log.length - 1];
      if (ph.applied) {
        if (t.pickFor !== 'stage2') return bad(res, 'The bracket is already built from these picks');
        if (!last) return bad(res, 'No picks to undo');
        if (playoffsLocked(t)) return bad(res, 'A playoff match has already started, so the picks can no longer be undone');
        resetPlayoffs(t, true);
        ph.applied = null;
        delete ph.drawn;
      }
      if (!last) return bad(res, 'No picks to undo');
      delete ph.picks[last.by];
      ph.log.pop();
      ph.status = 'open'; ph.doneAt = null;
      ph.turnStartedAt = ph.perPickMs ? now() : null;
      const nm = id => { const tm = teamById(t, id); return tm ? tm.name : id; };
      tlog(t, req, b.admin, 'undid the pick of ' + nm(last.target) + ' by ' + nm(last.by));
      saveDB();
      return json(res, 200, { ok: true });
    }

    // The playoff setup of a Swiss stage: who picks their opponent (nobody, the top half of the
    // seeds, or only the unbeaten) and how long each pick may take. Open for the whole event, not
    // only before the start - the decision is about the PLAYOFFS, and it is usually made while the
    // Swiss is being played. Once the playoffs exist it can be redone (a fresh pick phase, a fresh
    // draw) right up to the moment the first playoff match starts.
    if (sub === 'playoff_setup') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.bracketType !== 'swiss') return bad(res, 'This tournament has no playoff stage');
      // Before the start the stage-2 record does not exist yet; the Format panel is the place.
      if (['signup', 'draft', 'drafted'].indexOf(t.status) >= 0) return bad(res, 'Until the Swiss stage starts, set this on the Format panel');
      if (!stageTwoCfg(t)) return bad(res, 'This tournament has no playoff stage');
      if (t.status !== 'running') return bad(res, 'This tournament has already finished');
      const pick = ['off', 'half', 'unbeaten', 'bottom'].indexOf(b.pick) >= 0 ? b.pick : null;
      if (!pick) return bad(res, 'Choose who picks: nobody, the top half of the seeds, the unbeaten, or the unbeaten from the lowest record');
      if (pick !== 'off' && t.stage2.split) return bad(res, 'The bottom half of the playoffs start in the losers bracket, so the seeds do not choose their opponents');
      // With divisions every division plays its own playoffs (decision 87): nobody picks, and a redo
      // can be one division's (`division`).
      const scopes = playoffScopes(t);
      const nDiv = scopes.length > 1 ? scopes.length : 0;
      if (pick !== 'off' && nDiv) return bad(res, SWISS_DIVS_NO_PICKS);
      const only = (nDiv && b.division !== undefined && b.division !== null && b.division !== '') ? parseInt(b.division, 10) : 0;
      if (nDiv && b.division !== undefined && b.division !== null && b.division !== '' && !(only >= 1 && only <= nDiv)) return bad(res, 'Which division?');
      const minutes = intIn(b.minutes, 0, 1440, parseInt(t.pickMinutes, 10) || 0);
      // The tiebreak decides the playoff seeds - who picks, in what order, and where they sit - so
      // it is part of the playoff setup. Absent means "leave it as it is". The 3-0s-from-the-3-2s
      // option always seeds by the beaten score, whatever was sent.
      const tiebreak = tiebreakForPick(pick !== 'off', pick,
        b.tiebreak === undefined ? swissTiebreakMode(t) : b.tiebreak);
      const tbChanged = tiebreak !== swissTiebreakMode(t);
      // the playoffs this touches: one division's, unless the order within a record changes, which
      // moves the seeds of every division
      const targets = (only && !tbChanged) ? scopes.filter(sc => sc.d === only) : scopes;
      const madeIn = targets.filter(sc => playoffsMade(sc.v));
      const made = madeIn.length > 0;
      const was = playoffPickSetting(t);
      const redo = !!b.redo && made;
      if (made && (pick !== was || tbChanged) && !redo) {
        return bad(res, 'The playoffs are already set up. Redo them to use a different setting.');
      }
      const lockedIn = redo ? madeIn.find(sc => playoffsLocked(sc.v)) : null;
      if (lockedIn) {
        if (!lockedIn.d) return bad(res, 'A playoff match has already started, so the playoffs can no longer be redone.');
        const nm = divisionName(t, lockedIn.d);
        return bad(res, 'A ' + nm + ' playoff match has already started, so ' + (tbChanged ? 'the order within a record can no longer be changed.' : 'the ' + nm + ' playoffs can no longer be redone.'));
      }
      t.tiebreak = tiebreak;
      applyPlayoffPick(t, pick, minutes);
      const label = { off: 'seeded from the Swiss standings, no picks',
        half: 'the top half of the playoff seeds pick their opponent',
        unbeaten: 'the unbeaten pick their opponent, the rest are drawn',
        bottom: 'the unbeaten pick from the lowest record that went through, the rest are seeded' }[pick];
      let reset = null;
      if (redo) {
        reset = { removed: 0, droppedPools: 0 };
        for (const sc of madeIn) {
          const r = resetPlayoffs(sc.v);
          reset.removed += r.removed;
          reset.droppedPools += r.droppedPools || 0;
        }
        const whose = nDiv ? divisionListOf(t, madeIn.map(sc => sc.d)) + ' ' : '';
        tlog(t, req, b.admin, 'redid the ' + whose + 'playoffs (' + label
          + (tiebreak === 'beaten' ? '; equal records by the scores of the opponents beaten' : '') + ')'
          + (reset.droppedPools ? ' - ' + reset.droppedPools + ' per-match map pool setting(s) on the old matches were cleared' : ''));
        for (const sc of madeIn) swissFinishIfDone(sc.v);
      } else {
        tlog(t, req, b.admin, 'set the playoffs to: ' + label
          + (pick !== 'off' ? (minutes ? ' (' + minutes + ' min per pick)' : ' (no time limit)') : '')
          + (tbChanged ? '; equal records now ordered by ' + (tiebreak === 'beaten' ? 'the scores of the opponents beaten' : 'game difference') : ''));
        // Nothing made although the Swiss is over (it could not be built at the time): make it now.
        for (const sc of scopes) if (!playoffsMade(sc.v) && swissStageDone(sc.v)) swissFinishIfDone(sc.v);
      }
      saveDB();
      return json(res, 200, { ok: true, redone: redo ? 1 : 0, playoffs: playoffStatus(t),
        droppedPools: reset ? reset.droppedPools : 0 });
    }

    // A 3rd place match for a single-elimination bracket, or the single-elimination playoffs of a
    // Swiss stage: the two beaten semi-finalists play for 3rd. hybrid: "how will we know who is
    // 3rd place?" It can be chosen before the start, and switched on or off while the event runs
    // for as long as nobody has started playing it - including after the semi-finals, whose
    // losers are then brought back to play it.
    if (sub === 'third_place') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const on = !!b.on;
      if (t.competition === 'ffa') return bad(res, 'An FFA tournament has no semi-finals');
      // playoffs after a qualifying bracket (decision 84) are handled like a Swiss stage's
      const elimPo = elimPlayoffsPlanned(t);
      if (t.bracketType === 'double' && !elimPo) return bad(res, 'In double elimination the losers bracket already decides 3rd place');
      if (t.bracketType !== 'single' && t.bracketType !== 'swiss' && !elimPo) return bad(res, 'This tournament has no semi-finals');
      if (t.status === 'finished') return bad(res, 'This tournament has already finished');
      const swiss = t.bracketType === 'swiss' || elimPo;
      if (t.divisions > 1) return bad(res, 'A 3rd place match is not available with divisions');
      const preStart = ['signup', 'draft', 'drafted'].indexOf(t.status) >= 0;
      const s2 = swiss ? stageTwoCfg(t) : null;
      t.plan = (t.plan && typeof t.plan === 'object') ? t.plan : {};
      if (swiss) {
        if (preStart) {
          if (!t.plan.stage2) return bad(res, 'This Swiss stage has no playoffs - turn them on on the Format panel first');
          if (t.plan.s2Type === 'double') return bad(res, 'Double-elimination playoffs already decide 3rd place in the losers bracket');
          if (on && (parseInt(t.plan.s2CutTo, 10) || 8) < 4) return bad(res, 'A 3rd place match needs playoffs of at least 4 players');
        } else {
          if (!s2) return bad(res, 'This Swiss stage has no playoffs');
          if (s2.type === 'double') return bad(res, 'Double-elimination playoffs already decide 3rd place in the losers bracket');
          if (on && (s2.built ? (s2.field || []).length : s2.cutTo) < 4) return bad(res, 'A 3rd place match needs playoffs of at least 4 players');
        }
      } else if (on && (!preStart || t.cfg) && (t.teams || []).length < 4) {
        // before the start the field is not known yet; start_bracket skips it below 4 players
        return bad(res, 'A 3rd place match needs at least 4 players');
      }
      const where = swiss ? 'the playoffs' : 'the bracket';
      const built = swiss ? !!(s2 && s2.built) : (t.matches || []).some(m => m.bracket === 'wb');
      const flag = v => {
        // The choice is kept wherever the bracket will be built from, so a redo or a late build
        // keeps it: the plan (the Format panel), and the stage / start config once they exist.
        if (swiss) {
          if (v) t.plan.s2Third = 1; else delete t.plan.s2Third;
          if (s2) { if (v) s2.thirdPlace = 1; else { delete s2.thirdPlace; delete s2.thirdBo; } }
        } else {
          if (v) t.plan.thirdPlace = 1; else delete t.plan.thirdPlace;
          if (t.cfg) { if (v) t.cfg.thirdPlace = 1; else { delete t.cfg.thirdPlace; delete t.cfg.thirdBo; } }
        }
      };
      const boReq = BO_OK.indexOf(parseInt(b.bo, 10)) >= 0 ? parseInt(b.bo, 10) : 0;
      if (!built) {
        const was = swiss ? !!(s2 ? s2.thirdPlace : t.plan.s2Third) : !!(t.cfg ? t.cfg.thirdPlace : t.plan.thirdPlace);
        flag(on);
        if (on && boReq) { if (swiss && s2) s2.thirdBo = boReq; else if (!swiss && t.cfg) t.cfg.thirdBo = boReq; }
        if (was !== on) tlog(t, req, b.admin, on ? 'set ' + where + ' to include a 3rd place match' : 'set ' + where + ' to be played without a 3rd place match');
        saveDB();
        return json(res, 200, { ok: true, thirdPlace: on ? 1 : 0, matchId: null });
      }
      const have = thirdPlaceMatch(t, 0);
      if (on) {
        if (have) {
          if (boReq && boReq !== have.bo && !thirdPlaceStarted(have)) {
            have.bo = boReq;
            initFactionVeto(t, have);
            tlog(t, req, b.admin, 'set the 3rd place match to Bo' + boReq);
          }
          flag(true);
          saveDB();
          return json(res, 200, { ok: true, thirdPlace: 1, matchId: have.id });
        }
        const m3 = addThirdPlace(t, 0, boReq);
        if (!m3) return bad(res, 'This bracket has no semi-finals to take a 3rd place match from');
        flag(true);
        const nm = id => { const tm = teamById(t, id); return tm ? tm.name : id; };
        const known = [m3.team1, m3.team2].filter(x => x && x !== 'BYE').map(nm);
        tlog(t, req, b.admin, 'added a 3rd place match (Bo' + m3.bo + ')'
          + (known.length ? ' - ' + known.join(' and ') + ' lost their semi-final and now play for 3rd' : ''));
        saveDB();
        return json(res, 200, { ok: true, thirdPlace: 1, matchId: m3.id });
      }
      if (!have) { flag(false); saveDB(); return json(res, 200, { ok: true, thirdPlace: 0, matchId: null }); }
      const err = removeThirdPlace(t, 0);
      if (err) return bad(res, err);
      // that match room and any per-match pool setting can never be reached again
      if (t.chat) delete t.chat['match:' + have.id];
      if (t.chatRev) delete t.chatRev['match:' + have.id];
      if (t.chatPings) delete t.chatPings['match:' + have.id];
      if (t.poolAssign) delete t.poolAssign['match:' + have.id];
      flag(false);
      tlog(t, req, b.admin, 'removed the 3rd place match');
      saveDB();
      return json(res, 200, { ok: true, thirdPlace: 0, matchId: null });
    }

    // ===== divisions (King/Prince split) =====
    // Split the CURRENT teams into N divisions by combined rating (division 1 = strongest). With
    // two divisions `top` can say how many go into the top one ("the 6 best are King").
    if (sub === 'split_divisions') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.status !== 'drafted') return bad(res, 'Split into divisions after forming teams and before starting the bracket');
      if (!divisionsAllowed(t.competition, t.bracketType)) return bad(res, 'Divisions are for team brackets: single or double elimination, or a Swiss');
      const n = intIn(b.divisions, 1, 4, 2);
      if (n === 1) {
        for (const tm of t.teams) tm.division = 0;
        t.divisions = 0;
        delete t.divisionTop;
        tlog(t, req, b.admin, 'put every team back into one bracket (no divisions)');
        saveDB();
        return json(res, 200, { ok: true, divisions: 0 });
      }
      let top = 0;
      if (n === 2 && b.top !== undefined && b.top !== null && b.top !== '') {
        top = parseInt(b.top, 10) || 0;
        if (top < 0) top = 0;
        if (top && top >= t.teams.length) return bad(res, 'Leave at least one team for the ' + divisionName(t, 2) + ' division');
      }
      splitIntoDivisions(t, n, top);
      if (top) t.divisionTop = top; else delete t.divisionTop;
      tlog(t, req, b.admin, 'split the teams by rating into ' + Array.from({ length: n }, (x, i) =>
        divisionName(t, i + 1) + ' (' + divisionTeams(t, i + 1).length + ')').join(', '));
      saveDB();
      return json(res, 200, { ok: true, divisions: n });
    }

    // Manually set which division a team is in (organizer adjustment after auto-split).
    if (sub === 'set_division') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.status !== 'drafted') return bad(res, 'Divisions are locked once the bracket starts');
      const team = teamById(t, b.teamId);
      if (!team) return bad(res, 'Team not found');
      const n = parseInt(t.divisions, 10) || 0;
      if (n > 1) {
        const dv = parseInt(b.division, 10);
        if (!(dv >= 1 && dv <= n)) return bad(res, 'Choose one of the ' + n + ' divisions');
        team.division = dv;
        tlog(t, req, b.admin, 'moved ' + team.name + ' to the ' + divisionName(t, dv) + ' division');
      } else {
        team.division = intIn(b.division, 0, 4, 0);
      }
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Toggle whether an organizer is shown to players (Chat tab list etc). Default: shown.
    if (sub === 'organizer_visibility') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const fid = String(b.fafId || '').trim();
      if (!Array.isArray(t.organizerFafIds) || t.organizerFafIds.indexOf(fid) < 0) return bad(res, 'Not an organizer of this tournament');
      t.organizerHidden = t.organizerHidden || {};
      if (b.hidden) t.organizerHidden[fid] = 1; else delete t.organizerHidden[fid];
      tlog(t, req, b.admin, (b.hidden ? 'hid' : 'made visible') + ' organizer ' + ((t.organizerNames || {})[fid] || fid) + ' ' + (b.hidden ? 'from' : 'to') + ' players');
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Official vs community is picked once at creation by the organizer; only the
    // site admin can change it afterwards.
    if (sub === 'set_category') {
      if (!isSiteAdmin(req)) return json(res, 403, { error: 'Site admin only' });
      const cat = (b.category === 'official' || b.category === 'community') ? b.category : null;
      if (!cat) return bad(res, 'Category must be official or community');
      const before = t.category || 'community';
      t.category = cat;
      saveDB();
      audit(req, 'category_changed', {
        tournamentId: t.id, tournamentName: t.name,
        actor: { kind: 'siteadmin', fafId: null, name: 'Site admin' },
        detail: before + ' \u2192 ' + cat
      });
      return json(res, 200, { ok: true, category: t.category });
    }

    // Site admin attaches organizer rights to a FAF account directly (useful for
    // tournaments that predate identity tracking, where the list is empty).
    if (sub === 'add_organizer') {
      // Any organizer (or site admin) may add a co-organizer to their own tournament, and any
      // organizer may remove one again (remove_organizer).
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      if (!Array.isArray(t.organizerFafIds)) t.organizerFafIds = [];
      if (t.organizerFafIds.indexOf(fid) >= 0) return bad(res, 'Already an organizer');
      t.organizerFafIds.push(fid);
      t.organizerNames = t.organizerNames || {};
      t.organizerNames[fid] = cleanName(b.name, 60) || ('FAF ' + fid);
      saveDB();
      audit(req, 'organizer_added', {
        tournamentId: t.id, tournamentName: t.name,
        actor: actorOf(req, b.admin),
        detail: t.organizerNames[fid] + ' (' + fid + ') \u2014 added by an organizer'
      });
      return json(res, 200, { ok: true });
    }

    // Strip organizer rights from a FAF account on this tournament. Any organizer may remove any
    // other organizer, or leave themselves: the organizer team is trust-based, and the people who
    // can ADD a co-organizer are exactly the people who can remove one. It used to be site-admin
    // only, which turned every change to the team into a support request.
    if (sub === 'remove_organizer') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const fid = String(b.fafId || '').trim();
      if (!Array.isArray(t.organizerFafIds) || t.organizerFafIds.indexOf(fid) < 0) return bad(res, 'Not an organizer of this tournament');
      const bySiteAdmin = isSiteAdmin(req);
      // Never orphan an event by accident. A site admin may still do it on purpose - they can
      // always manage it afterwards - but an organizer cannot leave it with nobody to run it.
      if (!bySiteAdmin && t.organizerFafIds.length <= 1) {
        return bad(res, 'This is the last organizer - add someone else first, or ask a site admin');
      }
      const sess = currentSession(req);
      const self = !!(sess && String(sess.fafId) === fid);
      const actor = actorOf(req, b.admin);
      t.organizerFafIds = t.organizerFafIds.filter(x => x !== fid);
      const name = (t.organizerNames && t.organizerNames[fid]) || fid;
      if (t.organizerNames) delete t.organizerNames[fid];
      if (t.organizerHidden) delete t.organizerHidden[fid];
      // This is enough for the removal to be real: with FAF login on, organizer rights come ONLY
      // from this list (the legacy admin token grants nothing - see adminTokenGrants), so the
      // person removed has nothing left to act with.
      tlog(t, req, b.admin, self ? 'left the organizer team' : 'removed ' + name + ' as an organizer');
      saveDB();
      audit(req, 'organizer_removed', {
        tournamentId: t.id, tournamentName: t.name,
        actor: bySiteAdmin ? { kind: 'siteadmin', fafId: null, name: 'Site admin' } : actor,
        detail: name + ' (' + fid + ')' + (self ? ' \u2014 left' : '')
          + (t.organizerFafIds.length ? '' : ' \u2014 tournament now has no organizers')
      });
      return json(res, 200, { ok: true, remaining: t.organizerFafIds.length, self: self ? 1 : 0 });
    }

    // ---- organizer swaps a waiting team in for one that is currently entering ----
    // Exchanges their effective entry keys rather than touching createdAt, so history stays
    // honest and the swap is reversible by swapping back.
    if (sub === 'swap_team') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.status !== 'signup') return bad(res, 'Teams are already locked');
      const inTeam = (t.teams || []).find(x => x.id === b.inId);
      const outTeam = (t.teams || []).find(x => x.id === b.outId);
      if (!inTeam || !outTeam) return bad(res, 'Team not found');
      if (inTeam.id === outTeam.id) return bad(res, 'Pick two different teams');
      const size = t.teamSize || 1;
      if ((inTeam.playerIds || []).length < size) return bad(res, 'That team is not full yet');
      const ka = teamEntryKey(inTeam), kb = teamEntryKey(outTeam);
      inTeam.entryOrder = kb;
      outTeam.entryOrder = ka;
      saveDB();
      tlog(t, req, b.admin, 'swapped "' + inTeam.name + '" in and "' + outTeam.name + '" out of the participant list');
      return json(res, 200, { ok: true });
    }

    // ---- casters: read-everything access, no organizer powers ----
    // Any organizer may add or remove a caster on their own tournament, exactly as with
    // co-organizers.
    if (sub === 'add_caster') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      if (!Array.isArray(t.casterFafIds)) t.casterFafIds = [];
      if (t.casterFafIds.indexOf(fid) >= 0) return bad(res, 'Already a caster');
      t.casterFafIds.push(fid);
      t.casterNames = t.casterNames || {};
      t.casterNames[fid] = cleanName(b.name, 60) || ('FAF ' + fid);
      saveDB();
      tlog(t, req, b.admin, 'added caster ' + t.casterNames[fid]);
      audit(req, 'caster_added', {
        tournamentId: t.id, tournamentName: t.name,
        actor: actorOf(req, b.admin),
        detail: t.casterNames[fid] + ' (' + fid + ')'
      });
      return json(res, 200, { ok: true });
    }

    if (sub === 'remove_caster') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const fid = String(b.fafId || '').trim();
      if (!Array.isArray(t.casterFafIds) || t.casterFafIds.indexOf(fid) < 0) return bad(res, 'Not a caster on this tournament');
      t.casterFafIds = t.casterFafIds.filter(x => x !== fid);
      const name = (t.casterNames && t.casterNames[fid]) || fid;
      if (t.casterNames) delete t.casterNames[fid];
      saveDB();
      tlog(t, req, b.admin, 'removed caster ' + name);
      audit(req, 'caster_removed', {
        tournamentId: t.id, tournamentName: t.name,
        actor: actorOf(req, b.admin),
        detail: name + ' (' + fid + ')'
      });
      return json(res, 200, { ok: true });
    }

    // ---- casters signing themselves up (decision 107), from the /casters page ----
    // The caster role, site admins and directors may put themselves on a tournament as its caster,
    // with the same read-everything access an organizer's caster gets. Not on one they play in (a
    // caster reads hidden maps, every veto and every chat), nor once it is over. Leaving is always
    // possible, also for someone who lost the role. Organizers add and remove casters as before.
    if (sub === 'caster_join') {
      const sess = currentSession(req);
      if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF first' });
      if (!mayUseCasters(req)) return json(res, 403, { error: 'Only casters can sign up to cast a tournament' });
      if (t.archived || t.imported) return bad(res, 'There is nothing to cast in this tournament');
      if (t.published === false && !canSeeDraft(t, casterDraftCtx(req))) return json(res, 404, { error: 'Tournament not found' });
      if (t.status === 'finished' || t.abandoned) return bad(res, 'This tournament is over');
      if ((t.players || []).some(p => p.fafId === sess.fafId)) return bad(res, 'You play in this tournament, so you cannot cast it');
      if (!Array.isArray(t.casterFafIds)) t.casterFafIds = [];
      if (t.casterFafIds.indexOf(sess.fafId) >= 0) return bad(res, 'You cast this tournament already');
      t.casterFafIds.push(sess.fafId);
      t.casterNames = t.casterNames || {};
      t.casterNames[sess.fafId] = cleanName(sess.fafName, 60) || ('FAF ' + sess.fafId);
      saveDB();
      tlog(t, req, null, 'signed up to cast this tournament');
      audit(req, 'caster_added', { tournamentId: t.id, tournamentName: t.name, detail: t.casterNames[sess.fafId] + ' (' + sess.fafId + '), signed up on the casters page' });
      return json(res, 200, { ok: true });
    }

    // ---- site admins and directors assign casters (decision 108), from /casters ----
    // Anyone with the caster role, on any tournament the page lists, by the same rules as signing up
    // (not one they play in, not once it is over); and take any caster off one, also where a
    // director has no organizer rights (a community tournament).
    if (sub === 'caster_assign') {
      if (!mayAssignCasters(req)) return json(res, 403, { error: 'Only site admins and tournament directors can assign casters' });
      if (t.archived || t.imported) return bad(res, 'There is nothing to cast in this tournament');
      if (t.published === false && !canSeeDraft(t, casterDraftCtx(req))) return json(res, 404, { error: 'Tournament not found' });
      if (t.status === 'finished' || t.abandoned) return bad(res, 'This tournament is over');
      const fid = String(b.fafId || '').trim();
      const role = fid ? db.casterAllowed[fid] : null;
      if (!role) return bad(res, 'Pick someone with the caster role');
      if ((t.players || []).some(p => p.fafId === fid)) return bad(res, role.name + ' plays in this tournament, so cannot cast it');
      if (!Array.isArray(t.casterFafIds)) t.casterFafIds = [];
      if (t.casterFafIds.indexOf(fid) >= 0) return bad(res, role.name + ' casts this tournament already');
      t.casterFafIds.push(fid);
      t.casterNames = t.casterNames || {};
      t.casterNames[fid] = cleanName(role.name, 60) || ('FAF ' + fid);
      saveDB();
      tlog(t, req, null, 'assigned ' + t.casterNames[fid] + ' as caster');
      audit(req, 'caster_added', { tournamentId: t.id, tournamentName: t.name, detail: t.casterNames[fid] + ' (' + fid + '), assigned on the casters page' });
      return json(res, 200, { ok: true });
    }

    if (sub === 'caster_unassign') {
      if (!mayAssignCasters(req)) return json(res, 403, { error: 'Only site admins and tournament directors can take a caster off' });
      const fid = String(b.fafId || '').trim();
      if (!Array.isArray(t.casterFafIds) || t.casterFafIds.indexOf(fid) < 0) return bad(res, 'Not a caster on this tournament');
      t.casterFafIds = t.casterFafIds.filter(x => x !== fid);
      const name = (t.casterNames && t.casterNames[fid]) || fid;
      if (t.casterNames) delete t.casterNames[fid];
      saveDB();
      tlog(t, req, null, 'removed caster ' + name);
      audit(req, 'caster_removed', { tournamentId: t.id, tournamentName: t.name, detail: name + ' (' + fid + '), removed on the casters page' });
      return json(res, 200, { ok: true });
    }

    if (sub === 'caster_leave') {
      const sess = currentSession(req);
      if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF first' });
      if (!Array.isArray(t.casterFafIds) || t.casterFafIds.indexOf(sess.fafId) < 0) return bad(res, 'You do not cast this tournament');
      t.casterFafIds = t.casterFafIds.filter(x => x !== sess.fafId);
      const name = (t.casterNames && t.casterNames[sess.fafId]) || sess.fafName || sess.fafId;
      if (t.casterNames) delete t.casterNames[sess.fafId];
      saveDB();
      tlog(t, req, null, 'stopped casting this tournament');
      audit(req, 'caster_removed', { tournamentId: t.id, tournamentName: t.name, detail: name + ' (' + sess.fafId + '), left on the casters page' });
      return json(res, 200, { ok: true });
    }

    // Claim organizer rights by opening the organizer link while logged in with FAF.
    if (sub === 'claim_organizer') {
      // Organizer links are gone: an organizer adds co-organizers by FAF name in the Organizers
      // panel. An old link still circulating must not quietly hand out a seat.
      if (FAF_OAUTH_ON) {
        return json(res, 410, { error: 'Organizer links are no longer used. Ask one of this tournament\u2019s organizers to add you in the Organizers panel (Admin tab \u2192 People).' });
      }
      const sess = currentSession(req);
      if (!sess) return json(res, 401, { error: 'Log in with FAF first' });
      // the link carries the admin token; that's what authorizes the claim
      if (!isAdmin(t, b.adminToken, req) && !(t.adminToken && b.adminToken === t.adminToken)) {
        return json(res, 403, { error: 'Invalid organizer link' });
      }
      if (!Array.isArray(t.organizerFafIds)) t.organizerFafIds = [];
    if (!Array.isArray(t.pendingCaptains)) t.pendingCaptains = [];
    if (t.divisions === undefined) t.divisions = 0;
    for (const tm of (t.teams || [])) { if (tm.division === undefined) tm.division = 0; }
      if (t.organizerFafIds.indexOf(sess.fafId) < 0) t.organizerFafIds.push(sess.fafId);
      t.organizerNames = t.organizerNames || {};
      t.organizerNames[sess.fafId] = sess.fafName || t.organizerNames[sess.fafId] || '';
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Replace one player with another SIGNED-UP player, preserving their spot/results.
    // Works at any stage. The replacement takes over the slot; they are removed from the pool.
    if (sub === 'replace_player') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const outP = playerById(t, b.playerId);
      if (!outP) return bad(res, 'Player to replace not found');

      // Who is coming in. Two sources, one shape, so the swap below is written exactly once:
      //   - the standby list (b.replacementId), as before
      //   - anyone on FAF (b.lookup, a name or an id). Needed because the person who can actually
      //     make the next match is often not someone who happened to sign up as a reserve.
      let src;
      if (b.replacementId) {
        const inP = playerById(t, b.replacementId);
        if (!inP) return bad(res, 'Replacement player not found');
        if (inP.id === outP.id) return bad(res, 'Pick a different player');
        // the replacement must not already be in the tournament (in a team) - they come from the pool
        if (inP.teamId) return bad(res, 'That player is already in the tournament');
        src = { name: inP.name, fafId: inP.fafId || null, rating: inP.rating,
          ratingActual: (inP.ratingActual != null ? inP.ratingActual : inP.rating),
          manual: inP.manual || false, note: inP.note || null, late: inP.late || 0, poolId: inP.id, how: 'from the standby list' };
      } else if (b.lookup != null && String(b.lookup).trim()) {
        const q = cleanName(String(b.lookup), 40);
        const token = await fafValidToken(currentSession(req));
        if (!token) return json(res, 409, { error: 'Bringing in a player needs your FAF login. Log out and back in, then retry.', needsRelogin: 1 });
        // Verified against FAF, never a free-typed name: the same rule org_add_player follows.
        const found = await fafResolve(q, token);
        if (found && found.error) return bad(res, found.error);
        if (!found) return bad(res, fafNotFound(q));
        if (outP.fafId && String(outP.fafId) === String(found.fafId)) return bad(res, found.name + ' is the player being replaced');
        const existing = (t.players || []).find(x => x.fafId && String(x.fafId) === String(found.fafId));
        if (existing && existing.teamId) return bad(res, found.name + ' is already playing in this tournament');
        // A mid-event swap is still an entry. Every other organizer path checks the ban list, and
        // this one must too, or "replace" becomes the way round a ban the site deliberately placed.
        {
          const hit = findEntryBan(t, found.fafId);
          if (hit) return bad(res, banRefusalOrganizer(hit, t, found.name));
        }
        if (existing) {
          // already on the standby list: use that record, rather than a second copy of the same person
          src = { name: existing.name, fafId: existing.fafId, rating: existing.rating,
            ratingActual: (existing.ratingActual != null ? existing.ratingActual : existing.rating),
            manual: existing.manual || false, note: existing.note || null, late: existing.late || 0, poolId: existing.id, how: 'from the standby list' };
        } else {
          // Rating per this tournament's settings, like any entrant. A hand-typed one is accepted
          // ONLY when FAF has none to give - refusing outright would block an organizer mid-event
          // over a player who simply has no games on that board.
          let raw = null;
          if (t.ratingType && t.ratingType !== 'none') raw = await ratingPerSettings(t, found.fafId, token);
          if (raw == null) {
            const typed = parseInt(b.rating, 10);
            if (!(typed >= 0 && typed <= 4000)) {
              return json(res, 400, { error: (t.ratingType && t.ratingType !== 'none')
                ? 'FAF has no ' + t.ratingType + ' rating for ' + found.name + ' \u2014 enter one by hand (0\u20134000)'
                : 'Enter a rating (0\u20134000) for ' + found.name, needsRating: 1 });
            }
            raw = typed;
          }
          src = { name: found.name, fafId: found.fafId, rating: raw, ratingActual: raw,
            manual: false, note: null, late: 0, poolId: null, how: 'brought in from outside' };
        }
      } else {
        return bad(res, 'Pick someone from the standby list, or look a player up on FAF');
      }

      // Move the incoming identity into the outgoing player's SLOT. The slot keeps outP.id, so every
      // team.captainId / team.playerIds / match reference stays valid and all results are preserved.
      const oldName = outP.name;
      const keptId = outP.id;
      const keptTeamId = outP.teamId;
      outP.name = src.name;
      outP.rating = src.rating;
      outP.ratingActual = src.ratingActual;
      applyRatingCap(t, outP);            // replacements bypass min/max but are still capped
      outP.fafId = src.fafId;
      outP.manual = src.manual;
      // per-person annotations described the previous occupant, not the slot
      outP.note = src.note;
      outP.late = src.late;
      outP.replacedFrom = (outP.replacedFrom || 0) + 1;
      if (src.poolId) t.players = t.players.filter(p => p.id !== src.poolId);
      for (const team of t.teams) {
        if (team.captainId !== keptId) continue;
        // the previous occupant keeps nothing - not even a legacy captain link
        team.captainToken = uid(10);
        // A solo entry IS its player, so it always follows. A team's name only follows when it
        // was derived from the captain; a name the team chose stays theirs. The old code wrote
        // "Team <new captain>" over any team name at all, including a premade "Blue Squad".
        if (t.teamSize === 1) team.name = outP.name;
        else if (!team.captainRenamed) {
          if (team.name === oldName) team.name = outP.name;
          else if (team.name === 'Team ' + oldName) team.name = 'Team ' + outP.name;
        }
      }
      tlog(t, req, b.admin, 'replaced ' + oldName + ' with ' + outP.name + ' (' + src.how + ')'
        + (keptTeamId && t.teamSize > 1 ? ' in team "' + tTeamName(t, keptTeamId) + '"' : ''));
      saveDB();
      return json(res, 200, { ok: true, name: outP.name, from: oldName });
    }

    if (sub === 'faf_lookup') {
      // Organizer looks up a FAF player by exact name; returns id + rating per this tournament's
      // settings (plus current global for context). Uses the organizer's own FAF token.
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      // Takes a FAF name OR a FAF id, like the director, ban and co-organizer boxes already did.
      const login = cleanName(String(b.name == null ? '' : b.name), 40);
      if (!login) return bad(res, 'Enter a FAF name or FAF id');
      const token = await fafValidToken(currentSession(req));
      if (!token) return json(res, 409, { error: 'FAF lookups need your FAF login. Log out and back in, then retry.', needsRelogin: 1 });
      const found = await fafResolve(login, token);
      if (found && found.error) return bad(res, found.error);
      if (!found) return bad(res, fafNotFound(login));
      const rating = await ratingPerSettings(t, found.fafId, token);
      let globalRating = null;
      try { globalRating = (t.ratingType === 'global') ? rating : (await fafRatingProbe(found.fafId, 'global', null, token)).rating; } catch (e) {}
      return json(res, 200, { ok: true, fafId: found.fafId, name: found.name, rating, globalRating });
    }

    if (sub === 'org_add_player') {
      // Organizer adds a VERIFIED player (existence + rating checked against FAF) — no free-typed names.
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.status !== 'signup') return bad(res, 'Signups are closed \u2014 use the late-signup link instead');
      const login = cleanName(b.name, 40);
      if (!login) return bad(res, 'Enter a FAF name');
      const token = await fafValidToken(currentSession(req));
      if (!token) return json(res, 409, { error: 'Adding players needs your FAF login. Log out and back in, then retry.', needsRelogin: 1 });
      const found = await fafLookupPlayer(login, token);
      if (found && found.error) return bad(res, found.error);
      if (!found) return bad(res, 'No FAF player named \u201c' + login + '\u201d \u2014 names are exact');
      if (t.players.some(x => x.fafId === found.fafId)) return bad(res, found.name + ' is already signed up');
      // This path checked no ban at all, so an organizer could add someone straight past a ban
      // the site had deliberately placed on them - including a global one they cannot lift.
      {
        const hit = findEntryBan(t, found.fafId);
        if (hit) return bad(res, banRefusalOrganizer(hit, t, found.name));
      }
      let rating;
      if (t.ratingType && t.ratingType !== 'none') {
        rating = await ratingPerSettings(t, found.fafId, token);
        if (rating == null) return bad(res, 'Could not fetch a ' + t.ratingType + ' rating for ' + found.name + ' \u2014 they may have no ranked games for it');
      } else {
        rating = parseInt(b.rating, 10);
        if (!(rating >= 0 && rating <= 4000)) return bad(res, 'Enter a rating (0\u20134000) for this player');
      }
      const p = { id: 'p' + uid(4), name: found.name, rating, fafId: found.fafId, manual: false,
        late: 0, teamName: cleanName(b.teamName, 30) || null, teamId: null, signedAt: now(), addedBy: 'organizer' };
      t.players.push(p);
      saveDB();
      return json(res, 200, { ok: true, playerId: p.id });
    }

    if (sub === 'invite_player') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const login = cleanName(b.name, 40);
      if (!login) return bad(res, 'Enter a FAF name');
      const token = await fafValidToken(currentSession(req));
      if (!token) return json(res, 409, { error: 'Invites need your FAF login. Log out and back in, then retry.', needsRelogin: 1 });
      const found = await fafLookupPlayer(login, token);
      if (found && found.error) return bad(res, found.error);
      if (!found) return bad(res, 'No FAF player named \u201c' + login + '\u201d \u2014 names are exact');
      t.invites = t.invites || [];
      if (t.invites.some(i => i.fafId === found.fafId)) return bad(res, found.name + ' is already invited');
      {
        const hit = findEntryBan(t, found.fafId);
        if (hit) return bad(res, banRefusalOrganizer(hit, t, found.name));
      }
      t.invites.push({ fafId: found.fafId, name: found.name, at: now() });
      tlog(t, req, b.admin, 'invited ' + found.name);
      saveDB();
      return json(res, 200, { ok: true, fafId: found.fafId, name: found.name });
    }

    // An invited player declines. The organizer keeps seeing it (as "declined") until
    // the tournament starts, at which point non-accepted invites are cleared.
    if (sub === 'decline_invite') {
      const sess = currentSession(req);
      if (!sess) return json(res, 401, { error: 'Log in with FAF first' });
      const inv = (t.invites || []).find(i => i.fafId === sess.fafId);
      if (!inv) return bad(res, 'You have no invite for this tournament');
      if ((t.players || []).some(pl => pl.fafId === sess.fafId)) return bad(res, 'You already signed up \u2014 withdraw instead');
      inv.declined = 1;
      inv.declinedAt = now();
      tlog(t, req, null, (sess.fafName || 'A player') + ' declined their invite');
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'uninvite_player') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const unv = (t.invites || []).find(i => i.fafId === String(b.fafId));
      t.invites = (t.invites || []).filter(i => i.fafId !== String(b.fafId));
      if (unv) tlog(t, req, b.admin, 'withdrew the invite for ' + unv.name);
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'respond_signup') {
      // Organizer approves or declines a pending (request-mode) signup.
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const p = playerById(t, b.playerId);
      if (!p || !p.pending) return bad(res, 'That request is no longer pending');
      if (b.accept) { delete p.pending; }
      else { t.players = t.players.filter(x => x.id !== p.id); clearJoinRequests(p.id); }
      tlog(t, req, b.admin, (b.accept ? 'approved' : 'declined') + ' signup request of ' + p.name);
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'edit_player') {
      // Renaming is gone: identity comes from FAF. Organizers can attach a visible note
      // (shown in brackets after the name) and can only edit the rating when the
      // tournament doesn't fetch ratings from FAF (ratingType 'none').
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const p = playerById(t, b.playerId);
      if (!p) return bad(res, 'Player not found');
      if (b.name !== undefined && cleanName(b.name, 30) !== p.name) {
        return bad(res, 'Players cannot be renamed \u2014 names come from FAF. Add a note instead.');
      }
      if (b.note !== undefined) p.note = cleanName(b.note, 40) || null;
      if (b.teamName !== undefined && t.formation === 'premade' && t.teamSize > 1 && t.status === 'signup') {
        p.teamName = cleanName(b.teamName, 30) || '';
      }
      tlog(t, req, b.admin, 'edited player ' + p.name);
      if (b.rating !== undefined && String(b.rating) !== String(p.rating)) {
        if (t.ratingType && t.ratingType !== 'none') return bad(res, 'Ratings are fetched from FAF for this tournament and cannot be edited');
        const rating = parseInt(b.rating, 10);
        if (!(rating >= 0 && rating <= 4000)) return bad(res, 'Rating must be 0\u20134000');
        p.ratingActual = rating;
        applyRatingCap(t, p);
      }
      saveDB();
      return json(res, 200, { ok: true });
    }

    // edit format/settings (admin, before the bracket starts)
    if (sub === 'edit_format') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (['signup', 'draft', 'drafted'].indexOf(t.status) < 0) return bad(res, 'The format is locked once the bracket has started');
      tlog(t, req, b.admin, 'changed the tournament format');
      const bo = (v, d) => BO_OK.indexOf(parseInt(v, 10)) >= 0 ? parseInt(v, 10) : d;

      // structural changes only while signups are open
      const structural = ['competition', 'teamSize', 'formation', 'draftOrder', 'seeding'].some(k => b[k] !== undefined);
      if (structural && t.status !== 'signup') return bad(res, 'Reopen signups to change the team setup');
      // Divisions. Checked before anything is changed, so a refusal leaves the format as it was.
      // During a captains draft the draft itself decides them; once a division draft has made the
      // teams they stay as drafted. Otherwise a change re-splits the locked teams by rating.
      const wantDivs = b.divisions !== undefined ? cleanDivisions(b.divisions) : null;
      const haveDivs = parseInt(t.divisions, 10) || 0;
      // A captains draft that finished without divisions continues into them (decision 76): its
      // teams become the top division and the next division drafts from the players left. While
      // that division still waits for its captains, one bracket (or a Swiss) puts it back, and the
      // number can still change.
      const newBt = (b.bracketType !== undefined && ['single', 'double', 'swiss'].indexOf(b.bracketType) >= 0) ? b.bracketType : t.bracketType;
      const divsOk = divisionsAllowed(t.competition, newBt);
      const continueDivs = wantDivs !== null && wantDivs >= 2 && !haveDivs && divsOk && finishedPlainDraft(t);
      const waitingAfter = haveDivs > 0 && canUndoContinue(t);
      const undoDivs = waitingAfter && (wantDivs === 0 || !divsOk);
      const leftAfter = (t.players || []).filter(draftable).length;
      if (continueDivs && leftAfter < 2) {
        return bad(res, 'Only ' + leftAfter + ' player' + (leftAfter === 1 ? ' is' : 's are') + ' left after the draft: too few to draft another division');
      }
      if (wantDivs !== null && wantDivs !== haveDivs && !continueDivs && !waitingAfter) {
        if (t.status === 'draft') return bad(res, 'The draft is under way - it decides the divisions. Reopen signups to change them.');
        if (t.status === 'drafted' && t.formation === 'draft' && t.draft && (t.draft.division || (t.draftDone || []).length)) {
          return bad(res, 'The divisions came out of the draft. Reopen signups to change them.');
        }
      }
      // A Swiss can have divisions (decision 77), and playoffs for every division (decision 87).
      {
        const compAfter = b.competition !== undefined ? (b.competition === 'ffa' ? 'ffa' : 'team') : t.competition;
        const divsAfter = (!divsOk || undoDivs) ? 0 : (wantDivs !== null ? wantDivs : haveDivs);
        const pbIn = b.plan || {};
        const s2After = pbIn.stage2 !== undefined ? !!pbIn.stage2 : !!(t.plan && t.plan.stage2);
        if (compAfter === 'team' && newBt === 'swiss') {
          const pickAfter = b.pickOpponents !== undefined ? !!b.pickOpponents : !!t.pickOpponents;
          // every division's playoffs are seeded from its own table: nobody picks (decision 87)
          if (divsAfter >= 2 && s2After && pickAfter) return bad(res, SWISS_DIVS_NO_PICKS);
          // the bottom half starting in the losers bracket (decision 86)
          const why = swissSplitProblem(cleanSwissExtras(pbIn, (t.plan && typeof t.plan === 'object') ? t.plan : {}), pickAfter);
          if (why) return bad(res, why);
        }
        // a qualifying bracket before playoffs (decision 84): not with an early end, nor with divisions
        if (compAfter === 'team' && (newBt === 'single' || newBt === 'double')) {
          const opIn = (t.plan && t.plan.s2CutTo !== undefined && t.plan.bo === undefined) ? t.plan : {};
          const exAfter = cleanElimExtras(pbIn, opIn);
          if (exAfter.stage2) {
            const stopAfter = b.stopAtAlive !== undefined ? intIn(b.stopAtAlive, 0, 128, 0) : (parseInt(t.stopAtAlive, 10) || 0);
            const why = elimPlayoffsProblem(exAfter, { stopAtAlive: stopAfter, divisions: divsAfter }, null);
            if (why) return bad(res, why);
          }
        }
      }

      const competition = b.competition !== undefined ? (b.competition === 'ffa' ? 'ffa' : 'team') : t.competition;
      let teamSize = t.teamSize, formation = t.formation;
      if (competition === 'team') {
        teamSize = b.teamSize !== undefined ? intIn(b.teamSize, 1, 6, t.teamSize) : (t.competition === 'team' ? t.teamSize : 1);
        const wantForm = b.formation !== undefined ? b.formation : t.formation;
        formation = (teamSize === 1) ? 'solo' : (wantForm === 'draft' ? 'draft' : 'open');
      } else {
        teamSize = b.teamSize !== undefined ? intIn(b.teamSize, 1, 3, Math.min(t.teamSize, 3)) : Math.min(t.teamSize, 3);
        formation = (teamSize === 1) ? 'solo' : 'premade';
      }
      // Switching the team formation (premade <-> draft/captain-pick) is safe as long as no
      // teams have actually formed yet: no teams built, no captains chosen, no draft under way,
      // and nobody assigned to a team. In that state the signups are just loose individuals,
      // which is what BOTH formats look like before teams exist, so we keep the players. Only
      // block it once real team structure exists (then removing signups really is required).
      const formationChanging = (t.formation !== formation) || (t.teamSize !== teamSize) || (t.competition !== competition);
      const teamStructureExists =
        (t.teams || []).length > 0 ||
        (t.pendingCaptains || []).length > 0 ||
        !!t.draft ||
        (t.players || []).some(p => p.teamId);
      if (formation === 'premade' && teamSize > 1 && formationChanging && teamStructureExists && t.players.length > 0) {
        return bad(res, 'Teams have already started forming \u2014 remove the current signups first, or clear the teams, before switching to premade.');
      }
      // when we do switch formats with players kept, drop any empty leftover team scaffolding
      if (formationChanging && !teamStructureExists) {
        t.teams = [];
        t.pendingCaptains = [];
        t.draft = null;
        (t.players || []).forEach(p => { delete p.teamName; });
      }

      t.competition = competition;
      t.teamSize = teamSize;
      t.formation = formation;
      if (b.draftOrder !== undefined) t.draftOrder = cleanDraftOrder(b.draftOrder);
      if (b.seeding !== undefined) t.seeding = ['rating', 'random', 'manual'].indexOf(b.seeding) >= 0 ? b.seeding : t.seeding;
      if (b.maxTeams !== undefined) t.maxTeams = intIn(b.maxTeams, 0, 128, t.maxTeams);

      if (competition === 'team') {
        if (b.bracketType !== undefined && ['single', 'double', 'swiss'].indexOf(b.bracketType) >= 0) t.bracketType = b.bracketType;
        // per-round Bo is only meaningful for elimination brackets, never swiss/ffa
        if (b.perRoundBo !== undefined) t.perRoundBo = (b.perRoundBo && t.bracketType !== 'swiss') ? 1 : 0;
        if (b.pickOpponents !== undefined) t.pickOpponents = b.pickOpponents ? 1 : 0;
        if (b.pickMinutes !== undefined) t.pickMinutes = intIn(b.pickMinutes, 0, 1440, t.pickMinutes || 0);
        if (b.pickMode !== undefined) t.pickMode = cleanPickMode(b.pickMode);
        if (b.tiebreak !== undefined) t.tiebreak = b.tiebreak === 'beaten' ? 'beaten' : 'gd';
        t.tiebreak = tiebreakForPick(!!t.pickOpponents, cleanPickMode(t.pickMode), t.tiebreak);
        if (b.stopAtAlive !== undefined) t.stopAtAlive = intIn(b.stopAtAlive, 0, 128, t.stopAtAlive || 0);
        const pb = b.plan || {};
        const op = (t.plan && typeof t.plan === 'object') ? t.plan : {};
        // playoffs after a qualifying bracket (decision 84): kept when not sent, like the rest of the plan
        const opElim = (op.s2CutTo !== undefined && op.bo === undefined) ? op : {};
        if (t.bracketType === 'single') {
          t.plan = { early: bo(pb.early, op.early || 3), semi: bo(pb.semi, op.semi || 3), final: bo(pb.final, op.final || 5) };
          if (pb.thirdPlace !== undefined ? pb.thirdPlace : op.thirdPlace) t.plan.thirdPlace = 1;
          Object.assign(t.plan, cleanElimExtras(pb, opElim));
        } else if (t.bracketType === 'double') {
          t.plan = { wb: bo(pb.wb, op.wb || 3), wbFinal: bo(pb.wbFinal, op.wbFinal || 3), lb: bo(pb.lb, op.lb || 3), lbFinal: bo(pb.lbFinal, op.lbFinal || 3), gf: bo(pb.gf, op.gf || 5), lbHandicap: pb.lbHandicap !== undefined ? (pb.lbHandicap ? 1 : 0) : (op.lbHandicap ? 1 : 0) };
          Object.assign(t.plan, cleanElimExtras(pb, opElim));
        } else {
          t.plan = Object.assign({ bo: pb.bo !== undefined ? ((parseInt(pb.bo, 10) === 1) ? 1 : 3) : (op.bo || 3), final: pb.final !== undefined ? (pb.final ? 1 : 0) : (op.final !== undefined ? op.final : 1), finalBo: bo(pb.finalBo, op.finalBo || 5), fast: pb.fast !== undefined ? (pb.fast ? 1 : 0) : (op.fast ? 1 : 0) }, cleanSwissExtras(pb, op));
          // the planned number of rounds (decision 61): kept when not sent, removed by "automatic"
          const planRounds = cleanSwissRounds(pb.rounds !== undefined ? pb.rounds : op.rounds);
          if (planRounds) t.plan.rounds = planRounds;
        }
        t.ffaCfg = null;
        // back to one bracket while the division added after the draft still waits (decision 76)
        if (undoDivs) {
          undoContinueInDivisions(t);
          tlog(t, req, b.admin, 'turned the divisions off again: one bracket, the draft as it finished');
        }
        // divisions only exist for team brackets (single, double elimination or a Swiss)
        if (!divisionsAllowed('team', t.bracketType)) {
          if (t.divisions) { t.divisions = 0; for (const tm of (t.teams || [])) tm.division = 0; }
        } else if (wantDivs !== null && wantDivs !== haveDivs) {
          if (continueDivs) {
            const nTeams = (t.teams || []).length;
            continueInDivisions(t, wantDivs);
            tlog(t, req, b.admin, 'turned on ' + wantDivs + ' divisions after the draft: its ' + nTeams + ' teams are the ' + divisionName(t, 1)
              + ' bracket, the ' + leftAfter + ' players left are drafted into the ' + divisionName(t, 2) + ' bracket');
            tpush(t, 'System', 'The ' + divisionName(t, 1) + ' draft is complete. The ' + divisionName(t, 2) + ' draft is waiting for its captains to be chosen.');
          } else if (t.status === 'drafted') {
            if (wantDivs) splitIntoDivisions(t, wantDivs, t.divisionTop);
            else for (const tm of (t.teams || [])) tm.division = 0;
          }
          t.divisions = wantDivs;
        }
        if (b.divisionNames !== undefined) {
          const nm = cleanDivisionNames(b.divisionNames);
          if (nm) t.divisionNames = nm; else delete t.divisionNames;
        }
      } else {
        const oc = t.ffaCfg || {};
        t.ffaCfg = {
          perMatch: b.perMatch !== undefined ? intIn(b.perMatch, 2, 16, oc.perMatch || 6) : (oc.perMatch || 6),
          advance: b.advance !== undefined ? intIn(b.advance, 1, 4, oc.advance || 1) : (oc.advance || 1),
          mode: b.mode !== undefined ? (b.mode === 'points' ? 'points' : 'elim') : (oc.mode || 'points'),
          rounds: b.rounds !== undefined ? intIn(b.rounds, 1, 10, oc.rounds || 3) : (oc.rounds || 3),
          cutTo: b.cutTo !== undefined ? intIn(b.cutTo, 0, 64, oc.cutTo || 0) : (oc.cutTo || 0),
          finalSize: b.finalSize !== undefined ? intIn(b.finalSize, 0, 16, oc.finalSize || 0) : (oc.finalSize || 0)
        };
        if (t.ffaCfg.cutTo === 1) t.ffaCfg.cutTo = 2;
        if (t.ffaCfg.finalSize === 1) t.ffaCfg.finalSize = 2;
        t.plan = null;
        if (t.divisions) { t.divisions = 0; for (const tm of (t.teams || [])) tm.division = 0; }
      }
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'add_desc_image') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      t.descImages = t.descImages || [];
      if (t.descImages.length >= MAX_DESC_IMAGES) return bad(res, 'This tournament already has the maximum of ' + MAX_DESC_IMAGES + ' images');
      let fname;
      try { fname = saveDescImage(b.image); } catch (e) { return bad(res, e.message); }
      t.descImages.push(fname);
      saveDB();
      return json(res, 200, { ok: true, file: fname, url: '/desc-images/' + encodeURIComponent(fname), count: t.descImages.length });
    }

    if (sub === 'remove_desc_image') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const fname = path.basename(String(b.file || ''));
      t.descImages = (t.descImages || []).filter(f => f !== fname);
      deleteDescImage(fname);
      saveDB();
      return json(res, 200, { ok: true, count: t.descImages.length });
    }

    // ---- player cards (decision 101) ----
    // A picture per player on the Standings tab. Off unless a site admin or a global tournament
    // director switches it on for the tournament; then its organizers upload the cards, which only
    // organizers see until they show them. Switching off hides them and keeps them.
    if (sub === 'cards_switch') {
      if (!(isSiteAdmin(req) || (isDirector(req) && canOrganize(t, req, b)))) return json(res, 403, { error: 'Only site admins and tournament directors can switch player cards on or off' });
      const on = !!b.on;
      const pc = t.playerCards = t.playerCards || { on: 0, shown: 0, cards: {} };
      if (!!pc.on !== on) {
        pc.on = on ? 1 : 0;
        tlog(t, req, b.admin, on ? 'switched player cards on' : 'switched player cards off');
        saveDB();
      }
      return json(res, 200, { ok: true });
    }
    // A card and its small copy in one request: up to 5MB and 512KB, about 7.7MB as base64, inside
    // the 8MB this handler reads.
    if (sub === 'card_upload') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const pc = t.playerCards;
      if (!pc || !pc.on) return bad(res, 'Player cards are switched off for this tournament');
      const p = (t.players || []).find(x => x.id === String(b.playerId || '') && !x.pending);
      if (!p) return bad(res, 'That player is not in this tournament');
      let img = null, thumb = null;
      try {
        img = saveCardImage(b.image, MAX_IMG_BYTES, false);
        if (b.thumb) thumb = saveCardImage(b.thumb, MAX_CARD_THUMB_BYTES, true);
      } catch (e) { deleteCardImage(img); return bad(res, e.message); }
      pc.cards = pc.cards || {};
      const key = cardKey(p);
      const old = pc.cards[key];
      if (old) { deleteCardImage(old.img); deleteCardImage(old.thumb); }
      pc.cards[key] = { img, thumb, at: Date.now(), by: actorOf(req, b.admin).name };
      tlog(t, req, b.admin, (old ? 'replaced the player card of ' : 'added a player card for ') + p.name);
      saveDB();
      return json(res, 200, { ok: true });
    }
    if (sub === 'card_remove') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const p = (t.players || []).find(x => x.id === String(b.playerId || ''));
      const pc = t.playerCards;
      const key = p ? cardKey(p) : null;
      const c = key && pc && pc.cards && pc.cards[key];
      if (c) {
        deleteCardImage(c.img); deleteCardImage(c.thumb);
        delete pc.cards[key];
        tlog(t, req, b.admin, 'removed the player card of ' + p.name);
        saveDB();
      }
      return json(res, 200, { ok: true });
    }
    if (sub === 'cards_show') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const pc = t.playerCards;
      if (!pc || !pc.on) return bad(res, 'Player cards are switched off for this tournament');
      const on = !!b.on;
      if (!!pc.shown !== on) {
        pc.shown = on ? 1 : 0;
        tlog(t, req, b.admin, on ? 'showed the player cards to everyone' : 'hid the player cards again');
        saveDB();
      }
      return json(res, 200, { ok: true });
    }

    // edit tournament info (admin, any time)
    // ---- tournament news / updates: short posts by the organizer, newest first ----
    // Important posts (schedule moved, cancelled) are highlighted; routine ones are not.
    if (sub === 'news_post') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const body = cleanName(b.body, 1000);
      if (!body) return bad(res, 'Write something first');
      { const refusedLinks = linkRefusal([body]); if (refusedLinks) return bad(res, refusedLinks); }
      t.news = t.news || [];
      const item = { id: 'nw' + uid(6), at: Date.now(), by: actorOf(req, b.admin).name || 'Organizer', body, important: b.important ? 1 : 0 };
      t.news.push(item);
      saveDB();
      audit(req, 'news_posted', { tournamentId: t.id, tournamentName: t.name, token: b.admin, detail: (item.important ? '[important] ' : '') + body.slice(0, 80) });
      return json(res, 200, { ok: true, id: item.id });
    }

    if (sub === 'news_edit') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const item = (t.news || []).find(n => n.id === b.id);
      if (!item) return bad(res, 'Post not found');
      const body = cleanName(b.body, 1000);
      if (!body) return bad(res, 'Write something first');
      { const refusedLinks = linkRefusal([body]); if (refusedLinks) return bad(res, refusedLinks); }
      item.body = body;
      if (b.important !== undefined) item.important = b.important ? 1 : 0;
      item.editedAt = Date.now();
      tlog(t, req, b.admin, 'edited a news update: ' + body.slice(0, 60));
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'news_delete') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const item = (t.news || []).find(n => n.id === b.id);
      t.news = (t.news || []).filter(n => n.id !== b.id);
      saveDB();
      audit(req, 'news_deleted', { tournamentId: t.id, tournamentName: t.name, token: b.admin, detail: item ? item.body.slice(0, 80) : b.id });
      return json(res, 200, { ok: true });
    }

    // Mark this tournament's news as read for the logged-in account, so the unread
    // badge clears on every device. Anonymous readers are handled via localStorage.
    if (sub === 'news_read') {
      const sess = currentSession(req);
      if (!sess) return json(res, 200, { ok: 0 });
      const latest = Math.max(0, ...(t.news || []).map(n => n.at || 0));
      db.profiles[sess.fafId] = db.profiles[sess.fafId] || {};
      db.profiles[sess.fafId].newsRead = db.profiles[sess.fafId].newsRead || {};
      db.profiles[sess.fafId].newsRead[t.id] = latest;
      saveDB();
      return json(res, 200, { ok: 1, readAt: latest });
    }

    if (sub === 'chat_post') {
      // reading an old tournament's chat is fine; posting into it is not
      if (chatLocked(t)) return bad(res, 'This tournament\u2019s chat is closed \u2014 it locks two days after the event ends.');
      const room = String(b.room || '');
      if (!chatAccess(t, req, room, b.token)) return json(res, 403, { error: 'No access to this chat' });
      const sess = currentSession(req);
      const organizer = isAdmin(t, b.token, req) || isOrganizer(t, req);
      const streamer = !organizer && isCaster(t, req);
      // Everyone posting must be identifiable so muting and attribution work.
      if (!sess && !organizer && !streamer) return json(res, 401, { error: 'Log in to chat' });
      if (sess && chatMuted(t, sess.fafId)) return json(res, 403, { error: 'You are muted in this tournament\u2019s chat' });
      let text = String(b.text || '').trim();
      if (!organizer) text = text.slice(0, CHAT_MSG_LEN);
      else if (text.length > CHAT_ORG_MAX) return bad(res, 'That message is ' + text.length.toLocaleString('en-US') + ' characters long: send it in parts of up to ' + CHAT_ORG_MAX.toLocaleString('en-US'));
      if (!text) return bad(res, 'Empty message');
      // A caster is always a logged-in FAF account now, so the anonymous fallback only ever
      // applies to the organizer link.
      const who = (sess ? (sess.fafName || ('FAF ' + sess.fafId)) : 'Organizer') + (streamer ? ' [caster]' : '');
      t.chat = t.chat || {};
      t.chat[room] = t.chat[room] || [];
      // !organizer — flag this room so organizers see it needs attention, without them
      // having to skim every chat. Cleared when an organizer opens the room.
      if (/^!organizer\b/i.test(text)) {
        const extra = text.replace(/^!organizer\b/i, '').trim();
        t.chatPings = t.chatPings || {};
        t.chatPings[room] = { at: now(), by: who };
        t.chat[room].push({ id: uid(8), at: now(), fafId: sess ? sess.fafId : null, who, sys: 1, ping: 1, text: who + ' pinged the organizers' + (extra ? ': ' + extra : '') + ' \u2014 they\u2019ve been notified.' });
        if (t.chat[room].length > CHAT_MAX) t.chat[room] = t.chat[room].slice(-CHAT_MAX);
        tlog(t, req, b.admin || b.token, who + ' pinged the organizers in ' + (room === 'global' ? 'the global chat' : 'a match chat') + (extra ? ': ' + extra : ''));
        saveDB();
        return json(res, 200, { ok: true, pinged: 1 });
      }
      let pushed = null;   // the message that went in (it goes to Discord too, decision 104)
      // !roll — server rolls so nobody can fake it
      const rollMatch = /^!roll\b\s*(\d+)?(?:\s*-\s*(\d+))?/.exec(text);
      if (rollMatch) {
        let lo = 1, hi = 100;
        if (rollMatch[1] && rollMatch[2]) { lo = parseInt(rollMatch[1], 10); hi = parseInt(rollMatch[2], 10); }
        else if (rollMatch[1]) { hi = parseInt(rollMatch[1], 10); }
        if (!(hi > lo)) { lo = 1; hi = 100; }
        lo = Math.max(0, Math.min(lo, 1000000)); hi = Math.max(lo + 1, Math.min(hi, 1000000));
        const roll = lo + Math.floor(Math.random() * (hi - lo + 1));
        pushed = { id: uid(8), at: now(), fafId: sess ? sess.fafId : null, who, sys: 1, text: who + ' rolled ' + roll + ' (' + lo + '\u2013' + hi + ')' };
        t.chat[room].push(pushed);
      } else {
        // Reply/quote: store only the id, author and a short snippet of the parent. Keeping a
        // snapshot rather than a live lookup means a reply still reads correctly after the
        // original is deleted, and it survives the CHAT_MAX trim that drops old messages.
        let replyTo = null;
        if (b.replyTo) {
          const parent = (t.chat[room] || []).find(mm => mm.id === String(b.replyTo));
          // a quote of a message from Discord is sealed and goes after 30 days (decision 105)
          if (parent) replyTo = chatQuote(parent);
        }
        const msg = { id: uid(8), at: now(), fafId: sess ? sess.fafId : null, who, text };
        if (replyTo) msg.replyTo = replyTo;

        // @everyone — organizers only. Pings every signed-up FAF account except the sender, so
        // it is genuinely an announcement channel rather than something 50 players can set off.
        const wantsEveryone = /(?:^|\s)@everyone\b/i.test(text);
        if (wantsEveryone && !organizer) {
          return json(res, 403, { error: '@everyone is organizers only \u2014 your message was not sent' });
        }
        t.chat[room].push(msg);
        pushed = msg;
        if (wantsEveryone) {
          msg.everyone = 1;
          t.userPings = t.userPings || {};
          // Only ping people who can actually OPEN this room. A badge is cleared by reading the
          // room, so pinging someone who has no access would leave them a badge they can never
          // clear. In the staff room that means captains; in a match room, the two teams.
          const canSeeRoom = (p) => {
            if (room === 'global') return true;
            if (room === 'captains') {
              return (t.teams || []).some(tm => tm.captainId === p.id);
            }
            // `staff` is organizers + casters, who are not necessarily signed-up players at all;
            // there is nobody in t.players to ping, so @everyone there pings no one.
            if (room === 'staff') return false;
            if (room.indexOf('match:') === 0) {
              const mm = matchById(t, room.slice(6));
              return !!(mm && p.teamId && (p.teamId === mm.team1 || p.teamId === mm.team2));
            }
            return false;
          };
          let pinged = 0;
          for (const p of (t.players || [])) {
            if (!p.fafId) continue;
            if (sess && p.fafId === sess.fafId) continue;      // don't ping yourself
            if (!canSeeRoom(p)) continue;
            t.userPings[p.fafId] = t.userPings[p.fafId] || {};
            t.userPings[p.fafId][room] = now();
            pinged++;
          }
          tlog(t, req, b.admin || b.token, who + ' used @everyone in ' + (room === 'global' ? 'the global chat' : room === 'staff' ? 'the staff chat' : room === 'captains' ? 'the captains chat' : 'a match chat') + ' (' + pinged + ' pinged)');
        }
        // @mention pings: resolve @name tokens to signed-up FAF players/captains and flag a
        // per-user, per-room ping. The mentioned person sees a red badge until they open the room.
        const mentions = (text.match(/(?:^|\s)@([^\s@]{1,40})/g) || []).map(s => s.replace(/^\s*@/, '').toLowerCase());
        if (mentions.length) {
          const pingedIds = new Set();
          for (const mraw of mentions) {
            if (mraw === 'everyone') continue;             // handled above
            // the exact name, else one that starts with the typed token (so "@nug" hits "nuggets3858");
            // only logged-in FAF players can be pinged (chatMentionPlayer, which Discord uses too)
            const pl = chatMentionPlayer(t, mraw);
            const hit = pl ? pl.fafId : null;
            if (hit && !(sess && hit === sess.fafId)) pingedIds.add(hit);  // don't ping yourself
          }
          if (pingedIds.size) {
            t.userPings = t.userPings || {};
            for (const fid of pingedIds) {
              t.userPings[fid] = t.userPings[fid] || {};
              t.userPings[fid][room] = now();
            }
          }
        }
      }
      if (t.chat[room].length > CHAT_MAX) t.chat[room] = t.chat[room].slice(-CHAT_MAX);
      // a global chat linked with Discord (decision 104): the message goes there too
      if (pushed && room === 'global' && t.discord) dcQueue(t, pushed.id);
      saveDB();
      return json(res, 200, { ok: true });
    }

    // ---- the Discord chat link (decision 104): site admins and tournament directors ----
    if (sub === 'discord_link') {
      if (!mayLinkDiscord(t, req, b.admin)) return json(res, 403, { error: 'Only site admins and tournament directors can link the chat with Discord' });
      if (!dcBot) return bad(res, 'Discord is not set up on this site');
      if (!dcBot.ready()) return bad(res, 'The Discord bot is not connected right now' + (dcBot.status().error ? ': ' + dcBot.status().error : ''));
      if (chatLocked(t)) return bad(res, 'This tournament\u2019s chat is closed');
      const pick = await dcBot.resolveTarget(b.channel);
      if (pick.error) return bad(res, pick.error);
      const takenBy = () => Object.values(db.tournaments).find(x => x && x.id !== t.id && !chatLocked(x) && dcLink(x) && dcLink(x).channelId === pick.id);
      if (takenBy()) return bad(res, 'That ' + pick.kind + ' is linked with ' + takenBy().name + ' already');
      if (dcLink(t) && dcLink(t).channelId === pick.id) return json(res, 200, { ok: true, link: dcView(t, true) });
      // the webhook made (or found), and the newest message now: from there on, what is said there is the chat's
      let lastId = null;
      try {
        await dcBot.prepare(pick.parentId);
        if (pick.kind === 'thread') await dcBot.joinThread(pick.id);
        const recent = await dcBot.rest('GET', '/channels/' + pick.id + '/messages?limit=1');
        lastId = (recent && recent[0] && recent[0].id) || null;
      } catch (e) {
        return bad(res, 'The bot cannot use that ' + pick.kind + ': ' + e.message);
      }
      if (db.tournaments[t.id] !== t) return bad(res, 'The tournament was deleted meanwhile');
      if (takenBy()) return bad(res, 'That ' + pick.kind + ' is linked with ' + takenBy().name + ' already');
      // a tournament whose chat closed keeps no claim on it
      for (const x of Object.values(db.tournaments)) if (x && x.id !== t.id && dcLink(x) && dcLink(x).channelId === pick.id) dcUnlinkT(x);
      const old = dcLink(t);
      const L = { channelId: pick.id, parentId: pick.parentId, threadId: pick.kind === 'thread' ? pick.id : null, kind: pick.kind, name: pick.name,
        parentName: pick.parentName || '', guildId: dcBot.guildId(), at: now(), by: actorOf(req, b.admin).name, lastId };
      dcPut(t, L);
      // no channel names in the log or the chat: they are Discord's data (decision 105); the panel and the chat's bar show them
      tlog(t, req, b.admin, old ? 'moved the Discord chat link to another Discord ' + L.kind : 'linked the global chat with a Discord ' + L.kind);
      // without Message Content (decision 109) only what mentions the bot comes from Discord: say so
      const viaMention = !dcBot.readsAll();
      const botName = dcBot.status().bot || DISCORD.HOOK_NAME;
      dcNote(t, 'The global chat is now linked with a Discord ' + L.kind + (viaMention
        ? ': what is written here shows there, and on Discord messages that start with @' + botName + ' show here.'
        : ': what is written here shows there, and the other way around.'));
      saveDB();
      const page = siteOrigin() ? ' <' + siteOrigin() + '/t/' + t.id + '?tab=chat>' : '';
      if (old) dcAnnounce(old, 'This ' + old.kind + ' is no longer linked with the chat of **' + DISCORD.quiet(t.name) + '** on FAF Tournaments.');
      dcAnnounce(L, 'This ' + L.kind + ' is now linked with the global chat of **' + DISCORD.quiet(t.name) + '** on FAF Tournaments' + page + (viaMention
        ? ': what is written there shows here. To write to the site from here, start your message with <@' + dcBot.botId() + '>.'
        : ': what is written here shows on the site, and the other way around.'));
      return json(res, 200, { ok: true, link: dcView(t, true) });
    }
    // A webhook a Discord admin made for the bot in a channel (decision 110), pasted as its link: the
    // bot posts through it in that channel and all its threads, so it does not need Manage Webhooks
    // there. Site-wide (kept per channel, sealed); no channel names in the logs (decision 105).
    if (sub === 'discord_unlink') {
      if (!mayLinkDiscord(t, req, b.admin)) return json(res, 403, { error: 'Only site admins and tournament directors can link the chat with Discord' });
      if (!t.discord) return bad(res, 'The global chat is not linked with Discord');
      const L = dcLink(t);
      dcUnlinkT(t);
      tlog(t, req, b.admin, 'unlinked the global chat from Discord');
      dcNote(t, 'The global chat is no longer linked with Discord.');
      saveDB();
      if (L) dcAnnounce(L, 'This ' + L.kind + ' is no longer linked with the chat of **' + DISCORD.quiet(t.name) + '** on FAF Tournaments.');
      return json(res, 200, { ok: true });
    }

    // Organizer moderation: mute/unmute a FAF account, or delete a message.
    if (sub === 'chat_mute') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      let fid = String(b.fafId || '').trim();
      if (!fid) return bad(res, 'FAF id required');
      // someone from Discord (decision 104): kept by a keyed hash of their account, the name sealed (decision 105)
      const fromDc = /^dc:\d{5,25}$/.test(fid) || fid.indexOf('dch:') === 0;
      if (/^dc:\d{5,25}$/.test(fid)) {
        if (!DC_KEY) return bad(res, 'Discord is not set up on this site');
        fid = 'dch:' + dcHash('u', fid.slice(3));
      }
      t.chatMutes = t.chatMutes || {};
      if (b.unmute) { delete t.chatMutes[fid]; }
      else if (fromDc) { t.chatMutes[fid] = { at: now(), nameX: dcSeal(String(b.name || 'someone from Discord').slice(0, 60)), dc: 1 }; }
      else { t.chatMutes[fid] = { at: now(), name: b.name || fid }; }
      tlog(t, req, b.admin, (b.unmute ? 'unmuted' : 'muted') + ' ' + (fromDc ? 'someone from Discord' : (b.name || fid)) + ' in chat');
      saveDB();
      return json(res, 200, { ok: true, muted: b.unmute ? 0 : 1 });
    }

    if (sub === 'chat_delete') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const room = String(b.room || '');
      const had = (t.chat && t.chat[room]) ? t.chat[room].length : 0;
      // its copy on Discord goes too (decision 104); a message from Discord only leaves the site
      const delMsg = ((t.chat && t.chat[room]) || []).find(mm => mm.id === b.id);
      const delL = room === 'global' ? dcLink(t) : null;
      const delCopies = delMsg && delMsg.dcmx ? [dcUnseal(delMsg.dcmx)].concat((delMsg.dcmxs && dcOpenJSON(delMsg.dcmxs)) || []).filter(Boolean) : [];
      if (delCopies.length && delL && dcBot) {
        for (const id of delCopies) dcBot.unpost({ parentId: delL.parentId, threadId: delL.threadId }, id).catch(e => console.log('Discord: ' + ((e && e.message) || e)));
      }
      if (t.chat && t.chat[room]) t.chat[room] = t.chat[room].filter(mm => mm.id !== b.id);
      // Open chat panels only ask for messages newer than the last one they have, so they would
      // keep showing a deleted message. The room's revision tells them to load it again.
      if (t.chat && t.chat[room] && t.chat[room].length < had) {
        t.chatRev = t.chatRev || {};
        t.chatRev[room] = (t.chatRev[room] || 0) + 1;
      }
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'edit_info') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      // the map veto is part of what a proposer can ask to keep (decision 59)
      if (b.veto !== undefined) {
        const lock = proposalLockRefusal(t, req, 'maps');
        if (lock) return json(res, 403, { error: lock });
      }
      {
        const refusedLinks = linkRefusal([b.description, b.rewards, b.sponsors, b.lobbyOptions, b.mods],
          Array.isArray(b.streams) ? b.streams.map(x => String((x && x.url) || '').trim()) : []);
        if (refusedLinks) return bad(res, refusedLinks);
      }
      const places = b.rewardPlaces !== undefined ? cleanRewardPlaces(b.rewardPlaces) : null;
      if (places && places.error) return bad(res, places.error);
      // Per-day start times are checked against the NEW schedule before anything is written, so
      // a refused save changes nothing and a published event can never be left with a day that
      // has no start time. Drafts may be saved half-done: the publish button is what insists.
      let nextSched = null;
      if (b.eventDate !== undefined || b.eventDays !== undefined || b.dayTimesMode !== undefined || b.dayTimes !== undefined) {
        const probe = { eventDate: b.eventDate !== undefined ? cleanDate(b.eventDate) : t.eventDate, eventDays: t.eventDays };
        if (b.eventDays !== undefined) applyEventDays(probe, b.eventDays);
        const mode = b.dayTimesMode !== undefined ? SCHED.cleanDayTimesMode(b.dayTimesMode) : (t.dayTimesMode || null);
        nextSched = {
          eventDate: probe.eventDate, eventDays: probe.eventDays, dayTimesMode: mode,
          dayTimes: SCHED.cleanDayTimes(b.dayTimes !== undefined ? b.dayTimes : t.dayTimes, probe.eventDays)
        };
        if (t.published !== false && mode === 'perday') {
          const prob = SCHED.scheduleProblem(nextSched);
          if (prob) return bad(res, prob.replace(' before publishing', ''));
        }
      }
      // per-game results (decision 122) are decided before the bracket starts: a series half reported
      // one way and half the other would have games without their map or winner
      if (b.gameResults !== undefined && !!b.gameResults !== !!t.gameResults && (t.status === 'running' || t.status === 'finished')) {
        return bad(res, 'How games are reported can only be changed before the bracket starts');
      }
      const touched = ['description', 'rewards', 'prizeCurrency', 'prizeAmount', 'sponsors', 'streams', 'minRating', 'maxRating', 'maxTeamRating', 'ratingCap', 'lobbyOptions', 'mods', 'signupMode', 'requireDiscord', 'matchTimes', 'timeApproval', 'playerReporting', 'gameResults', 'checkInDeadline', 'veto'].filter(k => b[k] !== undefined);
      if (nextSched && (nextSched.dayTimesMode !== (t.dayTimesMode || null) || JSON.stringify(nextSched.dayTimes || null) !== JSON.stringify(t.dayTimes || null))) {
        touched.push(nextSched.dayTimesMode === 'perday' ? 'start time per day'
          : (nextSched.dayTimesMode === 'same' ? 'same start time every day' : 'start times per day (unanswered)'));
      }
      if (places) touched.push('rewards by place');
      if (touched.length) tlog(t, req, b.admin, 'updated settings: ' + touched.join(', '));
      if (b.description !== undefined) t.description = cleanName(b.description, 20000);
      if (b.rewards !== undefined) t.rewards = cleanName(b.rewards, 2000);
      if (b.prizeCurrency !== undefined || b.prizeAmount !== undefined) {
        t.prize = cleanPrize(
          b.prizeCurrency !== undefined ? b.prizeCurrency : (t.prize && t.prize.currency),
          b.prizeAmount !== undefined ? b.prizeAmount : (t.prize && t.prize.amount)
        );
      }
      if (b.sponsors !== undefined) t.sponsors = cleanName(b.sponsors, 2000);
      if (places) { if (places.rows.length) t.rewardPlaces = places.rows; else delete t.rewardPlaces; }
      if (b.rewardCur !== undefined) { const rc = cleanRewardCur(b.rewardCur); if (rc) t.rewardCur = rc; else delete t.rewardCur; }
      if (Array.isArray(b.streams)) {
        t.streams = b.streams.map(x => ({
          url: String((x && x.url) || '').trim().slice(0, 300),
          info: cleanName((x && x.info) || '', 120) || ''
        })).filter(x => /^https?:\/\/[^\s"'<>]+$/.test(x.url)).slice(0, 10);
        if (!t.streams.length) delete t.streams;
      }
      if (b.minRating !== undefined) t.minRating = (parseInt(b.minRating, 10) >= 0 && b.minRating !== '') ? parseInt(b.minRating, 10) : null;
      if (b.maxRating !== undefined) t.maxRating = (parseInt(b.maxRating, 10) > 0) ? parseInt(b.maxRating, 10) : null;
      if (b.maxTeamRating !== undefined) t.maxTeamRating = (parseInt(b.maxTeamRating, 10) > 0) ? parseInt(b.maxTeamRating, 10) : null;
      if (b.ratingCap !== undefined) { t.ratingCap = (parseInt(b.ratingCap, 10) > 0) ? parseInt(b.ratingCap, 10) : null; recomputeAllRatings(t); }
      if (b.ratingDate !== undefined) t.ratingDate = b.ratingDate ? (new Date(b.ratingDate).getTime() || null) : null;
      // Which board counts was fixed at creation, which meant an organizer who picked the wrong
      // one had to recreate the tournament. Changing it does NOT retroactively re-pull anyone -
      // existing signups keep the rating they were admitted on until `repull_ratings` is run.
      if (b.ratingType !== undefined && ['global', '1v1', '2v2', '3v3', '4v4', 'rc', 'none'].indexOf(b.ratingType) >= 0) {
        if (t.ratingType !== b.ratingType) {
          const was = t.ratingType || 'global';
          t.ratingType = b.ratingType;
          tlog(t, req, b.admin, 'changed the counting rating from ' + was + ' to ' + b.ratingType);
        }
      }
      if (b.lobbyOptions !== undefined) t.lobbyOptions = cleanName(b.lobbyOptions, 20000);
      if (b.mods !== undefined) t.mods = cleanName(b.mods, 500);
      if (b.signupMode !== undefined && ['open', 'invite', 'request'].indexOf(b.signupMode) >= 0) t.signupMode = b.signupMode;
      if (b.requireDiscord !== undefined) t.requireDiscord = b.requireDiscord ? 1 : 0;
      if (b.matchTimes !== undefined) t.matchTimes = b.matchTimes ? 1 : 0;
      if (b.timeApproval !== undefined) {
        t.timeApproval = b.timeApproval ? 1 : 0;
        // without the approval, the times that waited for it simply stand (decision 83)
        if (!t.timeApproval) for (const m of (t.matches || [])) if (m.time && !m.time.ok) m.time.ok = 1;
      }
      if (b.playerReporting !== undefined) t.playerReporting = !!b.playerReporting;
      if (b.gameResults !== undefined) t.gameResults = b.gameResults ? 1 : 0;
      if (b.name !== undefined) { const nm = cleanName(b.name, 60); if (nm) t.name = nm; }
      if (nextSched) { t.dayTimesMode = nextSched.dayTimesMode; t.dayTimes = nextSched.dayTimes; }
      if (b.eventDate !== undefined) t.eventDate = cleanDate(b.eventDate);
      if (b.eventDays !== undefined) applyEventDays(t, b.eventDays);
      if (b.signupOpensAt !== undefined) t.signupOpensAt = cleanDate(b.signupOpensAt);
      if (b.signupClosesAt !== undefined) t.signupClosesAt = cleanDate(b.signupClosesAt);
      if (b.minTeams !== undefined) t.minTeams = intIn(b.minTeams, 0, 128, 0);
      if (b.maxTeams !== undefined) t.maxTeams = intIn(b.maxTeams, 0, 128, 0);
      if (b.checkInDeadline !== undefined) {
        if (!b.checkInDeadline) t.checkInDeadline = null;
        else { const ms = new Date(b.checkInDeadline).getTime(); t.checkInDeadline = isNaN(ms) ? null : ms; }
      }
      if (b.veto !== undefined) {
        if (t.status === 'finished') return bad(res, 'The tournament is finished');
        t.veto = cleanVeto(b.veto);
        if (t.veto.enabled) {
          // enabling (including mid-bracket): give every ready match without a veto one now,
          // so turning this on later is never a dead end.
          for (const m of t.matches) {
            if (m.status === 'ready') initMatchVetoes(t, m);
          }
        } else {
          // disabling: drop vetoes that haven't been acted on; leave finished ones as a record
          for (const m of t.matches) {
            if (m.veto && !m.veto.done && m.veto.stepIndex === 0) m.veto = null;
          }
        }
      }
      saveDB();
      return json(res, 200, { ok: true });
    }

    // set maps for a round (admin, any time)
    // ===== map pools (named sets of maps, assignable to rounds/matches) =====
    if (sub === 'pool_save') {
      if (!canManageMaps(t, req, b)) return json(res, 403, { error: 'Map access is limited to this tournament\u2019s own organizers' });
      const name = cleanName(b.name, 40);
      if (!name) return bad(res, 'Pool name required');
      const ids = Array.isArray(b.mapIds) ? b.mapIds.filter(id => mapById(t, id)) : [];
      // A pool is built for a specific series length. Two rules keep it coherent:
      //   steps  = maps - 1   (every map but one is consumed; the leftover is the decider)
      //   picks  = bo - 1     (each pick is a game; the decider is the last game)
      const bo = BO_OK.indexOf(parseInt(b.bo, 10)) >= 0 ? parseInt(b.bo, 10) : 1;
      const seq = cleanSequence(b.sequence);
      if (seq.length && ids.length && seq.length !== ids.length - 1) {
        return bad(res, 'This pool has ' + ids.length + ' maps, so its order needs exactly ' + (ids.length - 1) + ' steps (leaving 1 as the decider). It has ' + seq.length + '.');
      }
      const picks = seq.filter(x => x.action === 'pick').length;
      if (seq.length && picks !== bo - 1) {
        return bad(res, 'A Bo' + bo + ' pool needs exactly ' + (bo - 1) + ' pick step' + (bo - 1 === 1 ? '' : 's') + ' (plus the decider). This order has ' + picks + '.');
      }
      let pool;
      // A scheduled reveal. Stored as UTC; cleared automatically once it fires, and ignored
      // outright if the pool is already published (nothing left to reveal).
      const publishAt = b.publishAt !== undefined ? (cleanDate(b.publishAt) || null) : undefined;
      if (b.id) {
        pool = poolById(t, b.id);
        if (!pool) return bad(res, 'Pool not found');
        pool.name = name;
        pool.mapIds = ids;
        pool.sequence = seq;
        pool.bo = bo;
        if (b.published !== undefined) pool.published = b.published ? 1 : 0;
        if (publishAt !== undefined) pool.publishAt = publishAt;
      } else {
        pool = { id: 'pool' + uid(5), name, mapIds: ids, sequence: seq, bo: bo, published: b.published ? 1 : 0, publishAt: publishAt || null };
        t.mapPools.push(pool);
      }
      if (pool.published) {
        pool.publishAt = null;
        for (const id of (pool.mapIds || [])) { const mp = mapById(t, id); if (mp && !mp.published) mp.published = true; }
      }
      tlog(t, req, b.admin, (b.id ? 'edited pool "' : 'created pool "') + pool.name + '" (' + ids.length + ' maps, Bo' + pool.bo + ')');
      saveDB();
      return json(res, 200, { ok: true, id: pool.id });
    }

    // Copy one pool's ban/pick order onto others. Because the order length is welded to the
    // map count (steps = maps - 1), only pools with the SAME number of maps can receive it;
    // those are also the only ones where the pick count matches the same Bo. With applyAll,
    // every same-size pool gets it; otherwise just the given targetIds.
    // Import maps (and optionally whole pools) from another tournament the requester
    // organizes. Deduplicates by map name so repeat imports don't pile up copies.
    if (sub === 'copy_maps') {
      if (!canManageMaps(t, req, b)) return json(res, 403, { error: 'Map access is limited to this tournament\u2019s own organizers' });
      const src = db.tournaments[String(b.sourceId || '')];
      if (!src) return bad(res, 'Source tournament not found');
      // Reading the SOURCE is a map read, so it uses the same rule (see canManageMaps): being a
      // global director is not enough. Copying was otherwise a back door straight through the
      // restriction - copy the official tournament's pool into your own and read it there.
      if (!canManageMaps(src, req, {})) {
        return json(res, 403, { error: 'You must be a named organizer of the source tournament to copy its maps' });
      }

      t.mapDb = t.mapDb || [];
      const byName = {};
      for (const m of t.mapDb) byName[(m.name || '').toLowerCase()] = m;
      const idMap = {};   // source map id -> our map id (existing or newly created)
      const wantMapIds = Array.isArray(b.mapIds) ? new Set(b.mapIds) : null;  // subset, or null = all referenced

      const ensureMap = (sm) => {
        if (!sm) return null;
        const key = (sm.name || '').toLowerCase();
        if (byName[key]) { idMap[sm.id] = byName[key].id; return byName[key].id; }
        // copy the image file so deletes in either tournament don't affect the other
        let img = null;
        if (sm.image) { try { img = copyMapImageFile(sm.image); } catch (e) { img = null; } }
        const nm = { id: 'map' + uid(5), name: sm.name || '', image: img, description: sm.description || '', published: 0, secret: sm.secret ? 1 : 0 };
        t.mapDb.push(nm); byName[key] = nm; idMap[sm.id] = nm.id;
        return nm.id;
      };

      let importedMaps = 0, importedPools = 0;
      const poolIds = Array.isArray(b.poolIds) ? new Set(b.poolIds) : null;   // subset of pools, or null

      // pools first (they pull in their maps), unless caller only wants loose maps
      if (b.pools !== false && Array.isArray(src.mapPools)) {
        t.mapPools = t.mapPools || [];
        for (const sp of src.mapPools) {
          if (poolIds && !poolIds.has(sp.id)) continue;
          const mids = (sp.mapIds || []).map(mid => ensureMap((src.mapDb || []).find(m => m.id === mid))).filter(Boolean);
          // avoid duplicate pool by same name
          if ((t.mapPools || []).some(pp => (pp.name || '').toLowerCase() === (sp.name || '').toLowerCase())) continue;
          t.mapPools.push({ id: 'pool' + uid(5), name: sp.name, mapIds: mids, sequence: (sp.sequence || []).map(x => ({ action: x.action, team: x.team })), bo: sp.bo || 1, published: 0 });
          importedPools++;
        }
      }
      // loose maps: import the explicit subset if given; otherwise only sweep in ALL maps
      // on a genuine "import everything" (no pool subset and pools not disabled). When the
      // caller picked specific pools, we must NOT drag in every other map.
      const before = t.mapDb.length;
      const fullSweep = !wantMapIds && !poolIds && b.pools !== false;
      for (const sm of (src.mapDb || [])) {
        if (wantMapIds) { if (!wantMapIds.has(sm.id)) continue; }
        else if (!fullSweep) continue;   // only selected pools' maps (already handled above)
        ensureMap(sm);
      }
      importedMaps = t.mapDb.length - before;
      tlog(t, req, b.admin, 'imported ' + importedMaps + ' map' + (importedMaps === 1 ? '' : 's') + (importedPools ? ' and ' + importedPools + ' pool' + (importedPools === 1 ? '' : 's') : '') + ' from "' + src.name + '"');
      saveDB();
      return json(res, 200, { ok: true, importedMaps, importedPools });
    }

    if (sub === 'pool_copy_sequence') {
      if (!canManageMaps(t, req, b)) return json(res, 403, { error: 'Map access is limited to this tournament\u2019s own organizers' });
      const src = poolById(t, b.sourceId);
      if (!src) return bad(res, 'Source pool not found');
      const srcSize = (src.mapIds || []).length;
      if (!(src.sequence || []).length) return bad(res, 'The source pool has no ban/pick order to copy yet');
      if ((src.sequence || []).length !== srcSize - 1) return bad(res, 'Set a valid order on the source pool first');
      let targets;
      if (b.applyAll) {
        targets = (t.mapPools || []).filter(pl => pl.id !== src.id && (pl.mapIds || []).length === srcSize);
      } else {
        const ids = Array.isArray(b.targetIds) ? b.targetIds : [];
        targets = (t.mapPools || []).filter(pl => pl.id !== src.id && ids.indexOf(pl.id) >= 0);
      }
      const skipped = [];
      let applied = 0;
      for (const pl of targets) {
        if ((pl.mapIds || []).length !== srcSize) { skipped.push(pl.name + ' (' + (pl.mapIds || []).length + ' maps)'); continue; }
        pl.sequence = (src.sequence || []).map(x => ({ action: x.action, team: x.team }));
        pl.bo = src.bo;   // same size + same order => same Bo
        applied++;
      }
      tlog(t, req, b.admin, 'copied the ban/pick order from pool "' + src.name + '" to ' + applied + ' pool' + (applied === 1 ? '' : 's') + (b.applyAll ? ' (all with ' + srcSize + ' maps)' : ''));
      saveDB();
      return json(res, 200, { ok: true, applied, skipped });
    }

    if (sub === 'pool_publish') {
      if (!canManageMaps(t, req, b)) return json(res, 403, { error: 'Map access is limited to this tournament\u2019s own organizers' });
      const pool = poolById(t, b.id);
      if (!pool) return bad(res, 'Pool not found');
      pool.published = b.published ? 1 : 0;
      // A manual decision overrides a pending schedule either way: publishing fulfils it,
      // hiding means the organizer no longer wants it to appear on its own.
      pool.publishAt = null;
      let alsoPublished = 0;
      if (pool.published) {
        // A published pool is visible to players, so its maps must be visible too — otherwise
        // players would see raw ids. Publish any still-hidden maps in the pool.
        for (const id of (pool.mapIds || [])) {
          const mp = mapById(t, id);
          if (mp && !mp.published) { mp.published = true; alsoPublished++; }
        }
      }
      tlog(t, req, b.admin, (b.published ? 'published' : 'hid') + ' pool "' + pool.name + '"' + (alsoPublished ? ' (and published ' + alsoPublished + ' map' + (alsoPublished === 1 ? '' : 's') + ' in it)' : ''));
      saveDB();
      return json(res, 200, { ok: true, mapsPublished: alsoPublished });
    }

    if (sub === 'pool_delete') {
      if (!canManageMaps(t, req, b)) return json(res, 403, { error: 'Map access is limited to this tournament\u2019s own organizers' });
      const delPool = poolById(t, b.id);
      if (delPool) tlog(t, req, b.admin, 'deleted pool "' + delPool.name + '"');
      t.mapPools = (t.mapPools || []).filter(p => p.id !== b.id);
      // clear any assignments pointing to this pool. This is why a round can quietly revert to
      // the fallback pool: deleting a pool unassigns it everywhere. Record which rounds lost
      // their assignment so it is traceable in the log rather than a silent surprise.
      const orphaned = [];
      for (const key of Object.keys(t.poolAssign || {})) {
        if (t.poolAssign[key] === b.id) { orphaned.push(poolKeyText(key)); delete t.poolAssign[key]; }
      }
      if (orphaned.length) tlog(t, req, b.admin, 'that pool was assigned to ' + orphaned.join(', ') + ' \u2014 those rounds now fall back to the first pool');
      saveDB();
      return json(res, 200, { ok: true });
    }

    // assign a pool to a round ("bracket:round") or a specific match ("match:<id>"); empty clears it
    if (sub === 'pool_assign') {
      if (!canManageMaps(t, req, b)) return json(res, 403, { error: 'Map access is limited to this tournament\u2019s own organizers' });
      const key = String(b.key || '');
      if (!key) return bad(res, 'Missing assignment key');
      if (b.poolId) {
        if (!poolById(t, b.poolId)) return bad(res, 'Pool not found');
        t.poolAssign[key] = b.poolId;
        tlog(t, req, b.admin, 'assigned pool "' + poolById(t, b.poolId).name + '" to ' + poolKeyText(key));
      } else {
        delete t.poolAssign[key];
        tlog(t, req, b.admin, 'cleared the pool assignment of ' + poolKeyText(key));
      }
      // Re-run veto init for matches affected by this assignment. A match that already exists but
      // had no runnable veto (e.g. its old pool's Bo didn't match) can now get one. Matches whose
      // veto has already been acted on are left alone (initVeto guards stepIndex > 0).
      if (t.veto && t.veto.enabled && Array.isArray(t.matches)) {
        for (const m of t.matches) {
          if (m.bracket === 'ffa' || m.status === 'done') continue;
          if (!m.team1 || !m.team2 || m.team1 === 'BYE' || m.team2 === 'BYE') continue;
          // the keys that can decide its pool, the most specific first (a pool for this match, for
          // the round's matches this long (decision 112), for the round; a 3rd place match the
          // semi-finals', a decider for a Swiss final the last round's): this one affects it
          // unless one above it is assigned
          const keys = poolKeysFor(t, m);
          const at = keys.indexOf(key);
          if (at < 0) continue;  // not affected by this key
          if (keys.slice(0, at).some(k => t.poolAssign[k])) continue;
          if (m.veto && m.veto.stepIndex > 0) continue;         // veto already in progress
          // the players' roll for the sides, and the side the winner chose, are kept (decision 116)
          const roll = m.veto && m.veto.roll;
          const chosenA = roll && roll.chose ? m.veto.teamA : null;
          m.veto = null;
          initMatchVetoes(t, m);
          if (roll && m.veto) {
            m.veto.roll = roll;
            if (chosenA === m.team1 || chosenA === m.team2) { m.veto.teamA = chosenA; m.veto.teamB = chosenA === m.team1 ? m.team2 : m.team1; }
          }
        }
      }
      saveDB();
      return json(res, 200, { ok: true });
    }

    // ===== map database =====
    // Add or update a map. Image comes as a base64 data URL (optional). Organizer only.
    if (sub === 'map_save') {
      if (!canManageMaps(t, req, b)) return json(res, 403, { error: 'Map access is limited to this tournament\u2019s own organizers' });
      const name = cleanName(b.name, 60);
      if (!name) return bad(res, 'Map name required');
      const description = String(b.description || '').slice(0, 1000);
      const published = b.published ? 1 : 0;

      // validate/save the image FIRST (before mutating the DB), so a bad image can't leave an orphan
      let newImageFile = null;
      let doRemoveImage = false;
      if (b.image && typeof b.image === 'string' && b.image.indexOf('data:') === 0) {
        try { newImageFile = saveMapImage(b.image); }
        catch (e) { return bad(res, e.message); }
      } else if (b.removeImage) {
        doRemoveImage = true;
      }

      let map;
      if (b.id) {
        map = mapById(t, b.id);
        if (!map) { deleteMapImage(newImageFile); return bad(res, 'Map not found'); }
      } else {
        map = { id: 'map' + uid(5), name: '', image: null, description: '', spec: null, published: 0, secret: 0 };
        t.mapDb.push(map);
      }
      map.name = name;
      map.description = description;
      map.spec = cleanMapSpec(b.spec);
      map.published = published;
      if (b.secret !== undefined) map.secret = b.secret ? 1 : 0;
      if (newImageFile) { deleteMapImage(map.image); map.image = newImageFile; }
      else if (doRemoveImage) { deleteMapImage(map.image); map.image = null; }
      tlog(t, req, b.admin, (b.id ? 'edited map ' : 'added map ') + map.name);
      saveDB();
      return json(res, 200, { ok: true, id: map.id });
    }

    // Toggle secrecy. Separate from publishing: a published map is one players can SEE, a
    // secret one is a map they can see the existence of but not the identity of until it is
    // played. With all:1 it applies to every map in the database at once.
    if (sub === 'map_secret') {
      if (!canManageMaps(t, req, b)) return json(res, 403, { error: 'Map access is limited to this tournament\u2019s own organizers' });
      if (b.all) {
        for (const m of (t.mapDb || [])) m.secret = b.secret ? 1 : 0;
        tlog(t, req, b.admin, (b.secret ? 'made every map secret' : 'revealed every map') + ' (' + (t.mapDb || []).length + ')');
        saveDB();
        return json(res, 200, { ok: true, count: (t.mapDb || []).length });
      }
      const map = mapById(t, b.id);
      if (!map) return bad(res, 'Map not found');
      map.secret = b.secret ? 1 : 0;
      tlog(t, req, b.admin, (b.secret ? 'made map ' : 'revealed map ') + map.name + (b.secret ? ' secret' : ''));
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Toggle publish state (hide/publish for TD-team prep). Organizer only.
    // With all:1 it applies to every map in the database at once.
    if (sub === 'map_publish') {
      if (!canManageMaps(t, req, b)) return json(res, 403, { error: 'Map access is limited to this tournament\u2019s own organizers' });
      if (b.all) {
        for (const m of (t.mapDb || [])) m.published = b.published ? 1 : 0;
        tlog(t, req, b.admin, (b.published ? 'published' : 'hid') + ' all maps (' + (t.mapDb || []).length + ')');
        saveDB();
        return json(res, 200, { ok: true, count: (t.mapDb || []).length });
      }
      const map = mapById(t, b.id);
      if (!map) return bad(res, 'Map not found');
      map.published = b.published ? 1 : 0;
      tlog(t, req, b.admin, (b.published ? 'published' : 'hid') + ' map ' + map.name);
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Delete a map from the database. Also strips it from round pools and veto config.
    if (sub === 'map_delete') {
      if (!canManageMaps(t, req, b)) return json(res, 403, { error: 'Map access is limited to this tournament\u2019s own organizers' });
      const map = mapById(t, b.id);
      if (!map) return json(res, 200, { ok: true });
      tlog(t, req, b.admin, 'deleted map ' + map.name);
      deleteMapImage(map.image);
      t.mapDb = t.mapDb.filter(m => m.id !== b.id);
      // remove from any round pools (legacy per-round map lists)
      for (const key of Object.keys(t.maps || {})) {
        t.maps[key] = (t.maps[key] || []).filter(id => id !== b.id);
      }
      // remove from all named map pools
      for (const pool of (t.mapPools || [])) {
        pool.mapIds = (pool.mapIds || []).filter(id => id !== b.id);
      }
      // remove from veto pool (legacy flat pool)
      if (t.veto && Array.isArray(t.veto.mapPool)) t.veto.mapPool = t.veto.mapPool.filter(id => id !== b.id);
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'set_maps') {
      if (!canManageMaps(t, req, b)) return json(res, 403, { error: 'Map access is limited to this tournament\u2019s own organizers' });
      const bracket = String(b.bracket || '');
      const round = parseInt(b.round, 10);
      if (['wb', 'lb', 'gf', 'sw', 'ffa', '3p', 'dc', 'qw', 'ql'].indexOf(bracket) < 0 || !(round >= 1 && round <= 30)) return bad(res, 'Bad round');
      // maps are now map-DB IDs; keep only ids that exist in the database
      let ids = Array.isArray(b.maps) ? b.maps.filter(id => mapById(t, id)) : [];
      ids = ids.slice(0, 9);
      t.maps[bracket + ':' + round] = ids;
      tlog(t, req, b.admin, 'set the maps of ' + bracket + ' round ' + round + ' (' + ids.length + ' map' + (ids.length === 1 ? '' : 's') + ')');
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'phase') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const a = b.action;

      if (a === 'reopen_signups') {
        if (['signup', 'draft', 'drafted'].indexOf(t.status) < 0) return bad(res, 'Bracket already started');
        // an opponent pick phase still open, and the bracket start it came from, go too
        delete t.pickPhase; delete t.pickFor; delete t.preStart;
        // Open teams (decision 127, his organizer: "We need 'Reopen' not to reset the page to its
        // original state, but to roll back to the step where the teams were collected but not
        // locked"): the players made these teams, so reopening only unlocks them, and the teams the
        // lock set aside (not full, over the limit) come back as they were.
        if (t.formation === 'open') {
          if (t.status === 'signup') return json(res, 200, { ok: true, teams: t.teams.length });
          t.status = 'signup';
          t.plannedR1 = null;
          let back = 0;
          for (const x of (t.lockedAside || [])) {
            const ids = (x.playerIds || []).filter(pid => { const q = playerById(t, pid); return q && !q.teamId && !q.pending; });
            if (!ids.length) continue;
            let name = x.name, k = 2;
            while (t.teams.some(y => String(y.name || '').toLowerCase() === String(name || '').toLowerCase())) name = x.name + ' (' + (k++) + ')';
            const tm = Object.assign({}, x, { name, playerIds: ids, captainId: ids.indexOf(x.captainId) >= 0 ? x.captainId : ids[0], joinRequests: [] });
            delete tm.division;
            t.teams.push(tm);
            ids.forEach(pid => { playerById(t, pid).teamId = tm.id; });
            back++;
          }
          // the join requests the lock voided (on the teams that entered and on those set aside),
          // from players still without a team, once every team is back
          const reqs = Object.assign({}, t.lockedRequests || {});
          for (const x of (t.lockedAside || [])) if ((x.joinRequests || []).length && !reqs[x.id]) reqs[x.id] = x.joinRequests;
          for (const tm of t.teams) {
            delete tm.division;
            const old = reqs[tm.id];
            if (old && !(tm.joinRequests || []).length && tm.playerIds.length < t.teamSize) tm.joinRequests = old.filter(r => { const q = playerById(t, r.playerId); return q && !q.teamId && !q.pending; });
          }
          delete t.lockedAside; delete t.lockedRequests;
          t.subs = [];
          for (const p of t.players) delete p.noShow;
          tlog(t, req, b.admin, 'reopened signups (the teams stay' + (back ? '; ' + back + ' set aside at the lock ' + (back === 1 ? 'is' : 'are') + ' back' : '') + ')');
          saveDB();
          return json(res, 200, { ok: true, teams: t.teams.length });
        }
        delete t.lockedAside; delete t.lockedRequests;
        t.status = 'signup';
        t.teams = []; t.draft = null; t.subs = [];
        t.draftDone = null;
        t.plannedR1 = null;
        t.capVotes = null;   // a captain vote (decision 74) starts again from scratch
        // the ready check is applied again when the draft restarts (decision 54); check-ins stay
        for (const p of t.players) { p.teamId = null; delete p.noShow; }
        tlog(t, req, b.admin, 'reopened signups (teams reset)');
        saveDB();
        return json(res, 200, { ok: true });
      }

      // set the pending captain list (organizer toggles captains from the player list before drafting)
      // How captains are chosen: 'manual' (organizer marks them, the original behaviour) or
      // 'rating' (the top N by rating become captains, recomputed at draft start so late signups
      // and rating corrections are picked up). Editable until the draft actually starts.
      if (a === 'set_captain_mode') {
        if (t.formation !== 'draft') return bad(res, 'This tournament does not use a draft');
        const dv = parseInt(b.division, 10) || 0;
        // a vote is cast by FAF login (decision 74); without it there is no knowing who votes
        if (b.mode === 'vote' && !FAF_OAUTH_ON) return bad(res, 'Voting for captains needs FAF login, which is off on this site');
        // the vote's own settings, cleaned; checked before anything is stored
        let voteSet = null;
        if (b.vote && typeof b.vote === 'object') {
          const prevVote = dv > 1 ? (((t.divCaptains || {})[dv] || {}).vote || {}) : (t.voteCfg || {});
          const cv = CAPVOTE.cleanVoteCfg(b.vote, prevVote);
          if (cv.error) return bad(res, cv.error);
          voteSet = cv.cfg;
        }
        if (dv > 1) {
          // Division 2 and below: how their captains are chosen when the division above finishes.
          if (!divisionsOn(t) || dv > t.divisions) return bad(res, 'This tournament has no ' + divisionName(t, dv) + ' division');
          const cur = t.draft ? (t.draft.division || 0) : 0;
          const open = t.status === 'signup' || (t.status === 'draft' && (cur < dv || (cur === dv && t.draft.waiting)));
          if (!open) return bad(res, 'The ' + divisionName(t, dv) + ' draft has already started');
          t.divCaptains = t.divCaptains || {};
          const c = Object.assign({}, t.divCaptains[dv] || {});
          if (b.mode !== undefined) c.mode = b.mode === 'manual' ? 'manual' : b.mode === 'vote' ? 'vote' : 'rating';
          if (b.count !== undefined) {
            const n = parseInt(b.count, 10);
            if (!isFinite(n) || n < 2 || n > 64) return bad(res, 'Number of captains must be between 2 and 64');
            c.count = n;
          }
          if (voteSet) c.vote = voteSet;
          t.divCaptains[dv] = c;
          saveDB();
          const cfg = divisionCaptainCfg(t, dv);
          return json(res, 200, { ok: true, division: dv, mode: cfg.mode, count: cfg.count });
        }
        if (t.status !== 'signup') return bad(res, 'Draft already started');
        if (b.mode !== undefined) t.captainMode = b.mode === 'rating' ? 'rating' : b.mode === 'vote' ? 'vote' : 'manual';
        if (b.count !== undefined) {
          const n = parseInt(b.count, 10);
          if (!isFinite(n) || n < 2 || n > 64) return bad(res, 'Number of captains must be between 2 and 64');
          t.captainCount = n;
        }
        if (voteSet) t.voteCfg = voteSet;
        saveDB();
        return json(res, 200, { ok: true, mode: t.captainMode || 'manual', count: t.captainCount || 0 });
      }

      // ---- captains by vote (decision 74) ----
      // Before the vote starts: give a candidate's place to another player, chosen by hand (or
      // undo every such change). The first division while signups are open; a later one while it
      // waits for the organizer, when its players are known.
      if (a === 'vote_swap') {
        if (t.formation !== 'draft') return bad(res, 'This tournament does not use a draft');
        const dv = divisionsOn(t) ? Math.max(1, parseInt(b.division, 10) || 1) : 0;
        const open = dv <= 1 ? t.status === 'signup' : (t.status === 'draft' && t.draft && t.draft.waiting && t.draft.division === dv);
        if (!open) return bad(res, 'The candidates can only be changed before the vote starts');
        const where = dv > 1 ? ((t.divCaptains = t.divCaptains || {})[dv] = t.divCaptains[dv] || {}) : null;
        const stored = Object.assign({}, dv > 1 ? (where.vote || {}) : (t.voteCfg || {}));
        if (b.reset) { stored.include = []; stored.exclude = []; }
        else {
          const r = CAPVOTE.swapCandidate(t, dv, String(b.out || ''), String(b.in || ''));
          if (r.error) return bad(res, r.error);
          stored.include = r.include; stored.exclude = r.exclude;
          tlog(t, req, b.admin, 'put ' + capVoteWho(t, b.in) + ' in the captain vote instead of ' + capVoteWho(t, b.out));
        }
        if (dv > 1) where.vote = stored; else t.voteCfg = stored;
        saveDB();
        return json(res, 200, { ok: true });
      }
      // Start the vote: the first division closes signups (and applies the ready check, as a draft
      // start does); a later division starts from its waiting state.
      if (a === 'start_vote') {
        if (t.formation !== 'draft') return bad(res, 'This tournament does not use a draft');
        if (!FAF_OAUTH_ON) return bad(res, 'Voting for captains needs FAF login, which is off on this site');
        const waitingVoteDiv = (t.status === 'draft' && t.draft && t.draft.waiting) ? t.draft.division : 0;
        if (t.status !== 'signup' && !waitingVoteDiv) return bad(res, 'The draft has already started');
        const dv = waitingVoteDiv || (divisionsOn(t) ? 1 : 0);
        if (divisionCaptainCfg(t, dv || 1).mode !== 'vote') return bad(res, 'Set the captains to be chosen by vote first');
        const noShows = waitingVoteDiv ? [] : draftNoShows(t);
        const ev = [];
        const err = CAPVOTE.startVote(t, dv, Date.now(), ev);
        if (err) return bad(res, err);
        if (!waitingVoteDiv) {
          for (const p of t.players) delete p.noShow;
          for (const p of noShows) p.noShow = 1;
          if (noShows.length) {
            tpush(t, 'System', noShows.length + ' player' + (noShows.length === 1 ? ' had' : 's had') + ' not checked in and ' + (noShows.length === 1 ? 'is' : 'are')
              + ' left out of the draft: ' + noShows.map(p => p.name).join(', ') + '.');
          }
        }
        tlog(t, req, b.admin, dv > 1 ? 'started the ' + divisionName(t, dv) + ' captain vote' : 'closed signups & started the captain vote');
        noteVoteEvents(t, ev);
        sweepCapVote(t);
        saveDB();
        return json(res, 200, { ok: true });
      }
      // The organizer's controls on the running vote: pause, resume, add minutes, end this round
      // now, cancel the whole vote (the first division back to signups, a later one waiting).
      if (a === 'vote_ctl') {
        const op = String(b.op || '');
        const v = CAPVOTE.currentVote(t);
        if (!v) return bad(res, 'No captain vote is running');
        const lbl = capVoteLabel(t, v);
        if (op === 'cancel') {
          const err = CAPVOTE.cancelVote(t);
          if (err) return bad(res, err);
          tlog(t, req, b.admin, 'cancelled the ' + lbl.toLowerCase() + (v.division > 1 ? '' : ' (signups are open again)'));
          saveDB();
          return json(res, 200, { ok: true });
        }
        const ev = [];
        const err = CAPVOTE.controlVote(t, op, Date.now(), b.minutes, ev, b.round);
        if (err) return bad(res, err);
        const what = op === 'pause' ? 'paused the ' : op === 'resume' ? 'resumed the ' : op === 'add' ? 'added ' + (parseInt(b.minutes, 10) || 0) + ' min to the ' : 'ended this round of the ';
        tlog(t, req, b.admin, what + lbl.toLowerCase());
        noteVoteEvents(t, ev);
        sweepCapVote(t);
        saveDB();
        return json(res, 200, { ok: true });
      }
      // The vote is over and waits for the draft to be started by hand: give an elected captain's
      // place to another player (someone who does not want to captain).
      if (a === 'vote_seat') {
        const v = CAPVOTE.currentVote(t);
        const was = v ? v.seats[parseInt(b.seat, 10)] : null;
        const err = CAPVOTE.replaceSeat(t, b.seat, String(b.in || ''));
        if (err) return bad(res, err);
        tlog(t, req, b.admin, 'made ' + capVoteWho(t, b.in) + ' captain ' + ((parseInt(b.seat, 10) || 0) + 1) + ' instead of ' + capVoteWho(t, was) + ' (after the vote)');
        saveDB();
        return json(res, 200, { ok: true });
      }

      // A division waiting for its captains (the one above has finished drafting).
      const waitingDiv = (t.status === 'draft' && t.draft && t.draft.waiting) ? t.draft.division : 0;
      const undrafted = id => draftable(playerById(t, id));

      if (a === 'set_captains') {
        if (t.formation !== 'draft') return bad(res, 'This tournament does not use a draft');
        if (t.status !== 'signup' && !waitingDiv) return bad(res, 'Draft already started');
        let capIds = Array.isArray(b.captainIds) ? b.captainIds.filter(id => playerById(t, id)) : [];
        // a later division's captains come from the players nobody has drafted
        if (waitingDiv) capIds = capIds.filter(undrafted);
        // dedupe
        const seen = {}; t.pendingCaptains = [];
        for (const id of capIds) { if (!seen[id]) { seen[id] = 1; t.pendingCaptains.push(id); } }
        saveDB();
        return json(res, 200, { ok: true, count: t.pendingCaptains.length });
      }

      if (a === 'start_draft') {
        if (t.formation !== 'draft') return bad(res, 'This tournament does not use a draft');
        // captains by vote (decision 74): the draft starts from the vote's result, once it is over
        const curVote = CAPVOTE.currentVote(t);
        if (curVote) {
          if (curVote.state !== 'done') return bad(res, 'The captain vote is still running');
          const ev = [];
          const err = CAPVOTE.startDraftFrom(t, curVote, ev);
          if (err) return bad(res, err);
          tlog(t, req, b.admin, 'started the ' + (curVote.division && divisionsOn(t) ? divisionName(t, curVote.division) + ' ' : '') + 'draft with the captains of the vote');
          noteVoteEvents(t, ev);
          saveDB();
          return json(res, 200, { ok: true });
        }
        if (t.status !== 'signup' && !waitingDiv) return bad(res, 'Draft already started');
        if (divisionCaptainCfg(t, waitingDiv || 1).mode === 'vote' && !b.captainIds) {
          return bad(res, 'The captains are chosen by vote: start the vote instead');
        }
        // Division 1 opens the draft (and closes signups); a waiting division is started on its own.
        const div = waitingDiv || (divisionsOn(t) ? 1 : 0);
        const cfg = div > 1 ? divisionCaptainCfg(t, div) : { mode: t.captainMode === 'rating' ? 'rating' : 'manual', count: t.captainCount || 0 };
        // The ready check (decision 54) is applied here, when signups close: whoever has not
        // checked in is left out of the draft. Worked out first, marked once the draft can start.
        const noShows = waitingDiv ? [] : draftNoShows(t);
        const absent = {};
        for (const p of noShows) absent[p.id] = 1;
        let capIds;
        if (cfg.mode === 'rating') {
          // Top N by rating, resolved now rather than when the setting was saved, so late
          // signups, withdrawals and rating corrections are all reflected.
          const n = cfg.count || 0;
          if (n < 2) return bad(res, 'Set how many captains there should be first');
          const ranked = waitingDiv ? divisionPool(t) : (t.players || []).filter(p => !p.pending && !absent[p.id])
            .slice().sort((x, y) => (y.rating || 0) - (x.rating || 0));
          if (ranked.length < n) {
            return bad(res, waitingDiv
              ? 'Only ' + ranked.length + ' player' + (ranked.length === 1 ? ' is' : 's are') + ' left for the ' + divisionName(t, div) + ' division; need at least ' + n + ' for ' + n + ' captains'
              : noShows.length
                ? 'Only ' + ranked.length + ' player' + (ranked.length === 1 ? ' has' : 's have') + ' checked in; need at least ' + n + ' for ' + n + ' captains'
                : 'Only ' + ranked.length + ' player' + (ranked.length === 1 ? '' : 's') + ' signed up; need at least ' + n + ' for ' + n + ' captains');
          }
          capIds = ranked.slice(0, n).map(p => p.id);
        } else {
          // captains come from the pending list (or an explicit list for backward-compat)
          capIds = Array.isArray(b.captainIds) ? b.captainIds : (t.pendingCaptains || []);
          if (waitingDiv) capIds = capIds.filter(undrafted);
        }
        capIds = capIds.filter(id => playerById(t, id));
        if (capIds.length < 2) return bad(res, 'Mark at least 2 captains in the player list first');
        // A marked captain who has not checked in: say who, rather than start a draft without them.
        const awol = capIds.filter(id => absent[id]).map(id => playerById(t, id).name);
        if (awol.length) {
          return bad(res, awol.join(', ') + (awol.length === 1 ? ' has' : ' have') + ' not checked in, so cannot be captain. Check them in on the Players tab, or mark another captain.');
        }
        if (!waitingDiv) for (const p of t.players) delete p.noShow;
        for (const p of noShows) p.noShow = 1;
        buildDraft(t, capIds, div);
        finishDraftIfDone(t);
        t.pendingCaptains = [];
        const how = ' (' + capIds.length + ' captains' + (cfg.mode === 'rating' ? ', top by rating' : '') + ')';
        tlog(t, req, b.admin, div > 1 ? 'started the ' + divisionName(t, div) + ' draft' + how
          : (div === 1 ? 'closed signups & started the ' + divisionName(t, 1) + ' draft' + how : 'closed signups & started the captains draft' + how));
        if (noShows.length) {
          tpush(t, 'System', noShows.length + ' player' + (noShows.length === 1 ? ' had' : 's had') + ' not checked in and ' + (noShows.length === 1 ? 'is' : 'are')
            + ' left out of the draft: ' + noShows.map(p => p.name).join(', ') + '.');
        }
        if (t.draft && t.draft.auction) tpush(t, 'System', auctionLabel(t) + ' ready: ' + capIds.length + ' captains with ' + dollars(t.draft.auction.cfg.budget) + ' each. It starts when the organizer starts it.');
        noteDraftChain(t, div);
        saveDB();
        return json(res, 200, { ok: true });
      }

      // request-mode signups that were never approved don't enter the tournament
      if (a === 'generate' || a === 'close') {
        const dropped = t.players.filter(p => p.pending);
        if (dropped.length) {
          dropped.forEach(p => clearJoinRequests(p.id));
          t.players = t.players.filter(p => !p.pending);
        }
        tlog(t, req, b.admin, 'closed signups & locked ' + (t.teamSize === 1 ? 'entrants' : 'teams'));
      }
      if (a === 'form_teams') {
        if (t.formation === 'draft') return bad(res, 'This tournament drafts teams');
        if (t.status !== 'signup') return bad(res, 'Teams already formed');
        // A lock that fails (too few full teams, say) changes nothing (decision 127): it used to have
        // dropped the signup requests and logged the lock already.
        const undo = JSON.stringify({ players: t.players, teams: t.teams, subs: t.subs || [] });
        const dropped = t.players.filter(p => p.pending);
        if (dropped.length) {
          dropped.forEach(p => clearJoinRequests(p.id));
          // and out of any team they were let into (decision 127): a team does not keep players who
          // are no longer signed up; one left empty goes
          const gone = new Set(dropped.map(p => p.id));
          for (const tm of (t.teams || [])) {
            if (!(tm.playerIds || []).some(id => gone.has(id))) continue;
            tm.playerIds = tm.playerIds.filter(id => !gone.has(id));
            if (gone.has(tm.captainId)) tm.captainId = tm.playerIds[0] || null;
          }
          t.teams = (t.teams || []).filter(tm => (tm.playerIds || []).length);
          t.players = t.players.filter(p => !p.pending);
        }
        // the open teams as they stand, so that reopening the signups can give them back (decision 127)
        const before = t.formation === 'open' ? JSON.parse(JSON.stringify(t.teams || [])) : null;
        const err = (t.formation === 'open') ? finalizeOpenTeams(t) : formTeamsGrouped(t);
        if (err) {
          const u = JSON.parse(undo);
          t.players = u.players; t.teams = u.teams; t.subs = u.subs;
          return bad(res, err);
        }
        tlog(t, req, b.admin, 'closed signups & locked ' + (t.teamSize === 1 ? 'entrants' : 'teams'));
        if (before) {
          t.lockedAside = before.filter(x => !t.teams.some(y => y.id === x.id));
          t.lockedRequests = {};
          for (const x of before) if ((x.joinRequests || []).length && t.teams.some(y => y.id === x.id)) t.lockedRequests[x.id] = x.joinRequests;
        }
        // The ready check on a solo field left these players out (decision 53): say so, by name.
        if (t.formation === 'solo' && (t.subs || []).length) {
          const out = t.subs.map(pid => (playerById(t, pid) || {}).name).filter(Boolean);
          tpush(t, 'System', out.length + ' player' + (out.length === 1 ? ' had' : 's had') + ' not checked in and ' + (out.length === 1 ? 'is' : 'are') + ' not in the bracket (standby): ' + out.join(', ') + '.');
        }
        // Divisions planned at creation: split the locked field by combined rating straight away.
        // The Teams tab lets an organizer move teams between them before the start.
        if (divisionsOn(t) && divisionsAllowed(t.competition, t.bracketType)) {
          splitIntoDivisions(t, t.divisions, t.divisionTop);
          tpush(t, 'System', 'Split by rating into ' + Array.from({ length: t.divisions }, (x, i) =>
            divisionName(t, i + 1) + ' (' + divisionTeams(t, i + 1).length + ')').join(', ') + '.');
        }
        // Seeds are set: move any qualifier arrivals into the seed block their link asked for.
        // No-op unless a link actually set one, so normal seeding is untouched.
        if (pinQualifierSeeds(t)) {
          tpush(t, 'System', 'Qualifier arrivals were placed in their reserved seed block.');
        }
        saveDB();
        return json(res, 200, { ok: true });
      }

      // Stop a running tournament and lock the standings where they are. This is what makes
      // "run the qualifier until the top 4 is decided" possible: there is otherwise no way to
      // end an event before its final has been played. No champion is set - nobody won it.
      if (a === 'finish_early') {
        if (t.status !== 'running') return bad(res, 'Only a running tournament can be stopped');
        const live = (t.matches || []).filter(m => m.status === 'live');
        if (live.length && !b.force) {
          return bad(res, live.length + ' match(es) are still being played. Finish or cancel them first, or confirm to stop anyway.');
        }
        const rec = lockStandingsEarly(t, actorOf(req, b.admin).name, false);
        if (!rec) return bad(res, 'Nobody is still standing - there is nothing to lock in');
        tlog(t, req, b.admin, 'stopped the tournament early with ' + rec.alive + ' still standing ('
          + rec.names.join(', ') + ')');
        tpush(t, 'System', 'The organizer ended this tournament early. Standings are locked with '
          + rec.alive + ' still standing: ' + rec.names.join(', ') + '.');
        audit(req, 'finish_early', { tournamentId: t.id, tournamentName: t.name, detail: rec.alive + ' still standing' });
        saveDB();
        sweepQualifications();   // a parent drawing from this one can now invite
        return json(res, 200, { ok: true, alive: rec.alive });
      }

      // Undo the above, as long as the qualification it triggered has not gone out yet.
      if (a === 'undo_finish_early') {
        if (!t.earlyFinish) return bad(res, 'This tournament was not stopped early');
        const sent = Object.values(db.tournaments || {}).some(par =>
          (par.qualifiers || []).some(q => q.tournamentId === t.id && q.applied));
        if (sent && !b.force) return bad(res, 'Qualification invites have already gone out from this result. Reopening will not take them back - confirm to reopen anyway.');
        t.status = 'running';
        t.finishedAt = null;
        delete t.earlyFinish;
        tlog(t, req, b.admin, 'reopened the tournament after stopping it early');
        saveDB();
        return json(res, 200, { ok: true });
      }

      // Take back the start (decision 127): the bracket goes and the teams are locked as before it
      // started, as long as nothing in it has happened yet (see unstartBlocker).
      if (a === 'unstart_bracket') {
        const why = unstartBlocker(t);
        if (why) return bad(res, why);
        const ps = t.preStart;
        for (const k of UNSTART_KEYS) {
          if (Object.prototype.hasOwnProperty.call(ps.vals, k)) t[k] = ps.vals[k];
          else delete t[k];
        }
        for (const tm of (t.teams || [])) {
          const o = (ps.teams || []).find(x => x.id === tm.id);
          if (!o) continue;
          for (const k of UNSTART_TEAM_KEYS) { if (Object.prototype.hasOwnProperty.call(o, k)) tm[k] = o[k]; else delete tm[k]; }
        }
        if (t.predict) { if (ps.predictLocked) t.predict.locked = ps.predictLocked; else delete t.predict.locked; }
        for (const k of Object.keys(t.chat || {})) if (k.indexOf('match:') === 0) delete t.chat[k];
        for (const k of Object.keys(t.chatPings || {})) if (k.indexOf('match:') === 0) delete t.chatPings[k];
        delete t.preStart;
        tlog(t, req, b.admin, 'took back the start: the bracket is gone, the teams are locked as before');
        saveDB();
        return json(res, 200, { ok: true });
      }

      if (a === 'start_bracket') {
        if (t.status !== 'drafted') return bad(res, 'Form teams first');
        const n = t.teams.length;
        if (n < 2) return bad(res, 'Need at least 2 teams');
        // A declared stop point has to be reachable and has to leave something behind.
        if (t.stopAtAlive) {
          if (t.competition === 'ffa' || t.bracketType === 'swiss') {
            return bad(res, 'Stopping at a survivor count only applies to single or double elimination. Turn it off on the Format panel, or change the bracket type.');
          }
          if (divisionsOn(t)) return bad(res, 'Stopping at a survivor count does not work with divisions - each division plays its own bracket to a champion. Turn it off on the Format panel.');
          if (t.stopAtAlive < 2) return bad(res, 'Stopping at 1 survivor is just playing the tournament out - set 2 or more, or turn it off.');
          if (t.stopAtAlive >= n) return bad(res, 'This tournament is set to stop when ' + t.stopAtAlive + ' are left, but only ' + n + ' entered. Lower it, or turn it off on the Format panel.');
        }
        // What the start changes, kept so that it can be taken back (decision 127); a start again
        // while the seeds pick their opponents keeps the first one's.
        if (!(t.pickPhase && t.pickPhase.status === 'open' && t.preStart)) t.preStart = startSnapshot(t);
        // The tournament is starting: pending and declined invites are no longer relevant.
        t.invites = (t.invites || []).filter(i => (t.players || []).some(pl => pl.fafId === i.fafId));
        // The proposer locked the format (decision 59): the lengths come from the plan as proposed.
        const fmtLocked = !!proposalLockRefusal(t, req, 'format');
        tlog(t, req, b.admin, 'started the bracket (' + n + ' teams)' + (fmtLocked ? ' with the format as proposed' : ''));
        const c = fmtLocked ? planStartConfig(t) : (b.config || {});

        // A qualifying bracket before playoffs (decision 84): the start config says so, else the plan.
        const elimEx = (t.competition !== 'ffa' && (t.bracketType === 'single' || t.bracketType === 'double'))
          ? cleanElimExtras(c, t.plan || {}) : {};
        if (elimEx.stage2) {
          const why = elimPlayoffsProblem(elimEx, t, n);
          if (why) return bad(res, why);
          if (t.bracketType === 'double' && n < 3) return bad(res, 'Double elimination needs at least 3 teams');
        }

        if (t.competition === 'ffa') {
          ffaCreateRound(t, 1, t.teams.map(x => x.id));
          t.status = 'running';
        } else if (elimEx.stage2) {
          const sh = stageOneShape(nextPow2(n), t.bracketType === 'double', elimEx.s2CutTo);
          t.cfg = t.bracketType === 'single'
            ? { rounds: cleanBoList(c.rounds, sh.wbRounds) }
            : { wb: cleanBoList(c.wb, sh.wbRounds), lb: cleanBoList(c.lb, sh.lbRounds) };
          t.stage2 = buildElimStageTwo(elimEx, c);
          if (t.pickOpponents) {
            // the seeds choose their round one opponent in the qualifying bracket (buildAfterPicks)
            const field = t.teams.slice().sort((x, y) => x.seed - y.seed).map(x => x.id);
            if (!PICKS.fullBracket(field.length)) return bad(res, PICK_FIELD_MSG(field.length));
            PICKS.startPickPhase(t, field, { perPickMs: pickClockMs(t) });
            t.pickFor = 'main';
            tlog(t, req, b.admin, 'opened the opponent pick phase (' + Math.floor(field.length / 2) + ' seeds to pick)');
            tpush(t, 'System', 'Seeds 1-' + Math.floor(field.length / 2) + ' now choose their round one opponent, in seed order.');
            saveDB();
            return json(res, 200, { ok: true, picking: 1 });
          }
          buildStageOne(t, stageOneCfg(t), t.stage2.cutTo);
          if (t.status !== 'finished') t.status = 'running';
          tpush(t, 'System', 'The qualifying bracket is drawn. It is played until ' + t.stage2.cutTo + ' are left; those '
            + t.stage2.cutTo + ' then start again at 0 losses in a ' + (t.stage2.type === 'double' ? 'double' : 'single') + ' elimination playoff bracket.');
          buildElimPlayoffs(t);   // only when byes alone already decided it (a tiny field)
        } else if (t.bracketType === 'single') {
          const divs = divisionsOn(t) ? t.divisions : 0;
          if (divs) { const err = divisionStartCheck(t, divs, 2); if (err) return bad(res, err); }
          // with divisions the lengths are set for the largest one; the others play the tail
          const R = log2i(nextPow2(divs ? largestDivision(t, divs) : n));
          t.cfg = { rounds: cleanBoList(c.rounds, R) };
          // The start dialog says whether to play for 3rd; without it the stored plan decides.
          const third = c.thirdPlace !== undefined ? !!c.thirdPlace : !!(t.plan && t.plan.thirdPlace);
          if (third && !divs && n >= 4) t.cfg.thirdPlace = 1;
          if (t.pickOpponents && !divs) {
            // The field chooses round one before anything is built. Teams stay locked and the
            // tournament stays 'drafted' until the last pick lands (see buildAfterPicks).
            const field = t.teams.slice().sort((x, y) => x.seed - y.seed).map(x => x.id);
            if (!PICKS.fullBracket(field.length)) return bad(res, PICK_FIELD_MSG(field.length));
            PICKS.startPickPhase(t, field, { perPickMs: pickClockMs(t) });
            t.pickFor = 'main';
            tlog(t, req, b.admin, 'opened the opponent pick phase (' + Math.floor(field.length / 2) + ' seeds to pick)');
            tpush(t, 'System', 'Seeds 1-' + Math.floor(field.length / 2) + ' now choose their round one opponent, in seed order.');
            saveDB();
            return json(res, 200, { ok: true, picking: 1 });
          }
          if (divs) {
            numberDivisionSeeds(t, divs);
            t.cfg.divAlign = 1;   // smaller divisions play (and take pools from) the rounds aligned from the final
            for (let d = 1; d <= divs; d++) buildSingle(t, divisionCfg(t, t.cfg, d), d);
            t.rounds = R;
          } else {
            buildSingle(t, t.cfg, 0);
          }
          if (t.status !== 'finished') t.status = 'running';
        } else if (t.bracketType === 'double') {
          if (n < 3) return bad(res, 'Double elimination needs at least 3 teams');
          const divs = divisionsOn(t) ? t.divisions : 0;
          if (divs) { const err = divisionStartCheck(t, divs, 3); if (err) return bad(res, err); }
          const R = log2i(nextPow2(divs ? largestDivision(t, divs) : n));
          t.cfg = {
            wb: cleanBoList(c.wb, R),
            lb: cleanBoList(c.lb, 2 * R - 2),
            gf: BO_OK.indexOf(parseInt(c.gf, 10)) >= 0 ? parseInt(c.gf, 10) : 5,
            lbHandicap: c.lbHandicap ? 1 : 0
          };
          if (t.pickOpponents && !divs) {
            const field = t.teams.slice().sort((x, y) => x.seed - y.seed).map(x => x.id);
            if (!PICKS.fullBracket(field.length)) return bad(res, PICK_FIELD_MSG(field.length));
            PICKS.startPickPhase(t, field, { perPickMs: pickClockMs(t) });
            t.pickFor = 'main';
            tlog(t, req, b.admin, 'opened the opponent pick phase (' + Math.floor(field.length / 2) + ' seeds to pick)');
            tpush(t, 'System', 'Seeds 1-' + Math.floor(field.length / 2) + ' now choose their round one opponent, in seed order.');
            saveDB();
            return json(res, 200, { ok: true, picking: 1 });
          }
          if (divs) {
            numberDivisionSeeds(t, divs);
            t.cfg.divAlign = 1;
            for (let d = 1; d <= divs; d++) buildDouble(t, divisionCfg(t, t.cfg, d), d);
            t.rounds = R;
          } else {
            buildDouble(t, t.cfg, 0);
          }
          if (t.status !== 'finished') t.status = 'running';
        } else { // swiss
          // Config sent with the start wins; the stored plan is the default. Both go through
          // the same cleaner so the create form, the format panel and the start dialog agree.
          const ex = cleanSwissExtras(c, t.plan || {});
          { const why = swissSplitProblem(ex, !!t.pickOpponents); if (why) return bad(res, why); }
          // King / Prince (decision 77): every division plays its own Swiss with these settings,
          // so the number of rounds is worked out for the biggest one.
          const divs = divisionsOn(t) ? t.divisions : 0;
          const divSizes = [];
          for (let d = 1; d <= divs; d++) divSizes.push(divisionTeams(t, d).length);
          if (divs) {
            const err = divisionStartCheck(t, divs, 2);
            if (err) return bad(res, err);
            if (ex.stage2) {
              // every division plays its own playoffs (decision 87): its own top N, seeded from its own table
              if (t.pickOpponents) return bad(res, SWISS_DIVS_NO_PICKS);
              const cut = parseInt(ex.s2CutTo, 10) || 0;
              const short = divSizes.findIndex(k => k < cut);
              if (short >= 0) return bad(res, 'The playoffs take ' + cut + ' teams from every division, but ' + divisionName(t, short + 1) + ' has only ' + divSizes[short] + '. Lower the number on the Format panel.');
            }
          }
          // everyone may go through: the Swiss then only seeds the playoffs (decision 86)
          if (!divs && ex.stage2 && (parseInt(ex.s2CutTo, 10) || 0) > n) return bad(res, 'The playoffs take ' + ex.s2CutTo + ' teams, but only ' + n + ' are in. Lower the number on the Format panel.');
          const smallest = divs ? Math.min.apply(null, divSizes) : n;
          const defR = Math.max(1, log2i(nextPow2(divs ? Math.max.apply(null, divSizes) : n)));
          // With record cuts the round count is derived, not chosen: the longest a team can
          // last is (winCut-1) wins plus (lossCut-1) losses plus the game that decides it.
          const cutRounds = swissCutRounds(ex.winCut, ex.lossCut);
          // Every round of an odd field has a bye, fast pairing too, and nobody gets two (decision 89):
          // so an odd field (or division) plays at most as many rounds as it has teams.
          if (!cutRounds) {
            const want = intIn(c.rounds, 1, 15, cleanSwissRounds((t.plan || {}).rounds) || defR);
            const fields = divs ? divSizes.map((k, i) => ({ k, d: i + 1 })) : [{ k: n, d: 0 }];
            const over = fields.find(f => f.k % 2 === 1 && want > f.k);
            if (over) {
              return bad(res, (over.d ? divisionName(t, over.d) + ' has ' + over.k + ' teams, so it can play' : 'With ' + over.k + ' teams the Swiss can play')
                + ' at most ' + over.k + ' rounds: every round has a bye, and nobody gets a second one. Lower the number of rounds to ' + over.k + ' or fewer.');
            }
          }
          t.cfg = {
            rounds: cutRounds || intIn(c.rounds, 1, 15, cleanSwissRounds((t.plan || {}).rounds) || defR),
            bo: (parseInt(c.bo, 10) === 1) ? 1 : 3,
            final: c.final ? 1 : 0,
            finalBo: BO_OK.indexOf(parseInt(c.finalBo, 10)) >= 0 ? parseInt(c.finalBo, 10) : 5,
            fast: c.fast ? 1 : 0
          };
          if (ex.winCut || ex.lossCut) {
            if (smallest <= Math.max(ex.winCut, ex.lossCut)) {
              return bad(res, 'A ' + ex.winCut + ' wins / ' + ex.lossCut + ' losses stage needs more than ' +
                Math.max(ex.winCut, ex.lossCut) + ' teams (' + (divs ? 'the smallest division has ' + smallest : n + ' entered') + ')');
            }
            t.cfg.winCut = ex.winCut; t.cfg.lossCut = ex.lossCut;
            if (ex.decidingBo) t.cfg.decidingBo = ex.decidingBo;
            // Two soft warnings rather than blocks: a TD may deliberately run an odd field.
            // Measured behaviour: 16 teams at 3/3 never needs a rematch and always advances
            // exactly 8; below 2^(cut+1) fresh opponents run out and the draw has to repeat one.
            // With divisions each division is its own field.
            const comfy = Math.pow(2, Math.max(ex.winCut, ex.lossCut) + 1);
            const fields = divs ? divSizes.map((k, i) => ({ k, nm: divisionName(t, i + 1) + ': ' })) : [{ k: n, nm: '' }];
            for (const f of fields) {
              if (f.k < comfy) {
                tpush(t, 'System', 'Heads up: ' + f.nm + f.k + ' teams is a small field for ' + ex.winCut + ' wins / ' +
                  ex.lossCut + ' losses. Below ' + comfy + ' the draw can run out of fresh opponents and may have to repeat a pairing.');
              }
              if (nextPow2(f.k) !== f.k) {
                tpush(t, 'System', 'Heads up: ' + f.nm + f.k + ' is not a power of two, so some rounds need a bye. A bye is a free win, ' +
                  'which means the number of teams that reach ' + (ex.winCut || '-') + ' wins can vary.');
              }
            }
          }
          // A per-tournament draw seed: the pairing inside a score group is shuffled with it, so
          // the draw is random but can still be reproduced exactly when someone asks how a round
          // came out the way it did.
          t.cfg.drawSeed = t.cfg.drawSeed || (t.id + '-' + uid(8));
          // with divisions the playoffs of a division have no 3rd place match, like a division's bracket
          t.stage2 = buildStageTwo(Object.assign({}, ex, { pickPhase: t.pickOpponents ? 1 : 0, pickMode: t.pickMode }, divs ? { s2Third: 0 } : {}), c);
          if (t.stage2) t.cfg.final = 0;   // the playoff bracket replaces the single swiss final
          if (divs) {
            // every division plays seeds 1..n, and draws its own round 1 by seed
            numberDivisionSeeds(t, divs);
            if (t.plannedR1) {
              t.plannedR1 = null;
              tpush(t, 'System', 'The round 1 matchups set by hand were not used: with divisions every division draws its own round 1.');
            }
          }
          swissPairRound(t, 1);
          t.status = 'running';
        }
        // reflect the per-round Bos actually generated in the stored plan lists (for the summary)
        if (t.bracketType === 'single' || t.bracketType === 'double') syncPlanFromMatches(t);
        if (divisionsOn(t) && t.competition === 'team' && (t.bracketType === 'single' || t.bracketType === 'double')) {
          tpush(t, 'System', 'Brackets started: ' + Array.from({ length: t.divisions }, (x, i) =>
            divisionName(t, i + 1) + ' (' + divisionTeams(t, i + 1).length + ' teams)').join(', ') + '.');
        } else if (divisionsOn(t) && t.competition === 'team' && t.bracketType === 'swiss') {
          tpush(t, 'System', 'Round 1 is drawn in every division: ' + Array.from({ length: t.divisions }, (x, i) =>
            divisionName(t, i + 1) + ' (' + divisionTeams(t, i + 1).length + ' teams)').join(', ') + '. Each division plays its own '
            + (t.stage2 ? 'Swiss, then its own playoffs for the top ' + t.stage2.cutTo + ' of its table.'
              : t.cfg && t.cfg.final ? 'Swiss and its own final.' : 'Swiss, and the top of its table is its champion.'));
        }
        saveDB();
        return json(res, 200, { ok: true });
      }

      return bad(res, 'Unknown action');
    }

    // Pre-generation per-round Bo: before the bracket exists there are no matches, so the
    // per-round choices made on the preview are stored in draft arrays on the plan
    // (wbList / lbList / roundsList, plus gf). start_bracket's config is defaulted from these.
    if (sub === 'set_plan_round_bo') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (Array.isArray(t.matches) && t.matches.length) return bad(res, 'The bracket already exists \u2014 edit rounds on the bracket instead');
      const boVal = parseInt(b.bo, 10);
      if (BO_OK.indexOf(boVal) < 0) return bad(res, 'Bo must be 1, 3, 5, or 7');
      const which = String(b.list || '');   // 'wb' | 'lb' | 'rounds' | 'gf'
      t.plan = (t.plan && typeof t.plan === 'object') ? t.plan : {};
      if (which === 'gf') {
        t.plan.gf = boVal;
      } else {
        const key = which === 'wb' ? 'wbList' : which === 'lb' ? 'lbList' : which === 'rounds' ? 'roundsList' : null;
        if (!key) return bad(res, 'Bad list');
        const idx = parseInt(b.index, 10);
        if (!(idx >= 0)) return bad(res, 'Bad round index');
        if (!Array.isArray(t.plan[key])) t.plan[key] = [];
        t.plan[key][idx] = boVal;
      }
      t.perRoundBo = 1;
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Rearrange the opening Swiss matchups. Round 1 has no records to pair on, so it is drawn by
    // seed and is the same every time; some formats want it chosen instead. Only while the round
    // is genuinely untouched - the moment anything is reported, the draw is history.
    if (sub === 'swiss_round1') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.bracketType !== 'swiss') return bad(res, 'This only applies to a Swiss stage');
      if (divisionsOn(t)) return bad(res, 'With divisions every division draws its own round 1 by seed, so the matchups cannot be set by hand');
      // Order matters: a finished tournament that is told "has not started yet" reads as a bug.
      // Before the stage starts there are no matches to rewrite, so the matchups are PINNED
      // instead and applied when it starts. This is the fix for the race that made the feature
      // unusable: an organizer had to start the stage to reach the editor, and a player opening
      // their veto in the next few seconds locked it for good.
      if (t.status === 'drafted') {
        if (!(t.teams || []).length) return bad(res, 'No entrants yet');
        const perr = b.shuffle ? swissShufflePlan(t)
          : swissPlanRound1(t, Array.isArray(b.pairs) ? b.pairs : null);
        if (perr) return bad(res, perr);
        const nmp = id => { const tm = teamById(t, id); return tm ? tm.name : id; };
        tlog(t, req, b.admin, b.shuffle ? 're-drew the round 1 matchups (before the start)'
          : 'set the round 1 matchups by hand (before the start)');
        saveDB();
        return json(res, 200, { ok: true, planned: 1, pairs: (t.plannedR1 || []).map(p => p.slice()),
          names: (t.plannedR1 || []).map(p => [nmp(p[0]), nmp(p[1])]) });
      }
      if (!swissRound1Open(t)) return bad(res, 'Round 1 has already started - the matchups are locked in');
      if (t.status !== 'running') return bad(res, 'The Swiss stage has not started yet');
      const removed = [];
      const err = b.shuffle
        ? swissShuffleRound1(t, removed)
        : swissSetRound1(t, Array.isArray(b.pairs) ? b.pairs : null, removed);
      if (err) return bad(res, err);
      // the old match rooms can never be reached again, so do not leave them lying around
      if (t.chat) for (const id of removed) delete t.chat['match:' + id];
      if (t.chatRev) for (const id of removed) delete t.chatRev['match:' + id];
      const nm = id => { const tm = teamById(t, id); return tm ? tm.name : id; };
      const drawn = (t.matches || []).filter(m => m.bracket === 'sw' && m.round === 1 && m.team2 !== 'BYE');
      tlog(t, req, b.admin, b.shuffle ? 're-drew the round 1 matchups' : 'set the round 1 matchups by hand');
      tpush(t, 'System', 'Round 1 matchups ' + (b.shuffle ? 're-drawn' : 'set') + ': '
        + drawn.map(m => nm(m.team1) + ' vs ' + nm(m.team2)).join(' \u00b7 ') + '.');
      saveDB();
      return json(res, 200, { ok: true, pairs: drawn.map(m => [m.team1, m.team2]) });
    }

    // Pair the latest Swiss round again (decision 81): the teams of its matches nobody has started,
    // and the bye, by hand (`pairs`, `bye`) or by the draw (`suggest`: answers the draw, changes
    // nothing). Never a rematch, never a second bye while a team in it has not had one.
    if (sub === 'swiss_round_set') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.bracketType !== 'swiss') return bad(res, 'This only applies to a Swiss stage');
      if (t.status !== 'running') return bad(res, 'The Swiss stage is not being played');
      const nDiv = divisionsOn(t) ? (parseInt(t.divisions, 10) || 0) : 0;
      const d = nDiv ? parseInt(b.division, 10) : 0;
      if (nDiv && !(d >= 1 && d <= nDiv)) return bad(res, 'Which division?');
      const v = nDiv ? swissDivisionView(t, d) : t;
      const r = parseInt(b.round, 10);
      if (b.suggest) {
        const sg = swissSuggestRound(v, r);
        if (sg.err) return bad(res, sg.err);
        return json(res, 200, { ok: true, pairs: sg.pairs, bye: sg.bye });
      }
      const bye = b.bye ? String(b.bye) : null;
      const pairs = Array.isArray(b.pairs) ? b.pairs.map(p => Array.isArray(p) ? p.map(String) : p) : null;
      const removed = [];
      const err = swissSetRound(v, r, pairs, bye, removed);
      if (err) return bad(res, err);
      tidyRemovedMatches(t, removed);
      const nm = id => tTeamName(t, id);
      const where = nDiv ? divisionName(t, d) + ' ' : '';
      const drawn = v.matches.filter(m => m.bracket === 'sw' && m.round === r && m.team2 !== 'BYE').sort((x, y) => x.index - y.index);
      tlog(t, req, b.admin, 'changed the ' + where + 'round ' + r + ' matchups: ' + drawn.map(m => nm(m.team1) + ' vs ' + nm(m.team2)).join(', ')
        + (bye ? ', bye ' + nm(bye) : ''));
      saveDB();
      return json(res, 200, { ok: true, pairs: drawn.map(m => [m.team1, m.team2]), bye });
    }

    // Set (or clear) the survivor count this tournament stops at. Deliberately NOT part of
    // edit_format, which is locked the moment the bracket starts: the point at which a TD
    // realises a qualifier should stop at 4 is usually mid-event, and it changes nothing
    // structural - it only declares when to stop. Players are told, because it changes which
    // matches are going to be played.
    if (sub === 'set_stop_at') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.status === 'finished') return bad(res, 'This tournament has already finished. Reopen it first if you want to carry on.');
      const n = intIn(b.stopAtAlive, 0, 128, 0);
      if (n) {
        if (t.competition === 'ffa' || t.bracketType === 'swiss') {
          return bad(res, 'Stopping at a survivor count only applies to single or double elimination.');
        }
        if (elimPlayoffsPlanned(t)) return bad(res, 'This tournament has playoffs after its qualifying bracket, so it does not end early. Turn the playoffs off on the Format panel first.');
        if (n < 2) return bad(res, 'Stopping at 1 survivor is just playing the tournament out - set 2 or more, or clear it.');
        const field = (t.teams || []).length;
        if (field && n >= field) {
          return bad(res, 'This tournament has ' + field + ' teams, so stopping at ' + n + ' would end it before a single match. Set a lower number.');
        }
        const alive = aliveTeamCount(t);
        if (t.status === 'running' && alive <= n && !b.confirm) {
          return bad(res, 'Only ' + alive + ' ' + (alive === 1 ? 'is' : 'are') + ' still standing, so this would end the tournament straight away. Confirm to do that.');
        }
      }
      const prev = parseInt(t.stopAtAlive, 10) || 0;
      if (prev === n) return json(res, 200, { ok: true, stopAtAlive: n });
      t.stopAtAlive = n;
      tlog(t, req, b.admin, n
        ? 'set this tournament to end once ' + n + ' are left' + (prev ? ' (was ' + prev + ')' : '')
        : 'removed the early-stop rule - it will now be played out in full');
      // Only worth telling the players about once the bracket exists; before that the format
      // summary already carries it and there is nothing on screen to contradict.
      if (t.status === 'running') {
        tpush(t, 'System', n
          ? 'The organizer set this tournament to end once ' + n + ' are left. All ' + n +
            ' qualify, and the matches after that point will not be played.'
          : 'The organizer removed the early-stop rule. This tournament will now be played out in full.');
      }
      saveDB();
      // The new rule may already be satisfied - honour it now rather than at the next result.
      const ended = n && t.status === 'running' ? autoStopIfReached(t) : false;
      if (ended) saveDB();
      return json(res, 200, { ok: true, stopAtAlive: n, ended: ended ? 1 : 0 });
    }

    // Set the Bo on ONE match. The per-round control below is the bulk tool; this is the escape
    // hatch for the single series a TD needs to lengthen or shorten on the day - a stream
    // overrun, a deciding match that deserves more games, a Swiss pairing that has to be quick.
    // ---- match times (decision 83) ----
    if (sub === 'match_time_propose' || sub === 'match_time_accept' || sub === 'match_time_cancel') {
      if (!t.matchTimes) return bad(res, 'Players do not schedule their own match times in this tournament');
      const m = matchById(t, String(b.matchId || ''));
      if (!m) return bad(res, 'Unknown match');
      const sess = currentSession(req);
      if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF first' });
      const mine = ownTeamIds(t, req)[0] || null;
      if (!mine || (mine !== m.team1 && mine !== m.team2)) return json(res, 403, { error: 'Only the two sides of this match can agree its time' });
      if (!timeOpen(m)) return bad(res, m.status === 'done' ? 'This match has been played' : 'This match cannot be scheduled now: both sides have to be known and it must not have started');
      const who = sess.fafName || ('FAF ' + sess.fafId);
      const other = mine === m.team1 ? m.team2 : m.team1;
      if (sub === 'match_time_cancel') {
        if (!m.timeProp) return bad(res, 'No time is proposed');
        const own = m.timeProp.team === mine;
        matchChatLine(t, m, who, who + (own ? ' withdrew the proposed time (' : ' declined the proposed time (') + timeText(m.timeProp.at) + ').');
        delete m.timeProp;
        saveDB();
        return json(res, 200, { ok: true });
      }
      if (m.time && m.time.by === 'org') return bad(res, 'An organizer set the time of this match. Ask them in the match chat if it has to move.');
      if (sub === 'match_time_accept') {
        const pr = m.timeProp;
        if (!pr) return bad(res, 'No time is proposed');
        if (pr.team === mine) return bad(res, 'Your own proposal: the other side accepts it');
        const why = timeWindowRefusal(t, m, pr.at);
        if (why) return bad(res, why + '. Propose another time.');
        m.time = { at: pr.at, by: 'teams', who: [pr.who, who].join(' / '), ok: t.timeApproval ? 0 : 1, set: now() };
        delete m.timeProp;
        matchChatLine(t, m, who, who + ' accepted ' + timeText(m.time.at) + '.' + (m.time.ok ? '' : ' It now waits for an organizer\u2019s OK.'));
        tlog(t, req, null, 'agreed the time of ' + matchLabel(t, m) + ' (' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + '): ' + timeText(m.time.at) + (m.time.ok ? '' : ', waiting for an organizer'));
        saveDB();
        return json(res, 200, { ok: true, time: m.time });
      }
      // propose (or answer a proposal with another time)
      const at = cleanWhen(b.at);
      if (!at) return bad(res, 'Pick a date and a time');
      const why = timeWindowRefusal(t, m, at);
      if (why) return bad(res, why);
      if (m.time && m.time.at === at) return bad(res, 'That is already the time of this match');
      // the other side proposed exactly this time: that is an agreement
      if (m.timeProp && m.timeProp.team === other && m.timeProp.at === at) {
        m.time = { at, by: 'teams', who: [m.timeProp.who, who].join(' / '), ok: t.timeApproval ? 0 : 1, set: now() };
        delete m.timeProp;
        matchChatLine(t, m, who, who + ' accepted ' + timeText(at) + '.' + (m.time.ok ? '' : ' It now waits for an organizer\u2019s OK.'));
        tlog(t, req, null, 'agreed the time of ' + matchLabel(t, m) + ' (' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + '): ' + timeText(at) + (m.time.ok ? '' : ', waiting for an organizer'));
        saveDB();
        return json(res, 200, { ok: true, time: m.time });
      }
      m.timeProp = { at, team: mine, who, made: now() };
      matchChatLine(t, m, who, who + ' (' + tTeamName(t, mine) + ') proposes ' + timeText(at) + (m.time ? ' instead of ' + timeText(m.time.at) : '')
        + '. ' + tTeamName(t, other) + ' can accept it on the match, or propose another time.');
      saveDB();
      return json(res, 200, { ok: true, proposed: m.timeProp });
    }

    if (sub === 'match_time_set' || sub === 'match_time_approve') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (!t.matchTimes) return bad(res, 'Match times are off in this tournament: turn them on under Admin, Format');
      const m = matchById(t, String(b.matchId || ''));
      if (!m) return bad(res, 'Unknown match');
      if (m.status === 'done' || m.status === 'bye') return bad(res, 'This match has been played');
      const orgName = actorOf(req, b.admin).name || 'Organizer';
      const vs = matchLabel(t, m) + (m.team1 && m.team2 ? ' (' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + ')' : '');
      if (sub === 'match_time_approve') {
        if (!m.time) return bad(res, 'This match has no time to approve');
        if (m.time.ok) return json(res, 200, { ok: true, time: m.time });
        m.time.ok = 1;
        m.time.okBy = orgName;
        matchChatLine(t, m, orgName, orgName + ' approved ' + timeText(m.time.at) + '.');
        tlog(t, req, b.admin, 'approved the time of ' + vs + ': ' + timeText(m.time.at));
        saveDB();
        return json(res, 200, { ok: true, time: m.time });
      }
      const at = cleanWhen(b.at);
      if (at === undefined) return bad(res, 'Pick a date and a time');
      const note = cleanName(b.note, 200);
      if (!at) {
        // clearing: the players agree a new one (or the organizer sets one later)
        if (!m.time && !m.timeProp) return json(res, 200, { ok: true });
        const was = m.time ? m.time.at : null;
        delete m.time; delete m.timeProp;
        matchChatLine(t, m, orgName, orgName + (was ? ' cleared the time (' + timeText(was) + ')' : ' cleared the proposed time') + '.' + noteSentence(note) + ' Agree a new one on the match.');
        tlog(t, req, b.admin, 'cleared the time of ' + vs + (note ? ': ' + note : ''));
        saveDB();
        return json(res, 200, { ok: true, time: null });
      }
      const prev = m.time ? m.time.at : null;
      m.time = { at, by: 'org', who: orgName, ok: 1, set: now() };
      delete m.timeProp;
      matchChatLine(t, m, orgName, orgName + ' set the time: ' + timeText(at) + (prev && prev !== at ? ' (was ' + timeText(prev) + ')' : '') + '.' + noteSentence(note));
      tlog(t, req, b.admin, 'set the time of ' + vs + ' to ' + timeText(at) + (note ? ': ' + note : ''));
      saveDB();
      return json(res, 200, { ok: true, time: m.time });
    }

    // A round's window (decision 83): players pick times inside it; a match unplayed after its "by"
    // is late. key = [d<division>:]<bracket>:<round>, as the page names a round.
    if (sub === 'round_window') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const key = String(b.key || '');
      if (!/^(d[1-4]:)?(wb|lb|gf|3p|sw|dc|qw|ql):\d{1,2}$/.test(key)) return bad(res, 'Unknown round');
      const from = cleanWhen(b.from), by = cleanWhen(b.by);
      if (from === undefined || by === undefined) return bad(res, 'Pick a date and a time');
      if (from && by && Date.parse(from) >= Date.parse(by)) return bad(res, 'The round has to start before its play-by date');
      t.roundWin = t.roundWin || {};
      const had = t.roundWin[key] ? JSON.stringify(t.roundWin[key]) : null;
      if (!from && !by) delete t.roundWin[key];
      else t.roundWin[key] = { from: from || null, by: by || null };
      if (!Object.keys(t.roundWin).length) t.roundWin = null;
      const now2 = t.roundWin && t.roundWin[key] ? JSON.stringify(t.roundWin[key]) : null;
      if (had !== now2) {
        tlog(t, req, b.admin, (from || by)
          ? 'set the dates of ' + roundKeyText(t, key) + ': ' + (from ? 'from ' + timeText(from) : '') + (from && by ? ', ' : '') + (by ? 'play by ' + timeText(by) : '')
          : 'cleared the dates of ' + roundKeyText(t, key));
      }
      saveDB();
      return json(res, 200, { ok: true, window: (t.roundWin && t.roundWin[key]) || null });
    }

    if (sub === 'set_match_bo') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const boVal = parseInt(b.bo, 10);
      if (BO_OK.indexOf(boVal) < 0) return bad(res, 'Bo must be 1, 3, 5, or 7');
      const m = matchById(t, b.matchId);
      if (!m) return bad(res, 'Match not found');
      if (m.bracket === 'ffa') return bad(res, 'FFA lobbies do not have a best-of');
      if (m.status === 'done') return bad(res, 'That match is already played');
      if (m.status === 'live' || (Array.isArray(m.games) && m.games.length)) {
        return bad(res, 'That match is already under way - its length is locked');
      }
      if (m.bo === boVal) return json(res, 200, { ok: true });
      m.bo = boVal;
      // A longer series needs faction slots for the extra games (same reason as set_round_bo).
      initFactionVeto(t, m);
      tlog(t, req, b.admin, 'set ' + matchLabel(t, m) + ' to Bo' + boVal);
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Set the Bo for every match in one bracket+round (post-generation, per-round editing).
    // Only matches that haven't started yet are changed, so a live/finished match keeps its Bo.
    if (sub === 'set_round_bo') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const boVal = parseInt(b.bo, 10);
      if (BO_OK.indexOf(boVal) < 0) return bad(res, 'Bo must be 1, 3, 5, or 7');
      const bracket = String(b.bracket || '');
      const round = parseInt(b.round, 10);
      const division = b.division != null ? parseInt(b.division, 10) : null;
      let changed = 0, skipped = 0;
      for (const m of (t.matches || [])) {
        if (m.bracket !== bracket || m.round !== round) continue;
        if (division != null && (m.division || 0) !== division) continue;
        // don't disturb a match already under way or done
        if (m.status === 'live' || m.status === 'done' || (Array.isArray(m.games) && m.games.length)) { skipped++; continue; }
        if (m.bo !== boVal) {
          m.bo = boVal; changed++;
          // A longer series needs faction slots for the extra games; a shorter one leaves the
          // surplus behind harmlessly. Without this a Bo1 raised to Bo3 has no slots for games 2-3.
          initFactionVeto(t, m);
        }
      }
      // keep the stored plan arrays in sync so the format summary reflects the change too
      t.perRoundBo = 1;
      syncPlanFromMatches(t);
      tlog(t, req, b.admin, 'set ' + bracket.toUpperCase() + ' round ' + round + ' to Bo' + boVal + (skipped ? ' (' + skipped + ' in-progress match(es) left as-is)' : ''));
      saveDB();
      return json(res, 200, { ok: true, changed, skipped });
    }

    // A vote for a captain (decision 74): the voter is the logged-in FAF account's own signup,
    // never an id from the request, so nobody can vote for anyone else. `round` is the round the
    // vote was meant for: one arriving after that round closed is refused, not moved on.
    if (sub === 'cap_vote') {
      const sess = currentSession(req);
      if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF to vote' });
      const me = t.players.find(p => p.fafId === sess.fafId);
      if (!me) return json(res, 403, { error: 'You are not one of the voters' });
      const cand = b.candidateId == null || b.candidateId === '' ? null : String(b.candidateId);
      const err = CAPVOTE.castVote(t, me.id, cand, b.round, Date.now());
      if (err) return bad(res, err);
      saveDB();
      return json(res, 200, { ok: true });
    }

    // ---- the bounty auction (decision 103, lib/auction.js) ----
    // The settings, before the draft (or before a later division's draft is built). Turning it off
    // makes the draft a pick draft again.
    if (sub === 'set_auction') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.formation !== 'draft') return bad(res, 'Only a captains draft can be a bounty auction');
      const before = t.status === 'signup' || (t.status === 'draft' && t.draft && (t.draft.waiting || t.draft.voting));
      if (!before) return bad(res, 'The auction settings can only be changed before the draft starts');
      const c = AUCTION.cleanAuctionCfg(b, t.auction);
      if (c.error) return bad(res, c.error);
      const wasOn = AUCTION.auctionOn(t);
      t.auction = c.cfg;
      if (wasOn !== AUCTION.auctionOn(t)) tlog(t, req, b.admin, AUCTION.auctionOn(t) ? 'made the draft a bounty auction' : 'made the draft a pick draft again (no auction)');
      saveDB();
      return json(res, 200, { ok: true, auction: AUCTION.auctionCfgOf(t) });
    }
    // the organizer's controls: start, pause, resume, sell now, take back the lot, undo the last sale
    if (sub === 'auction_ctl') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const A = t.draft && t.draft.auction;
      if (!A || (t.status !== 'draft' && t.status !== 'drafted') || t.draft.waiting || t.draft.voting) return bad(res, 'No bounty auction is running');
      const op = String(b.op || '');
      const lot = A.lot ? A.lot : null;
      const last = A.sales.length ? A.sales[A.sales.length - 1] : null;
      const ev = [];
      const err = AUCTION.control(t, A, op, Date.now(), ev);
      if (err) return bad(res, err);
      const pn = id => { const p = playerById(t, id); return p ? p.name : '?'; };
      const what = {
        start: 'started the ' + auctionLabel(t).toLowerCase(), pause: 'paused the ' + auctionLabel(t).toLowerCase(), resume: 'resumed the ' + auctionLabel(t).toLowerCase(),
        sell: 'ended the bidding on ' + (lot ? pn(lot.playerId) : '?') + ' now', takeback: 'took ' + (lot ? pn(lot.playerId) : '?') + ' back unsold',
        undo: 'undid the last sale (' + (last ? pn(last.playerId) + ' to ' + tTeamName(t, last.teamId) + ', ' + dollars(last.price) : '?') + ')'
      }[op];
      if (what) tlog(t, req, b.admin, what);
      afterAuction(t, ev);
      saveDB();
      return json(res, 200, { ok: true, auction: auctionView(t) });
    }
    // A captain's money: before the start, or while it is paused between players (organizers).
    if (sub === 'auction_money') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const A = AUCTION.auctionOf(t);
      if (!A) return bad(res, 'No bounty auction is running');
      const tid = String(b.teamId || '');
      const err = AUCTION.setMoney(t, A, tid, b.amount);
      if (err) return bad(res, err);
      tlog(t, req, b.admin, 'set the auction money of ' + tTeamName(t, tid) + ' to ' + dollars(A.money[tid]));
      saveDB();
      return json(res, 200, { ok: true, auction: auctionView(t) });
    }
    // Put a player up: the captain whose turn it is, or an organizer for them.
    if (sub === 'auction_nominate') {
      const A = AUCTION.auctionOf(t);
      if (!A) return bad(res, 'No bounty auction is running');
      const capTeam = teamOfSession(t, req);
      const admin = canOrganize(t, req, b);
      let teamId = null;
      if (capTeam && A.base.indexOf(capTeam.id) >= 0 && (capTeam.id === A.turn || !admin)) teamId = capTeam.id;
      else if (admin) teamId = A.turn;
      else return json(res, 403, { error: 'Only the captains can put players up' });
      const ev = [];
      const err = AUCTION.nominate(t, A, teamId, String(b.playerId || ''), b.amount, Date.now(), ev, false);
      if (err) return bad(res, err);
      if (!(capTeam && capTeam.id === teamId)) {
        const p = playerById(t, String(b.playerId || ''));
        tlog(t, req, b.admin, 'put ' + (p ? p.name : '?') + ' up for ' + tTeamName(t, teamId) + ' (for ' + dollars(ev[0] && ev[0].lot ? ev[0].lot.bid : 1) + ')');
      }
      afterAuction(t, ev);
      saveDB();
      return json(res, 200, { ok: true, auction: auctionView(t) });
    }
    // A bid: a captain for their own team, or an organizer for the team they name.
    if (sub === 'auction_bid') {
      const A = AUCTION.auctionOf(t);
      if (!A) return bad(res, 'No bounty auction is running');
      const capTeam = teamOfSession(t, req);
      const admin = canOrganize(t, req, b);
      let teamId = null;
      if (b.teamId && admin) teamId = String(b.teamId);
      else if (capTeam) teamId = capTeam.id;
      else return json(res, 403, { error: 'Only the captains can bid' });
      const ev = [];
      const lotNow = A.lot;
      const err = AUCTION.bid(t, A, teamId, b.lot, b.amount, Date.now(), ev);
      if (err) return bad(res, err);
      if (!(capTeam && capTeam.id === teamId)) {
        const p = lotNow ? playerById(t, lotNow.playerId) : null;
        tlog(t, req, b.admin, 'bid ' + dollars(parseInt(b.amount, 10)) + ' on ' + (p ? p.name : '?') + ' for ' + tTeamName(t, teamId));
      }
      afterAuction(t, ev);
      saveDB();
      return json(res, 200, { ok: true, auction: auctionView(t) });
    }

    if (sub === 'pick') {
      if (t.status !== 'draft' || !t.draft) return bad(res, 'No draft in progress');
      if (t.draft.auction) return bad(res, 'This draft is a bounty auction: the captains bid for their players');
      const d = t.draft;
      if (d.waiting) return bad(res, 'The ' + divisionName(t, d.division) + ' draft has not started yet - its captains are still to be chosen');
      if (d.voting) return bad(res, 'The captains are still being voted for');
      if (d.current >= d.order.length) return bad(res, 'Draft is complete');
      const turnTeamId = d.order[d.current];
      const admin = isAdmin(t, b.token, req) || isOrganizer(t, req);
      const capTeam = teamOfCaptainToken(t, b.token) || teamOfSession(t, req);
      if (!admin && (!capTeam || capTeam.id !== turnTeamId)) return json(res, 403, { error: 'Not your pick' });
      const p = playerById(t, b.playerId);
      if (!p) return bad(res, 'Player not found');
      if (p.teamId) return bad(res, 'Player already picked');
      // not in the pool: left out by the check-in (decision 54), or a request never approved
      if (p.noShow) return bad(res, p.name + ' did not check in, so is not in the draft');
      if (p.pending) return bad(res, 'The signup of ' + p.name + ' was never approved');
      const team = teamById(t, turnTeamId);
      p.teamId = team.id;
      team.playerIds.push(p.id);
      // remember the last pick so it can be undone (by that captain, if next hasn't picked; or by admin anytime)
      d.lastPick = { playerId: p.id, teamId: team.id, atIndex: d.current };
      d.current++;
      tlog(t, req, b.token, tTeamName(t, team.id) + ' drafted ' + p.name);
      finishDraftIfDone(t);
      noteDraftChain(t, d.division || 0);
      sweepCapVote(t);   // the next division's captains by vote: its vote starts now (decision 74)
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'undo_pick') {
      if ((t.status !== 'draft' && t.status !== 'drafted') || !t.draft) return bad(res, 'No draft in progress');
      if (t.draft.auction || (t.draftDone || []).some(d => d.auction)) return bad(res, 'This draft is a bounty auction: undo the last sale on the Auction tab');
      let d = t.draft;
      // The last pick made belongs to the division above when this division is still waiting for
      // its captains, or has not picked anyone yet. Taking it back reopens that draft and takes
      // this division's (unpicked) teams down again - an organizer's call, never a captain's.
      const prevDraft = (t.draftDone || []).length ? t.draftDone[t.draftDone.length - 1] : null;
      if ((d.waiting || d.current === 0) && prevDraft && prevDraft.current > 0) {
        if (!(isAdmin(t, b.token, req) || isOrganizer(t, req))) {
          return json(res, 403, { error: 'Only an organizer can take back a pick from the ' + divisionName(t, prevDraft.division) + ' draft now' });
        }
        const dv = d.division;
        for (const tm of t.teams.filter(x => (x.division || 0) === dv)) {
          for (const pid of tm.playerIds) { const pl = playerById(t, pid); if (pl) pl.teamId = null; }
        }
        t.teams = t.teams.filter(x => (x.division || 0) !== dv);
        if (t.capVotes) delete t.capVotes[CAPVOTE.vkey(dv)];   // its captain vote too (decision 74)
        t.pendingCaptains = [];
        t.draftDone.pop();
        delete prevDraft.done;
        t.draft = prevDraft;
        t.status = 'draft';
        t.subs = [];
        tlog(t, req, b.token, 'reopened the ' + divisionName(t, prevDraft.division) + ' draft (the ' + divisionName(t, dv) + ' draft had not started)');
        d = t.draft;
      }
      let lp = d.lastPick;
      // reconstruct for drafts started before pick-tracking existed: the last team to pick
      // is d.order[d.current-1], and their most recently appended player is that pick.
      if (!lp && d.current > 0) {
        const lastTeamId = d.order[d.current - 1];
        const lastTeam = teamById(t, lastTeamId);
        if (lastTeam && lastTeam.playerIds.length > 0) {
          lp = { playerId: lastTeam.playerIds[lastTeam.playerIds.length - 1], teamId: lastTeamId, atIndex: d.current - 1 };
        }
      }
      if (!lp) return bad(res, 'Nothing to undo');
      const admin = isAdmin(t, b.token, req) || isOrganizer(t, req);
      const capTeam = teamOfCaptainToken(t, b.token) || teamOfSession(t, req);
      // a captain may undo only their own last pick, and only if no one has picked after them
      if (!admin) {
        if (!capTeam || capTeam.id !== lp.teamId) return json(res, 403, { error: 'You can only undo your own pick' });
        if (d.current !== lp.atIndex + 1) return bad(res, 'Too late to undo \u2014 the next pick was already made');
      }
      const p = playerById(t, lp.playerId);
      const team = teamById(t, lp.teamId);
      if (!p || !team) { d.lastPick = null; saveDB(); return bad(res, 'Cannot undo (pick data missing)'); }
      tlog(t, req, b.token, 'undid the draft pick of ' + p.name + ' (' + team.name + ')');
      // reverse it
      p.teamId = null;
      team.playerIds = team.playerIds.filter(id => id !== p.id);
      d.current = lp.atIndex;   // put the turn back to that pick
      d.lastPick = null;        // only one level of undo
      // if the draft had completed, it's active again
      if (d.done) { d.done = false; }
      if (t.status === 'drafted') { t.status = 'draft'; t.subs = []; }
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Assign which team is A vs B for a match's veto (organizer only; before the veto starts).
    if (sub === 'veto_setab') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const m = matchById(t, b.matchId);
      if (!m || !m.veto) return bad(res, 'No veto for this match');
      if (m.veto.stepIndex > 0) return bad(res, 'The veto has already started');
      const aTeam = b.teamA;
      if (aTeam !== m.team1 && aTeam !== m.team2) return bad(res, 'teamA must be one of the two teams');
      m.veto.teamA = aTeam;
      m.veto.teamB = aTeam === m.team1 ? m.team2 : m.team1;
      tlog(t, req, b.admin, 'set the veto sides (A/B) of ' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2));
      saveDB();
      return json(res, 200, { ok: true });
    }

    // ---- Team A / Team B by a roll (decision 116) ----
    // Nuggets: "it should be decided based on rolling. Each player should be able to roll, and the
    // winner of the roll decides if he wants to be A or B (and it shows the ban/pick order for A and
    // B so its clear)". Each player (a team's captain) rolls 1-100 once; a tie, and both roll again;
    // the higher roll chooses its side. The rolls go into the match chat. An organizer can still set
    // A and B outright (veto_setab).
    if (sub === 'veto_roll' || sub === 'veto_rollside') {
      if (!t.veto || !t.veto.enabled) return bad(res, 'Vetoes are not enabled for this tournament');
      if (t.veto.abMode !== 'roll') return bad(res, 'In this tournament Team A and Team B are not decided by a roll');
      const m = matchById(t, b.matchId);
      if (!m || !m.veto) return bad(res, 'No veto for this match');
      if (m.status === 'done' || m.veto.done) return bad(res, 'This match\u2019s veto is over');
      if (m.veto.teamA && m.veto.teamB) return bad(res, 'Team A and Team B are already decided');
      const capTeam = teamOfCaptainToken(t, b.token) || teamOfSession(t, req);
      const mine = (capTeam && (capTeam.id === m.team1 || capTeam.id === m.team2)) ? capTeam.id : null;
      const sess = currentSession(req);
      const room = 'match:' + m.id;
      const R = m.veto.roll = m.veto.roll || { n: {} };
      if (sub === 'veto_roll') {
        const side = mine;
        if (!side) return json(res, 403, { error: 'Only the two players in this match roll' });
        if (R.win) return bad(res, tTeamName(t, R.win) + ' has won the roll and chooses Team A or Team B');
        if (R.n[side] != null) return bad(res, tTeamName(t, side) + ' has already rolled');
        const n = vetoRollNumber();
        R.n[side] = n;
        delete R.tie;
        chatSysPush(t, room, tTeamName(t, side) + ' rolled ' + n + ' (1\u2013100) for Team A / Team B.', sess && sess.fafId);
        const other = side === m.team1 ? m.team2 : m.team1;
        if (R.n[other] != null) {
          if (R.n[other] === n) {
            chatSysPush(t, room, 'A tie at ' + n + ': both roll again.');
            R.tie = n;
            R.n = {};
          } else {
            R.win = R.n[other] > n ? other : side;
            chatSysPush(t, room, tTeamName(t, R.win) + ' wins the roll (' + Math.max(n, R.n[other]) + ' to ' + Math.min(n, R.n[other]) + ') and chooses Team A or Team B.');
          }
        }
        saveDB();
        return json(res, 200, { ok: true, n, win: R.win || null, tie: R.tie || null });
      }
      // the winner chooses
      if (!R.win) return bad(res, 'Both players roll first');
      if (mine !== R.win) return json(res, 403, { error: tTeamName(t, R.win) + ' won the roll and chooses' });
      const ab = b.side === 'A' || b.side === 'B' ? b.side : null;
      if (!ab) return bad(res, 'Choose Team A or Team B');
      const other = R.win === m.team1 ? m.team2 : m.team1;
      m.veto.teamA = ab === 'A' ? R.win : other;
      m.veto.teamB = ab === 'A' ? other : R.win;
      R.chose = ab;
      chatSysPush(t, room, tTeamName(t, R.win) + ' chose Team ' + ab + ': ' + tTeamName(t, m.veto.teamA) + ' is Team A, ' + tTeamName(t, m.veto.teamB) + ' is Team B.');
      tlog(t, req, b.token, 'won the roll and chose Team ' + ab + ' in ' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2));
      saveDB();
      return json(res, 200, { ok: true, teamA: m.veto.teamA });
    }

    // ---- predictions: make or change one's own ----
    // Anyone logged in with FAF, for a stage that is open (its matches are known and none has been
    // played). Only picks that fit the bracket are kept: a pick has to be one of the two teams the
    // earlier picks put into that match. Saving part of a bracket is fine; it can be finished later.
    if (sub === 'predict') {
      const sess = currentSession(req);
      if (!sess || !sess.fafId) return json(res, 401, { error: 'Log in with FAF to make a prediction' });
      if (t.predict && t.predict.off) return bad(res, 'Predictions are switched off for this tournament');
      const s = PRED.stagesOf(t, PRED_CTX).find(x => x.key === String(b.stage || 's1'));
      if (!s) return bad(res, 'There is nothing to predict here');
      if (s.state === 'upcoming') return bad(res, s.why || 'Predictions are not open yet');
      if (s.state !== 'open') return bad(res, 'Predictions for the ' + s.label + ' are closed');
      const fid = String(sess.fafId);
      if (!t.predictions) t.predictions = {};
      const cur = t.predictions[fid] || {};
      cur.name = cleanName(sess.fafName || '', 60) || cur.name || ('FAF ' + fid);
      if (b.clear) {
        delete cur[s.key];
        if (Object.keys(cur).some(k => k !== 'name')) t.predictions[fid] = cur; else delete t.predictions[fid];
        saveDB();
        return json(res, 200, { ok: true, cleared: 1 });
      }
      const c = PRED.cleanPicks(t, s, b.picks);
      if (!c.count) return bad(res, s.kind === 'champion' ? 'Choose who wins' : (s.kind === 'records' ? 'Give at least one team a record' : 'Pick the winner of at least one match'));
      cur[s.key] = { at: now(), layout: s.layout || null, picks: c.picks };
      t.predictions[fid] = cur;
      saveDB();
      return json(res, 200, { ok: true, count: c.count, total: c.total, picks: c.picks });
    }

    // ---- predictions: settings (organizer) ----
    // on/off, the prize for a perfect prediction and its picture (decision 111), and closing a stage
    // early (or reopening it while none of its matches has been played).
    if (sub === 'predict_config') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const pr = Object.assign({}, t.predict || {});
      const did = [];
      if (b.on !== undefined) {
        const off = !b.on;
        if (off !== !!pr.off) { if (off) pr.off = 1; else delete pr.off; did.push(off ? 'switched predictions off' : 'switched predictions on'); }
      }
      if (b.prize !== undefined) {
        const prize = cleanName(String(b.prize || ''), 120);
        if (prize !== (pr.prize || '')) { if (prize) pr.prize = prize; else delete pr.prize; did.push(prize ? 'set the prize for a perfect prediction: ' + prize : 'removed the prediction prize'); }
      }
      if (b.close || b.reopen) {
        const key = String(b.close || b.reopen);
        const s = PRED.stagesOf(t, PRED_CTX).find(x => x.key === key);
        if (!s) return bad(res, 'There is no such prediction stage');
        pr.locked = Object.assign({}, pr.locked || {});
        if (b.close) {
          if (s.state !== 'open') return bad(res, 'Predictions for the ' + s.label + ' are not open');
          pr.locked[key] = { at: now(), by: 'organizer', keys: PRED.stageKeys(t, s) };
          did.push('closed predictions for the ' + s.label);
        } else {
          if (!pr.locked[key]) return bad(res, 'Predictions for the ' + s.label + ' are not closed');
          if (t.status === 'finished' || (s.matches || []).some(PRED.playedMatch)) return bad(res, 'A match of the ' + s.label + ' has been played, so its predictions stay closed');
          delete pr.locked[key];
          did.push('reopened predictions for the ' + s.label);
        }
        if (!Object.keys(pr.locked).length) delete pr.locked;
      }
      // the prize's picture (an avatar, say): a data URL, kept with the description pictures, up to 5MB.
      // Last, so nothing above can refuse the request after the file is written.
      if (b.prizeImageRemove) {
        if (pr.prizeImg) { deleteDescImage(pr.prizeImg); delete pr.prizeImg; did.push('removed the picture of the prediction prize'); }
      } else if (b.prizeImage !== undefined) {
        let fname;
        try { fname = saveDescImage(b.prizeImage); } catch (e) { return bad(res, e.message); }
        const had = pr.prizeImg;
        if (had) deleteDescImage(had);
        pr.prizeImg = fname;
        did.push(had ? 'replaced the picture of the prediction prize' : 'added a picture for the prediction prize');
      }
      if (Object.keys(pr).length) t.predict = pr; else delete t.predict;
      for (const d of did) tlog(t, req, b.admin, d);
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Perform the next veto step (a ban or a pick, per the sequence).
    // ---- faction veto: settings (organizer) ----
    // 1v1 only. `picks` must exceed `bans`, otherwise an opponent could ban every faction a
    // player nominated and leave the game unresolvable.
    if (sub === 'fveto_config') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      if (t.teamSize !== 1 || t.competition === 'ffa') return bad(res, 'Faction vetoes are only available for 1v1 tournaments');
      const enabled = b.enabled ? 1 : 0;
      const bans = Math.max(1, Math.min(2, parseInt(b.bans, 10) || 1));
      const picks = parseInt(b.picks, 10) || 0;
      if (enabled && !(picks > bans)) return bad(res, 'Picks must be higher than bans (' + bans + ' ban' + (bans === 1 ? '' : 's') + ' needs at least ' + (bans + 1) + ' picks), otherwise every pick could be banned');
      if (enabled && picks > 3) return bad(res, 'At most 3 picks');
      t.fveto = { enabled, bans, picks: enabled ? picks : (t.fveto ? t.fveto.picks : 2) };
      // Retro-fit onto (or strip from) every live match, the same way map vetoes can be toggled
      // mid-bracket. A match that already has a result is left alone.
      for (const m of (t.matches || [])) {
        if (m.status === 'done') continue;
        if (enabled) initFactionVeto(t, m);
        else m.fveto = null;
      }
      saveDB();
      tlog(t, req, b.admin, enabled ? ('enabled faction vetoes (' + bans + ' ban' + (bans === 1 ? '' : 's') + ', ' + picks + ' picks)') : 'disabled faction vetoes');
      return json(res, 200, { ok: true, fveto: t.fveto });
    }

    // ---- faction veto: a competitor submits one ban or pick ----
    // Deliberately NOT actionable by the organizer on someone's behalf: the whole point is that
    // nobody but the player knows their choices, and an organizer proxy would break that.
    if (sub === 'fveto_action') {
      if (!factionVetoOn(t)) return bad(res, 'Faction vetoes are not enabled for this tournament');
      const m = matchById(t, b.matchId);
      if (!m) return bad(res, 'Match not found');
      if (!m.fveto) return bad(res, 'No faction veto for this match');
      if (m.status === 'done') return bad(res, 'This match already has a result');
      const myTeam = teamOfCaptainToken(t, b.token) || teamOfSession(t, req);
      if (!myTeam) return json(res, 403, { error: 'Only the two competitors can make faction choices' });
      const sideKey = factionSideKey(m, myTeam.id);
      if (!sideKey) return json(res, 403, { error: 'You are not in this match' });
      const g = String(parseInt(b.game, 10) || 0);
      const game = m.fveto.games[g];
      if (!game) return bad(res, 'No such game in this series');
      // One game at a time, after the map veto (decision 55): say which comes first.
      const wait = factionGameWait(m, g);
      if (wait === 'maps') return bad(res, 'Factions come after the map veto. Finish the map veto first, then game 1\u2019s factions open.');
      if (wait) return bad(res, 'One game at a time: game ' + g + '\u2019s factions open once both players have finished game ' + wait + '\u2019s.');
      const side = game[sideKey];
      const step = factionNextStep(m.fveto, side);
      if (!step) return bad(res, 'You have already finished your faction choices for this game');
      const faction = String(b.faction || '').toLowerCase().trim();
      if (FACTIONS.indexOf(faction) < 0) return bad(res, 'Unknown faction');
      // No repeats within your own bans, or within your own picks. (Banning a faction you also
      // pick is allowed: a ban denies it to your opponent, it does not deny it to you.)
      const list = step.action === 'ban' ? side.bans : side.picks;
      if (list.indexOf(faction) >= 0) return bad(res, 'You already chose that faction for this step');
      list.push(faction);
      if (!factionNextStep(m.fveto, side)) side.done = true;
      factionResolve(m.fveto, game);
      saveDB();
      // The log records only that a choice was made - never which faction, or the secret leaks
      // to anyone who can read the tournament log.
      tlog(t, req, b.token, tTeamName(t, myTeam.id) + ' made a faction ' + step.action + ' for game ' + g + ' (' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + ')');
      return json(res, 200, { ok: true, done: !!side.done });
    }

    // ---- faction veto: organizer clears one side's choices (misclick / substitution) ----
    if (sub === 'fveto_reset') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const m = matchById(t, b.matchId);
      if (!m || !m.fveto) return bad(res, 'No faction veto for this match');
      const g = String(parseInt(b.game, 10) || 0);
      const game = m.fveto.games[g];
      if (!game) return bad(res, 'No such game in this series');
      const which = b.side === 't1' || b.side === 't2' ? b.side : null;
      if (which) { game[which] = { bans: [], picks: [], done: false }; }
      else { m.fveto.games[g] = newFactionGame(); }
      game.result = null;
      m.fveto.games[g].result = null;
      saveDB();
      tlog(t, req, b.admin, 'reset faction choices for game ' + g + ' (' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + ')');
      return json(res, 200, { ok: true });
    }

    if (sub === 'veto_action') {
      if (!t.veto || !t.veto.enabled) return bad(res, 'Vetoes are not enabled for this tournament');
      const m = matchById(t, b.matchId);
      if (!m) return bad(res, 'Match not found');
      if (!m.veto) return bad(res, 'No veto in progress for this match');
      if (m.veto.done) return bad(res, 'The veto is already complete for this match');
      // Defence in depth: a match with a result can't be vetoed, even if stored data predates
      // vetoes being auto-closed at finalize time.
      if (m.status === 'done') return bad(res, 'This match already has a result \u2014 its veto is closed');
      if (!m.veto.teamA || !m.veto.teamB) return bad(res, 'The organizer has not set Team A / Team B for this match yet');
      const cur = vetoCurrentStep(m);
      if (!cur) return bad(res, 'No veto step pending');

      const admin = isAdmin(t, b.token, req) || isOrganizer(t, req);
      const capTeam = teamOfCaptainToken(t, b.token) || teamOfSession(t, req);
      if (!admin && !capTeam) return json(res, 403, { error: 'Only the match captains or the organizer can act' });
      // the acting team must be whoever's turn it is (organizer may act on their behalf)
      if (!admin && capTeam.id !== cur.team) return bad(res, 'Not your turn');
      if (admin && b.asTeam && b.asTeam !== cur.team) return bad(res, 'It is the other team\u2019s turn');

      const map = String(b.map || '').trim();
      const idx = m.veto.remaining.findIndex(x => x.toLowerCase() === map.toLowerCase());
      if (idx < 0) return bad(res, 'That map is not available');

      const taken = m.veto.remaining.splice(idx, 1)[0];
      if (cur.action === 'ban') {
        m.veto.banned.push({ map: taken, by: cur.team });
      } else { // pick -> next game slot
        const gameNum = m.veto.picks.length + 1;
        m.veto.picks.push({ map: taken, by: cur.team, game: gameNum });
      }
      const vMapName = (mapById(t, taken) || {}).name || taken;
      tlog(t, req, b.admin || b.token, tTeamName(t, cur.team) + ' ' + (cur.action === 'ban' ? 'banned' : 'picked') + ' ' + vMapName + ' (' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + ')');
      vetoAdvance(t, m);
      saveDB();
      return json(res, 200, { ok: true });
    }

    // Undo the last veto step (organizer only) — for misclicks.
    if (sub === 'veto_undo') {
      if (!canOrganize(t, req, b)) return json(res, 403, { error: 'Organizer rights required' });
      const m = matchById(t, b.matchId);
      if (!m || !m.veto) return bad(res, 'No veto for this match');
      if (m.veto.stepIndex === 0 && !m.veto.done) return bad(res, 'Nothing to undo');
      // step back one
      if (m.veto.done) { m.veto.done = false; m.veto.decider = null; }
      if (m.veto.stepIndex > 0) m.veto.stepIndex--;
      const step = m.veto.sequence[m.veto.stepIndex];
      if (step) {
        // pull the map that was banned/picked at this step back into remaining
        let restored = null;
        if (step.action === 'ban' && m.veto.banned.length) restored = m.veto.banned.pop().map;
        else if (step.action === 'pick' && m.veto.picks.length) restored = m.veto.picks.pop().map;
        if (restored) m.veto.remaining.push(restored);
      }
      tlog(t, req, b.admin, 'undid the last veto step (' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + ')');
      saveDB();
      return json(res, 200, { ok: true });
    }

    // team of which the logged-in viewer (or captain token) is a MEMBER — reporting rights
    function memberTeamOf(reqBody) {
      const byTok = teamOfCaptainToken(t, reqBody && reqBody.token);
      if (byTok) return byTok;
      const sess = currentSession(req);
      if (!sess || !sess.fafId) return null;
      const mine = t.players.find(pl => pl.fafId === sess.fafId);
      if (!mine || !mine.teamId) return null;
      return teamById(t, mine.teamId);
    }

    if (sub === 'report_submit') {
      // A member of either team submits a (running) score with replay IDs for the new games.
      // It only counts once a member of the OTHER team (or the organizer) confirms it.
      if (t.playerReporting === false) return bad(res, 'Only the organizer reports scores in this tournament');
      if (t.status !== 'running' && t.status !== 'finished') return bad(res, 'Bracket not running');
      const m = matchById(t, b.matchId);
      if (!m) return bad(res, 'Match not found');
      if (m.bracket === 'ffa') return bad(res, 'FFA results are reported by captains or the organizer directly');
      const myTeam = memberTeamOf(b);
      if (!myTeam || (myTeam.id !== m.team1 && myTeam.id !== m.team2)) {
        return json(res, 403, { error: 'Only players in this match can submit its score' });
      }
      if (m.status === 'done') return bad(res, 'The series is decided \u2014 only the organizer can correct it');
      if (m.status !== 'ready' && m.status !== 'live') return bad(res, 'Match not ready yet');
      // Game by game (decision 122): the games played since the confirmed score, each with its map,
      // its winner (or a draw) and its replay; the score is counted from them. One game or the whole
      // series at once, and the opponent confirms the lot once.
      if (t.gameResults) {
        const c1 = m.score1 != null && m.score1 >= 0 ? m.score1 : (m.hcap ? 1 : 0);
        const c2 = m.score2 != null && m.score2 >= 0 ? m.score2 : 0;
        const g = cleanGameRows(t, m, b.games, { from1: c1, from2: c2, base: Math.max(0, c1 - (m.hcap ? 1 : 0) + c2), needReplay: true, player: true });
        if (g.error) return bad(res, g.error);
        if (!g.rows.length) return bad(res, 'Add the games played');
        m.pendingReport = { score1: g.w1, score2: g.w2, games: g.rows,
          replayIds: g.rows.filter(r => r.winner).map(r => r.replay),
          drawReplayIds: g.rows.filter(r => !r.winner && r.replay).map(r => r.replay),
          byTeam: myTeam.id, byName: actorOf(req, b).name || myTeam.name, at: now() };
        PRED.stampLocks(t, PRED_CTX);
        tlog(t, req, b.token, 'submitted ' + g.rows.length + ' game' + (g.rows.length === 1 ? '' : 's') + ' (' + g.w1 + '\u2013' + g.w2 + ') for ' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + ' (awaiting confirmation)');
        saveDB();
        return json(res, 200, { ok: true, pending: 1 });
      }
      const maxW = Math.ceil(m.bo / 2);
      const s1 = parseInt(b.score1, 10), s2 = parseInt(b.score2, 10);
      if (!(s1 >= 0 && s2 >= 0 && s1 <= maxW && s2 <= maxW)) return bad(res, 'Scores must be between 0 and ' + maxW);
      if (m.hcap && s1 < 1) return bad(res, 'This grand final starts 1-0 (upper bracket advantage)');
      if (s1 === maxW && s2 === maxW) return bad(res, 'Both teams cannot reach ' + maxW);
      const cur1 = m.score1 != null ? m.score1 : (m.hcap ? 1 : 0);
      const cur2 = m.score2 != null ? m.score2 : 0;
      if (s1 < cur1 || s2 < cur2) return bad(res, 'Scores can only go up from the confirmed ' + cur1 + '\u2013' + cur2 + ' \u2014 ask the organizer to correct a wrong score');
      const newGames = (s1 + s2) - (cur1 + cur2);
      if (newGames < 1) return bad(res, 'Nothing new to report \u2014 the confirmed score is already ' + cur1 + '\u2013' + cur2);
      // replay IDs: exactly one per newly reported game
      let ids = Array.isArray(b.replayIds) ? b.replayIds.map(x => String(x).trim().replace(/\D/g, '').slice(0, 24)).filter(Boolean) : [];
      if (ids.length !== newGames) return bad(res, 'Provide exactly ' + newGames + ' replay ID' + (newGames === 1 ? '' : 's') + ' \u2014 one for each newly reported game');
      // Optional: games that ended in a draw were replayed and produce no score, but their
      // replay IDs are still worth keeping (casters, archive). Any Bo, including Bo1.
      const drawIds = Array.isArray(b.drawReplayIds) ? b.drawReplayIds.map(x => String(x).trim().replace(/\D/g, '').slice(0, 24)).filter(Boolean).slice(0, 10) : [];
      m.pendingReport = { score1: s1, score2: s2, replayIds: ids, drawReplayIds: drawIds, byTeam: myTeam.id, byName: actorOf(req, b).name || myTeam.name, at: now() };
      PRED.stampLocks(t, PRED_CTX);   // a submitted score closes the predictions, like a result
      tlog(t, req, b.token, 'submitted ' + s1 + '\u2013' + s2 + ' for ' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + ' (awaiting confirmation)');
      saveDB();
      return json(res, 200, { ok: true, pending: 1 });
    }

    if (sub === 'report_confirm') {
      // A member of the OTHER team (or the organizer) accepts or rejects the pending submission.
      if (t.status !== 'running' && t.status !== 'finished') return bad(res, 'Bracket not running');
      const m = matchById(t, b.matchId);
      if (!m) return bad(res, 'Match not found');
      if (!m.pendingReport) return bad(res, 'Nothing awaiting confirmation on this match');
      const admin = isAdmin(t, b.token, req) || isOrganizer(t, req);
      if (!admin) {
        const myTeam = memberTeamOf(b);
        const other = m.pendingReport.byTeam === m.team1 ? m.team2 : m.team1;
        if (!myTeam || myTeam.id !== other) return json(res, 403, { error: 'Only the opposing team (or the organizer) can confirm this score' });
      }
      const pr = m.pendingReport;
      m.pendingReport = null;
      if (!b.accept) {
        tlog(t, req, b.token, 'rejected the submitted score ' + pr.score1 + '\u2013' + pr.score2 + ' for ' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2));
        saveDB();
        return json(res, 200, { ok: true, rejected: 1 });
      }
      tlog(t, req, b.token, 'confirmed ' + pr.score1 + '\u2013' + pr.score2 + ' for ' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2));
      if (m.status === 'done') return bad(res, 'The series was decided in the meantime');
      if (Array.isArray(pr.games) && pr.games.length) m.games = (m.games || []).concat(pr.games);
      m.replayIds = (m.replayIds || []).concat(pr.replayIds);
      if (pr.drawReplayIds && pr.drawReplayIds.length) m.drawReplayIds = (m.drawReplayIds || []).concat(pr.drawReplayIds).slice(0, 15);
      const maxW = Math.ceil(m.bo / 2);
      if (pr.score1 === maxW || pr.score2 === maxW) {
        finalizeMatch(t, m, pr.score1, pr.score2);
      } else {
        m.score1 = pr.score1; m.score2 = pr.score2;
        m.status = 'live';
        PRED.stampLocks(t, PRED_CTX);
      }
      saveDB();
      return json(res, 200, { ok: true });
    }

    if (sub === 'report') {
      if (t.status !== 'running' && t.status !== 'finished') return bad(res, 'Bracket not running');
      const m = matchById(t, b.matchId);
      if (!m) return bad(res, 'Match not found');
      const admin = isAdmin(t, b.token, req) || isOrganizer(t, req);
      // Players no longer report directly: they submit via report_submit and the opponent
      // confirms (report_confirm). Direct /report is the organizer override. FFA keeps the
      // captain path (winner selection, no scores/replays).
      const capTeam = teamOfCaptainToken(t, b.token) || teamOfSession(t, req);
      if (!admin && m.bracket !== 'ffa') {
        return json(res, 403, { error: t.playerReporting === false
          ? 'Only the organizer reports scores in this tournament'
          : 'Submit your score with the report button \u2014 it needs replay IDs and your opponent\u2019s confirmation' });
      }

      // ---- FFA ----
      if (m.bracket === 'ffa') {
        if (!admin && (!capTeam || m.entrants.indexOf(capTeam.id) < 0)) {
          return json(res, 403, { error: 'Only participants or the organizer can report this match' });
        }
        if (m.status === 'done') {
          if (!admin) return bad(res, 'Already reported — only the organizer can correct it');
          if (t.matches.some(x => x.bracket === 'ffa' && x.round > m.round)) {
            return bad(res, 'The next round was already generated — cannot correct');
          }
          // undo
          for (const eid of m.entrants) {
            const lt = teamById(t, eid);
            if (lt) { lt.eliminated = false; lt.out = null; }
          }
          m.winners = [];
          m.points = null;
          m.status = 'ready';
          t.championTeamId = null;
          if (t.status === 'finished') t.status = 'running';
        }
        if (m.status !== 'ready') return bad(res, 'Match not ready');

        if (t.ffaCfg.mode === 'points' && !m.isFinal) {
          // points per entrant
          const pts = (b.points && typeof b.points === 'object') ? b.points : {};
          const stored = {};
          for (const eid of m.entrants) {
            const v = parseInt(pts[eid], 10);
            if (!(v >= 0 && v <= 1000)) return bad(res, 'Enter points (0\u20131000) for every player');
            stored[eid] = v;
          }
          m.points = stored;
          m.status = 'done';
          ffaAfterReport(t);
          PRED.stampLocks(t, PRED_CTX);
          saveDB();
          return json(res, 200, { ok: true });
        }

        const roundMatchCount = t.matches.filter(x => x.bracket === 'ffa' && x.round === m.round).length;
        const isFinal = m.isFinal || roundMatchCount === 1;
        const need = isFinal ? 1 : Math.min(t.ffaCfg.advance, m.entrants.length - 1);
        const win = Array.isArray(b.winners) ? b.winners.filter(id => m.entrants.indexOf(id) >= 0) : [];
        if (win.length !== need) return bad(res, 'Select exactly ' + need + ' winner' + (need > 1 ? 's' : ''));
        m.winners = win;
        m.status = 'done';
        if (t.ffaCfg.mode !== 'points') {
          for (const eid of m.entrants) {
            if (win.indexOf(eid) < 0) {
              const lt = teamById(t, eid);
              if (lt) { lt.eliminated = true; lt.out = { bracket: 'ffa', round: m.round }; }
            }
          }
        }
        ffaAfterReport(t);
        PRED.stampLocks(t, PRED_CTX);
        saveDB();
        return json(res, 200, { ok: true });
      }

      // ---- 1v1-style matches (wb / lb / gf / sw) ----
      if (!admin && (!capTeam || (capTeam.id !== m.team1 && capTeam.id !== m.team2))) {
        return json(res, 403, { error: 'Only the two captains or the organizer can report this match' });
      }

      // Game by game (decision 122): the organizer sends the whole series' games, which replace the
      // stored ones, and the score is counted from them (it may come along, and must then agree). None
      // at all is a result without games: a forfeit, or a decision.
      let gameRows = null;
      if (t.gameResults && Array.isArray(b.games)) {
        const head = m.hcap ? 1 : 0;
        const g = cleanGameRows(t, m, b.games, { from1: head, from2: 0, base: 0 });
        if (g.error) return bad(res, g.error);
        gameRows = g.rows;
        const blank = (b.score1 === undefined || b.score1 === '') && (b.score2 === undefined || b.score2 === '');
        if (gameRows.length || !(b.forfeit && !b.winner && blank)) {
          if (!blank && (parseInt(b.score1, 10) !== g.w1 || parseInt(b.score2, 10) !== g.w2)) {
            return bad(res, 'The score has to match the games: ' + g.w1 + '\u2013' + g.w2);
          }
          b.score1 = String(g.w1); b.score2 = String(g.w2);
        }
        b.replayIds = gameRows.filter(r => r.winner).map(r => r.replay).filter(Boolean);
        b.drawReplayIds = gameRows.filter(r => !r.winner).map(r => r.replay).filter(Boolean);
      }
      const keepGames = () => { if (gameRows) { if (gameRows.length) m.games = gameRows; else delete m.games; } };

      // Everything that can refuse a CORRECTION is checked before it reopens the match. It used to
      // be checked after: a correction with a typo in it (a 3 in a Bo3) was refused, but the match
      // had already been reopened and stayed that way - and a reopened Swiss match underneath
      // playoffs that were made from its old result leaves those playoffs quietly wrong.
      if (m.status === 'done' && admin) {
        const inMatch = id => id === m.team1 || id === m.team2;
        const top = Math.ceil(m.bo / 2);
        const blank = (b.score1 === undefined || b.score1 === '') && (b.score2 === undefined || b.score2 === '');
        let refusal = null;
        if (b.forfeit && !b.winner && blank) {
          const ff = String(b.forfeit);
          const other = ff === m.team1 ? m.team2 : m.team1;
          if (!inMatch(ff)) refusal = 'Forfeiting team is not in this match';
          else if (!other || other === 'BYE') refusal = 'The opponent is not set yet';
        } else {
          const a = parseInt(b.score1, 10), c = parseInt(b.score2, 10);
          if (!(a >= 0 && c >= 0 && a <= top && c <= top)) refusal = 'Scores must be between 0 and ' + top;
          else if (m.hcap && a < 1) refusal = 'This grand final starts 1-0 (upper bracket advantage)';
          else if (a === top && c === top) refusal = 'Both teams cannot reach ' + top;
          else if (b.winner && !inMatch(b.winner)) refusal = 'Winner must be one of the two teams';
          else if (!b.winner && b.forfeit && !inMatch(String(b.forfeit))) refusal = 'Forfeiting team is not in this match';
        }
        if (refusal) return bad(res, refusal);
      }

      // A corrected Swiss result can change who reached the playoffs. Remember what the playoffs
      // were made from, so they can be made again if it moved (settlePlayoffsAfterCorrection).
      let playoffsFrom = null;
      // whose playoffs a correction can move: with divisions the match's own division's (decision 87)
      let playoffsAt = t;
      if (m.status === 'done') {
        if (!admin) return bad(res, 'Already reported — only the organizer can correct it');
        if (m.bracket === 'sw') {
          // the final of this match's own division: another division's final has nothing to do with it
          const gf = t.matches.find(x => x.bracket === 'gf' && (x.division || 0) === (m.division || 0));
          if (gf && swissMatchStarted(gf)) {
            return bad(res, 'The final has already started, so the Swiss results can no longer be corrected');
          }
          // Deciders for the final (decision 80) are drawn from the whole table: once one has started,
          // the table is history. Until then a correction draws them (and the final) again if needed.
          if (t.matches.some(x => x.bracket === 'dc' && (x.division || 0) === (m.division || 0) && swissMatchStarted(x))) {
            return bad(res, 'The deciders for the final have already started, so the Swiss results can no longer be corrected');
          }
          const pv = (divisionsOn(t) && m.division) ? swissDivisionView(t, m.division) : t;
          // Once the playoffs are being played the Swiss stage is history.
          if (playoffsMade(pv) && playoffsLocked(pv)) return bad(res, 'The playoffs have already started, so Swiss results can no longer be corrected');
          // Later rounds of its teams played on top of it no longer stop a correction (decision 95,
          // Nuggets: "I need to change the score. Doesnt need to change the matching...."): the records
          // follow it, the rounds already drawn stay as they were drawn, and the rounds still to come
          // are paired from the corrected records. Such a result must still have a winner (a match
          // reopened under later rounds would hold its teams up), and with record cuts it must not
          // change whether a team is through, out or still playing: the rounds after it were drawn
          // from who was still playing, and could never be put right.
          const later = t.matches.some(x => x.bracket === 'sw' && x.round > m.round && (x.status === 'live' || x.status === 'done' || x.status === 'bye') &&
            (x.team1 === m.team1 || x.team1 === m.team2 || x.team2 === m.team1 || x.team2 === m.team2));
          if (later) {
            const top = Math.ceil(m.bo / 2);
            const a = parseInt(b.score1, 10), c = parseInt(b.score2, 10);
            const win = b.winner ? String(b.winner)
              : b.forfeit ? (String(b.forfeit) === m.team1 ? m.team2 : m.team1)
              : (a === top && c < top) ? m.team1 : (c === top && a < top) ? m.team2 : null;
            if (!win) return bad(res, 'Later rounds have been played since, so the corrected result needs a winner');
            if (win !== m.winner && swissCuts(pv).on) {
              const before = swissRecord(pv);
              const w0 = m.winner, l0 = m.loser;
              m.winner = win; m.loser = win === m.team1 ? m.team2 : m.team1;
              const after = swissRecord(pv);
              m.winner = w0; m.loser = l0;
              const moved = [m.team1, m.team2].find(id => before[id] && after[id] && before[id].state !== after[id].state);
              if (moved) {
                return bad(res, 'Later rounds have been played since, and with record cuts this correction would change whether '
                  + tTeamName(t, moved) + ' is through, out or still playing, so it cannot be made');
              }
            }
          }
          if (playoffsMade(pv)) {
            playoffsFrom = playoffSig(pv);
            playoffsAt = pv;
          }
          m.status = 'ready'; m.winner = null; m.loser = null;
        } else if (m.bracket === 'dc') {
          // A decider for the Swiss final (decision 80): the deciders after it and the final are drawn
          // from its result, so it can be corrected until one of them has started; they are drawn
          // again from the corrected result.
          const div = m.division || 0;
          if (t.matches.some(x => x !== m && (x.division || 0) === div && ((x.bracket === 'dc' && x.round > m.round) || x.bracket === 'gf') && swissMatchStarted(x))) {
            return bad(res, 'Later matches already played \u2014 cannot correct');
          }
          m.status = 'ready'; m.winner = null; m.loser = null;
        } else {
          // The last matches of a qualifying bracket feed its playoffs (decision 84): corrected only
          // while no playoff match has started, and the playoffs then follow the corrected result.
          if (elimStaged(t) && (m.bracket === 'qw' || m.bracket === 'ql') && t.stage2.built) {
            if (playoffsLocked(t)) return bad(res, 'The playoffs have already started, so results of the qualifying bracket can no longer be corrected');
            playoffsFrom = elimPlayoffSig(t);
          }
          const err = undoMatch(t, m);
          if (err) return bad(res, err);
        }
      }

      if (m.status !== 'ready' && m.status !== 'live') return bad(res, 'Match not ready yet');
      const maxW = Math.ceil(m.bo / 2);

      // Forfeit shorthand: {forfeit: loserId} with no score/winner still works — derive the winner
      // as the other team and mark the loser FF (-1). A score and/or explicit winner can also be
      // supplied (handled by the normal path below), e.g. a 1-1 that ended in a forfeit.
      const noScore = (b.score1 === undefined || b.score1 === '') && (b.score2 === undefined || b.score2 === '');
      if (b.forfeit && !b.winner && noScore) {
        if (!admin) return json(res, 403, { error: 'Only the organizer can record a forfeit' });
        const ffId = String(b.forfeit);
        if (ffId !== m.team1 && ffId !== m.team2) return bad(res, 'Forfeiting team is not in this match');
        const winId = ffId === m.team1 ? m.team2 : m.team1;
        if (!winId || winId === 'BYE') return bad(res, 'The opponent is not set yet');
        m.forfeit = ffId;
        m.pendingReport = null;
        keepGames();
        const fs1 = ffId === m.team1 ? -1 : maxW, fs2 = ffId === m.team1 ? maxW : -1;
        tlog(t, req, b.token, tTeamName(t, ffId) + ' forfeited vs ' + tTeamName(t, winId) + ' \u2014 win awarded to ' + tTeamName(t, winId) + (m.status === 'done' ? ' (correction)' : ''));
        finalizeMatch(t, m, fs1, fs2, winId);
        settlePlayoffsAfterCorrection(playoffsAt, playoffsFrom);
        saveDB();
        return json(res, 200, { ok: true });
      }
      const s1 = parseInt(b.score1, 10), s2 = parseInt(b.score2, 10);
      if (!(s1 >= 0 && s2 >= 0 && s1 <= maxW && s2 <= maxW)) return bad(res, 'Scores must be between 0 and ' + maxW);
      if (m.hcap && s1 < 1) return bad(res, 'This grand final starts 1-0 (upper bracket advantage)');
      if (s1 === maxW && s2 === maxW) return bad(res, 'Both teams cannot reach ' + maxW);

      m.pendingReport = null;   // organizer word overrides any pending player submission
      tlog(t, req, b.token, 'set the score of ' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + ' to ' + parseInt(b.score1, 10) + '\u2013' + parseInt(b.score2, 10) + (m.status === 'done' ? ' (correction)' : ''));
      // Optional: organizer can record/correct the replay IDs (kept for the archive).
      // Sending the key replaces the stored set; an empty list clears it.
      if (Array.isArray(b.replayIds)) {
        m.replayIds = b.replayIds.map(x => String(x).trim().replace(/\D/g, '').slice(0, 24)).filter(Boolean).slice(0, 15);
        if (!m.replayIds.length) delete m.replayIds;
      }
      if (Array.isArray(b.drawReplayIds)) {
        m.drawReplayIds = b.drawReplayIds.map(x => String(x).trim().replace(/\D/g, '').slice(0, 24)).filter(Boolean).slice(0, 15);
        if (!m.drawReplayIds.length) delete m.drawReplayIds;
      }
      keepGames();
      // Optional explicit winner (organizer only). Lets a match be finalized with a winner even
      // when the score doesn't reach the normal threshold — e.g. it was 1-1 and one side forfeited,
      // or any inconclusive score the organizer needs to resolve. Replay IDs are kept as normal.
      let winOverride = null;
      if (b.winner) {
        if (!admin) return json(res, 403, { error: 'Only the organizer can set a winner directly' });
        if (b.winner !== m.team1 && b.winner !== m.team2) return bad(res, 'Winner must be one of the two teams');
        winOverride = String(b.winner);
      } else if (b.forfeit) {
        // forfeit with a played score but no explicit winner: the winner is the other team
        if (!admin) return json(res, 403, { error: 'Only the organizer can record a forfeit' });
        const ffId = String(b.forfeit);
        if (ffId !== m.team1 && ffId !== m.team2) return bad(res, 'Forfeiting team is not in this match');
        winOverride = ffId === m.team1 ? m.team2 : m.team1;
      }
      if (b.forfeit) { m.forfeit = String(b.forfeit); } else { delete m.forfeit; }

      if (winOverride) {
        finalizeMatch(t, m, s1, s2, winOverride);
        tlog(t, req, b.token, 'set ' + tTeamName(t, m.team1) + ' vs ' + tTeamName(t, m.team2) + ' to ' + s1 + '\u2013' + s2 + ', winner ' + tTeamName(t, winOverride) + (m.forfeit ? ' (forfeit)' : '') + (m.status === 'done' ? ' (correction)' : ''));
      } else if (s1 === maxW || s2 === maxW) {
        finalizeMatch(t, m, s1, s2);
      } else {
        m.score1 = s1; m.score2 = s2;
        m.status = 'live';
        // A Swiss result or decider corrected to a score that decides nothing yet: the deciders and
        // final drawn from it that have not started go until it is decided again (decision 80).
        if (m.bracket === 'sw' || m.bracket === 'dc') swissFinishIfDone(t);
        PRED.stampLocks(t, PRED_CTX);
      }
      settlePlayoffsAfterCorrection(playoffsAt, playoffsFrom);
      saveDB();
      return json(res, 200, { ok: true });
    }

    return bad(res, 'Unknown endpoint');
  }

  return json(res, 404, { error: 'Not found' });
}

// ---------- static ----------

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2'
};

// path -> gzipped buffer (or null if compression failed). Bounded by the number of files in
// public/.
const GZ_CACHE = new Map();

function serveStatic(req, res, url) {
  let p = url.pathname;
  if (p === '/' || p === '/host' || p === '/siteadmin' || p === '/editor' || p === '/importer' || p === '/casters' || p === '/hall' || p === '/faq' || p === '/series' || p.startsWith('/series/') || p.startsWith('/t/')) p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    if (file.endsWith('index.html')) data = data.toString().replace(/__V__/g, BOOT);
    // The page asks for its scripts and stylesheet as ?v=<BOOT>, which changes at every start, so a
    // browser may keep those as long as it likes and a new tab need not fetch them again: an update
    // brings new addresses (decision 63). Only the version this server puts in the page is kept: any
    // other one (an old page, or the other server during an update) is no-store as before, so a
    // copy of the wrong file can never be kept under the new address. `private` keeps them out of
    // Cloudflare and any other shared cache, so a cache in front that ignores the ?v= can never hand
    // out an old file after an update. The page itself is never kept.
    const keep = /\.(js|css)$/.test(file) && url.searchParams.get('v') === BOOT;
    const h = {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': keep ? 'private, max-age=31536000, immutable' : 'no-store'
    };
    // gzip or plain is chosen by what the browser accepts: a cache that keeps the file must know
    if (keep) h['Vary'] = 'Accept-Encoding';
    // The client pulls ~550 KB of JS/CSS the first time it loads a version. gzip takes that to ~140 KB. The container
    // re-clones the repo on start, so these files cannot change while the process is alive -
    // compress each one once and serve the cached buffer from then on.
    if (/\bgzip\b/.test(String((req.headers && req.headers['accept-encoding']) || '')) && /\.(js|css|html|svg)$/.test(file)) {
      let gz = GZ_CACHE.get(file);
      if (gz === undefined) {
        try { gz = zlib.gzipSync(Buffer.from(data), { level: 6 }); } catch (e) { gz = null; }
        // index.html carries the per-boot cache-buster, so it is never worth caching compressed.
        if (!file.endsWith('index.html')) GZ_CACHE.set(file, gz);
      }
      if (gz) {
        h['Content-Encoding'] = 'gzip';
        h['Vary'] = 'Accept-Encoding';
        res.writeHead(200, h);
        return res.end(gz);
      }
    }
    res.writeHead(200, h);
    res.end(data);
  });
}

probeDataDirs();
loadDB();
// live status settings from the console (decision 57); the environment is the fallback
LIVE.configure(db.liveCfg || {});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  // Liveness probe for the cluster. Says the process is up and answering, nothing more.
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(saveFailure ? 'ok (saving fails: ' + saveFailure.code + ')' : 'ok');
  }
  try {
    // Resolve an Authorization: Bearer session once, before anything reads currentSession().
    // Only costs a FAF round trip when a token is present and uncached.
    if (req.headers.authorization) await attachSession(req);
    if (url.pathname.startsWith('/api/')) return await handleAPIWatched(req, res, url);
    if (url.pathname.startsWith('/auth/')) return await handleAuth(req, res, url);
    if (url.pathname.startsWith('/map-images/')) return serveMapImage(req, res, url);
    if (url.pathname.startsWith('/desc-images/')) return serveDescImage(req, res, url);
    if (url.pathname.startsWith('/article-images/')) return serveArticleImage(req, res, url);
    if (url.pathname.startsWith('/card-images/')) return serveCardImage(req, res, url);
    return serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: 'Server error: ' + e.message });
  }
});

// serve a stored map image by filename (read-only; filenames are opaque tokens we generated)
function serveMapImage(req, res, url) {
  const name = path.basename(decodeURIComponent(url.pathname.slice('/map-images/'.length)));
  if (!name || name.indexOf('..') >= 0) { res.writeHead(404); return res.end('Not found'); }
  const file = path.join(MAP_IMG_DIR, name);
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = (name.split('.').pop() || '').toLowerCase();
    const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
    res.end(data);
  });
}
function serveDescImage(req, res, url) {
  const name = path.basename(decodeURIComponent(url.pathname.slice('/desc-images/'.length)));
  if (!name || name.indexOf('..') >= 0) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(path.join(DESC_IMG_DIR, name), (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = (name.split('.').pop() || '').toLowerCase();
    const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
    res.end(data);
  });
}
function serveArticleImage(req, res, url) {
  const name = path.basename(decodeURIComponent(url.pathname.slice('/article-images/'.length)));
  if (!name || name.indexOf('..') >= 0) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(path.join(ARTICLE_IMG_DIR, name), (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = (name.split('.').pop() || '').toLowerCase();
    const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
    res.end(data);
  });
}

function serveCardImage(req, res, url) {
  const name = path.basename(decodeURIComponent(url.pathname.slice('/card-images/'.length)));
  if (!name || name.indexOf('..') >= 0) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(path.join(CARD_IMG_DIR, name), (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = (name.split('.').pop() || '').toLowerCase();
    const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
    res.end(data);
  });
}

server.listen(PORT, () => console.log('FAF Tourney running on port ' + PORT));

// The Discord bot (decision 104): only with a token (DISCORD_BOT_TOKEN, in the Dockhand stack like
// the other secrets); DISCORD_GUILD_ID names the FAF server when the bot is in more than one.
// DISCORD_API_BASE is for the tests' stand-in Discord only.
if (process.env.DISCORD_BOT_TOKEN) {
  dcBot = DISCORD.createBot({
    token: process.env.DISCORD_BOT_TOKEN, guildId: process.env.DISCORD_GUILD_ID || '', api: process.env.DISCORD_API_BASE || '',
    hookStore: dcHookStore, log: s => console.log(s),
    on: { ready: fresh => { dcOnReady(fresh); }, message: dcOnMessage, update: dcOnUpdate, remove: dcOnRemove, gone: dcOnGone }
  });
  dcBot.start();
}
// Discord's data no longer than needed (decision 105): at the start, then every 15 minutes (and a
// chat's own copies whenever it is read).
dcSweepAll();
setInterval(dcSweepAll, 15 * 60000).unref();

// A deploy stops the old container with SIGTERM (Ctrl+C sends SIGINT). Without a handler Node
// dies on the spot and a save still waiting out its 150ms debounce is lost, so write it now.
function flushSave() { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; writeDB(); } }
function shutdown(signal) {
  console.log(signal + ' received, saving and shutting down');
  flushSave();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
// A request still in flight when the signal came can schedule one more save after the flush
// above; write it on the way out instead of losing a change that was already answered.
process.on('exit', flushSave);
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
