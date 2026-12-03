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
  sign: (body: { commonName: string; sans: string[]; duration: string; escrowKey?: boolean; projectId?: number }) =>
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