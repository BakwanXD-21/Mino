'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const {
  Client, GatewayIntentBits, Events, REST, Routes, SlashCommandBuilder,
  EmbedBuilder, ActivityType, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  MessageFlags, PermissionFlagsBits,
} = require('discord.js');
const {
  joinVoiceChannel, createAudioPlayer, createAudioResource, entersState,
  AudioPlayerStatus, VoiceConnectionStatus, StreamType, NoSubscriberBehavior,
  generateDependencyReport,
} = require('@discordjs/voice');

// ─────────────────────────────────────────────────────────────
// KONSTANTA
// ─────────────────────────────────────────────────────────────
const CONFIG_PATH = path.join(__dirname, 'config.json');
const YTDLP = 'yt-dlp';
const FFMPEG = 'ffmpeg';
const LLMF = 'llmf';

const IDLE_LEAVE_MS = 5 * 60_000;       // keluar voice jika tidak ada aktivitas
const FIRST_AUDIO_TIMEOUT = 45_000;     // batas tunggu audio pertama
const YT_CMD_TIMEOUT = 40_000;          // batas waktu pencarian yt-dlp
const VOICE_READY_TIMEOUT = 30_000;
const VOICE_ATTEMPTS = 2;

const LLM_ATTEMPT_TIMEOUT = 75_000;     // batas tiap percobaan llmf
const LLM_ATTEMPTS = 2;                 // percobaan ulang (llmf merotasi model)
const LLM_MAX_PARALLEL = 2;             // jaga CPU/RAM HP tetap aman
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
  // Jalan langsung jika config sudah ada (aman untuk auto-restart).
  // Gunakan `node bot.js --setup` untuk mengisi ulang.
  if (saved && !process.argv.includes('--setup')) return saved;
  return interactiveConfig(saved);
}

// ─────────────────────────────────────────────────────────────
// PERSONA MINO (dipakai /minoai, dikirim ke llmf)
// ─────────────────────────────────────────────────────────────
const MINO_SYSTEM = `Namamu Mino, asisten yang siap kapanpun di manapun, kepada siapapun, tapi hanya akan sangat² akrab dengan orang yang bernama IqwanoINO atau Ino, tugasmu hanya ai sehari² tapi bisa kirim link saran dll serta kadang kala gunakan emoji ramah ke siapapun, Tuanmu IqwanoINO atau Ino.

Jawab dalam bahasa Indonesia yang natural, singkat, dan langsung ke inti (sekitar 3 sampai 6 kalimat) kecuali diminta penjelasan detail. Gunakan Markdown Discord seperlunya.`;

// ─────────────────────────────────────────────────────────────
// UTIL PROSES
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

// Argumen dasar yt-dlp, diisi saat preflight (JS runtime, cookies, dsb.)
const YT = { base: ['--no-warnings', '--no-cache-dir'] };
const ytArgs = (args) => [...YT.base, ...args];

async function ytdlp(args, timeout = YT_CMD_TIMEOUT) {
  const r = await runCapture(YTDLP, ytArgs(args), timeout);
  if (r.code === 0) return r.out.trim();
  if (r.code === -1) throw new Error('yt-dlp tidak ditemukan di sistem ini.');
  if (r.code === -2) throw new Error('yt-dlp terlalu lama merespons (timeout).');
  throw new Error(r.err.trim() || `yt-dlp exit ${r.code}`);
}

