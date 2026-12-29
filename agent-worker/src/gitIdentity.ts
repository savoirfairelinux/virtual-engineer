import type { GitCommitIdentity } from '../../src/vcs/vcsConnector.js';

function sessionGitIdentityEnv(): {
  GIT_AUTHOR_NAME: string;
  GIT_AUTHOR_EMAIL: string;
  GIT_COMMITTER_NAME: string;
  GIT_COMMITTER_EMAIL: string;
} {
  const authorName = process.env['GIT_AUTHOR_NAME'] ?? 'Virtual Engineer';
  const authorEmail = process.env['GIT_AUTHOR_EMAIL'] ?? 've@virtual-engineer.local';
  return {
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: process.env['GIT_COMMITTER_NAME'] ?? authorName,
    GIT_COMMITTER_EMAIL: process.env['GIT_COMMITTER_EMAIL'] ?? authorEmail,
  };
}

/** Preserve the original native review environment; coding uses repo-local config. */
export function nativeGitIdentityEnv(mode: 'codegen' | 'review'): Record<string, string> {
  return mode === 'review' ? sessionGitIdentityEnv() : {};
}

export function configureCodingGit(
  git: (args: string[], cwd: string) => string,
): (cwd: string, identity?: GitCommitIdentity) => void {
  const fallback = sessionGitIdentityEnv();
  // The host's session defaults are inputs, not overrides for provider shells
  // (including providers that inherit process.env) or hardened worker Git.
  for (const key of Object.keys(fallback)) delete process.env[key];

  return (cwd, identity) => {
    const authorName = identity?.name ?? fallback.GIT_AUTHOR_NAME;
    const authorEmail = identity?.email ?? fallback.GIT_AUTHOR_EMAIL;
    const committerName = identity?.name ?? fallback.GIT_COMMITTER_NAME;
    const committerEmail = identity?.email ?? fallback.GIT_COMMITTER_EMAIL;
    const config = {
      'user.name': authorName,
      'user.email': authorEmail,
      'author.name': authorName,
      'author.email': authorEmail,
      'committer.name': committerName,
      'committer.email': committerEmail,
      'commit.gpgsign': 'false',
    };
    for (const [key, value] of Object.entries(config)) {
      git(['config', '--local', '--', key, value], cwd);
    }
  };
}
