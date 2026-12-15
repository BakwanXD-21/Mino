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
const STATE_PATH = path.join(DATA_DIR, 'state.json');   // voice, mode, station, mute: dipulihkan setelah restart
const FFMPEG = 'ffmpeg';
const LLMF = 'llmf';

const LOFI_QUERY = 'lofi hip hop chill radio 24/7';     // default untuk /p247
const RESOLVE_TIMEOUT = 25_000;
const FIRST_AUDIO_TIMEOUT = 20_000;
const VOICE_READY_TIMEOUT = 20_000;
const VOICE_ATTEMPTS = 2;
const HEALTH_INTERVAL = 60_000;
const STALL_CHECK_INTERVAL = 15_000;
const STALL_LIMIT = 45_000;            // stream tanpa data selama ini dianggap macet, lalu disambung ulang
const PREFETCH_MAX_AGE = 10 * 60_000;
const POOL_SIZE = 25;
const POOL_TTL = 6 * 3_600_000;

const LLM_ATTEMPT_TIMEOUT = 75_000;
const LLM_ATTEMPTS = 2;
const LLM_MAX_PARALLEL = 2;
const LLM_CACHE_TTL = 10 * 60_000;

const COLOR = { brand: 0x5865f2, muted: 0x2b2d31, error: 0xed4245 };
const INTENTS = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates];

// Stasiun lofi menerima URL video YouTube atau URL stream langsung (Icecast/Shoutcast, mp3/aac/ogg).
// URL stasiun ada di stations/<kunci>.txt, satu URL per baris. Baris kosong dan yang diawali # diabaikan.
// Setiap kali lofi dimulai, satu URL dipilih acak. File dibaca ulang tiap kali, jadi bisa diedit tanpa restart.
const STATIONS = {
  default: { label: 'Lofi Radio (Default)', emoji: '📻' },
  anime: { label: 'Anime Lo-Fi', emoji: '🌸' },
  study: { label: 'Study Lo-Fi', emoji: '📖' },
  sleep: { label: 'Sleep Lo-Fi', emoji: '😴' },
};
const STATIONS_DIR = path.join(__dirname, 'stations');

function stationUrls(key) {
  try {
    return fs.readFileSync(path.join(STATIONS_DIR, `${key}.txt`), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && /^https?:\/\//i.test(l));
  } catch {
    return [];
  }
}

// ─────────────────────────────────────────────────────────────
// KONFIG
// Prioritas: environment variable > config.json > input interaktif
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

async function getConfig() {
  const saved = loadConfig();
  const env = {
    token: process.env.DISCORD_TOKEN,
    clientId: process.env.CLIENT_ID,
    guildId: process.env.GUILD_ID,
  };
  if (env.token && env.clientId) {
    return { ...(saved || {}), token: env.token, clientId: env.clientId, guildId: env.guildId || saved?.guildId || '' };
  }
  if (saved && !process.argv.includes('--setup')) return saved;
  return interactiveConfig(saved);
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
  if (/UNPLAYABLE|unavailable|private|removed|tidak tersedia|tidak bisa diputar|No playable/i.test(t))
    return 'Video tidak tersedia (privat, dihapus, atau diblokir).';
  if (/timeout|timed out/i.test(t))
    return 'Koneksi lambat atau timeout.';
  if (/403|forbidden/i.test(t))
    return 'Akses audio ditolak (403). URL biasanya kedaluwarsa atau IP diblokir.';
  return `Gagal memutar: ${lastLine(t).slice(0, 200)}`;
}

// ─────────────────────────────────────────────────────────────
// YOUTUBE: @distube/ytdl-core, JavaScript murni, tanpa yt-dlp
// ─────────────────────────────────────────────────────────────
// Versi ytdl-core berbeda-beda bentuk export-nya (langsung, atau lewat .default). Cari yang punya getInfo.
let ytdl = null;
try {
  const mod = require('@distube/ytdl-core');
  ytdl = [mod, mod?.default].find((m) => m && typeof m.getInfo === 'function') || null;
  if (!ytdl) console.error('[ytdl] getInfo tidak ditemukan. Export:', Object.keys(mod || {}).join(', '));
} catch (e) { console.error('[ytdl] gagal dimuat:', e.message); }

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// Pilih format audio sendiri bila chooseFormat tidak tersedia di versi ini
function pickAudioFormat(info) {
  if (typeof ytdl.chooseFormat === 'function') {
    try {
      const f = ytdl.chooseFormat(info.formats, { quality: 'highestaudio', filter: 'audioonly' });
      if (f?.url) return f;
    } catch {}
  }
  const audio = (info.formats || []).filter((f) => f.url && /audio\//.test(f.mimeType || '') && !f.hasVideo);
  audio.sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0));
  return audio[0] || null;
}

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
    return { url: hls, mime: '', ua: BROWSER_UA, title };
  }

  const fmt = pickAudioFormat(info);
  if (!fmt?.url) throw new Error('Tidak ada format audio untuk video ini.');
  return { url: fmt.url, mime: fmt.mimeType || '', ua: BROWSER_UA, title };
}

