# syntax=docker/dockerfile:1
# CertQuay 适配层镜像：前端 Vite 产物内嵌进 Go 二进制，单端口 :8080 提供 UI + API。
# 多阶段构建，最终镜像仅含静态二进制（无 CGO），不含源码与密钥。

# ---------- 1. 前端构建 ----------
FROM node:22-alpine AS web
# 公司网络若拦截 npmmirror 可 --build-arg NPM_REGISTRY=https://registry.npmjs.org
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --registry=${NPM_REGISTRY}
COPY web/ ./
RUN npm run build   # → /web/dist

# ---------- 2. Go 构建（内嵌前端） ----------
FROM golang:1.26-alpine AS build
# 国内构建用阿里云镜像兜底；海外 --build-arg GOPROXY=https://proxy.golang.org,direct
ARG GOPROXY=https://mirrors.aliyun.com/goproxy/,https://goproxy.cn,direct
ENV GOPROXY=${GOPROXY}
WORKDIR /src
# 依赖层缓存
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
# 注入前端产物到 embed 目录
COPY --from=web /web/dist ./internal/webui/dist
# 若无前端（dist 仅占位）也能编译；有则内嵌
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/certquay-server .

# ---------- 3. 运行镜像 ----------
FROM alpine:3.23
# uid/gid 1000：与常见单用户 Linux 宿主一致（step-ca 官方镜像亦用 1000），
# 便于直接读取 bind mount 的 ./secrets。宿主用户 uid 不同请在 compose 加 `user: "UID:GID"`
RUN adduser -D -u 1000 -g 1000 certquay && apk add --no-cache ca-certificates
WORKDIR /app
COPY --from=build /out/certquay-server /app/certquay-server
# 运行期数据（台账 DB + root 缓存）与密钥挂载点
RUN mkdir -p /data /secrets && chown -R certquay:certquay /data /secrets /app
USER certquay
ENV CERTQUAY_DATA_DIR=/data \
    CERTQUAY_LISTEN=:8080 \
    CERTQUAY_CA_URL=https://step-ca:9000 \
    CERTQUAY_PROVISIONER_PASSWORD_FILE=/secrets/provisioner_password.txt \
    CERTQUAY_VAULT_KEY_FILE=/secrets/vault_key.txt
EXPOSE 8080
VOLUME ["/data", "/secrets"]
ENTRYPOINT ["/app/certquay-server"]
