package webaccess

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// ErrSiteBudgetExceeded indicates the per-site task or daily page budget for
// logged-in local browsing has been exhausted.
var ErrSiteBudgetExceeded = errors.New("per-site logged-in browsing page budget exceeded")

// SiteBudgetConfig centralizes per-site logged-in browsing limits so they can
// be tuned from a single configuration struct.
type SiteBudgetConfig struct {
	MaxPagesPerTask int
	MaxPagesPerDay  int
}

// DefaultSiteBudgetConfig returns the default per-site logged-in browsing
// limits (50 pages per task, 300 pages per day).
func DefaultSiteBudgetConfig() SiteBudgetConfig {
	return SiteBudgetConfig{
		MaxPagesPerTask: 50,
		MaxPagesPerDay:  300,
	}
}

func (c SiteBudgetConfig) normalized() SiteBudgetConfig {
	def := DefaultSiteBudgetConfig()
	if c.MaxPagesPerTask <= 0 {
		c.MaxPagesPerTask = def.MaxPagesPerTask
	}
	if c.MaxPagesPerDay <= 0 {
		c.MaxPagesPerDay = def.MaxPagesPerDay
	}
	return c
}

type dailyBudgetFile struct {
	Day    string         `json:"day"`
	Counts map[string]int `json:"counts"`
}

// SiteBudgetTracker enforces per-site task (in-memory) and daily (persisted
// 0600 JSON) page budgets for CH4 logged-in local browser reads.
type SiteBudgetTracker struct {
	mu       sync.Mutex
	cfg      SiteBudgetConfig
	filePath string
	nowFn    func() time.Time
	taskUsed map[string]int
	dayState dailyBudgetFile
}

// NewSiteBudgetTracker builds a per-site budget tracker. When stateDir is
// non-empty, daily counters persist in <stateDir>/runtime/web-site-budgets.json.
func NewSiteBudgetTracker(stateDir string, cfg SiteBudgetConfig, nowFn func() time.Time) *SiteBudgetTracker {
	if nowFn == nil {
		nowFn = time.Now
	}
	filePath := ""
	if strings.TrimSpace(stateDir) != "" {
		filePath = filepath.Join(stateDir, "runtime", "web-site-budgets.json")
	}
	return &SiteBudgetTracker{
		cfg:      cfg.normalized(),
		filePath: filePath,
		nowFn:    nowFn,
		taskUsed: map[string]int{},
	}
}

// Config returns the active centralized budget limits.
func (t *SiteBudgetTracker) Config() SiteBudgetConfig {
	return t.cfg
}

// Check verifies that (agentID, taskKey, siteDomain) has remaining task and
// daily budget without consuming a page.
func (t *SiteBudgetTracker) Check(agentID, taskKey, siteDomain string) (int, int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.nowFn()
	day := t.loadDayLocked(now)
	tk := taskBudgetKey(agentID, taskKey, siteDomain)
	dk := dailyBudgetKey(agentID, siteDomain)
	tu := t.taskUsed[tk]
	du := day.Counts[dk]
	if tu >= t.cfg.MaxPagesPerTask {
		return tu, du, fmt.Errorf("%w: %s reached %d/%d pages for this task", ErrSiteBudgetExceeded, siteDomain, tu, t.cfg.MaxPagesPerTask)
	}
	if du >= t.cfg.MaxPagesPerDay {
		return tu, du, fmt.Errorf("%w: %s reached %d/%d pages today", ErrSiteBudgetExceeded, siteDomain, du, t.cfg.MaxPagesPerDay)
	}
	return tu, du, nil
}

// Consume atomically checks and increments the task and daily counters for one
// successfully read page on siteDomain.
func (t *SiteBudgetTracker) Consume(agentID, taskKey, siteDomain string) (int, int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.nowFn()
	day := t.loadDayLocked(now)
	tk := taskBudgetKey(agentID, taskKey, siteDomain)
	dk := dailyBudgetKey(agentID, siteDomain)
	tu := t.taskUsed[tk]
	du := day.Counts[dk]
	if tu >= t.cfg.MaxPagesPerTask {
		return tu, du, fmt.Errorf("%w: %s reached %d/%d pages for this task", ErrSiteBudgetExceeded, siteDomain, tu, t.cfg.MaxPagesPerTask)
	}
	if du >= t.cfg.MaxPagesPerDay {
		return tu, du, fmt.Errorf("%w: %s reached %d/%d pages today", ErrSiteBudgetExceeded, siteDomain, du, t.cfg.MaxPagesPerDay)
	}
	tu++
	du++
	t.taskUsed[tk] = tu
	day.Counts[dk] = du
	t.dayState = day
	if err := t.saveDayLocked(day); err != nil {
		// Roll back in-memory count if persistence fails.
		t.taskUsed[tk] = tu - 1
		day.Counts[dk] = du - 1
		t.dayState = day
		return tu - 1, du - 1, fmt.Errorf("persist web site budget: %w", err)
	}
	return tu, du, nil
}

func (t *SiteBudgetTracker) loadDayLocked(now time.Time) dailyBudgetFile {
	today := now.Format(time.DateOnly)
	if t.filePath != "" {
		var disk dailyBudgetFile
		if data, err := privatefs.ReadFile(t.filePath, 256*1024); err == nil {
			if json.Unmarshal(data, &disk) == nil && disk.Day == today {
				if disk.Counts == nil {
					disk.Counts = map[string]int{}
				}
				t.dayState = disk
				return disk
			}
		}
	}
	if t.dayState.Day == today && t.dayState.Counts != nil {
		return t.dayState
	}
	fresh := dailyBudgetFile{Day: today, Counts: map[string]int{}}
	t.dayState = fresh
	return fresh
}

func (t *SiteBudgetTracker) saveDayLocked(day dailyBudgetFile) error {
	if t.filePath == "" {
		return nil
	}
	if err := privatefs.EnsureDir(filepath.Dir(t.filePath)); err != nil {
		return err
	}
	encoded, err := json.Marshal(day)
	if err != nil {
		return err
	}
	return privatefs.WriteFile(t.filePath, encoded, false)
}

func taskBudgetKey(agentID, taskKey, siteDomain string) string {
	return strings.TrimSpace(agentID) + "\x00" + strings.TrimSpace(taskKey) + "\x00" + strings.ToLower(strings.TrimSpace(siteDomain))
}

func dailyBudgetKey(agentID, siteDomain string) string {
	return strings.TrimSpace(agentID) + "\x00" + strings.ToLower(strings.TrimSpace(siteDomain))
}
