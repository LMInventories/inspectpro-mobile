import React, { useEffect, useState, useCallback, useRef } from 'react'
import {
  View, Text, ScrollView, TouchableOpacity, StyleSheet,
  Image, Alert, ActivityIndicator, Platform, Linking, Modal,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { useNavigation, useRoute, useFocusEffect } from '@react-navigation/native'
import type { StackNavigationProp, RouteProp } from '@react-navigation/stack'
import * as ImagePicker from 'expo-image-picker'
import { MaterialCommunityIcons } from '@expo/vector-icons'
import type { RootStackParamList } from '../../App'
import { useInspectionStore } from '../stores/inspectionStore'
import { updateLocalStatus, updateInspectionServerStatus, markFinalised, unmarkFinalised, updateLocalTypistMode, updateLocalCameraOption, getLocalInspection } from '../services/database'
import { api } from '../services/api'
import {
  runProofread, applySuggestionToReport, queueDecision, flushDecisions,
  getSession, clearSession, reconcileSuggestions, suggestionKey, openCount, carryDecisions,
  retargetSuggestions,
  type ProofreadSuggestion, type ProofreadStatus,
} from '../services/proofread'
import { findEmpty, deleteEmpty, emptyKey, isSubTarget, type EmptyTarget } from '../services/emptyItems'
import { isRoomTranscribing } from '../services/roomTranscription'
import {
  buildFixedSections, loadFixedSections, loadPreviousReport, fixedRows, fixedValues, fixedIssues,
  fieldsFor, readFixed,
  type FixedSection, type FixedIssue,
} from '../services/fixedSections'
import { SyncProgress } from '../services/syncService'
import { useSyncStore } from '../stores/syncStore'
import { useAuthStore } from '../stores/authStore'
import Header from '../components/Header'
import SignaturePad from '../components/SignaturePad'
import ShareReportModal from '../components/ShareReportModal'
import { colors, useColors, font, radius, spacing, TYPE_LABELS } from '../utils/theme'

type Nav = StackNavigationProp<RootStackParamList, 'PropertyOverview'>
type Route = RouteProp<RootStackParamList, 'PropertyOverview'>

type ReviewSub  = { label: string; cond: string; subId: string }
type ReviewItem = {
  label: string; desc: string; cond: string; subs: ReviewSub[]; photos: string[]; itemId: string
  isEmpty: boolean            // nothing recorded at all
  empties: EmptyTarget[]      // the item itself, or its empty sub-items: offered Delete / Edit / Dismiss
  noCondition?: boolean
  // Fixed-section rows only
  fields?: Array<{ key: string; label: string; value: string }>
  extraText?: Record<string, string>
  issues?: FixedIssue[]
}
type ReviewRoom  = {
  name: string; sectionKey: string; templateSectionId?: number; overviewPhotos: string[]; items: ReviewItem[]
  fixed?: FixedSection; sectionType?: string   // set for fixed sections
}

const issueKey = (sectionKey: string, itemId: string, issue: FixedIssue) =>
  [sectionKey, itemId, issue.code, issue.message].join('\u0001')

// Where a proofread card lands, below the top of the list, when jumped to with the arrows. Leaves
// the item's wording visible above it, and puts the next card's arrows in the same spot each time.
const SUG_JUMP_OFFSET = 120

// ── Map launcher — fires device default, OS chooser if none set ───────────────
async function openMap(address: string) {
  const q = encodeURIComponent(address)
  // iOS: maps: scheme always opens Apple Maps (iOS has no user-configurable default maps app)
  // Android: geo: fires a system intent — opens the user's default maps app directly,
  //          or shows the Android app chooser if no default has been set
  const url = Platform.OS === 'ios' ? `maps:0,0?q=${q}` : `geo:0,0?q=${q}`
  try {
    await Linking.openURL(url)
  } catch {
    // Fallback: web Google Maps (handles edge cases where native scheme is unavailable)
    Linking.openURL(`https://maps.google.com/maps?q=${q}`)
  }
}

export default function PropertyOverviewScreen() {
  const navigation = useNavigation<Nav>()
  const route = useRoute<Route>()
  const insets = useSafeAreaInsets()
  const { inspectionId } = route.params
  const { activeInspection, loadInspection, updateItemInReport, setReportData } = useInspectionStore()
  const { user } = useAuthStore()
  const { startSync, progress: storeProgress } = useSyncStore()
  const [starting, setStarting]     = useState(false)
  const [reopening, setReopening]   = useState(false)
  const [showShareModal, setShowShareModal] = useState(false)
  const [finalising, setFinalising] = useState(false)
  const [localSyncing, setLocalSyncing] = useState(false)
  const [showReview, setShowReview] = useState(false)
  const [reviewRooms, setReviewRooms] = useState<ReviewRoom[]>([])
  // AI Proofread (Review Report): suggestions keyed by room sectionKey
  const [pfRunning, setPfRunning] = useState(false)
  const [pfProgress, setPfProgress] = useState({ done: 0, total: 0 })
  // Seeded from the per-inspection session so suggestions survive leaving and re-opening Review.
  const [pfSuggestions, setPfSuggestions] = useState<Record<string, ProofreadSuggestion[]>>(() => getSession(inspectionId).suggestions)
  const [pfStatus, setPfStatus] = useState<ProofreadStatus>(() => getSession(inspectionId).status)
  // Empty-item and fixed-section check cards the clerk dismissed
  const [flagsDismissed, setFlagsDismissed] = useState<string[]>(() => getSession(inspectionId).flagsDismissed)
  const [fixedSections, setFixedSections] = useState<FixedSection[]>([])
  // The report this one was started from, for the fixed-section comparisons
  const [previousReport, setPreviousReport] = useState<any>(null)
  // Used by the up/down arrows on each suggestion
  const rvScrollRef = useRef<ScrollView>(null)
  const rvContentRef = useRef<View>(null)
  // Review Report scroll memory: current offset, and an offset still to be restored on re-open.
  const rvScrollY = useRef(0)
  const rvRestoreY = useRef<number | null>(null)
  const sugRefs = useRef(new Map<string, View>())
  const [showSignature, setShowSignature] = useState(false)
  // sigStep: 'clerk' | 'tenant'
  const [sigStep, setSigStep] = useState<'clerk' | 'tenant'>('clerk')
  const [clerkSig, setClerkSig] = useState<string | null>(null)
  const [tenantSig, setTenantSig] = useState<string | null>(null)

  type PrevPdf = { label: string; url: string }
  type PrevInfo = {
    previous_inspection: { id: number; inspection_type: string; conduct_date: string | null } | null
    pdfs: PrevPdf[]
  }
  const [prevInfo, setPrevInfo] = useState<PrevInfo | null>(null)
  const [prevLoading, setPrevLoading] = useState(false)
  const [showPrevPdfs, setShowPrevPdfs] = useState(false)
  const [hasFloorPlan, setHasFloorPlan] = useState(false)

  useEffect(() => { loadInspection(inspectionId) }, [inspectionId])

  // Write proofread state through to the session (read back when Review is re-opened).
  useEffect(() => {
    const sess = getSession(inspectionId)
    sess.suggestions = pfSuggestions
    sess.status = pfStatus
    sess.flagsDismissed = flagsDismissed
  }, [inspectionId, pfSuggestions, pfStatus, flagsDismissed])

  useEffect(() => {
    let cancelled = false
    const local = getLocalInspection(inspectionId)
    loadFixedSections(local).then(sections => { if (!cancelled) setFixedSections(sections) })
    loadPreviousReport(local).then(previous => { if (!cancelled) setPreviousReport(previous) })
    return () => { cancelled = true }
  }, [inspectionId])

  // Re-checked on focus (not just mount) so returning from the floor plan
  // image screen after adding an image immediately flips "Create Floorplan"
  // to "View Floorplan". v3: floor plan images live in report_data locally
  // (report_data._floorplan.images), so this is a synchronous local read —
  // no network round-trip needed, unlike the old draw-tool's levels lookup.
  useFocusEffect(useCallback(() => {
    const inspection = getLocalInspection(inspectionId)
    try {
      const rd = inspection?.report_data ? JSON.parse(inspection.report_data) : {}
      const images = rd._floorplan?.images || []
      setHasFloorPlan(images.length > 0)
    } catch {
      setHasFloorPlan(false)
    }
  }, [inspectionId]))

  useEffect(() => {
    let cancelled = false
    setPrevLoading(true)
    api.getPreviousReportPdfs(inspectionId)
      .then(res => { if (!cancelled) setPrevInfo(res.data) })
      .catch(() => { if (!cancelled) setPrevInfo(null) }) // offline or no previous inspection — just hide the row's PDF icon
      .finally(() => { if (!cancelled) setPrevLoading(false) })
    return () => { cancelled = true }
  }, [inspectionId])

  const c  = useColors()
  const dm = {
    bg:        { backgroundColor: c.background },
    surface:   { backgroundColor: c.surface },
    border:    { borderColor: c.border },
    text:      { color: c.text },
    textMid:   { color: c.textMid },
    textLight: { color: c.textLight },
    input:     { backgroundColor: c.surface, borderColor: c.border, color: c.text },
  }

  const inspection = activeInspection?.id === inspectionId ? activeInspection : null
  if (!inspection) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <Header title="Property Overview" onBack={() => navigation.goBack()} />
        <View style={styles.loading}><ActivityIndicator color={colors.primary} size="large" /></View>
      </View>
    )
  }

  async function handleTakeOverviewPhoto() {
    const { status } = await ImagePicker.requestCameraPermissionsAsync()
    if (status !== 'granted') { Alert.alert('Permission required', 'Camera permission is needed to take photos.'); return }

    const result = await ImagePicker.launchCameraAsync({
      quality: 0.85,
      base64: false,
      allowsEditing: false,
    })
    if (result.canceled) return

    const uri = result.assets[0].uri
    await updateItemInReport(inspectionId, '_overview', 'photo', { uri })
    Alert.alert('Photo saved', 'Overview photo has been saved locally.')
  }

  async function handlePickOverviewFromGallery() {
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync()
    if (status !== 'granted') { Alert.alert('Permission required', 'Photo library permission is needed to select photos.'); return }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      quality: 0.85,
      base64: false,
      allowsEditing: false,
    })
    if (result.canceled) return

    const uri = result.assets[0].uri
    await updateItemInReport(inspectionId, '_overview', 'photo', { uri })
    Alert.alert('Photo saved', 'Overview photo has been saved locally.')
  }

  async function handleStartInspection() {
    Alert.alert(
      'Start Inspection',
      'This will mark the inspection as Active on the server. Are you ready to begin?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Start Inspection',
          onPress: async () => {
            setStarting(true)
            try {
              const res = await api.updateInspection(inspectionId, { status: 'active' })
              // Patch the data blob so inspection.status reads correctly everywhere
              // (blob is otherwise frozen at the value from download time), and
              // advance server_updated_at so the next sync isn't rejected as a
              // false-positive conflict against the timestamp this call itself bumped.
              updateInspectionServerStatus(inspectionId, 'active', res.data?.updated_at)
              updateLocalStatus(inspectionId, 'active')
              await loadInspection(inspectionId)
              navigation.replace('RoomSelection', { inspectionId })
            } catch {
              // Offline — allow starting locally; server will be updated on next sync
              updateLocalStatus(inspectionId, 'active')
              await loadInspection(inspectionId)
              navigation.replace('RoomSelection', { inspectionId })
            } finally {
              setStarting(false)
            }
          },
        },
      ]
    )
  }

  // Admin/manager only — moves a completed inspection back to Active so an edit can be
  // made, without re-fetching (mirrors handleStartInspection's flip-status pattern).
  // Unlike Start Inspection, this has no offline fallback: a status change that only
  // happens locally, silently unsynced, would be actively misleading here — the whole
  // point is reaching the server, so a failure surfaces as an alert instead.
  async function handleReopenToActive() {
    Alert.alert(
      'Reopen to Active',
      'This will move the inspection back to Active and it will no longer be marked Complete. Continue?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reopen',
          onPress: async () => {
            setReopening(true)
            try {
              const res = await api.updateInspection(inspectionId, { status: 'active' })
              // Advance server_updated_at along with the status so this device's own
              // reopen doesn't leave its cached timestamp stale — otherwise the next
              // sync from this same device gets a false-positive conflict warning.
              updateInspectionServerStatus(inspectionId, 'active', res.data?.updated_at)
              updateLocalStatus(inspectionId, 'active')
              await loadInspection(inspectionId)
            } catch (e: any) {
              Alert.alert('Could Not Reopen', e.response?.data?.error || 'Check your connection and try again.')
            } finally {
              setReopening(false)
            }
          },
        },
      ]
    )
  }

  function formatDate(str: string | null) {
    if (!str) return '—'
    return new Date(str).toLocaleDateString('en-GB', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    })
  }

  function formatTime(pref: string | null) {
    if (!pref) return '—'
    if (pref === 'anytime') return 'Anytime'
    if (pref.startsWith('specific:')) {
      const [h, m] = pref.replace('specific:', '').split('_')
      return `${h}:${m ?? '00'}`
    }
    return pref
  }

  const reportData = inspection.report_data ? JSON.parse(inspection.report_data) : {}
  // Prefer the locally-captured photo (updated by take/pick handlers) over
  // the server-side overview_photo so a new photo is immediately visible.
  const overviewPhoto = reportData._overview?.items?.photo?.uri || inspection.property?.overview_photo || null
  const isActive = inspection.local_status === 'active' || inspection.status === 'active'
  const isFinalised: boolean = !!(inspection as any).is_finalised
  const isAiMode = (inspection as any).typist_is_ai ||
                   (inspection as any).typist_mode === 'ai_instant' ||
                   (inspection as any).typist_mode === 'ai_room'
  const isAM       = user?.role === 'admin' || user?.role === 'manager'
  const isComplete = inspection.status === 'complete'
  const clientEmail = (inspection as any).client_email_override || (inspection as any).client?.email || null
  const tenantEmail = (inspection as any).tenant_email || null

  function buildReviewRooms(rd: any): ReviewRoom[] {
    const isCheckOut = inspection.inspection_type === 'check_out'
    const template = (inspection as any).template

    const hiddenRooms: string[] = rd['_hiddenRooms'] || []
    const roomNames: Record<string, string> = rd['_roomNames'] || {}

    // Extract condition from a data blob, respecting check-out vs inventory
    const getCond = (data: any): string => data
      ? (isCheckOut ? (data.checkOutCondition || data.condition || '') : (data.condition || ''))
      : ''

    // Build sub-items from _subs array on an item's data blob
    const buildSubs = (itemData: any): ReviewSub[] => {
      return ((itemData?._subs) || []).map((sub: any) => ({
        label: sub.description || sub.label || '—',
        cond:  isCheckOut ? (sub.checkOutCondition || sub.condition || '') : (sub.condition || ''),
        subId: sub._sid || '',
      })).filter((s: ReviewSub) => s.label || s.cond)
    }

    const buildItem = (sectionKey: string, itemId: string, label: string, data: any): ReviewItem => {
      const empties = findEmpty(rd, sectionKey, itemId)
      return {
        label, itemId,
        desc: !isCheckOut ? (data?.description || '') : '',
        cond: getCond(data),
        subs: buildSubs(data),
        photos: data?._photos || [],
        isEmpty: empties.some(t => !isSubTarget(t)),
        empties,
      }
    }

    // Check-out "Additional Items" that were added but never filled in. Filled ones aren't
    // listed on this screen, so only the empty ones are added.
    const emptyAdditional = (sectionKey: string): ReviewItem[] =>
      ((rd[sectionKey]?._customItems || []) as any[])
        .filter(ci => ci?._cid)
        .map(ci => buildItem(sectionKey, String(ci._cid), 'Additional Item', rd[sectionKey][ci._cid]))
        .filter(it => it.isEmpty)

    // Fixed sections come first, as on the room list
    const hiddenFixed: string[] = rd['_hiddenFixed'] || []
    const sections = fixedSections.length ? fixedSections
      : buildFixedSections((inspection as any).fixedSections || [])
    const fixed: ReviewRoom[] = sections
      .filter(section => !hiddenFixed.includes(section.sectionKey))
      .map(section => ({
        name: section.name,
        sectionKey: section.sectionKey,
        sectionType: section.type,
        fixed: section,
        overviewPhotos: [],
        items: fixedRows(section, rd).map(row => {
          const values = fixedValues(section, row, rd)
          const photos: string[] = rd[section.sectionKey]?.[row.itemId]?._photos || []
          // A row that prints a default from the section settings isn't empty
          const empties = Object.keys(row.defaults).length ? []
            : findEmpty(rd, section.sectionKey, row.itemId).map(t => ({ ...t, isFixed: true }))
          const isEmpty = empties.some(t => !isSubTarget(t))
          return {
            label: row.label, itemId: row.itemId, photos, subs: [], empties, isEmpty, noCondition: true,
            desc: values.description || '',
            cond: values.condition || '',
            extraText: Object.fromEntries(['locationSerial', 'notes', 'cleanlinessNotes']
              .filter(k => k in values).map(k => [k, values[k]])),
            fields: fieldsFor(section.type).map(f => ({ ...f, value: values[f.key] || '' })),
            issues: isEmpty ? [] : fixedIssues(section.type, values, {
              photos: photos.length,
              previous: Object.fromEntries(fieldsFor(section.type).map(f =>
                [f.key, readFixed(previousReport?.[section.sectionKey], row.itemId, f.key)])),
            }),
          }
        }),
      }))
      .filter(section => section.items.length > 0)

    // Collect all rooms into a Map so we can apply _roomOrder afterwards,
    // mirroring the buildOrderedRooms() logic in RoomSelectionScreen.
    const roomMap = new Map<string, ReviewRoom>()

    // Template rooms
    const templateSections: any[] = (template?.sections || []).filter(
      (s: any) => s.section_type === 'room'
    )
    for (const section of templateSections) {
      const key = String(section.id)
      if (hiddenRooms.includes(key)) continue
      const displayName = roomNames[key] || section.name || ''
      const deleted = new Set<string>((rd[key]?._deleted || []).map(String))
      const items: ReviewItem[] = []

      for (const item of (section.items || [])) {
        if (deleted.has(String(item.id))) continue
        const iid = String(item.id)
        items.push({
          ...buildItem(key, iid, item.name || item.label || '', rd[key]?.[iid]),
          noCondition: item.requires_condition === false,
        })
      }
      for (const extra of (rd[key]?._extra || [])) {
        if (!extra._eid || deleted.has(String(extra._eid))) continue
        const merged = { ...(rd[key]?.[extra._eid] || {}), ...extra }
        items.push(buildItem(key, String(extra._eid), extra.name || extra.label || 'Added item', merged))
      }
      items.push(...emptyAdditional(key))
      const overviewPhotos: string[] = rd[key]?._overview?._photos || []
      if (items.length > 0) roomMap.set(key, { name: displayName, sectionKey: key, templateSectionId: section.id, overviewPhotos, items })
    }

    // Custom rooms
    const customRooms: { key: string; name: string }[] = rd['_customRooms'] || []
    for (const cr of customRooms) {
      if (hiddenRooms.includes(cr.key)) continue
      const deleted = new Set<string>((rd[cr.key]?._deleted || []).map(String))
      const items: ReviewItem[] = []
      for (const extra of (rd[cr.key]?._extra || [])) {
        if (!extra._eid || deleted.has(String(extra._eid))) continue
        const merged = { ...(rd[cr.key]?.[extra._eid] || {}), ...extra }
        items.push(buildItem(cr.key, String(extra._eid), extra.name || extra.label || 'Added item', merged))
      }
      items.push(...emptyAdditional(cr.key))
      const overviewPhotos: string[] = rd[cr.key]?._overview?._photos || []
      if (items.length > 0) roomMap.set(cr.key, { name: roomNames[cr.key] ?? cr.name ?? 'Room', sectionKey: cr.key, overviewPhotos, items })
    }

    // Apply user-defined room order (_roomOrder mirrors RoomSelectionScreen drag order).
    // Rooms not yet in _roomOrder fall through to end in their default order.
    const order: string[] = rd['_roomOrder'] || []
    const rooms: ReviewRoom[] = []
    const seen = new Set<string>()
    for (const key of order) {
      if (roomMap.has(key)) { rooms.push(roomMap.get(key)!); seen.add(key) }
    }
    for (const section of templateSections) {
      const key = String(section.id)
      if (!seen.has(key) && roomMap.has(key)) rooms.push(roomMap.get(key)!)
    }
    for (const cr of customRooms) {
      if (!seen.has(cr.key) && roomMap.has(cr.key)) rooms.push(roomMap.get(cr.key)!)
    }

    return [...fixed, ...rooms]
  }

  function openReview() {
    const rooms = buildReviewRooms(inspection.report_data ? JSON.parse(inspection.report_data) : {})
    setReviewRooms(rooms)
    // Keep earlier proofread suggestions the clerk hasn't actioned. Only drop the ones the report
    // has since made impossible to apply (room/item gone, or the flagged wording was edited away).
    setPfSuggestions(prev => reconcileSuggestions(rooms, prev))
    // Coming back from editing an item: resume at the saved spot (restored once content has laid out).
    const sess = getSession(inspectionId)
    rvRestoreY.current = sess.scrollY && sess.scrollY > 0 ? sess.scrollY : null
    rvScrollY.current = rvRestoreY.current ?? 0
    sess.scrollY = undefined
    setShowReview(true)
  }

  // Close Review to go and edit something, remembering how far down the clerk had got.
  function leaveReviewToEdit() {
    getSession(inspectionId).scrollY = rvScrollY.current
    setShowReview(false)
  }

  // Deep-link from a Review Report row straight to that item (or sub-item) in
  // the room editor, so a flagged/incomplete item can be fixed without hunting
  // for it in the room's full item list.
  function goToItem(room: ReviewRoom, itemId: string, subId?: string) {
    leaveReviewToEdit()
    navigation.navigate('RoomInspection', {
      inspectionId,
      sectionKey: room.sectionKey,
      sectionName: room.name,
      ...(room.fixed
        ? { sectionType: 'fixed', fixedSectionData: JSON.stringify(room.fixed) }
        : { sectionType: 'room', templateSectionId: room.templateSectionId }),
      focusItemKey: itemId,
      focusSubId: subId,
    })
  }

  // ── AI Proofread ────────────────────────────────────────────────────────────
  async function handleProofread() {
    if (pfRunning) return
    setPfRunning(true)
    flushDecisions()   // retry any accept/dismiss decisions that couldn't be sent earlier
    try {
      const sess = getSession(inspectionId)
      const decidedBefore = new Set(Object.values(pfSuggestions)
        .reduce<string[]>((ids, l) => ids.concat(l.filter(s => s.decision).map(s => s.id)), []))
      // Only rooms whose text changed since they were last checked make an AI call; open suggestions
      // for everything else are kept as they are.
      const res = await runProofread(
        reviewRooms, inspectionId, inspection.inspection_type === 'check_out',
        (done, total, partial) => {
          setPfProgress({ done, total })
          setPfSuggestions(prev => carryDecisions(partial, prev, decidedBefore))
        },
        { suggestions: reconcileSuggestions(reviewRooms, pfSuggestions), checked: sess.checked, dismissed: sess.dismissed },
      )
      sess.checked = res.checked
      setPfSuggestions(prev => carryDecisions(res.bySection, prev, decidedBefore))
      setPfStatus({ kind: res.offline ? 'offline' : res.failedRooms.length ? 'partial' : 'done', failed: res.failedRooms })
      if (res.calls === 0 && !res.offline) {
        Alert.alert('Nothing new to check', 'No room has changed since the last proofread, so no new AI check was needed. Any suggestions you haven\'t actioned are still listed.')
      }
    } finally {
      setPfRunning(false)
    }
  }

  function removeSuggestion(sectionKey: string, id: string) {
    setPfSuggestions(prev => ({ ...prev, [sectionKey]: (prev[sectionKey] || []).filter(x => x.id !== id) }))
  }

  function markSuggestion(sectionKey: string, id: string, decision: 'accepted' | 'dismissed') {
    setPfSuggestions(prev => ({
      ...prev, [sectionKey]: (prev[sectionKey] || []).map(x => x.id === id ? { ...x, decision } : x),
    }))
  }

  function logDecision(room: ReviewRoom, s: ProofreadSuggestion, decision: 'accepted' | 'dismissed') {
    queueDecision(inspectionId, {
      room: room.name, itemName: s.itemName, field: s.field, kind: s.kind,
      original: s.original, suggested: s.suggested, decision,
    })
  }

  function acceptSuggestion(room: ReviewRoom, s: ProofreadSuggestion) {
    // Read the freshest stored report so several quick accepts never overwrite each other.
    const fresh = getLocalInspection(inspectionId)
    const rd = fresh?.report_data ? JSON.parse(fresh.report_data) : {}
    const isCheckOut = inspection.inspection_type === 'check_out'
    // Fixed sections keep their text in the same fields whatever the inspection type
    const item = room.items.find(it => it.itemId === s.itemId)
    const shown = room.fixed ? item?.fields?.find(f => f.key === s.field)?.value ?? '' : undefined
    if (!applySuggestionToReport(rd, room.sectionKey, s, !room.fixed && isCheckOut, shown)) {
      removeSuggestion(room.sectionKey, s.id)
      Alert.alert('Text has changed', 'That wording is no longer in the report. Tap the item to edit it manually.')
      return
    }
    setReportData(inspectionId, rd)
    // Redraw from the updated report, keeping the item's other suggestions applicable
    const rooms = buildReviewRooms(rd)
    setReviewRooms(rooms)
    // Mark it first: reconciling drops open suggestions whose wording has gone, which this one's has
    markSuggestion(room.sectionKey, s.id, 'accepted')
    setPfSuggestions(prev => reconcileSuggestions(rooms, {
      ...prev, [room.sectionKey]: retargetSuggestions(prev[room.sectionKey] || [], s),
    }))
    logDecision(room, s, 'accepted')
  }

  function dismissSuggestion(room: ReviewRoom, s: ProofreadSuggestion) {
    getSession(inspectionId).dismissed.push(suggestionKey(s))   // don't offer this exact fix again
    markSuggestion(room.sectionKey, s.id, 'dismissed')
    logDecision(room, s, 'dismissed')
  }

  // ── Empty items and fixed-section checks ────────────────────────────────────
  // Nothing is removed unless the clerk taps Delete and confirms it.
  function openEmptyCount(): number {
    return reviewRooms.reduce((n, r) => n + r.items.reduce(
      (m, it) => m + it.empties.filter(t => !flagsDismissed.includes(emptyKey(r.sectionKey, t))).length, 0), 0)
  }

  function openIssues(room: ReviewRoom, item: ReviewItem): FixedIssue[] {
    return (item.issues || []).filter(i => !flagsDismissed.includes(issueKey(room.sectionKey, item.itemId, i)))
  }

  function openIssueCount(): number {
    return reviewRooms.reduce((n, r) => n + r.items.reduce((m, it) => m + openIssues(r, it).length, 0), 0)
  }

  function confirmDeleteEmpty(room: ReviewRoom, item: ReviewItem, target: EmptyTarget) {
    // A running transcription may be about to fill it, and a deleted item would swallow the text.
    const busy = () => {
      if (!isRoomTranscribing(inspectionId, room.sectionKey)) return false
      Alert.alert('Still transcribing', `${room.name} is still being transcribed. Try again once it has finished.`)
      return true
    }
    if (busy()) return
    const what = isSubTarget(target) ? `empty sub-item of "${item.label}"` : `"${item.label}"`
    const photos = target.photos
      ? `It has ${target.photos} photo${target.photos === 1 ? '' : 's'}, which will be removed from the report too. ` : ''
    Alert.alert(`Delete ${what}?`, `${photos}This cannot be undone.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          if (busy()) return
          const fresh = getLocalInspection(inspectionId)
          const rd = fresh?.report_data ? JSON.parse(fresh.report_data) : {}
          const deleted = deleteEmpty(rd, room.sectionKey, target)
          if (deleted) setReportData(inspectionId, rd)
          const rooms = buildReviewRooms(rd)
          setReviewRooms(rooms)
          setPfSuggestions(prev => reconcileSuggestions(rooms, prev))
          if (!deleted) Alert.alert('No longer empty', 'This has been filled in since, so it was not deleted.')
        },
      },
    ])
  }

  // Finalising is never blocked — but if proofread couldn't run, or suggestions or empty items
  // are still open, say so first so the clerk can choose.
  function handleReviewFinalise() {
    const open = openCount(pfSuggestions)
    const empty = openEmptyCount()
    const checks = openIssueCount()
    const emptyNote = [
      !empty ? ''
        : empty === 1 ? '1 empty item not reviewed. It stays in the report unless you delete it.'
        : `${empty} empty items not reviewed. They stay in the report unless you delete them.`,
      checks ? `${checks} fixed section check${checks === 1 ? '' : 's'} (meters, keys, alarms ...) not reviewed.` : '',
    ].filter(Boolean).join('\n\n')
    const go = () => { setShowReview(false); openSignatureFlow() }
    if (pfStatus?.kind === 'offline') {
      Alert.alert(
        'Proofread needs a connection',
        ["This report hasn't been proofread because there's no connection. You can finalise now, or try again later when you have signal.", emptyNote]
          .filter(Boolean).join('\n\n'),
        [{ text: 'Back', style: 'cancel' }, { text: 'Finalise anyway', onPress: go }],
      )
    } else if (open > 0 || empty > 0 || checks > 0) {
      const suggestionNote = open ? `${open} proofread suggestion${open === 1 ? '' : 's'} not reviewed.` : ''
      Alert.alert(
        'Not everything has been reviewed',
        [suggestionNote, emptyNote, 'You can finalise now, or go back to review.'].filter(Boolean).join('\n\n'),
        [{ text: 'Back', style: 'cancel' }, { text: 'Finalise anyway', onPress: go }],
      )
    } else {
      go()
    }
  }

  // Every card in the order shown on screen, actioned or not.
  function suggestionOrder(): string[] {
    const order: string[] = []
    for (const room of reviewRooms) {
      for (const item of room.items) {
        for (const t of item.empties) order.push(emptyKey(room.sectionKey, t))
        for (const i of item.issues || []) order.push(issueKey(room.sectionKey, item.itemId, i))
        for (const s of pfSuggestions[room.sectionKey] || []) {
          if (s.itemId === item.itemId) order.push(`${room.sectionKey}:${s.id}`)
        }
      }
    }
    return order
  }

  function jumpToSuggestion(key: string) {
    const card = sugRefs.current.get(key)
    const content = rvContentRef.current
    if (!card || !content) return
    card.measureLayout(
      content,
      (_x, y) => rvScrollRef.current?.scrollTo({ y: Math.max(0, y - SUG_JUMP_OFFSET), animated: true }),
      () => {},
    )
  }

  function renderArrow(direction: 'up' | 'down', target: string | undefined) {
    return (
      // Not `disabled` at the ends: the tap would fall through to the item row and open the editor.
      <TouchableOpacity
        style={[rvStyles.sugNavBtn, !target && rvStyles.sugNavOff]}
        activeOpacity={target ? 0.6 : 0.35}
        onPress={() => { if (target) jumpToSuggestion(target) }}
        accessibilityRole="button"
        accessibilityLabel={direction === 'up' ? 'Previous suggestion' : 'Next suggestion'}
        accessibilityState={{ disabled: !target }}
      >
        <MaterialCommunityIcons name={direction === 'up' ? 'chevron-up' : 'chevron-down'} size={26} color={target ? colors.primary : colors.textLight} />
      </TouchableOpacity>
    )
  }

  // One card: the body on the left, the previous / next arrows on the right.
  function renderCard(key: string, order: string[], tint: object | false, body: React.ReactNode) {
    const at = order.indexOf(key)
    return (
      <View
        key={key}
        ref={el => { if (el) sugRefs.current.set(key, el); else sugRefs.current.delete(key) }}
        collapsable={false}
        style={[rvStyles.sugCard, tint]}
      >
        <View style={rvStyles.sugBody}>{body}</View>
        {/* Claims near-misses between the arrows so they don't open the item either */}
        <View style={rvStyles.sugNav} onStartShouldSetResponder={() => true}>
          {renderArrow('up', order[at - 1])}
          {renderArrow('down', order[at + 1])}
        </View>
      </View>
    )
  }

  function renderEmptyCard(room: ReviewRoom, item: ReviewItem, target: EmptyTarget, order: string[]) {
    const key = emptyKey(room.sectionKey, target)
    const dismissed = flagsDismissed.includes(key)
    const what = isSubTarget(target) ? 'Empty sub-item' : 'Empty item'
    return renderCard(key, order, dismissed ? rvStyles.sugCardDone : rvStyles.emptyCard, (
      <>
        <Text style={rvStyles.sugMeta}>{dismissed ? `✕ Dismissed · ${what}` : `⚠ ${what}`}</Text>
        {!dismissed && (
          <>
            <Text style={rvStyles.sugChange}>
              Nothing is recorded for this {isSubTarget(target) ? 'sub-item' : 'item'}.
            </Text>
            {target.photos > 0 && (
              <Text style={rvStyles.sugReason}>It has {target.photos} photo{target.photos === 1 ? '' : 's'}.</Text>
            )}
            <View style={rvStyles.sugActions}>
              <TouchableOpacity style={rvStyles.emptyDelete} onPress={() => confirmDeleteEmpty(room, item, target)}>
                <Text style={rvStyles.sugAcceptText}>Delete</Text>
              </TouchableOpacity>
              <TouchableOpacity style={rvStyles.sugAccept} onPress={() => goToItem(room, item.itemId, target.subId || undefined)}>
                <Text style={rvStyles.sugAcceptText}>Edit</Text>
              </TouchableOpacity>
              <TouchableOpacity style={rvStyles.sugDismiss} onPress={() => setFlagsDismissed(prev => [...prev, key])}>
                <Text style={rvStyles.sugDismissText}>Dismiss</Text>
              </TouchableOpacity>
            </View>
          </>
        )}
      </>
    ))
  }

  function renderIssueCard(room: ReviewRoom, item: ReviewItem, issue: FixedIssue, order: string[]) {
    const key = issueKey(room.sectionKey, item.itemId, issue)
    const dismissed = flagsDismissed.includes(key)
    return renderCard(key, order, dismissed ? rvStyles.sugCardDone : rvStyles.emptyCard, (
      <>
        <Text style={rvStyles.sugMeta}>{dismissed ? '✕ Dismissed · Check' : '⚠ Check'}</Text>
        <Text style={dismissed ? rvStyles.sugReason : rvStyles.sugChange}>{issue.message}</Text>
        {!dismissed && (
          <View style={rvStyles.sugActions}>
            <TouchableOpacity style={rvStyles.sugAccept} onPress={() => goToItem(room, item.itemId)}>
              <Text style={rvStyles.sugAcceptText}>Edit</Text>
            </TouchableOpacity>
            <TouchableOpacity style={rvStyles.sugDismiss} onPress={() => setFlagsDismissed(prev => [...prev, key])}>
              <Text style={rvStyles.sugDismissText}>Dismiss</Text>
            </TouchableOpacity>
          </View>
        )}
      </>
    ))
  }

  function renderSuggestions(room: ReviewRoom, item: ReviewItem, order: string[]) {
    const list = (pfSuggestions[room.sectionKey] || []).filter(s => s.itemId === item.itemId)
    if (!list.length && !item.empties.length && !item.issues?.length) return null
    const FIELD: Record<string, string> = {
      description: 'Description', condition: 'Condition', sub_label: 'Sub-item', sub_cond: 'Sub-item condition',
      locationSerial: 'Location / Serial', notes: 'Notes', cleanlinessNotes: 'Notes',
    }
    return (
      <View style={rvStyles.sugBlock}>
        {item.empties.map(t => renderEmptyCard(room, item, t, order))}
        {(item.issues || []).map(i => renderIssueCard(room, item, i, order))}
        {list.map(s => {
          const isMove = s.kind === 'move_to_condition'
          const kind = isMove ? 'Condition in description'
            : s.kind === 'mistranscription' ? 'Possible mis-transcription' : s.kind[0].toUpperCase() + s.kind.slice(1)
          const heading = s.decision === 'accepted' ? (isMove ? '✓ Moved' : '✓ Accepted')
            : s.decision === 'dismissed' ? '✕ Dismissed' : `✨ ${kind}`
          const field = !isMove ? FIELD[s.field]
            : s.field === 'sub_label' ? 'Sub-item → Condition' : 'Description → Condition'
          return renderCard(`${room.sectionKey}:${s.id}`, order, !!s.decision && rvStyles.sugCardDone, (
            <>
              <Text style={rvStyles.sugMeta}>{heading} · {field}</Text>
              {isMove ? (
                <Text style={rvStyles.sugChange}>Move to condition: <Text style={rvStyles.sugNew}>{s.suggested}</Text></Text>
              ) : (
                <Text style={rvStyles.sugChange}>
                  <Text style={rvStyles.sugOld}>{s.original}</Text>{'  →  '}<Text style={rvStyles.sugNew}>{s.suggested}</Text>
                </Text>
              )}
              {!s.decision && (
                <>
                  {!!s.reason && <Text style={rvStyles.sugReason}>{s.reason}</Text>}
                  <View style={rvStyles.sugActions}>
                    <TouchableOpacity style={rvStyles.sugAccept} onPress={() => acceptSuggestion(room, s)}>
                      <Text style={rvStyles.sugAcceptText}>{isMove ? 'Move' : 'Accept'}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={rvStyles.sugDismiss} onPress={() => dismissSuggestion(room, s)}>
                      <Text style={rvStyles.sugDismissText}>Dismiss</Text>
                    </TouchableOpacity>
                  </View>
                </>
              )}
            </>
          ))
        })}
      </View>
    )
  }

  function renderProofreadBar() {
    const emptyCount = openEmptyCount()
    const checkCount = openIssueCount()
    // Partly filled: something is recorded, but there's no condition
    const noCondCount = reviewRooms.reduce((n, r) => n + r.items.reduce((m, it) => {
      if (it.isEmpty) return m
      const emptySubs = new Set(it.empties.map(t => t.subIndex))
      return m + (!it.cond && !it.subs.length && !it.noCondition ? 1 : 0)
        + it.subs.filter((sb, i) => !sb.cond && !emptySubs.has(i)).length
    }, 0), 0)
    const open = openCount(pfSuggestions)
    const anyActioned = Object.values(pfSuggestions).some(l => l.some(s => s.decision))
    const pct = pfProgress.total ? Math.round((pfProgress.done / pfProgress.total) * 100) : 0
    return (
      <View style={rvStyles.pfBar}>
        {emptyCount > 0 && (
          <Text style={rvStyles.pfEmpty}>⚠ {emptyCount} empty item{emptyCount === 1 ? '' : 's'}: delete, edit or dismiss below</Text>
        )}
        {checkCount > 0 && (
          <Text style={rvStyles.pfEmpty}>⚠ {checkCount} fixed section check{checkCount === 1 ? '' : 's'} (meters, keys, alarms ...)</Text>
        )}
        {noCondCount > 0 && (
          <Text style={rvStyles.pfEmpty}>⚠ {noCondCount} item{noCondCount === 1 ? '' : 's'} with no condition</Text>
        )}
        <TouchableOpacity
          style={[rvStyles.pfBtn, (pfRunning || reviewRooms.length === 0) && { opacity: 0.6 }]}
          disabled={pfRunning || reviewRooms.length === 0}
          onPress={handleProofread}
        >
          {pfRunning
            ? <><ActivityIndicator size="small" color={colors.primary} /><Text style={rvStyles.pfBtnText}>  Checking rooms {pfProgress.done}/{pfProgress.total}…</Text></>
            : <Text style={rvStyles.pfBtnText}>✨ {pfStatus ? 'Proofread again' : 'AI Proofread'}</Text>}
        </TouchableOpacity>
        {pfRunning && (
          <View style={rvStyles.pfTrack}><View style={[rvStyles.pfFill, { width: `${pct}%` }]} /></View>
        )}
        {!pfRunning && pfStatus?.kind === 'offline' && (
          <Text style={rvStyles.pfNote}>Proofread needs a connection. You can still finalise, or try again later when you have signal.</Text>
        )}
        {!pfRunning && pfStatus?.kind === 'partial' && (
          <Text style={rvStyles.pfNote}>Couldn't check {pfStatus.failed.join(', ')} — tap Proofread again to retry.</Text>
        )}
        {!pfRunning && pfStatus && pfStatus.kind !== 'offline' && (
          <Text style={rvStyles.pfNote}>
            {open > 0 ? `${open} suggestion${open === 1 ? '' : 's'} to review below.`
              : pfStatus.kind !== 'done' ? '' : anyActioned ? '✓ All suggestions reviewed.' : '✓ No issues found.'}
          </Text>
        )}
      </View>
    )
  }

  function openSignatureFlow() {
    setClerkSig(null)
    setTenantSig(null)
    setSigStep('clerk')
    setShowSignature(true)
  }

  async function commitFinalise(clerkSignature: string | null, tenantSignature: string | null) {
    // Persist signatures into report_data._signatures so they sync to the server
    const rd = inspection.report_data ? JSON.parse(inspection.report_data) : {}
    const sigs: Record<string, any> = rd._signatures || {}
    const now = new Date().toISOString()
    if (clerkSignature) {
      sigs.clerk = { signature_data: clerkSignature, signer_name: user?.name || '', signed_at: now }
    }
    if (tenantSignature) {
      sigs.tenant = { signature_data: tenantSignature, signer_name: inspection.tenant_name || '', signed_at: now }
    }
    rd._signatures = sigs
    // Write updated report_data (with _signatures) back to the store
    setReportData(inspectionId, rd)
    setFinalising(true)
    try {
      markFinalised(inspectionId)
      clearSession(inspectionId)   // proofread is done with once the report is finalised
      await loadInspection(inspectionId)
      Alert.alert(
        'Finalised ✓',
        isAiMode
          ? 'Report finalised. When synced, it will be marked Complete and sent to all recipients automatically.'
          : 'Inspection marked as finalised. It will be queued for typist processing on your next sync.'
      )
    } finally {
      setFinalising(false)
    }
  }

  async function handleFinalise() {
    if (isFinalised) {
      Alert.alert(
        'Undo Finalise',
        'This inspection is marked as finalised. Do you want to undo this so it syncs back to Active?',
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Undo Finalise',
            style: 'destructive',
            onPress: async () => {
              setFinalising(true)
              try {
                unmarkFinalised(inspectionId)
                await loadInspection(inspectionId)
              } finally {
                setFinalising(false)
              }
            },
          },
        ]
      )
    } else {
      // Open signature collection first
      openSignatureFlow()
    }
  }

  async function handleSyncReport() {
    Alert.alert(
      'Sync This Report',
      isAiMode
        ? 'This will upload the report and mark it Complete. Recipients will be notified automatically.'
        : 'This will upload the report and move it to Processing for the typist.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Sync Now',
          onPress: async () => {
            setLocalSyncing(true)
            try {
              await startSync([inspection], user)
              await loadInspection(inspectionId)
            } finally {
              setLocalSyncing(false)
            }
          },
        },
      ]
    )
  }

  const sugOrder = showReview ? suggestionOrder() : []

  return (
    <View style={[styles.screen, dm.bg, { paddingTop: insets.top }]}>
      <Header
        title="Property Overview"
        onBack={() => navigation.goBack()}

      />

      <ScrollView contentContainerStyle={styles.scroll}>
        {/* Overview photo */}
        <TouchableOpacity
          style={styles.photoArea}
          onPress={handleTakeOverviewPhoto}
          onLongPress={handlePickOverviewFromGallery}
          delayLongPress={400}
          activeOpacity={0.85}
        >
          {overviewPhoto ? (
            <Image source={{ uri: overviewPhoto }} style={styles.overviewImage} />
          ) : (
            <View style={styles.photoPlaceholder}>
              <Text style={styles.photoPlaceholderIcon}>📷</Text>
              <Text style={styles.photoPlaceholderText}>Tap to take photo</Text>
              <Text style={styles.photoPlaceholderHint}>Hold to select from gallery</Text>
            </View>
          )}
          <View style={styles.photoOverlay}>
            <Text style={styles.photoOverlayText}>📷  Tap — Camera  ·  Hold — Gallery</Text>
          </View>
        </TouchableOpacity>

        {/* Address + Maps button */}
        <View style={[styles.addressBlock, dm.surface, { borderBottomColor: c.border }]}>
          <View style={styles.addressRow}>
            <View style={styles.addressText}>
              <Text style={[styles.address, dm.text]}>{inspection.property_address || 'Unknown address'}</Text>
              <Text style={[styles.clientName, dm.textMid]}>{inspection.client_name || '—'}</Text>
            </View>
            <TouchableOpacity
              style={styles.mapsBtn}
              onPress={() => openMap(inspection.property_address || '')}
            >
              <Text style={styles.mapsBtnIcon}>📍</Text>
              <Text style={styles.mapsBtnText}>Map</Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* CTA — immediately below address */}
        <View style={styles.ctaWrap}>
          {isActive ? (
            <>
              <TouchableOpacity
                style={styles.btnPrimary}
                onPress={() => navigation.navigate('RoomSelection', { inspectionId })}
              >
                <Text style={styles.btnPrimaryText}>Continue Inspection →</Text>
              </TouchableOpacity>

              {isFinalised ? (
                <>
                  <TouchableOpacity
                    style={[styles.btnSecondary, styles.btnFinalised]}
                    onPress={handleFinalise}
                    disabled={finalising}
                  >
                    {finalising
                      ? <ActivityIndicator color={colors.success} size="small" />
                      : <Text style={styles.btnFinalisedText}>✓ Finalised — tap to undo</Text>
                    }
                  </TouchableOpacity>

                  {/* Signature status */}
                  {(() => {
                    const sigs = reportData._signatures || {}
                    const clerkCaptured  = !!sigs.clerk?.signature_data
                    const tenantCaptured = !!sigs.tenant?.signature_data
                    if (!clerkCaptured && !tenantCaptured) return null
                    return (
                      <View style={styles.sigStatusRow}>
                        {clerkCaptured && (
                          <View style={styles.sigChip}>
                            <Text style={styles.sigChipText}>✓ Inspector signed</Text>
                          </View>
                        )}
                        {tenantCaptured ? (
                          <View style={styles.sigChip}>
                            <Text style={styles.sigChipText}>✓ Tenant signed</Text>
                          </View>
                        ) : (
                          <View style={[styles.sigChip, styles.sigChipSkipped]}>
                            <Text style={[styles.sigChipText, styles.sigChipSkippedText]}>Tenant not present</Text>
                          </View>
                        )}
                      </View>
                    )
                  })()}

                  {localSyncing ? (
                    <InlineSyncProgress progress={storeProgress || { phase: 'uploading', done: 0, total: 1 }} />
                  ) : (
                    <TouchableOpacity
                      style={[styles.btnSecondary, styles.btnSync]}
                      onPress={handleSyncReport}
                    >
                      <Text style={styles.btnSyncText}>⇅ Sync Report</Text>
                    </TouchableOpacity>
                  )}
                </>
              ) : (
                <TouchableOpacity
                  style={styles.btnSecondary}
                  onPress={openReview}
                  disabled={finalising}
                >
                  {finalising
                    ? <ActivityIndicator color={colors.primary} size="small" />
                    : <Text style={styles.btnSecondaryText}>Finalise Inspection</Text>
                  }
                </TouchableOpacity>
              )}

              {/* Floor plan images, exported from a 3rd-party floor plan app and
                  uploaded here (one image per floor) — see
                  FloorPlanImagesScreen.tsx. Toggles to "View Floorplan" once at
                  least one image has been added. The old in-house drawing tool
                  (FloorPlanDrawScreen.tsx) and ARCore scanner (FloorPlanScreen.tsx)
                  remain in the codebase, unreachable, in case they're revisited. */}
              <TouchableOpacity
                style={styles.btnSecondary}
                onPress={() => navigation.navigate('FloorPlanImages', { inspectionId })}
              >
                <Text style={styles.btnSecondaryText}>
                  {hasFloorPlan ? 'View Floorplan' : 'Create Floorplan'}
                </Text>
              </TouchableOpacity>
            </>
          ) : isComplete && isAM ? (
            <>
              <TouchableOpacity style={styles.btnPrimary} onPress={() => setShowShareModal(true)}>
                <Text style={styles.btnPrimaryText}>Share Report</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.btnSecondary} onPress={handleReopenToActive} disabled={reopening}>
                {reopening
                  ? <ActivityIndicator color={colors.primary} size="small" />
                  : <Text style={styles.btnSecondaryText}>↺ Reopen to Active</Text>
                }
              </TouchableOpacity>
            </>
          ) : (
            <TouchableOpacity style={styles.btnPrimary} onPress={handleStartInspection} disabled={starting}>
              {starting
                ? <ActivityIndicator color="#fff" />
                : <Text style={styles.btnPrimaryText}>Start Inspection</Text>
              }
            </TouchableOpacity>
          )}
        </View>

        {/* Detail rows */}
        <View style={[styles.section, dm.surface, dm.border]}>
          <Text style={[styles.sectionTitle, dm.textLight]}>Inspection Details</Text>
          <DetailRow label="Type"       value={TYPE_LABELS[inspection.inspection_type] ?? inspection.inspection_type} />
          <DetailRow label="Date"       value={formatDate(inspection.conduct_date)} />
          <DetailRow label="Time"       value={formatTime(inspection.conduct_time_preference)} />
          <View style={[drStyles.row, { borderBottomColor: c.border }]}>
            <Text style={[drStyles.label, { color: c.textMid }]}>Previous Inspection Date</Text>
            <View style={styles.prevRowRight}>
              <Text style={[drStyles.value, { color: c.text, flex: 0, marginLeft: 0 }]}>
                {prevLoading
                  ? '…'
                  : prevInfo?.previous_inspection
                    ? formatDate(prevInfo.previous_inspection.conduct_date)
                    : '—'}
              </Text>
              {!!prevInfo?.pdfs?.length && (
                <TouchableOpacity onPress={() => setShowPrevPdfs(true)} style={styles.prevPdfBtn} hitSlop={8}>
                  <MaterialCommunityIcons name="file-pdf-box" size={18} color={colors.primary} />
                </TouchableOpacity>
              )}
            </View>
          </View>
          <DetailRow label="Inspector"  value={inspection.inspector_name || '—'} />
          <DetailRow label="Typist"     value={inspection.typist_name || '—'} />
        </View>

        {/* Typist mode — clerks can change this per-report without a system-wide setting */}
        <View style={[styles.section, dm.surface, dm.border]}>
          <Text style={[styles.sectionTitle, dm.textLight]}>Typist Mode</Text>
          <Text style={styles.modeHint}>
            Choose how this report is processed. Changing this here only affects this inspection.
          </Text>
          {(
            [
              { key: 'ai_instant', label: '⚡ AI Instant',  sub: 'Per-item mic — fills fields immediately on device' },
              { key: 'ai_room',    label: '🏠 AI by Room',  sub: 'Record the whole room — AI transcribes all items at once' },
              { key: 'human',      label: '✍️ Human Typist', sub: 'Audio synced to server — typist types the report' },
            ] as const
          ).map(opt => {
            const current = (inspection as any).typist_mode
            const active  = current === opt.key
            return (
              <TouchableOpacity
                key={opt.key}
                style={[modeStyles.row, active && modeStyles.rowActive]}
                onPress={() => {
                  updateLocalTypistMode(inspectionId, opt.key)
                  loadInspection(inspectionId)
                }}
              >
                <View style={modeStyles.radio}>
                  {active && <View style={modeStyles.radioDot} />}
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[modeStyles.label, active && modeStyles.labelActive]}>{opt.label}</Text>
                  <Text style={modeStyles.sub}>{opt.sub}</Text>
                </View>
              </TouchableOpacity>
            )
          })}
          {(() => {
            const mode = (inspection as any).typist_mode
            const isAi = mode === 'ai_instant' || mode === 'ai_room' || (inspection as any).typist_is_ai
            return (
              <View style={modeStyles.infoBox}>
                <Text style={modeStyles.infoText}>
                  {isAi
                    ? '⚡ Syncing will upload and move directly to Complete — PDF sent automatically.'
                    : mode === 'human'
                      ? '✍️ Syncing will send to the typist queue (Processing stage).'
                      : 'ℹ️ No mode set — will inherit from your profile setting.'}
                </Text>
              </View>
            )
          })()}
        </View>

        {/* Camera Options */}
        <View style={[styles.section, dm.surface, dm.border]}>
          <Text style={[styles.sectionTitle, dm.textLight]}>Camera Options</Text>
          <Text style={styles.modeHint}>
            Choose how photos are captured during this inspection.
          </Text>
          {(
            [
              {
                key: 'perItem',
                label: '📷 Per Item',
                sub: 'Camera button beside each item — photos assigned manually',
              },
              {
                key: 'floating',
                label: '✨ Floating with Preview',
                sub: 'Live preview overlaid on the room — photos auto-assign to the active item',
                warn: 'Landscape mode only',
              },
            ] as const
          ).map(opt => {
            const current = (inspection as any).camera_option ?? 'perItem'
            const active  = current === opt.key
            return (
              <TouchableOpacity
                key={opt.key}
                style={[modeStyles.row, active && modeStyles.rowActive]}
                onPress={() => {
                  updateLocalCameraOption(inspectionId, opt.key)
                  loadInspection(inspectionId)
                }}
              >
                <View style={modeStyles.radio}>
                  {active && <View style={modeStyles.radioDot} />}
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[modeStyles.label, active && modeStyles.labelActive]}>{opt.label}</Text>
                  <Text style={modeStyles.sub}>{opt.sub}</Text>
                  {'warn' in opt && (
                    <View style={camOptStyles.warnPill}>
                      <Text style={camOptStyles.warnText}>{opt.warn}</Text>
                    </View>
                  )}
                </View>
              </TouchableOpacity>
            )
          })}
        </View>

        <View style={[styles.section, dm.surface, dm.border]}>
          <Text style={[styles.sectionTitle, dm.textLight]}>Property Details</Text>
          <DetailRow label="Address"   value={inspection.property_address || '—'} />
          <DetailRow label="Client"    value={inspection.client_name || '—'} />
          <DetailRow label="Tenant"    value={inspection.tenant_email || '—'} />
        </View>

        {(inspection.key_location || inspection.key_return) && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Keys</Text>
            {inspection.key_location && <DetailRow label="Key Location" value={inspection.key_location} />}
            {inspection.key_return   && <DetailRow label="Key Return"   value={inspection.key_return} />}
          </View>
        )}

        {inspection.internal_notes ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Internal Notes</Text>
            <Text style={styles.notesText}>{inspection.internal_notes}</Text>
          </View>
        ) : null}

      </ScrollView>


      {/* ── Signature capture modal ─────────────────────────────────────── */}
      {/* GestureHandlerRootView is required here: Modals render outside the
          native view hierarchy and don't inherit the app-level RNGH root,
          so GestureDetector inside SignaturePad would have no context. */}
      <Modal visible={showSignature} animationType="slide" presentationStyle="fullScreen">
        <GestureHandlerRootView style={{ flex: 1 }}>
        <View style={[sigStyles.screen, { paddingTop: insets.top }]}>
          <View style={sigStyles.header}>
            <Text style={sigStyles.title}>
              {sigStep === 'clerk' ? 'Inspector Signature' : 'Tenant Signature'}
            </Text>
            <Text style={sigStyles.subtitle}>
              {sigStep === 'clerk'
                ? 'Please sign to confirm this report is accurate.'
                : 'Ask the tenant to sign below, or skip if not present.'}
            </Text>
          </View>

          <View style={sigStyles.padWrap}>
            <SignaturePad
              key={sigStep}
              height={180}
              onSave={(dataUrl) => {
                if (sigStep === 'clerk') {
                  setClerkSig(dataUrl)
                  // Move to tenant step
                  setSigStep('tenant')
                } else {
                  setTenantSig(dataUrl)
                  setShowSignature(false)
                  commitFinalise(clerkSig, dataUrl)
                }
              }}
              onClear={() => {}}
            />
          </View>

          <View style={[sigStyles.footer, { paddingBottom: insets.bottom + 8 }]}>
            {sigStep === 'clerk' ? (
              <TouchableOpacity
                style={sigStyles.btnCancel}
                onPress={() => setShowSignature(false)}
              >
                <Text style={sigStyles.btnCancelText}>Cancel</Text>
              </TouchableOpacity>
            ) : (
              <>
                <TouchableOpacity
                  style={sigStyles.btnCancel}
                  onPress={() => { setSigStep('clerk') }}
                >
                  <Text style={sigStyles.btnCancelText}>← Back</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={sigStyles.btnSkip}
                  onPress={() => {
                    setShowSignature(false)
                    commitFinalise(clerkSig, null)
                  }}
                >
                  <Text style={sigStyles.btnSkipText}>Skip (not present)</Text>
                </TouchableOpacity>
              </>
            )}
          </View>
        </View>
        </GestureHandlerRootView>
      </Modal>

      {/* ── Pre-finalise review overlay ─────────────────────────────────────── */}
      <Modal visible={showReview} animationType="slide" presentationStyle="fullScreen">
        <View style={[rvStyles.screen, { paddingTop: insets.top }]}>
          <View style={rvStyles.header}>
            <Text style={rvStyles.title}>Review Report</Text>
            <Text style={rvStyles.subtitle}>Check all items and photos before finalising. Highlighted items need a look.</Text>
            {renderProofreadBar()}
          </View>
          <ScrollView
            ref={rvScrollRef}
            style={rvStyles.scroll}
            contentContainerStyle={rvStyles.scrollContent}
            scrollEventThrottle={16}
            onScroll={e => { rvScrollY.current = e.nativeEvent.contentOffset.y }}
            onScrollBeginDrag={() => { rvRestoreY.current = null }}
            onContentSizeChange={(_w, h) => {
              const y = rvRestoreY.current
              if (y !== null && h > y) {
                rvRestoreY.current = null
                rvScrollRef.current?.scrollTo({ y, animated: false })
              }
            }}
          >
            <View ref={rvContentRef} collapsable={false}>
            {reviewRooms.length === 0 ? (
              <Text style={rvStyles.noData}>No room data recorded yet. Complete the inspection first.</Text>
            ) : (
              reviewRooms.map((room, ri) => (
                <View key={ri} style={rvStyles.roomBlock}>
                  <View style={rvStyles.roomHeader}>
                    <Text style={rvStyles.roomName}>{room.name}</Text>
                    {room.overviewPhotos.length > 0 && (
                      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={rvStyles.photoStrip} contentContainerStyle={rvStyles.photoStripContent}>
                        {room.overviewPhotos.map((uri, pi) => (
                          <Image key={pi} source={{ uri }} style={rvStyles.photoThumb} />
                        ))}
                      </ScrollView>
                    )}
                  </View>
                  {room.items.map((item, ii) => (
                    <TouchableOpacity
                      key={ii}
                      activeOpacity={0.6}
                      style={[rvStyles.itemRow, (item.isEmpty || openIssues(room, item).length > 0
                                 || (!item.cond && !item.subs.length && !item.noCondition)) && rvStyles.itemEmpty,
                               ii === room.items.length - 1 && rvStyles.itemLast]}
                      onPress={() => goToItem(room, item.itemId)}
                    >
                      <View style={rvStyles.itemLabelRow}>
                        <Text style={rvStyles.itemLabel}>{item.label}</Text>
                        <Text style={rvStyles.itemEditHint}>Edit ›</Text>
                      </View>
                      {item.isEmpty
                        ? <Text style={rvStyles.itemMissing}>⚠ Not filled</Text>
                        : item.fields
                        ? item.fields.map(f => (
                            <View key={f.key} style={rvStyles.fieldBlock}>
                              <Text style={rvStyles.fieldLabel}>{f.label}</Text>
                              <Text style={rvStyles.itemCond}>{f.value || '—'}</Text>
                            </View>
                          ))
                        : <>
                            {!!item.desc && (
                              <View style={rvStyles.fieldBlock}>
                                <Text style={rvStyles.fieldLabel}>Description</Text>
                                <Text style={rvStyles.itemDesc}>{item.desc}</Text>
                              </View>
                            )}
                            {!!item.cond && (
                              <View style={rvStyles.fieldBlock}>
                                <Text style={rvStyles.fieldLabel}>Condition</Text>
                                <Text style={rvStyles.itemCond}>{item.cond}</Text>
                              </View>
                            )}
                            {!item.cond && !item.subs.length && !item.noCondition && (
                              <Text style={rvStyles.itemMissing}>⚠ No condition</Text>
                            )}
                            {item.subs && item.subs.length > 0 && (
                              <View style={rvStyles.subsBlock}>
                                {item.subs.map((sub, si) => (
                                  <TouchableOpacity
                                    key={si}
                                    activeOpacity={0.6}
                                    style={rvStyles.subRow}
                                    onPress={() => goToItem(room, item.itemId, sub.subId)}
                                  >
                                    <Text style={rvStyles.subLabel}>{sub.label}</Text>
                                    {sub.cond
                                      ? <Text style={rvStyles.subCond}>{sub.cond}</Text>
                                      : <Text style={rvStyles.subMissing}>⚠ Not filled</Text>
                                    }
                                  </TouchableOpacity>
                                ))}
                              </View>
                            )}
                          </>
                      }
                      {renderSuggestions(room, item, sugOrder)}
                      {item.photos.length > 0 && (
                        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={rvStyles.photoStrip} contentContainerStyle={rvStyles.photoStripContent}>
                          {item.photos.map((uri, pi) => (
                            <Image key={pi} source={{ uri }} style={rvStyles.photoThumb} />
                          ))}
                        </ScrollView>
                      )}
                    </TouchableOpacity>
                  ))}
                </View>
              ))
            )}
            <View style={{ height: 40 }} />
            </View>
          </ScrollView>
          <View style={[rvStyles.footer, { paddingBottom: insets.bottom + 8 }]}>
            <TouchableOpacity
              style={rvStyles.btnEdit}
              onPress={() => {
                leaveReviewToEdit()
                navigation.navigate('RoomSelection', { inspectionId })
              }}
            >
              <Text style={rvStyles.btnEditText}>✏️  Edit Report</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={rvStyles.btnGo}
              onPress={handleReviewFinalise}
            >
              <Text style={rvStyles.btnGoText}>Looks Good — Finalise ✓</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Previous Inspection PDFs popup */}
      <Modal visible={showPrevPdfs} transparent animationType="slide" onRequestClose={() => setShowPrevPdfs(false)}>
        <TouchableOpacity style={pdfStyles.backdrop} activeOpacity={1} onPress={() => setShowPrevPdfs(false)} />
        <View style={[pdfStyles.sheet, { paddingBottom: insets.bottom + spacing.md }]}>
          <View style={pdfStyles.handle} />
          <Text style={pdfStyles.title}>Previous Inspection PDFs</Text>
          {(prevInfo?.pdfs || []).map((pdf, i) => (
            <TouchableOpacity
              key={i}
              style={pdfStyles.option}
              onPress={() => { setShowPrevPdfs(false); Linking.openURL(pdf.url) }}
            >
              <MaterialCommunityIcons name="file-pdf-box" size={20} color={colors.primary} />
              <Text style={pdfStyles.optionText}>{pdf.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </Modal>

      <ShareReportModal
        visible={showShareModal}
        onClose={() => setShowShareModal(false)}
        inspectionId={inspectionId}
        clientEmail={clientEmail}
        tenantEmail={tenantEmail}
      />
    </View>
  )
}

function DetailRow({ label, value }: { label: string; value: string }) {
  const c = useColors()
  return (
    <View style={[drStyles.row, { borderBottomColor: c.border }]}>
      <Text style={[drStyles.label, { color: c.textMid }]}>{label}</Text>
      <Text style={[drStyles.value, { color: c.text }]}>{value}</Text>
    </View>
  )
}

const drStyles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 9,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  label: { fontSize: font.sm, color: colors.textMid, fontWeight: '600' },
  value: { fontSize: font.sm, color: colors.text, flex: 1, textAlign: 'right', marginLeft: spacing.sm },
})

const pdfStyles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    paddingTop: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  handle: {
    width: 40, height: 4,
    borderRadius: 2,
    backgroundColor: colors.borderDark,
    alignSelf: 'center',
    marginBottom: spacing.md,
  },
  title: {
    fontSize: font.md,
    fontWeight: '700',
    color: colors.text,
    marginBottom: spacing.sm,
    paddingBottom: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 13,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  optionText: {
    fontSize: font.md,
    color: colors.text,
  },
})

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  prevRowRight: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', flex: 1, marginLeft: spacing.sm },
  prevPdfBtn: { marginLeft: 6, padding: 2 },
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scroll: { paddingBottom: 40 },
  photoArea: { position: 'relative', height: 220, backgroundColor: colors.muted },
  overviewImage: { width: '100%', height: '100%', resizeMode: 'cover' },
  photoPlaceholder: {
    flex: 1, alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.muted,
  },
  photoPlaceholderIcon: { fontSize: 40, marginBottom: spacing.sm },
  photoPlaceholderText: { fontSize: font.sm, color: colors.textLight },
  photoPlaceholderHint: { fontSize: font.xs, color: colors.textLight, opacity: 0.6, marginTop: 4 },
  photoOverlay: {
    position: 'absolute', bottom: 0, left: 0, right: 0,
    backgroundColor: 'rgba(0,0,0,0.45)',
    paddingVertical: 6, paddingHorizontal: spacing.md,
  },
  photoOverlayText: { color: '#fff', fontSize: font.sm, fontWeight: '600' },
  addressBlock: { padding: spacing.md, backgroundColor: colors.surface, borderBottomWidth: 1, borderBottomColor: colors.border },
  addressRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  addressText: { flex: 1 },
  mapsBtn: { alignItems: 'center', justifyContent: 'center', backgroundColor: colors.primaryLight, borderRadius: radius.md, paddingHorizontal: spacing.sm, paddingVertical: spacing.sm, minWidth: 56 },
  mapsBtnIcon: { fontSize: 20 },
  mapsBtnText: { fontSize: 10, color: colors.primary, fontWeight: '700', marginTop: 2 },
  address: { fontSize: font.xl, fontWeight: '700', color: colors.text },
  clientName: { fontSize: font.sm, color: colors.textMid, marginTop: 2 },
  section: {
    margin: spacing.md,
    marginBottom: 0,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  sectionTitle: {
    fontSize: font.xs,
    fontWeight: '700',
    color: colors.textLight,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    marginBottom: spacing.xs,
  },
  notesText: { fontSize: font.sm, color: colors.text, lineHeight: 20 },
  ctaWrap: { marginHorizontal: spacing.md, marginTop: spacing.sm, marginBottom: spacing.xs },
  btnPrimary: {
    backgroundColor: colors.primary,
    borderRadius: radius.md,
    padding: 16,
    alignItems: 'center',
  },
  btnPrimaryText: { color: '#fff', fontSize: font.lg, fontWeight: '700' },
  btnSecondary: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: 13,
    alignItems: 'center',
    marginTop: spacing.xs,
    borderWidth: 1.5,
    borderColor: colors.primary,
  },
  btnSecondaryText: { color: colors.primary, fontSize: font.md, fontWeight: '600' },
  btnFinalised: {
    borderColor: colors.success,
    backgroundColor: colors.successLight,
  },
  btnFinalisedText: { color: colors.success, fontSize: font.md, fontWeight: '600' },
  btnSync: {
    borderColor: colors.primary,
    backgroundColor: colors.primary,
  },
  btnSyncText: { color: '#fff', fontSize: font.md, fontWeight: '700' },
  syncingRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  modeHint: { fontSize: font.xs, color: colors.textLight, marginBottom: spacing.sm, lineHeight: 16 },
  sigStatusRow: { flexDirection: 'row', gap: spacing.xs, flexWrap: 'wrap', marginTop: 6 },
  sigChip: { backgroundColor: '#dcfce7', borderRadius: 20, paddingHorizontal: 10, paddingVertical: 4, borderWidth: 1, borderColor: '#86efac' },
  sigChipText: { fontSize: font.xs, color: '#15803d', fontWeight: '600' },
  sigChipSkipped: { backgroundColor: colors.muted, borderColor: colors.border },
  sigChipSkippedText: { color: colors.textMid },
})

const modeStyles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.xs,
    borderRadius: radius.md,
    marginBottom: 4,
    borderWidth: 1.5,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  rowActive: {
    borderColor: colors.primary,
    backgroundColor: colors.primaryLight,
  },
  radio: {
    width: 18, height: 18, borderRadius: 9,
    borderWidth: 2, borderColor: colors.borderDark,
    alignItems: 'center', justifyContent: 'center',
    marginTop: 2,
  },
  radioDot: {
    width: 8, height: 8, borderRadius: 4,
    backgroundColor: colors.primary,
  },
  label:       { fontSize: font.sm, fontWeight: '700', color: colors.text },
  labelActive: { color: colors.primary },
  sub:         { fontSize: font.xs, color: colors.textMid, lineHeight: 16, marginTop: 1 },
  infoBox: {
    marginTop: spacing.sm,
    backgroundColor: colors.muted,
    borderRadius: radius.sm,
    padding: spacing.sm,
  },
  infoText: { fontSize: font.xs, color: colors.textMid, lineHeight: 16 },
})

// ── Inline sync progress bar ──────────────────────────────────────────────────

function phaseLabel(p: SyncProgress): string {
  if (p.phase === 'audio')  return `Audio clip ${p.done}/${p.total}`
  if (p.phase === 'photos') return p.total > 0 ? `${p.done}/${p.total} photos` : 'Preparing photos…'
  return 'Uploading…'
}

function InlineSyncProgress({ progress }: { progress: SyncProgress }) {
  const isUpload = progress.phase === 'uploading'
  const pct = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0
  return (
    <View style={ipStyles.wrap}>
      <View style={ipStyles.header}>
        <Text style={ipStyles.label}>{phaseLabel(progress)}</Text>
        {!isUpload && progress.total > 0 && (
          <Text style={ipStyles.pct}>{pct}%</Text>
        )}
      </View>
      <View style={ipStyles.barBg}>
        <View
          style={[
            ipStyles.barFill,
            { width: isUpload ? '100%' : `${pct}%` },
            isUpload && ipStyles.barUpload,
          ]}
        />
      </View>
    </View>
  )
}

const ipStyles = StyleSheet.create({
  wrap: {
    marginTop: spacing.xs,
    borderWidth: 1.5,
    borderColor: colors.primary,
    borderRadius: radius.md,
    padding: spacing.sm,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 5,
  },
  label: { fontSize: font.xs, fontWeight: '700', color: colors.primary },
  pct:   { fontSize: font.xs, fontWeight: '700', color: colors.primary },
  barBg: {
    height: 6,
    backgroundColor: colors.muted,
    borderRadius: 3,
    overflow: 'hidden',
  },
  barFill: {
    height: '100%',
    backgroundColor: colors.primary,
    borderRadius: 3,
  },
  barUpload: { backgroundColor: colors.accent },
})

const camOptStyles = StyleSheet.create({
  warnPill: {
    alignSelf: 'flex-start',
    marginTop: 4,
    backgroundColor: 'rgba(234,179,8,0.12)',
    borderWidth: 1,
    borderColor: 'rgba(234,179,8,0.4)',
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  warnText: {
    fontSize: 10,
    fontWeight: '600',
    color: '#92400e',
    letterSpacing: 0.3,
  },
})

// ── Signature modal styles ────────────────────────────────────────────────────
const sigStyles = StyleSheet.create({
  screen:   { flex: 1, backgroundColor: colors.background },
  header: {
    padding: spacing.md,
    paddingBottom: spacing.sm,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  title:    { fontSize: font.xl, fontWeight: '700', color: colors.text },
  subtitle: { fontSize: font.sm, color: colors.textLight, marginTop: 3, lineHeight: 18 },
  padWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.md,
  },
  footer: {
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.md,
    paddingTop: spacing.sm,
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  btnCancel: {
    padding: 13,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.borderDark,
    alignItems: 'center',
    backgroundColor: colors.background,
    minWidth: 80,
  },
  btnCancelText: { fontSize: font.md, fontWeight: '600', color: colors.textMid },
  btnSkip: {
    flex: 1,
    padding: 13,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.borderDark,
    alignItems: 'center',
    backgroundColor: colors.background,
  },
  btnSkipText: { fontSize: font.md, fontWeight: '600', color: colors.textMid },
})

// ── Pre-finalise review overlay styles ───────────────────────────────────────
const rvStyles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  header: {
    padding: spacing.md,
    paddingBottom: spacing.sm,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  title:    { fontSize: font.xl, fontWeight: '700', color: colors.text },
  subtitle: { fontSize: font.sm, color: colors.textLight, marginTop: 3, lineHeight: 18 },
  scroll:   { flex: 1 },
  scrollContent: { padding: spacing.md, paddingTop: spacing.sm },
  noData: {
    fontSize: font.sm, color: colors.textLight,
    textAlign: 'center', marginTop: 60, lineHeight: 20,
  },
  roomBlock: {
    marginBottom: spacing.md,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
  },
  roomHeader: {
    backgroundColor: colors.muted,
  },
  roomName: {
    fontSize: font.xs,
    fontWeight: '700',
    color: colors.textLight,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    paddingVertical: 7,
    paddingHorizontal: spacing.md,
  },
  photoStrip: {
    marginTop: 4,
    marginBottom: 6,
  },
  photoStripContent: {
    paddingHorizontal: spacing.md,
    gap: 4,
  },
  photoThumb: {
    width: 48,
    height: 48,
    borderRadius: radius.sm,
    backgroundColor: colors.border,
  },
  itemRow: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  itemLast:    { borderBottomWidth: 0 },
  itemEmpty:   { backgroundColor: '#fff5f5' },
  itemLabelRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  itemLabel:   { fontSize: font.sm, fontWeight: '600', color: colors.text },
  itemEditHint: { fontSize: font.xs, fontWeight: '600', color: colors.primary },
  fieldBlock:  { marginTop: spacing.xs },
  fieldLabel:  { fontSize: font.xs, fontWeight: '700', color: colors.textLight, textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 2 },
  itemDesc:    { fontSize: font.sm, color: colors.text, lineHeight: 19 },
  itemCond:    { fontSize: font.sm, color: colors.textMid, lineHeight: 19 },
  itemMissing: { fontSize: font.xs, color: colors.danger, fontWeight: '700', marginTop: 2 },
  subsBlock: {
    marginTop: 8,
    paddingLeft: 10,
    borderLeftWidth: 2,
    borderLeftColor: colors.border,
    gap: 6,
  },
  subRow:     { gap: 2 },
  subLabel:   { fontSize: font.xs, fontWeight: '700', color: colors.textLight },
  subCond:    { fontSize: font.sm, color: colors.textMid, lineHeight: 18 },
  subMissing: { fontSize: font.xs, color: colors.danger, fontWeight: '600' },
  footer: {
    padding: spacing.md,
    paddingTop: spacing.sm,
    gap: spacing.sm,
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  btnEdit: {
    padding: 13,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.borderDark,
    alignItems: 'center',
    backgroundColor: colors.background,
  },
  btnEditText: { fontSize: font.md, fontWeight: '600', color: colors.textMid },
  btnGo: {
    padding: 15,
    borderRadius: radius.md,
    backgroundColor: colors.primary,
    alignItems: 'center',
  },
  btnGoText: { fontSize: font.lg, fontWeight: '700', color: '#fff' },
  // AI Proofread
  pfBar:      { marginTop: spacing.sm, gap: 6 },
  pfEmpty:    { fontSize: font.sm, fontWeight: '700', color: colors.danger },
  pfBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    paddingVertical: 10, borderRadius: radius.md,
    borderWidth: 1.5, borderColor: colors.primary, backgroundColor: colors.background,
  },
  pfBtnText:  { fontSize: font.sm, fontWeight: '700', color: colors.primary },
  pfTrack:    { height: 4, borderRadius: 2, backgroundColor: colors.border, overflow: 'hidden' },
  pfFill:     { height: 4, backgroundColor: colors.primary },
  pfNote:     { fontSize: font.sm, color: colors.textMid, lineHeight: 18 },
  sugBlock:   { marginTop: spacing.sm, gap: 6 },
  sugCard: {
    flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm,
    padding: spacing.sm, borderRadius: radius.md,
    backgroundColor: '#f4f0ff', borderWidth: 1, borderColor: '#d9ccff',
  },
  sugCardDone: { backgroundColor: colors.background, borderColor: colors.border },
  sugBody:    { flex: 1, gap: 3 },
  sugNav:     { gap: 6 },
  sugNavBtn: {
    width: 44, height: 40, alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.md, borderWidth: 1, borderColor: colors.borderDark, backgroundColor: colors.background,
  },
  sugNavOff:  { opacity: 0.35 },
  sugMeta:    { fontSize: font.xs, fontWeight: '700', color: colors.textLight, textTransform: 'uppercase', letterSpacing: 0.4 },
  sugChange:  { fontSize: font.sm, color: colors.text, lineHeight: 20 },
  sugOld:     { color: colors.danger, textDecorationLine: 'line-through' },
  sugNew:     { color: colors.success, fontWeight: '700' },
  sugReason:  { fontSize: font.xs, color: colors.textLight },
  sugActions: { flexDirection: 'row', gap: spacing.sm, marginTop: 4 },
  sugAccept:  { paddingVertical: 7, paddingHorizontal: 16, borderRadius: radius.md, backgroundColor: colors.primary },
  sugAcceptText:  { fontSize: font.sm, fontWeight: '700', color: '#fff' },
  sugDismiss: { paddingVertical: 7, paddingHorizontal: 16, borderRadius: radius.md, borderWidth: 1, borderColor: colors.borderDark, backgroundColor: colors.background },
  sugDismissText: { fontSize: font.sm, fontWeight: '600', color: colors.textMid },
  emptyCard:   { backgroundColor: '#fff7ed', borderColor: '#fdba74' },
  emptyDelete: { paddingVertical: 7, paddingHorizontal: 16, borderRadius: radius.md, backgroundColor: colors.danger },
})
