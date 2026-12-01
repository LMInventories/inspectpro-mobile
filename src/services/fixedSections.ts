// Fixed sections (meter readings, keys, alarms, cleaning ...): how they're laid out in
// report_data, and the checks the pre-finalise Review Report runs over them.
//
// Their data lives in report_data[sectionKey][rowId], rows coming from the section settings plus
// the section's _extra rows; rows the clerk removed are listed in _hidden.

import { api } from './api'

export type FixedSection = {
  name: string
  items?: any[]
  columns?: string[]
  sectionKey: string
  type: string
  secIdx: number
}

export type FixedRow = { itemId: string; label: string; extra: any; defaults: Record<string, string> }
export type FixedIssue = { code: string; message: string }

export function inferFixedType(cols: string[]): string {
  const c = cols || []
  if (c.includes('reading'))                                                   return 'meter_readings'
  if (c.includes('cleanliness'))                                               return 'cleaning_summary'
  // answer-based checks must come before condition/description
  if (c.includes('name') && c.includes('answer') && c.includes('question'))   return 'fire_door_safety'
  if (c.includes('answer') && c.includes('question'))                         return 'smoke_alarms'
  if (c.includes('answer') && c.includes('description'))                      return 'health_safety'
  if (c.includes('answer') && c.includes('name'))                             return 'smoke_alarms'
  if (c.includes('condition'))                                                 return 'condition_summary'
  if (c.includes('description'))                                               return 'keys'
  return 'condition_summary'
}

// The section settings as the app uses them. The key and row ids depend on each section's position
// among the enabled ones, so every screen must build them this way.
export function buildFixedSections(raw: any[]): FixedSection[] {
  return (raw || [])
    .filter((s: any) => s.enabled !== false)
    .map((s: any, secIdx: number) => ({
      ...s,
      sectionKey: `fs_${secIdx}_${s.name.toLowerCase().replace(/[^a-z0-9]/g, '_')}`,
      type: inferFixedType(s.columns || []),
      secIdx,
    }))
}

// Sections for an inspection: the copy embedded at download time, else a live fetch. Heads-Up
// inspections prefer the live set (older downloads embedded the Check In sections).
export async function loadFixedSections(inspection: any): Promise<FixedSection[]> {
  const cached: any[] = Array.isArray(inspection?.fixedSections) ? inspection.fixedSections : []
  const type = inspection?.inspection_type
  if (cached.length && type !== 'heads_up') return buildFixedSections(cached)
  try {
    const res = type === 'heads_up' ? await api.getHeadsUpSections()
      : type === 'midterm' ? await api.getMidtermSections()
      : await api.getFixedSections()
    return buildFixedSections(Array.isArray(res.data) ? res.data : [])
  } catch {
    return buildFixedSections(cached)
  }
}

export const FIXED_FIELDS: Record<string, Array<{ key: string; label: string }>> = {
  meter_readings:    [{ key: 'locationSerial', label: 'Location / Serial' }, { key: 'reading', label: 'Reading' }],
  cleaning_summary:  [{ key: 'cleanliness', label: 'Cleanliness' }, { key: 'cleanlinessNotes', label: 'Additional notes' }],
  fire_door_safety:  [{ key: 'answer', label: 'Answer' }, { key: 'notes', label: 'Notes' }],
  smoke_alarms:      [{ key: 'answer', label: 'Answer' }, { key: 'notes', label: 'Notes' }],
  health_safety:     [{ key: 'answer', label: 'Answer' }, { key: 'notes', label: 'Notes' }],
  keys:              [{ key: 'description', label: 'Description' }],
  condition_summary: [{ key: 'condition', label: 'Condition' }],
}

export const fieldsFor = (type: string) => FIXED_FIELDS[type] || FIXED_FIELDS.condition_summary

// Text from the section settings that the PDF prints when the clerk has entered nothing.
function templateDefaults(type: string, item: any): Record<string, string> {
  const raw: Record<string, any> =
      type === 'meter_readings'    ? { locationSerial: item.location_serial, reading: item.reading }
    : type === 'condition_summary' ? { condition: item.condition ?? item.description }
    : type === 'fire_door_safety'  ? { notes: item.additional_notes }
    : type === 'keys'              ? { description: item.description }
    : {}
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'string' && v.trim())) as Record<string, string>
}

