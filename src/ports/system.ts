/** Driven ports for the host system. Kept small so they are easy to fake. */

export interface Clock {
  now(): number;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Exec {
  run(
    command: string,
    args: string[],
    options?: { cwd?: string; input?: string; timeoutMs?: number; env?: Record<string, string> },
  ): Promise<ExecResult>;
}

export interface FileSystem {
  exists(path: string): Promise<boolean>;
  readText(path: string): Promise<string>;
  writeText(path: string, text: string): Promise<void>;
}

export interface ProcessProbe {
  alive(pid: number): boolean;
}

export interface Notifier {
  notify(message: string): Promise<void>;
}

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}
