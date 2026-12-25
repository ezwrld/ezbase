FROM oven/bun:1-alpine
WORKDIR /app
COPY package.json bun.lock* ./
COPY patches ./patches
RUN bun install
COPY . .
CMD ["bun", "run", "src/index.ts"]
