import { useEffect, useRef, useState } from 'react'
import { correctedNow, getLastEvent, isOpenShift, newPunchAttempt, parseAndValidateQrPayload, submitClockEvent } from './attendance'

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
  // Jeff, 2026-12-09: Alice scanned three times on a weak signal because nothing on screen showed
  // the first scan was still being recorded (the old "still recording" notice only appeared after
  // 8 s, and could be dismissed). `inFlightRef` is true from the moment a valid scan is decoded
  // until its request settles: no new scan can start meanwhile. `scanSeqRef` / `abandonedUpToRef`
  // let "Stop waiting" (offered after 60 s) release the lock without a late result from the old
  // request clobbering the screen.
  const inFlightRef = useRef(false)
  // The scan currently being recorded (null when idle): { attempt, scan, parsed, runs, done, ... }.
  const ctxRef = useRef(null)

  async function refreshStatus() {
    if (!profileId) return
    setLastEvent(await getLastEvent(profileId))
  }

  useEffect(() => {
    refreshStatus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId])

  function openScanner() {
    if (inFlightRef.current) return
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
    if (feedback?.type === 'pending') {
      // A scan is still being recorded: the popup can't be closed (that is what let people scan
      // again) — except by "Give up", offered once it has been up for a few seconds.
      if (!feedback.canAct) return
      const ctx = ctxRef.current
      if (ctx && !ctx.done) {
        ctx.done = true
        ctx.abandoned = true
        ctx.cleanup()
      }
      inFlightRef.current = false
      setFeedback({
        type: 'error',
        text: "Not confirmed. Please don't scan again straight away — check your Attendance log (or ask your manager) to see whether it was recorded.",
      })
      return
    }
    setFeedback(null)
  }

  async function handleScan(raw) {
    if (handledRef.current || inFlightRef.current) return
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

    // Show "recording…" straight away (not after a delay) and keep it up, un-dismissable, until the
    // scan has been recorded — so a slow connection never looks like "nothing happened".
    // Jeff, 2026-12-09: if the connection is the problem the person can switch Wi-Fi / mobile data
    // and press Retry (or just wait: it also retries by itself when the phone is back online).
    // Every retry re-sends the SAME punch (same id, same scan time, same in/out decision — see
    // newPunchAttempt), so a try that had actually gone through is never duplicated.
    inFlightRef.current = true
    const scanTimeText = new Date(scan.atIso).toLocaleTimeString()
    const ctx = {
      attempt: newPunchAttempt(),
      scan,
      parsed,
      runs: 0,
      done: false,
      abandoned: false,
      lastStart: 0,
      timers: [],
      cleanup: () => {},
    }
    ctxRef.current = ctx

    // Manual "Retry now": show "Retrying…" at once (and for at least ~1 s) so a press on a dead
    // connection visibly does something, then report the outcome with the time of the try.
    const retryNow = () => {
      if (ctx.done) return
      setFeedback((f) => (f?.type === 'pending' ? { ...f, retrying: true } : f))
      runAttempt(ctx, true)
    }
    setFeedback({
      type: 'pending',
      text: 'Recording your clock in/out…',
      sub: 'Please wait — do not scan again.',
      retry: retryNow,
    })
    const stillPending = (f) => f?.type === 'pending' && !ctx.done
    ctx.timers.push(
      setTimeout(() => {
        setFeedback((f) =>
          stillPending(f)
            ? {
                ...f,
                canAct: true,
                // keep the "No connection yet…" wording if that state was already reached
                ...(f.offline
                  ? {}
                  : { sub: 'Taking a while? Check your signal — you can switch Wi-Fi or mobile data, then tap Retry. Do not scan again.' }),
              }
            : f
        )
      }, 8000)
    )
    const onBackOnline = () => {
      if (!ctx.done && Date.now() - ctx.lastStart > 3000) runAttempt(ctx)
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') onBackOnline()
    }
    window.addEventListener('online', onBackOnline)
    document.addEventListener('visibilitychange', onVisible)
    ctx.cleanup = () => {
      ctx.timers.forEach(clearTimeout)
      window.removeEventListener('online', onBackOnline)
      document.removeEventListener('visibilitychange', onVisible)
    }

    async function runAttempt(c2, manual = false) {
      if (c2.done) return
      c2.runs += 1
      c2.lastStart = Date.now()
      const startedAt = Date.now()
      let res
      try {
        res = await submitClockEvent(profileId, parsed.storeId, scan, c2.attempt)
      } catch (e) {
        res = { data: null, error: e, thrown: true }
      }
      c2.runs -= 1
      if (c2.done) {
        // Finished or given up while this try was in the air: just refresh the status.
        if (c2.abandoned && res?.data) refreshStatus()
        return
      }
      const networkFail =
        !!res.lookupFailed || (!!res.error && (res.thrown || /fetch|network|timeout|timed out|load failed|offline|abort/i.test(res.error?.message ?? '')))
      if (networkFail) {
        // Not recorded as far as we know, or no answer: stay on the popup and wait for a retry.
        if (c2.runs === 0) {
          const show = () => {
            if (c2.done) return
            const triedAt = new Date().toLocaleTimeString()
            setFeedback((f) =>
              f?.type === 'pending'
                ? {
                    ...f,
                    offline: true,
                    canAct: true,
                    retrying: false,
                    text: manual ? 'Still no connection…' : 'No connection yet…',
                    sub: `Switch Wi-Fi or mobile data, then tap Retry — it also retries by itself when you're back online. Do not scan again. (Scanned at ${scanTimeText}${manual ? ` · last tried ${triedAt}` : ''})`,
                  }
                : f
            )
          }
          // Keep "Retrying…" visible for at least 1 s after a manual press.
          const wait = manual ? Math.max(0, 1000 - (Date.now() - startedAt)) : 0
          if (wait) setTimeout(show, wait)
          else show()
        }
        return
      }
      c2.done = true
      c2.cleanup()
      inFlightRef.current = false
      showResult(res)
    }

    function showResult(res) {
      const { data, error, eventType, missedPrevious, tooSoon, waitSeconds, lastType } = res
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

    runAttempt(ctx)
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
    // True while a scan is being recorded — callers can use it to grey out their scan button too.
    isRecording: feedback?.type === 'pending',
  }
}
