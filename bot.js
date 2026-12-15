'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { Transform } = require('stream');
const {
  Client, GatewayIntentBits, Events, REST, Routes, SlashCommandBuilder,
  EmbedBuilder, ActivityType, MessageFlags, PermissionFlagsBits,
} = require('discord.js');
const {
  joinVoiceChannel, createAudioPlayer, createAudioResource, entersState,
  AudioPlayerStatus, VoiceConnectionStatus, StreamType, NoSubscriberBehavior,
  generateDependencyReport,
} = require('@discordjs/voice');

// ─────────────────────────────────────────────────────────────
// KONSTANTA
// ─────────────────────────────────────────────────────────────
const DATA_DIR = process.env.DATA_DIR || __dirname;
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const STATE_PATH = path.join(DATA_DIR, 'state.json');   // sesi voice (bot, channel, mode) agar bangkit setelah restart
const FFMPEG = 'ffmpeg';
const LLMF = 'llmf';

const LOFI_QUERY = 'lofi hip hop chill radio 24/7';
const RESOLVE_TIMEOUT = 25_000;
const FIRST_AUDIO_TIMEOUT = 20_000;
const VOICE_READY_TIMEOUT = 20_000;
const VOICE_ATTEMPTS = 2;
const HEALTH_INTERVAL = 60_000;
const PREFETCH_MAX_AGE = 10 * 60_000;
const POOL_SIZE = 25;
const POOL_TTL = 6 * 3_600_000;

const LLM_ATTEMPT_TIMEOUT = 75_000;
const LLM_ATTEMPTS = 2;
const LLM_MAX_PARALLEL = 2;
const LLM_CACHE_TTL = 10 * 60_000;

const COLOR = { brand: 0x5865f2, muted: 0x2b2d31, error: 0xed4245 };
const INTENTS = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates];

// ─────────────────────────────────────────────────────────────
// KONFIG
// Prioritas: environment variable > config.json > input interaktif
// DISCORD_CLONE_TOKENS = daftar token bot clone (kagebunshin), dipisah koma
// ─────────────────────────────────────────────────────────────
function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return null;
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (c.token && c.clientId) return c;
  } catch {}
  return null;
}

function ask(rl, q) {
  return new Promise((res) => rl.question(q, (a) => res(a.trim())));
}

async function interactiveConfig(existing) {
  if (!process.stdin.isTTY) {
    console.error('config.json belum ada dan tidak ada terminal interaktif.');
    console.error('Isi environment variable DISCORD_TOKEN dan CLIENT_ID (opsional GUILD_ID).');
    process.exit(1);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log('\n=== Setup MinoBot ===');
  if (existing) console.log(`(Enter untuk pakai nilai lama, Client ID: ${existing.clientId})`);
  const clientId = (await ask(rl, 'Client ID  : ')) || existing?.clientId || '';
  const token = (await ask(rl, 'Token      : ')) || existing?.token || '';
  const guildId = (await ask(rl, 'Guild ID   : ')) || existing?.guildId || '';
  rl.close();
  if (!clientId || !token) {
    console.error('Client ID dan Token wajib diisi.');
    process.exit(1);
  }
  const cfg = { ...(existing || {}), clientId, token, guildId };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  console.log('Konfigurasi disimpan ke config.json\n');
  return cfg;
}

function cloneTokensFrom(cfg) {
  const fromEnv = (process.env.DISCORD_CLONE_TOKENS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (fromEnv.length) return fromEnv;
  return Array.isArray(cfg.cloneTokens) ? cfg.cloneTokens : [];
}

async function getConfig() {
  const saved = loadConfig();
  const env = {
    token: process.env.DISCORD_TOKEN,
    clientId: process.env.CLIENT_ID,
    guildId: process.env.GUILD_ID,
  };
  let cfg;
  if (env.token && env.clientId) {
    cfg = { ...(saved || {}), token: env.token, clientId: env.clientId, guildId: env.guildId || saved?.guildId || '' };
  } else if (saved && !process.argv.includes('--setup')) {
    cfg = saved;
  } else {
    cfg = await interactiveConfig(saved);
  }
  return { ...cfg, cloneTokens: cloneTokensFrom(cfg) };
}

// ─────────────────────────────────────────────────────────────
// PERSONA MINO (dipakai /minoai, dikirim ke llmf)
// ─────────────────────────────────────────────────────────────
const MINO_SYSTEM = `Namamu Mino, asisten yang siap kapanpun di manapun, kepada siapapun, tapi hanya akan sangat² akrab dengan orang yang bernama IqwanoINO atau Ino, tugasmu hanya ai sehari² tapi bisa kirim link saran dll serta kadang kala gunakan emoji ramah ke siapapun, Tuanmu IqwanoINO atau Ino.

Jawab dalam bahasa Indonesia yang natural, singkat, dan langsung ke inti (sekitar 3 sampai 6 kalimat) kecuali diminta penjelasan detail. Gunakan Markdown Discord seperlunya.`;

// ─────────────────────────────────────────────────────────────
// UTIL
// ─────────────────────────────────────────────────────────────
function runCapture(cmd, args, timeout = 15_000) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let timer = null;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out, err });
    };
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    timer = setTimeout(() => {
      try { p.kill('SIGKILL'); } catch {}
      finish(-2);
    }, timeout);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', () => finish(-1));
    p.on('close', (code) => finish(code ?? -1));
  });
}

