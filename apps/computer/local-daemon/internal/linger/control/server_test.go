package control

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeController struct {
	active             int
	shutdown           atomic.Bool
	shutdownStopModels atomic.Bool
	shutdownDone       chan ShutdownOptions
	called             atomic.Bool
	stopModelsMu       sync.Mutex
	stopModelsOpts     LocalModelsStopOptions
	stopModelsResult   any
	stopModelsErr      error
}

func (c *fakeController) Status(context.Context) (map[string]any, error) {
	c.called.Store(true)
	return map[string]any{"state": "running", "launch_nonce": "nonce-1", "active_operations": c.active}, nil
}

func controlTestDirectory(t *testing.T) string {
	t.Helper()
	directory := t.TempDir()
	if runtime.GOOS == "windows" {
		lease, err := AcquireLease(context.Background(), directory)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := lease.Release(context.Background()); err != nil {
				t.Error(err)
			}
		})
	}
	return directory
}
func (c *fakeController) Runtimes(context.Context) (any, error) { return []any{}, nil }
func (c *fakeController) Runners(context.Context) (any, error)  { return []any{}, nil }
func (c *fakeController) Runner(context.Context, string) (any, bool, error) {
	return map[string]any{"agent_id": "agent-1"}, true, nil
}
func (c *fakeController) StopRunner(context.Context, string) (any, bool, error) {
	return map[string]any{"agent_id": "agent-1", "state": "stopped"}, true, nil
}
func (c *fakeController) Services(context.Context) (any, error) { return []any{}, nil }
func (c *fakeController) StartService(_ context.Context, input ServiceStart) (any, bool, error) {
	return map[string]any{"name": input.Name, "pid": 42, "state": "running"}, true, nil
}
func (c *fakeController) StopService(context.Context, string) (any, bool, error) {
	return map[string]any{"name": "preview", "pid": 42, "state": "running"}, true, nil
}
func (c *fakeController) Shutdown()           { c.shutdown.Store(true) }
func (c *fakeController) ShutdownIfIdle() int { return c.active }
func (c *fakeController) ShutdownWithOptions(opts ShutdownOptions) {
	c.shutdownStopModels.Store(opts.StopLocalModels)
	c.shutdown.Store(true)
	if c.shutdownDone != nil {
		select {
		case c.shutdownDone <- opts:
		default:
		}
	}
}
func (c *fakeController) StopLocalModels(_ context.Context, opts LocalModelsStopOptions) (any, error) {
	c.stopModelsMu.Lock()
	c.stopModelsOpts = opts
	res := c.stopModelsResult
	err := c.stopModelsErr
	c.stopModelsMu.Unlock()
	if err != nil {
		return nil, err
	}
	if res == nil {
		return map[string]any{"ok": true}, nil
	}
	return res, nil
}

func TestServerSpeaksNodeControlClientEnvelope(t *testing.T) {
	controller := &fakeController{}
	server, err := New(controlTestDirectory(t), controller)
	if err != nil {
		t.Fatal(err)
	}
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	defer server.Close(context.Background())
	client := localHTTPClient(server.socketPath)
	response, err := client.Get("http://unix/status")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var envelope struct {
		Version int            `json:"version"`
		OK      bool           `json:"ok"`
		Data    map[string]any `json:"data"`
	}
	if err := json.NewDecoder(response.Body).Decode(&envelope); err != nil {
		t.Fatal(err)
	}
	if !envelope.OK || envelope.Version != 1 || envelope.Data["launch_nonce"] != "nonce-1" {
		t.Fatalf("envelope=%+v", envelope)
	}
}

func TestShutdownIfIdleRejectsActiveOperations(t *testing.T) {
	controller := &fakeController{active: 1}
	server, err := New(controlTestDirectory(t), controller)
	if err != nil {
		t.Fatal(err)
	}
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	defer server.Close(context.Background())
	request, _ := http.NewRequest(http.MethodPost, "http://unix/shutdown-if-idle", nil)
	response, err := localHTTPClient(server.socketPath).Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusConflict || controller.shutdown.Load() {
		t.Fatalf("status=%d shutdown=%v", response.StatusCode, controller.shutdown.Load())
	}
}

func TestServerRoutesManagedServiceLifecycle(t *testing.T) {
	server, err := New(controlTestDirectory(t), &fakeController{})
	if err != nil {
		t.Fatal(err)
	}
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	defer server.Close(context.Background())
	client := localHTTPClient(server.socketPath)
	request, _ := http.NewRequest(http.MethodPost, "http://unix/services", bytes.NewBufferString(`{"name":"preview","command":"/bin/sh","args":["-c","exit 0"],"cwd":"/tmp"}`))
	request.Header.Set("content-type", "application/json")
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var envelope struct {
		OK   bool           `json:"ok"`
		Data map[string]any `json:"data"`
	}
	if err := json.NewDecoder(response.Body).Decode(&envelope); err != nil || !envelope.OK || envelope.Data["name"] != "preview" {
		t.Fatalf("service start envelope = %+v err=%v", envelope, err)
	}
	stop, _ := http.NewRequest(http.MethodPost, "http://unix/services/preview/stop", nil)
	if response, err := client.Do(stop); err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("service stop status = %+v err=%v", response, err)
	} else {
		_ = response.Body.Close()
	}
}

