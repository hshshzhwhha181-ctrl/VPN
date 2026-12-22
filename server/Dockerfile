# Strekoza VPN server image: Node API + WireGuard tooling.
#
# The build context is the REPOSITORY ROOT, because the image carries both
# server/ and web/:
#   docker build -f server/Dockerfile -t strekoza-vpn .
# (docker-compose.yml in this directory already does that.)
# What enters the context is limited by server/Dockerfile.dockerignore.
FROM node:22-alpine

# wg + ip + iptables (the package ships ip6tables too; the legacy flavour is
# for hosts without nftables) and wireguard-go as a userspace fallback for
# kernels without the WireGuard module.
RUN apk add --no-cache iproute2 iptables iptables-legacy wireguard-tools-wg wireguard-go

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
