import { useEffect, useRef, useCallback, useMemo } from 'react';
import { usePlayback } from '../store/playback';
import { useDirector } from '../store/director';
import { useHotspotFilter } from '../store/hotspotFilter';
import { useVisualConfig } from '../store/visualConfig';
import { isFreeTileStyle } from '../map/styles';
import type { HotspotEvent } from '../lib/api';

/** Pre-parsed hotspot with cached timestamps to avoid repeated Date parsing in hot loops */
interface ParsedHotspot {
  hs: HotspotEvent;
  startMs: number;
  endMs: number;
  isPersonal: boolean;
}

// Tuning constants are now read from useVisualConfig store at call sites.
// Slowdown settings are read from the playback store (user-configurable).

// ─── Helpers ────────────────────────────────────────────────────────────────

function parseTs(ts: string): number {
  return new Date(ts.replace(' ', 'T')).getTime();
}

/** Format a millisecond game timestamp back to an ISO-style string for seek() */
function msToTs(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Is this hotspot type a "personal" type that should get focus mode? */
function isPersonalType(hs: HotspotEvent): boolean {
  return (hs.type === 'killstreak' || hs.type === 'long_range') && !!hs.focusUnitId;
}

/** Is this hotspot type a "critical" type that must be shown (bypasses cooldown, gets seek-back + lock)? */
function isCriticalType(hs: HotspotEvent): boolean {
  return isPersonalType(hs) || hs.type === 'bombardment';
}

/**
 * Get the effective max zoom — capped by freeMaxZoom when using free tiles.
 */
function effectiveMaxZoom(): number {
  const vc = useVisualConfig.getState();
  const mapStyle = usePlayback.getState().mapStyle;
  return isFreeTileStyle(mapStyle)
    ? Math.min(vc.directorMaxZoom, vc.freeMaxZoom)
    : vc.directorMaxZoom;
}

/**
 * Convert a radius in metres to an appropriate zoom level.
 * For personal hotspots we zoom in tighter.
 * Reads target pixel size and zoom bounds from visualConfig.
 * When using free tiles, caps at freeMaxZoom to avoid "Map data not yet available".
 */
function radiusToZoom(radiusM: number, personal: boolean): number {
  const vc = useVisualConfig.getState();
  const targetPx = personal ? vc.personalZoomPx : vc.groupZoomPx;
  const maxZ = effectiveMaxZoom();
  const z = 20 - Math.log2(Math.max(radiusM, 20) / (targetPx * 0.075));
  return Math.max(vc.directorMinZoom, Math.min(maxZ, z));
}

/**
 * Weighted random pick from an array.
 * Weight = score^power so higher scores are favoured but not deterministic.
 * Exponent is read from visualConfig (directorScorePower).
 */
function weightedRandomPick(items: HotspotEvent[]): HotspotEvent {
  if (items.length === 1) return items[0];
  const power = useVisualConfig.getState().directorScorePower;
  const weights = items.map((h) => Math.pow(h.score, power));
  const total = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

/** Cooldown with random jitter so the same speed doesn't always hit the same moments */
function jitteredCooldown(): number {
  const vc = useVisualConfig.getState();
  const cooldownMs = vc.directorCooldown * 1000;
  return cooldownMs * (1 + (Math.random() * 2 - 1) * vc.directorJitter);
}

// ─── Hook ───────────────────────────────────────────────────────────────────

/**
 * Auto-director hook.  Flies the camera to active hotspot events, activates
 * focus mode for personal hotspots (killstreak / long_range), slows playback,
 * and provides natural variation so each viewing feels different.
 *
 * Key behaviours:
 *  - Manual follow override: if user manually follows a unit, director is fully paused
 *  - Manual-follow auto-promote: if the manually-followed unit is the focus of an
 *    active personal hotspot, apply personal-hotspot treatment (focus mode +
 *    slowdown + lock) WITHOUT seeking or touching the user's follow/selection
 *  - Personal hotspot lock: once entered, director seeks to event start and locks
 *    switching until the event's end timestamp is reached (game-time lock)
 *  - Personal hotspots ALWAYS use focus mode (dark map, dimmed background units)
 */
export function useHotspotDirector() {
  // ── Reactive values (gate effect execution) ──
  const { allHotspots: hotspots, currentTs, playing, coordMode, speed, isRecording } = usePlayback();
  const { autoMode, mode } = useDirector();
  const manualOverride = useDirector(s => s.manualOverride);
  const { masterEnabled, typeFilters } = useHotspotFilter();

  // ── Pre-compute parsed timestamps + filters ──
  const parsedHotspots = useMemo(() => {
    if (!masterEnabled) return [];
    const result: ParsedHotspot[] = [];
    for (const hs of hotspots) {
      if (!typeFilters[hs.type as keyof typeof typeFilters]) continue;
      result.push({
        hs,
        startMs: parseTs(hs.startTs),
        endMs: parseTs(hs.endTs),
        isPersonal: isPersonalType(hs),
      });
    }
    return result;
  }, [hotspots, masterEnabled, typeFilters]);

  // ── Refs (local tracking state, invisible to React) ──
  const lastHotspotIdRef = useRef<number | null>(null);
  const preTrackingIdRef = useRef<number | null>(null);
  const followingUnitRef = useRef<number | null>(null);
  const cooldownRef = useRef<number>(useVisualConfig.getState().directorCooldown * 1000);
  /** Game-time lock: while curMs < this value, switching is forbidden (personal hotspot playback) */
  const lockUntilGameMsRef = useRef<number>(0);
  /** The hotspot ID we are currently locked to */
  const lockedHotspotIdRef = useRef<number | null>(null);
  /** True while the current focus/slow/lock state was set up via manual-follow auto-promote.
   *  Used to clean up when the matched hotspot ends or the user unfollows mid-event. */
  const manualPromoteRef = useRef<boolean>(false);
  /** Track last observed speed to detect manual user speed changes */
  const prevSpeedRef = useRef<number>(usePlayback.getState().speed);

  // ── Full cleanup: exit focus + restore speed + clear follow + clear refs ──
  const fullCleanup = useCallback(() => {
    const dir = useDirector.getState();
    dir.restoreSpeed();
    dir.exitFocusMode();
    dir.setActiveHotspotId(null);
    dir.setHotspotScore(0);
    dir.setSwitchLocked(false);

    const pb = usePlayback.getState();
    // Don't touch the user's manual follow state — only clear director-initiated follow
    if (!pb.manualFollow && followingUnitRef.current !== null) {
      pb.setFollowSelectedUnit(false);
      pb.setSelectedUnitId(null);
    }
    followingUnitRef.current = null;

    lastHotspotIdRef.current = null;
    preTrackingIdRef.current = null;
    lockUntilGameMsRef.current = 0;
    lockedHotspotIdRef.current = null;
  }, []);

  // ── Speed-change detection (reacts to reactive `speed` from store) ──
  useEffect(() => {
    if (prevSpeedRef.current !== speed) {
      prevSpeedRef.current = speed;
      if (useDirector.getState().slowdown.active) return;
      if (followingUnitRef.current !== null) return;
      lastHotspotIdRef.current = null;
      preTrackingIdRef.current = null;
      cooldownRef.current = jitteredCooldown();
    }
  }, [speed]);

  // ── Main director loop ──
  useEffect(() => {
    // ── Guard: not active ──
    // Director tracking only runs in 'director' mode.
    // Switching to 'replay' clears all tracking (follow, focus, slowdown).
    // Also stand down while a clip is being recorded — the recording code
    // takes over camera state to lock onto the followed unit.
    if (!autoMode || !playing || !currentTs || mode !== 'director' || isRecording) {
      fullCleanup();
      return;
    }

    // ── Manual hotspot selection from event list ──
    // The click handler already set up store state (focus mode, camera, follow, etc.).
    // Here we just reset internal refs so old lock state doesn't interfere,
    // sync refs with the new store state, and yield this tick.
    {
      const dirSnap = useDirector.getState();
      if (dirSnap.manualOverride) {
        lockUntilGameMsRef.current = 0;
        lockedHotspotIdRef.current = null;
        preTrackingIdRef.current = null;
        // Sync refs with store state set by click handler
        lastHotspotIdRef.current = dirSnap.activeHotspotId;
        followingUnitRef.current = dirSnap.focusMode.active ? dirSnap.focusMode.focusUnitId : null;
        dirSnap.setManualOverride(false);
        return;
      }
    }

    // ── Manual follow override (with auto-promote) ──
    // If the user manually followed a unit, the director normally stays hands-off.
    // BUT: if the followed unit is the focus of a currently-active personal hotspot
    // (killstreak / long_range), auto-promote — apply the personal-hotspot treatment
    // (focus mode + slowdown + lock) without seeking or touching the user's follow state.
    const pb = usePlayback.getState();
    if (pb.manualFollow) {
      const curMsMf = parseTs(currentTs);
      const promoted = pb.selectedUnitId != null
        ? parsedHotspots.find(ph =>
            ph.isPersonal &&
            ph.hs.focusUnitId === pb.selectedUnitId &&
            curMsMf >= ph.startMs && curMsMf <= ph.endMs,
          )
        : undefined;

      const dir = useDirector.getState();

      if (promoted) {
        const hs = promoted.hs;

        // Activate focus mode (idempotent — only re-activate when target changes)
        if (!dir.focusMode.active || dir.focusMode.focusUnitId !== pb.selectedUnitId) {
          const relatedIds = (hs.units || []).filter((id) => id !== hs.focusUnitId);
          dir.activateFocusMode(hs.focusUnitId!, relatedIds, pb.mapStyle);
        }

        // Slowdown (activate once — per killstreak/long_range settings from user config)
        if (!dir.slowdown.active) {
          const baseSpeed = pb.speed;
          let slowSpeed: number;
          if (hs.type === 'long_range') {
            slowSpeed = pb.longRangeSlowSpeed > 0 ? pb.longRangeSlowSpeed : baseSpeed;
          } else {
            slowSpeed = pb.killstreakSlowDiv > 0
              ? Math.max(1, Math.round(baseSpeed / pb.killstreakSlowDiv))
              : baseSpeed;
          }
          if (slowSpeed < baseSpeed) dir.activateSlowdown(slowSpeed);
        }

        // Game-time lock until the event ends (so the camera / focus mode holds
        // through the whole sequence).  DO NOT seek — the user is already live.
        if (lockedHotspotIdRef.current !== hs.id) {
          lockUntilGameMsRef.current = promoted.endMs;
          lockedHotspotIdRef.current = hs.id;
          dir.setSwitchLocked(true);
        }

        dir.setActiveHotspotId(hs.id);
        dir.setHotspotScore(Math.min(1, hs.score / 200));
        manualPromoteRef.current = true;
        return;
      }

      // No matching personal hotspot — clean up any director-owned state
      // (including state from a prior auto-promote) without touching follow/selection.
      if (dir.slowdown.active) dir.restoreSpeed();
      if (dir.focusMode.active) dir.exitFocusMode();
      if (dir.switchLocked) dir.setSwitchLocked(false);
      if (dir.activeHotspotId !== null) dir.setActiveHotspotId(null);
      dir.setHotspotScore(0);
      followingUnitRef.current = null;
      lastHotspotIdRef.current = null;
      preTrackingIdRef.current = null;
      lockUntilGameMsRef.current = 0;
      lockedHotspotIdRef.current = null;
      manualPromoteRef.current = false;
      return;
    }

    // User just unfollowed mid-promotion? Clean up the promoted state so the main
    // director flow below can take over fresh (without seeking, without lingering lock).
    if (manualPromoteRef.current) {
      const dirCleanup = useDirector.getState();
      if (dirCleanup.slowdown.active) dirCleanup.restoreSpeed();
      if (dirCleanup.focusMode.active) dirCleanup.exitFocusMode();
      if (dirCleanup.switchLocked) dirCleanup.setSwitchLocked(false);
      dirCleanup.setActiveHotspotId(null);
      dirCleanup.setHotspotScore(0);
      lockUntilGameMsRef.current = 0;
      lockedHotspotIdRef.current = null;
      manualPromoteRef.current = false;
      // fall through to fresh director selection ↓
    }

    const curMs = parseTs(currentTs);
    const dir = useDirector.getState();

    // ═══════════════════════════════════════════════════════════════════
    //  Game-time lock check — critical hotspots (personal + bombardment)
    //  must play from start to end.  While locked, no switching allowed.
    // ═══════════════════════════════════════════════════════════════════
    if (lockUntilGameMsRef.current > 0) {
      if (curMs < lockUntilGameMsRef.current) {
        // Still within the locked hotspot — update score display and return
        const lockedPh = parsedHotspots.find(ph => ph.hs.id === lockedHotspotIdRef.current);
        if (lockedPh) {
          dir.setHotspotScore(Math.min(1, lockedPh.hs.score / 200));
          dir.setActiveHotspotId(lockedPh.hs.id);
        }
        return;
      }
      // Lock expired — clean up focus mode and fall through to fresh selection
      // Keep the expired hotspot's ID to prevent immediate re-selection
      lastHotspotIdRef.current = lockedHotspotIdRef.current;
      lockUntilGameMsRef.current = 0;
      lockedHotspotIdRef.current = null;
      dir.setSwitchLocked(false);
      dir.exitFocusMode();
      dir.restoreSpeed();
      if (followingUnitRef.current !== null) {
        pb.setFollowSelectedUnit(false);
        followingUnitRef.current = null;
      }
      pb.setSelectedUnitId(null);
      // Fall through to fresh selection ↓
    }

    // ═══════════════════════════════════════════════════════════════════
    //  Phase 1 — Pre-tracking (look ahead for upcoming personal hotspots)
    // ═══════════════════════════════════════════════════════════════════
    let preTrackTarget: HotspotEvent | null = null;
    for (const ph of parsedHotspots) {
      if (!ph.isPersonal) continue;
      const preTrackStart = ph.startMs - useVisualConfig.getState().directorPreTrack * 1000;
      if (curMs >= preTrackStart && curMs < ph.startMs) {
        if (!preTrackTarget || ph.hs.score > preTrackTarget.score) {
          preTrackTarget = ph.hs;
        }
      }
    }

    if (preTrackTarget && preTrackTarget.id !== preTrackingIdRef.current) {
      const now = Date.now();
      if (now - dir.lastSwitchTime >= cooldownRef.current) {
        preTrackingIdRef.current = preTrackTarget.id;
        followingUnitRef.current = preTrackTarget.focusUnitId!;
        pb.setSelectedUnitId(preTrackTarget.focusUnitId!);
        pb.setFollowSelectedUnit(true);
        dir.recordSwitch();
        cooldownRef.current = jitteredCooldown();
      }
    }

    // ═══════════════════════════════════════════════════════════════════
    //  Phase 2 — Collect currently-active hotspots
    // ═══════════════════════════════════════════════════════════════════
    const active: HotspotEvent[] = [];
    for (const ph of parsedHotspots) {
      if (curMs >= ph.startMs && curMs <= ph.endMs) {
        active.push(ph.hs);
      }
    }

    // ── Nothing active ──
    if (active.length === 0) {
      if (preTrackingIdRef.current !== null) return; // still pre-tracking
      fullCleanup();
      return;
    }

    // ═══════════════════════════════════════════════════════════════════
    //  Phase 3 — Focus-mode hard lock (legacy non-lock personal hotspots)
    //  If focus mode is active but no game-time lock (shouldn't normally happen
    //  after the refactor, but kept as safety net), stay locked to the personal
    //  hotspot while it's still active.
    // ═══════════════════════════════════════════════════════════════════
    if (dir.focusMode.active) {
      const lockedHs = active.find(
        (hs) => isPersonalType(hs) && hs.focusUnitId === dir.focusMode.focusUnitId,
      );
      if (lockedHs) {
        lastHotspotIdRef.current = lockedHs.id;
        dir.setActiveHotspotId(lockedHs.id);
        dir.setHotspotScore(Math.min(1, lockedHs.score / 200));
        return;
      }
      // Hotspot ended — clean exit before new selection
      dir.exitFocusMode();
      dir.restoreSpeed();
      if (followingUnitRef.current !== null) {
        pb.setFollowSelectedUnit(false);
        followingUnitRef.current = null;
      }
      lastHotspotIdRef.current = null;
      // Fall through to fresh selection ↓
    }

    // ═══════════════════════════════════════════════════════════════════
    //  Phase 4 — Select the "best" hotspot to track
    //
    //  Priority:
    //    1. Current hotspot still active & critical → stay (locked above)
    //    2. Current hotspot still active & non-critical → stay
    //    3. Any active critical hotspot → switch (always takes priority)
    //    4. Multiple non-critical → weighted random pick (adds variety)
    //
    //  "Critical" = personal (killstreak/long_range) OR bombardment
    // ═══════════════════════════════════════════════════════════════════
    const currentStillActive = lastHotspotIdRef.current !== null
      ? active.find((hs) => hs.id === lastHotspotIdRef.current)
      : null;

    const activeCritical = active.filter(isCriticalType);

    let best: HotspotEvent;
    if (currentStillActive) {
      if (activeCritical.length > 0 && !isCriticalType(currentStillActive)) {
        // A critical hotspot appeared while we're on a non-critical one → switch
        best = weightedRandomPick(activeCritical);
      } else if (activeCritical.length > 0 && isCriticalType(currentStillActive)) {
        // Already on a critical hotspot → stay
        best = currentStillActive;
      } else {
        best = currentStillActive;
      }
    } else if (activeCritical.length > 0) {
      best = weightedRandomPick(activeCritical);
    } else {
      best = weightedRandomPick(active);
    }

    // Update score display
    dir.setHotspotScore(Math.min(1, best.score / 200));
    dir.setActiveHotspotId(best.id);

    // Already tracking this exact hotspot — no switch needed
    if (best.id === lastHotspotIdRef.current) return;

    // Cooldown check — critical hotspots (personal + bombardment) BYPASS cooldown.
    const now = Date.now();
    const critical = isCriticalType(best);
    if (!critical && now - dir.lastSwitchTime < cooldownRef.current) return;

    // ═══════════════════════════════════════════════════════════════════
    //  Phase 5 — Execute the camera switch
    // ═══════════════════════════════════════════════════════════════════
    lastHotspotIdRef.current = best.id;
    preTrackingIdRef.current = null;
    cooldownRef.current = jitteredCooldown();

    const isPersonal = isPersonalType(best);
    const maxZ = effectiveMaxZoom();
    const hsZoom = best.radius > 0
      ? radiusToZoom(best.radius, isPersonal || best.type === 'bombardment')
      : Math.min(isPersonal ? 19 : 17, maxZ);

    // ── Personal hotspot (killstreak / long_range) — focus mode + game-time lock ──
    if (isPersonal) {
      const ph = parsedHotspots.find(p => p.hs.id === best.id);
      if (ph) {
        if (curMs > ph.startMs) {
          pb.seek(msToTs(ph.startMs));
        }
        // Lock until hotspot ends, or cap at focusLockDuration if enabled
        const vcLock = useVisualConfig.getState();
        lockUntilGameMsRef.current = vcLock.focusLockEnabled
          ? Math.min(ph.endMs, ph.startMs + vcLock.focusLockDuration * 1000)
          : ph.endMs;
        lockedHotspotIdRef.current = best.id;
        dir.setSwitchLocked(true);
      }

      dir.setFollowZoom(hsZoom);
      pb.setSelectedUnitId(best.focusUnitId!);
      pb.setFollowSelectedUnit(true);
      followingUnitRef.current = best.focusUnitId!;

      // Slowdown: configurable per type from user settings
      const { killstreakSlowDiv, longRangeSlowSpeed } = pb;
      const { slowdown } = dir;
      const baseSpeed = slowdown.active && slowdown.originalSpeed !== null
        ? slowdown.originalSpeed
        : pb.speed;
      let slowSpeed: number;
      if (best.type === 'long_range') {
        slowSpeed = longRangeSlowSpeed > 0 ? longRangeSlowSpeed : baseSpeed;
      } else {
        slowSpeed = killstreakSlowDiv > 0 ? Math.max(1, Math.round(baseSpeed / killstreakSlowDiv)) : baseSpeed;
      }
      if (slowSpeed < baseSpeed) {
        dir.activateSlowdown(slowSpeed);
      }

      // Activate focus mode (MapView handles raster dimming via paint properties)
      const relatedIds = (best.units || []).filter((id) => id !== best.focusUnitId);
      dir.activateFocusMode(best.focusUnitId!, relatedIds, pb.mapStyle);

      dir.recordSwitch();
      return;
    }

    // ── Bombardment — critical non-personal: seek-back + lock + fly to center ──
    if (best.type === 'bombardment') {
      const ph = parsedHotspots.find(p => p.hs.id === best.id);
      if (ph) {
        if (curMs > ph.startMs) {
          pb.seek(msToTs(ph.startMs));
        }
        const vcLock = useVisualConfig.getState();
        lockUntilGameMsRef.current = vcLock.focusLockEnabled
          ? Math.min(ph.endMs, ph.startMs + vcLock.focusLockDuration * 1000)
          : ph.endMs;
        lockedHotspotIdRef.current = best.id;
        dir.setSwitchLocked(true);
      }

      // Clear follow state — bombardment is map-centered, not unit-focused
      dir.setFollowZoom(null);
      if (followingUnitRef.current !== null) {
        pb.setFollowSelectedUnit(false);
        followingUnitRef.current = null;
      }
      pb.setSelectedUnitId(null);
      dir.exitFocusMode();

      // Slowdown for bombardment: configurable divisor
      const { bombardSlowDiv } = pb;
      const { slowdown: bombSlowdown } = dir;
      const bombBaseSpeed = bombSlowdown.active && bombSlowdown.originalSpeed !== null
        ? bombSlowdown.originalSpeed
        : pb.speed;
      const bombSlowSpeed = bombardSlowDiv > 0 ? Math.max(1, Math.round(bombBaseSpeed / bombardSlowDiv)) : bombBaseSpeed;
      if (bombSlowSpeed < bombBaseSpeed) {
        dir.activateSlowdown(bombSlowSpeed);
      }

      if (best.centerLat !== 0 || best.centerLng !== 0) {
        if (coordMode === 'wgs84') {
          dir.setTargetCamera({ lat: best.centerLat, lng: best.centerLng, zoom: hsZoom });
        } else {
          dir.setTargetCamera({ x: best.centerLng, y: best.centerLat, zoom: 8 });
        }
      }

      dir.recordSwitch();
      return;
    }

    // ── Non-critical hotspot — fly to center ──
    dir.setFollowZoom(null);
    if (followingUnitRef.current !== null) {
      pb.setFollowSelectedUnit(false);
      followingUnitRef.current = null;
    }
    pb.setSelectedUnitId(null);
    dir.restoreSpeed();
    dir.exitFocusMode();

    if (best.centerLat === 0 && best.centerLng === 0) return;

    if (coordMode === 'wgs84') {
      dir.setTargetCamera({ lat: best.centerLat, lng: best.centerLng, zoom: hsZoom });
    } else {
      dir.setTargetCamera({ x: best.centerLng, y: best.centerLat, zoom: 8 });
    }
    dir.recordSwitch();
  }, [autoMode, manualOverride, playing, currentTs, parsedHotspots, coordMode, mode, isRecording, fullCleanup]);
}