// ─────────────────────────────────────────────────────────────
// PREFLIGHT
// ─────────────────────────────────────────────────────────────
async function preflight() {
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

  if (whichSync(LLMF)) good('llmf ditemukan');
  else warn('llmf tidak ada di PATH. /minoai tidak akan berfungsi.');

  if (ytdl) good('@distube/ytdl-core siap (untuk /play, /p247, dan stasiun YouTube)');
  else warn('@distube/ytdl-core tidak terpasang. Pemutaran sumber YouTube tidak akan berfungsi.');

  for (const [key, st] of Object.entries(STATIONS)) {
    const n = stationUrls(key).length;
    if (n) good(`Stasiun ${st.label}: ${n} URL`);
    else warn(`stations/${key}.txt kosong atau tidak ada. Stasiun ${st.label} belum bisa diputar.`);
  }
}

// ─────────────────────────────────────────────────────────────
// BOT & STATE PER SERVER
// Satu token = satu bot. Discord hanya mengizinkan satu voice per server,
// jadi /minof di voice lain akan memindahkan bot ke sana.
// ─────────────────────────────────────────────────────────────
const client = new Client({ intents: INTENTS });
client.on('error', (e) => console.error('[client]', e.message));

const guilds = new Map();

function getG(guildId) {
  let g = guilds.get(guildId);
  if (g) return g;

  const player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
  });
  g = {
    guildId,
    channelId: null,          // voice tempat bot seharusnya berada (null = tidak di voice)
    connection: null,
    connecting: null,
    rejoinTimer: null,
    player,
    base: 'afk',              // 'afk' (diam) | 'lofi' (stasiun) | 'p247' (pencarian terus)
    station: 'default',
    query: LOFI_QUERY,
    muted: false,
    paused: false,
    queue: [],                // lagu dari /play
    loop: 'off',              // 'off' | 'track' | 'queue'
    current: null,
    run: null,
    proc: null,
    gen: 0,
    failures: 0,
    nextTimer: null,
    prefetch: null,
    pool: [],
    poolAt: 0,
    poolLoading: null,
    lofiShown: false,
    lastLofiUrl: null,
    textChannel: null,
  };

  player.on(AudioPlayerStatus.Idle, () => onTrackEnd(g));
  player.on('error', (err) => {
    if (err?.code === 'ABORT_ERR') return;
    console.error('[player]', err.message);
  });

  guilds.set(guildId, g);
  return g;
}

