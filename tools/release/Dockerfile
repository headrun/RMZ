# Supply a reviewed, digest-pinned Node 24.10.0 slim image containing the node user.
ARG RMZ_NODE_IMAGE
FROM ${RMZ_NODE_IMAGE}
WORKDIR /app
COPY --chown=0:0 --chmod=0444 server.mjs /app/server.mjs
USER 1000:1000
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
ENTRYPOINT ["node", "/app/server.mjs"]
