import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, daysLeft, saveText, certPurpose } from './api'
import { parseOpensslConf } from './opensslConf'
import type { Certificate, Health, ImportResponse, Project, ProjectRoot, RootInfo, SignResponse, TrustAnchor, VerifyResult } from './api'
import { I18nContext, detectLang, makeT, localizeServerMsg, formatDaysLeft, useI18n, LANG_KEY } from './i18n'
import type { Lang } from './i18n'
import './app.css'

type Filter = '' | 'active' | 'revoked' | 'expired'

// 侧栏卡片折叠状态记忆（localStorage）：'1' = 收起，缺省展开
const SIDE_KEY = 'certquay-side-collapsed'
function loadSideCollapsed(): Record<string, boolean> {
  try { return JSON.parse(localStorage.getItem(SIDE_KEY) ?? '{}') } catch { return {} }
}

// CollapsibleCard 左侧表单卡片：点击标题行收起/展开，内容保持挂载（不丢已填表单）
// 传 open/onToggle 时为受控模式（如信任根卡片：台账根名跳转需从外部展开）
function CollapsibleCard({ id, title, children, open: openProp, onToggle }: {
  id: string; title: string; children: React.ReactNode
  open?: boolean; onToggle?: () => void
}) {
  const { t } = useI18n()
  const [openState, setOpen] = useState(() => loadSideCollapsed()[id] !== true)
  const open = openProp ?? openState
  const toggle = () => {
    if (onToggle) { onToggle(); return }
    const next = !open
    const m = loadSideCollapsed()
    m[id] = !next
    localStorage.setItem(SIDE_KEY, JSON.stringify(m))
    setOpen(next)
  }
  return (
    <section className={open ? 'card sign' : 'card sign collapsed'}>
      <h2
        className="collapse-head"
        onClick={toggle}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        title={open ? t('折叠') : t('展开')}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle() } }}
      >
        <span className="collapse-caret">{open ? '▾' : '▸'}</span>
        {title}
        <span className="collapse-hint">{open ? '➖' : '➕'}</span>
      </h2>
      <div className="collapse-body">{children}</div>
    </section>
  )
}

