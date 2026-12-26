import { useState } from 'react'
import { Loader2, Pause, Snowflake } from 'lucide-react'
import { api, bytes, dbBase, num } from '@/lib/api'

type State =
  | 'archiving' | 'restoring' | 'rekeying' | 'waiting for vacuum' | 'vacuuming' | 'rebuilding indexes' | 'waiting for index' | 'paused: disk full'
  | 'moving to arctic' | 'bringing back from arctic' | 'waiting for destination' | 'destination unreachable' | 'destination error' | null
export type Stats = {
  count: number
  hot?: { rows: number; bytes: number }
  cold?: { rows: number; bytes: number; rawBytes: number; blocks: number }
  /** `bytes` is what the rows still take on this server, `objectBytes` what they take in the bucket. */
  arctic?: { rows: number; bytes: number; objectBytes: number } | null
  afterDays?: number | null
  arcticAfterDays?: number | null
  state?: State
  writable?: boolean
}

const WORKING: State[] = ['archiving', 'restoring', 'rekeying', 'vacuuming', 'rebuilding indexes', 'moving to arctic', 'bringing back from arctic']

type Tier = 'hot' | 'cold' | 'arctic'
const TIER: Record<Tier, { color: string; text: string }> = {
  hot: { color: '#3f3f46', text: 'text-zinc-800' },
  cold: { color: '#7dd3fc', text: 'text-sky-700' },
  arctic: { color: '#0d9488', text: 'text-teal-700' },
}

type Amounts = Partial<Record<Tier, number>>

function Split({ label, amounts, format }: { label: string; amounts: Amounts; format: (n: number) => string }) {
  const parts = Object.entries(amounts) as [Tier, number][]
  const total = parts.reduce((sum, [, n]) => sum + n, 0)
  return (
    <div className={`grid items-center gap-3 text-xs ${parts.length === 3 ? 'grid-cols-[44px_1fr_88px_88px_88px]' : 'grid-cols-[44px_1fr_120px_120px]'}`}>
      <span className="text-zinc-500">{label}</span>
      <div className="flex h-2 overflow-hidden rounded-full bg-zinc-100">
        {parts.map(([tier, n]) => (
          <div key={tier} style={{ width: `${total ? (n / total) * 100 : 0}%`, minWidth: n ? 2 : 0, background: TIER[tier].color }} />
        ))}
      </div>
      {parts.map(([tier, n]) => (
        <span key={tier} className={`text-right font-mono tabular-nums ${TIER[tier].text}`}>{format(n)}</span>
      ))}
    </div>
  )
}

function After({ tier, days }: { tier: string; days: number }) {
  return <span className="text-zinc-700">{tier} after <span className="font-mono tabular-nums font-medium text-zinc-900">{days}</span> days</span>
}

/** Where one collection's rows are and the disk they take, with its cold.json setting. */
export function ColdStorage({ database, collection, stats, reload }: { database: string; collection: string; stats: Stats; reload: () => Promise<void> }) {
  const [editing, setEditing] = useState(false)
  const [days, setDays] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const base = `${dbBase(database)}/collections/${encodeURIComponent(collection)}`

  const edit = (current: number) => {
    setDays(String(current))
    setError(null)
    setEditing(true)
  }

  const cancel = () => {
    setError(null)
    setEditing(false)
  }

  const save = async (afterDays: number | null) => {
    setBusy(true)
    setError(null)
    try {
      await api(`/api/cold/collections/${encodeURIComponent(collection)}`, { method: 'PUT', body: JSON.stringify({ afterDays }) })
      setEditing(false)
      await reload()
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
      await reload()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const { hot, cold, arctic } = stats
  const on = stats.afterDays != null
  const packed = (cold?.rows ?? 0) + (arctic?.rows ?? 0)
  const withArctic = !!arctic?.rows || stats.arcticAfterDays != null
  const tiers: Tier[] = withArctic ? ['hot', 'cold', 'arctic'] : ['hot', 'cold']

  const editor = (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        const n = Number(days)
        if (Number.isInteger(n) && n >= 1) save(n)
      }}
      className="flex flex-wrap items-center gap-2"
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
      {stats.arcticAfterDays != null && <span className="mx-1"><After tier="Arctic" days={stats.arcticAfterDays} /></span>}
      <button type="submit" disabled={busy || !(Number(days) >= 1)} className="rounded bg-sky-500 px-2.5 py-0.5 font-medium text-white hover:bg-sky-600 disabled:bg-zinc-300">
        Save
      </button>
      {on && (
        <button type="button" disabled={busy} onClick={() => save(null)} className="rounded border border-zinc-200 px-2.5 py-0.5 text-zinc-700 hover:bg-zinc-50">
          Turn off
        </button>
      )}
      <button type="button" onClick={cancel} className="px-1.5 py-0.5 text-zinc-500 hover:text-zinc-800">
        Cancel
      </button>
      {on && packed > 0 && (
        <span className="text-zinc-500">
          <span className="font-mono tabular-nums text-zinc-700">{num(packed)}</span> rows back hot
        </span>
      )}
    </form>
  )

  if (!on && !packed && !stats.state) {
    return (
      <div className="flex items-center px-6 pb-2 text-xs">
        {editing ? editor : (
          <button type="button" onClick={() => edit(30)} className="flex items-center gap-1.5 text-zinc-400 hover:text-sky-600">
            <Snowflake className="h-3.5 w-3.5" /> Cold storage off
          </button>
        )}
        {error && <span className="ml-3 text-red-600">{error}</span>}
      </div>
    )
  }

  return (
    <div className="mx-6 mb-3 rounded-md border border-zinc-200 bg-white px-4 py-3">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs">
        {editing ? editor : (
          <div className="flex items-center gap-2">
            <Snowflake className="h-3.5 w-3.5 text-sky-500" />
            {stats.afterDays != null ? <After tier="Cold" days={stats.afterDays} /> : <span className="text-zinc-700">Off</span>}
            {stats.arcticAfterDays != null && <span className="mx-1"><After tier="Arctic" days={stats.arcticAfterDays} /></span>}
            {stats.writable !== false && (
              <button type="button" onClick={() => edit(stats.afterDays ?? 30)} className="text-sky-600 hover:text-sky-800">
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
          ) : stats.state === 'waiting for vacuum' || stats.state === 'waiting for destination' ? (
            <span className="flex items-center gap-1.5 text-zinc-500">
              <Pause className="h-3 w-3" /> {stats.state}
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
          {tiers.map((tier) => (
            <span key={tier} className="flex items-center gap-1.5 text-zinc-500"><span className="h-2 w-2 rounded-full" style={{ background: TIER[tier].color }} />{tier}</span>
          ))}
        </div>
      </div>
      {error && <div className="mb-2 text-xs text-red-600">{error}</div>}
      <div className="grid gap-1.5">
        <Split label="Rows" amounts={{ hot: hot?.rows ?? stats.count, cold: cold?.rows ?? 0, ...(withArctic && { arctic: arctic?.rows ?? 0 }) }} format={num} />
        <Split label="Disk" amounts={{ hot: hot?.bytes ?? 0, cold: cold?.bytes ?? 0, ...(withArctic && { arctic: arctic?.bytes ?? 0 }) }} format={bytes} />
        {!!arctic?.rows && (
          <div className="flex justify-between text-xs">
            <span className="text-zinc-500">Bucket</span>
            <span className={`font-mono tabular-nums ${TIER.arctic.text}`}>{bytes(arctic.objectBytes)}</span>
          </div>
        )}
      </div>
    </div>
  )
}