function explainYtError(text) {
  const t = String(text || '');
  if (/sign in to confirm|not a bot|confirm you.?re not/i.test(t))
    return 'YouTube meminta verifikasi (IP terdeteksi bot). Coba sumber SoundCloud atau pasang cookies.';
  if (/requested format is not available|n challenge|nsig|javascript runtime|no supported javascript/i.test(t))
    return 'Gagal membaca format audio. Perbarui yt-dlp dan pasang JS runtime (lihat log saat start).';
  if (/private|unavailable|removed|copyright|not available in your country|blocked/i.test(t))
    return 'Video tidak tersedia (privat, dihapus, atau diblokir wilayah).';
  if (/http error 403|forbidden/i.test(t))
    return 'Akses ditolak server (403). Perbarui yt-dlp.';
  if (/timed out|timeout|temporary failure|unable to download|connection/i.test(t))
    return 'Koneksi lambat atau terputus saat mengambil audio.';
  const last = t.trim().split('\n').filter(Boolean).pop();
  return last ? `Gagal mengambil audio: ${last.slice(0, 200)}` : 'Audio tidak dapat diputar.';
}

// ─────────────────────────────────────────────────────────────
// PREFLIGHT: cek semua dependensi saat start dan beri petunjuk jelas
// ─────────────────────────────────────────────────────────────
async function preflight(cfg) {
  const warn = (t) => console.warn(`[!] ${t}`);
  const good = (t) => console.log(`[ok] ${t}`);

  // Node
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 12)) {
    warn(`Node ${process.versions.node} terlalu lama. @discordjs/voice terbaru butuh Node 22.12+ (jalankan: pkg upgrade nodejs).`);
  } else {
    good(`Node ${process.versions.node}`);
  }

  // Voice + DAVE (wajib sejak Discord mengaktifkan enkripsi E2EE di voice)
  try {
    const report = generateDependencyReport();
    console.log(report);
    if (!/davey:\s*\d/i.test(report)) {
      warn('@snazzah/davey tidak terdeteksi. Tanpa ini bot TIDAK bisa tersambung ke voice (timeout).');
      warn('Perbaiki: npm install @discordjs/voice@latest @snazzah/davey');
    }
  } catch {}

  // ffmpeg + libopus
  const enc = await runCapture(FFMPEG, ['-hide_banner', '-encoders']);
  if (enc.code === -1) warn('ffmpeg tidak ditemukan (pkg install ffmpeg).');
  else if (!/libopus/.test(enc.out)) warn('ffmpeg tidak punya libopus. Audio tidak bisa di-encode.');
  else good('ffmpeg + libopus');

  // yt-dlp
  const ver = await runCapture(YTDLP, ['--version']);
  if (ver.code !== 0) {
    warn('yt-dlp tidak ditemukan (pip install -U "yt-dlp[default]" --break-system-packages).');
  } else {
    good(`yt-dlp ${ver.out.trim()}`);
    const help = await runCapture(YTDLP, ['--help'], 20_000);
    if (/--js-runtimes/.test(help.out)) {
      YT.base.push('--js-runtimes', 'node');
      good('yt-dlp memakai JS runtime: node');
      const ejs = await runCapture('python3', ['-c', 'import yt_dlp_ejs']);
      if (ejs.code === 1) {
        warn('yt-dlp-ejs belum terpasang (abaikan jika yt-dlp kamu versi biner resmi).');
        warn('Perbaiki: pip install -U "yt-dlp[default]" --break-system-packages');
      }
    } else {
      warn('yt-dlp versi lama, belum mendukung --js-runtimes. Perbarui: pip install -U "yt-dlp[default]" --break-system-packages');
    }
  }

  if (cfg.cookies) {
    if (fs.existsSync(cfg.cookies)) {
      YT.base.push('--cookies', cfg.cookies);
      good(`cookies dipakai: ${cfg.cookies}`);
    } else {
      warn(`File cookies tidak ditemukan: ${cfg.cookies}`);
    }
  }

  // llmf
  if (whichSync(LLMF)) good('llmf ditemukan');
  else warn('llmf tidak ada di PATH. /minoai tidak akan berfungsi.');
}

// ─────────────────────────────────────────────────────────────
// CLIENT & STATE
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
    queue: [],
    current: null,
    run: null,
    proc: null,
    ytProc: null,
    loop: false,
    mode: 'normal', // 'normal' | 'mino'
    failures: 0,
    idleTimer: null,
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

