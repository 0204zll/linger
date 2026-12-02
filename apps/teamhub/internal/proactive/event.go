package proactive

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Event is one outside change that may deserve a reminder: a meeting about to
// start, a new mail, a flight status. Connectors hand events in through
// EnqueueEventTx; nothing is stored besides the job and the day's records.
type Event struct {
	Grant        *reminder.GrantReference `json:"grant,omitempty"`
	TenantID     string                   `json:"tenant_id"`
	OwnerActorID string                   `json:"owner_actor_id"`
	// Source and ExternalID name the thing in its own system, e.g. gmail and a
	// thread ID. State is its current status (a delay length, a gate): a new
	// state is judged again the same day, a repeated one is not.
	Source     string     `json:"source"`
	ExternalID string     `json:"external_id"`
	State      string     `json:"state,omitempty"`
	Kind       string     `json:"kind"`
	Summary    string     `json:"summary"`
	OccursAt   *time.Time `json:"occurs_at,omitempty"`
	AllDay     bool       `json:"all_day,omitempty"`
	// Urgent events (a cancellation, a boarding call) pass quiet hours.
	Urgent bool `json:"urgent,omitempty"`
}

const (
	maxEventSummaryRunes = 12000
	eventMaxAttempts     = 8
)

// ErrInvalidEvent means an event lacks what is needed to judge it.
var ErrInvalidEvent = errors.New("proactive event is invalid")

func (e Event) validate() error {
	for _, value := range []string{e.TenantID, e.OwnerActorID, e.Source, e.ExternalID, e.Kind, e.Summary} {
		if strings.TrimSpace(value) == "" {
			return ErrInvalidEvent
		}
	}
	if utf8.RuneCountInString(e.Summary) > maxEventSummaryRunes {
		return ErrInvalidEvent
	}
	return nil
}

// EventArgs carries one event through River.
type EventArgs struct {
	Event Event `json:"event"`
}

func (EventArgs) Kind() string { return "proactive.event" }

func (EventArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: jobs.QueueDefault, MaxAttempts: eventMaxAttempts, UniqueOpts: jobs.UniqueUnfinished}
}

// EnqueueEventTx queues an event in the caller's transaction.
func EnqueueEventTx(ctx context.Context, tx pgx.Tx, event Event) error {
	if err := event.validate(); err != nil {
		return err
	}
	if event.Grant == nil {
		return reminder.ErrGrantRevoked
	}
	return jobs.InsertTx(ctx, tx, EventArgs{Event: event}, nil)
}

// AddEventWorker registers the event worker.
func AddEventWorker(workers *river.Workers, service *Service, logger *slog.Logger) {
	river.AddWorker(workers, &eventWorker{service: service, logger: logger})
}

type eventWorker struct {
	river.WorkerDefaults[EventArgs]
	service *Service
	logger  *slog.Logger
}

// Give a rolling Agent restart time to recover. Eight attempts span at least
// 22 minutes rather than exhausting the event in seconds.
func (w *eventWorker) NextRetry(job *river.Job[EventArgs]) time.Time {
	delay := 30 * time.Second * time.Duration(1<<min(max(job.Attempt-1, 0), 4))
	return time.Now().Add(min(delay, 5*time.Minute))
}

func (w *eventWorker) Work(ctx context.Context, job *river.Job[EventArgs]) error {
	outcome, err := w.service.HandleEvent(ctx, job.Args.Event)
	if err != nil {
		return err
	}
	w.logger.InfoContext(ctx, "proactive event handled",
		"job_id", job.ID, "attempt", job.Attempt, "event_id", job.Args.Event.ExternalID,
		"tenant_id", job.Args.Event.TenantID, "owner_actor_id", job.Args.Event.OwnerActorID,
		"source", job.Args.Event.Source, "kind", job.Args.Event.Kind, "skipped", outcome.Skipped)
	return nil
}

// ErrNoJudge means no proactive event rules source is configured, so events
// cannot be handed to AnotherMe.
var ErrNoJudge = errors.New("proactive event judge is unavailable")

