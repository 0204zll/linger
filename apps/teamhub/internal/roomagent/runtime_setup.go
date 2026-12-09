package roomagent

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

// Errors returned by managed runtime setup requests.
var (
	ErrLocalComputerRuntimeSetupInvalid     = errors.New("Local Computer runtime setup request is invalid")
	ErrLocalComputerRuntimeSetupUnsupported = errors.New("Local Computer does not support one-click runtime setup")
	ErrLocalComputerRuntimeSetupFailed      = errors.New("Local Computer runtime setup command failed")
	ErrLocalComputerRuntimeSetupTimeout     = errors.New("Local Computer did not answer the runtime setup command")
)

// LocalRuntimeSetupAction selects what a managed runtime setup command does.
type LocalRuntimeSetupAction string

// Supported managed runtime setup actions.
const (
	LocalRuntimeSetupStatusAction     LocalRuntimeSetupAction = "status"
	LocalRuntimeSetupInstallAction    LocalRuntimeSetupAction = "install"
	LocalRuntimeSetupUpdateAction     LocalRuntimeSetupAction = "update"
	LocalRuntimeSetupLoginAction      LocalRuntimeSetupAction = "login"
	LocalRuntimeSetupSubmitCodeAction LocalRuntimeSetupAction = "submit_code"
	LocalRuntimeSetupCancelAction     LocalRuntimeSetupAction = "cancel"
)

// LocalRuntimeSetupCommand targets one managed runtime on an owner's Computer.
type LocalRuntimeSetupCommand struct {
	TenantID, OwnerActorID, ComputerID string
	Runtime                            string
	Action                             LocalRuntimeSetupAction
	Method                             string
	Code                               string
}

// LocalRuntimeSetupError carries the Computer's structured failure code.
type LocalRuntimeSetupError struct {
	Code    string
	Message string
}

func (e *LocalRuntimeSetupError) Error() string {
	return ErrLocalComputerRuntimeSetupFailed.Error() + ": " + e.Code
}

// Is matches ErrLocalComputerRuntimeSetupFailed for error classification.
func (e *LocalRuntimeSetupError) Is(target error) bool {
	return target == ErrLocalComputerRuntimeSetupFailed
}

// RuntimeSetupManagement installs or updates managed local runtimes and drives
// web OAuth or API key sign-in on an owner's connected Computer.
type RuntimeSetupManagement interface {
	LocalComputerRuntimeSetup(ctx context.Context, command LocalRuntimeSetupCommand) (nodeservicesinternal.RuntimeSetupStatus, error)
}

// LocalComputerRuntimeSetup forwards one runtime setup request to the owner's Computer.
func (g *HTTPGateway) LocalComputerRuntimeSetup(ctx context.Context, command LocalRuntimeSetupCommand) (nodeservicesinternal.RuntimeSetupStatus, error) {
	if !opaqueIDPattern.MatchString(command.TenantID) || !opaqueIDPattern.MatchString(command.OwnerActorID) || !opaqueIDPattern.MatchString(command.ComputerID) {
		return nodeservicesinternal.RuntimeSetupStatus{}, ErrLocalComputerNotFound
	}
	var (
		status *nodeservicesinternal.RuntimeSetupStatus
		code   int
		body   *nodeservicesinternal.ErrorResponse
		err    error
	)
	if command.Action == LocalRuntimeSetupStatusAction {
		var response *nodeservicesinternal.GetLocalComputerRuntimeSetupResponse
		response, err = g.browserClient.GetLocalComputerRuntimeSetupWithResponse(
			ctx, command.TenantID, command.OwnerActorID, command.ComputerID,
			nodeservicesinternal.ManagedSetupRuntime(command.Runtime),
		)
		if err == nil {
			status, code, body = response.JSON200, response.StatusCode(), firstError(response.JSON400, response.JSON409, response.JSON502, response.JSON503)
		}
	} else {
		request := nodeservicesinternal.RuntimeSetupRequest{
			Runtime: nodeservicesinternal.ManagedSetupRuntime(command.Runtime),
			Action:  nodeservicesinternal.RuntimeSetupAction(command.Action),
		}
		if command.Method != "" {
			method := nodeservicesinternal.RuntimeSetupLoginMethod(command.Method)
			request.Method = &method
		}
		if command.Code != "" {
			code := command.Code
			request.Code = &code
		}
		var response *nodeservicesinternal.ActOnLocalComputerRuntimeSetupResponse
		response, err = g.browserClient.ActOnLocalComputerRuntimeSetupWithResponse(
			ctx, command.TenantID, command.OwnerActorID, command.ComputerID, request,
		)
		if err == nil {
			status, code, body = response.JSON200, response.StatusCode(), firstError(response.JSON400, response.JSON409, response.JSON502, response.JSON503)
		}
	}
	if err != nil {
		return nodeservicesinternal.RuntimeSetupStatus{}, fmt.Errorf("runtime setup %s: %w", command.Action, err)
	}
	if code == http.StatusOK && status != nil {
		return *status, nil
	}
	switch code {
	case http.StatusBadRequest:
		return nodeservicesinternal.RuntimeSetupStatus{}, ErrLocalComputerRuntimeSetupInvalid
	case http.StatusNotFound:
		return nodeservicesinternal.RuntimeSetupStatus{}, ErrLocalComputerNotFound
	case http.StatusConflict:
		return nodeservicesinternal.RuntimeSetupStatus{}, ErrLocalComputerRuntimeSetupUnsupported
	case http.StatusBadGateway:
		if body != nil && body.Error.Code != "" {
			return nodeservicesinternal.RuntimeSetupStatus{}, &LocalRuntimeSetupError{Code: body.Error.Code, Message: body.Error.Message}
		}
		return nodeservicesinternal.RuntimeSetupStatus{}, ErrLocalComputerRuntimeSetupFailed
	case http.StatusServiceUnavailable:
		if body != nil && strings.EqualFold(body.Error.Code, "LOCAL_COMPUTER_OFFLINE") {
			return nodeservicesinternal.RuntimeSetupStatus{}, ErrLocalComputerOffline
		}
		if body != nil && strings.EqualFold(body.Error.Code, "RUNTIME_SETUP_TIMEOUT") {
			return nodeservicesinternal.RuntimeSetupStatus{}, ErrLocalComputerRuntimeSetupTimeout
		}
	}
	return nodeservicesinternal.RuntimeSetupStatus{}, fmt.Errorf("AgentManagement returned status %d for runtime setup %s", code, command.Action)
}
