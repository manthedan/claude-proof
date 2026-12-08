FROM node:24-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv .venv \
    && .venv/bin/pip install --no-cache-dir z3-solver==5.5.0.0 hypothesis==6.170.29 pytest==9.2.0
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev
ENV NODE_ENV=production HOST=0.0.0.0 ANTHROPIC_API_KEY=""
USER node
CMD ["node", "server/server.ts"]
