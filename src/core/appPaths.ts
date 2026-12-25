import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AppPaths {
  home: string;
  configFile: string;
  dbFile: string;
  tempDir: string;
}

export function getAppPaths(homeOverride?: string): AppPaths {
  const home = path.resolve(homeOverride ?? process.env.MAIL_MCP_HOME ?? path.join(os.homedir(), '.mail-mcp'));
  return {
    home,
    configFile: path.join(home, 'config.json'),
    dbFile: path.join(home, 'mail-mcp.db'),
    tempDir: path.join(home, 'tmp'),
  };
}

export function ensureAppDirs(paths: AppPaths): void {
  fs.mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(paths.tempDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(paths.home, 0o700);
  } catch {
    // Windows does not enforce POSIX modes; ACLs are inherited from the user profile.
  }
}
