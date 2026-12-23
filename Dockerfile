FROM node:24-alpine
RUN apk add --no-cache ffmpeg tzdata
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev
ENV NODE_ENV=production VIGIL_DATA_DIR=/data PORT=7480
VOLUME /data
EXPOSE 7480 7442 17550
CMD ["node", "server/index.ts"]