func TestServerLocalModelsStopAndShutdownOptions(t *testing.T) {
	t.Run("POST /localmodels/stop delegates options and returns summary", func(t *testing.T) {
		controller := &fakeController{
			stopModelsResult: map[string]any{"ok": true, "unloaded_models": []string{"qwen3-4b:Q4_K_M"}},
		}
		dir := controlTestDirectory(t)
		server, err := New(dir, controller)
		if err != nil {
			t.Fatal(err)
		}
		if err := server.Start(); err != nil {
			t.Fatal(err)
		}
		defer server.Close(context.Background())

		resp, err := Call(context.Background(), dir, http.MethodPost, "/localmodels/stop", json.RawMessage(`{"timeout_ms":15000,"state_dir":"/tmp/state"}`))
		if err != nil {
			t.Fatalf("Call /localmodels/stop: %v", err)
		}
		if resp.Status != http.StatusOK {
			t.Fatalf("status=%d body=%s", resp.Status, string(resp.Body))
		}
		var env struct {
			OK   bool           `json:"ok"`
			Data map[string]any `json:"data"`
		}
		if err := json.Unmarshal(resp.Body, &env); err != nil || !env.OK || env.Data["ok"] != true {
			t.Fatalf("unexpected envelope: %s", string(resp.Body))
		}
		controller.stopModelsMu.Lock()
		gotOpts := controller.stopModelsOpts
		controller.stopModelsMu.Unlock()
		if gotOpts.TimeoutMs != 15000 || gotOpts.StateDir != "/tmp/state" {
			t.Fatalf("gotOpts = %+v", gotOpts)
		}
	})

	t.Run("POST /localmodels/stop returns 409 on state dir mismatch", func(t *testing.T) {
		controller := &fakeController{stopModelsErr: ErrLocalModelsStateMismatch}
		dir := controlTestDirectory(t)
		server, err := New(dir, controller)
		if err != nil {
			t.Fatal(err)
		}
		if err := server.Start(); err != nil {
			t.Fatal(err)
		}
		defer server.Close(context.Background())

		resp, err := Call(context.Background(), dir, http.MethodPost, "/localmodels/stop", json.RawMessage(`{"state_dir":"/other"}`))
		if err != nil {
			t.Fatalf("Call /localmodels/stop: %v", err)
		}
		if resp.Status != http.StatusConflict {
			t.Fatalf("status=%d, want 409, body=%s", resp.Status, string(resp.Body))
		}
	})

	t.Run("POST /shutdown defaults stop_localmodels to false and honors true", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			body json.RawMessage
			want bool
		}{
			{name: "empty body defaults false", body: nil, want: false},
			{name: "explicit false", body: json.RawMessage(`{"stop_localmodels":false}`), want: false},
			{name: "explicit true", body: json.RawMessage(`{"stop_localmodels":true}`), want: true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				controller := &fakeController{shutdownDone: make(chan ShutdownOptions, 1)}
				dir := controlTestDirectory(t)
				server, err := New(dir, controller)
				if err != nil {
					t.Fatal(err)
				}
				if err := server.Start(); err != nil {
					t.Fatal(err)
				}
				defer server.Close(context.Background())

				resp, err := Call(context.Background(), dir, http.MethodPost, "/shutdown", tc.body)
				if err != nil {
					t.Fatalf("Call /shutdown: %v", err)
				}
				if resp.Status != http.StatusOK {
					t.Fatalf("status=%d body=%s", resp.Status, string(resp.Body))
				}
				select {
				case opts := <-controller.shutdownDone:
					if opts.StopLocalModels != tc.want {
						t.Fatalf("StopLocalModels = %v, want %v", opts.StopLocalModels, tc.want)
					}
				case <-time.After(2 * time.Second):
					t.Fatal("timed out waiting for shutdown callback")
				}
			})
		}
	})

	t.Run("POST /shutdown rejects unknown fields", func(t *testing.T) {
		controller := &fakeController{shutdownDone: make(chan ShutdownOptions, 1)}
		dir := controlTestDirectory(t)
		server, err := New(dir, controller)
		if err != nil {
			t.Fatal(err)
		}
		if err := server.Start(); err != nil {
			t.Fatal(err)
		}
		defer server.Close(context.Background())

		resp, err := Call(context.Background(), dir, http.MethodPost, "/shutdown", json.RawMessage(`{"unknown":true}`))
		if err != nil {
			t.Fatalf("Call /shutdown: %v", err)
		}
		if resp.Status != http.StatusBadRequest || controller.shutdown.Load() {
			t.Fatalf("status=%d shutdown=%v", resp.Status, controller.shutdown.Load())
		}
	})
}
