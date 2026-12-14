FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y ffmpeg python3 python3-pip && rm -rf /var/lib/apt/lists/*
RUN pip3 install -U "yt-dlp[default]" llmf --break-system-packages
WORKDIR /app
COPY package*.json ./
RUN npm install
RUN npm install @discordjs/opus
COPY . .
CMD ["node", "bot.js"]
