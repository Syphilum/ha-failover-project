import React, { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  ExternalLink,
  Plus,
  RefreshCw,
  Send,
  Server,
  ShieldAlert,
  Trash2,
  Zap
} from 'lucide-react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts'

const STATE_BADGE = {
  UP: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  OVERLOADED: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
  DOWN: 'bg-rose-500/15 text-rose-300 border-rose-500/40'
}

export default function App() {
  const [info, setInfo] = useState(null)
  const [latency, setLatency] = useState(0)
  const [history, setHistory] = useState([])
  const [be1, setBe1] = useState({ reachable: false, mode: 'unreachable', active_requests: 0, threshold: 45, cooldown_remaining: 0 })
  const [be2, setBe2] = useState({ reachable: false, mode: 'unreachable', active_requests: 0, threshold: 350, cooldown_remaining: 0 })
  const [items, setItems] = useState([])
  const [events, setEvents] = useState([])
  const [form, setForm] = useState({ name: '', category: 'Elektronik', price: '' })
  const [burstRunning, setBurstRunning] = useState(false)
  const [statusMsg, setStatusMsg] = useState('')

  const pollAll = useCallback(async () => {
    const start = performance.now()
    try {
      const res = await fetch('/api/info', { cache: 'no-store' })
      const elapsed = Math.round(performance.now() - start)
      if (res.ok) {
        const data = await res.json()
        setInfo(data)
        setLatency(elapsed)
        const timeLabel = new Date().toLocaleTimeString('id-ID', { hour12: false })
        setHistory((prev) => [
          ...prev.slice(-29),
          {
            time: timeLabel,
            latency: elapsed,
            node: data.node
          }
        ])
      }
    } catch {
      setInfo(null)
    }

    const fetchNode = async (url, setter) => {
      try {
        const res = await fetch(url, { cache: 'no-store' })
        if (!res.ok) throw new Error('bad')
        const data = await res.json()
        setter({ ...data, reachable: true })
      } catch {
        setter((prev) => ({ ...prev, reachable: false, mode: 'unreachable', active_requests: 0 }))
      }
    }

    fetchNode('/be1-admin/status', setBe1)
    fetchNode('/be2-admin/status', setBe2)

    try {
      const [itemsRes, eventsRes] = await Promise.all([
        fetch('/api/items', { cache: 'no-store' }),
        fetch('/api/events', { cache: 'no-store' })
      ])
      if (itemsRes.ok) {
        const d = await itemsRes.json()
        setItems(d.items || [])
      }
      if (eventsRes.ok) {
        const d = await eventsRes.json()
        setEvents(d.events || [])
      }
    } catch {
      setStatusMsg('Koneksi ke HAProxy terganggu sementara.')
    }
  }, [])

  useEffect(() => {
    pollAll()
    const timer = setInterval(pollAll, 1500)
    return () => clearInterval(timer)
  }, [pollAll])

  const changeMode = async (prefix, target, label) => {
    try {
      const res = await fetch(`${prefix}/mode?target=${target}`, { method: 'POST' })
      if (!res.ok) throw new Error('failed')
      setStatusMsg(`${label} diubah ke mode "${target}".`)
      setTimeout(pollAll, 400)
    } catch {
      setStatusMsg(`Gagal menghubungi ${label}. Pastikan container sedang berjalan.`)
    }
  }

  const submitItem = async (e) => {
    e.preventDefault()
    if (!form.name.trim() || !form.price) return
    try {
      const res = await fetch('/api/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim(),
          category: form.category.trim(),
          price: Number(form.price)
        })
      })
      if (res.ok) {
        const created = await res.json()
        setStatusMsg(`Item tersimpan via ${created.served_by}.`)
        setForm({ name: '', category: form.category, price: '' })
        pollAll()
      }
    } catch {
      setStatusMsg('Gagal menyimpan item.')
    }
  }

  const removeItem = async (id) => {
    await fetch(`/api/items/${id}`, { method: 'DELETE' })
    pollAll()
  }

  const triggerBurst = async () => {
    setBurstRunning(true)
    setStatusMsg('Mengirim 60 request paralel ke HAProxy...')
    const tasks = Array.from({ length: 60 }, () =>
      fetch('/api/work?delay_ms=400', { cache: 'no-store' }).catch(() => null)
    )
    const results = await Promise.all(tasks)
    const okCount = results.filter((r) => r && r.ok).length
    setStatusMsg(`Burst selesai: ${okCount}/60 request sukses.`)
    setBurstRunning(false)
    pollAll()
  }

  const hitsData = [
    { name: 'Primary', hits: info?.hits_primary ?? 0, fill: '#10b981' },
    { name: 'Standby', hits: info?.hits_standby ?? 0, fill: '#f59e0b' }
  ]

  const activeIsPrimary = info?.node === 'backend-primary'

  const renderNodeCard = (title, node, prefix, roleTag) => {
    const isUp = node.reachable && node.mode === 'normal' && node.cooldown_remaining <= 0
    const isOverload = node.reachable && (node.mode === 'overload' || node.cooldown_remaining > 0)
    const isDown = !node.reachable || node.mode === 'crash'
    const stateLabel = isDown ? 'DOWN / CRASH' : isOverload ? 'OVERLOADED' : 'HEALTHY'
    const pct = Math.min(100, Math.round(((node.active_requests || 0) / (node.threshold || 1)) * 100))

    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className={`rounded-lg p-2.5 ${isUp ? 'bg-emerald-500/15 text-emerald-400' : isOverload ? 'bg-amber-500/15 text-amber-400' : 'bg-rose-500/15 text-rose-400'}`}>
              <Server className="h-5 w-5" />
            </div>
            <div>
              <h3 className="font-semibold text-white">{title}</h3>
              <span className="text-xs text-slate-400">{roleTag}</span>
            </div>
          </div>
          <span className={`rounded-full border px-2.5 py-1 text-xs font-medium ${isUp ? STATE_BADGE.UP : isOverload ? STATE_BADGE.OVERLOADED : STATE_BADGE.DOWN}`}>
            {stateLabel}
          </span>
        </div>

        <div className="mt-4 space-y-2">
          <div className="flex justify-between text-xs text-slate-400">
            <span>Active Requests</span>
            <span className="font-mono text-slate-200">{node.active_requests || 0} / {node.threshold || 0}</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full transition-all ${pct > 85 ? 'bg-rose-500' : pct > 60 ? 'bg-amber-500' : 'bg-emerald-500'}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          {node.cooldown_remaining > 0 && (
            <p className="text-xs text-amber-400">Cooldown pemulihan: {node.cooldown_remaining}s</p>
          )}
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          <button
            onClick={() => changeMode(prefix, 'normal', title)}
            className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
          >
            Normal / Pulihkan
          </button>
          <button
            onClick={() => changeMode(prefix, 'overload', title)}
            className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/20"
          >
            Simulasi Overload
          </button>
          <button
            onClick={() => changeMode(prefix, 'crash', title)}
            className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20"
          >
            Simulasi Crash
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
        <header className="flex flex-col gap-4 border-b border-slate-800 pb-5 md:flex-row md:items-center md:justify-between">
          <div>
            <div className="flex items-center gap-2.5">
              <Activity className="h-6 w-6 text-emerald-400" />
              <h1 className="text-2xl font-bold tracking-tight">HA Active-Passive Command Center</h1>
            </div>
            <p className="mt-1 text-sm text-slate-400">
              HAProxy Failover • 2x FastAPI • PostgreSQL & Redis • WhatsApp Alert • Prometheus & Grafana
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold ${activeIsPrimary ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' : 'border-amber-500/40 bg-amber-500/15 text-amber-300'}`}>
              {activeIsPrimary ? <CheckCircle2 className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}
              {info ? `Dilayani: ${info.node}` : 'Tidak Terhubung'}
            </span>
            <a
              href="http://localhost:8404/stats"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
            >
              HAProxy Stats <ExternalLink className="h-3 w-3" />
            </a>
            <a
              href="http://localhost:3001"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
            >
              Grafana <ExternalLink className="h-3 w-3" />
            </a>
            <a
              href="http://localhost:9090"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
            >
              Prometheus <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </header>

        {statusMsg && (
          <div className="mt-4 flex items-center justify-between rounded-lg border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs text-slate-200">
            <span>{statusMsg}</span>
            <button onClick={() => setStatusMsg('')} className="text-slate-400 hover:text-white">Tutup</button>
          </div>
        )}

        <section className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-4">
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <p className="text-xs text-slate-400">Active Handler</p>
            <p className={`mt-1 font-mono text-lg font-bold ${activeIsPrimary ? 'text-emerald-400' : 'text-amber-400'}`}>
              {info?.node || '-'}
            </p>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <p className="text-xs text-slate-400">Latency Respons</p>
            <p className="mt-1 font-mono text-lg font-bold text-white">{latency} ms</p>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <p className="text-xs text-slate-400">Distribusi Hit (/api/work)</p>
            <p className="mt-1 font-mono text-sm font-semibold text-white">
              <span className="text-emerald-400">P: {info?.hits_primary ?? 0}</span>
              {' • '}
              <span className="text-amber-400">S: {info?.hits_standby ?? 0}</span>
            </p>
          </div>
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <p className="text-xs text-slate-400">Total Data PostgreSQL</p>
            <p className="mt-1 flex items-center gap-2 font-mono text-lg font-bold text-sky-400">
              <Database className="h-4 w-4" />
              {info?.total_items ?? 0}
            </p>
          </div>
        </section>

        <section className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
          {renderNodeCard('Backend 1 (backend-primary)', be1, '/be1-admin', 'Prioritas Utama • Port 8001')}
          {renderNodeCard('Backend 2 (backend-standby)', be2, '/be2-admin', 'Mode Standby / Backup • Port 8002')}
        </section>

        <div className="mt-4 flex flex-wrap gap-3">
          <button
            onClick={triggerBurst}
            disabled={burstRunning}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            <Zap className="h-4 w-4" />
            {burstRunning ? 'Menjalankan Burst...' : 'Kirim 60 Request Paralel'}
          </button>
          <button
            onClick={pollAll}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-4 py-2 text-sm text-slate-200 hover:bg-slate-800"
          >
            <RefreshCw className="h-4 w-4" />
            Refresh Manual
          </button>
        </div>

        <section className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-2">
            <h2 className="mb-3 text-sm font-semibold text-slate-200">Grafik Latency Real-time (ms)</h2>
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={history}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                  <XAxis dataKey="time" stroke="#64748b" fontSize={11} />
                  <YAxis stroke="#64748b" fontSize={11} />
                  <Tooltip contentStyle={{ backgroundColor: '#0f172a', borderColor: '#334155', fontSize: '12px' }} />
                  <Line type="monotone" dataKey="latency" stroke="#38bdf8" strokeWidth={2} dot={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <h2 className="mb-3 text-sm font-semibold text-slate-200">Total Request per Backend</h2>
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={hitsData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                  <XAxis dataKey="name" stroke="#64748b" fontSize={12} />
                  <YAxis stroke="#64748b" fontSize={11} />
                  <Tooltip contentStyle={{ backgroundColor: '#0f172a', borderColor: '#334155', fontSize: '12px' }} />
                  <Bar dataKey="hits" radius={[6, 6, 0, 0]}>
                    {hitsData.map((entry, idx) => (
                      <Cell key={idx} fill={entry.fill} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </section>

        <section className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-200">
              <Plus className="h-4 w-4 text-sky-400" />
              Uji Transaksi Database (Melalui HAProxy)
            </h2>
            <form onSubmit={submitItem} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <input
                type="text"
                placeholder="Nama item"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm focus:border-sky-500 focus:outline-none"
                required
              />
              <input
                type="text"
                placeholder="Kategori"
                value={form.category}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm focus:border-sky-500 focus:outline-none"
                required
              />
              <input
                type="number"
                step="0.01"
                placeholder="Harga"
                value={form.price}
                onChange={(e) => setForm({ ...form, price: e.target.value })}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm focus:border-sky-500 focus:outline-none"
                required
              />
              <button
                type="submit"
                className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500 sm:col-span-3"
              >
                <Send className="h-4 w-4" />
                Simpan ke PostgreSQL
              </button>
            </form>

            <div className="mt-4 max-h-64 overflow-y-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-slate-400">
                  <tr>
                    <th className="py-2">Nama</th>
                    <th className="py-2">Harga</th>
                    <th className="py-2">Diproses Oleh</th>
                    <th className="py-2 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {items.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-4 text-center text-slate-500">Belum ada data transaksi.</td>
                    </tr>
                  ) : (
                    items.slice(0, 15).map((item) => (
                      <tr key={item.id}>
                        <td className="py-2 font-medium text-slate-200">{item.name}</td>
                        <td className="py-2 font-mono text-slate-300">Rp {item.price.toLocaleString('id-ID')}</td>
                        <td className="py-2">
                          <span className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${item.served_by === 'backend-primary' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-500/15 text-amber-300'}`}>
                            {item.served_by}
                          </span>
                        </td>
                        <td className="py-2 text-right">
                          <button onClick={() => removeItem(item.id)} className="text-slate-500 hover:text-rose-400">
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-200">
              <ShieldAlert className="h-4 w-4 text-rose-400" />
              Log Failover & Status Push Notif WhatsApp
            </h2>
            <div className="max-h-96 overflow-y-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-slate-400">
                  <tr>
                    <th className="py-2">Node</th>
                    <th className="py-2">Transisi</th>
                    <th className="py-2">Alasan</th>
                    <th className="py-2">WA</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {events.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-4 text-center text-slate-500">Belum ada event failover tercatat.</td>
                    </tr>
                  ) : (
                    events.map((ev) => (
                      <tr key={ev.id}>
                        <td className="py-2 font-mono text-slate-200">{ev.node_id}</td>
                        <td className="py-2">
                          <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${STATE_BADGE[ev.current_state] || ''}`}>
                            {ev.previous_state} → {ev.current_state}
                          </span>
                        </td>
                        <td className="py-2 text-slate-400">{ev.reason}</td>
                        <td className="py-2">
                          <span className={`rounded px-1.5 py-0.5 text-[10px] ${ev.wa_sent ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-700 text-slate-300'}`}>
                            {ev.wa_sent ? 'Terkirim' : 'Dry-Run'}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      </div>
    </div>
  )
}
