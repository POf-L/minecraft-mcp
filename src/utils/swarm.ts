import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const POOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const POOL_DIR = path.join(POOL_ROOT, 'bot-pool');
const INBOX = path.join(POOL_DIR, 'inbox');
const OUTBOX = path.join(POOL_DIR, 'outbox');
const STATUS_FILE = path.join(POOL_DIR, 'status.json');
const DAEMON_SCRIPT = path.join(POOL_ROOT, 'bot-pool-daemon.mjs');
const ACTIONS_SCRIPT = path.join(POOL_ROOT, 'bot-actions.mjs');

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let actionsModPromise: Promise<any> | null = null;
function loadActions(): Promise<any> {
  if (!actionsModPromise) {
    actionsModPromise = import(pathToFileURL(ACTIONS_SCRIPT).href);
  }
  return actionsModPromise;
}

function readPoolStatus(): any | null {
  try {
    return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function isDaemonAlive(): boolean {
  const s = readPoolStatus();
  if (!s || !s.pid) return false;
  if (Date.now() - (s.updatedAt || 0) > 6000) return false;
  try {
    process.kill(s.pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function ensureDaemon(): Promise<void> {
  if (isDaemonAlive()) return;
  fs.mkdirSync(INBOX, { recursive: true });
  fs.mkdirSync(OUTBOX, { recursive: true });
  const child = spawn(process.execPath, [DAEMON_SCRIPT], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: POOL_ROOT,
  });
  child.unref();
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    if (isDaemonAlive()) return;
  }
  throw new Error('bot-pool-daemon did not start within 15s');
}

async function dispatchPoolJob(job: Record<string, any>, timeoutMs = 150000): Promise<any> {
  await ensureDaemon();
  const id = `mcp-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const payload = { id, ...job };
  const tmp = path.join(INBOX, id + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(payload));
  fs.renameSync(tmp, path.join(INBOX, id + '.json'));

  const out = path.join(OUTBOX, id + '.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(out)) {
      try {
        const res = JSON.parse(fs.readFileSync(out, 'utf8'));
        try { fs.unlinkSync(out); } catch { /* ignore */ }
        return res;
      } catch {
        // file still flushing
      }
    }
    await sleep(200);
  }
  return { id, name: job.name, ok: false, error: `timeout waiting for pool job (${Math.round(timeoutMs / 1000)}s)` };
}

function summarizeLocalBot(bot: any) {
  if (!bot || !bot.entity) return { state: 'offline' };
  const p = bot.entity.position;
  const inv: Record<string, number> = {};
  for (const it of bot.inventory.items()) {
    inv[it.name] = (inv[it.name] || 0) + it.count;
  }
  return {
    state: 'online',
    username: bot.username,
    gameMode: bot.game?.gameMode || 'unknown',
    health: Math.round((bot.health ?? 0) * 10) / 10,
    food: bot.food ?? 0,
    position: { x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10, z: Math.round(p.z * 10) / 10 },
    inventory: inv,
  };
}

const blockSpecSchema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
  block: z.string().describe('block/item id, e.g. "oak_planks", "spruce_stairs"'),
  look: z.enum(['north', 'south', 'east', 'west']).optional().describe('player gaze direction when placing (controls stairs/bed/furnace/door facing without commands)'),
  half: z.enum(['bottom', 'top']).optional().describe('click upper/lower half for slabs and upside-down stairs'),
});

const coordSchema = z.object({ x: z.number(), y: z.number(), z: z.number() });

export function registerSwarmTools(
  server: McpServer,
  botManager: { getBot: () => any },
  markToolCall: () => void,
) {
  // 1. swarm_status
  server.tool(
    'swarm_status',
    'Inspect all 3 bots (main AIBot + pool bots AIBot2/AIBot3): online state, gameMode, position, health/food, and inventory summary.',
    {},
    async () => {
      markToolCall();
      const localBot = botManager.getBot();
      const poolAlive = isDaemonAlive();
      const poolStatus = readPoolStatus();
      const result = {
        mainBot: summarizeLocalBot(localBot),
        poolDaemonAlive: poolAlive,
        poolVersion: poolStatus?.version || 'unknown',
        poolBots: poolStatus?.bots || {},
      };
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }
  );

  // 2. swarm_command (single-bot player-level control)
  server.tool(
    'swarm_command',
    'Control a specific bot ("AIBot", "AIBot2", or "AIBot3") using pure player actions (no op commands): goto, dig_box, supply_collect, or chat.',
    {
      bot: z.enum(['AIBot', 'AIBot2', 'AIBot3']).describe('target bot name'),
      action: z.enum(['goto', 'dig_box', 'supply_collect', 'chat']).describe('player action to perform'),
      dest: coordSchema.optional().describe('for goto: target coordinates'),
      range: z.number().optional().describe('for goto: arrival radius (default 1)'),
      box: z.object({
        x1: z.number(), y1: z.number(), z1: z.number(),
        x2: z.number(), y2: z.number(), z2: z.number(),
        onlyBlock: z.string().optional(),
      }).optional().describe('for dig_box: region to dig block-by-block like a player'),
      chest: coordSchema.optional().describe('for supply_collect: container coordinates'),
      wants: z.array(z.object({ name: z.string(), count: z.number().optional() })).optional().describe('for supply_collect: items to withdraw'),
      message: z.string().optional().describe('for chat: text to say'),
    },
    async ({ bot: targetName, action, dest, range, box, chest, wants, message }) => {
      markToolCall();
      const actions = await loadActions();
      if (targetName === 'AIBot') {
        const localBot = botManager.getBot();
        if (!localBot) return { content: [{ type: 'text', text: 'AIBot is not connected.' }], isError: true };
        let res: any;
        if (action === 'goto') {
          if (!dest) return { content: [{ type: 'text', text: 'goto requires dest' }], isError: true };
          res = await actions.movePlayer(localBot, dest, range ?? 1, 25000);
        } else if (action === 'dig_box') {
          if (!box) return { content: [{ type: 'text', text: 'dig_box requires box' }], isError: true };
          res = await actions.digBoxPlayer(localBot, box);
        } else if (action === 'supply_collect') {
          if (!chest || !wants) return { content: [{ type: 'text', text: 'supply_collect requires chest and wants' }], isError: true };
          res = await actions.collectFromChest(localBot, chest, wants);
        } else if (action === 'chat') {
          localBot.chat(String(message || ''));
          res = { ok: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ bot: 'AIBot', action, ...res }, null, 2) }] };
      }

      // Pool bots: AIBot2 / AIBot3
      let job: Record<string, any> = { name: targetName, type: action };
      if (action === 'goto') {
        if (!dest) return { content: [{ type: 'text', text: 'goto requires dest' }], isError: true };
        job = { ...job, dest, range: range ?? 1 };
      } else if (action === 'dig_box') {
        if (!box) return { content: [{ type: 'text', text: 'dig_box requires box' }], isError: true };
        job = { ...job, ...box };
      } else if (action === 'supply_collect') {
        if (!chest || !wants) return { content: [{ type: 'text', text: 'supply_collect requires chest and wants' }], isError: true };
        job = { ...job, chest, wants };
      } else if (action === 'chat') {
        job = { ...job, message: message || '' };
      }
      const res = await dispatchPoolJob(job, 120000);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
  );

  // 3. check_walkability
  server.tool(
    'check_walkability',
    'Verify 2-block-tall player walkability from an entrance to every waypoint (rooms, beds, exits). Optionally overlay planned blueprint blocks to catch blocked doors BEFORE building.',
    {
      entrance: coordSchema.describe('starting standable foot coordinate (e.g. outside or inside main door)'),
      waypoints: z.array(z.object({
        name: z.string().optional(),
        x: z.number(),
        y: z.number(),
        z: z.number(),
        allowAdjacent: z.boolean().optional().describe('if true, standing 1 block adjacent counts as reachable (good for beds/tables)'),
      })).describe('target foot coordinates that must be reachable'),
      overlayBlocks: z.array(blockSpecSchema).optional().describe('optional planned blueprint to test before building'),
    },
    async ({ entrance, waypoints, overlayBlocks }) => {
      markToolCall();
      const localBot = botManager.getBot();
      if (!localBot) return { content: [{ type: 'text', text: 'AIBot is not connected.' }], isError: true };
      const actions = await loadActions();
      const res = actions.checkWalkability(localBot, { entrance, waypoints, overlayBlocks: overlayBlocks || [] });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
  );

  // 4. floor_plan
  server.tool(
    'floor_plan',
    'Render a top-down ASCII floor plan at a given Y level (with optional blueprint overlay) so you can visually verify doorways, corridors, and furniture spacing.',
    {
      x1: z.number(),
      z1: z.number(),
      x2: z.number(),
      z2: z.number(),
      y: z.number().describe('Y layer to inspect (e.g. floor+1 for walls/doors/furniture)'),
      overlayBlocks: z.array(blockSpecSchema).optional(),
    },
    async ({ x1, z1, x2, z2, y, overlayBlocks }) => {
      markToolCall();
      const localBot = botManager.getBot();
      if (!localBot) return { content: [{ type: 'text', text: 'AIBot is not connected.' }], isError: true };
      if (Math.abs(x2 - x1) > 40 || Math.abs(z2 - z1) > 40) {
        return { content: [{ type: 'text', text: 'Area too large for floor_plan (max 41x41).' }], isError: true };
      }
      const actions = await loadActions();
      const text = actions.renderFloorPlan(localBot, { x1, z1, x2, z2, y, overlayBlocks: overlayBlocks || [] });
      return { content: [{ type: 'text', text }] };
    }
  );

  // 5. swarm_build (multi-bot pure-player blueprint execution)
  server.tool(
    'swarm_build',
    'Build a blueprint in parallel across multiple bots (AIBot, AIBot2, AIBot3) using ONLY real player actions (no /fill or /setblock). Works in both Creative (fly + creative inventory) and Survival (pathfinder + inventory/chests). Automatically runs a walkability pre-check if entrance & waypoints are provided.',
    {
      blocks: z.array(blockSpecSchema).describe('blueprint blocks to place (max 300 per call)'),
      bots: z.array(z.enum(['AIBot', 'AIBot2', 'AIBot3'])).optional().describe('bots to assign (default: all currently online bots)'),
      supplyChests: z.array(coordSchema).optional().describe('for survival mode: chest/barrel coordinates to withdraw materials from'),
      entrance: coordSchema.optional().describe('optional entrance coord for pre-build walkability check'),
      waypoints: z.array(z.object({
        name: z.string().optional(),
        x: z.number(),
        y: z.number(),
        z: z.number(),
        allowAdjacent: z.boolean().optional(),
      })).optional().describe('optional room/exit coords that must remain walkable after building'),
    },
    async ({ blocks, bots: requestedBots, supplyChests, entrance, waypoints }) => {
      markToolCall();
      if (blocks.length === 0) {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, placed: 0 }) }] };
      }
      if (blocks.length > 300) {
        return { content: [{ type: 'text', text: 'Too many blocks in one swarm_build call (max 300). Split by layer or room.' }], isError: true };
      }

      const actions = await loadActions();
      const localBot = botManager.getBot();

      // Pre-build walkability gate
      if (entrance && waypoints && waypoints.length && localBot) {
        const pre = actions.checkWalkability(localBot, { entrance, waypoints, overlayBlocks: blocks });
        if (!pre.ok) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: false,
                stage: 'pre_check_failed',
                reason: 'Blueprint blocks a doorway or leaves a waypoint unreachable. Fix the blueprint before building.',
                walkability: pre,
              }, null, 2),
            }],
            isError: true,
          };
        }
      }

      // Determine active workers
      await ensureDaemon();
      const poolStatus = readPoolStatus();
      const available: string[] = [];
      const wanted = requestedBots && requestedBots.length ? requestedBots : ['AIBot', 'AIBot2', 'AIBot3'];
      for (const name of wanted) {
        if (name === 'AIBot') {
          if (localBot && localBot.entity) available.push('AIBot');
        } else if (poolStatus?.bots?.[name]?.state === 'online') {
          available.push(name);
        }
      }
      if (!available.length) {
        return { content: [{ type: 'text', text: 'No requested bots are online.' }], isError: true };
      }

      // Partition blueprint into non-overlapping spatial zones, matched to each bot's current position
      const workerPositions = available.map((name) => {
        if (name === 'AIBot') return localBot?.entity?.position ? { x: localBot.entity.position.x, z: localBot.entity.position.z } : null;
        const p = poolStatus?.bots?.[name]?.position;
        return p ? { x: p.x, z: p.z } : null;
      });
      const chunks = actions.partitionBlueprint(blocks, available.length, workerPositions);
      const t0 = Date.now();
      const tasks = available.map((name, idx) => {
        const sub = chunks[idx];
        if (!sub || !sub.length) return Promise.resolve({ name, ok: true, placed: 0, skipped: 0, failed: 0, missingMaterials: [] });
        if (name === 'AIBot') {
          return actions.executeBlueprintPlayer(localBot, sub, { supplyChests: supplyChests || [] })
            .then((r: any) => ({ name: 'AIBot', ...r }));
        }
        return dispatchPoolJob({
          name,
          type: 'place_blocks',
          blocks: sub,
          supplyChests: supplyChests || [],
        }, 160000);
      });

      const workerResults = await Promise.all(tasks);
      const totalPlaced = workerResults.reduce((s, r) => s + (r.placed || 0), 0);
      const totalSkipped = workerResults.reduce((s, r) => s + (r.skipped || 0), 0);
      const totalFailed = workerResults.reduce((s, r) => s + (r.failed || 0), 0);
      const missingMaterials = [...new Set(workerResults.flatMap((r) => r.missingMaterials || []))];

      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: totalFailed === 0,
            elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
            workers: available,
            totalPlaced,
            totalSkipped,
            totalFailed,
            missingMaterials,
            workerResults,
          }, null, 2),
        }],
      };
    }
  );
}
