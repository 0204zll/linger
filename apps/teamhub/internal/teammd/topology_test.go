package teammd

import (
	"slices"
	"testing"
)

func actorIDsOf(refs []ParticipantRef) []string {
	ids := make([]string, 0, len(refs))
	for _, ref := range refs {
		ids = append(ids, ref.ActorID)
	}
	return ids
}

func findSnapshotMember(t *testing.T, snapshot ProtocolSnapshot, name string) SnapshotMember {
	t.Helper()
	for _, member := range snapshot.Members {
		if member.Name == name {
			return member
		}
	}
	t.Fatalf("member %q not found in snapshot %+v", name, snapshot.Members)
	return SnapshotMember{}
}

func TestBuildProtocolSnapshotFanOutAndSynthesize(t *testing.T) {
	t.Parallel()
	document := Document{
		Pattern:      PatternFanOutAndSynthesize,
		Orchestrator: Participant{Name: "Coordinator", ActorID: "actor_coord"},
		Members: []Participant{
			// Even when an entry member still writes Receive from: Coordinator,
			// it depends on no teammate and must still classify as Entry.
			{Name: "Designer", ActorID: "actor_design", ReportTo: []string{"Coordinator"}, ReceiveFrom: []string{"Coordinator"}},
			{Name: "EnemyDesigner", ActorID: "actor_enemy", ReportTo: []string{"Coordinator"}, ReceiveFrom: nil},
			{Name: "Balancer", ActorID: "actor_balance", ReportTo: []string{"Coordinator"}, ReceiveFrom: []string{"Designer", "EnemyDesigner"}},
		},
	}
	snapshot := BuildProtocolSnapshot(document, "actor_coord", map[string]string{
		"actor_coord":   "Game Studio",
		"actor_design":  "Character Designer",
		"actor_enemy":   "Enemy Designer",
		"actor_balance": "Numeric Balancer",
	})

	if snapshot.Pattern != PatternFanOutAndSynthesize || snapshot.PublisherActorID != "actor_coord" {
		t.Fatalf("snapshot header=%+v", snapshot)
	}
	if snapshot.Orchestrator.DisplayName != "Game Studio" {
		t.Fatalf("orchestrator displayName=%q", snapshot.Orchestrator.DisplayName)
	}
	if !slices.Equal(actorIDsOf(snapshot.Entries), []string{"actor_design", "actor_enemy"}) {
		t.Fatalf("entries=%+v", snapshot.Entries)
	}
	if !slices.Equal(actorIDsOf(snapshot.Orchestrator.HandoffTargets), []string{"actor_design", "actor_enemy"}) {
		t.Fatalf("orchestrator handoffTargets=%+v", snapshot.Orchestrator.HandoffTargets)
	}

	designer := findSnapshotMember(t, snapshot, "Designer")
	if designer.Role != MemberRoleEntry || len(designer.WaitingOn) != 0 {
		t.Fatalf("designer=%+v", designer)
	}
	if !slices.Equal(actorIDsOf(designer.HandoffTargets), []string{"actor_balance"}) {
		t.Fatalf("designer handoffTargets=%+v", designer.HandoffTargets)
	}
	if designer.HandoffTargets[0].DisplayName != "Numeric Balancer" {
		t.Fatalf("designer handoff displayName=%q", designer.HandoffTargets[0].DisplayName)
	}

	enemy := findSnapshotMember(t, snapshot, "EnemyDesigner")
	if enemy.Role != MemberRoleEntry || !slices.Equal(actorIDsOf(enemy.HandoffTargets), []string{"actor_balance"}) {
		t.Fatalf("enemy=%+v", enemy)
	}

	balancer := findSnapshotMember(t, snapshot, "Balancer")
	if balancer.Role != MemberRoleIntermediate {
		t.Fatalf("balancer role=%q want intermediate", balancer.Role)
	}
	if !slices.Equal(actorIDsOf(balancer.WaitingOn), []string{"actor_design", "actor_enemy"}) {
		t.Fatalf("balancer waitingOn=%+v", balancer.WaitingOn)
	}
	if !slices.Equal(actorIDsOf(balancer.HandoffTargets), []string{"actor_coord"}) {
		t.Fatalf("balancer terminal handoffTargets=%+v", balancer.HandoffTargets)
	}
}

