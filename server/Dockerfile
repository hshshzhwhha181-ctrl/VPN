# Strekoza VPN server image: Node API + AmneziaWG engine and tooling.
#
# The build context is the REPOSITORY ROOT, because the image carries both
# server/ and web/:
#   docker build -f server/Dockerfile -t strekoza-vpn .
# (docker-compose.yml in this directory already does that.)
# What enters the context is limited by server/Dockerfile.dockerignore.
#
# AmneziaWG is built from source at pinned commits; a fetched tree that does
# not hash to the pinned commit fails the build. Nothing prebuilt is downloaded.
# The build needs github.com and proxy.golang.org (Go modules, pinned by the
# go.sum of the commit). Behind a proxy pass the usual
#   --build-arg HTTPS_PROXY=... [--build-arg GOPROXY=...]
# and, if Docker Hub is unreachable or rate-limited, a mirror of the three
# base images, e.g. --build-arg NODE_IMAGE=mirror.gcr.io/library/node:22-alpine.
ARG GOLANG_IMAGE=golang:1.25-alpine
ARG ALPINE_IMAGE=alpine:3.22
ARG NODE_IMAGE=node:22-alpine

# --- AmneziaWG userspace engine (Go, MIT) ------------------------------------
FROM ${GOLANG_IMAGE} AS awg-go
ARG AWG_GO_COMMIT=1015ffbe5c7c17b1911521bdd9c8f63b8bfc5c11
ARG AWG_GO_VERSION=3.1.20261221
ARG GOPROXY=https://proxy.golang.org,direct
RUN apk add --no-cache git
WORKDIR /src
RUN git init -q . \
 && git remote add origin https://github.com/amnezia-vpn/amneziawg-go \
 && git fetch -q --depth 1 origin "$AWG_GO_COMMIT" \
 && git checkout -q FETCH_HEAD \
 && test "$(git rev-parse HEAD)" = "$AWG_GO_COMMIT"
# version.go in the repository is a stale constant; this only fixes what
# `amneziawg-go --version` prints. -mod=readonly fails the build if a module
# does not match go.sum; the flags below make the binary independent of the
# build path and time.
RUN printf 'package main\n\nconst Version = "%s"\n' "$AWG_GO_VERSION" > version.go \
 && CGO_ENABLED=0 GOFLAGS=-mod=readonly GOPROXY="$GOPROXY" \
    go build -trimpath -buildvcs=false -ldflags '-s -w -buildid=' -o /out/amneziawg-go . \
 && /out/amneziawg-go --version

# --- awg command-line tool (C, GPL-2.0) --------------------------------------
FROM ${ALPINE_IMAGE} AS awg-tools
ARG AWG_TOOLS_COMMIT=ee0f0a9aa34ff0a0da4b3433b9512781cfe02843
RUN apk add --no-cache git build-base linux-headers
WORKDIR /src
RUN git init -q . \
 && git remote add origin https://github.com/amnezia-vpn/amneziawg-tools \
 && git fetch -q --depth 1 origin "$AWG_TOOLS_COMMIT" \
 && git checkout -q FETCH_HEAD \
 && test "$(git rev-parse HEAD)" = "$AWG_TOOLS_COMMIT"
# Static (musl), so the runtime image needs no extra libraries for it.
RUN make -C src -j"$(nproc)" LDFLAGS=-static \
 && strip src/wg \
 && install -D -m 0755 src/wg /out/awg \
 && /out/awg --version
# The tool is distributed in binary form: its licence and the exact source go
# into the image with it.
RUN mkdir -p /out/licenses \
 && cp COPYING /out/licenses/COPYING \
 && printf '%s\n' \
    'awg is built, unmodified, from' \
    "https://github.com/amnezia-vpn/amneziawg-tools/tree/$AWG_TOOLS_COMMIT" \
    'with the recipe in server/Dockerfile of the Strekoza VPN repository (GPL-2.0, see COPYING).' \
    > /out/licenses/SOURCE

# --- runtime -----------------------------------------------------------------
FROM ${NODE_IMAGE}
ARG AWG_GO_COMMIT=1015ffbe5c7c17b1911521bdd9c8f63b8bfc5c11

# ip + iptables (the package ships ip6tables too; the legacy flavour is for
# hosts without nftables).
RUN apk add --no-cache iproute2 iptables iptables-legacy

# awg drives the interface; amneziawg-go is the userspace engine used when the
# host kernel has no amneziawg module.
COPY --from=awg-go /out/amneziawg-go /usr/local/bin/amneziawg-go
COPY --from=awg-tools /out/awg /usr/local/bin/awg
COPY --from=awg-go /src/LICENSE /usr/share/licenses/amneziawg-go/LICENSE
COPY --from=awg-tools /out/licenses/ /usr/share/licenses/amneziawg-tools/
RUN printf '%s\n' \
    'amneziawg-go is built, unmodified except for the version string, from' \
    "https://github.com/amnezia-vpn/amneziawg-go/tree/$AWG_GO_COMMIT (MIT, see LICENSE)." \
    > /usr/share/licenses/amneziawg-go/SOURCE

WORKDIR /app/server
COPY server/package.json ./
COPY server/src ./src
COPY server/entrypoint.sh ./
COPY web /app/web

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    WEB_DIR=/app/web \
    DOWNLOADS_DIR=/downloads

VOLUME /data
EXPOSE 8080/tcp 51820/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

# The entrypoint needs root and NET_ADMIN to manage the interface and firewall.
ENTRYPOINT ["/app/server/entrypoint.sh"]
