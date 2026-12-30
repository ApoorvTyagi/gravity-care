const DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const EVENT = /^([0-9]{4}-[0-9]{2}-[0-9]{2})T((?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9])(?:\.([0-9]{1,6}))?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/;
const SOURCE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MEASURE = /^[A-Z][A-Z0-9-]{0,15}$/;
const GAP_MEASURES = new Set(['EED', 'BCS-E', 'CBP']);

export class InputIssue extends Error {}

export const DEFAULT_TENANT = 'blue-mesa';

function fail(field) {
  throw new InputIssue('invalid_value:' + field);
}

function object(value, field) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : fail(field);
}

function valueFor(row, names) {
  const name = names.find(key => Object.hasOwn(row, key));
  return name ? row[name] : undefined;
}

function field(row, names, parse, {required = false} = {}) {
  const value = valueFor(row, names);
  if (value === null || value === undefined) {
    if (required) throw new InputIssue('missing:' + names[0]);
    return null;
  }
  return parse(value, names[0]);
}

function boundedText(max) {
  return (value, name) => {
    if (typeof value !== 'string') return fail(name);
    const text = value.trim();
    return text && text.length <= max && !/[\u0000-\u001f\u007f]/u.test(text) ? text : fail(name);
  };
}

function boolean(value, name) {
  return typeof value === 'boolean' ? value : fail(name);
}

function date(value, name) {
  if (typeof value !== 'string' || !DATE.test(value) || Number(value.slice(0, 4)) < 1000) return fail(name);
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value) ? value : fail(name);
}

export function utc(value, name = 'event_at') {
  const match = typeof value === 'string' && EVENT.exec(value);
  if (!match) return fail(name);
  const [, day, time, fraction = '', offset] = match;
  date(day, name);
  const parsed = new Date(day + 'T' + time + offset);
  if (!Number.isFinite(parsed.getTime())) return fail(name);
  const canonical = parsed.toISOString();
  if (canonical.length !== 24 || canonical.startsWith('0000-')) return fail(name);
  return canonical.slice(0, 19) + '.' + fraction.padEnd(6, '0') + '+00:00';
}

function phone(value, name) {
  if (typeof value !== 'string' || !/^[0-9+ ().-]{10,24}$/.test(value)) return fail(name);
  let digits = value.replace(/[^0-9]/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  return digits.length === 10 ? digits : fail(name);
}

export function measureYear(value, name = 'measure_year') {
  return Number.isInteger(value) && value >= 1900 && value <= 9999 ? value : fail(name);
}

function measure(value, name) {
  return typeof value === 'string' && MEASURE.test(value) ? value : fail(name);
}

const id = boundedText(100);
const required = {required: true};

export function validateSource(source) {
  return typeof source === 'string' && SOURCE.test(source) ? source : fail('source');
}

export function parsePage(input, enrollmentSource = 'enrollment') {
  const page = object(input, 'page');
  const isExport = Object.hasOwn(page, 'data');
  const rows = isExport ? page.data : page.rows;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 100) fail('rows');
  if (isExport) {
    const isMemberPage = Object.hasOwn(page, 'page') || Object.hasOwn(page, 'snapshot_date');
    const snapshotDate = isMemberPage ? date(page.snapshot_date, 'snapshot_date') : null;
    return {
      source: enrollmentSource,
      feed: isMemberPage ? 'members' : 'claims',
      format: 'blue-mesa',
      snapshot_date: snapshotDate,
      rows
    };
  }
  const source = validateSource(page.source);
  if (!['members', 'claims'].includes(page.feed)) fail('feed');
  return {source, feed: page.feed, format: 'canonical', snapshot_date: null, rows};
}

export function parseMemberLookup(input) {
  const lookup = object(input, 'lookup');
  const keys = ['member_id', 'member_key', 'source_member_id'].filter(key => Object.hasOwn(lookup, key));
  if (keys.length !== 1) fail('lookup');
  const [key] = keys;
  const member = field(lookup, [key], id, required);
  if (key !== 'source_member_id' && Object.hasOwn(lookup, 'source')) fail('lookup');
  return {...(key === 'source_member_id' ? {source: validateSource(lookup.source)} : {}), [key]: member};
}

function careManager(value, name) {
  return boundedText(120)(value, name).normalize('NFC');
}

export function parseManagerFilter(input) {
  const filter = object(input, 'filter');
  const manager = field(filter, ['care_manager'], careManager, required);
  const {limit = 20, offset = 0} = filter;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('limit');
  if (!Number.isSafeInteger(offset) || offset < 0) fail('offset');
  return {care_manager: manager, limit, offset};
}

function enrollmentStatus(value, name) {
  return ['active', 'pending', 'deceased'].includes(value) ? value : fail(name);
}

