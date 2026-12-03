# 信任根管理方案分析（A / B / C 三方向）

> 状态：**A+B 已实施并验证（2026-12-03），C 暂缓**。本文回答「能否新建/管理信任根」，
> 给出三个方向的设计、API/数据模型、工作量与风险。落地细节与踩坑记录见
> [design.md §7](design.md)，日常操作见 [user-guide.md §5](user-guide.md)。

## 0. 现状与约束

- 信任根 = step-ca 容器首次初始化时生成的 root → intermediate 层级，
  存于 `step-data` 卷；CertQuay 只读（`GET /api/roots` 下载 PEM）。
- step-ca **没有在线新建根的 API**；一个实例只有一套根，`/sign` 永远用它。
- 重新初始化（删卷）= 换根，所有已签证书立即失去信任 → 破坏性操作，不做 UI 按钮。
- 台账里导入的 ANNAX Root CA 目前只是记录，不建立任何信任关系。
- 结论：**「管理」可以做（查看/登记/校验）；「新建」只能靠多实例实现。**

---

## A. 信任根面板（只读，低风险）

**目标**：把「下载信任根」升级为一个可查看的面板，展示主 CA 的
root 与 intermediate 的 Subject、SHA256 指纹、有效期、算法、PEM。

**后端**（~80 行）
- 新增 `GET /api/roots/info`：复用 `caclient.Roots()` 解析 PEM，
  逐张返回 `{subject, fingerprint, notBefore, notAfter, keyAlgorithm, isCA, certPem}`。
- 无新表、无迁移；CA 不可达时 502，与现有 `/api/roots` 一致。

**前端**（~120 行）
- 页头「下载信任根」旁加 🛡️ 图标按钮 → 展开 `RootsPanel`（初版 banner 风格；
  2026-12-03 已改为侧栏可折叠卡片，与签发/导入同款）；每张证书一行卡片式详情 + 下载/复制 PEM。
- 复用 `CertDetail` 的 detail-grid 样式与 i18n 词条。

**工作量**：半天内。**风险**：无（纯只读）。

---

## B. 纳管外部信任锚 + 链校验（中风险）

**目标**：把 ANNAX 等外部根登记为「信任锚」，导入证书时自动校验
是否链到某个锚，台账行显示 ✅链可信 / ⚠️未知签发方。

**数据模型**（1 新表 + 1 新列）
```sql
CREATE TABLE trust_anchors (
  id, name, subject, fingerprint UNIQUE,
  not_before, not_after, cert_pem, created_at
);
ALTER TABLE certificates ADD COLUMN anchor_id INTEGER DEFAULT 0;
```

**后端**（~250 行）
- `GET/POST/DELETE /api/anchors`：登记时要求**自签 CA 证书**
  （`IsCA && CheckSignatureFrom(self)==nil`），按指纹去重；
  非自签的中间证书拒绝（提示应登记其根）。
- 链校验 `matchAnchor(leaf, chainCerts)`：沿 `CheckSignatureFrom` 向上走，
  链尾命中锚指纹 → 写 `anchor_id`；导入时自动执行，另提供
  `POST /api/certificates/{id}/verify` 手动重验（补登记锚后刷新）。
- 删除锚时把引用它的证书 `anchor_id` 归零（不删证书）。
- **边界**：信任锚只影响台账展示与校验结论，**不参与签发、不做 TLS 信任**
  （系统对外信任仍只有主 CA root）。

**前端**（~200 行）
- RootsPanel 增加「外部信任锚」区：列表 + 粘贴/上传 PEM 登记 + 删除。
- 台账行加链校验图标（✅/⚠️，hover 显示命中的锚名）；详情面板加「信任锚」项。

**工作量**：1 天。**风险**：低——需向用户明确「登记 ≠ 系统信任」，
避免误以为 ANNAX 证书能在本系统续期/吊销（仍不能）。

---

## C. 多 CA：每项目可绑定独立根（大工程，核心方向）

**目标**：UI 上新建 CA 实例（= 新信任根），项目绑定实例后，
签发/续期/吊销走对应实例。主 CA 不动，存量证书不受影响。

### C.1 架构

```
CertQuay server (:8080)
 ├─ 主 CA 客户端（compose step-ca :9000，现状不变）
 └─ camgr（新包）：docker CLI 管理附加实例
     ├─ certquay-ca-<id> 容器（smallstep/step-ca 官方镜像）
     ├─ 127.0.0.1:<port>:9000 端口映射（仅本机）
     ├─ 卷 certquay-ca-<id>-data（root/intermediate/密钥/DB）
     └─ data/ca-<id>/：password.txt(0600) + root_ca.pem 缓存
```

- **不引入 docker SDK**，直接 exec `docker` CLI（run/exec/kill/rm/volume），
  依赖少、行为与 README 手工命令一致。
