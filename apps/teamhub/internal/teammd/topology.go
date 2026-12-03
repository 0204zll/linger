package teammd

import (
	"slices"
	"strings"
)

// MemberRole classifies a declared Team Member in a published team.md protocol.
type MemberRole string

const (
	// MemberRoleEntry marks a member that starts work at protocol publication
	// without waiting for an upstream teammate handoff.
	MemberRoleEntry MemberRole = "entry"
	// MemberRoleIntermediate marks a member that waits for an upstream handoff
	// or explicit assignment before acting.
	MemberRoleIntermediate MemberRole = "intermediate"
)

// ParticipantRef identifies one declared participant together with its Room
// display name and Actor ID.
type ParticipantRef struct {
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	ActorID     string `json:"actorId"`
}

// SnapshotOrchestrator captures the Orchestrator metadata and dispatch targets
// persisted with a team.md publication announcement.
type SnapshotOrchestrator struct {
	Name           string           `json:"name"`
	DisplayName    string           `json:"displayName"`
	ActorID        string           `json:"actorId"`
	HandoffTargets []ParticipantRef `json:"handoffTargets,omitempty"`
}

// SnapshotMember captures one Team Member's resolved role, upstream waiters,
// and downstream handoff targets for synchronous notification rendering.
type SnapshotMember struct {
	Name           string           `json:"name"`
	DisplayName    string           `json:"displayName"`
	ActorID        string           `json:"actorId"`
	Role           MemberRole       `json:"role"`
	WaitingOn      []ParticipantRef `json:"waitingOn,omitempty"`
	HandoffTargets []ParticipantRef `json:"handoffTargets,omitempty"`
}

// ProtocolSnapshot is the compact topology snapshot stored on a team.md
// publication Message so Agent notification rendering requires no extra query.
type ProtocolSnapshot struct {
	Pattern          Pattern              `json:"pattern"`
	PublisherActorID string               `json:"publisherActorId,omitempty"`
	Orchestrator     SnapshotOrchestrator `json:"orchestrator"`
	Entries          []ParticipantRef     `json:"entries"`
	Members          []SnapshotMember     `json:"members"`
}

// BuildProtocolSnapshot resolves Entry vs Intermediate roles and real
// downstream handoff targets from a parsed team.md Document and the Room's
// current Agent display names.
func BuildProtocolSnapshot(
	document Document,
	publisherActorID string,
	displayNames map[string]string,
) ProtocolSnapshot {
	memberByName := make(map[string]Participant, len(document.Members))
	participantByName := make(map[string]Participant, len(document.Members)+1)
	if document.Orchestrator.Name != "" {
		participantByName[document.Orchestrator.Name] = document.Orchestrator
	}
	for _, member := range document.Members {
		if member.Name != "" {
			memberByName[member.Name] = member
			participantByName[member.Name] = member
		}
	}

	upstreamByMember := make(map[string][]Participant, len(document.Members))
	for _, member := range document.Members {
		upstreamByMember[member.Name] = resolveUpstreamMembers(member, memberByName)
	}

	entryNames := resolveEntryMemberNames(document, upstreamByMember)
	entries := make([]ParticipantRef, 0, len(entryNames))
	members := make([]SnapshotMember, 0, len(document.Members))
	for _, member := range document.Members {
		role := MemberRoleIntermediate
		var waitingOn []ParticipantRef
		if entryNames[member.Name] {
			role = MemberRoleEntry
			entries = append(entries, participantRef(member, displayNames))
		} else {
			waitingOn = resolveWaitingOn(member, upstreamByMember[member.Name], participantByName, displayNames)
		}
		members = append(members, SnapshotMember{
			Name:           member.Name,
			DisplayName:    resolveDisplayName(member, displayNames),
			ActorID:        member.ActorID,
			Role:           role,
			WaitingOn:      waitingOn,
			HandoffTargets: resolveMemberHandoffTargets(member, document.Members, participantByName, displayNames),
		})
	}

	orchestratorTargets := make([]ParticipantRef, 0, len(document.Members))
	if len(entries) > 0 {
		orchestratorTargets = append(orchestratorTargets, entries...)
	} else {
		for _, member := range document.Members {
			orchestratorTargets = append(orchestratorTargets, participantRef(member, displayNames))
		}
	}

	return ProtocolSnapshot{
		Pattern:          document.Pattern,
		PublisherActorID: publisherActorID,
		Orchestrator: SnapshotOrchestrator{
			Name:           document.Orchestrator.Name,
			DisplayName:    resolveDisplayName(document.Orchestrator, displayNames),
			ActorID:        document.Orchestrator.ActorID,
			HandoffTargets: orchestratorTargets,
		},
		Entries: entries,
		Members: members,
	}
}

