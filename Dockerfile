# The builder's only manifests. CI replaces this stage with copies whose own version is 0.0.0
# (scripts/normalize_deps_manifest.py, --build-context deps-manifest=DIR), so a version bump rebuilds nothing below.
# The executable takes its version from HARS_VERSION in the runtime stage.
FROM scratch AS deps-manifest
COPY Cargo.toml Cargo.lock ./

FROM rust:1.100-bookworm AS builder
RUN apt-get update && apt-get install -y --no-install-recommends capnproto && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY --from=deps-manifest Cargo.toml Cargo.lock ./
# Third-party crates only, with empty sources. Everything named after this package is then removed, wherever Cargo
# keeps it, so that the real build below never takes the empty crate for its own.
RUN mkdir src \
    && printf 'fn main() {}\n' | tee build.rs > src/main.rs \
    && : > src/lib.rs \
    && cargo build --locked --release \
    && rm -r src build.rs \
    && find target -name '*roadviewer?hars*' -prune -exec rm -r {} +
COPY build.rs ./
COPY src ./src
COPY resources ./resources
# The symbol table only names functions in a backtrace; a panic still reports its message and
# source location (docs/hars/DEVELOPMENT.md).
RUN cargo build --locked --release && strip target/release/roadviewer-hars

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends nginx ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=builder /build/target/release/roadviewer-hars /usr/local/bin/roadviewer-hars
COPY web /app/web
# Below both COPY lines: a new version changes the image settings only.
ARG BUILD_VERSION=2.9.2
ARG BUILD_ARCH=amd64
LABEL io.hass.version="${BUILD_VERSION}" \
      io.hass.type="app" \
      io.hass.arch="${BUILD_ARCH}" \
      org.opencontainers.image.source="https://github.com/Qualified4/roadviewer-hars"
ENV MALLOC_ARENA_MAX=2
ENV HARS_DATA=/data/roadviewer-hars HARS_WEB=/app/web HARS_INGRESS_ONLY=1 HARS_VERSION="${BUILD_VERSION}"
EXPOSE 8099 8443
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/roadviewer-hars"]
CMD ["ha-start"]
