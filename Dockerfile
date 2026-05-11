FROM node:22-alpine

WORKDIR /app

# Install only production dependencies, leveraging Docker layer cache
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.js .

# Run as non-root user
RUN addgroup -S app && adduser -S -G app app && chown -R app:app /app
USER app

EXPOSE 4444

ENV NODE_ENV=production
ENV PORT=4444

# Healthcheck pings the in-process /health endpoint (no extra deps needed)
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://localhost:'+(process.env.PORT||4444)+'/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]