export default function App() {
  const [lang, setLang] = useState<Lang>(detectLang)
  const t = useMemo(() => makeT(lang), [lang])
  const i18n = useMemo(() => ({ lang, t }), [lang, t])
  const [health, setHealth] = useState<Health | null>(null)
  const [certs, setCerts] = useState<Certificate[]>([])
  const [expiring, setExpiring] = useState<Certificate[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [projFilter, setProjFilter] = useState(0) // 0 = 全部项目
  const [showProjects, setShowProjects] = useState(false)
  const [showRoots, setShowRoots] = useState(() => loadSideCollapsed().roots !== true) // 侧栏信任根卡片开合
  const [anchors, setAnchors] = useState<TrustAnchor[]>([])
  const [projRoots, setProjRoots] = useState<Record<number, ProjectRoot[]>>({}) // 项目关联的信任根（组内以链接展示）
  const [focusRoot, setFocusRoot] = useState<{ fp: string; n: number } | null>(null) // 跳转定位到面板内某根卡片
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set()) // 折叠的项目分组
  const [filter, setFilter] = useState<Filter>('')
  const [error, setError] = useState('')
  const [issued, setIssued] = useState<SignResponse | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    localStorage.setItem(LANG_KEY, lang)
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
    document.title = t('CertQuay · 证书码头')
  }, [lang, t])

  const refresh = useCallback(async () => {
    try {
      // 先拿项目列表，再并行拉其余数据 + 各项目信任根，
      // 最后一次性提交全部 state：避免台账先渲染旧证书、根行/去重晚一帧插进来的闪动
      const ps = await api.projects()
      const [h, list, exp, as, rootLists] = await Promise.all([
        api.health(),
        api.certificates(filter, projFilter),
        api.expiring(7),
        api.anchors(),
        // 单个项目的根查询失败按空处理，不阻断台账展示
        Promise.all(ps.map(p => api.projectRoots(p.id).catch(() => [] as ProjectRoot[]))),
      ])
      setHealth(h)
      setCerts(list)
      setExpiring(exp)
      setProjects(ps)
      setAnchors(as)
      setProjRoots(Object.fromEntries(ps.map((p, i) => [p.id, rootLists[i]])))
      setError('')
    } catch (e) {
      setError((e as Error).message)
    }
  }, [filter, projFilter])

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

  const filterLabel = (f: Filter) =>
    f === '' ? t('全部') : f === 'active' ? t('有效') : f === 'revoked' ? t('已吊销') : t('已过期')
  const filterIcon = (f: Filter) =>
    f === '' ? t('全部') : f === 'active' ? '✅' : f === 'revoked' ? '⛔' : '⏰'

  // 项目过滤下拉里选中的项目被删后回退到全部
  useEffect(() => {
    if (projFilter > 0 && projects.length > 0 && !projects.some(p => p.id === projFilter)) {
      setProjFilter(0)
    }
  }, [projects, projFilter])

  // 多项目且未按单项目筛选时，台账按项目分组显示（可折叠）
  const grouped = projFilter === 0 && projects.length > 1
  // 已以信任根行展示的证书（同项目同指纹）不再重复显示普通证书行
  const rootFps = useMemo(() => {
    const m: Record<number, Set<string>> = {}
    for (const [pid, rs] of Object.entries(projRoots)) {
      m[Number(pid)] = new Set(rs.filter(r => !r.missing).map(r => r.fingerprint))
    }
    return m
  }, [projRoots])
  const ledgerCerts = useMemo(() =>
    certs.filter(c => !rootFps[c.projectId]?.has(c.fingerprint)),
    [certs, rootFps])
  const groups = useMemo(() => {
    const gs = projects
      .map(p => ({ project: p, certs: ledgerCerts.filter(c => c.projectId === p.id) }))
      .filter(g => g.certs.length > 0 || (projRoots[g.project.id]?.length ?? 0) > 0)
    const known = new Set(projects.map(p => p.id))
    const orphans = ledgerCerts.filter(c => !known.has(c.projectId))
    if (orphans.length > 0) {
      gs.push({ project: { id: 0, name: t('未分组'), provisioner: '', description: '', createdAt: '' }, certs: orphans })
    }
    return gs
  }, [projects, ledgerCerts, projRoots, t])
  const toggleGroup = (id: number) => {
    setCollapsed(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // 侧栏信任根卡片开合（与签发/导入卡片一样记忆到 localStorage）
  // 注意：副作用不能写在 setState updater 里（StrictMode 双调用会翻转两次）
  const setRootsOpen = (next: boolean) => {
    setShowRoots(next)
    const m = loadSideCollapsed()
    m.roots = !next
    localStorage.setItem(SIDE_KEY, JSON.stringify(m))
  }
  const toggleRoots = () => setRootsOpen(!showRoots)

  // 台账根链接 → 展开侧栏 🛡️ 卡片并滚动/高亮对应根卡片
  const jumpToRoot = (fp: string) => {
    setRootsOpen(true)
    setFocusRoot(prev => ({ fp, n: (prev?.n ?? 0) + 1 }))
  }

  // 平铺模式（单项目或按项目筛选）下也展示该项目的信任根行
  const flatRoots = grouped ? []
    : projFilter > 0 ? (projRoots[projFilter] ?? [])
    : projects.length === 1 ? (projRoots[projects[0].id] ?? []) : []

  return (
    <I18nContext.Provider value={i18n}>
    <div className="app">
      <header>
        <h1>🛳️🔐 CertQuay <span className="sub">{t('证书码头')}</span></h1>
        <div className="health">
          <span className={`dot ${health?.ca === 'ok' ? 'ok' : 'bad'}`} />
          CA {health?.ca ?? '…'} · server {health?.server ?? '…'}
          <button
            className="chip lang-toggle"
            onClick={() => setLang(l => (l === 'zh' ? 'en' : 'zh'))}
            title={lang === 'zh' ? 'Switch to English' : '切换为中文'}
          >{lang === 'zh' ? 'EN' : '中文'}</button>
        </div>
      </header>

      {error && <div className="banner error">⚠️ {localizeServerMsg(error, lang)}</div>}
      {expiring.length > 0 && (
        <div className="banner warn">
          {t('⏰ {n} 张证书将在 7 天内到期：', { n: expiring.length })}
          {expiring.map(c => ' ' + t('{cn}({d}天)', { cn: c.commonName, d: daysLeft(c.notAfter) })).join(lang === 'zh' ? '、' : ', ')}
        </div>
      )}
      {issued && <IssuedPanel issued={issued} onClose={() => setIssued(null)} />}
      {showProjects && (
        <ProjectsPanel
          projects={projects}
          certs={certs}
          busy={busy}
          run={run}
          onClose={() => setShowProjects(false)}
        />
      )}
      <main>
        <div className="side">
          <RootsPanel anchors={anchors} certs={certs} projects={projects} projRoots={projRoots} focus={focusRoot}
            busy={busy} run={run} open={showRoots} onToggle={toggleRoots} />
          <SignForm busy={busy} onIssued={setIssued} run={run} vaultOn={health?.keyVault === true} projects={projects} />
          <ImportForm busy={busy} run={run} projects={projects} />
        </div>

        <section className="card">
          <div className="card-head">
            <h2>📒 {t('证书台账')}</h2>
            <div className="filters">
              <select
                className="proj-filter"
                value={projFilter}
                onChange={e => setProjFilter(Number(e.target.value))}
                title={t('按项目筛选台账')}
              >
                <option value={0}>{t('全部项目')}</option>
                {projects.map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
              <button className="chip" onClick={() => setShowProjects(v => !v)}>{t('🗂️ 项目')}</button>
              {(['', 'active', 'revoked', 'expired'] as Filter[]).map(f => (
                <button
                  key={f}
                  className={filter === f ? 'chip on' : 'chip'}
                  onClick={() => setFilter(f)}
                  title={filterLabel(f)}
                  aria-label={filterLabel(f)}
                >
                  {filterIcon(f)}
                </button>
              ))}
              <button className="chip" onClick={() => void refresh()} title={t('刷新')} aria-label={t('刷新')}>🔄</button>
            </div>
          </div>
          <table>
            <thead>
              <tr>
                <th>CN / SANs</th>
                <th>{t('序列号')}</th>
                <th>{t('到期')}</th>
                <th>{t('状态')}</th>
                <th>{t('操作')}</th>
              </tr>
            </thead>
            <tbody>
              {ledgerCerts.length === 0 && flatRoots.length === 0 && (
                <tr><td colSpan={5} className="empty">{t('暂无证书，先在左侧签发一张')}</td></tr>
              )}
              {grouped ? groups.map(g => (
                <GroupRows
                  key={g.project.id}
                  project={g.project}
                  certs={g.certs}
                  collapsed={collapsed.has(g.project.id)}
                  onToggle={() => toggleGroup(g.project.id)}
                  busy={busy}
                  run={run}
                  projects={projects}
                  anchors={anchors}
                  roots={projRoots[g.project.id] ?? []}
                  onRootClick={jumpToRoot}
                />
              )) : (
                <>
                  {flatRoots.map(r => {
                    const pid = projFilter > 0 ? projFilter : projects[0].id
                    return (
                      <ProjectRootRow key={r.fingerprint} root={r} projectId={pid}
                        projectName={projects.find(p => p.id === pid)?.name ?? `#${pid}`}
                        busy={busy} run={run} onRootClick={jumpToRoot} />
                    )
                  })}
                  {ledgerCerts.map(c => (
                    <CertRow key={c.id} cert={c} busy={busy} run={run} projects={projects} anchors={anchors} />
                  ))}
                </>
              )}
            </tbody>
          </table>
          <p className="hint">{t('💡 点击证书行可展开查看详细信息（Subject / 指纹 / 算法 / PEM）')}</p>
        </section>
      </main>
      <footer>{t('基于 step-ca · ')}{health?.keyVault
        ? t('私钥可选 AES-256-GCM 加密托管，未托管的私钥仅下发一次')
        : t('私钥仅签发时下发一次，服务端不保存')}</footer>
    </div>
    </I18nContext.Provider>
  )
}

function SignForm({ busy, onIssued, run, vaultOn, projects }: {
  busy: boolean
  onIssued: (r: SignResponse) => void
  run: (fn: () => Promise<unknown>) => Promise<void>
  vaultOn: boolean
  projects: Project[]
}) {
  const { t, lang } = useI18n()
  const [cn, setCn] = useState('')
  const [org, setOrg] = useState('')
  const [ou, setOu] = useState('')
  const [sans, setSans] = useState('')
  const [duration, setDuration] = useState('24h')
  const [purpose, setPurpose] = useState('both')
  const [notBefore, setNotBefore] = useState('')
  const [escrow, setEscrow] = useState(true)
  const [projectId, setProjectId] = useState(0)
  const [confMsg, setConfMsg] = useState('')
  const [confErr, setConfErr] = useState('')
  const confRef = useRef<HTMLInputElement>(null)

  // 从 OpenSSL req 配置（san.conf）一键填充：CN / O / OU / SANs / 用途
  const loadConf = async (f: File) => {
    setConfMsg('')
    setConfErr('')
    try {
      if (f.size > 256 * 1024) throw new Error(t('配置文件超过 256KB'))
      const r = parseOpensslConf(await f.text())
      if (r.commonName !== undefined) setCn(r.commonName)
      if (r.organization !== undefined) setOrg(r.organization)
      if (r.organizationalUnit !== undefined) setOu(r.organizationalUnit)
      if (r.sans?.length) setSans(r.sans.join(', '))
      if (r.purpose) setPurpose(r.purpose)
      const sep = lang === 'zh' ? '；' : '; '
      const warn = r.warnings.length ? sep + r.warnings.map(w => t(w, r.warningVars)).join(sep) : ''
      setConfMsg(t('✅ 已导入 {name}：{fields}{warn}', { name: f.name, fields: r.filled.join(lang === 'zh' ? '、' : ', '), warn }))
    } catch (err) {
      setConfErr(t('⚠️ 配置导入失败：{msg}', { msg: err instanceof Error ? err.message : String(err) }))
    }
    if (confRef.current) confRef.current.value = '' // 允许重选同一文件
  }

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const sanList = sans.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)
    void run(async () => {
      const resp = await api.sign({
        commonName: cn.trim(), sans: sanList, duration, escrowKey: escrow,
        projectId: projectId || undefined,
        purpose: purpose === 'both' ? undefined : purpose,
        notBefore: notBefore ? new Date(notBefore).toISOString() : undefined,
        organization: org.trim() || undefined,
        organizationalUnit: ou.trim() || undefined,
      })
      onIssued(resp)
      setCn('')
      setSans('')
      setNotBefore('')
    })
  }

  return (
    <CollapsibleCard id="sign" title={`🔏 ${t('签发证书')}`}>
      <div className="conf-import">
        <button type="button" onClick={() => confRef.current?.click()}>
          {t('📄 从 OpenSSL 配置导入（san.conf）')}
        </button>
        <input ref={confRef} type="file" accept=".conf,.cnf,.ini,.txt" hidden
          onChange={e => { const f = e.target.files?.[0]; if (f) void loadConf(f) }} />
        {confMsg && <p className="hint conf-ok">{confMsg}</p>}
        {confErr && <p className="hint conf-err">{confErr}</p>}
      </div>
      <form onSubmit={submit}>
        <label>
          Common Name *
          <input value={cn} onChange={e => setCn(e.target.value)} placeholder={t('如 svc-a.internal')} required />
        </label>
        <div className="field-pair">
          <label>
            {t('组织 O（可选）')}
            <input value={org} onChange={e => setOrg(e.target.value)} placeholder="ANNAX" />
          </label>
          <label>
            {t('部门 OU（可选）')}
            <input value={ou} onChange={e => setOu(e.target.value)} placeholder="Server / Client" />
          </label>
        </div>
        <label>
          {t('SANs（逗号/空格分隔，支持 DNS / IP / email）')}
          <textarea value={sans} onChange={e => setSans(e.target.value)} rows={3}
            placeholder={'svc-a.internal, localhost, 127.0.0.1'} />
        </label>
        <label>
          {t('有效期')}
          <select value={duration} onChange={e => setDuration(e.target.value)}>
            <option value="1h">{t('1 小时')}</option>
            <option value="8h">{t('8 小时')}</option>
            <option value="24h">{t('24 小时')}</option>
            <option value="168h">{t('7 天')}</option>
            <option value="2160h">{t('3 个月（90 天）')}</option>
            <option value="8760h">{t('1 年（365 天）')}</option>
            <option value="87600h">{t('10 年')}</option>
            <option value="867240h">{t('99 年（上限）')}</option>
          </select>
        </label>
        <label>
          {t('用途')}
          <select value={purpose} onChange={e => setPurpose(e.target.value)}>
            <option value="both">{t('通用（服务端 + 客户端）')}</option>
            <option value="server">{t('服务端（serverAuth）')}</option>
            <option value="client">{t('客户端（clientAuth）')}</option>
          </select>
        </label>
        <label>
          {t('生效时间（可选，缺省立即生效；可回溯过去）')}
          <input type="datetime-local" value={notBefore} onChange={e => setNotBefore(e.target.value)} />
        </label>
        {projects.length > 1 && (
          <label>
            {t('归属项目')}
            <select value={projectId} onChange={e => setProjectId(Number(e.target.value))}>
              {projects.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </label>
        )}
        {vaultOn && (
          <label className="check">
            <input type="checkbox" checked={escrow} onChange={e => setEscrow(e.target.checked)} />
            {t('🔐 加密托管私钥（可随时下载 / 免上传续期）')}
          </label>
        )}
        <button className="primary" disabled={busy || !cn.trim()}>
          {busy ? t('签发中…') : t('🔏 签发')}
        </button>
      </form>
      <p className="hint">{t('密钥对由服务端生成（ECDSA P-256）。')}
        {t('用途需 CA 已应用 deploy/apply-ca-template.sh；未应用时一律签双用途。')}
        {vaultOn
          ? t('托管时私钥用主密钥 AES-256-GCM 加密后入库；取消勾选则仅下发一次。')
          : t('私钥仅随签发响应下发一次，服务端不保存。')}</p>
    </CollapsibleCard>
  )
}

function ImportForm({ busy, run, projects }: {
  busy: boolean
  run: (fn: () => Promise<unknown>) => Promise<void>
  projects: Project[]
}) {
  const { t, lang } = useI18n()
  const sep = lang === 'zh' ? '、' : ', '
  const [pem, setPem] = useState('')
  const [chain, setChain] = useState('')
  const [projectId, setProjectId] = useState(0)
  const [result, setResult] = useState<ImportResponse | null>(null)
  const [files, setFiles] = useState<string[]>([])
  const [fileErr, setFileErr] = useState('')
  const [dragging, setDragging] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  // 文件内容统一转 PEM 风格文本再拼进输入框：
  // 文本（PEM）直接用；二进制（DER 证书 / DER PKCS#7）转 base64 包成 PEM 块交给后端解析
  const addFiles = async (list: FileList | File[]) => {
    setFileErr('')
    const names: string[] = []
    const certParts: string[] = []
    const chainParts: string[] = []
    for (const f of Array.from(list)) {
      if (f.size > 1024 * 1024) {
        setFileErr(t('{name} 超过 1MB，已跳过', { name: f.name }))
        continue
      }
      const buf = new Uint8Array(await f.arrayBuffer())
      const isBinary = buf.some(b => b === 0)
      let text: string
      if (isBinary) {
        let bin = ''
        buf.forEach(b => { bin += String.fromCharCode(b) })
        const b64 = btoa(bin).replace(/(.{64})/g, '$1\n')
        // DER 可能是裸证书或 PKCS#7（signedData），按内容 OID 探测后包成对应 PEM 块
        const isPkcs7 = looksLikePkcs7(buf)
        text = `-----BEGIN ${isPkcs7 ? 'PKCS7' : 'CERTIFICATE'}-----\n${b64}\n-----END ${isPkcs7 ? 'PKCS7' : 'CERTIFICATE'}-----\n`
      } else {
        text = new TextDecoder().decode(buf)
        if (!text.includes('-----BEGIN')) {
          setFileErr(t('{name} 不是 PEM 文本也不是可识别的二进制证书，已跳过', { name: f.name }))
          continue
        }
        if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
          setFileErr(t('⚠️ {name} 含私钥：导入只提取证书，私钥不会随导入入库；如需托管，导入后在台账行点「托管私钥」上传', { name: f.name }))
        }
      }
      // ca / root / chain / bundle 命名的文件归入链输入，其余归入证书输入；
      // .p7b/.p7c 是证书包（常装叶子证书），归入证书输入
      if (/\.(p7b|p7c)$/i.test(f.name)) certParts.push(text)
      else if (/ca|root|chain|bundle/i.test(f.name)) chainParts.push(text)
      else certParts.push(text)
      names.push(f.name)
    }
    if (certParts.length) setPem(v => (v.trim() ? v.trim() + '\n' : '') + certParts.join('\n'))
    if (chainParts.length) setChain(v => (v.trim() ? v.trim() + '\n' : '') + chainParts.join('\n'))
    if (names.length) setFiles(v => [...v, ...names])
  }

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    void run(async () => {
      const resp = await api.importCerts({
        certPem: pem.trim(),
        chainPem: chain.trim() || undefined,
        projectId: projectId || undefined,
      })
      setResult(resp)
      setPem('')
      setChain('')
      setFiles([])
    })
  }

  return (
    <CollapsibleCard id="import" title={`📥 ${t('导入外部证书')}`}>
      <form onSubmit={submit}>
        <div
          className={dragging ? 'dropzone dragging' : 'dropzone'}
          onClick={() => fileRef.current?.click()}
          onDragOver={e => { e.preventDefault(); setDragging(true) }}
          onDragLeave={() => setDragging(false)}
          onDrop={e => {
            e.preventDefault()
            setDragging(false)
            void addFiles(e.dataTransfer.files)
          }}
        >
          {t('📂 点击选择或拖入文件（.crt / .cer / .der / .pem / .p7b，可多选）')}
          <input
            ref={fileRef} type="file" multiple hidden
            accept=".crt,.cer,.der,.pem,.p7b,.p7c,.key,.txt,application/x-pem-file,application/x-x509-ca-cert,application/pkix-cert"
            onChange={e => {
              if (e.target.files?.length) void addFiles(e.target.files)
              e.target.value = ''
            }}
          />
        </div>
        {files.length > 0 && (
          <div className="file-list">
            {files.map((n, i) => <span key={i} className="tag external">{n}</span>)}
            <button type="button" onClick={() => { setFiles([]); setPem(''); setChain('') }}>{t('清空')}</button>
          </div>
        )}
        {fileErr && <p className="skip file-warn">{fileErr}</p>}
        <label>
          {t('证书内容 *（文件自动填入，也可粘贴多张 PEM）')}
          <textarea value={pem} onChange={e => setPem(e.target.value)} rows={5}
            placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----'} required />
        </label>
        <label>
          {t('链 / 信任根（可选，文件名含 ca/root/chain 自动归入此处）')}
          <textarea value={chain} onChange={e => setChain(e.target.value)} rows={3}
            placeholder={'-----BEGIN CERTIFICATE-----\n…'} />
        </label>
        {projects.length > 1 && (
          <label>
            {t('归属项目')}
            <select value={projectId} onChange={e => setProjectId(Number(e.target.value))}>
              {projects.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </label>
        )}
        <button className="primary" disabled={busy || !pem.trim()}>
          {busy ? t('导入中…') : t('📥 导入台账')}
        </button>
      </form>
      {result && (
        <div className="import-result">
          {result.imported.length > 0 && (
            <p className="ok">{t('✅ 已导入 {n} 张：{list}', { n: result.imported.length, list: result.imported.map(c => c.commonName).join(sep) })}</p>
          )}
          {result.skipped.length > 0 && (
            <p className="skip">{t('⚠️ 跳过 {n} 张：{list}', {
              n: result.skipped.length,
              list: result.skipped.map(s => t('{cn}（{reason}）', { cn: s.commonName, reason: localizeServerMsg(s.reason, lang) })).join(sep),
            })}</p>
          )}
          {(result.anchorsAdded?.length ?? 0) > 0 && (
            <p className="ok">{t('⚓ 已自动登记信任锚：{list}（存量证书已重新校验）', { list: result.anchorsAdded!.join(sep) })}</p>
          )}
          {(result.rootsLinked?.length ?? 0) > 0 && (
            <p className="ok">{t('🛡️ 已自动关联信任根到项目：{list}', { list: result.rootsLinked!.join(sep) })}</p>
          )}
        </div>
      )}
      <p className="hint">{t('仅纳管台账（列表 / 到期提醒 / 下载）。外部证书非本 CA 签发，不能续期或吊销。 导入只提取证书，')}
        <b>{t('私钥不随导入入库')}</b>{t('；需要保管时导入后在台账行点「托管私钥」单独上传（加密存储）。')}</p>
      <p className="hint">{t('💡 导入内容中的自签根 CA 会自动登记为信任锚，并关联到归属项目（🛡️ 信任根面板查看）；本 CA 根在签发时自动关联。')}</p>
    </CollapsibleCard>
  )
}

