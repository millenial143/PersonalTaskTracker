FROM rust:1.100.0-slim-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential pkg-config python3 ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY Cargo.toml /src/workspace-package.toml
COPY crates/domain /src/crates/domain
COPY services/sync-server /src/services/sync-server
# Resolve inherited package fields in the copied domain crate; host files remain unchanged.
RUN python3 -c 'from pathlib import Path; import tomllib; p=Path("crates/domain/Cargo.toml"); s=p.read_text(); w=tomllib.loads(Path("workspace-package.toml").read_text())["workspace"]["package"]; s="\n".join((key + " = " + repr(w[key])) if line == key + ".workspace = true" else line for line in s.split("\n") for key in [line.split(".workspace")[0]]); p.write_text(s+"\n[workspace]\n")'
WORKDIR /src/services/sync-server
RUN --mount=type=cache,id=ltt-sync-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=ltt-sync-target,target=/src/services/sync-server/target \
    CARGO_BUILD_JOBS=2 cargo build --release --locked && cp target/release/ltt-sync-server /usr/local/bin/ltt-sync-server

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* && mkdir -p /data && chown 65532:65532 /data
COPY --from=build /usr/local/bin/ltt-sync-server /usr/local/bin/ltt-sync-server
USER 65532:65532
ENV LTT_SERVER_DATA=/data LTT_SERVER_BIND=0.0.0.0:8000
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=6 CMD ["curl","--fail","--silent","http://127.0.0.1:8000/health"]
ENTRYPOINT ["ltt-sync-server"]
CMD ["serve"]
