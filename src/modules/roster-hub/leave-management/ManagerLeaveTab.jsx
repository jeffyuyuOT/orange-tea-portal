import { useEffect, useMemo, useState } from 'react'
import LoadingSpinner, { EmptyState } from '../../../components/ui/LoadingSpinner'
import { rosterDisplayName } from '../../../lib/excelRoster'
import { loadManagerLeave, groupManagerLeave } from '../../../lib/managerLeave'
import { MONTH_NAMES, MonthTimelineView, MonthTimelineViewMobile } from './LeaveScheduleTab'

// Jeff, 2026-12-03: "Manager's leave" — the leave of shop managers across shops, for admin and for
// managers whose shop is on the admin's list (Roster Hub > Setting > Leave limits, bottom). Same
// month timeline as Leave Schedule; the database (manager_leave_overview) decides what comes back.
export default function ManagerLeaveTab() {
  const today = new Date()
  const [viewYear, setViewYear] = useState(today.getFullYear())
  const [viewMonth, setViewMonth] = useState(today.getMonth())
  const [leaves, setLeaves] = useState([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    const monthStart = new Date(viewYear, viewMonth, 1)
    const monthEndExclusive = new Date(viewYear, viewMonth + 1, 1)
    loadManagerLeave(monthStart.toISOString(), monthEndExclusive.toISOString()).then((rows) => {
      if (cancelled) return
      setLeaves(groupManagerLeave(rows))
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [viewYear, viewMonth])

  function goToMonth(delta) {
    const next = new Date(viewYear, viewMonth + delta, 1)
    setViewYear(next.getFullYear())
    setViewMonth(next.getMonth())
  }

  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate()

  // One row per manager; the shops the leave applies to ride along in the tooltip / tap panel text.
  const rows = useMemo(() => {
    const byProfile = new Map()
    leaves.forEach((l) => {
      if (!byProfile.has(l.profile_id)) {
        byProfile.set(l.profile_id, { profileId: l.profile_id, name: rosterDisplayName(l), entries: [] })
      }
      byProfile.get(l.profile_id).entries.push({
        ...l,
        reason: `${l.storeNames.join(', ')}${l.reason ? ` — ${l.reason}` : ''}`,
      })
    })
    return Array.from(byProfile.values()).sort((a, b) => a.name.localeCompare(b.name))
  }, [leaves])

  return (
    <div>
      <p className="mb-3 text-sm text-gray-500">
        Leave booked by shop managers at the participating shops. Hover (or tap) a bar to see which shop(s) it applies to.
      </p>
      <div className="mb-4 flex items-center gap-2">
        <button
          onClick={() => goToMonth(-1)}
          className="shrink-0 rounded-md border border-brand-200 px-2 py-1 text-sm text-brand-600 hover:bg-brand-50"
        >
          ‹
        </button>
        <select className="input !w-20 shrink-0" value={viewYear} onChange={(e) => setViewYear(Number(e.target.value))}>
          {Array.from({ length: 5 }, (_, i) => today.getFullYear() - 2 + i).map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
        <select className="input !w-32 shrink-0" value={viewMonth} onChange={(e) => setViewMonth(Number(e.target.value))}>
          {MONTH_NAMES.map((m, i) => (
            <option key={m} value={i}>
              {m}
            </option>
          ))}
        </select>
        <button
          onClick={() => goToMonth(1)}
          className="shrink-0 rounded-md border border-brand-200 px-2 py-1 text-sm text-brand-600 hover:bg-brand-50"
        >
          ›
        </button>
      </div>

      {loading ? (
        <LoadingSpinner />
      ) : !rows.length ? (
        <EmptyState label="No manager leave this month." />
      ) : (
        <>
          <div className="hidden sm:block">
            <MonthTimelineView rows={rows} year={viewYear} month={viewMonth} daysInMonth={daysInMonth} />
          </div>
          <div className="sm:hidden">
            <MonthTimelineViewMobile rows={rows} year={viewYear} month={viewMonth} daysInMonth={daysInMonth} />
          </div>
        </>
      )}
    </div>
  )
}
