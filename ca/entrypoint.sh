#!/bin/bash
# CertQuay CA 镜像 entrypoint：
#  1. 首次启动（卷内无 ca.json）→ 借用官方 /entrypoint.sh 完成 step ca init
#     （沿用官方 DOCKER_STEPCA_INIT_* 环境变量，密钥生成于卷内，绝不入镜像）
#  2. 离线注入 CertQuay 所需 provisioner 配置（幂等，每次启动校验）：
#     - x509 有效期上限（默认 99 年，替代手工 `step ca provisioner update`）
#     - leaf 用途模板（purpose/O/OU 签发必需，来自 /etc/certquay/leaf-template.json）
#  3. exec CMD 启动 step-ca
set -eo pipefail

STEPCONFIG="${STEPCONFIG:-/home/step/config/ca.json}"
PROVISIONER="${CERTQUAY_PROVISIONER:-certquay}"
MAX_DUR="${CERTQUAY_MAX_DUR:-867240h}"
TEMPLATE="${CERTQUAY_LEAF_TEMPLATE:-/etc/certquay/leaf-template.json}"
PWFILE="/home/step/secrets/password"

if [ ! -f "$STEPCONFIG" ]; then
    echo "[certquay-ca] 首次启动：初始化 CA（DOCKER_STEPCA_INIT_*）…"
    # 官方 entrypoint 在配置缺失时会 init 并 exec 其参数；传 true 让其初始化后立即退出
    bash /entrypoint.sh true
    echo "[certquay-ca] CA 初始化完成"
fi

if [ -f "$TEMPLATE" ] && [ -f "$PWFILE" ]; then
    if grep -q "Insecure.User.purpose" "$STEPCONFIG" 2>/dev/null; then
        echo "[certquay-ca] provisioner 模板/claims 已注入，跳过"
    else
        echo "[certquay-ca] 注入 provisioner '$PROVISIONER' 配置（max-dur=$MAX_DUR + 用途模板）…"
        step ca provisioner update "$PROVISIONER" \
            --ca-config="$STEPCONFIG" \
            --x509-max-dur="$MAX_DUR" \
            --x509-template="$TEMPLATE" \
            --password-file="$PWFILE" >/dev/null
        echo "[certquay-ca] 注入完成"
    fi
else
    echo "[certquay-ca] 警告：缺少模板或口令文件，purpose/max-dur 可能不生效" >&2
fi

exec "$@"
