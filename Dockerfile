# 零依赖，不需要 npm install
FROM node:22-alpine

WORKDIR /app
COPY server.mjs ./
COPY public ./public

ENV PORT=3000
ENV DATA_FILE=/data/data.json
VOLUME /data
EXPOSE 3000

CMD ["node", "server.mjs"]
