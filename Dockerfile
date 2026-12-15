FROM node:22-bookworm-slim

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

CMD ["node", "--max-old-space-size=128", "bot.js"]
