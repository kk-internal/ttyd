# KK: like manual.build.dockerfile, but rebuilds the frontend (html/ -> src/html.h) first,
# so uncommitted html/ changes are included.
#   docker build -t ttyd -f manual.build.html.dockerfile .
#   docker run --rm -p 127.0.0.1:7681:7681 -it ttyd
FROM node:20-bookworm AS frontend
COPY ./ /ttyd
WORKDIR /ttyd/html
RUN corepack enable && yarn install --immutable && yarn build

FROM ubuntu:24.04 AS builder
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
       libjson-c-dev libwebsockets-dev libuv1-dev zlib1g-dev libssl-dev \
  && rm -rf /var/lib/apt/lists/*
COPY ./ /ttyd
COPY --from=frontend /ttyd/src/html.h /ttyd/src/html.h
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