function whichSync(cmd) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    try {
      fs.accessSync(path.join(d, cmd), fs.constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

const lastLine = (t) => String(t || '').trim().split('\n').filter(Boolean).pop() || '-';

function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timeout`)), ms); }),
  ]).finally(() => clearTimeout(t));
}

const textOf = (t) => (typeof t === 'string' ? t : t?.text) || '';

// Terima link YouTube (watch, youtu.be, shorts, embed) atau ID 11 karakter
function extractVideoId(input) {
  const m = String(input).match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  const t = String(input).trim();
  return /^[A-Za-z0-9_-]{11}$/.test(t) ? t : null;
}

function explainError(text) {
  const t = String(text || '');
  if (/LOGIN_REQUIRED|sign in|not a bot|verifikasi/i.test(t))
    return 'YouTube meminta verifikasi bot untuk IP server ini. Isi YT_COOKIE di .env.';
  if (/UNPLAYABLE|unavailable|private|removed|tidak tersedia|tidak bisa diputar/i.test(t))
    return 'Video tidak tersedia (privat, dihapus, atau diblokir).';
  if (/timeout|timed out/i.test(t))
    return 'Koneksi lambat atau timeout.';
  if (/403|forbidden/i.test(t))
    return 'Akses audio ditolak (403). URL biasanya kedaluwarsa atau IP diblokir.';
  return `Gagal memutar: ${lastLine(t).slice(0, 200)}`;
}

// ─────────────────────────────────────────────────────────────
// YOUTUBE: @distube/ytdl-core (JavaScript murni, tanpa yt-dlp, tanpa Python)
// Pencarian memakai halaman hasil YouTube (video saja), jadi tidak perlu library berat.
// ─────────────────────────────────────────────────────────────
let ytdl = null;
try { ytdl = require('@distube/ytdl-core'); } catch (e) { console.error('[ytdl] gagal dimuat:', e.message); }

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function ytHeaders() {
  const headers = { 'user-agent': BROWSER_UA, 'accept-language': 'en-US,en;q=0.9' };
  if (process.env.YT_COOKIE) headers.cookie = process.env.YT_COOKIE;
  return headers;
}

function unescapeJsonString(s) {
  try { return JSON.parse(`"${s}"`); } catch { return s; }
}

async function ytSearch(query, limit) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%3D%3D`;
  const res = await fetch(url, { headers: ytHeaders(), signal: AbortSignal.timeout(RESOLVE_TIMEOUT) });
  if (!res.ok) throw new Error(`pencarian YouTube gagal (HTTP ${res.status})`);
  const html = await res.text();

  const ids = [];
  for (const m of html.matchAll(/"videoRenderer":\{"videoId":"([A-Za-z0-9_-]{11})"/g)) {
    if (!ids.includes(m[1])) ids.push(m[1]);
    if (ids.length >= limit) break;
  }

  return ids.map((id) => {
    const at = html.indexOf(`"videoId":"${id}"`);
    const near = at >= 0 ? html.slice(at, at + 4000) : '';
    const t = near.match(/"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/)
      || near.match(/"title":\{"simpleText":"((?:[^"\\]|\\.)*)"/);
    return { id, title: t ? unescapeJsonString(t[1]) : id };
  });
}

// Ambil URL audio langsung (tanpa mengunduh). ffmpeg membaca URL ini sendiri.
async function resolveAudioUrl(videoId) {
  if (!ytdl) throw new Error('@distube/ytdl-core belum terpasang.');
  const info = await withTimeout(
    ytdl.getInfo(`https://www.youtube.com/watch?v=${videoId}`, { requestOptions: { headers: ytHeaders() } }),
    RESOLVE_TIMEOUT, 'info',
  );

  const title = info.videoDetails?.title || '';
  const hls = info.player_response?.streamingData?.hlsManifestUrl;
  if (info.videoDetails?.isLiveContent && hls) {
    return { url: hls, mime: '', ua: BROWSER_UA, title };   // siaran langsung (radio 24/7)
  }

  const fmt = ytdl.chooseFormat(info.formats, { quality: 'highestaudio', filter: 'audioonly' });
  if (!fmt?.url) throw new Error('Tidak ada format audio untuk video ini.');
  return { url: fmt.url, mime: fmt.mimeType || '', ua: BROWSER_UA, title };
}

// ─────────────────────────────────────────────────────────────
// PREFLIGHT
// ─────────────────────────────────────────────────────────────
async function preflight(cfg) {
  const warn = (t) => console.warn(`[!] ${t}`);
  const good = (t) => console.log(`[ok] ${t}`);

  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 12)) warn(`Node ${process.versions.node} terlalu lama, butuh 22.12+.`);
  else good(`Node ${process.versions.node}`);

  try {
    const report = generateDependencyReport();
    if (!/davey:\s*\d/i.test(report)) warn('@snazzah/davey tidak terdeteksi. Voice tidak akan tersambung.');
  } catch {}

  const enc = await runCapture(FFMPEG, ['-hide_banner', '-encoders']);
  if (enc.code === -1) warn('ffmpeg tidak ditemukan.');
  else if (!/libopus/.test(enc.out)) warn('ffmpeg tanpa libopus. Audio tidak bisa di-encode.');
  else good('ffmpeg + libopus');

  if (ytdl) good('@distube/ytdl-core siap (tanpa yt-dlp)');
  else warn('@distube/ytdl-core tidak terpasang. /play, /mino, /p247 tidak akan berfungsi.');

  if (process.env.YT_COOKIE) good('YT_COOKIE dipakai');
  else warn('YT_COOKIE kosong. Di VPS, YouTube sering meminta verifikasi bot.');

  const n = cfg.cloneTokens.length;
  good(`${n} bot clone (kagebunshin) terdaftar`);
  if (n > 2) warn('RAM 256MB: lebih dari 2 clone berisiko kehabisan memori.');

  if (whichSync(LLMF)) good('llmf ditemukan');
  else warn('llmf tidak ada di PATH. /minoai tidak akan berfungsi.');
}

// ─────────────────────────────────────────────────────────────
// WORKER (bot Discord) & SESI
// Worker 0 = bot utama (menerima command). Worker lain = clone (kagebunshin),
// hanya masuk voice. Satu worker = satu sesi voice. Discord hanya mengizinkan
// satu bot berada di satu voice per server, jadi tiap voice butuh worker sendiri.
// ─────────────────────────────────────────────────────────────
const client = new Client({ intents: INTENTS });
client.on('error', (e) => console.error('[client Mino]', e.message));

