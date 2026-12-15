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

// Jalur cadangan berbasis JavaScript (tanpa Python). Opsional: bot tetap jalan tanpa paket ini.
let ytdlCore = null;
try { ytdlCore = require('@distube/ytdl-core'); } catch {}

// ─────────────────────────────────────────────────────────────
// KONSTANTA
// ─────────────────────────────────────────────────────────────
const DATA_DIR = process.env.DATA_DIR || __dirname;
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const STATE_PATH = path.join(DATA_DIR, 'state.json');   // ingat channel & mode agar bangkit setelah restart
const YTDLP = 'yt-dlp';
const FFMPEG = 'ffmpeg';
const LLMF = 'llmf';

const RESOLVE_TIMEOUT = 25_000;       // batas ambil URL audio
const FIRST_AUDIO_TIMEOUT = 20_000;   // batas tunggu audio pertama
const VOICE_READY_TIMEOUT = 20_000;
const VOICE_ATTEMPTS = 2;
const HEALTH_INTERVAL = 60_000;       // pengecekan koneksi berkala (24/7)
const PREFETCH_MAX_AGE = 15 * 60_000; // URL hasil prefetch dipakai hanya jika masih segar
const LOFI_POOL_SIZE = 30;
const LOFI_POOL_TTL = 6 * 3_600_000;

const LLM_ATTEMPT_TIMEOUT = 75_000;
const LLM_ATTEMPTS = 2;
const LLM_MAX_PARALLEL = 2;
const LLM_CACHE_TTL = 10 * 60_000;

const COLOR = { brand: 0x5865f2, muted: 0x2b2d31, error: 0xed4245 };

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

// Argumen dasar yt-dlp, diisi saat preflight (JS runtime, cookies)
const YT = { base: ['--no-warnings'] };
const ytArgs = (args) => [...YT.base, ...args];

async function ytdlp(args, timeout = RESOLVE_TIMEOUT) {
  const r = await runCapture(YTDLP, ytArgs(args), timeout);
  if (r.code === 0) return r.out.trim();
  if (r.code === -1) throw new Error('yt-dlp tidak ditemukan di sistem ini.');
  if (r.code === -2) throw new Error('yt-dlp terlalu lama merespons (timeout).');
  throw new Error(r.err.trim() || `yt-dlp exit ${r.code}`);
}

function explainYtError(text) {
  const t = String(text || '');
  if (/sign in to confirm|not a bot|confirm you.?re not/i.test(t))
    return 'YouTube meminta verifikasi (IP terdeteksi bot). Pasang cookies di config.json.';
  if (/requested format is not available|n challenge|nsig|javascript runtime|no supported javascript/i.test(t))
    return 'Gagal membaca format audio. Perbarui yt-dlp dan pasang JS runtime.';
  if (/private|unavailable|removed|copyright|not available in your country|blocked/i.test(t))
    return 'Video tidak tersedia (privat, dihapus, atau diblokir wilayah).';
  if (/http error 403|forbidden/i.test(t))
    return 'Akses ditolak server (403). Perbarui yt-dlp.';
  if (/timed out|timeout|temporary failure|unable to download|connection/i.test(t))
    return 'Koneksi lambat atau terputus.';
  return `Gagal memutar: ${lastLine(t).slice(0, 200)}`;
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

  const ver = await runCapture(YTDLP, ['--version']);
  if (ver.code !== 0) {
    warn('yt-dlp tidak ditemukan.');
  } else {
    good(`yt-dlp ${ver.out.trim()}`);
    const help = await runCapture(YTDLP, ['--help'], 20_000);
    if (/--js-runtimes/.test(help.out)) {
      YT.base.push('--js-runtimes', 'node');
      good('yt-dlp memakai JS runtime: node');
    }
  }

  good(ytdlCore ? 'jalur cadangan @distube/ytdl-core aktif' : 'jalur cadangan @distube/ytdl-core tidak terpasang (opsional)');

  if (cfg.cookies) {
    if (fs.existsSync(cfg.cookies)) {
      YT.base.push('--cookies', cfg.cookies);
      good(`cookies dipakai: ${cfg.cookies}`);
    } else {
      warn(`File cookies tidak ditemukan: ${cfg.cookies}`);
    }
  }

  if (whichSync(LLMF)) good('llmf ditemukan');
  else warn('llmf tidak ada di PATH. /minoai tidak akan berfungsi.');
}

