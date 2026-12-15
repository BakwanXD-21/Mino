# MinoBot v3

Bot musik Discord yang ringan untuk VPS kecil (0,1 CPU, 256MB RAM). Audio YouTube memakai `@distube/ytdl-core` (JavaScript murni). Pencarian membaca halaman hasil YouTube secara ringan. Tanpa yt-dlp dan tanpa Python untuk musik.

## Kagebunshin (bot clone)
Discord hanya mengizinkan satu bot berada di satu voice channel per server. Agar `/minof` bisa dipanggil di banyak voice tanpa memindahkan bot yang sudah ada, setiap voice membutuhkan bot sendiri:

1. Buat aplikasi bot baru di Discord Developer Portal untuk tiap clone.
2. Undang semua clone ke server dengan izin Connect dan Speak (scope `bot`, tanpa perlu slash command).
3. Isi `DISCORD_CLONE_TOKENS=token1,token2` di `.env`.

Bot utama (yang menerima slash command) tetap satu. Clone hanya masuk voice. Saat `/minof` dipanggil dari voice lain, clone yang bebas akan masuk ke sana, sementara bot utama tetap di voice sebelumnya.

## Command
| Command | Fungsi |
|---|---|
| `/mino` | Lofi 24/7 di voice kamu |
| `/minof` | Masuk voice dan diam, tanpa musik, tetap 24/7 |
| `/minos` | Keluar dari voice tempat kamu berada |
| `/minom` | Mute / unmute bot di voice |
| `/minoai` | Tanya Mino AI (llmf) |
| `/play <judul atau link>` | Putar lagu dan masuk antrean. Lagu ini menyela mode 24/7 |
| `/p247 [kata kunci]` | Putar terus 24/7 dari hasil pencarian (default: lofi) |
| `/stop` | Hentikan musik, kosongkan antrean, bot tetap di voice |
| `/skip` | Lewati lagu sekarang |
| `/pause` | Jeda |
| `/resume` | Lanjutkan |
| `/loop [mode]` | Mati / lagu ini / antrean. Tanpa mode, berganti otomatis |

Command kontrol (`/skip`, `/pause`, `/stop`, `/loop`, `/minom`, `/minos`) memakai bot di voice tempat kamu berada. Jika hanya ada satu bot di server, bot itu yang dipakai.

## Menjalankan dengan Docker (disarankan)
1. Salin `.env.example` menjadi `.env`, lalu isi nilainya.
2. `mkdir -p data`
3. `docker compose up -d --build`
4. Lihat log: `docker compose logs -f mino`

`restart: always` membuat container bangkit sendiri. Setelah bangkit, bot membaca `data/state.json` dan kembali ke setiap voice beserta mode dan mute terakhirnya.

## Catatan
- YouTube sering meminta verifikasi ("Sign in to confirm you're not a bot") untuk IP server/datacenter. Jika itu terjadi, isi `YT_COOKIE` dengan header Cookie dari browser yang sudah login ke YouTube.
- Antrean `/play` tidak ikut tersimpan saat restart. Sesi voice (channel, mode 24/7, mute) tersimpan.
- Dengan RAM 256MB, gunakan paling banyak 2 clone.
- Command lama (`/play`, `/skip`, `/loop`, `/p247`, `/minom`) kembali. Command lama yang tidak ada di daftar ini sudah dihapus dari Discord saat bot start.
- yt-dlp dan youtubei.js sudah dihapus. youtubei.js pernah membuat container kehabisan heap (128MB) saat startup.
- Jika `/play` gagal dengan pesan verifikasi bot, isi `YT_COOKIE`. Jika ytdl-core tertinggal dari perubahan YouTube, jalankan `npm update @distube/ytdl-core`.

## Menjalankan tanpa Docker (systemd)
Simpan sebagai `/etc/systemd/system/mino.service`:

```
[Unit]
Description=MinoBot
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/opt/mino
EnvironmentFile=/opt/mino/.env
Environment=DATA_DIR=/opt/mino/data
ExecStart=/usr/bin/node --max-old-space-size=128 bot.js
Restart=always
RestartSec=5
MemoryMax=220M

[Install]
WantedBy=multi-user.target
```

Lalu jalankan:
`sudo systemctl daemon-reload && sudo systemctl enable --now mino`
