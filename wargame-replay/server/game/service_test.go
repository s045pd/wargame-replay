package game

import (
	"os"
	"testing"
)

const testDBPath = "../../../9_2026-01-17-11-40-00_2026-01-17-20-00-11.db"

func TestLoadGame(t *testing.T) {
	if _, err := os.Stat(testDBPath); err != nil {
		t.Skip("test db not found:", testDBPath)
	}
	svc, err := LoadGame(testDBPath)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	meta := svc.Meta()
	if meta.CoordMode == "" {
		t.Error("expected coordMode")
	}
	if len(meta.Players) == 0 {
		t.Error("expected players")
	}
	t.Logf("CoordMode: %s, Players: %d, TimeRange: %s to %s",
		meta.CoordMode, len(meta.Players), meta.StartTime, meta.EndTime)

	// Test frame query
	frame, err := svc.GetFrame("2026-01-17 12:00:00")
	if err != nil {
		t.Fatal(err)
	}
	if len(frame.Units) == 0 {
		t.Error("expected units in frame")
	}
	t.Logf("Frame at 12:00: %d units", len(frame.Units))
}

func TestEventIsRecent(t *testing.T) {
	cases := []struct {
		name    string
		eventTs string
		frameTs string
		want    bool
	}{
		{"same time", "2026-03-28 12:00:00", "2026-03-28 12:00:00", true},
		{"5s before", "2026-03-28 12:00:00", "2026-03-28 12:00:05", true},
		{"10s before (boundary)", "2026-03-28 12:00:00", "2026-03-28 12:00:10", true},
		{"11s before (stale)", "2026-03-28 12:00:00", "2026-03-28 12:00:11", false},
		{"5 min before (stale)", "2026-03-28 12:00:00", "2026-03-28 12:05:00", false},
		{"event in future (defensive)", "2026-03-28 12:00:10", "2026-03-28 12:00:00", true},
		{"bad event ts", "garbage", "2026-03-28 12:00:00", false},
		{"bad frame ts", "2026-03-28 12:00:00", "garbage", false},
	}
	for _, c := range cases {
		got := eventIsRecent(c.eventTs, c.frameTs)
		if got != c.want {
			t.Errorf("%s: eventIsRecent(%q, %q) = %v, want %v",
				c.name, c.eventTs, c.frameTs, got, c.want)
		}
	}
}
