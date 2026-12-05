# Release-only, linux/amd64. Never copy the checkout into the final image.
FROM oven/bun:1.4.2 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --os linux --cpu x64 \
    && bun scripts/publish-runtime-artifacts.ts

FROM buildpack-deps@sha256:58021c2a0204361b62a23d2e0244d144d74c29af2d678e2a1f7e6611885d6949
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git gh python3 python3-venv jq ripgrep nodejs npm \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --no-audit --no-fund pnpm@12.26.0 \
    && npm cache clean --force \
    && work="$(mktemp -d)" \
    && curl -fsSL --retry 3 -o "$work/uv.tar.gz" 'https://github.com/astral-sh/uv/releases/download/0.13.13/uv-x86_64-unknown-linux-gnu.tar.gz' \
    && printf '%s  %s\n' 'f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9' "$work/uv.tar.gz" | sha256sum -c - \
    && tar -xzf "$work/uv.tar.gz" -C "$work" \
    && /usr/bin/install -o root -g root -m 755 -T "$work/uv-x86_64-unknown-linux-gnu/uv" /usr/local/bin/uv \
    && /usr/bin/install -o root -g root -m 755 -T "$work/uv-x86_64-unknown-linux-gnu/uvx" /usr/local/bin/uvx \
    && rm -rf -- "$work" \
    && (cd / && [ "$(pnpm --version)" = "12.26.0" ]) \
    && /usr/local/bin/uv --version \
    && /usr/local/bin/uvx --version \
    && groupadd --gid 1000 user \
    && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash user
COPY --from=build /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /src/dist/runtime-artifacts /opt/armada/runtime-artifacts
COPY --from=build /src/dist/runtime-manifests /opt/armada/runtime-manifests
# The release contains the compiled runtime and pinned harness archives; later
# launch integration seeds the per-sandbox verified caches from these public bytes.
# Antigravity is downloaded from its pinned Google release URL by the runtime.
ENV HOME=/home/user
WORKDIR /home/user
USER 1000:1000
CMD ["sleep", "infinity"]
