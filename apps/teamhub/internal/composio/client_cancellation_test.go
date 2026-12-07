package composio

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestComposioRequestsPreserveCancellation(t *testing.T) {
	for _, phase := range []string{"before headers", "during body"} {
		for _, operation := range []string{"read", "single attempt"} {
			t.Run(operation+"/"+phase, func(t *testing.T) {
				started := make(chan struct{})
				release := make(chan struct{})
				server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
					_, _ = io.Copy(io.Discard, request.Body)
					if phase == "during body" {
						response.Header().Set("Content-Type", "application/json")
						_, _ = response.Write([]byte(`{"pending":`))
						response.(http.Flusher).Flush()
					}
					if phase == "before headers" {
						close(started)
					}
					select {
					case <-request.Context().Done():
					case <-release:
					}
				}))
				defer server.Close()
				defer close(release)
				httpClient := server.Client()
				if phase == "during body" {
					httpClient.Transport = cancellationObservedTransport{RoundTripper: httpClient.Transport, started: started}
				}
				client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: httpClient, RetryLimit: -1})
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				done := make(chan error, 1)
				go func() {
					var err error
					if operation == "read" {
						_, err = client.GetTool(ctx, "tool", "version")
					} else {
						_, err = client.RequestFileUpload(ctx, FileUploadRequest{Filename: "file.txt"})
					}
					done <- err
				}()
				select {
				case <-started:
				case <-time.After(5 * time.Second):
					t.Fatal("request did not reach the server")
				}
				cancel()
				select {
				case err := <-done:
					if !errors.Is(err, context.Canceled) {
						t.Fatalf("cancelled request returned %v; want context.Canceled", err)
					}
				case <-time.After(5 * time.Second):
					t.Fatal("request did not stop after cancellation")
				}
			})
		}
	}
}

// cancellationObservedTransport keeps real HTTP while observing the first body read.
type cancellationObservedTransport struct {
	http.RoundTripper
	started chan struct{}
}

// RoundTrip adds a read notification without changing the response bytes.
func (transport cancellationObservedTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	response, err := transport.RoundTripper.RoundTrip(request)
	if err == nil {
		response.Body = &cancellationObservedBody{ReadCloser: response.Body, started: transport.started}
	}
	return response, err
}

// cancellationObservedBody lets cancellation target decoding rather than header receipt.
type cancellationObservedBody struct {
	io.ReadCloser
	started chan struct{}
	once    sync.Once
}

// Read announces decoding once, then delegates to the original network body.
func (body *cancellationObservedBody) Read(buffer []byte) (int, error) {
	body.once.Do(func() { close(body.started) })
	return body.ReadCloser.Read(buffer)
}