func TestBuildProtocolSnapshotAdversarialVerificationAndTournament(t *testing.T) {
	t.Parallel()
	t.Run("adversarial-verification", func(t *testing.T) {
		t.Parallel()
		document := Document{
			Pattern:      PatternAdversarialVerification,
			Orchestrator: Participant{Name: "Coordinator", ActorID: "actor_coord"},
			Members: []Participant{
				{Name: "Producer", ActorID: "actor_prod", ReportTo: []string{"Coordinator"}, ReceiveFrom: []string{"Coordinator"}},
				{Name: "Verifier", ActorID: "actor_verify", ReportTo: []string{"Coordinator"}, ReceiveFrom: []string{"Producer"}},
			},
		}
		snapshot := BuildProtocolSnapshot(document, "actor_coord", map[string]string{
			"actor_coord":  "Coord",
			"actor_prod":   "Prod",
			"actor_verify": "Verif",
		})
		if !slices.Equal(actorIDsOf(snapshot.Entries), []string{"actor_prod"}) {
			t.Fatalf("entries=%+v", snapshot.Entries)
		}
		prod := findSnapshotMember(t, snapshot, "Producer")
		if prod.Role != MemberRoleEntry || !slices.Equal(actorIDsOf(prod.HandoffTargets), []string{"actor_verify"}) {
			t.Fatalf("producer=%+v", prod)
		}
		verif := findSnapshotMember(t, snapshot, "Verifier")
		if verif.Role != MemberRoleIntermediate || !slices.Equal(actorIDsOf(verif.WaitingOn), []string{"actor_prod"}) || !slices.Equal(actorIDsOf(verif.HandoffTargets), []string{"actor_coord"}) {
			t.Fatalf("verifier=%+v", verif)
		}
	})

	t.Run("tournament with multi-downstream", func(t *testing.T) {
		t.Parallel()
		document := Document{
			Pattern:      PatternTournament,
			Orchestrator: Participant{Name: "Coordinator", ActorID: "actor_coord"},
			Members: []Participant{
				{Name: "CandidateA", ActorID: "actor_a", ReportTo: []string{"Coordinator"}},
				{Name: "CandidateB", ActorID: "actor_b", ReportTo: []string{"Coordinator"}, ReceiveFrom: []string{"Coordinator"}},
				{Name: "Judge1", ActorID: "actor_j1", ReportTo: []string{"Coordinator"}, ReceiveFrom: []string{"CandidateA", "CandidateB"}},
				{Name: "Judge2", ActorID: "actor_j2", ReportTo: []string{"Coordinator"}, ReceiveFrom: []string{"CandidateA", "CandidateB"}},
			},
		}
		snapshot := BuildProtocolSnapshot(document, "actor_coord", nil)
		if !slices.Equal(actorIDsOf(snapshot.Entries), []string{"actor_a", "actor_b"}) {
			t.Fatalf("entries=%+v", snapshot.Entries)
		}
		candA := findSnapshotMember(t, snapshot, "CandidateA")
		if !slices.Equal(actorIDsOf(candA.HandoffTargets), []string{"actor_j1", "actor_j2"}) {
			t.Fatalf("candidateA multi-downstream=%+v", candA.HandoffTargets)
		}
		// Missing display names fall back to the declared team.md name.
		if candA.DisplayName != "CandidateA" || candA.HandoffTargets[0].DisplayName != "Judge1" {
			t.Fatalf("fallback display names=%+v", candA)
		}
	})
}

