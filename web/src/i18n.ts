// 轻量 i18n：中文为基准文案（key 即中文原文），英文查字典；
// 后端返回的中文错误/提示经 serverMessages 映射翻译。语言存 localStorage。
import { createContext, useContext } from 'react'

export type Lang = 'zh' | 'en'
export const LANG_KEY = 'certquay-lang'

export function detectLang(): Lang {
  const saved = localStorage.getItem(LANG_KEY)
  if (saved === 'zh' || saved === 'en') return saved
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

// UI 静态文案：key = 中文原文（zh 模式直接原样返回，含 {var} 模板）
const en: Record<string, string> = {
  // 头部 / 全局
  '证书码头': 'Certificate Dock',
  'CertQuay · 证书码头': 'CertQuay · Certificate Dock',
  '下载信任根': 'Download trust root',
  '⏰ {n} 张证书将在 7 天内到期：': '⏰ {n} certificate(s) expiring within 7 days:',
  '{cn}({d}天)': '{cn} ({d}d)',
  '基于 step-ca · ': 'Powered by step-ca · ',
  '私钥可选 AES-256-GCM 加密托管，未托管的私钥仅下发一次':
    'Optional AES-256-GCM key escrow; non-escrowed keys are delivered only once',
  '私钥仅签发时下发一次，服务端不保存':
    'Private keys are delivered once at issuance and never stored server-side',
  // 签发表单
  '签发证书': 'Issue certificate',
  '📄 从 OpenSSL 配置导入（san.conf）': '📄 Import from OpenSSL config (san.conf)',
  '配置文件超过 256KB': 'Config file exceeds 256 KB',
  '✅ 已导入 {name}：{fields}{warn}': '✅ Imported {name}: {fields}{warn}',
  '⚠️ 配置导入失败：{msg}': '⚠️ Config import failed: {msg}',
  '未识别到 OpenSSL req 配置（需要 [req] / [dn] / 扩展 section）':
    'No OpenSSL req config recognized (needs [req] / [dn] / extension sections)',
  '配置含多个 O/OU，仅取第一个': 'Config has multiple O/OU values; only the first is used',
  '配置声明 CA:TRUE，签发表单只签叶子证书，已忽略': 'Config declares CA:TRUE; the issue form only signs leaf certs, ignored',
  'default_bits={bits} 已忽略：密钥由服务端生成（ECDSA P-256）':
    'default_bits={bits} ignored: keys are generated server-side (ECDSA P-256)',
  '如 svc-a.internal': 'e.g. svc-a.internal',
  'SANs（逗号/空格分隔，支持 DNS / IP / email）': 'SANs (comma/space separated; DNS / IP / email)',
  '有效期': 'Validity',
  '1 小时': '1 hour',
  '8 小时': '8 hours',
  '24 小时': '24 hours',
  '24 小时（provisioner 默认上限）': '24 hours (provisioner default max)',
  '7 天': '7 days',
  '3 个月（90 天）': '3 months (90 days)',
  '1 年（365 天）': '1 year (365 days)',
  '10 年': '10 years',
  '99 年（上限）': '99 years (max)',
  '🔐 加密托管私钥（可随时下载 / 免上传续期）': '🔐 Escrow private key (download anytime / renew without upload)',
  '用途': 'Purpose',
  '组织 O（可选）': 'Organization O (optional)',
  '部门 OU（可选）': 'Org. unit OU (optional)',
  '组织 O': 'Organization O',
  '部门 OU': 'Org. unit OU',
  '通用（服务端 + 客户端）': 'General (server + client)',
  '服务端（serverAuth）': 'Server (serverAuth)',
  '客户端（clientAuth）': 'Client (clientAuth)',
  '生效时间（可选，缺省立即生效；可回溯过去）': 'Not before (optional; defaults to now, past dates allowed)',
  '用途需 CA 已应用 deploy/apply-ca-template.sh；未应用时一律签双用途。':
    'Purpose selection requires deploy/apply-ca-template.sh applied to the CA; otherwise dual-purpose certs are always issued. ',
  '签发中…': 'Issuing…',
  '🔏 签发': '🔏 Issue',
  '密钥对由服务端生成（ECDSA P-256）。': 'Key pair generated server-side (ECDSA P-256). ',
  '托管时私钥用主密钥 AES-256-GCM 加密后入库；取消勾选则仅下发一次。':
    'Escrowed keys are encrypted with the master key (AES-256-GCM) before storage; uncheck to deliver once only.',
  '私钥仅随签发响应下发一次，服务端不保存。':
    'The private key is delivered once with the sign response and never stored server-side.',
  // 导入表单
  '导入外部证书': 'Import external certificate',
  '📂 点击选择或拖入文件（.crt / .cer / .der / .pem / .p7b，可多选）':
    '📂 Click or drop files (.crt / .cer / .der / .pem / .p7b, multiple allowed)',
  '{name} 超过 1MB，已跳过': '{name} exceeds 1 MB, skipped',
  '{name} 不是 PEM 文本也不是可识别的二进制证书，已跳过':
    '{name} is neither PEM text nor a recognizable binary certificate, skipped',
  '⚠️ {name} 含私钥：导入只提取证书，私钥不会随导入入库；如需托管，导入后在台账行点「托管私钥」上传':
    '⚠️ {name} contains a private key: import extracts certificates only, keys are never stored on import. To escrow, use “Escrow key” on the ledger row afterwards.',
  '清空': 'Clear',
  '证书内容 *（文件自动填入，也可粘贴多张 PEM）': 'Certificate content * (auto-filled from files, or paste multiple PEMs)',
  '链 / 信任根（可选，文件名含 ca/root/chain 自动归入此处）':
    'Chain / trust root (optional; files named ca/root/chain go here)',
  '导入中…': 'Importing…',
  '📥 导入台账': '📥 Import to ledger',
  '✅ 已导入 {n} 张：{list}': '✅ Imported {n}: {list}',
  '⚠️ 跳过 {n} 张：{list}': '⚠️ Skipped {n}: {list}',
  '{cn}（{reason}）': '{cn} ({reason})',
  '仅纳管台账（列表 / 到期提醒 / 下载）。外部证书非本 CA 签发，不能续期或吊销。 导入只提取证书，':
    'Ledger tracking only (list / expiry alerts / download). External certs are not issued by this CA and cannot be renewed or revoked. Import extracts certificates only; ',
  '私钥不随导入入库': 'private keys are never stored on import',
  '；需要保管时导入后在台账行点「托管私钥」单独上传（加密存储）。':
    '. To keep a key, upload it separately via “Escrow key” on the ledger row (encrypted at rest).',
  // 签发结果面板
  '✅ 已签发 ': '✅ Issued ',
  '（序列号 {serial}…）。': ' (serial {serial}…). ',
  '私钥已 🔐 加密托管，可随时在台账行下载；本次响应也请妥善保存。':
    'The key is 🔐 escrowed (encrypted) — download it anytime from the ledger row; still keep this response safe.',
  '私钥仅此一次，请立即保存！': 'This is the ONLY time the private key is shown — save it now!',
  '⬇️ 下载 私钥 + 证书 + 链': '⬇️ Download key + cert + chain',
  '关闭': 'Close',
  '我已保存，关闭': 'Saved, close',
  // 台账
  '证书台账': 'Certificate ledger',
  '全部': 'All',
  '有效': 'Active',
  '已吊销': 'Revoked',
  '已过期': 'Expired',
  '刷新': 'Refresh',
  '序列号': 'Serial',
  '到期': 'Expires',
  '状态': 'Status',
  '操作': 'Actions',
  '暂无证书，先在左侧签发一张': 'No certificates yet — issue one on the left',
  '💡 点击证书行可展开查看详细信息（Subject / 指纹 / 算法 / PEM）':
    '💡 Click a row to expand details (Subject / fingerprint / algorithm / PEM)',
  // 台账行
  '续期 {cn}？将使用托管私钥自动续期（不换钥）。':
    'Renew {cn}? The escrowed key will be used automatically (no rekey).',
  '续期 {cn}：请粘贴该证书对应的私钥 PEM（mTLS 续期需要；也可先「托管私钥」免上传）':
    'Renew {cn}: paste the matching private key PEM (required for mTLS renew; or use “Escrow key” first to skip uploading)',
  '托管 {cn} 的私钥：粘贴 PEM（将校验与证书公钥匹配，AES-256-GCM 加密后入库）':
    'Escrow the key for {cn}: paste PEM (verified against the certificate public key, then stored with AES-256-GCM)',
  '删除 {cn} 的托管私钥？删除后无法再下载，也不可恢复（证书记录保留）。':
    'Delete the escrowed key for {cn}? It can no longer be downloaded and cannot be recovered (the certificate record is kept).',
  '确认吊销 {cn}？吊销后进入 CRL，不可恢复。':
    'Revoke {cn}? It enters the CRL and cannot be undone.',
  '取消纳管 {cn}？仅从台账移除记录（不再跟踪到期），不影响已下发的证书文件本身。':
    'Untrack {cn}? Removes the ledger record only (no more expiry tracking); issued certificate files are unaffected.',
  '用户通过 Web 吊销': 'Revoked via web UI',
  '签发方：{issuer}': 'Issuer: {issuer}',
  '外部': 'External',
  '私钥已加密托管，可下载/免上传续期': 'Key escrowed (encrypted): downloadable / renew without upload',
  '🔐私钥': '🔐Key',
  '已到期': 'Expired',
  '剩 {n} 天': '{n}d left',
  '剩 {m} 个月': '{m}mo left',
  '剩 {m} 个月 {d} 天': '{m}mo {d}d left',
  '剩 {y} 年': '{y}y left',
  '剩 {y} 年 {m} 个月': '{y}y {m}mo left',
  '下载证书': 'Download certificate',
  '证书': 'Cert',
  '下载证书链': 'Download chain',
  '链': 'Chain',
  '续期': 'Renew',
  '吊销': 'Revoke',
  '下载托管私钥（解密后 PEM）': 'Download escrowed key (decrypted PEM)',
  '私钥': 'Key',
  '删除托管私钥（不可恢复）': 'Delete escrowed key (irreversible)',
  '删钥': 'Del key',
  '托管私钥': 'Escrow key',
  '选择私钥文件上传托管（.key/.pem，校验与证书公钥匹配后加密入库）':
    'Choose a key file to escrow (.key/.pem; verified against the cert public key, then encrypted)',
  '粘贴': 'Paste',
  '粘贴私钥 PEM 托管': 'Paste a private key PEM to escrow',
  '私钥文件超过 64KB，请确认选择的是私钥': 'Key file exceeds 64KB — please confirm it is a private key',
  '{name} 中未找到私钥 PEM 块（-----BEGIN ... PRIVATE KEY-----）':
    'No private key PEM block (-----BEGIN ... PRIVATE KEY-----) found in {name}',
  '不支持带口令的加密私钥，请先解密（如 openssl pkcs8 -in {name} -o tmp.key）':
    'Password-encrypted keys are not supported; decrypt first (e.g. openssl pkcs8 -in {name} -o tmp.key)',
  '非本 CA 签发，仅台账纳管': 'Not issued by this CA; ledger tracking only',
  '仅纳管': 'Track only',
  '从台账移除记录（不影响证书文件本身）': 'Remove ledger record (certificate files unaffected)',
  '取消纳管': 'Untrack',
  // 详情面板
  '签发方': 'Issuer',
  'SHA256 指纹': 'SHA256 fingerprint',
  '公钥算法': 'Key algorithm',
  '类型': 'Type',
  'CA 证书': 'CA certificate',
  '外部叶子证书（仅纳管）': 'External leaf (track only)',
  '本 CA 签发叶子证书': 'Leaf issued by this CA',
  '生效时间': 'Not before',
  '到期时间': 'Not after',
  '入库时间': 'Added at',
  '吊销时间': 'Revoked at',
  '隐藏 PEM': 'Hide PEM',
  '查看 PEM': 'View PEM',
  '复制 PEM': 'Copy PEM',
  '下载链': 'Download chain',
  // 项目管理
  '全部项目': 'All projects',
  '按项目筛选台账': 'Filter ledger by project',
  '🗂️ 项目': '🗂️ Projects',
  '🗂️ 项目管理': '🗂️ Projects',
  '归属项目': 'Project',
  '归属项目：{name}': 'Project: {name}',
  '{n} 张证书': '{n} cert(s)',
  '重命名': 'Rename',
  '删除': 'Delete',
  '删除空项目': 'Delete empty project',
  '重命名项目 {name}：': 'Rename project {name}:',
  '删除项目 {name}？仅删除分组，不影响证书。': 'Delete project {name}? Removes the group only; certificates are unaffected.',
  '项目下还有证书，请先移动到其他项目或取消纳管': 'Project still has certificates — move them to another project or untrack them first',
  '新项目名，如 支付网关': 'New project name, e.g. payment-gateway',
  '描述（可选）': 'Description (optional)',
  '➕ 新建项目': '➕ New project',
  '💡 项目仅是台账分组：签发/导入时选归属项目，台账行可「移动」改属；所有项目目前共用同一个 CA provisioner 签发。':
    '💡 Projects are ledger groups only: pick a project when issuing/importing, use “Move” on a row to regroup. All projects currently share the same CA provisioner.',
  '移动': 'Move',
  '移动到其他项目（仅台账分组）': 'Move to another project (ledger grouping only)',
  '移动到…': 'Move to…',
  '选择目标项目': 'Pick target project',
  '点击折叠/展开该项目': 'Click to collapse/expand this project',
  '展开': 'Expand',
  '折叠': 'Collapse',
  '未分组': 'Ungrouped',
  // 信任根面板 / 信任锚
  '信任根': 'Trust roots',
  '本 CA 根链': 'This CA’s root chain',
  '外部信任锚': 'External trust anchors',
  '加载中…': 'Loading…',
  '根（自签）': 'Root (self-signed)',
  '中间 CA': 'Intermediate CA',
  '复制指纹': 'Copy fingerprint',
  '下载 PEM': 'Download PEM',
  '尚未登记。粘贴外部项目的根 CA 证书（自签），即可对导入证书做链校验。':
    'None registered yet. Paste an external project’s root CA certificate (self-signed) to enable chain verification for imported certificates.',
  '{n} 张证书命中': '{n} cert(s) matched',
  '名称（可选，默认取证书 CN）': 'Name (optional, defaults to certificate CN)',
  '粘贴自签根 CA 证书 PEM（或选择文件）': 'Paste a self-signed root CA certificate PEM (or pick a file)',
  '📂 选择文件': '📂 Pick file',
  '➕ 登记信任锚': '➕ Register anchor',
  '删除信任锚 {name}？': 'Delete trust anchor {name}?',
  '删除信任锚 {name}？{n} 张证书将失去锚标记（证书记录保留，可重新校验）。':
    'Delete trust anchor {name}? {n} certificate(s) will lose their anchor mark (records kept; re-verify anytime).',
  '💡 登记信任锚只影响台账链校验结论（行内 ⚓ 标记），不改变系统 TLS 信任，也不能让外部证书在此续期/吊销。':
    '💡 Registering an anchor only affects ledger chain-verification results (⚓ mark on rows). It does not change system TLS trust, nor enable renewing/revoking external certificates here.',
  '校验链': 'Verify chain',
  '沿签名链校验是否到达本 CA 根或登记信任锚': 'Verify the signature chain reaches this CA’s root or a registered anchor',
  '信任锚': 'Trust anchor',
  '签名链已校验，命中信任锚：{name}': 'Signature chain verified; matched anchor: {name}',
  '签名链已校验，命中信任根：{name}': 'Signature chain verified; matched trust root: {name}',
  // 项目 ↔ 信任根关联（在 🛡️ 面板按项目管理，台账不显示根行）
  '本 CA 根': 'This CA’s root',
  '解除关联': 'Unlink',
  '已关联到项目，点 ✕ 解除': 'Linked to this project; click ✕ to unlink',
  '解除与项目 {name} 的关联？不影响信任根列表与证书校验。':
    'Unlink from project {name}? The trust-root list and certificate verification are unaffected.',
  '已失效的项目关联': 'Stale project links',
  '信任根已删除': 'Trust root deleted',
  '解除项目 {name} 与信任根 {root} 的关联？该根已不在信任根列表中（清理孤儿引用）。':
    'Unlink trust root {root} from project {name}? The root is no longer in the trust-root list (cleaning up an orphan reference).',
  '插入项目': 'Add to project',
  '插入到项目…': 'Add to project…',
  '把该信任根关联到项目（在 🛡️ 面板按项目管理）': 'Link this trust root to a project (managed per project in the 🛡️ panel)',
  '⚓ 已自动登记信任锚：{list}（存量证书已重新校验）': '⚓ Auto-registered trust anchor(s): {list} (existing certificates re-verified)',
  '🛡️ 已自动关联信任根到项目：{list}': '🛡️ Auto-linked trust root(s) to the project: {list}',
  '💡 导入内容中的自签根 CA 会自动登记为信任锚，并关联到归属项目（🛡️ 信任根面板查看）；本 CA 根在签发时自动关联。':
    '💡 Self-signed root CAs found in imported content are auto-registered as trust anchors and linked to the target project (see the 🛡️ trust-roots panel); this CA’s root is auto-linked on issuance.',
  '💡 「插入项目」把根关联到项目（卡片上显示 🗂️ 项目标签，点 ✕ 解除）；台账分组内以青色根行展示（点根名跳转到这里）；导入时发现的自签根会自动登记并关联，本 CA 根在签发时自动关联。':
    '💡 “Add to project” links a root to a project (🗂️ project tags on the card; click ✕ to unlink); ledger groups show roots as teal rows (click the root name to jump here); self-signed roots found during import are auto-registered and linked, and this CA’s root is auto-linked on issuance.',
  '{n} 个信任根': '{n} trust root(s)',
  '解除与项目的关联？仅移除引用，不删除信任根本身。':
    'Unlink from the project? Only removes the reference; the trust root itself is not deleted.',
  '解除与项目的关联？该根已不在信任根列表中（清理孤儿引用）。':
    'Unlink from the project? The root is no longer in the trust-root list (cleaning up an orphan reference).',
  '仅解除项目引用，不删除信任根': 'Only removes the project reference; does not delete the trust root',
  '关联时间': 'Linked at',
  '对应的信任锚已被删除，去 🛡️ 面板清理关联': 'The trust anchor was deleted; clean up the link in the 🛡️ panel',
  '在 🛡️ 信任根面板中查看该根': 'View this root in the 🛡️ trust-roots panel',
  '💡 信任根为只读引用，来自 🛡️ 信任根列表；在面板中可插入其他项目或管理信任锚。':
    '💡 Trust roots are read-only references from the 🛡️ trust-roots list; use the panel to link them to other projects or manage trust anchors.',
}

// 后端返回的中文错误 / 提示 / 跳过原因 → 英文（精确匹配，未命中原样展示）
const serverMessages: Record<string, string> = {
  '请求体不是合法 JSON': 'Request body is not valid JSON',
  'commonName 不能为空': 'commonName must not be empty',
  'duration 非法（示例：24h、720h）': 'Invalid duration (e.g. 24h, 720h)',
  '项目不存在': 'Project not found',
  '项目名称不能为空': 'Project name must not be empty',
  '项目名称已存在': 'Project name already exists',
  '默认项目不能删除': 'The default project cannot be deleted',
  '项目下还有证书，请先移动到其他项目或取消纳管': 'Project still has certificates — move them to another project or untrack them first',
  'projectId 不能为空': 'projectId must not be empty',
  'id 非法': 'Invalid id',
  '证书不存在': 'Certificate not found',
  'certPem 不能为空（粘贴 PEM 内容，或上传 crt/cer/der/pem/p7b 文件的 base64 内容）':
    'certPem must not be empty (paste PEM, or upload base64 content of a crt/cer/der/pem/p7b file)',
  '外部导入的证书非本 CA 签发，无法续期；请在 CertQuay 重新签发替换':
    'External certificate was not issued by this CA and cannot be renewed; issue a replacement in CertQuay',
  '已吊销的证书不能续期': 'A revoked certificate cannot be renewed',
  '续期需要该证书对应的私钥（privateKey，PEM；或在台账行托管私钥后免上传）':
    'Renew requires the matching private key (privateKey, PEM; or escrow the key on the ledger row to skip uploading)',
  '外部导入的证书非本 CA 签发，无法通过本 CA 吊销；请在原签发方处理':
    'External certificate was not issued by this CA and cannot be revoked here; handle it at the original issuer',
  '证书已是吊销状态': 'Certificate is already revoked',
  '本 CA 签发的有效证书请先吊销，再取消纳管（避免在用证书失去追踪）':
    'Active certificates issued by this CA must be revoked before untracking (to avoid losing track of in-use certs)',
  '该证书未托管私钥': 'No escrowed key for this certificate',
  '私钥保管未启用：请配置主密钥文件（CERTQUAY_VAULT_KEY_FILE，见 README）':
    'Key escrow is disabled: configure the master key file (CERTQUAY_VAULT_KEY_FILE, see README)',
  'privateKey 不能为空（PEM 文本）': 'privateKey must not be empty (PEM text)',
  '不支持的私钥类型': 'Unsupported private key type',
  '私钥与该证书的公钥不匹配，请确认是同一对密钥':
    'Private key does not match the certificate public key — make sure they are a pair',
  '台账证书解析失败': 'Failed to parse the ledger certificate',
  '私钥解析失败（支持 PKCS#8 / PKCS#1 / SEC1，不支持带口令加密的私钥）':
    'Failed to parse private key (PKCS#8 / PKCS#1 / SEC1 supported; passphrase-encrypted keys are not)',
  '未找到 PRIVATE KEY PEM 块': 'No PRIVATE KEY PEM block found',
  '文件中只有私钥，没有证书；台账只收证书，私钥请自行保管':
    'File contains only a private key, no certificate; the ledger accepts certificates only — keep the key yourself',
  '未识别到证书（支持 PEM / DER / PKCS#7；不要上传私钥）':
    'No certificate recognized (PEM / DER / PKCS#7 supported; do not upload private keys)',
  '序列号已在台账中（重复导入）': 'Serial already in ledger (duplicate import)',
  'certPem 不能为空': 'certPem must not be empty',
  '信任锚必须是单张证书（收到多张，请只粘贴根 CA 证书）':
    'A trust anchor must be a single certificate (multiple received; paste only the root CA certificate)',
  '该证书不是 CA 证书（Basic Constraints CA=FALSE），不能作为信任锚':
    'This is not a CA certificate (Basic Constraints CA=FALSE); it cannot be a trust anchor',
  '信任锚必须是自签名的根 CA 证书（该证书由其他 CA 签发）':
    'A trust anchor must be a self-signed root CA certificate (this one is issued by another CA)',
  '该信任根已登记（SHA256 指纹相同）': 'This trust root is already registered (same SHA256 fingerprint)',
  '信任锚不存在': 'Trust anchor not found',
  'fingerprint 不能为空': 'fingerprint must not be empty',
  '信任根列表中未找到该指纹对应的根证书': 'No root certificate with this fingerprint found in the trust-root list',
  '签名链到达本 CA 信任根': 'Signature chain reaches this CA’s trust root',
  '签名链未到达任何受信根（可导入完整链，或登记对应根 CA 为信任锚）':
    'Signature chain does not reach any trusted root (import the full chain, or register the issuing root CA as an anchor)',
  '私钥仅下发这一次，请立即保存；服务端不保存私钥。':
    'The private key is delivered only this once — save it now; the server does not store it.',
  '私钥已加密托管，可随时在台账行下载；本次响应仍请妥善保存。':
    'The key is escrowed (encrypted) — download it anytime from the ledger row; still keep this response safe.',
}

// 前缀匹配的动态错误（"xx失败: <详情>" 类），保留详情原文
const serverPrefixes: [string, string][] = [
  ['签发成功但台账落库失败: ', 'Issued OK but ledger insert failed: '],
  ['续期成功但台账更新失败: ', 'Renewed OK but ledger update failed: '],
  ['吊销成功但台账更新失败: ', 'Revoked OK but ledger update failed: '],
  ['读取托管私钥失败: ', 'Failed to read escrowed key: '],
  ['私钥序列化失败: ', 'Failed to serialize private key: '],
  ['解析证书失败: ', 'Failed to parse certificate: '],
  ['解析 PKCS#7 失败: ', 'Failed to parse PKCS#7: '],
  ['落库失败: ', 'Ledger insert failed: '],
  ['信任锚落库失败: ', 'Anchor insert failed: '],
  ['关联落库失败: ', 'Failed to persist root link: '],
  ['链校验结果落库失败: ', 'Failed to persist verification result: '],
  ['信任根解析失败: ', 'Failed to parse trust roots: '],
  ['签名链到达登记信任锚 ', 'Signature chain reaches registered anchor '],
  ['CA 签发失败: ', 'CA sign failed: '],
  ['CA 续期失败: ', 'CA renew failed: '],
  ['证书/私钥不匹配: ', 'Certificate/key mismatch: '],
  ['签发 OTT 失败: ', 'Failed to mint OTT: '],
]

export type TFn = (key: string, vars?: Record<string, string | number>) => string

export function makeT(lang: Lang): TFn {
  return (key, vars) => {
    let s = lang === 'en' ? (en[key] ?? key) : key
    if (vars) {
      for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v))
    }
    return s
  }
}
// 到期剩余时长人性化显示：<60 天按天；<365 天按月(30天/月)+零头天；否则按年(365天/年)+月
export function formatDaysLeft(days: number, t: TFn): string {
  if (days <= 0) return t('已到期')
  if (days < 60) return t('剩 {n} 天', { n: days })
  if (days < 365) {
    const m = Math.floor(days / 30)
    const d = days % 30
    return d > 0 ? t('剩 {m} 个月 {d} 天', { m, d }) : t('剩 {m} 个月', { m })
  }
  const y = Math.floor(days / 365)
  const m = Math.floor((days % 365) / 30)
  return m > 0 ? t('剩 {y} 年 {m} 个月', { y, m }) : t('剩 {y} 年', { y })
}
// 翻译后端消息：精确 → 前缀 → 原文兜底
export function localizeServerMsg(msg: string, lang: Lang): string {
  if (lang !== 'en') return msg
  if (serverMessages[msg]) return serverMessages[msg]
  for (const [zh, eng] of serverPrefixes) {
    if (msg.startsWith(zh)) return eng + msg.slice(zh.length)
  }
  return msg
}

export const I18nContext = createContext<{ lang: Lang; t: TFn }>({ lang: 'zh', t: makeT('zh') })
export const useI18n = () => useContext(I18nContext)