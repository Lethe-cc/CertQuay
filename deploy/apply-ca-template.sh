#!/usr/bin/env bash
# 将 deploy/leaf-template.json 注入 step-ca 的 JWK provisioner（certquay），
# 使 /sign 请求可通过 templateData.purpose 选择 EKU：server / client / both(默认)。
#
# 背景：step-ca 在 provisioner 未配置自定义模板时会忽略请求中的 templateData，
# 并固定使用内置 DefaultLeafTemplate（serverAuth+clientAuth 双 EKU）。
# 因此用途区分必须给 provisioner 配一个模板（见 authority/provisioner/options.go）。
#
# 用法（CA 容器已启动后执行一次；重复执行幂等）：
#   ./deploy/apply-ca-template.sh [容器名] [provisioner名]
# 默认容器 certquay-step-ca-1，provisioner certquay。
# 注意：ca.json 存于 step-data 卷，容器重启不丢；但删除卷重建后需重新执行本脚本。
set -euo pipefail

CONTAINER="${1:-certquay-step-ca-1}"
PROVISIONER="${2:-certquay}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE_FILE="$SCRIPT_DIR/leaf-template.json"

command -v docker >/dev/null || { echo "需要 docker" >&2; exit 1; }
command -v python3 >/dev/null || { echo "需要 python3（用于安全改写 JSON）" >&2; exit 1; }
[[ -f "$TEMPLATE_FILE" ]] || { echo "缺少模板文件: $TEMPLATE_FILE" >&2; exit 1; }
docker inspect "$CONTAINER" >/dev/null || { echo "容器不存在: $CONTAINER" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

docker cp "$CONTAINER:/home/step/config/ca.json" "$WORK/ca.json"
cp "$WORK/ca.json" "$WORK/ca.json.bak"

python3 - "$WORK/ca.json" "$TEMPLATE_FILE" "$PROVISIONER" <<'PY'
import json, sys

ca_path, tpl_path, name = sys.argv[1], sys.argv[2], sys.argv[3]
with open(tpl_path, encoding="utf-8") as f:
    template = f.read()
with open(ca_path, encoding="utf-8") as f:
    cfg = json.load(f)

provs = cfg.get("authority", {}).get("provisioners", [])
target = next((p for p in provs if p.get("name") == name and p.get("type") == "JWK"), None)
if target is None:
    sys.exit(f"未找到 JWK provisioner: {name}")

opts = target.setdefault("options", {})
x509 = opts.setdefault("x509", {})
if x509.get("template") == template:
    print("模板已是最新，无需修改")
    sys.exit(0)
x509["template"] = template
x509.pop("templateFile", None)  # template 优先，避免歧义
with open(ca_path, "w", encoding="utf-8") as f:
    json.dump(cfg, f, indent=2, ensure_ascii=False)
print(f"已写入 provisioner {name} 的 options.x509.template")
PY

if cmp -s "$WORK/ca.json" "$WORK/ca.json.bak"; then
    echo "ca.json 未变化，跳过重启"
    exit 0
fi

docker cp "$WORK/ca.json" "$CONTAINER:/home/step/config/ca.json"
echo "重启 $CONTAINER 使配置生效…"
docker restart "$CONTAINER" >/dev/null

# 等待 CA 就绪
for i in $(seq 1 30); do
    if docker exec "$CONTAINER" step ca health >/dev/null 2>&1; then
        echo "✅ CA 已就绪，模板生效"
        exit 0
    fi
    sleep 1
done
echo "⚠️ CA 健康检查超时，请检查: docker logs $CONTAINER" >&2
exit 1