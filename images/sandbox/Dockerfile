# syntax=docker/dockerfile:1
# Release-only, linux/amd64. Never copy the checkout into the final image.
FROM oven/bun:1.4.2 AS tools
WORKDIR /src

FROM tools AS build
COPY . .
RUN bun install --frozen-lockfile --os linux --cpu x64 \
    && bun scripts/publish-runtime-artifacts.ts --runtime-only \
    && bun scripts/release/sandbox-layers.ts

# Generate the shared installer without waiting for the runtime build.
FROM tools AS baseline
COPY packages/core/src/snapshot-baseline.ts packages/core/src/managed-bun-path.ts packages/core/src/shell-quote.ts ./packages/core/src/
RUN bun -e 'import { snapshotBaselineInstall, snapshotBaselineVerify } from "./packages/core/src/snapshot-baseline.ts"; await Bun.write("/snapshot-baseline.sh", snapshotBaselineInstall()); await Bun.write("/verify.sh", snapshotBaselineVerify)'

FROM buildpack-deps@sha256:58021c2a0204361b62a23d2e0244d144d74c29af2d678e2a1f7e6611885d6949
# Refresh the packages from Debian at least once per UTC release day.
ARG BASELINE_UTC_DAY
RUN --mount=type=bind,from=baseline,source=/snapshot-baseline.sh,target=/snapshot-baseline.sh \
    /bin/sh /snapshot-baseline.sh \
    && groupadd --gid 1000 user \
    && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash user
COPY --link --from=build /src/dist/sandbox-harnesses/ /
COPY --from=build /src/dist/runtime-artifacts /opt/armada/runtime-artifacts
COPY --from=build /src/dist/runtime-manifests /opt/armada/runtime-manifests
RUN --mount=type=bind,from=baseline,source=/verify.sh,target=/verify.sh /bin/sh /verify.sh
# The release contains the compiled runtime and pinned harness archives; later
# launch integration seeds the per-sandbox verified caches from these public bytes.
# Antigravity is downloaded from its pinned Google release URL by the runtime.
ENV HOME=/home/user
WORKDIR /home/user
USER 1000:1000
CMD ["sleep", "infinity"]