// The rows on screen for a section, in the clerk's order.
export function fixedRows(section: FixedSection, rd: any): FixedRow[] {
  const data = rd?.[section.sectionKey] || {}
  const hidden = new Set<string>((data._hidden || []).map(String))
  const names: Record<string, string> = data._names || {}
  const extras: any[] = (data._extra || []).filter((e: any) => e?._eid)
  const rows: FixedRow[] = [
    ...(section.items || []).map((item: any, i: number) => ({
      itemId: `fs_${section.secIdx}_${i}`,
      label: item.name || item.question || 'Item',
      extra: null,
      defaults: templateDefaults(section.type, item),
    })),
    ...extras.map((e: any) => ({
      itemId: String(e._eid), label: e.name || e.question || 'Added item', extra: e, defaults: {},
    })),
  ]
    .filter(r => !hidden.has(r.itemId))
    .map(r => ({ ...r, label: names[r.itemId] || r.label }))
  const order: string[] = (data._itemOrder || []).map(String)
  const at = (id: string) => (order.indexOf(id) === -1 ? Infinity : order.indexOf(id))
  return order.length ? rows.sort((a, b) => (at(a.itemId) === at(b.itemId) ? 0 : at(a.itemId) - at(b.itemId))) : rows
}

export function fixedValues(section: FixedSection, row: FixedRow, rd: any): Record<string, string> {
  const data = rd?.[section.sectionKey]
  return Object.fromEntries(fieldsFor(section.type).map(({ key }) =>
    [key, readFixed(data, row.itemId, key) || row.defaults[key] || '']))
}

// ── Reading and writing one field ────────────────────────────────────────────
// A row's values are in sec[rowId]. Rows added on the web (or imported from a PDF) hold them on
// their _extra entry instead, and the PDF prints the entry's value first - so read it first and
// keep it in step when writing.

const extraEntry = (sec: any, itemId: string) =>
  (sec?._extra || []).find((e: any) => String(e?._eid) === String(itemId))

export function readFixed(sec: any, itemId: string, field: string): string {
  return String(extraEntry(sec, itemId)?.[field] || sec?.[itemId]?.[field] || '')
}

// Also records that this field was entered during this inspection, so dictation won't replace it.
export function writeFixed(
  rd: any, sectionKey: string, itemId: string, field: string, value: any, inspectionId: number,
): void {
  if (!rd[sectionKey]) rd[sectionKey] = {}
  const sec = rd[sectionKey]
  if (!sec[itemId]) sec[itemId] = {}
  sec[itemId][field] = value
  const entry = extraEntry(sec, itemId)
  if (entry && field in entry) entry[field] = value
  // Tagged with the inspection, so a marker copied into a later report counts for nothing
  const entered = sec[itemId]._entered?.insp === inspectionId ? sec[itemId]._entered.fields : []
  sec[itemId]._entered = { insp: inspectionId, fields: Array.from(new Set([...entered, field])) }
}

// ── Dictation ────────────────────────────────────────────────────────────────

export type FillContext = { inspectionId: number; previous: any }   // previous = the source report_data

const sameText = (a: string, b: string) =>
  a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()

// True when what's in the field was carried over from the previous report and hasn't been entered
// since. With no previous report to compare against, nothing counts as carried over.
export function isCarriedOver(
  rd: any, sectionKey: string, itemId: string, field: string, ctx: FillContext,
): boolean {
  const sec = rd?.[sectionKey]
  const current = readFixed(sec, itemId, field)
  const marker = sec?.[itemId]?._entered
  if (!current || (marker?.insp === ctx.inspectionId && marker.fields.includes(field))) return false
  const before = ctx.previous?.[sectionKey]
  const keys = field === 'condition' ? [field, 'inventoryCondition', 'checkOutCondition'] : [field]
  return keys.some(k => sameText(readFixed(before, itemId, k), current))
}

// A meter's location and serial share a box: dictating one keeps the other.
export function mergeLocationSerial(old: string, next: string): string {
  const part = (text: string, serial: boolean) => lines(text).filter(l => /serial/i.test(l) === serial)
  const place = part(next, false).length ? part(next, false) : part(old, false)
  const serial = part(next, true).length ? part(next, true) : part(old, true)
  return [...place, ...serial].join('\n')
}

// Puts dictated text into a field that is empty or carried over from the previous report. Returns
// false, changing nothing, when the field holds something entered during this inspection.
export function fillFixed(
  rd: any, sectionKey: string, itemId: string, field: string, value: string, ctx: FillContext,
): boolean {
  const current = readFixed(rd?.[sectionKey], itemId, field)
  if (current && !isCarriedOver(rd, sectionKey, itemId, field, ctx)) return false
  const next = current && field === 'locationSerial' ? mergeLocationSerial(current, value) : value
  writeFixed(rd, sectionKey, itemId, field, next, ctx.inspectionId)
  return true
}

// The report this inspection was started from: the copy downloaded with it, else fetched now.
export async function loadPreviousReport(inspection: any): Promise<any> {
  const parse = (raw: any) => (typeof raw === 'string' ? JSON.parse(raw) : raw) || null
  try {
    if (inspection?.source_report_data) return parse(inspection.source_report_data)
    if (!inspection?.source_inspection_id) return null
    return parse((await api.getInspection(inspection.source_inspection_id)).data?.report_data)
  } catch {
    return null   // unknown: dictation then only fills empty fields
  }
}

// ── Checks ───────────────────────────────────────────────────────────────────