function send(g, embed) {
  if (g.textChannel) g.textChannel.send({ embeds: [embed] }).catch(() => {});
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

function saveState() {
  const list = [...guilds.values()]
    .filter((g) => g.channelId)
    .map((g) => ({
      guildId: g.guildId,
      channelId: g.channelId,
      base: g.base,
      query: g.query,
      station: g.station,
      muted: g.muted,
    }));
  try {
    if (list.length) fs.writeFileSync(STATE_PATH, JSON.stringify({ version: 4, sessions: list }));
    else fs.rmSync(STATE_PATH, { force: true });
  } catch (e) {
    console.error('[state] gagal menyimpan:', e.message);
  }
}

function restoreState() {
  let d;
  try { d = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return; }
  const list = Array.isArray(d.sessions) ? d.sessions : [];
  list.forEach((e, n) => {
    if (!e.guildId || !e.channelId) return;
    const g = getG(e.guildId);
    g.channelId = e.channelId;
    g.base = ['lofi', 'p247'].includes(e.base) ? e.base : 'afk';
    g.query = e.query || LOFI_QUERY;
    g.station = STATIONS[e.station] ? e.station : 'default';
    g.muted = !!e.muted;
    console.log(`[state] memulihkan ${g.base} di ${e.channelId}`);
    scheduleRejoin(g, 3_000 + n * 2_000, 1);
  });
}

// ─────────────────────────────────────────────────────────────
// VOICE
// ─────────────────────────────────────────────────────────────
function watchConnection(conn, g) {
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
    if (g.connection !== conn) return;   // destroy yang disengaja (pindah / minofs), abaikan
    g.connection = null;
    stopPlayback(g);
    if (g.channelId) scheduleRejoin(g, 5_000, 1);
  });
}

// Masuk ke voice channel. Kalau bot sudah di voice lain, bot dipindahkan.
// keep = true saat rejoin otomatis: channelId tetap dipertahankan agar percobaan berlanjut.
async function connectTo(g, guild, channelId, keep = false) {
  if (g.connecting) await g.connecting.catch(() => {});
  if (g.connection && g.channelId === channelId && g.connection.state.status === VoiceConnectionStatus.Ready) return;
  g.connecting = joinAttempt(g, guild, channelId, keep).finally(() => { g.connecting = null; });
  return g.connecting;
}

async function joinAttempt(g, guild, channelId, keep) {
  const wasConnected = !!g.connection;
  try {
    const vc = guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId));
    if (!vc || !vc.isVoiceBased()) throw new Error('Voice channel tidak ditemukan.');

    const me = guild.members.me;
    const perms = me ? vc.permissionsFor(me) : null;
    if (!perms || !perms.has(PermissionFlagsBits.Connect) || !perms.has(PermissionFlagsBits.Speak)) {
      throw new Error('Bot tidak punya izin Connect atau Speak di voice itu.');
    }
    if (vc.full && !vc.members.has(me.id) && !perms.has(PermissionFlagsBits.MoveMembers)) {
      throw new Error('Voice channel sudah penuh.');
    }

    if (g.connection) {
      const old = g.connection;
      g.connection = null;
      try { old.destroy(); } catch {}
    }

    g.channelId = channelId;
    saveState();

    for (let attempt = 1; attempt <= VOICE_ATTEMPTS; attempt++) {
      const conn = joinVoiceChannel({
        channelId,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
        selfMute: g.muted,
      });
      watchConnection(conn, g);
      g.connection = conn;

      try {
        await entersState(conn, VoiceConnectionStatus.Ready, VOICE_READY_TIMEOUT);
        conn.subscribe(g.player);
        saveState();
        return conn;
      } catch {
        console.error(`[voice] gagal konek (${attempt}/${VOICE_ATTEMPTS}), status: ${conn.state.status}`);
        if (g.connection === conn) g.connection = null;
        try { conn.destroy(); } catch {}
      }
    }
    throw new Error('Gagal terhubung ke voice channel. Coba lagi sebentar lagi.');
  } catch (e) {
    if (!keep && !wasConnected) {
      g.channelId = null;
      saveState();
    }
    throw e;
  }
}

