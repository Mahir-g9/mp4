FROM node:20-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium ffmpeg fontconfig fonts-dejavu-core ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN npm init -y >/dev/null && npm install --omit=dev express puppeteer-core
COPY . .
ENV NODE_ENV=production ASSETS_DIR=/app/assets
CMD ["node", "server.js"]
