/**
 * FloatingCameraPreview
 *
 * Live camera preview + shutter button, rendered as an absolute overlay in
 * landscape mode when the clerk chooses "Floating with Preview" camera option.
 *
 * Layout: preview on the left, shutter button vertically centred against the preview to
 * its right, with the flash toggle positioned directly below the shutter.
 * The whole widget is draggable — long-press-move or move-threshold drag repositions it.
 *
 * Zoom is a sliding scale (0.6x-5x in 0.1x steps, speed-sensitive) down the right edge of the preview;
 * a 1x button under the shutter eases it back to 1.0x from anywhere on the scale.
 * Press and hold the eye button to "peek": the preview is hidden while held so the Check In report
 * lines underneath can be read, then it comes straight back on release. (A see-through camera needs
 * Android's TextureView, which rotated the preview and shifted it; hold-to-peek keeps the normal view.)
 */
import React, { useRef, useCallback, useEffect, useState, useMemo } from 'react'
import {
  View, TouchableOpacity, StyleSheet, Text, Animated,
  PanResponder, useWindowDimensions,
} from 'react-native'
import { Camera, useCameraPermission } from 'react-native-vision-camera'
import type { CameraDevice } from 'react-native-vision-camera'
import * as FileSystem from 'expo-file-system/legacy'
import * as MediaLibrary from 'expo-media-library'
import { useIsFocused } from '@react-navigation/native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { DICTATION_SIDEBAR_W } from './RoomDictationRecorder'
import { useToastStore } from '../stores/toastStore'
import { useAuthStore } from '../stores/authStore'
import ZoomSlider from './ZoomSlider'
import { zoomRange, xToLens, lensToX, snapZoom, type LensConfig, type LensChoice } from '../utils/zoomScale'

// Preview dimensions — 50% larger than before
const PREVIEW_W = 462
const PREVIEW_H = 347

// Shutter button — same diameter as the Record button in the sidebar (62 px)
const SHUTTER_SIZE = 62

// 1x zoom-reset button height (shorter than the other side buttons)
const RESET_H = 36

// Horizontal gap between preview right edge and shutter centre area
const SHUTTER_MARGIN = 14

// Total container size (row: preview + gap + shutter)
const CONTAINER_W = PREVIEW_W + SHUTTER_MARGIN + SHUTTER_SIZE
const CONTAINER_H = PREVIEW_H

// Vertical zoom slider track (leaves room for the value badge above it)
const ZOOM_TRACK = 230

interface Props {
  inspectionId: number
  onCapture: (uri: string, fallback?: boolean) => void
}

