import { isRecord } from "@linger/service-kit";
import type {
  PendingApprovalCardState,
  PendingCardState,
  PendingQuestionCardState,
  PendingQuestionStep,
} from "@linger/service-kit/channel-bridge";
import { sha256Hex } from "@linger/service-kit/node";

import type { InternalIMChannelBinding } from "./teamhub-client.js";

export function isMarkdownFile(filename: string, mediaType?: string): boolean {
  const lowerName = filename.toLowerCase();
  const lowerType = mediaType?.toLowerCase();
  return (
    lowerType === "text/markdown" ||
    lowerType === "text/x-markdown" ||
    lowerName.endsWith(".md") ||
    lowerName.endsWith(".markdown")
  );
}

export function readableDocumentFilename(
  downloadedFilename: string | undefined,
  fallbackLabel: string,
  markdown: boolean,
): string {
  const preferred =
    downloadedFilename && downloadedFilename.toLowerCase() !== "latest.md"
      ? downloadedFilename
      : fallbackLabel;
  const safe = (preferred.trim() || "document").replace(/[\\/:*?"<>|]/g, "_");
  if (!markdown) return safe;
  return /\.(md|markdown)$/i.test(safe) ? safe : `${safe}.md`;
}

export function bindingFingerprint(binding: InternalIMChannelBinding): string {
  return sha256Hex(
    JSON.stringify({
      provider: binding.provider,
      credentials: binding.credentials,
      config: binding.config,
    }),
  );
}

export function parsePendingCardState(
  raw: Record<string, unknown> | undefined,
): PendingCardState | undefined {
  if (!raw || !isRecord(raw)) return undefined;
  const decisionId =
    typeof raw.decisionId === "string" ? raw.decisionId.trim() : "";
  const messageId =
    typeof raw.messageId === "string" && raw.messageId.trim()
      ? raw.messageId.trim()
      : undefined;
  const lastExternalId =
    typeof raw.lastExternalId === "string" && raw.lastExternalId.trim()
      ? raw.lastExternalId.trim()
      : undefined;
  const parsedHandledIds: string[] = [];
  if (Array.isArray(raw.handledExternalIds)) {
    for (const item of raw.handledExternalIds) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed && !parsedHandledIds.includes(trimmed)) {
          parsedHandledIds.push(trimmed);
        }
      }
    }
  }
  if (lastExternalId && !parsedHandledIds.includes(lastExternalId)) {
    parsedHandledIds.push(lastExternalId);
  }
  const handledExternalIds =
    parsedHandledIds.length > 0 ? parsedHandledIds : undefined;
  const version = typeof raw.version === "number" ? raw.version : 0;
  if (!decisionId || !Number.isInteger(version) || version < 1) {
    return undefined;
  }
  if (raw.kind === "approval" && typeof raw.title === "string") {
    const decisionKind =
      typeof raw.decisionKind === "string" ? raw.decisionKind : "approval";
    const approval: PendingApprovalCardState = {
      kind: "approval",
      decisionId,
      ...(messageId ? { messageId } : {}),
      version,
      title: raw.title,
      decisionKind,
    };
    return approval;
  }
  if (
    raw.kind === "question" &&
    typeof raw.currentIndex === "number" &&
    Array.isArray(raw.questions) &&
    isRecord(raw.answers)
  ) {
    const questions: PendingQuestionStep[] = [];
    for (const q of raw.questions) {
      if (
        !isRecord(q) ||
        typeof q.id !== "string" ||
        typeof q.prompt !== "string" ||
        (q.input !== "radio" && q.input !== "checkbox") ||
        !Array.isArray(q.options)
      ) {
        return undefined;
      }
      const options: Array<{ readonly id: string; readonly label: string }> =
        [];
      for (const opt of q.options) {
        if (
          !isRecord(opt) ||
          typeof opt.id !== "string" ||
          typeof opt.label !== "string"
        ) {
          return undefined;
        }
        options.push({ id: opt.id, label: opt.label });
      }
      questions.push({
        id: q.id,
        prompt: q.prompt,
        input: q.input,
        options,
      });
    }
    const answers: Record<string, string | readonly string[]> = {};
    for (const [k, v] of Object.entries(raw.answers)) {
      if (typeof v === "string") {
        answers[k] = v;
      } else if (
        Array.isArray(v) &&
        v.every((item): item is string => typeof item === "string")
      ) {
        answers[k] = v;
      }
    }
    const questionCard: PendingQuestionCardState = {
      kind: "question",
      decisionId,
      ...(messageId ? { messageId } : {}),
      ...(lastExternalId ? { lastExternalId } : {}),
      ...(handledExternalIds ? { handledExternalIds } : {}),
      version,
      title: typeof raw.title === "string" ? raw.title : "",
      currentIndex: raw.currentIndex,
      questions,
      answers,
    };
    return questionCard;
  }
  return undefined;
}
