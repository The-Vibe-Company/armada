# The remote MCP server is a standalone binary; the CLI bundle carries no server runtime.
FROM oven/bun:1.4.2 AS build
WORKDIR /src
# Bun cross-compiles the Intel Mac binary but leaves the template's signature intact.
RUN set -eu; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) digest=dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002 ;; \
      aarch64) digest=4af92c87ddf52f5f2d1258a3b4e56c7dcb8f1b2468df744976c5f139e031961f ;; \
      *) exit 1 ;; \
    esac; \
    artifact="apple-codesign-0.29.0-${arch}-unknown-linux-musl"; \
    bun -e 'const r = await fetch(process.argv[1]); if (!r.ok) throw Error("rcodesign download failed"); await Bun.write("/tmp/rcodesign.tar.gz", r);' \
      "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign/0.29.0/$artifact.tar.gz"; \
    echo "$digest  /tmp/rcodesign.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/rcodesign.tar.gz -C /usr/local/bin --strip-components=1 "$artifact/rcodesign"; \
    rm /tmp/rcodesign.tar.gz
COPY . .
# Install only the packages required by the published x64 runtime.
RUN bun install --frozen-lockfile --os linux --cpu x64 \
  && bun scripts/publish-runtime-artifacts.ts \
  && bun run build

FROM debian:bookworm-slim
# openssh-client: golden create's pinned SSH stdin checkout transport shells out to ssh-keygen and ssh.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates openssh-client python3-venv \
  && python3 -m venv /opt/armada/modal \
  && /opt/armada/modal/bin/pip install --no-cache-dir modal==1.6.3 \
  && rm -rf /var/lib/apt/lists/*
COPY packages/mcp-server/src/modal-artifact-seed.py /opt/armada/modal-artifact-seed.py
COPY --from=build /src/dist/armada-server /usr/local/bin/armada-server
COPY --from=build /src/dist/runtime-artifacts /opt/armada/runtime-artifacts
COPY --from=build /src/dist/runtime-manifests /opt/armada/runtime-manifests
USER nobody
ENV ARMADA_RUNTIME_ARTIFACT_DIR=/opt/armada/runtime-artifacts
ENV PORT=8080
EXPOSE 8080
CMD ["armada-server"]
