# The reconciler is a plain Node program: it talks HTTP to the OpenCode API
# and needs no OpenCode runtime, so the runtime image carries only Node and
# the runtime bundle.
#
# The automation payloads are build artifacts: they are generated from the
# sources in a builder stage, so the repository never carries the
# distribution itself.

# Builder stage: generate the automation payloads from their sources.
FROM node:26.14-alpine3.25 AS payloads

WORKDIR /build

# Everything the generator reads: the three automation sources, the shared
# helpers and the embedded text templates.
COPY build-payload.js poller-code.js runner-code.js nudger-code.js ./
COPY lib ./lib
COPY nudger ./nudger
COPY poller ./poller
COPY runner ./runner

RUN mkdir dispatch && node build-payload.js

# Runtime stage: only the reconciler and the generated payloads.
FROM node:26.14-alpine3.25

LABEL org.opencontainers.image.title="opencode-reconciler" \
      org.opencontainers.image.description="Reconciles the OpenCode system session and automation payloads" \
      org.opencontainers.image.source="https://github.com/disafronov/opencode-reconciler" \
      org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /dispatch

# The runtime bundle: the reconciler and the payloads generated above.
# Tests, generators and sources stay out of the image.
COPY dispatch/reconciler.js /dispatch/
COPY --from=payloads /build/dispatch/*.automation.json /dispatch/

USER node

ENTRYPOINT ["node", "/dispatch/reconciler.js"]
