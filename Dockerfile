# Build context: this server/ folder (see docker-compose.yml).

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . ./
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production
# bcrypt checks for POS sign-in run on the libuv pool (default 4 threads).
ENV UV_THREADPOOL_SIZE=8
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY db ./db
# Fallback PWA icon for restaurants without a logo.
COPY assets ./assets
COPY migrations ./migrations
COPY supabase/migrations ./supabase/migrations
USER node
EXPOSE 4000
CMD ["sh", "-c", "node dist/scripts/migrate.js && node dist/server.js"]