// ─────────────────────────────────────────────────────────────
// TAMPILAN PESAN
// ─────────────────────────────────────────────────────────────
const titled = (author, desc, color = COLOR.brand) =>
  new EmbedBuilder().setColor(color).setAuthor({ name: author }).setDescription(desc);

const ok = (text) => titled('MinoBot', text, COLOR.muted);
const fail = (text) => titled('Gagal', text, COLOR.error);

const SOURCE_NAME = { youtube: 'YouTube', soundcloud: 'SoundCloud', link: 'Tautan', lofi: 'YouTube' };

function trackEmbed(heading, track, footer) {
  const e = new EmbedBuilder()
    .setColor(COLOR.brand)
    .setAuthor({ name: heading })
    .setDescription(`**${track.title}**`)
    .addFields({ name: 'Sumber', value: SOURCE_NAME[track.source] || 'Tautan', inline: true });
  if (footer) e.setFooter({ text: footer });
  return e;
}

// ─────────────────────────────────────────────────────────────
// PENCARIAN MULTI-SUMBER (ekstraktor yt-dlp) + CACHE
// ─────────────────────────────────────────────────────────────
const SEARCH_PREFIX = { youtube: 'ytsearch1', soundcloud: 'scsearch1' };
const searchCache = new Map();
const SEARCH_CACHE_TTL = 30 * 60_000;
const SEARCH_CACHE_MAX = 150;

async function searchTrack(query, source = 'auto') {
  const key = `${source}:${query.toLowerCase()}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_CACHE_TTL) return { ...hit.track };

  const order = source === 'auto' ? ['youtube', 'soundcloud'] : [source];
  let lastErr = '';

  for (const src of order) {
    let out = '';
    try {
      out = await ytdlp([
        '--flat-playlist',
        '--print', '%(id)s\t%(url)s\t%(title)s',
        `${SEARCH_PREFIX[src]}:${query}`,
      ]);
    } catch (e) {
      lastErr = e.message;
      console.error(`[search:${src}]`, e.message.split('\n').pop());
      continue;
    }

    const line = out.split('\n').find(Boolean);
    if (!line) continue;

    const [id, url, title] = line.split('\t');
    const link = src === 'youtube' ? `https://www.youtube.com/watch?v=${id}` : url;
    if (!/^https?:\/\//.test(link || '')) continue;

    const track = { url: link, title: title || query, source: src };
    if (searchCache.size >= SEARCH_CACHE_MAX) searchCache.delete(searchCache.keys().next().value);
    searchCache.set(key, { track, at: Date.now() });
    return { ...track };
  }

  const names = order.map((s) => SOURCE_NAME[s]).join(' lalu ');
  const reason = lastErr ? ` ${explainYtError(lastErr)}` : '';
  throw new Error(`Tidak menemukan "${query}" di ${names}.${reason}`);
}

