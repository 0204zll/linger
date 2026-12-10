import {
  Alert02Icon,
  AlertCircleIcon,
  CheckmarkCircle02Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon, type IconSvgElement } from "@/components/ui/icon";

type FormFeedbackTone = "danger" | "info" | "success" | "warning";

const feedbackStyle: Record<
  FormFeedbackTone,
  { className: string; icon: IconSvgElement; role: "alert" | "status" }
> = {
  danger: {
    className: "text-[var(--app-status-danger-text)]",
    icon: AlertCircleIcon,
    role: "alert",
  },
  info: {
    className: "text-[var(--app-card-info-text)]",
    icon: InformationCircleIcon,
    role: "status",
  },
  success: {
    className: "text-[var(--app-status-success-text)]",
    icon: CheckmarkCircle02Icon,
    role: "status",
  },
  warning: {
    className: "text-[var(--app-status-warning-text)]",
    icon: Alert02Icon,
    role: "status",
  },
};

export function FormFeedback({
  children,
  tone,
}: {
  children: ReactNode;
  tone: FormFeedbackTone;
}) {
  const style = feedbackStyle[tone];

  return (
    <p
      className={`flex items-start gap-1.5 text-[13px] leading-5 ${style.className}`}
      role={style.role}
    >
      <Icon className="mt-[3px] shrink-0" icon={style.icon} size={14} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}
