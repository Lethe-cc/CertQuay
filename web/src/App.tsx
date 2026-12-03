import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, daysLeft, saveText } from './api'
import type { Certificate, Health, ImportResponse, Project, RootInfo, SignResponse, TrustAnchor, VerifyResult } from './api'
import { I18nContext, detectLang, makeT, localizeServerMsg, formatDaysLeft, useI18n, LANG_KEY } from './i18n'
import type { Lang } from './i18n'
import './app.css'

type Filter = '' | 'active' | 'revoked' | 'expired'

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
  const [showRoots, setShowRoots] = useState(false)
  const [anchors, setAnchors] = useState<TrustAnchor[]>([])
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
      const [h, list, exp, ps, as] = await Promise.all([
        api.health(),
        api.certificates(filter, projFilter),
        api.expiring(7),
        api.projects(),
        api.anchors(),
      ])
      setHealth(h)
      setCerts(list)
      setExpiring(exp)
      setProjects(ps)
      setAnchors(as)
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
  const groups = useMemo(() => {
    const gs = projects
      .map(p => ({ project: p, certs: certs.filter(c => c.projectId === p.id) }))
      .filter(g => g.certs.length > 0)
    const known = new Set(projects.map(p => p.id))
    const orphans = certs.filter(c => !known.has(c.projectId))
    if (orphans.length > 0) {
      gs.push({ project: { id: 0, name: t('未分组'), provisioner: '', description: '', createdAt: '' }, certs: orphans })
    }
    return gs
  }, [projects, certs, t])
  const toggleGroup = (id: number) => {
    setCollapsed(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <I18nContext.Provider value={i18n}>
    <div className="app">
      <header>
        <h1>🛳️🔐 CertQuay <span className="sub">{t('证书码头')}</span></h1>
        <div className="health">
          <span className={`dot ${health?.ca === 'ok' ? 'ok' : 'bad'}`} />
          CA {health?.ca ?? '…'} · server {health?.server ?? '…'}
          <button className="chip roots-chip" onClick={() => setShowRoots(v => !v)} title={t('查看本 CA 信任根 / 管理外部信任锚')}>🛡️ {t('信任根')}</button>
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
      {showRoots && (
        <RootsPanel anchors={anchors} certs={certs} busy={busy} run={run} onClose={() => setShowRoots(false)} />
      )}

      <main>
        <div className="side">
          <SignForm busy={busy} onIssued={setIssued} run={run} vaultOn={health?.keyVault === true} projects={projects} />
          <ImportForm busy={busy} run={run} projects={projects} />
        </div>

        <section className="card">
          <div className="card-head">
            <h2>{t('证书台账')}</h2>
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
              {certs.length === 0 && (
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
                />
              )) : certs.map(c => (
                <CertRow key={c.id} cert={c} busy={busy} run={run} projects={projects} anchors={anchors} />
              ))}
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
  const { t } = useI18n()
  const [cn, setCn] = useState('')
  const [sans, setSans] = useState('')
  const [duration, setDuration] = useState('24h')
  const [escrow, setEscrow] = useState(true)
  const [projectId, setProjectId] = useState(0)

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const sanList = sans.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)
    void run(async () => {
      const resp = await api.sign({ commonName: cn.trim(), sans: sanList, duration, escrowKey: escrow, projectId: projectId || undefined })
      onIssued(resp)
      setCn('')
      setSans('')
    })
  }

  return (
    <section className="card sign">
      <h2>{t('签发证书')}</h2>
      <form onSubmit={submit}>
        <label>
          Common Name *
          <input value={cn} onChange={e => setCn(e.target.value)} placeholder={t('如 svc-a.internal')} required />
        </label>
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
        {vaultOn
          ? t('托管时私钥用主密钥 AES-256-GCM 加密后入库；取消勾选则仅下发一次。')
          : t('私钥仅随签发响应下发一次，服务端不保存。')}</p>
    </section>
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
    <section className="card sign">
      <h2>{t('导入外部证书')}</h2>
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
        </div>
      )}
      <p className="hint">{t('仅纳管台账（列表 / 到期提醒 / 下载）。外部证书非本 CA 签发，不能续期或吊销。 导入只提取证书，')}
        <b>{t('私钥不随导入入库')}</b>{t('；需要保管时导入后在台账行点「托管私钥」单独上传（加密存储）。')}</p>
    </section>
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

