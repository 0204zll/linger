import {
  Cancel01Icon,
  PencilEdit01Icon,
  Tick02Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { externalAppsQueryOptions } from "./connected-apps-queries";
import { connectorMessages as m } from "./connectors.messages";

export const COMPOSIO_KEYS_URL =
  "https://dashboard.composio.dev/~/project/settings/api-keys";

const PERM_TAGS = {
  perm: (text: string) => (
    <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
      {text}
    </span>
  ),
};

export function ProviderKeyLink({ href }: { href: string }) {
  const t = useT();
  return (
    <a
      className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium text-app-link hover:underline"
      href={href}
      rel="noopener noreferrer"
      target="_blank"
    >
      {t(m.getAKey)} <span aria-hidden="true">↗</span>
    </a>
  );
}

/**
 * Takes one provider API key and hands it to `save`. Returns the field and the
 * dialog's buttons apart, so a dialog puts the buttons in its own footer where
 * they stay in view. Inline fields keep stored keys write-only behind a
 * read-only masked placeholder with a pencil icon as the only entry into
 * editing, then switch to inline draft visibility, cancel, and save controls
 * once editing begins.
 */
export function useProviderKeyForm({
  describeError = (error) => error.message,
  hasSavedKey = false,
  helper,
  label,
  labelAction,
  layout = "stacked",
  onCancel,
  onSaved,
  pendingLabel,
  readOnly = false,
  save,
}: {
  /** The message shown under the field when `save` fails. */
  describeError?: (error: Error) => string;
  /** Whether a saved key is active and will be replaced on save. */
  hasSavedKey?: boolean;
  helper?: ReactNode;
  label: string;
  labelAction?: ReactNode;
  layout?: "stacked" | "inline";
  onCancel?: () => void;
  onSaved?: () => void;
  /** The Save button's text while `save` runs; "Checking key..." without one. */
  pendingLabel?: string;
  readOnly?: boolean;
  save: (apiKey: string) => Promise<unknown>;
}): {
  actions: ReactNode;
  fields: ReactNode;
  hide: () => void;
  pending: boolean;
} {
  const t = useT();
  const formId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [apiKey, setApiKey] = useState("");
  const [visible, setVisible] = useState(false);
  const [editing, setEditing] = useState(false);
  const editable =
    !readOnly && (layout === "stacked" || !hasSavedKey || editing);
  const isVisible = editable && visible;

  const mutation = useMutation({
    mutationFn: (value: string) => save(value),
    onSuccess: () => {
      setApiKey("");
      setVisible(false);
      setEditing(false);
      onSaved?.();
    },
  });
  const error = mutation.error ? describeError(mutation.error) : undefined;

  function hide() {
    setApiKey("");
    setEditing(false);
    setVisible(false);
    mutation.reset();
    inputRef.current?.blur();
  }

  function cancel() {
    hide();
    onCancel?.();
  }

  function change(value: string) {
    setApiKey(value);
    if (mutation.error) mutation.reset();
  }

  function toggleVisibility() {
    if (!editable) return;
    setVisible((current) => !current);
  }

  const visibilityButton = (
    <Button
      aria-label={t(isVisible ? m.hideApiKey : m.showApiKey)}
      disabled={layout === "inline" && mutation.isPending}
      onClick={toggleVisibility}
      size="compactIcon"
      title={t(isVisible ? m.hideApiKey : m.showApiKey)}
      tone="ghost"
    >
      <Icon icon={isVisible ? ViewOffIcon : ViewIcon} size={16} />
    </Button>
  );

  const fields = (
    <form
      id={formId}
      onSubmit={(event) => {
        event.preventDefault();
        if (editable && apiKey.trim() && !mutation.isPending)
          mutation.mutate(apiKey.trim());
      }}
    >
      {layout === "inline" ? (
        <>
          <div
            className={
              editable
                ? "flex items-center gap-1 rounded-lg bg-muted/50 px-3 py-2 ring-1 ring-inset ring-border/70 focus-within:ring-ring"
                : "flex items-center gap-1 rounded-lg bg-muted/50 px-3 py-2"
            }
          >
            <input
              aria-describedby={error ? `${formId}-error` : undefined}
              aria-invalid={error ? true : undefined}
              aria-label={label}
              autoComplete="off"
              className={
                editable
                  ? "min-w-0 flex-1 bg-transparent py-1 font-mono text-sm text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground"
                  : "min-w-0 flex-1 cursor-default select-none bg-transparent py-1 font-mono text-sm text-foreground outline-none placeholder:text-muted-foreground"
              }
              onChange={(event) => {
                if (!editable) return;
                change(event.target.value);
              }}
              onKeyDown={(event) => {
                if (editable && !mutation.isPending && event.key === "Escape") {
                  event.preventDefault();
                  cancel();
                }
              }}
              placeholder={editable ? t(m.apiKeyPlaceholder) : "••••••••••••"}
              readOnly={!editable || mutation.isPending}
              ref={inputRef}
              spellCheck={false}
              tabIndex={!editable ? -1 : undefined}
              type={isVisible ? "text" : "password"}
              value={editable ? apiKey : ""}
            />
            {editable ? (
              <>
                {visibilityButton}
                <Button
                  aria-label={t(commonMessages.cancel)}
                  disabled={mutation.isPending}
                  onClick={cancel}
                  size="compactIcon"
                  title={t(commonMessages.cancel)}
                  tone="ghost"
                >
                  <Icon icon={Cancel01Icon} size={16} />
                </Button>
                <Button
                  aria-label={
                    mutation.isPending
                      ? (pendingLabel ?? t(m.checkingKey))
                      : t(m.saveKey)
                  }
                  disabled={!apiKey.trim()}
                  loading={mutation.isPending}
                  size="compactIcon"
                  title={t(m.saveKey)}
                  tone="primary"
                  type="submit"
                >
                  {!mutation.isPending ? (
                    <Icon icon={Tick02Icon} size={16} />
                  ) : null}
                </Button>
              </>
            ) : !readOnly ? (
              <Button
                aria-label={t(m.editApiKey)}
                onClick={() => {
                  setVisible(false);
                  setEditing(true);
                  inputRef.current?.focus();
                }}
                size="compactIcon"
                title={t(m.editApiKey)}
                tone="ghost"
              >
                <Icon icon={PencilEdit01Icon} size={16} />
              </Button>
            ) : null}
          </div>
          {error ? (
            <p
              className="mt-1.5 text-xs text-destructive"
              id={`${formId}-error`}
              role="alert"
            >
              {error}
            </p>
          ) : null}
          {!hasSavedKey && labelAction ? (
            <div className="mt-2">{labelAction}</div>
          ) : null}
        </>
      ) : (
        <Field
          autoComplete="off"
          // The key is the dialog's one field; it takes focus over the "Get a
          // key" link above it.
          data-autofocus=""
          error={error}
          hint={helper}
          inputClassName="font-mono placeholder:font-sans"
          label={label}
          labelAction={labelAction}
          onChange={(event) => change(event.target.value)}
          placeholder={t(m.apiKeyPlaceholder)}
          spellCheck={false}
          suffix={visibilityButton}
          type={visible ? "text" : "password"}
          value={apiKey}
        />
      )}
    </form>
  );

  const actions = (
    <>
      {onCancel ? (
        <Button disabled={mutation.isPending} onClick={cancel} tone="secondary">
          {t(commonMessages.cancel)}
        </Button>
      ) : null}
      <Button
        disabled={!apiKey.trim()}
        form={formId}
        loading={mutation.isPending}
        tone="primary"
        type="submit"
      >
        {mutation.isPending ? (pendingLabel ?? t(m.checkingKey)) : t(m.saveKey)}
      </Button>
    </>
  );

  return { actions, fields, hide, pending: mutation.isPending };
}

// A private deployment without COMPOSIO_API_KEY saves its key here.
export function useComposioKeyForm({
  onCancel,
  onSaved,
}: {
  onCancel?: () => void;
  onSaved?: () => void;
} = {}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  return useProviderKeyForm({
    helper: <RichMessage message={m.composioKeyReminder} tags={PERM_TAGS} />,
    label: t(m.composioApiKey),
    labelAction: <ProviderKeyLink href={COMPOSIO_KEYS_URL} />,
    onCancel,
    onSaved,
    save: async (apiKey) => {
      await client.saveExternalProviderKey(apiKey);
      await queryClient.invalidateQueries({
        queryKey: externalAppsQueryOptions(client).queryKey,
      });
    },
  });
}

/**
 * The Composio key dialog: its field in the body and Cancel / Save in the
 * footer. A deployment that cannot save a key shows `fallback` instead.
 */
export function ComposioKeyDialog({
  canSave = true,
  description,
  fallback,
  onClose,
  onSaved,
  title,
}: {
  canSave?: boolean;
  description?: ReactNode;
  fallback?: ReactNode;
  onClose: () => void;
  onSaved: () => void;
  title: ReactNode;
}) {
  const form = useComposioKeyForm({ onCancel: onClose, onSaved });
  return (
    <ModalDialog
      closeOnBackdrop
      description={description}
      footer={canSave ? form.actions : undefined}
      onClose={onClose}
      size="sm"
      title={title}
    >
      <div className="px-5 py-4 text-sm text-app-body">
        {canSave ? form.fields : fallback}
      </div>
    </ModalDialog>
  );
}
