import { useState } from 'react'
import ApplyLeaveTab from './ApplyLeaveTab'
import EditLeaveTab from './EditLeaveTab'
import LeaveScheduleTab from './LeaveScheduleTab'
import ManagerLeaveTab from './ManagerLeaveTab'
import { useCanViewManagerLeave } from '../../../lib/managerLeave'

const TABS = [
  { key: 'apply', label: 'Apply Leave' },
  { key: 'edit', label: 'Edit Leave' },
  { key: 'schedule', label: 'Leave Schedule' },
]

// Jeff, 2026-12-03: only shown to admin and to managers of shops on the admin's list.
const MANAGER_TAB = { key: 'manager', label: "Manager's Leave" }

export default function LeaveManagementPage() {
  const [tab, setTab] = useState('apply')
  const canViewManagerLeave = useCanViewManagerLeave()
  const tabs = canViewManagerLeave ? [...TABS, MANAGER_TAB] : TABS

  return (
    <div>
      <h1 className="mb-4 text-xl font-semibold text-gray-900">Leave Management</h1>
      <div className="mb-4 inline-flex rounded-lg border border-brand-200 bg-brand-50 p-1">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`rounded-md px-3 py-1.5 text-sm font-medium ${
              tab === t.key ? 'bg-white text-brand-700 shadow-sm' : 'text-brand-500'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'apply' && <ApplyLeaveTab />}
      {tab === 'edit' && <EditLeaveTab />}
      {tab === 'schedule' && <LeaveScheduleTab />}
      {tab === 'manager' && canViewManagerLeave && <ManagerLeaveTab />}
    </div>
  )
}
