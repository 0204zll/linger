package app

import (
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) changeEmail(c *gin.Context) {
	principal := currentPrincipal(c)
	var request httpapi.EmailChangeRequest
	if err := decodeJSON(c, &request); err != nil || request.CurrentPassword == nil || request.NewEmail == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "email change fields are invalid")
		return
	}
	if _, err := account.ValidateLoginEmail(request.NewEmail); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "enter a valid email address")
		return
	}
	// Take the hash permit before the transaction locks the Account row,
	// matching changePassword and login so the two never deadlock.
	var updatedEmail string
	release, err := a.passwordHashes.Acquire(c.Request.Context())
	if err == nil {
		updatedEmail, err = a.accounts.ChangeEmail(c.Request.Context(), account.EmailChange{
			AccountID:       principal.Session.AccountID,
			SessionID:       principal.Session.ID,
			CurrentPassword: *request.CurrentPassword,
			NewEmail:        request.NewEmail,
		})
		release()
	}
	outcome := "changed"
	var limited *account.RateLimitError
	switch {
	case errors.Is(err, account.ErrHashBusy):
		outcome = "hash_busy"
		writeRetryAfter(c, time.Second)
		a.writeError(c, http.StatusTooManyRequests, "RATE_LIMITED", "too many password checks are in progress; try again")
	case errors.Is(err, account.ErrInvalidEmail):
		outcome = "invalid_email"
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "enter a valid email address")
	case errors.Is(err, account.ErrEmailUnchanged):
		outcome = "unchanged"
		a.writeError(c, http.StatusBadRequest, "EMAIL_UNCHANGED", "new email must differ from the current email")
	case errors.Is(err, account.ErrInvalidEmailChange):
		outcome = "invalid_request"
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "email change fields are invalid")
	case errors.Is(err, account.ErrInvalidCurrentPassword):
		outcome = "invalid_current_password"
		a.writeError(c, http.StatusBadRequest, "INVALID_CURRENT_PASSWORD", "current password is incorrect")
	case errors.Is(err, account.ErrEmailAlreadyInUse):
		outcome = "conflict"
		a.writeError(c, http.StatusConflict, "EMAIL_ALREADY_IN_USE", "this email address is already in use")
	case errors.Is(err, account.ErrInactiveSession):
		outcome = "inactive_session"
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "authentication is invalid or expired")
	case errors.As(err, &limited):
		outcome = "rate_limited"
		writeRetryAfter(c, limited.RetryAfter)
		a.writeError(c, http.StatusTooManyRequests, "RATE_LIMITED", "wait before trying again")
	case err != nil:
		outcome = "failed"
		// Database errors may contain row values. Do not log raw errors or credentials.
		a.writeError(c, http.StatusInternalServerError, "INTERNAL_ERROR", "an unexpected error occurred")
	default:
		c.JSON(http.StatusOK, httpapi.EmailChangeResponse{Email: updatedEmail})
	}
	a.logger.Info("account email change", "account_id", principal.Session.AccountID, "session_id", principal.Session.ID, "outcome", outcome)
}
