import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

/** Another Mac reached over SSH (e.g. by its Tailscale IP or name). */
export interface SshTarget {
  host: string;
  user?: string;
}

/**
 * ssh options for the deck: never prompt (key login only), give up quickly
 * on a host that's down, notice a dropped link within ~10 s, and share one
 * connection between commands so polling stays cheap.
 */
export function sshArgs(target: SshTarget): string[] {
  return [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=5',
    '-o', 'ServerAliveInterval=5',
    '-o', 'ServerAliveCountMax=2',
    '-o', 'ControlMaster=auto',
    '-o', 'ControlPath=/tmp/greendeck-ssh-%C',
    '-o', 'ControlPersist=60',
    target.user ? `${target.user}@${target.host}` : target.host,
  ];
}

/**
 * A remote command line, with each argument quoted for the remote shell.
 * Homebrew's bin dirs go on PATH, since a non-interactive SSH login doesn't
 * add them.
 */
export function remoteCommand(argv: string[]): string {
  const quote = (a: string) => `'${a.replaceAll("'", `'\\''`)}'`;
  return `PATH=/opt/homebrew/bin:/usr/local/bin:$PATH; exec ${argv.map(quote).join(' ')}`;
}

/** Runs a command here, or on `target` over SSH. Resolves with its stdout. */
export type Runner = (argv: string[]) => Promise<string>;

export function runner(target?: SshTarget): Runner {
  if (!target) return async ([cmd, ...args]) => (await execFileP(cmd!, args)).stdout;
  return async (argv) => (await execFileP('ssh', [...sshArgs(target), remoteCommand(argv)])).stdout;
}

/** A short reason for an SSH failure, from its exit code. */
export function sshProblem(code: number | null): string | undefined {
  // 255 is ssh's own failure: host down, or the key isn't authorized there.
  if (code === 255) return 'no ssh';
  if (code === 127) return 'no macmon';
  return undefined;
}
