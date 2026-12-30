const DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const EVENT = /^([0-9]{4}-[0-9]{2}-[0-9]{2})T((?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9])(?:\.([0-9]{1,6}))?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/;
const SOURCE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MEASURE = /^[A-Z][A-Z0-9-]{0,15}$/;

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

export function parsePage(input) {
  const page = object(input, 'page');
  const source = validateSource(page.source);
  if (!['members', 'claims'].includes(page.feed)) fail('feed');
  if (!Array.isArray(page.rows) || page.rows.length < 1 || page.rows.length > 100) fail('rows');
  return {source, feed: page.feed, rows: page.rows};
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
  return {
    ...identity,
    display_name: field(row, ['display_name', 'name', 'full_name'], boundedText(120)),
    event_at: field(row, ['event_at', 'updated_at', 'as_of'], utc, required),
    risk_score: field(row, ['risk_score'], risk),
    call_opted_out: field(row, ['call_opted_out', 'opted_out', 'do_not_call'], boolean),
    last_contact_at: field(row, ['last_contact_at'], utc),
    gaps: gaps.map(parseGap)
  };
}