function FloatingCameraPreview({ inspectionId, onCapture }: Props) {
  const { width: screenW, height: screenH } = useWindowDimensions()
  const isFocused    = useIsFocused()
  const insets       = useSafeAreaInsets()
  const { hasPermission, requestPermission } = useCameraPermission()
  const cameraRef    = useRef<Camera>(null)
  // Hold-to-peek: hides the live preview (not the controls) while the eye button is held
  const [peek, setPeek] = useState(false)
  // Opt-in see-through preview (Account > Default Settings). null/solid = the normal surface view.
  const opacityPct = useAuthStore(s => s.user?.floating_camera_opacity ?? null)
  const translucent = opacityPct != null && opacityPct < 100
  const capturingRef = useRef(false)
  const [cameraKey, setCameraKey] = useState(0)

  // Pre-request MediaLibrary permission once at mount, mirroring CameraScreen —
  // floating-camera shots are saved to the device gallery too, not just the
  // app-private photo directory.
  const mlPermGranted = useRef(false)
  useEffect(() => {
    MediaLibrary.requestPermissionsAsync().then(p => {
      mlPermGranted.current = p.status === 'granted'
    })
  }, [])

  // Keep screen dims in refs so PanResponder closures always see current values
  const screenWRef = useRef(screenW)
  const screenHRef = useRef(screenH)
  useEffect(() => {
    screenWRef.current = screenW
    screenHRef.current = screenH
  }, [screenW, screenH])

  // ── Device discovery ───────────────────────────────────────────────────────
  const [allDevices, setAllDevices] = useState<CameraDevice[]>(() => {
    try { return Camera.getAvailableCameraDevices() } catch { return [] }
  })

  useEffect(() => {
    try { setAllDevices(Camera.getAvailableCameraDevices()) } catch {}
  }, [hasPermission])

  const backDevices: CameraDevice[] = allDevices.filter(d => d.position === 'back')

  const mainDevice: CameraDevice | undefined =
    backDevices.find(d =>
      d.physicalDevices?.includes('wide-angle-camera') &&
      !(d.physicalDevices ?? []).every(p => p === 'ultra-wide-angle-camera')
    ) ?? backDevices[0]

  const ultraWideDevice: CameraDevice | undefined = backDevices.find(d =>
    (d.physicalDevices ?? []).some(
      p => p === 'ultra-wide-angle-camera' || p.toLowerCase().includes('ultra')
    )
  )

  const hasSeparateUltraWide =
    !!ultraWideDevice && !!mainDevice && ultraWideDevice.id !== mainDevice.id
  const hasZoomUltraWide =
    !!mainDevice && mainDevice.minZoom < mainDevice.neutralZoom * 0.85

  // ── Zoom (sliding scale) ───────────────────────────────────────────────────
  const lensCfg = useMemo((): LensConfig | null => {
    if (!mainDevice) return null
    return {
      main: { neutral: mainDevice.neutralZoom, min: mainDevice.minZoom, max: mainDevice.maxZoom },
      ultra: hasSeparateUltraWide && ultraWideDevice
        ? { neutral: ultraWideDevice.neutralZoom, min: ultraWideDevice.minZoom, max: ultraWideDevice.maxZoom }
        : null,
      zoomUltra: hasZoomUltraWide,
    }
  }, [mainDevice?.id, ultraWideDevice?.id, hasSeparateUltraWide, hasZoomUltraWide])

  const range = lensCfg ? zoomRange(lensCfg) : { min: 1, max: 1 }
  const [lens, setLens] = useState<LensChoice>({ ultra: false, zoom: mainDevice?.neutralZoom ?? 1 })
  const [flashMode, setFlashMode] = useState<'off' | 'on' | 'auto'>('off')

  function cycleFlash() {
    setFlashMode(m => m === 'off' ? 'on' : m === 'on' ? 'auto' : 'off')
  }

  // Back to 1x whenever the main camera changes
  useEffect(() => {
    if (mainDevice) setLens({ ultra: false, zoom: mainDevice.neutralZoom })
  }, [mainDevice?.id])

  const activeDevice: CameraDevice | undefined =
    lens.ultra && hasSeparateUltraWide ? ultraWideDevice : mainDevice
  const activeZoom = lens.zoom
  const zoomX = lensCfg ? lensToX(lens, lensCfg) : 1

  // Latest lens for the 1x animation's timer callbacks (they outlive the render that started them)
  const lensRef = useRef(lens)
  lensRef.current = lens

  function setZoomX(x: number) {
    if (!lensCfg) return
    const next = xToLens(x, lensCfg)
    // Crossing between the separate ultra-wide and main cameras swaps the device: remount the view.
    if (next.ultra !== lensRef.current.ultra) setCameraKey(k => k + 1)
    lensRef.current = next
    setLens(next)
  }

  // 1x button: ease back to 1.0x from wherever the slider is, rather than snapping.
  const resetTimer = useRef<ReturnType<typeof setInterval> | null>(null)
  const cancelReset = useCallback(() => {
    if (resetTimer.current) { clearInterval(resetTimer.current); resetTimer.current = null }
  }, [])
  useEffect(() => cancelReset, [cancelReset])

  function resetZoom() {
    if (!lensCfg) return
    cancelReset()
    const from = lensToX(lensRef.current, lensCfg)
    const target = snapZoom(1, range.min, range.max)
    if (from === target) return
    const STEPS = 8
    let i = 0
    resetTimer.current = setInterval(() => {
      i += 1
      const t = 1 - Math.pow(1 - i / STEPS, 2)   // ease-out
      setZoomX(i >= STEPS ? target : snapZoom(from + (target - from) * t, range.min, range.max))
      if (i >= STEPS) cancelReset()
    }, 25)
  }

  // ── Visual feedback ────────────────────────────────────────────────────────
  const captureFlash   = useRef(new Animated.Value(0)).current
  const shutterOpacity = useRef(new Animated.Value(1)).current

  function triggerFlash() {
    captureFlash.stopAnimation()
    captureFlash.setValue(0)
    Animated.sequence([
      Animated.timing(captureFlash, { toValue: 0.6, duration: 20,  useNativeDriver: true }),
      Animated.timing(captureFlash, { toValue: 0,   duration: 200, useNativeDriver: true }),
    ]).start()
  }

  function dimShutter() {
    shutterOpacity.stopAnimation()
    shutterOpacity.setValue(0.35)
    Animated.timing(shutterOpacity, { toValue: 1, duration: 350, useNativeDriver: true }).start()
  }

  // ── Photo directory ────────────────────────────────────────────────────────
  const photoDirRef = useRef('')
  useEffect(() => {
    const dir = `${FileSystem.documentDirectory}photos/${inspectionId}/`
    photoDirRef.current = dir
    FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {})
  }, [inspectionId])

  const handleCapture = useCallback(async () => {
    if (!cameraRef.current || capturingRef.current || !activeDevice || !photoDirRef.current) return
    capturingRef.current = true
    triggerFlash()
    dimShutter()
    try {
      const photo = await cameraRef.current.takePhoto({
        flash: activeDevice?.hasFlash ? flashMode : 'off',
        enableShutterSound: false,
        skipMetadata: true,
      } as any)

      const rawPath = photo.path
      const srcUri = rawPath.startsWith('file://') || rawPath.startsWith('content://')
        ? rawPath
        : `file://${rawPath}`
      const dest = `${photoDirRef.current}${Date.now()}_float.jpg`

      // Save to the device gallery independently of the app-copy below, so the
      // photo isn't lost even if the app-private copy fails.
      if (mlPermGranted.current) {
        MediaLibrary.saveToLibraryAsync(srcUri).catch(e =>
          console.warn('[FloatingCamera] gallery save failed:', e)
        )
      }

      try {
        // Ensure directory exists — on some devices (e.g. Oppo/ColorOS) the async
        // makeDirectoryAsync in the useEffect may not have settled before the first capture.
        await FileSystem.makeDirectoryAsync(photoDirRef.current, { intermediates: true })
        await FileSystem.copyAsync({ from: srcUri, to: dest })
        onCapture(dest)
      } catch (copyErr) {
        // Copy failed (device-specific path/permission issue). Send to Room Overview so the
        // user still has the photo and can manually reassign — don't silently drop it.
        console.warn('[FloatingCamera] copy failed, routing to Room Overview', copyErr)
        onCapture(srcUri, true)
      }
    } catch (err) {
      console.error('[FloatingCamera] capture error', err)
      useToastStore.getState().showToast('Camera failed', 'error')
    } finally {
      capturingRef.current = false
    }
  }, [activeDevice, flashMode, onCapture])

  useEffect(() => {
    if (!hasPermission) requestPermission()
  }, [hasPermission])

  // ── Drag / position ────────────────────────────────────────────────────────
  // Extra clearance beyond the sidebar's own width so the shutter button never
  // sits flush against (or overlaps) the dictation recorder's record button.
  const SIDEBAR_CLEARANCE = 40
  const rightOffset = DICTATION_SIDEBAR_W + Math.max(insets.right, 0) + SIDEBAR_CLEARANCE

  // Position lives in React STATE, not an Animated value. With an Animated value the dragged
  // position was never known to React, so any re-render (e.g. every zoom-slider tick) let the
  // screen re-apply the last position React had committed - the initial one - and the widget
  // snapped back near the top-left. State means every commit carries the current position.
  // Initialised at bottom-right, clear of the dictation sidebar.
  const [pos, setPos] = useState(() => ({
    x: screenW - CONTAINER_W - rightOffset,
    y: screenH - CONTAINER_H - Math.max(insets.bottom, 16),
  }))
  const posRef = useRef(pos)
  posRef.current = pos
  const dragStart = useRef(pos)

  const panResponder = useRef(
    PanResponder.create({
      // Don't steal taps - only activate on clear move
      onStartShouldSetPanResponder: () => false,
      onStartShouldSetPanResponderCapture: () => false,
      onMoveShouldSetPanResponder: (_, g) =>
        Math.abs(g.dx) > 8 || Math.abs(g.dy) > 8,
      onMoveShouldSetPanResponderCapture: (_, g) =>
        Math.abs(g.dx) > 8 || Math.abs(g.dy) > 8,
      onPanResponderGrant: () => {
        dragStart.current = posRef.current
      },
      // Clamped as it moves so the widget always stays fully on-screen
      onPanResponderMove: (_, g) => {
        const maxX = Math.max(0, screenWRef.current - CONTAINER_W)
        const maxY = Math.max(0, screenHRef.current - CONTAINER_H)
        setPos({
          x: Math.max(0, Math.min(dragStart.current.x + g.dx, maxX)),
          y: Math.max(0, Math.min(dragStart.current.y + g.dy, maxY)),
        })
      },
    })
  ).current

  // ── Render ─────────────────────────────────────────────────────────────────
  if (!hasPermission || !activeDevice) {
    return (
      <Animated.View
        style={[styles.noPerm, { left: pos.x, top: pos.y }]}
        {...panResponder.panHandlers}
      >
        <Text style={styles.noPermText}>
          {!hasPermission ? '📷 No camera permission' : '📷 Camera unavailable'}
        </Text>
      </Animated.View>
    )
  }

  return (
    <Animated.View
      style={[styles.container, { left: pos.x, top: pos.y }]}
      {...panResponder.panHandlers}
    >
      {/* Live preview. While peeking it is hidden, but its slot stays so the buttons don't move. */}
      <View style={styles.previewSlot}>
        <View style={[styles.preview, translucent && styles.previewClear, peek && { display: 'none' }]}>
          <Camera
            key={`${cameraKey}-${translucent ? 't' : 's'}`}
            ref={cameraRef}
            // Only a TextureView can be drawn see-through; solid keeps the default surface view.
            androidPreviewViewType={translucent ? 'texture-view' : 'surface-view'}
            style={[StyleSheet.absoluteFill, translucent && { opacity: (opacityPct as number) / 100 }]}
            device={activeDevice}
            isActive={isFocused}
            photo
            outputOrientation="device"
            zoom={activeZoom}
          />
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, { backgroundColor: '#fff', opacity: captureFlash }]}
          />

          {/* Zoom slider - right edge of the preview, drag up to zoom in */}
          {range.max > range.min && (
            <ZoomSlider
              axis="vertical"
              value={zoomX}
              min={range.min}
              max={range.max}
              length={ZOOM_TRACK}
              onChange={x => { cancelReset(); setZoomX(x) }}
              style={styles.zoomSlider}
            />
          )}
        </View>
      </View>

      {/* Shutter + flash toggle — right of preview. Shutter is centred against the
          preview's own height; the flash toggle sits directly below it, independent
          of the shutter's centring. */}
      <View style={styles.shutterArea}>
        <View style={styles.shutterCentered}>
          <Animated.View style={{ opacity: shutterOpacity }}>
            <TouchableOpacity style={styles.shutter} onPressIn={handleCapture} activeOpacity={1}>
              <View style={styles.shutterInner} />
            </TouchableOpacity>
          </Animated.View>
        </View>
        {range.max > range.min && (
          <View style={styles.resetPositioned}>
            <TouchableOpacity
              style={[styles.resetBtn, zoomX === 1 && styles.flashBtnActive]}
              onPress={resetZoom}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Reset zoom to 1x"
            >
              <Text style={[styles.flashBtnText, zoomX === 1 && styles.flashBtnTextActive]}>1x</Text>
            </TouchableOpacity>
          </View>
        )}
        <View style={styles.peekPositioned}>
          <TouchableOpacity
            style={[styles.flashBtn, peek && styles.flashBtnActive]}
            onPressIn={() => setPeek(true)}
            onPressOut={() => setPeek(false)}
            activeOpacity={0.7}
          >
            <Text style={[styles.flashBtnText, peek && styles.flashBtnTextActive]}>👁 Hold</Text>
          </TouchableOpacity>
        </View>
        {activeDevice?.hasFlash && (
          <View style={styles.flashPositioned}>
            <TouchableOpacity
              style={[styles.flashBtn, flashMode !== 'off' && styles.flashBtnActive]}
              onPress={cycleFlash}
              activeOpacity={0.7}
            >
              <Text style={[styles.flashBtnText, flashMode !== 'off' && styles.flashBtnTextActive]}>
                {flashMode === 'off' ? '⚡ Off' : flashMode === 'on' ? '⚡ On' : '⚡ Auto'}
              </Text>
            </TouchableOpacity>
          </View>
        )}
      </View>
    </Animated.View>
  )
}