// looksLikePkcs7 粗判 DER 是否为 PKCS#7 SignedData：
// SEQUENCE { OID 1.2.840.113549.1.7.2 (signedData) … }，OID 字节 06 09 2A 86 48 86 F7 0D 01 07 02
function looksLikePkcs7(buf: Uint8Array): boolean {
  const oid = [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02]
  const head = buf.subarray(0, 32)
  outer: for (let i = 0; i <= head.length - oid.length; i++) {
    for (let j = 0; j < oid.length; j++) {
      if (head[i + j] !== oid[j]) continue outer
    }
    return true
  }
  return false
}

function IssuedPanel({ issued, onClose }: { issued: SignResponse; onClose: () => void }) {
  const { t } = useI18n()
  const c = issued.certificate
  const [saved, setSaved] = useState(false)
  return (
    <div className="banner issued">
      <button className="banner-close" onClick={onClose} title={t('关闭')} aria-label={t('关闭')}>✖</button>
      <div>
        {t('✅ 已签发 ')}<b>{c.commonName}</b>{t('（序列号 {serial}…）。', { serial: c.serial.slice(0, 12) })}
        {c.keyEscrowed
          ? <>{t('私钥已 🔐 加密托管，可随时在台账行下载；本次响应也请妥善保存。')}</>
          : <b>{t('私钥仅此一次，请立即保存！')}</b>}
      </div>
      <div className="actions">
        <button className="primary" onClick={() => {
          saveText(`${c.commonName}.key.pem`, issued.privateKey)
          saveText(`${c.commonName}.crt.pem`, c.certPem)
          saveText(`${c.commonName}-chain.crt.pem`, c.chainPem)
          setSaved(true)
        }}>
          {t('⬇️ 下载 私钥 + 证书 + 链')}
        </button>
        <button onClick={onClose}>{saved ? t('关闭') : t('我已保存，关闭')}</button>
      </div>
    </div>
  )
}

