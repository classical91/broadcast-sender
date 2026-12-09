FROM node:20-alpine
# yt-dlp needs python; ffmpeg merges separate video/audio streams into one mp4
RUN apk add --no-cache python3 py3-pip ffmpeg ca-certificates \
 && pip install --no-cache-dir --break-system-packages -U yt-dlp
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
CMD ["node", "server.js"]
