import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { supabase, fetchAll, STATUSES, fmtDate, daysLeft, dueColor, parseRate, toISODate } from './supabase.js'
import { Shell, Badge, StatCard, Meta } from './ui.jsx'
import { generateInvoiceDoc, RATE_PER_EVAL } from './invoice.js'
import { getRate, invalidateRates, loadRates, rateForLanguage } from './rates.js'
import DistrictHeatmap from './DistrictHeatmap.jsx'
import { contractorLanguages, contractorSpeaks } from './contractorLangs.js'
import { cleanDistrict, cleanLanguage } from './normalize.js'
import { scoreContractors, fieldMatches, evaluatorRuleInfo } from './smartAssign.js'
import { extractTextFromFile } from './extractDocumentText.js'
import { exportCasesToExcel, exportPayrollToExcel, exportPayrollQuarterToExcel, exportEvaluatorYearToExcel } from './exportExcel.js'
import { zipSync } from 'fflate'

const EVAL_TYPES = ['Speech', 'Educational', 'Psych', 'Social', 'OT', 'PT']
const CASE_STATUSES = ['Unassigned', 'Assigned', 'In Progress', 'Report Submitted', 'Pending Approval', 'Completed']
const GRADES = ['Pre-K', 'K', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12']

// Canonical picklists for the contractor editor
const CONTRACTOR_FIELDS = ['Speech Pathologist', 'Psychologist', 'Learning Consultant', 'Social Worker', 'Occupational Therapist', 'Physical Therapist', 'Translator', 'Interpreter']
const LANGUAGES = ['English', 'Spanish', 'Portuguese', 'Arabic', 'Creole', 'Russian', 'Chinese', 'Mandarin', 'Cantonese', 'Hebrew', 'Polish', 'Korean', 'Italian', 'French', 'Turkish', 'Vietnamese', 'Urdu', 'Hindi', 'Punjabi', 'Gujarati', 'Bengali', 'Tamil', 'Telugu', 'Marathi', 'Malayalam', 'Kannada', 'Tagalog', 'Japanese', 'Ukrainian', 'Persian', 'Greek', 'Indonesian']


// ---------------------------------------------------------------------------
// Client Invoices — auto-recording
// A district invoice is recorded the moment every report on a case clears QA.
// It lands as Draft (the work is billable but not yet out the door) and flips
// to Sent when the case is marked sent to the district. Repeat calls are safe:
// the invoice number is unique in the database, so a case can only ever
// produce one auto-recorded invoice.
// ---------------------------------------------------------------------------
const INVOICE_TERMS_DAYS = 30 // Net 30

// Local-calendar date helpers. Deliberately not routed through the shared
// toISODate(), which normalises via UTC and can land a day early in the evening.
function localISO(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function todayISO() { return localISO(new Date()) }

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00`)
  d.setDate(d.getDate() + days)
  return localISO(d)
}

// caseRow needs: id, case_number, Student_name, School_district, Language
async function autoRecordInvoice(caseRow, approvedCount) {
  if (!caseRow?.id) return { skipped: 'no case' }
  // Reuse the suffix already printed on the invoice document, or allocate it now.
  const { data: seq, error: seqErr } = await supabase.rpc('allocate_invoice_seq', { p_case_id: caseRow.id })
  if (seqErr) return { error: seqErr.message }
  const invoice_number = `${caseRow.case_number || caseRow.id}-${seq}`

  // Already on file for this case (under this number, or one the office since edited by hand)?
  const { data: existing } = await supabase.from('Invoices').select('id, invoice_number').eq('case_id', caseRow.id).limit(1)
  if (existing?.length) return { skipped: 'already recorded', invoice_number: existing[0].invoice_number || invoice_number }

  const rate = await getRate(caseRow.Language)
  const amount = Math.max(Number(approvedCount) || 0, 1) * rate
  const issued_date = todayISO()
  const { error } = await supabase.from('Invoices').insert({
    case_id: caseRow.id,
    invoice_number,
    student_name: caseRow.Student_name || null,
    district_name: caseRow.School_district || null,
    amount,
    issued_date,
    due_date: addDays(issued_date, INVOICE_TERMS_DAYS),
    status: 'Draft',
  })
  return error ? { error: error.message } : { created: true, invoice_number, amount }
}

// Dropdown that preserves an existing non-standard value as a selectable option so edits never silently drop it
function ChoiceSelect({ value, options, onChange }) {
  const list = (!value || options.includes(value)) ? options : [value, ...options]
  return (
    <select value={value || ''} onChange={e => onChange(e.target.value)}>
      <option value="">— Select —</option>
      {list.map(o => <option key={o} value={o}>{options.includes(o) ? o : `${o} (existing)`}</option>)}
    </select>
  )
}

// Multi-select checkbox group; preserves any existing values not in the standard option list
function MultiCheck({ selected, options, onToggle }) {
  const extras = (selected || []).filter(s => !options.includes(s))
  const all = [...options, ...extras]
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, border: '1px solid var(--border)', borderRadius: 5, padding: '7px 9px' }}>
      {all.map(o => (
        <label key={o} style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 13, cursor: 'pointer' }}>
          <input type="checkbox" checked={(selected || []).includes(o)} onChange={() => onToggle(o)} /> {options.includes(o) ? o : `${o} (existing)`}
        </label>
      ))}
    </div>
  )
}

// Four-status model (case-level and per-eval):
//   Pending Assignment → Assigned → Report Received → Complete
// "Complete" = admin marked the case sent to the district (Cases.sent_to_district_at).
function evalTypeStatus(a, caseRow) {
  if (caseRow?.sent_to_district_at) return { label: 'Complete', cls: 's-completed' }
  if (!a || a.contractor_id == null) return { label: 'Pending Assignment', cls: 's-unassigned' }
  if ((a.status || '').toLowerCase() === 'submitted') return { label: 'Report Received', cls: 's-drafting' }
  return { label: 'Assigned', cls: 's-assigned' }
}

// Short display labels for evaluation types (Cases + Dashboard). Non-standard types
// (OT, PT, etc.) pass through unchanged.
function abbrevEval(t) {
  const s = (t || '').toLowerCase()
  if (s.includes('psych')) return 'Psych'
  if (s.includes('speech') || s.includes('language')) return 'Sp.'
  if (s.includes('educ')) return 'Ed.'
  if (s.includes('social')) return 'Soc.'
  return t
}
function abbrevEvals(str) {
  return (str || '').split(',').map(t => abbrevEval(t.trim())).filter(Boolean).join(', ')
}

// Dashboard evaluation-type pills — abbreviated, each a unique color.
const DASH_EVAL_LEGEND = [
  { label: 'Spch', bg: '#e2eefb', fg: '#1a56a0' },   // blue
  { label: 'Psych', bg: '#efe9fb', fg: '#5b3fa3' },  // purple
  { label: 'Ed', bg: '#e5f3e2', fg: '#2c6b2f' },     // green
  { label: 'Soc.', bg: '#fdeede', fg: '#9a5b12' },   // amber
  { label: 'OT/Other', bg: '#e0f2f0', fg: '#0f6e56' }, // teal
]
function evalPillInfo(evalType) {
  const s = (evalType || '').toLowerCase()
  if (s.includes('speech') || s.includes('language')) return DASH_EVAL_LEGEND[0]
  if (s.includes('psych')) return DASH_EVAL_LEGEND[1]
  if (s.includes('educ')) return DASH_EVAL_LEGEND[2]
  if (s.includes('social')) return DASH_EVAL_LEGEND[3]
  return DASH_EVAL_LEGEND[4]
}
function EvalPill({ evalType }) {
  const p = evalPillInfo(evalType)
  return <span title={evalType || ''} style={{ display: 'inline-block', fontSize: 11, fontWeight: 700, padding: '2px 7px', borderRadius: 6, background: p.bg, color: p.fg }}>{p.label}</span>
}

// Fixed evaluation-type columns for the Cases table. Everything that isn't one of the
// four standard types (OT, PT, etc.) buckets into "Other".
const EVAL_COLS = ['Psych', 'Sp.', 'Ed.', 'Soc.', 'Other']
function evalCol(t) {
  const s = (t || '').toLowerCase()
  if (s.includes('psych')) return 'Psych'
  if (s.includes('speech') || s.includes('language')) return 'Sp.'
  if (s.includes('educ')) return 'Ed.'
  if (s.includes('social')) return 'Soc.'
  return 'Other'
}

// Build one expanded sub-row per requested eval type: matched assignment (evaluator + status) or unassigned
function buildEvalBreakdown(caseRow, asgs) {
  const requested = (caseRow.evaluation_type || '').split(',').map(t => t.trim()).filter(Boolean)
  const rows = []
  const covered = new Set()
  for (const a of asgs) {
    rows.push({ evalType: a.eval_type || '—', evaluator: a.Contractors?.name || null, status: evalTypeStatus(a, caseRow), a })
    if (a.eval_type) covered.add(a.eval_type.toLowerCase())
  }
  for (const t of requested) {
    if (!covered.has(t.toLowerCase())) rows.push({ evalType: t, evaluator: null, status: evalTypeStatus(null, caseRow), a: null })
  }
  return rows
}

// Single source of truth for a case's row-level status (display, sort, filter). One of:
// Pending Assignment / Assigned / Report Received / Complete.
function caseStatusLabel(c, asg) {
  if (c.sent_to_district_at) return 'Complete'
  if (!asg || asg.length === 0) return 'Pending Assignment'
  const reqTypes = (c.evaluation_type || '').split(',').map(t => t.trim()).filter(Boolean)
  const covered = new Set(asg.map(a => (a.eval_type || '').toLowerCase()))
  const allSubmitted = reqTypes.every(t => covered.has(t.toLowerCase()))
    && asg.every(a => a.contractor_id != null && (a.status || '').toLowerCase() === 'submitted')
  if (allSubmitted) return 'Report Received'
  return 'Assigned'
}
// A case is "due soon" when reports are still outstanding (not Complete, not all received)
// and it is due within 7 days or already overdue. The sidebar "Cases" badge and the Cases
// page "Due Soon" chip both use this, so the two numbers always agree.
function caseDueSoon(c, asg) {
  const lbl = caseStatusLabel(c, asg)
  if (lbl === 'Complete' || lbl === 'Report Received') return false
  const soon = d => { const n = daysLeft(d); return n !== null && n <= 7 }
  return soon(c.Report_Due_date) || (asg || []).some(a => (a.status || '').toLowerCase() !== 'submitted' && soon(a.report_due_date))
}
// Every report is in but the case hasn't been sent to the district yet — the admin's next step.
function caseReadyToSend(c, asg) {
  return caseStatusLabel(c, asg) === 'Report Received'
}
// The Cases page "Due Soon" chip (and the sidebar badge): cases due soon / overdue with reports
// outstanding, plus cases whose reports are all in and are waiting to be sent to the district.
function caseNeedsAction(c, asg) {
  return caseDueSoon(c, asg) || caseReadyToSend(c, asg)
}
function caseStatusCls(label) {
  const l = (label || '').toLowerCase()
  if (l === 'complete') return 's-completed'          // green
  if (l === 'report received') return 's-drafting'    // purple
  if (l === 'assigned') return 's-assigned'           // blue
  if (l === 'pending assignment') return 's-unassigned' // red
  return 's-assigned'
}

// How contractors can be paid (Contractors.preferred_payment_method).
const PAYMENT_METHODS = ['Direct Deposit', 'Zelle', 'Check', 'Other']

// Calendar day (YYYY-MM-DD) a report was received. Imported legacy rows were stored
// date-only at midnight UTC — keep that day as-is; real uploads use the local day.
function receivedISO(ts) {
  if (!ts) return ''
  const s = String(ts)
  if (/T00:00:00(\.0+)?(Z|[+-]00(:?00)?)?$/.test(s)) return s.slice(0, 10)
  const d = new Date(s)
  if (isNaN(d)) return s.slice(0, 10)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Payroll cutoff: reports received through the 25th are paid in that month's payroll;
// anything received on the 26th or later rolls into the next month's payroll.
const PAYROLL_CUTOFF_DAY = 25
function payrollMonthOf(isoDate) {
  const [y, m, d] = String(isoDate || '').slice(0, 10).split('-').map(Number)
  if (!y || !m) return ''
  const dt = d > PAYROLL_CUTOFF_DAY ? new Date(y, m, 1) : new Date(y, m - 1, 1)
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`
}
// The receiving window behind a payroll month ('YYYY-MM'), e.g. "Sep 26 – Oct 25, 2026".
// Payroll quarters group payroll months: Q1 = the Jan, Feb and Mar payroll months, and so on.
// (The Jan payroll month starts Dec 26, so a quarter's first period begins late in the prior month.)
function payrollQuarterOf(ym) {
  const [y, m] = String(ym || '').split('-').map(Number)
  return y && m ? `${y}-Q${Math.ceil(m / 3)}` : ''
}
function payrollQuarterMonths(q) {
  const [y, qn] = String(q || '').split('-Q').map(Number)
  if (!y || !qn) return []
  return [0, 1, 2].map(i => `${y}-${String(qn * 3 - 2 + i).padStart(2, '0')}`)
}
function payrollQuarterLabel(q) {
  const ms = payrollQuarterMonths(q)
  if (!ms.length) return ''
  const short = ym => { const [y, m] = ym.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'short' }) }
  return `Q${q.split('-Q')[1]} ${q.split('-Q')[0]} (${short(ms[0])}–${short(ms[2])})`
}
function payrollPeriodLabel(ym) {
  const [y, m] = String(ym || '').split('-').map(Number)
  if (!y || !m) return ''
  const start = new Date(y, m - 2, PAYROLL_CUTOFF_DAY + 1), end = new Date(y, m - 1, PAYROLL_CUTOFF_DAY)
  const f = (dt, withYear) => dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) })
  return `${f(start, start.getFullYear() !== end.getFullYear())} – ${f(end, true)}`
}

// Inline date editor for table cells. The browser's date box fires "change" while a date is
// still being typed, so we keep the value locally and only save on Enter or when focus
// leaves the box; Escape cancels.
function DateEdit({ value, onSave, onCancel, disabled, style }) {
  const [v, setV] = useState(value || '')
  const done = useRef(false)
  const commit = () => { if (done.current) return; done.current = true; onSave(v) }
  return (
    <input type="date" autoFocus value={v} disabled={disabled}
      onChange={e => setV(e.target.value)}
      onClick={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); commit() }
        if (e.key === 'Escape') { e.preventDefault(); done.current = true; onCancel() }
      }}
      onBlur={commit}
      title="Type the date, then press Enter to save (Esc to cancel)"
      style={{ padding: '2px 4px', fontSize: 12, ...(style || {}) }} />
  )
}

// Same idea as DateEdit for a short text value: Enter or clicking away saves, Esc cancels.
function TextEdit({ value, onSave, onCancel, disabled, style }) {
  const [v, setV] = useState(value || '')
  const done = useRef(false)
  const commit = () => { if (done.current) return; done.current = true; onSave(v) }
  return (
    <input autoFocus value={v} disabled={disabled}
      onChange={e => setV(e.target.value)}
      onFocus={e => e.target.select()}
      onClick={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); commit() }
        if (e.key === 'Escape') { e.preventDefault(); done.current = true; onCancel() }
      }}
      onBlur={commit}
      title="Press Enter to save (Esc to cancel)"
      style={{ padding: '2px 4px', fontSize: 13, ...(style || {}) }} />
  )
}

// Email an evaluator that their evaluation was cancelled ('removed'), went to someone else
// ('reassigned') or that the whole case was withdrawn ('case_deleted'). Call it AFTER the change
// succeeds, with the assignment as it was before. Skipped for work already submitted or declined.
// Best-effort: returns the address it went to, or null.
async function notifyCancelled(a, reason, kase) {
  if (!a?.contractor_id) return null
  if ((a.status || '').toLowerCase() === 'submitted' || a.submitted_at) return null
  if ((a.acceptance_status || '').toLowerCase() === 'declined') return null
  const c = kase || a.Cases || {}
  try {
    const { data } = await supabase.functions.invoke('notify-assignment-cancelled', {
      body: {
        reason, contractor_id: a.contractor_id,
        assignment_id: reason === 'reassigned' ? a.id : null,   // removed/deleted rows no longer exist
        case_number: c.case_number, student_name: c.Student_name, district: c.School_district, eval_type: a.eval_type,
      },
    })
    return data?.success && data.sent_to ? data.sent_to : null
  } catch { return null }
}

// Age in whole years on a given date (default today). Null without a DOB.
function ageOn(dob, onDate) {
  if (!dob) return null
  const b = new Date(String(dob).slice(0, 10) + 'T00:00:00')
  const d = onDate ? new Date(String(onDate).slice(0, 10) + 'T00:00:00') : new Date()
  if (isNaN(b) || isNaN(d)) return null
  let age = d.getFullYear() - b.getFullYear()
  if (d.getMonth() < b.getMonth() || (d.getMonth() === b.getMonth() && d.getDate() < b.getDate())) age--
  return age
}
// Warn when the grade doesn't fit the child's age (e.g. a 4-year-old entered as grade 3
// because the form said "Preschool 3"). Typical: Pre-K 3–4, K 5, grade n ≈ age n+5–6.
function gradeAgeWarning(grade, dob) {
  const age = ageOn(dob)
  if (age == null || !grade) return null
  const msg = `Grade ${grade} doesn’t fit a ${age}-year-old — check the referral form (“Preschool 3” means Pre-K, not grade 3).`
  if (grade === 'Pre-K') return age >= 6 ? msg : null          // preschool referrals start around age 2–3
  const g = grade === 'K' ? 0 : Number(grade)
  if (!Number.isFinite(g)) return null
  if (age < 5 && g >= 1) return msg                             // a preschooler can't be in grade 1+
  const expected = age - 5   // K at 5, grade 1 at 6…
  // Too young for the grade, or far older (older students are common, so allow a few years).
  return g > expected + 1 || g < expected - 3 ? msg : null
}

// Whole days an assignment has been awaiting the contractor's acceptance
// (since they were emailed the assignment). Null if we don't have that timestamp.
function daysWaiting(a) {
  const since = a?.assignment_email_sent_at
  if (!since) return null
  return Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 86400000))
}

// Shows whether the contractor has accepted/declined an assignment
function AcceptBadge({ a }) {
  const s = (a?.acceptance_status || 'pending').toLowerCase()
  if (s === 'accepted') return <span className="badge-s s-completed">✓ Accepted</span>
  if (s === 'declined') return <span className="badge-s s-overdue">✕ Declined</span>
  const d = daysWaiting(a)
  return <span className="badge-s s-pending">Awaiting{d !== null ? ` · ${d}d` : ''}</span>
}

export default function AdminPortal({ user }) {
  const [screen, setScreen] = useState('cases')
  const [cases, setCases] = useState([])
  const [assignments, setAssignments] = useState([])
  const [contractors, setContractors] = useState([])
  const [invoices, setInvoices] = useState([])
  const [qaReviews, setQaReviews] = useState([])
  const [earnings, setEarnings] = useState([])
  const [batches, setBatches] = useState([])
  const [emailLog, setEmailLog] = useState([])
  const [selectedCase, setSelectedCase] = useState(null)
  const [contractorLang, setContractorLang] = useState(null) // language filter from dashboard click
  const [evalRules, setEvalRules] = useState([])              // office rules about evaluators (evaluator_rules)
  const [services, setServices] = useState([])                // ad-hoc services (adhoc_services)
  const [loading, setLoading] = useState(true)

  async function load() {
    setLoading(true)
    const [c, a, k, i, q, e, b, m, r, sv] = await Promise.all([
      fetchAll(() => supabase.from('Cases').select('*').order('id', { ascending: false })),
      fetchAll(() => supabase.from('Assignments').select('*, Contractors(identifier, name, current_rate, email), Cases(id, case_number, Student_name, School_district, Language, County, district_paid, district_payment_date, invoice_seq, Report_Due_date, sent_to_district_at)').order('report_due_date', { ascending: true, nullsFirst: false }).order('id')),
      fetchAll(() => supabase.from('Contractors').select('*').order('name').order('identifier')),
      fetchAll(() => supabase.from('Invoices').select('*').order('id', { ascending: false })),
      fetchAll(() => supabase.from('qa_reviews').select('*').order('assignment_id')),
      fetchAll(() => supabase.from('contractor_earnings').select('*').order('id')),
      fetchAll(() => supabase.from('payment_batches').select('*').order('id', { ascending: false })),
      fetchAll(() => supabase.from('email_log').select('*').order('sent_at', { ascending: false })),
      fetchAll(() => supabase.from('evaluator_rules').select('*').order('id')),
      fetchAll(() => supabase.from('adhoc_services').select('*').order('id')),
    ])
    setEvalRules(r.data || [])
    setServices(sv.data || [])
    setCases(c.data || []); setAssignments(a.data || []); setContractors(k.data || []); setInvoices(i.data || [])
    setQaReviews(q.data || []); setEarnings(e.data || []); setBatches(b.data || []); setEmailLog(m.data || [])
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  // Open = not submitted AND the case isn't marked complete (sent to district). A completed
  // case never counts as overdue/due anywhere, even if its reports were never uploaded
  // (e.g. legacy imported cases).
  const openAssignments = assignments.filter(x => (x.status || '').toLowerCase() !== 'submitted' && !x.Cases?.sent_to_district_at)
  const dueThisWeek = openAssignments.filter(x => { const n = daysLeft(x.report_due_date); return n !== null && n <= 7 })
  const qaByAssignment = useMemo(() => new Map(qaReviews.map(q => [q.assignment_id, q])), [qaReviews])
  const awaitingQa = assignments.filter(a => a.submitted_at && qaByAssignment.get(a.id)?.qa_status !== 'approved')
  // Sidebar "Cases" badge = number of cases in the Due Soon chip (due soon / overdue, or ready to send).
  const dueSoonCaseCount = useMemo(() => {
    const by = {}
    for (const a of assignments) { (by[a.case_id] = by[a.case_id] || []).push(a) }
    return cases.filter(c => caseNeedsAction(c, by[c.id] || [])).length
  }, [cases, assignments])

  const nav = [
    { label: 'Operations', items: [
      { id: 'dashboard', icon: '📊', label: 'Dashboard' },
      { id: 'referral', icon: '📥', label: 'New Referral' },
      { id: 'cases', icon: '📋', label: 'Cases', badge: dueSoonCaseCount || null },
      { id: 'contractors', icon: '👥', label: 'Contractors' },
      { id: 'interpreters', icon: '🗣️', label: 'Interpreters' },
      { id: 'adhoc', icon: '🧩', label: 'Ad-hoc Services', badge: services.filter(s => s.office_attention || s.status === 'awaiting_office').length || null },
    ]},
    { label: 'Documents & Finance', items: [
      { id: 'qa', icon: '🔍', label: 'Report Review', badge: awaitingQa.length || null },
      { id: 'invoices', icon: '🧾', label: 'Client Invoices' },
      { id: 'payroll', icon: '💰', label: 'Payroll' },
      { id: 'rates', icon: '💵', label: 'Rate Table' },
    ]},
    { label: 'Monitoring', items: [
      { id: 'due', icon: '⏰', label: 'Due Date Monitor' },
      { id: 'emaillog', icon: '📧', label: 'Email Log' },
    ]},
  ]

  const titles = { dashboard: 'Dashboard', referral: 'New Referral Intake', cases: 'Cases', casedetail: 'Case Detail', contractors: 'Contractors', interpreters: 'Translators & Interpreters', adhoc: 'Ad-hoc Services', qa: 'Report Review & QA', invoices: 'Client Invoices', payroll: 'Payroll & Payment Batches', rates: 'Language Rate Table', due: 'Due Date Monitor', emaillog: 'Email Log' }

  return (
    <Shell brand="BEval Portal" sub="Admin / Coordinator"
      userName={user.email} userRole="Administrator"
      navSections={nav} active={screen === 'casedetail' ? 'cases' : screen}
      onNav={id => { setScreen(id); setSelectedCase(null); setContractorLang(null) }}
      onLogout={() => supabase.auth.signOut()}
      title={titles[screen]}
      topbarExtra={<button className="btn btn-primary btn-sm" onClick={() => setScreen('referral')}>+ New Referral</button>}>

      {screen === 'dashboard' && <Dashboard assignments={assignments} openAssignments={openAssignments} dueThisWeek={dueThisWeek} loading={loading}
        onOpenCase={c => { setSelectedCase(c); setScreen('casedetail') }} cases={cases} earnings={earnings} contractors={contractors}
        onLanguage={lang => { setContractorLang(lang); setScreen('contractors') }} />}
      {screen === 'referral' && <NewReferral onCreated={c => { load(); setSelectedCase(c); setScreen('casedetail') }} />}
      {screen === 'cases' && <CaseList cases={cases} assignments={assignments} contractors={contractors} evalRules={evalRules} earnings={earnings} batches={batches} invoices={invoices} loading={loading}
        onOpen={c => { setSelectedCase(c); setScreen('casedetail') }} onChanged={load} />}
      {screen === 'casedetail' && selectedCase && <CaseDetail caseRow={selectedCase} assignments={assignments.filter(a => a.case_id === selectedCase.id)}
        allAssignments={assignments} contractors={contractors} evalRules={evalRules} qaByAssignment={qaByAssignment} earnings={earnings} services={services} invoices={invoices} onBack={() => setScreen('cases')} onChanged={load} />}
      {screen === 'interpreters' && <InterpreterRequests contractors={contractors} />}
      {screen === 'adhoc' && <AdhocServicesAdmin services={services} assignments={assignments} contractors={contractors} cases={cases} invoices={invoices} onChanged={load}
        onOpenCase={id => { const c = cases.find(x => x.id === id); if (c) { setSelectedCase(c); setScreen('casedetail') } }} />}
      {screen === 'contractors' && <>
        <EvaluatorRules contractors={contractors} rules={evalRules} onChanged={load} />
        <ContractorList contractors={contractors} assignments={assignments} earnings={earnings} services={services} onChanged={load}
          onOpenCase={id => { const c = cases.find(x => x.id === id); if (c) { setSelectedCase(c); setScreen('casedetail') } }}
          languageFilter={contractorLang} onClearLanguageFilter={() => setContractorLang(null)} />
      </>}
      {screen === 'qa' && <QaQueue assignments={assignments} qaByAssignment={qaByAssignment} earnings={earnings} onChanged={load} />}
      {screen === 'invoices' && <InvoiceList invoices={invoices} cases={cases} assignments={assignments} earnings={earnings} services={services} onChanged={load} />}
      {screen === 'payroll' && <Payroll assignments={assignments} earnings={earnings} services={services} batches={batches} contractors={contractors} onChanged={load}
        onOpenCase={id => { const c = cases.find(x => x.id === id); if (c) { setSelectedCase(c); setScreen('casedetail') } }} />}
      {screen === 'rates' && <RateTable />}
      {screen === 'due' && <DueMonitor assignments={openAssignments} onOpenCase={id => { const c = cases.find(x => x.id === id); if (c) { setSelectedCase(c); setScreen('casedetail') } }} />}
      {screen === 'emaillog' && <EmailLog emailLog={emailLog} assignments={assignments} onChanged={load} />}
    </Shell>
  )
}

// Editable per-language rate table (backs the invoice rate lookup). Reads/writes the
// Supabase `languages-pay-rates` table (columns LANGUAGE, Rate).
function RateTable() {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const [edits, setEdits] = useState({})
  const [newLang, setNewLang] = useState('')
  const [newRate, setNewRate] = useState('')

  async function load() {
    setLoading(true)
    const { data, error } = await supabase.from('languages-pay-rates').select('*').order('LANGUAGE')
    if (error) setMsg({ kind: 'danger', text: error.message })
    setRows(data || [])
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  async function saveRate(lang) {
    const val = Math.round(Number(edits[lang]))
    if (!Number.isFinite(val) || val < 0) { setMsg({ kind: 'warn', text: 'Enter a valid rate.' }); return }
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('languages-pay-rates').update({ Rate: val }).eq('LANGUAGE', lang)
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }
    invalidateRates()
    setEdits(p => { const n = { ...p }; delete n[lang]; return n })
    setMsg({ kind: 'success', text: `Updated ${lang} to $${val}.` })
    await load(); setBusy(false)
  }

  async function addLang() {
    const lang = newLang.trim()
    const val = Math.round(Number(newRate))
    if (!lang) { setMsg({ kind: 'warn', text: 'Enter a language name.' }); return }
    if (!Number.isFinite(val) || val < 0) { setMsg({ kind: 'warn', text: 'Enter a valid rate.' }); return }
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('languages-pay-rates').insert({ LANGUAGE: lang, Rate: val })
    if (error) { setMsg({ kind: 'danger', text: /duplicate|unique/i.test(error.message) ? `${lang} is already in the table.` : error.message }); setBusy(false); return }
    invalidateRates()
    setNewLang(''); setNewRate('')
    setMsg({ kind: 'success', text: `Added ${lang} ($${val}).` })
    await load(); setBusy(false)
  }

  async function removeLang(lang) {
    if (!window.confirm(`Remove ${lang} from the rate table? Invoices for this language will fall back to the $880 default.`)) return
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('languages-pay-rates').delete().eq('LANGUAGE', lang)
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }
    invalidateRates()
    setMsg({ kind: 'success', text: `Removed ${lang}.` })
    await load(); setBusy(false)
  }

  return (
    <>
      {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="card">
          <div className="card-title">Language Rates ({rows.length})</div>
          <p style={{ color: '#888', fontSize: 13, marginBottom: 10 }}>
            Per-evaluation rate billed to districts, by language. Used to auto-fill invoice amounts.
            Languages not listed here bill at the $880 default.
          </p>
          <div className="tbl-wrap">
            <table>
              <thead><tr><th>Language</th><th style={{ width: 140 }}>Rate ($)</th><th style={{ width: 150 }}></th></tr></thead>
              <tbody>
                {loading && <tr><td colSpan={3} style={{ color: '#888' }}>Loading…</td></tr>}
                {!loading && rows.length === 0 && <tr><td colSpan={3} style={{ color: '#888' }}>No languages yet — add one on the right.</td></tr>}
                {rows.map(r => {
                  const lang = r.LANGUAGE
                  const dirty = edits[lang] !== undefined && Math.round(Number(edits[lang])) !== Number(r.Rate)
                  return (
                    <tr key={lang}>
                      <td>{lang}</td>
                      <td>
                        <input type="number" min="0" step="10" style={{ width: 100 }}
                          value={edits[lang] !== undefined ? edits[lang] : r.Rate}
                          onChange={e => setEdits(p => ({ ...p, [lang]: e.target.value }))} />
                      </td>
                      <td>
                        <button className="btn btn-primary btn-sm" disabled={busy || !dirty} onClick={() => saveRate(lang)}>Save</button>
                        {' '}
                        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => removeLang(lang)} title="Remove language">🗑</button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card">
          <div className="card-title">Add a Language</div>
          <div className="form-group"><label>Language</label>
            <input value={newLang} onChange={e => setNewLang(e.target.value)} placeholder="e.g. Bengali" /></div>
          <div className="form-group"><label>Rate ($ per evaluation)</label>
            <input type="number" min="0" step="10" value={newRate} onChange={e => setNewRate(e.target.value)} placeholder="880" /></div>
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={addLang}>+ Add Language</button>
        </div>
      </div>
    </>
  )
}

// Total contractors per language across the whole database (a contractor is counted
// once per distinct language they speak). Clicking a language opens the Contractors
// page filtered to those who speak it.
function ContractorsByLanguage({ contractors = [], onLanguage }) {
  const langs = useMemo(() => {
    const m = new Map()
    for (const k of contractors) for (const l of contractorLanguages(k)) m.set(l, (m.get(l) || 0) + 1)
    return [...m.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
  }, [contractors])
  const max = langs[0]?.n || 1

  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span>Contractors by Language</span>
        <span style={{ fontSize: 12, color: '#888', fontWeight: 400 }}>{contractors.length} contractors · click to view</span>
      </div>
      {langs.length === 0 && <div style={{ color: '#888', fontSize: 13 }}>No contractor language data yet.</div>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 8 }}>
        {langs.map(l => {
          const r = l.n / max
          const bg = r >= 0.67 ? '#185FA5' : r >= 0.34 ? '#378ADD' : '#B5D4F4'
          const ink = r >= 0.34 ? '#fff' : '#0C447C'
          return (
            <button key={l.name} onClick={() => onLanguage && onLanguage(l.name)}
              title={`View the ${l.n} contractor${l.n === 1 ? '' : 's'} who speak ${l.name}`}
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, cursor: 'pointer',
                border: '1px solid var(--border, #e2e6ea)', borderRadius: 8, background: 'var(--gray-bg, #f4f6f8)',
                padding: '9px 12px', textAlign: 'left', font: 'inherit',
              }}>
              <span style={{ fontSize: 13, color: 'var(--text, #222)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{l.name}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 26, height: 22, padding: '0 7px', borderRadius: 11, background: bg, color: ink, fontSize: 13, fontWeight: 700 }}>{l.n}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function Dashboard({ assignments, openAssignments, dueThisWeek, cases, loading, onOpenCase, earnings = [], contractors = [], onLanguage }) {
  const now = new Date().toISOString().slice(0, 7)
  const submittedThisMonth = assignments.filter(a => (a.submitted_at || '').slice(0, 7) === now)
  const completedThisMonth = submittedThisMonth.length
  const awaitingList = openAssignments.filter(a => /testing complet|draft/i.test(a.status || ''))
  const awaiting = awaitingList.length
  const overdue = openAssignments.filter(a => { const n = daysLeft(a.report_due_date); return n !== null && n < 0 })
  // Evaluator assigned but hasn't accepted or declined yet (same rule as the Cases tab badge).
  const acceptanceList = openAssignments.filter(a => a.contractor_id && (a.status || '').toLowerCase() !== 'submitted' &&
    !['accepted', 'declined'].includes((a.acceptance_status || 'pending').toLowerCase()))

  // Click a stat (or the overdue banner) to list the assignments behind the number.
  const [drill, setDrill] = useState(null)
  const byDue = (x, y) => (x.report_due_date || '9999').localeCompare(y.report_due_date || '9999')
  const DRILLS = {
    overdue: { title: 'Past due', items: [...overdue].sort(byDue), note: 'Open evaluations whose report due date has passed.' },
    due: { title: 'Due this week', items: [...dueThisWeek].sort(byDue), note: 'Open evaluations due within the next 7 days (including any already overdue).' },
    open: { title: 'Open assignments', items: [...openAssignments].sort(byDue), note: 'Every evaluation not yet submitted, on cases not marked complete.' },
    submitted: { title: 'Submitted this month', items: [...submittedThisMonth].sort((x, y) => (y.submitted_at || '').localeCompare(x.submitted_at || '')), note: `Reports received since the 1st of the month.`, submitted: true },
    awaiting: { title: 'Awaiting reports', items: [...awaitingList].sort(byDue), note: 'Evaluations where testing is done and the report is being written.' },
    acceptance: { title: 'Awaiting acceptance', acceptance: true,
      items: [...acceptanceList].sort((x, y) => (daysWaiting(y) ?? -1) - (daysWaiting(x) ?? -1)),
      note: 'Evaluator assigned but hasn’t accepted or declined yet — longest wait first. Days count from the assignment email; the evaluator gets an automatic reminder after 3 business days, and after 7 days it’s escalated to the office by email.' },
  }
  const stat = (key, num, label, color) => (
    <div key={key} onClick={() => setDrill(d => d === key ? null : key)} title={`Click to see the ${label.toLowerCase()}`}
      style={{ cursor: 'pointer', borderRadius: 6, outline: drill === key ? '2px solid var(--accent)' : 'none', outlineOffset: -1 }}>
      <StatCard num={num} label={label} color={color} />
    </div>
  )

  const [expanded, setExpanded] = useState({})
  const toggle = name => setExpanded(p => ({ ...p, [name]: !p[name] }))
  const statusBadge = (a) => { const s = evalTypeStatus(a, a.Cases); return <span className={`badge-s ${s.cls}`}>{s.label}</span> }
  const openCaseById = id => { const c = cases.find(x => x.id === id); if (c) onOpenCase(c) }

  // One row per unique student; students with multiple open evaluations expand to show each
  const studentGroups = useMemo(() => {
    const out = []
    const idx = new Map()
    for (const a of openAssignments) {
      const name = a.Cases?.Student_name || '(Unknown student)'
      let g = idx.get(name)
      if (!g) { g = { name, items: [] }; idx.set(name, g); out.push(g) }
      g.items.push(a)
    }
    for (const g of out) g.items.sort((x, y) => (x.report_due_date || '9999').localeCompare(y.report_due_date || '9999'))
    out.sort((a, b) => (a.items[0]?.report_due_date || '9999').localeCompare(b.items[0]?.report_due_date || '9999'))
    return out
  }, [openAssignments])

  // Filter the dashboard by evaluator — type a name and/or check names (Excel-style)
  const [cFilter, setCFilter] = useState('')
  const [cChecks, setCChecks] = useState([])
  const [cMenu, setCMenu] = useState(false)
  useEffect(() => {
    if (!cMenu) return
    const h = () => setCMenu(false)
    document.addEventListener('click', h)
    return () => document.removeEventListener('click', h)
  }, [cMenu])
  const contractorOptions = useMemo(() => [...new Set(openAssignments.map(a => a.Contractors?.name).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [openAssignments])
  const filteredGroups = studentGroups.filter(g => {
    const names = g.items.map(a => a.Contractors?.name || '')
    const textOk = !cFilter.trim() || names.some(n => n.toLowerCase().includes(cFilter.trim().toLowerCase()))
    const checkOk = cChecks.length === 0 || names.some(n => cChecks.includes(n))
    return textOk && checkOk
  })

  return (
    <>
      {overdue.length > 0 && (
        <div className="alert alert-danger" style={{ cursor: 'pointer' }} onClick={() => setDrill(d => d === 'overdue' ? null : 'overdue')} title="Click to see which">
          ⚠️ <span><strong>{overdue.length} assignment{overdue.length > 1 ? 's are' : ' is'} past due.</strong> Click to see {overdue.length > 1 ? 'them' : 'it'}.</span>
        </div>
      )}
      <div className="stat-grid stat-grid-5">
        {stat('due', dueThisWeek.length, 'Due This Week', 'blue')}
        {stat('open', openAssignments.length, 'Open Assignments', 'yellow')}
        {stat('submitted', completedThisMonth, 'Submitted This Month', 'green')}
        {stat('awaiting', awaiting, 'Awaiting Reports', 'orange')}
        {stat('acceptance', acceptanceList.length, 'Awaiting Acceptance', 'red')}
      </div>
      {drill && DRILLS[drill] && (() => {
        const d = DRILLS[drill]
        return (
          <div className="card" style={{ marginBottom: 14, border: '2px solid var(--accent)' }}>
            <div className="card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span>{d.title} ({d.items.length})<span style={{ fontWeight: 400, fontSize: 12, color: 'var(--muted)', marginLeft: 10 }}>{d.note}</span></span>
              <button className="btn btn-ghost btn-sm" onClick={() => setDrill(null)}>✕ Close</button>
            </div>
            <div className="tbl-wrap" style={{ maxHeight: 420, overflow: 'auto' }}>
              <table>
                <thead><tr><th>Case</th><th>Student</th><th>District</th><th>Evaluator</th><th>Evaluation</th>
                  {d.acceptance
                    ? <><th>Assigned</th><th>Days Waiting</th><th>Reminder Sent</th><th>Escalated to Office</th></>
                    : <><th>{d.submitted ? 'Submitted' : 'Due'}</th>{!d.submitted && <th>Days</th>}<th>Status</th></>}</tr></thead>
                <tbody>
                  {d.items.length === 0 && <tr><td colSpan={8} style={{ color: '#888' }}>Nothing here.</td></tr>}
                  {d.items.map(a => {
                    const n = daysLeft(a.report_due_date)
                    if (d.acceptance) {
                      const w = daysWaiting(a)
                      return (
                        <tr key={a.id}>
                          <td><span className="tbl-link" onClick={() => openCaseById(a.case_id)}>{a.Cases?.case_number || a.case_id}</span></td>
                          <td><span className="tbl-link" onClick={() => openCaseById(a.case_id)}>{a.Cases?.Student_name || '—'}</span></td>
                          <td>{a.Cases?.School_district || '—'}</td>
                          <td>{a.Contractors?.name || '—'}</td>
                          <td>{a.eval_type || '—'}</td>
                          <td style={{ whiteSpace: 'nowrap' }}>{a.assignment_email_sent_at ? fmtDate(a.assignment_email_sent_at) : '—'}</td>
                          <td style={{ fontWeight: 700, color: w == null ? 'var(--muted)' : w >= 7 ? 'var(--red)' : w >= 3 ? '#b45309' : undefined }}>
                            {w == null ? '—' : `${w} day${w === 1 ? '' : 's'}`}</td>
                          <td style={{ whiteSpace: 'nowrap' }}>{a.acceptance_reminder_sent_at ? fmtDate(a.acceptance_reminder_sent_at) : <span style={{ color: 'var(--muted)' }}>Not yet</span>}</td>
                          <td style={{ whiteSpace: 'nowrap' }}>{a.acceptance_escalated_at
                            ? <span className="badge-s s-overdue">⚑ {fmtDate(a.acceptance_escalated_at)}</span>
                            : <span style={{ color: 'var(--muted)' }}>{w != null && w >= 7 ? 'Next weekday run' : '—'}</span>}</td>
                        </tr>
                      )
                    }
                    return (
                      <tr key={a.id}>
                        <td><span className="tbl-link" onClick={() => openCaseById(a.case_id)}>{a.Cases?.case_number || a.case_id}</span></td>
                        <td><span className="tbl-link" onClick={() => openCaseById(a.case_id)}>{a.Cases?.Student_name || '—'}</span></td>
                        <td>{a.Cases?.School_district || '—'}</td>
                        <td>{a.Contractors?.name || <span style={{ color: 'var(--red)' }}>Unassigned</span>}</td>
                        <td>{a.eval_type || '—'}</td>
                        {d.submitted
                          ? <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(receivedISO(a.submitted_at))}</td>
                          : <td style={{ ...dueColor(a.report_due_date), whiteSpace: 'nowrap' }}>{fmtDate(a.report_due_date)}</td>}
                        {!d.submitted && <td style={dueColor(a.report_due_date)}>{n === null ? '—' : n < 0 ? `${-n} overdue` : n}</td>}
                        <td>{statusBadge(a)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )
      })()}
      <DistrictHeatmap cases={cases} assignments={assignments} />
      <ContractorsByLanguage contractors={contractors} onLanguage={onLanguage} />
      <div className="card">
        <div className="card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            Upcoming Due Dates
            <span style={{ display: 'inline-flex', gap: 5, fontWeight: 400 }}>
              {DASH_EVAL_LEGEND.map(p => (
                <span key={p.label} style={{ fontSize: 11, fontWeight: 700, padding: '2px 7px', borderRadius: 6, background: p.bg, color: p.fg }}>{p.label}</span>
              ))}
            </span>
          </span>
          <div style={{ position: 'relative', fontWeight: 400, display: 'flex', gap: 6, alignItems: 'center' }}>
            <input type="text" placeholder="🔍 Filter by evaluator…" value={cFilter} onChange={e => setCFilter(e.target.value)}
              style={{ padding: '5px 8px', fontSize: 13, border: '1px solid var(--border)', borderRadius: 5, width: 190 }} />
            <button className="btn btn-ghost btn-sm" onClick={e => { e.stopPropagation(); setCMenu(m => !m) }}>
              Evaluators{cChecks.length ? ` (${cChecks.length})` : ''} ▾
            </button>
            {cMenu && (
              <div onClick={e => e.stopPropagation()} style={{ position: 'absolute', right: 0, top: '100%', zIndex: 20, background: '#fff', border: '1px solid var(--border)', borderRadius: 6, boxShadow: '0 4px 16px rgba(0,0,0,.18)', padding: 8, minWidth: 220, maxHeight: 280, overflowY: 'auto', textAlign: 'left' }}>
                {contractorOptions.length === 0 && <div style={{ fontSize: 12, color: '#888' }}>No evaluators with open cases</div>}
                {contractorOptions.map(n => (
                  <label key={n} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, padding: '2px 0', cursor: 'pointer' }}>
                    <input type="checkbox" checked={cChecks.includes(n)} onChange={() => setCChecks(p => p.includes(n) ? p.filter(x => x !== n) : [...p, n])} /> {n}
                  </label>
                ))}
                {cChecks.length > 0 && <div style={{ marginTop: 6 }}><span className="tbl-link" style={{ fontSize: 12 }} onClick={() => setCChecks([])}>Clear</span></div>}
              </div>
            )}
          </div>
        </div>
        <div className="tbl-wrap">
          <table>
            <thead><tr><th>Case #</th><th>Student</th><th>Evaluation</th><th>Contractor</th><th>Due Date</th><th>Days Left</th><th>Status</th></tr></thead>
            <tbody>
              {loading && <tr><td colSpan={7} style={{ color: '#888' }}>Loading…</td></tr>}
              {!loading && filteredGroups.length === 0 && <tr><td colSpan={7} style={{ color: '#888' }}>No open assignments.</td></tr>}
              {filteredGroups.slice(0, 15).map(g => {
                const items = g.items
                const nearest = items[0]
                const sameCase = items.every(x => x.case_id === items[0].case_id) ? items[0] : null
                const evaluators = [...new Set(items.map(x => x.Contractors?.name).filter(Boolean))]
                return (
                  <tr key={g.name}>
                    <td>{sameCase
                      ? <span className="tbl-link" onClick={() => openCaseById(sameCase.case_id)}>{sameCase.Cases?.case_number || sameCase.case_id}</span>
                      : <span style={{ color: '#888' }}>multiple</span>}</td>
                    <td style={{ fontWeight: 600 }}>{g.name}</td>
                    <td><span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4 }}>{items.map(a => <EvalPill key={a.id} evalType={a.eval_type} />)}</span></td>
                    <td>{evaluators.length ? evaluators.join(', ') : <span className="badge-s s-unassigned">Unassigned</span>}</td>
                    <td style={dueColor(nearest.report_due_date)}>{fmtDate(nearest.report_due_date)}</td>
                    <td style={dueColor(nearest.report_due_date)}>{daysLeft(nearest.report_due_date) ?? '—'}</td>
                    <td>{items.length === 1 ? statusBadge(items[0]) : <span className="badge-s s-assigned">Assigned</span>}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </>
  )
}

// Base64-encode a byte array in chunks (btoa on a huge binary string overflows the stack)
function bytesToBase64(bytes) {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  return btoa(bin)
}

function NewReferral({ onCreated }) {
  const empty = {
    case_number: '',
    Student_name: '', student_dob: '', grade: '', Language: '', School_district: '', County: '',
    district_contact: '', case_manager_name: '', case_manager_email: '', case_manager_phone: '', parents_name: '',
    parents_phone: '', parents_email: '', home_address: '', evaluation_type: '', testing_materials: '',
    reason_for_referral: '', Report_Due_date: '', referral_source: '', referral_source_contact: '',
  }
  const [f, setF] = useState(empty)
  const [evalTypes, setEvalTypes] = useState([])
  const [msg, setMsg] = useState(null)
  const [parsing, setParsing] = useState(false)
  const [parsedFrom, setParsedFrom] = useState(null)
  const [referralFile, setReferralFile] = useState(null)  // original uploaded form, stored on create
  const [dragActive, setDragActive] = useState(false)
  const [busy, setBusy] = useState(false)
  const [srcMissing, setSrcMissing] = useState(false)   // highlight the referral-source fields after a failed create
  const srcRef = useRef(null)
  const set = (k, v) => setF(prev => ({ ...prev, [k]: v }))

  async function create() {
    if (!f.Student_name || !f.School_district || !f.Report_Due_date) {
      setMsg({ kind: 'warn', text: 'Student name, district, and report due date are required.' }); return
    }
    // Referral source + its contact info are typed in by the office (never auto-filled
    // from the uploaded form). The source is required; the contact info is optional.
    if (!f.referral_source.trim()) {
      setMsg({ kind: 'warn', text: 'Please enter the referral source before creating the case.' })
      setSrcMissing(true)
      srcRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }
    setSrcMissing(false)
    setBusy(true); setMsg(null)
    const phoneDigits = f.parents_phone.replace(/\D/g, '')
    const row = {
      // Blank → the database trigger auto-generates the next YY-NNNN case number.
      case_number: (f.case_number || '').trim() || null,
      Student_name: f.Student_name || null,
      student_dob: f.student_dob || null,
      'grade level': f.grade || null,
      Language: f.Language || null,
      School_district: f.School_district || null,
      County: f.County || null,
      district_contact: f.district_contact || null,
      case_manager_name: f.case_manager_name || null,
      case_manager_email: f.case_manager_email || null,
      case_manager_phone: f.case_manager_phone || null,
      parents_name: f.parents_name || null,
      parents_phone: phoneDigits ? Number(phoneDigits) : null,
      parents_email: f.parents_email || null,
      home_address: f.home_address || null,
      evaluation_type: evalTypes.join(', ') || null,
      testing_materials: f.testing_materials || null,
      reason_for_referral: f.reason_for_referral || null,
      Report_Due_date: f.Report_Due_date || null,
      referral_source: f.referral_source.trim(),
      referral_source_contact: f.referral_source_contact.trim() || null,
      Status: 'Unassigned',
      created_date: new Date().toISOString().slice(0, 10),
    }
    const { data, error } = await supabase.from('Cases').insert(row).select().single()
    if (error) {
      const dup = /case_number/i.test(error.message) && /duplicate|unique/i.test(error.message)
      const entered = (f.case_number || '').trim()
      setMsg({ kind: 'danger', text: dup ? `Case # ${entered || '(entered)'} already exists — choose a different number or leave it blank to auto-number.` : error.message })
      setBusy(false); return
    }

    // Store the original referral form so admins and contractors can proofread it.
    // Non-blocking: if the upload fails, the case is still created.
    if (referralFile) {
      const path = `${data.id}/${referralFile.name}`
      const { error: upErr } = await supabase.storage.from('referrals').upload(path, referralFile, { upsert: true })
      if (!upErr) {
        await supabase.from('Cases').update({ referral_file_path: path, referral_file_name: referralFile.name }).eq('id', data.id)
        data.referral_file_path = path; data.referral_file_name = referralFile.name
      }
    }
    onCreated(data)
    setBusy(false)
  }

  // Grade values coming back from the parser may be "3" or "3rd" — map to our options
  function normalizeGrade(g) {
    if (g === null || g === undefined || g === '') return ''
    const s = String(g).trim()
    const options = ['Pre-K', 'K', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12']
    if (options.includes(s)) return s
    // "Preschool 3", "Pre-School", "PS3", "PK4", "Pre-K 3" are all Pre-K (the number is the age, not a grade).
    if (/pre.?k|pre.?school|^p\.?\s?[sk]\b|^p[sk]\s?\d/i.test(s)) return 'Pre-K'
    if (/^k/i.test(s)) return 'K'
    const m = s.match(/\d+/)
    return m && options.includes(m[0]) ? m[0] : ''
  }

  async function parseDocument(file) {
    if (!file) return
    setReferralFile(file)   // keep the original so it can be stored on the case for proofreading
    setParsing(true); setMsg(null); setParsedFrom(null)
    const ext = file.name.split('.').pop()?.toLowerCase()
    let text = ''
    try {
      text = await extractTextFromFile(file)
    } catch (err) {
      // A scanned PDF may throw or return nothing here — we can still OCR it below.
      if (ext !== 'pdf') { setMsg({ kind: 'danger', text: err.message }); setParsing(false); return }
    }

    let invokeBody
    if (ext === 'pdf') {
      // Always send the PDF image so the AI can SEE which boxes are checked — a PDF's
      // text layer doesn't carry checkbox/highlight state. Include the extracted text
      // too (when present) to sharpen field reading.
      setMsg({ kind: 'info', text: 'Reading the referral with AI (checking every box)… this can take a little longer.' })
      try {
        const buf = await file.arrayBuffer()
        invokeBody = { pdf_base64: bytesToBase64(new Uint8Array(buf)) }
        if (text && text.trim().length >= 20) invokeBody.text = text
      } catch (err) {
        setMsg({ kind: 'danger', text: `Could not read the PDF: ${err.message}` }); setParsing(false); return
      }
    } else if (text && text.trim().length >= 20) {
      invokeBody = { text }
    } else {
      setMsg({ kind: 'warn', text: 'Could not read any text from that file. Please enter the fields manually.' })
      setParsing(false); return
    }

    const { data, error } = await supabase.functions.invoke('parse-referral', { body: invokeBody })
    if (error || !data?.success) {
      setMsg({ kind: 'danger', text: `Could not parse the document: ${data?.error || error?.message || 'unknown error'}` })
      setParsing(false); return
    }

    const p = data.fields || {}
    // Only fill fields the parser actually found; leave the rest for manual entry
    setF(prev => ({
      ...prev,
      Student_name: p.Student_name ?? prev.Student_name,
      student_dob: p.student_dob ?? prev.student_dob,
      grade: p.grade_level != null ? normalizeGrade(p.grade_level) : prev.grade,
      // Proper district name only; English is dropped when another language is listed.
      Language: p.Language != null ? cleanLanguage(p.Language) : prev.Language,
      School_district: p.School_district != null ? cleanDistrict(p.School_district) : prev.School_district,
      County: p.County ?? prev.County,
      district_contact: p.district_contact ?? prev.district_contact,
      case_manager_name: p.case_manager_name ?? prev.case_manager_name,
      case_manager_email: p.case_manager_email ?? prev.case_manager_email,
      case_manager_phone: p.case_manager_phone ?? prev.case_manager_phone,
      parents_name: p.parents_name ?? prev.parents_name,
      parents_phone: p.parents_phone ?? prev.parents_phone,
      parents_email: p.parents_email ?? prev.parents_email,
      home_address: p.home_address ?? prev.home_address,
      testing_materials: p.testing_materials ?? prev.testing_materials,
      reason_for_referral: p.reason_for_referral ?? prev.reason_for_referral,
      Report_Due_date: p.Report_Due_date ? toISODate(p.Report_Due_date) : prev.Report_Due_date,
      // referral_source / referral_source_contact are deliberately NOT filled from the
      // document — the office enters them by hand.
    }))
    if (Array.isArray(p.evaluation_types) && p.evaluation_types.length) {
      const map = { Psych: 'Psych', Ed: 'Educational', Speech: 'Speech', Social: 'Social', OT: 'OT', PT: 'PT' }
      setEvalTypes(p.evaluation_types.map(t => map[t]).filter(Boolean))
    }
    setParsedFrom(file.name)
    setParsing(false)
  }

  const SectionHead = ({ children }) => (
    <div style={{ fontWeight: 700, fontSize: 12, color: 'var(--accent)', margin: '14px 0 8px', paddingBottom: 5, borderBottom: '1px solid #e5e7eb', textTransform: 'uppercase', letterSpacing: '.05em' }}>{children}</div>
  )

  return (
    <div className="card" style={{ maxWidth: 720 }}>
      <div className="card-title">📥 New Referral Intake</div>
      {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}
      <div className="alert alert-info">Leave the case number blank to auto-assign the next number, or enter one manually to override. After creating the case you can assign contractors.</div>

      <label className="upload-zone"
        style={{
          display: 'block', marginBottom: 14, opacity: parsing ? 0.6 : 1,
          cursor: parsing ? 'default' : 'pointer',
          borderColor: dragActive ? 'var(--accent)' : undefined,
          background: dragActive ? 'var(--accent-light)' : undefined,
        }}
        onDragEnter={e => { e.preventDefault(); e.stopPropagation(); if (!parsing) setDragActive(true) }}
        onDragOver={e => { e.preventDefault(); e.stopPropagation(); if (!parsing) setDragActive(true) }}
        onDragLeave={e => { e.preventDefault(); e.stopPropagation(); setDragActive(false) }}
        onDrop={e => {
          e.preventDefault(); e.stopPropagation(); setDragActive(false)
          if (parsing) return
          const file = e.dataTransfer?.files?.[0]
          if (file) parseDocument(file)
        }}>
        <div style={{ fontSize: 22, marginBottom: 4, pointerEvents: 'none' }}>📄</div>
        <div style={{ pointerEvents: 'none' }}>
          <strong>{parsing ? 'Reading document…' : dragActive ? 'Drop the referral to read it' : 'Drag & drop or click to auto-fill from a referral form'}</strong>
        </div>
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3, pointerEvents: 'none' }}>
          PDF or Word (.docx) — fields below fill in automatically. Review before creating.
        </div>
        <input type="file" accept=".pdf,.docx" style={{ display: 'none' }} disabled={parsing}
          onChange={e => { parseDocument(e.target.files[0]); e.target.value = '' }} />
      </label>
      {parsedFrom && (
        <div className="alert alert-success">✅ Filled from <strong>{parsedFrom}</strong>. Please review every field — especially dates and testing materials — before creating the case.</div>
      )}

      <SectionHead>Case Number</SectionHead>
      <div className="form-row">
        <div className="form-group">
          <label>Case #</label>
          <input value={f.case_number} onChange={e => set('case_number', e.target.value)} placeholder="Auto-assigned if left blank" />
          <div style={{ fontSize: 12, color: '#888', marginTop: 4 }}>Leave blank to auto-number (the next unused number is picked for you), or type one to override.</div>
        </div>
        <div className="form-group"></div>
      </div>

      <SectionHead>District Information</SectionHead>
      <div className="form-row">
        <div className="form-group"><label>District Name *</label><input value={f.School_district} placeholder="e.g. Bordentown (no “School District”)" onChange={e => set('School_district', e.target.value)} onBlur={e => set('School_district', cleanDistrict(e.target.value))} /></div>
        <div className="form-group"><label>County</label><input value={f.County} onChange={e => set('County', e.target.value)} /></div>
      </div>
      <div className="form-row">
        <div className="form-group"><label>District Contact</label><input value={f.district_contact} onChange={e => set('district_contact', e.target.value)} /></div>
        <div className="form-group"><label>Case Manager</label><input value={f.case_manager_name} onChange={e => set('case_manager_name', e.target.value)} /></div>
      </div>
      <div className="form-row">
        <div className="form-group"><label>Case Manager Email</label><input value={f.case_manager_email} onChange={e => set('case_manager_email', e.target.value)} /></div>
        <div className="form-group"><label>Case Manager Phone</label><input value={f.case_manager_phone} onChange={e => set('case_manager_phone', e.target.value)} /></div>
      </div>

      <SectionHead>Student Information</SectionHead>
      <div className="form-row">
        <div className="form-group"><label>Student Name *</label><input value={f.Student_name} onChange={e => set('Student_name', e.target.value)} /></div>
        <div className="form-group"><label>Date of Birth</label><input type="date" value={f.student_dob} onChange={e => set('student_dob', e.target.value)} /></div>
      </div>
      <div className="form-row">
        <div className="form-group"><label>Grade</label>
          <select value={f.grade} onChange={e => set('grade', e.target.value)}>
            <option value="">Select…</option>
            {['Pre-K', 'K', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'].map(g => <option key={g} value={g}>{g}</option>)}
          </select>
        </div>
        <div className="form-group"><label>Language(s)</label><input placeholder="e.g. Spanish" value={f.Language} onChange={e => set('Language', e.target.value)} onBlur={e => set('Language', cleanLanguage(e.target.value))} /></div>
      </div>
      {gradeAgeWarning(f.grade, f.student_dob) && <div className="alert alert-warn" style={{ marginTop: -4 }}>⚠️ {gradeAgeWarning(f.grade, f.student_dob)}</div>}

      <SectionHead>Parent / Guardian</SectionHead>
      <div className="form-row">
        <div className="form-group"><label>Parent Name</label><input value={f.parents_name} onChange={e => set('parents_name', e.target.value)} /></div>
        <div className="form-group"><label>Parent Phone</label><input value={f.parents_phone} onChange={e => set('parents_phone', e.target.value)} /></div>
      </div>
      <div className="form-row">
        <div className="form-group"><label>Parent Email</label><input value={f.parents_email} onChange={e => set('parents_email', e.target.value)} /></div>
        <div className="form-group"><label>Home Address</label><input value={f.home_address} onChange={e => set('home_address', e.target.value)} /></div>
      </div>

      <SectionHead>Evaluation Request</SectionHead>
      <div className="form-group"><label>Evaluation Type(s)</label>
        <div className="check-group" style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          {EVAL_TYPES.map(t => (
            <label key={t} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
              <input type="checkbox" checked={evalTypes.includes(t)}
                onChange={e => setEvalTypes(p => e.target.checked ? [...p, t] : p.filter(x => x !== t))} /> {t}
            </label>
          ))}
        </div>
      </div>
      <div className="form-group"><label>Testing Materials Requested</label>
        <textarea rows={3} placeholder="e.g. WISC-V Spanish, CELF-5 Spanish, BESA, Vineland-3…" value={f.testing_materials} onChange={e => set('testing_materials', e.target.value)} />
      </div>
      <div className="form-group"><label>Reason for Referral</label>
        <textarea rows={2} value={f.reason_for_referral} onChange={e => set('reason_for_referral', e.target.value)} />
      </div>
      <div className="form-row">
        <div className="form-group"><label>Report Due Date *</label><input type="date" value={f.Report_Due_date} onChange={e => set('Report_Due_date', e.target.value)} /></div>
        <div className="form-group"></div>
      </div>

      <div ref={srcRef}><SectionHead>Referral Source</SectionHead></div>
      <div style={{ fontSize: 12, color: 'var(--muted)', margin: '-2px 0 8px' }}>
        Entered by hand — these two fields are not filled in from the uploaded form.
        {f.case_manager_name.trim() && (
          <> If the case manager sent the referral:{' '}
            <span className="tbl-link" onClick={() => setF(prev => ({
              ...prev,
              referral_source: prev.case_manager_name.trim(),
              referral_source_contact: [prev.case_manager_email, prev.case_manager_phone].map(s => (s || '').trim()).filter(Boolean).join(' · '),
            }))}>use {f.case_manager_name.trim()}</span>
          </>
        )}
      </div>
      <div className="form-row">
        <div className="form-group"><label>Referral Source *</label>
          <input value={f.referral_source} placeholder="Who sent this referral"
            style={srcMissing && !f.referral_source.trim() ? { borderColor: 'var(--red, #dc2626)' } : undefined}
            onChange={e => set('referral_source', e.target.value)} />
        </div>
        <div className="form-group"><label>Referral Source Contact Info</label>
          <input value={f.referral_source_contact} placeholder="Phone and/or email (optional)"
            onChange={e => set('referral_source_contact', e.target.value)} />
        </div>
      </div>

      <button className="btn btn-primary" disabled={busy} onClick={create}>✅ Create Case</button>
    </div>
  )
}

function contractorOptLabel(k, rules = [], district = '') {
  const spec = [k.field, [k.language, k.language_2].filter(Boolean).join('/')].filter(Boolean)
  const { avoided } = evaluatorRuleInfo(k.identifier, rules, { district })
  return (avoided ? '⚠ ' : '') + k.name + (spec.length ? ` — ${spec.join(' · ')}` : '') + (avoided ? ` (not for ${avoided.district})` : '')
}

// Shown when no evaluator speaks the case's language in this field (e.g. Vietnamese psych).
function NoLanguageMatch({ language, evalLabel }) {
  const lang = String(language || '').trim()
  if (!lang || /^english$/i.test(lang)) {
    return <div style={{ fontSize: 12, color: '#888', marginBottom: 6 }}>No evaluator in this field yet.</div>
  }
  return (
    <div style={{ fontSize: 12, background: '#fff3cd', color: '#7a5c00', borderRadius: 5, padding: '6px 8px', marginBottom: 6 }}>
      No {lang} evaluator for {evalLabel}. Use an English-speaking evaluator with an interpreter,
      but <strong>confirm with the district first</strong> that an interpreter is acceptable.
    </div>
  )
}

// Maps an eval-type column to the keyword scoreContractors understands.
const EVAL_SCORE_KEY = { Psych: 'psych', 'Sp.': 'speech', 'Ed.': 'ed', 'Soc.': 'social' }

// Click-to-edit popover for one eval-type cell: reassign/remove existing evaluators,
// or assign one to a requested-but-empty eval. The assign picker shows language- and
// field-matched recommendations (same scoring as Case Detail). Positioned at the click.
function CellEditor({ anchor, caseRow, col, token, cellAsg, contractors, rules = [], assignments = [], busy, onReassign, onRemove, onAssign, onClose }) {
  const [addTo, setAddTo] = useState('')
  const [reSel, setReSel] = useState({})
  const [pickQ, setPickQ] = useState('')
  const [showAllFields, setShowAllFields] = useState(false)
  const left = Math.max(8, Math.min(anchor.x, (typeof window !== 'undefined' ? window.innerWidth : 1000) - 360))
  const top = Math.max(8, Math.min(anchor.y, (typeof window !== 'undefined' ? window.innerHeight : 800) - 320))

  const evalForScore = token || EVAL_SCORE_KEY[col] || ''
  const activeCounts = useMemo(() => {
    const m = new Map()
    for (const a of assignments) {
      if (a.contractor_id == null || (a.status || '').toLowerCase() === 'submitted') continue
      m.set(a.contractor_id, (m.get(a.contractor_id) || 0) + 1)
    }
    return m
  }, [assignments])
  const activeContractors = useMemo(() => contractors.filter(k => k.active !== false), [contractors])
  // Every active evaluator who matches the field (and language), best first — no top-N cut-off.
  const recs = useMemo(
    () => token ? scoreContractors(activeContractors, activeCounts, evalForScore, caseRow.Language, caseRow.County, { rules, district: caseRow.School_district }) : [],
    [token, activeContractors, activeCounts, evalForScore, caseRow, rules])
  const optLabel = k => contractorOptLabel(k, rules, caseRow.School_district)
  // Manual picker: only this column's field (Speech → speech pathologists), unless "all" is ticked.
  const pickList = useMemo(() => {
    const needle = pickQ.trim().toLowerCase()
    const inField = activeContractors.filter(k => fieldMatches(evalForScore, k.field))
    // An eval type with no field rule (e.g. something in "Other") falls back to everyone active.
    return (showAllFields ? contractors : inField.length ? inField : activeContractors)
      .filter(k => !needle || `${k.name || ''} ${k.field || ''} ${k.language || ''} ${k.language_2 || ''} ${k.county || ''}`.toLowerCase().includes(needle))
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
  }, [showAllFields, contractors, activeContractors, evalForScore, pickQ])
  const withCurrent = (list, id) => list.some(k => String(k.identifier) === String(id)) ? list
    : [...contractors.filter(k => String(k.identifier) === String(id)), ...list]

  return (
    <>
      <div onClick={onClose} style={{ position: 'fixed', inset: 0, zIndex: 49 }} />
      <div onClick={e => e.stopPropagation()} style={{ position: 'fixed', left, top, zIndex: 50, background: '#fff', border: '1px solid var(--border)', borderRadius: 8, boxShadow: '0 8px 28px rgba(0,0,0,.22)', padding: 12, width: 330, fontSize: 13 }}>
        <div style={{ fontWeight: 700, marginBottom: 6 }}>{caseRow.case_number || caseRow.id} · {col}</div>
        {cellAsg.length === 0 && <div style={{ color: '#888', marginBottom: 4 }}>No evaluator assigned yet.</div>}
        {cellAsg.map(a => {
          const sub = (a.status || '').toLowerCase() === 'submitted'
          return (
            <div key={a.id} style={{ borderTop: '1px solid var(--border)', paddingTop: 8, marginTop: 8 }}>
              <div style={{ marginBottom: 5 }}>{a.Contractors?.name || 'Assigned'} {sub && <span style={{ color: '#1a7a3c' }}>· submitted</span>}</div>
              <select value={reSel[a.id] ?? String(a.contractor_id ?? '')} onChange={e => setReSel(p => ({ ...p, [a.id]: e.target.value }))} style={{ width: '100%', padding: '5px 6px' }}>
                {withCurrent(pickList, a.contractor_id).map(k => <option key={k.identifier} value={k.identifier}>{optLabel(k)}</option>)}
              </select>
              <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => onReassign(a, reSel[a.id] ?? a.contractor_id)}>Reassign</button>
                <button className="btn btn-danger-outline btn-sm" disabled={busy} onClick={() => onRemove(a)}>Remove</button>
              </div>
            </div>
          )
        })}
        {token && (
          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8, marginTop: 8 }}>
            <div style={{ marginBottom: 6, color: '#555' }}>
              {cellAsg.length ? 'Add another for' : 'Assign'} {col}{caseRow.Language ? <> · <strong>{caseRow.Language}</strong></> : null}
            </div>
            {recs.length > 0 && (
              <div style={{ maxHeight: 210, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 6, marginBottom: 8 }}>
                {recs.map(r => (
                  <div key={r.contractor.identifier} title="Assign & notify"
                    onClick={() => { if (!busy) onAssign(token, r.contractor.identifier) }}
                    style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, padding: '6px 8px', cursor: busy ? 'default' : 'pointer', borderBottom: '1px solid var(--border)' }}>
                    <span style={{ minWidth: 0 }}>
                      <span style={{ display: 'inline-block', fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 8, background: r.tier === 'Best' ? '#e4f6ea' : '#eef3f8', color: r.tier === 'Best' ? '#1a7a3c' : '#31618e', marginRight: 6 }}>{r.tier} · {r.score}</span>
                      <span style={{ fontWeight: 600 }}>{r.contractor.name}</span>
                      <div style={{ fontSize: 11, color: '#888', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {[r.contractor.field, [r.contractor.language, r.contractor.language_2].filter(Boolean).join('/'), r.contractor.county && `${r.contractor.county} Co.`].filter(Boolean).join(' · ')}
                      </div>
                      {r.reasons?.map((t, i) => <div key={i} style={{ fontSize: 11, color: '#7a5c00' }}>★ {t}</div>)}
                    </span>
                    <span style={{ fontSize: 11, color: '#888', whiteSpace: 'nowrap' }}>{r.activeCaseCount} open</span>
                  </div>
                ))}
              </div>
            )}
            {recs.length === 0 && <NoLanguageMatch language={caseRow.Language} evalLabel={token || col} />}
            <div style={{ fontSize: 11, color: '#999', marginBottom: 4 }}>{recs.length ? `${recs.length} match${recs.length === 1 ? '' : 'es'} above. Or choose manually:` : 'Choose manually:'}</div>
            <input placeholder="🔍 Search name, language, county…" value={pickQ} onChange={e => setPickQ(e.target.value)} style={{ width: '100%', padding: '5px 6px', marginBottom: 4 }} />
            <select value={addTo} onChange={e => setAddTo(e.target.value)} style={{ width: '100%', padding: '5px 6px' }}>
              <option value="">Select contractor… ({pickList.length})</option>
              {pickList.map(k => <option key={k.identifier} value={k.identifier}>{optLabel(k)}</option>)}
            </select>
            <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: '#777', marginTop: 4, fontWeight: 400 }}>
              <input type="checkbox" checked={showAllFields} onChange={e => setShowAllFields(e.target.checked)} style={{ width: 'auto' }} />
              Show all contractors (any field, including inactive)
            </label>
            <button className="btn btn-primary btn-sm" style={{ marginTop: 6 }} disabled={busy || !addTo} onClick={() => onAssign(token, addTo)}>Assign &amp; notify</button>
          </div>
        )}
        <div style={{ textAlign: 'right', marginTop: 8 }}><span className="tbl-link" style={{ fontSize: 12 }} onClick={onClose}>Close</span></div>
      </div>
    </>
  )
}

// Yes (green) / No (light red) toggle styling for the "District Paid" column.
function paidBtnStyle(isYes, active) {
  const base = { border: '1px solid', borderRadius: 5, padding: '3px 11px', fontSize: 12, fontWeight: 700, cursor: 'pointer' }
  if (isYes) {
    return active
      ? { ...base, background: '#1a7a3c', borderColor: '#1a7a3c', color: '#fff' }
      : { ...base, background: '#fff', borderColor: '#c7e3cf', color: '#8aab95' }
  }
  return active
    ? { ...base, background: '#f6c9cc', borderColor: '#e79aa0', color: '#9b2c2c' }
    : { ...base, background: '#fff', borderColor: '#efd2d4', color: '#c79a9d' }
}

// case id -> { date } for every case whose invoice has been paid. `date` is the day the
// district's payment was received ('' when the invoice is marked Paid with no date yet).
function invoicePaidByCase(cases, invoices) {
  const m = new Map()
  for (const inv of invoices || []) {
    if (inv.case_id == null) continue
    const d = inv.paid_date ? String(inv.paid_date).slice(0, 10) : ''
    if ((inv.status || '').toLowerCase() !== 'paid' && !d) continue
    const cur = m.get(inv.case_id)
    if (!cur || d > cur.date) m.set(inv.case_id, { date: d })
  }
  // Payment date typed on the Payroll ledger for a case that has no invoice on file.
  for (const c of cases || []) {
    if (!m.has(c.id) && c.district_payment_date) m.set(c.id, { date: String(c.district_payment_date).slice(0, 10) })
  }
  return m
}

function CaseList({ cases, assignments, contractors = [], evalRules = [], earnings = [], batches = [], invoices = [], loading, onOpen, onChanged }) {
  const [q, setQ] = useState('')
  const [chip, setChip] = useState('active')
  const [expanded, setExpanded] = useState({})
  const toggle = id => setExpanded(p => ({ ...p, [id]: !p[id] }))
  const [reassignId, setReassignId] = useState(null)
  const [reassignTo, setReassignTo] = useState('')
  const [confirmRemoveId, setConfirmRemoveId] = useState(null)
  const [rowBusy, setRowBusy] = useState(false)
  const [rowMsg, setRowMsg] = useState(null)

  function startReassign(a) { setReassignId(a.id); setReassignTo(String(a.contractor_id ?? '')); setConfirmRemoveId(null); setRowMsg(null) }

  async function saveReassign(a) {
    if (!reassignTo) { setRowMsg({ kind: 'warn', text: 'Pick a contractor to reassign to.' }); return }
    if (String(reassignTo) === String(a.contractor_id)) { setReassignId(null); return }
    setRowBusy(true); setRowMsg(null)
    const { error } = await supabase.from('Assignments').update({
      contractor_id: Number(reassignTo),
      acceptance_status: 'pending', accepted_at: null, declined_at: null, decline_reason: null, status: 'Assigned',
    }).eq('id', a.id)
    if (error) { setRowMsg({ kind: 'danger', text: error.message }); setRowBusy(false); return }
    let text = 'Assignment reassigned.'
    try {
      const { data: em } = await supabase.functions.invoke('notify-assignment', { body: { assignment_id: a.id } })
      if (em?.success && em.sent_to) text = `Reassigned — notification emailed to ${em.sent_to}.`
      else if (em?.skipped_no_email) text = 'Reassigned. New contractor has no email on file, so no notice was sent.'
    } catch { /* email is best-effort */ }
    const old = await notifyCancelled(a, 'reassigned')
    if (old) text += ` The previous evaluator (${old}) was told it was reassigned.`
    setReassignId(null); setRowMsg({ kind: 'success', text }); onChanged && onChanged(); setRowBusy(false)
  }

  async function removeAssignment(a) {
    setRowBusy(true); setRowMsg(null)
    const { error } = await supabase.rpc('admin_delete_assignment', { p_assignment_id: a.id })
    if (error) { setRowMsg({ kind: 'danger', text: error.message }); setRowBusy(false); return }
    const sent = await notifyCancelled(a, 'removed')
    setConfirmRemoveId(null); setRowMsg({ kind: 'success', text: `Assignment removed.${sent ? ` Cancellation emailed to ${sent}.` : ''}` }); onChanged && onChanged(); setRowBusy(false)
  }

  // Remove an unassigned/mistaken evaluation type from the case's requested list
  async function removeEvalType(c, evalType) {
    if (!window.confirm(`Remove "${evalType}" from the requested evaluations on ${c.case_number || c.id}?`)) return
    setRowBusy(true); setRowMsg(null)
    const remaining = (c.evaluation_type || '').split(',').map(t => t.trim()).filter(Boolean)
      .filter(t => t.toLowerCase() !== evalType.toLowerCase())
    const { error } = await supabase.from('Cases').update({ evaluation_type: remaining.join(', ') || null }).eq('id', c.id)
    if (error) setRowMsg({ kind: 'danger', text: error.message })
    else setRowMsg({ kind: 'success', text: `Removed "${evalType}" from ${c.case_number || c.id}.` })
    onChanged && onChanged(); setRowBusy(false)
  }

  const byCase = useMemo(() => {
    const m = {}
    for (const a of assignments) { m[a.case_id] = m[a.case_id] || []; m[a.case_id].push(a) }
    return m
  }, [assignments])

  // Cases due soon / overdue — shown as the red counter on the "Due Soon" chip (and the sidebar).
  const dueSoonCount = useMemo(() => cases.filter(c => caseNeedsAction(c, byCase[c.id] || [])).length, [cases, byCase])
  const readyCount = useMemo(() => cases.filter(c => caseReadyToSend(c, byCase[c.id] || [])).length, [cases, byCase])

  // Invoice Paid column: the date the district's payment was received, taken from the case's
  // invoice in Client Invoices (edited there). Falls back to the date typed on the Payroll ledger.
  const paidByCase = useMemo(() => invoicePaidByCase(cases, invoices), [cases, invoices])
  const paidInfo = c => paidByCase.get(c.id) || null   // { date: ISO | '' } when paid, else null

  // ── Inline due-date editing ──
  const [editDueId, setEditDueId] = useState(null)
  async function saveDueDate(c, val) {
    setEditDueId(null)
    if ((val || '') === (c.Report_Due_date ? String(c.Report_Due_date).slice(0, 10) : '')) return
    setRowBusy(true); setRowMsg(null)
    const { error } = await supabase.from('Cases').update({ Report_Due_date: val || null }).eq('id', c.id)
    if (error) setRowMsg({ kind: 'danger', text: error.message })
    else setRowMsg({ kind: 'success', text: `Due date updated for ${c.case_number || c.id}.` })
    onChanged && onChanged(); setRowBusy(false)
  }

  // ── Click-to-edit eval cell ──
  const [editCell, setEditCell] = useState(null) // { caseRow, col, token, cellAsg, x, y }

  async function reassignInline(a, toId) {
    if (!toId) { setRowMsg({ kind: 'warn', text: 'Pick a contractor.' }); return }
    if (String(toId) === String(a.contractor_id)) { setEditCell(null); return }
    setRowBusy(true); setRowMsg(null)
    const { error } = await supabase.from('Assignments').update({
      contractor_id: Number(toId), acceptance_status: 'pending', accepted_at: null, declined_at: null, decline_reason: null, status: 'Assigned',
    }).eq('id', a.id)
    if (error) { setRowMsg({ kind: 'danger', text: error.message }); setRowBusy(false); return }
    let text = 'Assignment reassigned.'
    try { const { data: em } = await supabase.functions.invoke('notify-assignment', { body: { assignment_id: a.id } }); if (em?.success && em.sent_to) text = `Reassigned — emailed ${em.sent_to}.` } catch { /* email best-effort */ }
    const old = await notifyCancelled(a, 'reassigned')
    if (old) text += ` Previous evaluator (${old}) told it was reassigned.`
    setEditCell(null); setRowMsg({ kind: 'success', text }); onChanged && onChanged(); setRowBusy(false)
  }

  async function removeInline(a) {
    if (!window.confirm(`Remove ${a.Contractors?.name || 'this evaluator'} from ${a.eval_type || 'this evaluation'}? Deletes just this assignment, not the case, and emails them that it's cancelled.`)) return
    setRowBusy(true); setRowMsg(null)
    const { error } = await supabase.rpc('admin_delete_assignment', { p_assignment_id: a.id })
    if (error) { setRowMsg({ kind: 'danger', text: error.message }); setRowBusy(false); return }
    const sent = await notifyCancelled(a, 'removed')
    setEditCell(null); setRowMsg({ kind: 'success', text: `Assignment removed.${sent ? ` Cancellation emailed to ${sent}.` : ''}` }); onChanged && onChanged(); setRowBusy(false)
  }

  async function assignInline(caseRow, evalToken, toId) {
    if (!toId) { setRowMsg({ kind: 'warn', text: 'Pick a contractor.' }); return }
    setRowBusy(true); setRowMsg(null)
    const { data: inserted, error } = await supabase.from('Assignments').insert({
      case_id: caseRow.id, contractor_id: Number(toId), eval_type: evalToken,
      report_due_date: caseRow.Report_Due_date || null, status: 'Assigned', acceptance_status: 'pending',
    }).select('id').single()
    if (error) { setRowMsg({ kind: 'danger', text: error.message }); setRowBusy(false); return }
    let text = 'Contractor assigned — notification emailed.'
    try {
      const { data: em } = await supabase.functions.invoke('notify-assignment', { body: { assignment_id: inserted.id } })
      if (em?.skipped_no_email) text = 'Assigned. No email on file, so no notice was sent.'
      else if (em?.sent_to) text = `Assigned — emailed ${em.sent_to}.`
    } catch { /* email best-effort */ }
    setEditCell(null); setRowMsg({ kind: 'success', text }); onChanged && onChanged(); setRowBusy(false)
  }

  // ── Per-column sort + filter ──
  const [sortCol, setSortCol] = useState('case_number')
  const [sortDir, setSortDir] = useState('desc')
  const [colFilters, setColFilters] = useState({})
  const [colChecks, setColChecks] = useState({})
  const [openMenu, setOpenMenu] = useState(null)
  useEffect(() => {
    if (!openMenu) return
    const h = () => setOpenMenu(null)
    document.addEventListener('click', h)
    return () => document.removeEventListener('click', h)
  }, [openMenu])

  // Non-eval columns keep the sort/filter menus. Eval types are their own fixed columns.
  const LEFT_COLS = [['case_number', 'Case #'], ['Student_name', 'Student'], ['Language', 'Language'], ['School_district', 'District']]
  const RIGHT_COLS = [['created_date', 'Date Added'], ['Report_Due_date', 'Due Date'], ['status', 'Status'], ['invoice_paid', 'Invoice Paid']]
  const CHECKBOX_COLS = { School_district: true, Language: true, status: true }
  const districtOptions = useMemo(() => [...new Set(cases.map(c => (c.School_district || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [cases])
  const languageOptions = useMemo(() => [...new Set(cases.map(c => (c.Language || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [cases])
  // Case-level status is now just In Progress / Complete (Complete = all reports received).
  const caseProgressText = (c, asg) => {
    const lbl = caseStatusLabel(c, asg)
    return (lbl === 'Report Received' || lbl === 'Complete') ? 'Complete' : 'In Progress'
  }
  const statusOptions = ['In Progress', 'Complete']
  const optionsFor = key => key === 'School_district' ? districtOptions : key === 'Language' ? languageOptions : statusOptions
  // Contents of one eval-type cell for a case: matching assignments + the requested token.
  const cellFor = (c, col) => {
    const asg = (byCase[c.id] || []).filter(a => evalCol(a.eval_type) === col)
    const token = (c.evaluation_type || '').split(',').map(t => t.trim()).filter(Boolean).find(t => evalCol(t) === col) || asg[0]?.eval_type || null
    return { asg, token }
  }
  // Per-evaluator status label shown inside an eval cell.
  const evalStatus = a => {
    if ((a.status || '').toLowerCase() === 'submitted') return { t: "Report Rec'd", cls: 's-completed' }
    const acc = (a.acceptance_status || 'pending').toLowerCase()
    if (acc === 'declined') return { t: 'Declined', cls: 's-overdue' }
    if (acc !== 'accepted') return { t: 'Awaiting Acceptance', cls: 's-pending', days: daysWaiting(a) }
    return { t: 'Assigned', cls: 's-assigned' }
  }
  const toggleCheck = (key, val) => setColChecks(p => {
    const cur = new Set(p[key] || [])
    cur.has(val) ? cur.delete(val) : cur.add(val)
    return { ...p, [key]: [...cur] }
  })
  function colSortVal(col, c) {
    const asg = byCase[c.id] || []
    switch (col) {
      case 'created_date': return c.created_date || ''             // ISO date sorts lexically
      case 'Report_Due_date': return c.Report_Due_date || ''       // ISO date sorts lexically
      case 'assignments': return asg.length                        // numeric
      case 'status': return caseProgressText(c, asg).toLowerCase()
      case 'invoice_paid': { const p = paidInfo(c); return p ? (p.date || '0000-00-00') : '' }  // unpaid sorts first, then paid-without-date, then by date
      case 'case_number': return String(c.case_number ?? '').toLowerCase()
      case 'Student_name': return String(c.Student_name ?? '').toLowerCase()
      case 'Language': return String(c.Language ?? '').toLowerCase()
      case 'School_district': return String(c.School_district ?? '').toLowerCase()
      case 'evaluation_type': return String(c.evaluation_type ?? '').toLowerCase()
      default: return ''
    }
  }
  function colFilterVal(col, c) {
    const asg = byCase[c.id] || []
    if (col === 'assignments') return asg.map(a => `${a.eval_type || ''} ${a.Contractors?.name || ''}`).join(' ').toLowerCase()
    if (col === 'created_date') return `${c.created_date || ''} ${fmtDate(c.created_date)}`.toLowerCase()
    if (col === 'invoice_paid') { const p = paidInfo(c); return p ? `paid ${p.date} ${fmtDate(p.date) || ''}`.toLowerCase() : 'unpaid' }
    if (col === 'Report_Due_date') return `${c.Report_Due_date || ''} ${fmtDate(c.Report_Due_date)}`.toLowerCase()
    return String(colSortVal(col, c)).toLowerCase()
  }

  let rows = cases.filter(c => {
    const asg = byCase[c.id] || []
    // "Done" = every evaluation approved (not merely submitted) — so a case with a
    // submitted-but-unapproved report stays in Active until it's approved/sent.
    const done = caseStatusLabel(c, asg) === 'Complete'
    if (chip === 'active' && done) return false
    if (chip === 'completed' && !done) return false
    if (chip === 'due' && !caseNeedsAction(c, asg)) return false
    const evalNames = (byCase[c.id] || []).map(a => `${a.eval_type || ''} ${a.Contractors?.name || ''}`).join(' ')
    const hay = `${c.case_number || ''} ${c.Student_name || ''} ${c.School_district || ''} ${c.evaluation_type || ''} ${evalNames}`.toLowerCase()
    return hay.includes(q.toLowerCase())
  })
  for (const [key, text] of Object.entries(colFilters)) {
    if (CHECKBOX_COLS[key]) continue
    const t = (text || '').trim().toLowerCase()
    if (t) rows = rows.filter(c => colFilterVal(key, c).includes(t))
  }
  const distSel = colChecks.School_district || []
  if (distSel.length) rows = rows.filter(c => distSel.includes((c.School_district || '').trim()))
  const langSel = colChecks.Language || []
  if (langSel.length) rows = rows.filter(c => langSel.includes((c.Language || '').trim()))
  const statusSel = colChecks.status || []
  if (statusSel.length) rows = rows.filter(c => statusSel.includes(caseProgressText(c, byCase[c.id] || [])))
  if (sortCol) {
    rows = [...rows].sort((a, b) => {
      const va = colSortVal(sortCol, a), vb = colSortVal(sortCol, b)
      const cmp = (typeof va === 'number' && typeof vb === 'number') ? va - vb : String(va).localeCompare(String(vb))
      return sortDir === 'desc' ? -cmp : cmp
    })
  }

  // Visible rows (capped).
  const visibleRows = rows.slice(0, 200)

  // A sortable/filterable header cell (used for the non-eval columns).
  const menuTh = (key, label) => (
    <th key={key} style={{ whiteSpace: 'nowrap', position: 'sticky', top: 0, zIndex: 6, background: '#f0f2f5' }}>
      <span style={{ cursor: 'pointer', userSelect: 'none' }}
        onClick={e => { e.stopPropagation(); setOpenMenu(openMenu === key ? null : key) }}>
        {label}{sortCol === key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''}{(colFilters[key]?.trim() || (colChecks[key] || []).length) ? ' •' : ''} <span style={{ color: 'var(--muted)' }}>▾</span>
      </span>
      {openMenu === key && (
        <div onClick={e => e.stopPropagation()}
          style={{ position: 'absolute', top: '100%', left: 0, zIndex: 20, background: '#fff', border: '1px solid var(--border)', borderRadius: 6, boxShadow: '0 4px 16px rgba(0,0,0,.18)', padding: 8, minWidth: 200, textAlign: 'left', textTransform: 'none', letterSpacing: 0, fontWeight: 400 }}>
          <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => { setSortCol(key); setSortDir('asc') }}>↑ Ascending</button>
            <button className="btn btn-ghost btn-sm" onClick={() => { setSortCol(key); setSortDir('desc') }}>↓ Descending</button>
          </div>
          {CHECKBOX_COLS[key] ? (
            <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 5, padding: '4px 6px' }}>
              {optionsFor(key).length === 0 && <div style={{ fontSize: 12, color: '#888' }}>No values</div>}
              {optionsFor(key).map(opt => (
                <label key={opt} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, padding: '2px 0', cursor: 'pointer' }}>
                  <input type="checkbox" checked={(colChecks[key] || []).includes(opt)} onChange={() => toggleCheck(key, opt)} /> {opt}
                </label>
              ))}
            </div>
          ) : (
            <input type="text" autoFocus placeholder="Filter text…" value={colFilters[key] || ''}
              onChange={e => setColFilters(p => ({ ...p, [key]: e.target.value }))}
              onKeyDown={e => { if (e.key === 'Enter') setOpenMenu(null) }}
              style={{ width: '100%', padding: '5px 8px', fontSize: 13, border: '1px solid var(--border)', borderRadius: 5 }} />
          )}
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6 }}>
            <span className="tbl-link" style={{ fontSize: 12 }} onClick={() => { setColFilters(p => ({ ...p, [key]: '' })); setColChecks(p => ({ ...p, [key]: [] })); if (sortCol === key) setSortCol(null) }}>Clear</span>
            <span className="tbl-link" style={{ fontSize: 12 }} onClick={() => setOpenMenu(null)}>Close</span>
          </div>
        </div>
      )}
    </th>
  )
  const COLSPAN = LEFT_COLS.length + EVAL_COLS.length + RIGHT_COLS.length

  return (
    <div className="card">
      <div className="sec-head">
        <h3>{rows.length} case{rows.length === 1 ? '' : 's'}</h3>
        <div className="filter-bar" style={{ margin: 0 }}>
          <input type="text" placeholder="🔍 Search case #, student, district…" value={q} onChange={e => setQ(e.target.value)} />
          {[['active', 'Active'], ['due', 'Due Soon'], ['completed', 'Completed'], ['all', 'All']].map(([id, label]) => (
            <span key={id} className={`filter-chip ${chip === id ? 'active' : ''}`} onClick={() => setChip(id)}
              style={id === 'due' ? { position: 'relative', marginRight: dueSoonCount > 0 ? 6 : undefined } : undefined}>
              {label}
              {id === 'due' && dueSoonCount > 0 && (
                <span title={`${dueSoonCount - readyCount} due within 7 days or overdue · ${readyCount} with all reports in, ready to send to the district — same number as the red badge next to "Cases" in the sidebar`}
                  style={{
                    position: 'absolute', top: -9, right: -9, minWidth: 19, height: 19, padding: '0 5px', boxSizing: 'border-box',
                    borderRadius: 10, background: '#e53935', color: '#fff', fontSize: 11, fontWeight: 700, lineHeight: '19px',
                    textAlign: 'center', boxShadow: '0 0 0 2px #fff, 0 1px 3px rgba(0,0,0,.3)', pointerEvents: 'none',
                  }}>{dueSoonCount}</span>
              )}
            </span>
          ))}
          <button className="btn btn-secondary btn-sm" title="Download all cases and assignments as an Excel workbook"
            disabled={cases.length === 0}
            onClick={() => exportCasesToExcel(cases, assignments, paidByCase)}>
            ⬇ Export to Excel
          </button>
        </div>
      </div>
      {rowMsg && <div className={`alert alert-${rowMsg.kind}`}>{rowMsg.text}</div>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center', margin: '0 0 12px', fontSize: 12, color: '#555' }}>
        <span style={{ fontWeight: 600 }}>Row colors:</span>
        {[
          ['#e4f6ea', 'All reports received'],
          ['#fff1de', 'Due within 7 days'],
          ['#fde5e5', 'Past due — reports missing'],
          ['var(--gray-bg, #eef1f4)', 'Complete (sent to district)'],
        ].map(([bg, label]) => (
          <span key={label} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span style={{ width: 22, height: 14, borderRadius: 3, background: bg, border: '1px solid var(--border, #d7dbe0)', display: 'inline-block' }} />
            {label}
          </span>
        ))}
        <span style={{ color: 'var(--muted)', marginLeft: 'auto' }}>
          <b style={{ color: '#555' }}>Invoice Paid:</b> date the district's payment was received — set it in Client Invoices
        </span>
      </div>
      <div className="tbl-wrap sticky-head">
        <table>
          <thead><tr>
            {LEFT_COLS.map(([key, label]) => menuTh(key, label))}
            {EVAL_COLS.map(col => <th key={col} style={{ whiteSpace: 'nowrap', background: '#f3f6f9', textAlign: 'left', position: 'sticky', top: 0, zIndex: 6 }}>{col}</th>)}
            {RIGHT_COLS.map(([key, label]) => menuTh(key, label))}
          </tr></thead>
          <tbody>
            {loading && <tr><td colSpan={COLSPAN} style={{ color: '#888' }}>Loading…</td></tr>}
            {!loading && rows.length === 0 && <tr><td colSpan={COLSPAN} style={{ color: '#888' }}>No cases match.</td></tr>}
            {visibleRows.map(c => {
              const asg = byCase[c.id] || []
              const statusLbl = caseStatusLabel(c, asg)
              const complete = statusLbl === 'Complete'
              const allReceived = statusLbl === 'Report Received' // every evaluation submitted
              const progress = caseProgressText(c, asg)           // In Progress | Complete
              const dl = daysLeft(c.Report_Due_date)
              const pastDue = !complete && !allReceived && dl !== null && dl < 0 // overdue, reports not all in
              const dueSoon = !complete && !allReceived && dl !== null && dl >= 0 && dl <= 7 // not all in, due within a week
              const rowStyle = complete ? { background: 'var(--gray-bg)', color: 'var(--muted)' }
                : allReceived ? { background: '#e4f6ea' }
                : pastDue ? { background: '#fde5e5' }
                : dueSoon ? { background: '#fff1de' }
                : undefined
              const rowTitle = complete ? 'Completed case'
                : allReceived ? 'All reports received'
                : pastDue ? 'Past due — reports not all received'
                : dueSoon ? 'Reports not all in — due within 7 days'
                : undefined
              return (
                <tr key={c.id} style={rowStyle} title={rowTitle}>
                  <td><span className="tbl-link" onClick={() => onOpen(c)}>{c.case_number || c.id}</span></td>
                  <td><span className="tbl-link" onClick={() => onOpen(c)}>{c.Student_name || '—'}</span></td>
                  <td>{c.Language || '—'}</td>
                  <td>{c.School_district || '—'}</td>
                  {EVAL_COLS.map(col => {
                    const { asg: cAsg, token } = cellFor(c, col)
                    if (cAsg.length === 0 && !token) return <td key={col} style={{ textAlign: 'center', color: '#c9ccd1' }}>·</td>
                    return (
                      <td key={col} style={{ cursor: 'pointer', whiteSpace: 'nowrap', verticalAlign: 'top' }} title="Click to assign / reassign"
                        onClick={e => { e.stopPropagation(); setEditCell({ caseRow: c, col, token, cellAsg: cAsg, x: e.clientX, y: e.clientY }) }}>
                        {cAsg.length === 0
                          ? <span className="badge-s s-unassigned">Pending Assmt</span>
                          : cAsg.map(a => {
                              const st = evalStatus(a)
                              const prefix = col === 'Other' && a.eval_type ? `${a.eval_type}: ` : ''
                              return (
                                <div key={a.id} style={{ marginBottom: cAsg.length > 1 ? 4 : 0 }}>
                                  <div>{prefix}{a.Contractors?.name || 'Assigned'}</div>
                                  <span className={`badge-s ${st.cls}`} style={{ fontSize: 10, ...(st.days != null ? { position: 'relative', marginRight: 10, marginTop: 4 } : {}) }}>
                                    {st.t}
                                    {st.days != null && (
                                      <span title={`${st.days} day${st.days === 1 ? '' : 's'} since the assignment email went out (${fmtDate(a.assignment_email_sent_at)})`}
                                        style={{
                                          position: 'absolute', top: -9, right: -11, minWidth: 18, height: 18, padding: '0 4px', boxSizing: 'border-box',
                                          borderRadius: 9, background: '#e53935', color: '#fff', fontSize: 10, fontWeight: 700, lineHeight: '18px',
                                          textAlign: 'center', boxShadow: '0 0 0 2px #fff, 0 1px 3px rgba(0,0,0,.3)',
                                        }}>{st.days}</span>
                                    )}
                                  </span>
                                </div>
                              )
                            })}
                      </td>
                    )
                  })}
                  <td style={{ whiteSpace: 'nowrap' }}>{c.created_date ? fmtDate(c.created_date) : <span style={{ color: 'var(--muted)' }}>—</span>}</td>
                  <td style={{ ...dueColor(c.Report_Due_date), whiteSpace: 'nowrap' }} onClick={e => e.stopPropagation()}>
                    {editDueId === c.id
                      ? <DateEdit value={c.Report_Due_date ? String(c.Report_Due_date).slice(0, 10) : ''} disabled={rowBusy}
                          onSave={v => saveDueDate(c, v)} onCancel={() => setEditDueId(null)} />
                      : <span className="tbl-link" title="Click to edit due date" onClick={() => setEditDueId(c.id)}>{fmtDate(c.Report_Due_date) || 'Set date'}</span>}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <span className={`badge-s ${progress === 'Complete' ? 's-completed' : 's-drafting'}`}>{progress}</span>
                    {caseReadyToSend(c, asg) && <span className="badge-s s-pending" style={{ marginLeft: 4 }} title="All reports are in — send to the district, then mark the case complete">📤 Ready to send</span>}
                  </td>
                  <td style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                    {(() => {
                      const p = paidInfo(c)
                      if (!p) return <span style={{ color: 'var(--muted)' }}>—</span>
                      return p.date
                        ? <span title="Invoice paid — date the payment was received" style={{ color: '#1a7a3c', fontWeight: 600 }}>{fmtDate(p.date)}</span>
                        : <span title="Invoice is marked Paid but no payment date has been entered — set it in Client Invoices" style={{ color: '#1a7a3c' }}>Paid · no date</span>
                    })()}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {rows.length > 200 && <div style={{ marginTop: 8, fontSize: 12, color: '#888' }}>Showing first 200 — refine your search to see more.</div>}
      {editCell && (
        <CellEditor anchor={{ x: editCell.x, y: editCell.y }} caseRow={editCell.caseRow} col={editCell.col} token={editCell.token}
          cellAsg={editCell.cellAsg} contractors={contractors} rules={evalRules} assignments={assignments} busy={rowBusy}
          onReassign={reassignInline} onRemove={removeInline}
          onAssign={(tok, toId) => assignInline(editCell.caseRow, tok, toId)} onClose={() => setEditCell(null)} />
      )}
    </div>
  )
}

// ── Ad-hoc services: translation, interpreting or other work an evaluator does on a case ──
// rate = what the evaluator is paid; bill_amount = what the district is billed (blank = same).
// The database (adhoc_services triggers) keeps the evaluator's earning, the case invoice and the
// evaluator's portal notices in step; this is just the office's view and controls.
const ADHOC_TYPES = ['Translation', 'Interpreting', 'Other']
const ADHOC_STATUS = {
  awaiting_evaluator: ['Awaiting evaluator', 's-pending'],
  awaiting_office: ['Needs office approval', 's-overdue'],
  accepted: ['Accepted', 's-scheduled'],
  completed: ['Done', 's-completed'],
  declined: ['Declined', 's-unassigned'],
  rejected: ['Not approved', 's-unassigned'],
  cancelled: ['Cancelled', 's-unassigned'],
}
const ADHOC_CLOSED = ['declined', 'rejected', 'cancelled']
function adhocLabel(s) {
  const d = String(s?.description || '').trim()
  if (s?.service_type === 'Other') return d || 'Other service'
  return d ? `${s.service_type} — ${d}` : (s?.service_type || 'Service')
}
const adhocMoney = v => `$${Number(v || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}`
const adhocBill = s => (s.bill_amount != null ? Number(s.bill_amount) : Number(s.rate || 0))

function AdhocStatus({ s }) {
  const [label, cls] = ADHOC_STATUS[s.status] || [s.status, '']
  return <span className={`badge-s ${cls}`} style={{ whiteSpace: 'nowrap' }}>{label}</span>
}

function AdhocChip({ s, active, onClick }) {
  const [label, cls] = ADHOC_STATUS[s.status] || [s.status, '']
  return (
    <div onClick={onClick} title={`${adhocLabel(s)} — ${adhocMoney(s.rate)} · ${label}. Click to manage.`}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer', fontSize: 11.5, padding: '2px 8px', borderRadius: 999, margin: '0 4px 3px 0',
        border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`, background: active ? 'var(--accent-light)' : '#fff',
        opacity: ADHOC_CLOSED.includes(s.status) ? 0.55 : 1, whiteSpace: 'nowrap', maxWidth: 230 }}>
      {(s.office_attention || s.needs_billing) && <span style={{ color: 'var(--red)' }} title={s.needs_billing ? 'Needs separate billing' : 'New from the evaluator'}>●</span>}
      <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.service_type === 'Other' ? (s.description || 'Other') : s.service_type}</strong>
      <span style={{ fontVariantNumeric: 'tabular-nums' }}>{adhocMoney(s.rate)}</span>
      <span className={`badge-s ${cls}`} style={{ fontSize: 10, padding: '0 6px' }}>{label}</span>
    </div>
  )
}

// Add a service for an assignment (svc = null), or manage an existing one.
function AdhocEditor({ svc, assignment, contractorName, invoiceNumber, onSaved, onClose }) {
  const adding = !svc
  const [f, setF] = useState(() => ({
    service_type: svc?.service_type || 'Translation', description: svc?.description || '',
    rate: svc ? String(svc.rate ?? '') : '', bill: svc?.bill_amount != null ? String(svc.bill_amount) : '', done: false,
  }))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  const set = (k, v) => setF(p => ({ ...p, [k]: v }))
  const paid = !!svc?.paid_date
  const num = v => (String(v).trim() === '' ? null : Number(String(v).replace(/[$,\s]/g, '')))
  const billVal = num(f.bill)
  const fieldsChanged = !adding && (f.service_type !== svc.service_type || (f.description || '').trim() !== (svc.description || '')
    || num(f.rate) !== Number(svc.rate) || billVal !== (svc.bill_amount == null ? null : Number(svc.bill_amount)))

  function fields() {
    const rate = num(f.rate)
    if (rate == null || !Number.isFinite(rate) || rate < 0) { setErr('Enter the rate the evaluator is paid.'); return null }
    if (billVal != null && (!Number.isFinite(billVal) || billVal < 0)) { setErr('The district amount must be a number (or blank for the same as the rate).'); return null }
    if (f.service_type === 'Other' && !f.description.trim()) { setErr('Describe the service.'); return null }
    return { service_type: f.service_type, description: f.description.trim() || null, rate, bill_amount: billVal }
  }
  async function run(action, okText) {
    setBusy(true); setErr(null)
    const { error } = await action()
    setBusy(false)
    if (error) { setErr(error.message); return }
    onSaved(okText)
  }
  const update = (patch, okText) => run(() => supabase.from('adhoc_services').update(patch).eq('id', svc.id), okText)
  const label = svc ? adhocLabel(svc) : ''
  const withEdits = patch => {
    if (!fieldsChanged) return patch
    const x = fields(); return x ? { ...x, ...patch } : null
  }
  const act = (patch, okText) => { const p = withEdits(patch); if (p) update(p, okText) }

  const inp = { padding: '4px 6px', fontSize: 13, border: '1px solid var(--border)', borderRadius: 5 }
  const lbl = { fontSize: 12, color: '#555' }
  return (
    <div>
      <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>
        🧩 {adding ? `Add an ad-hoc service — ${contractorName || 'evaluator'}` : `${label} — ${contractorName || 'evaluator'}`}
        {!adding && <span style={{ marginLeft: 8 }}><AdhocStatus s={svc} /></span>}
      </div>
      {!adding && (
        <div style={{ fontSize: 12, color: '#555', marginBottom: 8, display: 'flex', flexWrap: 'wrap', gap: 14 }}>
          <span>Added by {svc.added_by === 'contractor' ? 'the evaluator' : 'the office'} {fmtDate(svc.created_at)}</span>
          {svc.completed_at && <span>Done {fmtDate(svc.completed_at)}</span>}
          {svc.decline_reason && <span>Reason: {svc.decline_reason}</span>}
          {svc.status === 'awaiting_office' && svc.done_requested && <span>The evaluator says it's already done</span>}
          {svc.status === 'completed' && (svc.invoice_id
            ? <span>Billed on invoice {invoiceNumber || ''} ({adhocMoney(svc.invoiced_amount)})</span>
            : svc.needs_billing ? <span style={{ color: 'var(--red)', fontWeight: 600 }}>⚠ The case invoice was already sent — bill this separately</span>
              : <span>Added to the case invoice when it's created</span>)}
          {svc.status === 'completed' && <span>{svc.paid_date ? `Paid ${fmtDate(svc.paid_date)}${svc.paid_notified_at ? ' · notified' : ''}` : 'In Payroll · unpaid'}</span>}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10, flexWrap: 'wrap' }}>
        <label style={lbl}>Service<br />
          <select value={f.service_type} disabled={busy || paid} onChange={e => set('service_type', e.target.value)} style={inp}>
            {ADHOC_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
          </select></label>
        <label style={lbl}>{f.service_type === 'Other' ? 'What is it? *' : 'Details'}<br />
          <input value={f.description} disabled={busy} onChange={e => set('description', e.target.value)} placeholder={f.service_type === 'Translation' ? 'e.g. report into Spanish' : f.service_type === 'Interpreting' ? 'e.g. IEP meeting' : 'Describe the service'} style={{ ...inp, width: 190 }} /></label>
        <label style={lbl}>Evaluator paid *<br />
          <input value={f.rate} disabled={busy || paid} onChange={e => set('rate', e.target.value)} placeholder="$" inputMode="decimal" style={{ ...inp, width: 80 }} /></label>
        <label style={lbl} title="What the district is billed. Leave blank to bill the same as the evaluator's rate.">Bill district<br />
          <input value={f.bill} disabled={busy} onChange={e => set('bill', e.target.value)} placeholder={f.rate ? `same (${adhocMoney(num(f.rate) || 0)})` : 'same'} inputMode="decimal" style={{ ...inp, width: 100 }} /></label>
        {adding && (
          <label style={{ ...lbl, display: 'flex', alignItems: 'center', gap: 5, paddingBottom: 6, cursor: 'pointer' }} title="Skip the evaluator's acceptance and count it in Payroll now">
            <input type="checkbox" checked={f.done} onChange={e => set('done', e.target.checked)} /> Already done
          </label>
        )}
      </div>
      {err && <div className="alert alert-danger" style={{ marginTop: 8, marginBottom: 0 }}>{err}</div>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
        {adding && <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => {
          const x = fields(); if (!x) return
          run(() => supabase.from('adhoc_services').insert({ ...x, assignment_id: assignment.id, case_id: assignment.case_id, contractor_id: assignment.contractor_id, status: f.done ? 'completed' : 'awaiting_evaluator' }),
            f.done ? `${adhocLabel(x)} added as done — it's in Payroll and on the case invoice.` : `${adhocLabel(x)} added — ${contractorName || 'the evaluator'} has been asked to accept it in their portal.`)
        }}>{busy ? 'Saving…' : (f.done ? 'Add as done' : 'Add & notify evaluator')}</button>}
        {!adding && svc.status === 'awaiting_office' && <>
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => act({ status: svc.done_requested ? 'completed' : 'accepted' }, `${label} approved${svc.done_requested ? ' — it\u2019s in Payroll and on the case invoice' : ''}. The evaluator has been notified.`)}>✓ Approve{fieldsChanged ? ' with changes' : ''}</button>
          <button className="btn btn-danger-outline btn-sm" disabled={busy} onClick={() => {
            const reason = window.prompt(`Why isn't ${label} approved? (shown to the evaluator — optional)`, '')
            if (reason === null) return
            update({ status: 'rejected', decline_reason: reason.trim() || null }, `${label} not approved. The evaluator has been notified.`)
          }}>✕ Don't approve</button>
        </>}
        {!adding && ['awaiting_evaluator', 'accepted'].includes(svc.status) && <>
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => act({ status: 'completed' }, `${label} marked done — it's in Payroll and on the case invoice.`)}>✓ Mark done</button>
          <button className="btn btn-danger-outline btn-sm" disabled={busy} onClick={() => { if (window.confirm(`Cancel ${label}? The evaluator is notified.`)) update({ status: 'cancelled' }, `${label} cancelled. The evaluator has been notified.`) }}>Cancel service</button>
        </>}
        {!adding && svc.status === 'completed' && !paid && (
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => update({ status: 'accepted' }, `${label} is no longer marked done — removed from Payroll${svc.invoice_id ? ' and the draft invoice' : ''}.`)}>↺ Undo done</button>
        )}
        {!adding && ADHOC_CLOSED.includes(svc.status) && <>
          <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => act({ status: 'awaiting_evaluator', decline_reason: null }, `${label} sent to the evaluator again.`)}>↻ Ask evaluator again</button>
          <button className="btn btn-danger-outline btn-sm" disabled={busy} onClick={() => { if (window.confirm(`Delete ${label} permanently?`)) run(() => supabase.from('adhoc_services').delete().eq('id', svc.id), `${label} deleted.`) }}>🗑 Delete</button>
        </>}
        {!adding && fieldsChanged && !['awaiting_office'].includes(svc.status) && (
          <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => { const x = fields(); if (x) update(x, `${label} updated.`) }}>Save changes</button>
        )}
        {!adding && svc.needs_billing && (
          <button className="btn btn-secondary btn-sm" disabled={busy} title="You've billed the district for this separately" onClick={() => update({ needs_billing: false }, `${label} marked as billed separately.`)}>✓ Billed separately</button>
        )}
        {!adding && svc.office_attention && svc.status !== 'awaiting_office' && (
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => update({ office_attention: false }, `${label} marked as seen.`)}>👁 Got it</button>
        )}
        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={onClose}>Close</button>
      </div>
      {paid && <div style={{ fontSize: 11, color: '#777', marginTop: 6 }}>Paid in Payroll — the type and rate are locked. Mark it unpaid in Payroll to change them.</div>}
    </div>
  )
}

// Office list of every ad-hoc service, with what needs attention first.
function AdhocServicesAdmin({ services, assignments, contractors, cases, invoices, onChanged, onOpenCase }) {
  const [tab, setTab] = useState('attention')
  const [openId, setOpenId] = useState(null)
  const [msg, setMsg] = useState(null)
  const [q, setQ] = useState('')
  const kById = useMemo(() => new Map(contractors.map(k => [k.identifier, k])), [contractors])
  const cById = useMemo(() => new Map(cases.map(c => [c.id, c])), [cases])
  const invById = useMemo(() => new Map(invoices.map(i => [i.id, i])), [invoices])
  const needs = s => s.office_attention || s.status === 'awaiting_office' || s.needs_billing
  const tabs = [
    ['attention', 'Needs attention', services.filter(needs)],
    ['open', 'Open', services.filter(s => ['awaiting_evaluator', 'awaiting_office', 'accepted'].includes(s.status))],
    ['done', 'Done', services.filter(s => s.status === 'completed')],
    ['all', 'All', services],
  ]
  const list = (tabs.find(t => t[0] === tab)?.[2] || [])
    .filter(s => {
      if (!q.trim()) return true
      const c = cById.get(s.case_id) || {}
      return `${c.case_number || ''} ${c.Student_name || ''} ${c.School_district || ''} ${kById.get(s.contractor_id)?.name || ''} ${adhocLabel(s)}`.toLowerCase().includes(q.trim().toLowerCase())
    })
    .sort((x, y) => (needs(y) - needs(x)) || String(y.created_at).localeCompare(String(x.created_at)))
  const seenable = services.filter(s => s.office_attention && s.status !== 'awaiting_office')
  async function markAllSeen() {
    const { error } = await supabase.from('adhoc_services').update({ office_attention: false }).in('id', seenable.map(s => s.id))
    setMsg(error ? { kind: 'danger', text: error.message } : { kind: 'success', text: `Marked ${seenable.length} update${seenable.length === 1 ? '' : 's'} as seen.` })
    onChanged()
  }
  const doneTotal = services.filter(s => s.status === 'completed')
  return (
    <div className="card">
      <div className="sec-head">
        <h3>🧩 Ad-hoc services</h3>
        <div className="filter-bar" style={{ margin: 0, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          {tabs.map(([id, label, rows]) => (
            <button key={id} className={`btn btn-sm ${tab === id ? 'btn-primary' : 'btn-ghost'}`} onClick={() => { setTab(id); setOpenId(null) }}>{label} ({rows.length})</button>
          ))}
          <input type="text" placeholder="🔍 Case, student, evaluator…" value={q} onChange={e => setQ(e.target.value)} />
          {seenable.length > 0 && <button className="btn btn-ghost btn-sm" onClick={markAllSeen}>👁 Mark updates seen ({seenable.length})</button>}
        </div>
      </div>
      <div style={{ fontSize: 12, color: '#777', marginBottom: 10 }}>
        Add a service from a case's Assignments table (🧩 column). Evaluators can also add their own from their portal — those need your approval here.
        Done services are in Payroll and on the case's invoice. {doneTotal.length > 0 && <>Done so far: {doneTotal.length} · evaluators {adhocMoney(doneTotal.reduce((n, s) => n + Number(s.rate || 0), 0))} · billed {adhocMoney(doneTotal.reduce((n, s) => n + adhocBill(s), 0))}.</>}
      </div>
      {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}
      <div className="tbl-wrap">
        <table>
          <thead><tr><th>Case</th><th>Student</th><th>District</th><th>Evaluator</th><th>Service</th><th style={{ textAlign: 'right' }}>Evaluator paid</th><th style={{ textAlign: 'right' }}>Billed</th><th>Status</th><th>Added</th><th>Invoice / Payroll</th><th></th></tr></thead>
          <tbody>
            {list.length === 0 && <tr><td colSpan={11} style={{ color: '#888' }}>{tab === 'attention' ? 'Nothing needs your attention.' : 'No ad-hoc services here yet.'}</td></tr>}
            {list.map(s => {
              const c = cById.get(s.case_id) || {}
              const k = kById.get(s.contractor_id) || {}
              const inv = s.invoice_id ? invById.get(s.invoice_id) : null
              return (
                <Fragment key={s.id}>
                  <tr style={{ background: needs(s) ? '#fff7ed' : undefined }}>
                    <td style={{ whiteSpace: 'nowrap' }}><span className="tbl-link" onClick={() => onOpenCase(s.case_id)}>{c.case_number || '—'}</span></td>
                    <td>{c.Student_name || '—'}</td>
                    <td>{c.School_district || '—'}</td>
                    <td>{k.name || '—'}</td>
                    <td>{adhocLabel(s)}</td>
                    <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{adhocMoney(s.rate)}</td>
                    <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: s.bill_amount == null ? '#888' : undefined }}>{adhocMoney(adhocBill(s))}</td>
                    <td><AdhocStatus s={s} />{s.office_attention && <div style={{ fontSize: 11, color: 'var(--red)', marginTop: 2 }}>● new from evaluator</div>}</td>
                    <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>{fmtDate(s.created_at)}<div style={{ color: '#888' }}>{s.added_by === 'contractor' ? 'by evaluator' : 'by office'}</div></td>
                    <td style={{ fontSize: 12 }}>
                      {s.status === 'completed' ? <>
                        <div>{inv ? `Invoice ${inv.invoice_number || ''} (${inv.status})` : s.needs_billing ? <span style={{ color: 'var(--red)', fontWeight: 600 }}>⚠ Bill separately</span> : 'Invoice not created yet'}</div>
                        <div style={{ color: '#666' }}>{s.paid_date ? `Paid ${fmtDate(s.paid_date)}` : 'Unpaid'}</div>
                      </> : <span style={{ color: '#aaa' }}>—</span>}
                    </td>
                    <td><button className="btn btn-ghost btn-sm" onClick={() => { setOpenId(openId === s.id ? null : s.id); setMsg(null) }}>{openId === s.id ? 'Close' : 'Manage'}</button></td>
                  </tr>
                  {openId === s.id && (
                    <tr><td colSpan={11} style={{ background: 'var(--accent-light)' }}>
                      <AdhocEditor svc={s} contractorName={k.name} invoiceNumber={inv?.invoice_number}
                        onSaved={t => { setMsg({ kind: 'success', text: t }); setOpenId(null); onChanged() }} onClose={() => setOpenId(null)} />
                    </td></tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function CaseDetail({ caseRow, assignments, allAssignments, contractors, evalRules = [], qaByAssignment, earnings = [], services = [], invoices = [], onBack, onChanged }) {
  // Local mirror of the case so edits show immediately (the parent's selectedCase
  // isn't refreshed by load()). Resyncs whenever a different case is opened.
  const [c, setC] = useState(caseRow)
  useEffect(() => { setC(caseRow); setEditing(false); setConfirmDelete(false) }, [caseRow])

  const [msg, setMsg] = useState(null)
  const [newAsg, setNewAsg] = useState({ contractor_id: '', eval_type: '', report_due_date: caseRow.Report_Due_date || '' })
  const [contractorQuery, setContractorQuery] = useState('')
  const [showAllFields, setShowAllFields] = useState(false)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [notifyOnDelete, setNotifyOnDelete] = useState(true)
  const [editAsgId, setEditAsgId] = useState(null)   // assignment being reassigned
  const [reassignTo, setReassignTo] = useState('')
  const [confirmRemoveId, setConfirmRemoveId] = useState(null)
  const [editTestingId, setEditTestingId] = useState(null)   // assignment whose testing date is being edited
  const [testingVal, setTestingVal] = useState('')
  // Local mirror of assignment testing dates so admin edits show immediately.
  const [testingOverride, setTestingOverride] = useState({})
  const [form, setForm] = useState({})
  const [evalTypes, setEvalTypes] = useState([])   // checked standard types
  const [extraEvals, setExtraEvals] = useState([]) // non-standard tokens, preserved as-is
  const setF = (k, v) => setForm(prev => ({ ...prev, [k]: v }))

  function startEdit() {
    // Split the stored eval-type string into the standard checkboxes + any legacy extras
    const tokens = (c.evaluation_type || '').split(',').map(t => t.trim()).filter(Boolean)
    const isStd = (tok) => EVAL_TYPES.find(et => et.toLowerCase() === tok.toLowerCase())
    setEvalTypes(EVAL_TYPES.filter(et => tokens.some(t => t.toLowerCase() === et.toLowerCase())))
    setExtraEvals(tokens.filter(t => !isStd(t)))
    setForm({
      case_number: c.case_number || '',
      Student_name: c.Student_name || '', student_dob: c.student_dob || '', grade: c['grade level'] || '',
      Language: c.Language || '', School_district: c.School_district || '', County: c.County || '',
      district_contact: c.district_contact || '', case_manager_name: c.case_manager_name || '', case_manager_email: c.case_manager_email || '', case_manager_phone: c.case_manager_phone || '',
      parents_name: c.parents_name || '', parents_phone: c.parents_phone != null ? String(c.parents_phone) : '', parents_email: c.parents_email || '',
      home_address: c.home_address || '', evaluation_type: c.evaluation_type || '', testing_materials: c.testing_materials || '',
      reason_for_referral: c.reason_for_referral || '', Report_Due_date: c.Report_Due_date || '', referral_source: c.referral_source || '', referral_source_contact: c.referral_source_contact || '',
      Status: c.Status || '',
    })
    setMsg(null); setConfirmDelete(false); setEditing(true)
  }

  // Auto-fills the district invoice from the case's submitted evaluations (student, date,
  // invoice #, dates/types of service, rate by language, sum).
  async function downloadCaseInvoice() {
    const submitted = assignments.filter(a => a.contractor_id != null && (a.status || '').toLowerCase() === 'submitted')
    const src = submitted.length ? submitted : assignments.filter(a => a.contractor_id != null)
    if (!src.length) { setMsg({ kind: 'warn', text: 'No submitted evaluations yet to invoice.' }); return }
    const items = src.map(a => ({ assignmentId: a.id, evalType: a.eval_type || '', dateOfService: a.testing_date || a.submitted_at }))
      .sort((x, y) => x.assignmentId - y.assignmentId)
    // Last 4 digits: per-district sequence (1000, 1001, ...) assigned in invoice-creation order.
    const { data: seq, error } = await supabase.rpc('allocate_invoice_seq', { p_case_id: c.id })
    if (error) { setMsg({ kind: 'danger', text: `Could not assign an invoice number: ${error.message}` }); return }
    const adhocItems = caseServices.filter(s => s.status === 'completed')
      .map(s => ({ label: adhocLabel(s), amount: adhocBill(s), dateOfService: s.completed_at }))
    generateInvoiceDoc({
      caseNumber: c.case_number || String(c.id),
      studentName: c.Student_name || '',
      districtName: c.School_district || '',
      language: c.Language || null,
      rate: await getRate(c.Language),
      invoiceNumber: `${c.case_number || c.id}-${seq}`,
      lineItems: [...items.map(l => ({ evalType: l.evalType, dateOfService: l.dateOfService })), ...adhocItems],
    })
  }

  async function markSent() {
    const sending = !c.sent_to_district_at
    setBusy(true); setMsg(null)
    const val = sending ? new Date().toISOString() : null
    const { error } = await supabase.from('Cases').update({ sent_to_district_at: val, Status: sending ? 'Completed' : 'In Progress' }).eq('id', c.id)
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }
    setC(prev => ({ ...prev, sent_to_district_at: val, Status: sending ? 'Completed' : 'In Progress' }))
    // Keep the Client Invoices register in step: Draft -> Sent on send, and back on reopen.
    await supabase.from('Invoices')
      .update({ status: sending ? 'Sent' : 'Draft' })
      .eq('case_id', c.id)
      .eq('status', sending ? 'Draft' : 'Sent')
    setMsg({ kind: 'success', text: sending ? 'Case marked complete — it no longer shows as due or overdue anywhere. Its invoice (if any) is marked Sent.' : 'Reopened — case is no longer marked complete.' })
    onChanged(); setBusy(false)
  }

  async function saveEdit() {
    if (!form.Student_name || !form.School_district) { setMsg({ kind: 'warn', text: 'Student name and district are required.' }); return }
    if (!(form.case_number || '').trim()) { setMsg({ kind: 'warn', text: 'Case # is required.' }); return }
    setBusy(true); setMsg(null)
    const phone = (form.parents_phone || '').replace(/\D/g, '')
    const patch = {
      case_number: form.case_number.trim(),
      Student_name: form.Student_name || null, student_dob: form.student_dob || null, 'grade level': form.grade || null,
      Language: form.Language || null, School_district: form.School_district || null, County: form.County || null,
      district_contact: form.district_contact || null, case_manager_name: form.case_manager_name || null, case_manager_email: form.case_manager_email || null, case_manager_phone: form.case_manager_phone || null,
      parents_name: form.parents_name || null, parents_phone: phone ? Number(phone) : null, parents_email: form.parents_email || null,
      home_address: form.home_address || null, evaluation_type: [...evalTypes, ...extraEvals].join(', ') || null, testing_materials: form.testing_materials || null,
      reason_for_referral: form.reason_for_referral || null, Report_Due_date: form.Report_Due_date || null, referral_source: form.referral_source.trim() || null, referral_source_contact: form.referral_source_contact.trim() || null,
      Status: form.Status || null,
    }
    const { error } = await supabase.from('Cases').update(patch).eq('id', c.id)
    if (error) setMsg({ kind: 'danger', text: error.message })
    else {
      setC(prev => ({ ...prev, ...patch }))   // reflect edits immediately
      setEditing(false)
      setMsg({ kind: 'success', text: 'Case updated.' })
      onChanged()
    }
    setBusy(false)
  }

  // Correct an evaluator's evaluation type (e.g. an assignment recorded as Educational that
  // was actually Speech). Changes only the label on the assignment — nothing is re-sent.
  const [editEvalId, setEditEvalId] = useState(null)
  const [adhocOpen, setAdhocOpen] = useState(null)   // { asgId, svcId } — ad-hoc editor row open under an assignment
  const caseServices = services.filter(s => s.case_id === c.id)
  const onAssignment = (s, a) => s.assignment_id === a.id && s.contractor_id === a.contractor_id
  const orphanServices = caseServices.filter(s => !assignments.some(a => onAssignment(s, a)))
  const caseInvoiceNo = id => invoices.find(i => i.id === id)?.invoice_number || ''
  async function saveEvalType(a, val) {
    setEditEvalId(null)
    if (!val || val === a.eval_type) return
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('Assignments').update({ eval_type: val }).eq('id', a.id)
    if (error) setMsg({ kind: 'danger', text: error.message })
    else setMsg({ kind: 'success', text: `${a.Contractors?.name || 'Evaluator'}: evaluation type changed from ${a.eval_type || '—'} to ${val}.` })
    onChanged(); setBusy(false)
  }

  // Record a report the evaluator sent outside the portal (email / mail). Stores the file(s)
  // under the same path the evaluator's own upload would use, and marks the assignment
  // Submitted as of the date the office received it — so it flows to Report Review and Payroll.
  const [recvId, setRecvId] = useState(null)
  const [recvDate, setRecvDate] = useState(todayISO())
  const [recvTesting, setRecvTesting] = useState('')
  const [recvFiles, setRecvFiles] = useState([])
  const [recvDrag, setRecvDrag] = useState(false)
  const addRecvFiles = list => {
    const ok = Array.from(list || []).filter(f => /\.(pdf|docx?)$/i.test(f.name))
    if (!ok.length) return
    setRecvFiles(prev => [...prev.filter(f => !ok.some(o => o.name === f.name)), ...ok])
  }
  function startRecordReport(a) {
    setRecvId(a.id); setRecvDate(todayISO()); setRecvTesting(a.testing_date ? String(a.testing_date).slice(0, 10) : ''); setRecvFiles([])
    setEditAsgId(null); setConfirmRemoveId(null); setMsg(null)
  }
  async function recordReport(a) {
    if (!recvDate) { setMsg({ kind: 'warn', text: 'Enter the date the report was received.' }); return }
    if (!recvTesting) { setMsg({ kind: 'warn', text: 'Enter the testing date — it is required for the invoice.' }); return }
    setBusy(true); setMsg(null)
    const existing = Array.isArray(a.report_files) ? a.report_files : (a.report_url ? [{ path: a.report_url, name: a.report_url.split('/').pop() }] : [])
    const uploaded = []
    for (const file of recvFiles) {
      const path = `${a.contractor_id}/${a.id}/${file.name}`
      const { error: upErr } = await supabase.storage.from('reports').upload(path, file, { upsert: true })
      if (upErr) { setMsg({ kind: 'danger', text: `Upload failed for ${file.name}: ${upErr.message}` }); setBusy(false); return }
      uploaded.push({ path, name: file.name, uploaded_at: new Date().toISOString(), recorded_by_office: true })
    }
    const merged = [...existing.filter(f => !uploaded.some(u => u.path === f.path)), ...uploaded]
    const receivedAt = new Date(`${recvDate}T12:00:00`).toISOString()   // noon local → stays on that calendar day
    const patch = {
      status: 'Submitted', submitted_at: receivedAt, testing_date: recvTesting,
      report_files: merged, report_url: merged.length ? merged[merged.length - 1].path : a.report_url || null,
      notes: [a.notes, `Report received by the office outside the portal on ${fmtDate(recvDate)}${uploaded.length ? '' : ' (no file attached)'}.`].filter(Boolean).join('\n'),
    }
    const { error } = await supabase.from('Assignments').update(patch).eq('id', a.id)
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }
    setRecvId(null)
    setMsg({ kind: 'success', text: `${a.Contractors?.name || 'Evaluator'} — ${a.eval_type || 'evaluation'}: report recorded as received ${fmtDate(recvDate)}${uploaded.length ? ` with ${uploaded.length} file${uploaded.length === 1 ? '' : 's'}` : ' (no file)'}. It now shows in Report Review and Payroll.` })
    onChanged(); setBusy(false)
  }

  function startEditTesting(a) {
    setEditTestingId(a.id)
    setTestingVal((testingOverride[a.id] ?? a.testing_date ?? '').slice(0, 10))
    setEditAsgId(null); setConfirmRemoveId(null); setMsg(null)
  }
  async function saveTestingDate(a) {
    setBusy(true); setMsg(null)
    const val = testingVal || null
    const { error } = await supabase.from('Assignments').update({ testing_date: val }).eq('id', a.id)
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }
    setTestingOverride(prev => ({ ...prev, [a.id]: val }))
    setEditTestingId(null)
    setMsg({ kind: 'success', text: `Testing date updated for ${a.Contractors?.name || a.eval_type || 'assignment'}.` })
    onChanged(); setBusy(false)
  }

  // Approve a submitted report straight from Case Detail. Mirrors QaQueue.saveReview('approved')
  // so it shows Approved in Report Review too: writes qa_reviews, creates the earning, and
  // completes the case + records the invoice once every report on the case is approved.
  const qaStatusOf = a => qaByAssignment?.get?.(a.id)?.qa_status
  async function approveReport(a) {
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('qa_reviews').upsert({
      assignment_id: a.id,
      ...Object.fromEntries(QA_CHECKS.map(([k]) => [k, true])),
      qa_status: 'approved',
      updated_at: new Date().toISOString(),
    })
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }

    // Create the contractor earning if it doesn't exist yet.
    if (!earnings.some(e => e.assignment_id === a.id) && a.contractor_id != null) {
      const amount = parseRate(a.Contractors?.current_rate)
      await supabase.from('contractor_earnings').insert({
        contractor_id: a.contractor_id, assignment_id: a.id, amount,
        billable_date: (a.submitted_at || new Date().toISOString()).slice(0, 10), status: 'pending',
      })
    }
    // If every submitted report on this case is now approved, complete it + record the invoice.
    const siblings = assignments.filter(x => x.case_id === c.id && x.contractor_id != null && x.submitted_at)
    const allApproved = siblings.every(x => x.id === a.id || qaStatusOf(x) === 'approved')
    let note = ''
    if (allApproved && siblings.length) {
      await supabase.from('Cases').update({ Status: 'Completed' }).eq('id', c.id)
      const res = await autoRecordInvoice({ id: c.id, ...(c || {}) }, siblings.length)
      if (res.created) note = ` Invoice ${res.invoice_number} ($${Number(res.amount).toLocaleString()}) recorded as Draft.`
      else if (res.skipped === 'already recorded') note = ` Invoice ${res.invoice_number} was already on file.`
    }
    setMsg({ kind: 'success', text: `Report approved for ${a.Contractors?.name || a.eval_type || 'this evaluation'} — now shows Approved in Report Review.${note}` })
    onChanged && onChanged(); setBusy(false)
  }

  async function deleteCase() {
    setBusy(true); setMsg(null)
    const snapshot = [...assignments]   // who was on the case, before it's gone
    const { error } = await supabase.rpc('admin_delete_case', { p_case_id: c.id })
    if (error) { setBusy(false); setMsg({ kind: 'danger', text: error.message }); setConfirmDelete(false); return }
    if (notifyOnDelete) await Promise.all(snapshot.map(a => notifyCancelled(a, 'case_deleted', c)))
    setBusy(false)
    onChanged()
    onBack()   // case is gone — return to the list
  }

  // Once an evaluation type is picked, only evaluators in that field are listed (tick "all fields" to override).
  const fieldFilterOn = !!newAsg.eval_type && !showAllFields && contractors.some(k => k.active !== false && fieldMatches(newAsg.eval_type, k.field))
  const filteredContractors = contractors.filter(k => k.active !== false)
    .filter(k => !fieldFilterOn || fieldMatches(newAsg.eval_type, k.field))
    .filter(k => `${k.name || ''} ${k.field || ''} ${k.language || ''} ${k.language_2 || ''} ${k.county || ''}`.toLowerCase().includes(contractorQuery.toLowerCase()))
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''))

  const recommendations = useMemo(() => {
    if (!newAsg.eval_type) return []
    const activeCounts = new Map()
    for (const a of allAssignments) {
      if (a.contractor_id == null || (a.status || '').toLowerCase() === 'submitted') continue
      activeCounts.set(a.contractor_id, (activeCounts.get(a.contractor_id) || 0) + 1)
    }
    // Only recommend contractors flagged active.
    return scoreContractors(contractors.filter(k => k.active !== false), activeCounts, newAsg.eval_type, c.Language, c.County, { rules: evalRules, district: c.School_district })
  }, [newAsg.eval_type, contractors, allAssignments, c, evalRules])

  async function assign() {
    if (!newAsg.contractor_id || !newAsg.eval_type) { setMsg({ kind: 'warn', text: 'Pick a contractor and evaluation type.' }); return }
    setBusy(true); setMsg(null)
    const { data: inserted, error } = await supabase.from('Assignments').insert({
      case_id: c.id,
      contractor_id: Number(newAsg.contractor_id),
      eval_type: newAsg.eval_type,
      report_due_date: newAsg.report_due_date || null,
      status: 'Assigned',
      acceptance_status: 'pending',
    }).select('id').single()
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }

    if ((c.Status || '').toLowerCase() === 'unassigned') {
      await supabase.from('Cases').update({ Status: 'Assigned' }).eq('id', c.id)
    }

    // Email the contractor. The assignment is already saved, so email trouble
    // is only a warning — never blocks the assignment.
    let note = { kind: 'success', text: 'Contractor assigned — notification emailed.' }
    try {
      const { data: em, error: emErr } = await supabase.functions.invoke('notify-assignment', { body: { assignment_id: inserted.id } })
      if (emErr || !em?.success) note = { kind: 'warn', text: `Contractor assigned, but the email notice couldn't be sent (${em?.error || emErr?.message || 'unknown error'}).` }
      else if (em.skipped_no_email) note = { kind: 'warn', text: 'Contractor assigned. No email is on file for this contractor, so no notice was sent.' }
      else note = { kind: 'success', text: `Contractor assigned — notification emailed to ${em.sent_to}.` }
    } catch (e) {
      note = { kind: 'warn', text: `Contractor assigned, but the email notice failed: ${e.message}` }
    }

    setMsg(note)
    setNewAsg({ contractor_id: '', eval_type: '', report_due_date: c.Report_Due_date || '' })
    onChanged()
    setBusy(false)
  }

  async function viewReport(path) {
    const { data, error } = await supabase.storage.from('reports').createSignedUrl(path, 300)
    if (!error && data?.signedUrl) window.open(data.signedUrl, '_blank')
  }

  async function viewReferral() {
    if (!c.referral_file_path) return
    const { data, error } = await supabase.storage.from('referrals').createSignedUrl(c.referral_file_path, 300)
    if (!error && data?.signedUrl) window.open(data.signedUrl, '_blank')
  }

  function startReassign(a) {
    setEditAsgId(a.id); setReassignTo(String(a.contractor_id ?? '')); setConfirmRemoveId(null); setMsg(null)
  }

  async function saveReassign(a) {
    if (!reassignTo) { setMsg({ kind: 'warn', text: 'Pick a contractor to reassign to.' }); return }
    if (String(reassignTo) === String(a.contractor_id)) { setEditAsgId(null); return }
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('Assignments').update({
      contractor_id: Number(reassignTo),
      acceptance_status: 'pending', accepted_at: null, declined_at: null, decline_reason: null,
      status: 'Assigned',
    }).eq('id', a.id)
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }
    // Notify the newly-assigned contractor (non-blocking)
    let text = 'Assignment reassigned.'
    try {
      const { data: em } = await supabase.functions.invoke('notify-assignment', { body: { assignment_id: a.id } })
      if (em?.success && em.sent_to) text = `Reassigned — notification emailed to ${em.sent_to}.`
      else if (em?.skipped_no_email) text = 'Reassigned. New contractor has no email on file, so no notice was sent.'
    } catch { /* email is best-effort */ }
    const old = await notifyCancelled(a, 'reassigned', c)
    if (old) text += ` The previous evaluator (${old}) was told it was reassigned.`
    setEditAsgId(null); setMsg({ kind: 'success', text }); onChanged(); setBusy(false)
  }

  async function removeAssignment(a) {
    setBusy(true); setMsg(null)
    const { error } = await supabase.rpc('admin_delete_assignment', { p_assignment_id: a.id })
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }
    const sent = await notifyCancelled(a, 'removed', c)
    setConfirmRemoveId(null); setMsg({ kind: 'success', text: `Assignment removed from this case.${sent ? ` Cancellation emailed to ${sent}.` : ''}` }); onChanged(); setBusy(false)
  }

  async function uploadReferral(file) {
    if (!file) return
    setBusy(true); setMsg(null)
    const path = `${c.id}/${file.name}`
    const { error: upErr } = await supabase.storage.from('referrals').upload(path, file, { upsert: true })
    if (upErr) { setMsg({ kind: 'danger', text: `Upload failed: ${upErr.message}` }); setBusy(false); return }
    const { error } = await supabase.from('Cases').update({ referral_file_path: path, referral_file_name: file.name }).eq('id', c.id)
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }
    setC(prev => ({ ...prev, referral_file_path: path, referral_file_name: file.name }))
    setMsg({ kind: 'success', text: 'Referral form saved.' })
    onChanged()
    setBusy(false)
  }

  return (
    <>
      <div style={{ marginBottom: 10 }}>
        <button className="btn btn-ghost btn-sm" onClick={onBack}>← Back to Cases</button>
      </div>
      {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}

      {confirmDelete && (
        <div className="alert alert-danger" style={{ flexDirection: 'column', gap: 8 }}>
          <div><strong>⚠️ Delete case {c.case_number || c.id}?</strong> This permanently removes the case and its {assignments.length} assignment{assignments.length === 1 ? '' : 's'} (plus any reviews, earnings, and invoices for it). This cannot be undone.</div>
          {assignments.some(a => a.contractor_id && !a.submitted_at && (a.status || '').toLowerCase() !== 'submitted' && (a.acceptance_status || '').toLowerCase() !== 'declined') && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 400 }}>
              <input type="checkbox" checked={notifyOnDelete} onChange={e => setNotifyOnDelete(e.target.checked)} style={{ width: 'auto' }} />
              Email the assigned evaluators that the case is cancelled (untick for a duplicate or test case)
            </label>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-danger btn-sm" disabled={busy} onClick={deleteCase}>Yes, delete permanently</button>
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setConfirmDelete(false)}>Cancel</button>
          </div>
        </div>
      )}

      {editing ? (
        <div className="card" style={{ marginBottom: 14, border: '2px solid var(--accent)' }}>
          <div className="sec-head">
            <h3>✏️ Editing Case {c.case_number || c.id}</h3>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn btn-primary btn-sm" disabled={busy} onClick={saveEdit}>💾 Save Changes</button>
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setEditing(false); setMsg(null) }}>Cancel</button>
            </div>
          </div>
          <div className="form-row-3">
            <div className="form-group"><label>Case # *</label><input value={form.case_number} onChange={e => setF('case_number', e.target.value)} /></div>
            <div className="form-group"><label>Student Name *</label><input value={form.Student_name} onChange={e => setF('Student_name', e.target.value)} /></div>
            <div className="form-group"><label>Status</label>
              <select value={form.Status} onChange={e => setF('Status', e.target.value)}>
                {!CASE_STATUSES.includes(form.Status) && form.Status && <option value={form.Status}>{form.Status}</option>}
                {CASE_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
          </div>
          <div className="form-row-3">
            <div className="form-group"><label>Date of Birth</label><input type="date" value={form.student_dob} onChange={e => setF('student_dob', e.target.value)} /></div>
            <div className="form-group"><label>Grade</label>
              <select value={form.grade} onChange={e => setF('grade', e.target.value)}>
                <option value="">Select…</option>
                {GRADES.map(g => <option key={g} value={g}>{g}</option>)}
              </select>
            </div>
            <div className="form-group"><label>Language(s)</label><input value={form.Language} onChange={e => setF('Language', e.target.value)} onBlur={e => setF('Language', cleanLanguage(e.target.value))} /></div>
          </div>
          <div className="form-row">
            <div className="form-group"><label>District *</label><input value={form.School_district} onChange={e => setF('School_district', e.target.value)} onBlur={e => setF('School_district', cleanDistrict(e.target.value))} /></div>
            <div className="form-group"><label>County</label><input value={form.County} onChange={e => setF('County', e.target.value)} /></div>
          </div>
          <div className="form-row-3">
            <div className="form-group"><label>District Contact</label><input value={form.district_contact} onChange={e => setF('district_contact', e.target.value)} /></div>
            <div className="form-group"><label>Case Manager</label><input value={form.case_manager_name} onChange={e => setF('case_manager_name', e.target.value)} /></div>
            <div className="form-group"><label>Case Manager Email</label><input value={form.case_manager_email} onChange={e => setF('case_manager_email', e.target.value)} /></div>
            <div className="form-group"><label>Case Manager Phone</label><input value={form.case_manager_phone} onChange={e => setF('case_manager_phone', e.target.value)} /></div>
          </div>
          <div className="form-row">
            <div className="form-group"><label>Parent / Guardian</label><input value={form.parents_name} onChange={e => setF('parents_name', e.target.value)} /></div>
            <div className="form-group"><label>Parent Phone</label><input value={form.parents_phone} onChange={e => setF('parents_phone', e.target.value)} /></div>
          </div>
          <div className="form-row">
            <div className="form-group"><label>Parent Email</label><input value={form.parents_email} onChange={e => setF('parents_email', e.target.value)} /></div>
            <div className="form-group"><label>Home Address</label><input value={form.home_address} onChange={e => setF('home_address', e.target.value)} /></div>
          </div>
          <div className="form-row">
            <div className="form-group"><label>Evaluation Type(s)</label>
              <div className="check-group" style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                {EVAL_TYPES.map(t => (
                  <label key={t} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                    <input type="checkbox" checked={evalTypes.includes(t)}
                      onChange={e => setEvalTypes(p => e.target.checked ? [...p, t] : p.filter(x => x !== t))} /> {t}
                  </label>
                ))}
              </div>
              {extraEvals.length > 0 && (
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>Also on file: {extraEvals.join(', ')}</div>
              )}
            </div>
            <div className="form-group"><label>Report Due Date</label><input type="date" value={form.Report_Due_date} onChange={e => setF('Report_Due_date', e.target.value)} /></div>
          </div>
          <div className="form-group"><label>Testing Materials</label><textarea rows={2} value={form.testing_materials} onChange={e => setF('testing_materials', e.target.value)} /></div>
          <div className="form-group"><label>Reason for Referral</label><textarea rows={2} value={form.reason_for_referral} onChange={e => setF('reason_for_referral', e.target.value)} /></div>
          <div className="form-row">
            <div className="form-group"><label>Referral Source</label><input value={form.referral_source} onChange={e => setF('referral_source', e.target.value)} /></div>
            <div className="form-group"><label>Referral Source Contact Info</label><input value={form.referral_source_contact} placeholder="Phone and/or email" onChange={e => setF('referral_source_contact', e.target.value)} /></div>
          </div>
        </div>
      ) : (
        <div className="card" style={{ marginBottom: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, alignItems: 'flex-start' }}>
            <h2 style={{ fontSize: 17, fontWeight: 800 }}>Case {c.case_number || c.id} — {c.Student_name || 'Student'}</h2>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              {(() => { const lbl = caseStatusLabel(c, assignments); return <span className={`badge-s ${caseStatusCls(lbl)}`}>{lbl}</span> })()}
              <button className="btn btn-secondary btn-sm" onClick={startEdit}>✏️ Edit</button>
              {assignments.some(a => a.contractor_id != null && (a.status || '').toLowerCase() === 'submitted') &&
                <button className="btn btn-secondary btn-sm" onClick={downloadCaseInvoice} title="Download the district invoice for this case">⬇ Invoice</button>}
              {c.sent_to_district_at
                ? <button className="btn btn-ghost btn-sm" disabled={busy} onClick={markSent} title="Reopen — mark this case not complete">↩ Reopen case</button>
                : <button className="btn btn-primary btn-sm" disabled={busy} onClick={markSent} title="Mark this case fully complete — removes it from all due/overdue lists (use for finished or legacy cases even if reports weren't uploaded)">✅ Mark case complete</button>}
              <button className="btn btn-danger-outline btn-sm" onClick={() => { setConfirmDelete(true); setMsg(null) }}>🗑 Delete</button>
            </div>
          </div>
          <div className="meta-grid" style={{ marginTop: 14 }}>
            <Meta k="District" v={c.School_district} />
            <Meta k="County" v={c.County} />
            <Meta k="Referral Recorded" v={c.created_date ? fmtDate(c.created_date) : null} />
            <Meta k="Report Due" v={fmtDate(c.Report_Due_date)} style={dueColor(c.Report_Due_date)} />
            {c.sent_to_district_at && <Meta k="Date Sent to District" v={fmtDate(c.sent_to_district_at)} style={{ color: 'var(--green)' }} />}
            <Meta k="Language" v={c.Language} />
            <Meta k="Grade" v={c['grade level']} />
            <Meta k="DOB" v={c.student_dob ? `${fmtDate(c.student_dob)} (age ${ageOn(c.student_dob)})` : null} />
            <Meta k="Eval Types Requested" v={c.evaluation_type} />
            <Meta k="Case Manager" v={c.case_manager_name} />
            <Meta k="Case Mgr Phone" v={c.case_manager_phone} />
            <Meta k="Referral Source" v={c.referral_source} />
            <Meta k="Referral Source Contact" v={c.referral_source_contact} />
          </div>
          {gradeAgeWarning(c['grade level'], c.student_dob) && <div className="alert alert-warn" style={{ marginTop: 12, marginBottom: 0 }}>⚠️ {gradeAgeWarning(c['grade level'], c.student_dob)}</div>}
          {(() => {
            // Preschool testing: the BDI (Battelle Developmental Inventory) is only for children under 5.
            const now = ageOn(c.student_dob)
            if (now == null || now >= 5) return null
            const b = new Date(String(c.student_dob).slice(0, 10) + 'T00:00:00')
            const fifth = new Date(b.getFullYear() + 5, b.getMonth(), b.getDate())
            const fifthISO = `${fifth.getFullYear()}-${String(fifth.getMonth() + 1).padStart(2, '0')}-${String(fifth.getDate()).padStart(2, '0')}`
            const due = c.Report_Due_date ? String(c.Report_Due_date).slice(0, 10) : null
            const beforeDue = due && fifthISO <= due
            return (
              <div className={`alert ${beforeDue ? 'alert-warn' : 'alert-info'}`} style={{ marginTop: 12, marginBottom: 0 }}>
                🧒 Preschool child — turns 5 on <strong>{fmtDate(fifthISO)}</strong>.{' '}
                {beforeDue
                  ? <>That’s on or before the report due date ({fmtDate(due)}): if testing happens after the 5th birthday the <strong>BDI can’t be used</strong> — let the evaluator know.</>
                  : <>The BDI can be used if testing is done before then.</>}
              </div>
            )
          })()}
          <div className="alert alert-info" style={{ marginTop: 14, marginBottom: 0, alignItems: 'center', flexWrap: 'wrap' }}>
            📎 <span style={{ flex: 1, minWidth: 200 }}>
              {c.referral_file_path
                ? <>Original referral form: <span className="tbl-link" onClick={viewReferral}>{c.referral_file_name || 'View'}</span> — open it to proofread the details above.</>
                : <>No referral form on file for this case.</>}
            </span>
            <label className="btn btn-secondary btn-sm" style={{ cursor: 'pointer', margin: 0 }}>
              {busy ? 'Uploading…' : (c.referral_file_path ? '↻ Replace' : '⬆ Upload referral form')}
              <input type="file" accept=".pdf,.doc,.docx" style={{ display: 'none' }} disabled={busy} onChange={e => uploadReferral(e.target.files[0])} />
            </label>
          </div>
        </div>
      )}

      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="card">
            <div className="card-title">Assignments on this Case</div>
            <div className="tbl-wrap">
              <table>
                <thead><tr><th>Contractor</th><th>Eval Type</th><th title="Translation, interpreting or other work on top of the evaluation">🧩 Ad-hoc Services</th><th>Accepted?</th><th>Due</th><th>Testing</th><th>Status</th><th>Report</th><th>Approve</th><th></th></tr></thead>
                <tbody>
                  {assignments.length === 0 && <tr><td colSpan={10} style={{ color: '#888' }}>No contractors assigned yet.</td></tr>}
                  {assignments.map(a => (
                    <Fragment key={a.id}>
                      <tr>
                        <td>{a.Contractors?.name || '—'}</td>
                        <td>{editEvalId === a.id ? (
                          <select autoFocus defaultValue={a.eval_type || ''} disabled={busy}
                            onChange={e => saveEvalType(a, e.target.value)} onBlur={() => setEditEvalId(null)}
                            onKeyDown={e => { if (e.key === 'Escape') setEditEvalId(null) }}
                            style={{ padding: '2px 4px', fontSize: 12 }}>
                            {!a.eval_type && <option value="">—</option>}
                            {EVAL_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                            {a.eval_type && !EVAL_TYPES.includes(a.eval_type) && <option value={a.eval_type}>{a.eval_type}</option>}
                          </select>
                        ) : (
                          <span className="tbl-link" title="Click to change this evaluator's evaluation type" onClick={() => setEditEvalId(a.id)}>{a.eval_type || '—'}</span>
                        )}</td>
                        <td style={{ minWidth: 120 }}>
                          {caseServices.filter(s => onAssignment(s, a)).map(s => (
                            <AdhocChip key={s.id} s={s} active={adhocOpen?.svcId === s.id}
                              onClick={() => { setAdhocOpen(adhocOpen?.svcId === s.id ? null : { asgId: a.id, svcId: s.id }); setMsg(null) }} />
                          ))}
                          {a.contractor_id != null && (
                            <span className="tbl-link" style={{ fontSize: 12, whiteSpace: 'nowrap' }} title="Add translation, interpreting or another service for this evaluator"
                              onClick={() => { setAdhocOpen(adhocOpen?.asgId === a.id && !adhocOpen?.svcId ? null : { asgId: a.id, svcId: null }); setMsg(null) }}>+ Add</span>
                          )}
                        </td>
                        <td><AcceptBadge a={a} /></td>
                        <td style={dueColor(a.report_due_date)}>{fmtDate(a.report_due_date)}</td>
                        <td>{editTestingId === a.id ? (
                          <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center', whiteSpace: 'nowrap' }}>
                            <input type="date" value={testingVal} onChange={e => setTestingVal(e.target.value)} style={{ padding: '3px 5px', fontSize: 12 }} />
                            <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => saveTestingDate(a)}>Save</button>
                            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setEditTestingId(null)}>✕</button>
                          </span>
                        ) : (
                          <span className="tbl-link" title="Click to edit the testing date" onClick={() => startEditTesting(a)}>
                            {(() => { const d = testingOverride[a.id] ?? a.testing_date; return d ? fmtDate(d) : <span style={{ color: 'var(--muted)' }}>— set</span> })()}
                          </span>
                        )}</td>
                        <td><Badge status={a.status} /></td>
                        <td>{(() => {
                          const files = Array.isArray(a.report_files) && a.report_files.length
                            ? a.report_files
                            : (a.report_url ? [{ path: a.report_url, name: a.report_url.split('/').pop() }] : [])
                          const recd = a.submitted_at
                            ? <div style={{ fontSize: 11, color: 'var(--muted)', whiteSpace: 'nowrap' }} title="Date this evaluator's report was received">Rec'd {fmtDate(receivedISO(a.submitted_at))}</div>
                            : null
                          const recordBtn = a.contractor_id != null && (!a.submitted_at || !files.length)
                            ? <button className="btn btn-ghost btn-sm" disabled={busy} style={{ marginTop: files.length || recd ? 4 : 0 }}
                                title="Record a report the evaluator sent by email or mail — marks it Submitted and attaches the file"
                                onClick={() => startRecordReport(a)}>📥 {a.submitted_at ? 'Attach report' : 'Record report'}</button>
                            : null
                          if (!files.length) return <>{recd}{recordBtn}{!recd && !recordBtn && '—'}</>
                          return <>
                            {files.map((f, i) => (
                              <div key={f.path || i}><span className="tbl-link" onClick={() => viewReport(f.path)}>📄 {files.length > 1 ? (f.name || f.path.split('/').pop()) : 'View'}</span></div>
                            ))}
                            {recd}
                            {recordBtn}
                          </>
                        })()}</td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          {qaStatusOf(a) === 'approved'
                            ? <span className="badge-s s-completed">✓ Approved</span>
                            : a.submitted_at
                              ? <button className="btn btn-primary btn-sm" disabled={busy} title="Approve this report — marks it Approved in Report Review too" onClick={() => approveReport(a)}>✓ Approve</button>
                              : <span style={{ color: 'var(--muted)', fontSize: 12 }}>—</span>}
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <button className="btn btn-ghost btn-sm" title="Reassign to a different contractor" disabled={busy} onClick={() => startReassign(a)}>✏️</button>{' '}
                          <button className="btn btn-danger-outline btn-sm" title="Remove this assignment" disabled={busy} onClick={() => { setConfirmRemoveId(a.id); setEditAsgId(null); setMsg(null) }}>🗑</button>
                        </td>
                      </tr>
                      {adhocOpen?.asgId === a.id && (
                        <tr>
                          <td colSpan={10} style={{ background: 'var(--accent-light)' }}>
                            <AdhocEditor key={adhocOpen.svcId || `new-${a.id}`} assignment={a} contractorName={a.Contractors?.name}
                              svc={adhocOpen.svcId ? caseServices.find(s => s.id === adhocOpen.svcId) : null}
                              invoiceNumber={adhocOpen.svcId ? caseInvoiceNo(caseServices.find(s => s.id === adhocOpen.svcId)?.invoice_id) : ''}
                              onSaved={t => { setMsg({ kind: 'success', text: t }); setAdhocOpen(null); onChanged() }} onClose={() => setAdhocOpen(null)} />
                          </td>
                        </tr>
                      )}
                      {recvId === a.id && (
                        <tr>
                          <td colSpan={10} style={{ background: '#fffbeb' }}>
                            <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>📥 Record a report received outside the portal — {a.Contractors?.name} · {a.eval_type || 'evaluation'}</div>
                            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
                              <label style={{ fontSize: 12, color: '#555' }}>Date received *<br />
                                <input type="date" value={recvDate} onChange={e => setRecvDate(e.target.value)} style={{ padding: '4px 6px', fontSize: 13, border: '1px solid var(--border)', borderRadius: 5 }} /></label>
                              <label style={{ fontSize: 12, color: '#555' }}>Testing date *<br />
                                <input type="date" value={recvTesting} onChange={e => setRecvTesting(e.target.value)} style={{ padding: '4px 6px', fontSize: 13, border: '1px solid var(--border)', borderRadius: 5 }} /></label>
                              <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => recordReport(a)}>{busy ? 'Saving…' : '✓ Mark as submitted'}</button>
                              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setRecvId(null)}>Cancel</button>
                            </div>
                            <label className="upload-zone"
                              style={{ display: 'block', marginTop: 10, padding: 14, borderColor: recvDrag ? 'var(--accent)' : undefined, background: recvDrag ? 'var(--accent-light)' : undefined }}
                              onDragEnter={e => { e.preventDefault(); e.stopPropagation(); setRecvDrag(true) }}
                              onDragOver={e => { e.preventDefault(); e.stopPropagation(); setRecvDrag(true) }}
                              onDragLeave={e => { e.preventDefault(); e.stopPropagation(); setRecvDrag(false) }}
                              onDrop={e => { e.preventDefault(); e.stopPropagation(); setRecvDrag(false); addRecvFiles(e.dataTransfer?.files) }}>
                              <div style={{ pointerEvents: 'none' }}>
                                <strong>{recvDrag ? 'Drop the report here' : 'Drag & drop the report here, or click to choose'}</strong>
                                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>PDF or Word (.doc/.docx) · several files at once is fine · optional</div>
                              </div>
                              <input type="file" multiple accept=".pdf,.doc,.docx" style={{ display: 'none' }}
                                onChange={e => { addRecvFiles(e.target.files); e.target.value = '' }} />
                            </label>
                            {recvFiles.length > 0 && (
                              <div style={{ marginTop: 6, fontSize: 12 }}>
                                {recvFiles.map(f => (
                                  <span key={f.name} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: '#fff', border: '1px solid var(--border)', borderRadius: 999, padding: '2px 10px', marginRight: 6, marginBottom: 4 }}>
                                    📄 {f.name}
                                    <span style={{ cursor: 'pointer', color: 'var(--red)' }} title="Remove" onClick={() => setRecvFiles(prev => prev.filter(x => x.name !== f.name))}>✕</span>
                                  </span>
                                ))}
                              </div>
                            )}
                            <div style={{ fontSize: 11, color: '#777', marginTop: 6 }}>
                              The evaluator sees the file in their portal too. The received date sets which payroll month this evaluation falls in.
                            </div>
                          </td>
                        </tr>
                      )}
                      {editAsgId === a.id && (
                        <tr>
                          <td colSpan={10} style={{ background: 'var(--accent-light)' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <strong style={{ fontSize: 13 }}>Reassign {a.eval_type || 'evaluation'} to:</strong>
                              <select value={reassignTo} onChange={e => setReassignTo(e.target.value)} style={{ padding: '6px 10px', minWidth: 240 }}>
                                <option value="">Select contractor…</option>
                                {contractors.filter(k => k.active !== false).map(k => (
                                  <option key={k.identifier} value={k.identifier}>
                                    {k.name}{[k.field, [k.language, k.language_2].filter(Boolean).join('/')].filter(Boolean).length ? ` — ${[k.field, [k.language, k.language_2].filter(Boolean).join('/')].filter(Boolean).join(' · ')}` : ''}
                                  </option>
                                ))}
                              </select>
                              <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => saveReassign(a)}>Save & notify</button>
                              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setEditAsgId(null)}>Cancel</button>
                              <span style={{ fontSize: 12, color: 'var(--muted)' }}>Resets acceptance to “Awaiting” and emails the new contractor.</span>
                            </div>
                          </td>
                        </tr>
                      )}
                      {confirmRemoveId === a.id && (
                        <tr>
                          <td colSpan={10} style={{ background: 'var(--red-bg)' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <span style={{ fontSize: 13, color: 'var(--red)' }}>Remove <strong>{a.eval_type || 'this evaluation'}</strong>{a.Contractors?.name ? ` — ${a.Contractors.name}` : ''} from this case? This deletes just this assignment (and its review/earning), not the case{a.submitted_at || (a.status || '').toLowerCase() === 'submitted' ? '' : ', and emails the evaluator that it’s cancelled'}.</span>
                              <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => removeAssignment(a)}>Yes, remove</button>
                              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setConfirmRemoveId(null)}>Cancel</button>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                  {orphanServices.length > 0 && (
                    <tr>
                      <td colSpan={10} style={{ fontSize: 12 }}>
                        <span style={{ color: "#666", marginRight: 6 }}>Ad-hoc services from evaluators no longer on this case (or reassigned):</span>
                        {orphanServices.map(s => <AdhocChip key={s.id} s={s} active={adhocOpen?.svcId === s.id} onClick={() => setAdhocOpen(adhocOpen?.svcId === s.id ? null : { asgId: 'orphan', svcId: s.id })} />)}
                        {adhocOpen?.asgId === 'orphan' && (() => {
                          const s = orphanServices.find(x => x.id === adhocOpen.svcId)
                          return s ? <div style={{ marginTop: 8, padding: 10, background: 'var(--accent-light)', borderRadius: 6 }}>
                            <AdhocEditor key={s.id} svc={s} contractorName={contractors.find(k => k.identifier === s.contractor_id)?.name} invoiceNumber={caseInvoiceNo(s.invoice_id)}
                              onSaved={t => { setMsg({ kind: 'success', text: t }); setAdhocOpen(null); onChanged() }} onClose={() => setAdhocOpen(null)} />
                          </div> : null
                        })()}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {!editing && (
            <div className="card">
              <div className="card-title">👪 Parent / Guardian</div>
              <div className="meta-grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
                <Meta k="Name" v={c.parents_name} />
                <Meta k="Phone" v={c.parents_phone ? String(c.parents_phone) : null} />
                <Meta k="Email" v={c.parents_email} />
                <Meta k="Address" v={c.home_address} />
              </div>
            </div>
          )}

          {!editing && (
            <div className="card">
              <div className="card-title">🧪 Testing Materials / Referral Reason</div>
              <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{c.testing_materials || '—'}</div>
              {c.reason_for_referral && <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', marginTop: 8, color: '#555' }}>{c.reason_for_referral}</div>}
            </div>
          )}
        </div>

        <div className="card" style={{ border: '2px solid var(--accent)' }}>
          <div className="card-title">👤 Assign a Contractor</div>
          <div className="form-row">
            <div className="form-group">
              <label>Evaluation Type</label>
              <select value={newAsg.eval_type} onChange={e => {
                const t = e.target.value
                setNewAsg(p => {
                  // Clear a picked contractor who isn't in the newly chosen field.
                  const k = contractors.find(x => String(x.identifier) === String(p.contractor_id))
                  return { ...p, eval_type: t, contractor_id: k && t && !showAllFields && !fieldMatches(t, k.field) ? '' : p.contractor_id }
                })
              }}>
                <option value="">Select…</option>
                {EVAL_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
            <div className="form-group">
              <label>Report Due Date</label>
              <input type="date" value={newAsg.report_due_date || ''} onChange={e => setNewAsg(p => ({ ...p, report_due_date: e.target.value }))} />
            </div>
          </div>
          <div className="form-group">
            <label>Filter Contractors ({filteredContractors.length}{fieldFilterOn ? ` ${newAsg.eval_type} evaluators` : ''})</label>
            <input placeholder="🔍 Name, language, county…" value={contractorQuery} onChange={e => setContractorQuery(e.target.value)} />
            <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#777', marginTop: 4, fontWeight: 400 }}>
              <input type="checkbox" checked={showAllFields} onChange={e => setShowAllFields(e.target.checked)} style={{ width: 'auto' }} />
              Show contractors from every field
            </label>
          </div>
          <div className="form-group">
            <label>Contractor</label>
            <select value={newAsg.contractor_id} onChange={e => setNewAsg(p => ({ ...p, contractor_id: e.target.value }))}>
              <option value="">Select contractor…</option>
              {filteredContractors.map(k => (
                <option key={k.identifier} value={k.identifier}>{contractorOptLabel(k, evalRules, c.School_district)}</option>
              ))}
            </select>
          </div>
          <button className="btn btn-primary" disabled={busy} onClick={assign}>Assign Contractor</button>

          {newAsg.eval_type && (
            <div style={{ marginTop: 14, borderTop: '1px solid #e5e7eb', paddingTop: 12 }}>
              <div className="card-title" style={{ marginBottom: 8 }}>⭐ Recommended for {newAsg.eval_type}{c.Language ? ` · ${c.Language}` : ''}{c.County ? ` · ${c.County}` : ''}</div>
              {recommendations.length === 0 && <NoLanguageMatch language={c.Language} evalLabel={newAsg.eval_type} />}
              <div style={{ maxHeight: 360, overflowY: 'auto' }}>
              {recommendations.map(r => (
                <div key={r.contractor.identifier}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 5, cursor: 'pointer', background: String(newAsg.contractor_id) === String(r.contractor.identifier) ? 'var(--accent-light)' : 'transparent' }}
                  onClick={() => setNewAsg(p => ({ ...p, contractor_id: String(r.contractor.identifier) }))}>
                  <span className={`badge-s ${r.tier === 'Best' ? 's-completed' : 's-scheduled'}`}>{r.tier} · {r.score}</span>
                  <div style={{ flex: 1, fontSize: 13 }}>
                    <strong>{r.contractor.name}</strong>
                    <span style={{ color: '#888' }}> — {[r.contractor.field, [r.contractor.language, r.contractor.language_2].filter(Boolean).join('/'), r.contractor.county].filter(Boolean).join(' · ')}</span>
                    {r.reasons?.map((t, i) => <div key={i} style={{ fontSize: 11.5, color: '#7a5c00' }}>★ {t}</div>)}
                  </div>
                  <span style={{ fontSize: 11, color: '#888' }}>{r.activeCaseCount} open</span>
                </div>
              ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  )
}

// Office knowledge about individual evaluators that the recommendation lists apply:
// "don't use for <district>", "prefer (try them out)", or a note shown next to their name.
const RULE_KINDS = { avoid_district: 'Don’t use for district', prefer: 'Prefer (+10)', travels: 'Travels anywhere (full distance credit)', note: 'Note only' }
function EvaluatorRules({ contractors, rules, onChanged }) {
  const [open, setOpen] = useState(false)
  const [f, setF] = useState({ contractor_id: '', kind: 'avoid_district', district: '', note: '' })
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const nameOf = id => contractors.find(k => String(k.identifier) === String(id))?.name || `#${id}`
  const sorted = useMemo(() => [...contractors].filter(k => k.name).sort((a, b) => a.name.localeCompare(b.name)), [contractors])

  async function add() {
    if (!f.contractor_id) { setMsg({ kind: 'warn', text: 'Pick an evaluator.' }); return }
    if (f.kind === 'avoid_district' && !f.district.trim()) { setMsg({ kind: 'warn', text: 'Enter the district.' }); return }
    if (f.kind !== 'avoid_district' && !f.note.trim()) { setMsg({ kind: 'warn', text: 'Add a short note explaining it.' }); return }
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('evaluator_rules').insert({
      contractor_id: Number(f.contractor_id), kind: f.kind,
      district: f.kind === 'avoid_district' ? cleanDistrict(f.district) : null,
      note: f.note.trim() || null,
    })
    setBusy(false)
    if (error) { setMsg({ kind: 'danger', text: error.message }); return }
    setF({ contractor_id: '', kind: 'avoid_district', district: '', note: '' })
    setMsg({ kind: 'success', text: 'Rule added — the evaluator pickers use it right away.' })
    onChanged()
  }
  async function remove(r) {
    if (!window.confirm(`Remove this rule for ${nameOf(r.contractor_id)}?`)) return
    const { error } = await supabase.from('evaluator_rules').delete().eq('id', r.id)
    if (error) setMsg({ kind: 'danger', text: error.message }); else onChanged()
  }

  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }} onClick={() => setOpen(o => !o)}>
        <span>★ Evaluator rules ({rules.length}) <span style={{ fontWeight: 400, fontSize: 12, color: 'var(--muted)' }}>— office preferences the recommendations follow</span></span>
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{open ? '▲ Hide' : '▼ Show'}</span>
      </div>
      {open && (
        <>
          {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}
          <div className="tbl-wrap" style={{ marginBottom: 10 }}>
            <table>
              <thead><tr><th>Evaluator</th><th>Rule</th><th>Note</th><th></th></tr></thead>
              <tbody>
                {rules.length === 0 && <tr><td colSpan={4} style={{ color: '#888' }}>No rules yet.</td></tr>}
                {rules.map(r => (
                  <tr key={r.id}>
                    <td style={{ whiteSpace: 'nowrap' }}>{nameOf(r.contractor_id)}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{r.kind === 'avoid_district' ? `Don’t use for ${r.district}` : RULE_KINDS[r.kind] || r.kind}</td>
                    <td style={{ fontSize: 12.5 }}>{r.note || '—'}</td>
                    <td><button className="btn btn-ghost btn-sm" title="Remove rule" onClick={() => remove(r)}>🗑</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div className="form-group" style={{ margin: 0, minWidth: 200 }}><label>Evaluator</label>
              <select value={f.contractor_id} onChange={e => setF(p => ({ ...p, contractor_id: e.target.value }))}>
                <option value="">Select…</option>
                {sorted.map(k => <option key={k.identifier} value={k.identifier}>{k.name}{k.field ? ` — ${k.field}` : ''}</option>)}
              </select>
            </div>
            <div className="form-group" style={{ margin: 0 }}><label>Rule</label>
              <select value={f.kind} onChange={e => setF(p => ({ ...p, kind: e.target.value }))}>
                {Object.entries(RULE_KINDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </div>
            {f.kind === 'avoid_district' && (
              <div className="form-group" style={{ margin: 0 }}><label>District</label>
                <input value={f.district} placeholder="e.g. Woodbridge" onChange={e => setF(p => ({ ...p, district: e.target.value }))} />
              </div>
            )}
            <div className="form-group" style={{ margin: 0, flex: 1, minWidth: 220 }}><label>Why (shown to whoever assigns)</label>
              <input value={f.note} placeholder="e.g. bad experience with this district" onChange={e => setF(p => ({ ...p, note: e.target.value }))} />
            </div>
            <button className="btn btn-primary btn-sm" disabled={busy} onClick={add}>+ Add rule</button>
          </div>
        </>
      )}
    </div>
  )
}

// ── One contractor's history: every case they've had, what they earned and what's been paid ──
function ContractorHistory({ contractor: k, assignments, earnings = [], services = [], onBack, onOpenCase }) {
  const [year, setYear] = useState('')
  const earningByAsg = useMemo(() => new Map(earnings.map(e => [e.assignment_id, e])), [earnings])
  const rows = useMemo(() => assignments
    .filter(a => a.contractor_id === k.identifier)
    .map(a => {
      const e = earningByAsg.get(a.id)
      const submitted = a.submitted_at ? receivedISO(a.submitted_at) : ''
      const declined = (a.acceptance_status || '').toLowerCase() === 'declined'
      const status = declined ? 'Declined' : submitted ? 'Submitted' : (a.acceptance_status || '').toLowerCase() === 'accepted' ? 'Accepted' : (a.status || 'Assigned')
      // Recorded earning if there is one; a submitted report without one is estimated at the current rate.
      const amount = e ? Number(e.amount || 0) : (submitted ? parseRate(k.current_rate) : null)
      const when = submitted || (a.report_due_date ? String(a.report_due_date).slice(0, 10) : '') || (a.Cases?.Report_Due_date ? String(a.Cases.Report_Due_date).slice(0, 10) : '')
      return {
        id: a.id, case_id: a.case_id, case_number: a.Cases?.case_number || '', student: a.Cases?.Student_name || '',
        district: a.Cases?.School_district || '', language: a.Cases?.Language || '', evalType: a.eval_type || '—',
        status, due: a.report_due_date ? String(a.report_due_date).slice(0, 10) : '', submitted, amount,
        estimated: !e && amount != null, paid: a.paid_date ? String(a.paid_date).slice(0, 10) : '', note: e?.note || '',
        year: when ? when.slice(0, 4) : '',
      }
    })
    .concat(services.filter(s => s.contractor_id === k.identifier).map(s => {
      const a = assignments.find(x => x.case_id === s.case_id)
      const done = s.status === 'completed' ? receivedISO(s.completed_at) : ''
      const when = done || String(s.created_at || '').slice(0, 10)
      return {
        id: `s${s.id}`, case_id: s.case_id, case_number: a?.Cases?.case_number || '', student: a?.Cases?.Student_name || '',
        district: a?.Cases?.School_district || '', language: a?.Cases?.Language || '', evalType: `${adhocLabel(s)} (ad-hoc)`,
        status: (ADHOC_STATUS[s.status] || [s.status])[0], due: '', submitted: done, amount: ['completed', 'accepted', 'awaiting_evaluator', 'awaiting_office'].includes(s.status) ? Number(s.rate || 0) : null,
        estimated: s.status !== 'completed' && !ADHOC_CLOSED.includes(s.status), paid: s.paid_date ? String(s.paid_date).slice(0, 10) : '', note: '',
        year: when ? when.slice(0, 4) : '',
      }
    }))
    .sort((x, y) => (y.case_number || '').localeCompare(x.case_number || '') || x.evalType.localeCompare(y.evalType)),
  [assignments, earningByAsg, k, services])
  const years = [...new Set(rows.map(r => r.year).filter(Boolean))].sort().reverse()
  const shown = year ? rows.filter(r => r.year === year) : rows
  const done = shown.filter(r => r.submitted)   // submitted reports and done ad-hoc services
  const earned = done.reduce((n, r) => n + (r.amount || 0), 0)
  const paid = done.filter(r => r.paid).reduce((n, r) => n + (r.amount || 0), 0)
  const open = shown.filter(r => !r.submitted && !['Declined', 'Not approved', 'Cancelled'].includes(r.status)).length
  const caseCount = new Set(shown.map(r => r.case_id)).size
  const money = v => `$${Number(v || 0).toLocaleString()}`
  const statusCls = st => (st === 'Submitted' || st === 'Done') ? 's-submitted' : ['Declined', 'Not approved', 'Cancelled'].includes(st) ? 's-overdue' : st === 'Accepted' ? 's-scheduled' : 's-assigned'
  return (
    <div className="card">
      <div className="sec-head">
        <h3>📁 {k.name} — case history</h3>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <select value={year} onChange={e => setYear(e.target.value)} title="Show one year only">
            <option value="">All years</option>
            {years.map(y => <option key={y} value={y}>{y}</option>)}
          </select>
          <button className="btn btn-ghost btn-sm" onClick={onBack}>← Back to contractors</button>
        </div>
      </div>
      <div style={{ fontSize: 13, color: '#555', marginBottom: 12, display: 'flex', flexWrap: 'wrap', gap: 16 }}>
        <span>{k.field || '—'}</span>
        <span>{[k.language, k.language_2].filter(Boolean).join(', ') || '—'}</span>
        <span>Rate {k.current_rate ? money(parseRate(k.current_rate)) : '—'}</span>
        {k.preferred_payment_method && <span>{k.preferred_payment_method}</span>}
        {k.email && <span>{k.email}</span>}
        {k.phone && <span>{k.phone}</span>}
      </div>
      <div className="stat-grid stat-grid-5" style={{ marginBottom: 14 }}>
        <StatCard num={caseCount} label="Cases" />
        <StatCard num={done.length} label="Reports submitted" />
        <StatCard num={open} label="Open evaluations" color={open ? 'accent' : undefined} />
        <StatCard num={money(earned)} label="Earned" />
        <StatCard num={money(paid)} label={`Paid · ${money(earned - paid)} unpaid`} color="green" />
      </div>
      {shown.length === 0 ? <p style={{ color: 'var(--muted)' }}>No cases{year ? ` in ${year}` : ''}.</p> : (
        <div className="tbl-wrap">
          <table>
            <thead><tr><th>Case</th><th>Student</th><th>District</th><th>Language</th><th>Evaluation</th><th>Status</th><th>Report due</th><th>Report received</th><th style={{ textAlign: 'right' }}>Earning</th><th>Paid</th></tr></thead>
            <tbody>
              {shown.map(r => (
                <tr key={r.id}>
                  <td style={{ whiteSpace: 'nowrap' }}><span className="tbl-link" onClick={() => onOpenCase && onOpenCase(r.case_id)}>{r.case_number || '—'}</span></td>
                  <td><span className="tbl-link" onClick={() => onOpenCase && onOpenCase(r.case_id)}>{r.student || '—'}</span></td>
                  <td>{r.district || '—'}</td>
                  <td>{r.language || '—'}</td>
                  <td>{r.evalType}</td>
                  <td><span className={`badge-s ${statusCls(r.status)}`}>{r.status}</span></td>
                  <td style={{ whiteSpace: 'nowrap' }}>{r.due ? fmtDate(r.due) : '—'}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>{r.submitted ? fmtDate(r.submitted) : '—'}</td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }} title={r.estimated ? 'Estimated at the current rate — no earning recorded' : (r.note || undefined)}>
                    {r.amount == null ? '—' : <>{money(r.amount)}{r.estimated && <span style={{ color: 'var(--muted)', fontSize: 11 }}> est.</span>}</>}
                    {r.note && <div style={{ fontSize: 11, color: '#92400e', maxWidth: 220, marginLeft: 'auto', whiteSpace: 'normal' }}>{r.note}</div>}
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>{r.paid ? <span className="badge-s s-completed">Paid {fmtDate(r.paid)}</span> : r.submitted ? <span className="badge-s s-pending">Unpaid</span> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function ContractorList({ contractors, assignments, earnings = [], services = [], onOpenCase, onChanged, languageFilter = null, onClearLanguageFilter }) {
  const [q, setQ] = useState('')
  const [msg, setMsg] = useState(null)
  const [inviting, setInviting] = useState(null)
  const [editing, setEditing] = useState(null)   // the contractor being edited, or null
  const [creating, setCreating] = useState(false) // true when adding a new contractor
  const [viewing, setViewing] = useState(null)    // contractor whose case history is open, or null
  function startCreate() {
    setForm({ name: '', email: '', phone: '', company_name: '', fields: [], languages: [], county: '',
      address: '', zip_code: '', current_rate: '', preferred_payment_method: '', w9_on_file: false, criminal_history_done: false, NJDOE_submitted: '', active: true })
    setMsg(null); setEditing(null); setCreating(true)
  }
  const [form, setForm] = useState({})
  const [busy, setBusy] = useState(false)
  const setF = (k, v) => setForm(p => ({ ...p, [k]: v }))

  async function invite(k) {
    if (!k.email) { setMsg({ kind: 'warn', text: `${k.name} has no email on file — add one before inviting.` }); return }
    if (k.user_id && !window.confirm(`Send ${k.name} a NEW temporary password? This replaces their current password.`)) return
    setInviting(k.identifier); setMsg(null)
    const { data, error } = await supabase.functions.invoke('invite-contractor', { body: { email: k.email } })
    if (error || !data?.success) { setMsg({ kind: 'danger', text: `Failed for ${k.name}: ${data?.error || error?.message || 'unknown error'}` }); setInviting(null); return }
    const base = `${k.name} — login: ${k.email} · temporary password: ${data.password}`
    setMsg({
      kind: 'success',
      text: data.sent
        ? `${base}. Emailed to them; they can change it after logging in (Profile → Change Password).`
        : `${base}. Email not sent (${data.warning || 'no email'}) — share this password with them directly.`,
    })
    onChanged()
    setInviting(null)
  }

  // Set a password directly (bypasses email links entirely — needed for AOL/Yahoo/Outlook
  // scanners that consume one-time set-password links before the contractor can click them)
  async function setPassword(k) {
    if (!k.user_id) { setMsg({ kind: 'warn', text: `${k.name} has no portal login yet — send an invite first.` }); return }
    const pw = window.prompt(`Set a temporary password for ${k.name}.\nThey'll log in at portal.learningtreenj.org with:\n  Email: ${k.email}\n  Password: (what you enter below)\n\nMinimum 6 characters:`)
    if (pw === null) return
    if (pw.trim().length < 6) { setMsg({ kind: 'warn', text: 'Password must be at least 6 characters.' }); return }
    setInviting(k.identifier); setMsg(null)
    const { data, error } = await supabase.functions.invoke('set-contractor-password', { body: { user_id: k.user_id, password: pw.trim() } })
    if (error || !data?.success) setMsg({ kind: 'danger', text: `Couldn't set password for ${k.name}: ${data?.error || error?.message || 'unknown error'}` })
    else setMsg({ kind: 'success', text: `Password set for ${k.name}. Tell them to log in at portal.learningtreenj.org with ${k.email} and the password you just entered — no email link needed.` })
    setInviting(null)
  }

  // Manually mark a contractor active/inactive. Inactive ones are hidden from
  // assignment recommendations and the assign/reassign pickers.
  async function toggleActive(k, val) {
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('Contractors').update({ active: val }).eq('identifier', k.identifier)
    if (error) setMsg({ kind: 'danger', text: error.message })
    else setMsg({ kind: 'success', text: `${k.name} marked ${val ? 'active' : 'inactive'}.` })
    onChanged()
    setBusy(false)
  }

  // Inline edit of how a contractor prefers to be paid (also shown on the Payroll page).
  async function setPaymentMethod(k, method) {
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('Contractors').update({ preferred_payment_method: method || null }).eq('identifier', k.identifier)
    if (error) setMsg({ kind: 'danger', text: error.message })
    else setMsg({ kind: 'success', text: `${k.name}: payment method ${method ? `set to ${method}` : 'cleared'}.` })
    onChanged()
    setBusy(false)
  }

  function startEdit(k) {
    const uniq = arr => [...new Set(arr)]
    const fields = uniq((k.field || '').split(',').map(t => t.trim()).filter(Boolean))
    const languages = uniq([k.language, k.language_2].filter(Boolean).flatMap(s => s.split(',').map(t => t.trim())).filter(Boolean))
    setForm({
      name: k.name || '', email: k.email || '', phone: k.phone || '', company_name: k.company_name || '',
      fields, languages, county: k.county || '',
      address: k.address || '', zip_code: k.zip_code != null ? String(k.zip_code) : '', current_rate: k.current_rate || '',
      w9_on_file: !!k.w9_on_file, criminal_history_done: !!k.criminal_history_done, NJDOE_submitted: k.NJDOE_submitted || '',
      active: k.active !== false, preferred_payment_method: k.preferred_payment_method || '',
    })
    setMsg(null); setEditing(k)
  }
  const toggleMulti = (key, val) => setForm(p => {
    const cur = p[key] || []
    return { ...p, [key]: cur.includes(val) ? cur.filter(x => x !== val) : [...cur, val] }
  })

  async function saveEdit() {
    if (!form.name.trim()) { setMsg({ kind: 'warn', text: 'Name is required.' }); return }
    setBusy(true); setMsg(null)
    const zip = String(form.zip_code || '').replace(/\D/g, '')
    const patch = {
      name: form.name.trim(), email: form.email || null, phone: form.phone || null, company_name: form.company_name || null,
      field: (form.fields || []).join(', ') || null,
      language: (form.languages || [])[0] || null,
      language_2: (form.languages || []).length > 1 ? form.languages.slice(1).join(', ') : null,
      county: form.county || null,
      address: form.address || null, zip_code: zip ? Number(zip) : null, current_rate: form.current_rate || null,
      w9_on_file: !!form.w9_on_file, criminal_history_done: !!form.criminal_history_done, NJDOE_submitted: form.NJDOE_submitted || null,
      active: form.active !== false,
      preferred_payment_method: form.preferred_payment_method || null,
    }
    const { error } = creating
      ? await supabase.from('Contractors').insert(patch)
      : await supabase.from('Contractors').update(patch).eq('identifier', editing.identifier)
    setBusy(false)
    if (error) { setMsg({ kind: 'danger', text: error.message }); return }
    setEditing(null); setCreating(false)
    setMsg({ kind: 'success', text: creating ? `${patch.name} added.` : `${patch.name} updated.` }); onChanged()
  }

  const openBy = useMemo(() => {
    const m = {}
    for (const a of assignments) {
      if ((a.status || '').toLowerCase() === 'submitted') continue
      m[a.contractor_id] = (m[a.contractor_id] || 0) + 1
    }
    return m
  }, [assignments])

  // Language filter: the dropdown here, or a language clicked on the Dashboard.
  const [langSel, setLangSel] = useState('')
  const activeLang = langSel || languageFilter || ''
  const langOptions = useMemo(() => {
    const m = new Map()
    for (const k of contractors) for (const l of contractorLanguages(k)) m.set(l, (m.get(l) || 0) + 1)
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [contractors])
  const pickLang = v => { setLangSel(v); if (languageFilter && onClearLanguageFilter) onClearLanguageFilter() }

  const rows = contractors
    .filter(k => !activeLang || contractorSpeaks(k, activeLang))
    .filter(k =>
      `${k.name || ''} ${k.email || ''} ${k.field || ''} ${k.language || ''} ${k.language_2 || ''} ${k.county || ''}`.toLowerCase().includes(q.toLowerCase()))

  if (viewing) {
    const k = contractors.find(x => x.identifier === viewing)
    if (k) return <ContractorHistory contractor={k} assignments={assignments} earnings={earnings} services={services} onBack={() => setViewing(null)} onOpenCase={onOpenCase} />
  }

  // ── Edit / create form ──
  if (editing || creating) {
    return (
      <div className="card" style={{ border: '2px solid var(--accent)', maxWidth: 760 }}>
        <div className="sec-head">
          <h3>{creating ? '➕ New Contractor' : `✏️ Edit Contractor — ${editing.name}`}</h3>
          <button className="btn btn-ghost btn-sm" onClick={() => { setEditing(null); setCreating(false) }}>← Back to list</button>
        </div>
        {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}
        <div className="form-group"><label>Name *</label><input value={form.name} onChange={e => setF('name', e.target.value)} /></div>
        <div className="form-row">
          <div className="form-group"><label>Email</label><input type="email" value={form.email} onChange={e => setF('email', e.target.value)} /></div>
          <div className="form-group"><label>Phone</label><input value={form.phone} onChange={e => setF('phone', e.target.value)} /></div>
        </div>
        <div className="form-group"><label>Company Name</label><input value={form.company_name} onChange={e => setF('company_name', e.target.value)} /></div>
        <div className="form-group"><label>Field / Specialty (select all that apply)</label>
          <MultiCheck selected={form.fields || []} options={CONTRACTOR_FIELDS} onToggle={v => toggleMulti('fields', v)} /></div>
        <div className="form-group"><label>Languages (select all that apply)</label>
          <MultiCheck selected={form.languages || []} options={LANGUAGES} onToggle={v => toggleMulti('languages', v)} /></div>
        <div className="form-row">
          <div className="form-group"><label>Rate</label><input value={form.current_rate} onChange={e => setF('current_rate', e.target.value)} placeholder="e.g. $880" /></div>
          <div className="form-group"><label>Preferred Payment Method</label>
            <select value={form.preferred_payment_method || ''} onChange={e => setF('preferred_payment_method', e.target.value)}>
              <option value="">Not set</option>
              {PAYMENT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
              {form.preferred_payment_method && !PAYMENT_METHODS.includes(form.preferred_payment_method) && <option value={form.preferred_payment_method}>{form.preferred_payment_method}</option>}
            </select>
          </div>
        </div>
        <div className="form-group"><label>Address</label><input value={form.address} onChange={e => setF('address', e.target.value)} /></div>
        <div className="form-row">
          <div className="form-group"><label>County</label><input value={form.county} onChange={e => setF('county', e.target.value)} /></div>
          <div className="form-group"><label>Zip Code</label><input value={form.zip_code} onChange={e => setF('zip_code', e.target.value)} /></div>
        </div>
        <div className="form-group"><label>NJDOE Submitted Date</label><input type="date" value={form.NJDOE_submitted} onChange={e => setF('NJDOE_submitted', e.target.value)} /></div>
        <div className="form-group">
          <label>Compliance</label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18, marginTop: 4 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, textTransform: 'none', letterSpacing: 0, fontWeight: 400, cursor: 'pointer' }}>
              <input type="checkbox" checked={form.w9_on_file} onChange={e => setF('w9_on_file', e.target.checked)} /> W-9 on file
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, textTransform: 'none', letterSpacing: 0, fontWeight: 400, cursor: 'pointer' }}>
              <input type="checkbox" checked={form.criminal_history_done} onChange={e => setF('criminal_history_done', e.target.checked)} /> Criminal history check done
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, textTransform: 'none', letterSpacing: 0, fontWeight: 400, cursor: 'pointer' }}>
              <input type="checkbox" checked={form.active !== false} onChange={e => setF('active', e.target.checked)} /> Active (available for assignments)
            </label>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <button className="btn btn-primary" disabled={busy} onClick={saveEdit}>{busy ? 'Saving…' : (creating ? 'Add Contractor' : 'Save Changes')}</button>
          <button className="btn btn-ghost" disabled={busy} onClick={() => { setEditing(null); setCreating(false) }}>Cancel</button>
        </div>
      </div>
    )
  }

  // ── List ──
  return (
    <div className="card">
      <div className="sec-head">
        <h3>{rows.length} contractor{rows.length === 1 ? '' : 's'}</h3>
        <div className="filter-bar" style={{ margin: 0, display: 'flex', gap: 8, alignItems: 'center' }}>
          <input type="text" placeholder="🔍 Name, field, language, county…" value={q} onChange={e => setQ(e.target.value)} />
          <select value={activeLang} onChange={e => pickLang(e.target.value)} title="Show only contractors who speak this language">
            <option value="">All languages</option>
            {langOptions.map(([l, n]) => <option key={l} value={l}>{l} ({n})</option>)}
            {activeLang && !langOptions.some(([l]) => l === activeLang) && <option value={activeLang}>{activeLang}</option>}
          </select>
          <button className="btn btn-primary btn-sm" onClick={startCreate}>➕ New Contractor</button>
        </div>
      </div>
      {activeLang && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, fontSize: 13 }}>
          <span style={{ color: '#555' }}>Showing contractors who speak</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: '#E6F1FB', color: '#185FA5', border: '1px solid #b9d6f2', borderRadius: 999, padding: '3px 10px', fontWeight: 600 }}>
            {activeLang}
            <span style={{ cursor: 'pointer' }} title="Clear filter" onClick={() => pickLang('')}>✕</span>
          </span>
        </div>
      )}
      {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}
      <div className="tbl-wrap">
        <table>
          <thead><tr><th>Name</th><th>Field</th><th>Languages</th><th>County</th><th>Rate</th><th>Payment Method</th><th>Open Cases</th><th>Active</th><th>Portal Login</th><th></th></tr></thead>
          <tbody>
            {rows.map(k => {
              const isActive = k.active !== false
              return (
              <tr key={k.identifier} style={isActive ? undefined : { background: 'var(--gray-bg, #f1efe8)', color: 'var(--muted, #888)' }}>
                <td style={{ fontWeight: 600 }}><span className="tbl-link" title="See every case and earning" onClick={() => { setMsg(null); setViewing(k.identifier) }}>{k.name}</span><div style={{ fontWeight: 400, fontSize: 11, color: '#888' }}>{k.email}</div></td>
                <td>{k.field || '—'}</td>
                <td>{[k.language, k.language_2].filter(Boolean).join(', ') || '—'}</td>
                <td>{k.county || '—'}</td>
                <td>{k.current_rate || '—'}</td>
                <td>
                  <select value={k.preferred_payment_method || ''} disabled={busy} onChange={e => setPaymentMethod(k, e.target.value)}
                    title="Preferred payment method — click to change"
                    style={{ padding: '2px 4px', fontSize: 12, border: '1px solid var(--border)', borderRadius: 5, background: '#fff', color: k.preferred_payment_method ? undefined : '#9aa1ab' }}>
                    <option value="">— set</option>
                    {PAYMENT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                    {k.preferred_payment_method && !PAYMENT_METHODS.includes(k.preferred_payment_method) && <option value={k.preferred_payment_method}>{k.preferred_payment_method}</option>}
                  </select>
                </td>
                <td>{openBy[k.identifier] || 0}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <button type="button" disabled={busy} onClick={() => toggleActive(k, true)} title="Mark active — available for assignments" style={paidBtnStyle(true, isActive)}>Active</button>
                  {' '}
                  <button type="button" disabled={busy} onClick={() => toggleActive(k, false)} title="Mark inactive — hidden from assignment recommendations" style={paidBtnStyle(false, !isActive)}>Inactive</button>
                </td>
                <td>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {k.user_id && <span className="badge-s s-completed">Linked</span>}
                    <button className="btn btn-secondary btn-sm" title={k.user_id ? 'Email a new temporary password (replaces the current one)' : 'Create login & email a temporary password'} disabled={inviting === k.identifier} onClick={() => invite(k)}>
                      {inviting === k.identifier ? 'Sending…' : (k.user_id ? '↻ New temp password' : '✉ Invite')}
                    </button>
                    {k.user_id && <button className="btn btn-ghost btn-sm" title="Set a specific password yourself (to read out over the phone)" disabled={inviting === k.identifier} onClick={() => setPassword(k)}>🔑 Set password</button>}
                  </span>
                </td>
                <td><button className="btn btn-ghost btn-sm" onClick={() => startEdit(k)}>✏️ Edit</button></td>
              </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function InvoiceList({ invoices, cases, assignments = [], earnings = [], services = [], onChanged }) {
  const [f, setF] = useState({ case_id: '', invoice_number: '', student_name: '', district_name: '', amount: '', issued_date: '', due_date: '', status: 'Draft' })
  const [msg, setMsg] = useState(null)
  const [editId, setEditId] = useState(null)
  const [edit, setEdit] = useState({})
  const [busy, setBusy] = useState(false)
  const [confirmDel, setConfirmDel] = useState(null)
  const [q, setQ] = useState('')
  const [districtSel, setDistrictSel] = useState('')
  const [numEdit, setNumEdit] = useState(null)   // id of the invoice whose # is being edited in place
  const [paidEdit, setPaidEdit] = useState(null) // id of the invoice whose paid date is being edited in place
  const [sortBy, setSortBy] = useState('issued') // 'issued' (newest first) | 'paid_asc' | 'paid_desc'
  const [monthSel, setMonthSel] = useState('')    // '' | 'i:YYYY-MM' (issued in) | 'p:YYYY-MM' (paid in)
  const [payFilter, setPayFilter] = useState('all') // 'all' | 'paid' | 'unpaid' (Draft or Sent)

  const caseById = useMemo(() => new Map(cases.map(c => [c.id, c])), [cases])

  // What the case's evaluators cost — the same figures Payroll pays: the recorded earning
  // for each assignment, or the evaluator's current rate if nothing is recorded yet.
  const costByCase = useMemo(() => {
    const earningByAsg = new Map(earnings.map(e => [e.assignment_id, e]))
    const m = new Map()
    for (const a of assignments) {
      if (a.case_id == null || a.contractor_id == null) continue
      const e = earningByAsg.get(a.id)
      const amount = e ? Number(e.amount || 0) : parseRate(a.Contractors?.current_rate)
      const cur = m.get(a.case_id) || { total: 0, lines: [] }
      cur.total += amount
      cur.lines.push({ name: a.Contractors?.name || 'Evaluator', evalType: a.eval_type || '', amount, estimated: !e })
      m.set(a.case_id, cur)
    }
    // Done ad-hoc services (translation, interpreting…) cost what the evaluator is paid for them.
    const nameOf = new Map(assignments.filter(a => a.Contractors).map(a => [a.contractor_id, a.Contractors.name]))
    for (const s of services) {
      if (s.status !== 'completed') continue
      const amount = Number(s.rate || 0)
      const cur = m.get(s.case_id) || { total: 0, lines: [] }
      cur.total += amount
      cur.lines.push({ name: nameOf.get(s.contractor_id) || 'Evaluator', evalType: `${adhocLabel(s)}, ad-hoc`, amount, estimated: false })
      m.set(s.case_id, cur)
    }
    return m
  }, [assignments, earnings, services])
  // Done ad-hoc services whose case invoice had already gone out — the office bills them separately.
  const billSeparately = useMemo(() => {
    const m = new Map()
    for (const s of services) if (s.status === 'completed' && s.needs_billing) m.set(s.case_id, [...(m.get(s.case_id) || []), s])
    return m
  }, [services])
  const adhocOnInvoice = useMemo(() => {
    const m = new Map()
    for (const s of services) if (s.invoice_id != null && s.status === 'completed') m.set(s.invoice_id, [...(m.get(s.invoice_id) || []), s])
    return m
  }, [services])
  // A case with more than one invoice (a re-issue) splits its evaluator cost by invoice amount.
  const invoicedByCase = useMemo(() => {
    const m = new Map()
    for (const inv of invoices) if (inv.case_id != null) m.set(inv.case_id, (m.get(inv.case_id) || 0) + Number(inv.amount || 0))
    return m
  }, [invoices])

  // Invoice # / student / district fall back to the linked case for older rows
  // recorded before those columns existed.
  const mapped = useMemo(() => invoices.map(inv => {
    const c = inv.case_id ? caseById.get(inv.case_id) : null
    const cost = inv.case_id != null ? costByCase.get(inv.case_id) : null
    const caseTotal = invoicedByCase.get(inv.case_id) || 0
    const share = cost ? (caseTotal > 0 ? Number(inv.amount || 0) / caseTotal : 1) : 0
    const _cost = cost ? Math.round(cost.total * share) : null
    return {
      ...inv,
      _number: inv.invoice_number || (c?.invoice_seq ? `${c.case_number || c.id}-${c.invoice_seq}` : `—`),
      _student: inv.student_name || c?.Student_name || '—',
      _district: inv.district_name || c?.School_district || '',
      _cost,
      _net: _cost == null ? null : Number(inv.amount || 0) - _cost,
      _costLines: cost?.lines || [],
      _costSplit: cost && share < 1,
    }
  }), [invoices, caseById, costByCase, invoicedByCase])

  // Distinct school districts across all invoices, for the filter dropdown.
  const districtOptions = useMemo(
    () => [...new Set(mapped.map(r => r._district).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [mapped])

  const ym = d => (d ? String(d).slice(0, 7) : '')
  const monthLabel = k => k ? new Date(`${k}-01T00:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) : ''

  // District + search filter (no month filter) — the base for the YTD figures.
  const base = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return mapped.filter(r => {
      if (districtSel && r._district !== districtSel) return false
      if (needle && ![r._number, r._student, r._district, r.status].some(v => String(v || '').toLowerCase().includes(needle))) return false
      return true
    })
  }, [mapped, q, districtSel])

  const monthOptions = useMemo(() => ({
    issued: [...new Set(mapped.map(r => ym(r.issued_date)).filter(Boolean))].sort().reverse(),
    paid: [...new Set(mapped.map(r => ym(r.paid_date)).filter(Boolean))].sort().reverse(),
  }), [mapped])

  // Payments received per month (by Paid On), gross and net of evaluator cost, for the YTD figures.
  // An invoice with no case (off-cycle billing) has no evaluator cost on file, so it counts in full.
  const paidByMonth = useMemo(() => {
    const m = new Map()
    for (const r of base) {
      const k = ym(r.paid_date)
      if (!k) continue
      const cur = m.get(k) || { gross: 0, net: 0 }
      cur.gross += Number(r.amount || 0)
      cur.net += Number(r.amount || 0) - (r._cost || 0)
      m.set(k, cur)
    }
    return m
  }, [base])
  const ytdThrough = (k, field) => { let t = 0; for (const [mk, v] of paidByMonth) if (mk.slice(0, 4) === k.slice(0, 4) && mk <= k) t += v[field]; return t }
  const paidYtdThrough = k => ytdThrough(k, 'gross')
  const netPaidYtdThrough = k => ytdThrough(k, 'net')
  const thisYear = todayISO().slice(0, 4)
  const paidYtd = paidYtdThrough(`${thisYear}-12`)
  const netPaidYtd = netPaidYtdThrough(`${thisYear}-12`)

  const rows = useMemo(() => {
    return base.filter(r => {
      const isPaid = (r.status || '').toLowerCase() === 'paid'
      if (payFilter === 'paid' && !isPaid) return false
      if (payFilter === 'unpaid' && isPaid) return false
      if (monthSel.startsWith('i:') && ym(r.issued_date) !== monthSel.slice(2)) return false
      if (monthSel.startsWith('p:') && ym(r.paid_date) !== monthSel.slice(2)) return false
      return true
    // Default: newest issued first; invoices issued the same day read in invoice-number order (highest suffix on top).
    // Paid On sort: dated payments in date order, then "paid, no date", then unpaid at the bottom.
    }).sort((a, b) => {
      if (sortBy !== 'issued') {
        const pd = r => (r.paid_date ? String(r.paid_date).slice(0, 10) : '')
        const rank = r => pd(r) ? 0 : (r.status || '').toLowerCase() === 'paid' ? 1 : 2
        const rk = rank(a) - rank(b)
        if (rk) return rk
        const d = sortBy === 'paid_asc' ? pd(a).localeCompare(pd(b)) : pd(b).localeCompare(pd(a))
        if (d) return d
      }
      const d = String(b.issued_date || '').localeCompare(String(a.issued_date || ''))
      if (d) return d
      const tail = r => Number((String(r._number).match(/-(\d+)$/) || [])[1] || 0)
      return tail(b) - tail(a) || String(b._number).localeCompare(String(a._number))
    })
  }, [base, monthSel, sortBy, payFilter])
  const payCounts = useMemo(() => {
    const paid = base.filter(r => (r.status || '').toLowerCase() === 'paid').length
    return { all: base.length, paid, unpaid: base.length - paid }
  }, [base])

  // Month sections: by Paid On month when sorting by payment date, otherwise by Issued month.
  const groupBasis = sortBy === 'issued' ? 'issued' : 'paid'
  const groups = useMemo(() => {
    const out = []
    const idx = new Map()
    for (const r of rows) {
      const k = ym(groupBasis === 'issued' ? r.issued_date : r.paid_date)
      let g = idx.get(k)
      if (!g) { g = { key: k, items: [], total: 0 }; idx.set(k, g); out.push(g) }
      g.items.push(r); g.total += Number(r.amount || 0)
    }
    return out
  }, [rows, groupBasis])

  const totals = useMemo(() => {
    const sum = (pred) => rows.filter(pred).reduce((t, r) => t + Number(r.amount || 0), 0)
    return {
      all: sum(() => true),
      outstanding: sum(r => (r.status || '').toLowerCase() !== 'paid'),
      overdue: sum(r => (r.status || '').toLowerCase() !== 'paid' && r.due_date && r.due_date < todayISO()),
      // Profit only over invoices tied to a case (off-cycle invoices have no evaluator cost on file).
      revenueWithCost: rows.filter(r => r._cost != null).reduce((t, r) => t + Number(r.amount || 0), 0),
      cost: rows.reduce((t, r) => t + (r._cost || 0), 0),
      net: rows.reduce((t, r) => t + (r._net || 0), 0),
    }
  }, [rows])

  async function create() {
    if (!f.district_name || !f.amount) { setMsg({ kind: 'warn', text: 'District and amount are required.' }); return }
    setBusy(true)
    const { error } = await supabase.from('Invoices').insert({
      case_id: f.case_id ? Number(f.case_id) : null,
      invoice_number: f.invoice_number.trim() || null,
      student_name: f.student_name.trim() || null,
      district_name: f.district_name,
      amount: Number(f.amount),
      issued_date: f.issued_date || null,
      due_date: f.due_date || null,
      status: f.status,
    })
    setBusy(false)
    if (error) setMsg({ kind: 'danger', text: error.message })
    else {
      setMsg({ kind: 'success', text: 'Invoice created.' })
      setF({ case_id: '', invoice_number: '', student_name: '', district_name: '', amount: '', issued_date: '', due_date: '', status: 'Draft' })
      onChanged()
    }
  }

  // Picking a case pre-fills the invoice the same way the automation would.
  function pickCase(id) {
    const c = id ? caseById.get(Number(id)) : null
    setF(p => ({
      ...p,
      case_id: id,
      student_name: c?.Student_name || p.student_name,
      district_name: c?.School_district || p.district_name,
      invoice_number: c?.invoice_seq ? `${c.case_number || c.id}-${c.invoice_seq}` : p.invoice_number,
    }))
  }

  function startEdit(inv) {
    setEditId(inv.id); setMsg(null)
    setEdit({
      invoice_number: inv.invoice_number || '',
      student_name: inv.student_name || '',
      district_name: inv.district_name || '',
      amount: inv.amount ?? '',
      issued_date: inv.issued_date || '',
      due_date: inv.due_date || '',
      status: inv.status || 'Draft',
      paid_date: inv.paid_date ? String(inv.paid_date).slice(0, 10) : '',
    })
  }

  async function saveEdit(id) {
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('Invoices').update({
      invoice_number: edit.invoice_number.trim() || null,
      student_name: edit.student_name.trim() || null,
      district_name: edit.district_name.trim() || null,
      amount: edit.amount === '' ? null : Number(edit.amount),
      issued_date: edit.issued_date || null,
      due_date: edit.due_date || null,
      status: edit.status,
      // Blank + newly Paid → the database stamps today's date.
      paid_date: edit.status === 'Paid' ? (edit.paid_date || null) : null,
    }).eq('id', id)
    setBusy(false)
    if (error) { setMsg({ kind: 'danger', text: error.message }); return }
    setEditId(null); setMsg({ kind: 'success', text: 'Invoice updated.' }); onChanged()
  }

  async function setStatus(inv, status) {
    // Mark Paid records today as the day the payment was received; click the date to correct it.
    const patch = status === 'Paid' ? { status, paid_date: todayISO() } : { status }
    const { error } = await supabase.from('Invoices').update(patch).eq('id', inv.id)
    if (error) setMsg({ kind: 'danger', text: error.message })
    else if (status === 'Paid') setMsg({ kind: 'success', text: `Invoice ${inv._number} marked paid — payment received ${fmtDate(patch.paid_date)}. Click the paid date to change it.` })
    onChanged()
  }

  // Click-to-edit "payment received" date. Entering a date on an unpaid invoice marks it Paid.
  async function savePaidDate(inv, val) {
    setPaidEdit(null)
    const cur = inv.paid_date ? String(inv.paid_date).slice(0, 10) : ''
    if ((val || '') === cur) return
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('Invoices').update({ paid_date: val || null }).eq('id', inv.id)
    setBusy(false)
    if (error) { setMsg({ kind: 'danger', text: error.message }); return }
    setMsg({ kind: 'success', text: val ? `Invoice ${inv._number}: payment received ${fmtDate(val)}.` : `Paid date cleared for invoice ${inv._number}.` })
    onChanged()
  }

  // Click-to-edit invoice # straight in the table (no need to open the full row editor).
  async function saveNumber(inv, raw) {
    const next = (raw || '').trim()
    setNumEdit(null)
    if (next === (inv.invoice_number || '') || (!next && !inv.invoice_number)) return
    if (!next) { setMsg({ kind: 'warn', text: 'Invoice # can’t be blank — the old number was kept.' }); return }
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('Invoices').update({ invoice_number: next }).eq('id', inv.id)
    setBusy(false)
    if (error) {
      const dup = /duplicate|unique/i.test(error.message)
      setMsg({ kind: 'danger', text: dup ? `Invoice # ${next} is already used by another invoice — the old number was kept.` : error.message })
      return
    }
    // Heads-up (not a block) when the last 4 digits repeat within the same district and year
    // (each district's sequence restarts at 1000 every January).
    const tail = s => (String(s || '').match(/-(\d+)$/) || [])[1]
    const yr = r => String(r.issued_date || '').slice(0, 4)
    const clash = tail(next) && mapped.find(r => r.id !== inv.id && r._district === inv._district && yr(r) === yr(inv) && tail(r._number) === tail(next))
    setMsg(clash
      ? { kind: 'warn', text: `Saved ${next}. Note: ${clash._number} (${clash._student}) in ${inv._district || 'this district'} also ends in ${tail(next)}${yr(inv) ? ` in ${yr(inv)}` : ''}.` }
      : { kind: 'success', text: `Invoice # changed to ${next}.` })
    onChanged()
  }

  async function remove(inv) {
    setBusy(true)
    const { error } = await supabase.from('Invoices').delete().eq('id', inv.id)
    setBusy(false); setConfirmDel(null)
    if (error) setMsg({ kind: 'danger', text: error.message })
    else { setMsg({ kind: 'success', text: `Invoice ${inv.invoice_number || inv.id} deleted.` }); onChanged() }
  }

  const overdue = r => (r.status || '').toLowerCase() !== 'paid' && r.due_date && r.due_date < todayISO()

  return (
    <div className="grid-2" style={{ alignItems: 'start' }}>
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div className="card-title" style={{ marginBottom: 0 }}>Invoices</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <div className="filter-bar" style={{ margin: 0 }}>
              {[['all', 'All'], ['paid', 'Paid'], ['unpaid', 'Unpaid']].map(([id, label]) => (
                <span key={id} className={`filter-chip ${payFilter === id ? 'active' : ''}`} onClick={() => setPayFilter(id)}
                  title={id === 'unpaid' ? 'Draft and Sent invoices not yet paid' : undefined}>
                  {label} ({payCounts[id]})
                </span>
              ))}
            </div>
            <select value={districtSel} onChange={e => setDistrictSel(e.target.value)} style={{ maxWidth: 220 }}>
              <option value="">All districts</option>
              {districtOptions.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
            <input placeholder="Search # / student / district…" value={q} onChange={e => setQ(e.target.value)} style={{ maxWidth: 240 }} />
            <select value={sortBy} onChange={e => setSortBy(e.target.value)} style={{ maxWidth: 230 }} title="Order of the invoice list">
              <option value="issued">Sort: Issued (newest first)</option>
              <option value="paid_asc">Sort: Paid On (oldest → newest)</option>
              <option value="paid_desc">Sort: Paid On (newest → oldest)</option>
            </select>
            <select value={monthSel} onChange={e => setMonthSel(e.target.value)} style={{ maxWidth: 200 }} title="Show one month only">
              <option value="">All months</option>
              <optgroup label="Paid in">
                {monthOptions.paid.map(k => <option key={`p${k}`} value={`p:${k}`}>Paid in {monthLabel(k)}</option>)}
              </optgroup>
              <optgroup label="Issued in">
                {monthOptions.issued.map(k => <option key={`i${k}`} value={`i:${k}`}>Issued in {monthLabel(k)}</option>)}
              </optgroup>
            </select>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 18, margin: '10px 0 4px', fontSize: 13, color: '#555', flexWrap: 'wrap' }}>
          <span style={{ color: '#15803d' }} title={`Sum of invoices whose Paid On date is in ${thisYear}${districtSel || q ? ' (within the current district / search filter)' : ''}`}>
            Paid YTD {thisYear} <strong>${paidYtd.toLocaleString()}</strong></span>
          <span style={{ color: netPaidYtd >= 0 ? '#15803d' : 'var(--red)' }}
            title={`Payments received in ${thisYear} minus what the evaluators on those cases are paid${districtSel || q ? ' (within the current district / search filter)' : ''}. Off-cycle invoices with no case count in full.`}>
            Net Paid YTD <strong>{netPaidYtd < 0 ? '−' : ''}${Math.abs(netPaidYtd).toLocaleString()}</strong>
            {paidYtd > 0 && <> ({Math.round(netPaidYtd / paidYtd * 100)}%)</>}</span>
          <span>{monthSel || payFilter !== 'all' ? 'Shown' : 'Total'} <strong>${totals.all.toLocaleString()}</strong></span>
          <span>Outstanding <strong>${totals.outstanding.toLocaleString()}</strong></span>
          {totals.overdue > 0 && <span style={{ color: '#b45309' }}>Overdue <strong>${totals.overdue.toLocaleString()}</strong></span>}
        </div>
        <div style={{ display: 'flex', gap: 18, margin: '0 0 6px', fontSize: 13, color: '#555', flexWrap: 'wrap' }}
          title="For the invoices shown: what the districts are billed, what the evaluators on those cases are paid, and the difference">
          <span>Revenue <strong>${totals.revenueWithCost.toLocaleString()}</strong></span>
          <span>Evaluator cost <strong>${totals.cost.toLocaleString()}</strong></span>
          <span style={{ color: totals.net >= 0 ? '#15803d' : 'var(--red)' }}>Net profit <strong>${totals.net.toLocaleString()}</strong>
            {totals.revenueWithCost > 0 && <> ({Math.round(totals.net / totals.revenueWithCost * 100)}%)</>}</span>
        </div>
        {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}
        <div className="tbl-wrap">
          <table>
            <thead><tr><th style={{ whiteSpace: 'nowrap', minWidth: 120 }}>Invoice #</th><th>Student</th><th>District</th><th>Amount</th>
              <th style={{ whiteSpace: 'nowrap' }} title="What the evaluators on this case are paid (from Payroll)">Eval Cost</th>
              <th style={{ whiteSpace: 'nowrap' }} title="Amount minus evaluator cost">Net</th><th>Issued</th><th>Status</th>
              <th style={{ whiteSpace: 'nowrap', cursor: 'pointer', userSelect: 'none' }} title="Click to sort by the date payment was received"
                onClick={() => setSortBy(s => s === 'paid_asc' ? 'paid_desc' : s === 'paid_desc' ? 'issued' : 'paid_asc')}>
                Paid On {sortBy === 'paid_asc' ? '▲' : sortBy === 'paid_desc' ? '▼' : <span style={{ color: '#c9ccd1' }}>⇅</span>}
              </th><th></th></tr></thead>
            <tbody>
              {rows.length === 0 && <tr><td colSpan={10} style={{ color: '#888' }}>{invoices.length === 0 ? 'No invoices yet — one is recorded automatically when every report on a case is approved in QA.' : 'No invoices match that search.'}</td></tr>}
              {groups.map(g => (
                <Fragment key={`g-${g.key || 'none'}`}>
                  <tr>
                    <td colSpan={10} style={{ background: '#f3f5f9', fontWeight: 700, fontSize: 12, color: '#334', padding: '6px 10px' }}>
                      {g.key ? `${groupBasis === 'paid' ? 'Paid in ' : 'Issued in '}${monthLabel(g.key)}` : (groupBasis === 'paid' ? 'No payment date yet' : 'No issue date')}
                      <span style={{ fontWeight: 400, color: '#667', marginLeft: 10 }}>
                        {g.items.length} invoice{g.items.length === 1 ? '' : 's'} · ${g.total.toLocaleString()}
                        {` · net $${g.items.reduce((t, r) => t + (r._net ?? 0), 0).toLocaleString()}`}
                        {groupBasis === 'paid' && g.key && <> · <span style={{ color: '#15803d', fontWeight: 600 }}>Paid YTD through {monthLabel(g.key).split(' ')[0]}: ${paidYtdThrough(g.key).toLocaleString()} (net ${netPaidYtdThrough(g.key).toLocaleString()})</span></>}
                      </span>
                    </td>
                  </tr>
              {g.items.map(inv => editId === inv.id ? (
                <tr key={inv.id}>
                  <td><input value={edit.invoice_number} onChange={e => setEdit(p => ({ ...p, invoice_number: e.target.value }))} style={{ width: 130 }} /></td>
                  <td><input value={edit.student_name} onChange={e => setEdit(p => ({ ...p, student_name: e.target.value }))} style={{ width: 130 }} /></td>
                  <td><input value={edit.district_name} onChange={e => setEdit(p => ({ ...p, district_name: e.target.value }))} style={{ width: 130 }} /></td>
                  <td><input type="number" value={edit.amount} onChange={e => setEdit(p => ({ ...p, amount: e.target.value }))} style={{ width: 90 }} /></td>
                  <td /><td />
                  <td><input type="date" value={edit.issued_date} onChange={e => setEdit(p => ({ ...p, issued_date: e.target.value }))} /></td>
                  <td>
                    <select value={edit.status} onChange={e => setEdit(p => ({ ...p, status: e.target.value }))}>
                      {['Draft', 'Sent', 'Paid'].map(s => <option key={s}>{s}</option>)}
                    </select>
                  </td>
                  <td><input type="date" value={edit.status === 'Paid' ? edit.paid_date : ''} disabled={edit.status !== 'Paid'}
                    title={edit.status === 'Paid' ? 'Date the payment was received (blank = today)' : 'Set the status to Paid to enter a date'}
                    onChange={e => setEdit(p => ({ ...p, paid_date: e.target.value }))} /></td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => saveEdit(inv.id)}>Save</button>{' '}
                    <button className="btn btn-ghost btn-sm" onClick={() => setEditId(null)}>Cancel</button>
                  </td>
                </tr>
              ) : (
                <Fragment key={inv.id}>
                  <tr>
                    <td style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', cursor: numEdit === inv.id ? 'default' : 'text' }}
                      title={numEdit === inv.id ? undefined : 'Click to edit the invoice #'}
                      onClick={() => { if (numEdit !== inv.id) { setNumEdit(inv.id); setMsg(null) } }}>
                      {numEdit === inv.id
                        ? <TextEdit value={inv.invoice_number || (inv._number === '—' ? '' : inv._number)} disabled={busy} style={{ width: 130 }}
                            onSave={v => saveNumber(inv, v)} onCancel={() => setNumEdit(null)} />
                        : inv._number}
                    </td>
                    <td>{inv._student}
                      {billSeparately.has(inv.case_id) && (
                        <div style={{ fontSize: 11, color: 'var(--red)', fontWeight: 600 }} title={billSeparately.get(inv.case_id).map(s => `${adhocLabel(s)}: ${adhocMoney(adhocBill(s))}`).join('\n')}>
                          ⚠ Ad-hoc service to bill separately ({adhocMoney(billSeparately.get(inv.case_id).reduce((n, s) => n + adhocBill(s), 0))})
                        </div>
                      )}
                    </td>
                    <td>{inv.district_name || '—'}</td>
                    <td style={{ fontVariantNumeric: 'tabular-nums' }}
                      title={adhocOnInvoice.has(inv.id) ? `Includes ad-hoc services:\n${adhocOnInvoice.get(inv.id).map(s => `${adhocLabel(s)}: ${adhocMoney(s.invoiced_amount)}`).join('\n')}` : undefined}>
                      ${Number(inv.amount || 0).toLocaleString()}
                      {adhocOnInvoice.has(inv.id) && <div style={{ fontSize: 11, color: '#666' }}>incl. ad-hoc {adhocMoney(adhocOnInvoice.get(inv.id).reduce((n, s) => n + Number(s.invoiced_amount || 0), 0))}</div>}
                    </td>
                    <td style={{ fontVariantNumeric: 'tabular-nums', color: '#666' }}
                      title={inv._costLines.length
                        ? inv._costLines.map(l => `${l.name}${l.evalType ? ` (${l.evalType})` : ''}: $${l.amount.toLocaleString()}${l.estimated ? ' — current rate, not yet recorded' : ''}`).join('\n')
                          + (inv._costSplit ? '\n(split with another invoice on this case)' : '')
                        : 'No evaluators on file for this invoice'}>
                      {inv._cost == null ? '—' : `$${inv._cost.toLocaleString()}`}
                      {inv._costLines.some(l => l.estimated) && <span style={{ color: '#b45309' }}>*</span>}
                    </td>
                    <td style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600, color: inv._net == null ? '#999' : inv._net >= 0 ? '#15803d' : 'var(--red)' }}>
                      {inv._net == null ? '—' : `${inv._net < 0 ? '−' : ''}$${Math.abs(inv._net).toLocaleString()}`}
                    </td>
                    <td>{fmtDate(inv.issued_date)}</td>
                    <td><Badge status={inv.status} /></td>
                    <td style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums', cursor: paidEdit === inv.id ? 'default' : 'pointer' }}
                      title={paidEdit === inv.id ? undefined : ((inv.status || '').toLowerCase() === 'paid' ? 'Click to edit the date the payment was received' : 'Click to enter the date the payment was received (marks the invoice Paid)')}
                      onClick={() => { if (paidEdit !== inv.id) { setPaidEdit(inv.id); setMsg(null) } }}>
                      {paidEdit === inv.id
                        ? <DateEdit value={inv.paid_date ? String(inv.paid_date).slice(0, 10) : ''} disabled={busy}
                            onSave={v => savePaidDate(inv, v)} onCancel={() => setPaidEdit(null)} />
                        : inv.paid_date ? fmtDate(inv.paid_date)
                        : (inv.status || '').toLowerCase() === 'paid' ? <span className="tbl-link">Set date</span>
                        : <span style={{ color: 'var(--muted)' }}>—</span>}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <button className="btn btn-secondary btn-sm" onClick={() => startEdit(inv)}>✏️ Edit</button>{' '}
                      {(inv.status || '').toLowerCase() !== 'paid' && (
                        <button className="btn btn-ghost btn-sm" onClick={() => setStatus(inv, 'Paid')}>Mark Paid</button>
                      )}{' '}
                      <button className="btn btn-ghost btn-sm" title="Delete invoice" onClick={() => { setConfirmDel(inv.id); setMsg(null) }}>🗑</button>
                    </td>
                  </tr>
                  {confirmDel === inv.id && (
                    <tr><td colSpan={10}>
                      <div className="alert alert-danger" style={{ margin: 0 }}>
                        <strong>Delete invoice {inv._number}?</strong> This removes it from the register permanently. The case and its reports are not affected.{' '}
                        <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => remove(inv)}>Delete</button>{' '}
                        <button className="btn btn-ghost btn-sm" onClick={() => setConfirmDel(null)}>Cancel</button>
                      </div>
                    </td></tr>
                  )}
                </Fragment>
              ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="card" style={{ border: '2px solid var(--accent)' }}>
        <div className="card-title">➕ New Invoice</div>
        <div style={{ fontSize: 12.5, color: '#666', marginBottom: 10 }}>
          Invoices record themselves when a case clears QA. Use this only for off-cycle billing — interpretation, translation, or a re-issue.
        </div>
        <div className="form-group"><label>Case (optional — pre-fills the rest)</label>
          <select value={f.case_id} onChange={e => pickCase(e.target.value)}>
            <option value="">— none —</option>
            {cases.slice(0, 400).map(c => <option key={c.id} value={c.id}>{c.case_number} — {c.Student_name}</option>)}
          </select>
        </div>
        <div className="form-row">
          <div className="form-group"><label>Invoice #</label><input value={f.invoice_number} onChange={e => setF(p => ({ ...p, invoice_number: e.target.value }))} placeholder="26-001-1000" /></div>
          <div className="form-group"><label>Student</label><input value={f.student_name} onChange={e => setF(p => ({ ...p, student_name: e.target.value }))} /></div>
        </div>
        <div className="form-group"><label>District *</label><input value={f.district_name} onChange={e => setF(p => ({ ...p, district_name: e.target.value }))} /></div>
        <div className="form-row">
          <div className="form-group"><label>Amount ($) *</label><input type="number" value={f.amount} onChange={e => setF(p => ({ ...p, amount: e.target.value }))} /></div>
          <div className="form-group"><label>Status</label>
            <select value={f.status} onChange={e => setF(p => ({ ...p, status: e.target.value }))}>
              {['Draft', 'Sent', 'Paid'].map(s => <option key={s}>{s}</option>)}
            </select>
          </div>
        </div>
        <div className="form-row">
          <div className="form-group"><label>Issued Date</label>
            <input type="date" value={f.issued_date} onChange={e => {
              const v = e.target.value
              setF(p => ({ ...p, issued_date: v, due_date: v && !p.due_date ? addDays(v, INVOICE_TERMS_DAYS) : p.due_date }))
            }} />
          </div>
          <div className="form-group"><label>Due Date <span style={{ color: '#888', fontWeight: 400 }}>(Net 30)</span></label><input type="date" value={f.due_date} onChange={e => setF(p => ({ ...p, due_date: e.target.value }))} /></div>
        </div>
        <button className="btn btn-primary" disabled={busy} onClick={create}>Create Invoice</button>
      </div>
    </div>
  )
}

function Payroll({ assignments, earnings, services = [], batches, contractors, onChanged, onOpenCase }) {
  const openCase = id => { if (onOpenCase && id != null) onOpenCase(id) }
  const [msg, setMsg] = useState(null)
  const [busy, setBusy] = useState(false)
  const contractorById = useMemo(() => new Map(contractors.map(k => [k.identifier, k])), [contractors])
  const assignmentById = useMemo(() => new Map(assignments.map(a => [a.id, a])), [assignments])
  // Done ad-hoc services are payroll lines too; their line id is "s<service id>".
  const serviceById = useMemo(() => new Map(services.map(s => [s.id, s])), [services])
  const isSvcId = id => typeof id === 'string' && id[0] === 's'
  const splitIds = ids => ({ asg: ids.filter(id => !isSvcId(id)), svc: ids.filter(isSvcId).map(id => Number(id.slice(1))) })
  // ── All Earnings: permanent running ledger, one row per case/invoice ──
  const [rateMap, setRateMap] = useState({})
  useEffect(() => { loadRates().then(setRateMap) }, [])

  // Group every assigned evaluator by case (a case appears once it has an assignment).
  const caseGroups = useMemo(() => {
    const idx = new Map(); const out = []
    for (const a of assignments) {
      if (a.contractor_id == null) continue
      let g = idx.get(a.case_id)
      if (!g) { g = { case_id: a.case_id, caseRow: a.Cases || {}, items: [] }; idx.set(a.case_id, g); out.push(g) }
      g.items.push(a)
    }
    out.sort((x, y) => String(y.caseRow?.case_number || '').localeCompare(String(x.caseRow?.case_number || '')))
    return out
  }, [assignments])

  const invNo = c => c?.invoice_seq ? `${c.case_number || c.id}-${c.invoice_seq}` : (c?.case_number || '—')
  const evalRate = g => rateForLanguage(g.caseRow?.Language, rateMap)
  const expectedIncome = g => evalRate(g) * g.items.length

  // Flat, stable order of every editable date cell (district payment, then its evaluators).
  const cellOrder = useMemo(() => {
    const keys = []
    for (const g of caseGroups) { keys.push(`d:${g.case_id}`); for (const a of g.items) keys.push(`e:${a.id}`) }
    return keys
  }, [caseGroups])

  const [sel, setSel] = useState(new Set())      // selected cell keys
  const [active, setActive] = useState(null)     // anchor key
  const [clip, setClip] = useState(null)         // copied ISO date or ''
  const [editKey, setEditKey] = useState(null)   // cell being typed
  const [dateOverride, setDateOverride] = useState({}) // key -> ISO for instant display

  const cellVal = key => {
    if (key in dateOverride) return dateOverride[key]
    const [t, id] = key.split(':')
    if (t === 'd') { const g = caseGroups.find(x => String(x.case_id) === id); const d = g?.caseRow?.district_payment_date; return d ? String(d).slice(0, 10) : '' }
    if (id[0] === 's') { const sv = serviceById.get(Number(id.slice(1))); const d = sv?.paid_date; return d ? String(d).slice(0, 10) : '' }
    const a = assignmentById.get(Number(id)); const d = a?.paid_date; return d ? String(d).slice(0, 10) : ''
  }

  async function writeDates(keys, val) {
    if (!keys.length) return
    setDateOverride(prev => { const n = { ...prev }; keys.forEach(k => { n[k] = val || '' }); return n })
    setBusy(true); setMsg(null)
    const caseIds = keys.filter(k => k[0] === 'd').map(k => Number(k.slice(2)))
    const asgIds = keys.filter(k => k[0] === 'e' && k[2] !== 's').map(k => Number(k.slice(2)))
    let err = null
    if (caseIds.length) { const { error } = await supabase.from('Cases').update({ district_payment_date: val || null }).in('id', caseIds); if (error) err = error }
    if (asgIds.length) { const { error } = await supabase.from('Assignments').update(val ? { paid_date: val } : { paid_date: null, paid_notified_at: null }).in('id', asgIds); if (error) err = error }
    if (err) setMsg({ kind: 'danger', text: err.message })
    else setMsg({ kind: 'success', text: `Date ${val ? 'set' : 'cleared'} for ${keys.length} cell${keys.length === 1 ? '' : 's'}.` })
    onChanged(); setBusy(false)
  }

  function cellClick(e, key) {
    e.stopPropagation()
    if (e.shiftKey && active) {
      const a = cellOrder.indexOf(active), b = cellOrder.indexOf(key)
      if (a !== -1 && b !== -1) { const [lo, hi] = a < b ? [a, b] : [b, a]; setSel(new Set(cellOrder.slice(lo, hi + 1))) }
    } else if (e.ctrlKey || e.metaKey) {
      setSel(prev => { const n = new Set(prev); n.has(key) ? n.delete(key) : n.add(key); return n }); setActive(key)
    } else { setSel(new Set([key])); setActive(key) }
  }

  useEffect(() => {
    function onKey(e) {
      const t = e.target
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return
      if (!sel.size) return
      const meta = e.ctrlKey || e.metaKey; const key = e.key.toLowerCase()
      if (meta && key === 'c') { const v = active ? cellVal(active) : ''; setClip(v); try { navigator.clipboard.writeText(fmtDate(v) || '') } catch { /* ignore */ } setMsg({ kind: 'info', text: v ? `Copied ${fmtDate(v)}` : 'Copied (blank)' }); e.preventDefault() }
      else if (meta && key === 'v') { if (clip != null) writeDates([...sel], clip); e.preventDefault() }
      else if (meta && key === 'd') { writeDates([...sel], active ? cellVal(active) : ''); e.preventDefault() }
      else if (key === 'delete' || key === 'backspace') { writeDates([...sel], ''); e.preventDefault() }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [sel, active, clip, caseGroups, dateOverride])

  const dateCell = (key) => {
    if (editKey === key) {
      return <DateEdit value={cellVal(key)} disabled={busy}
        onSave={v => { setEditKey(null); if (v !== cellVal(key)) writeDates([key], v) }} onCancel={() => setEditKey(null)} />
    }
    const v = cellVal(key); const isSel = sel.has(key); const isActive = active === key
    return (
      <span onClick={e => cellClick(e, key)} onDoubleClick={e => { e.stopPropagation(); setEditKey(key) }}
        title="Click to select · double-click to set a date · Ctrl+C / Ctrl+V to copy across selected cells"
        style={{
          display: 'inline-block', minWidth: 96, textAlign: 'center', cursor: 'cell', userSelect: 'none',
          padding: '3px 8px', borderRadius: 6, fontSize: 12.5, fontVariantNumeric: 'tabular-nums',
          border: `1px solid ${isSel ? 'var(--accent)' : 'var(--border)'}`, background: isSel ? 'var(--accent-light)' : '#fff',
          boxShadow: isActive ? 'inset 0 0 0 1px var(--accent)' : 'none', color: v ? 'var(--green)' : '#9aa1ab', fontWeight: v ? 650 : 400,
        }}>
        {v ? fmtDate(v) : '— set'}
      </span>
    )
  }

  const ledgerTotals = useMemo(() => {
    let income = 0, dPaid = 0, evalPaid = 0, evalCount = 0
    for (const g of caseGroups) {
      income += expectedIncome(g)
      if (cellVal(`d:${g.case_id}`)) dPaid++
      for (const a of g.items) { evalCount++; if (cellVal(`e:${a.id}`)) evalPaid++ }
    }
    return { income, dPaid, evalPaid, evalCount }
  }, [caseGroups, rateMap, dateOverride])

  // ── Monthly payroll: one line per evaluator per case. A report belongs to the payroll month
  // whose window (26th of the prior month → 25th) contains the day it was received. ──
  const earningByAsg = useMemo(() => new Map(earnings.map(e => [e.assignment_id, e])), [earnings])
  const caseInfoById = useMemo(() => { const m = new Map(); for (const a of assignments) if (a.Cases && !m.has(a.case_id)) m.set(a.case_id, a.Cases); return m }, [assignments])
  const paidOf = id => cellVal(`e:${id}`)
  // Which payroll month a line belongs to: once it has a paid date, the month that date falls
  // in (same 26th→25th window); until then, the month the report was received.
  const lineMonth = l => { const paid = paidOf(l.id); return paid ? payrollMonthOf(paid) : l.month }
  const payLines = useMemo(() => assignments
    .filter(a => a.contractor_id != null && a.submitted_at)
    .map(a => {
      const k = contractorById.get(a.contractor_id) || a.Contractors || {}
      const e = earningByAsg.get(a.id)
      const uploaded = receivedISO(a.submitted_at)
      const received = a.payroll_date ? String(a.payroll_date).slice(0, 10) : uploaded
      return {
        id: a.id, case_id: a.case_id, month: payrollMonthOf(received), received, uploaded, adjusted: !!a.payroll_date, contractor_id: a.contractor_id,
        evaluator: k.name || '—', field: a.eval_type || '—',
        case_number: a.Cases?.case_number || '', student: a.Cases?.Student_name || '',
        method: k.preferred_payment_method || '',
        notified: a.paid_notified_at || null,   // when the evaluator was told this line was paid
        // Approved reports carry a recorded earning; otherwise use the evaluator's current rate.
        amount: e ? Number(e.amount || 0) : parseRate(k.current_rate),
        note: e?.note || '',   // explanation of a one-time adjustment to this line, if any
        district: a.Cases?.School_district || '',
      }
    }).concat(services.filter(s => s.status === 'completed' && s.contractor_id != null).map(s => {
      const k = contractorById.get(s.contractor_id) || {}
      const c = caseInfoById.get(s.case_id) || {}
      const uploaded = receivedISO(s.completed_at)
      const received = s.payroll_date ? String(s.payroll_date).slice(0, 10) : uploaded
      return {
        id: `s${s.id}`, svcId: s.id, adhoc: true, case_id: s.case_id, month: payrollMonthOf(received), received, uploaded, adjusted: !!s.payroll_date, contractor_id: s.contractor_id,
        evaluator: k.name || '—', field: `${s.service_type} (ad-hoc)`, detail: s.description || '',
        case_number: c.case_number || '', student: c.Student_name || '', district: c.School_district || '',
        method: k.preferred_payment_method || '', notified: s.paid_notified_at || null,
        amount: Number(s.rate || 0), note: '',
      }
    })), [assignments, contractorById, earningByAsg, services, caseInfoById])
  const lineSort = (x, y) => x.field.localeCompare(y.field) || x.evaluator.localeCompare(y.evaluator) || x.student.localeCompare(y.student)
  const monthLabel = ym => { const [y, m] = String(ym || '').split('-').map(Number); return (y && m) ? new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) : (ym || '—') }

  const [archives, setArchives] = useState([])
  async function loadArchives() {
    const { data } = await supabase.from('payroll_archives').select('*').order('month', { ascending: false })
    setArchives(data || [])
  }
  useEffect(() => { loadArchives() }, [])
  const archiveByMonth = useMemo(() => new Map(archives.map(r => [r.month, r])), [archives])

  // Months that have at least one received report, newest first, with unpaid counts.
  const payMonths = useMemo(() => {
    const m = new Map()
    for (const l of payLines) {
      const lm = lineMonth(l)
      const g = m.get(lm) || { month: lm, count: 0, unpaid: 0 }
      g.count++; if (!paidOf(l.id)) g.unpaid++
      m.set(lm, g)
    }
    return [...m.values()].sort((x, y) => y.month.localeCompare(x.month))
  }, [payLines, dateOverride])

  // Quarters with reports, newest first (built from the payroll months above).
  const payQuarters = useMemo(() => {
    const m = new Map()
    for (const pm of payMonths) {
      const q = payrollQuarterOf(pm.month)
      const g = m.get(q) || { quarter: q, count: 0, unpaid: 0 }
      g.count += pm.count; g.unpaid += pm.unpaid
      m.set(q, g)
    }
    return [...m.values()].sort((x, y) => y.quarter.localeCompare(x.quarter))
  }, [payMonths])

  const [payPeriod, setPayPeriod] = useState('month') // month | quarter
  const [payQuarter, setPayQuarter] = useState(null)
  const [payMonth, setPayMonth] = useState(null)
  const [payEval, setPayEval] = useState('')
  const [payFields, setPayFields] = useState([])        // fields ticked in the Field column menu ([] = all)
  const [fieldMenuOpen, setFieldMenuOpen] = useState(false)
  useEffect(() => {
    if (!fieldMenuOpen) return
    const close = () => setFieldMenuOpen(false)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [fieldMenuOpen])
  const [payStatus, setPayStatus] = useState('all') // all | unpaid | paid
  const [payPaidDate, setPayPaidDate] = useState('') // '' = any | 'none' = not paid yet | 'YYYY-MM-DD'
  const [picked, setPicked] = useState(new Set())    // selected assignment ids
  const [payDate, setPayDate] = useState(todayISO())
  const [viewArchive, setViewArchive] = useState(null)
  // Default to the payroll period we're currently in if it has reports, else the newest one.
  const month = payMonth || (payMonths.find(m => m.month === payrollMonthOf(todayISO())) || payMonths[0])?.month || ''
  const quarter = payQuarter || payrollQuarterOf(month)
  const isQuarter = payPeriod === 'quarter'
  // The payroll months on screen: one month, or the three months of the chosen quarter.
  const periodMonths = isQuarter ? payrollQuarterMonths(quarter) : (month ? [month] : [])
  const periodLabel = isQuarter ? payrollQuarterLabel(quarter) : monthLabel(month)
  const monthLines = useMemo(() => payLines.filter(l => periodMonths.includes(lineMonth(l))).sort(lineSort), [payLines, periodMonths.join(','), dateOverride])
  const paidDay = l => String(paidOf(l.id) || '').slice(0, 10)
  const visibleLines = monthLines.filter(l =>
    (!payEval || l.evaluator === payEval) && (payFields.length === 0 || payFields.includes(l.field)) &&
    (payStatus === 'all' || (payStatus === 'paid') === !!paidOf(l.id)) &&
    (!payPaidDate || (payPaidDate === 'none' ? !paidDay(l) : paidDay(l) === payPaidDate)))
  // The dates payments went out in this payroll month, oldest first, with how many and how much.
  const paidDateOptions = useMemo(() => {
    const m = new Map()
    for (const l of monthLines) {
      const d = paidDay(l)
      if (!d) continue
      const cur = m.get(d) || { date: d, count: 0, total: 0 }
      cur.count++; cur.total += Number(l.amount || 0)
      m.set(d, cur)
    }
    return [...m.values()].sort((x, y) => x.date.localeCompare(y.date))
  }, [monthLines, dateOverride])
  // Click-to-sort on Evaluator / Field / Student Name. Default: grouped by field, A→Z.
  const [paySort, setPaySort] = useState({ col: 'field', dir: 'asc' })
  const sortBy = col => setPaySort(p => p.col === col ? { col, dir: p.dir === 'asc' ? 'desc' : 'asc' } : { col, dir: 'asc' })
  const sortedLines = [...visibleLines].sort((x, y) =>
    (String(x[paySort.col] || '').localeCompare(String(y[paySort.col] || '')) * (paySort.dir === 'asc' ? 1 : -1)) || lineSort(x, y))
  const sortTh = (col, label) => (
    <th onClick={() => sortBy(col)} style={{ cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap' }}
      title={`Sort by ${label.toLowerCase()} — click again to reverse`}>
      {label} <span style={{ color: paySort.col === col ? 'var(--accent)' : '#b6bcc5' }}>{paySort.col === col ? (paySort.dir === 'asc' ? '▲' : '▼') : '↕'}</span>
    </th>
  )
  const evalOptions = [...new Set(monthLines.map(l => l.evaluator))].sort((x, y) => x.localeCompare(y))
  const fieldOptions = [...new Set(monthLines.map(l => l.field))].sort((x, y) => x.localeCompare(y))
  const fieldCount = f => monthLines.filter(l => l.field === f).length
  // Excel-style Field header: click for sort order and a tick-list of the fields in this period.
  const fieldTh = (
    <th style={{ whiteSpace: 'nowrap' }}>
      <span style={{ cursor: 'pointer', userSelect: 'none' }} title="Sort or filter by field"
        onClick={e => { e.stopPropagation(); setFieldMenuOpen(o => !o) }}>
        Field{' '}
        <span style={{ color: paySort.col === 'field' ? 'var(--accent)' : '#b6bcc5' }}>{paySort.col === 'field' ? (paySort.dir === 'asc' ? '▲' : '▼') : '↕'}</span>
        {payFields.length > 0 && <span style={{ color: 'var(--accent)' }}> •</span>}
        <span style={{ color: 'var(--muted)' }}> ▾</span>
      </span>
      {fieldMenuOpen && (
        <div onClick={e => e.stopPropagation()}
          style={{ position: 'absolute', top: '100%', left: 0, zIndex: 20, background: '#fff', border: '1px solid var(--border)', borderRadius: 6, boxShadow: '0 4px 16px rgba(0,0,0,.18)', padding: 8, minWidth: 210, textAlign: 'left', textTransform: 'none', letterSpacing: 0, fontWeight: 400 }}>
          <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => setPaySort({ col: 'field', dir: 'asc' })}>↑ A→Z</button>
            <button className="btn btn-ghost btn-sm" onClick={() => setPaySort({ col: 'field', dir: 'desc' })}>↓ Z→A</button>
          </div>
          <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 5, padding: '4px 6px' }}>
            {fieldOptions.length === 0 && <div style={{ fontSize: 12, color: '#888' }}>No fields</div>}
            {fieldOptions.map(f => (
              <label key={f} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, padding: '2px 0', cursor: 'pointer' }}>
                <input type="checkbox" checked={payFields.length === 0 || payFields.includes(f)}
                  onChange={() => setPayFields(p => {
                    // Starting from "all": unticking one means "everything except this".
                    const cur = p.length === 0 ? fieldOptions : p
                    const next = cur.includes(f) ? cur.filter(x => x !== f) : [...cur, f]
                    return next.length === fieldOptions.length ? [] : next
                  })} />
                {f || '—'} <span style={{ color: 'var(--muted)', fontSize: 12 }}>({fieldCount(f)})</span>
              </label>
            ))}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6 }}>
            <span className="tbl-link" style={{ fontSize: 12 }} onClick={() => setPayFields([])}>Select all</span>
            <span className="tbl-link" style={{ fontSize: 12 }} onClick={() => setFieldMenuOpen(false)}>Close</span>
          </div>
        </div>
      )}
    </th>
  )
  const sumOf = arr => arr.reduce((n, l) => n + Number(l.amount || 0), 0)
  const monthUnpaid = monthLines.filter(l => !paidOf(l.id))
  // Archiving is per payroll month, so these only apply in the month view.
  const monthAllPaid = !isQuarter && monthLines.length > 0 && monthUnpaid.length === 0
  const monthArchive = isQuarter ? null : archiveByMonth.get(month)
  const pickedVisible = visibleLines.filter(l => picked.has(l.id))
  const visibleUnpaid = visibleLines.filter(l => !paidOf(l.id))
  const allUnpaidPicked = visibleUnpaid.length > 0 && visibleUnpaid.every(l => picked.has(l.id))
  const resetFilters = () => { setPicked(new Set()); setPayEval(''); setPayFields([]); setPayPaidDate('') }
  const pickMonth = m => { setPayMonth(m); resetFilters() }
  const pickQuarter = q => { setPayQuarter(q); resetFilters() }
  const pickPeriod = p => { setPayPeriod(p); if (p === 'quarter') setPayQuarter(payrollQuarterOf(month)); resetFilters() }
  const togglePick = id => setPicked(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  const toggleAll = () => setPicked(allUnpaidPicked ? new Set() : new Set(visibleUnpaid.map(l => l.id)))

  const archiveRowsFor = (m, paidFor = l => paidOf(l.id)) => payLines.filter(l => (paidFor(l) ? payrollMonthOf(paidFor(l)) : l.month) === m).sort(lineSort).map(l => ({
    evaluator: l.evaluator, field: l.field, case_number: l.case_number, student: l.student,
    payment_method: l.method, amount: l.amount, report_received: l.received, date_paid: paidFor(l) || '',
  }))
  // Export only the evaluations the filters leave on screen, in the table's order.
  const filtersOn = !!payEval || payFields.length > 0 || payStatus !== 'all' || !!payPaidDate
  const exportFiltered = () => {
    const toRow = l => ({ evaluator: l.evaluator, field: l.field, case_number: l.case_number, student: l.student,
      payment_method: l.method, amount: l.amount, report_received: l.received, date_paid: paidOf(l.id) || '' })
    const slug = v => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    const tag = [
      payPaidDate ? (payPaidDate === 'none' ? 'not-paid' : `paid-${payPaidDate}`) : '',
      !payPaidDate && payStatus !== 'all' ? payStatus : '',
      payEval ? slug(payEval) : '',
      payFields.length ? slug(payFields.join(' ')) : '',
    ].filter(Boolean).join('-') || 'filtered'
    if (isQuarter) exportPayrollQuarterToExcel(quarter, `${payrollQuarterLabel(quarter)} (filtered)`,
      periodMonths.map(m => ({ month: m, rows: sortedLines.filter(l => lineMonth(l) === m).map(toRow) })), tag)
    else exportPayrollToExcel(month, sortedLines.map(toRow), tag)
  }
  async function archiveMonth(m, paidFor) {
    const rows = archiveRowsFor(m, paidFor)
    const { error } = await supabase.from('payroll_archives').upsert({
      month: m, archived_at: new Date().toISOString(), row_count: rows.length,
      total: rows.reduce((n, r) => n + Number(r.amount || 0), 0), rows,
    })
    if (error) { setMsg({ kind: 'danger', text: `Could not archive ${monthLabel(m)}: ${error.message}` }); return false }
    await loadArchives()
    return true
  }
  async function archiveNow() {
    setBusy(true); setMsg(null)
    if (await archiveMonth(month)) setMsg({ kind: 'success', text: `${monthLabel(month)} payroll archived — it's saved below and can be exported to Excel any time.` })
    setBusy(false)
  }

  // Mark (or clear, with date '') the paid date on a set of evaluator lines. Once every
  // line in the month is paid, the month is archived automatically.
  async function setPaid(ids, date) {
    if (!ids.length) return
    if (date == null) { setMsg({ kind: 'warn', text: 'Pick a paid date first.' }); return }
    setBusy(true); setMsg(null)
    const split = splitIds(ids)
    for (let i = 0; i < split.asg.length; i += 200) {
      const chunk = split.asg.slice(i, i + 200)
      const { error } = await supabase.from('Assignments').update(date ? { paid_date: date } : { paid_date: null, paid_notified_at: null }).in('id', chunk)
      if (error) { setMsg({ kind: 'danger', text: error.message }); onChanged(); setBusy(false); return }
      // Keep the contractor's "My Earnings" status in step.
      await supabase.from('contractor_earnings').update({ status: date ? 'paid' : 'pending' }).in('assignment_id', chunk)
    }
    // Ad-hoc services (their earning row follows automatically in the database).
    for (let i = 0; i < split.svc.length; i += 200) {
      const { error } = await supabase.from('adhoc_services').update(date ? { paid_date: date } : { paid_date: null, paid_notified_at: null }).in('id', split.svc.slice(i, i + 200))
      if (error) { setMsg({ kind: 'danger', text: error.message }); onChanged(); setBusy(false); return }
    }
    setDateOverride(prev => { const n = { ...prev }; ids.forEach(id => { n[`e:${id}`] = date || '' }); return n })
    if (!date) setJustNotified(prev => { const n = new Set(prev); ids.forEach(id => n.delete(id)); return n })
    // Keep the ticked rows selected so "Notify selected" can follow straight after "Mark selected paid".
    let note = ''
    if (date) {
      // Archive any month on screen (one, or each month of the quarter) that is now fully paid.
      const idSet = new Set(ids)
      const paidFor = l => idSet.has(l.id) ? date : paidOf(l.id)
      const archived = []
      for (const m of periodMonths) {
        const lines = payLines.filter(l => (paidFor(l) ? payrollMonthOf(paidFor(l)) : l.month) === m)
        const wasArchived = archiveByMonth.has(m)
        if (lines.length > 0 && lines.every(l => paidFor(l)) && (!isQuarter || !wasArchived) && await archiveMonth(m, paidFor)) archived.push(monthLabel(m))
      }
      if (archived.length) note = ` Every ${archived.join(' and ')} evaluation is now paid — ${archived.length === 1 ? 'the month has' : 'those months have'} been archived below.`
    }
    const movedTo = date && !periodMonths.includes(payrollMonthOf(date)) ? ` They now sit in ${monthLabel(payrollMonthOf(date))} payroll (the month that paid date falls in).` : ''
    setMsg({ kind: 'success', text: (date ? `Marked ${ids.length} evaluation${ids.length === 1 ? '' : 's'} paid on ${fmtDate(date)}.` : `Cleared the paid date on ${ids.length} evaluation${ids.length === 1 ? '' : 's'}.`) + movedTo + note })
    onChanged(); setBusy(false)
  }

  // ── Notify evaluators, inside their portal, about lines that have been marked paid ──
  const [notifyOpen, setNotifyOpen] = useState(false)       // confirmation dialog
  const [justNotified, setJustNotified] = useState(new Set()) // line ids notified this session
  // Scope: if any rows are ticked, only those evaluators are notified; otherwise every
  // paid-but-not-yet-announced line in the month. Lines that are unpaid or already
  // announced are skipped either way.
  const notifySelected = pickedVisible.length > 0
  // With no ticks, the "Date paid" filter narrows it to the lines paid on that date.
  const notifyDate = payPaidDate && payPaidDate !== 'none' ? payPaidDate : ''
  const notifyPool = notifySelected ? pickedVisible
    : payPaidDate ? monthLines.filter(l => notifyDate && paidDay(l) === notifyDate) : monthLines
  const notifyGroups = (() => {
    const m = new Map()
    for (const l of notifyPool) {
      const paid = paidOf(l.id)
      if (!paid || l.notified || justNotified.has(l.id)) continue
      const g = m.get(l.contractor_id) || {
        contractor_id: l.contractor_id, evaluator: l.evaluator, method: l.method,
        hasLogin: !!contractorById.get(l.contractor_id)?.user_id,
        hasEmail: !!String(contractorById.get(l.contractor_id)?.email || '').trim(), lines: [],
      }
      g.lines.push({ ...l, paid })
      m.set(l.contractor_id, g)
    }
    return [...m.values()].sort((x, y) => x.evaluator.localeCompare(y.evaluator))
  })()
  const notifyLineCount = notifyGroups.reduce((n, g) => n + g.lines.length, 0)
  // Ticked rows that won't get a notice (not paid, or already announced).
  const notifySkipped = notifySelected ? pickedVisible.filter(l => !paidOf(l.id) || l.notified || justNotified.has(l.id)).length : 0

  async function sendPaidNotifications() {
    if (!notifyGroups.length) { setNotifyOpen(false); return }
    setBusy(true); setMsg(null)
    const rows = notifyGroups.map(g => {
      const total = sumOf(g.lines)
      const dates = [...new Set(g.lines.map(l => l.paid))]
      const notes = g.lines.filter(l => l.note).map(l => `${l.case_number || l.student}${l.field ? ` (${l.field})` : ''}: ${l.note}`)
      return {
        contractor_id: g.contractor_id, kind: 'payment',
        title: `Payment sent — ${monthLabel(month)} payroll`,
        body: `You were paid $${total.toLocaleString()} for ${g.lines.length} evaluation${g.lines.length === 1 ? '' : 's'}`
          + (dates.length === 1 ? ` on ${fmtDate(dates[0])}` : '') + (g.method ? ` via ${g.method}` : '') + '.'
          + (notes.length ? ` Note — ${notes.join(' ')}` : ''),
        details: {
          month, total,
          lines: g.lines.map(l => ({ case_number: l.case_number, student: l.student, field: l.adhoc && l.detail ? `${l.field.replace(' (ad-hoc)', '')} — ${l.detail} (ad-hoc)` : l.field, amount: l.amount, date_paid: l.paid, ...(l.note ? { note: l.note } : {}) })),
        },
      }
    })
    const { data: inserted, error } = await supabase.from('contractor_notifications').insert(rows).select('id')
    if (error) { setMsg({ kind: 'danger', text: `Notifications were not sent: ${error.message}` }); setNotifyOpen(false); setBusy(false); return }
    // Stamp the lines so the same payment is never announced twice.
    const ids = notifyGroups.flatMap(g => g.lines.map(l => l.id))
    const stamp = new Date().toISOString()
    const nsplit = splitIds(ids)
    for (let i = 0; i < nsplit.asg.length; i += 200) {
      await supabase.from('Assignments').update({ paid_notified_at: stamp }).in('id', nsplit.asg.slice(i, i + 200))
    }
    for (let i = 0; i < nsplit.svc.length; i += 200) {
      await supabase.from('adhoc_services').update({ paid_notified_at: stamp }).in('id', nsplit.svc.slice(i, i + 200))
    }
    setJustNotified(prev => new Set([...prev, ...ids]))
    // Email each evaluator the same notice (every case and amount), to their email on file.
    let emailNote = ''
    try {
      const { data: em, error: emErr } = await supabase.functions.invoke('notify-payment-sent', { body: { notification_ids: (inserted || []).map(r => r.id) } })
      if (emErr || !em?.success) emailNote = ` ⚠ Emails were not sent: ${emErr?.message || em?.error || 'unknown error'}.`
      else {
        const miss = (em.results || []).filter(r => r.status === 'no_email' || r.status === 'failed')
        emailNote = ` Emailed ${em.sent} evaluator${em.sent === 1 ? '' : 's'}.`
          + (miss.length ? ` ⚠ Not emailed: ${miss.map(r => `${r.name} (${r.status === 'no_email' ? 'no email on file' : 'send failed'})`).join(', ')}.` : '')
      }
    } catch (e) { emailNote = ` ⚠ Emails were not sent: ${e.message}.` }
    setNotifyOpen(false)
    setMsg({ kind: emailNote.includes('⚠') ? 'warn' : 'success', text: `Notified ${rows.length} evaluator${rows.length === 1 ? '' : 's'} in their portal about ${ids.length} paid evaluation${ids.length === 1 ? '' : 's'}.${emailNote}` })
    onChanged(); setBusy(false)
  }

  // Office corrections to a single line: the date it counts as received (moves it to that
  // month's payroll) or its paid date.
  const [editRecvId, setEditRecvId] = useState(null)
  const [editPaidId, setEditPaidId] = useState(null)
  async function setReceivedDate(l, val) {
    setEditRecvId(null)
    if ((val || '') === (l.adjusted ? l.received : '')) return
    setBusy(true); setMsg(null)
    const { error } = l.adhoc
      ? await supabase.from('adhoc_services').update({ payroll_date: val || null }).eq('id', l.svcId)
      : await supabase.from('Assignments').update({ payroll_date: val || null }).eq('id', l.id)
    if (error) setMsg({ kind: 'danger', text: error.message })
    else if (val) setMsg({ kind: 'success', text: `${l.evaluator} — ${l.student || l.case_number}: now counted as received ${fmtDate(val)}, so it sits in ${monthLabel(payrollMonthOf(val))} payroll.` })
    else setMsg({ kind: 'info', text: `${l.evaluator} — ${l.student || l.case_number}: back to the upload date (${fmtDate(l.uploaded)}).` })
    onChanged(); setBusy(false)
  }

  // ── By Evaluator view: yearly accrued earnings per evaluator, click a name for the detail ──
  const [payView, setPayView] = useState('monthly')     // monthly | evaluators
  const thisYear = String(new Date().getFullYear())
  const [evalYear, setEvalYear] = useState(thisYear)
  const [evalSearch, setEvalSearch] = useState('')
  const [evalSel, setEvalSel] = useState(null)          // contractor identifier
  const [includeInactive, setIncludeInactive] = useState(false)
  const yearOptions = useMemo(() => {
    const ys = new Set(payLines.map(l => lineMonth(l).slice(0, 4)).filter(Boolean)); ys.add(thisYear)
    return [...ys].sort((a, b) => b.localeCompare(a))
  }, [payLines, dateOverride])
  // A line counts toward the year its payroll month falls in.
  const yearLines = payLines.filter(l => lineMonth(l).slice(0, 4) === evalYear)
  const evalRows = useMemo(() => {
    const m = new Map()
    for (const l of yearLines) {
      const g = m.get(l.contractor_id) || { contractor_id: l.contractor_id, count: 0, paid: 0, unpaid: 0, total: 0 }
      const amt = Number(l.amount || 0)
      g.count++; g.total += amt; if (paidOf(l.id)) g.paid += amt; else g.unpaid += amt
      m.set(l.contractor_id, g)
    }
    const q = evalSearch.trim().toLowerCase()
    return contractors
      .filter(k => includeInactive || k.active !== false || m.has(k.identifier))
      .filter(k => !q || (k.name || '').toLowerCase().includes(q))
      .map(k => ({ k, ...(m.get(k.identifier) || { contractor_id: k.identifier, count: 0, paid: 0, unpaid: 0, total: 0 }) }))
      .sort((a, b) => (a.k.name || '').localeCompare(b.k.name || ''))
  }, [yearLines, contractors, evalSearch, includeInactive, dateOverride])
  const evalDetailLines = evalSel == null ? [] : yearLines.filter(l => l.contractor_id === evalSel)
    .sort((x, y) => lineMonth(y).localeCompare(lineMonth(x)) || y.received.localeCompare(x.received) || x.student.localeCompare(y.student))
  const evalTotals = { total: sumOf(evalRows.map(r => ({ amount: r.total }))), paid: sumOf(evalRows.map(r => ({ amount: r.paid }))), unpaid: sumOf(evalRows.map(r => ({ amount: r.unpaid }))) }

  async function setMethod(contractorId, method) {
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('Contractors').update({ preferred_payment_method: method || null }).eq('identifier', contractorId)
    if (error) setMsg({ kind: 'danger', text: error.message })
    onChanged(); setBusy(false)
  }

  return (
    <>
      {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}
      <div style={{ display: 'flex', gap: 8, marginBottom: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        {[['monthly', '📅 Monthly Payroll'], ['evaluators', '👤 By Evaluator']].map(([id, label]) => (
          <span key={id} className={`filter-chip ${payView === id ? 'active' : ''}`} onClick={() => { setPayView(id); setEvalSel(null) }}>{label}</span>
        ))}
      </div>

      {payView === 'evaluators' && evalSel == null && (() => {
        const k = null
        return (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="sec-head">
            <h3>Earnings by Evaluator — {evalYear}</h3>
            <div className="filter-bar" style={{ margin: 0 }}>
              <select value={evalYear} onChange={e => { setEvalYear(e.target.value); setEvalSel(null) }} title="Year (by payroll month)">
                {yearOptions.map(y => <option key={y} value={y}>{y}</option>)}
              </select>
              <input type="text" placeholder="🔍 Find an evaluator…" value={evalSearch} onChange={e => setEvalSearch(e.target.value)} />
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                <input type="checkbox" checked={includeInactive} onChange={e => setIncludeInactive(e.target.checked)} /> Include inactive evaluators
              </label>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap', fontSize: 13, marginBottom: 10 }}>
            <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Evaluators</span><strong>{evalRows.length}</strong></span>
            <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Accrued {evalYear}</span><strong style={{ fontVariantNumeric: 'tabular-nums' }}>${evalTotals.total.toLocaleString()}</strong></span>
            <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Paid</span><strong style={{ color: 'var(--green)', fontVariantNumeric: 'tabular-nums' }}>${evalTotals.paid.toLocaleString()}</strong></span>
            <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Unpaid</span><strong style={{ color: evalTotals.unpaid ? 'var(--red)' : undefined, fontVariantNumeric: 'tabular-nums' }}>${evalTotals.unpaid.toLocaleString()}</strong></span>
          </div>
          <div className="tbl-wrap sticky-head">
            <table>
              <thead><tr><th>Evaluator</th><th>Field</th><th>Payment Method</th><th style={{ textAlign: 'right' }}>Evaluations</th><th style={{ textAlign: 'right' }}>Paid</th><th style={{ textAlign: 'right' }}>Unpaid</th><th style={{ textAlign: 'right' }}>Total {evalYear}</th></tr></thead>
              <tbody>
                {evalRows.length === 0 && <tr><td colSpan={7} style={{ color: '#888' }}>No evaluators match.</td></tr>}
                {evalRows.map(r => (
                  <tr key={r.k.identifier} style={{ cursor: 'pointer', color: r.k.active === false ? 'var(--muted)' : undefined }} onClick={() => setEvalSel(r.k.identifier)} title="Click for this evaluator's cases and payments">
                    <td style={{ fontWeight: 600 }}><span className="tbl-link">{r.k.name}</span>{r.k.active === false && <span className="badge-s s-pending" style={{ marginLeft: 6, fontSize: 10 }}>Inactive</span>}</td>
                    <td>{r.k.field || '—'}</td>
                    <td>{r.k.preferred_payment_method || <span style={{ color: '#9aa1ab' }}>— not set</span>}</td>
                    <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{r.count}</td>
                    <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--green)' }}>${r.paid.toLocaleString()}</td>
                    <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: r.unpaid ? 'var(--red)' : undefined }}>${r.unpaid.toLocaleString()}</td>
                    <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 700 }}>${r.total.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
              {evalRows.length > 0 && (
                <tfoot><tr style={{ fontWeight: 700, background: '#f0f2f5' }}>
                  <td colSpan={3}>Total — {evalRows.length} evaluator{evalRows.length === 1 ? '' : 's'}</td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{evalRows.reduce((n, r) => n + r.count, 0)}</td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>${evalTotals.paid.toLocaleString()}</td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>${evalTotals.unpaid.toLocaleString()}</td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>${evalTotals.total.toLocaleString()}</td>
                </tr></tfoot>
              )}
            </table>
          </div>
        </div>
        )
      })()}

      {payView === 'evaluators' && evalSel != null && (() => {
        const k = contractorById.get(evalSel) || {}
        const paidTot = sumOf(evalDetailLines.filter(l => paidOf(l.id)))
        const tot = sumOf(evalDetailLines)
        return (
          <div className="card" style={{ marginBottom: 14, border: '2px solid var(--accent)' }}>
            <div className="sec-head">
              <h3>{k.name || 'Evaluator'} — {evalYear} earnings</h3>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <select value={evalYear} onChange={e => setEvalYear(e.target.value)} style={{ padding: '4px 8px', fontSize: 13, border: '1px solid var(--border)', borderRadius: 5, background: '#fff' }}>
                  {yearOptions.map(y => <option key={y} value={y}>{y}</option>)}
                </select>
                <button className="btn btn-ghost btn-sm" disabled={evalDetailLines.length === 0}
                  onClick={() => exportEvaluatorYearToExcel(k.name || 'evaluator', evalYear, evalDetailLines.map(l => ({ ...l, paid: paidOf(l.id), month: lineMonth(l) })))}>⬇ Export to Excel</button>
                <button className="btn btn-ghost btn-sm" onClick={() => setEvalSel(null)}>← All evaluators</button>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap', fontSize: 13, marginBottom: 10 }}>
              <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Field</span><strong>{k.field || '—'}</strong></span>
              <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Payment method</span><strong>{k.preferred_payment_method || '— not set'}</strong></span>
              <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Rate</span><strong>{k.current_rate ? `$${parseRate(k.current_rate).toLocaleString()}` : '—'}</strong></span>
              <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Evaluations</span><strong>{evalDetailLines.length}</strong></span>
              <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Paid</span><strong style={{ color: 'var(--green)', fontVariantNumeric: 'tabular-nums' }}>${paidTot.toLocaleString()}</strong></span>
              <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Unpaid</span><strong style={{ color: tot - paidTot ? 'var(--red)' : undefined, fontVariantNumeric: 'tabular-nums' }}>${(tot - paidTot).toLocaleString()}</strong></span>
              <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Total {evalYear}</span><strong style={{ fontVariantNumeric: 'tabular-nums' }}>${tot.toLocaleString()}</strong></span>
            </div>
            <div className="tbl-wrap sticky-head">
              <table>
                <thead><tr><th>Payroll Month</th><th>Case #</th><th>Student</th><th>District</th><th>Evaluation</th><th>Report Rec'd</th><th style={{ textAlign: 'right' }}>Amount</th><th>Date Paid</th></tr></thead>
                <tbody>
                  {evalDetailLines.length === 0 && <tr><td colSpan={8} style={{ color: '#888' }}>No evaluations for {k.name} in {evalYear}.</td></tr>}
                  {evalDetailLines.map((l, i) => {
                    const paid = paidOf(l.id)
                    const lm = lineMonth(l)
                    const newMonth = i === 0 || lineMonth(evalDetailLines[i - 1]) !== lm
                    return (
                      <tr key={l.id} style={newMonth ? { borderTop: '2px solid var(--border)' } : undefined}>
                        <td style={{ whiteSpace: 'nowrap', fontWeight: newMonth ? 700 : 400, color: newMonth ? undefined : 'transparent' }}>{monthLabel(lm)}</td>
                        <td style={{ whiteSpace: 'nowrap' }}><span className="tbl-link" onClick={() => openCase(l.case_id)}>{l.case_number || '—'}</span></td>
                        <td><span className="tbl-link" onClick={() => openCase(l.case_id)}>{l.student || '—'}</span></td>
                        <td>{l.district || '—'}</td>
                        <td>{l.field}{l.detail && <div style={{ fontSize: 11, color: "#666" }}>{l.detail}</div>}</td>
                        <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(l.received)}</td>
                        <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }} title={l.note || undefined}>${Number(l.amount || 0).toLocaleString()}{l.note && <div style={{ fontSize: 11, color: '#92400e', fontVariantNumeric: 'normal', maxWidth: 220, marginLeft: 'auto', whiteSpace: 'normal' }}>{l.note}</div>}</td>
                        <td style={{ whiteSpace: 'nowrap' }}>{paid ? <span className="badge-s s-completed">Paid {fmtDate(paid)}</span> : <span className="badge-s s-pending">Unpaid</span>}</td>
                      </tr>
                    )
                  })}
                </tbody>
                {evalDetailLines.length > 0 && (
                  <tfoot><tr style={{ fontWeight: 700, background: '#f0f2f5' }}>
                    <td colSpan={6}>Total {evalYear} — {evalDetailLines.length} evaluation{evalDetailLines.length === 1 ? '' : 's'}</td>
                    <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>${tot.toLocaleString()}</td>
                    <td>${paidTot.toLocaleString()} paid</td>
                  </tr></tfoot>
                )}
              </table>
            </div>
          </div>
        )
      })()}

      {payView === 'monthly' && <>
      <div className="card" style={{ marginBottom: 14 }}>
        <div className="sec-head">
          <h3>{isQuarter ? 'Quarterly' : 'Monthly'} Payroll{periodLabel ? ` — ${periodLabel}` : ''}</h3>
          <div className="filter-bar" style={{ margin: 0 }}>
            {[['month', 'Month'], ['quarter', 'Quarter']].map(([id, label]) => (
              <span key={id} className={`filter-chip ${payPeriod === id ? 'active' : ''}`} onClick={() => pickPeriod(id)}
                title={id === 'quarter' ? 'Show three payroll months together (Q1 = Jan, Feb, Mar payroll months)' : 'Show one payroll month'}>{label}</span>
            ))}
            {isQuarter ? (
              <select value={quarter} onChange={e => pickQuarter(e.target.value)} title="Payroll quarter — the three payroll months shown in brackets">
                {payQuarters.length === 0 && <option value="">No reports received yet</option>}
                {payQuarters.map(q => (
                  <option key={q.quarter} value={q.quarter}>
                    {payrollQuarterLabel(q.quarter)} — {q.unpaid ? `${q.unpaid} unpaid` : 'all paid'}
                  </option>
                ))}
              </select>
            ) : (
              <select value={month} onChange={e => pickMonth(e.target.value)} title={`Payroll month — covers reports received from the ${PAYROLL_CUTOFF_DAY + 1}th of the prior month through the ${PAYROLL_CUTOFF_DAY}th`}>
                {payMonths.length === 0 && <option value="">No reports received yet</option>}
                {payMonths.map(m => (
                  <option key={m.month} value={m.month}>
                    {monthLabel(m.month)} — {m.unpaid ? `${m.unpaid} unpaid` : 'all paid'}{archiveByMonth.has(m.month) ? ' · archived' : ''}
                  </option>
                ))}
              </select>
            )}
            <select value={payEval} onChange={e => setPayEval(e.target.value)}>
              <option value="">All evaluators</option>
              {evalOptions.map(n => <option key={n} value={n}>{n}</option>)}
            </select>
            <select value={payPaidDate} onChange={e => setPayPaidDate(e.target.value)} title="Show only the evaluations paid on one date">
              <option value="">Any date paid</option>
              {paidDateOptions.map(o => (
                <option key={o.date} value={o.date}>Paid {fmtDate(o.date)} — {o.count} · ${o.total.toLocaleString()}</option>
              ))}
              <option value="none">Not paid yet</option>
            </select>
            {[['all', 'All'], ['unpaid', 'Unpaid'], ['paid', 'Paid']].map(([id, label]) => (
              <span key={id} className={`filter-chip ${payStatus === id ? 'active' : ''}`} onClick={() => setPayStatus(id)}>{label}</span>
            ))}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap', fontSize: 13, marginBottom: 10 }}>
          {periodMonths.length > 0 && <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Reports received</span><strong>{
            isQuarter
              ? `${payrollPeriodLabel(periodMonths[0]).split(' – ')[0]} – ${payrollPeriodLabel(periodMonths[periodMonths.length - 1]).split(' – ')[1]}`
              : payrollPeriodLabel(month)}</strong></span>}
          <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Evaluations</span><strong>{monthLines.length}</strong></span>
          <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>{isQuarter ? 'Quarter total' : 'Month total'}</span><strong style={{ fontVariantNumeric: 'tabular-nums' }}>${sumOf(monthLines).toLocaleString()}</strong></span>
          <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Paid</span><strong style={{ color: 'var(--green)', fontVariantNumeric: 'tabular-nums' }}>${(sumOf(monthLines) - sumOf(monthUnpaid)).toLocaleString()}</strong></span>
          <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Unpaid</span><strong style={{ color: monthUnpaid.length ? 'var(--red)' : undefined, fontVariantNumeric: 'tabular-nums' }}>${sumOf(monthUnpaid).toLocaleString()} ({monthUnpaid.length})</strong></span>
          {monthArchive && <span className="badge-s s-completed">Archived {fmtDate(receivedISO(monthArchive.archived_at))}</span>}
          {payPaidDate && (
            <span style={{ background: 'var(--accent-light)', borderRadius: 5, padding: '1px 8px' }}>
              <span style={{ color: 'var(--muted)', marginRight: 6 }}>{payPaidDate === 'none' ? 'Not paid yet' : `Paid ${fmtDate(payPaidDate)}`}</span>
              <strong style={{ fontVariantNumeric: 'tabular-nums' }}>${sumOf(visibleLines).toLocaleString()} ({visibleLines.length})</strong>
              <span className="tbl-link" style={{ marginLeft: 8, fontSize: 12 }} onClick={() => setPayPaidDate('')}>clear</span>
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
          <label style={{ fontSize: 12, color: '#555', display: 'inline-flex', alignItems: 'center', gap: 6 }}>Date paid
            <input type="date" value={payDate} onChange={e => setPayDate(e.target.value)} style={{ padding: '4px 6px', fontSize: 13, border: '1px solid var(--border)', borderRadius: 5 }} />
          </label>
          <button className="btn btn-primary btn-sm" disabled={busy || !payDate || pickedVisible.length === 0} onClick={() => setPaid(pickedVisible.map(l => l.id), payDate)}>
            ✓ Mark selected paid ({pickedVisible.length})
          </button>
          <button className="btn btn-secondary btn-sm" disabled={busy || !payDate || visibleUnpaid.length === 0}
            title="Marks every unpaid evaluation shown below as paid on the date above"
            onClick={() => { if (window.confirm(`Mark all ${visibleUnpaid.length} unpaid evaluation${visibleUnpaid.length === 1 ? '' : 's'} shown as paid on ${fmtDate(payDate)}?`)) setPaid(visibleUnpaid.map(l => l.id), payDate) }}>
            ✓ Mark all unpaid as paid ({visibleUnpaid.length})
          </button>
          {(() => {
            const paidPicked = pickedVisible.filter(l => paidOf(l.id))
            return (
              <button className="btn btn-danger-outline btn-sm" disabled={busy || paidPicked.length === 0}
                title={paidPicked.length === 0 ? 'Tick one or more paid rows to mark them unpaid again' : 'Removes the paid date from the ticked rows so they show as Unpaid (use this to correct a mistake)'}
                onClick={() => { if (window.confirm(`Mark ${paidPicked.length} evaluation${paidPicked.length === 1 ? '' : 's'} as UNPAID? This removes the paid date${paidPicked.length === 1 ? '' : 's'} and they will count as owed again.`)) setPaid(paidPicked.map(l => l.id), '') }}>
                ↩ Mark selected unpaid ({paidPicked.length})
              </button>
            )
          })()}
          <span style={{ flex: 1 }} />
          <button className="btn btn-secondary btn-sm" disabled={busy || notifyLineCount === 0}
            title={notifySelected
              ? (notifyLineCount === 0 ? 'None of the ticked rows is a paid evaluation that still needs announcing' : 'Post a "Payment sent" notice only to the evaluators on the ticked rows')
              : (notifyLineCount === 0 ? 'No paid evaluations in this month are waiting to be announced' : 'No rows ticked — this notifies every evaluator in the month with a paid evaluation not yet announced. Tick rows to notify just those.')}
            onClick={() => setNotifyOpen(true)}>
            🔔 {notifySelected ? `Notify selected (${notifyGroups.length} evaluator${notifyGroups.length === 1 ? '' : 's'})` : `Notify ${notifyDate ? `paid ${fmtDate(notifyDate)}` : 'all paid'} (${notifyGroups.length} evaluator${notifyGroups.length === 1 ? '' : 's'})`}
          </button>
          {(monthAllPaid || monthArchive) && (
            <button className="btn btn-secondary btn-sm" disabled={busy} onClick={archiveNow}
              title={monthArchive ? 'Re-save the frozen copy of this month so it matches what is shown now' : 'File this fully-paid month under Archived Payroll Months'}>
              📦 {monthArchive ? 'Update archive' : 'Archive month'}
            </button>
          )}
          <button className="btn btn-ghost btn-sm" disabled={monthLines.length === 0}
            title={isQuarter ? 'Every evaluation in the quarter with monthly subtotals, plus a per-evaluator summary sheet' : undefined}
            onClick={() => isQuarter
              ? exportPayrollQuarterToExcel(quarter, payrollQuarterLabel(quarter), periodMonths.map(m => ({ month: m, rows: archiveRowsFor(m) })))
              : exportPayrollToExcel(month, archiveRowsFor(month))}>⬇ Export {isQuarter ? 'quarter' : 'month'} to Excel</button>
          {filtersOn && (
            <button className="btn btn-secondary btn-sm" disabled={visibleLines.length === 0} onClick={exportFiltered}
              title="Download only the evaluations the filters are showing now">
              ⬇ Export filtered ({visibleLines.length} · ${sumOf(visibleLines).toLocaleString()})
            </button>
          )}
        </div>
        {monthAllPaid && !monthArchive && <div className="alert alert-success">Every evaluation for {monthLabel(month)} is paid. Click <strong>Archive month</strong> to file it below.</div>}
        <div className="tbl-wrap sticky-head">
          <table>
            <thead><tr>
              <th style={{ width: 30 }}><input type="checkbox" checked={allUnpaidPicked} onChange={toggleAll} disabled={visibleUnpaid.length === 0} title="Select all unpaid shown" /></th>
              {sortTh('evaluator', 'Evaluator')}{fieldTh}<th>Case #</th>{sortTh('student', 'Student Name')}<th>Payment Method</th>
              <th style={{ textAlign: 'right' }}>Earnings</th><th>Report Rec'd</th><th>Date Paid</th>
              <th title="Whether the evaluator has been sent the payment notice and email (Notify paid evaluators)">Notified</th>
              {isQuarter && <th title="The payroll month this evaluation is paid in">Month</th>}
            </tr></thead>
            <tbody>
              {visibleLines.length === 0 && <tr><td colSpan={isQuarter ? 11 : 10} style={{ color: '#888' }}>{monthLines.length === 0 ? 'No reports received in this payroll period yet.' : 'No evaluations match these filters.'}</td></tr>}
              {sortedLines.map((l, i) => {
                const paid = paidOf(l.id)
                // When sorted by field, start each field with a group header + subtotal.
                const newGroup = paySort.col === 'field' && (i === 0 || sortedLines[i - 1].field !== l.field)
                const groupLines = newGroup ? sortedLines.filter(x => x.field === l.field) : null
                return (
                  <Fragment key={l.id}>
                  {newGroup && (
                    <tr style={{ background: '#e8eef6' }}>
                      <td></td>
                      <td colSpan={5} style={{ fontWeight: 700, fontSize: 12, textTransform: 'uppercase', letterSpacing: '.04em', color: '#3b4a5e' }}>
                        {l.field} <span style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0, color: 'var(--muted)' }}>· {groupLines.length} evaluation{groupLines.length === 1 ? '' : 's'}</span>
                      </td>
                      <td style={{ textAlign: 'right', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>${sumOf(groupLines).toLocaleString()}</td>
                      <td></td><td></td><td></td>{isQuarter && <td></td>}
                    </tr>
                  )}
                  <tr style={{ background: picked.has(l.id) ? 'var(--accent-light)' : undefined }}>
                    <td><input type="checkbox" checked={picked.has(l.id)} onChange={() => togglePick(l.id)} /></td>
                    <td style={{ fontWeight: 600 }}>{l.evaluator}</td>
                    <td>{l.field}{l.detail && <div style={{ fontSize: 11, color: "#666" }}>{l.detail}</div>}</td>
                    <td style={{ whiteSpace: 'nowrap' }}><span className="tbl-link" title="Open this case" onClick={() => openCase(l.case_id)}>{l.case_number || '—'}</span></td>
                    <td><span className="tbl-link" title="Open this case" onClick={() => openCase(l.case_id)}>{l.student || '—'}</span></td>
                    <td>
                      <select value={l.method} disabled={busy} onChange={e => setMethod(l.contractor_id, e.target.value)}
                        title="Saved on the evaluator's profile — applies to all of their rows"
                        style={{ padding: '2px 4px', fontSize: 12, border: '1px solid var(--border)', borderRadius: 5, background: '#fff', color: l.method ? undefined : '#9aa1ab' }}>
                        <option value="">— set</option>
                        {PAYMENT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                        {l.method && !PAYMENT_METHODS.includes(l.method) && <option value={l.method}>{l.method}</option>}
                      </select>
                    </td>
                    <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }} title={l.note || undefined}>${Number(l.amount || 0).toLocaleString()}{l.note && <div style={{ fontSize: 11, color: '#92400e', fontVariantNumeric: 'normal', maxWidth: 220, marginLeft: 'auto', whiteSpace: 'normal' }}>{l.note}</div>}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {editRecvId === l.id ? (
                        <DateEdit value={l.received} disabled={busy}
                          onSave={v => setReceivedDate(l, v)} onCancel={() => setEditRecvId(null)} />
                      ) : (
                        <span className="tbl-link" onClick={() => setEditRecvId(l.id)}
                          title={`Click to change the date this report counts as received (moves it to that month's payroll).${l.adjusted ? ` Adjusted by the office — uploaded ${fmtDate(l.uploaded)}.` : ''}`}>
                          {fmtDate(l.received)}{l.adjusted && <span style={{ color: 'var(--muted)', fontSize: 10, marginLeft: 4 }}>✎ adj.</span>}
                        </span>
                      )}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {editPaidId === l.id ? (
                        <DateEdit value={paid || ''} disabled={busy}
                          onSave={v => { setEditPaidId(null); if (v && v !== paid) setPaid([l.id], v) }} onCancel={() => setEditPaidId(null)} />
                      ) : (
                        <span style={{ cursor: 'pointer' }} onClick={() => setEditPaidId(l.id)} title="Click to set or change the paid date for this line">
                          {paid ? <span className="badge-s s-completed">Paid {fmtDate(paid)}</span> : <span className="badge-s s-pending">Unpaid</span>}
                          <span style={{ color: 'var(--muted)', fontSize: 10, marginLeft: 4 }}>✎</span>
                        </span>
                      )}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {(() => {
                        const when = l.notified || (justNotified.has(l.id) ? new Date().toISOString() : null)
                        if (when) return <span className="badge-s s-scheduled" title="Payment notice and email sent">✓ Notified {fmtDate(localISO(new Date(when)))}</span>
                        if (paid) return <span className="badge-s s-pending" title="Marked paid, but the evaluator hasn't been told yet — use Notify paid evaluators">Not yet</span>
                        return <span style={{ color: 'var(--muted)' }}>—</span>
                      })()}
                    </td>
                    {isQuarter && <td style={{ whiteSpace: 'nowrap', color: '#555' }}>{monthLabel(lineMonth(l))}</td>}
                  </tr>
                  </Fragment>
                )
              })}
              {visibleLines.length > 0 && (
                <tr style={{ fontWeight: 700, background: '#f0f2f5' }}>
                  <td></td><td colSpan={5}>Total — {visibleLines.length} evaluation{visibleLines.length === 1 ? '' : 's'} shown</td>
                  <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>${sumOf(visibleLines).toLocaleString()}</td><td></td><td></td><td></td>{isQuarter && <td></td>}
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="card-title">📦 Archived Payroll Months</div>
        <div style={{ fontSize: 12, color: '#888', marginBottom: 8 }}>Each payroll month covers reports received from the {PAYROLL_CUTOFF_DAY + 1}th of the prior month through the {PAYROLL_CUTOFF_DAY}th. A month is filed here automatically once every evaluation in it has been marked paid. Each archive is a frozen copy you can export to Excel as a backup.</div>
        <div className="tbl-wrap">
          <table>
            <thead><tr><th>Month</th><th>Archived</th><th>Evaluations</th><th>Total Paid</th><th></th></tr></thead>
            <tbody>
              {archives.length === 0 && <tr><td colSpan={5} style={{ color: '#888' }}>No months archived yet.</td></tr>}
              {archives.map(r => (
                <Fragment key={r.month}>
                  <tr>
                    <td style={{ fontWeight: 600 }}>{monthLabel(r.month)}</td>
                    <td>{fmtDate(receivedISO(r.archived_at))}</td>
                    <td>{r.row_count}</td>
                    <td style={{ fontVariantNumeric: 'tabular-nums' }}>${Number(r.total || 0).toLocaleString()}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <button className="btn btn-ghost btn-sm" onClick={() => setViewArchive(viewArchive === r.month ? null : r.month)}>{viewArchive === r.month ? 'Hide' : 'View'}</button>{' '}
                      <button className="btn btn-secondary btn-sm" onClick={() => exportPayrollToExcel(r.month, r.rows || [])}>⬇ Excel</button>
                    </td>
                  </tr>
                  {viewArchive === r.month && (
                    <tr><td colSpan={5} style={{ background: '#f8fafc', padding: 10 }}>
                      <table>
                        <thead><tr><th>Evaluator</th><th>Field</th><th>Case #</th><th>Student Name</th><th>Payment Method</th><th style={{ textAlign: 'right' }}>Earnings</th><th>Date Paid</th></tr></thead>
                        <tbody>
                          {(r.rows || []).map((x, i) => (
                            <tr key={i}>
                              <td>{x.evaluator}</td><td>{x.field}</td><td>{x.case_number || '—'}</td><td>{x.student || '—'}</td><td>{x.payment_method || '—'}</td>
                              <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>${Number(x.amount || 0).toLocaleString()}</td>
                              <td>{x.date_paid ? fmtDate(x.date_paid) : '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </td></tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <div className="sec-head" style={{ marginBottom: 6 }}>
          <div className="card-title" style={{ marginBottom: 0 }}>All Earnings ({caseGroups.length} case{caseGroups.length === 1 ? '' : 's'})</div>
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>
            Running list — nothing drops off. Click a date · Shift/Ctrl-click for many · double-click to set · Ctrl+C / Ctrl+V to copy across
          </span>
        </div>
        <div className="tbl-wrap">
          <table>
            <thead><tr>
              <th>Invoice #</th><th>Student Name</th><th>School District</th>
              <th style={{ textAlign: 'right' }}>Expected Income</th><th>Evaluators</th>
            </tr></thead>
            <tbody>
              {caseGroups.length === 0 && <tr><td colSpan={5} style={{ color: '#888' }}>No assigned cases yet — assign a contractor to a case and it appears here.</td></tr>}
              {caseGroups.map(g => (
                <tr key={g.case_id}>
                  <td style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 700, whiteSpace: 'nowrap' }}><span className="tbl-link" title="Open this case" onClick={() => openCase(g.case_id)}>{invNo(g.caseRow)}</span></td>
                  <td><span className="tbl-link" title="Open this case" onClick={() => openCase(g.case_id)}>{g.caseRow?.Student_name || '—'}</span></td>
                  <td>{g.caseRow?.School_district || '—'}</td>
                  <td style={{ textAlign: 'right', verticalAlign: 'top' }}>
                    <div style={{ fontWeight: 800, fontVariantNumeric: 'tabular-nums' }}>${expectedIncome(g).toLocaleString()}</div>
                    <div style={{ fontSize: 11, color: 'var(--muted)' }}>{g.items.length} eval{g.items.length > 1 ? 's' : ''} × ${evalRate(g).toLocaleString()}</div>
                    <div style={{ marginTop: 8 }}>
                      <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', color: 'var(--muted)', marginBottom: 3 }}>Date Paid</div>
                      {dateCell(`d:${g.case_id}`)}
                    </div>
                  </td>
                  <td>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: '2px 14px', alignItems: 'center', minWidth: 320 }}>
                      <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', color: 'var(--muted)', borderBottom: '1px dashed var(--border)', paddingBottom: 4 }}>Evaluator · Evaluation</div>
                      <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', color: 'var(--muted)', borderBottom: '1px dashed var(--border)', paddingBottom: 4, textAlign: 'center' }}>Paid</div>
                      {g.items.map(a => (
                        <Fragment key={a.id}>
                          <div style={{ padding: '3px 0' }}>
                            <span style={{ fontWeight: 650 }}>{a.Contractors?.name || 'Unassigned'}</span>
                            {' '}<span className="badge-s s-assigned" style={{ fontSize: 10 }}>{a.eval_type || '—'}</span>
                          </div>
                          {dateCell(`e:${a.id}`)}
                        </Fragment>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {caseGroups.length > 0 && (
          <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap', marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)', fontSize: 13 }}>
            <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Total expected income</span><strong style={{ fontVariantNumeric: 'tabular-nums' }}>${ledgerTotals.income.toLocaleString()}</strong></span>
            <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>District payments received</span><strong>{ledgerTotals.dPaid} / {caseGroups.length}</strong></span>
            <span><span style={{ color: 'var(--muted)', marginRight: 6 }}>Evaluators paid</span><strong>{ledgerTotals.evalPaid} / {ledgerTotals.evalCount}</strong></span>
          </div>
        )}
      </div>
      </>}
      {notifyOpen && (
        <div onClick={() => { if (!busy) setNotifyOpen(false) }}
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
          <div className="card" role="dialog" aria-modal="true" aria-label="Notify evaluators?" onClick={e => e.stopPropagation()}
            style={{ maxWidth: 480, width: '100%', boxShadow: '0 12px 40px rgba(0,0,0,.3)' }}>
            <div className="card-title" style={{ fontSize: 16 }}>🔔 Notify {notifySelected ? 'selected' : 'all paid'} evaluators?</div>
            <div style={{ fontSize: 13, color: '#444', marginBottom: 10 }}>
              {notifySelected
                ? <><strong>Only the evaluators on the rows you ticked</strong> will get a notice — </>
                : <><strong>No rows are ticked</strong>, so every evaluator in {monthLabel(month)} with a{notifyDate ? <> not-yet-announced evaluation <strong>paid {fmtDate(notifyDate)}</strong></> : ' paid, not-yet-announced evaluation'} will get a notice — </>}
              a <strong>“Payment sent”</strong> notice in the portal of{' '}
              <strong>{notifyGroups.length} evaluator{notifyGroups.length === 1 ? '' : 's'}</strong> covering{' '}
              <strong>{notifyLineCount} paid evaluation{notifyLineCount === 1 ? '' : 's'}</strong>. Each evaluator is also <strong>emailed</strong> at their address on file, listing every case and amount.
              {notifySkipped > 0 && <div style={{ marginTop: 6, color: 'var(--yellow)' }}>⚠ {notifySkipped} ticked row{notifySkipped === 1 ? ' is' : 's are'} skipped — not marked paid, or already announced.</div>}
            </div>
            <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 6, padding: '4px 10px', fontSize: 13, marginBottom: 14 }}>
              {notifyGroups.map(g => (
                <div key={g.contractor_id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '4px 0', borderBottom: '1px solid #f0f2f5' }}>
                  <span>{g.evaluator}{!g.hasEmail && <span style={{ color: 'var(--red)', fontSize: 11 }}> · no email on file</span>}{!g.hasLogin && <span style={{ color: 'var(--muted)', fontSize: 11 }}> · no portal login yet</span>}</span>
                  <span style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{g.lines.length} · ${sumOf(g.lines).toLocaleString()}</span>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '6px 10px', margin: '-8px 0 14px', fontSize: 13, fontWeight: 700, background: '#f0f2f5', borderRadius: 6 }}>
              <span>Total — {notifyGroups.length} evaluator{notifyGroups.length === 1 ? '' : 's'}</span>
              <span style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{notifyLineCount} · ${notifyGroups.reduce((n, g) => n + sumOf(g.lines), 0).toLocaleString()}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button className="btn btn-ghost" disabled={busy} onClick={() => setNotifyOpen(false)}>No, go back</button>
              <button className="btn btn-primary" disabled={busy} onClick={sendPaidNotifications}>{busy ? 'Sending…' : 'Yes, send'}</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

// "13:30:00" -> "1:30 PM"
function fmtTime(t) {
  if (!t) return ''
  const [h, m] = String(t).split(':').map(Number)
  if (isNaN(h)) return String(t)
  return `${((h + 11) % 12) + 1}:${String(m || 0).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}
const isInterpreter = k => /translat|interpret/i.test(k?.field || '')

// Appointment requests for translators / interpreters. Sending a request posts a notice in
// the translator's portal, where they accept or decline; their answer shows here.
function InterpreterRequests({ contractors }) {
  const blank = { contractor_id: '', language: '', school_district: '', location: '', appointment_date: '', start_time: '', end_time: '', notes: '' }
  const [f, setF] = useState(blank)
  const set = (k, v) => setF(p => ({ ...p, [k]: v }))
  const [showAll, setShowAll] = useState(false)
  const [requests, setRequests] = useState([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const [confirm, setConfirm] = useState(null)   // { kind: 'send' } | { kind: 'cancel', r }
  const [chip, setChip] = useState('open')

  async function load() {
    const { data, error } = await supabase.from('interpreter_requests')
      .select('*, Contractors(identifier, name, email, user_id, field)')
      .order('appointment_date', { ascending: false }).order('id', { ascending: false })
    if (error) setMsg({ kind: 'danger', text: error.message })
    setRequests(data || []); setLoading(false)
  }
  useEffect(() => { load() }, [])

  const roster = contractors.filter(k => k.active !== false && (showAll || isInterpreter(k)))
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
  const chosen = contractors.find(k => String(k.identifier) === String(f.contractor_id))
  const whenText = r => `${fmtDate(r.appointment_date)}${r.start_time ? ` · ${fmtTime(r.start_time)}` : ''}${r.end_time ? ` – ${fmtTime(r.end_time)}` : ''}`

  function validate() {
    if (!f.contractor_id) return 'Choose a translator or interpreter.'
    if (!f.school_district.trim() && !f.location.trim()) return 'Enter the school district or location.'
    if (!f.appointment_date) return 'Pick the appointment date.'
    if (!f.start_time) return 'Pick the appointment time.'
    return null
  }

  async function send() {
    const err = validate()
    if (err) { setMsg({ kind: 'warn', text: err }); setConfirm(null); return }
    setBusy(true); setMsg(null)
    const row = {
      contractor_id: Number(f.contractor_id), language: f.language || null,
      school_district: f.school_district.trim() || null, location: f.location.trim() || null,
      appointment_date: f.appointment_date, start_time: f.start_time || null, end_time: f.end_time || null,
      notes: f.notes.trim() || null, status: 'sent',
    }
    const { data: req, error } = await supabase.from('interpreter_requests').insert(row).select('id').single()
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); setConfirm(null); return }
    // The notice the translator sees in their portal (they accept / decline from there).
    const where = [row.school_district, row.location].filter(Boolean).join(' — ')
    await supabase.from('contractor_notifications').insert({
      contractor_id: row.contractor_id, kind: 'interpreter_request',
      title: `Interpreting request — ${row.school_district || row.location || 'appointment'} on ${fmtDate(row.appointment_date)}`,
      body: `${whenText(row)}${where ? ` at ${where}` : ''}${row.language ? ` (${row.language})` : ''}. Please accept or decline this request under Interpreting Requests.`,
      details: { request_id: req.id },
    })
    setF(blank); setConfirm(null)
    setMsg({ kind: 'success', text: `Request sent to ${chosen?.name || 'the translator'} — it's waiting for their response.${chosen?.user_id ? '' : ' Note: they have no portal login yet, so they won’t see it until one is set up (Contractors page → Invite).'}` })
    await load(); setBusy(false)
  }

  async function cancel(r) {
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('interpreter_requests').update({ status: 'cancelled' }).eq('id', r.id)
    if (error) setMsg({ kind: 'danger', text: error.message })
    else {
      await supabase.from('contractor_notifications').insert({
        contractor_id: r.contractor_id, kind: 'interpreter_request',
        title: `Request cancelled — ${r.school_district || r.location || 'appointment'} on ${fmtDate(r.appointment_date)}`,
        body: `The office has cancelled this interpreting request (${whenText(r)}). No action is needed.`,
        details: { request_id: r.id },
      })
      // Email them too (the in-portal notice is easy to miss).
      try {
        await supabase.functions.invoke('notify-assignment-cancelled', {
          body: {
            reason: 'interpreter', contractor_id: r.contractor_id,
            district: r.school_district || null,
            details: `Interpreting · ${r.school_district || r.location || ''} · ${fmtDate(r.appointment_date)}`,
            extra_rows: [['When', whenText(r)], ...(r.location ? [['Location', r.location]] : []), ...(r.language ? [['Language', r.language]] : [])],
          },
        })
      } catch { /* email best-effort */ }
      setMsg({ kind: 'info', text: `Request cancelled — ${r.Contractors?.name || 'the translator'} has been notified in the portal and by email.` })
    }
    setConfirm(null); await load(); setBusy(false)
  }

  async function remove(r) {
    if (!window.confirm(`Delete this ${r.status} request for ${r.Contractors?.name || 'the translator'} on ${fmtDate(r.appointment_date)}? This cannot be undone.`)) return
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('interpreter_requests').delete().eq('id', r.id)
    if (error) setMsg({ kind: 'danger', text: error.message })
    await load(); setBusy(false)
  }

  const statusBadge = r => {
    if (r.status === 'accepted') return <span className="badge-s s-completed">✓ Accepted</span>
    if (r.status === 'declined') return <span className="badge-s s-overdue">✕ Declined</span>
    if (r.status === 'cancelled') return <span className="badge-s s-pending">Cancelled</span>
    const d = Math.max(0, Math.floor((Date.now() - new Date(r.sent_at).getTime()) / 86400000))
    return <span className="badge-s s-scheduled">Awaiting response · {d}d</span>
  }
  const counts = { open: requests.filter(r => r.status === 'sent').length, accepted: requests.filter(r => r.status === 'accepted').length, declined: requests.filter(r => r.status === 'declined').length }
  const rows = requests.filter(r => chip === 'all' || (chip === 'open' ? r.status === 'sent' : r.status === chip))

  return (
    <>
      {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="card" style={{ border: '2px solid var(--accent)' }}>
          <div className="card-title">🗓 New Appointment Request</div>
          <div className="form-group">
            <label>Translator / Interpreter *</label>
            <select value={f.contractor_id} onChange={e => set('contractor_id', e.target.value)}>
              <option value="">Select…</option>
              {roster.map(k => <option key={k.identifier} value={k.identifier}>{k.name}{k.field ? ` — ${k.field}` : ''}{[k.language, k.language_2].filter(Boolean).length ? ` · ${[k.language, k.language_2].filter(Boolean).join(', ')}` : ''}{k.user_id ? '' : ' (no portal login)'}</option>)}
            </select>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, textTransform: 'none', letterSpacing: 0, fontWeight: 400, marginTop: 6, cursor: 'pointer' }}>
              <input type="checkbox" checked={showAll} onChange={e => setShowAll(e.target.checked)} /> Show all contractors, not just translators / interpreters
            </label>
          </div>
          <div className="form-row">
            <div className="form-group"><label>Language</label>
              <select value={f.language} onChange={e => set('language', e.target.value)}>
                <option value="">—</option>
                {LANGUAGES.map(l => <option key={l} value={l}>{l}</option>)}
              </select>
            </div>
            <div className="form-group"><label>School District</label><input value={f.school_district} onChange={e => set('school_district', e.target.value)} placeholder="e.g. Edison Township" /></div>
          </div>
          <div className="form-group"><label>Location / Address</label><input value={f.location} onChange={e => set('location', e.target.value)} placeholder="School name, address, or “virtual”" /></div>
          <div className="form-row-3">
            <div className="form-group"><label>Date *</label><input type="date" value={f.appointment_date} onChange={e => set('appointment_date', e.target.value)} /></div>
            <div className="form-group"><label>Start Time *</label><input type="time" value={f.start_time} onChange={e => set('start_time', e.target.value)} /></div>
            <div className="form-group"><label>End Time</label><input type="time" value={f.end_time} onChange={e => set('end_time', e.target.value)} /></div>
          </div>
          <div className="form-group"><label>Notes for the translator</label><textarea rows={2} value={f.notes} onChange={e => set('notes', e.target.value)} placeholder="Meeting type, who to ask for, parking, etc." /></div>
          <button className="btn btn-primary" disabled={busy} onClick={() => { const err = validate(); if (err) setMsg({ kind: 'warn', text: err }); else { setMsg(null); setConfirm({ kind: 'send' }) } }}>📨 Send request</button>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 8 }}>The translator gets a notice in their portal and must accept or decline. Their answer shows in the list.</div>
        </div>

        <div className="card">
          <div className="sec-head">
            <h3>Requests</h3>
            <div className="filter-bar" style={{ margin: 0 }}>
              {[['open', `Awaiting (${counts.open})`], ['accepted', `Accepted (${counts.accepted})`], ['declined', `Declined (${counts.declined})`], ['all', 'All']].map(([id, label]) => (
                <span key={id} className={`filter-chip ${chip === id ? 'active' : ''}`} onClick={() => setChip(id)}>{label}</span>
              ))}
            </div>
          </div>
          <div className="tbl-wrap">
            <table>
              <thead><tr><th>Translator</th><th>Where</th><th>When</th><th>Status</th><th></th></tr></thead>
              <tbody>
                {loading && <tr><td colSpan={5} style={{ color: '#888' }}>Loading…</td></tr>}
                {!loading && rows.length === 0 && <tr><td colSpan={5} style={{ color: '#888' }}>{requests.length === 0 ? 'No requests yet — send one with the form.' : 'Nothing in this view.'}</td></tr>}
                {rows.map(r => (
                  <tr key={r.id}>
                    <td style={{ fontWeight: 600 }}>{r.Contractors?.name || '—'}{r.language && <div style={{ fontWeight: 400, fontSize: 11, color: '#888' }}>{r.language}</div>}</td>
                    <td>{r.school_district || '—'}{r.location && <div style={{ fontSize: 11, color: '#888' }}>{r.location}</div>}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{whenText(r)}<div style={{ fontSize: 11, color: '#888' }}>sent {fmtDate(receivedISO(r.sent_at))}</div></td>
                    <td>
                      {statusBadge(r)}
                      {r.status === 'declined' && r.decline_reason && <div style={{ fontSize: 11, color: '#888', marginTop: 3 }}>“{r.decline_reason}”</div>}
                      {r.responded_at && r.status !== 'sent' && <div style={{ fontSize: 11, color: '#888', marginTop: 3 }}>{fmtDate(receivedISO(r.responded_at))}</div>}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {(r.status === 'sent' || r.status === 'accepted') && <button className="btn btn-ghost btn-sm" disabled={busy} title="Cancel this request (the translator is notified)" onClick={() => setConfirm({ kind: 'cancel', r })}>Cancel</button>}
                      {(r.status === 'declined' || r.status === 'cancelled') && <button className="btn btn-danger-outline btn-sm" disabled={busy} title="Delete this request" onClick={() => remove(r)}>🗑</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {confirm && (
        <div onClick={() => { if (!busy) setConfirm(null) }}
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
          <div className="card" role="dialog" aria-modal="true" onClick={e => e.stopPropagation()} style={{ maxWidth: 440, width: '100%', boxShadow: '0 12px 40px rgba(0,0,0,.3)' }}>
            {confirm.kind === 'send' ? (
              <>
                <div className="card-title" style={{ fontSize: 16 }}>📨 Send this request?</div>
                <div style={{ fontSize: 13, color: '#444', marginBottom: 12, lineHeight: 1.5 }}>
                  <strong>{chosen?.name}</strong> will get a notice in their portal asking them to accept or decline:<br />
                  <strong>{fmtDate(f.appointment_date)}</strong>{f.start_time ? ` · ${fmtTime(f.start_time)}` : ''}{f.end_time ? ` – ${fmtTime(f.end_time)}` : ''}
                  {(f.school_district || f.location) && <> at <strong>{[f.school_district, f.location].filter(Boolean).join(' — ')}</strong></>}
                  {f.language && <> ({f.language})</>}.
                  {!chosen?.user_id && <div style={{ color: 'var(--yellow)', marginTop: 6 }}>⚠ This person has no portal login yet, so they won’t see the request until one is set up.</div>}
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button className="btn btn-ghost" disabled={busy} onClick={() => setConfirm(null)}>No, go back</button>
                  <button className="btn btn-primary" disabled={busy} onClick={send}>{busy ? 'Sending…' : 'Yes, send'}</button>
                </div>
              </>
            ) : (
              <>
                <div className="card-title" style={{ fontSize: 16 }}>Cancel this request?</div>
                <div style={{ fontSize: 13, color: '#444', marginBottom: 12 }}>
                  <strong>{confirm.r.Contractors?.name}</strong> — {whenText(confirm.r)}. They will be notified that it was cancelled.
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button className="btn btn-ghost" disabled={busy} onClick={() => setConfirm(null)}>No, go back</button>
                  <button className="btn btn-danger" disabled={busy} onClick={() => cancel(confirm.r)}>{busy ? 'Cancelling…' : 'Yes, cancel it'}</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  )
}

const QA_CHECKS = [
  ['letterhead_ok', 'Letterhead correct'],
  ['district_name_ok', 'District name correct'],
  ['student_info_ok', 'Student info correct'],
  ['pronouns_ok', 'Pronouns consistent'],
  ['test_scores_ok', 'Test scores complete'],
  ['recommendations_ok', 'Recommendations included'],
  ['signature_ok', 'Signature present'],
  ['formatting_ok', 'Formatting clean'],
]

function QaQueue({ assignments, qaByAssignment, earnings, onChanged }) {
  const [tab, setTab] = useState('pending')
  const [selectedId, setSelectedId] = useState(null)
  const [form, setForm] = useState(null)
  const [msg, setMsg] = useState(null)
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState({})
  // Multi-report groups default to expanded; toggle collapses/re-opens
  const isOpen = id => expanded[id] !== false
  const toggle = id => setExpanded(p => ({ ...p, [id]: p[id] === false }))
  const qaBadge = (a) => {
    const s = qaByAssignment.get(a.id)?.qa_status
    return <Badge status={s === 'approved' ? 'Approved' : s === 'needs_revision' ? 'Revision' : 'Pending'} />
  }

  const submitted = assignments.filter(a => a.submitted_at)
  // Reports awaiting approval — the red counter on the Pending Review chip (matches the sidebar badge).
  const pendingCount = submitted.filter(a => qaByAssignment.get(a.id)?.qa_status !== 'approved').length
  const rows = submitted
    .filter(a => tab === 'all' || qaByAssignment.get(a.id)?.qa_status !== 'approved')
    .sort((a, b) => {
      const ORDER = { needs_revision: 0, '': 1, in_review: 1, approved: 2 }
      const ao = ORDER[qaByAssignment.get(a.id)?.qa_status ?? ''] ?? 1
      const bo = ORDER[qaByAssignment.get(b.id)?.qa_status ?? ''] ?? 1
      if (ao !== bo) return ao - bo
      return (b.submitted_at || '').localeCompare(a.submitted_at || '')
    })

  const selected = submitted.find(a => a.id === selectedId) || null

  // Group the (already sorted) submitted reports by case, preserving order
  const caseGroups = useMemo(() => {
    const out = []
    const idx = new Map()
    for (const a of rows) {
      let g = idx.get(a.case_id)
      if (!g) { g = { case_id: a.case_id, caseRow: a.Cases, items: [] }; idx.set(a.case_id, g); out.push(g) }
      g.items.push(a)
    }
    // Default view: newest case numbers first.
    out.sort((x, y) => String(y.caseRow?.case_number || '').localeCompare(String(x.caseRow?.case_number || '')))
    return out
  }, [rows])

  function openReview(a) {
    const qa = qaByAssignment.get(a.id)
    setSelectedId(a.id)
    setMsg(null)
    setForm({
      ...Object.fromEntries(QA_CHECKS.map(([k]) => [k, qa?.[k] ?? false])),
      qa_notes: qa?.qa_notes ?? '',
    })
  }

  async function viewReportPath(path) {
    if (!path) return
    const { data, error } = await supabase.storage.from('reports').createSignedUrl(path, 300)
    if (!error && data?.signedUrl) window.open(data.signedUrl, '_blank')
  }
  // All report files on an assignment (multi-upload aware, falls back to the legacy single report_url)
  function reportFilesOf(a) {
    if (Array.isArray(a?.report_files) && a.report_files.length) return a.report_files
    if (a?.report_url) return [{ path: a.report_url, name: a.report_url.split('/').pop() }]
    return []
  }

  // A case is ready to send when every submitted evaluation on it is approved
  function caseAllApproved(caseId) {
    const subs = assignments.filter(a => a.case_id === caseId && a.submitted_at && a.contractor_id != null)
    return subs.length > 0 && subs.every(a => qaByAssignment.get(a.id)?.qa_status === 'approved')
  }

  // Download every report file for a case's evaluations, bundled into one .zip
  async function consolidateReports(caseId, caseRow) {
    setBusy(true); setMsg(null)
    try {
      const items = assignments.filter(a => a.case_id === caseId && a.submitted_at && a.contractor_id != null)
      const zipFiles = {}
      let count = 0
      for (const a of items) {
        const list = Array.isArray(a.report_files) && a.report_files.length
          ? a.report_files
          : (a.report_url ? [{ path: a.report_url, name: a.report_url.split('/').pop() }] : [])
        for (const f of list) {
          const { data, error } = await supabase.storage.from('reports').download(f.path)
          if (error || !data) continue
          const buf = new Uint8Array(await data.arrayBuffer())
          const base = `${a.eval_type || 'Eval'} - ${a.Contractors?.name || 'Contractor'} - ${f.name || f.path.split('/').pop()}`.replace(/[\\/:*?"<>|]+/g, '_')
          zipFiles[`${String(count + 1).padStart(2, '0')} - ${base}`] = buf
          count++
        }
      }
      if (!count) { setMsg({ kind: 'warn', text: 'No report files found to consolidate.' }); setBusy(false); return }
      const zipped = zipSync(zipFiles, { level: 6 })
      const blob = new Blob([zipped], { type: 'application/zip' })
      const url = URL.createObjectURL(blob)
      const el = document.createElement('a')
      el.href = url
      el.download = `${caseRow?.case_number || caseId} ${caseRow?.Student_name || ''} - reports.zip`.trim().replace(/\s+/g, ' ')
      document.body.appendChild(el); el.click(); el.remove()
      URL.revokeObjectURL(url)
      setMsg({ kind: 'success', text: `Consolidated ${count} report file${count === 1 ? '' : 's'} for ${caseRow?.Student_name || 'this student'} into one zip.` })
    } catch (e) {
      setMsg({ kind: 'danger', text: `Consolidation failed: ${e.message}` })
    }
    setBusy(false)
  }

  // Manually mark a case complete from Report Review. This sets the same field the
  // Cases page reads (sent_to_district_at) so the case shows Complete there too.
  async function markCaseComplete(caseId, caseRow) {
    setBusy(true); setMsg(null)
    const now = new Date().toISOString()
    const { error } = await supabase.from('Cases')
      .update({ sent_to_district_at: now, Status: 'Completed' })
      .eq('id', caseId)
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }
    setMsg({ kind: 'success', text: `${caseRow?.case_number || 'Case'} marked complete. It now shows as Complete on the Cases page.` })
    onChanged(); setBusy(false)
  }

  async function saveReview(status) {
    if (!selected) return
    setBusy(true); setMsg(null)
    const { error } = await supabase.from('qa_reviews').upsert({
      assignment_id: selected.id,
      ...form,
      qa_status: status,
      updated_at: new Date().toISOString(),
    })
    if (error) { setMsg({ kind: 'danger', text: error.message }); setBusy(false); return }

    if (status === 'approved') {
      // Create the contractor earning if it doesn't exist yet
      if (!earnings.some(e => e.assignment_id === selected.id) && selected.contractor_id != null) {
        const amount = parseRate(selected.Contractors?.current_rate)
        await supabase.from('contractor_earnings').insert({
          contractor_id: selected.contractor_id,
          assignment_id: selected.id,
          amount,
          billable_date: (selected.submitted_at || new Date().toISOString()).slice(0, 10),
          status: 'pending',
        })
      }
      // If every submitted assignment on this case is now approved, complete the case
      const siblings = assignments.filter(x => x.case_id === selected.case_id && x.contractor_id != null)
      const allApproved = siblings.every(x =>
        x.id === selected.id || qaByAssignment.get(x.id)?.qa_status === 'approved')
      let invoiceNote = ''
      if (allApproved) {
        await supabase.from('Cases').update({ Status: 'Completed' }).eq('id', selected.case_id)
        // Every report on this case is approved -> record the district invoice.
        const res = await autoRecordInvoice({ id: selected.case_id, ...(selected.Cases || {}) }, siblings.length)
        if (res.created) invoiceNote = ` Invoice ${res.invoice_number} ($${Number(res.amount).toLocaleString()}) recorded in Client Invoices as Draft.`
        else if (res.skipped === 'already recorded') invoiceNote = ` Invoice ${res.invoice_number} was already on file.`
        else if (res.error) invoiceNote = ` (Could not record the invoice automatically: ${res.error})`
      }
      setMsg({ kind: 'success', text: `Approved. Earning created for the contractor; case auto-completes when all its reports are approved.${invoiceNote}` })
    } else {
      setMsg({ kind: 'info', text: status === 'needs_revision' ? 'Marked as needing revision.' : 'Review saved.' })
    }
    onChanged(); setBusy(false)
  }

  async function downloadInvoice() {
    if (!selected) return
    const caseAssignments = assignments.filter(x => x.case_id === selected.case_id && x.contractor_id != null)
    const approved = caseAssignments.filter(x =>
      qaByAssignment.get(x.id)?.qa_status === 'approved' && x.submitted_at)
    const items = (approved.length > 0 ? approved : caseAssignments).map(x => ({
      assignmentId: x.id, evalType: x.eval_type || '', dateOfService: x.testing_date || x.submitted_at,
    })).sort((a, b) => a.assignmentId - b.assignmentId)
    // Last 4 digits: per-district sequence (1000, 1001, ...) assigned in invoice-creation order.
    const { data: seq, error } = await supabase.rpc('allocate_invoice_seq', { p_case_id: selected.case_id })
    if (error) { setMsg({ kind: 'danger', text: `Could not assign an invoice number: ${error.message}` }); return }
    const { data: done } = await supabase.from('adhoc_services').select('*').eq('case_id', selected.case_id).eq('status', 'completed')
    const adhocItems = (done || []).map(s => ({ label: adhocLabel(s), amount: adhocBill(s), dateOfService: s.completed_at }))
    generateInvoiceDoc({
      caseNumber: selected.Cases?.case_number || String(selected.case_id),
      studentName: selected.Cases?.Student_name || '',
      districtName: selected.Cases?.School_district || '',
      language: selected.Cases?.Language || null,
      rate: await getRate(selected.Cases?.Language),
      invoiceNumber: `${selected.Cases?.case_number || selected.case_id}-${seq}`,
      lineItems: [...items.map(l => ({ evalType: l.evalType, dateOfService: l.dateOfService })), ...adhocItems],
    })
  }

  // Manual fallback: normally the invoice records itself when the last report
  // on the case is approved. This re-runs the same routine (safe to press twice).
  async function recordInvoice() {
    if (!selected) return
    setBusy(true); setMsg(null)
    const caseAssignments = assignments.filter(x => x.case_id === selected.case_id && x.contractor_id != null)
    const approvedCount = caseAssignments.filter(x => qaByAssignment.get(x.id)?.qa_status === 'approved').length || 1
    const res = await autoRecordInvoice({ id: selected.case_id, ...(selected.Cases || {}) }, approvedCount)
    if (res.error) setMsg({ kind: 'danger', text: res.error })
    else if (res.skipped === 'already recorded') setMsg({ kind: 'info', text: `Invoice ${res.invoice_number} is already in Client Invoices.` })
    else setMsg({ kind: 'success', text: `Invoice ${res.invoice_number} recorded in Client Invoices ($${Number(res.amount).toLocaleString()}).` })
    onChanged(); setBusy(false)
  }

  const selectedQa = selected ? qaByAssignment.get(selected.id) : null

  return (
    <>
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        {[['all', 'All Submitted'], ['pending', `Pending Review`]].map(([id, label]) => (
          <span key={id} className={`filter-chip ${tab === id ? 'active' : ''}`} onClick={() => { setTab(id); setSelectedId(null) }}
            style={id === 'pending' ? { position: 'relative' } : undefined}>
            {label}
            {id === 'pending' && pendingCount > 0 && (
              <span title={`${pendingCount} submitted report${pendingCount === 1 ? '' : 's'} not yet approved — same number as the red badge next to "Report Review" in the sidebar`}
                style={{
                  position: 'absolute', top: -9, right: -9, minWidth: 19, height: 19, padding: '0 5px', boxSizing: 'border-box',
                  borderRadius: 10, background: '#e53935', color: '#fff', fontSize: 11, fontWeight: 700, lineHeight: '19px',
                  textAlign: 'center', boxShadow: '0 0 0 2px #fff, 0 1px 3px rgba(0,0,0,.3)', pointerEvents: 'none',
                }}>{pendingCount}</span>
            )}
          </span>
        ))}
      </div>
      {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="card">
          <div className="card-title">Submitted Reports ({rows.length})</div>
          <div className="tbl-wrap">
            <table>
              <thead><tr><th>Case</th><th>Student</th><th>District</th><th>Evaluation</th><th>Submitted</th><th>Due Date</th><th>QA Status</th></tr></thead>
              <tbody>
                {rows.length === 0 && <tr><td colSpan={7} style={{ color: '#888' }}>Nothing awaiting review.</td></tr>}
                {caseGroups.map(g => {
                  if (g.items.length === 1) {
                    const a = g.items[0]
                    return (
                      <tr key={a.id} onClick={() => openReview(a)} style={{ cursor: 'pointer', background: selectedId === a.id ? 'var(--accent-light)' : undefined }}>
                        <td><span className="tbl-link">{a.Cases?.case_number || a.case_id}</span></td>
                        <td>{a.Cases?.Student_name || '—'}</td>
                        <td>{a.Cases?.School_district || '—'}</td>
                        <td>{a.eval_type || '—'} — {a.Contractors?.name || '—'}</td>
                        <td>{fmtDate((a.submitted_at || '').slice(0, 10))}</td>
                        <td style={dueColor(a.report_due_date || a.Cases?.Report_Due_date)}>{fmtDate(a.report_due_date || a.Cases?.Report_Due_date) || '—'}</td>
                        <td>{qaBadge(a)}</td>
                      </tr>
                    )
                  }
                  const approved = g.items.filter(x => qaByAssignment.get(x.id)?.qa_status === 'approved').length
                  const allApproved = caseAllApproved(g.case_id)
                  return (
                    <Fragment key={g.case_id}>
                      <tr style={{ cursor: 'pointer' }} onClick={() => toggle(g.case_id)}>
                        <td><span className="tbl-link">{g.caseRow?.case_number || g.case_id}</span></td>
                        <td>{g.caseRow?.Student_name || '—'}</td>
                        <td>{g.caseRow?.School_district || '—'}</td>
                        <td><span style={{ display: 'inline-block', width: 12 }}>{isOpen(g.case_id) ? '▾' : '▸'}</span>{g.items.length} evaluations</td>
                        <td>—</td>
                        <td style={dueColor(g.caseRow?.Report_Due_date)}>{fmtDate(g.caseRow?.Report_Due_date) || '—'}</td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <span className={`badge-s ${approved === g.items.length ? 's-completed' : 's-pending'}`}>{approved}/{g.items.length} approved</span>
                          {allApproved && <>{' '}<button className="btn btn-ghost btn-sm" title="Download all reports for this student as one zip" disabled={busy} onClick={e => { e.stopPropagation(); consolidateReports(g.case_id, g.caseRow) }}>📦</button></>}
                        </td>
                      </tr>
                      {isOpen(g.case_id) && g.items.map(a => (
                        <tr key={a.id} onClick={() => openReview(a)} style={{ cursor: 'pointer', background: selectedId === a.id ? 'var(--accent-light)' : '#f8fafc' }}>
                          <td></td>
                          <td></td>
                          <td></td>
                          <td style={{ paddingLeft: 24 }}>↳ {a.eval_type || '—'} — {a.Contractors?.name || '—'}</td>
                          <td>{fmtDate((a.submitted_at || '').slice(0, 10))}</td>
                          <td style={dueColor(a.report_due_date || a.Cases?.Report_Due_date)}>{fmtDate(a.report_due_date || a.Cases?.Report_Due_date) || '—'}</td>
                          <td>{qaBadge(a)}</td>
                        </tr>
                      ))}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* The review box stays pinned while the report list scrolls (it scrolls inside itself if taller than the window). */}
        <div style={{ alignSelf: 'stretch' }}>
        {selected && form ? (
          <div className="card" style={{ border: '2px solid var(--accent)', position: 'sticky', top: 0, maxHeight: 'calc(100vh - 90px)', overflowY: 'auto' }}>
            <div className="card-title">
              🔍 Review — {selected.Cases?.case_number} · {selected.eval_type} · {selected.Contractors?.name}
            </div>
            <div style={{ marginBottom: 10 }}>
              {(() => {
                const files = reportFilesOf(selected)
                if (!files.length) return <span style={{ fontSize: 12, color: '#888' }}>No report file on this assignment.</span>
                return files.map((f, i) => (
                  <button key={f.path || i} className="btn btn-secondary btn-sm" style={{ marginRight: 6, marginBottom: 4 }} onClick={() => viewReportPath(f.path)}>📄 {f.name || f.path.split('/').pop()}</button>
                ))
              })()}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 10 }}>
              {QA_CHECKS.map(([key, label]) => (
                <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                  <input type="checkbox" checked={!!form[key]}
                    onChange={e => setForm(p => ({ ...p, [key]: e.target.checked }))} /> {label}
                </label>
              ))}
            </div>
            <div className="form-group">
              <label>Reviewer Notes</label>
              <textarea value={form.qa_notes} onChange={e => setForm(p => ({ ...p, qa_notes: e.target.value }))}
                placeholder="Notes for revisions or the record…" />
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => saveReview('approved')}>✅ Approve</button>
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => saveReview('needs_revision')}>↩ Needs Revision</button>
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => saveReview(selectedQa?.qa_status ?? 'in_review')}>💾 Save</button>
            </div>
            {selectedQa?.qa_status === 'approved' && (
              <div style={{ marginTop: 14, borderTop: '1px solid #e5e7eb', paddingTop: 12 }}>
                <div className="card-title" style={{ marginBottom: 8 }}>🧾 District Invoice</div>
                <div style={{ fontSize: 12, color: '#888', marginBottom: 8 }}>
                  ${RATE_PER_EVAL}/evaluation on Learning Tree letterhead.
                  {selectedQa.invoice_status ? ` Invoice status: ${selectedQa.invoice_status}.` : ''}
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button className="btn btn-secondary btn-sm" onClick={downloadInvoice}>⬇ Download Invoice (.doc)</button>
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={recordInvoice} title="Normally automatic when the last report is approved — use this to force it">Record invoice now</button>
                </div>
              </div>
            )}
            {caseAllApproved(selected.case_id) && (
              <div style={{ marginTop: 14, borderTop: '1px solid #e5e7eb', paddingTop: 12 }}>
                <div className="card-title" style={{ marginBottom: 6 }}>📦 Consolidated Reports</div>
                <div style={{ fontSize: 12, color: '#888', marginBottom: 8 }}>
                  All evaluations for <strong>{selected.Cases?.Student_name}</strong> are approved — bundle every evaluator's report into one file to send out.
                </div>
                <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => consolidateReports(selected.case_id, selected.Cases)}>📦 Download all reports (.zip)</button>
                <div style={{ marginTop: 14, borderTop: '1px solid #e5e7eb', paddingTop: 12 }}>
                  <div className="card-title" style={{ marginBottom: 6 }}>✅ Complete the Case</div>
                  {selected.Cases?.sent_to_district_at ? (
                    <div style={{ fontSize: 12, color: 'var(--green)' }}>
                      ✓ This case is already marked complete (as of {fmtDate(selected.Cases.sent_to_district_at)}). It shows as Complete on the Cases page.
                    </div>
                  ) : (
                    <>
                      <div style={{ fontSize: 12, color: '#888', marginBottom: 8 }}>
                        Once the consolidated reports have been sent to the district, mark this case complete. It will show as Complete on the Cases page too.
                      </div>
                      <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => markCaseComplete(selected.case_id, selected.Cases)}>✅ Mark Case as Complete</button>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="card" style={{ color: '#888', position: 'sticky', top: 0 }}>Select a submitted report on the left to review it.</div>
        )}
        </div>
      </div>
    </>
  )
}

function EmailLog({ emailLog, assignments, onChanged }) {
  const assignmentById = new Map(assignments.map(a => [a.id, a]))
  const [busy, setBusy] = useState(false)
  const [runResult, setRunResult] = useState(null)
  const [msg, setMsg] = useState(null)

  async function runReminders(dryRun) {
    setBusy(true); setMsg(null); setRunResult(null)
    const { data, error } = await supabase.functions.invoke('send-reminders', { body: { dry_run: dryRun } })
    if (error || !data?.success) {
      setMsg({ kind: 'danger', text: data?.error || error?.message || 'Reminder run failed.' })
    } else {
      setRunResult(data)
      if (!dryRun) onChanged()
    }
    setBusy(false)
  }

  const [acceptBusy, setAcceptBusy] = useState(false)
  const [acceptResult, setAcceptResult] = useState(null)
  const [acceptMsg, setAcceptMsg] = useState(null)
  async function runAcceptance(dryRun) {
    setAcceptBusy(true); setAcceptMsg(null); setAcceptResult(null)
    const { data, error } = await supabase.functions.invoke('send-acceptance-reminders', { body: { dry_run: dryRun } })
    if (error || !data?.success) {
      setAcceptMsg({ kind: 'danger', text: data?.error || error?.message || 'Acceptance reminder run failed.' })
    } else {
      setAcceptResult(data)
      if (!dryRun) onChanged()
    }
    setAcceptBusy(false)
  }

  return (
    <>
      <div className="card" style={{ marginBottom: 14, border: '2px solid var(--accent)' }}>
        <div className="card-title">🔔 Due-Date Reminders</div>
        <div style={{ fontSize: 13, color: '#555', marginBottom: 10 }}>
          Reminders go out automatically every morning (8am ET) to contractors whose reports are due in
          7 or 3 days. Use <strong>Preview</strong> to see who would get one today without sending anything.
        </div>
        {msg && <div className={`alert alert-${msg.kind}`}>{msg.text}</div>}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => runReminders(true)}>👁 Preview today's reminders</button>
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => runReminders(false)}>📤 Send now</button>
        </div>
        {runResult && (
          <div style={{ marginTop: 12 }}>
            {runResult.redirect_active && (
              <div className="alert alert-warn">🧪 Test mode is ON — every email is redirected to <strong>{runResult.redirect_to}</strong> instead of the contractor.</div>
            )}
            <div style={{ fontSize: 13, marginBottom: 6 }}>
              {runResult.dry_run ? 'Would send' : 'Sent'} <strong>{runResult.dry_run ? runResult.matched : runResult.sent}</strong> reminder{(runResult.dry_run ? runResult.matched : runResult.sent) === 1 ? '' : 's'}
              {' '}(windows: {runResult.checked_windows.join(', ')} days; from: {runResult.from})
            </div>
            {runResult.results.length > 0 && (
              <div className="tbl-wrap">
                <table>
                  <thead><tr><th>Case</th><th>Contractor</th><th>Due</th><th>Days</th><th>To</th><th>Status</th></tr></thead>
                  <tbody>
                    {runResult.results.map((r, i) => (
                      <tr key={i}>
                        <td>{r.case_number || r.assignment_id}</td>
                        <td>{r.contractor || '—'}</td>
                        <td>{r.due_date ? fmtDate(r.due_date) : '—'}</td>
                        <td>{r.days}</td>
                        <td style={{ fontSize: 12 }}>{r.actual_to || r.intended_to || '—'}{r.redirected ? ' (redirected)' : ''}</td>
                        <td><Badge status={r.status === 'sent' ? 'Completed' : r.status === 'dry_run' ? 'Pending' : r.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
      <div className="card" style={{ marginBottom: 14, border: '2px solid var(--accent)' }}>
        <div className="card-title">🤝 Acceptance Reminders</div>
        <div style={{ fontSize: 13, color: '#555', marginBottom: 10 }}>
          A reminder goes out automatically every weekday morning (8am ET) to any contractor who still
          hasn&apos;t accepted or declined an assignment <strong>3 business days</strong> after it was sent.
          Each assignment is reminded once. Use <strong>Preview</strong> to see who would get one today.
        </div>
        {acceptMsg && <div className={`alert alert-${acceptMsg.kind}`}>{acceptMsg.text}</div>}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-secondary btn-sm" disabled={acceptBusy} onClick={() => runAcceptance(true)}>👁 Preview</button>
          <button className="btn btn-primary btn-sm" disabled={acceptBusy} onClick={() => runAcceptance(false)}>📤 Send now</button>
        </div>
        {acceptResult && (
          <div style={{ marginTop: 12 }}>
            {acceptResult.redirect_active && (
              <div className="alert alert-warn">🧪 Test mode is ON — every email is redirected to <strong>{acceptResult.redirect_to}</strong> instead of the contractor.</div>
            )}
            <div style={{ fontSize: 13, marginBottom: 6 }}>
              {acceptResult.dry_run ? 'Would send' : 'Sent'} <strong>{acceptResult.dry_run ? acceptResult.matched : acceptResult.sent}</strong> reminder{(acceptResult.dry_run ? acceptResult.matched : acceptResult.sent) === 1 ? '' : 's'}
              {' '}(≥ {acceptResult.threshold_business_days} business days unaccepted; from: {acceptResult.from})
            </div>
            {acceptResult.results.length > 0 && (
              <div className="tbl-wrap">
                <table>
                  <thead><tr><th>Case</th><th>Contractor</th><th>Bus. days</th><th>To</th><th>Status</th></tr></thead>
                  <tbody>
                    {acceptResult.results.map((r, i) => (
                      <tr key={i}>
                        <td>{r.case_number || r.assignment_id}</td>
                        <td>{r.contractor || '—'}</td>
                        <td>{r.days}</td>
                        <td style={{ fontSize: 12 }}>{r.actual_to || r.intended_to || '—'}{r.redirected ? ' (redirected)' : ''}</td>
                        <td><Badge status={r.status === 'sent' ? 'Completed' : r.status === 'dry_run' ? 'Pending' : r.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">Sent Emails ({emailLog.length})</div>
        <div className="tbl-wrap">
          <table>
            <thead><tr><th>When</th><th>To</th><th>Type</th><th>Case</th><th>Status</th></tr></thead>
            <tbody>
              {emailLog.length === 0 && <tr><td colSpan={5} style={{ color: '#888' }}>No emails sent yet.</td></tr>}
              {emailLog.map(e => {
                const a = assignmentById.get(e.assignment_id)
                return (
                  <tr key={e.id}>
                    <td>{new Date(e.sent_at).toLocaleString()}</td>
                    <td>{e.sent_to}</td>
                    <td>{(e.email_type || '').replace(/_/g, ' ')}</td>
                    <td>{a?.Cases?.case_number || e.details || '—'}</td>
                    <td><Badge status={e.status === 'delivered' ? 'Completed' : e.status} /></td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </>
  )
}

function DueMonitor({ assignments, onOpenCase }) {
  const rows = [...assignments].sort((a, b) => (a.report_due_date || '9999') < (b.report_due_date || '9999') ? -1 : 1)
  return (
    <div className="card">
      <div className="card-title">Upcoming &amp; Overdue Deadlines ({rows.length} open assignments)</div>
      <div className="tbl-wrap">
        <table>
          <thead><tr><th>Case</th><th>Student</th><th>District</th><th>Eval Type</th><th>Contractor</th><th>Due</th><th>Days Left</th><th>Testing Date</th><th>Status</th></tr></thead>
          <tbody>
            {rows.slice(0, 300).map(a => {
              const n = daysLeft(a.report_due_date)
              return (
                <tr key={a.id}>
                  <td><span className="tbl-link" onClick={() => onOpenCase(a.case_id)}>{a.Cases?.case_number || a.case_id}</span></td>
                  <td>{a.Cases?.Student_name || '—'}</td>
                  <td>{a.Cases?.School_district || '—'}</td>
                  <td>{a.eval_type || '—'}</td>
                  <td>{a.Contractors?.name || <span className="badge-s s-unassigned">Unassigned</span>}</td>
                  <td style={dueColor(a.report_due_date)}>{fmtDate(a.report_due_date)}</td>
                  <td style={dueColor(a.report_due_date)}>{n === null ? '—' : n < 0 ? `${-n} overdue` : n}</td>
                  <td>{a.testing_date ? fmtDate(a.testing_date) : <span style={{ color: 'var(--red)' }}>Not set</span>}</td>
                  <td><Badge status={a.status} /></td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
