FROM node:22-bookworm-slim

# ffmpeg untuk audio, python3 + llmf untuk /minoai. yt-dlp tidak dipakai lagi.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN pip3 install --no-cache-dir -U llmf --break-system-packages

WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/app/data

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .

# Batas heap 128MB agar aman di VPS 256MB
CMD ["node", "--max-old-space-size=128", "bot.js"]