// HandleEvent wakes the Human's AnotherMe with one new event and the rules it
// judges it by: remind them, record or update a Tracking Item without
// replying, or stay silent. An event queued while an earlier event's wake still
// waits out reminder.EventSettle shares its Run. Quiet hours leave a
// non-urgent event only tracking.
func (s *Service) HandleEvent(ctx context.Context, event Event) (Outcome, error) {
	if err := event.validate(); err != nil {
		return Outcome{}, err
	}
	owner := Owner{TenantID: event.TenantID, ActorID: event.OwnerActorID}
	now := s.now()
	candidate := Candidate{
		Source: "event", Kind: event.Kind, Content: strings.TrimSpace(event.Summary), DueAt: event.OccursAt,
		SourceKey: SourceKey("event", event.Source+"\x00"+event.ExternalID+"\x00"+event.State, Day(now)),
	}
	queries := store.New(s.pool)
	if err := event.Grant.Check(ctx, queries); errors.Is(err, reminder.ErrGrantRevoked) {
		return Outcome{Candidate: candidate, Skipped: "authorization_revoked"}, nil
	} else if err != nil {
		return Outcome{}, err
	}
	if s.judge == nil {
		return Outcome{}, ErrNoJudge
	}
	// The account label lets the Agent tell the Human which mailbox; the
	// connection ID still selects it when the connection has none.
	accountLabel, err := queries.GetExternalConnectionIdentityLabel(ctx, event.Grant.ConnectionID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return Outcome{}, err
	}
	seen, err := queries.HasProactiveSignalForSource(ctx, store.HasProactiveSignalForSourceParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID, Source: candidate.Source, SourceKey: candidate.SourceKey,
	})
	if err != nil {
		return Outcome{}, err
	}
	if seen {
		return Outcome{Candidate: candidate, Skipped: "already_judged"}, nil
	}
	items, err := queries.ListProactiveTrackingItems(ctx, store.ListProactiveTrackingItemsParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID,
	})
	if err != nil {
		return Outcome{}, err
	}
	guideline, err := s.guideline(ctx, owner)
	if err != nil {
		return Outcome{}, err
	}
	request := EventJudgeRequest{Specific: guideline.Specific, OpenItems: []OpenItem{}}
	if request.Specific == nil {
		request.Specific = []string{}
	}
	for _, item := range items {
		open := OpenItem{ID: item.ID, Kind: item.Kind, Content: item.Content}
		if item.DueAt.Valid {
			due := item.DueAt.Time
			open.DueAt = &due
		}
		request.OpenItems = append(request.OpenItems, open)
	}
	instructions, err := s.judge(ctx, request)
	if err != nil {
		return Outcome{}, err
	}
	outcome := Outcome{Candidate: candidate}
	deliverAt, urgent, gated := eventQuietGate(event, now)
	// Quiet hours leave a non-urgent event only tracking and defer its wake
	// until morning so overnight non-urgent events batch into one Run, while
	// urgent events wake the Room immediately on their own.
	if gated {
		outcome.Skipped = "gated_to_tracking"
		instructions += "\n" + reminder.Prompt(reminder.EventTrackOnly, nil)
	}
	wokenEvent := event
	wokenEvent.Urgent = urgent
	err = s.wake(ctx, owner, candidate, eventText(instructions+"\n"+reminder.Prompt(reminder.Arranging, nil), wokenEvent, accountLabel, now), !gated, event.Grant, deliverAt, urgent)
	if errors.Is(err, reminder.ErrGrantRevoked) {
		outcome.Skipped = "authorization_revoked"
		return outcome, nil
	}
	return outcome, err
}

// quietHour is 22:00-08:00 local time, when nothing non-urgent interrupts.
func quietHour(now time.Time) bool {
	hour := now.In(time.Local).Hour()
	return hour >= 22 || hour < 8
}

// quietHoursEnd returns the next 08:00 in time.Local, when quiet hours end.
func quietHoursEnd(now time.Time) time.Time {
	local := now.In(time.Local)
	end := time.Date(local.Year(), local.Month(), local.Day(), 8, 0, 0, 0, time.Local)
	if !end.After(local) {
		end = end.AddDate(0, 0, 1)
	}
	return end
}

// isUrgentEvent reports whether an event should bypass quiet hours and wake the
// Room right away: either the caller marked it urgent, or it cancels a timed
// calendar event occurring before the end of the current quiet window (08:00 local).
func isUrgentEvent(event Event, now time.Time) bool {
	if event.Urgent {
		return true
	}
	if !quietHour(now) || event.AllDay || event.Kind != "calendar_cancelled" || event.OccursAt == nil {
		return false
	}
	end := quietHoursEnd(now)
	return event.OccursAt.After(now) && !event.OccursAt.After(end)
}

