package account

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// ErrInvalidEmailChange reports missing or malformed email-change request inputs.
var ErrInvalidEmailChange = errors.New("invalid email change")

// ErrEmailUnchanged reports that the requested login email matches the current one.
var ErrEmailUnchanged = errors.New("new email matches current email")

// ErrEmailAlreadyInUse reports that another Account already owns the requested email.
var ErrEmailAlreadyInUse = errors.New("email address is already in use")

// EmailChange carries an authenticated Account's request to replace its login email.
type EmailChange struct {
	AccountID       string
	SessionID       string
	CurrentPassword string
	NewEmail        string
}

// ValidateLoginEmail normalizes a login email address and enforces the domain
// and whitespace rules shared with local desktop credential storage.
func ValidateLoginEmail(value string) (string, error) {
	normalized, err := normalizeEmail(value)
	if err != nil {
		return "", ErrInvalidEmail
	}
	if strings.Count(normalized, "@") != 1 {
		return "", ErrInvalidEmail
	}
	for _, r := range normalized {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", ErrInvalidEmail
		}
	}
	at := strings.IndexByte(normalized, '@')
	domain := normalized[at+1:]
	if !strings.Contains(domain, ".") ||
		strings.HasPrefix(domain, ".") ||
		strings.HasSuffix(domain, ".") ||
		strings.Contains(domain, "..") {
		return "", ErrInvalidEmail
	}
	return normalized, nil
}

func validEmailChangePassword(input EmailChange) bool {
	return input.AccountID != "" &&
		input.SessionID != "" &&
		input.CurrentPassword != "" &&
		len(input.CurrentPassword) <= PasswordMaxBytes
}

// ChangeEmail serializes with login and password changes on the Account row,
// then locks and rechecks the authenticated Session. Never reverse this lock
// order. Unlike ChangePassword, active Sessions stay valid because the current
// device remains signed in; subsequent session lookups read the updated email
// directly from the accounts row.
func (l *Lifecycle) ChangeEmail(ctx context.Context, input EmailChange) (string, error) {
	if !validEmailChangePassword(input) {
		return "", ErrInvalidEmailChange
	}
	normalized, err := ValidateLoginEmail(input.NewEmail)
	if err != nil {
		return "", ErrInvalidEmail
	}
	tx, err := l.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	var currentEmail string
	var passwordHash string
	var windowStarted *time.Time
	var attempts *int
	err = tx.QueryRow(
		ctx,
		`select email,password_hash,password_change_window_started_at,password_change_attempts from accounts where id=$1 for update`,
		input.AccountID,
	).Scan(&currentEmail, &passwordHash, &windowStarted, &attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrInactiveSession
	}
	if err != nil {
		return "", err
	}
	// Lock before checking time: a Session may expire or be revoked while waiting.
	var expiresAt time.Time
	var revokedAt *time.Time
	err = tx.QueryRow(
		ctx,
		`select expires_at,revoked_at from auth_sessions where id=$1 and account_id=$2 for update`,
		input.SessionID,
		input.AccountID,
	).Scan(&expiresAt, &revokedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrInactiveSession
	}
	if err != nil {
		return "", err
	}
	var now time.Time
	if err := tx.QueryRow(ctx, `select clock_timestamp()`).Scan(&now); err != nil {
		return "", err
	}
	if revokedAt != nil || !expiresAt.After(now) {
		return "", ErrInactiveSession
	}
	if strings.EqualFold(currentEmail, normalized) {
		return "", ErrEmailUnchanged
	}

	// Share the PostgreSQL password-verification rate-limit window with
	// ChangePassword so callers cannot bypass the attempt cap via email change.
	windowStart, used := now, 0
	if windowStarted != nil && windowStarted.Add(passwordChangeWindow).After(now) {
		if *attempts >= passwordChangeLimit {
			return "", &RateLimitError{RetryAfter: windowStarted.Add(passwordChangeWindow).Sub(now)}
		}
		windowStart, used = *windowStarted, *attempts
	}
	if _, err := tx.Exec(
		ctx,
		`update accounts set password_change_window_started_at=$2,password_change_attempts=$3 where id=$1`,
		input.AccountID,
		windowStart,
		used+1,
	); err != nil {
		return "", err
	}
	verified, err := VerifyPassword(input.CurrentPassword, passwordHash)
	if err != nil {
		return "", err
	}
	if !verified {
		if err := tx.Commit(ctx); err != nil {
			return "", err
		}
		return "", ErrInvalidCurrentPassword
	}

	var taken bool
	if err := tx.QueryRow(
		ctx,
		`select exists(select 1 from accounts where lower(email)=lower($1) and id<>$2)`,
		normalized,
		input.AccountID,
	).Scan(&taken); err != nil {
		return "", err
	}
	if taken {
		return "", ErrEmailAlreadyInUse
	}

	if _, err := tx.Exec(ctx, `update accounts set email=$2 where id=$1`, input.AccountID, normalized); err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return "", ErrEmailAlreadyInUse
		}
		return "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", err
	}
	return normalized, nil
}
