import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { TeamHubAccountProfile } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { accountSettingsMessages } from "./account-settings.messages";

export function ChangeDisplayNameDialog({
  currentName,
  onClose,
  onSaved,
  saveDisplayName,
}: {
  currentName: string;
  onClose: () => void;
  onSaved: (next: TeamHubAccountProfile) => void;
  saveDisplayName: (name: string) => Promise<TeamHubAccountProfile>;
}) {
  const t = useT();
  const formId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(currentName);
  const [validationError, setValidationError] = useState("");

  const mutation = useMutation({
    mutationFn: (nextName: string) => saveDisplayName(nextName),
    retry: false,
    onSuccess: (next) => {
      onSaved(next);
      onClose();
    },
  });

  useEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
  }, []);

  const trimmed = name.trim();
  const canSubmit =
    trimmed.length > 0 && trimmed !== currentName.trim() && !mutation.isPending;

  function resetFailure() {
    if (validationError) setValidationError("");
    if (mutation.error) mutation.reset();
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.isPending) return;
    if (!trimmed) {
      setValidationError(t(accountSettingsMessages.displayNameEmpty));
      nameRef.current?.focus();
      return;
    }
    if (trimmed === currentName.trim()) {
      onClose();
      return;
    }
    setValidationError("");
    mutation.mutate(trimmed);
  }

  function requestClose() {
    if (!mutation.isPending) onClose();
  }

  const alertText = validationError || mutation.error?.message;

  return (
    <ModalDialog
      description={t(accountSettingsMessages.displayNameCaption)}
      onClose={requestClose}
      size="md"
      title={t(accountSettingsMessages.editName)}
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
            {t(commonMessages.save)}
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
        <fieldset className="space-y-3" disabled={mutation.isPending}>
          <label className="block">
            <span className="mb-1.5 block text-sm font-medium text-foreground">
              {t(accountSettingsMessages.profileDisplayName)}
            </span>
            <input
              aria-invalid={Boolean(validationError)}
              aria-label={t(accountSettingsMessages.profileDisplayName)}
              autoComplete="nickname"
              className="ui-field-control w-full disabled:cursor-not-allowed disabled:bg-app-surface-soft"
              data-autofocus=""
              maxLength={120}
              onChange={(event) => {
                resetFailure();
                setName(event.target.value);
              }}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  (event.nativeEvent.isComposing || event.keyCode === 229)
                ) {
                  event.preventDefault();
                }
              }}
              ref={nameRef}
              type="text"
              value={name}
            />
          </label>
          <p className="text-xs leading-[18px] text-muted-foreground">
            {t(accountSettingsMessages.displayNameRules)}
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