function scheduleRejoin(g, delay = 5_000, attempt = 1) {
  if (!g.channelId || g.connection || g.rejoinTimer || g.connecting) return;
  g.rejoinTimer = setTimeout(async () => {
    g.rejoinTimer = null;
    if (!g.channelId || g.connection) return;
    try {
      const guild = client.guilds.cache.get(g.guildId);
      if (!guild) throw new Error('bot belum ada di server ini');
      await connectTo(g, guild, g.channelId, true);
      console.log(`[voice] tersambung ulang ke ${g.channelId}`);
      playNext(g, 0);
    } catch (e) {
      console.error(`[voice] rejoin gagal (percobaan ${attempt}): ${e.message}`);
      scheduleRejoin(g, Math.min(60_000, 5_000 * 2 ** Math.min(attempt, 4)), attempt + 1);
    }
  }, delay);
}

// Keluar dari voice dan lupakan channel (/minofs)
function leaveVoice(g) {
  g.base = 'afk';
  g.queue = [];
  g.channelId = null;
  clearTimeout(g.rejoinTimer);
  g.rejoinTimer = null;
  stopPlayback(g);
  const conn = g.connection;
  g.connection = null;
  if (conn) {
    try { conn.destroy(); } catch {}
  }
  saveState();
}

// ─────────────────────────────────────────────────────────────
// PLAYBACK
// Satu mesin untuk semua sumber: lofi (URL stasiun), antrean /play, dan pencarian /p247.
// ─────────────────────────────────────────────────────────────
function killProc(g) {
  if (g.run?.watchdog) clearTimeout(g.run.watchdog);
  if (g.proc && !g.proc.killed) {
    try { g.proc.kill('SIGKILL'); } catch {}
  }
  g.proc = null;
}

// Hentikan lagu yang sedang berjalan (antrean tidak ikut dihapus)
function haltCurrent(g) {
  g.gen++;
  clearTimeout(g.nextTimer);
  g.nextTimer = null;
  killProc(g);
  g.current = null;
  g.run = null;
  g.player.stop(true);
}

function stopPlayback(g) {
  g.prefetch = null;
  haltCurrent(g);
}

// Pause dan mute ditangani di player. Lagu tetap berjalan di belakang layar.
function syncPlayer(g) {
  if (g.paused || g.muted) g.player.pause();
  else g.player.unpause();
}

// Ganti mode dasar. Antrean dikosongkan dan pemutaran dimulai ulang.
function setBase(g, base, opts = {}) {
  g.base = base;
  if (opts.query) g.query = opts.query;
  if (opts.station) g.station = opts.station;
  g.pool = [];
  g.poolAt = 0;
  g.queue = [];
  g.failures = 0;
  g.lofiShown = false;
  stopPlayback(g);
  saveState();
  if (base !== 'afk') playNext(g, 0);
}

async function refillPool(g) {
  if (g.poolLoading) return g.poolLoading;
  g.poolLoading = (async () => {
    const list = await ytSearch(g.query, POOL_SIZE);
    if (!list.length) throw new Error(`Tidak menemukan hasil untuk "${g.query}".`);
    g.pool = list;
    g.poolAt = Date.now();
  })().finally(() => { g.poolLoading = null; });
  return g.poolLoading;
}

async function pickFromPool(g) {
  const stale = Date.now() - g.poolAt > POOL_TTL;
  if (!g.pool.length || stale) {
    try {
      await refillPool(g);
    } catch (e) {
      if (!g.pool.length) throw e;
    }
  }
  if (!g.pool.length) throw new Error('Kumpulan lagu kosong.');
  const i = Math.floor(Math.random() * g.pool.length);
  return { ...g.pool.splice(i, 1)[0], source: 'pool' };
}

// Satu sumber dipilih acak dari stations/<kunci>.txt, tanpa mengulang sumber yang sama berturut-turut.
function lofiTrack(g) {
  const st = STATIONS[g.station];
  const urls = stationUrls(g.station);
  if (!urls.length) {
    const err = new Error(`Stasiun ${st.label} belum ada URL. Isi stations/${g.station}.txt.`);
    err.code = 'NO_STATION';
    throw err;
  }
  const choices = urls.length > 1 ? urls.filter((u) => u !== g.lastLofiUrl) : urls;
  const url = choices[Math.floor(Math.random() * choices.length)];
  g.lastLofiUrl = url;
  const videoId = extractVideoId(url);
  if (videoId) {
    return { id: videoId, title: `${st.emoji} ${st.label}`, source: 'lofi', src: null };
  }
  return { id: `lofi:${g.station}`, title: `${st.emoji} ${st.label}`, source: 'lofi', src: { url, mime: '', ua: null, title: '' } };
}