// 项目分组：标题行（点击折叠/展开）+ 组内证书行（分组时行内不再重复项目标签）
function GroupRows({ project: p, certs, collapsed, onToggle, busy, run, projects, anchors }: {
  project: Project
  certs: Certificate[]
  collapsed: boolean
  onToggle: () => void
  busy: boolean
  run: (fn: () => Promise<unknown>) => Promise<void>
  projects: Project[]
  anchors: TrustAnchor[]
}) {
  const { t } = useI18n()
  return (
    <>
      <tr className={collapsed ? 'group-row collapsed' : 'group-row'} onClick={onToggle} title={t('点击折叠/展开该项目')}>
        <td colSpan={5}>
          <span className="caret group-caret">{collapsed ? '▸' : '▾'}</span>
          <span className="group-name">🗂️ {p.name}</span>
          <span className="group-count">{t('{n} 张证书', { n: certs.length })}</span>
          {p.description && <span className="group-desc">{p.description}</span>}
          <span className="group-toggle-hint" title={collapsed ? t('展开') : t('折叠')} aria-label={collapsed ? t('展开') : t('折叠')}>{collapsed ? '➕' : '➖'}</span>
        </td>
      </tr>
      {!collapsed && certs.map((c, i) => (
        <CertRow key={c.id} cert={c} busy={busy} run={run} projects={projects} anchors={anchors} hideProjectTag grouped lastInGroup={i === certs.length - 1} />
      ))}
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
  const uploadKey = () => {
    const key = window.prompt(t('托管 {cn} 的私钥：粘贴 PEM（将校验与证书公钥匹配，AES-256-GCM 加密后入库）', { cn: c.commonName }))
    if (key?.trim()) void run(() => api.uploadKey(c.id, key.trim()))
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
          {anchorName && <span className="tag anchor" title={t('签名链已校验，命中信任锚：{name}', { name: anchorName })}>⚓{anchorName}</span>}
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
            <button disabled={busy} onClick={uploadKey} title={t('上传并加密托管该证书的私钥')}>{t('托管私钥')}</button>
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
        {item(t('归属项目'), projectName)}
        {item(t('签发方'), <span className="mono">{c.issuer || '—'}</span>)}
        {item(t('序列号'), <span className="mono">{c.serial}</span>)}
        {item(t('SHA256 指纹'), <span className="mono fingerprint">{c.fingerprint}</span>)}
        {item(t('公钥算法'), c.keyAlgorithm || '—')}
        {item(t('类型'), c.isCA ? t('CA 证书') : c.external ? t('外部叶子证书（仅纳管）') : t('本 CA 签发叶子证书'))}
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

// RootsPanel 信任根面板：上半区展示本 CA 根链（只读），下半区管理外部信任锚。
function RootsPanel({ anchors, certs, busy, run, onClose }: {
  anchors: TrustAnchor[]
  certs: Certificate[]
  busy: boolean
  run: (fn: () => Promise<unknown>) => Promise<void>
  onClose: () => void
}) {
  const { t } = useI18n()
  const [roots, setRoots] = useState<RootInfo[] | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [pemOpen, setPemOpen] = useState<string>('') // 展开 PEM 的指纹
  const [name, setName] = useState('')
  const [pem, setPem] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    api.rootsInfo().then(setRoots).catch(e => setLoadErr((e as Error).message))
  }, [])

  const anchorCount = (id: number) => certs.filter(c => c.anchorId === id).length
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
    <li key={r.fingerprint} className="root-item">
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
      </div>
      {pemOpen === r.fingerprint && <pre className="pem">{r.certPem.trim()}</pre>}
    </li>
  )

  return (
    <div className="banner roots">
      <div className="projects-head">
        <b>🛡️ {t('信任根')}</b>
        <span className="roots-head-ops">
          <a href={api.rootsUrl} className="roots-link">{t('下载信任根')}</a>
          <button onClick={onClose}>{t('关闭')}</button>
        </span>
      </div>

      <h3 className="roots-sub">{t('本 CA 根链')}</h3>
      {loadErr && <p className="skip">⚠️ {loadErr}</p>}
      {!roots && !loadErr && <p className="hint">{t('加载中…')}</p>}
      {roots && <ul className="root-list">{roots.map(rootCard)}</ul>}

      <h3 className="roots-sub">{t('外部信任锚')}</h3>
      {anchors.length === 0 && <p className="hint">{t('尚未登记。粘贴外部项目的根 CA 证书（自签），即可对导入证书做链校验。')}</p>}
      <ul className="root-list">
        {anchors.map(a => (
          <li key={a.id} className="root-item">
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
    </div>
  )
}