// 解析 OpenSSL req 配置（如 test/server-san.conf / client-san.conf），
// 提取签发所需的 CN / O / OU / SANs / EKU 用途，用于一键填充签发表单。
// 仅做纯文本解析，不校验证书语义；无法识别的字段以 warning 形式返回。

export interface ConfImport {
  commonName?: string
  organization?: string
  organizationalUnit?: string
  sans?: string[]
  purpose?: 'server' | 'client' | 'both'
  /** 已填入的字段名（中文基准，供 i18n） */
  filled: string[]
  /** 忽略/降级字段的翻译 key（中文基准） */
  warnings: string[]
  /** key 中的模板变量（如 {bits}） */
  warningVars?: Record<string, string>
}

type Sections = Map<string, Map<string, string[]>>

// INI 风格解析：[section] + key = value；# 与 ; 起始为注释；
// 同名 key 允许多值（如多次 O =），section / key 大小写不敏感（与 OpenSSL 一致）
function parseSections(text: string): Sections {
  const sections: Sections = new Map()
  let cur: Map<string, string[]> | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[;#].*$/, '').trim()
    if (!line) continue
    const sec = /^\[\s*(.+?)\s*\]$/.exec(line)
    if (sec) {
      const name = sec[1].toLowerCase()
      if (!sections.has(name)) sections.set(name, new Map())
      cur = sections.get(name)!
      continue
    }
    const eq = line.indexOf('=')
    if (eq < 0 || !cur) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    const val = line.slice(eq + 1).trim()
    if (!val) continue
    const list = cur.get(key) ?? []
    list.push(val)
    cur.set(key, list)
  }
  return sections
}

const first = (m: Map<string, string[]> | undefined, key: string) => m?.get(key)?.[0]

// subjectAltName 支持两种写法：
//   subjectAltName = @server_san            → 读 [server_san] 的 DNS.n / IP.n / email.n
//   subjectAltName = DNS:localhost, IP:127.0.0.1  → 直接取冒号后的值
// 输出顺序保持书写顺序：同类型按编号，DNS 与 IP 分组各自连续
function collectSANs(ext: Map<string, string[]>, sections: Sections): string[] {
  const out: string[] = []
  for (const v of ext.get('subjectaltname') ?? []) {
    if (v.startsWith('@')) {
      const sec = sections.get(v.slice(1).trim().toLowerCase())
      if (!sec) continue
      const groups = new Map<string, { idx: number; val: string }[]>()
      for (const [key, vals] of sec) {
        const m = /^(dns|ip|email|uri)\.(\d+)$/.exec(key)
        if (!m) continue
        const g = groups.get(m[1]) ?? []
        g.push({ idx: Number(m[2]), val: vals[0] })
        groups.set(m[1], g)
      }
      for (const g of groups.values()) {
        g.sort((a, b) => a.idx - b.idx)
        out.push(...g.map(e => e.val))
      }
    } else {
      for (const part of v.split(',')) {
        const m = /^\s*(?:DNS|IP|email|URI)\s*:\s*(.+?)\s*$/i.exec(part)
        if (m) out.push(m[1])
      }
    }
  }
  return [...new Set(out)]
}

export function parseOpensslConf(text: string): ConfImport {
  const sections = parseSections(text)
  const req = sections.get('req')
  const result: ConfImport = { filled: [], warnings: [] }

  // 1) Subject：distinguished_name 指向的 section（缺省 [dn]）
  const dnName = first(req, 'distinguished_name') ?? 'dn'
  const dn = sections.get(dnName.toLowerCase())
  const cn = first(dn, 'cn') ?? first(dn, 'commonname')
  if (cn) { result.commonName = cn; result.filled.push('CN') }
  const org = first(dn, 'o') ?? first(dn, 'organizationname')
  if (org) { result.organization = org; result.filled.push('O') }
  const ou = first(dn, 'ou') ?? first(dn, 'organizationalunitname')
  if (ou) { result.organizationalUnit = ou; result.filled.push('OU') }
  if ((dn?.get('o')?.length ?? 0) > 1 || (dn?.get('ou')?.length ?? 0) > 1)
    result.warnings.push('配置含多个 O/OU，仅取第一个')

  // 2) 扩展 section：req_extensions（CSR 用）优先，其次 v3_ext / x509_extensions
  const extName = first(req, 'req_extensions') ?? first(req, 'x509_extensions') ?? 'v3_ext'
  const ext = sections.get(extName.toLowerCase())
  if (ext) {
    const sans = collectSANs(ext, sections)
    if (sans.length) { result.sans = sans; result.filled.push(`SANs×${sans.length}`) }

    const eku = (first(ext, 'extendedkeyusage') ?? '').toLowerCase()
    const hasServer = eku.includes('serverauth')
    const hasClient = eku.includes('clientauth')
    if (hasServer || hasClient) {
      result.purpose = hasServer && hasClient ? 'both' : hasServer ? 'server' : 'client'
      result.filled.push('用途')
    }
    if (/ca\s*:\s*true/i.test(first(ext, 'basicconstraints') ?? ''))
      result.warnings.push('配置声明 CA:TRUE，签发表单只签叶子证书，已忽略')
  }

  if (!result.filled.length)
    throw new Error('未识别到 OpenSSL req 配置（需要 [req] / [dn] / 扩展 section）')

  // 3) 密钥参数与本服务不兼容处提示（服务端固定生成 ECDSA P-256）
  const bits = first(req, 'default_bits')
  if (bits) {
    result.warnings.push('default_bits={bits} 已忽略：密钥由服务端生成（ECDSA P-256）')
    result.warningVars = { bits }
  }

  return result
}