# Kairos server + PWA in one small image.
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY api api
RUN cargo build --release -p kairos-server -p kairos-cli

FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --home /data kairos \
 && mkdir -p /data && chown kairos /data
COPY --from=build /src/target/release/kairos-server /src/target/release/kairos /usr/local/bin/
COPY web /srv/kairos/web
ENV KAIROS_BIND=0.0.0.0:8080 \
    KAIROS_DATA_DIR=/data \
    KAIROS_WEB_DIR=/srv/kairos/web
USER kairos
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD ["/bin/sh", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080"]
CMD ["kairos-server"]
