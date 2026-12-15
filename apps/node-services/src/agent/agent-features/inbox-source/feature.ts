import {
  defineFeature,
  type BoundFeatureContext,
  type FeatureDeclaration,
} from "../contracts.js";
import type { RunWakeKind, RunWakeTargetRegistrar } from "./types.js";

export const INBOX_SOURCE_FEATURE_ID = "inbox-source";

/**
 * Narrow per-Context host capability bound once by the composition root.
 * Every callback receives the restricted bound context so the host acts only
 * on the bound instance, never on a replacement Context with the same ref.
 */
export interface InboxSourceHost {
  /**
   * TeamHub queued Inbox work for the bound Context: activate it when needed
   * and let its Shell claim the Run or read the steer.
   */
  takeUpQueuedInput(context: BoundFeatureContext, kind: RunWakeKind): void;
}

/**
 * Narrow assembly dependencies bound once by the composition root: the
 * service-shared wake dispatcher and the per-Context host capability.
 */
export interface InboxSourceFeatureDeps {
  readonly wakes: RunWakeTargetRegistrar;
  readonly host: InboxSourceHost;
}

/**
 * Meta and AlterEgo Contexts register for wake hints and fallback waiting-Run
 * scans when bound and unregister on release. Document Contexts stay out of
 * inbox-source so TeamHub's CommentRunWorker remains the sole activation gate
 * for pending-anchor comments.
 */
export function createInboxSourceFeature(
  deps: InboxSourceFeatureDeps,
): FeatureDeclaration {
  if (typeof deps?.wakes?.registerTarget !== "function" || !deps.host)
    throw new Error("inbox-source feature requires wakes and host");
  return defineFeature({
    id: INBOX_SOURCE_FEATURE_ID,
    match: { contextKinds: ["meta", "alter_ego"] },
    context: {
      ports: { onContextBound: {} },
      create: (context) => ({
        onContextBound: () => {
          const handle = deps.wakes.registerTarget({
            ref: Object.freeze({ ...context.ref }),
            wake: (kind) => deps.host.takeUpQueuedInput(context, kind),
          });
          return {
            stop: async () => handle.stop(),
          };
        },
      }),
    },
  });
}