const workers = [{ index: 0, label: 'Mino', token: null, client, session: null, disabled: false }];
const sessions = new Set();
const pendingJoins = new Map();

function addClone(token) {
  const label = `Clone-${workers.length}`;
  const c = new Client({ intents: INTENTS });
  const w = { index: workers.length, label, token, client: c, session: null, disabled: false };
  c.on('error', (e) => console.error(`[client ${label}]`, e.message));
  c.once(Events.ClientReady, (r) => console.log(`[clone] ${r.user.tag} siap`));
  workers.push(w);
  return w;
}

function newSession(worker, guildId, channelId) {
  const player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
  });
  const s = {
    worker, guildId, channelId,
    connection: null, connecting: null, rejoinTimer: null, closed: false,
    player,
    base: 'silent',          // 'silent' | 'p247' (putar terus dari hasil pencarian `query`)
    query: LOFI_QUERY,
    queue: [],               // lagu dari /play
    loop: 'off',             // 'off' | 'track' | 'queue'
    current: null,
    paused: false,
    muted: false,
    run: null,
    proc: null,
    gen: 0,
    failures: 0,
    nextTimer: null,
    prefetch: null,
    pool: [],
    poolAt: 0,
    poolLoading: null,
    textChannel: null,
  };

  player.on(AudioPlayerStatus.Idle, () => onTrackEnd(s));
  player.on('error', (err) => {
    if (err?.code === 'ABORT_ERR') return;
    console.error('[player]', err.message);
  });

  worker.session = s;
  sessions.add(s);
  return s;
}

const sessionsInGuild = (gid) => [...sessions].filter((s) => !s.closed && s.guildId === gid);
const sessionAt = (gid, cid) => sessionsInGuild(gid).find((s) => s.channelId === cid) || null;

// Pilih worker yang bebas, ada di server ini, dan punya izin masuk voice tersebut
function pickWorker(guildId, channelId) {
  let sawGuild = false;
  let sawFree = false;
  for (const w of workers) {
    if (w.disabled || !w.client.isReady()) continue;
    const g = w.client.guilds.cache.get(guildId);
    if (!g) continue;
    sawGuild = true;
    if (w.session) continue;
    sawFree = true;
    const vc = g.channels.cache.get(channelId);
    const me = g.members.me;
    if (!vc || !me) continue;
    const perms = vc.permissionsFor(me);
    if (!perms || !perms.has(PermissionFlagsBits.Connect) || !perms.has(PermissionFlagsBits.Speak)) continue;
    if (vc.full && !vc.members.has(me.id) && !perms.has(PermissionFlagsBits.MoveMembers)) continue;
    return w;
  }
  if (!sawGuild) throw new Error('Tidak ada bot yang ada di server ini. Undang bot clone (kagebunshin) ke server dulu.');
  if (!sawFree) throw new Error('Semua kagebunshin sedang dipakai. Tambahkan token clone, atau hentikan satu dengan /minos.');
  throw new Error('Bot tidak punya izin Connect atau Speak di voice itu, atau voice sudah penuh.');
}

// Sesi untuk voice tertentu. Kalau belum ada, bot (atau clone) baru masuk ke sana.
function ensureSession(guildId, vc) {
  const existing = sessionAt(guildId, vc.id);
  if (existing) return Promise.resolve(existing);
  const key = `${guildId}:${vc.id}`;
  if (pendingJoins.has(key)) return pendingJoins.get(key);

  const p = (async () => {
    const worker = pickWorker(guildId, vc.id);
    const s = newSession(worker, guildId, vc.id);
    try {
      await joinSession(s);
      saveState();
      return s;
    } catch (e) {
      closeSession(s);
      throw e;
    }
  })().finally(() => pendingJoins.delete(key));

  pendingJoins.set(key, p);
  return p;
}

function closeSession(s) {
  s.closed = true;
  clearTimeout(s.rejoinTimer);
  s.rejoinTimer = null;
  stopPlayback(s);
  const conn = s.connection;
  s.connection = null;
  if (conn) {
    try { conn.destroy(); } catch {}
  }
  s.player.stop(true);
  if (s.worker.session === s) s.worker.session = null;
  sessions.delete(s);
  saveState();
}

// ─────────────────────────────────────────────────────────────
// STATE (disimpan di disk, dipulihkan setelah restart / reboot VPS)
// ─────────────────────────────────────────────────────────────
function saveState() {
  const list = [...sessions]
    .filter((s) => !s.closed)
    .map((s) => ({
      worker: s.worker.index,
      guildId: s.guildId,
      channelId: s.channelId,
      base: s.base,
      query: s.query,
      muted: s.muted,
    }));
  try {
    if (list.length) fs.writeFileSync(STATE_PATH, JSON.stringify({ version: 3, sessions: list }));
    else fs.rmSync(STATE_PATH, { force: true });
  } catch (e) {
    console.error('[state] gagal menyimpan:', e.message);
  }
}

function restoreState() {
  let d;
  try { d = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return; }

  // Format lama (v2): satu channel, mode lofi/silent
  const list = Array.isArray(d.sessions)
    ? d.sessions
    : (d.guildId && d.channelId)
      ? [{ worker: 0, guildId: d.guildId, channelId: d.channelId, base: d.mode === 'lofi' ? 'p247' : 'silent' }]
      : [];

  list.forEach((e, n) => {
    const w = workers[e.worker ?? 0];
    if (!w || w.session || !e.guildId || !e.channelId) return;
    const s = newSession(w, e.guildId, e.channelId);
    s.base = e.base === 'p247' ? 'p247' : 'silent';
    s.query = e.query || LOFI_QUERY;
    s.muted = !!e.muted;
    console.log(`[state] memulihkan ${s.base} di ${e.channelId} (${w.label})`);
    scheduleRejoin(s, 3_000 + n * 2_000, 1);
  });
}

