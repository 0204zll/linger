import { Add01Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { settingsSurfaceClassName } from "@/features/settings/settings-ui";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ComputerDeviceIcon } from "./computer-app-brand-icon";
import { computerSetupMessages } from "./computer-setup.messages";
import { ComputerSetupInstructions } from "./computer-setup-instructions";
import { computersMessages } from "./computers.messages";
import { ServerConnection } from "./server-connection";

export function ConnectComputerDialog({
  tenantId,
  connected,
  onClose,
  onDone,
}: {
  tenantId?: string;
  connected: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  return (
    <ModalDialog
      onClose={onClose}
      size="md"
      title={t(computersMessages.connectDialogTitle)}
      footer={
        <>
          <Button onClick={onClose}>{t(commonMessages.cancel)}</Button>
          <Button disabled={!connected} onClick={onDone} tone="primary">
            {t(commonMessages.done)}
          </Button>
        </>
      }
    >
      <div className="px-5 py-4">
        <ComputerSetupInstructions connected={connected} />
        {tenantId && <ServerConnection key={tenantId} tenantId={tenantId} />}
      </div>
    </ModalDialog>
  );
}

/** Every Computer was removed; the built-in local Computer normally prevents this. */
export function NoComputers({ onConnect }: { onConnect?: () => void }) {
  const t = useT();
  return (
    <div
      className={cn(
        settingsSurfaceClassName,
        "flex flex-col items-center px-6 py-14 text-center",
      )}
    >
      <ComputerDeviceIcon online size={56} />
      <h2 className="mt-4 text-lg font-medium text-foreground">
        {t(computersMessages.noComputersTitle)}
      </h2>
      <p className="mt-1.5 max-w-sm text-sm text-muted-foreground">
        {t(computersMessages.noComputersBody)}
      </p>
      {onConnect ? (
        <Button className="mt-6" onClick={onConnect} tone="primary">
          <Icon icon={Add01Icon} size={14} />
          {t(computerSetupMessages.title)}
        </Button>
      ) : null}
    </div>
  );
}
