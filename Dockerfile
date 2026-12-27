# The reconciler is a plain Node program: it talks HTTP to the OpenCode API
# and needs no OpenCode runtime, so the runtime image carries Node, the
# reconciler and the assembled payloads.
#
# The payloads are build artifacts: they are assembled from the sources in a
# builder stage, so the repository never carries the distribution itself.

# Builder stage: assemble dist/ from the sources.
FROM node:26.15-alpine3.25 AS bundle

WORKDIR /build

# Everything the generator reads: the component sources with their embedded
# text templates, and the shared helpers.
COPY build-payload.js ./
COPY lib ./lib
COPY poller ./poller
COPY dispatcher ./dispatcher

RUN node build-payload.js

# Runtime stage: everything needed to run the reconciler - Node and the
# reconciler itself in /app - plus the automation payloads in /srv, the
# workspace root the reconciler also uses as its default session directory.
FROM node:26.15-alpine3.25

LABEL org.opencontainers.image.title="opencode-reconciler" \
      org.opencontainers.image.description="Reconciles the OpenCode system session and automation payloads" \
      org.opencontainers.image.source="https://github.com/disafronov/opencode-reconciler" \
      org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /app

# The reconciler lives separately from the automations it manages; dist/
# carries only the automation payloads into /srv. Tests, generators and the
# automation sources stay out of the image.
COPY reconciler.js /app/
COPY --from=bundle /build/dist/ /srv/

USER node

# The reconciler reads its payloads from the directory given as the argument:
# /srv holds the automations, never the reconciler itself.
ENTRYPOINT ["node", "/app/reconciler.js"]
CMD ["/srv"]
