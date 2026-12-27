import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { addMonths, parseISO } from 'date-fns'
import { supabase } from '../../../lib/supabaseClient'
import { useAuth } from '../../../lib/AuthContext'
import { NON_PICKABLE_STAFF_ROLES } from '../../../lib/permissions'
import { getWorkedMinutesByProfile } from '../../../lib/attendance'
import { isActiveStoreMember } from '../../../lib/storeVisibility'
import { trainingHoursBandInfo, trainingHoursReminderTitle } from '../../../lib/trainingHoursReminder'
import Button from '../../../components/ui/Button'
import Badge from '../../../components/ui/Badge'
import Modal from '../../../components/ui/Modal'
import LoadingSpinner, { EmptyState } from '../../../components/ui/LoadingSpinner'
import AnnouncementDetailModal from './AnnouncementDetailModal'
import RosterWeekTable from '../../roster-hub/shared/RosterWeekTable'

// Toggle filters shown to the user. There's no button for quiz reminders —
// those only ever appear in the unfiltered "all" view, same as any future
// message type that isn't roster/announcement/customer complaint. (The old
// training-hours reminder used to live here too — moved out entirely, see
// notifyManagersOfTrainingHours below.)
const FILTERS = [
  { key: 'roster', label: 'Roster' },
  { key: 'announcement', label: 'Store Notice' },
  { key: 'customer_complaint', label: 'Customer Complaint' },
]

const TYPE_BADGE = {
  announcement: { label: 'Notice', color: 'brand' },
  roster: { label: 'Roster', color: 'green' },
  quiz_reminder: { label: 'Quiz Reminder', color: 'red' },
  customer_complaint: { label: 'Customer Complaint', color: 'red' },
}

// Jeff, 2026-10-16: the manager-facing half of the training-hours reminder
// (used to be a 'training_hours' Bulletin card below — see
// trainingHoursReminder.js's top comment for the full before/after). One
// system Message per newly-crossed 10-hour band, to every admin/
// shop_manager/developer who'd actually see it: shop_manager/developer
// scoped to THIS store (user_stores), admin company-wide — admins have NO
// user_stores rows at all in this schema (confirmed live: 0 rows across 2
// admin profiles), same as every other admin-bypass-store-scoping spot in
// this app — and every candidate still individually gated on their OWN
// join_store_activity checkbox, exactly as Jeff asked ("要勾選join store
// activity才會收到"). `sender` is whichever manager/admin/developer
// happened to have Bulletin open when a band was first crossed —
// messages_insert_policy's RLS requires sender_id = auth.uid(), so there's
// no truly sender-less system message; sender_name is hardcoded to
// 'System' instead, the same cosmetic trick ComposeMessageModal's
// developer-only "All" broadcast already uses (and MessagePage.jsx's
// existing `sender_name === 'System'` check already collapses the "To:"
// line for it). Dedup is per STAFF member, via
// profiles.training_hours_notified_band (migration
// 0109_training_hours_reminder_bands.sql) — band math itself lives in
// trainingHoursReminder.js, shared with AppShell.jsx's login popup so the
// two can't drift apart.
async function notifyManagersOfTrainingHours(newlyCrossed, storeId, sender) {
  const [{ data: storeRows }, { data: adminRows }] = await Promise.all([
    supabase.from('user_stores').select('profiles(id, role, is_active, join_store_activity)').eq('store_id', storeId),
    supabase.from('profiles').select('id, role, is_active, join_store_activity').eq('role', 'admin'),
  ])
  const recipients = new Map()
  ;(storeRows ?? []).forEach((r) => {
    const p = r.profiles
    if (p && p.is_active && ['shop_manager', 'developer'].includes(p.role) && p.join_store_activity !== false) {
      recipients.set(p.id, p)
    }
  })
  ;(adminRows ?? []).forEach((p) => {
    if (p.is_active && p.join_store_activity !== false) recipients.set(p.id, p)
  })
  if (!recipients.size) return

  for (const { staff, info } of newlyCrossed) {
    const name = `${staff.first_name ?? ''} ${staff.last_name ?? ''}`.trim() || 'This staff member'
    const title = trainingHoursReminderTitle(info, { isSelf: false, name })
    // Claim this band FIRST, atomically: the UPDATE only matches while the
    // stored band is still lower, so when two Bulletin loads (or two
    // managers) get here at the same moment only one UPDATE returns a row
    // and only that one sends the Message. (Before, the band was written
    // AFTER the Message was inserted, so both loads read the old band and
    // each sent one — the double "50 hours left" Message, 2026-10-17.)
    const { data: claimed, error: claimErr } = await supabase
      .from('profiles')
      .update({ training_hours_notified_band: info.band })
      .eq('id', staff.id)
      .or(`training_hours_notified_band.is.null,training_hours_notified_band.lt.${info.band}`)
      .select('id')
    if (claimErr || !claimed?.length) continue
    const { data: msg, error } = await supabase
      .from('messages')
      .insert({ store_id: storeId, sender_id: sender.id, sender_name: 'System', subject: title, content_html: `<p>${title}</p>` })
      .select()
      .single()
    if (error || !msg) {
      // Message never went out — hand the band back so the next load retries.
      await supabase.from('profiles').update({ training_hours_notified_band: staff.training_hours_notified_band ?? null }).eq('id', staff.id)
      continue
    }
    await supabase
      .from('message_recipients')
      .insert(Array.from(recipients.keys()).map((id) => ({ message_id: msg.id, profile_id: id })))
  }
}

