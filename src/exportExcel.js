// Export all cases + assignments to a real .xlsx workbook (two sheets).
import * as XLSX from 'xlsx'

function isoDate(d) {
  if (!d) return ''
  const s = String(d)
  return s.length >= 10 ? s.slice(0, 10) : s
}

export function buildCasesWorkbook(cases, assignments, paidByCase) {
  // One row per assignment, grouped under its case
  const asgByCase = {}
  for (const a of assignments) {
    asgByCase[a.case_id] = asgByCase[a.case_id] || []
    asgByCase[a.case_id].push(a)
  }

  // ── Cases sheet ──
  const caseRows = cases.map(c => {
    const asg = asgByCase[c.id] || []
    const submitted = asg.filter(a => (a.status || '').toLowerCase() === 'submitted').length
    return {
      'Case #': c.case_number || '',
      'Student': c.Student_name || '',
      'DOB': isoDate(c.student_dob),
      'Grade': c['grade level'] || '',
      'Language': c.Language || '',
      'District': c.School_district || '',
      'County': c.County || '',
      'Status': c.Status || '',
      'Invoice Paid': (() => { const p = paidByCase?.get(c.id); return p ? (p.date || 'Paid') : '' })(),
      'Report Due Date': isoDate(c.Report_Due_date),
      'Eval Types Requested': c.evaluation_type || '',
      'Testing Materials': c.testing_materials || '',
      'Reason for Referral': c.reason_for_referral || '',
      'Parent / Guardian': c.parents_name || '',
      'Parent Phone': c.parents_phone != null ? String(c.parents_phone) : '',
      'Parent Email': c.parents_email || '',
      'Home Address': c.home_address || '',
      'Case Manager': c.case_manager_name || '',
      'Case Manager Email': c.case_manager_email || '',
      'District Contact': c.district_contact || '',
      'Referral Source': c.referral_source || '',
      'Referral Source Contact': c.referral_source_contact || '',
      'Referral Date': isoDate(c.referral_date),
      'Created Date': isoDate(c.created_date),
      'Assignments': asg.length,
      'Submitted': submitted,
    }
  })

  // ── Assignments sheet ──
  const asgRows = assignments.map(a => ({
    'Case #': a.Cases?.case_number || a.case_id || '',
    'Student': a.Cases?.Student_name || '',
    'District': a.Cases?.School_district || '',
    'Contractor': a.Contractors?.name || '',
    'Contractor Email': a.Contractors?.email || '',
    'Eval Type': a.eval_type || '',
    'Status': a.status || '',
    'Acceptance': a.acceptance_status || '',
    'Report Due Date': isoDate(a.report_due_date),
    'Testing Date': isoDate(a.testing_date),
    'Submitted At': isoDate(a.submitted_at),
    'Report File': a.report_file_name || (a.report_url ? a.report_url.split('/').pop() : ''),
    'Decline Reason': a.decline_reason || '',
    'Notes': a.notes || '',
  }))

  const wb = XLSX.utils.book_new()
  const casesSheet = XLSX.utils.json_to_sheet(caseRows.length ? caseRows : [{ 'Case #': '(no cases)' }])
  const asgSheet = XLSX.utils.json_to_sheet(asgRows.length ? asgRows : [{ 'Case #': '(no assignments)' }])

  // Reasonable column widths so it's readable on open
  casesSheet['!cols'] = Object.keys(caseRows[0] || { a: 1 }).map(k =>
    ({ wch: ['Testing Materials', 'Reason for Referral', 'Home Address', 'Eval Types Requested'].includes(k) ? 40 : 16 }))
  asgSheet['!cols'] = Object.keys(asgRows[0] || { a: 1 }).map(k =>
    ({ wch: ['Notes', 'Decline Reason', 'Report File'].includes(k) ? 30 : 16 }))

  XLSX.utils.book_append_sheet(wb, casesSheet, 'Cases')
  XLSX.utils.book_append_sheet(wb, asgSheet, 'Assignments')
  return wb
}

