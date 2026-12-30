FROM oven/bun:1 AS base
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY src ./src
COPY scripts ./scripts
COPY schema.sql ./
# COPY keeps file modes, and "bun" could not read 0600 sources. Files stay owned
# by root, so the running service can read its code but not change it.
RUN chmod -R a+rX package.json src scripts schema.sql
USER bun
EXPOSE 3000
CMD ["bun", "src/index.ts"]
