FROM node:22-alpine

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

COPY scripts ./scripts
COPY public ./public
RUN node scripts/generate-pwa-icons.js
COPY src ./src

ENV NODE_ENV=production
ENV PORT=4000
ENV BIND_HOST=0.0.0.0

EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/index.js"]