// One month of contractor payroll (month = 'YYYY-MM'; rows = payroll lines / an archive snapshot).
// tag (optional) is added to the file name, e.g. 'paid-2026-12-25' for a filtered export.
export function exportPayrollToExcel(month, rows, tag = '') {
  const [y, m] = String(month || '').split('-').map(Number)
  const monthEnd = (y && m) ? `${m}/${new Date(y, m, 0).getDate()}/${y}` : (month || '')
  const out = (rows || []).map((r, i) => ({
    '#': i + 1,
    'Month': monthEnd,
    'Evaluator': r.evaluator || '',
    'Field': r.field || '',
    'Case #': r.case_number || '',
    'Student Name': r.student || '',
    'Earnings': Number(r.amount || 0),
    'Preferred Payment Method': r.payment_method || '',
    'Report Received': isoDate(r.report_received),
    'Date Paid': isoDate(r.date_paid),
  }))
  out.push({ '#': '', 'Month': '', 'Evaluator': 'TOTAL', 'Field': '', 'Case #': '', 'Student Name': `${(rows || []).length} evaluations`,
    'Earnings': (rows || []).reduce((n, r) => n + Number(r.amount || 0), 0), 'Preferred Payment Method': '', 'Report Received': '', 'Date Paid': '' })
  const ws = XLSX.utils.json_to_sheet(out)
  ws['!cols'] = [{ wch: 5 }, { wch: 11 }, { wch: 26 }, { wch: 16 }, { wch: 10 }, { wch: 30 }, { wch: 10 }, { wch: 24 }, { wch: 15 }, { wch: 12 }]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, (y && m) ? new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long' }) : 'Payroll')
  XLSX.writeFile(wb, `learning-tree-payroll-${month}${tag ? `-${tag}` : ''}.xlsx`)
}

// A payroll quarter: every evaluation in its three payroll months (with a subtotal after
// each month and a quarter total), plus a per-evaluator summary sheet.
// months: [{ month: 'YYYY-MM', rows: [...same shape as exportPayrollToExcel rows] }]
export function exportPayrollQuarterToExcel(quarter, label, months, tag = '') {
  const monthName = ym => { const [y, m] = String(ym || '').split('-').map(Number); return (y && m) ? new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) : (ym || '') }
  const sum = rows => rows.reduce((n, r) => n + Number(r.amount || 0), 0)
  const blank = { '#': '', 'Payroll Month': '', 'Evaluator': '', 'Field': '', 'Case #': '', 'Student Name': '', 'Earnings': '', 'Preferred Payment Method': '', 'Report Received': '', 'Date Paid': '' }
  const out = []
  let n = 0
  for (const { month, rows } of months || []) {
    if (!rows || rows.length === 0) continue
    for (const r of rows) {
      out.push({
        '#': ++n, 'Payroll Month': monthName(month), 'Evaluator': r.evaluator || '', 'Field': r.field || '',
        'Case #': r.case_number || '', 'Student Name': r.student || '', 'Earnings': Number(r.amount || 0),
        'Preferred Payment Method': r.payment_method || '', 'Report Received': isoDate(r.report_received), 'Date Paid': isoDate(r.date_paid),
      })
    }
    out.push({ ...blank, 'Evaluator': `${monthName(month)} subtotal`, 'Student Name': `${rows.length} evaluation${rows.length === 1 ? '' : 's'}`, 'Earnings': sum(rows) })
  }
  const all = (months || []).flatMap(x => x.rows || [])
  out.push({ ...blank, 'Evaluator': `${label} TOTAL`, 'Student Name': `${all.length} evaluation${all.length === 1 ? '' : 's'}`, 'Earnings': sum(all) })
  const ws = XLSX.utils.json_to_sheet(out)
  ws['!cols'] = [{ wch: 5 }, { wch: 16 }, { wch: 30 }, { wch: 16 }, { wch: 10 }, { wch: 30 }, { wch: 10 }, { wch: 24 }, { wch: 15 }, { wch: 12 }]

  // By evaluator: one row each, with their total per payroll month and for the quarter.
  const monthKeys = (months || []).map(x => x.month)
  const byEval = new Map()
  for (const { month, rows } of months || []) {
    for (const r of rows || []) {
      const k = r.evaluator || '(unknown)'
      const e = byEval.get(k) || { field: r.field || '', method: r.payment_method || '', count: 0, total: 0, perMonth: {} }
      e.count++; e.total += Number(r.amount || 0)
      e.perMonth[month] = (e.perMonth[month] || 0) + Number(r.amount || 0)
      byEval.set(k, e)
    }
  }
  const summary = [...byEval.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, e]) => {
    const row = { 'Evaluator': name, 'Field': e.field, 'Preferred Payment Method': e.method, 'Evaluations': e.count }
    for (const m of monthKeys) row[monthName(m)] = e.perMonth[m] || 0
    row['Quarter Total'] = e.total
    return row
  })
  const totalRow = { 'Evaluator': 'TOTAL', 'Field': '', 'Preferred Payment Method': '', 'Evaluations': all.length }
  for (const m of monthKeys) totalRow[monthName(m)] = sum((months.find(x => x.month === m) || {}).rows || [])
  totalRow['Quarter Total'] = sum(all)
  summary.push(totalRow)
  const ws2 = XLSX.utils.json_to_sheet(summary)
  ws2['!cols'] = [{ wch: 30 }, { wch: 16 }, { wch: 24 }, { wch: 11 }, ...monthKeys.map(() => ({ wch: 16 })), { wch: 14 }]

  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'All evaluations')
  XLSX.utils.book_append_sheet(wb, ws2, 'By evaluator')
  XLSX.writeFile(wb, `learning-tree-payroll-${quarter}${tag ? `-${tag}` : ''}.xlsx`)
}

