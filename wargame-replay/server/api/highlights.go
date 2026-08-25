package api

import (
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
	"wargame-replay/server/game"

	"github.com/gin-gonic/gin"
)

// Highlight is an auto-generated clip derived from a player's combat events.
type Highlight struct {
	StartTs string   `json:"startTs"`
	EndTs   string   `json:"endTs"`
	Title   string   `json:"title"`
	Score   float64  `json:"score"`
	Events  []string `json:"events"` // summary of events in this highlight
	Tags    []string `json:"tags"`
}

// Event weights for scoring (Outplayed-style).
var roleWeight = map[string]float64{
	"kill":     10.0,
	"hit":      2.0,
	"killed":   5.0,
	"hit_recv": 1.0,
}

const (
	preRollSec  = 8  // seconds before first event
	postRollSec = 5  // seconds after last event
	mergeGapSec = 15 // merge highlights closer than this
)

// AutoHighlights handles GET /api/games/:id/clips/auto?unit=<id>&types=<csv>
// Generates highlight clips from a unit's personal combat events.
func (h *Handler) AutoHighlights(c *gin.Context) {
	unitStr := c.Query("unit")
	if unitStr == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "unit parameter required"})
		return
	}
	unitID, err := strconv.Atoi(unitStr)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid unit id"})
		return
	}

	svc, err := h.GetService(c.Param("id"))
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": err.Error()})
		return
	}

	// Parse optional type filter (csv of: kill, hit, killed, hit_recv)
	typeFilter := parseTypeFilter(c.Query("types"))

	events := svc.UnitEvents(unitID)
	if len(events) == 0 {
		c.JSON(http.StatusOK, []Highlight{})
		return
	}

	// Filter by requested types
	filtered := filterEvents(events, typeFilter)
	if len(filtered) == 0 {
		c.JSON(http.StatusOK, []Highlight{})
		return
	}

	highlights := buildHighlights(filtered)

	// Sort by score descending
	sort.Slice(highlights, func(i, j int) bool {
		return highlights[i].Score > highlights[j].Score
	})

	c.JSON(http.StatusOK, highlights)
}

func parseTypeFilter(csv string) map[string]bool {
	if csv == "" {
		return map[string]bool{"kill": true, "hit": true, "killed": true, "hit_recv": true}
	}
	m := make(map[string]bool)
	for _, t := range strings.Split(csv, ",") {
		t = strings.TrimSpace(t)
		// Accept both "p_kill" (frontend format) and "kill" (backend format)
		t = strings.TrimPrefix(t, "p_")
		if t != "" {
			m[t] = true
		}
	}
	return m
}

func filterEvents(events []game.UnitEvent, types map[string]bool) []game.UnitEvent {
	var result []game.UnitEvent
	for _, ev := range events {
		if types[ev.Role] {
			result = append(result, ev)
		}
	}
	return result
}

// buildHighlights clusters nearby events into highlight clips with scoring.
// Algorithm (Outplayed-inspired):
//  1. Walk events chronologically
//  2. Start a new cluster when gap from previous event > mergeGapSec
//  3. Each cluster becomes a highlight with pre-roll/post-roll padding
//  4. Score = sum of event weights, with multi-kill bonus
func buildHighlights(events []game.UnitEvent) []Highlight {
	if len(events) == 0 {
		return nil
	}

	type cluster struct {
		events []game.UnitEvent
	}

	// Cluster events by temporal proximity
	var clusters []cluster
	cur := cluster{events: []game.UnitEvent{events[0]}}

	for i := 1; i < len(events); i++ {
		prevT := parseTimestamp(cur.events[len(cur.events)-1].Ts)
		curT := parseTimestamp(events[i].Ts)
		gap := curT.Sub(prevT).Seconds()

		if gap > mergeGapSec {
			clusters = append(clusters, cur)
			cur = cluster{events: []game.UnitEvent{events[i]}}
		} else {
			cur.events = append(cur.events, events[i])
		}
	}
	clusters = append(clusters, cur)

	// Convert clusters to highlights
	var highlights []Highlight
	for _, cl := range clusters {
		first := cl.events[0]
		last := cl.events[len(cl.events)-1]

		startT := parseTimestamp(first.Ts).Add(-time.Duration(preRollSec) * time.Second)
		endT := parseTimestamp(last.Ts).Add(time.Duration(postRollSec) * time.Second)

		// Score + event summaries
		var score float64
		kills := 0
		var summaries []string
		tagSet := make(map[string]bool)

		for _, ev := range cl.events {
			w := roleWeight[ev.Role]
			score += w
			tagSet[ev.Role] = true

			if ev.Role == "kill" {
				kills++
			}

			summary := ev.Role + ": "
			if ev.Role == "kill" || ev.Role == "hit" {
				summary += ev.DstName
			} else {
				summary += ev.SrcName
			}
			summaries = append(summaries, summary)
		}

		// Multi-kill bonus: 2-kill=1.5x, 3-kill=2x, 4+=3x
		if kills >= 4 {
			score *= 3.0
		} else if kills >= 3 {
			score *= 2.0
		} else if kills >= 2 {
			score *= 1.5
		}

		title := buildTitle(cl.events, kills)

		var tags []string
		for t := range tagSet {
			tags = append(tags, t)
		}
		sort.Strings(tags)

		highlights = append(highlights, Highlight{
			StartTs: formatTimestamp(startT),
			EndTs:   formatTimestamp(endT),
			Title:   title,
			Score:   score,
			Events:  summaries,
			Tags:    tags,
		})
	}

	return highlights
}

func buildTitle(events []game.UnitEvent, kills int) string {
	if kills >= 4 {
		return "Quad Kill"
	}
	if kills >= 3 {
		return "Triple Kill"
	}
	if kills >= 2 {
		return "Double Kill"
	}
	if kills == 1 {
		for _, ev := range events {
			if ev.Role == "kill" {
				return "Kill: " + ev.DstName
			}
		}
	}
	// No kills — describe the dominant event type
	for _, ev := range events {
		if ev.Role == "killed" {
			return "KIA by " + ev.SrcName
		}
	}
	if len(events) > 0 {
		return "Combat (" + strconv.Itoa(len(events)) + " events)"
	}
	return "Highlight"
}

func parseTimestamp(ts string) time.Time {
	t, err := time.Parse("2006-01-02 15:04:05", ts)
	if err != nil {
		return time.Time{}
	}
	return t
}

func formatTimestamp(t time.Time) string {
	return t.Format("2006-01-02 15:04:05")
}
