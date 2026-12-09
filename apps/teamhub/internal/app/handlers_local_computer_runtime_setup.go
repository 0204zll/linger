package app

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxRuntimeSetupMessageLength = 512
	maxRuntimeSetupAuthURLLength = 2048
	maxRuntimeSetupUserCodeLen   = 64
)

type runtimeSetupFailureMapping struct {
	status      int
	code        string
	fallback    string
	allowDetail bool
}

// runtimeSetupFailureCodes whitelists structured Daemon failure codes exposed
// on the public Product API; any unlisted code collapses to RUNTIME_SETUP_FAILED.
var runtimeSetupFailureCodes = map[string]runtimeSetupFailureMapping{
	"RUNTIME_SETUP_UNSUPPORTED": {
		status:      http.StatusConflict,
		code:        "RUNTIME_SETUP_UNSUPPORTED",
		fallback:    "Upgrade Linger on this Computer to use one-click setup",
		allowDetail: true,
	},
	"RUNTIME_SETUP_FORBIDDEN": {
		status:   http.StatusForbidden,
		code:     "RUNTIME_SETUP_FORBIDDEN",
		fallback: "Only the Computer's owner can manage its runtimes",
	},
	"RUNTIME_NOT_ENABLED": {
		status:   http.StatusConflict,
		code:     "RUNTIME_NOT_ENABLED",
		fallback: "This AI runtime is not enabled on this Computer",
	},
	"RUNTIME_NOT_INSTALLED": {
		status:      http.StatusConflict,
		code:        "RUNTIME_NOT_INSTALLED",
		fallback:    "Install this AI runtime before signing in",
		allowDetail: true,
	},
	"RUNTIME_SETUP_BUSY": {
		status:      http.StatusConflict,
		code:        "RUNTIME_SETUP_BUSY",
		fallback:    "Another runtime setup task is already in progress",
		allowDetail: true,
	},
	"RUNTIME_SETUP_TIMEOUT": {
		status:   http.StatusServiceUnavailable,
		code:     "RUNTIME_SETUP_TIMEOUT",
		fallback: "Local Computer did not answer in time",
	},
	"RUNTIME_SETUP_INVALID": {
		status:   http.StatusBadRequest,
		code:     "INVALID_RUNTIME_SETUP_REQUEST",
		fallback: "Runtime setup request is invalid",
	},
	"RUNTIME_SETUP_CANCELED": {
		status:   http.StatusConflict,
		code:     "RUNTIME_SETUP_CANCELED",
		fallback: "Runtime setup was canceled",
	},
	"RUNTIME_INSTALL_FAILED": {
		status:      http.StatusBadGateway,
		code:        "RUNTIME_INSTALL_FAILED",
		fallback:    "Local Computer could not install the runtime",
		allowDetail: true,
	},
	"RUNTIME_UPDATE_FAILED": {
		status:      http.StatusBadGateway,
		code:        "RUNTIME_UPDATE_FAILED",
		fallback:    "Local Computer could not update the runtime",
		allowDetail: true,
	},
	"RUNTIME_PLAN_REFUSED": {
		status:      http.StatusBadGateway,
		code:        "RUNTIME_PLAN_REFUSED",
		fallback:    "Local Computer refused the runtime installation plan",
		allowDetail: true,
	},
	"RUNTIME_ACTION_FAILED": {
		status:      http.StatusBadGateway,
		code:        "RUNTIME_ACTION_FAILED",
		fallback:    "Local Computer could not complete the runtime installation action",
		allowDetail: true,
	},
	"LOCALMODELS_RUNTIME_UNAVAILABLE": {
		status:      http.StatusBadGateway,
		code:        "LOCALMODELS_RUNTIME_UNAVAILABLE",
		fallback:    "Runtime installer tool is unavailable on this Computer",
		allowDetail: true,
	},
	"HARNESS_DOWNLOAD_FAILED": {
		status:      http.StatusBadGateway,
		code:        "HARNESS_DOWNLOAD_FAILED",
		fallback:    "Local Computer could not download the runtime",
		allowDetail: true,
	},
	"RUNTIME_VERSION_TIMEOUT": {
		status:      http.StatusBadGateway,
		code:        "RUNTIME_VERSION_TIMEOUT",
		fallback:    "Runtime version verification timed out",
		allowDetail: true,
	},
	"RUNTIME_VERSION_EXECUTION_FAILED": {
		status:      http.StatusBadGateway,
		code:        "RUNTIME_VERSION_EXECUTION_FAILED",
		fallback:    "Runtime version verification failed",
		allowDetail: true,
	},
	"RUNTIME_VERSION_MISMATCH": {
		status:      http.StatusBadGateway,
		code:        "RUNTIME_VERSION_MISMATCH",
		fallback:    "Installed runtime did not report an approved version",
		allowDetail: true,
	},
	"RUNTIME_DIAGNOSTIC_FAILED": {
		status:      http.StatusBadGateway,
		code:        "RUNTIME_DIAGNOSTIC_FAILED",
		fallback:    "Runtime failed verification after setup",
		allowDetail: true,
	},
	"RUNTIME_LOGIN_FAILED": {
		status:      http.StatusBadGateway,
		code:        "RUNTIME_LOGIN_FAILED",
		fallback:    "Local Computer could not complete sign-in",
		allowDetail: true,
	},
	"RUNTIME_LOGIN_TIMEOUT": {
		status:      http.StatusBadGateway,
		code:        "RUNTIME_LOGIN_TIMEOUT",
		fallback:    "Timed out waiting for sign-in to complete",
		allowDetail: true,
	},
	"RUNTIME_SETUP_FAILED": {
		status:      http.StatusBadGateway,
		code:        "RUNTIME_SETUP_FAILED",
		fallback:    "Local Computer could not complete runtime setup",
		allowDetail: true,
	},
}

