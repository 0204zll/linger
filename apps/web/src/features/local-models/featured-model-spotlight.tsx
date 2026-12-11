import { Cancel01Icon, LinkSquare02Icon } from "@hugeicons/core-free-icons";
import { INKLING_2_MINI_ANNOUNCEMENT_URL } from "@linger/service-kit/featured-models";
import type { ReactNode } from "react";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
} from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";

import { ThinkingMachinesMark } from "./local-model-brand-icon";
import { localModelsMessages as m } from "./local-models.messages";

const INKLING_TITLE = "Inkling 2 Mini";
const FEATURED_SPOTLIGHT_STORAGE_KEY =
  "linger.models.dismissedSpotlight:inkling-2-mini";

export function isFeaturedSpotlightDismissed(): boolean {
  try {
    return window.localStorage.getItem(FEATURED_SPOTLIGHT_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function dismissFeaturedSpotlight(): void {
  try {
    window.localStorage.setItem(FEATURED_SPOTLIGHT_STORAGE_KEY, "1");
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/**
 * Editorial partner frame for Thinking Machines' Inkling 2 Mini at the top of
 * the local model library. Wraps the matching `ModelRow` when present so
 * status, progress, details and actions stay in one place, and falls back to a
 * partner highlight when the Computer's catalog does not include it.
 */
export function FeaturedModelSpotlight({
  children,
  onDismiss,
}: {
  children?: ReactNode;
  onDismiss: () => void;
}) {
  const t = useT();
  const hasEntry = Boolean(children);

  return (
    <SettingsSection
      actions={
        <>
          <a
            className={buttonClassName({ size: "compact", tone: "subtle" })}
            href={INKLING_2_MINI_ANNOUNCEMENT_URL}
            rel="noopener noreferrer"
            target="_blank"
          >
            <span>{t(m.featuredReadAnnouncement)}</span>
            <Icon className="shrink-0" icon={LinkSquare02Icon} size={13} />
          </a>
          <Button
            aria-label={t(m.featuredDismiss)}
            data-voice-close
            onClick={onDismiss}
            size="compactIcon"
            title={t(m.featuredDismiss)}
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </>
      }
      aria-label={t(m.featuredSpotlightRegion)}
      data-featured-spotlight="inkling-2-mini"
      data-in-catalog={hasEntry ? "true" : "false"}
      title={t(m.featured)}
    >
      <SettingsCard className="overflow-hidden">
        {children ?? (
          <SettingRow
            description={t(m.featuredNotInCatalog)}
            label={INKLING_TITLE}
            leading={<ThinkingMachinesMark />}
          />
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