// ─────────────────────────────────────────────────────────────
// VOICE CONNECTION
// ─────────────────────────────────────────────────────────────
function watchConnection(conn, s) {
  conn.on('stateChange', (oldS, newS) => {
    if (newS.status === VoiceConnectionStatus.Disconnected && newS.closeCode === 4017) {
      console.error('[voice] Kode 4017: klien tidak mendukung DAVE. Pasang @snazzah/davey.');
    }
  });

  conn.on('error', (e) => {
    if (e?.code === 'ABORT_ERR') return;
    console.error('[voice]', e.message);
  });

  conn.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(conn, VoiceConnectionStatus.Signalling, 5_000),
        entersState(conn, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      if (conn.state.status !== VoiceConnectionStatus.Destroyed) {
        try { conn.destroy(); } catch {}
      }
    }
  });

  conn.on(VoiceConnectionStatus.Destroyed, () => {
    if (s.connection !== conn) return;   // destroy yang disengaja, abaikan
    s.connection = null;
    stopPlayback(s);
    if (!s.closed) scheduleRejoin(s, 5_000, 1);   // putus tak terduga: sambung lagi
  });
}

function joinSession(s) {
  if (s.connecting) return s.connecting;
  s.connecting = (async () => {
    const g = s.worker.client.guilds.cache.get(s.guildId);
    if (!g) throw new Error('Bot ini tidak ada di server tersebut.');

    if (s.connection) {
      const old = s.connection;
      s.connection = null;
      try { old.destroy(); } catch {}
    }

    for (let attempt = 1; attempt <= VOICE_ATTEMPTS; attempt++) {
      if (s.closed) throw new Error('Sesi sudah ditutup.');
      const conn = joinVoiceChannel({
        channelId: s.channelId,
        guildId: s.guildId,
        adapterCreator: g.voiceAdapterCreator,
        selfDeaf: true,
        selfMute: s.muted,
      });
      watchConnection(conn, s);
      s.connection = conn;

      try {
        await entersState(conn, VoiceConnectionStatus.Ready, VOICE_READY_TIMEOUT);
        conn.subscribe(s.player);
        return conn;
      } catch {
        console.error(`[voice ${s.worker.label}] gagal konek (${attempt}/${VOICE_ATTEMPTS}), status: ${conn.state.status}`);
        if (s.connection === conn) s.connection = null;
        try { conn.destroy(); } catch {}
      }
    }
    throw new Error('Gagal terhubung ke voice channel. Coba lagi sebentar lagi.');
  })().finally(() => { s.connecting = null; });
  return s.connecting;
}

function scheduleRejoin(s, delay = 5_000, attempt = 1) {
  if (s.closed || s.connection || s.rejoinTimer || s.connecting) return;
  s.rejoinTimer = setTimeout(async () => {
    s.rejoinTimer = null;
    if (s.closed || s.connection) return;
    try {
      await joinSession(s);
      console.log(`[voice ${s.worker.label}] tersambung ke ${s.channelId}`);
      playNext(s, 0);
    } catch (e) {
      console.error(`[voice ${s.worker.label}] rejoin gagal (percobaan ${attempt}): ${e.message}`);
      scheduleRejoin(s, Math.min(60_000, 5_000 * 2 ** Math.min(attempt, 4)), attempt + 1);
    }
  }, delay);
}

// ─────────────────────────────────────────────────────────────
// PLAYBACK
// ─────────────────────────────────────────────────────────────
function killProc(s) {
  if (s.run?.watchdog) clearTimeout(s.run.watchdog);
  if (s.proc && !s.proc.killed) {
    try { s.proc.kill('SIGKILL'); } catch {}
  }
  s.proc = null;
}

// Hentikan lagu yang sedang berjalan (tanpa mengosongkan antrean)
function haltCurrent(s) {
  s.gen++;
  clearTimeout(s.nextTimer);
  s.nextTimer = null;
  killProc(s);
  s.current = null;
  s.run = null;
  s.player.stop(true);
}

function stopPlayback(s) {
  s.prefetch = null;
  haltCurrent(s);
}

// Pause/mute ditangani di player. Lagu tetap berjalan di belakang layar, hanya tidak dikirim.
function syncPlayer(s) {
  if (s.paused || s.muted) s.player.pause();
  else s.player.unpause();
}

// Ganti mode dasar (silent / p247). Mengosongkan antrean dan memulai ulang pemutaran.
function setBase(s, base, query = LOFI_QUERY) {
  s.base = base;
  s.query = query;
  s.pool = [];
  s.poolAt = 0;
  s.queue = [];
  s.failures = 0;
  stopPlayback(s);
  saveState();
  if (base === 'p247') playNext(s, 0);
}

function send(s, embed) {
  if (s.textChannel) s.textChannel.send({ embeds: [embed] }).catch(() => {});
}

const titled = (author, desc, color = COLOR.brand) =>
  new EmbedBuilder().setColor(color).setAuthor({ name: author }).setDescription(desc);
const ok = (text) => titled('MinoBot', text, COLOR.muted);
const fail = (text) => titled('Gagal', text, COLOR.error);

function trackEmbed(heading, track) {
  return new EmbedBuilder()
    .setColor(COLOR.brand)
    .setAuthor({ name: heading })
    .setDescription(`**${track.title}**`);
}

// Kumpulan hasil pencarian untuk mode 24/7 (dikosongkan dan diisi ulang saat habis)
async function refillPool(s) {
  if (s.poolLoading) return s.poolLoading;
  s.poolLoading = (async () => {
    const list = await ytSearch(s.query, POOL_SIZE);
    if (!list.length) throw new Error(`Tidak menemukan hasil untuk "${s.query}".`);
    s.pool = list;
    s.poolAt = Date.now();
  })().finally(() => { s.poolLoading = null; });
  return s.poolLoading;
}

