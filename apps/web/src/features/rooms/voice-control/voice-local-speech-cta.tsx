import { useInRouterContext, useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import {
  switchToLocalSpeechMessage,
  voiceLocalSettingsPath,
} from "./voice-speech-switch";

/**
 * Renders the "Switch to Local Speech Model" / "Switch to Local Speech" CTA
 * button with safe optional React Router navigation so isolated unit tests
 * outside a Router never throw.
 */
export function VoiceLocalSpeechCtaButton({
  className,
  onAfterNavigate,
  onOpenDialog,
  policy,
  tenantId,
  variant = "button",
}: {
  className?: string;
  onAfterNavigate?: () => void;
  /** When set, opens the in-place quick-setup dialog instead of navigating. */
  onOpenDialog?: (tenantId: string) => void;
  policy: TeamHubVoiceMediaPolicy | undefined;
  tenantId?: string;
  variant?: "button" | "link";
}) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return (
      <RouterVoiceLocalSpeechCtaButton
        className={className}
        onAfterNavigate={onAfterNavigate}
        onOpenDialog={onOpenDialog}
        policy={policy}
        tenantId={tenantId}
        variant={variant}
      />
    );
  }
  if (!tenantId || !onOpenDialog) return null;
  return (
    <CtaControl
      className={className}
      onClick={() => onOpenDialog(tenantId)}
      policy={policy}
      variant={variant}
    />
  );
}

function RouterVoiceLocalSpeechCtaButton({
  className,
  onAfterNavigate,
  onOpenDialog,
  policy,
  tenantId: explicitTenantId,
  variant,
}: {
  className?: string;
  onAfterNavigate?: () => void;
  onOpenDialog?: (tenantId: string) => void;
  policy: TeamHubVoiceMediaPolicy | undefined;
  tenantId?: string;
  variant: "button" | "link";
}) {
  const navigate = useNavigate();
  const params = useParams();
  const tenantId = explicitTenantId ?? params.tenantId;
  if (!tenantId) return null;
  return (
    <CtaControl
      className={className}
      onClick={() => {
        if (onOpenDialog) {
          onOpenDialog(tenantId);
          return;
        }
        void navigate(voiceLocalSettingsPath(tenantId));
        onAfterNavigate?.();
      }}
      policy={policy}
      variant={variant}
    />
  );
}

function CtaControl({
  className,
  onClick,
  policy,
  variant,
}: {
  className?: string;
  onClick: () => void;
  policy: TeamHubVoiceMediaPolicy | undefined;
  variant: "button" | "link";
}) {
  const t = useT();
  const label = t(switchToLocalSpeechMessage(policy));
  if (variant === "link") {
    return (
      <button
        className={
          className ??
          "rounded text-[11px] font-medium leading-4 text-app-ink underline decoration-app-border underline-offset-2 hover:decoration-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        }
        data-voice-switch-local=""
        onClick={onClick}
        type="button"
      >
        {label}
      </button>
    );
  }
  return (
    <Button
      className={className}
      data-voice-switch-local=""
      onClick={onClick}
      size="compact"
      tone="ghost"
    >
      {label}
    </Button>
  );
}