async function pickNext(g) {
  if (g.queue.length) return g.queue.shift();
  if (g.base === 'lofi') return lofiTrack(g);
  if (g.base !== 'p247') return null;

  if (g.prefetch) {
    const p = await g.prefetch;
    g.prefetch = null;
    if (p && g.base === 'p247' && Date.now() - p.at < PREFETCH_MAX_AGE) return p.track;
    if (p) p.track.src = null;
  }
  return pickFromPool(g);
}

function prefetchNext(g) {
  if (g.base !== 'p247' || g.prefetch || g.queue.length) return;
  g.prefetch = (async () => {
    const track = await pickFromPool(g);
    track.src = await resolveAudioUrl(track.id);
    return { track, at: Date.now() };
  })().catch((e) => {
    console.error('[prefetch]', e.message);
    return null;
  });
}

function startStream(g, track, src) {
  killProc(g);
  const run = { gotAudio: false, err: '', watchdog: null, lastAt: Date.now() };
  g.run = run;
  g.current = track;

  // Audio YouTube sudah Opus: cukup di-remux tanpa encode ulang. Stream radio di-encode ke Opus.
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

  // Penanda audio pertama dan waktu data terakhir (untuk mendeteksi stream macet)
  const tap = new Transform({
    transform(chunk, _enc, cb) {
      run.lastAt = Date.now();
      if (!run.gotAudio) {
        run.gotAudio = true;
        g.failures = 0;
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
    if (!run.gotAudio && g.run === run) {
      run.err += '\nTimed out menunggu audio pertama.';
      killProc(g);
    }
  }, FIRST_AUDIO_TIMEOUT);

  g.proc = ff;
  g.player.play(createAudioResource(tap, { inputType: StreamType.OggOpus }));
  syncPlayer(g);

  if (track.source === 'pool') prefetchNext(g);
  // Lofi tidak pernah selesai, jadi embed-nya hanya dikirim sekali per sesi (tidak spam saat sambung ulang)
  if (track.source === 'lofi') {
    if (!g.lofiShown) {
      g.lofiShown = true;
      send(g, trackEmbed('Lofi Radio', track));
    }
  } else {
    const heading = track.source === 'queue' ? 'Sedang diputar' : `24/7 · ${g.query}`;
    send(g, trackEmbed(heading, track));
  }
}

async function playTrack(g, track) {
  const gen = ++g.gen;
  g.current = track;

  let src = track.src;
  if (!src) {
    try {
      src = await resolveAudioUrl(track.id);
    } catch (e) {
      if (gen !== g.gen) return;
      return trackFailed(g, track, e.message);
    }
  }
  if (gen !== g.gen) return;
  if (src.title) track.title = src.title;
  startStream(g, track, src);
}

function trackFailed(g, track, errText) {
  g.current = null;
  g.run = null;
  g.failures++;
  console.error('[play] gagal:', track.title, '|', lastLine(errText));
  if (g.failures === 1 || g.failures % 5 === 0) {
    send(g, fail(`**${track.title}** gagal diputar.\n${explainError(errText)}`));
  }
  if (g.queue.length || g.base !== 'afk') playNext(g, g.failures >= 3 ? 30_000 : 3_000);
}

function playNext(g, delay = 0) {
  if (!g.connection) return;
  clearTimeout(g.nextTimer);
  g.nextTimer = setTimeout(async () => {
    g.nextTimer = null;
    if (!g.connection || g.current) return;

    let next;
    try {
      next = await pickNext(g);
    } catch (e) {
      if (e.code === 'NO_STATION') {
        g.base = 'afk';
        saveState();
        send(g, fail(e.message));
        return;
      }
      console.error('[play]', e.message);
      g.failures++;
      if (g.base === 'p247') playNext(g, g.failures >= 3 ? 60_000 : 15_000);
      return;
    }
    if (!next) return;   // tidak ada lagu: bot diam di voice

    if (!g.connection || g.current) {
      if (next.source === 'queue') g.queue.unshift(next);   // keburu terisi: kembalikan ke antrean
      return;
    }
    await playTrack(g, next);
  }, delay);
}

async function onTrackEnd(g) {
  if (!g.current) return;   // dihentikan sengaja (stop, skip, pause), bukan lagu selesai

  const run = g.run;
  const track = g.current;
  killProc(g);
  g.current = null;
  g.run = null;

  if (run && !run.gotAudio) return trackFailed(g, track, run.err);
  g.failures = 0;

  // Stasiun lofi tidak pernah "selesai": kalau stream putus, sambung lagi
  if (track.source === 'lofi') return playNext(g, 3_000);

  if (g.loop === 'track') g.queue.unshift({ ...track, src: null });
  else if (g.loop === 'queue' && track.source === 'queue') g.queue.push({ ...track, src: null });

  playNext(g, 0);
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
// HELPER COMMAND
// ─────────────────────────────────────────────────────────────
// Command yang butuh voice: bot masuk (atau pindah) ke voice pemanggil
async function ensureVoice(i) {
  const vc = i.member?.voice?.channel;
  if (!vc) throw new Error('Kamu harus masuk voice channel dulu.');
  const g = getG(i.guildId);
  await connectTo(g, vc.guild, vc.id);
  g.textChannel = i.channel;
  return g;
}

// Command kontrol: bot harus sudah ada di voice
function needVoice(i) {
  const g = guilds.get(i.guildId);
  if (!g || !g.channelId) throw new Error('Bot belum ada di voice. Pakai /mino, /minof, atau /play dulu.');
  if (g.connecting) throw new Error('Bot sedang masuk voice, coba lagi sebentar.');
  g.textChannel = i.channel;
  return g;
}

function checkStation(key) {
  const st = STATIONS[key];
  if (!st) throw new Error('Stasiun tidak dikenal.');
  if (!stationUrls(key).length) throw new Error(`Stasiun **${st.label}** belum ada URL. Isi stations/${key}.txt dulu.`);
}

// ─────────────────────────────────────────────────────────────
// SLASH COMMANDS
// ─────────────────────────────────────────────────────────────
const stationChoices = Object.entries(STATIONS).map(([value, st]) => ({ name: st.label, value }));

const commands = [
  new SlashCommandBuilder()
    .setName('mino')
    .setDescription('Putar lofi radio di voice kamu (stasiun terakhir)'),
  new SlashCommandBuilder()
    .setName('mino-station')
    .setDescription('Pilih stasiun lofi lalu putar')
    .addStringOption((o) =>
      o.setName('station').setDescription('Pilih stasiun').setRequired(true).addChoices(...stationChoices)
    ),
  new SlashCommandBuilder()
    .setName('minos')
    .setDescription('Hentikan lofi radio (bot tetap di voice)'),
  new SlashCommandBuilder()
    .setName('minof')
    .setDescription('Bot AFK: masuk voice kamu dan diam, tetap 24/7 (pindah jika sudah di voice lain)'),
  new SlashCommandBuilder()
    .setName('minofs')
    .setDescription('Keluarkan bot AFK dari voice'),
  new SlashCommandBuilder()
    .setName('minom')
    .setDescription('Tampilkan menu Mino'),
  new SlashCommandBuilder()
    .setName('minoai')
    .setDescription('Tanya Mino, asisten AI')
    .addStringOption((o) =>
      o.setName('question').setDescription('Pertanyaanmu untuk Mino').setRequired(true).setMaxLength(1000)
    ),
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Putar lagu YouTube (judul atau link) dan masukkan ke antrean')
    .addStringOption((o) =>
      o.setName('query').setDescription('Judul lagu atau link YouTube').setRequired(true).setMaxLength(200)
    ),
  new SlashCommandBuilder()
    .setName('p247')
    .setDescription('Putar terus dari hasil pencarian YouTube')
    .addStringOption((o) =>
      o.setName('query').setDescription(`Kata kunci (default: ${LOFI_QUERY})`).setMaxLength(100)
    ),
  new SlashCommandBuilder()
    .setName('pause')
    .setDescription('Jeda musik'),
  new SlashCommandBuilder()
    .setName('resume')
    .setDescription('Lanjutkan musik yang dijeda'),
  new SlashCommandBuilder()
    .setName('skip')
    .setDescription('Lewati lagu yang sedang diputar'),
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

const LOOP_LABEL = { off: 'mati', track: 'lagu ini', queue: 'antrean' };
const NEXT_LOOP = { off: 'track', track: 'queue', queue: 'off' };

const MENU_TEXT = [
  '**Lofi Radio**',
  '`/mino` putar lofi radio (stasiun terakhir)',
  '`/mino-station` pilih stasiun: Anime, Study, Sleep, Default',
  '`/minos` hentikan lofi radio (bot tetap di voice)',
  '',
  '**Bot AFK**',
  '`/minof` bot masuk voice kamu dan diam, tetap 24/7',
  '`/minofs` keluarkan bot dari voice',
  '',
  '**Musik YouTube**',
  '`/play` putar lagu atau link YouTube',
  '`/p247` putar terus dari pencarian',
  '`/pause` `/resume` `/skip` `/loop`',
  '',
  '**AI**',
  '`/minoai` tanya Mino',
].join('\n');

// ─────────────────────────────────────────────────────────────
// HANDLER
// ─────────────────────────────────────────────────────────────
client.on(Events.InteractionCreate, async (i) => {
  if (!i.isChatInputCommand() || !i.guildId) return;

  try {
    await i.deferReply();

    switch (i.commandName) {
      case 'mino': {
        const cur = guilds.get(i.guildId);
        const key = cur?.station || 'default';
        checkStation(key);
        const g = await ensureVoice(i);
        if (g.base === 'lofi' && g.current) {
          await i.editReply({ embeds: [ok(`Lofi radio sudah aktif di <#${g.channelId}>.`)] });
          break;
        }
        setBase(g, 'lofi', { station: key });
        await i.editReply({ embeds: [ok(`Lofi radio **${STATIONS[key].label}** aktif di <#${g.channelId}>.`)] });
        break;
      }

      case 'mino-station': {
        const key = i.options.getString('station', true);
        checkStation(key);
        const g = await ensureVoice(i);
        setBase(g, 'lofi', { station: key });
        await i.editReply({ embeds: [ok(`Stasiun diganti ke **${STATIONS[key].label}** di <#${g.channelId}>.`)] });
        break;
      }

      case 'minos': {
        const g = guilds.get(i.guildId);
        if (!g || !g.channelId) {
          await i.editReply({ embeds: [fail('Bot tidak sedang di voice.')] });
          break;
        }
        setBase(g, 'afk');
        await i.editReply({ embeds: [ok(`Lofi radio dihentikan. Bot tetap di <#${g.channelId}> dan diam.`)] });
        break;
      }

      case 'minof': {
        const g = await ensureVoice(i);
        setBase(g, 'afk');
        await i.editReply({ embeds: [ok(`Bot AFK di <#${g.channelId}>. Tidak memutar apa pun dan tidak akan keluar sendiri.`)] });
        break;
      }

      case 'minofs': {
        const g = guilds.get(i.guildId);
        if (!g || !g.channelId) {
          await i.editReply({ embeds: [fail('Bot tidak sedang di voice.')] });
          break;
        }
        const ch = g.channelId;
        leaveVoice(g);
        await i.editReply({ embeds: [ok(`Bot keluar dari <#${ch}>.`)] });
        break;
      }

      case 'minom': {
        await i.editReply({ embeds: [titled('MinoBot · Menu', MENU_TEXT, COLOR.brand)] });
        break;
      }

      case 'play': {
        const query = i.options.getString('query', true).trim();
        const g = await ensureVoice(i);
        const track = await resolveQuery(query);
        g.queue.push(track);
        const pos = g.queue.length;

        // Lofi atau pencarian 24/7 yang sedang berjalan disela. Antrean tetap di urutannya.
        if (!g.current || g.current.source !== 'queue') {
          if (g.current) haltCurrent(g);
          playNext(g, 0);
        }
        await i.editReply({ embeds: [ok(`Ditambahkan: **${track.title}** (antrean ke-${pos}).`)] });
        break;
      }

      case 'p247': {
        const g = await ensureVoice(i);
        const q = (i.options.getString('query') || LOFI_QUERY).trim().slice(0, 100) || LOFI_QUERY;
        setBase(g, 'p247', { query: q });
        await i.editReply({ embeds: [ok(`Putar terus di <#${g.channelId}> dengan kata kunci **${q}**.`)] });
        break;
      }

      case 'pause': {
        const g = needVoice(i);
        if (!g.current) {
          await i.editReply({ embeds: [fail('Tidak ada yang sedang diputar.')] });
          break;
        }
        g.paused = true;
        syncPlayer(g);
        await i.editReply({ embeds: [ok('Musik dijeda. Pakai /resume untuk melanjutkan.')] });
        break;
      }

      case 'resume': {
        const g = needVoice(i);
        g.paused = false;
        syncPlayer(g);
        if (!g.current) playNext(g, 0);
        await i.editReply({ embeds: [ok('Musik dilanjutkan.')] });
        break;
      }

      case 'skip': {
        const g = needVoice(i);
        if (!g.current && !g.queue.length && g.base === 'afk') {
          await i.editReply({ embeds: [fail('Tidak ada yang sedang diputar.')] });
          break;
        }
        const was = g.current?.title;
        haltCurrent(g);
        playNext(g, 0);
        await i.editReply({ embeds: [ok(was ? `Melewati **${was}**.` : 'Melewati ke lagu berikutnya.')] });
        break;
      }

      case 'loop': {
        const g = needVoice(i);
        const picked = i.options.getString('mode');
        g.loop = picked || NEXT_LOOP[g.loop];
        await i.editReply({ embeds: [ok(`Loop: **${LOOP_LABEL[g.loop]}**.`)] });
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

  c.user.setActivity('Lofi Radio 24/7', { type: ActivityType.Listening });
  console.log(`Login sebagai ${c.user.tag}`);

  restoreState();
});

// Pengecekan berkala: sambung ulang bila putus, lanjutkan musik bila macet
setInterval(() => {
  for (const g of guilds.values()) {
    if (!g.channelId) continue;
    if (g.connection && g.connection.state.status === VoiceConnectionStatus.Destroyed) g.connection = null;
    if (!g.connection && !g.rejoinTimer && !g.connecting) {
      scheduleRejoin(g, 0, 1);
    } else if (g.connection && !g.current && !g.nextTimer && !g.connecting && g.base !== 'afk') {
      playNext(g, 0);
    }
  }
}, HEALTH_INTERVAL);

// Stream yang tidak mengirim data lama: hentikan proses ffmpeg-nya, lalu lofi akan disambung ulang
setInterval(() => {
  for (const g of guilds.values()) {
    const run = g.run;
    if (!run || !run.gotAudio || g.paused || g.muted) continue;
    if (Date.now() - run.lastAt > STALL_LIMIT) {
      console.error(`[stall] ${g.current?.title || 'stream'} tidak mengirim data, disambung ulang`);
      killProc(g);
    }
  }
}, STALL_CHECK_INTERVAL);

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
  for (const g of guilds.values()) {
    try {
      g.gen++;
      clearTimeout(g.nextTimer);
      clearTimeout(g.rejoinTimer);
      killProc(g);
      g.player.stop(true);
      const conn = g.connection;
      g.connection = null;
      if (conn) conn.destroy();
    } catch {}
  }
  client.destroy();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

(async () => {
  CFG = await getConfig();
  await preflight();
  client.login(CFG.token).catch((e) => {
    console.error('Login gagal:', e.message);
    process.exit(1);
  });
})();