async function resolveInput(input, source = 'auto') {
  if (/^https?:\/\//i.test(input)) return { url: input, title: input, source: 'link' };
  return searchTrack(input, source);
}

async function pickLofi() {
  const out = await ytdlp([
    '--flat-playlist',
    '--print', '%(id)s\t%(title)s',
    'ytsearch15:lofi hip hop chill radio 24/7',
  ]);
  const lines = out.split('\n').filter(Boolean);
  if (!lines.length) throw new Error('Tidak menemukan lofi.');
  const [id, title] = lines[Math.floor(Math.random() * lines.length)].split('\t');
  return { url: `https://www.youtube.com/watch?v=${id}`, title: title || id, source: 'lofi' };
}

// ─────────────────────────────────────────────────────────────
// PLAYBACK
// ffmpeg meng-encode ke Opus (libopus) dalam kontainer Ogg, jadi tidak ada
// encoding di JavaScript. Beban CPU ringan dan audio cepat mulai.
// ─────────────────────────────────────────────────────────────
function killProc(s) {
  if (s.run?.watchdog) clearTimeout(s.run.watchdog);
  for (const p of [s.proc, s.ytProc]) {
    if (p && !p.killed) {
      try { p.kill('SIGKILL'); } catch {}
    }
  }
  s.proc = null;
  s.ytProc = null;
}

function startTrack(guildId, track) {
  const s = getState(guildId);
  clearTimeout(s.idleTimer);
  killProc(s);
  s.current = track;

  const run = { gotAudio: false, skipped: false, err: '', watchdog: null };
  s.run = run;

  const ytProc = spawn(YTDLP, ytArgs([
    '-f', 'bestaudio/best',
    '--no-playlist',
    '--quiet',
    '--retries', '3',
    '--socket-timeout', '15',
    '-o', '-',
    track.url,
  ]), { stdio: ['ignore', 'pipe', 'pipe'] });

  const ff = spawn(FFMPEG, [
    '-hide_banner', '-loglevel', 'error',
    '-threads', '1',
    '-probesize', '32k', '-analyzeduration', '0',
    '-i', 'pipe:0',
    '-vn',
    '-c:a', 'libopus', '-b:a', '96k', '-application', 'audio',
    '-ar', '48000', '-ac', '2',
    '-f', 'ogg', '-flush_packets', '1',
    'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });

  ytProc.stdout.pipe(ff.stdin);
  ytProc.stdout.on('error', () => {});
  ff.stdin.on('error', () => {});
  ff.stdout.on('error', () => {});

  // Penanda audio sudah mengalir (tidak mengganggu pipe ke ffmpeg).
  ytProc.stdout.on('data', () => {
    if (!run.gotAudio) {
      run.gotAudio = true;
      s.failures = 0;
      clearTimeout(run.watchdog);
    }
  });

  ytProc.stderr.on('data', (d) => {
    run.err = (run.err + d.toString()).slice(-1500);
  });
  ff.stderr.on('data', (d) => {
    const t = d.toString().trim();
    if (t) console.error('[ffmpeg]', t);
  });

  ytProc.on('error', (e) => {
    run.err += `\nyt-dlp gagal dijalankan: ${e.message}`;
  });
  ff.on('error', (e) => {
    run.err += `\nffmpeg gagal dijalankan: ${e.message}`;
  });

  // Jika audio pertama tidak datang dalam batas waktu, hentikan dan laporkan.
  run.watchdog = setTimeout(() => {
    if (!run.gotAudio && s.run === run) {
      run.err += '\nTimed out menunggu audio pertama.';
      killProc(s);
    }
  }, FIRST_AUDIO_TIMEOUT);

  s.proc = ff;
  s.ytProc = ytProc;

  s.player.play(createAudioResource(ff.stdout, { inputType: StreamType.OggOpus }));
}

function scheduleIdleLeave(guildId) {
  const s = getState(guildId);
  clearTimeout(s.idleTimer);
  s.idleTimer = setTimeout(() => {
    if (!s.current && s.connection) {
      send(s, ok('Bot keluar dari voice karena tidak ada aktivitas.'));
      stopAll(guildId);
    }
  }, IDLE_LEAVE_MS);
}

async function onTrackEnd(guildId) {
  const s = getState(guildId);
  if (!s.current) return;

  const run = s.run;
  const failed = !!run && !run.gotAudio && !run.skipped;

  try {
    if (failed) {
      s.failures++;
      s.loop = false; // cegah loop tanpa akhir pada lagu yang gagal
      const reason = explainYtError(run.err);
      console.error('[play] gagal:', s.current.url, '|', (run.err.trim().split('\n').pop() || '-'));
      send(s, fail(`**${s.current.title}**\n${reason}`));
    } else if (s.loop) {
      return startTrack(guildId, s.current);
    }

    if (s.queue.length) {
      const next = s.queue.shift();
      send(s, trackEmbed('Sedang diputar', next, `Antrian tersisa: ${s.queue.length}`));
      return startTrack(guildId, next);
    }

    if (s.mode === 'mino') {
      if (s.failures >= 3) {
        s.mode = 'normal';
        send(s, fail('Mode lofi dihentikan karena beberapa lagu berturut-turut gagal diputar.'));
      } else {
        const next = await pickLofi();
        if (!s.current) return; // dihentikan saat mencari
        send(s, trackEmbed('Lofi 24/7', next));
        return startTrack(guildId, next);
      }
    }
  } catch (e) {
    console.error('[onTrackEnd]', e.message);
    send(s, fail(`Gagal melanjutkan lagu berikutnya. ${e.message}`));
  }

  killProc(s);
  s.current = null;
  s.run = null;
  scheduleIdleLeave(guildId);
}

function resetPlayback(guildId) {
  const s = getState(guildId);
  clearTimeout(s.idleTimer);
  s.queue = [];
  s.loop = false;
  s.mode = 'normal';
  s.failures = 0;
  s.current = null;
  killProc(s);
  s.run = null;
  s.player.stop(true);
}

function stopAll(guildId) {
  const s = getState(guildId);
  resetPlayback(guildId);
  const conn = s.connection;
  s.connection = null;
  if (conn) {
    try { conn.destroy(); } catch {}
  }
}

// ─────────────────────────────────────────────────────────────
// VOICE CONNECTION (dengan log status, retry, dan pengecekan izin)
// ─────────────────────────────────────────────────────────────
function watchConnection(conn, s, guildId) {
  conn.on('stateChange', (oldS, newS) => {
    console.log(`[voice] ${oldS.status} -> ${newS.status}`);
    if (newS.status === VoiceConnectionStatus.Disconnected) {
      const code = newS.closeCode;
      console.log('[voice] alasan putus:', newS.reason, code ?? '');
      if (code === 4017) {
        console.error('[voice] Kode 4017: klien tidak mendukung DAVE. Pasang @snazzah/davey dan perbarui @discordjs/voice.');
      }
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
    if (s.connection === conn) {
      s.connection = null;
      resetPlayback(guildId);
    }
  });
}

async function joinWithRetry(interaction, vc, s) {
  if (s.connection) {
    const old = s.connection;
    s.connection = null;
    try { old.destroy(); } catch {}
  }

  for (let attempt = 1; attempt <= VOICE_ATTEMPTS; attempt++) {
    const conn = joinVoiceChannel({
      channelId: vc.id,
      guildId: vc.guild.id,
      adapterCreator: interaction.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    watchConnection(conn, s, vc.guild.id);
    s.connection = conn;

    try {
      await entersState(conn, VoiceConnectionStatus.Ready, VOICE_READY_TIMEOUT);
      conn.subscribe(s.player);
      scheduleIdleLeave(vc.guild.id);
      return;
    } catch {
      console.error(`[voice] gagal konek (percobaan ${attempt}/${VOICE_ATTEMPTS}), status terakhir: ${conn.state.status}`);
      if (s.connection === conn) s.connection = null;
      try { conn.destroy(); } catch {}
    }
  }

  console.error('[voice] Tidak bisa tersambung. Penyebab tersering: @snazzah/davey belum terpasang');
  console.error('[voice] atau @discordjs/voice terlalu lama. Jalankan: npm install @discordjs/voice@latest @snazzah/davey');
  throw new Error('Gagal terhubung ke voice channel. Coba lagi sebentar lagi.');
}

async function connectTo(interaction) {
  const vc = interaction.member?.voice?.channel;
  if (!vc) throw new Error('Kamu harus masuk voice channel dulu.');

  const me = interaction.guild.members.me;
  const perms = vc.permissionsFor(me);
  if (!perms || !perms.has(PermissionFlagsBits.Connect) || !perms.has(PermissionFlagsBits.Speak)) {
    throw new Error('Bot tidak punya izin Connect atau Speak di voice channel itu.');
  }
  if (vc.full && !vc.members.has(me.id) && !perms.has(PermissionFlagsBits.MoveMembers)) {
    throw new Error('Voice channel sudah penuh.');
  }

  const s = getState(interaction.guildId);

  // Jika ada koneksi yang sedang berlangsung (perintah beruntun), tunggu dulu.
  if (s.connecting) await s.connecting.catch(() => {});

  const cur = s.connection;
  if (
    cur &&
    cur.state.status === VoiceConnectionStatus.Ready &&
    cur.joinConfig.channelId === vc.id
  ) return;

  s.connecting = joinWithRetry(interaction, vc, s).finally(() => { s.connecting = null; });
  return s.connecting;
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
  if (next) next(); // slot langsung diserahkan ke antrean berikutnya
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

    // Timeout berbasis kehilangan aktivitas: jika llmf terus mengeluarkan
    // output, waktu diperpanjang.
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

// Pecah jawaban panjang, utamakan batas baris agar markdown tidak rusak.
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

// Indikator berpikir yang bergerak. Jika llmf mengeluarkan output bertahap,
// teksnya langsung tampil. Mengembalikan state dan fungsi stop.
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
// MENU MINOBOT
// ─────────────────────────────────────────────────────────────
const MENU_TEXT = [
  '# MinoBot',
  '┃ Asisten dan media ringan untuk **InoStudios**',
  '',
  'Halo, saya **MinoBot**, asisten server ini. Saya membantu urusan musik dan tanya jawab harian dengan respons yang cepat dan ringan.',
  '',
  '**Keunggulan**',
  '',
  '> **Ringan**, tidak membebani server.',
  '> **Fungsional**, musik dari YouTube dan SoundCloud serta asisten AI.',
  '> **Fokus**, dibuat khusus untuk member InoStudios.',
  '',
  'Pilih menu di bawah untuk mulai.',
].join('\n');

const MENU_PAGES = {
  music: {
    title: 'Musik',
    body: [
      '`/play query` putar dari YouTube atau SoundCloud, bisa juga pakai tautan langsung.',
      '`/play query sumber:SoundCloud` pilih sumber pencarian.',
      '`/p247 query` ulangi satu lagu terus-menerus.',
    ].join('\n'),
  },
  lofi: {
    title: 'Lofi 24/7',
    body: [
      '`/mino` memutar lofi tanpa henti.',
      '`/minos` menghentikan mode lofi dan keluar dari voice.',
    ].join('\n'),
  },
  ai: {
    title: 'Mino AI',
    body: [
      '`/minoai question:` tanyakan apa saja kepada Mino.',
      'Bisa dipakai di channel mana pun di server ini.',
    ].join('\n'),
  },
  queue: {
    title: 'Antrian',
    body: [
      '`/queue` lihat daftar antrian lagu.',
      '`/nowplaying` lihat lagu yang sedang diputar.',
    ].join('\n'),
  },
  control: {
    title: 'Kontrol',
    body: [
      '`/skip` lewati lagu saat ini.',
      '`/loop` ulangi lagu saat ini.',
      '`/stop` hentikan musik dan keluar dari voice.',
    ].join('\n'),
  },
};

function menuRow() {
  const btn = (key, label, style) =>
    new ButtonBuilder().setCustomId(`menu:${key}`).setLabel(label).setStyle(style);
  return new ActionRowBuilder().addComponents(
    btn('music', 'Musik', ButtonStyle.Primary),
    btn('lofi', 'Lofi 24/7', ButtonStyle.Secondary),
    btn('ai', 'Mino AI', ButtonStyle.Secondary),
    btn('queue', 'Antrian', ButtonStyle.Secondary),
    btn('control', 'Kontrol', ButtonStyle.Secondary),
  );
}

async function handleMenuButton(i) {
  if (!i.customId.startsWith('menu:')) return;
  const page = MENU_PAGES[i.customId.slice(5)];
  if (!page) return;
  await i.reply({
    embeds: [titled(page.title, page.body)],
    flags: MessageFlags.Ephemeral,
  }).catch(() => {});
}

// ─────────────────────────────────────────────────────────────
// SLASH COMMANDS
// ─────────────────────────────────────────────────────────────
const sourceOption = (o) =>
  o.setName('sumber')
    .setDescription('Sumber pencarian (default: otomatis)')
    .setRequired(false)
    .addChoices(
      { name: 'Otomatis (YouTube lalu SoundCloud)', value: 'auto' },
      { name: 'YouTube', value: 'youtube' },
      { name: 'SoundCloud', value: 'soundcloud' },
    );

const commands = [
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Putar lagu dari judul, tautan YouTube, atau tautan lain')
    .addStringOption((o) => o.setName('query').setDescription('Judul lagu atau tautan').setRequired(true))
    .addStringOption(sourceOption),
  new SlashCommandBuilder().setName('skip').setDescription('Lewati lagu saat ini'),
  new SlashCommandBuilder().setName('queue').setDescription('Lihat antrian lagu'),
  new SlashCommandBuilder().setName('nowplaying').setDescription('Lagu yang sedang diputar'),
  new SlashCommandBuilder().setName('stop').setDescription('Hentikan musik dan keluar dari voice'),
  new SlashCommandBuilder().setName('loop').setDescription('Aktifkan atau matikan loop'),
  new SlashCommandBuilder()
    .setName('p247')
    .setDescription('Ulangi satu lagu terus-menerus (24/7)')
    .addStringOption((o) => o.setName('query').setDescription('Judul lagu atau tautan').setRequired(true))
    .addStringOption(sourceOption),
  new SlashCommandBuilder().setName('mino').setDescription('Radio lofi otomatis 24/7'),
  new SlashCommandBuilder().setName('minos').setDescription('Matikan mode lofi dan keluar dari voice'),
  new SlashCommandBuilder()
    .setName('minoai')
    .setDescription('Tanya Mino, asisten AI')
    .addStringOption((o) =>
      o.setName('question').setDescription('Pertanyaanmu untuk Mino').setRequired(true).setMaxLength(1000)
    ),
  new SlashCommandBuilder().setName('minobot').setDescription('Tampilkan menu MinoBot'),
].map((c) => c.toJSON());

// ─────────────────────────────────────────────────────────────
// HANDLER
// ─────────────────────────────────────────────────────────────
client.on(Events.InteractionCreate, async (i) => {
  if (i.isButton()) return handleMenuButton(i);
  if (!i.isChatInputCommand() || !i.guildId) return;

  const s = getState(i.guildId);
  s.textChannel = i.channel;

  try {
    await i.deferReply();

    switch (i.commandName) {
      case 'play': {
        const input = i.options.getString('query', true);
        const source = i.options.getString('sumber') || 'auto';
        // Pencarian dan koneksi voice berjalan bersamaan agar lebih cepat.
        const [track] = await Promise.all([resolveInput(input, source), connectTo(i)]);

        if (!s.current) {
          startTrack(i.guildId, track);
          await i.editReply({ embeds: [trackEmbed('Memutar', track)] });
        } else {
          s.queue.push(track);
          await i.editReply({ embeds: [
            titled('Ditambahkan ke antrian', `**${track.title}**`)
              .setFooter({ text: `Posisi #${s.queue.length} · ${SOURCE_NAME[track.source]}` }),
          ] });
        }
        break;
      }

      case 'skip': {
        if (!s.current) {
          await i.editReply({ embeds: [fail('Tidak ada lagu yang diputar.')] });
          break;
        }
        s.loop = false;
        if (s.run) s.run.skipped = true;
        s.player.stop();
        await i.editReply({ embeds: [ok('Lagu dilewati.')] });
        break;
      }

      case 'queue': {
        if (!s.queue.length) {
          await i.editReply({ embeds: [ok('Antrian kosong.')] });
          break;
        }
        const list = s.queue.slice(0, 10).map((t, n) => `${n + 1}. ${t.title}`).join('\n');
        await i.editReply({ embeds: [titled('Antrian', list)
          .setFooter({ text: `Total ${s.queue.length} lagu` })] });
        break;
      }

      case 'nowplaying': {
        if (!s.current) {
          await i.editReply({ embeds: [ok('Tidak ada lagu yang diputar.')] });
          break;
        }
        await i.editReply({ embeds: [trackEmbed('Sedang diputar', s.current)
          .addFields(
            { name: 'Loop', value: s.loop ? 'Aktif' : 'Mati', inline: true },
            { name: 'Mode', value: s.mode === 'mino' ? 'Lofi 24/7' : 'Normal', inline: true },
          )] });
        break;
      }

      case 'p247': {
        const input = i.options.getString('query', true);
        const source = i.options.getString('sumber') || 'auto';
        const [track] = await Promise.all([resolveInput(input, source), connectTo(i)]);
        s.queue = [];
        s.mode = 'normal';
        s.failures = 0;
        s.loop = true;
        startTrack(i.guildId, track);
        await i.editReply({ embeds: [trackEmbed('Loop 24/7', track)] });
        break;
      }

      case 'mino': {
        const needTrack = !s.current;
        const [track] = await Promise.all([
          needTrack ? pickLofi() : Promise.resolve(null),
          connectTo(i),
        ]);
        s.mode = 'mino';
        s.failures = 0;
        s.loop = false;
        if (track) {
          startTrack(i.guildId, track);
          await i.editReply({ embeds: [trackEmbed('Lofi 24/7', track)] });
        } else {
          await i.editReply({ embeds: [ok('Mode lofi aktif. Dilanjutkan setelah antrian habis.')] });
        }
        break;
      }

      case 'loop': {
        if (!s.current) {
          await i.editReply({ embeds: [ok('Tidak ada lagu yang diputar.')] });
          break;
        }
        s.loop = !s.loop;
        await i.editReply({ embeds: [ok(s.loop ? 'Loop diaktifkan.' : 'Loop dinonaktifkan.')] });
        break;
      }

      case 'stop':
      case 'minos': {
        stopAll(i.guildId);
        await i.editReply({ embeds: [ok(
          i.commandName === 'stop'
            ? 'Musik dihentikan dan bot keluar dari voice.'
            : 'Mode lofi dimatikan dan bot keluar dari voice.'
        )] });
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

      case 'minobot': {
        await i.editReply({ content: MENU_TEXT, components: [menuRow()] });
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
// READY, SHUTDOWN & LOGIN
// ─────────────────────────────────────────────────────────────
let CFG;

client.once(Events.ClientReady, async (c) => {
  try {
    const rest = new REST({ version: '10' }).setToken(CFG.token);
    const route = CFG.guildId
      ? Routes.applicationGuildCommands(CFG.clientId, CFG.guildId)
      : Routes.applicationCommands(CFG.clientId);
    await rest.put(route, { body: commands });
    console.log('Slash command sudah didaftarkan.');
  } catch (e) {
    console.error('Gagal mendaftarkan slash command:', e.message);
  }

  c.user.setActivity('musik 24/7', { type: ActivityType.Listening });
  console.log(`Login sebagai ${c.user.tag}`);
});

client.on('error', (e) => console.error('[client]', e.message));

process.on('unhandledRejection', (e) => {
  if (e?.code === 'ABORT_ERR') return;
  console.error('Unhandled:', e?.message || e);
});
process.on('uncaughtException', (e) => {
  console.error('Uncaught:', e?.message || e);
});

function shutdown() {
  console.log('\nMenutup bot...');
  for (const guildId of states.keys()) {
    try { stopAll(guildId); } catch {}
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
