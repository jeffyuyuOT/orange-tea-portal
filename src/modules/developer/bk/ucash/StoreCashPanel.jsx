import { useEffect, useMemo, useRef, useState } from 'react'
import Button from '../../../../components/ui/Button'
import Modal from '../../../../components/ui/Modal'
import LoadingSpinner from '../../../../components/ui/LoadingSpinner'
import {
  RUJU_TARGET_LABELS,
  daysInMonth,
  toNum,
  ymd,
  brisbaneToday,
  brisbaneTodayStr,
  monthStart,
  cashDaysFromRows,
  computeCashDay,
  computeCashSummary,
  dLimitProblems,
  dMaxAmount,
  dwSigned,
  fmtMoney,
  isWeekend,
  monthDates,
  numToInput,
  otherIncomeByDate,
  sfOcaMapFromRows,
  toggleStocked,
  weekdayOf,
} from '../bkUtils'
import { countUnstockedBefore, listCashDayRows, listEntries, loadCashMonth, loadOpeningBalance, saveCashDays, saveOpeningBalance, stockDaysBefore } from '../bkData'
import { exportCashXlsx } from '../bkExcel'
import { Field, MoneyInput, NoteButton, Notice, StoreTabs, YearMonthPicker, inputCls } from '../bkUi'
import EntryForm from './EntryForm'

const emptyCashDay = () => ({ actual_ca: '', d_amount: '', d_stocked: false })

function SummaryCard({ label, value, hint, tone = 'text-brand-900' }) {
  return (
    <div className="rounded-xl border border-brand-100 bg-white px-4 py-3">
      <div className="text-xs font-medium text-gray-500">{label}</div>
      <div className={`text-xl font-semibold tabular-nums ${tone}`}>{fmtMoney(value)}</div>
      {hint && <div className="text-[11px] text-gray-400">{hint}</div>}
    </div>
  )
}

