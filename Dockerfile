FROM node:24-bookworm-slim AS dashboard
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
COPY apps/dashboard/package.json apps/dashboard/
COPY apps/api/package.json apps/api/
COPY apps/mock-receiver/package.json apps/mock-receiver/
COPY packages/database/package.json packages/database/
# The two stages download dependencies concurrently on a clean install.
RUN npm ci --ignore-scripts --maxsockets=4
COPY LICENSE ./
COPY apps/dashboard ./apps/dashboard
RUN npm run build:dashboard

FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/mock-receiver/package.json apps/mock-receiver/
COPY packages/database/package.json packages/database/
RUN npm ci --omit=dev --ignore-scripts --maxsockets=4
COPY LICENSE ./
COPY apps/api/src ./apps/api/src
COPY apps/mock-receiver/src ./apps/mock-receiver/src
COPY apps/worker/src ./apps/worker/src
COPY packages ./packages
COPY --from=dashboard /app/apps/dashboard/out ./apps/dashboard/out
RUN install -d -m 0700 -o node -g node /var/lib/eventrelay-monitor /var/lib/eventrelay-receiver
USER node
