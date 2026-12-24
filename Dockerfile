FROM --platform=$BUILDPLATFORM node:26-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev \
	&& chmod +x dist/cli.js && mkdir -p /out/bin /out/data && ln -s /app/dist/cli.js /out/bin/amc

# Copies only. All dependencies are plain JavaScript, so other architectures need no emulation.
FROM node:26-trixie-slim
WORKDIR /app
ENV NODE_ENV=production DB_PATH=/data/state.db
COPY --from=build --chown=node:node /out/data /data
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /out/bin/ /usr/local/bin/
USER node
VOLUME /data
HEALTHCHECK --interval=1m --timeout=10s --start-period=1m CMD ["amc", "health"]
ENTRYPOINT ["amc"]
CMD ["run"]