// ProjectsPanel 项目管理：新建 / 重命名 / 删除（非空项目需先迁移证书）。
function ProjectsPanel({ projects, certs, busy, run, onClose }: {
  projects: Project[]
  certs: Certificate[]
  busy: boolean
  run: (fn: () => Promise<unknown>) => Promise<void>
  onClose: () => void
}) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [desc, setDesc] = useState('')
  const countOf = (id: number) => certs.filter(c => c.projectId === id).length

  const create = (e: React.FormEvent) => {
    e.preventDefault()
    void run(async () => {
      await api.createProject(name.trim(), desc.trim())
      setName('')
      setDesc('')
    })
  }
  const rename = (p: Project) => {
    const next = window.prompt(t('重命名项目 {name}：', { name: p.name }), p.name)
    if (next?.trim() && next.trim() !== p.name) {
      void run(() => api.updateProject(p.id, next.trim(), p.description))
    }
  }
  const del = (p: Project) => {
    if (window.confirm(t('删除项目 {name}？仅删除分组，不影响证书。', { name: p.name }))) {
      void run(() => api.deleteProject(p.id))
    }
  }
  return (
    <div className="banner projects">
      <div className="projects-head">
        <b>{t('🗂️ 项目管理')}</b>
        <button onClick={onClose}>{t('关闭')}</button>
      </div>
      <ul className="project-list">
        {projects.map(p => (
          <li key={p.id}>
            <span className="project-name">{p.name}</span>
            <span className="project-count">{t('{n} 张证书', { n: countOf(p.id) })}</span>
            {p.description && <span className="project-desc">{p.description}</span>}
            <span className="project-ops">
              <button disabled={busy} onClick={() => rename(p)}>{t('重命名')}</button>
              {p.name !== 'default' && (
                <button disabled={busy || countOf(p.id) > 0} className="danger ghost"
                  title={countOf(p.id) > 0 ? t('项目下还有证书，请先移动到其他项目或取消纳管') : t('删除空项目')}
                  onClick={() => del(p)}>{t('删除')}</button>
              )}
            </span>
          </li>
        ))}
      </ul>
      <form className="project-create" onSubmit={create}>
        <input value={name} onChange={e => setName(e.target.value)} placeholder={t('新项目名，如 支付网关')} required />
        <input value={desc} onChange={e => setDesc(e.target.value)} placeholder={t('描述（可选）')} />
        <button className="primary" disabled={busy || !name.trim()}>{t('➕ 新建项目')}</button>
      </form>
      <p className="hint">{t('💡 项目仅是台账分组：签发/导入时选归属项目，台账行可「移动」改属；所有项目目前共用同一个 CA provisioner 签发。')}</p>
    </div>
  )
}

// 项目分组：标题行（点击折叠/展开）+ 组内信任根行（青色区分，只读引用）+ 证书行。
// 根行与 🛡️ 面板保持一致的信息展示，点根名可跳转定位到面板对应卡片。
function GroupRows({ project: p, certs, roots, collapsed, onToggle, busy, run, projects, anchors, onRootClick }: {
  project: Project
  certs: Certificate[]
  roots: ProjectRoot[]
  collapsed: boolean
  onToggle: () => void
  busy: boolean
  run: (fn: () => Promise<unknown>) => Promise<void>
  projects: Project[]
  anchors: TrustAnchor[]
  onRootClick: (fp: string) => void
}) {
  const { t } = useI18n()
  return (
    <>
      <tr className={collapsed ? 'group-row collapsed' : 'group-row'} onClick={onToggle} title={t('点击折叠/展开该项目')}>
        <td colSpan={5}>
          <span className="caret group-caret">{collapsed ? '▸' : '▾'}</span>
          <span className="group-name">🗂️ {p.name}</span>
          <span className="group-count">{t('{n} 张证书', { n: certs.length })}</span>
          {roots.length > 0 && <span className="group-count root-count">{t('{n} 个信任根', { n: roots.length })}</span>}
          {p.description && <span className="group-desc">{p.description}</span>}
          <span className="group-toggle-hint" title={collapsed ? t('展开') : t('折叠')} aria-label={collapsed ? t('展开') : t('折叠')}>{collapsed ? '➕' : '➖'}</span>
        </td>
      </tr>
      {!collapsed && roots.map((r, i) => (
        <ProjectRootRow key={r.fingerprint} root={r} projectId={p.id} projectName={p.name} busy={busy} run={run}
          onRootClick={onRootClick} grouped lastInGroup={certs.length === 0 && i === roots.length - 1} />
      ))}
      {!collapsed && certs.map((c, i) => (
        <CertRow key={c.id} cert={c} busy={busy} run={run} projects={projects} anchors={anchors} hideProjectTag grouped lastInGroup={i === certs.length - 1} />
      ))}
    </>
  )
}