func TestBuildProtocolSnapshotClassifyAndAct(t *testing.T) {
	t.Parallel()
	t.Run("orchestrator acts as router", func(t *testing.T) {
		t.Parallel()
		document := Document{
			Pattern:      PatternClassifyAndAct,
			Orchestrator: Participant{Name: "Router", ActorID: "actor_router"},
			Members: []Participant{
				{Name: "Billing", ActorID: "actor_billing", ReportTo: []string{"Router"}, ReceiveFrom: []string{"Router"}},
				{Name: "Technical", ActorID: "actor_tech", ReportTo: []string{"Router"}, ReceiveFrom: []string{"Router"}},
			},
		}
		snapshot := BuildProtocolSnapshot(document, "actor_other", map[string]string{
			"actor_router":  "Lead Router",
			"actor_billing": "Billing Expert",
			"actor_tech":    "Tech Support",
		})
		if len(snapshot.Entries) != 0 {
			t.Fatalf("specialists receiving from Orchestrator must not be Entry: %+v", snapshot.Entries)
		}
		billing := findSnapshotMember(t, snapshot, "Billing")
		if billing.Role != MemberRoleIntermediate || !slices.Equal(actorIDsOf(billing.WaitingOn), []string{"actor_router"}) {
			t.Fatalf("billing=%+v", billing)
		}
		// Appointed Orchestrator with empty entries lists all members as targets.
		if !slices.Equal(actorIDsOf(snapshot.Orchestrator.HandoffTargets), []string{"actor_billing", "actor_tech"}) {
			t.Fatalf("orchestrator handoffTargets=%+v", snapshot.Orchestrator.HandoffTargets)
		}
	})

	t.Run("dedicated router member", func(t *testing.T) {
		t.Parallel()
		document := Document{
			Pattern:      PatternClassifyAndAct,
			Orchestrator: Participant{Name: "Coordinator", ActorID: "actor_coord"},
			Members: []Participant{
				{Name: "Router", ActorID: "actor_router", ReportTo: []string{"Coordinator"}, ReceiveFrom: nil},
				{Name: "Billing", ActorID: "actor_billing", ReportTo: []string{"Coordinator"}, ReceiveFrom: []string{"Router"}},
				{Name: "Technical", ActorID: "actor_tech", ReportTo: []string{"Coordinator"}, ReceiveFrom: []string{"Router"}},
			},
		}
		snapshot := BuildProtocolSnapshot(document, "actor_coord", nil)
		if !slices.Equal(actorIDsOf(snapshot.Entries), []string{"actor_router"}) {
			t.Fatalf("entries=%+v", snapshot.Entries)
		}
		router := findSnapshotMember(t, snapshot, "Router")
		if router.Role != MemberRoleEntry || !slices.Equal(actorIDsOf(router.HandoffTargets), []string{"actor_billing", "actor_tech"}) {
			t.Fatalf("router=%+v", router)
		}
		billing := findSnapshotMember(t, snapshot, "Billing")
		if billing.Role != MemberRoleIntermediate || !slices.Equal(actorIDsOf(billing.WaitingOn), []string{"actor_router"}) || !slices.Equal(actorIDsOf(billing.HandoffTargets), []string{"actor_coord"}) {
			t.Fatalf("billing=%+v", billing)
		}
	})
}