- 初始化流程（异步，状态机 `initializing → ready | error`）：
  1. 随机密码落盘 0600 → `docker volume create` → `docker run -d`
     （`DOCKER_STEPCA_INIT_*` 自动初始化，与主 CA 同款）
  2. 轮询 TLS 端口就绪（≤90s）；**TOFU 取根**：仅首次引导时跳过验证
     读对端证书链尾自签根 → 算指纹、落盘 root PEM；此后全部按 PEM 验证
  3. `step ca provisioner update certquay --x509-max-dur=867240h` + SIGHUP
     （对齐主 CA 的 99 年上限，README 1.5 同款命令）
  4. 建 `caclient.Client` 缓存 → `status=ready`
- 服务重启：`ready` 实例懒加载客户端；`initializing` 中断的标记 `error`
  让用户删除重建（避免半成品容器悬挂）。

### C.2 数据模型

```sql
CREATE TABLE ca_instances (
  id, name UNIQUE, url, port, container,
  provisioner DEFAULT 'certquay',
  status, error, root_fp, created_at
);
ALTER TABLE projects     ADD COLUMN ca_id INTEGER DEFAULT 0;  -- 0=主CA
ALTER TABLE certificates ADD COLUMN ca_id INTEGER DEFAULT 0;  -- 签发实例
```
主 CA 固定 id=0 不入库；迁移兼容旧库（duplicate column 忽略）。

### C.3 API

| 接口 | 说明 |
|---|---|
| `GET /api/cas` | 列表（含主 CA 合成项 id=0 + 各实例状态） |
| `POST /api/cas` | `{name, port}` → 202 异步初始化 |
| `DELETE /api/cas/{id}` | 守卫：有项目绑定 → 409；确认后**销毁容器+卷+密码**（不可恢复，UI 强提示） |
| `PUT /api/projects/{id}/ca` | `{caId}` 绑定/解绑（0=主 CA） |
| `GET /api/cas/{id}/roots` | 该实例信任链下载 |

签发/续期/吊销改造：按 `project.ca_id`（续期/吊销按 `cert.ca_id`）
路由到对应客户端；`ca_id=0` 走现有路径，**存量行为零变化**。
外部导入证书 `ca_id=0` 且照旧禁止续期/吊销。

### C.4 前端

- 🛡️ 面板加「CA 实例」区：列表（状态点 🟢/🟡/🔴）、新建表单（名称+端口）、
  删除（confirm 文案明示「信任根销毁，所签证书全部失效」）。
- 项目管理面板每行加 CA 绑定下拉（仅 instances>0 时显示）。
- 签发表单：选中项目若绑定了实例，显示「将由此 CA 签发：xxx」提示。
- 台账行/详情显示签发 CA 标签（非主 CA 时）。
- RootsPanel 按实例分组展示各自根证书。

### C.5 工作量与风险

| 项 | 估计 |
|---|---|
| camgr + store + API | 1.5 天 |
| 前端 + i18n | 1 天 |
| 端到端验证（建实例→绑项目→签发→验链→删除） | 0.5 天 |

**风险与对策**
1. **docker 依赖**：server 以 `go run` 跑在宿主 → 可用；compose 容器内跑
   则需挂 `docker.sock`（有安全代价）或禁用多 CA（health 暴露 `multiCA:false`，
   UI 隐藏入口并说明原因）。启动时探测，不可用只降级不报错。
2. **删除即毁根**：不可恢复。守卫 = 无项目绑定 + 前端二次确认；
   台账中该 CA 签发的证书保留记录但标注「签发 CA 已销毁」。
3. **端口冲突**：创建前监听探测；仅绑 127.0.0.1，不暴露外网。
4. **初始化失败残留**：error 状态可删除重建；Destroy 幂等（rm -f / volume rm 容错）。
5. **密码管理**：每实例独立随机密码 0600 存 `data/ca-<id>/`，
   与 vault 主密钥一样需离线备份（README 说明）。

---

## 实施顺序建议

A → B → C（依赖递进：C 的 RootsPanel 复用 A 的面板、按实例分组；
B 的锚校验独立可先行）。总计约 3 天。

## 当前代码状态（暂停时快照）

已动但**未接线**（不影响现有功能，`go build` 未验证通过前不启用）：
- `store.go`：新表/新列迁移 + CA/锚 CRUD + Project/Certificate 新字段（已写）
- `internal/camgr/manager.go`：容器生命周期骨架（已写，缺 `SetCAContainer`，
  未编译验证）
- API 路由、前端、i18n：**未动**，现有系统行为与暂停前完全一致。

决策点：
1. 是否按 A→B→C 全做，还是先做 A+B？
2. C 的部署形态：默认宿主 `go run`（docker 可用）即可？还是需要支持
   compose 容器内运行（挂 docker.sock）？
3. 删除 CA 实例是否允许保留台账证书记录（建议保留并标注）？