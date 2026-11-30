export type InstallStage =
  | "preflight"
  | "release"
  | "images"
  | "services"
  | "account"
  | "computer"
  | "runtime";
export type ProgressSubject =
  | "bundled"
  | "dependency"
  | "kit"
  | "harness"
  | "gateway"
  | "model"
  | "engine";
export interface InstallerEvent {
  kind: "stage" | "log";
  stage?: InstallStage;
  state?: "running" | "succeeded" | "failed" | "skipped" | "waiting_user";
  message: string;
  progress?: {
    completed: number;
    total?: number;
    unit: string;
    // The current download rate, when the source reports one.
    bytesPerSecond?: number;
    // Counts only the file downloading now, not the whole download.
    partial?: boolean;
    // What the bytes are: `bundled` copies a file the package ships, with
    // no network; every other subject downloads.
    subject?: ProgressSubject;
    // Which one, such as the runtime a `harness` download installs.
    name?: string;
  };
}
export interface InstallObserver {
  interactive?: boolean;
  onEvent: (event: InstallerEvent) => void;
}
export interface InstallOutcome {
  code: number;
  state: string;
  message: string;
  details?: unknown;
}
