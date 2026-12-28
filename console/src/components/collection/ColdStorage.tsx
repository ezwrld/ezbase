import { useCallback, useEffect, useState } from 'react'
import { Loader2, Pause, Snowflake } from 'lucide-react'
import { api, bytes, dbBase, num } from '@/lib/api'

type State = 'archiving' | 'restoring' | 'rekeying' | 'waiting for vacuum' | 'vacuuming' | 'shrinking' | 'waiting for disk' | 'rebuilding indexes' | 'waiting for index' | 'paused: disk full' | null
type Stats = {
  count: number
  hot?: { rows: number; bytes: number }
  cold?: { rows: number; bytes: number; rawBytes: number; blocks: number }
  afterDays?: number | null
  state?: State
  disk?: { needed: number; free: number } | null
  writable?: boolean
}

const WORKING: State[] = ['archiving', 'restoring', 'rekeying', 'vacuuming', 'shrinking', 'rebuilding indexes']

const HOT = '#3f3f46'
const COLD = '#7dd3fc'

function Split({ label, hot, cold, format }: { label: string; hot: number; cold: number; format: (n: number) => string }) {
  const total = hot + cold
  const coldPct = total ? (cold / total) * 100 : 0
  return (
    <div className="grid grid-cols-[44px_1fr_120px_120px] items-center gap-3 text-xs">
      <span className="text-zinc-500">{label}</span>
      <div className="flex h-2 overflow-hidden rounded-full bg-zinc-100">
        <div style={{ width: `${100 - coldPct}%`, background: HOT }} />
        <div style={{ width: `${coldPct}%`, minWidth: cold ? 2 : 0, background: COLD }} />
      </div>
      <span className="text-right font-mono tabular-nums text-zinc-800">{format(hot)}</span>
      <span className="text-right font-mono tabular-nums text-sky-700">{format(cold)}</span>
    </div>
  )
}

