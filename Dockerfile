# syntax=docker/dockerfile:1

FROM node:24-alpine AS runtime

LABEL org.opencontainers.image.source="https://github.com/BurakB/btcturk-global-mcp" \
      org.opencontainers.image.description="Unofficial zero-dependency MCP server for the BtcTurk Global API" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

ENV NODE_ENV=production \
    BTCTURK_DISABLE_KEYCHAIN=true

COPY --chown=node:node \
  package.json LICENSE README.md \
  plugin.json mcp.json mcp_config.json .mcp.json \
  gemini-extension.json manifest.json \
  AGENTS.md CLAUDE.md GEMINI.md \
  ./

COPY --chown=node:node .claude-plugin ./.claude-plugin
COPY --chown=node:node .cursor-plugin ./.cursor-plugin
COPY --chown=node:node .cursor ./.cursor
COPY --chown=node:node .github ./.github
COPY --chown=node:node .vscode ./.vscode
COPY --chown=node:node .codex-plugin ./.codex-plugin
COPY --chown=node:node agents ./agents
COPY --chown=node:node assets ./assets
COPY --chown=node:node bin ./bin
COPY --chown=node:node commands ./commands
COPY --chown=node:node rules ./rules
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node server ./server
COPY --chown=node:node skills ./skills

USER node

ENTRYPOINT ["node", "/app/server/index.mjs"]

FROM runtime AS test

COPY --chown=node:node test ./test

ENV RUN_LIVE_SMOKE=0

ENTRYPOINT ["/bin/sh", "/app/scripts/container-test-entrypoint.sh"]