func TestBuildProtocolSnapshotLoopUntilDone(t *testing.T) {
	t.Parallel()
	t.Run("member with no teammate dependency wins first", func(t *testing.T) {
		t.Parallel()
		document := Document{
			Pattern:      PatternLoopUntilDone,
			Orchestrator: Participant{Name: "Lead", ActorID: "actor_lead"},
			Members: []Participant{
				{Name: "Writer", ActorID: "actor_writer", ReportTo: []string{"Lead"}},
				{Name: "Reviewer", ActorID: "actor_reviewer", ReportTo: []string{"Lead"}, ReceiveFrom: []string{"Writer"}},
			},
		}
		snapshot := BuildProtocolSnapshot(document, "actor_lead", nil)
		if !slices.Equal(actorIDsOf(snapshot.Entries), []string{"actor_writer"}) {
			t.Fatalf("entries=%+v", snapshot.Entries)
		}
	})

	t.Run("cycle broken by orchestrator receive_from", func(t *testing.T) {
		t.Parallel()
		document := Document{
			Pattern:      PatternLoopUntilDone,
			Orchestrator: Participant{Name: "Lead", ActorID: "actor_lead"},
			Members: []Participant{
				{Name: "Writer", ActorID: "actor_writer", ReportTo: []string{"Lead"}, ReceiveFrom: []string{"Lead", "Reviewer"}},
				{Name: "Reviewer", ActorID: "actor_reviewer", ReportTo: []string{"Lead"}, ReceiveFrom: []string{"Writer"}},
			},
		}
		snapshot := BuildProtocolSnapshot(document, "actor_lead", nil)
		if !slices.Equal(actorIDsOf(snapshot.Entries), []string{"actor_writer"}) {
			t.Fatalf("entries=%+v", snapshot.Entries)
		}
		writer := findSnapshotMember(t, snapshot, "Writer")
		if writer.Role != MemberRoleEntry || !slices.Equal(actorIDsOf(writer.HandoffTargets), []string{"actor_reviewer"}) {
			t.Fatalf("writer=%+v", writer)
		}
		reviewer := findSnapshotMember(t, snapshot, "Reviewer")
		if reviewer.Role != MemberRoleIntermediate || !slices.Equal(actorIDsOf(reviewer.WaitingOn), []string{"actor_writer"}) || !slices.Equal(actorIDsOf(reviewer.HandoffTargets), []string{"actor_writer"}) {
			t.Fatalf("reviewer=%+v", reviewer)
		}
	})

	t.Run("cycle broken by orchestrator report_to", func(t *testing.T) {
		t.Parallel()
		document := Document{
			Pattern:      PatternLoopUntilDone,
			Orchestrator: Participant{Name: "Lead", ActorID: "actor_lead", ReportTo: []string{"Writer"}},
			Members: []Participant{
				{Name: "Writer", ActorID: "actor_writer", ReportTo: []string{"Lead"}, ReceiveFrom: []string{"Reviewer"}},
				{Name: "Reviewer", ActorID: "actor_reviewer", ReportTo: []string{"Lead"}, ReceiveFrom: []string{"Writer"}},
			},
		}
		snapshot := BuildProtocolSnapshot(document, "actor_lead", nil)
		if !slices.Equal(actorIDsOf(snapshot.Entries), []string{"actor_writer"}) {
			t.Fatalf("entries=%+v", snapshot.Entries)
		}
	})

	t.Run("fully symmetric cycle leaves entries empty", func(t *testing.T) {
		t.Parallel()
		document := Document{
			Pattern:      PatternLoopUntilDone,
			Orchestrator: Participant{Name: "Lead", ActorID: "actor_lead"},
			Members: []Participant{
				{Name: "Writer", ActorID: "actor_writer", ReportTo: []string{"Lead"}, ReceiveFrom: []string{"Reviewer"}},
				{Name: "Reviewer", ActorID: "actor_reviewer", ReportTo: []string{"Lead"}, ReceiveFrom: []string{"Writer"}},
			},
		}
		snapshot := BuildProtocolSnapshot(document, "actor_writer", nil)
		if len(snapshot.Entries) != 0 {
			t.Fatalf("symmetric loop must have empty entries, got %+v", snapshot.Entries)
		}
		if !slices.Equal(actorIDsOf(snapshot.Orchestrator.HandoffTargets), []string{"actor_writer", "actor_reviewer"}) {
			t.Fatalf("appointed orchestrator handoffTargets=%+v", snapshot.Orchestrator.HandoffTargets)
		}
		writer := findSnapshotMember(t, snapshot, "Writer")
		reviewer := findSnapshotMember(t, snapshot, "Reviewer")
		if writer.Role != MemberRoleIntermediate || reviewer.Role != MemberRoleIntermediate {
			t.Fatalf("expected both intermediate, got writer=%+v reviewer=%+v", writer, reviewer)
		}
	})
}
