package decoder

import (
	"database/sql"
	"encoding/binary"
	"sort"
)

// ── Dynamic per-match game-config inference ─────────────────────────────
//
// The recording protocol stores raw byte counters for ammo / bandage / revive
// in each unit's 15-byte position entry (flags[2..4]). The backend can rebalance
// "real" magazine sizes, total carry, revive HP, etc. per match, so we infer
// what we can from the .db itself:
//
//   1. AmmoRawMax[class] — protocol byte max (from refill/revival samples).
//   2. Ammo total / magSize per class — from SrcType=64 DataType=7 config
//      blocks if present; otherwise from the standard preset.
//   3. ReviveCountMax — max(flags[4]) across player units.
//   4. ReviveHP — most common hp value after 0→X transitions.
//   5. BandageCount — protocol byte max divided by 5 (1 bandage = 5 byte).

// AmmoConfig is the per-class ammo configuration.
type AmmoConfig struct {
	RawMax     int `json:"rawMax"`               // byte max for flags[2] when full
	Total      int `json:"total"`                // true total bullets carried
	MagSize    int `json:"magSize"`              // in-game magazine size
	WeaponType int `json:"weaponType,omitempty"` // weapon ID from DT=7 block byte[2-3]
}

// GameConfig captures per-match dynamic parameters inferred from the .db.
type GameConfig struct {
	ReviveCountMax    int                   `json:"reviveCountMax"`
	ReviveHP          int                   `json:"reviveHP"`
	BandageCount      int                   `json:"bandageCount"`
	BandageRawMax     int                   `json:"bandageRawMax"`
	Ammo              map[string]AmmoConfig `json:"ammo"`
	AmmoSourceFromDB  bool                  `json:"ammoSourceFromDB"`
}

// AmmoConfigBlock is one 16-byte ammo-config entry inside the cumulative
// SrcType=64 DataType=7 blob. Only type=2 carries real ammo data.
type AmmoConfigBlock struct {
	ID         int
	Type       int
	WeaponType int // byte[2-3] LE: 0x0300=突击步枪, 0x0700=班用机枪, 0x0101=副武器
	MagSize    int // byte[6-7] LE
	Total      int // byte[8-9] LE
	Extra      int // byte[10-11] LE (medic gets 240 = medical-supply marker)
}

// Default per-class ammo preset (matches the standard in-game card).
// Used as fallback whenever a DT=7 block cannot be bound for a class.
var defaultAmmoPreset = map[string]AmmoConfig{
	"rifle":    {RawMax: 238, Total: 300, MagSize: 30},
	"medic":    {RawMax: 238, Total: 150, MagSize: 30},
	"mg":       {RawMax: 254, Total: 300, MagSize: 75},
	"marksman": {RawMax: 254, Total: 100, MagSize: 10},
	"sniper":   {RawMax: 254, Total: 50, MagSize: 5},
}

var classList = []string{"rifle", "mg", "marksman", "sniper", "medic"}

// classByID maps flags[1]&0x07 → class name.
var classByID = map[int]string{0: "rifle", 1: "mg", 2: "marksman", 3: "sniper", 4: "medic"}

// DefaultGameConfig returns the standard preset.
func DefaultGameConfig() GameConfig {
	ammo := make(map[string]AmmoConfig, len(defaultAmmoPreset))
	for k, v := range defaultAmmoPreset {
		ammo[k] = v
	}
	return GameConfig{
		ReviveCountMax:   2,
		ReviveHP:         50,
		BandageCount:     3,
		BandageRawMax:    254,
		Ammo:             ammo,
		AmmoSourceFromDB: false,
	}
}

// LoadAmmoConfigBlocks reads the longest SrcType=64 DataType=7 record and
// parses every 16-byte block. Only type=2 blocks are returned.
func LoadAmmoConfigBlocks(db *sql.DB) []AmmoConfigBlock {
	var blob []byte
	err := db.QueryRow(`
		SELECT LogData FROM record
		WHERE SrcType=64 AND DataType=7 AND LogData IS NOT NULL
		ORDER BY length(LogData) DESC LIMIT 1
	`).Scan(&blob)
	if err != nil || len(blob) < 16 {
		return nil
	}

	const blockLen = 16
	var blocks []AmmoConfigBlock
	for off := 0; off+blockLen <= len(blob); off += blockLen {
		if blob[off+1] != 2 {
			continue
		}
		blocks = append(blocks, AmmoConfigBlock{
			ID:         int(blob[off]),
			Type:       int(blob[off+1]),
			WeaponType: int(binary.LittleEndian.Uint16(blob[off+2 : off+4])),
			MagSize:    int(binary.LittleEndian.Uint16(blob[off+6 : off+8])),
			Total:      int(binary.LittleEndian.Uint16(blob[off+8 : off+10])),
			Extra:      int(binary.LittleEndian.Uint16(blob[off+10 : off+12])),
		})
	}
	return blocks
}