func (a *App) getLocalComputerRuntimeSetup(c *gin.Context) {
	runtimeKind := c.Param("runtimeType")
	if !isManagedSetupRuntime(runtimeKind) {
		a.writeError(c, http.StatusBadRequest, "INVALID_RUNTIME_SETUP_REQUEST", getLocalComputerRuntimeSetupErrorMessage())
		return
	}
	a.forwardLocalComputerRuntimeSetup(c, roomagent.LocalRuntimeSetupCommand{
		Runtime: runtimeKind,
		Action:  roomagent.LocalRuntimeSetupStatusAction,
	})
}

func (a *App) actOnLocalComputerRuntimeSetup(c *gin.Context) {
	var request httpapi.RuntimeSetupRequest
	if err := decodeJSON(c, &request); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Runtime setup request is invalid")
		return
	}
	runtimeKind := string(request.Runtime)
	action := roomagent.LocalRuntimeSetupAction(request.Action)
	validAction := action == roomagent.LocalRuntimeSetupInstallAction ||
		action == roomagent.LocalRuntimeSetupUpdateAction ||
		action == roomagent.LocalRuntimeSetupLoginAction ||
		action == roomagent.LocalRuntimeSetupSubmitCodeAction ||
		action == roomagent.LocalRuntimeSetupCancelAction
	if !isManagedSetupRuntime(runtimeKind) || !validAction {
		a.writeError(c, http.StatusBadRequest, "INVALID_RUNTIME_SETUP_REQUEST", "Runtime setup request is invalid")
		return
	}
	var method string
	if request.Method != nil {
		if action != roomagent.LocalRuntimeSetupLoginAction {
			a.writeError(c, http.StatusBadRequest, "INVALID_RUNTIME_SETUP_REQUEST", "Runtime login method is only valid for login")
			return
		}
		method = strings.TrimSpace(string(*request.Method))
		if method != "" && method != "browser" && method != "device" {
			a.writeError(c, http.StatusBadRequest, "INVALID_RUNTIME_SETUP_REQUEST", "Runtime login method is invalid")
			return
		}
	}
	var code string
	if request.Code != nil {
		if action != roomagent.LocalRuntimeSetupSubmitCodeAction {
			a.writeError(c, http.StatusBadRequest, "INVALID_RUNTIME_SETUP_REQUEST", "Authorization code is only valid for submit_code")
			return
		}
		code = trimmedOptionalString(request.Code)
	}
	if action == roomagent.LocalRuntimeSetupSubmitCodeAction {
		if code == "" || len(code) > 4096 {
			a.writeError(c, http.StatusBadRequest, "INVALID_RUNTIME_SETUP_REQUEST", "Authorization code is invalid")
			return
		}
	}
	a.forwardLocalComputerRuntimeSetup(c, roomagent.LocalRuntimeSetupCommand{
		Runtime: runtimeKind,
		Action:  action,
		Method:  method,
		Code:    code,
	})
}

func trimmedOptionalString(value *string) string {
	if value == nil {
		return ""
	}
	return strings.TrimSpace(*value)
}

func getLocalComputerRuntimeSetupErrorMessage() string {
	return "Runtime setup request specifies an unsupported runtime"
}

func isManagedSetupRuntime(runtimeKind string) bool {
	switch runtimeKind {
	case "codex", "claude", "antigravity":
		return true
	default:
		return false
	}
}

func (a *App) forwardLocalComputerRuntimeSetup(c *gin.Context, command roomagent.LocalRuntimeSetupCommand) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	ownerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	reader := a.localModelsReader()
	if reader == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RUNTIME_SETUP_UNAVAILABLE", "Runtime setup is unavailable")
		return
	}
	computer, err := reader.GetLocalComputer(c.Request.Context(), computerID)
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && (computer.Owner.TenantID != tenantID || computer.Status == "removed"):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return
	case err != nil:
		a.internalError(c, "read Local Computer for runtime setup", err)
		return
	}
	if computer.Owner.OwnerActorID != ownerID {
		a.writeError(c, http.StatusForbidden, "RUNTIME_SETUP_FORBIDDEN", "Only the Computer's owner can manage its runtimes")
		return
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline")
		return
	}
	manager, ok := a.localComputers.(roomagent.RuntimeSetupManagement)
	if !ok || manager == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RUNTIME_SETUP_UNAVAILABLE", "Runtime setup is unavailable")
		return
	}
	command.TenantID, command.OwnerActorID, command.ComputerID = tenantID, ownerID, computerID
	status, err := manager.LocalComputerRuntimeSetup(c.Request.Context(), command)
	if err != nil {
		a.writeLocalComputerRuntimeSetupError(c, command.Action, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, runtimeSetupStatusModel(status))
}