/** Hot and cold rows and disk for one collection, with its cold.json setting. */
export function ColdStorage({ database, collection }: { database: string; collection: string }) {
  const [stats, setStats] = useState<Stats | null>(null)
  const [editing, setEditing] = useState(false)
  const [days, setDays] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const base = `${dbBase(database)}/collections/${encodeURIComponent(collection)}`

  const load = useCallback(() => api<Stats>(`${base}/stats`).then(setStats).catch(() => {}), [base])
  useEffect(() => {
    setStats(null)
    setEditing(false)
    load()
    const t = setInterval(load, 5000)
    return () => clearInterval(t)
  }, [load])

  const save = async (afterDays: number | null) => {
    setBusy(true)
    setError(null)
    try {
      await api(`/api/cold/collections/${encodeURIComponent(collection)}`, { method: 'PUT', body: JSON.stringify({ afterDays }) })
      setEditing(false)
      await load()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const declareCreated = async () => {
    setBusy(true)
    setError(null)
    try {
      const { declared } = await api<{ declared: { equals?: string[]; orderedBy?: string }[] }>(`${base}/indexes`)
      const current = declared.map(({ equals, orderedBy }) => ({ ...(equals?.length ? { equals } : {}), ...(orderedBy ? { orderedBy } : {}) }))
      await api(`/api/indexes/collections/${encodeURIComponent(collection)}`, { method: 'PUT', body: JSON.stringify({ indexes: [...current, { orderedBy: 'created' }] }) })
      await load()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (!stats) return null
  const on = stats.afterDays != null
  const cold = stats.cold
  const hot = stats.hot

  const editor = (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        const n = Number(days)
        if (Number.isInteger(n) && n >= 1) save(n)
      }}
      className="flex items-center gap-2"
    >
      <Snowflake className="h-3.5 w-3.5 text-sky-500" />
      <span className="text-zinc-600">Cold after</span>
      <input
        type="number"
        min={1}
        value={days}
        onChange={(e) => setDays(e.target.value)}
        className="w-16 rounded border border-zinc-300 px-2 py-0.5 text-right font-mono tabular-nums text-zinc-900 outline-none focus:border-sky-500"
        autoFocus
      />
      <span className="text-zinc-600">days</span>
      <button type="submit" disabled={busy || !(Number(days) >= 1)} className="rounded bg-sky-500 px-2.5 py-0.5 font-medium text-white hover:bg-sky-600 disabled:bg-zinc-300">
        Save
      </button>
      {on && (
        <button type="button" disabled={busy} onClick={() => save(null)} className="rounded border border-zinc-200 px-2.5 py-0.5 text-zinc-700 hover:bg-zinc-50">
          Turn off
        </button>
      )}
      <button type="button" onClick={() => setEditing(false)} className="px-1.5 py-0.5 text-zinc-500 hover:text-zinc-800">
        Cancel
      </button>
      {on && cold && cold.rows > 0 && (
        <span className="text-zinc-500">
          <span className="font-mono tabular-nums text-zinc-700">{num(cold.rows)}</span> rows back hot
        </span>
      )}
    </form>
  )

  if (!on && !cold?.rows) {
    return (
      <div className="flex items-center px-6 pb-2 text-xs">
        {editing ? editor : (
          <button type="button" onClick={() => { setDays('30'); setEditing(true) }} className="flex items-center gap-1.5 text-zinc-400 hover:text-sky-600">
            <Snowflake className="h-3.5 w-3.5" /> Cold storage off
          </button>
        )}
        {error && <span className="ml-3 text-red-600">{error}</span>}
      </div>
    )
  }

  return (
    <div className="mx-6 mb-3 rounded-md border border-zinc-200 bg-white px-4 py-3">
      <div className="mb-2.5 flex items-center justify-between text-xs">
        {editing ? editor : (
          <div className="flex items-center gap-2">
            <Snowflake className="h-3.5 w-3.5 text-sky-500" />
            {on ? (
              <span className="text-zinc-700">Cold after <span className="font-mono tabular-nums font-medium text-zinc-900">{stats.afterDays}</span> days</span>
            ) : (
              <span className="text-zinc-700">Off</span>
            )}
            {stats.writable !== false && (
              <button type="button" onClick={() => { setDays(String(stats.afterDays ?? 30)); setEditing(true) }} className="text-sky-600 hover:text-sky-800">
                Edit
              </button>
            )}
          </div>
        )}
        <div className="flex items-center gap-3">
          {stats.state && WORKING.includes(stats.state) ? (
            <span className="flex items-center gap-1.5 text-sky-700">
              <Loader2 className="h-3 w-3 animate-spin" /> {stats.state}
            </span>
          ) : stats.state === 'waiting for vacuum' ? (
            <span className="flex items-center gap-1.5 text-zinc-500">
              <Pause className="h-3 w-3" /> {stats.state}
            </span>
          ) : stats.state === 'waiting for disk' && stats.disk ? (
            <span className="flex items-center gap-1.5 text-amber-700">
              <Pause className="h-3 w-3" /> {stats.state}
              <span className="font-mono tabular-nums">{bytes(stats.disk.free)} free / {bytes(stats.disk.needed)}</span>
            </span>
          ) : stats.state === 'waiting for index' ? (
            <span className="flex items-center gap-2 text-amber-700">
              needs <span className="font-mono">{'{ orderedBy: created }'}</span>
              <button type="button" disabled={busy} onClick={declareCreated} className="rounded bg-amber-500 px-2 py-0.5 font-medium text-white hover:bg-amber-600 disabled:opacity-50">
                Declare
              </button>
            </span>
          ) : stats.state ? (
            <span className="text-red-600">{stats.state}</span>
          ) : null}
          <span className="flex items-center gap-1.5 text-zinc-500"><span className="h-2 w-2 rounded-full" style={{ background: HOT }} />hot</span>
          <span className="flex items-center gap-1.5 text-zinc-500"><span className="h-2 w-2 rounded-full" style={{ background: COLD }} />cold</span>
        </div>
      </div>
      {error && <div className="mb-2 text-xs text-red-600">{error}</div>}
      <div className="grid gap-1.5">
        <Split label="Rows" hot={hot?.rows ?? stats.count} cold={cold?.rows ?? 0} format={num} />
        <Split label="Disk" hot={hot?.bytes ?? 0} cold={cold?.bytes ?? 0} format={bytes} />
      </div>
    </div>
  )
}
