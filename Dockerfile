# Unearthed review portal: Node 24 runs the TypeScript sources directly (type stripping), SQLite via node:sqlite.
FROM node:24-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY scripts ./scripts

# The SQLite database lives on the Fly volume mounted at /data (see fly.toml).
EXPOSE 8080
CMD ["node", "src/server.ts"]
