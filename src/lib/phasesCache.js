// Jeff, 2026-12-27: Supabase log ingestion was close to the 1 GB Free quota again and the
// API gateway log (one line per request) is almost all of it. training_journey_phases is a
// 4-row table that only an admin ever edits (PhaseSettingTab.jsx), yet the Dashboard layout,
// the roster week table, the roster entry grid and Learning Tracker each fetched it on every
// mount. This keeps one copy in memory for a few minutes and shares a request that is already
// in flight, so those screens cost one request per PHASES_TTL_MS instead of one per open.
// Only a successful result is cached; PhaseSettingTab calls invalidatePhases() after saving,
// and a page reload always starts empty.
import { supabase } from './supabaseClient'

const PHASES_TTL_MS = 5 * 60 * 1000
let cached = null
let cachedAt = 0
let inFlight = null

export function fetchPhases() {
  if (cached && Date.now() - cachedAt < PHASES_TTL_MS) return Promise.resolve(cached)
  if (inFlight) return inFlight
  inFlight = supabase
    .from('training_journey_phases')
    .select('*')
    .order('phase_number')
    .then(({ data, error }) => {
      if (!error && data) {
        cached = data
        cachedAt = Date.now()
      }
      return data ?? []
    })
    .finally(() => {
      inFlight = null
    })
  return inFlight
}

export function invalidatePhases() {
  cached = null
  cachedAt = 0
}