// ─────────────────────────────────────────────────────────────
// CLIENT & STATE
// mode: 'lofi' (putar lofi 24/7) | 'silent' (diam di voice) | 'off'
// want: channel yang harus ditempati bot (dipulihkan otomatis bila putus)
// ─────────────────────────────────────────────────────────────
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

const states = new Map();

function getState(guildId) {
  let s = states.get(guildId);
  if (s) return s;

  const player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
  });

  s = {
    connection: null,
    connecting: null,
    player,
    mode: 'off',
    want: null,
    current: null,
    run: null,
    proc: null,
    gen: 0,              // penanda generasi pemutaran, membatalkan resolve yang sudah usang
    failures: 0,
    nextTimer: null,
    rejoinTimer: null,
    prefetch: null,
    textChannel: null,
  };

  player.on(AudioPlayerStatus.Idle, () => onTrackEnd(guildId));
  player.on('error', (err) => {
    if (err?.code === 'ABORT_ERR') return;
    console.error('[player]', err.message);
  });

  states.set(guildId, s);
  return s;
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

// Simpan channel & mode ke disk agar bot bangkit otomatis setelah restart / reboot VPS
function saveState(guildId) {
  const s = getState(guildId);
  try {
    if (s.want) {
      fs.writeFileSync(STATE_PATH, JSON.stringify({ guildId, channelId: s.want.channelId, mode: s.mode }));
    } else {
      fs.rmSync(STATE_PATH, { force: true });
    }
  } catch (e) {
    console.error('[state] gagal menyimpan:', e.message);
  }
}

function restoreState() {
  try {
    const d = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    if (!d.guildId || !d.channelId) return;
    const s = getState(d.guildId);
    s.want = { channelId: d.channelId };
    s.mode = d.mode === 'lofi' ? 'lofi' : 'silent';
    console.log(`[state] memulihkan mode ${s.mode} di channel ${d.channelId}`);
    scheduleRejoin(d.guildId, 3_000, 1);
  } catch {}
}

// ─────────────────────────────────────────────────────────────
// LOFI: kumpulan lagu di-cache agar pergantian lagu tidak lambat
// ─────────────────────────────────────────────────────────────
let lofiPool = [];
let lofiPoolAt = 0;
let lofiLoading = null;

function refreshLofiPool() {
  if (lofiLoading) return lofiLoading;
  lofiLoading = (async () => {
    const out = await ytdlp([
      '--flat-playlist',
      '--print', '%(id)s\t%(title)s',
      `ytsearch${LOFI_POOL_SIZE}:lofi hip hop chill radio 24/7`,
    ], RESOLVE_TIMEOUT + 15_000);
    const list = out.split('\n').filter(Boolean).map((l) => {
      const [id, title] = l.split('\t');
      return { url: `https://www.youtube.com/watch?v=${id}`, title: title || id, source: 'lofi' };
    });
    if (!list.length) throw new Error('Tidak menemukan lofi.');
    lofiPool = list;
    lofiPoolAt = Date.now();
  })().finally(() => { lofiLoading = null; });
  return lofiLoading;
}

async function pickLofi() {
  const stale = Date.now() - lofiPoolAt > LOFI_POOL_TTL;
  if (!lofiPool.length || stale) {
    try {
      await refreshLofiPool();
    } catch (e) {
      if (!lofiPool.length) throw e;   // kalau pool lama masih ada, tetap pakai
    }
  }
  const i = Math.floor(Math.random() * lofiPool.length);
  return lofiPool.splice(i, 1)[0];
}

