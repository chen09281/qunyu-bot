FROM golang:1.22-alpine AS supervisor-build
WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/qq-sms-login .

FROM alpine:3.22
ARG TARGETARCH
ARG GOCQ_AMD64_SHA256=64bf7b1d5e6456bfad43db8e5dd455d12679ed37ea0e91106b50cd7900050de2
ARG GOCQ_ARM64_SHA256=cc7fad4a1ab177a771752bd5f27df91e6a28fb899b339d6725d7477c70000046
RUN apk add --no-cache ca-certificates curl ffmpeg \
    && case "${TARGETARCH}" in \
      amd64) expected="${GOCQ_AMD64_SHA256}" ;; \
      arm64) expected="${GOCQ_ARM64_SHA256}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://github.com/Mrs4s/go-cqhttp/releases/download/v1.2.0/go-cqhttp_linux_${TARGETARCH}.tar.gz" -o /tmp/go-cqhttp.tar.gz \
    && echo "${expected}  /tmp/go-cqhttp.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/go-cqhttp.tar.gz -C /usr/local/bin go-cqhttp \
    && chmod 0755 /usr/local/bin/go-cqhttp \
    && rm /tmp/go-cqhttp.tar.gz \
    && adduser -D -u 10001 -h /data smslogin \
    && mkdir -p /data && chown smslogin:smslogin /data
COPY --from=supervisor-build /out/qq-sms-login /usr/local/bin/qq-sms-login
USER smslogin
ENV GOCQ_BINARY=/usr/local/bin/go-cqhttp \
    GOCQ_DATA_DIR=/data \
    LISTEN_ADDR=:18080
VOLUME ["/data"]
EXPOSE 18080 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:18080/health >/dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/qq-sms-login"]
