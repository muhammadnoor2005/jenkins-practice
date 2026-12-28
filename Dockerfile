FROM node:22.24.0-alpine3.25

ENV NODE_ENV=production
WORKDIR /app

# Pull in fixed Alpine packages (busybox/ssl_client CVEs) on top of the pinned base.
RUN apk upgrade --no-cache

COPY package.json package-lock.json ./
# The runtime only needs `node`. Remove npm/npx/yarn/corepack afterwards: their bundled
# dependencies (tar, brace-expansion, cross-spawn, ...) are what Trivy flagged, and
# nothing in the running container should be able to install packages anyway.
RUN npm ci --omit=dev && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

COPY src ./src

# Baked in at build time (Jenkins: --build-arg GIT_SHA=$GIT_COMMIT).
# SLOT_COLOR is deliberately NOT baked in: the same image runs in either slot.
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA

USER node
EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
