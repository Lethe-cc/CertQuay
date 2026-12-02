// CertQuay API 类型与客户端
export interface Certificate {
  id: number
  projectId: number
  serial: string
  commonName: string
  sans: string[] | null
  notBefore: string
  notAfter: string
  status: 'active' | 'revoked' | 'expired'
  fingerprint: string
  certPem: string
  chainPem: string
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

export interface Health {
  server: string
  ca: string
  detail?: string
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
  certificates: (status = '') =>
    req<Certificate[]>(`/api/certificates${status ? `?status=${status}` : ''}`),
  expiring: (days = 7) => req<Certificate[]>(`/api/expiring?days=${days}`),
  sign: (body: { commonName: string; sans: string[]; duration: string }) =>
    req<SignResponse>('/api/certificates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  renew: (id: number, privateKey: string) =>
    req<{ certificate: Certificate }>(`/api/certificates/${id}/renew`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ privateKey }),
    }),
  revoke: (id: number, reason: string) =>
    req<Certificate>(`/api/certificates/${id}/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason, reasonCode: 0 }),
    }),
  downloadUrl: (id: number, type: 'cert' | 'chain' = 'cert') =>
    `/api/certificates/${id}/download?type=${type}`,
  rootsUrl: '/api/roots',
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