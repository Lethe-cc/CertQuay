import { useCallback, useEffect, useState } from 'react'
import { api, daysLeft, saveText } from './api'
import type { Certificate, Health, SignResponse } from './api'
import './app.css'

type Filter = '' | 'active' | 'revoked' | 'expired'

export default function App() {
  const [health, setHealth] = useState<Health | null>(null)
  const [certs, setCerts] = useState<Certificate[]>([])
  const [expiring, setExpiring] = useState<Certificate[]>([])
  const [filter, setFilter] = useState<Filter>('')
  const [error, setError] = useState('')
  const [issued, setIssued] = useState<SignResponse | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const [h, list, exp] = await Promise.all([
        api.health(),
        api.certificates(filter),
        api.expiring(7),
      ])
      setHealth(h)
      setCerts(list)
      setExpiring(exp)
      setError('')
    } catch (e) {
      setError((e as Error).message)
    }
  }, [filter])

  useEffect(() => {
    void refresh()
    const t = setInterval(refresh, 30000)
    return () => clearInterval(t)
  }, [refresh])

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
      await refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="app">
      <header>
        <h1>🛳️🔐 CertQuay <span className="sub">证书码头</span></h1>
        <div className="health">
          <span className={`dot ${health?.ca === 'ok' ? 'ok' : 'bad'}`} />
          CA {health?.ca ?? '…'} · server {health?.server ?? '…'}
          <a href={api.rootsUrl} className="roots-link">下载信任根</a>
        </div>
      </header>

      {error && <div className="banner error">⚠️ {error}</div>}
      {expiring.length > 0 && (
        <div className="banner warn">
          ⏰ {expiring.length} 张证书将在 7 天内到期：
          {expiring.map(c => ` ${c.commonName}(${daysLeft(c.notAfter)}天)`).join('、')}
        </div>
      )}
      {issued && <IssuedPanel issued={issued} onClose={() => setIssued(null)} />}

      <main>
        <SignForm busy={busy} onIssued={setIssued} run={run} />

        <section className="card">
          <div className="card-head">
            <h2>证书台账</h2>
            <div className="filters">
              {(['', 'active', 'revoked', 'expired'] as Filter[]).map(f => (
                <button
                  key={f}
                  className={filter === f ? 'chip on' : 'chip'}
                  onClick={() => setFilter(f)}
                >
                  {f === '' ? '全部' : f === 'active' ? '有效' : f === 'revoked' ? '已吊销' : '已过期'}
                </button>
              ))}
              <button className="chip" onClick={() => void refresh()}>刷新</button>
            </div>
          </div>
          <table>
            <thead>
              <tr>
                <th>CN / SANs</th>
                <th>序列号</th>
                <th>到期</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {certs.length === 0 && (
                <tr><td colSpan={5} className="empty">暂无证书，先在左侧签发一张</td></tr>
              )}
              {certs.map(c => (
                <CertRow key={c.id} cert={c} busy={busy} run={run} />
              ))}
            </tbody>
          </table>
        </section>
      </main>
      <footer>基于 step-ca · 私钥仅签发时下发一次，服务端不保存</footer>
    </div>
  )
}

function SignForm({ busy, onIssued, run }: {
  busy: boolean
  onIssued: (r: SignResponse) => void
  run: (fn: () => Promise<unknown>) => Promise<void>
}) {
  const [cn, setCn] = useState('')
  const [sans, setSans] = useState('')
  const [duration, setDuration] = useState('24h')

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const sanList = sans.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)
    void run(async () => {
      const resp = await api.sign({ commonName: cn.trim(), sans: sanList, duration })
      onIssued(resp)
      setCn('')
      setSans('')
    })
  }

  return (
    <section className="card sign">
      <h2>签发证书</h2>
      <form onSubmit={submit}>
        <label>
          Common Name *
          <input value={cn} onChange={e => setCn(e.target.value)} placeholder="如 svc-a.internal" required />
        </label>
        <label>
          SANs（逗号/空格分隔，支持 DNS / IP / email）
          <textarea value={sans} onChange={e => setSans(e.target.value)} rows={3}
            placeholder={'svc-a.internal, localhost, 127.0.0.1'} />
        </label>
        <label>
          有效期
          <select value={duration} onChange={e => setDuration(e.target.value)}>
            <option value="1h">1 小时</option>
            <option value="8h">8 小时</option>
            <option value="24h">24 小时（provisioner 默认上限）</option>
          </select>
        </label>
        <button className="primary" disabled={busy || !cn.trim()}>
          {busy ? '签发中…' : '🔏 签发'}
        </button>
      </form>
      <p className="hint">密钥对由服务端生成（ECDSA P-256），私钥仅随签发响应下发一次。</p>
    </section>
  )
}

function IssuedPanel({ issued, onClose }: { issued: SignResponse; onClose: () => void }) {
  const c = issued.certificate
  const [saved, setSaved] = useState(false)
  return (
    <div className="banner issued">
      <div>
        ✅ 已签发 <b>{c.commonName}</b>（序列号 {c.serial.slice(0, 12)}…）。
        <b>私钥仅此一次，请立即保存！</b>
      </div>
      <div className="actions">
        <button className="primary" onClick={() => {
          saveText(`${c.commonName}.key.pem`, issued.privateKey)
          saveText(`${c.commonName}.crt.pem`, c.certPem)
          saveText(`${c.commonName}-chain.crt.pem`, c.chainPem)
          setSaved(true)
        }}>
          ⬇️ 下载 私钥 + 证书 + 链
        </button>
        <button onClick={onClose}>{saved ? '关闭' : '我已保存，关闭'}</button>
      </div>
    </div>
  )
}

function CertRow({ cert: c, busy, run }: {
  cert: Certificate
  busy: boolean
  run: (fn: () => Promise<unknown>) => Promise<void>
}) {
  const days = daysLeft(c.notAfter)
  const renew = () => {
    const key = window.prompt(`续期 ${c.commonName}：请粘贴该证书对应的私钥 PEM（mTLS 续期需要）`)
    if (key?.trim()) void run(() => api.renew(c.id, key.trim()))
  }
  const revoke = () => {
    if (window.confirm(`确认吊销 ${c.commonName}？吊销后进入 CRL，不可恢复。`)) {
      void run(() => api.revoke(c.id, '用户通过 Web 吊销'))
    }
  }
  return (
    <tr>
      <td>
        <div className="cn">{c.commonName}</div>
        <div className="sans">{(c.sans ?? []).join(', ')}</div>
      </td>
      <td className="mono" title={c.serial}>{c.serial.slice(0, 10)}…</td>
      <td>
        <div>{new Date(c.notAfter).toLocaleString()}</div>
        {c.status === 'active' && (
          <div className={days <= 1 ? 'days urgent' : 'days'}>{days <= 0 ? '已到期' : `剩 ${days} 天`}</div>
        )}
      </td>
      <td><span className={`status ${c.status}`}>{
        c.status === 'active' ? '有效' : c.status === 'revoked' ? '已吊销' : '已过期'
      }</span></td>
      <td className="ops">
        <a href={api.downloadUrl(c.id)} title="下载证书">证书</a>
        <a href={api.downloadUrl(c.id, 'chain')} title="下载证书链">链</a>
        {c.status !== 'revoked' && (
          <>
            <button disabled={busy} onClick={renew}>续期</button>
            <button disabled={busy} className="danger" onClick={revoke}>吊销</button>
          </>
        )}
      </td>
    </tr>
  )
}