package computerconfig

import (
	"encoding/json"
	"testing"
)

func TestParseUIFeatures(t *testing.T) {
	t.Parallel()
	if got := ParseUIFeatures(""); !got.All() || got.Encode() != "all" {
		t.Fatalf("empty = %+v (%q), want all", got, got.Encode())
	}
	if got := ParseUIFeatures("all"); !got.All() {
		t.Fatalf("all = %+v, want all", got)
	}
	if got := ParseUIFeatures("off"); got.Any() || got.Encode() != "off" {
		t.Fatalf("off = %+v (%q), want off", got, got.Encode())
	}
	if got := ParseUIFeatures("-human_page_bg"); got.HumanPageBG || !got.GuideV2 {
		t.Fatalf("individual human_page_bg rollback = %+v", got)
	}
	if got := ParseUIFeatures("human_page_bg"); got != (UIFeatures{HumanPageBG: true}) || got.Encode() != "human_page_bg" {
		t.Fatalf("individual human_page_bg opt-in = %+v", got)
	}
	sub := ParseUIFeatures("-pip,-think_gears")
	if sub.PiP || sub.ThinkGears {
		t.Fatalf("subtractions did not disable flags: %+v", sub)
	}
	if !sub.GuideV2 || !sub.SettleV2 || !sub.SaveV2 || !sub.AXBoost || !sub.BrowserFast || !sub.Mask || !sub.MicroPrefix || !sub.AppHints || !sub.HumanPageBG {
		t.Fatalf("subtractions unexpectedly disabled other flags: %+v", sub)
	}
	pos := ParseUIFeatures("guide_v2,save_v2,unknown_future_flag")
	if !pos.GuideV2 || !pos.SaveV2 || pos.SettleV2 || pos.PiP || pos.Mask || pos.HumanPageBG {
		t.Fatalf("positive subset = %+v, want only guide_v2 and save_v2", pos)
	}
	roundTrip := ParseUIFeatures(sub.Encode())
	if roundTrip != sub {
		t.Fatalf("round-trip mismatch: got %+v, want %+v", roundTrip, sub)
	}
	var decoded UIFeatures
	if err := json.Unmarshal([]byte(sub.EncodeJSON()), &decoded); err != nil {
		t.Fatalf("EncodeJSON invalid JSON: %v", err)
	}
	if decoded != sub {
		t.Fatalf("EncodeJSON round-trip mismatch: got %+v, want %+v", decoded, sub)
	}
}

func TestUIFeaturesFromEnv(t *testing.T) {
	t.Parallel()
	if got := UIFeaturesFromEnv(nil); !got.All() {
		t.Fatalf("nil env = %+v, want all", got)
	}
	if got := UIFeaturesFromEnv(map[string]string{UIFeaturesEnvKey: "off"}); got.Any() {
		t.Fatalf("off env = %+v, want off", got)
	}
	if got := UIFeaturesFromEnv(map[string]string{"linger_computer_ui_features": "-pip"}); got.PiP || !got.Mask {
		t.Fatalf("case-insensitive env = %+v, want pip=false mask=true", got)
	}
}
