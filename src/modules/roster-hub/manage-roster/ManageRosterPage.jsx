import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { addDays, format, parseISO } from 'date-fns'
import { supabase } from '../../../lib/supabaseClient'
import { useAuth } from '../../../lib/AuthContext'
import Button from '../../../components/ui/Button'
import Modal from '../../../components/ui/Modal'
import RosterEntryGrid, { formatHourForDisplay } from './RosterEntryGrid'
import RosterSummaryView from './RosterSummaryView'
import UnderstaffedWarnings, { computeUnderstaffedWarnings } from './UnderstaffedWarnings'
import ImportReconcileModal from './ImportReconcileModal'
import {
  downloadRosterTemplate,
  parseRosterGrid,
  decimalToTime,
  timeToDecimal,
  rosterDisplayName,
  buildReconcilePlan,
  pendingAsStaff,
  pendingRosterName,
} from '../../../lib/excelRoster'
import { NON_ROSTER_STAFF_ROLES } from '../../../lib/permissions'
import { loadWeekAvailabilityForProfiles } from '../../../lib/availability'
import { isActiveStoreMember } from '../../../lib/storeVisibility'
import { thisWeekStart } from '../shared/rosterWeeks'

// Jeff, 2026-10-30: Underwood's Penny typed shift times like "1030" (meant
// as 10:30) straight into a Start/End cell instead of the decimal hours the
// grid actually expects ("10.5") — HourInput is a plain type="number"
// input, so a value like 1030 is a perfectly valid NUMBER as far as the
// browser's concerned, nothing stopped her from Saving/Publishing it, and
// decimalToTime(1030) downstream just builds "1030:00:00" without checking
// it's sane either. That got written to roster_entries, and every staff
// member who then opened their roster saw that shift as blank (whatever
// rendered minutesToLabel(1030 * 60) — ≥1440 minutes, so it clamps back to
// midnight — or formatted the stored value, came out meaningless).
//
// This catches exactly that class of typo — a decimal-hour value nowhere
// near a real shift time — before Save/Submit can reach persist() at all.
// MAX_SHIFT_HOUR is deliberately generous (30 = 6am the NEXT day) so it
// never rejects a real late-closing shift; a bare "HHMM" typo (930, 1030,
// 1800, 2200…) is always far past that no matter what time was meant.
// Jeff, 2026-10-30: "action按鈕上面新增輸入格式...然後save和publish時的格式
// 檢查邏輯也要跟著變" — RosterEntryGrid's HourInput now parses whatever's
// typed (1030, or 10.5) into canonical decimal hours itself, per whichever
// of these two formats is currently selected (see its own comment for the
// full mechanics) — so by the time an entry ever reaches `entries` here,
// it's already the right decimal regardless of which format was used to
// type it. That means this function's actual CHECK doesn't need to change
// per format at all (a bad value is a bad value once it's decimal) — only
// the blocking modal's wording below needs to match whichever format is
// currently on screen, since that's what the manager needs to go fix it.
const TIME_FORMAT_OPTIONS = [
  { value: 'decimal', label: 'Decimal hours', example: '10.5 = 10:30' },
  { value: 'compact', label: 'Compact Time Format', example: '1030 = 10:30' },
]
const MAX_SHIFT_HOUR = 30
function findInvalidTimeEntries(entries) {
  const bad = []
  entries.forEach((entry) => {
    ;['startTime', 'endTime'].forEach((field) => {
      const raw = entry[field]
      if (raw === '' || raw == null) return
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 0 || n > MAX_SHIFT_HOUR) {
        bad.push({ staffName: entry.staffName, date: entry.date, field, value: raw })
      }
    })
  })
  return bad
}

