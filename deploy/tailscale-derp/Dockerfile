FROM golang:1.24-alpine AS builder
ARG GOPROXY=https://goproxy.cn,direct
ARG DERPER_VERSION=v1.82.5
ENV GOPROXY=${GOPROXY}
ENV CGO_ENABLED=0
RUN apk add --no-cache ca-certificates git \
    && go install "tailscale.com/cmd/derper@${DERPER_VERSION}"

FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata
ENV TZ=Asia/Shanghai
WORKDIR /app
COPY --from=builder /go/bin/derper /usr/local/bin/derper
COPY entrypoint.sh /usr/local/bin/derper-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/derper-entrypoint.sh \
    && chmod +x /usr/local/bin/derper-entrypoint.sh

ENTRYPOINT ["/usr/local/bin/derper-entrypoint.sh"]
