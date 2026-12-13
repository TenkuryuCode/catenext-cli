export class GitError extends Error {}

export interface GitWorktreeRegistration {
  path: string;
  branch: string | null;
  locked: boolean;
  prunable: boolean;
}

export interface RawGitWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  prunable: boolean;
}

export type GitRunner = (cwd: string, args: string[]) => Promise<string>;