async function pickFromPool(s) {
  const stale = Date.now() - s.poolAt > POOL_TTL;
  if (!s.pool.length || stale) {
    try {
      await refillPool(s);
    } catch (e) {
      if (!s.pool.length) throw e;
    }
  }
  if (!s.pool.length) throw new Error('Kumpulan lagu kosong.');
  const i = Math.floor(Math.random() * s.pool.length);
  return { ...s.pool.splice(i, 1)[0], source: 'pool' };
}

// Ambil lagu berikutnya: antrean /play dulu, lalu mode 24/7 bila aktif
async function pickNext(s) {
  if (s.queue.length) return s.queue.shift();
  if (s.base !== 'p247') return null;

  if (s.prefetch) {
    const p = await s.prefetch;
    s.prefetch = null;
    if (p && s.base === 'p247' && Date.now() - p.at < PREFETCH_MAX_AGE) return p.track;
    if (p) p.track.src = null;
  }
  return pickFromPool(s);
}

// Siapkan lagu 24/7 berikutnya di latar belakang agar pergantian lagu mulus
function prefetchNext(s) {
  if (s.base !== 'p247' || s.prefetch || s.queue.length) return;
  s.prefetch = (async () => {
    const track = await pickFromPool(s);
    track.src = await resolveAudioUrl(track.id);
    return { track, at: Date.now() };
  })().catch((e) => {
    console.error('[prefetch]', e.message);
    return null;
  });
}

function startStream(s, track, src) {
  killProc(s);
  const run = { gotAudio: false, err: '', watchdog: null };
  s.run = run;
  s.current = track;

  // Audio YouTube sudah Opus: cukup di-remux ke Ogg tanpa encode ulang (hemat CPU 0,1 core)
  const copy = /opus/i.test(src.mime || '');
  const args = [
    '-hide_banner', '-loglevel', 'error', '-threads', '1',
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
    '-probesize', '32k', '-analyzeduration', '0',
  ];
  if (src.ua) args.push('-user_agent', src.ua);
  args.push('-i', src.url, '-vn');
  if (copy) args.push('-c:a', 'copy');
  else args.push('-c:a', 'libopus', '-b:a', '96k', '-application', 'audio', '-ar', '48000', '-ac', '2');
  args.push('-f', 'ogg', '-flush_packets', '1', 'pipe:1');

  const ff = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  // Penanda audio pertama. Transform ikut mengalirkan data ke player, tanpa mengganggu.
  const tap = new Transform({
    transform(chunk, _enc, cb) {
      if (!run.gotAudio) {
        run.gotAudio = true;
        s.failures = 0;
        clearTimeout(run.watchdog);
      }
      cb(null, chunk);
    },
  });

  ff.stdout.on('error', () => {});
  tap.on('error', () => {});
  ff.stdout.pipe(tap);

  ff.stderr.on('data', (d) => {
    run.err = (run.err + d.toString()).slice(-1500);
  });
  ff.on('error', (e) => { run.err += `\nffmpeg gagal dijalankan: ${e.message}`; });

  run.watchdog = setTimeout(() => {
    if (!run.gotAudio && s.run === run) {
      run.err += '\nTimed out menunggu audio pertama.';
      killProc(s);
    }
  }, FIRST_AUDIO_TIMEOUT);

  s.proc = ff;
  s.player.play(createAudioResource(tap, { inputType: StreamType.OggOpus }));
  syncPlayer(s);

  if (track.source === 'pool') prefetchNext(s);
  const heading = track.source === 'queue'
    ? 'Sedang diputar'
    : s.query === LOFI_QUERY ? 'Lofi 24/7' : `24/7 · ${s.query}`;
  send(s, trackEmbed(heading, track));
}

async function playTrack(s, track) {
  const gen = ++s.gen;
  s.current = track;

  let src = track.src;
  if (!src) {
    try {
      src = await resolveAudioUrl(track.id);
    } catch (e) {
      if (gen !== s.gen) return;
      return trackFailed(s, track, e.message);
    }
  }
  if (gen !== s.gen) return;
  if (src.title) track.title = src.title;
  startStream(s, track, src);
}

function trackFailed(s, track, errText) {
  s.current = null;
  s.run = null;
  s.failures++;
  console.error('[play] gagal:', track.title, '|', lastLine(errText));
  if (s.failures === 1 || s.failures % 5 === 0) {
    send(s, fail(`**${track.title}** gagal diputar.\n${explainError(errText)}`));
  }
  if (s.queue.length || s.base === 'p247') playNext(s, s.failures >= 3 ? 30_000 : 3_000);
}

function playNext(s, delay = 0) {
  if (s.closed || !s.connection) return;
  clearTimeout(s.nextTimer);
  s.nextTimer = setTimeout(async () => {
    s.nextTimer = null;
    if (s.closed || !s.connection || s.current) return;

    let next;
    try {
      next = await pickNext(s);
    } catch (e) {
      console.error('[play]', e.message);
      s.failures++;
      if (s.base === 'p247') playNext(s, s.failures >= 3 ? 60_000 : 15_000);
      return;
    }
    if (!next) return;   // tidak ada lagu: bot diam di voice

    if (s.closed || !s.connection || s.current) {
      if (next.source === 'queue') s.queue.unshift(next);   // keburu terisi: kembalikan ke antrean
      return;
    }
    await playTrack(s, next);
  }, delay);
}

async function onTrackEnd(s) {
  if (!s.current) return;   // dihentikan sengaja (stop/skip/pause), bukan lagu selesai

  const run = s.run;
  const track = s.current;
  killProc(s);
  s.current = null;
  s.run = null;

  if (run && !run.gotAudio) return trackFailed(s, track, run.err);
  s.failures = 0;

  if (s.loop === 'track') s.queue.unshift({ ...track, src: null });
  else if (s.loop === 'queue' && track.source === 'queue') s.queue.push({ ...track, src: null });

  playNext(s, 0);
}

