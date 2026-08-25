// ── Per-match dynamic game-config (display side) ─────────────────────────
//
// The Go backend infers this from the .db file and ships it inside GameMeta.
// The frontend only needs the type + the rendering helpers (ammoInfo,
// bandageCount). See server/decoder/gameconfig.go for the inference logic.

import type { UnitClass } from './api';

export interface AmmoConfig {
  /** byte max for flags[2] when the magazine is fully loaded (protocol value). */
  rawMax: number;
  /** true total bullets the player sees in-game (e.g. rifle = 300). */
  total: number;
  /** in-game magazine size (e.g. rifle = 30). */
  magSize: number;
  /** weapon ID from DT=7 block byte[2-3], if known. */
  weaponType?: number;
}

export interface GameConfig {
  /** max queue-revive tokens per player (ceiling of flags[4]). */
  reviveCountMax: number;
  /** HP value granted on revive (most common hp after 0→X transitions). */
  reviveHP: number;
  /** number of bandages per non-medic player. */
  bandageCount: number;
  /** flags[3] value when bandage stock is full (non-medic). */
  bandageRawMax: number;
  /** per-class ammo configuration. */
  ammo: Record<UnitClass, AmmoConfig>;
  /** true when ammo.total/magSize came from a DT=7 config block (vs preset fallback). */
  ammoSourceFromDB: boolean;
}

// Standard preset (matches the in-game preset card) used as fallback when
// the backend cannot infer or send a config.
const DEFAULT_AMMO: Record<UnitClass, AmmoConfig> = {
  rifle:    { rawMax: 238, total: 300, magSize: 30 },
  medic:    { rawMax: 238, total: 150, magSize: 30 },
  mg:       { rawMax: 254, total: 300, magSize: 75 },
  marksman: { rawMax: 254, total: 100, magSize: 10 },
  sniper:   { rawMax: 254, total:  50, magSize:  5 },
};

const DEFAULT_CONFIG: GameConfig = {
  reviveCountMax: 2,
  reviveHP: 50,
  bandageCount: 3,
  bandageRawMax: 254,
  ammo: DEFAULT_AMMO,
  ammoSourceFromDB: false,
};

export function defaultGameConfig(): GameConfig {
  return {
    ...DEFAULT_CONFIG,
    ammo: { ...DEFAULT_AMMO },
  };
}

export interface AmmoInfo {
  bullets: number;
  total: number;
  magSize: number;
  percent: number;
}

/**
 * Convert the raw flags[2] byte into a real bullet count.
 *
 * Every shot decrements `raw` by 1 (1:1 byte ↔ bullet). When the weapon's
 * total carry is smaller than the byte's max value (sniper: total 50 vs
 * rawMax 254), the byte starts at `rawMax` and is "empty" at `rawMax - total`.
 * The previous linear-scale code rounded the result and caused the sniper UI
 * to appear stuck at 49/50 (one bullet fired, but `round(253/254 × 50) = 50`).
 *
 * When `total > rawMax` (rifle: 300 vs 238), bullets are capped at `total`
 * so the bar still shows a 0..total range, even if it tops out at `rawMax`.
 */
export function ammoInfo(raw: number, cls: UnitClass, cfg: GameConfig): AmmoInfo {
  const c = cfg.ammo[cls];
  const emptyByte = Math.max(0, c.rawMax - c.total);
  const bullets = Math.max(0, Math.min(c.total, raw - emptyByte));
  return {
    bullets,
    total: c.total,
    magSize: c.magSize,
    percent: c.total > 0 ? Math.round((bullets / c.total) * 100) : 0,
  };
}

/**
 * Convert flags[3] raw byte into a bandage count.
 * Returns -1 for medic (infinite — uses 600HP medical supply, byte = 255 sentinel).
 */
export function bandageCount(raw: number, cls: UnitClass, cfg: GameConfig): number {
  if (cls === 'medic') return -1;
  if (raw <= 0) return 0;
  const used = Math.floor((cfg.bandageRawMax - raw) / 5);
  return Math.max(0, Math.min(cfg.bandageCount, cfg.bandageCount - used));
}
