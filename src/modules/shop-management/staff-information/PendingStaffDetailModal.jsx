import { useState } from 'react'
import { supabase } from '../../../lib/supabaseClient'
import Modal from '../../../components/ui/Modal'
import Button from '../../../components/ui/Button'
import { useAuth } from '../../../lib/AuthContext'

// Pending staff have no profiles row of their own (profiles.id is a hard
// FK to auth.users), so there's no "edit their details" page for them the
// way there is for real staff — this is just the one field that belongs to
// them that Staff Information covers: the name other people see for them.
// Jeff, 2026-12-12: linking them to a real account and removing them can now be done from here too
// (anyone with Staff Information access, not just admin in User Management) — via the
// link_pending_staff / remove_pending_staff functions (migration 0177). Renaming their original name
// still lives in Admin Center > User Management.
export default function PendingStaffDetailModal({ pending, staffOptions = [], onClose, onSaved }) {
  const { profile: me } = useAuth()
  // An accountant only views this page; everyone else who can open it can link / remove.
  const canManage = me?.role !== 'accountant'
  const [linkTarget, setLinkTarget] = useState('')
  const [confirm, setConfirm] = useState(null) // 'link' | 'remove' | null
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [displayName, setDisplayName] = useState(pending.roster_display_name ?? pending.display_name ?? '')
  const [saving, setSaving] = useState(false)

  async function save() {
    setSaving(true)
    await supabase
      .from('roster_pending_staff')
      .update({ roster_display_name: displayName.trim() || null })
      .eq('id', pending.id)
    setSaving(false)
    onSaved()
  }

  async function runAction() {
    setBusy(true)
    setError('')
    const { error: err } =
      confirm === 'link'
        ? await supabase.rpc('link_pending_staff', { p_pending_id: pending.id, p_profile_id: linkTarget })
        : await supabase.rpc('remove_pending_staff', { p_pending_id: pending.id })
    setBusy(false)
    if (err) {
      setError(err.message)
      return
    }
    onSaved()
  }

  const linkTargetName = (() => {
    const s = staffOptions.find((o) => o.id === linkTarget)
    return s ? `${s.first_name ?? ''} ${s.last_name ?? ''}`.trim() : ''
  })()

  return (
    <Modal
      open
      onClose={onClose}
      title={pending.display_name}
      footer={
        <>
          {canManage && (
            <Button variant="danger" onClick={() => setConfirm('remove')}>
              Remove
            </Button>
          )}
          <Button onClick={save} disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Name">
          <input className="input bg-gray-50 text-gray-400" value={pending.display_name} disabled />
        </Field>
        <Field
          label="Display name"
          hint="Shown instead of their name wherever other people see it — Bulletin Board, Manage Roster, Leave Schedule, Learning Tracker. Leave blank to just use their name as entered."
        >
          <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        </Field>
        {canManage && (
          <Field
            label="Link to account"
            hint="Once they have a real account at this store, link this name to it: every shift already rostered under this name moves onto their account, and this Pending entry is removed."
          >
            <div className="flex items-center gap-2">
              <select
                className="input"
                value={linkTarget}
                onChange={(e) => {
                  setLinkTarget(e.target.value)
                  setConfirm(null)
                }}
              >
                <option value="">Select staff…</option>
                {staffOptions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {`${s.first_name ?? ''} ${s.last_name ?? ''}`.trim() || '(unnamed)'}
                  </option>
                ))}
              </select>
              <Button variant="secondary" disabled={!linkTarget} onClick={() => setConfirm('link')}>
                Link
              </Button>
            </div>
          </Field>
        )}
        {canManage && confirm && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            {confirm === 'link'
              ? `Link "${pending.display_name}" to ${linkTargetName}? Their rostered shifts move onto that account and this Pending entry is removed.`
              : `Remove "${pending.display_name}" from Pending staff? Shifts already rostered under this name stay on the roster as plain names.`}
            <div className="mt-2 flex gap-2">
              <Button variant="danger" disabled={busy} onClick={runAction}>
                {busy ? 'Working…' : confirm === 'link' ? 'Yes, link' : 'Yes, remove'}
              </Button>
              <Button variant="secondary" disabled={busy} onClick={() => setConfirm(null)}>
                Cancel
              </Button>
            </div>
            {error && <p className="mt-2 text-red-600">{error}</p>}
          </div>
        )}
      </div>
    </Modal>
  )
}

function Field({ label, hint, children }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-gray-500">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-gray-400">{hint}</span>}
    </label>
  )
}