// scanStats accumulates per-class samples for ammo, bandage, and revival inference.
type scanStats struct {
	postRefillAmmo  map[string][]int
	aliveAmmoMax    map[string]int
	bandageValues   map[string]map[int]struct{}
	reviveMax       int
	reviveHPSamples []int
}

func newScanStats() *scanStats {
	s := &scanStats{
		postRefillAmmo: map[string][]int{},
		aliveAmmoMax:   map[string]int{},
		bandageValues:  map[string]map[int]struct{}{},
	}
	for _, c := range classList {
		s.bandageValues[c] = map[int]struct{}{}
	}
	return s
}

// scanPositionFrames walks every SrcType=1 DataType=1 record and gathers stats
// from player units (ID < 700).
func scanPositionFrames(db *sql.DB) *scanStats {
	stats := newScanStats()
	rows, err := db.Query(`
		SELECT LogData FROM record
		WHERE SrcType=1 AND DataType=1 AND LogData IS NOT NULL
		ORDER BY LogTime
	`)
	if err != nil {
		return stats
	}
	defer rows.Close()

	// Track previous (hp, ammo, rev) per unit for jump detection.
	type prev struct{ hp, ammo, rev int }
	prevState := map[uint16]prev{}

	for rows.Next() {
		var blob []byte
		if err := rows.Scan(&blob); err != nil || len(blob) < 15 {
			continue
		}
		n := len(blob) / 15
		for i := 0; i < n; i++ {
			off := i * 15
			uid := binary.LittleEndian.Uint16(blob[off : off+2])
			if uid >= 700 {
				continue // skip non-player entities
			}
			hp := int(blob[off+10])
			clsID := int(blob[off+11]) & 0x07
			cls, ok := classByID[clsID]
			if !ok {
				continue
			}
			ammo := int(blob[off+12])
			bandage := int(blob[off+13])
			rev := int(blob[off+14])

			prevVal, hadPrev := prevState[uid]
			prevState[uid] = prev{hp: hp, ammo: ammo, rev: rev}

			if hp <= 0 {
				continue // only alive samples are reliable
			}

			if ammo > stats.aliveAmmoMax[cls] {
				stats.aliveAmmoMax[cls] = ammo
			}
			if hadPrev && prevVal.hp > 0 && ammo-prevVal.ammo >= 50 {
				stats.postRefillAmmo[cls] = append(stats.postRefillAmmo[cls], ammo)
			}
			// Revive HP detection: revival burns a token (rev decreases by 1)
			// and the new hp value is the "revive HP" config. This filters out
			// fresh-respawn-at-100 (which doesn't burn a token).
			if hadPrev && prevVal.rev > 0 && rev == prevVal.rev-1 && hp > 0 && hp < 100 {
				stats.reviveHPSamples = append(stats.reviveHPSamples, hp)
			}
			stats.bandageValues[cls][bandage] = struct{}{}
			if rev <= 3 && rev > stats.reviveMax {
				stats.reviveMax = rev
			}
		}
	}
	return stats
}

// modeInt returns the most common value in arr, or fallback if empty.
func modeInt(arr []int, fallback int) int {
	if len(arr) == 0 {
		return fallback
	}
	counts := map[int]int{}
	bestN, best := 0, arr[0]
	for _, v := range arr {
		counts[v]++
		if counts[v] > bestN {
			bestN = counts[v]
			best = v
		}
	}
	return best
}

// inferBandageCount derives bandage tier count from the set of distinct
// flags[3] values observed (non-medic). Tier step is 5 byte; rawMax=254/255.
// Falls back to 3 (standard preset) when the dataset is too sparse to infer.
func inferBandageCount(values map[int]struct{}) (count, rawMax int) {
	// Filter to typical range [200, 255] — sub-200 entries are death snapshots.
	var high []int
	for v := range values {
		if v >= 200 && v <= 255 {
			high = append(high, v)
		}
	}
	if len(high) == 0 {
		return 3, 254
	}
	sort.Sort(sort.Reverse(sort.IntSlice(high)))
	rawMax = high[0]
	// Skip the 255 sentinel (medic-style "infinite") when computing tiers —
	// non-medic full is 254. If both 254 and 255 are present, anchor on 254.
	anchor := rawMax
	if rawMax == 255 {
		for _, v := range high {
			if v == 254 {
				anchor = 254
				break
			}
		}
	}
	expected := anchor
	for _, v := range high {
		if v > anchor { // skip 255 if we anchored on 254
			continue
		}
		if abs(v-expected) <= 1 {
			count++
			expected -= 5
		} else if v < expected-1 {
			break
		}
	}
	// count includes the "full" state; subtract 1 for usable bandages.
	count--
	// If the observed range is too narrow (< 3 distinct tiers), fall back to
	// the standard preset of 3 — this happens in quiet matches where bandages
	// were never used to depletion.
	if count < 3 {
		count = 3
	}
	return count, anchor
}

func abs(x int) int {
	if x < 0 {
		return -x
	}
	return x
}