const lines = (text: string) => (text || '').split('\n').map(l => l.trim()).filter(Boolean)
const squash = (text: string) => (text || '').toLowerCase().replace(/[^a-z0-9]/g, '')
const serialOf = (text: string) => squash(lines(text).map(l => /serial[^:]*:\s*(.+)/i.exec(l)?.[1] || '').join(''))
const afterLabel = (line: string) => line.slice(line.lastIndexOf(':') + 1).trim()

// A reading that is one plain number, else null.
function singleNumber(text: string): number | null {
  const all = lines(text)
  if (all.length !== 1) return null
  const value = afterLabel(all[0])
  return /^\d+(\.\d+)?$/.test(value) ? parseFloat(value) : null
}

const HANDOVER_RE = /\b(collect(ed|ion)?|return(ed)?|handed|received|dropped|access)\b/i

// "2 x Yale keys" lines as { yale key: { count: 2, name: 'Yale keys' } }
function keyCounts(text: string): Map<string, { count: number; name: string }> {
  const out = new Map<string, { count: number; name: string }>()
  for (const line of lines(text)) {
    const m = /^(\d+)\s*[x×]\s*(.+?)[.,;]*$/i.exec(line)
    if (!m) continue
    const id = m[2].toLowerCase().replace(/\s+/g, ' ').replace(/s\b/g, '')
    out.set(id, { count: (out.get(id)?.count || 0) + Number(m[1]), name: m[2] })
  }
  return out
}

// Things worth a second look on a row that has something recorded. `previous` is the same row in
// the report this one was started from, if the phone has it.
export function fixedIssues(
  type: string, values: Record<string, string>,
  opts: { photos: number; previous?: Record<string, any> },
): FixedIssue[] {
  const out: FixedIssue[] = []
  const add = (code: string, message: string) => out.push({ code, message })
  const v = (key: string) => (values[key] || '').trim()
  const prev = (key: string) => String(opts.previous?.[key] || '').trim()

  if (type === 'meter_readings') {
    const reading = v('reading')
    const location = v('locationSerial')
    if (!reading) add('no_reading', 'No reading recorded.')
    if (!location) add('no_location', 'No location or serial number recorded.')
    else {
      if (!/serial/i.test(location) && !/\d{4,}/.test(location)) add('no_serial', 'No serial number recorded.')
      if (lines(location).every(l => /serial/i.test(l))) add('no_place', 'No meter location recorded.')
    }
    if (lines(reading).some(l => /\d[ \t-]+\d/.test(afterLabel(l)))) {
      add('split_reading', 'The reading has spaces or hyphens between digits. Check it.')
    }
    if (reading && prev('reading')) {
      const now = singleNumber(reading)
      const before = singleNumber(prev('reading'))
      if (squash(reading) === squash(prev('reading'))) {
        add('same_reading', 'The reading is identical to the previous report. Has it been updated?')
      } else if (now !== null && before !== null && now < before) {
        add('lower_reading', `The reading is lower than the previous report (${prev('reading')}). Check it.`)
      }
    }
    const serialNow = serialOf(location)
    const serialBefore = serialOf(prev('locationSerial'))
    if (serialNow && serialBefore && serialNow !== serialBefore) {
      add('serial_changed', 'The serial number differs from the previous report. Check it.')
    }
    if (!opts.photos) add('no_photo', 'No photo of this meter.')
  } else if (type === 'keys') {
    const description = v('description')
    if (!description) add('no_keys', 'No keys described.')
    const now = keyCounts(description)
    const before = keyCounts(prev('description'))
    if (description && before.size) {
      const changed = Array.from(new Set([...before.keys(), ...now.keys()]))
        .filter(id => before.get(id)?.count !== now.get(id)?.count)
        .map(id => {
          const name = (now.get(id) || before.get(id))!.name
          return `${name}: previously ${before.get(id)?.count ?? 0}, now ${now.get(id)?.count ?? 0}`
        })
      if (changed.length) add('key_count', `Keys differ from the previous report. ${changed.join('; ')}.`)
    }
    if (now.size) {
      for (const line of lines(description)) {
        if (/\b(keys?|fobs?|remotes?)\b/i.test(line) && !/\d/.test(line) && !HANDOVER_RE.test(line)) {
          add(`no_quantity:${squash(line)}`, `No quantity on "${line}".`)
        }
      }
    }
  } else if (type === 'cleaning_summary') {
    if (!v('cleanliness')) add('no_cleanliness', 'No cleanliness selected.')
  } else if (type === 'smoke_alarms' || type === 'health_safety' || type === 'fire_door_safety') {
    if (!v('answer')) add('no_answer', 'No answer selected.')
    else if (/^no$/i.test(v('answer')) && !v('notes')) add('no_without_notes', 'Answered "No" with no notes.')
  } else if (!v('condition')) {
    add('no_condition', 'No condition recorded.')
  }
  return out
}
