import { LinkSquare02Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  formatLicenseDisplayName,
  speechModelDisplayName,
} from "./voice-speech-copy";

export interface ModelLicenseDialogProps {
  readonly license: string;
  readonly licenseUrl?: string | null;
  readonly modelName: string;
  readonly modelId?: string;
  readonly notice?: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}

/** Shared pre-download custom-license confirmation dialog for local voice models. */
export function ModelLicenseDialog({
  license,
  licenseUrl,
  modelName,
  modelId,
  notice,
  onClose,
  onConfirm,
}: ModelLicenseDialogProps) {
  const t = useT();
  const formattedLicense = formatLicenseDisplayName(license);
  const formattedName = speechModelDisplayName(modelName, modelId);
  return (
    <ModalDialog
      closeOnBackdrop
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} size="compact" tone="secondary">
            {t(commonMessages.cancel)}
          </Button>
          <Button onClick={onConfirm} size="compact" tone="primary">
            {t(m.licenseDialogConfirm)}
          </Button>
        </div>
      }
      onClose={onClose}
      size="sm"
      title={t(m.licenseDialogTitle)}
    >
      <div className="space-y-3 px-5 py-4 text-sm text-muted-foreground">
        <p>
          {t(m.licenseDialogBody, {
            license: formattedLicense,
            name: formattedName,
          })}
        </p>
        {notice ? (
          <p className="rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs leading-relaxed text-foreground">
            {notice}
          </p>
        ) : null}
        {licenseUrl ? (
          <a
            className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground underline underline-offset-2 hover:text-app-info focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            href={licenseUrl}
            rel="noopener noreferrer"
            target="_blank"
          >
            <span>
              {t(m.licenseDialogViewLink, {
                license: formattedLicense,
              })}
            </span>
            <Icon icon={LinkSquare02Icon} size={12} />
          </a>
        ) : null}
      </div>
    </ModalDialog>
  );
}
