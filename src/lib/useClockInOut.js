import { useEffect, useRef, useState } from 'react'
import { correctedNow, getLastEvent, isOpenShift, parseAndValidateQrPayload, submitClockEvent } from './attendance'

// Jeff, 2026-10-01: "手機版的scan to check in按鈕能再做一個快捷鍵在選擇分店跟
// 姓名的中間嗎" — the scan-to-clock-in/out flow used to live entirely inside
// TimeAttendancePage.jsx's ClockInOutTab, so using it from anywhere else (the
// new header shortcut in AppShell.jsx, see the 2026-10-01 comment there)
// would have meant copy-pasting the same state machine and risking the two
// copies drifting apart. Pulled out into this one shared hook instead —
// ClockInOutTab and AppShell's header button both call it and just render
// their own UI around whatever it gives back.
//
// Same behavior as before: `feedback` auto-describes the punch that was just
// recorded (or why it was rejected) and is left for the caller to clear
// (ClockInOutTab clears it on the next `openScanner`; AppShell auto-dismisses
// its toast on a timer instead, since there's no persistent place on every
// page to leave it sitting).
export function useClockInOut(profileId, accessibleStores) {
  const [lastEvent, setLastEvent] = useState(undefined) // undefined = loading, null = never punched
  const [showScanner, setShowScanner] = useState(false)
  const [feedback, setFeedback] = useState(null) // { type: 'success'|'error', text }
  // Guards against QrScannerModal's onScan firing more than once (e.g. the
  // decode loop finding the same frame twice) before we've had a chance to
  // close it — without this a fast double-fire could submit two punches for
  // one scan.
  const handledRef = useRef(false)

  async function refreshStatus() {
    if (!profileId) return
    setLastEvent(await getLastEvent(profileId))
  }

  useEffect(() => {
    refreshStatus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId])

  function openScanner() {
    handledRef.current = false
    setFeedback(null)
    setShowScanner(true)
  }

  function closeScanner() {
    setShowScanner(false)
  }

  // Jeff, 2026-10-02: the "Scan" button itself (both callers) is disabled
  // while `feedback` is still set — this is what actually enforces "不能再
  // scan一次" (can't scan again) — so this is the only way `feedback` gets
  // cleared once a scan result comes in: explicitly, from the result
  // modal's own OK button, never a timer and never just by opening the
  // scanner again (openScanner also clears it, but it can't be reached
  // while the Scan button is disabled on account of feedback still being set).
  function dismissFeedback() {
    setFeedback(null)
  }

  async function handleScan(raw) {
    if (handledRef.current) return
    handledRef.current = true
    // Jeff, 2026-12-05: remember WHEN the code was scanned — if the phone gets suspended before
    // the punch request goes out, the punch is still recorded at this time (see submitClockEvent).
    const scan = { atIso: correctedNow().toISOString(), deviceMs: Date.now() }
    setShowScanner(false)

    const parsed = parseAndValidateQrPayload(raw)
    if (!parsed) {
      setFeedback({ type: 'error', text: "That code has expired or isn't a valid Orange Tea clock-in code — please scan the screen again." })
      return
    }
    if (!accessibleStores?.some((s) => s.id === parsed.storeId)) {
      setFeedback({ type: 'error', text: `That code is for a store you don't have access to (${parsed.storeName || 'unknown store'}).` })
      return
    }

    // If recording takes more than a few seconds, say so — otherwise the person assumes the
    // punch worked and locks their phone (Sharon, 2026-12-05). Replaced by the real result below.
    const slowTimer = setTimeout(() => {
      setFeedback({
        type: 'pending',
        text: 'Still recording your clock in/out — please keep this screen open until it says Recorded.',
      })
    }, 8000)
    let result
    try {
      result = await submitClockEvent(profileId, parsed.storeId, scan)
    } finally {
      clearTimeout(slowTimer)
    }
    const { data, error, eventType, missedPrevious, tooSoon, waitSeconds, lastType } = result
    if (tooSoon) {
      // Jeff, 2026-11-21: 30-second gap between a clock-in and the next clock-out (and vice
      // versa) — nothing was recorded; tell them how long to wait.
      setFeedback({
        type: 'error',
        text: `You just clocked ${lastType === 'clock_in' ? 'in' : 'out'} — please wait ${waitSeconds} more second${waitSeconds === 1 ? '' : 's'} before you clock ${lastType === 'clock_in' ? 'out' : 'in'}.`,
      })
      return
    }
    if (error) {
      setFeedback({ type: 'error', text: 'Something went wrong recording that — please try again.' })
      return
    }
    setFeedback({
      type: 'success',
      // Jeff, 2026-10-07: "log in視窗的字和勾勾用綠色，log out視窗的字和勾勾用
      // 紅色" — ClockFeedbackModal needs to know which of the two this was
      // to color itself; carried as its own field rather than making it
      // re-parse `text` back apart.
      kind: eventType === 'clock_in' ? 'in' : 'out',
      text:
        `${eventType === 'clock_in' ? 'Clocked in' : 'Clocked out'} at ${parsed.storeName || 'store'} — ${new Date(data?.occurred_at ?? Date.now()).toLocaleTimeString()}.` +
        (missedPrevious ? ' Your previous shift had no clock-out, so it is marked as a missed clock-out.' : ''),
    })
    refreshStatus()
  }

  return {
    lastEvent,
    // A clock-in older than 16 h no longer counts as "clocked in" (see isOpenShift).
    isClockedIn: isOpenShift(lastEvent),
    showScanner,
    feedback,
    setFeedback,
    dismissFeedback,
    openScanner,
    closeScanner,
    handleScan,
  }
}
