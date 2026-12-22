export interface ComputerCommand {
  id: string;
  command: string;
  cwd: string;
  status: "running" | "succeeded" | "failed" | "timed_out" | "interrupted";
  exitCode?: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  startedAt: string;
  completedAt?: string;
}
export interface ComputerSnapshot {
  enabled: boolean;
  provider: "docker";
  status: "unconfigured" | "stopped" | "running" | "error";
  workspacePath: "/workspace";
  network: "disabled";
  message?: string;
  commands: ComputerCommand[];
}
export interface ComputerDirectory {
  path: string;
  entries: { name: string; path: string; type: "file" | "directory" | "symlink"; size: number }[];
}
export interface ComputerChangeFile {
  path: string;
  status: "added" | "modified" | "deleted" | "changed";
  additions: number;
  deletions: number;
  binary: boolean;
}
export interface ComputerChanges {
  /** When the current review baseline was recorded. */
  baselineAt?: string;
  files: ComputerChangeFile[];
  /** Unified diff against the baseline, capped so a phone can render it. */
  diff: string;
  truncated: boolean;
}