func resolveDisplayName(participant Participant, displayNames map[string]string) string {
	if name := strings.TrimSpace(displayNames[participant.ActorID]); name != "" {
		return name
	}
	if name := strings.TrimSpace(participant.Name); name != "" {
		return name
	}
	return participant.ActorID
}

func participantRef(participant Participant, displayNames map[string]string) ParticipantRef {
	return ParticipantRef{
		Name:        participant.Name,
		DisplayName: resolveDisplayName(participant, displayNames),
		ActorID:     participant.ActorID,
	}
}

// resolveUpstreamMembers computes m.ReceiveFrom intersected with (Members \ {m}).
func resolveUpstreamMembers(member Participant, memberByName map[string]Participant) []Participant {
	seen := make(map[string]struct{}, len(member.ReceiveFrom))
	upstream := make([]Participant, 0, len(member.ReceiveFrom))
	for _, refName := range member.ReceiveFrom {
		if refName == member.Name {
			continue
		}
		if _, dup := seen[refName]; dup {
			continue
		}
		if other, ok := memberByName[refName]; ok {
			seen[refName] = struct{}{}
			upstream = append(upstream, other)
		}
	}
	return upstream
}

func resolveEntryMemberNames(document Document, upstreamByMember map[string][]Participant) map[string]bool {
	entries := make(map[string]bool)
	switch document.Pattern {
	case PatternClassifyAndAct:
		for _, member := range document.Members {
			if len(member.ReceiveFrom) == 0 {
				entries[member.Name] = true
			}
		}
	case PatternLoopUntilDone:
		for _, member := range document.Members {
			if len(upstreamByMember[member.Name]) == 0 {
				entries[member.Name] = true
			}
		}
		if len(entries) > 0 {
			return entries
		}
		// When every member sits inside a cycle, break symmetry using explicit
		// links to the Orchestrator; leave entries empty when fully symmetric.
		orchestratorName := document.Orchestrator.Name
		orchestratorTargets := make(map[string]struct{}, len(document.Orchestrator.ReportTo))
		for _, target := range document.Orchestrator.ReportTo {
			orchestratorTargets[target] = struct{}{}
		}
		for _, member := range document.Members {
			if (orchestratorName != "" && slices.Contains(member.ReceiveFrom, orchestratorName)) ||
				hasKey(orchestratorTargets, member.Name) {
				entries[member.Name] = true
			}
		}
	default:
		// fan-out-and-synthesize, adversarial-verification, tournament, and any
		// future pattern treat members with no teammate dependencies as Entry.
		for _, member := range document.Members {
			if len(upstreamByMember[member.Name]) == 0 {
				entries[member.Name] = true
			}
		}
	}
	return entries
}

func resolveWaitingOn(
	member Participant,
	upstreamMembers []Participant,
	participantByName map[string]Participant,
	displayNames map[string]string,
) []ParticipantRef {
	if len(upstreamMembers) > 0 {
		refs := make([]ParticipantRef, 0, len(upstreamMembers))
		for _, upstream := range upstreamMembers {
			refs = append(refs, participantRef(upstream, displayNames))
		}
		return refs
	}
	// Patterns like classify-and-act can keep a member waiting on the
	// Orchestrator even when it has no teammate dependencies.
	seen := make(map[string]struct{}, len(member.ReceiveFrom))
	refs := make([]ParticipantRef, 0, len(member.ReceiveFrom))
	for _, refName := range member.ReceiveFrom {
		if refName == member.Name {
			continue
		}
		if _, dup := seen[refName]; dup {
			continue
		}
		if target, ok := participantByName[refName]; ok {
			seen[refName] = struct{}{}
			refs = append(refs, participantRef(target, displayNames))
		}
	}
	return refs
}

func resolveMemberHandoffTargets(
	member Participant,
	members []Participant,
	participantByName map[string]Participant,
	displayNames map[string]string,
) []ParticipantRef {
	seen := make(map[string]struct{})
	downstream := make([]ParticipantRef, 0)
	for _, candidate := range members {
		if candidate.Name == member.Name || !slices.Contains(candidate.ReceiveFrom, member.Name) {
			continue
		}
		if _, dup := seen[candidate.ActorID]; dup {
			continue
		}
		seen[candidate.ActorID] = struct{}{}
		downstream = append(downstream, participantRef(candidate, displayNames))
	}
	if len(downstream) > 0 {
		return downstream
	}
	reportTargets := make([]ParticipantRef, 0, len(member.ReportTo))
	for _, targetName := range member.ReportTo {
		if targetName == member.Name {
			continue
		}
		target, ok := participantByName[targetName]
		if !ok {
			continue
		}
		if _, dup := seen[target.ActorID]; dup {
			continue
		}
		seen[target.ActorID] = struct{}{}
		reportTargets = append(reportTargets, participantRef(target, displayNames))
	}
	return reportTargets
}

func hasKey(values map[string]struct{}, key string) bool {
	_, ok := values[key]
	return ok
}
