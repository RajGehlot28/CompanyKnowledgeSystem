FROM node:20-alpine

ENV NODE_ENV=production

WORKDIR /app/node_backend

COPY node_backend/package.json node_backend/package-lock.json ./
RUN npm ci --omit=dev

COPY node_backend/src ./src
COPY frontend /app/frontend

RUN chown -R node:node /app
USER node

EXPOSE 3000

CMD ["node", "src/server.js"]
