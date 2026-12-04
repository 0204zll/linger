package roomagent

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

const localDownloadSourceTimeout = 20 * time.Second

// DownloadSourceError is a refusal from the Computer or Agent Service.
type DownloadSourceError struct {
	Code    string
	Message string
}

func (e *DownloadSourceError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return e.Code
}

// DownloadSourceManagement reads and changes a Computer's download source.
type DownloadSourceManagement interface {
	LocalComputerDownloadSource(ctx context.Context, target ModelSourceTarget) (nodeservicesinternal.DownloadSourceState, error)
	SetLocalComputerDownloadSource(ctx context.Context, target ModelSourceTarget, preference nodeservicesinternal.DownloadSourcePreference) (nodeservicesinternal.DownloadSourceState, error)
	RedetectLocalComputerDownloadSource(ctx context.Context, target ModelSourceTarget) (nodeservicesinternal.DownloadSourceState, error)
}

// LocalComputerDownloadSource reads the Computer's download source without probing.
func (g *HTTPGateway) LocalComputerDownloadSource(ctx context.Context, target ModelSourceTarget) (nodeservicesinternal.DownloadSourceState, error) {
	return g.downloadSource(ctx, target, func(ctx context.Context) (*nodeservicesinternal.DownloadSourceState, int, *nodeservicesinternal.ErrorResponse, error) {
		response, err := g.modelSourceClient.GetLocalComputerDownloadSourceWithResponse(ctx, target.TenantID, target.OwnerActorID, target.ComputerID)
		if err != nil {
			return nil, 0, nil, err
		}
		return response.JSON200, response.StatusCode(), firstError(response.JSON404, response.JSON409, response.JSON502, response.JSON503), nil
	})
}

// SetLocalComputerDownloadSource writes a user preference or clears it for auto.
func (g *HTTPGateway) SetLocalComputerDownloadSource(ctx context.Context, target ModelSourceTarget, preference nodeservicesinternal.DownloadSourcePreference) (nodeservicesinternal.DownloadSourceState, error) {
	body := nodeservicesinternal.DownloadSourcePreferenceRequest{Preference: preference}
	return g.downloadSource(ctx, target, func(ctx context.Context) (*nodeservicesinternal.DownloadSourceState, int, *nodeservicesinternal.ErrorResponse, error) {
		response, err := g.modelSourceClient.SetLocalComputerDownloadSourceWithResponse(ctx, target.TenantID, target.OwnerActorID, target.ComputerID, body)
		if err != nil {
			return nil, 0, nil, err
		}
		return response.JSON200, response.StatusCode(), firstError(response.JSON400, response.JSON404, response.JSON409, response.JSON502, response.JSON503), nil
	})
}

// RedetectLocalComputerDownloadSource drops a probe or fallback cache.
func (g *HTTPGateway) RedetectLocalComputerDownloadSource(ctx context.Context, target ModelSourceTarget) (nodeservicesinternal.DownloadSourceState, error) {
	return g.downloadSource(ctx, target, func(ctx context.Context) (*nodeservicesinternal.DownloadSourceState, int, *nodeservicesinternal.ErrorResponse, error) {
		response, err := g.modelSourceClient.RedetectLocalComputerDownloadSourceWithResponse(ctx, target.TenantID, target.OwnerActorID, target.ComputerID)
		if err != nil {
			return nil, 0, nil, err
		}
		return response.JSON200, response.StatusCode(), firstError(response.JSON404, response.JSON409, response.JSON502, response.JSON503), nil
	})
}

func (g *HTTPGateway) downloadSource(
	ctx context.Context,
	target ModelSourceTarget,
	call func(context.Context) (*nodeservicesinternal.DownloadSourceState, int, *nodeservicesinternal.ErrorResponse, error),
) (nodeservicesinternal.DownloadSourceState, error) {
	if !validModelSourceTarget(target) {
		return nodeservicesinternal.DownloadSourceState{}, ErrLocalComputerNotFound
	}
	probeCtx, cancel := context.WithTimeout(ctx, localDownloadSourceTimeout)
	defer cancel()
	state, status, body, err := call(probeCtx)
	if err != nil {
		return nodeservicesinternal.DownloadSourceState{}, fmt.Errorf("download source: %w", err)
	}
	if status == http.StatusOK && state != nil {
		return *state, nil
	}
	switch {
	case status == http.StatusNotFound:
		return nodeservicesinternal.DownloadSourceState{}, ErrLocalComputerNotFound
	case body != nil && (body.Error.Code == "local_computer_offline" || body.Error.Code == "LOCAL_COMPUTER_OFFLINE"):
		return nodeservicesinternal.DownloadSourceState{}, ErrLocalComputerOffline
	case body != nil && body.Error.Code != "":
		return nodeservicesinternal.DownloadSourceState{}, &DownloadSourceError{Code: body.Error.Code, Message: body.Error.Message}
	}
	return nodeservicesinternal.DownloadSourceState{}, fmt.Errorf("AgentManagement returned status %d for download source", status)
}
