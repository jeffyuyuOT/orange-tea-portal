import { useEffect, useState } from 'react'
import { supabase } from './supabaseClient'
import { useAuth } from './AuthContext'

// Jeff, 2026-12-03: Leave > Manager's leave is only for admin/developer and for shop managers whose
// shop is on the admin's "can see Manager's leave" list (Roster Hub > Setting > Leave limits, bottom).
// The database decides (can_view_manager_leave) so the tab and the data always agree.
export function useCanViewManagerLeave() {
  const { profile } = useAuth()
  const [canView, setCanView] = useState(false)

  useEffect(() => {
    if (!profile?.id) {
      setCanView(false)
      return
    }
    // Only these roles can ever pass — skip the round trip for everyone else.
    if (!['admin', 'developer', 'shop_manager'].includes(profile.role)) {
      setCanView(false)
      return
    }
    let cancelled = false
    supabase.rpc('can_view_manager_leave').then(({ data, error }) => {
      if (!cancelled) setCanView(!error && data === true)
    })
    return () => {
      cancelled = true
    }
  }, [profile?.id, profile?.role, profile?.primary_store_id])

  return canView
}

// Other shops' managers' leave overlapping [startIso, endIso). Returns [] when the caller can't view it.
export async function loadManagerLeave(startIso, endIso) {
  const { data, error } = await supabase.rpc('manager_leave_overview', { p_from: startIso, p_to: endIso })
  if (error) {
    console.error('load manager leave failed', error)
    return []
  }
  return data ?? []
}

// One manager's leave can be registered at several shops (one row per shop). Fold those copies into a
// single entry (same person + start + end + reason) that lists every shop it applies to.
export function groupManagerLeave(rows) {
  const groups = new Map()
  rows.forEach((l) => {
    const key = `${l.profile_id}|${l.start_at}|${l.end_at}|${l.reason ?? ''}`
    const g = groups.get(key)
    if (g) {
      if (!g.storeNames.includes(l.store_name)) g.storeNames.push(l.store_name)
    } else {
      groups.set(key, { ...l, storeNames: [l.store_name] })
    }
  })
  return Array.from(groups.values())
}
