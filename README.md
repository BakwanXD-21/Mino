# MinoBot v2

## Command
- `/mino`   : putar lofi 24/7 di voice. Kalau bot sudah ada di voice, bot tidak pindah. Bisa dipakai dari channel teks mana pun.
- `/minof`  : bot masuk voice (atau tetap di voice yang ada), diam saja tanpa musik, dan tetap 24/7.
- `/minos`  : hentikan mode dan keluar dari voice.
- `/minoai` : tanya Mino AI (llmf).

## Menjalankan 24/7 dengan Docker (disarankan)
1. Salin `.env.example` menjadi `.env` lalu isi token, client id, dan guild id.
2. `mkdir -p data`
3. `docker compose up -d --build`
4. Lihat log: `docker compose logs -f mino`

`restart: always` membuat container bangkit sendiri. Setelah container bangkit, bot membaca `data/state.json` dan kembali ke voice terakhir dengan mode terakhir.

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

## Catatan
- Command lama (play, skip, queue, loop, p247, minobot) sudah dihapus dari daftar slash command. Discord mengganti seluruh daftar saat bot start.
- Jalur utama memakai yt-dlp. Bila gagal, bot mencoba `@distube/ytdl-core` (JavaScript murni, tanpa Python).
