package localtools

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
)

func TestTakeoverRejectsAmbiguousTargets(t *testing.T) {
	p := &nativeCDPProxy{}
	attach := func(session, target, kind string) {
		data, _ := json.Marshal(map[string]any{"params": map[string]any{"sessionId": session, "targetInfo": map[string]string{"targetId": target, "type": kind}}})
		p.observeTarget("Target.attachedToTarget", data)
	}
	attach("s1", "tab", "page")
	attach("s2", "worker", "service_worker")
	original := p.solePage()
	if original != "tab" {
		t.Fatal("missing page identity")
	}
	attach("s3", "another", "page")
	if p.solePage() != "" {
		t.Fatal("selected a page among multiple tabs")
	}
	p.observeTarget("Target.detachedFromTarget", []byte(`{"params":{"sessionId":"s1"}}`))
	if p.solePage() == original {
		t.Fatal("lost page remained available")
	}
	p.unknown = true
	if p.solePage() != "" {
		t.Fatal("allowed takeover with a pending action")
	}
}

func TestTakeoverRefusesChangedOrUntrustedView(t *testing.T) {
	for _, tt := range []struct {
		name, target, origin, loader string
		layout                       float64
		want                         error
	}{
		{"same URL replacement", "another", "https://app.example", "doc", 1, errTakeoverPageLost},
		{"different origin", "tab", "https://other.example", "doc", 1, errTakeoverPageLost},
		{"credentials in address", "tab", "https://name@app.example", "doc", 1, errTakeoverPageLost},
		{"reload", "tab", "https://app.example", "next", 1, errTakeoverStale},
		{"layout shift", "tab", "https://app.example", "doc", 2, errTakeoverStale},
	} {
		t.Run(tt.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				socket, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer socket.Close()
				for {
					var command struct {
						ID                uint64
						Method, SessionID string
					}
					if socket.ReadJSON(&command) != nil {
						return
					}
					var result any
					switch command.Method {
					case "Target.getTargets":
						result = map[string]any{"targetInfos": []any{map[string]any{"type": "page", "targetId": tt.target, "url": tt.origin, "attached": true}}}
					case "Page.getFrameTree":
						result = map[string]any{"frameTree": map[string]any{"frame": map[string]string{"id": tt.target, "loaderId": tt.loader, "url": tt.origin, "securityOrigin": tt.origin}}}
					case "Page.getLayoutMetrics":
						result = map[string]any{"cssVisualViewport": map[string]int{"clientWidth": 600, "clientHeight": 400, "scale": 1}}
					case "Performance.getMetrics":
						result = map[string]any{"metrics": []any{map[string]any{"name": "LayoutCount", "value": tt.layout}}}
					default:
						t.Errorf("dispatched %s to an unverified page", command.Method)
						return
					}
					if socket.WriteJSON(map[string]any{"id": command.ID, "sessionId": command.SessionID, "result": result}) != nil {
						return
					}
				}
			}))
			defer server.Close()
			ws, _, err := websocket.DefaultDialer.DialContext(t.Context(), "ws"+strings.TrimPrefix(server.URL, "http"), nil)
			if err != nil {
				t.Fatal(err)
			}
			page := &takeoverPage{origin: "https://app.example", targetID: "tab", sessionID: "session", ws: ws, seen: takeoverView{
				ClientWidth: 600, ClientHeight: 400, Scale: 1, loader: "doc", url: "https://app.example", layout: 1,
			}}
			defer page.close()
			if err := page.input(t.Context(), "tap", .5, .5, 0, 0, ""); !errors.Is(err, tt.want) {
				t.Fatalf("got %v, want %v", err, tt.want)
			}
		})
	}
}
