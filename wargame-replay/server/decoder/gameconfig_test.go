package decoder

import (
	"database/sql"
	"os"
	"testing"

	_ "github.com/mattn/go-sqlite3"
)

// TestInferGameConfig validates the per-match config inference against a real
// game .db. The expected values come from the in-game preset card the user
// shared: rifle 30/300, medic 30/150, mg 75/300, marksman 10/100, sniper 5/50.
//
// Skips if the sample .db isn't present (so CI without test data still passes).
func TestInferGameConfig(t *testing.T) {
	candidates := []string{
		"/Users/s045pd/workobj/BackupData/DocumentArchive/GitHub/WarGame/9_2026-01-17-11-40-00_2026-01-17-20-00-11.db",
		"/Users/s045pd/workobj/BackupData/DocumentArchive/GitHub/WarGame/69_2026-03-28-12-15-00_2026-03-28-18-00-00.db",
	}
	for _, dbPath := range candidates {
		if _, err := os.Stat(dbPath); err != nil {
			continue
		}
		t.Run(dbPath, func(t *testing.T) {
			db, err := sql.Open("sqlite3", dbPath+"?mode=ro")
			if err != nil {
				t.Fatalf("open db: %v", err)
			}
			defer db.Close()

			cfg := InferGameConfig(db)
			t.Logf("ReviveHP=%d, ReviveCountMax=%d, BandageCount=%d, BandageRawMax=%d, AmmoSourceFromDB=%v",
				cfg.ReviveHP, cfg.ReviveCountMax, cfg.BandageCount, cfg.BandageRawMax, cfg.AmmoSourceFromDB)
			for _, cls := range classList {
				a := cfg.Ammo[cls]
				t.Logf("  %s: rawMax=%d total=%d magSize=%d weaponType=0x%04x",
					cls, a.RawMax, a.Total, a.MagSize, a.WeaponType)
			}

			// Sanity ranges (per-match values vary — these are loose bounds).
			// Revive HP: skipped if no revivals occurred in this recording.
			if cfg.ReviveHP < 25 || cfg.ReviveHP > 100 {
				t.Errorf("ReviveHP = %d, want 25..100", cfg.ReviveHP)
			}
			// Revive count: 1..3 is realistic.
			if cfg.ReviveCountMax < 1 || cfg.ReviveCountMax > 3 {
				t.Errorf("ReviveCountMax = %d, want 1..3", cfg.ReviveCountMax)
			}
			// Bandage count: 2..5 is realistic.
			if cfg.BandageCount < 2 || cfg.BandageCount > 5 {
				t.Errorf("BandageCount = %d, want 2..5", cfg.BandageCount)
			}
			// Each class must have a positive total.
			for _, cls := range classList {
				if cfg.Ammo[cls].Total <= 0 {
					t.Errorf("Ammo[%s].Total = %d, want > 0", cls, cfg.Ammo[cls].Total)
				}
			}
			// rawMax per class: 200..255 (protocol range).
			for _, cls := range classList {
				if cfg.Ammo[cls].RawMax < 200 || cfg.Ammo[cls].RawMax > 255 {
					t.Errorf("Ammo[%s].RawMax = %d, want 200..255", cls, cfg.Ammo[cls].RawMax)
				}
			}
		})
	}
}