func (a *App) writeLocalComputerRuntimeSetupError(c *gin.Context, action roomagent.LocalRuntimeSetupAction, err error) {
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerRuntimeSetupInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_RUNTIME_SETUP_REQUEST", "Runtime setup request is invalid")
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline")
	case errors.Is(err, roomagent.ErrLocalComputerRuntimeSetupUnsupported):
		a.writeError(c, http.StatusConflict, "RUNTIME_SETUP_UNSUPPORTED", "Upgrade Linger on this Computer to use one-click setup")
	case errors.Is(err, roomagent.ErrLocalComputerRuntimeSetupTimeout):
		a.writeError(c, http.StatusServiceUnavailable, "RUNTIME_SETUP_TIMEOUT", "Local Computer did not answer in time")
	case errors.Is(err, context.Canceled) && c.Request != nil && c.Request.Context().Err() != nil:
		a.logger.Info("runtime_setup.canceled", "action", string(action))
		a.writeError(c, http.StatusServiceUnavailable, "RUNTIME_SETUP_TIMEOUT", "Runtime setup request was canceled")
	case errors.Is(err, roomagent.ErrLocalComputerRuntimeSetupFailed):
		var typed *roomagent.LocalRuntimeSetupError
		if errors.As(err, &typed) {
			if mapped, known := runtimeSetupFailureCodes[typed.Code]; known {
				message := mapped.fallback
				if mapped.allowDetail {
					if safe := safeRuntimeSetupMessage(typed.Message); safe != "" {
						message = safe
					}
				}
				a.writeError(c, mapped.status, mapped.code, message)
				return
			}
			a.logger.Warn("runtime_setup.unmapped_failure", "action", string(action), "daemon_code", typed.Code)
		}
		a.writeError(c, http.StatusBadGateway, "RUNTIME_SETUP_FAILED", "Local Computer could not complete runtime setup")
	default:
		a.logger.Error("runtime_setup.failed", "action", string(action), "error", err)
		a.writeError(c, http.StatusServiceUnavailable, "RUNTIME_SETUP_UNAVAILABLE", "Runtime setup is unavailable")
	}
}

func safeRuntimeSetupMessage(message string) string {
	cleaned := scrubComputerMessage(message)
	if cleaned == "" {
		return ""
	}
	if len(cleaned) <= maxRuntimeSetupMessageLength {
		return cleaned
	}
	cut := maxRuntimeSetupMessageLength
	for cut > 0 && !utf8.RuneStart(cleaned[cut]) {
		cut--
	}
	return strings.TrimSpace(cleaned[:cut])
}

func runtimeSetupStatusModel(status nodeservicesinternal.RuntimeSetupStatus) httpapi.RuntimeSetupStatus {
	model := httpapi.RuntimeSetupStatus{
		Runtime:     httpapi.ManagedSetupRuntime(status.Runtime),
		Phase:       httpapi.RuntimeSetupPhase(status.Phase),
		AcceptsCode: status.AcceptsCode,
	}
	if status.AuthUrl != nil {
		trimmed := strings.TrimSpace(*status.AuthUrl)
		if strings.HasPrefix(trimmed, "https://") && len(trimmed) <= maxRuntimeSetupAuthURLLength {
			model.AuthUrl = &trimmed
		}
	}
	if status.UserCode != nil {
		trimmed := strings.TrimSpace(*status.UserCode)
		if trimmed != "" && len(trimmed) <= maxRuntimeSetupUserCodeLen {
			model.UserCode = &trimmed
		}
	}
	if status.Progress != nil {
		model.Progress = &httpapi.RuntimeSetupProgress{
			Completed: status.Progress.Completed,
			Total:     status.Progress.Total,
		}
	}
	if status.Error != nil {
		code := "RUNTIME_SETUP_FAILED"
		message := "Local Computer could not complete runtime setup"
		if mapped, known := runtimeSetupFailureCodes[status.Error.Code]; known {
			code = mapped.code
			message = mapped.fallback
			if mapped.allowDetail {
				if safe := safeRuntimeSetupMessage(status.Error.Message); safe != "" {
					message = safe
				}
			}
		}
		model.Error = &httpapi.RuntimeSetupError{
			Code:      code,
			Message:   message,
			Retryable: status.Error.Retryable,
		}
	}
	return model
}
