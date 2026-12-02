FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/mock-receiver/package.json apps/mock-receiver/
COPY packages/database/package.json packages/database/
RUN npm ci --omit=dev --ignore-scripts
COPY apps ./apps
COPY packages ./packages
USER node