// The side lists (D/W, 入金, Icost, Ucost, 其他收入) as tiles: only the month's
// total shows; clicking opens the detail window (EntryDetailModal below).
function TotalTile({ title, tone, total, count, onOpen }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-left transition hover:shadow-sm ${tone.border} ${tone.foot}`}
      title="點擊查看明細"
    >
      <span>
        <span className={`block text-sm font-semibold ${tone.head.split(' ')[1]}`}>{title}</span>
        <span className="text-[11px] text-gray-500">{count} 筆 · 點擊看明細</span>
      </span>
      <span className="text-xl font-semibold tabular-nums text-gray-800">{fmtMoney(total)}</span>
    </button>
  )
}

const KIND_LABEL = { deposit: 'Deposit', withdraw: 'Withdraw' }

// What the Description column shows: D/W and 入金 have no free-text description
// of their own as the primary thing, so their type leads.
function entryDescription(kindKey, e) {
  const desc = (e.description ?? '').trim()
  if (kindKey === 'dw') return desc ? `${KIND_LABEL[e.kind]} · ${desc}` : KIND_LABEL[e.kind]
  if (kindKey === 'ruju') {
    const target = RUJU_TARGET_LABELS[e.ruju_target] ?? ''
    return desc ? `${target} · ${desc}` : target
  }
  return desc
}

function EntryDetailModal({ detail, entries, storeId, stores, onClose, onNote, onChanged }) {
  const [range, setRange] = useState('month') // 'month' | 'fy'
  const [editing, setEditing] = useState(null)
  const [fyRows, setFyRows] = useState(null)
  const [error, setError] = useState('')
  const t = brisbaneToday()
  const fyStartYear = t.month >= 7 ? t.year : t.year - 1
  const fyFrom = monthStart(fyStartYear, 7)
  const today = brisbaneTodayStr()

  useEffect(() => {
    if (range !== 'fy' || fyRows) return
    let cancelled = false
    listEntries({ storeId, from: fyFrom, to: today, kinds: detail.kinds })
      .then((r) => !cancelled && setFyRows(r))
      .catch((e) => !cancelled && setError(e.message))
    return () => {
      cancelled = true
    }
  }, [range, fyRows, storeId, fyFrom, today, detail.kinds])

  const monthRows = entries.filter((e) => detail.kinds.includes(e.kind))
  const rows = (range === 'month' ? monthRows : fyRows ?? [])
    .slice()
    .sort((a, b) => a.entry_date.localeCompare(b.entry_date) || String(a.created_at).localeCompare(String(b.created_at)))
  const amountOf = (e) => (detail.key === 'dw' ? dwSigned(e) : Number(e.amount))
  const total = rows.reduce((n, e) => n + amountOf(e), 0)
  const loading = range === 'fy' && !fyRows && !error

  return (
    <Modal open onClose={onClose} title={`${detail.title} — 明細`} footer={<Button onClick={onClose}>關閉</Button>}>
      <div className="space-y-3 text-sm">
        <div className="flex gap-1 rounded-lg bg-brand-50 p-1">
          {[
            ['month', '當月'],
            ['fy', '會計年度'],
          ].map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => setRange(k)}
              className={`flex-1 rounded-md px-3 py-1.5 text-sm font-semibold transition ${
                range === k ? 'bg-white text-brand-700 shadow-sm' : 'text-brand-800/70 hover:text-brand-700'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {range === 'fy' && (
          <div className="text-xs text-gray-500">
            會計年度：{fyFrom} ～ {today}（今年 7 月 1 日起到今天）
          </div>
        )}
        {error && <Notice kind="error">{error}</Notice>}
        {loading ? (
          <LoadingSpinner />
        ) : (
          <div className="max-h-[55vh] overflow-auto rounded-lg border border-gray-100">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-white text-left text-xs text-gray-500">
                <tr>
                  <th className="whitespace-nowrap px-3 py-1.5 font-medium">日期</th>
                  <th className="whitespace-nowrap px-3 py-1.5 text-right font-medium">金額</th>
                  <th className="w-full px-3 py-1.5 font-medium">Description</th>
                  <th className="whitespace-nowrap px-3 py-1.5 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-3 py-3 text-center text-gray-300">
                      —
                    </td>
                  </tr>
                )}
                {rows.map((e) => (
                  <tr key={e.id} className="border-t border-gray-100">
                    <td className="whitespace-nowrap px-3 py-1.5">{range === 'month' ? e.entry_date.slice(5) : e.entry_date}</td>
                    <td className="whitespace-nowrap px-3 py-1.5 text-right tabular-nums">{fmtMoney(amountOf(e))}</td>
                    <td className="break-words px-3 py-1.5">
                      {entryDescription(detail.key, e)}
                      <NoteButton note={e.note} onOpen={onNote} />
                    </td>
                    <td className="whitespace-nowrap px-3 py-1.5 text-right">
                      {e.transfer_group_id ? (
                        <span className="text-xs text-gray-300">分店transfer</span>
                      ) : (
                        <Button variant="secondary" onClick={() => setEditing(e)}>
                          編輯
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t bg-brand-50 font-semibold">
                  <td className="px-3 py-1.5">Total</td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right tabular-nums">{fmtMoney(total)}</td>
                  <td className="px-3 py-1.5 text-xs font-normal text-gray-500">{rows.length} 筆</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>
      <Modal open={!!editing} onClose={() => setEditing(null)} title="編輯收支">
        {editing && (
          <EntryForm
            storeId={storeId}
            stores={stores}
            initial={editing}
            onCancel={() => setEditing(null)}
            onSaved={() => {
              setEditing(null)
              setFyRows(null) // re-read the 會計年度 list
              onChanged?.()
            }}
          />
        )}
      </Modal>
    </Modal>
  )
}

const TONES = {
  dw: { border: 'border-sky-200', head: 'bg-sky-100 text-sky-900', foot: 'bg-sky-50 border-sky-200' },
  icost: { border: 'border-amber-200', head: 'bg-amber-100 text-amber-900', foot: 'bg-amber-50 border-amber-200' },
  ucost: { border: 'border-rose-200', head: 'bg-rose-100 text-rose-900', foot: 'bg-rose-50 border-rose-200' },
  ruju: { border: 'border-emerald-200', head: 'bg-emerald-100 text-emerald-900', foot: 'bg-emerald-50 border-emerald-200' },
  income: { border: 'border-teal-200', head: 'bg-teal-100 text-teal-900', foot: 'bg-teal-50 border-teal-200' },
}

const SIDE_LISTS = [
  { key: 'dw', title: 'D/W', kinds: ['deposit', 'withdraw'], total: 'dw' },
  { key: 'ruju', title: '入金', kinds: ['ruju'], total: 'ruju' },
  { key: 'icost', title: 'Icost', kinds: ['icost'], total: 'icost' },
  { key: 'ucost', title: 'Ucost', kinds: ['ucost'], total: 'ucost' },
  { key: 'income', title: '其他收入', kinds: ['other_income'], total: 'otherIncome' },
]

// 分店現金: COH / UCOH / D / P/L for one store+month, the day-by-day table you
// type 實 CA and D into, and the month's 收支 lists beside it.
export default function StoreCashPanel({ stores, store, year, month, active, entriesVersion, drafts, onNavigate, onDirtyChange, onSaveReady, onEntriesChanged }) {
  const [open, setOpen] = useState({ coh: 0, ucoh: 0, dun: 0 })
  const [sfMap, setSfMap] = useState({})
  const [cashDays, setCashDays] = useState({})
  const [entries, setEntries] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [stockPrior, setStockPrior] = useState(false) // a 入庫 tick was made here → on save, also tick every day of earlier months
  const [error, setError] = useState('')
  const [msg, setMsg] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [addOpen, setAddOpen] = useState(false)
  const [noteText, setNoteText] = useState(null)
  const [balanceForm, setBalanceForm] = useState(null)
  const [dInfo, setDInfo] = useState(null) // date whose 可 D 金額 popup is open
  const [actionOpen, setActionOpen] = useState(false)
  const [fyOther, setFyOther] = useState(undefined) // P/L of the FY's other months (saved data)
  const [detail, setDetail] = useState(null) // { key, title, kinds } of the open side-list window

  const [otherDrafts, setOtherDrafts] = useState(0) // other store / month sheets with unsaved typing
  const draftKey = `${store.id}|${year}|${month}`
  const loadedKeyRef = useRef(null) // the sheet whose data is on screen (null while loading another one)

  // Hand the parent this sheet's save (→ true / false) for BK's 儲存 button.
  const saveRef = useRef(null)
  saveRef.current = save
  useEffect(() => {
    onSaveReady?.(() => saveRef.current())
    return () => onSaveReady?.(null)
  }, [onSaveReady])

  // Full load whenever the store / month changes.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      setLoading(true)
      loadedKeyRef.current = null
      setError('')
      setMsg('')
      try {
        const data = await loadCashMonth(store.id, year, month)
        if (cancelled) return
        setOpen(data.open)
        setSfMap(sfOcaMapFromRows(data.sfDays))
        setEntries(data.entries)
        // Typing left here earlier (switched away without saving) comes back.
        const draft = drafts?.current?.[`${store.id}|${year}|${month}`]
        if (draft) {
          setCashDays(draft.cashDays)
          setStockPrior(!!draft.stockPrior)
          setDirty(true)
        } else {
          setCashDays(cashDaysFromRows(data.cashDays))
          setStockPrior(false)
          setDirty(false)
        }
        loadedKeyRef.current = `${store.id}|${year}|${month}`
      } catch (e) {
        if (!cancelled) setError(e.message)
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [store.id, year, month, reloadKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // Keep this sheet's unsaved typing as a draft (and report "unsaved" upward, which
  // lights BK's 儲存 button) — only once its own data is on screen, so a sheet that is
  // still loading never writes the previous sheet's numbers under its key.
  useEffect(() => {
    const store = drafts?.current
    if (!store) {
      onDirtyChange?.(dirty)
      return
    }
    if (loadedKeyRef.current === draftKey) {
      if (dirty) store[draftKey] = { cashDays, stockPrior }
      else delete store[draftKey]
    }
    const total = Object.keys(store).length
    setOtherDrafts(total - (store[draftKey] ? 1 : 0))
    onDirtyChange?.(total > 0)
  }, [cashDays, dirty, stockPrior, draftKey, drafts, onDirtyChange])

  // Coming back to the tab / entries edited elsewhere: refresh the parts that
  // live outside this table (O.CA, opening balance, 收支) but keep what's typed.
  useEffect(() => {
    if (!active) return
    let cancelled = false
    loadCashMonth(store.id, year, month)
      .then((data) => {
        if (cancelled) return
        setOpen(data.open)
        setSfMap(sfOcaMapFromRows(data.sfDays))
        setEntries(data.entries)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [active, entriesVersion, store.id, year, month])

  // The FY (1 July – 30 June) the shown month belongs to, and its P/L from the
  // months OTHER than the one on screen (saved data). The on-screen month is
  // added live below, so unsaved typing is reflected in the FY figure too.
  const fyStartYear = month >= 7 ? year : year - 1
  const fyLabel = `${String(fyStartYear).slice(-2)}-${String(fyStartYear + 1).slice(-2)}FY`
  useEffect(() => {
    let cancelled = false
    const from = ymd(fyStartYear, 7, 1)
    const to = ymd(fyStartYear + 1, 6, daysInMonth(fyStartYear + 1, 6))
    const curFrom = monthStart(year, month)
    const curTo = monthDates(year, month).slice(-1)[0]
    const outside = (d) => d < curFrom || d > curTo
    ;(async () => {
      try {
        const [{ cashDays: cd, sfDays }, ucosts] = await Promise.all([
          listCashDayRows({ storeId: store.id, from, to }),
          listEntries({ storeId: store.id, from, to, kinds: ['ucost'] }),
        ])
        const oca = new Map(sfDays.map((r) => [r.day, toNum(r.o_ca)]))
        let pl = 0
        for (const c of cd) {
          if (!outside(c.day)) continue
          const r = computeCashDay(oca.get(c.day) ?? 0, c)
          pl += (r.d ?? 0) + (r.pm ?? 0)
        }
        for (const e of ucosts) if (outside(e.entry_date)) pl -= toNum(e.amount) ?? 0
        if (!cancelled) setFyOther(Math.round(pl * 100) / 100)
      } catch (e) {
        if (!cancelled) setFyOther(`ERR:${e?.message ?? e}`)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [store.id, fyStartYear, year, month, active, entriesVersion, reloadKey, msg])

  const dates = useMemo(() => monthDates(year, month), [year, month])
  // 其他收入 raises a day's max D: maxD = O.CA + the day's 其他收入. D may not exceed it.
  const incomeMap = useMemo(() => otherIncomeByDate(entries), [entries])
  const dayRows = useMemo(
    () =>
      dates.map((date) => ({
        date,
        ...computeCashDay(sfMap[date], cashDays[date], incomeMap[date] ?? 0),
        income: incomeMap[date] ?? 0,
        maxD: dMaxAmount(sfMap[date], incomeMap[date]),
      })),
    [dates, sfMap, cashDays, incomeMap]
  )
  const overLimit = useMemo(() => new Set(dLimitProblems(dayRows).map((r) => r.date)), [dayRows])
  const summary = useMemo(() => computeCashSummary(open.coh, open.ucoh, dayRows, entries, open.dun), [open, dayRows, entries])

  function setField(date, field, value) {
    setCashDays((prev) => ({ ...prev, [date]: { ...emptyCashDay(), ...prev[date], [field]: value } }))
    setDirty(true)
    setMsg('')
  }
  async function onStockToggle(date, checked) {
    setMsg('')
    // Jeff, 2026-11-12: ticking 入庫 ticks the earlier days of EARLIER months right away (no 儲存
    // needed for those), and the 上月月底 balance is refreshed at once. Asked first, and only when
    // something earlier is actually still unticked, so the normal daily tick has no prompt.
    if (checked) {
      const before = monthStart(year, month)
      let n = 0
      try {
        n = await countUnstockedBefore(store.id, before)
      } catch (e) {
        setError(e.message)
        return
      }
      if (n > 0) {
        const ok = window.confirm(
          `${year}年${month}月之前還有 ${n} 天沒有勾入庫。勾取後這些日子會一併勾取（立即生效，不用按儲存）。確定要勾取嗎？`
        )
        if (!ok) return
        try {
          await stockDaysBefore(store.id, before)
        } catch (e) {
          setError(e.message)
          return
        }
        // An unsaved draft of an earlier month of this store would write 入庫 = off back on 儲存.
        const cur = year * 12 + month
        for (const [key, draft] of Object.entries(drafts?.current ?? {})) {
          const [sid, y, m] = key.split('|')
          if (sid !== store.id || Number(y) * 12 + Number(m) >= cur) continue
          for (const d of Object.keys(draft.cashDays ?? {})) draft.cashDays[d] = { ...draft.cashDays[d], d_stocked: true }
        }
        loadCashMonth(store.id, year, month)
          .then((data) => setOpen(data.open)) // the opening 耗損（未入庫） balance changed
          .catch(() => {})
        setError('')
        setMsg(`已一併勾取 ${year}年${month}月之前 ${n} 天的入庫。`)
      }
    }
    setCashDays((prev) => {
      const current = Object.fromEntries(dates.map((d) => [d, !!prev[d]?.d_stocked]))
      const next = toggleStocked(dates, current, date, checked)
      const out = { ...prev }
      for (const d of dates) {
        if (next[d] !== current[d]) out[d] = { ...emptyCashDay(), ...prev[d], d_stocked: next[d] }
      }
      return out
    })
    if (checked) setStockPrior(true)
    setDirty(true)
  }

  // 儲存: writes the sheet on screen AND every draft left on other stores / months.
  async function save() {
    const over = dirty ? dLimitProblems(dayRows) : []
    if (over.length > 0) {
      setMsg('')
      setError(
        `耗損不能超過可耗損的最大金額（O.CA + 其他收入），請先修正：${over
          .map((r) => `${r.date.slice(5)}（耗損 ${fmtMoney(r.d)} > 可耗損 ${fmtMoney(r.maxD)}）`)
          .join('、')}`
      )
      return false
    }
    setSaving(true)
    setError('')
    setMsg('')
    try {
      let saved = 0
      if (dirty) {
        await saveCashDays(store.id, cashDays)
        // 入庫 ticked here → every earlier day (earlier months too) is ticked as well.
        if (stockPrior) {
          await stockDaysBefore(store.id, monthStart(year, month))
          setStockPrior(false)
          setReloadKey((k) => k + 1) // the opening 耗損（未入庫） balance changed
        }
        setDirty(false)
        saved += 1
      }
      const failures = []
      for (const [key, draft] of Object.entries(drafts?.current ?? {})) {
        if (key === draftKey) continue
        const [sid, y, m] = key.split('|')
        const label = `${stores.find((s) => s.id === sid)?.name ?? ''} ${y}年${Number(m)}月`
        try {
          // Same D-limit check as the sheet on screen, against that month's saved O.CA / 其他收入.
          const data = await loadCashMonth(sid, Number(y), Number(m))
          const sf = sfOcaMapFromRows(data.sfDays)
          const inc = otherIncomeByDate(data.entries)
          const rows = monthDates(Number(y), Number(m)).map((date) => ({
            date,
            ...computeCashDay(sf[date], draft.cashDays[date], inc[date] ?? 0),
            maxD: dMaxAmount(sf[date], inc[date]),
          }))
          const bad = dLimitProblems(rows)
          if (bad.length > 0) {
            failures.push(`${label}（耗損超過可耗損的最大金額：${bad.map((r) => r.date.slice(5)).join('、')}）`)
            continue
          }
          await saveCashDays(sid, draft.cashDays)
          if (draft.stockPrior) await stockDaysBefore(sid, monthStart(Number(y), Number(m)))
          delete drafts.current[key]
          saved += 1
        } catch (e) {
          failures.push(`${label}（${e.message}）`)
        }
      }
      const left = Object.keys(drafts?.current ?? {}).length
      setOtherDrafts(left - (drafts?.current?.[draftKey] ? 1 : 0))
      onDirtyChange?.(left > 0)
      if (failures.length > 0) {
        setError(`這些草稿沒有儲存成功，仍保留在原處：${failures.join('；')}`)
        return false
      }
      setMsg(saved > 1 ? `已儲存（共 ${saved} 個分店月份）。` : '已儲存。')
      return true
    } catch (e) {
      setError(e.message)
      return false
    } finally {
      setSaving(false)
    }
  }

  async function doExport() {
    try {
      await exportCashXlsx({ storeName: store.name, year, month, open, sfDaysMap: sfMap, cashDaysMap: cashDays, entries })
    } catch (e) {
      setError(`匯出失敗：${e.message}`)
    }
  }

  async function openBalance() {
    setError('')
    try {
      const ob = await loadOpeningBalance(store.id)
      setBalanceForm({
        month: ob ? ob.start_month.slice(0, 7) : `${year}-${String(month).padStart(2, '0')}`,
        coh: ob ? numToInput(ob.coh) : '0',
        ucoh: ob ? numToInput(ob.ucoh) : '0',
        dun: ob ? numToInput(ob.dun) : '0',
        error: '',
      })
    } catch (e) {
      setError(e.message)
    }
  }
  async function saveBalance() {
    if (!/^\d{4}-\d{2}$/.test(balanceForm.month)) return setBalanceForm({ ...balanceForm, error: '請選擇開始月份。' })
    try {
      await saveOpeningBalance(store.id, { startMonth: `${balanceForm.month}-01`, coh: balanceForm.coh, ucoh: balanceForm.ucoh, dun: balanceForm.dun })
      setBalanceForm(null)
      setReloadKey((k) => k + 1)
    } catch (e) {
      setBalanceForm({ ...balanceForm, error: e.message })
    }
  }

  const byKind = (...kinds) => entries.filter((e) => kinds.includes(e.kind))
  const th = 'border border-brand-100 px-2 py-1.5 text-xs font-semibold text-gray-700'
  const td = 'border border-gray-100 p-0'

  return (
    <div className="space-y-3">
      <StoreTabs stores={stores} storeId={store.id} onChange={(id) => onNavigate({ storeId: id })} />
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm font-semibold text-brand-900">{store.name}</span>
        <YearMonthPicker year={year} month={month} onChange={(v) => onNavigate(v)} />
        {dirty && <span className="text-xs font-medium text-brand-600">有未儲存的變更</span>}
        {otherDrafts > 0 && (
          <span className="text-xs font-medium text-brand-600" title="切換分店／月份時沒有儲存的內容會先保留，按儲存才會一起寫入">
            另有 {otherDrafts} 個分店／月份的草稿未儲存
          </span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={() => setAddOpen(true)}>
            ＋ 新增收支
          </Button>
          <div className="relative">
            <Button variant="secondary" onClick={() => setActionOpen((v) => !v)}>
              Action ▾
            </Button>
            {actionOpen && (
              <>
                <div className="fixed inset-0 z-20" onClick={() => setActionOpen(false)} />
                <div className="absolute right-0 z-30 mt-1 w-40 overflow-hidden rounded-lg border border-brand-100 bg-white shadow-lg">
                  <button
                    type="button"
                    disabled={dirty || loading}
                    title={dirty ? '請先儲存再匯出' : ''}
                    onClick={() => {
                      setActionOpen(false)
                      doExport()
                    }}
                    className="block w-full px-3 py-2 text-left text-sm hover:bg-brand-50 disabled:cursor-not-allowed disabled:text-gray-300 disabled:hover:bg-white"
                  >
                    匯出
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActionOpen(false)
                      openBalance()
                    }}
                    className="block w-full px-3 py-2 text-left text-sm hover:bg-brand-50"
                  >
                    期初餘額
                  </button>
                </div>
              </>
            )}
          </div>
          <Button onClick={save} disabled={saving || loading || (!dirty && otherDrafts === 0)}>
            儲存
          </Button>
        </div>
      </div>


      {error && <Notice kind="error" onClose={() => setError('')}>{error}</Notice>}
      {msg && <Notice kind="ok" onClose={() => setMsg('')}>{msg}</Notice>}

      {loading ? (
        <LoadingSpinner />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <SummaryCard label="COH" value={summary.coh} hint={`上月月底 ${fmtMoney(open.coh)}`} />
            <SummaryCard label="UCOH" value={summary.ucoh} hint={`上月月底 ${fmtMoney(open.ucoh)}`} />
            <SummaryCard label="耗損（未入庫）" value={summary.dUnstocked} hint={`上月月底 ${fmtMoney(open.dun)} + 本月未勾入庫的耗損 + +/−`} />
            <SummaryCard
              label="P/L"
              value={summary.pl}
              tone={summary.pl < 0 ? 'text-red-600' : 'text-green-700'}
              hint={
                fyOther === undefined
                  ? `${fyLabel} 累計 計算中…`
                  : typeof fyOther === 'string'
                    ? `${fyLabel} 累計讀取失敗：${fyOther.slice(4)}`
                    : `${fyLabel} 累計 ${fmtMoney(Math.round((fyOther + summary.pl) * 100) / 100)}`
              }
            />
          </div>

          <div className="flex flex-col gap-4 xl:flex-row xl:items-start">
            <div className="max-h-[70vh] flex-none overflow-auto rounded-xl border border-brand-100">
              {/* Fixed widths: an <input> otherwise stretches its column to its
                  own default width, which made 實 CA and D far wider than O.CA
                  and squeezed the side lists. O.CA, 實 CA and D share one width. */}
              <table className="table-fixed border-collapse text-sm" style={{ width: 640 }}>
                <colgroup>
                  <col style={{ width: 92 }} />
                  <col style={{ width: 104 }} />
                  <col style={{ width: 104 }} />
                  <col style={{ width: 84 }} />
                  <col style={{ width: 104 }} />
                  <col style={{ width: 48 }} />
                  <col style={{ width: 104 }} />
                </colgroup>
                <thead className="sticky top-0 z-20">
                  <tr>
                    <th className={`${th} sticky left-0 z-30 bg-brand-100 text-left`}>日期</th>
                    <th className={`${th} bg-green-50`}>O.CA</th>
                    <th className={`${th} bg-brand-100`}>實 CA</th>
                    <th className={`${th} bg-gray-100`}>+/−</th>
                    <th className={`${th} bg-sky-50`}>耗損</th>
                    <th className={`${th} bg-sky-50`}>入庫</th>
                    <th className={`${th} bg-brand-100`}>SF cash</th>
                  </tr>
                </thead>
                <tbody>
                  {dayRows.map((r) => {
                    const bg = isWeekend(r.date) ? 'bg-gray-50' : 'bg-white'
                    const cd = cashDays[r.date] ?? emptyCashDay()
                    return (
                      <tr key={r.date} className={bg}>
                        <td className={`${td} sticky left-0 z-10 whitespace-nowrap px-2 py-1 ${bg}`}>
                          <span className="font-medium">{Number(r.date.slice(8))}</span>{' '}
                          <span className="text-xs text-gray-400">{weekdayOf(r.date)}</span>
                        </td>
                        <td className={`${td} px-2 py-1 text-right tabular-nums text-gray-600`} title="與SF頁面同步">
                          {r.income > 0 && (
                            <button
                              type="button"
                              onClick={() => setDInfo(r.date)}
                              title="這天有其他收入，點一下看可耗損金額"
                              aria-label="這天有其他收入，查看可耗損金額"
                              className="mr-1 rounded px-1 text-xs text-teal-600 hover:bg-teal-50"
                            >
                              ⓘ
                            </button>
                          )}
                          {fmtMoney(r.oCa)}
                        </td>
                        <td className={td}>
                          <MoneyInput value={cd.actual_ca} onChange={(v) => setField(r.date, 'actual_ca', v)} />
                        </td>
                        <td
                          className={`${td} px-2 py-1 text-right tabular-nums ${
                            r.pm === null ? '' : r.pm < 0 ? 'text-red-600' : r.pm > 0 ? 'text-green-700' : ''
                          }`}
                        >
                          {fmtMoney(r.pm)}
                        </td>
                        <td className={td}>
                          <MoneyInput
                            value={cd.d_amount}
                            onChange={(v) => setField(r.date, 'd_amount', v)}
                            className={overLimit.has(r.date) ? '!border-red-400 !bg-red-50 !text-red-700' : ''}
                            title={overLimit.has(r.date) ? '耗損超過可耗損的最大金額（O.CA + 其他收入）' : undefined}
                          />
                        </td>
                        <td className={`${td} text-center`}>
                          <input
                            type="checkbox"
                            checked={!!cd.d_stocked}
                            onChange={(e) => onStockToggle(r.date, e.target.checked)}
                            title="勾選後，這天以前的日期也會自動勾選"
                          />
                        </td>
                        <td className={`${td} px-2 py-1 text-right tabular-nums text-gray-700`} title="O.CA + 其他收入 − 耗損">
                          {fmtMoney(r.sfCash)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot className="sticky bottom-0 z-20">
                  <tr className="bg-brand-50 font-semibold">
                    <td className={`${td} sticky left-0 z-30 bg-brand-50 px-2 py-1.5`}>Total</td>
                    <td className={`${td} px-2 py-1.5 text-right tabular-nums`}>{fmtMoney(summary.totals.oCa)}</td>
                    <td className={`${td} px-2 py-1.5 text-right tabular-nums`}>{fmtMoney(summary.totals.actual)}</td>
                    <td className={`${td} px-2 py-1.5 text-right tabular-nums`}>{fmtMoney(summary.totals.pm)}</td>
                    <td className={`${td} px-2 py-1.5 text-right tabular-nums`}>{fmtMoney(summary.totals.d)}</td>
                    <td className={td} />
                    <td className={`${td} px-2 py-1.5 text-right tabular-nums`}>{fmtMoney(summary.totals.sfCash)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>

            <div className="grid min-w-0 flex-1 content-start gap-3 xl:max-w-sm">
              {SIDE_LISTS.map(({ key, title, tone, kinds, total }) => (
                <TotalTile
                  key={key}
                  title={title}
                  tone={TONES[key]}
                  total={summary.entryTotals[total]}
                  count={byKind(...kinds).length}
                  onOpen={() => setDetail({ key, title, kinds })}
                />
              ))}
            </div>
          </div>
        </>
      )}

      <Modal open={addOpen} onClose={() => setAddOpen(false)} title={`新增收支 — ${store.name}`}>
        <EntryForm
          storeId={store.id}
          stores={stores}
          onCancel={() => setAddOpen(false)}
          onSaved={() => {
            setAddOpen(false)
            onEntriesChanged?.()
          }}
        />
      </Modal>

      {detail && (
        <EntryDetailModal
          detail={detail}
          entries={entries}
          storeId={store.id}
          stores={stores}
          onClose={() => setDetail(null)}
          onNote={setNoteText}
          onChanged={onEntriesChanged}
        />
      )}

      <Modal open={!!dInfo} onClose={() => setDInfo(null)} title={`可耗損金額 — ${dInfo ?? ''}`} footer={<Button onClick={() => setDInfo(null)}>關閉</Button>}>
        {dInfo && (
          <div className="space-y-3 text-sm">
            {(() => {
              const r = dayRows.find((x) => x.date === dInfo)
              const items = byKind('other_income').filter((e) => e.entry_date === dInfo)
              return (
                <>
                  <div className="rounded-xl border border-teal-200 bg-teal-50 px-4 py-3">
                    <div className="text-xs font-medium text-teal-800">可耗損金額（耗損不能超過）</div>
                    <div className="text-2xl font-semibold tabular-nums text-teal-900">{fmtMoney(r.maxD)}</div>
                    <div className="text-[11px] text-gray-500">= O.CA {fmtMoney(r.oCa ?? 0)} + 其他收入 {fmtMoney(r.income)}</div>
                  </div>
                  <div className="flex items-center justify-between rounded-lg bg-gray-50 px-3 py-2">
                    <span className="font-medium text-gray-700">其他收入</span>
                    <span className="font-semibold tabular-nums">{fmtMoney(r.income)}</span>
                  </div>
                  <ul className="space-y-1 text-xs text-gray-600">
                    {items.map((e) => (
                      <li key={e.id} className="flex justify-between gap-3 rounded bg-white px-2 py-1">
                        <span className="break-words">{e.description}</span>
                        <span className="tabular-nums">{fmtMoney(Number(e.amount))}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )
            })()}
          </div>
        )}
      </Modal>

      <Modal open={noteText !== null} onClose={() => setNoteText(null)} title="附註" footer={<Button onClick={() => setNoteText(null)}>關閉</Button>}>
        <p className="whitespace-pre-wrap text-sm text-gray-700">{noteText}</p>
      </Modal>

      <Modal
        open={!!balanceForm}
        onClose={() => setBalanceForm(null)}
        title={`期初餘額 — ${store.name}`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setBalanceForm(null)}>
              取消
            </Button>
            <Button onClick={saveBalance}>儲存</Button>
          </>
        }
      >
        {balanceForm && (
          <div className="space-y-3">
            <Notice kind="info">
              COH / UCOH / 耗損（未入庫）由這個起點逐月自動累計；起點之前的資料不會計入。之後修改任何舊月份，後面各月的「上月月底」會跟著重算。
            </Notice>
            <Field label="從哪個月開始記帳">
              <input
                type="month"
                className={`${inputCls} w-full`}
                value={balanceForm.month}
                onChange={(e) => setBalanceForm({ ...balanceForm, month: e.target.value })}
              />
            </Field>
            <Field label="該月月初的 COH">
              <MoneyInput value={balanceForm.coh} onChange={(v) => setBalanceForm({ ...balanceForm, coh: v })} className="!border-brand-200 !bg-white !text-left" />
            </Field>
            <Field label="該月月初的 UCOH">
              <MoneyInput value={balanceForm.ucoh} onChange={(v) => setBalanceForm({ ...balanceForm, ucoh: v })} className="!border-brand-200 !bg-white !text-left" />
            </Field>
            <Field label="該月月初的耗損（未入庫）">
              <MoneyInput value={balanceForm.dun} onChange={(v) => setBalanceForm({ ...balanceForm, dun: v })} className="!border-brand-200 !bg-white !text-left" />
            </Field>
            {balanceForm.error && <Notice kind="error">{balanceForm.error}</Notice>}
          </div>
        )}
      </Modal>
    </div>
  )
}
