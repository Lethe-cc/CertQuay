// CertQuay API 类型与客户端
export interface Certificate {
  id: number
  projectId: number
  anchorId: number
  serial: string
  commonName: string
  sans: string[] | null
  notBefore: string
  notAfter: string
  status: 'active' | 'revoked' | 'expired'
  fingerprint: string
  certPem: string
  chainPem: string
  external: boolean
  issuer: string
  isCA: boolean
  subject: string
  organization?: string[]
  organizationalUnit?: string[]
  keyAlgorithm: string
  keyEscrowed: boolean
  createdAt: string
  revokedAt?: string
}

export interface Project {
  id: number
  name: string
  provisioner: string
  description: string
  createdAt: string
}

export interface SignResponse {
  certificate: Certificate
  privateKey: string
  warning: string
}

// 信任根面板：本 CA 根链中单张 CA 证书的解析信息
export interface RootInfo {
  subject: string
  commonName: string
  fingerprint: string
  notBefore: string
  notAfter: string
  isCA: boolean
  selfSigned: boolean
  keyAlgorithm: string
  certPem: string
}

// 登记的外部信任锚（自签根 CA）
export interface TrustAnchor {
  id: number
  name: string
  subject: string
  fingerprint: string
  notBefore: string
  notAfter: string
  certPem: string
  createdAt: string
}

// 项目关联的信任根（只读引用信任根列表中的根，不复制 PEM）
export interface ProjectRoot {
  fingerprint: string
  name: string
  source: 'ca' | 'anchor' | ''
  anchorId: number
  subject: string
  commonName: string
  issuer?: string
  serial?: string
  organization?: string[]
  organizationalUnit?: string[]
  sans?: string[] | null
  isCA?: boolean
  selfSigned?: boolean
  keyAlgorithm: string
  certPem: string
  notBefore: string
  notAfter: string
  createdAt: string // 关联时间
  missing: boolean // 锚已删除，仅剩孤儿关联
}

// 链校验结论（仅签名链，不含有效期/吊销）
export interface VerifyResult {
  trusted: boolean
  source: 'ca' | 'anchor' | 'none'
  anchorId: number
  anchorName?: string
  rootSubject?: string
  detail: string
}

export interface ImportResponse {
  imported: Certificate[]
  skipped: { commonName: string; serial: string; reason: string }[]
  anchorsAdded?: string[] // 导入时自动登记的信任锚名称
  rootsLinked?: string[] // 导入时自动关联到项目的信任根名称
}

export interface Health {
  server: string
  ca: string
  detail?: string
  keyVault?: boolean
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, init)
  const data = await resp.json().catch(() => ({}))
  if (!resp.ok) {
    throw new Error((data as { error?: string }).error ?? `HTTP ${resp.status}`)
  }
  return data as T
}

