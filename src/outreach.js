import {InputIssue, measureYear} from './contracts.js';

export const OPEN_GAP = [
  "g.reported_status = 'open' AND NOT EXISTS (",
  '  SELECT 1 FROM claims AS c',
  '  WHERE c.tenant_id = g.tenant_id AND c.member_id = g.member_id AND c.measure = g.measure',
  '    AND c.measure_year = g.measure_year AND c.qualifies = 1',
  ')'
].join('\n');

export function callQueue(database, tenantId, year, limit = 20, offset = 0, manager = null) {
  measureYear(year);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new InputIssue('invalid_value:limit');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new InputIssue('invalid_value:offset');
  // Eligibility here applies to the call worklist. Consumers receive only its display fields.
  const sql = [
    'SELECT m.member_id, m.display_name, m.risk_score, m.last_contact_at, COUNT(*) AS open_gap_count',
    'FROM care_gaps AS g JOIN members AS m ON m.tenant_id = g.tenant_id AND m.member_id = g.member_id',
    "WHERE g.tenant_id = ? AND g.measure_year = ? AND m.enrollment_status = 'active'",
    'AND m.call_opted_out = 0 AND m.phone IS NOT NULL',
    manager === null ? '' : 'AND m.care_manager = ?',
    'AND ' + OPEN_GAP,
    'GROUP BY m.member_id, m.display_name, m.risk_score, m.last_contact_at',
    "ORDER BY COALESCE(m.risk_score, -1) DESC, open_gap_count DESC, COALESCE(m.last_contact_at, '') ASC, m.member_id",
    'LIMIT ' + limit + ' OFFSET ' + offset
  ].join('\n');
  const params = manager === null ? [tenantId, year] : [tenantId, year, manager];
  return database.transaction(db => db.all(sql, params));
}
