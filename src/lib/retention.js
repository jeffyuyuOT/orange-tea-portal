// Jeff, 2026-10-29: My Information uploads (TFN / Super / Consent files) and bank details are
// kept for 14 days at most (Jeff, 2026-12-21: was 30) — or until payroll has been calculated and submitted from OT Portal data,
// whichever comes first. Daily cleanup jobs (migrations 0154, 0155, 0178) do the deleting.
export const RETENTION_DAYS = 14

// "November 28" — the day the data is removed (saved/uploaded time + 30 days), in Brisbane time.
export function retainedUntil(savedAt) {
  const d = new Date(new Date(savedAt).getTime() + RETENTION_DAYS * 24 * 60 * 60 * 1000)
  return new Intl.DateTimeFormat('en-AU', { month: 'long', day: 'numeric', timeZone: 'Australia/Brisbane' })
    .format(d)
    .split(' ')
    .reverse()
    .join(' ')
}
