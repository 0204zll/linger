import {
  ArrowRight02Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";

import {
  desktopDiagnostics,
  useDesktopLocalWorkspaceState,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { authMessages as m } from "./auth.messages";
import { AuthShell } from "./auth-shell";
import { safeAuthenticationReturnTo } from "./authentication-return-to";
import {
  clearDesktopLocalAccountSignedOut,
  desktopLocalAccount,
} from "./desktop-local-account";
import {
  type AuthenticationResult,
  useTeamHubAuthentication,
} from "./teamhub-authentication";

type AuthenticationController = ReturnType<typeof useTeamHubAuthentication>;

export function TeamHubLoginPage({
  onAuthenticated,
}: {
  onAuthenticated?: (result: AuthenticationResult) => Promise<void> | void;
}) {
  const [searchParams] = useSearchParams();
  const returnTo = safeAuthenticationReturnTo(searchParams.get("return_to"));
  const authentication = useTeamHubAuthentication({
    onAuthenticated,
    returnTo,
  });
  const workspaceState = useDesktopLocalWorkspaceState();
  const t = useT();
  const authenticationNotice =
    searchParams.get("reason") === "session-expired"
      ? t(m.sessionExpired)
      : null;

  if (workspaceState !== "remote") {
    return (
      <LocalWorkspaceLaunchSurface
        authentication={authentication}
        ready={workspaceState === "local"}
      />
    );
  }

  return (
    <AuthShell subtitle={t(m.loginSubtitle)} title={t(m.loginTitle)}>
      {authenticationNotice ? (
        <div className="mb-4">
          <FormFeedback tone="danger">{authenticationNotice}</FormFeedback>
        </div>
      ) : null}
      <AuthenticationForm authentication={authentication} />
    </AuthShell>
  );
}

function LocalWorkspaceLaunchSurface({
  authentication,
  ready,
}: {
  authentication: AuthenticationController;
  ready: boolean;
}) {
  const t = useT();
  const [phase, setPhase] = useState<"loading" | "recovery">("loading");
  const [attempt, setAttempt] = useState(0);
  const [diagnostics] = useState(desktopDiagnostics);
  const [savingDiagnostics, setSavingDiagnostics] = useState(false);
  const [diagnosticsFailed, setDiagnosticsFailed] = useState(false);
  const signInRef = useRef(authentication.signInWithDesktopAccount);
  useEffect(() => {
    signInRef.current = authentication.signInWithDesktopAccount;
  }, [authentication.signInWithDesktopAccount]);

  useEffect(() => {
    if (!ready) return;
    let active = true;
    clearDesktopLocalAccountSignedOut();
    const account = desktopLocalAccount();
    if (!account) {
      setPhase("recovery");
      return;
    }
    void (async () => {
      const available = await account.available().catch(() => false);
      if (!active) return;
      if (!available) {
        setPhase("recovery");
        return;
      }
      const ok = await signInRef.current(account);
      if (active && !ok) {
        setPhase("recovery");
      }
    })();
    return () => {
      active = false;
    };
  }, [attempt, ready]);

  function handleRetry() {
    setDiagnosticsFailed(false);
    setPhase("loading");
    setAttempt((current) => current + 1);
  }

  function handleSaveDiagnostics() {
    if (!diagnostics || savingDiagnostics) return;
    setDiagnosticsFailed(false);
    setSavingDiagnostics(true);
    void diagnostics
      .save()
      .catch(() => setDiagnosticsFailed(true))
      .finally(() => setSavingDiagnostics(false));
  }

  return (
    <main className="auth-local-stage flex min-h-dvh flex-col items-center justify-center bg-background px-6 py-12 text-foreground">
      {phase === "loading" ? (
        <section
          aria-live="polite"
          className="flex max-w-[380px] flex-col items-center text-center"
          role="status"
        >
          <div className="auth-local-icon">
            <img
              alt=""
              aria-hidden="true"
              className="size-full object-cover"
              draggable={false}
              src="/favicon.svg"
            />
          </div>
          <h1 className="mt-5 text-[17px] font-[580] tracking-[-0.015em] text-foreground">
            {t(m.localOpeningTitle)}
          </h1>
          <p className="mt-1.5 text-[13px] leading-[1.55] text-muted-foreground">
            {t(m.localOpeningSubtitle)}
          </p>
          <div aria-hidden="true" className="auth-local-pulse-dots">
            <span />
            <span />
            <span />
          </div>
        </section>
      ) : (
        <section
          aria-labelledby="local-recovery-title"
          className="flex w-full max-w-[396px] flex-col items-center rounded-2xl border border-border/80 bg-card px-6 pt-7 pb-6 text-center shadow-xs"
        >
          <div className="auth-local-icon">
            <img
              alt=""
              aria-hidden="true"
              className="size-full object-cover"
              draggable={false}
              src="/favicon.svg"
            />
          </div>
          <h1
            className="mt-5 text-[17px] font-[580] tracking-[-0.015em] text-foreground"
            id="local-recovery-title"
          >
            {t(m.localWaitingTitle)}
          </h1>
          <p className="mt-1.5 text-[13px] leading-[1.55] text-muted-foreground">
            {t(m.localWaitingSubtitle)}
          </p>
          {diagnosticsFailed ? (
            <p className="mt-3 text-xs text-app-danger" role="alert">
              {t(m.saveDiagnosticsFailed)}
            </p>
          ) : null}
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <Button onClick={handleRetry} tone="primary" type="button">
              {t(m.retryConnection)}
            </Button>
            {diagnostics ? (
              <Button
                disabled={savingDiagnostics}
                onClick={handleSaveDiagnostics}
                type="button"
              >
                {t(m.saveDiagnostics)}
              </Button>
            ) : null}
          </div>
        </section>
      )}
    </main>
  );
}

function AuthenticationForm({
  authentication,
}: {
  authentication: AuthenticationController;
}) {
  const { email, error, isSubmitting, password } = authentication.state;
  const { changeField, handleSubmit } = authentication;
  const t = useT();

  return (
    <form
      className="auth-form"
      noValidate
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
    >
      <Field
        autoComplete="email"
        label={t(m.email)}
        onChange={(event) => changeField("email", event.target.value)}
        placeholder="you@company.com"
        type="email"
        value={email}
      />
      <PasswordField
        autoComplete="current-password"
        label={t(m.password)}
        onChange={(value) => changeField("password", value)}
        value={password}
      />
      {error ? <FormFeedback tone="danger">{error}</FormFeedback> : null}
      <Button
        aria-label={t(m.signIn)}
        className="auth-submit w-full"
        disabled={isSubmitting}
        size="large"
        type="submit"
        tone="primary"
      >
        <span>{t(isSubmitting ? m.working : m.logIn)}</span>
        {!isSubmitting ? <Icon icon={ArrowRight02Icon} size={16} /> : null}
      </Button>
    </form>
  );
}

function PasswordField({
  autoComplete,
  label,
  onChange,
  value,
}: {
  autoComplete: string;
  label: string;
  onChange: (value: string) => void;
  value: string;
}) {
  const [visible, setVisible] = useState(false);
  const t = useT();

  return (
    <Field
      autoComplete={autoComplete}
      label={label}
      onChange={(event) => onChange(event.target.value)}
      suffix={
        <button
          aria-label={t(visible ? m.hidePassword : m.showPassword)}
          className="grid size-7 place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setVisible((current) => !current)}
          type="button"
        >
          {visible ? (
            <Icon icon={ViewOffIcon} size={16} />
          ) : (
            <Icon icon={ViewIcon} size={16} />
          )}
        </button>
      }
      type={visible ? "text" : "password"}
      value={value}
    />
  );
}
