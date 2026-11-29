# KK: local build of ttyd from this checkout, using the committed frontend (src/html.h).
# For local testing only; releases are built by .github/workflows/release.yml (static binaries).
#   docker build -t ttyd -f manual.build.dockerfile .
#   docker run --rm -p 127.0.0.1:7681:7681 -it ttyd
FROM ubuntu:24.04 AS builder

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
       libjson-c-dev libwebsockets-dev libuv1-dev zlib1g-dev libssl-dev \
  && rm -rf /var/lib/apt/lists/*

COPY ./ /ttyd
WORKDIR /ttyd
RUN rm -rf build && mkdir build && cd build && cmake .. && make -j"$(nproc)" && make install

FROM ubuntu:24.04
RUN apt-get update \
  && apt-get install -y --no-install-recommends tini libjson-c5 libwebsockets19t64 libwebsockets-evlib-uv libuv1t64 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=builder /usr/local/bin/ttyd /usr/local/bin/ttyd

EXPOSE 7681
WORKDIR /root
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["ttyd", "-W", "bash"]