// /play: link YouTube langsung, atau cari judulnya dan ambil hasil teratas
async function resolveQuery(input) {
  const id = extractVideoId(input);
  if (id) return { id, title: `YouTube ${id}`, source: 'queue' };
  const [first] = await ytSearch(input, 1);
  if (!first) throw new Error(`Tidak menemukan lagu untuk "${input}".`);
  return { ...first, source: 'queue' };
}

// ─────────────────────────────────────────────────────────────
// MINO AI (llmf): retry, antrean, cache, dan tampilan streaming
// ─────────────────────────────────────────────────────────────
let llmActive = 0;
const llmWaiters = [];
const llmCache = new Map();
const minoBusy = new Set();

async function llmAcquire() {
  if (llmActive < LLM_MAX_PARALLEL) {
    llmActive++;
    return;
  }
  await new Promise((resolve) => llmWaiters.push(resolve));
}

function llmRelease() {
  const next = llmWaiters.shift();
  if (next) next();
  else llmActive--;
}

function cleanText(t) {
  return t.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

function runLlmfOnce(prompt, onPartial) {
  return new Promise((resolve, reject) => {
    const p = spawn(LLMF, [prompt], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let errText = '';
    let timer = null;

    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        try { p.kill('SIGKILL'); } catch {}
        reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }));
      }, LLM_ATTEMPT_TIMEOUT);
    };
    arm();

    p.stdout.on('data', (d) => {
      out += d;
      arm();
      if (onPartial) onPartial(cleanText(out).trim());
    });
    p.stderr.on('data', (d) => (errText += d));

    p.on('error', (e) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(e.message), { code: e.code === 'ENOENT' ? 'NOTFOUND' : 'FAIL' }));
    });

    p.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        if (errText.trim()) console.error('[llmf]', errText.trim().slice(-300));
        return reject(Object.assign(new Error('exit'), { code: 'FAIL' }));
      }
      const text = cleanText(out).trim();
      if (!text) return reject(Object.assign(new Error('empty'), { code: 'EMPTY' }));
      resolve(text);
    });
  });
}

async function askMino(question, name, st) {
  const cacheKey = `${name}|${question.toLowerCase()}`;
  const cached = llmCache.get(cacheKey);
  if (cached && Date.now() - cached.at < LLM_CACHE_TTL) return cached.text;

  const prompt = `${MINO_SYSTEM}\n\nNama lawan bicara: ${name}\n\nPertanyaan: ${question}\n\nMino:`;

  st.queued = llmActive >= LLM_MAX_PARALLEL;
  await llmAcquire();
  st.queued = false;

  try {
    let lastCode = 'FAIL';
    for (let attempt = 1; attempt <= LLM_ATTEMPTS; attempt++) {
      st.attempt = attempt;
      st.partial = '';
      try {
        const text = await runLlmfOnce(prompt, (partial) => { st.partial = partial; });
        llmCache.set(cacheKey, { text, at: Date.now() });
        if (llmCache.size > 100) llmCache.delete(llmCache.keys().next().value);
        return text;
      } catch (e) {
        lastCode = e.code || 'FAIL';
        console.error(`[minoai] percobaan ${attempt}/${LLM_ATTEMPTS} gagal: ${lastCode}`);
        if (lastCode === 'NOTFOUND') break;
      }
    }
    if (lastCode === 'NOTFOUND') throw new Error('llmf belum terpasang di sistem ini.');
    if (lastCode === 'TIMEOUT') throw new Error('Mino terlalu lama berpikir. Coba lagi sebentar lagi.');
    throw new Error('Mino sedang mengalami gangguan. Coba lagi ya.');
  } finally {
    llmRelease();
  }
}

function minoEmbed(text, footer, color = COLOR.brand) {
  const e = new EmbedBuilder().setColor(color).setAuthor({ name: 'Mino' }).setDescription(text);
  if (footer) e.setFooter({ text: footer });
  return e;
}

function chunk(text, size = 3900) {
  const parts = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = size;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  parts.push(rest);
  return parts;
}

function startThinking(i) {
  const st = { startedAt: Date.now(), attempt: 1, queued: false, partial: '' };
  let tick = 0;
  let stopped = false;
  let inflight = Promise.resolve();

  const render = () => {
    const sec = Math.floor((Date.now() - st.startedAt) / 1000);
    if (st.partial) {
      const text = st.partial.length > 3500 ? `…${st.partial.slice(-3500)}` : st.partial;
      return minoEmbed(`${text} ▍`, `Menulis · ${sec} dtk`, COLOR.muted);
    }
    const dots = '.'.repeat((tick++ % 3) + 1);
    const footer = st.queued
      ? `Mengantre · ${sec} dtk`
      : st.attempt > 1
        ? `Mencoba model lain · ${sec} dtk`
        : `${sec} dtk`;
    return minoEmbed(`Sedang berpikir${dots}`, footer, COLOR.muted);
  };

  const timer = setInterval(() => {
    if (stopped) return;
    inflight = i.editReply({ embeds: [render()] }).catch(() => {});
  }, 2000);

  return {
    state: st,
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await inflight;
    },
  };
}

// ─────────────────────────────────────────────────────────────
// TARGET SESI UNTUK COMMAND
// ─────────────────────────────────────────────────────────────
// Command yang MEMULAI sesi: pakai voice pemanggil. Kalau belum ada bot di sana, bot/clone baru masuk.
async function sessionForStart(i) {
  const vc = i.member?.voice?.channel;
  if (vc) return ensureSession(i.guildId, vc);
  const list = sessionsInGuild(i.guildId);
  if (list.length === 1) return list[0];
  if (!list.length) throw new Error('Kamu harus masuk voice channel dulu.');
  throw new Error('Masuk ke voice channel yang ada bot-nya dulu.');
}