function contactPrefs(value) {
  const prefs = object(value, 'contact_prefs');
  return {
    phone: field(prefs, ['phone'], boolean, required),
    sms: field(prefs, ['sms'], boolean),
    do_not_contact: field(prefs, ['do_not_contact'], boolean, required)
  };
}

function parseGap(input) {
  const gap = object(input, 'gaps');
  if (!['open', 'closed'].includes(gap.status)) fail('gaps.status');
  return {
    measure: field(gap, ['measure'], measure, required),
    measure_year: field(gap, ['measure_year'], measureYear, required),
    status: gap.status,
    event_at: field(gap, ['event_at'], utc)
  };
}

export function parseRow(input, feed) {
  const row = object(input, 'row');
  const identity = {
    source_member_id: field(row, ['source_member_id', 'member_id', 'patient_id'], id, required),
    date_of_birth: field(row, ['date_of_birth', 'dob'], date),
    phone: field(row, ['phone', 'phone_number'], phone)
  };
  if (feed === 'claims') {
    // Receipt time is validated as transport metadata. The merge uses service and revision times.
    field(row, ['received_at'], utc);
    return {
      ...identity,
      claim_id: field(row, ['claim_id'], id, required),
      measure: field(row, ['measure'], measure, required),
      service_date: field(row, ['service_date'], date, required),
      qualifies: field(row, ['qualifies'], boolean, required),
      event_at: field(row, ['event_at', 'updated_at'], utc)
    };
  }

  const gaps = Object.hasOwn(row, 'gaps') ? row.gaps : [];
  if (!Array.isArray(gaps) || gaps.length > 50) fail('gaps');
  const risk = (value, name) => Number.isFinite(value) && value >= 0 && value <= 100 ? value : fail(name);
  const prefs = field(row, ['contact_prefs'], contactPrefs);
  const optedOut = field(row, ['call_opted_out', 'opted_out', 'do_not_call'], boolean);
  return {
    ...identity,
    display_name: field(row, ['display_name', 'name', 'full_name'], boundedText(120)),
    event_at: field(row, ['event_at', 'updated_at', 'as_of'], utc, required),
    care_manager: field(row, ['care_manager'], careManager),
    enrollment_status: field(row, ['enrollment_status'], enrollmentStatus),
    preferred_language: field(row, ['preferred_language'], boundedText(24)),
    contact_prefs: prefs,
    risk_score: field(row, ['risk_score'], risk),
    call_opted_out: prefs ? prefs.do_not_contact || !prefs.phone || optedOut === true : optedOut,
    last_contact_at: field(row, ['last_contact_at'], utc),
    last_contact_outcome: field(row, ['last_contact_outcome'], boundedText(40)),
    gaps: gaps.map(parseGap)
  };
}

export function parseBlueMesaRow(input, feed, snapshotDate) {
  const row = object(input, 'row');
  const memberKey = field(row, ['member_key'], id, required);
  if (feed === 'claims') {
    const code = field(row, ['code'], measure, required);
    const serviceDate = field(row, ['service_date'], date, required);
    const receivedDate = field(row, ['received_date'], date, required);
    if (receivedDate < serviceDate) fail('received_date');
    return {
      source_member_id: memberKey,
      date_of_birth: null,
      phone: null,
      claim_id: null,
      measure: code,
      service_date: serviceDate,
      qualifies: row.note === 'closes_gap' && GAP_MEASURES.has(code),
      event_at: utc(receivedDate + 'T00:00:00Z')
    };
  }

  const firstName = field(row, ['first_name'], boundedText(60), required);
  const lastName = field(row, ['last_name'], boundedText(60), required);
  const year = measureYear(Number(snapshotDate.slice(0, 4)));
  if (!Array.isArray(row.open_gaps) || row.open_gaps.some(code => !GAP_MEASURES.has(code))) fail('open_gaps');
  const gaps = [...new Set(row.open_gaps)].sort().map(code => ({measure: code, measure_year: year, status: 'open'}));
  return {
    ...parseRow({
      member_id: memberKey,
      display_name: firstName + ' ' + lastName,
      phone: row.phone,
      care_manager: field(row, ['care_manager'], careManager, required),
      enrollment_status: field(row, ['enrollment_status'], enrollmentStatus, required),
      preferred_language: row.preferred_language,
      contact_prefs: field(row, ['contact_prefs'], object, required),
      risk_score: row.risk_score,
      last_contact_at: row.last_contact_at,
      last_contact_outcome: row.last_contact_outcome,
      event_at: snapshotDate + 'T00:00:00Z',
      gaps
    }, feed),
    snapshot_year: year
  };
}