export default function ManageRosterPage() {
  const { currentStoreId, accessibleStores, profile, refreshRosterUpdates, refreshBulletinUpdates } = useAuth()
  const location = useLocation()
  const [weekStart, setWeekStart] = useState('')
  const [entries, setEntries] = useState([])
  // Jeff, 2026-10-30: which way Start/End cells are typed/read in the grid
  // below — see TIME_FORMAT_OPTIONS above and HourInput's own comment in
  // RosterEntryGrid.jsx for the full picture. Remembered per-browser via
  // localStorage (not per-store/DB — it's just how THIS manager likes to
  // type, same convenience as a keyboard layout choice, not roster data),
  // so it doesn't reset back to Decimal every time this page is reopened.
  const [timeInputFormat, setTimeInputFormat] = useState(() => {
    try {
      const saved = localStorage.getItem('ot-portal:roster-time-input-format')
      return saved === 'compact' ? 'compact' : 'decimal'
    } catch {
      return 'decimal'
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem('ot-portal:roster-time-input-format', timeInputFormat)
    } catch {
      // best-effort — a private window or blocked storage just means this
      // falls back to the 'decimal' default next time, nothing breaks.
    }
  }, [timeInputFormat])
  const [notes, setNotes] = useState('')
  const [staff, setStaff] = useState([])
  const [pendingStaff, setPendingStaff] = useState([])
  const [rules, setRules] = useState([])
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  // Set whenever the grid (from typing, "+ Add row", or an Excel upload)
  // has a name that doesn't match anyone known for this store even after
  // typo-tolerant matching — see handleUpload/persist/buildReconcilePlan.
  // `saveStatus` is set when this review was triggered by Save/Submit
  // (rather than by an upload), so confirming it also completes that save.
  const [importReview, setImportReview] = useState(null)
  // Jeff, 2026-10-01: "understaffed slots平常不顯示，在按Save和Submit才跳出
  // 視窗提示，但還是可以繼續儲存跟發布" — { status, warnings } while the
  // confirm popup is up (status is whichever of 'draft'/'submitted' Save/
  // Submit was clicked with), null otherwise. Set by handleSaveOrSubmit
  // below instead of persist() running immediately — a soft warning the
  // manager can look at and still choose to save/publish past, not a block.
  const [understaffedConfirm, setUnderstaffedConfirm] = useState(null)
  // Jeff, 2026-10-01: "action裡新增clear, 如果按clear消除表格載入的資料，給
  // 有時候存好草稿(save not publish)但要清除資料時重做班表用。但已發布的班
  // 表如果清除並發布的話會跳出警示視窗確認" — `loadedPeriodStatus` tracks
  // whichever roster_periods row is currently loaded for this week ('draft'/
  // 'submitted'/null for "nothing saved yet"), refreshed by the week-loading
  // effect below every time the week or store changes. `clearedFromPublished`
  // only turns true when Clear is used while that loaded period was already
  // 'submitted' (published) — Jeff's "已發布的班表...清除" case specifically,
  // not a draft being cleared and redone, which needs no extra warning at
  // all. `clearPublishConfirm` is the { status } for that one special
  // confirm popup, separate from the ordinary understaffedConfirm below
  // since it's about a different risk (wiping a LIVE published roster, not
  // staffing levels) and can apply even when staffing itself looks fine.
  const [loadedPeriodStatus, setLoadedPeriodStatus] = useState(null)
  // Jeff, 2026-10-12: "brookside的10/12-10/18的班表...今天早上在bulletin的
  // roster裡看不見了" — root-caused to a race in the "already published" Save
  // block right below: it compares against `loadedPeriodStatus`, which only
  // gets set once the week-loading effect's fetch resolves. Switching to an
  // already-published week and clicking "Save (not published)" before that
  // fetch finishes meant the block was still comparing against the PREVIOUS
  // week's (or the initial null) status, so a plain Save could slip through
  // and silently demote a live, published week back to draft (status +
  // submitted_at get overwritten by the very next doPersist, with no
  // deletion and no trace left behind — exactly why the roster itself still
  // looked intact everywhere else, just missing from Bulletin's "submitted
  // only" Roster tab). `loadingPeriod` tracks that fetch so Save/Submit can
  // be disabled until it's actually known which status this week is at.
  const [loadingPeriod, setLoadingPeriod] = useState(false)
  const [clearedFromPublished, setClearedFromPublished] = useState(false)
  const [clearPublishConfirm, setClearPublishConfirm] = useState(null)
  // Jeff, 2026-10-03: "已經publish的班表，只能用publish蓋過，不能用save(not
  // publish讓它變成not publish)...按save (not publish)，要跳出警示視窗說此班
  // 表已經發布，只能用publish去更改" — once a week is live (loadedPeriodStatus
  // 'submitted'), Save (not published) is blocked outright, not just soft-
  // warned: persist(status) always upserts roster_periods.status to whatever
  // was clicked (see persist() below), so a plain Save on a published week
  // would silently demote it back to an unpublished draft — this is a true
  // block (an info popup with nothing to click past), unlike the understaffed
  // warning above or the Clear-then-Submit confirm below, both of which are
  // fine to save/publish through once acknowledged.
  const [publishedDraftBlocked, setPublishedDraftBlocked] = useState(false)
  // Jeff, 2026-11-28: "做Unpublish（退回草稿)按鈕" — a published week can be pulled back to a draft
  // (e.g. Submit & Publish clicked by mistake). `unpublishConfirm` is the confirm modal's open state.
  const [unpublishConfirm, setUnpublishConfirm] = useState(false)
  // Jeff, 2026-10-30: an outright block, same shape as publishedDraftBlocked
  // above (a plain OK modal, no "do it anyway" escape hatch) — see
  // findInvalidTimeEntries' own comment for why this exists. Holds the list
  // of bad cells (or null when there's nothing wrong) so the modal can name
  // exactly which ones need fixing.
  const [invalidTimeBlocked, setInvalidTimeBlocked] = useState(null)
  // Download template / Upload Excel / Export current grid used to be three
  // separate buttons crowding the toolbar — merged into one "Action"
  // dropdown at the right of the row (see the render below). `fileInputRef`
  // lets the "Upload Excel" menu item open the same hidden file picker the
  // old standalone button/label used to trigger just by being a <label>.
  const [actionMenuOpen, setActionMenuOpen] = useState(false)
  const actionMenuRef = useRef(null)
  const fileInputRef = useRef(null)
  // Which day the mobile day-tabs below currently show (lifted out of
  // RosterEntryGrid, which passes it back down as props).
  const [mobileDayIdx, setMobileDayIdx] = useState(0)
  // Jeff, 2026-11-02: the toolbar's Summary / Input page toggle (it took the
  // spot "View Staff's Availability" used to have). true swaps the entry grid
  // for RosterSummaryView — only offered once this week has a saved or
  // published roster (loadedPeriodStatus, below), see the effect after the
  // availability fetch.
  const [summaryMode, setSummaryMode] = useState(false)
  // Jeff, 2026-10-02: "上面的那一段說明改到instruction小圖示放在submit那一
  // 行的最右邊，點擊圖示在跳出視窗顯示這一段說明" — the "Fill in the grid
  // below..." paragraph that used to sit permanently under the page title
  // (taking up vertical space on every visit, mobile especially) is now
  // only shown on demand, via this ℹ️ icon at the end of the Save/Submit
  // toolbar.
  const [showInstructions, setShowInstructions] = useState(false)
  // Feeds RosterEntryGrid's soft "outside declared availability" warning
  // (task 29) — refetched whenever the staff list or the week being edited
  // changes, so the check is always against the right week's declarations.
  const [availabilityByProfile, setAvailabilityByProfile] = useState({})
  // Jeff, 2026-10-12: "Manage Roaster compares not only with my availability
  // time but also with leave time, prioritizing leave time" — same idea
  // StaffAvailabilityModal already applies to its read-only display
  // (describeDayWithLeave), now extended to RosterEntryGrid's live per-shift
  // warning too. { profileId: [leave_requests rows] } for this week's active
  // leave, fetched alongside availability below.
  const [leavesByProfile, setLeavesByProfile] = useState({})

  useEffect(() => {
    if (!actionMenuOpen) return
    function handleOutsideClick(e) {
      if (actionMenuRef.current && !actionMenuRef.current.contains(e.target)) setActionMenuOpen(false)
    }
    document.addEventListener('click', handleOutsideClick)
    return () => document.removeEventListener('click', handleOutsideClick)
  }, [actionMenuOpen])

  // Staff/Pending-staff removed from THIS store's roster altogether — a ✕
  // next to their name (RosterEntryGrid's `removeRow`) now persists
  // `hidden_from_roster` on their user_stores/roster_pending_staff row
  // (migration 0059_roster_staff_order_and_hide.sql) instead of only
  // hiding them for the currently-open week in local state — a manager
  // restores them (and adds them back into the ordering list) from
  // Roster Hub > Setting > Roster Staff Order, not from here.
  async function persistHideStaff(row) {
    if (row.profileId) {
      await supabase.from('user_stores').update({ hidden_from_roster: true }).match({ profile_id: row.profileId, store_id: currentStoreId })
      setStaff((prev) => prev.filter((s) => s.id !== row.profileId))
    } else if (row.pendingId) {
      await supabase.from('roster_pending_staff').update({ hidden_from_roster: true }).eq('id', row.pendingId)
      setPendingStaff((prev) => prev.filter((p) => p.id !== row.pendingId))
    }
  }

  const storeName = accessibleStores.find((s) => s.id === currentStoreId)?.name ?? ''

  // Jeff, 2026-10-01: "點擊到manage roster頁面預設載入這禮拜頁面(之前好像是
  // 上次排完的班表的下個禮拜，所以之前的邏輯要改掉)" -- always land on the
  // CURRENT calendar week (today's Monday-start week) instead of whichever
  // week happened to follow this store's most recently saved period (that
  // used to mean the page defaulted further and further into the future the
  // more weeks got scheduled ahead). Reaching a week further out — either
  // direction — is purely the "Week starting" date picker's job now, with
  // the Action dropdown's Last/Current/Next week items below covering the
  // common one-week-away cases.
  useEffect(() => {
    if (!currentStoreId) return
    setWeekStart(thisWeekStart())
    // Who's "on" this store's roster — read from user_stores rather than
    // profiles.primary_store_id directly, so an admin (or manager) only
    // shows up in the store(s) they're actually assigned to in User
    // Management, instead of every store just because of their role. See
    // migration 0027's comment: user_stores is backfilled from
    // primary_store_id, so this covers everyone who was already showing up
    // the old way too.
    supabase
      .from('user_stores')
      // roster_display_name lives on user_stores (per store, not on
      // profiles) — someone working at more than one store can be shown
      // under a different name at each, set from that store's Staff
      // Information. Folded back onto the embedded profile below so
      // rosterDisplayName() just reads `.roster_display_name` either way.
      // roster_order/hidden_from_roster (migration
      // 0059_roster_staff_order_and_hide.sql) are Roster Hub > Setting >
      // Roster Staff Order's doing — a ✕ in this grid sets
      // hidden_from_roster (see persistHideStaff above), so someone hidden
      // that way is excluded here entirely rather than only for one week.
      // qualified (profiles.qualified, migration 0049_staff_qualified.sql)
      // is what RosterEntryGrid uses to show a not-yet-Qualified staff
      // member's name/shift time in red. training_journey_phase/
      // has_master_title (Training Journey spec, point 6) are the same
      // idea's successor — RosterEntryGrid reads them instead, under
      // whichever Roster Name Display Format System Setting has chosen.
      .select(
        'roster_display_name, roster_order, hidden_from_roster, profiles(id, first_name, last_name, email, is_active, role, qualified, primary_store_id, join_store_activity, training_journey_phase, has_master_title)'
      )
      .eq('store_id', currentStoreId)
      .order('roster_order')
      .then(({ data }) => {
        // training/qr_code_maker accounts don't get scheduled at all (per
        // Jeff — they don't work store shifts), so they never auto-populate
        // onto this grid the way real staff do. developer is deliberately
        // NOT in this list (see NON_ROSTER_STAFF_ROLES) — it can be
        // scheduled like any other role once assigned to a store. Someone
        // whose "also belong to" membership at this store has Join store
        // activity unchecked (isActiveStoreMember, migration 0064) can
        // still view this store, but doesn't get auto-populated onto its
        // roster grid.
        const list = (data ?? [])
          .filter(
            (r) =>
              r.profiles?.is_active &&
              !NON_ROSTER_STAFF_ROLES.includes(r.profiles.role) &&
              !r.hidden_from_roster &&
              isActiveStoreMember(r.profiles, currentStoreId)
          )
          .map((r) => ({ ...r.profiles, roster_display_name: r.roster_display_name, roster_order: r.roster_order }))
        setStaff(list)
      })
    supabase
      .from('roster_pending_staff')
      .select('*')
      .eq('store_id', currentStoreId)
      .eq('hidden_from_roster', false)
      .order('roster_order')
      .then(({ data }) => setPendingStaff(data ?? []))
    supabase
      .from('roster_staffing_rules')
      .select('*')
      .eq('store_id', currentStoreId)
      .then(({ data }) => setRules(data ?? []))
  }, [currentStoreId])

  // "Load" a period passed via History page navigation state.
  useEffect(() => {
    const loadPeriodId = location.state?.loadPeriodId
    if (!loadPeriodId) return
    ;(async () => {
      const { data: period } = await supabase.from('roster_periods').select('*').eq('id', loadPeriodId).single()
      // roster_display_name is per-store — fetch it for THIS period's
      // store separately rather than embedding it off profiles.
      const [{ data: rows }, { data: nameRows }] = await Promise.all([
        supabase.from('roster_entries').select('*, profiles(first_name, last_name)').eq('roster_period_id', loadPeriodId),
        supabase.from('user_stores').select('profile_id, roster_display_name').eq('store_id', period?.store_id ?? ''),
      ])
      const nameByProfile = new Map((nameRows ?? []).map((r) => [r.profile_id, r.roster_display_name]))
      if (period) {
        setWeekStart(period.week_start_date)
        setNotes(period.notes ?? '')
      }
      setEntries(
        (rows ?? []).map((r) => ({
          profileId: r.profile_id ?? '',
          staffName: r.profiles
            ? rosterDisplayName({ ...r.profiles, roster_display_name: nameByProfile.get(r.profile_id) })
            : r.staff_name_raw ?? '',
          date: r.work_date,
          startTime: timeToDecimal(r.start_time),
          endTime: timeToDecimal(r.end_time),
          breakHours: r.break_half_hours ?? '',
          notes: r.notes ?? '',
        }))
      )
    })()
  }, [location.state])

  // Jeff, 2026-10-01: "進入manage roster頁面預設是載入這禮拜的班表，所以要有
  // 這禮拜班表的資料" — the effect above already lands on the right WEEK
  // (thisWeekStart()), but nothing was actually fetching that week's
  // already-saved roster_periods/roster_entries — `entries` only ever got
  // populated from the database via the loadPeriodId effect above (History
  // page navigation). Opening Manage Roster directly always showed a blank
  // grid, even for a week that already had a saved (draft or published)
  // roster, because nothing queried for it. This fires whenever the week or
  // store being edited changes — by landing on the default week, picking a
  // new Week starting date, or an Action dropdown Last/Current/Next week
  // jump — and loads that week's existing roster_periods row (if any) the
  // same way the loadPeriodId effect above does; no existing period for
  // that week yet (a week nobody's touched) just clears the grid to blank,
  // same as it already did.
  useEffect(() => {
    if (!weekStart || !currentStoreId) return
    let cancelled = false
    // Loading a (possibly different) week starts the Clear-while-published
    // tracking fresh — whatever was cleared before belongs to the PREVIOUS
    // week being edited, not this one.
    setClearedFromPublished(false)
    // See loadingPeriod's declaration above — Save/Submit stay disabled
    // until this fetch resolves, so the "already published" block a few
    // lines below is never checked against a stale/not-yet-loaded status.
    setLoadingPeriod(true)
    ;(async () => {
      const { data: period } = await supabase
        .from('roster_periods')
        .select('*')
        .eq('store_id', currentStoreId)
        .eq('week_start_date', weekStart)
        .maybeSingle()
      if (cancelled) return
      setLoadedPeriodStatus(period?.status ?? null)
      setLoadingPeriod(false)
      if (!period) {
        setEntries([])
        setNotes('')
        return
      }
      setNotes(period.notes ?? '')
      const [{ data: rows }, { data: nameRows }] = await Promise.all([
        supabase.from('roster_entries').select('*, profiles(first_name, last_name)').eq('roster_period_id', period.id),
        supabase.from('user_stores').select('profile_id, roster_display_name').eq('store_id', currentStoreId),
      ])
      if (cancelled) return
      const nameByProfile = new Map((nameRows ?? []).map((r) => [r.profile_id, r.roster_display_name]))
      setEntries(
        (rows ?? []).map((r) => ({
          profileId: r.profile_id ?? '',
          staffName: r.profiles
            ? rosterDisplayName({ ...r.profiles, roster_display_name: nameByProfile.get(r.profile_id) })
            : r.staff_name_raw ?? '',
          date: r.work_date,
          startTime: timeToDecimal(r.start_time),
          endTime: timeToDecimal(r.end_time),
          breakHours: r.break_half_hours ?? '',
          notes: r.notes ?? '',
        }))
      )
    })()
    return () => {
      cancelled = true
    }
  }, [weekStart, currentStoreId])

  useEffect(() => {
    if (!weekStart || !staff.length) {
      setAvailabilityByProfile({})
      setLeavesByProfile({})
      return
    }
    let cancelled = false
    const profileIds = staff.map((s) => s.id)
    // Same "active leave touching this week" query StaffAvailabilityModal
    // already uses, fetched alongside availability so both are ready
    // together for RosterEntryGrid's per-shift check.
    const weekStartDate = parseISO(weekStart)
    const weekEndExclusive = addDays(weekStartDate, 7)
    Promise.all([
      loadWeekAvailabilityForProfiles(profileIds, weekStart, currentStoreId),
      supabase
        .from('leave_requests')
        .select('*')
        .in('profile_id', profileIds)
        .eq('status', 'active')
        // Jeff, 2026-11-21: leave is per store — a multi-store staff member
        // can be on leave at one shop and still work at another (Apply Leave
        // asks which shops it covers). RLS already hid other shops' leave
        // from a shop manager, but an admin could read all of it, so Sarah
        // showed "Unavailable" to the admin and "All day available" to
        // Angel. Scoping to the store being rostered makes both see the same.
        .eq('store_id', currentStoreId)
        .lt('start_at', weekEndExclusive.toISOString())
        .gt('end_at', weekStartDate.toISOString()),
    ]).then(([avail, { data: leaves }]) => {
      if (cancelled) return
      setAvailabilityByProfile(avail)
      const grouped = {}
      ;(leaves ?? []).forEach((l) => {
        ;(grouped[l.profile_id] ??= []).push(l)
      })
      setLeavesByProfile(grouped)
    })
    return () => {
      cancelled = true
    }
  }, [weekStart, staff, currentStoreId])

  // Landing on a week with nothing saved yet (picking another week, Last/
  // Next week) drops back to the Input page — Summary only makes sense for a
  // week that already has a saved/published roster. Waits for loadingPeriod
  // so the previous week's status isn't mistaken for this one's.
  useEffect(() => {
    if (summaryMode && !loadingPeriod && loadedPeriodStatus === null) setSummaryMode(false)
  }, [summaryMode, loadingPeriod, loadedPeriodStatus])

  const weekDates = weekStart ? Array.from({ length: 7 }, (_, i) => format(addDays(parseISO(weekStart), i), 'yyyy-MM-dd')) : []
  // Pending staff show up in the downloadable template and "current grid"
  // export too, same as on-screen, so a not-yet-formal hire can be
  // scheduled ahead of time whichever way the roster gets filled in.
  // Sorted by roster_order (Roster Hub > Setting > Roster Staff Order) so
  // the template/export lists people in the same order the on-screen grid
  // does (RosterEntryGrid does its own equivalent merge of `staff` +
  // `pendingStaff`) rather than always putting every Pending person after
  // every real staff member regardless of the order set there.
  const templateStaff = [...staff, ...pendingAsStaff(pendingStaff)].sort((a, b) => (a.roster_order ?? 0) - (b.roster_order ?? 0))

  function knownNames() {
    return [
      ...staff.map((s) => ({ type: 'staff', id: s.id, name: rosterDisplayName(s) })),
      ...pendingStaff.map((p) => ({ type: 'pending', id: p.id, name: pendingRosterName(p) })),
    ]
  }

  // Applies a resolved plan (each item's `match` says who a raw name really
  // is) onto the parsed entries — shared by the no-review-needed path and
  // by confirmImport once the manager has answered for the 'new' ones.
  function applyPlan(parsed, plan) {
    const byRaw = Object.fromEntries(plan.filter((p) => p.match).map((p) => [p.rawName, p.match]))
    return parsed.map((e) => {
      if (e.profileId || !e.staffName) return e
      const m = byRaw[e.staffName]
      if (!m) return e
      return m.type === 'staff' ? { ...e, profileId: m.id, staffName: m.name } : { ...e, profileId: '', staffName: m.name }
    })
  }

  // Finds every name in `list` that isn't tied to a profile yet and isn't
  // already an exact/typo match for someone known — i.e. genuinely needs a
  // manager's confirmation before it's treated as a real person. Shared by
  // the upload path and the save path below, since both need the same
  // "is this actually a new person" check.
  function findsNeedingReview(list) {
    const rawNames = Array.from(new Set(list.filter((e) => !e.profileId && e.staffName).map((e) => e.staffName)))
    if (!rawNames.length) return null
    const known = knownNames()
    const plan = buildReconcilePlan(rawNames, known)
    const needsReview = plan.filter((p) => p.status === 'new')
    return { plan, known, needsReview }
  }

  async function handleUpload(file) {
    let parsed
    try {
      // storeName picks which tab gets read when the uploaded file has more
      // than one sheet (e.g. the admin's one-sheet-per-store export) — see
      // findStoreSheet in excelRoster.js. A single-sheet file is always
      // accepted regardless of its tab's name.
      //
      // Jeff, 2026-10-18: the table-boundary check inside parseRosterGrid
      // needs every active store's name, not just this one — a manager who
      // only belongs to ONE store (this page's own `accessibleStores`) could
      // still upload a file with a leftover block titled after some OTHER
      // store entirely (see excelRoster.js's comment on TABLE_BOUNDARY_NAMES
      // for the "Sunnypark" case that prompted this). Fetched fresh here
      // rather than reused from `accessibleStores`, which is scoped to this
      // manager's own stores, not the company's full list.
      const { data: allStores } = await supabase.from('stores').select('name').eq('is_active', true)
      parsed = await parseRosterGrid(file, staff, weekDates, storeName, (allStores ?? []).map((s) => s.name))
    } catch (err) {
      alert(err.message)
      return
    }
    // parseRosterGrid only matches against active staff — anything left
    // with no profileId either fuzzy-matches an existing name (typo,
    // auto-applied) or needs the manager to confirm it's genuinely new.
    const found = findsNeedingReview(parsed)
    if (!found) {
      setEntries(parsed)
      return
    }
    if (!found.needsReview.length) {
      setEntries(applyPlan(parsed, found.plan))
      return
    }
    setImportReview({ parsed, plan: found.plan, known: found.known })
  }

  // Confirms whichever names Save/Submit or an upload flagged as needing
  // review — inserts the ones confirmed as new into Pending staff, remaps
  // the rest to their chosen match, and (only when this review was
  // triggered by Save/Submit — see `saveStatus`) completes that save with
  // the now-resolved entries.
  async function confirmReview(choices) {
    const { parsed, plan, saveStatus } = importReview
    const known = knownNames()
    const newOnes = plan.filter((p) => p.status === 'new' && choices[p.rawName]?.mode === 'pending')
    let inserted = []
    if (newOnes.length) {
      const rows = newOnes.map((p) => ({ store_id: currentStoreId, display_name: (choices[p.rawName].name || p.rawName).trim() }))
      const { data } = await supabase.from('roster_pending_staff').insert(rows).select()
      inserted = data ?? []
    }
    let insertIdx = 0
    const resolvedPlan = plan.map((p) => {
      if (p.status !== 'new') return p
      const choice = choices[p.rawName]
      if (choice.mode === 'match') {
        const [type, id] = choice.matchKey.split(':')
        return { ...p, match: known.find((k) => k.type === type && k.id === id) ?? null }
      }
      const row = inserted[insertIdx++]
      return { ...p, match: row ? { type: 'pending', id: row.id, name: row.display_name } : null }
    })
    const finalEntries = applyPlan(parsed, resolvedPlan)
    setEntries(finalEntries)
    if (inserted.length) setPendingStaff((prev) => [...prev, ...inserted])
    setImportReview(null)
    if (saveStatus) await doPersist(saveStatus, finalEntries)
  }

  // The actual write — Save/Submit call this once there's nothing left
  // needing confirmation (either there never was, or confirmReview just
  // resolved it).
  async function doPersist(status, finalEntries) {
    setSaving(true)
    setMessage('')
    try {
      const weekEnd = format(addDays(parseISO(weekStart), 6), 'yyyy-MM-dd')
      // Upsert on (store_id, week_start_date) — Save/Submit used to insert a
      // fresh roster_periods row every click, so re-saving the same week
      // piled up near-duplicate drafts in History instead of updating the
      // one record for that week (see migration 0027).
      const { data: period, error } = await supabase
        .from('roster_periods')
        .upsert(
          {
            store_id: currentStoreId,
            week_start_date: weekStart,
            week_end_date: weekEnd,
            status,
            notes,
            created_by: profile.id,
            created_by_name: `${profile.first_name ?? ''} ${profile.last_name ?? ''}`.trim() || profile.email,
            submitted_at: status === 'submitted' ? new Date().toISOString() : null,
          },
          { onConflict: 'store_id,week_start_date' }
        )
        .select()
        .single()
      if (error) throw error

      // Snapshot whichever entries are there right now (empty for a
      // brand-new period) so we can tell, per staff member, whether their
      // own date/start/end/break actually changed once we overwrite this
      // below — used to raise the "Update" badge (migration 0047). Only
      // linked profiles matter here; an unmatched raw name has no account
      // to notify.
      const { data: prevRows } = await supabase
        .from('roster_entries')
        .select('profile_id, work_date, start_time, end_time, break_half_hours')
        .eq('roster_period_id', period.id)
        .not('profile_id', 'is', null)

      // Replace this period's entries wholesale rather than trying to
      // diff/upsert per row — the grid may have added or removed rows
      // since the last save.
      const { error: deleteError } = await supabase.from('roster_entries').delete().eq('roster_period_id', period.id)
      if (deleteError) throw deleteError

      const rows = finalEntries
        .filter((e) => e.date && e.startTime !== '' && e.endTime !== '')
        .map((e) => ({
          roster_period_id: period.id,
          profile_id: e.profileId || null,
          staff_name_raw: e.staffName,
          work_date: e.date,
          start_time: decimalToTime(e.startTime),
          end_time: decimalToTime(e.endTime),
          break_half_hours: e.breakHours === '' || e.breakHours == null ? null : e.breakHours,
          notes: e.notes || null,
        }))
      // Jeff, 2026-10-04: "export roster有在班表上的名字就算沒有時間也要
      // 匯出" — a real staff member always shows up in History/export
      // regardless of hours (they come from the separate staff list, not
      // from roster_entries), but a CASUAL/ad-hoc name typed straight onto
      // this grid (addRow/rename in RosterEntryGrid.jsx — no profile_id of
      // its own) only exists at all via a roster_entries row. If every one
      // of their S/E cells was still blank, the filter above dropped them
      // completely — zero rows ever written — so that name couldn't be
      // reconstructed from the DB on the next load, on Bulletin's Roster
      // tab, or in History's export (all three read a no-profile name
      // straight off staff_name_raw). One placeholder row (null times, so
      // dayHours()/Total hr still read it as 0, not a phantom shift) per
      // such name keeps it alive the same way a real staff member already
      // is, without writing anything for a name that DID get real hours.
      const namedRows = new Set(rows.filter((r) => !r.profile_id).map((r) => r.staff_name_raw))
      const adHocPlaceholders = [...new Set(finalEntries.filter((e) => !e.profileId && e.staffName).map((e) => e.staffName))]
        .filter((name) => !namedRows.has(name))
        .map((name) => ({
          roster_period_id: period.id,
          profile_id: null,
          staff_name_raw: name,
          work_date: weekStart,
          start_time: null,
          end_time: null,
          break_half_hours: null,
          notes: null,
        }))
      const allRows = [...rows, ...adHocPlaceholders]
      if (allRows.length) {
        const { error: entriesError } = await supabase.from('roster_entries').insert(allRows)
        if (entriesError) throw entriesError
      }

      // A publish (not a draft save — drafts aren't visible to staff at
      // all) that actually changed someone's own shift(s) logs a change
      // event for them, which is what makes their My Roster badge (and
      // everyone's Bulletin Roster tab badge) light up.
      if (status === 'submitted') {
        const sigOf = (r) => `${r.work_date}|${r.start_time}|${r.end_time}|${r.break_half_hours ?? ''}`
        const prevByKey = new Map((prevRows ?? []).map((r) => [`${r.profile_id}|${r.work_date}`, sigOf(r)]))
        const newRowsWithProfile = rows.filter((r) => r.profile_id)
        const newByKey = new Map(
          newRowsWithProfile.map((r) => [
            `${r.profile_id}|${r.work_date}`,
            sigOf({ work_date: r.work_date, start_time: r.start_time, end_time: r.end_time, break_half_hours: r.break_half_hours }),
          ])
        )
        // Jeff, 2026-10-07: "如果是已經過了的班表更改，就不需要有update提示"
        // — a change to a shift whose work_date is already in the past
        // doesn't light up My Roster's badge or Bulletin's roster dot/"New"
        // tag; only a change to a today-or-future shift does. Checked per
        // (profile, date) key, not per profile as a whole, so editing one
        // person's PAST shift alongside their FUTURE one still notifies them
        // — it's only when every changed key for a profile is in the past
        // that they're left out of changedProfileIds entirely below.
        //
        // Jeff, 2026-10-07 (follow-up, same day): "確認...更改當下當天已經
        // 過的shift也不會出現提醒" — a same-day shift whose own end time has
        // already gone by (as of the moment this publish happens) counts as
        // "passed" too, not just a shift on a past DATE. A today-dated shift
        // that hasn't started yet, or is still ongoing, still notifies as
        // normal. `endTimeByKey` prefers the shift's NEW end_time (what's
        // actually on the roster after this save) and falls back to the old
        // one for a shift that was deleted outright; a shift with no
        // end_time at all (e.g. an ad-hoc placeholder row) is never treated
        // as "ended" — there's nothing to compare, so it defaults to still
        // notifying rather than silently going missing.
        const todayStr = format(new Date(), 'yyyy-MM-dd')
        const nowTimeStr = format(new Date(), 'HH:mm:ss')
        const endTimeByKey = new Map()
        ;(prevRows ?? []).forEach((r) => endTimeByKey.set(`${r.profile_id}|${r.work_date}`, r.end_time))
        newRowsWithProfile.forEach((r) => endTimeByKey.set(`${r.profile_id}|${r.work_date}`, r.end_time))
        const allKeys = new Set([...prevByKey.keys(), ...newByKey.keys()])
        const changedProfileIds = new Set()
        allKeys.forEach((key) => {
          if (prevByKey.get(key) === newByKey.get(key)) return
          const [changedProfileId, workDate] = key.split('|')
          if (workDate < todayStr) return
          if (workDate === todayStr) {
            const endTime = endTimeByKey.get(key)
            if (endTime && endTime <= nowTimeStr) return
          }
          changedProfileIds.add(changedProfileId)
        })
        if (changedProfileIds.size) {
          const { error: changeEventError } = await supabase.from('roster_change_events').insert(
            Array.from(changedProfileIds).map((profileId) => ({
              store_id: currentStoreId,
              profile_id: profileId,
              roster_period_id: period.id,
            }))
          )
          if (changeEventError) {
            // Don't fail the whole publish over the badge bookkeeping — the
            // roster itself already saved fine above.
            console.error('Failed to log roster_change_events:', changeEventError)
          } else {
            // AuthContext's rosterUpdates is otherwise only recomputed on
            // login/store-switch (or by My Roster/Bulletin right after they
            // mark themselves as viewed) — without this, a manager who is
            // also affected by their own change (or just stays on this page)
            // would never see the Sidebar badge light up until they reload
            // or log back in. This makes it show immediately in this tab.
            await refreshRosterUpdates()
            // Jeff (2026-09): hasBulletinUpdates (the Sidebar's Bulletin dot)
            // had the exact same gap — BulletinPage.jsx itself refreshes it
            // right after someone reads something there, but nothing ever
            // told it a roster was just PUBLISHED from this entirely
            // different page, so publishing here never lit the dot up until
            // a reload/relogin recomputed it from scratch ("有新的內容
            // bulletin分頁也沒有紅點"). Same fix, same reasoning as the line
            // just above.
            await refreshBulletinUpdates()
          }
        }
      }

      // A fresh save/publish just wrote real entries for this week again —
      // whatever got Cleared before is no longer the state of this period,
      // so the "clear a published week then publish" warning shouldn't
      // follow the manager into their NEXT Save/Submit click on this week.
      setClearedFromPublished(false)
      setLoadedPeriodStatus(status)
      setMessage(status === 'submitted' ? 'Roster submitted and published.' : 'Roster saved as draft.')
    } catch (err) {
      setMessage(`Error: ${err.message}`)
    } finally {
      setSaving(false)
    }
  }

  // Save/Submit — either way, first check for any name on the grid (typed
  // by hand or left over from an upload) that isn't in User Management nor
  // already Pending staff, and pause on the same confirmation popup upload
  // uses before writing anything.
  async function persist(status) {
    const found = findsNeedingReview(entries)
    if (!found) {
      await doPersist(status, entries)
      return
    }
    if (!found.needsReview.length) {
      const resolved = applyPlan(entries, found.plan)
      setEntries(resolved)
      await doPersist(status, resolved)
      return
    }
    setImportReview({ parsed: entries, plan: found.plan, known: found.known, saveStatus: status })
  }

  // Jeff, 2026-10-01: "action裡新增clear, 如果按clear消除表格載入的資料，給
  // 有時候存好草稿(save not publish)但要清除資料時重做班表用" — wipes the
  // on-screen grid back to blank so the manager can rebuild a week's shifts
  // from scratch, without touching anything in the database until they
  // actually Save/Submit again (Clear itself never writes anything). Only
  // `entries` is cleared, deliberately leaving `notes` alone — Jeff's
  // wording was specifically "消除表格" (clear the TABLE/grid), not the
  // notes field below it. When the week currently loaded was already
  // published ('submitted'), remember that so a Submit & Publish click
  // right after Clear (with nothing rebuilt yet, or a rebuilt-but-different
  // week) gets the extra confirmation below instead of silently overwriting
  // a live roster with an empty/incomplete one.
  function clearGrid() {
    if (!window.confirm('Clear all shifts from this grid? This does not save anything until you Save/Submit again.')) return
    setEntries([])
    if (loadedPeriodStatus === 'submitted') setClearedFromPublished(true)
  }

  // Jeff, 2026-10-24: "manage roaster的action裡新增Copy Last Week的選項並放
  // 在最上面，選的話會copy上一個禮拜最後發布的班表時間。之後再手動更改" —
  // "last week" is relative to whichever week is currently open here
  // (weekStart - 7 days), not necessarily the real calendar's previous
  // week, and "最後發布" (last published) means that week's roster_periods
  // row has to actually be status 'submitted' — a week that was only ever
  // saved as a draft, or never touched at all, has nothing to copy. Same
  // contract as Clear above: only ever touches the on-screen `entries`
  // (every date shifted forward 7 days onto the week being edited), nothing
  // is written to the database until Save/Submit, and notes are left alone
  // since Jeff's wording was specifically "班表時間" (the roster's shift
  // TIMES), not the notes field below the grid.
  async function copyLastWeek() {
    if (
      entries.length &&
      !window.confirm("Copy last week's published roster into this grid? This replaces what's currently on screen (not saved until you Save/Submit again).")
    ) {
      return
    }
    const priorWeekStart = format(addDays(parseISO(weekStart), -7), 'yyyy-MM-dd')
    const { data: period } = await supabase
      .from('roster_periods')
      .select('*')
      .eq('store_id', currentStoreId)
      .eq('week_start_date', priorWeekStart)
      .eq('status', 'submitted')
      .maybeSingle()
    if (!period) {
      setMessage("No published roster found for last week.")
      return
    }
    const [{ data: rows }, { data: nameRows }] = await Promise.all([
      supabase.from('roster_entries').select('*, profiles(first_name, last_name)').eq('roster_period_id', period.id),
      supabase.from('user_stores').select('profile_id, roster_display_name').eq('store_id', currentStoreId),
    ])
    const nameByProfile = new Map((nameRows ?? []).map((r) => [r.profile_id, r.roster_display_name]))
    setEntries(
      (rows ?? []).map((r) => ({
        profileId: r.profile_id ?? '',
        staffName: r.profiles
          ? rosterDisplayName({ ...r.profiles, roster_display_name: nameByProfile.get(r.profile_id) })
          : r.staff_name_raw ?? '',
        date: format(addDays(parseISO(r.work_date), 7), 'yyyy-MM-dd'),
        startTime: timeToDecimal(r.start_time),
        endTime: timeToDecimal(r.end_time),
        breakHours: r.break_half_hours ?? '',
        notes: r.notes ?? '',
      }))
    )
    if (loadedPeriodStatus === 'submitted') setClearedFromPublished(true)
    setMessage("Copied last week's published roster below — review the times and Save/Submit when ready.")
  }

  // Save/Submit's actual entry point now — the published-week block (just
  // added) comes first since it's an outright block with nothing to confirm
  // past, then the Clear-while-published case (see clearGrid/
  // clearedFromPublished above), which is a "did you mean to do this"
  // question about the SAVE ITSELF (overwriting a live published roster),
  // separate from and upstream of the understaffed-slots warning further
  // down, which is about staffing levels, not about publish-safety.
  // Pulls this week's published roster back to a draft: status -> 'draft', submitted_at cleared. The
  // entries themselves are left exactly as they are (so nothing is lost and it can be published again),
  // but staff can no longer see them (drafts aren't visible to staff), and the week no longer counts as
  // "submitted" for the availability / leave approval rule. No notification is sent for this.
  async function doUnpublish() {
    setUnpublishConfirm(false)
    setSaving(true)
    setMessage('')
    try {
      const { error } = await supabase
        .from('roster_periods')
        .update({ status: 'draft', submitted_at: null })
        .eq('store_id', currentStoreId)
        .eq('week_start_date', weekStart)
        .eq('status', 'submitted')
      if (error) throw error
      setLoadedPeriodStatus('draft')
      setClearedFromPublished(false)
      setMessage('Roster unpublished — it is back to a draft. Staff can no longer see it until you Submit & Publish again.')
      await refreshRosterUpdates?.()
      await refreshBulletinUpdates?.()
    } catch (err) {
      setMessage(`Error: ${err.message}`)
    } finally {
      setSaving(false)
    }
  }

  function handleSaveOrSubmit(status) {
    // Checked first, ahead of every other Save/Submit gate below — bad
    // time values should never reach persist() regardless of publish
    // state or staffing levels, and unlike those two this one has no
    // "anyway" override.
    const badEntries = findInvalidTimeEntries(entries)
    if (badEntries.length) {
      setInvalidTimeBlocked(badEntries)
      return
    }
    if (status === 'draft' && loadedPeriodStatus === 'submitted') {
      setPublishedDraftBlocked(true)
      return
    }
    if (status === 'submitted' && clearedFromPublished) {
      setClearPublishConfirm({ status })
      return
    }
    proceedPastClearCheck(status)
  }

  function confirmClearPublishAndContinue() {
    const status = clearPublishConfirm.status
    setClearPublishConfirm(null)
    proceedPastClearCheck(status)
  }

  // Checks for understaffed slots (see the understaffedConfirm comment
  // above) and only calls persist() directly when there's nothing to warn
  // about, matching Jeff's "平常不顯示" (normally shows nothing at all).
  function proceedPastClearCheck(status) {
    const warnings = computeUnderstaffedWarnings(entries, rules)
    if (warnings.length) {
      setUnderstaffedConfirm({ status, warnings })
      return
    }
    persist(status)
  }

  function confirmUnderstaffedAndPersist() {
    const status = understaffedConfirm.status
    setUnderstaffedConfirm(null)
    persist(status)
  }

  return (
    <div>
      <h1 className="mb-4 text-xl font-semibold text-gray-900">Manage Roster</h1>

      {/* Jeff, 2026-10-17: Last week / Current week / Next week as always-visible
          shortcut tabs (they used to be only inside the Action menu). The one
          matching the week on screen is bigger and filled; picking a date
          that is none of the three leaves all of them plain. */}
      {(() => {
        const base = thisWeekStart()
        const shift = (n) => format(addDays(parseISO(base), n), 'yyyy-MM-dd')
        const tabs = [
          ['Last week', shift(-7)],
          ['Current week', base],
          ['Next week', shift(7)],
        ]
        return (
          <div className="mb-3">
          <div className="flex flex-nowrap items-center gap-1.5 sm:gap-2">
            {tabs.map(([label, start]) => {
              const active = weekStart === start
              return (
                <button
                  key={label}
                  type="button"
                  onClick={() => setWeekStart(start)}
                  aria-pressed={active}
                  className={
                    active
                      ? 'whitespace-nowrap rounded-full bg-brand-500 px-4 py-2 text-base font-bold text-white shadow-md ring-2 ring-brand-300 sm:px-6 sm:py-2.5 sm:text-lg'
                      : 'whitespace-nowrap rounded-full border border-gray-200 bg-white px-2.5 py-1 text-xs text-gray-500 hover:bg-brand-50 hover:text-brand-700 sm:px-4 sm:py-1.5 sm:text-sm'
                  }
                >
                  {label}
                </button>
              )
            })}
          </div>
            {weekStart && !loadingPeriod && loadedPeriodStatus === null && (
              <div className="mt-1.5 text-sm text-gray-400">這一週還沒有已儲存的班表資料</div>
            )}
          </div>
        )
      })()}

      {/* Jeff, 2026-10-03: "View Staff's Availability跟Action 靠到最右邊。
          Save (not published)跟Submit & Publish還有說明則往日期那邊靠" —
          flips the single-row desktop layout from 2026-10-01 (which had
          everything — date, View Availability, Action, Save, Submit, info —
          in one plain left-aligned row): now two groups, Week starting +
          Save + Submit + info on the left, View Availability + Action
          pushed to the far right (`sm:justify-between` on the outer row,
          each side its own inner flex group so either side can still wrap
          internally without breaking the left/right split). Mobile keeps
          its own simpler stacked behavior — View Availability/Action swap
          to icon-only (👥/⋯, full text still in the accessible name via
          `title`) and Save/Submit shorten to "Save"/"Submit", per Jeff's
          earlier mobile-specific requests — it just now renders as two
          flex-wrap groups that stack via the outer row wrapping, instead of
          the old explicit spacer-forced two rows. */}
      <div className="mb-4 flex flex-wrap items-end gap-2 sm:flex-nowrap sm:justify-between sm:gap-3">
        <div className="flex flex-wrap items-end gap-2 sm:gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-gray-500">Week starting (Mon)</span>
            {/* Jeff, 2026-10-03 (screenshot): "選Week starting (Mon)一定要選
                禮拜一，如果是選其他天的話系統要自動跳到那個禮拜的禮拜一" — the
                date input itself can't be restricted to Mondays only (native
                <input type="date"> has no day-of-week filter), so instead any
                date picked here snaps forward to thisWeekStart() of THAT
                date — same Monday-start helper the "Current week"/"Last
                week"/"Next week" Action items below already use — rather
                than loading whatever non-Monday day was actually clicked. */}
            <input
              type="date"
              className="input"
              value={weekStart}
              onChange={(e) => {
                if (!e.target.value) return
                setWeekStart(thisWeekStart(parseISO(e.target.value)))
              }}
            />
          </label>

          <Button
            variant="secondary"
            disabled={saving || !!importReview || loadingPeriod}
            onClick={() => handleSaveOrSubmit('draft')}
          >
            <span className="sm:hidden">Save</span>
            <span className="hidden sm:inline">Save (not published)</span>
          </Button>
          <Button disabled={saving || !!importReview || loadingPeriod} onClick={() => handleSaveOrSubmit('submitted')}>
            <span className="sm:hidden">Submit</span>
            <span className="hidden sm:inline">Submit & Publish</span>
          </Button>
          {loadedPeriodStatus === 'submitted' && (
            <Button
              variant="secondary"
              disabled={saving || !!importReview || loadingPeriod}
              onClick={() => setUnpublishConfirm(true)}
              title="Pull this published roster back to a draft"
            >
              Unpublish
            </Button>
          )}
          <button
            type="button"
            onClick={() => setShowInstructions(true)}
            className="shrink-0 rounded-full border border-gray-200 px-2 py-1.5 text-xs text-gray-400 hover:bg-gray-50 hover:text-brand-600"
            title="How to use Manage Roster"
            aria-label="How to use Manage Roster"
          >
            ℹ️
          </button>
        </div>

        <div className="flex items-end gap-2 sm:gap-3">
          {/* Jeff, 2026-11-02: Summary / Input page toggle, in the spot the
              old "View Staff's Availability" button had. Only usable once
              this week has saved/published data (you can always leave
              Summary). Mobile shows an icon, like the old button did. */}
          <Button
            variant="secondary"
            onClick={() => setSummaryMode((on) => !on)}
            disabled={!weekStart || loadingPeriod || (!summaryMode && loadedPeriodStatus === null)}
            title={
              summaryMode
                ? 'Back to the Input page'
                : loadedPeriodStatus === null
                  ? 'Summary is available once this week has a saved or published roster'
                  : 'Summary of this week'
            }
            aria-label={summaryMode ? 'Input page' : 'Summary'}
          >
            {/* Jeff, 2026-11-02: plain text on mobile too (it was a 📋/✏️ icon
                there) — the toolbar row has room for the words. */}
            {summaryMode ? 'Input page' : 'Summary'}
          </Button>
          {/* Jeff, 2026-10-02 (screenshot): this dropdown used to be z-10,
              same as the grid's sticky day/date header below it (see
              RosterEntryGrid's 2026-10-01 "freeze header on scroll" change)
              — two siblings at the same z-index paint in DOM order, and the
              grid (mounted after this toolbar) came later, so its sticky
              header painted OVER this menu instead of under it. z-30 makes
              sure this transient dropdown always wins against anything
              sticky further down the page. */}
          <div className="relative" ref={actionMenuRef}>
            <Button variant="secondary" onClick={() => setActionMenuOpen((open) => !open)} title="Action" aria-label="Action">
              {/* Jeff, 2026-11-02: text on mobile too (was a ⋯ icon there). */}
              Action ▾
            </Button>
            {actionMenuOpen && (
              /* Jeff, 2026-10-03 (screenshot): "點三個點跳出動作視窗還是會
                  超過手機視窗" — on mobile this toolbar's two halves
                  (date/Save/Submit, then Availability/Action) wrap onto
                  their own lines (sm:flex-nowrap/sm:justify-between above
                  only kick in at sm+), so below sm the Action button no
                  longer sits at the screen's right edge the way it does on
                  desktop — it can end up anywhere left-of-center depending
                  on how much wrapped. Anchoring this fixed-208px-wide menu
                  with `right-0` (flush to the BUTTON's own right edge,
                  which desktop relies on to stay flush with the actual
                  screen edge) then pulled it leftward past the left edge of
                  a narrow phone screen instead, clipping its first ~80px
                  off-screen. `left-0` on mobile opens it rightward from the
                  button instead — plenty of room in that direction at that
                  width — and `sm:right-0` restores the original anchor at
                  sm+, where the button genuinely is flush with the screen's
                  right edge again. */
              <div className="absolute left-0 z-30 mt-1 w-52 max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg border border-gray-200 bg-white py-1 shadow-lg sm:left-auto sm:right-0">
                {/* Jeff, 2026-10-24: "新增Copy Last Week的選項並放在最上面" —
                    see copyLastWeek() above for what it actually does. Its
                    own divider below separates it from the file-oriented
                    items beneath (Upload Excel/Download template), the same
                    way Clear already gets its own divider at the bottom for
                    being a different kind of action. */}
                <button
                  type="button"
                  className="block w-full px-3.5 py-2 text-left text-sm text-gray-700 hover:bg-brand-50"
                  onClick={() => {
                    setActionMenuOpen(false)
                    copyLastWeek()
                  }}
                >
                  Copy Last Week
                </button>
                <div className="my-1 border-t border-gray-100" />
                <button
                  type="button"
                  className="block w-full px-3.5 py-2 text-left text-sm text-gray-700 hover:bg-brand-50"
                  onClick={() => {
                    setActionMenuOpen(false)
                    fileInputRef.current?.click()
                  }}
                >
                  Upload Excel
                </button>
                <button
                  type="button"
                  className="block w-full px-3.5 py-2 text-left text-sm text-gray-700 hover:bg-brand-50"
                  onClick={() => {
                    setActionMenuOpen(false)
                    downloadRosterTemplate(storeName, templateStaff, weekDates, `roster-template-${weekStart}.xlsx`)
                  }}
                >
                  Download template
                </button>
                <div className="my-1 border-t border-gray-100" />
                {/* Jeff, 2026-10-31: "Time format放到download template下面，
                    因為不會很常用" — below the Excel-oriented items (was
                    above Copy Last Week before this), its own section
                    rather than two one-shot action buttons — a ✓ marks
                    whichever of the two is currently active, same idea as
                    the bold/filled "Current week" tab above. */}
                <div className="px-3.5 pb-1 pt-2 text-xs font-semibold uppercase text-gray-400">Time format</div>
                {TIME_FORMAT_OPTIONS.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    className={`flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-sm hover:bg-brand-50 ${
                      timeInputFormat === o.value ? 'font-medium text-brand-700' : 'text-gray-700'
                    }`}
                    onClick={() => {
                      setActionMenuOpen(false)
                      setTimeInputFormat(o.value)
                    }}
                  >
                    <span>
                      {o.label} ({o.example})
                    </span>
                    {timeInputFormat === o.value && <span aria-hidden="true">✓</span>}
                  </button>
                ))}
                <div className="my-1 border-t border-gray-100" />
                {/* Jeff, 2026-10-01: "action裡新增clear, 如果按clear消除表格
                    載入的資料" — own section at the bottom, visually
                    separated (red text, like MessagePage's delete action)
                    since it's destructive to what's on screen, unlike every
                    other item in this menu. */}
                <button
                  type="button"
                  className="block w-full px-3.5 py-2 text-left text-sm text-red-600 hover:bg-red-50"
                  onClick={() => {
                    setActionMenuOpen(false)
                    clearGrid()
                  }}
                >
                  Clear
                </button>
              </div>
            )}
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls"
              className="hidden"
              onChange={(e) => e.target.files[0] && handleUpload(e.target.files[0])}
            />
          </div>
        </div>
      </div>

      {/* Jeff, 2026-11-02: grew from the single "fill in the grid" paragraph to
          also cover the availability popups, the all-day-unavailable shading
          and the Summary page, so the ℹ️ is where someone learns them. */}
      <Modal open={showInstructions} onClose={() => setShowInstructions(false)} title="How to use Manage Roster" wide>
        <div className="space-y-4 text-sm text-gray-600">
          <section>
            <h3 className="mb-1 font-semibold text-gray-800">Input page — filling in the roster</h3>
            <p>
              {/* Jeff, 2026-10-30: matches whichever Time format is currently
                  selected (see TIME_FORMAT_OPTIONS above) — the example here
                  needs to be the one actually being typed, not always Decimal's. */}
              Fill in the grid — Start/End hours (e.g.{' '}
              {timeInputFormat === 'compact' ? '1100, 2230 for 10:30pm' : '11, 22.5 for 10:30pm'}) and each day's
              Break in half-hour units (1 = 30 min, 2 = 1 hr) — or download the template, fill it in Excel, and
              upload it back. Total hr and WKD hr are calculated automatically.
            </p>
          </section>

          <section>
            <h3 className="mb-1 font-semibold text-gray-800">Checking availability</h3>
            <ul className="list-disc space-y-1 pl-5">
              <li>
                <span className="font-medium text-gray-700">By date:</span> click a date at the top of the grid (on a
                phone, tap the day tab that is already selected) to see everyone who is available that day. Each
                colour bar is one person's available time — hover over it (or tap it on a phone) for the exact time.
                Leave is already taken out.
              </li>
              <li>
                <span className="font-medium text-gray-700">By person:</span> click a staff name to see that person's
                availability for the week. The Availability tab opens first; switch to Shift summary to see the shifts
                you have scheduled for them and their week total.
              </li>
              <li>
                A shift outside someone's declared availability, or during approved leave, shows a warning when you
                leave the cell. You can still keep the shift.
              </li>
            </ul>
          </section>

          <section>
            <h3 className="mb-1 font-semibold text-gray-800">Shaded Start/End cells</h3>
            <p>
              <span className="mr-1 inline-block h-3 w-3 rounded border border-rose-300 bg-rose-100 align-middle" />
              Pink Start/End cells mean that person is unavailable all day, or on approved leave all day (hover over
              the cell to see which). You can still enter hours there — it is just a flag while you build the week.
            </p>
          </section>

          <section>
            <h3 className="mb-1 font-semibold text-gray-800">Summary page</h3>
            <ul className="list-disc space-y-1 pl-5">
              <li>
                Click <span className="font-medium text-gray-700">Summary</span> (next to Action) to switch the grid
                into a summary of the week. It is only available once this week has a saved or published roster. The
                button then becomes <span className="font-medium text-gray-700">Input page</span> — click it to go
                back to the grid.
              </li>
              <li>
                Each day lists only the people working that day, earliest start first, with their name, shift time
                and breaks (B×1 = one half-hour break, B×2 = one hour; nothing shown means no break).
              </li>
              <li>
                <span className="font-medium text-gray-700">Change who works a shift:</span> click the name. Everyone
                is listed with their availability for that day — fully available first (all-day available at the top),
                then partly available (more of the shift covered comes first, shown in yellow), then unavailable (red).
                Anyone already working that day is greyed out. Click a name to swap them in; the shift's time and break
                stay the same.
              </li>
              <li>
                <span className="font-medium text-gray-700">Change a shift's time or break:</span> click the time,
                change Start, End and/or Break (in half-hour units — 1 = 30 min, 2 = 1 hr), then Save. If the new
                time is outside that person's availability or during their leave, a warning asks{' '}
                <span className="font-medium text-gray-700">No save</span> (keeps the original time) or{' '}
                <span className="font-medium text-gray-700">Save anyway</span>.
              </li>
              <li>
                Changes made on the Summary page are not saved to the database until you click Save (not published)
                or Submit &amp; Publish.
              </li>
            </ul>
          </section>
        </div>
      </Modal>

      {/* Kept mounted (just hidden) while Summary is showing, so anything the
          grid holds locally — "+ Add row" names not yet typed hours for —
          is still there when switching back to the Input page. */}
      <div className={summaryMode ? 'hidden' : undefined}>
        <RosterEntryGrid
          staff={staff}
          pendingStaff={pendingStaff}
          weekDates={weekDates}
          entries={entries}
          setEntries={setEntries}
          onHideStaff={persistHideStaff}
          availabilityByProfile={availabilityByProfile}
          leavesByProfile={leavesByProfile}
          mobileDayIdx={mobileDayIdx}
          setMobileDayIdx={setMobileDayIdx}
          timeInputFormat={timeInputFormat}
        />
      </div>
      {summaryMode && (
        <RosterSummaryView
          staff={staff}
          weekDates={weekDates}
          entries={entries}
          setEntries={setEntries}
          availabilityByProfile={availabilityByProfile}
          leavesByProfile={leavesByProfile}
          mobileDayIdx={mobileDayIdx}
          setMobileDayIdx={setMobileDayIdx}
          timeInputFormat={timeInputFormat}
        />
      )}

      <label className="mt-4 block">
        <span className="mb-1 block text-xs font-medium text-gray-500">Notes</span>
        <textarea className="input" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </label>
      {message && <p className="mt-2 text-sm text-brand-600">{message}</p>}

      {importReview && (
        <ImportReconcileModal
          items={importReview.plan.filter((p) => p.status === 'new')}
          known={importReview.known}
          onCancel={() => setImportReview(null)}
          onConfirm={confirmReview}
        />
      )}

      {understaffedConfirm && (
        <Modal
          open
          onClose={() => setUnderstaffedConfirm(null)}
          title="Understaffed slots"
          footer={
            <>
              <Button variant="secondary" onClick={() => setUnderstaffedConfirm(null)}>
                Cancel
              </Button>
              <Button disabled={saving} onClick={confirmUnderstaffedAndPersist}>
                {understaffedConfirm.status === 'submitted' ? 'Submit & Publish anyway' : 'Save anyway'}
              </Button>
            </>
          }
        >
          <UnderstaffedWarnings warnings={understaffedConfirm.warnings} />
        </Modal>
      )}

      {clearPublishConfirm && (
        <Modal
          open
          onClose={() => setClearPublishConfirm(null)}
          title="Publish over an already-published roster?"
          footer={
            <>
              <Button variant="secondary" onClick={() => setClearPublishConfirm(null)}>
                Cancel
              </Button>
              <Button disabled={saving} onClick={confirmClearPublishAndContinue}>
                Publish anyway
              </Button>
            </>
          }
        >
          <p className="text-sm text-gray-700">
            This week's roster was already published, and the grid was cleared since then. Publishing now will
            replace the live, already-published roster with {entries.length ? "what's currently on the grid" : 'an empty roster'}
            . Staff who can already see their published shifts for this week will see this change.
          </p>
        </Modal>
      )}

      {invalidTimeBlocked && (
        <Modal
          open
          onClose={() => setInvalidTimeBlocked(null)}
          title="Some shift times don't look right"
          footer={<Button onClick={() => setInvalidTimeBlocked(null)}>OK</Button>}
        >
          <div className="space-y-2 text-sm text-gray-700">
            <p>
              {/* Jeff, 2026-10-30: wording now follows whichever format is
                  currently selected — see TIME_FORMAT_OPTIONS above — since
                  that's the one the manager is actually typing in right now. */}
              Shift times are entered as{' '}
              {timeInputFormat === 'compact' ? (
                <>
                  Compact Time Format — 10:30 is typed as <strong>1030</strong>, not <strong>10.5</strong>
                </>
              ) : (
                <>
                  decimal hours — 10:30 is typed as <strong>10.5</strong>, not <strong>1030</strong>
                </>
              )}
              . The following {invalidTimeBlocked.length === 1 ? 'cell doesn\'t' : 'cells don\'t'}{' '}
              look like a valid time, so nothing has been saved or published yet. Fix{' '}
              {invalidTimeBlocked.length === 1 ? 'it' : 'them'} and try again.
            </p>
            <ul className="list-inside list-disc space-y-1">
              {invalidTimeBlocked.map((e, i) => (
                <li key={i}>
                  {e.staffName || 'Unnamed'} — {format(parseISO(e.date), 'EEE d MMM')} (
                  {e.field === 'startTime' ? 'Start' : 'End'}):{' '}
                  <strong>
                    {Number.isFinite(Number(e.value)) ? formatHourForDisplay(e.value, timeInputFormat) : 'invalid'}
                  </strong>
                </li>
              ))}
            </ul>
          </div>
        </Modal>
      )}

      {unpublishConfirm && (
        <Modal
          open
          onClose={() => setUnpublishConfirm(false)}
          title="Unpublish this roster?"
          footer={
            <>
              <Button variant="secondary" onClick={() => setUnpublishConfirm(false)}>
                Cancel
              </Button>
              <Button variant="danger" onClick={doUnpublish}>
                Unpublish
              </Button>
            </>
          }
        >
          <p className="text-sm text-gray-700">
            This week's roster goes back to a <b>draft</b>. Staff won't be able to see it any more, and the week no
            longer counts as submitted — so staff can change their own availability and leave for it again without
            approval. Nothing on the grid is deleted, and no notification is sent. Submit &amp; Publish again whenever
            it's ready.
          </p>
        </Modal>
      )}

      {publishedDraftBlocked && (
        <Modal
          open
          onClose={() => setPublishedDraftBlocked(false)}
          title="This roster is already published"
          footer={
            <Button onClick={() => setPublishedDraftBlocked(false)}>OK</Button>
          }
        >
          <p className="text-sm text-gray-700">
            This week's roster has already been published — Save (not published) would turn it back into an
            unpublished draft, which staff who can already see their published shifts wouldn't see reflected. To
            change an already-published roster, use Submit & Publish instead.
          </p>
        </Modal>
      )}
    </div>
  )
}