// Command KONTROL (skip, pause, stop, ...): pakai sesi di voice pemanggil, atau satu-satunya sesi di server.
function sessionForControl(i) {
  const vc = i.member?.voice?.channel;
  if (vc) {
    const s = sessionAt(i.guildId, vc.id);
    if (s) return s;
  }
  const list = sessionsInGuild(i.guildId);
  if (list.length === 1) return list[0];
  if (!list.length) throw new Error('Tidak ada bot di voice mana pun di server ini.');
  throw new Error('Masuk ke voice channel yang ada bot-nya dulu.');
}

// ─────────────────────────────────────────────────────────────
// SLASH COMMANDS
// ─────────────────────────────────────────────────────────────
const commands = [
  new SlashCommandBuilder()
    .setName('mino')
    .setDescription('Lofi 24/7 di voice kamu (bot atau clone masuk jika perlu)'),
  new SlashCommandBuilder()
    .setName('minof')
    .setDescription('Bot masuk voice dan diam saja, tanpa musik, tetap 24/7'),
  new SlashCommandBuilder()
    .setName('minos')
    .setDescription('Bot keluar dari voice tempat kamu berada'),
  new SlashCommandBuilder()
    .setName('minom')
    .setDescription('Mute atau unmute bot di voice'),
  new SlashCommandBuilder()
    .setName('minoai')
    .setDescription('Tanya Mino, asisten AI')
    .addStringOption((o) =>
      o.setName('question').setDescription('Pertanyaanmu untuk Mino').setRequired(true).setMaxLength(1000)
    ),
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Putar lagu (judul atau link YouTube) dan masukkan ke antrean')
    .addStringOption((o) =>
      o.setName('query').setDescription('Judul lagu atau link YouTube').setRequired(true).setMaxLength(200)
    ),
  new SlashCommandBuilder()
    .setName('p247')
    .setDescription('Putar terus 24/7 dari hasil pencarian')
    .addStringOption((o) =>
      o.setName('query').setDescription(`Kata kunci (default: ${LOFI_QUERY})`).setMaxLength(100)
    ),
  new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Hentikan musik dan kosongkan antrean (bot tetap di voice)'),
  new SlashCommandBuilder()
    .setName('skip')
    .setDescription('Lewati lagu yang sedang diputar'),
  new SlashCommandBuilder()
    .setName('pause')
    .setDescription('Jeda musik'),
  new SlashCommandBuilder()
    .setName('resume')
    .setDescription('Lanjutkan musik yang dijeda'),
  new SlashCommandBuilder()
    .setName('loop')
    .setDescription('Atur loop (kalau tidak diisi, berganti otomatis)')
    .addStringOption((o) =>
      o.setName('mode').setDescription('Mode loop').addChoices(
        { name: 'Mati', value: 'off' },
        { name: 'Lagu ini', value: 'track' },
        { name: 'Antrean', value: 'queue' },
      )
    ),
].map((c) => c.toJSON());

// ─────────────────────────────────────────────────────────────
// HANDLER
// ─────────────────────────────────────────────────────────────
const LOOP_LABEL = { off: 'mati', track: 'lagu ini', queue: 'antrean' };
const NEXT_LOOP = { off: 'track', track: 'queue', queue: 'off' };