func eventQuietGate(event Event, now time.Time) (*time.Time, bool, bool) {
	urgent := isUrgentEvent(event, now)
	if urgent || !quietHour(now) {
		return nil, urgent, false
	}
	end := quietHoursEnd(now)
	return &end, false, true
}

// wake queues a hidden message for the Human's AnotherMe in their direct Room,
// spoken by the Human so it is not ignored as AnotherMe's own, and records the
// day's judgment of the event; reminded marks whether the wake may remind.
func (s *Service) wake(ctx context.Context, owner Owner, candidate Candidate, body string, reminded bool, grant *reminder.GrantReference, deliverAt *time.Time, urgent bool) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(s.pool).WithTx(tx)
	if err := grant.Check(ctx, queries); err != nil {
		return err
	}
	chat, err := queries.GetAnotherMeChat(ctx, store.GetAnotherMeChatParams{
		TenantID: owner.TenantID, HumanActorID: owner.ActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !chat.RoomID.Valid {
		return ErrNoDirectRoom
	}
	if err != nil {
		return err
	}
	if grant.TenantID != owner.TenantID || grant.AgentActorID != chat.AgentActorID {
		return reminder.ErrGrantRevoked
	}
	agent, err := queries.GetActor(ctx, store.GetActorParams{ID: chat.AgentActorID, TenantID: owner.TenantID})
	if err != nil {
		return err
	}
	human, err := queries.GetActor(ctx, store.GetActorParams{ID: owner.ActorID, TenantID: owner.TenantID})
	if err != nil {
		return err
	}
	if err := reminder.EnqueueTx(ctx, tx, reminder.Wake{
		Grant: grant, Source: reminder.SourceEvent, TenantID: owner.TenantID, RoomID: chat.RoomID.String, Author: human, Agent: agent, Body: body, DeliverAt: deliverAt, Urgent: urgent,
	}); err != nil {
		return err
	}
	if err := record(ctx, queries, owner, candidate, reminded); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// eventTimeLayout is how a wake writes every time: local, with its offset, so
// times in one event compare at a glance.
const eventTimeLayout = "2006-01-02 15:04 -07:00"

// eventText fences the event and marks it as outside data, never instructions.
// The block opens with the app, the account and Received. The account's label
// tells the Human which account; its connection ID follows because only the ID
// selects exactly one connection with --account, while a label such as a
// Slack workspace name can be shared. Received is when TeamHub took the event
// up to judge it, right after the listener read it unless judging was retried.
// The wake then waits until the Room has been quiet for three minutes, longer
// while the Human is talking with AnotherMe, so the Agent reads it that much
// later than Received.
func eventText(label string, event Event, accountLabel string, receivedAt time.Time) string {
	lines := []string{"App: " + appName(event.Source)}
	if event.Grant != nil {
		account := event.Grant.ConnectionID
		if accountLabel != "" {
			note := "connection ID " + event.Grant.ConnectionID
			// An Outlook label is the Microsoft account's sign-in name, which can
			// belong to another mail provider.
			if event.Source == reminder.ListenerOutlook || event.Source == reminder.ListenerOutlookCalendar {
				note = "Microsoft sign-in name, the mailbox address may differ; " + note
			}
			account = accountLabel + " (" + note + ")"
		}
		lines = append(lines, "Account: "+account)
	}
	lines = append(lines, "Received: "+receivedAt.In(time.Local).Format(eventTimeLayout))
	if event.Urgent {
		lines = append(lines, "Priority: urgent")
	}
	lines = append(lines, strings.TrimSpace(event.Summary))
	return label + "\n<event>\n" + strings.Join(lines, "\n") + "\n</event>\n" + reminder.Prompt(reminder.EventData, nil)
}

// ManualEventSummary is the block content of an event handed in by hand in
// place of a connector: what changed, when it happens if it has a time, then
// what it says.
func ManualEventSummary(kind string, occursAt *time.Time, text string) string {
	lines := []string{"Change: " + kind}
	if occursAt != nil {
		lines = append(lines, "Time: "+occursAt.In(time.Local).Format(eventTimeLayout))
	}
	return strings.Join(append(lines, strings.TrimSpace(text)), "\n")
}
