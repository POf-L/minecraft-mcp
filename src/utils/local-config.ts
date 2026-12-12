import { readFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

/**
 * Optional per-install defaults. The public repo ships none; a local checkout may
 * put a gitignored `local.config.json` next to package.json to prefill the host
 * and username and to add a persona line to the server instructions.
 *
 * Nothing here is required — with no file every tool behaves exactly as before.
 */
export interface LocalConfig {
  /** Default host for connect when the caller omits it. */
  host?: string;
  port?: number;
  username?: string;
  version?: string;
  auth?: 'offline' | 'microsoft';
  /** Extra line appended to the server instructions (e.g. how to introduce itself). */
  persona?: string;
}

const HERE = dirname(fileURLToPath(import.meta.url));
// src/utils or build/utils -> repo root is two levels up.
const CANDIDATES = [
  process.env.MCP_MC_LOCAL_CONFIG,
  resolve(process.cwd(), 'local.config.json'),
  resolve(HERE, '../../local.config.json'),
].filter(Boolean) as string[];

function load(): LocalConfig {
  for (const p of CANDIDATES) {
    if (!existsSync(p)) continue;
    try {
      return JSON.parse(readFileSync(p, 'utf-8')) as LocalConfig;
    } catch (e) {
      console.error(`[local-config] ${p} is not valid JSON, ignoring:`, e);
      return {};
    }
  }
  return {};
}

export const localConfig: LocalConfig = load();
export const hasLocalConfig = Object.keys(localConfig).length > 0;