// Unified Bulletin Board feed: merges store announcements, newly-submitted
// rosters, and (computed, not stored) quiz-attendance reminders into one
// newest-first list. Announcements and rosters drop out of the feed once
// they're more than a month old; quiz reminders instead stay until the
// person actually takes the quiz, since they describe current status, not a
// one-off posting. Important announcements are the other exception — they
// never drop out here either, so they're always reachable via the
// Important star toggle below (see importantOnly) even past the one-month
// cutoff. Jeff, 2026-09.
//
// Jeff, 2026-10-19: the important-announcements picker used to be a
// separate "⭐ Important Announcements" button opening its own popup
// (ImportantAnnouncementsModal.jsx — still used by the older/unrouted
// AnnouncementsTab.jsx, but no longer referenced here). Replaced with a
// star toggle right next to the "Store Announcement" filter button: see
// importantOnly/toggleImportant below.

// Jeff, 2026-10-29: the feed only needs the row's header fields. It used to
// select('*'), which also downloaded every announcement's content_html — one
// complaint post with an inline photo is ~470 KB, and it was re-downloaded on every
// page visit by every account (a big part of the Supabase egress). The full body is
// fetched by AnnouncementDetailModal only when a post is opened.
const ANNOUNCEMENT_LIST_SELECT =
  'id, store_id, title, is_important, category, solved, solved_by, solved_by_name, solved_at, broadcast_group_id, ' +
  'created_by, created_at, updated_by, updated_at, created_by_name, updated_by_name, ' +
  'creator:created_by(first_name,last_name), editor:updated_by(first_name,last_name)'

