FROM oven/bun:1.4.4-slim AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.4-slim
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
ENV PGPUFFER_HOST=0.0.0.0 PORT=8080
USER bun
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=4s --start-period=5s --retries=3 \
    CMD ["bun", "-e", "if (!(await fetch('http://127.0.0.1:'+process.env.PORT+'/readyz')).ok) process.exit(1)"]
ENTRYPOINT ["bun", "src/cli.ts"]