// One evaluator's evaluations for a year (rows from the Payroll "By Evaluator" view).
export function exportEvaluatorYearToExcel(name, year, lines) {
  const monthLabel = ym => { const [y, m] = String(ym || '').split('-').map(Number); return (y && m) ? new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) : (ym || '') }
  const out = (lines || []).map((l, i) => ({
    '#': i + 1,
    'Payroll Month': monthLabel(l.month),
    'Case #': l.case_number || '',
    'Student Name': l.student || '',
    'Evaluation': l.field || '',
    'Report Received': isoDate(l.received),
    'Amount': Number(l.amount || 0),
    'Date Paid': isoDate(l.paid),
    'Status': l.paid ? 'Paid' : 'Unpaid',
  }))
  const total = (lines || []).reduce((n, l) => n + Number(l.amount || 0), 0)
  const paid = (lines || []).filter(l => l.paid).reduce((n, l) => n + Number(l.amount || 0), 0)
  out.push({ '#': '', 'Payroll Month': '', 'Case #': '', 'Student Name': `TOTAL ${year} — ${(lines || []).length} evaluations`, 'Evaluation': '', 'Report Received': '', 'Amount': total, 'Date Paid': '', 'Status': `${paid} paid / ${total - paid} unpaid` })
  const ws = XLSX.utils.json_to_sheet(out)
  ws['!cols'] = [{ wch: 5 }, { wch: 16 }, { wch: 10 }, { wch: 30 }, { wch: 14 }, { wch: 15 }, { wch: 10 }, { wch: 12 }, { wch: 22 }]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, String(year))
  const safe = String(name || 'evaluator').replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-')
  XLSX.writeFile(wb, `learning-tree-${safe}-${year}.xlsx`)
}

export function exportCasesToExcel(cases, assignments, paidByCase) {
  const wb = buildCasesWorkbook(cases, assignments, paidByCase)
  const today = new Date().toISOString().slice(0, 10)
  XLSX.writeFile(wb, `learning-tree-cases-${today}.xlsx`)
}
