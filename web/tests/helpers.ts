import type { Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const DAEMON_BIN = path.join(REPO_ROOT, 'target', 'debug', 'webnvim-daemon');
const STATIC_DIR = path.join(REPO_ROOT, 'web', 'dist');

export interface DaemonOptions {
  extraArgs?: string[];
  configPath?: string;
  keepWorkdirOnStop?: boolean;
  initialContent?: string;
}

export interface DaemonHandle {
  url: string;
  workdir: string;
  targetFile: string;
  configPath: string;
  stop: () => Promise<void>;
}

export async function startDaemon(options: DaemonOptions = {}): Promise<DaemonHandle> {
  if (!fs.existsSync(DAEMON_BIN)) {
    throw new Error(`Daemon binary not found at ${DAEMON_BIN}; run cargo build -p webnvim-daemon`);
  }
  if (!fs.existsSync(path.join(STATIC_DIR, 'index.html'))) {
    throw new Error(`Frontend dist not found at ${STATIC_DIR}; run npm run build`);
  }

  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-e2e-'));
  const targetFile = path.join(workdir, 'note.txt');
  fs.writeFileSync(targetFile, options.initialContent ?? 'hello world\n', 'utf8');
  const configPath = options.configPath ?? path.join(workdir, 'webnvim-settings.json');

  const child: ChildProcess = spawn(
    DAEMON_BIN,
    [
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--static-dir',
      STATIC_DIR,
      '--config',
      configPath,
      '--clean-nvim',
      '--workdir',
      workdir,
      '--file',
      targetFile,
      ...(options.extraArgs ?? []),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, RUST_LOG: 'info' },
    },
  );

  const url = await new Promise<string>((resolve, reject) => {
    let logs = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for daemon startup. Logs:\n${logs}`));
    }, 10_000);

    const onData = (chunk: Buffer): void => {
      logs += chunk.toString('utf8');
      const match = logs.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Daemon exited early (${code}). Logs:\n${logs}`));
    });
  });

  return {
    url,
    workdir,
    targetFile,
    configPath,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
      });
      if (!options.keepWorkdirOnStop) {
        fs.rmSync(workdir, { recursive: true, force: true });
      }
    },
  };
}

export async function openEditor(page: Page, baseUrl: string): Promise<void> {
  await page.goto(`${baseUrl}/s/default`);
  await page.waitForFunction(() => window.__webnvim?.isConnected() === true);
}
