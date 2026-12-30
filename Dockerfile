# Straja: anti-spam bot for Telegram groups.
# Build:  docker build -t straja .
# Check:  docker compose run --rm straja doctor

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS run
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY packs ./packs
# Files keep the rights they had on the host, and some NAS make downloads private to one user.
RUN chmod -R a+rX dist packs package.json package-lock.json

# Run as the non-root user that ships with the Node image; the data folder must be writable by it.
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

VOLUME ["/app/data"]

# The bot writes data/heartbeat every minute. Unhealthy if it is older than 3 minutes.
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "const fs=require('fs');const t=fs.statSync('/app/data/heartbeat').mtimeMs;process.exit(Date.now()-t<180000?0:1)"

# "docker compose run --rm straja doctor" runs the check; no argument starts the bot.
ENTRYPOINT ["node", "dist/main.js"]
CMD []
