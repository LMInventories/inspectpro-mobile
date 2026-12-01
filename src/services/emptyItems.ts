// Empty room items and sub-items on the pre-finalise Review Report.
//
// Nothing here ever removes anything by itself: findEmpty() only reports what is empty, and
// deleteEmpty() runs solely when the clerk taps Delete on a card and confirms it.

export type EmptyTarget = {
  itemId: string
  subId: string | null   // set (or subIndex set) when it's a sub-item that is empty
  subIndex?: number      // position in _subs, for sub-items that have no _sid
  isCustom: boolean      // check-out "Additional Item" (_customItems)
  isFixed?: boolean      // a fixed-section row (meters, keys ...): removed rows go in _hidden
  photos: number
}

// Identity and bookkeeping keys - everything else on a blob is something the clerk recorded.
const IGNORED_KEYS = new Set(['name', 'label', 'id', 'type'])
const PLACEHOLDER_RE = /^as\s+inventory\+?$/i   // pre-filled on check-outs, records nothing

function isBlankValue(v: any): boolean {
  if (v === null || v === undefined || v === false) return true
  if (typeof v === 'string') return !v.trim() || PLACEHOLDER_RE.test(v.trim())
  if (Array.isArray(v)) return v.length === 0
  return false
}

// "_" keys (_photos, _subs, _transcribed ...) are handled separately or are internal flags.
function blobHasContent(blob: any, ignored: Set<string> = IGNORED_KEYS): boolean {
  if (!blob || typeof blob !== 'object') return false
  return Object.entries(blob).some(([k, v]) => !k.startsWith('_') && !ignored.has(k) && !isBlankValue(v))
}

// A sub-item's `label` is its description on older reports, so it counts as content.
const subHasContent = (sub: any) => blobHasContent(sub, new Set(['id', 'type']))

// An item's data can live in rd[section][itemId], on its _extra entry, or (check-out Additional
// Items) on its _customItems entry.
function itemBlobs(sec: any, itemId: string): any[] {
  return [
    sec?.[itemId],
    ...(sec?._extra || []).filter((e: any) => String(e?._eid) === itemId),
    ...(sec?._customItems || []).filter((c: any) => String(c?._cid) === itemId),
  ].filter(b => b && typeof b === 'object')
}

// The _subs the Review screen shows: a later blob's list wins, as in its merge.
function effectiveSubs(blobs: any[]): any[] {
  return blobs.reduce((subs, b) => (Array.isArray(b._subs) ? b._subs : subs), [] as any[])
}

const photoCount = (blobs: any[]) => new Set(blobs.flatMap(b => b._photos || [])).size

// Empty items, plus empty sub-items of items that do have content.
export function findEmpty(rd: any, sectionKey: string, itemId: string): EmptyTarget[] {
  const sec = rd?.[sectionKey]
  const blobs = itemBlobs(sec, itemId)
  const subs = effectiveSubs(blobs)
  const isCustom = (sec?._customItems || []).some((c: any) => String(c?._cid) === itemId)
  const hasActions = (sec?.[`_actions_${itemId}`] || []).length > 0

  if (!hasActions && !blobs.some(b => blobHasContent(b)) && !subs.some(subHasContent)) {
    return [{ itemId, subId: null, isCustom, photos: photoCount(blobs) }]
  }
  return subs.flatMap((sub: any, i: number) => subHasContent(sub) ? [] : [{
    itemId,
    subId: sub?._sid ? String(sub._sid) : null,
    subIndex: i,
    isCustom,
    photos: (sub?._photos || []).length,
  }])
}

export const isSubTarget = (t: EmptyTarget) => t.subId !== null || t.subIndex !== undefined

export function emptyKey(sectionKey: string, t: EmptyTarget): string {
  return [sectionKey, t.itemId, isSubTarget(t) ? (t.subId ?? `#${t.subIndex}`) : ''].join('\u0001')
}

// Deletes the target only if it is STILL empty in the report as it is now (a background
// transcription may have filled it since the card was drawn). Mutates rd; false = left alone.
export function deleteEmpty(rd: any, sectionKey: string, target: EmptyTarget): boolean {
  const current = findEmpty(rd, sectionKey, target.itemId)
    .find(t => emptyKey(sectionKey, t) === emptyKey(sectionKey, target))
  const sec = rd?.[sectionKey]
  if (!current) return false
  const { itemId } = current

  if (isSubTarget(current)) {
    for (const blob of itemBlobs(sec, itemId)) {
      if (!Array.isArray(blob._subs)) continue
      blob._subs = blob._subs.filter((s: any, i: number) => current.subId !== null
        ? String(s?._sid) !== current.subId
        : i !== current.subIndex || subHasContent(s))
    }
    return true
  }

  // A template item with nothing recorded has no data at all - it still gets marked deleted.
  if (!rd[sectionKey]) rd[sectionKey] = {}
  const room = rd[sectionKey]
  delete room[itemId]
  delete room[`_actions_${itemId}`]
  if (current.isCustom) {
    room._customItems = room._customItems.filter((c: any) => String(c?._cid) !== itemId)
    return true
  }
  if (room._extra) room._extra = room._extra.filter((e: any) => String(e?._eid) !== itemId)
  const list = target.isFixed ? '_hidden' : '_deleted'
  if (!room[list]) room[list] = []
  if (!room[list].map(String).includes(itemId)) room[list].push(itemId)
  return true
}
