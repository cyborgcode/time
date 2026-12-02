# time server + PWA in one small image.
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY api api
RUN cargo build --release -p time-server -p time-cli

FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --home /data time \
 && mkdir -p /data && chown time /data
COPY --from=build /src/target/release/time-server /src/target/release/time-cli /usr/local/bin/
COPY web /srv/time/web
ENV TIME_BIND=0.0.0.0:8080 \
    TIME_DATA_DIR=/data \
    TIME_WEB_DIR=/srv/time/web
USER time
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD ["/bin/sh", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080"]
CMD ["time-server"]