// 项目信任根行：与 🛡️ 面板同源的只读引用（不复制 PEM），青色色调区分于普通证书行。
// 展开详情与证书行 CertDetail 对齐（Subject/O/OU/签发方/序列号/类型/SANs/时间 + PEM 操作）。
// 操作：下载 PEM + 解除关联；点根名跳转面板；missing 时显示 ⚠️ 供清理孤儿引用。
function ProjectRootRow({ root: r, projectId, projectName, busy, run, onRootClick, grouped = false, lastInGroup = false }: {
  root: ProjectRoot
  projectId: number
  projectName: string
  busy: boolean
  run: (fn: () => Promise<unknown>) => Promise<void>
  onRootClick: (fp: string) => void
  grouped?: boolean
  lastInGroup?: boolean
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [showPem, setShowPem] = useState(false)
  const expired = !r.missing && new Date(r.notAfter).getTime() < Date.now()
  const days = r.missing ? 0 : daysLeft(r.notAfter)
  const unlink = () => {
    const msg = r.missing
      ? t('解除与项目的关联？该根已不在信任根列表中（清理孤儿引用）。')
      : t('解除与项目的关联？仅移除引用，不删除信任根本身。')
    if (window.confirm(msg)) void run(() => api.unlinkProjectRoot(projectId, r.fingerprint))
  }
  const rowCls = ['row', 'root-row', open ? 'open' : '', grouped ? 'grouped' : '', grouped && lastInGroup ? 'group-end' : ''].filter(Boolean).join(' ')
  return (
    <>
    <tr className={rowCls} onClick={() => { if (!r.missing) setOpen(v => !v) }}>
      <td>
        <div className="cn">
          <span className="caret">{r.missing ? '' : open ? '▾' : '▸'}</span>
          <a href="#" className="root-name-link"
            title={r.missing ? t('对应的信任锚已被删除，去 🛡️ 面板清理关联') : t('在 🛡️ 信任根面板中查看该根')}
            onClick={e => { e.preventDefault(); e.stopPropagation(); onRootClick(r.fingerprint) }}>
            ⚓ {r.missing ? r.fingerprint.slice(0, 16) + '…' : (r.commonName || r.name)}
          </a>
          <span className="tag anchor">{t('信任根')}</span>
          {r.missing
            ? <span className="tag external">⚠️ {t('信任根已删除')}</span>
            : <span className="tag ca">{r.source === 'ca' ? t('本 CA 根') : t('信任锚')}</span>}
        </div>
        <div className="sans mono">{r.fingerprint}</div>
      </td>
      <td className="mono" title={r.serial}>{r.missing || !r.serial ? '—' : `${r.serial.slice(0, 10)}…`}</td>
      <td>
        {r.missing ? '—' : (
          <>
            <div>{new Date(r.notAfter).toLocaleString()}</div>
            {!expired && <div className={days <= 1 ? 'days urgent' : 'days'} title={t('剩 {n} 天', { n: days })}>{formatDaysLeft(days, t)}</div>}
          </>
        )}
      </td>
      <td><span className={`status ${r.missing ? 'revoked' : expired ? 'expired' : 'active'}`}
        title={r.missing ? t('信任根已删除') : expired ? t('已过期') : t('有效')}
        aria-label={r.missing ? t('信任根已删除') : expired ? t('已过期') : t('有效')}
      >{r.missing ? '⚠️' : expired ? '⏰' : '✅'}</span></td>
      <td className="ops" onClick={e => e.stopPropagation()}>
        {!r.missing && (
          <button onClick={() => saveText(`${r.commonName || r.name || 'root'}.pem`, r.certPem)}>{t('下载 PEM')}</button>
        )}
        <button disabled={busy} className="danger ghost" onClick={unlink}
          title={t('仅解除项目引用，不删除信任根')}>{t('解除关联')}</button>
      </td>
    </tr>
    {open && !r.missing && (
      <tr className={grouped ? 'detail-row grouped root-detail' : 'detail-row root-detail'}>
        <td colSpan={5}>
          <div className="cert-detail">
            <div className="detail-grid">
              <div className="detail-item"><span className="detail-label">Subject</span><span className="detail-value mono">{r.subject || `CN=${r.commonName}`}</span></div>
              {(r.organization ?? []).length > 0 && <div className="detail-item"><span className="detail-label">{t('组织 O')}</span><span className="detail-value mono">{(r.organization ?? []).join(', ')}</span></div>}
              {(r.organizationalUnit ?? []).length > 0 && <div className="detail-item"><span className="detail-label">{t('部门 OU')}</span><span className="detail-value mono">{(r.organizationalUnit ?? []).join(', ')}</span></div>}
              <div className="detail-item"><span className="detail-label">{t('归属项目')}</span><span className="detail-value">{projectName}</span></div>
              <div className="detail-item"><span className="detail-label">{t('签发方')}</span><span className="detail-value mono">{r.issuer || '—'}</span></div>
              <div className="detail-item"><span className="detail-label">{t('序列号')}</span><span className="detail-value mono">{r.serial || '—'}</span></div>
              <div className="detail-item"><span className="detail-label">{t('SHA256 指纹')}</span><span className="detail-value mono fingerprint">{r.fingerprint}</span></div>
              <div className="detail-item"><span className="detail-label">{t('公钥算法')}</span><span className="detail-value">{r.keyAlgorithm || '—'}</span></div>
              <div className="detail-item"><span className="detail-label">{t('类型')}</span><span className="detail-value">{r.selfSigned ? t('根（自签）') : r.isCA ? t('中间 CA') : t('CA 证书')}</span></div>
              {!r.selfSigned && certPurpose(r.certPem) && <div className="detail-item"><span className="detail-label">{t('用途')}</span><span className="detail-value">{{
                server: t('服务端（serverAuth）'),
                client: t('客户端（clientAuth）'),
                both: t('通用（服务端 + 客户端）'),
              }[certPurpose(r.certPem) as 'server' | 'client' | 'both']}</span></div>}
              <div className="detail-item"><span className="detail-label">{t('信任锚')}</span><span className="detail-value anchor-value">⚓ {r.source === 'ca' ? t('本 CA 根') : (r.commonName || r.name)}</span></div>
              <div className="detail-item"><span className="detail-label">{t('生效时间')}</span><span className="detail-value">{new Date(r.notBefore).toLocaleString()}</span></div>
              <div className="detail-item"><span className="detail-label">{t('到期时间')}</span><span className="detail-value">{new Date(r.notAfter).toLocaleString()}</span></div>
              <div className="detail-item"><span className="detail-label">SANs</span><span className="detail-value">{(r.sans ?? []).join(', ') || '—'}</span></div>
              <div className="detail-item"><span className="detail-label">{t('关联时间')}</span><span className="detail-value">{new Date(r.createdAt).toLocaleString()}</span></div>
            </div>
            <div className="detail-actions">
              <button onClick={() => setShowPem(v => !v)}>{showPem ? t('隐藏 PEM') : t('查看 PEM')}</button>
              <button onClick={() => void navigator.clipboard.writeText(r.certPem)}>{t('复制 PEM')}</button>
              <button onClick={() => saveText(`${r.commonName || r.name || 'root'}.pem`, r.certPem)}>{t('下载 PEM')}</button>
              <button disabled={busy} className="danger ghost" onClick={unlink}
                title={t('仅解除项目引用，不删除信任根')}>{t('解除关联')}</button>
            </div>
            {showPem && <pre className="pem">{r.certPem.trim()}</pre>}
            <p className="hint">{t('💡 信任根为只读引用，来自 🛡️ 信任根列表；在面板中可插入其他项目或管理信任锚。')}</p>
          </div>
        </td>
      </tr>
    )}
    </>
  )
}

function CertRow({ cert: c, busy, run, projects, anchors, hideProjectTag = false, grouped = false, lastInGroup = false }: {
  cert: Certificate
  busy: boolean
  run: (fn: () => Promise<unknown>) => Promise<void>
  projects: Project[]
  anchors: TrustAnchor[]
  hideProjectTag?: boolean
  grouped?: boolean
  lastInGroup?: boolean
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [detail, setDetail] = useState<Certificate | null>(null)
  const [moving, setMoving] = useState(false)
  // 台账刷新后同步已展开的详情（anchorId / 状态 / 托管等可能已变）
  useEffect(() => {
    setDetail(d => (d && d.id === c.id ? c : d))
  }, [c])
  const days = daysLeft(c.notAfter)
  const projectName = projects.find(p => p.id === c.projectId)?.name ?? `#${c.projectId}`
  const anchorName = c.anchorId > 0 ? anchors.find(a => a.id === c.anchorId)?.name ?? `#${c.anchorId}` : ''
  // 非外部证书必然由本 CA 签发（anchorId=0 表示命中本 CA 根），统一展示 ⚓ 本 CA 根
  const trustTag = anchorName || (!c.external ? t('本 CA 根') : '')

  const toggle = async () => {
    const next = !open
    setOpen(next)
    if (next && !detail) {
      try {
        setDetail(await api.certificate(c.id))
      } catch {
        setDetail(c) // 详情接口失败时退回列表数据
      }
    }
  }
  const renew = () => {
    if (c.keyEscrowed) {
      // 已托管：服务端自取私钥，免上传
      if (window.confirm(t('续期 {cn}？将使用托管私钥自动续期（不换钥）。', { cn: c.commonName }))) {
        void run(() => api.renew(c.id))
      }
      return
    }
    const key = window.prompt(t('续期 {cn}：请粘贴该证书对应的私钥 PEM（mTLS 续期需要；也可先「托管私钥」免上传）', { cn: c.commonName }))
    if (key?.trim()) void run(() => api.renew(c.id, key.trim()))
  }
  const keyFileRef = useRef<HTMLInputElement>(null)
  const uploadKeyPaste = () => {
    const key = window.prompt(t('托管 {cn} 的私钥：粘贴 PEM（将校验与证书公钥匹配，AES-256-GCM 加密后入库）', { cn: c.commonName }))
    if (key?.trim()) void run(() => api.uploadKey(c.id, key.trim()))
  }
  // 直接上传私钥文件：本地读取文本（≤64KB），预检 PEM 块/加密私钥，后端仍做匹配校验
  const uploadKeyFile = async (f: File) => {
    await run(async () => {
      if (f.size > 64 * 1024) throw new Error(t('私钥文件超过 64KB，请确认选择的是私钥'))
      const text = new TextDecoder().decode(await f.arrayBuffer())
      if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
        throw new Error(t('{name} 中未找到私钥 PEM 块（-----BEGIN ... PRIVATE KEY-----）', { name: f.name }))
      }
      if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(text) || /Proc-Type:\s*4,ENCRYPTED/.test(text)) {
        throw new Error(t('不支持带口令的加密私钥，请先解密（如 openssl pkcs8 -in {name} -o tmp.key）', { name: f.name }))
      }
      await api.uploadKey(c.id, text.trim())
    })
  }
  const deleteKey = () => {
    if (window.confirm(t('删除 {cn} 的托管私钥？删除后无法再下载，也不可恢复（证书记录保留）。', { cn: c.commonName }))) {
      void run(() => api.deleteKey(c.id))
    }
  }
  const revoke = () => {
    if (window.confirm(t('确认吊销 {cn}？吊销后进入 CRL，不可恢复。', { cn: c.commonName }))) {
      void run(() => api.revoke(c.id, '用户通过 Web 吊销'))
    }
  }
  const remove = () => {
    if (window.confirm(t('取消纳管 {cn}？仅从台账移除记录（不再跟踪到期），不影响已下发的证书文件本身。', { cn: c.commonName }))) {
      void run(() => api.remove(c.id))
    }
  }
  const move = (targetId: number) => {
    setMoving(false)
    if (targetId > 0 && targetId !== c.projectId) {
      void run(() => api.moveCert(c.id, targetId))
    }
  }
  const otherProjects = projects.filter(p => p.id !== c.projectId)
  // 本 CA 签发的有效证书须先吊销才能移除；外部导入或已吊销/过期的可直接取消纳管
  const removable = c.external || c.status !== 'active'
  const rowCls = ['row', open ? 'open' : '', grouped ? 'grouped' : '', grouped && lastInGroup ? 'group-end' : ''].filter(Boolean).join(' ')
  return (
    <>
    <tr className={rowCls} onClick={() => void toggle()}>
      <td>
        <div className="cn">
          <span className="caret">{open ? '▾' : '▸'}</span>
          {c.commonName}
          {projects.length > 1 && !hideProjectTag && <span className="tag project" title={t('归属项目：{name}', { name: projectName })}>{projectName}</span>}
          {c.external && <span className="tag external" title={t('签发方：{issuer}', { issuer: c.issuer })}>{t('外部')}</span>}
          {c.isCA && <span className="tag ca">CA</span>}
          {trustTag && <span className="tag anchor" title={t('签名链已校验，命中信任根：{name}', { name: trustTag })}>⚓{trustTag}</span>}
          {c.keyEscrowed && <span className="tag key" title={t('私钥已加密托管，可下载/免上传续期')}>{t('🔐私钥')}</span>}
        </div>
        <div className="sans">{(c.sans ?? []).join(', ')}</div>
      </td>
      <td className="mono" title={c.serial}>{c.serial.slice(0, 10)}…</td>
      <td>
        <div>{new Date(c.notAfter).toLocaleString()}</div>
        {c.status === 'active' && (
          <div className={days <= 1 ? 'days urgent' : 'days'} title={days > 0 ? t('剩 {n} 天', { n: days }) : undefined}>{formatDaysLeft(days, t)}</div>
        )}
      </td>
      <td><span
        className={`status ${c.status}`}
        title={c.status === 'active' ? t('有效') : c.status === 'revoked' ? t('已吊销') : t('已过期')}
        aria-label={c.status === 'active' ? t('有效') : c.status === 'revoked' ? t('已吊销') : t('已过期')}
      >{c.status === 'active' ? '✅' : c.status === 'revoked' ? '⛔' : '⏰'}</span></td>
      <td className="ops" onClick={e => e.stopPropagation()}>
        <a href={api.downloadUrl(c.id)} title={t('下载证书')}>{t('证书')}</a>
        <a href={api.downloadUrl(c.id, 'chain')} title={t('下载证书链')}>{t('链')}</a>
        {c.status !== 'revoked' && !c.external && (
          <>
            <button disabled={busy} onClick={renew}>{t('续期')}</button>
            <button disabled={busy} className="danger" onClick={revoke}>{t('吊销')}</button>
          </>
        )}
        {c.keyEscrowed ? (
          <>
            <a href={api.keyUrl(c.id)} title={t('下载托管私钥（解密后 PEM）')}>{t('私钥')}</a>
            <button disabled={busy} className="danger ghost" onClick={deleteKey} title={t('删除托管私钥（不可恢复）')}>{t('删钥')}</button>
          </>
        ) : (
          c.status !== 'revoked' && (
            <>
              <button disabled={busy} onClick={() => keyFileRef.current?.click()} title={t('选择私钥文件上传托管（.key/.pem，校验与证书公钥匹配后加密入库）')}>{t('托管私钥')}</button>
              <button disabled={busy} className="ghost" onClick={uploadKeyPaste} title={t('粘贴私钥 PEM 托管')}>{t('粘贴')}</button>
              <input ref={keyFileRef} type="file" accept=".key,.pem,.txt" hidden
                onChange={e => { const f = e.target.files?.[0]; if (f) void uploadKeyFile(f); e.target.value = '' }} />
            </>
          )
        )}
        {c.external && <span className="hint" title={t('非本 CA 签发，仅台账纳管')}>{t('仅纳管')}</span>}
        {projects.length > 1 && (
          moving ? (
            <select
              className="move-select"
              autoFocus
              defaultValue=""
              disabled={busy}
              title={t('选择目标项目')}
              onChange={e => move(Number(e.target.value))}
              onBlur={() => setMoving(false)}
            >
              <option value="" disabled>{t('移动到…')}</option>
              {otherProjects.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          ) : (
            <button disabled={busy} onClick={() => setMoving(true)} title={t('移动到其他项目（仅台账分组）')}>{t('移动')}</button>
          )
        )}
        {removable && (
          <button disabled={busy} className="danger ghost" onClick={remove}
            title={t('从台账移除记录（不影响证书文件本身）')}>{t('取消纳管')}</button>
        )}
      </td>
    </tr>
    {open && (
      <tr className={grouped ? 'detail-row grouped' : 'detail-row'}>
        <td colSpan={5}>
          <CertDetail cert={detail ?? c} projectName={projectName} anchors={anchors} busy={busy} run={run} />
        </td>
      </tr>
    )}
    </>
  )
}

function CertDetail({ cert: c, projectName, anchors, busy, run }: {
  cert: Certificate
  projectName: string
  anchors: TrustAnchor[]
  busy: boolean
  run: (fn: () => Promise<unknown>) => Promise<void>
}) {
  const { t, lang } = useI18n()
  const [showPem, setShowPem] = useState(false)
  const [verify, setVerify] = useState<VerifyResult | null>(null)
  // 台账刷新后（如删除信任锚触发重校验）清掉过期的校验结论
  useEffect(() => {
    setVerify(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c.anchorId, c.status, c.notAfter])
  const anchorName = c.anchorId > 0 ? anchors.find(a => a.id === c.anchorId)?.name ?? `#${c.anchorId}` : ''
  const doVerify = () => {
    void run(async () => {
      setVerify(await api.verifyCert(c.id))
    })
  }
  const item = (label: string, value: React.ReactNode) => (
    <div className="detail-item">
      <span className="detail-label">{label}</span>
      <span className="detail-value">{value}</span>
    </div>
  )
  return (
    <div className="cert-detail">
      <div className="detail-grid">
        {item('Subject', <span className="mono">{c.subject || `CN=${c.commonName}`}</span>)}
        {(c.organization ?? []).length > 0 && item(t('组织 O'), <span className="mono">{(c.organization ?? []).join(', ')}</span>)}
        {(c.organizationalUnit ?? []).length > 0 && item(t('部门 OU'), <span className="mono">{(c.organizationalUnit ?? []).join(', ')}</span>)}
        {item(t('归属项目'), projectName)}
        {item(t('签发方'), <span className="mono">{c.issuer || '—'}</span>)}
        {item(t('序列号'), <span className="mono">{c.serial}</span>)}
        {item(t('SHA256 指纹'), <span className="mono fingerprint">{c.fingerprint}</span>)}
        {item(t('公钥算法'), c.keyAlgorithm || '—')}
        {item(t('类型'), c.isCA ? t('CA 证书') : c.external ? t('外部叶子证书（仅纳管）') : t('本 CA 签发叶子证书'))}
        {!c.isCA && certPurpose(c.certPem) && item(t('用途'), {
          server: t('服务端（serverAuth）'),
          client: t('客户端（clientAuth）'),
          both: t('通用（服务端 + 客户端）'),
        }[certPurpose(c.certPem) as 'server' | 'client' | 'both'])}
        {anchorName && item(t('信任锚'), <span className="anchor-value">⚓ {anchorName}</span>)}
        {item(t('生效时间'), new Date(c.notBefore).toLocaleString())}
        {item(t('到期时间'), new Date(c.notAfter).toLocaleString())}
        {item('SANs', (c.sans ?? []).join(', ') || '—')}
        {item(t('入库时间'), new Date(c.createdAt).toLocaleString())}
        {c.revokedAt && item(t('吊销时间'), new Date(c.revokedAt).toLocaleString())}
      </div>
      <div className="detail-actions">
        <button disabled={busy} onClick={doVerify} title={t('沿签名链校验是否到达本 CA 根或登记信任锚')}>🛡️ {t('校验链')}</button>
        <button onClick={() => setShowPem(v => !v)}>{showPem ? t('隐藏 PEM') : t('查看 PEM')}</button>
        <button onClick={() => void navigator.clipboard.writeText(c.certPem)}>{t('复制 PEM')}</button>
        <button onClick={() => window.location.assign(api.downloadUrl(c.id))}>{t('下载证书')}</button>
        <button onClick={() => window.location.assign(api.downloadUrl(c.id, 'chain'))}>{t('下载链')}</button>
      </div>
      {verify && (
        <p className={verify.trusted ? 'verify-result ok' : 'verify-result warn'}>
          {verify.trusted ? '✅' : '⚠️'} {localizeServerMsg(verify.detail, lang)}
          {verify.trusted && verify.rootSubject && <span className="mono"> · {verify.rootSubject}</span>}
        </p>
      )}
      {showPem && <pre className="pem">{c.certPem.trim()}</pre>}
    </div>
  )
}

// RootsPanel 信任根卡片（侧栏，与签发/导入同款可折叠）：上半区展示本 CA 根链（只读），下半区管理外部信任锚。
// 每张根卡片可「插入项目」建立关联（幂等，不复制 PEM），并以项目标签展示/解除关联；
// 台账分组内以根链接展示，点击跳转定位到这里的对应卡片（focus 高亮）。
function RootsPanel({ anchors, certs, projects, projRoots, focus, busy, run, open, onToggle }: {
  anchors: TrustAnchor[]
  certs: Certificate[]
  projects: Project[]
  projRoots: Record<number, ProjectRoot[]>
  focus: { fp: string; n: number } | null
  busy: boolean
  run: (fn: () => Promise<unknown>) => Promise<void>
  open: boolean
  onToggle: () => void
}) {
  const { t } = useI18n()
  const [roots, setRoots] = useState<RootInfo[] | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [pemOpen, setPemOpen] = useState<string>('') // 展开 PEM 的指纹
  const [name, setName] = useState('')
  const [pem, setPem] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const [flashFp, setFlashFp] = useState('') // 跳转定位时短暂高亮的根指纹

  useEffect(() => {
    api.rootsInfo().then(setRoots).catch(e => setLoadErr((e as Error).message))
  }, [])

  // 指纹 → 已关联项目 ID；孤儿关联（missing）单独列出供清理
  const links = useMemo(() => {
    const m: Record<string, number[]> = {}
    for (const [pid, rs] of Object.entries(projRoots)) {
      for (const r of rs) if (!r.missing) (m[r.fingerprint] ??= []).push(Number(pid))
    }
    return m
  }, [projRoots])
  const orphans = useMemo(() =>
    Object.entries(projRoots).flatMap(([pid, rs]) =>
      rs.filter(r => r.missing).map(r => ({ projectId: Number(pid), fingerprint: r.fingerprint }))),
    [projRoots])

  // 台账根链接跳转：滚动到对应卡片并短暂高亮（卡片收起时内容不可见，跳过）
  useEffect(() => {
    if (!focus || !open) return
    const el = document.getElementById(`root-card-${focus.fp}`)
    if (el && el.offsetParent !== null) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      setFlashFp(focus.fp)
      const timer = setTimeout(() => setFlashFp(''), 2000)
      return () => clearTimeout(timer)
    }
  }, [focus, roots, open])

  const anchorCount = (id: number) => certs.filter(c => c.anchorId === id).length
  // 插入项目：把信任根关联到所选项目（后端幂等，重复插入无副作用）
  const [linkFp, setLinkFp] = useState('') // 正在选项目的根指纹
  const linkTo = (fp: string, projectId: number) => {
    setLinkFp('')
    if (projectId > 0) void run(() => api.linkProjectRoot(projectId, fp))
  }
  const unlinkFrom = (fp: string, projectId: number, orphan = false) => {
    const pname = projects.find(p => p.id === projectId)?.name ?? `#${projectId}`
    const msg = orphan
      ? t('解除项目 {name} 与信任根 {root} 的关联？该根已不在信任根列表中（清理孤儿引用）。', { name: pname, root: fp.slice(0, 12) + '…' })
      : t('解除与项目 {name} 的关联？不影响信任根列表与证书校验。', { name: pname })
    if (window.confirm(msg)) {
      void run(() => api.unlinkProjectRoot(projectId, fp))
    }
  }
  const linkControl = (fp: string) => {
    const linked = links[fp] ?? []
    const remaining = projects.filter(p => !linked.includes(p.id))
    return (
      <>
        {linked.map(pid => {
          const p = projects.find(x => x.id === pid)
          return (
            <span key={pid} className="link-chip" title={t('已关联到项目，点 ✕ 解除')}>
              🗂️ {p?.name ?? `#${pid}`}
              <button className="chip-x" disabled={busy} onClick={() => unlinkFrom(fp, pid)}
                title={t('解除关联')} aria-label={t('解除关联')}>✕</button>
            </span>
          )
        })}
        {remaining.length > 0 && (linkFp === fp ? (
          <select
            className="move-select"
            autoFocus
            defaultValue=""
            disabled={busy}
            title={t('选择目标项目')}
            onChange={e => linkTo(fp, Number(e.target.value))}
            onBlur={() => setLinkFp('')}
          >
            <option value="" disabled>{t('插入到项目…')}</option>
            {remaining.map(p => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        ) : (
          <button disabled={busy} onClick={() => setLinkFp(fp)}
            title={t('把该信任根关联到项目（在 🛡️ 面板按项目管理）')}>🗂️ {t('插入项目')}</button>
        ))}
      </>
    )
  }
  const add = (e: React.FormEvent) => {
    e.preventDefault()
    void run(async () => {
      await api.addAnchor(pem.trim(), name.trim())
      setName('')
      setPem('')
    })
  }
  const del = (a: TrustAnchor) => {
    const n = anchorCount(a.id)
    const msg = n > 0
      ? t('删除信任锚 {name}？{n} 张证书将失去锚标记（证书记录保留，可重新校验）。', { name: a.name, n })
      : t('删除信任锚 {name}？', { name: a.name })
    if (window.confirm(msg)) void run(() => api.deleteAnchor(a.id))
  }
  const pickFile = async (f: File) => {
    const buf = new Uint8Array(await f.arrayBuffer())
    if (buf.some(b => b === 0)) {
      let bin = ''
      buf.forEach(b => { bin += String.fromCharCode(b) })
      const b64 = btoa(bin).replace(/(.{64})/g, '$1\n')
      setPem(`-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`)
    } else {
      setPem(new TextDecoder().decode(buf))
    }
  }

  const rootCard = (r: RootInfo) => (
    <li key={r.fingerprint} id={`root-card-${r.fingerprint}`} className={flashFp === r.fingerprint ? 'root-item flash' : 'root-item'}>
      <div className="root-head">
        <b>{r.commonName || r.subject}</b>
        <span className={r.selfSigned ? 'tag anchor' : 'tag ca'}>{r.selfSigned ? t('根（自签）') : t('中间 CA')}</span>
        <span className="root-algo">{r.keyAlgorithm}</span>
        <span className="root-validity">
          {new Date(r.notBefore).toLocaleDateString()} → {new Date(r.notAfter).toLocaleDateString()}
        </span>
      </div>
      <div className="mono fingerprint root-fp" title={t('SHA256 指纹')}>{r.fingerprint}</div>
      <div className="detail-actions">
        <button onClick={() => setPemOpen(v => (v === r.fingerprint ? '' : r.fingerprint))}>
          {pemOpen === r.fingerprint ? t('隐藏 PEM') : t('查看 PEM')}
        </button>
        <button onClick={() => void navigator.clipboard.writeText(r.fingerprint)}>{t('复制指纹')}</button>
        <button onClick={() => saveText(`${r.commonName || 'root'}.pem`, r.certPem)}>{t('下载 PEM')}</button>
        {r.selfSigned && linkControl(r.fingerprint)}
      </div>
      {pemOpen === r.fingerprint && <pre className="pem">{r.certPem.trim()}</pre>}
    </li>
  )

  return (
    <CollapsibleCard id="roots" title={`🛡️ ${t('信任根')}`} open={open} onToggle={onToggle}>
      <p className="hint roots-download"><a href={api.rootsUrl} className="roots-link">{t('下载信任根')}</a></p>

      <h3 className="roots-sub">{t('本 CA 根链')}</h3>
      {loadErr && <p className="skip">⚠️ {loadErr}</p>}
      {!roots && !loadErr && <p className="hint">{t('加载中…')}</p>}
      {roots && <ul className="root-list">{roots.map(rootCard)}</ul>}

      {orphans.length > 0 && (
        <>
          <h3 className="roots-sub">⚠️ {t('已失效的项目关联')}</h3>
          <ul className="root-list">
            {orphans.map(o => (
              <li key={`${o.projectId}-${o.fingerprint}`} id={`root-card-${o.fingerprint}`} className={flashFp === o.fingerprint ? 'root-item flash' : 'root-item'}>
                <div className="root-head">
                  <span className="mono">{o.fingerprint.slice(0, 16)}…</span>
                  <span className="tag external">{t('信任根已删除')}</span>
                  <span className="project-ops">
                    <button disabled={busy} className="danger ghost"
                      onClick={() => unlinkFrom(o.fingerprint, o.projectId, true)}>
                      {t('解除关联')}
                    </button>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      <h3 className="roots-sub">{t('外部信任锚')}</h3>
      {anchors.length === 0 && <p className="hint">{t('尚未登记。粘贴外部项目的根 CA 证书（自签），即可对导入证书做链校验。')}</p>}
      <ul className="root-list">
        {anchors.map(a => (
          <li key={a.id} id={`root-card-${a.fingerprint}`} className={flashFp === a.fingerprint ? 'root-item flash' : 'root-item'}>
            <div className="root-head">
              <b>⚓ {a.name}</b>
              <span className="root-algo mono" title={a.subject}>{a.subject}</span>
              <span className="root-validity">
                {new Date(a.notBefore).toLocaleDateString()} → {new Date(a.notAfter).toLocaleDateString()}
              </span>
              <span className="root-count">{t('{n} 张证书命中', { n: anchorCount(a.id) })}</span>
              <span className="project-ops">
                <button onClick={() => setPemOpen(v => (v === a.fingerprint ? '' : a.fingerprint))}>
                  {pemOpen === a.fingerprint ? t('隐藏 PEM') : t('查看 PEM')}
                </button>
                <button onClick={() => saveText(`${a.name || 'anchor'}.pem`, a.certPem)}>{t('下载 PEM')}</button>
                {linkControl(a.fingerprint)}
                <button disabled={busy} className="danger ghost" onClick={() => del(a)}>{t('删除')}</button>
              </span>
            </div>
            <div className="mono fingerprint root-fp" title={t('SHA256 指纹')}>{a.fingerprint}</div>
            {pemOpen === a.fingerprint && <pre className="pem">{a.certPem.trim()}</pre>}
          </li>
        ))}
      </ul>
      <form className="anchor-add" onSubmit={add}>
        <input value={name} onChange={e => setName(e.target.value)} placeholder={t('名称（可选，默认取证书 CN）')} />
        <textarea value={pem} onChange={e => setPem(e.target.value)} rows={3}
          placeholder={t('粘贴自签根 CA 证书 PEM（或选择文件）')} required />
        <div className="anchor-add-ops">
          <button type="button" onClick={() => fileRef.current?.click()}>{t('📂 选择文件')}</button>
          <input ref={fileRef} type="file" hidden accept=".crt,.cer,.der,.pem"
            onChange={e => { const f = e.target.files?.[0]; if (f) void pickFile(f); e.target.value = '' }} />
          <button className="primary" disabled={busy || !pem.trim()}>{t('➕ 登记信任锚')}</button>
        </div>
      </form>
      <p className="hint">{t('💡 登记信任锚只影响台账链校验结论（行内 ⚓ 标记），不改变系统 TLS 信任，也不能让外部证书在此续期/吊销。')}</p>
      <p className="hint">{t('💡 「插入项目」把根关联到项目（卡片上显示 🗂️ 项目标签，点 ✕ 解除）；台账分组内以青色根行展示（点根名跳转到这里）；导入时发现的自签根会自动登记并关联，本 CA 根在签发时自动关联。')}</p>
    </CollapsibleCard>
  )
}