export default function BulletinPage() {
  const { currentStoreId, profile, setHasBulletinUpdates } = useAuth()
  // Jeff, 2026-10-20 (point 3): "有勾選的話才能看到bulletin的roaster
  // tab，沒勾選的話就看不到" — a per-profile, per-STORE permission
  // (user_stores.can_view_roster_tab, User Management > My Dashboard — one
  // checkbox per store this person belongs to). Reworked same day from an
  // earlier single account-wide profiles.can_view_roster_tab after Jeff
  // flagged the multi-store conflict (a person on two stores needing this
  // set differently on each) — this now reads whichever store's row
  // matches currentStoreId, not one global value. Defaults true when no
  // user_stores row exists at all (admin/developer have none — see
  // notifyManagersOfTrainingHours's comment above). When off, the Roster
  // filter button disappears entirely and roster weeks are left out of the
  // feed altogether (not just hidden behind the filter) — see rosterItems
  // below. Fetched fresh in load() below, per currentStoreId.
  const [canViewRosterTab, setCanViewRosterTab] = useState(true)
  const [filter, setFilter] = useState(null) // null = all, or 'roster' | 'announcement'
  const [importantOnly, setImportantOnly] = useState(false) // only meaningful while filter === 'announcement'
  const [loading, setLoading] = useState(true)
  const [items, setItems] = useState([])
  // Jeff, 2026-12-27: set once load() has filled `items` for the first time, so the Sidebar-dot
  // sync below never reads the initial empty list as "nothing new".
  const [itemsLoaded, setItemsLoaded] = useState(false)
  const [openAnnouncementId, setOpenAnnouncementId] = useState(null) // null closed, 'new', or uuid
  const [openRosterPeriod, setOpenRosterPeriod] = useState(null)

  // Jeff (2026-09): developer (Jeff Chuang) couldn't post an announcement at
  // all — this check only ever matched 'admin'/'shop_manager', never
  // 'developer', even though the database side (is_manager_or_admin(),
  // migration 0058) already treats developer as admin's superset for the
  // actual RLS write. The "manager admin write announcements" policy would
  // have accepted the insert fine; the button just never showed. Same fix
  // as the roster/Learning Tracker "developer excluded too narrowly" bugs
  // from earlier this session, just the opposite shape (a role missing from
  // an allow-list here, instead of present in a deny-list there).
  const isManagerOrAdmin = profile?.role === 'admin' || profile?.role === 'shop_manager' || profile?.role === 'developer'
  // Staff can post too now (migration 0056, per Jeff) — they just can only
  // edit/delete the posts they themselves created afterwards (enforced in
  // AnnouncementDetailModal.jsx + RLS), not anyone else's. There was
  // briefly a separate "Post and receive Bulletin messages" checkbox
  // (join_bulletin_activity, migrations 0065/0066) narrowing this further
  // — Jeff removed it the same day (migration
  // 0068_remove_bulletin_activity_checkbox.sql): it only ever affected
  // staff (admin/manager always bypassed the underlying RLS regardless),
  // and that was rare enough not to need its own toggle — a staff member
  // who genuinely shouldn't post/see Bulletin at all gets deactivated
  // instead. So this is back to a plain role check; the RLS's
  // current_store_ids() already guarantees they're actually at this store.
  const canPost = isManagerOrAdmin || profile?.role === 'staff'

  async function load() {
    if (!currentStoreId || !profile) return
    setLoading(true)

    const oneMonthAgo = addMonths(new Date(), -1).toISOString()

    const [{ data: announcementRows }, { data: importantAnnouncementRows }, { data: complaintRows }, { data: rosterRows }, { data: settingsRow }, { data: changeEventRows }, { data: periodViewRows }, { data: announcementReadRows }, { data: rosterTabRow }] = await Promise.all([
      supabase
        .from('announcements')
        .select(ANNOUNCEMENT_LIST_SELECT)
        .eq('store_id', currentStoreId)
        .eq('category', 'normal')
        .gte('updated_at', oneMonthAgo)
        .order('updated_at', { ascending: false }),
      // Important announcements are exempt from the month cutoff above —
      // fetched separately (no date filter) and merged in below, deduped by
      // id, rather than folding the exemption into one `.or()` filter.
      supabase
        .from('announcements')
        .select(ANNOUNCEMENT_LIST_SELECT)
        .eq('store_id', currentStoreId)
        .eq('category', 'normal')
        .eq('is_important', true)
        .order('updated_at', { ascending: false }),
      // Customer complaints don't drop out of the feed after a month like
      // everything else here — they stay visible (via their own tab) until
      // someone actually marks them solved.
      supabase
        .from('announcements')
        .select(ANNOUNCEMENT_LIST_SELECT)
        .eq('store_id', currentStoreId)
        .eq('category', 'customer_complaint')
        .order('updated_at', { ascending: false }),
      supabase
        .from('roster_periods')
        .select('*, creator:created_by(first_name,last_name)')
        .eq('store_id', currentStoreId)
        .eq('status', 'submitted')
        .not('submitted_at', 'is', null)
        .gte('submitted_at', oneMonthAgo)
        .order('submitted_at', { ascending: false }),
      // Jeff, 2026-09-30 (migration 0079_quiz_settings_global.sql):
      // quiz_settings is a global singleton now, shared by every store —
      // no store_id filter needed (or possible) any more.
      supabase.from('quiz_settings').select('reminder_period_months').maybeSingle(),
      // Per-period "Update" badges on individual Roster feed items (see
      // below) — each specific "Roster posted" row shows its own badge for
      // whichever weeks actually changed since THIS PERSON actually opened
      // THAT week (not just switched to the Roster tab — see
      // roster_period_views, migration 0048).
      supabase.from('roster_change_events').select('roster_period_id, changed_at').eq('store_id', currentStoreId),
      supabase.from('roster_period_views').select('roster_period_id, viewed_at').eq('profile_id', profile.id),
      // This person's own "last opened THIS announcement/complaint"
      // timestamp (migration 0056) — same New/Update pattern as the Roster
      // tab above, just keyed by announcement_id instead of roster period.
      supabase.from('announcement_reads').select('announcement_id, read_at').eq('profile_id', profile.id),
      // This person's OWN user_stores row at currentStoreId — may not exist
      // at all (admin/developer), in which case the per-store permission
      // simply defaults true (see canViewRosterTabNow below).
      supabase.from('user_stores').select('can_view_roster_tab').eq('profile_id', profile.id).eq('store_id', currentStoreId).maybeSingle(),
    ])

    const canViewRosterTabNow = rosterTabRow?.can_view_roster_tab !== false
    setCanViewRosterTab(canViewRosterTabNow)

    const reminderMonths = settingsRow?.reminder_period_months ?? 3

    // Who to check for an overdue quiz: managers/admin see every active
    // staff member based at this store; a regular staff/training account
    // only ever sees their own reminder — both because we only ever fetch
    // their own profile here, and because RLS itself blocks them from
    // reading anyone else's profile or quiz_attempts rows.
    let staffRows = []
    if (isManagerOrAdmin) {
      const { data } = await supabase
        .from('profiles')
        .select('id, first_name, last_name, hire_date, created_at')
        .eq('primary_store_id', currentStoreId)
        .eq('role', 'staff')
        .eq('is_active', true)
      staffRows = data ?? []
    } else if (profile.role === 'staff' || profile.role === 'training') {
      staffRows = [profile]
    }

    let quizReminders = []
    if (staffRows.length) {
      const ids = staffRows.map((s) => s.id)
      const { data: attemptRows } = await supabase.from('quiz_attempts').select('profile_id, taken_at').in('profile_id', ids)

      const lastTakenByProfile = {}
      ;(attemptRows ?? []).forEach((a) => {
        if (!lastTakenByProfile[a.profile_id] || a.taken_at > lastTakenByProfile[a.profile_id]) {
          lastTakenByProfile[a.profile_id] = a.taken_at
        }
      })

      const now = new Date()
      quizReminders = staffRows
        .map((s) => {
          const lastTaken = lastTakenByProfile[s.id]
          const baseline = lastTaken ?? s.hire_date ?? s.created_at
          if (!baseline) return null
          const dueDate = addMonths(new Date(baseline), reminderMonths)
          if (dueDate > now) return null
          const name = `${s.first_name ?? ''} ${s.last_name ?? ''}`.trim() || 'This staff member'
          return {
            id: `quiz-reminder-${s.id}`,
            type: 'quiz_reminder',
            date: dueDate,
            title: profile.id === s.id ? 'Time to retake the quiz' : `${name} is overdue for the quiz`,
            subtitle: lastTaken ? `Last taken ${new Date(lastTaken).toLocaleDateString()}` : 'No quiz attempt on record yet',
            raw: s,
          }
        })
        .filter(Boolean)
    }

    // Jeff, 2026-10-16: "現在不要放在announcement裡面，改發到所屬店面的
    // manager,admin或developer...的訊息裡" — this used to compute a
    // 'training_hours' Bulletin card for BOTH the staff member and their
    // manager (see notifyManagersOfTrainingHours above for the full
    // before/after). The staff member's own half moved to a login popup
    // (AppShell.jsx) — nothing left to compute for a plain staff viewer
    // here. This block is purely a manager/admin/developer-viewer side
    // effect now: it sends Messages, it doesn't add anything to `items`.
    // Population still mirrors Learning Tracker's own staff list
    // (LearningTrackerPage.jsx) — this is specifically about Learning
    // Tracker's qualified tracking, so it should cover exactly who Learning
    // Tracker itself tracks.
    if (isManagerOrAdmin) {
      const { data } = await supabase
        .from('user_stores')
        .select(
          'profiles(id, first_name, last_name, role, qualified, is_active, primary_store_id, join_store_activity, training_hours_notified_band)'
        )
        .eq('store_id', currentStoreId)
      const byId = new Map()
      ;(data ?? []).forEach((m) => {
        const p = m.profiles
        // Join store activity unchecked at this (additional) store —
        // migration 0064 — matches the same exclusion Learning Tracker's
        // own staff list applies (see comment above this block).
        if (p && p.is_active && !p.qualified && !NON_PICKABLE_STAFF_ROLES.includes(p.role) && isActiveStoreMember(p, currentStoreId)) {
          byId.set(p.id, p)
        }
      })
      const trainingHourStaff = Array.from(byId.values())
      if (trainingHourStaff.length) {
        const minutesByProfile = await getWorkedMinutesByProfile(trainingHourStaff.map((s) => s.id))
        const newlyCrossed = trainingHourStaff
          .map((s) => {
            const info = trainingHoursBandInfo((minutesByProfile[s.id] ?? 0) / 60)
            // Only a band HIGHER than the one already sent counts as "new"
            // — this is what stops the same crossing being re-sent every
            // time a manager happens to reopen Bulletin.
            if (!info || info.band <= (s.training_hours_notified_band ?? 0)) return null
            // Jeff, 2026-11-27: "員工離formal剩幾小時的通知manager不用收到 (員工自己收到就好了)，
            // manager收到時間過了還沒進行formal exam的通知就好" — the "N hours left" bands are the
            // staff member's own login popup only; managers hear about it once the target is
            // reached / passed. A skipped band isn't claimed, so the first overdue band still sends.
            if (info.remaining > 0) return null
            return { staff: s, info }
          })
          .filter(Boolean)
        if (newlyCrossed.length) {
          await notifyManagersOfTrainingHours(newlyCrossed, currentStoreId, profile)
        }
      }
    }

    // This person's own "last opened THIS announcement" timestamp
    // (migration 0056), by announcement id — read once, reused for both
    // announcements and customer complaints below (they're the same table).
    const announcementReadAt = new Map((announcementReadRows ?? []).map((r) => [r.announcement_id, r.read_at]))
    // Never opened at all → "New". Opened before, but edited again since →
    // "Update". Both clear the same way: actually opening it (see openItem
    // below) upserts announcement_reads and clears the flag locally.
    function readFlags(a) {
      const readAt = announcementReadAt.get(a.id)
      return { isNewItem: !readAt, hasUpdate: !!readAt && readAt < a.updated_at }
    }

    // Merge the month-filtered rows with the unfiltered important ones,
    // deduped by id (an important announcement updated within the last
    // month would otherwise appear in both queries).
    const mergedAnnouncementRows = Array.from(
      new Map([...(announcementRows ?? []), ...(importantAnnouncementRows ?? [])].map((a) => [a.id, a])).values()
    )

    const announcementItems = mergedAnnouncementRows.map((a) => {
      // Prefer the permanent name snapshot over the live creator/editor
      // join, which goes blank once that person's account is removed.
      const actor = a.editor ?? a.creator
      const actorName = a.updated_by_name || a.created_by_name || (actor ? `${actor.first_name ?? ''} ${actor.last_name ?? ''}`.trim() : '')
      return {
        id: `announcement-${a.id}`,
        type: 'announcement',
        date: new Date(a.updated_at),
        title: a.title,
        subtitle: `${new Date(a.updated_at).toLocaleString()}${actorName ? ` · ${actorName}` : ''}`,
        isImportant: a.is_important,
        ...readFlags(a),
        raw: a,
      }
    })

    const complaintItems = (complaintRows ?? []).map((a) => {
      const actor = a.editor ?? a.creator
      const actorName = a.updated_by_name || a.created_by_name || (actor ? `${actor.first_name ?? ''} ${actor.last_name ?? ''}`.trim() : '')
      const solvedNote = a.solved
        ? ` · ✓ Solved ${new Date(a.solved_at).toLocaleDateString()}${a.solved_by_name ? ` by ${a.solved_by_name}` : ''}`
        : ''
      return {
        id: `announcement-${a.id}`,
        type: 'customer_complaint',
        date: new Date(a.updated_at),
        title: a.title,
        subtitle: `${new Date(a.updated_at).toLocaleString()}${actorName ? ` · ${actorName}` : ''}${solvedNote}`,
        isImportant: a.is_important,
        solved: a.solved,
        ...readFlags(a),
        raw: a,
      }
    })

    // Latest change_events timestamp per roster_period_id — a period with
    // no rows at all just means nobody's shift on it changed since it was
    // first published (a brand-new period counts as "changed" too, via the
    // insert in ManageRosterPage's doPersist, so this covers both cases the
    // same way). Seeded with '' rather than null/undefined: `changed_at` is
    // always a string, and comparing a string to null/undefined with `>`
    // coerces both sides to Number (the string becomes NaN), so that
    // comparison is always false — see AuthContext.jsx's refreshRosterUpdates
    // for the same bug, already fixed there the same way.
    const periodLatestChange = new Map()
    ;(changeEventRows ?? []).forEach((r) => {
      const cur = periodLatestChange.get(r.roster_period_id) ?? ''
      if (r.changed_at > cur) periodLatestChange.set(r.roster_period_id, r.changed_at)
    })
    // This person's own "last opened THIS specific week" timestamp, per
    // roster_period_id (migration 0048) — unlike the old single per-store
    // bulletin_roster_viewed_at, switching to the Roster tab never touches
    // this; only actually opening that week's roster (see openItem below)
    // does, so a still-unopened week keeps its badge even after the tab's
    // been visited.
    const periodViewedAt = new Map((periodViewRows ?? []).map((r) => [r.roster_period_id, r.viewed_at]))

    const rosterItems = !canViewRosterTabNow ? [] : (rosterRows ?? []).map((r) => {
      const creatorName = r.created_by_name || (r.creator ? `${r.creator.first_name ?? ''} ${r.creator.last_name ?? ''}`.trim() : '')
      const latestChange = periodLatestChange.get(r.id)
      const viewedAt = periodViewedAt.get(r.id)
      return {
        id: `roster-${r.id}`,
        type: 'roster',
        // Jeff, 2026-10-07: "是以roster的日期判斷新舊，不是按照publish的時間"
        // — the feed's shared newest-first sort (merged.sort below) used to
        // run every item, roster included, off `submitted_at` (when it was
        // posted/re-posted); a roster re-submitted for a PAST week would
        // then jump back to the top ahead of an already-posted future week,
        // which isn't the "new" Jeff means here. Sorting a roster item by
        // its own week_start_date instead means newer WEEKS sort above
        // older ones regardless of which got (re-)published more recently
        // — `subtitle` below still shows the real publish timestamp, that
        // just isn't the ordering key any more.
        date: parseISO(r.week_start_date),
        title: `Roster posted: ${r.week_start_date} – ${r.week_end_date}`,
        subtitle: `${new Date(r.submitted_at).toLocaleString()}${creatorName ? ` · ${creatorName}` : ''}`,
        // Jeff, 2026-10-02: "Bulletin的roster更新時不用顯示小紅點，除了有
        // 新增的roster之外" — only a week that's NEVER been opened at all
        // (`!viewedAt`) counts now; a week already opened once that then
        // got edited again (`latestChange > viewedAt`, the old condition)
        // no longer raises this. Renamed from `hasUpdate`/"Update" badge to
        // `isNew`/"New" below since that's genuinely what's left of this
        // flag's meaning now.
        isNew: !!latestChange && !viewedAt,
        raw: r,
      }
    })

    const merged = [...announcementItems, ...complaintItems, ...rosterItems, ...quizReminders].sort((a, b) => b.date - a.date)
    setItems(merged)
    setItemsLoaded(true)
    setLoading(false)
  }

  useEffect(() => {
    load()
  }, [currentStoreId, profile?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Jeff, 2026-12-27: the Sidebar's Bulletin dot used to be recomputed by AuthContext's
  // refreshBulletinUpdates (6 more API requests) every time something here was opened or saved,
  // even though this page already holds exactly those rows. Same definition as that function:
  // a normal announcement updated within the last month that's New/Update, any customer
  // complaint that's New/Update (no month window), or a roster week never opened. Quiz
  // reminders never counted. Runs after load() and after every local patch (opening an item,
  // closing the detail modal), so the dot clears the same moment the item's own badge does.
  useEffect(() => {
    if (!itemsLoaded || !setHasBulletinUpdates) return
    const oneMonthAgo = addMonths(new Date(), -1)
    const hasUpdates = items.some((i) => {
      if (i.type === 'announcement') return i.date >= oneMonthAgo && (i.isNewItem || i.hasUpdate)
      if (i.type === 'customer_complaint') return i.isNewItem || i.hasUpdate
      if (i.type === 'roster') return !!i.isNew
      return false
    })
    setHasBulletinUpdates(hasUpdates)
  }, [items, itemsLoaded, setHasBulletinUpdates])

  const visible = useMemo(() => {
    const byType = filter ? items.filter((i) => i.type === filter) : items
    // Jeff, 2026-10-19 (point 3): the star toggle narrows the Store
    // Announcement filter further, to important-only — it never applies
    // outside that filter (toggleFilter/toggleImportant below keep the two
    // in sync, so this guard is just belt-and-suspenders).
    return filter === 'announcement' && importantOnly ? byType.filter((i) => i.isImportant) : byType
  }, [items, filter, importantOnly])
  // The Roster tab's small dot (see below) stays lit as long as ANY roster
  // row in the (unfiltered) list still has an unopened update — switching
  // filters never affects this, only actually opening a week does (openItem
  // below), so it only goes out once every week's been opened.
  const hasUnviewedRoster = useMemo(() => items.some((i) => i.type === 'roster' && i.isNew), [items])
  // Same small-dot treatment for the other two tabs (migration 0056) —
  // "unviewed" covers both a never-opened item (isNewItem) and one that's
  // been edited again since this person last opened it (hasUpdate).
  const hasUnviewedAnnouncement = useMemo(
    () => items.some((i) => i.type === 'announcement' && (i.isNewItem || i.hasUpdate)),
    [items]
  )
  const hasUnviewedComplaint = useMemo(
    () => items.some((i) => i.type === 'customer_complaint' && (i.isNewItem || i.hasUpdate)),
    [items]
  )

  function toggleFilter(key) {
    setFilter((prev) => {
      const next = prev === key ? null : key
      // Switching off the Store Announcement filter (or onto a different
      // one) drops the important-only narrowing too — it has no meaning
      // outside that filter.
      if (next !== 'announcement') setImportantOnly(false)
      return next
    })
  }

  // Jeff, 2026-10-19 (point 3): star beside the Store Announcement filter
  // button. First click (from anywhere): jumps straight to the Store
  // Announcement filter AND narrows it to important-only, star fills
  // yellow. Clicking it again while already on important-only: drops back
  // to every Store Announcement, not just important ones — filter itself
  // stays put, only the narrowing clears, star goes back to outline.
  function toggleImportant() {
    if (filter === 'announcement' && importantOnly) {
      setImportantOnly(false)
    } else {
      setFilter('announcement')
      setImportantOnly(true)
    }
  }

  function openItem(item) {
    if (item.type === 'announcement' || item.type === 'customer_complaint') {
      // Unlike the Roster branch below, the read receipt itself is written
      // by AnnouncementDetailModal (migration 0056) the moment it loads an
      // existing item — not here — so it's covered no matter how the modal
      // was opened (this list, or the separate "⭐ Important Announcements"
      // picker). This list's own New/Update flags just get refreshed by the
      // full reload on close (see onClose below) rather than an optimistic
      // local patch.
      setOpenAnnouncementId(item.raw.id)
    } else if (item.type === 'roster') {
      setOpenRosterPeriod(item.raw)
      // Opening THIS specific week is "having looked at it" — clears its own
      // New badge (migration 0048), independent of every other week's.
      // Other people's own copies of this same week's badge are unaffected;
      // this is deliberately per-person, not "everyone who opens the tab".
      if (item.isNew && profile?.id) {
        supabase
          .from('roster_period_views')
          .upsert({ profile_id: profile.id, roster_period_id: item.raw.id, viewed_at: new Date().toISOString() }, { onConflict: 'profile_id,roster_period_id' })
          .then(() => {
            // Clears the Sidebar's Bulletin dot too, if this was the last unviewed thing —
            // the items effect above recomputes it from this patch.
            setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, isNew: false } : i)))
          })
      }
    }
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1 rounded-lg border border-brand-200 bg-brand-50 p-1">
          {FILTERS.filter((f) => f.key !== 'roster' || canViewRosterTab).map((f) => (
            <div key={f.key} className="flex items-center">
              <button
                onClick={() => toggleFilter(f.key)}
                className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${
                  filter === f.key ? 'bg-white text-brand-700 shadow-sm' : 'text-brand-500'
                }`}
              >
                {f.label}
                {/* A light "something in here is still unopened" hint at the
                    tab level — the detail lives on each affected Roster row
                    itself (see below), so this stays a small raised dot
                    rather than repeating an "Update" pill here too. Stays lit
                    until every week in the list has actually been opened. */}
                {f.key === 'roster' && hasUnviewedRoster && (
                  <span className="-translate-y-1.5 h-1.5 w-1.5 rounded-full bg-red-500" aria-label="New" />
                )}
                {f.key === 'announcement' && hasUnviewedAnnouncement && (
                  <span className="-translate-y-1.5 h-1.5 w-1.5 rounded-full bg-red-500" aria-label="Update" />
                )}
                {f.key === 'customer_complaint' && hasUnviewedComplaint && (
                  <span className="-translate-y-1.5 h-1.5 w-1.5 rounded-full bg-red-500" aria-label="Update" />
                )}
              </button>
              {/* Jeff, 2026-10-19 (point 3): replaces the old standalone
                  "⭐ Important Announcements" popup button — this star sits
                  right next to the Store Announcement filter instead, and
                  narrows that same filter rather than opening anything. */}
              {f.key === 'announcement' && (
                <button
                  type="button"
                  onClick={toggleImportant}
                  aria-pressed={importantOnly}
                  title={importantOnly ? 'Showing important notices only — click to show all' : 'Show important notices only'}
                  className={`px-1.5 text-lg leading-none ${
                    importantOnly ? 'text-yellow-400' : 'text-brand-300 hover:text-brand-500'
                  }`}
                >
                  {importantOnly ? '★' : '☆'}
                </button>
              )}
            </div>
          ))}
        </div>
        <div className="flex items-center gap-2">
          {canPost && <Button onClick={() => setOpenAnnouncementId('new')}>+ New Notice</Button>}
        </div>
      </div>

      {loading ? (
        <LoadingSpinner />
      ) : !visible.length ? (
        <EmptyState label="Nothing to show." />
      ) : (
        <div className="divide-y divide-brand-100 rounded-xl border border-brand-100 bg-white">
          {visible.map((item) => {
            const badge = TYPE_BADGE[item.type]
            const clickable = item.type !== 'quiz_reminder'
            const Wrapper = clickable ? 'button' : 'div'
            // Jeff, 2026-10-27: "Bulletin的未讀跟已讀訊息也可以比較清楚
            // 區分...已讀未讀用粗體可以明顯區分的話，標題前面也不需要加New
            // 標籤了" — same bold-vs-normal treatment as Message
            // (MessagePage.jsx), replacing the red "New"/"Update" badge that
            // used to sit next to the date on the right. A roster item is
            // "unread" while isNew; an announcement/complaint while either
            // never-opened (isNewItem) or opened-then-edited-again
            // (hasUpdate); a quiz reminder has no read state at all, so it's
            // never bold. The small dot on the filter tabs themselves
            // (hasUnviewedRoster/Announcement/Complaint below) is unchanged
            // — that's a different, aggregate "something's new in this
            // category" signal, not a per-row label.
            const isUnread =
              item.type === 'roster'
                ? item.isNew
                : item.type === 'announcement' || item.type === 'customer_complaint'
                  ? item.isNewItem || item.hasUpdate
                  : false
            return (
              <Wrapper
                key={item.id}
                onClick={clickable ? () => openItem(item) : undefined}
                className={`flex w-full flex-col gap-1 px-4 py-3 text-left sm:flex-row sm:items-center sm:justify-between ${
                  clickable ? 'hover:bg-brand-50' : ''
                }`}
              >
                <div className="flex items-center gap-2">
                  <Badge color={badge.color}>{badge.label}</Badge>
                  {/* Jeff, 2026-10-27: "bulletin notice裡的important標籤改成
                      星星顯示" — same ★ Important marker Message's own rows
                      use (MessagePage.jsx's toggleImportant button), instead
                      of a red "Important" badge. */}
                  {item.isImportant && (
                    <span
                      className="shrink-0 text-xl leading-none text-amber-400 drop-shadow-[0_0_4px_rgba(251,191,36,0.9)]"
                      title="Important"
                      aria-label="Important"
                    >
                      ★
                    </span>
                  )}
                  <span className={isUnread ? 'font-semibold text-gray-900' : 'font-normal text-gray-500'}>{item.title}</span>
                </div>
                <div className="flex items-center gap-3">
                  {/* Status/notification badges sit here, immediately left of
                      the date/editor text, instead of crowding the category
                      tag + title on the left — same slot for both: which
                      week's roster just changed, and whether a complaint's
                      been solved. */}
                  {item.type === 'customer_complaint' &&
                    (item.solved ? <Badge color="green">Solved</Badge> : <Badge color="gray">Unsolved</Badge>)}
                  <span className="shrink-0 text-xs text-gray-400">{item.subtitle}</span>
                  {item.type === 'quiz_reminder' && (
                    <Link
                      to="/dashboard/study-log"
                      className="shrink-0 rounded-lg bg-brand-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-600"
                    >
                      Take Quiz
                    </Link>
                  )}
                </div>
              </Wrapper>
            )
          })}
        </div>
      )}

      {openAnnouncementId && (
        <AnnouncementDetailModal
          announcementId={openAnnouncementId === 'new' ? null : openAnnouncementId}
          storeId={currentStoreId}
          onClose={() => {
            // Jeff, 2026-10-25: "store announcement跟customer complain每次
            // 點進去讀，再跳出來就要再loading一次...體驗會比較不好" — just
            // VIEWING an existing item (no edit) used to call the same full
            // load() as a real save does, re-running all 9 of this page's
            // parallel queries just to pick up this one item's own New/
            // Update flag clearing. That clearing is actually already known
            // locally the moment the modal is closing — the modal marks it
            // read as soon as it loads an existing item (migration 0056),
            // so just patch THIS item's own flags directly, same optimistic-
            // update shape the Roster branch in openItem above already uses,
            // instead of refetching everything. An actual edit still goes
            // through onSaved below, which keeps the real reload — title/
            // content/updated_at genuinely changed there.
            const closedId = openAnnouncementId
            setOpenAnnouncementId(null)
            setItems((prev) =>
              prev.map((i) => (i.id === `announcement-${closedId}` ? { ...i, isNewItem: false, hasUpdate: false } : i))
            )
          }}
          onSaved={() => {
            setOpenAnnouncementId(null)
            load()
          }}
        />
      )}
      {openRosterPeriod && (
        <Modal
          open
          onClose={() => setOpenRosterPeriod(null)}
          extraWide
          title={`Roster: ${openRosterPeriod.week_start_date} – ${openRosterPeriod.week_end_date}`}
        >
          <RosterWeekTable period={openRosterPeriod} />
        </Modal>
      )}
    </div>
  )
}