client.on(Events.InteractionCreate, async (i) => {
  if (!i.isChatInputCommand() || !i.guildId) return;

  try {
    await i.deferReply();

    switch (i.commandName) {
      case 'mino': {
        const s = await sessionForStart(i);
        s.textChannel = i.channel;
        if (s.base === 'p247' && s.query === LOFI_QUERY) {
          await i.editReply({ embeds: [ok(`Lofi 24/7 sudah aktif di <#${s.channelId}>.`)] });
          break;
        }
        setBase(s, 'p247', LOFI_QUERY);
        await i.editReply({ embeds: [ok(`Lofi 24/7 aktif di <#${s.channelId}>. Bot tidak akan keluar sendiri.`)] });
        break;
      }

      case 'p247': {
        const s = await sessionForStart(i);
        s.textChannel = i.channel;
        const q = (i.options.getString('query') || LOFI_QUERY).trim().slice(0, 100) || LOFI_QUERY;
        setBase(s, 'p247', q);
        await i.editReply({ embeds: [ok(`Putar terus 24/7 di <#${s.channelId}> dengan kata kunci **${q}**.`)] });
        break;
      }

      case 'minof': {
        const s = await sessionForStart(i);
        s.textChannel = i.channel;
        setBase(s, 'silent');
        await i.editReply({ embeds: [ok(`Bot diam di <#${s.channelId}>. Tidak memutar apa pun dan tidak akan keluar sendiri.`)] });
        break;
      }

      case 'minos': {
        const s = sessionForControl(i);
        const ch = s.channelId;
        closeSession(s);
        await i.editReply({ embeds: [ok(`Bot keluar dari <#${ch}>.`)] });
        break;
      }

      case 'minom': {
        const s = sessionForControl(i);
        s.textChannel = i.channel;
        s.muted = !s.muted;
        syncPlayer(s);
        if (s.connection) {
          try { s.connection.rejoin({ selfMute: s.muted, selfDeaf: true }); } catch {}
        }
        saveState();
        await i.editReply({ embeds: [ok(s.muted ? `Bot di-mute di <#${s.channelId}>.` : `Bot di-unmute di <#${s.channelId}>.`)] });
        break;
      }

      case 'play': {
        const query = i.options.getString('query', true).trim();
        const s = await sessionForStart(i);
        s.textChannel = i.channel;
        const track = await resolveQuery(query);
        s.queue.push(track);
        const pos = s.queue.length;

        // Lagu 24/7 yang sedang berjalan disela; lagu antrean tetap menunggu gilirannya
        if (!s.current || s.current.source === 'pool') {
          if (s.current) haltCurrent(s);
          playNext(s, 0);
        }
        await i.editReply({ embeds: [ok(`Ditambahkan: **${track.title}** (antrean ke-${pos}).`)] });
        break;
      }

      case 'stop': {
        const s = sessionForControl(i);
        s.textChannel = i.channel;
        setBase(s, 'silent');
        await i.editReply({ embeds: [ok(`Musik dihentikan dan antrean dikosongkan. Bot tetap di <#${s.channelId}>.`)] });
        break;
      }

      case 'skip': {
        const s = sessionForControl(i);
        s.textChannel = i.channel;
        if (!s.current && !s.queue.length && s.base !== 'p247') {
          await i.editReply({ embeds: [fail('Tidak ada yang sedang diputar.')] });
          break;
        }
        const was = s.current?.title;
        haltCurrent(s);
        playNext(s, 0);
        await i.editReply({ embeds: [ok(was ? `Melewati **${was}**.` : 'Melewati ke lagu berikutnya.')] });
        break;
      }

      case 'pause': {
        const s = sessionForControl(i);
        if (!s.current) {
          await i.editReply({ embeds: [fail('Tidak ada yang sedang diputar.')] });
          break;
        }
        s.paused = true;
        syncPlayer(s);
        await i.editReply({ embeds: [ok('Musik dijeda. Pakai /resume untuk melanjutkan.')] });
        break;
      }

      case 'resume': {
        const s = sessionForControl(i);
        s.paused = false;
        syncPlayer(s);
        if (!s.current) playNext(s, 0);
        await i.editReply({ embeds: [ok('Musik dilanjutkan.')] });
        break;
      }

      case 'loop': {
        const s = sessionForControl(i);
        const picked = i.options.getString('mode');
        s.loop = picked || NEXT_LOOP[s.loop];
        await i.editReply({ embeds: [ok(`Loop: **${LOOP_LABEL[s.loop]}**.`)] });
        break;
      }

      case 'minoai': {
        const question = i.options.getString('question', true);
        const name = i.member?.displayName || i.user.username;

        if (minoBusy.has(i.user.id)) {
          await i.editReply({ embeds: [fail('Pertanyaan sebelumnya masih diproses. Tunggu sebentar ya.')] });
          break;
        }
        minoBusy.add(i.user.id);

        const thinking = startThinking(i);
        let answer;
        try {
          answer = await askMino(question, name, thinking.state);
        } finally {
          await thinking.stop();
          minoBusy.delete(i.user.id);
        }

        const parts = chunk(answer);
        await i.editReply({ embeds: [minoEmbed(parts[0], `Ditanyakan oleh ${name}`)] });
        for (const part of parts.slice(1)) {
          await i.followUp({ embeds: [minoEmbed(part)] });
        }
        break;
      }
    }
  } catch (err) {
    const msg = err?.message || 'Terjadi kesalahan.';
    console.error(`[/${i.commandName}]`, msg);
    if (i.deferred || i.replied) await i.editReply({ content: '', components: [], embeds: [fail(msg)] }).catch(() => {});
    else await i.reply({ embeds: [fail(msg)], flags: MessageFlags.Ephemeral }).catch(() => {});
  }
});

// ─────────────────────────────────────────────────────────────
// READY, HEALTH CHECK, SHUTDOWN & LOGIN
// ─────────────────────────────────────────────────────────────
let CFG;

client.once(Events.ClientReady, async (c) => {
  try {
    const rest = new REST({ version: '10' }).setToken(CFG.token);
    const route = CFG.guildId
      ? Routes.applicationGuildCommands(CFG.clientId, CFG.guildId)
      : Routes.applicationCommands(CFG.clientId);
    // PUT menggantikan seluruh daftar, jadi command lama otomatis hilang
    await rest.put(route, { body: commands });
    console.log(`Slash command sudah didaftarkan (${commands.length} command).`);
  } catch (e) {
    console.error('Gagal mendaftarkan slash command:', e.message);
  }

  c.user.setActivity('Lofi 24/7', { type: ActivityType.Listening });
  console.log(`Login sebagai ${c.user.tag}`);

  restoreState();
});

// Pengecekan berkala: sambung ulang sesi yang putus dan lanjutkan musik bila macet
setInterval(() => {
  for (const s of [...sessions]) {
    if (s.closed) continue;
    if (s.connection && s.connection.state.status === VoiceConnectionStatus.Destroyed) s.connection = null;
    if (!s.connection && !s.rejoinTimer && !s.connecting) {
      scheduleRejoin(s, 0, 1);
    } else if (s.connection && !s.current && !s.nextTimer && !s.connecting && (s.queue.length || s.base === 'p247')) {
      playNext(s, 0);
    }
  }
}, HEALTH_INTERVAL);

process.on('unhandledRejection', (e) => {
  if (e?.code === 'ABORT_ERR') return;
  console.error('Unhandled:', e?.message || e);
});
process.on('uncaughtException', (e) => {
  console.error('Uncaught:', e?.message || e);
});

// Saat restart/shutdown: putuskan koneksi tanpa menghapus state, supaya bot bangkit lagi
function shutdown() {
  console.log('\nMenutup bot...');
  for (const s of [...sessions]) {
    try {
      s.closed = true;
      clearTimeout(s.nextTimer);
      clearTimeout(s.rejoinTimer);
      killProc(s);
      s.player.stop(true);
      const conn = s.connection;
      s.connection = null;
      if (conn) conn.destroy();
    } catch {}
  }
  for (const w of workers) {
    try { w.client.destroy(); } catch {}
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

(async () => {
  CFG = await getConfig();
  await preflight(CFG);

  client.login(CFG.token).catch((e) => {
    console.error('Login gagal:', e.message);
    process.exit(1);
  });

  for (const token of CFG.cloneTokens) {
    const w = addClone(token);
    w.client.login(token).catch((e) => {
      console.error(`Login ${w.label} gagal: ${e.message}`);
      w.disabled = true;
    });
  }
})();