const styles = StyleSheet.create({
  container: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: CONTAINER_W,
    height: CONTAINER_H,
    flexDirection: 'row',
    alignItems: 'center',
  },

  previewSlot: { width: PREVIEW_W, height: PREVIEW_H },
  zoomSlider: { position: 'absolute', right: 2, top: 0, bottom: 0, justifyContent: 'center' },
  preview: {
    width: PREVIEW_W,
    height: PREVIEW_H,
    borderRadius: 10,
    overflow: 'hidden',
    borderWidth: 1.5,
    borderColor: 'rgba(255,255,255,0.25)',
    backgroundColor: '#000',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.5,
    shadowRadius: 8,
    elevation: 10,
  },

  // See-through mode: no black backing, no shadow bleeding through the preview
  previewClear: { backgroundColor: 'transparent', elevation: 0, shadowOpacity: 0 },

  shutterArea: {
    width: SHUTTER_SIZE + SHUTTER_MARGIN,
    height: PREVIEW_H,
    position: 'relative',
  },
  // Centres the shutter against the preview's own height, independent of the
  // flash toggle below it.
  shutterCentered: {
    position: 'absolute',
    top: '50%',
    left: 0,
    right: 0,
    marginTop: -(SHUTTER_SIZE / 2),
    alignItems: 'center',
  },
  // Anchored a fixed gap below the shutter's centre point — never affects,
  // or is affected by, the shutter's own centring.
  // Mirror of flashPositioned: anchored a fixed gap ABOVE the shutter's centre point.
  peekPositioned: {
    position: 'absolute',
    top: '50%',
    left: 0,
    right: 0,
    marginTop: -(SHUTTER_SIZE / 2 + 10 + SHUTTER_SIZE),
    alignItems: 'center',
  },
  flashPositioned: {
    position: 'absolute',
    top: '50%',
    left: 0,
    right: 0,
    // Below the 1x button (RESET_H + gaps) rather than directly under the shutter
    marginTop: SHUTTER_SIZE / 2 + 10 + RESET_H + 10,
    alignItems: 'center',
  },
  // 1x zoom reset: directly below the shutter, ahead of the flash toggle
  resetPositioned: {
    position: 'absolute',
    top: '50%',
    left: 0,
    right: 0,
    marginTop: SHUTTER_SIZE / 2 + 10,
    alignItems: 'center',
  },
  resetBtn: {
    width: SHUTTER_SIZE,
    height: RESET_H,
    borderRadius: 12,
    backgroundColor: 'rgba(0,0,0,0.4)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutter: {
    width: SHUTTER_SIZE,
    height: SHUTTER_SIZE,
    borderRadius: SHUTTER_SIZE / 2,
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 3,
    borderColor: 'rgba(255,255,255,0.5)',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.4,
    shadowRadius: 6,
    elevation: 8,
  },
  shutterInner: {
    width: SHUTTER_SIZE - 12,
    height: SHUTTER_SIZE - 12,
    borderRadius: (SHUTTER_SIZE - 12) / 2,
    backgroundColor: '#fff',
    borderWidth: 2,
    borderColor: '#ddd',
  },

  flashBtn: {
    width: SHUTTER_SIZE,
    height: SHUTTER_SIZE,
    borderRadius: 12,
    backgroundColor: 'rgba(0,0,0,0.4)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  flashBtnActive: {
    backgroundColor: 'rgba(255,220,0,0.85)',
  },
  flashBtnText: {
    color: '#fff',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  flashBtnTextActive: {
    color: '#111',
  },

  noPerm: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: CONTAINER_W,
    height: CONTAINER_H,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.7)',
    borderRadius: 10,
  },
  noPermText: {
    fontSize: 11,
    color: 'rgba(255,255,255,0.6)',
    textAlign: 'center',
    paddingHorizontal: 8,
  },
})

export default React.memo(FloatingCameraPreview)
