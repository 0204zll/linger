import { ViewIcon, ViewOffIcon } from "@hugeicons/core-free-icons";
import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { accountSettingsMessages } from "./account-settings.messages";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmailAddress(value: string): boolean {
  if (!EMAIL_PATTERN.test(value) || value.length > 320) return false;
  const at = value.indexOf("@");
  const domain = value.slice(at + 1);
  return (
    !domain.startsWith(".") && !domain.endsWith(".") && !domain.includes("..")
  );
}

export function ChangeAccountDialog({
  changeEmail,
  currentEmail,
  isDefaultEmail,
  onChanged,
  onClose,
}: {
  changeEmail: (input: {
    currentPassword: string;
    newEmail: string;
  }) => Promise<{ email: string }>;
  currentEmail: string;
  isDefaultEmail: boolean;
  onChanged: (email: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const formId = useId();
  const emailRef = useRef<HTMLInputElement>(null);
  const [newEmail, setNewEmail] = useState(isDefaultEmail ? "" : currentEmail);
  const [currentPassword, setCurrentPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [validationError, setValidationError] = useState("");

  const mutation = useMutation({
    mutationFn: (normalizedEmail: string) =>
      changeEmail({ currentPassword, newEmail: normalizedEmail }),
    retry: false,
    onSuccess: (result) => {
      onChanged(result.email);
      onClose();
    },
  });

  useEffect(() => {
    emailRef.current?.focus();
    if (!isDefaultEmail) {
      emailRef.current?.select();
    }
  }, [isDefaultEmail]);

  const canSubmit =
    newEmail.trim().length > 0 &&
    currentPassword.length > 0 &&
    !mutation.isPending;

  function resetFailure() {
    if (validationError) setValidationError("");
    if (mutation.error) mutation.reset();
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.isPending) return;
    const normalized = newEmail.trim().toLowerCase();
    if (!isValidEmailAddress(normalized)) {
      setValidationError(t(accountSettingsMessages.enterValidEmail));
      emailRef.current?.focus();
      return;
    }
    if (normalized === currentEmail.trim().toLowerCase()) {
      setValidationError(t(accountSettingsMessages.emailMatchesCurrent));
      emailRef.current?.focus();
      return;
    }
    if (!currentPassword) return;
    setValidationError("");
    mutation.mutate(normalized);
  }

  function requestClose() {
    if (!mutation.isPending) onClose();
  }

  function errorMessage(): string | undefined {
    if (validationError) return validationError;
    const error = mutation.error;
    if (!error) return undefined;
    if (error instanceof TeamHubError) {
      if (error.code === "EMAIL_ALREADY_IN_USE") {
        return t(accountSettingsMessages.emailAlreadyInUse);
      }
      if (error.code === "INVALID_CURRENT_PASSWORD") {
        return t(accountSettingsMessages.invalidCurrentPassword);
      }
      if (error.code === "EMAIL_UNCHANGED") {
        return t(accountSettingsMessages.emailMatchesCurrent);
      }
    }
    return error.message;
  }

  const alertText = errorMessage();

  return (
    <ModalDialog
      description={t(
        isDefaultEmail
          ? accountSettingsMessages.changeAccountDescription
          : accountSettingsMessages.changeAccountCustomDescription,
      )}
      onClose={requestClose}
      size="md"
      title={t(accountSettingsMessages.changeAccountTitle)}
      footer={
        <>
          <Button disabled={mutation.isPending} onClick={requestClose}>
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={!canSubmit}
            form={formId}
            loading={mutation.isPending}
            tone="primary"
            type="submit"
          >
            {t(accountSettingsMessages.saveAccount)}
          </Button>
        </>
      }
    >
      <form
        className="px-5 py-4"
        id={formId}
        noValidate
        onSubmit={handleSubmit}
      >
        <fieldset className="space-y-4" disabled={mutation.isPending}>
          <label className="block">
            <span className="mb-1.5 block text-sm font-medium text-foreground">
              {t(accountSettingsMessages.newSignInEmail)}
            </span>
            <input
              aria-invalid={Boolean(validationError)}
              aria-label={t(accountSettingsMessages.newSignInEmail)}
              autoComplete="email"
              className="ui-field-control w-full disabled:cursor-not-allowed disabled:bg-app-surface-soft"
              data-autofocus=""
              onChange={(event) => {
                resetFailure();
                setNewEmail(event.target.value);
              }}
              placeholder={t(accountSettingsMessages.newSignInEmailPlaceholder)}
              ref={emailRef}
              spellCheck={false}
              type="email"
              value={newEmail}
            />
          </label>

          <label className="block">
            <span className="mb-1.5 block text-sm font-medium text-foreground">
              {t(accountSettingsMessages.currentPassword)}
            </span>
            <div className="relative">
              <input
                aria-label={t(accountSettingsMessages.currentPassword)}
                autoComplete="current-password"
                className="ui-field-control w-full pr-10 disabled:cursor-not-allowed disabled:bg-app-surface-soft"
                onChange={(event) => {
                  resetFailure();
                  setCurrentPassword(event.target.value);
                }}
                type={showPassword ? "text" : "password"}
                value={currentPassword}
              />
              <button
                aria-label={t(
                  showPassword
                    ? accountSettingsMessages.hidePassword
                    : accountSettingsMessages.showPassword,
                )}
                aria-pressed={showPassword}
                className="absolute right-1.5 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setShowPassword((value) => !value)}
                type="button"
              >
                <Icon icon={showPassword ? ViewOffIcon : ViewIcon} size={16} />
              </button>
            </div>
          </label>

          <p className="rounded-lg bg-muted/55 px-3 py-2.5 text-xs leading-[18px] text-muted-foreground">
            {t(accountSettingsMessages.changeAccountNote)}
          </p>
        </fieldset>

        {alertText ? (
          <p className="mt-4 text-sm text-app-danger" role="alert">
            {alertText}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
}