// ─────────────────────────────────────────────────────────────
// RESOLVE URL AUDIO
// yt-dlp -g hanya mengembalikan URL stream langsung. Data audio dibaca
// langsung oleh ffmpeg, jadi Node tidak perlu menyalurkan data lewat pipa.
// ─────────────────────────────────────────────────────────────
async function resolveAudioUrl(url, fallbackOnly) {
  const tryYtDlp = !fallbackOnly || !ytdlCore;
  if (tryYtDlp) {
    try {
      const out = await ytdlp(['-f', 'bestaudio/best', '--no-playlist', '-g', url], RESOLVE_TIMEOUT);
      const line = out.split('\n').map((l) => l.trim()).find((l) => /^https?:\/\//.test(l));
      if (line) return line;
    } catch (e) {
      console.error('[resolve:yt-dlp]', lastLine(e.message));
    }
  }
  if (ytdlCore) {
    const info = await withTimeout(ytdlCore.getInfo(url), RESOLVE_TIMEOUT, 'ytdl-core');
    const fmt = ytdlCore.chooseFormat(info.formats, { quality: 'highestaudio', filter: 'audioonly' });
    if (fmt?.url) return fmt.url;
  }
  throw new Error('Gagal mengambil audio dari sumber.');
}

// ─────────────────────────────────────────────────────────────
// PLAYBACK
// ffmpeg membaca URL langsung dan meng-encode ke Opus (libopus, ogg).
// Dengan -reconnect, koneksi HTTP yang putus di tengah akan disambung ulang.
// ─────────────────────────────────────────────────────────────
function killProc(s) {
  if (s.run?.watchdog) clearTimeout(s.run.watchdog);
  if (s.proc && !s.proc.killed) {
    try { s.proc.kill('SIGKILL'); } catch {}
  }
  s.proc = null;
}

function stopPlayback(guildId) {
  const s = getState(guildId);
  s.gen++;
  clearTimeout(s.nextTimer);
  s.nextTimer = null;
  s.prefetch = null;
  s.current = null;
  s.run = null;
  killProc(s);
  s.player.stop(true);
}

function startStream(guildId, track, url, fallbackUsed) {
  const s = getState(guildId);
  killProc(s);

  const run = { gotAudio: false, err: '', watchdog: null, fallbackUsed };
  s.run = run;
  s.current = track;

  const ff = spawn(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-threads', '1',
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
    '-probesize', '32k', '-analyzeduration', '0',
    '-i', url,
    '-vn', '-c:a', 'libopus', '-b:a', '96k', '-application', 'audio',
    '-ar', '48000', '-ac', '2',
    '-f', 'ogg', '-flush_packets', '1',
    'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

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

  if (s.mode === 'lofi') send(s, trackEmbed('Lofi 24/7', track));
}

async function playTrack(guildId, track, opts = {}) {
  const s = getState(guildId);
  const gen = ++s.gen;
  s.current = track;

  let url;
  try {
    url = opts.url || await resolveAudioUrl(track.url, !!opts.fallback);
  } catch (e) {
    if (gen !== s.gen) return;
    return handleFailure(guildId, track, e.message, !!opts.fallback);
  }
  if (gen !== s.gen) return;
  startStream(guildId, track, url, !!opts.fallback);
}

function handleFailure(guildId, track, errText, fallbackUsed) {
  const s = getState(guildId);
  s.failures++;
  s.current = null;
  s.run = null;
  console.error('[play] gagal:', track.url, '|', lastLine(errText));

  // Sebelum menyerah, coba sekali lagi lewat jalur cadangan
  if (!fallbackUsed) return playTrack(guildId, track, { fallback: true });

  if (s.mode === 'lofi') {
    if (s.failures === 1 || s.failures % 5 === 0) {
      send(s, fail(`**${track.title}** gagal diputar, lanjut ke lagu berikutnya.\n${explainYtError(errText)}`));
    }
    continueLofi(guildId, s.failures >= 3 ? 60_000 : 5_000);
  } else {
    send(s, fail(`**${track.title}** gagal diputar.\n${explainYtError(errText)}`));
  }
}

function prefetchNext(guildId) {
  const s = getState(guildId);
  if (s.mode !== 'lofi' || s.prefetch) return;
  s.prefetch = (async () => {
    const track = await pickLofi();
    const url = await resolveAudioUrl(track.url, false);
    return { track, url, at: Date.now() };
  })().catch((e) => {
    console.error('[prefetch]', e.message);
    return null;
  });
}

function continueLofi(guildId, delay = 0) {
  const s = getState(guildId);
  if (s.mode !== 'lofi' || !s.connection) return;
  clearTimeout(s.nextTimer);
  s.nextTimer = setTimeout(async () => {
    s.nextTimer = null;
    if (s.mode !== 'lofi' || !s.connection || s.current) return;
    try {
      let next = null;
      if (s.prefetch) {
        next = await s.prefetch;
        s.prefetch = null;
      }
      const fresh = next && Date.now() - next.at < PREFETCH_MAX_AGE;
      const track = fresh ? next.track : await pickLofi();
      const url = fresh ? next.url : null;
      if (s.mode !== 'lofi' || s.current) return;
      await playTrack(guildId, track, { url });
      prefetchNext(guildId);
    } catch (e) {
      console.error('[lofi]', e.message);
      s.failures++;
      continueLofi(guildId, 15_000);
    }
  }, delay);
}

async function onTrackEnd(guildId) {
  const s = getState(guildId);
  if (!s.current) return;

  const run = s.run;
  const track = s.current;
  s.current = null;
  s.run = null;
  killProc(s);

  if (run && !run.gotAudio) {
    return handleFailure(guildId, track, run.err, run.fallbackUsed);
  }
  s.failures = 0;
  if (s.mode === 'lofi') continueLofi(guildId, 0);
}

// ─────────────────────────────────────────────────────────────
// VOICE CONNECTION
// ─────────────────────────────────────────────────────────────
function watchConnection(conn, s, guildId) {
  conn.on('stateChange', (oldS, newS) => {
    console.log(`[voice] ${oldS.status} -> ${newS.status}`);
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
    stopPlayback(guildId);
    if (s.want) scheduleRejoin(guildId, 5_000, 1);   // putus tak terduga: sambung lagi
  });
}

async function joinWithRetry(vc, s) {
  if (s.connection) {
    const old = s.connection;
    s.connection = null;
    try { old.destroy(); } catch {}
  }

  for (let attempt = 1; attempt <= VOICE_ATTEMPTS; attempt++) {
    const conn = joinVoiceChannel({
      channelId: vc.id,
      guildId: vc.guild.id,
      adapterCreator: vc.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    watchConnection(conn, s, vc.guild.id);
    s.connection = conn;

    try {
      await entersState(conn, VoiceConnectionStatus.Ready, VOICE_READY_TIMEOUT);
      conn.subscribe(s.player);
      return conn;
    } catch {
      console.error(`[voice] gagal konek (percobaan ${attempt}/${VOICE_ATTEMPTS}), status: ${conn.state.status}`);
      if (s.connection === conn) s.connection = null;
      try { conn.destroy(); } catch {}
    }
  }
  throw new Error('Gagal terhubung ke voice channel. Coba lagi sebentar lagi.');
}

async function joinChannel(vc, s) {
  if (s.connecting) await s.connecting.catch(() => {});
  const cur = s.connection;
  if (cur && cur.state.status === VoiceConnectionStatus.Ready && cur.joinConfig.channelId === vc.id) return cur;
  s.connecting = joinWithRetry(vc, s).finally(() => { s.connecting = null; });
  return s.connecting;
}

function scheduleRejoin(guildId, delay = 5_000, attempt = 1) {
  const s = getState(guildId);
  if (!s.want || s.connection || s.rejoinTimer) return;
  s.rejoinTimer = setTimeout(async () => {
    s.rejoinTimer = null;
    if (!s.want || s.connection) return;
    try {
      const guild = client.guilds.cache.get(guildId) || (await client.guilds.fetch(guildId));
      const channel = guild.channels.cache.get(s.want.channelId) || (await guild.channels.fetch(s.want.channelId));
      if (!channel || !channel.isVoiceBased()) throw new Error('voice channel tidak ditemukan');
      await joinChannel(channel, s);
      console.log(`[voice] tersambung ulang ke ${channel.name}`);
      if (s.mode === 'lofi') continueLofi(guildId, 0);
    } catch (e) {
      console.error(`[voice] rejoin gagal (percobaan ${attempt}): ${e.message}`);
      scheduleRejoin(guildId, Math.min(60_000, 5_000 * 2 ** Math.min(attempt, 4)), attempt + 1);
    }
  }, delay);
}

// Bot sudah di voice → tidak pindah. Belum → masuk ke voice pemanggil.
async function ensureVoice(i, s) {
  if (s.connecting) await s.connecting.catch(() => {});
  if (s.connection) return s.connection.joinConfig.channelId;

  const vc = i.member?.voice?.channel;
  if (!vc) throw new Error('Kamu harus masuk voice channel dulu.');

  const me = i.guild.members.me;
  const perms = me ? vc.permissionsFor(me) : null;
  if (!perms || !perms.has(PermissionFlagsBits.Connect) || !perms.has(PermissionFlagsBits.Speak)) {
    throw new Error('Bot tidak punya izin Connect atau Speak di voice channel itu.');
  }
  if (vc.full && !vc.members.has(me.id) && !perms.has(PermissionFlagsBits.MoveMembers)) {
    throw new Error('Voice channel sudah penuh.');
  }

  await joinChannel(vc, s);
  return vc.id;
}

function leaveVoice(guildId) {
  const s = getState(guildId);
  s.want = null;
  s.mode = 'off';
  clearTimeout(s.rejoinTimer);
  s.rejoinTimer = null;
  stopPlayback(guildId);
  const conn = s.connection;
  s.connection = null;
  if (conn) {
    try { conn.destroy(); } catch {}
  }
  saveState(guildId);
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
// SLASH COMMANDS (hanya 4)
// ─────────────────────────────────────────────────────────────
const commands = [
  new SlashCommandBuilder()
    .setName('mino')
    .setDescription('Putar lofi 24/7 di voice (tidak memindahkan bot dari voice yang sudah ada)'),
  new SlashCommandBuilder()
    .setName('minof')
    .setDescription('Bot masuk voice dan diam saja, tanpa musik, tetap 24/7'),
  new SlashCommandBuilder()
    .setName('minos')
    .setDescription('Hentikan mode dan keluar dari voice'),
  new SlashCommandBuilder()
    .setName('minoai')
    .setDescription('Tanya Mino, asisten AI')
    .addStringOption((o) =>
      o.setName('question').setDescription('Pertanyaanmu untuk Mino').setRequired(true).setMaxLength(1000)
    ),
].map((c) => c.toJSON());

// ─────────────────────────────────────────────────────────────
// HANDLER
// ─────────────────────────────────────────────────────────────
client.on(Events.InteractionCreate, async (i) => {
  if (!i.isChatInputCommand() || !i.guildId) return;

  const gid = i.guildId;
  const s = getState(gid);
  s.textChannel = i.channel;

  try {
    await i.deferReply();

    switch (i.commandName) {
      case 'mino': {
        const channelId = await ensureVoice(i, s);
        const alreadyOn = s.mode === 'lofi' && !!s.current;
        s.want = { channelId };
        s.mode = 'lofi';
        s.failures = 0;
        saveState(gid);
        if (!alreadyOn) continueLofi(gid, 0);
        await i.editReply({ embeds: [ok(
          alreadyOn
            ? `Lofi 24/7 sudah aktif di <#${channelId}>.`
            : `Lofi 24/7 aktif di <#${channelId}>. Bot tidak akan keluar sendiri.`
        )] });
        break;
      }

      case 'minof': {
        const channelId = await ensureVoice(i, s);
        s.want = { channelId };
        s.mode = 'silent';
        stopPlayback(gid);
        saveState(gid);
        await i.editReply({ embeds: [ok(
          `Bot diam di <#${channelId}>. Tidak memutar apa pun dan tidak akan keluar sendiri.`
        )] });
        break;
      }

      case 'minos': {
        leaveVoice(gid);
        await i.editReply({ embeds: [ok('Mode dimatikan dan bot keluar dari voice.')] });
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
    // PUT menggantikan seluruh daftar, jadi command lama (play, skip, dst.) otomatis hilang
    await rest.put(route, { body: commands });
    console.log('Slash command sudah didaftarkan (4 command).');
  } catch (e) {
    console.error('Gagal mendaftarkan slash command:', e.message);
  }

  c.user.setActivity('Lofi 24/7', { type: ActivityType.Listening });
  console.log(`Login sebagai ${c.user.tag}`);

  refreshLofiPool()
    .then(() => console.log(`[lofi] ${lofiPool.length} lagu siap`))
    .catch((e) => console.error('[lofi]', e.message));

  restoreState();
});

client.on('error', (e) => console.error('[client]', e.message));

// Pengecekan berkala: bangkitkan koneksi yang diam-diam mati dan lanjutkan lofi bila macet
setInterval(() => {
  for (const [gid, s] of states) {
    if (!s.want) continue;
    const c = s.connection;
    if (c && c.state.status === VoiceConnectionStatus.Destroyed) s.connection = null;
    if (!s.connection && !s.rejoinTimer && !s.connecting) {
      scheduleRejoin(gid, 0, 1);
    } else if (s.connection && s.mode === 'lofi' && !s.current && !s.nextTimer && !s.connecting) {
      continueLofi(gid, 0);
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
  for (const [, s] of states) {
    try {
      s.gen++;
      clearTimeout(s.nextTimer);
      clearTimeout(s.rejoinTimer);
      killProc(s);
      s.player.stop(true);
      const conn = s.connection;
      s.connection = null;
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
  await preflight(CFG);
  client.login(CFG.token).catch((e) => {
    console.error('Login gagal:', e.message);
    process.exit(1);
  });
})();