// inferAmmoRawMax prefers post-refill mode → falls back to alive-frame max.
func inferAmmoRawMax(stats *scanStats, cls string) int {
	refills := stats.postRefillAmmo[cls]
	if len(refills) >= 3 {
		return modeInt(refills, 0)
	}
	if stats.aliveAmmoMax[cls] > 0 {
		return stats.aliveAmmoMax[cls]
	}
	return defaultAmmoPreset[cls].RawMax
}

// bindAmmoBlocks maps DT=7 ammo blocks to class names via a heuristic on
// weapon type / magazine size / extra marker.
func bindAmmoBlocks(blocks []AmmoConfigBlock, rawMax map[string]int) (map[string]AmmoConfig, bool) {
	if len(blocks) == 0 {
		return nil, false
	}

	// Group blocks by weaponType; skip empty-slot entries (total == 0).
	byWeapon := map[int][]AmmoConfigBlock{}
	for _, b := range blocks {
		if b.Total == 0 {
			continue
		}
		byWeapon[b.WeaponType] = append(byWeapon[b.WeaponType], b)
	}

	out := map[string]AmmoConfig{}
	for wt, list := range byWeapon {
		sort.Slice(list, func(i, j int) bool { return list[i].Total < list[j].Total })
		switch wt {
		case 0x0300:
			// 突击步枪 family: rifle, medic, sniper (5-round variant)
			for _, b := range list {
				if b.MagSize == 5 {
					out["sniper"] = AmmoConfig{RawMax: rawMax["sniper"], Total: b.Total, MagSize: b.MagSize, WeaponType: wt}
				}
			}
			assaults := []AmmoConfigBlock{}
			for _, b := range list {
				if b.MagSize == 30 {
					assaults = append(assaults, b)
				}
			}
			if len(assaults) == 1 {
				b := assaults[0]
				if b.Extra == 240 {
					out["medic"] = AmmoConfig{RawMax: rawMax["medic"], Total: b.Total, MagSize: b.MagSize, WeaponType: wt}
				} else {
					out["rifle"] = AmmoConfig{RawMax: rawMax["rifle"], Total: b.Total, MagSize: b.MagSize, WeaponType: wt}
				}
			} else if len(assaults) >= 2 {
				// smaller total = medic, larger = rifle
				out["medic"] = AmmoConfig{RawMax: rawMax["medic"], Total: assaults[0].Total, MagSize: assaults[0].MagSize, WeaponType: wt}
				last := assaults[len(assaults)-1]
				out["rifle"] = AmmoConfig{RawMax: rawMax["rifle"], Total: last.Total, MagSize: last.MagSize, WeaponType: wt}
			}
		case 0x0700:
			// 班用机枪 — mg (mag=75) or marksman (mag=10-15)
			for _, b := range list {
				if b.MagSize >= 50 {
					out["mg"] = AmmoConfig{RawMax: rawMax["mg"], Total: b.Total, MagSize: b.MagSize, WeaponType: wt}
				} else {
					out["marksman"] = AmmoConfig{RawMax: rawMax["marksman"], Total: b.Total, MagSize: b.MagSize, WeaponType: wt}
				}
			}
		}
	}

	if len(out) == 0 {
		return nil, false
	}

	// Fill any unbound class with the preset (using inferred rawMax).
	result := make(map[string]AmmoConfig, len(classList))
	for _, c := range classList {
		if v, ok := out[c]; ok {
			result[c] = v
		} else {
			preset := defaultAmmoPreset[c]
			preset.RawMax = rawMax[c]
			result[c] = preset
		}
	}
	return result, true
}

// InferGameConfig scans the db and produces a per-match GameConfig.
// Falls back to standard preset for any field that can't be inferred.
func InferGameConfig(db *sql.DB) GameConfig {
	stats := scanPositionFrames(db)
	blocks := LoadAmmoConfigBlocks(db)

	rawMax := map[string]int{}
	for _, c := range classList {
		rawMax[c] = inferAmmoRawMax(stats, c)
	}

	ammo, fromDB := bindAmmoBlocks(blocks, rawMax)
	if !fromDB {
		ammo = make(map[string]AmmoConfig, len(classList))
		for _, c := range classList {
			preset := defaultAmmoPreset[c]
			preset.RawMax = rawMax[c]
			ammo[c] = preset
		}
	}

	// Bandage from union of non-medic class values.
	allBandage := map[int]struct{}{}
	for _, c := range classList {
		if c == "medic" {
			continue
		}
		for v := range stats.bandageValues[c] {
			allBandage[v] = struct{}{}
		}
	}
	bCount, bMax := inferBandageCount(allBandage)

	cfg := DefaultGameConfig()
	if stats.reviveMax > 0 {
		cfg.ReviveCountMax = stats.reviveMax
	}
	if len(stats.reviveHPSamples) >= 3 {
		cfg.ReviveHP = modeInt(stats.reviveHPSamples, cfg.ReviveHP)
	}
	cfg.BandageCount = bCount
	cfg.BandageRawMax = bMax
	cfg.Ammo = ammo
	cfg.AmmoSourceFromDB = fromDB

	return cfg
}