export const api = {
  health: () => req<Health>('/api/health'),
  projects: () => req<Project[]>('/api/projects'),
  createProject: (name: string, description = '') =>
    req<Project>('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, description }),
    }),
  updateProject: (id: number, name: string, description = '') =>
    req<Project>(`/api/projects/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, description }),
    }),
  deleteProject: (id: number) =>
    req<{ removed: boolean; id: number }>(`/api/projects/${id}`, { method: 'DELETE' }),
  projectRoots: (id: number) => req<ProjectRoot[]>(`/api/projects/${id}/roots`),
  linkProjectRoot: (id: number, fingerprint: string) =>
    req<{ ok: boolean }>(`/api/projects/${id}/roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fingerprint }),
    }),
  unlinkProjectRoot: (id: number, fingerprint: string) =>
    req<{ ok: boolean }>(`/api/projects/${id}/roots/${fingerprint}`, { method: 'DELETE' }),
  certificates: (status = '', projectId = 0) => {
    const qs = new URLSearchParams()
    if (status) qs.set('status', status)
    if (projectId > 0) qs.set('projectId', String(projectId))
    const q = qs.toString()
    return req<Certificate[]>(`/api/certificates${q ? `?${q}` : ''}`)
  },
  moveCert: (id: number, projectId: number) =>
    req<Certificate>(`/api/certificates/${id}/project`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId }),
    }),
  expiring: (days = 7) => req<Certificate[]>(`/api/expiring?days=${days}`),
  certificate: (id: number) => req<Certificate>(`/api/certificates/${id}`),
  sign: (body: { commonName: string; sans: string[]; duration: string; escrowKey?: boolean; projectId?: number; purpose?: string; notBefore?: string; organization?: string; organizationalUnit?: string }) =>
    req<SignResponse>('/api/certificates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  importCerts: async (body: { certPem: string; chainPem?: string; projectId?: number }) => {
    const resp = await fetch('/api/certificates/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await resp.json().catch(() => ({}))
    // 409 = 全部跳过（重复导入），仍带 skipped 详情，按结果展示而非报错
    if (resp.status === 409 && 'skipped' in (data as object)) {
      return data as ImportResponse
    }
    if (!resp.ok) {
      throw new Error((data as { error?: string }).error ?? `HTTP ${resp.status}`)
    }
    return data as ImportResponse
  },
  renew: (id: number, privateKey?: string) =>
    req<{ certificate: Certificate }>(`/api/certificates/${id}/renew`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ privateKey: privateKey ?? '' }),
    }),
  uploadKey: (id: number, privateKey: string) =>
    req<Certificate>(`/api/certificates/${id}/key`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ privateKey }),
    }),
  deleteKey: (id: number) =>
    req<Certificate>(`/api/certificates/${id}/key`, { method: 'DELETE' }),
  keyUrl: (id: number) => `/api/certificates/${id}/key`,
  revoke: (id: number, reason: string) =>
    req<Certificate>(`/api/certificates/${id}/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason, reasonCode: 0 }),
    }),
  remove: (id: number) =>
    req<{ removed: boolean; id: number; commonName: string }>(`/api/certificates/${id}`, {
      method: 'DELETE',
    }),
  downloadUrl: (id: number, type: 'cert' | 'chain' = 'cert') =>
    `/api/certificates/${id}/download?type=${type}`,
  rootsUrl: '/api/roots',
  rootsInfo: () => req<RootInfo[]>('/api/roots/info'),
  anchors: () => req<TrustAnchor[]>('/api/anchors'),
  addAnchor: (certPem: string, name = '') =>
    req<TrustAnchor>('/api/anchors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ certPem, name }),
    }),
  deleteAnchor: (id: number) =>
    req<{ removed: boolean; id: number }>(`/api/anchors/${id}`, { method: 'DELETE' }),
  verifyCert: (id: number) =>
    req<VerifyResult>(`/api/certificates/${id}/verify`, { method: 'POST' }),
}

export function saveText(filename: string, text: string) {
  const blob = new Blob([text], { type: 'application/x-pem-file' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

export function daysLeft(notAfter: string): number {
  return Math.ceil((new Date(notAfter).getTime() - Date.now()) / 86400000)
}

// certPurpose 从证书 PEM 的 DER 中扫描 EKU OID，判断用途（仅展示用）。
// serverAuth = 1.3.6.1.5.5.7.3.1，clientAuth = 1.3.6.1.5.5.7.3.2（OID 内容字节）。
// 无 EKU 扩展（如 CA 证书）返回 ''。
export function certPurpose(certPem: string): 'server' | 'client' | 'both' | '' {
  const m = certPem.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/)
  if (!m) return ''
  let der: Uint8Array
  try {
    der = Uint8Array.from(atob(m[1].replace(/\s+/g, '')), ch => ch.charCodeAt(0))
  } catch {
    return ''
  }
  const contains = (oid: number[]) => {
    outer: for (let i = 0; i <= der.length - oid.length; i++) {
      for (let j = 0; j < oid.length; j++) if (der[i + j] !== oid[j]) continue outer
      return true
    }
    return false
  }
  const server = contains([0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01])
  const client = contains([0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x02])
  if (server && client) return 'both'
  if (server) return 'server'
  if (client) return 'client'
  return ''
}