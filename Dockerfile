# The reconciler is a plain Node program: it talks HTTP to the OpenCode API
# and needs no OpenCode runtime, so the image carries only Node and the
# runtime bundle.
FROM node:26.14-alpine3.25

LABEL org.opencontainers.image.title="opencode-reconciler" \
      org.opencontainers.image.description="Reconciles the OpenCode system session and automation payloads" \
      org.opencontainers.image.source="https://github.com/disafronov/opencode-reconciler" \
      org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /dispatch

# The runtime bundle: the reconciler and the generated automation payloads.
# Tests, generators and sources stay out of the image.
COPY dispatch/reconciler.js dispatch/*.automation.json /dispatch/

USER node

ENTRYPOINT ["node", "/dispatch/reconciler.js"]
