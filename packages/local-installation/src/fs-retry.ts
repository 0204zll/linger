import { rm } from "node:fs/promises";

export {
  renameRetrying,
  type RenameRetryOptions,
} from "@linger/service-kit/node";

// Deletes a file or folder if present. Node retries EBUSY and EPERM itself
// with a growing delay, about 11 s in all.
export function removeRetrying(target: string): Promise<void> {
  return rm(target, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 200,
  });
}
