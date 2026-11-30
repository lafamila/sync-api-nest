FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --fetch-retries=5
COPY web/package.json web/package-lock.json ./web/
RUN npm ci --prefix web --fetch-retries=5
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY web ./web
RUN npm run build:all

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --fetch-retries=5 && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
COPY assets/cli-profiles/v1/manifest.json assets/cli-profiles/v1/manifest.sig \
     assets/cli-profiles/v1/claude-native-v1.json assets/cli-profiles/v1/codex-native-v1.json ./assets/cli-profiles/v1/
COPY assets/cli-profiles/v2/manifest.json assets/cli-profiles/v2/manifest.sig \
     assets/cli-profiles/v2/claude-native-v1.json assets/cli-profiles/v2/codex-native-v1.json ./assets/cli-profiles/v2/
RUN chmod 0755 assets assets/cli-profiles assets/cli-profiles/v1 assets/cli-profiles/v2 \
    && find assets/cli-profiles/v1 assets/cli-profiles/v2 -maxdepth 1 -type f -exec chmod 0444 {} \;
USER node
RUN node dist/cli-profiles/check-public-assets.js
EXPOSE 3053
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3053/api/health | grep -q '"ready":true' || exit 1
CMD ["node", "dist/main.js"]
