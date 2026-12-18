# syntax=docker/dockerfile:1

FROM node:24-alpine AS runtime

LABEL org.opencontainers.image.source="https://github.com/BurakB/btcturk-mcp" \
      org.opencontainers.image.description="Unofficial zero-dependency MCP server for the BtcTurk Global and BtcTurk Kripto APIs" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

ENV NODE_ENV=production \
    BTCTURK_DISABLE_KEYCHAIN=true

COPY \
  package.json LICENSE README.md SECURITY.md \
  plugin.json mcp.json mcp_config.json .mcp.json \
  gemini-extension.json manifest.json \
  AGENTS.md CLAUDE.md GEMINI.md \
  ./

COPY .claude-plugin ./.claude-plugin
COPY .cursor-plugin ./.cursor-plugin
COPY .cursor ./.cursor
COPY .github ./.github
COPY .vscode ./.vscode
COPY .codex-plugin ./.codex-plugin
COPY agents ./agents
COPY assets ./assets
COPY bin ./bin
COPY commands ./commands
COPY rules ./rules
COPY scripts ./scripts
COPY server ./server
COPY skills ./skills

USER node

ENTRYPOINT ["node", "/app/server/index.mjs"]

FROM runtime AS test

USER root
COPY Dockerfile compose.yaml .gitattributes ./
COPY test ./test
USER node

ENV RUN_LIVE_SMOKE=0

ENTRYPOINT ["/bin/sh", "/app/scripts/container-test-entrypoint.sh"]
