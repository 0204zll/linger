package agentregistry

import (
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestFollowerRuntimeMatches(t *testing.T) {
	base := store.GetAgentRegistrationForUpdateRow{
		LocalRuntimeType:       textValue("pi"),
		RuntimeModel:           "localmodels-byok",
		RuntimeReasoningEffort: textValue("medium"),
	}
	if !followerRuntimeMatches(base, "pi", "localmodels-byok", textValue("medium")) {
		t.Fatal("identical runtime should match")
	}
	if followerRuntimeMatches(base, "codex", "localmodels-byok", textValue("medium")) {
		t.Fatal("different runtime type should not match")
	}
	if followerRuntimeMatches(base, "pi", "gpt-5.4", textValue("medium")) {
		t.Fatal("different model should not match")
	}
	if followerRuntimeMatches(base, "pi", "localmodels-byok", textValue("none")) {
		t.Fatal("different effort should not match")
	}
	if followerRuntimeMatches(base, "pi", "localmodels-byok", pgtype.Text{}) {
		t.Fatal("missing effort should not match valid effort")
	}
	noEffort := store.GetAgentRegistrationForUpdateRow{
		LocalRuntimeType: textValue("pi"),
		RuntimeModel:     "localmodels-byok",
	}
	if !followerRuntimeMatches(noEffort, "pi", "localmodels-byok", pgtype.Text{}) {
		t.Fatal("matching nil efforts should match")
	}
}

func TestCanTreatStaleFollowerUpdateAsSynced(t *testing.T) {
	follower := store.GetAgentRegistrationForUpdateRow{
		AgentType:               "general",
		FollowsAnotherMeRuntime: true,
		ConfigurationRevision:   3,
	}
	name := "Renamed"
	if !canTreatStaleFollowerUpdateAsSynced(follower, httpapi.TenantAgentUpdateRequest{ExpectedConfigurationRevision: 2}, false, false) {
		t.Fatal("stale runtime-only update on same placement for follower should be eligible")
	}
	if canTreatStaleFollowerUpdateAsSynced(follower, httpapi.TenantAgentUpdateRequest{ExpectedConfigurationRevision: 4}, false, false) {
		t.Fatal("future revision must not be treated as already synced")
	}
	if canTreatStaleFollowerUpdateAsSynced(follower, httpapi.TenantAgentUpdateRequest{ExpectedConfigurationRevision: 2, Name: &name}, false, false) {
		t.Fatal("profile edit must not be treated as already synced")
	}
	if canTreatStaleFollowerUpdateAsSynced(follower, httpapi.TenantAgentUpdateRequest{ExpectedConfigurationRevision: 2}, true, false) {
		t.Fatal("computer move must not be treated as already synced")
	}
	nonFollower := follower
	nonFollower.FollowsAnotherMeRuntime = false
	if canTreatStaleFollowerUpdateAsSynced(nonFollower, httpapi.TenantAgentUpdateRequest{ExpectedConfigurationRevision: 2}, false, false) {
		t.Fatal("non-follower must not be treated as already synced")
	}
	anotherMe := follower
	anotherMe.AgentType = "anotherme"
	if canTreatStaleFollowerUpdateAsSynced(anotherMe, httpapi.TenantAgentUpdateRequest{ExpectedConfigurationRevision: 2}, false, false) {
		t.Fatal("Another Me must not be treated as follower")
	}
}

func TestSortPlacementsForUpdateLocksOrdersAnotherMeBeforeGeneralsByActorID(t *testing.T) {
	placements := []store.ListAgentRunnerPlacementsOnComputerRow{
		{ActorID: "actor_z", AgentType: "general"},
		{ActorID: "actor_a", AgentType: "general"},
		{ActorID: "actor_anotherme_1", AgentType: "anotherme"},
		{ActorID: "actor_m", AgentType: "general"},
	}
	sortPlacementsForUpdateLocks(placements)
	want := []string{"actor_anotherme_1", "actor_a", "actor_m", "actor_z"}
	for index, actorID := range want {
		if placements[index].ActorID != actorID {
			t.Fatalf("placements[%d]=%q want %q (all=%+v)", index, placements[index].ActorID, actorID, placements)
		}
	}
}
