package app

import (
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// getLocalComputerDownloadSource shows the Computer's download source to a Tenant member.
func (a *App) getLocalComputerDownloadSource(c *gin.Context) {
	computer, viewerID, ok := lookupDownloadSourceComputer(a, c)
	if !ok {
		return
	}
	view := httpapi.DownloadSourceView{
		ComputerId: computer.ComputerID, ViewerIsOwner: computer.Owner.OwnerActorID == viewerID,
		Online: localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()), Preference: httpapi.DownloadSourcePreferenceAuto,
	}
	if !view.ViewerIsOwner || !view.Online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}
	management, ok := a.downloadSourceManagement(c)
	if !ok {
		return
	}
	state, err := management.LocalComputerDownloadSource(c.Request.Context(), modelSourceTarget(computer))
	if !a.finishDownloadSource(c, &view, state, err, true) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

// setLocalComputerDownloadSource stores the owner's download source preference.
func (a *App) setLocalComputerDownloadSource(c *gin.Context) {
	var request httpapi.DownloadSourcePreferenceRequest
	if err := decodeJSON(c, &request); err != nil || !request.Preference.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "preference must be auto, cn, or global")
		return
	}
	computer, ok := a.ownedOnlineDownloadSourceComputer(c)
	if !ok {
		return
	}
	management, ok := a.downloadSourceManagement(c)
	if !ok {
		return
	}
	state, err := management.SetLocalComputerDownloadSource(c.Request.Context(), modelSourceTarget(computer), nodeservicesinternal.DownloadSourcePreference(request.Preference))
	view := httpapi.DownloadSourceView{
		ComputerId: computer.ComputerID, ViewerIsOwner: true, Online: true, Preference: request.Preference,
	}
	if !a.finishDownloadSource(c, &view, state, err, false) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

// redetectLocalComputerDownloadSource clears an automatic download-source cache.
func (a *App) redetectLocalComputerDownloadSource(c *gin.Context) {
	computer, ok := a.ownedOnlineDownloadSourceComputer(c)
	if !ok {
		return
	}
	management, ok := a.downloadSourceManagement(c)
	if !ok {
		return
	}
	state, err := management.RedetectLocalComputerDownloadSource(c.Request.Context(), modelSourceTarget(computer))
	view := httpapi.DownloadSourceView{
		ComputerId: computer.ComputerID, ViewerIsOwner: true, Online: true, Preference: httpapi.DownloadSourcePreferenceAuto,
	}
	if !a.finishDownloadSource(c, &view, state, err, false) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func (a *App) finishDownloadSource(c *gin.Context, view *httpapi.DownloadSourceView, state nodeservicesinternal.DownloadSourceState, err error, allowOffline bool) bool {
	if err == nil {
		applyDownloadSource(view, state)
		return true
	}
	var refusal *roomagent.DownloadSourceError
	switch {
	case errors.Is(err, roomagent.ErrLocalComputerOffline):
		if allowOffline {
			view.Online = false
			return true
		}
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline")
		return false
	case errors.Is(err, roomagent.ErrLocalComputerNotFound):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
	case errors.As(err, &refusal):
		a.writeDownloadSourceRefusal(c, refusal)
	default:
		a.internalError(c, "download source", err)
	}
	return false
}

func (a *App) writeDownloadSourceRefusal(c *gin.Context, refusal *roomagent.DownloadSourceError) {
	switch refusal.Code {
	case "env_forced", "ENV_FORCED":
		a.writeError(c, http.StatusConflict, "DOWNLOAD_SOURCE_ENV_FORCED", "SIMPLEX_REGION overrides the download source")
	case "download_source_unavailable", "DOWNLOAD_SOURCE_UNAVAILABLE":
		a.writeError(c, http.StatusServiceUnavailable, "DOWNLOAD_SOURCE_UNAVAILABLE", "This Computer cannot change its download source")
	case "invalid_download_source":
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "preference must be auto, cn, or global")
	default:
		a.writeError(c, http.StatusBadGateway, "DOWNLOAD_SOURCE_FAILED", "The Computer could not change its download source")
	}
}

func (a *App) ownedOnlineDownloadSourceComputer(c *gin.Context) (agentruntimestate.LocalComputer, bool) {
	computer, viewerID, ok := lookupDownloadSourceComputer(a, c)
	switch {
	case !ok:
		return agentruntimestate.LocalComputer{}, false
	case computer.Owner.OwnerActorID != viewerID:
		a.writeError(c, http.StatusForbidden, "DOWNLOAD_SOURCE_FORBIDDEN", "Only the Computer's owner can change its download source")
		return agentruntimestate.LocalComputer{}, false
	case !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()):
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline")
		return agentruntimestate.LocalComputer{}, false
	}
	return computer, true
}

func (a *App) downloadSourceManagement(c *gin.Context) (roomagent.DownloadSourceManagement, bool) {
	management, ok := a.localComputers.(roomagent.DownloadSourceManagement)
	if !ok || a.agents == nil {
		a.writeError(c, http.StatusServiceUnavailable, "DOWNLOAD_SOURCE_UNAVAILABLE", "Download source is unavailable")
		return nil, false
	}
	return management, true
}

// lookupDownloadSourceComputer resolves the Computer for these handlers.
var lookupDownloadSourceComputer = func(a *App, c *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
	return a.modelSourceComputer(c)
}

func applyDownloadSource(view *httpapi.DownloadSourceView, state nodeservicesinternal.DownloadSourceState) {
	view.Preference = httpapi.DownloadSourcePreference(state.Preference)
	view.EnvForced = state.EnvForced
	if state.EffectiveRegion != nil {
		region := httpapi.DownloadSourceRegion(*state.EffectiveRegion)
		view.EffectiveRegion = &region
	}
	if state.Method != nil {
		method := httpapi.DownloadSourceMethod(*state.Method)
		view.Method = &method
	}
	if state.ResolvedAt != nil {
		resolved := state.ResolvedAt.UTC()
		view.ResolvedAt = &resolved
	}
}
