import mineflayer, { Bot } from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
const { pathfinder, Movements, goals } = pathfinderPkg;
import pvp from 'mineflayer-pvp';
import * as autoEatPkg from 'mineflayer-auto-eat';
const autoEat = autoEatPkg.loader;

import { createRequire } from 'module';
const require = createRequire(import.meta.url);

export interface BotConfig {
  host: string;
  port: number;
  username: string;
  version?: string;
  auth?: 'offline' | 'microsoft';
}

export interface ChatEntry {
  /** server time of arrival (ms since epoch) */
  t: number;
  /** display name of who spoke */
  from: string;
  /** 'public' = player chat, 'whisper' = directed at this bot, 'system' = world events (join/leave/broadcast) */
  kind: 'public' | 'whisper' | 'system';
  text: string;
  /** monotonically increasing; lets read_chat use since=<seq> */
  seq: number;
  /** true until read_chat consumes it */
  unread: boolean;
}

export interface BotState {
  bot: Bot | null;
  connected: boolean;
  config: BotConfig | null;
  movements: InstanceType<typeof Movements> | null;
  chats: ChatEntry[];
  chatSeq: number;
}

/** Keep the last N chat lines. Old ones drop off — chat is a rolling window, not a log. */
const CHAT_KEEP = 30;

class BotManager {
  private state: BotState = {
    bot: null,
    connected: false,
    config: null,
    movements: null,
    chats: [],
    chatSeq: 0,
  };

  async connect(config: BotConfig): Promise<string> {
    if (this.state.connected && this.state.bot) {
      return 'Bot is already connected. Disconnect first before connecting to a new server.';
    }

    return new Promise((resolve, reject) => {
      try {
        const bot = mineflayer.createBot({
          host: config.host,
          port: config.port,
          username: config.username,
          version: config.version || undefined,
          auth: config.auth || 'offline',
        });

        // Load plugins
        bot.loadPlugin(pathfinder);
        bot.loadPlugin(pvp.plugin);
        bot.loadPlugin(autoEat);

        bot.once('spawn', () => {
          // Initialize movements after spawn when we know the version
          const mcData = require('minecraft-data')(bot.version);
          this.state.movements = new Movements(bot);
          bot.pathfinder.setMovements(this.state.movements);

          this.state.bot = bot;
          this.state.connected = true;
          this.state.config = config;

          // Setup auto-eat (using any to bypass type issues)
          (bot as any).autoEat.options = {
            priority: 'foodPoints',
            startAt: 14,
            bannedFood: [],
          };

          // P0-3: reflection layer (pure program logic, zero LLM calls).
          setupReflectionLayer(bot);

          // Chat intake: without this the bot can only monologue — it broadcasts
          // but never hears anyone. Both listeners are cheap and never call an LLM;
          // they just fill a rolling buffer the model reads via read_chat/get_status.
          bot.on('chat', (username: string, message: string) => {
            if (username === bot.username) return; // our own broadcast echoing back
            this.pushChat(username, 'public', message);
          });
          bot.on('whisper', (username: string, message: string) => {
            if (username === bot.username) return;
            this.pushChat(username, 'whisper', message);
          });
          // 'chat' only fires for player lines. Joins/leaves, server broadcasts and
          // command output arrive solely as position 'system' on messagestr — without
          // this the bot is deaf to everything happening in the world except speech.
          // Filter to 'system' so player lines are not recorded twice.
          bot.on('messagestr', (message: string, position: string) => {
            if (position !== 'system') return;
            const text = (message || '').trim();
            if (!text) return;
            this.pushChat('system', 'system', text);
          });

          resolve(`Successfully connected to ${config.host}:${config.port} as ${config.username}`);
        });

        bot.on('kicked', (reason) => {
          this.state.connected = false;
          console.error('Bot was kicked:', reason);
        });

        bot.on('error', (err) => {
          console.error('Bot error:', err);
          reject(err);
        });

        bot.on('end', () => {
          this.state.connected = false;
          this.state.bot = null;
        });

      } catch (error) {
        reject(error);
      }
    });
  }

  disconnect(): string {
    if (!this.state.bot || !this.state.connected) {
      return 'Bot is not connected.';
    }

    this.state.bot.quit();
    this.state.bot = null;
    this.state.connected = false;
    this.state.config = null;
    this.state.movements = null;
    this.state.chats = [];
    this.state.chatSeq = 0;

    return 'Bot disconnected successfully.';
  }

  private pushChat(from: string, kind: ChatEntry['kind'], text: string): void {
    this.state.chatSeq += 1;
    this.state.chats.push({
      t: Date.now(),
      from,
      kind,
      text,
      seq: this.state.chatSeq,
      unread: true,
    });
    if (this.state.chats.length > CHAT_KEEP) {
      this.state.chats.splice(0, this.state.chats.length - CHAT_KEEP);
    }
  }

  /**
   * Read buffered chat. `since` filters to seq > since (use the highest seq you
   * have seen). `consume` marks returned lines read; `peek` leaves them unread.
   */
  getChats(opts: { since?: number; consume?: boolean } = {}): ChatEntry[] {
    const since = opts.since ?? 0;
    const hits = this.state.chats.filter(c => c.seq > since);
    if (opts.consume) for (const c of hits) c.unread = false;
    return hits;
  }

  /** Highest seq so far — model echoes this back as `since` next call. */
  getChatSeq(): number {
    return this.state.chatSeq;
  }

  getBot(): Bot | null {
    return this.state.bot;
  }

  isConnected(): boolean {
    return this.state.connected;
  }

  getState(): BotState {
    return this.state;
  }

  getMovements(): InstanceType<typeof Movements> | null {
    return this.state.movements;
  }
}

// ============================================================================
// REFLECTION LAYER (P0-3)
// ============================================================================

/**
 * Blocks/positions the bot must never walk into. Checked in front of and under
 * the bot each physics tick while pathfinding is active.
 */
const DANGER_BLOCKS = new Set(['lava', 'fire', 'cactus']);

/** Silence window after any MCP tool call: reflection must not act in it. */
const REFLECTION_QUIET_MS = 6_000;
/** Pathfinding must be active for danger-stop to consider acting. */
let lastToolCallAt = 0;

/** Called from index.ts tool handlers to open the 6s reflection silence window. */
export function markToolCall(): void {
  lastToolCallAt = Date.now();
}

function inQuietWindow(): boolean {
  return Date.now() - lastToolCallAt < REFLECTION_QUIET_MS;
}

// Reflection handlers run on physicsTick (20/s). Both bot.blockAt scans and
// lookAt allocate aggressively — without throttling they pile up faster than
// they drain and blow the heap (OOM crash seen live in task_run). ~5 Hz is
// plenty for reflexes.
const REFLECTION_TICK_MS = 200;
let lastDangerCheckAt = 0;
let lastWatchAt = 0;
let lastWatchTargetPos: { x: number; y: number; z: number } | null = null;

/**
 * P0-3 resident listeners — pure program reflexes, no LLM involvement:
 *   1. danger stop: never pathfind into lava/fire/cactus (reuses stopPathfinding —
 *      the SAME cancel path as tool timeouts, per the invariant).
 *   2. pickup: walk to item entities dropped within 2 blocks.
 *   3. watch: look at nearby players within 16 blocks.
 * All three skip acting during the 6s quiet window after a tool call.
 * No combat: fighting decisions stay with the model.
 */
function setupReflectionLayer(bot: Bot): void {
  // --- 1. danger stop -------------------------------------------------------
  // Checked ~5/s while a pathfinder goal is active (throttled — see REFLECTION_TICK_MS).
  bot.on('physicsTick', () => {
    if (inQuietWindow()) return;
    const now = Date.now();
    if (now - lastDangerCheckAt < REFLECTION_TICK_MS) return;
    lastDangerCheckAt = now;
    const p = bot.entity?.position;
    if (!p) return;
    // A goal being active is the plugin's own signal that we are walking.
    const goalActive = (bot.pathfinder as any).goal;
    if (!goalActive) return;

    const base = p.floored();
    const scan: [number, number, number][] = [
      [0, -1, 0], [0, 0, 0],                     // under feet / at feet
      [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], // the four neighbors
      [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1], // one above neighbors (step-up path)
    ];
    for (const [dx, dy, dz] of scan) {
      const block = bot.blockAt(base.offset(dx, dy, dz));
      if (block && DANGER_BLOCKS.has(block.name)) {
        stopPathfinding(bot); // shared cancel path with P0-1 timeouts
        console.error(`[reflection] danger stop: ${block.name} at ${base.offset(dx, dy, dz)}`);
        return;
      }
    }
  });

  // --- 2. pickup nearby drops -------------------------------------------------
  // The quiet window blocks REFLECTION MOVEMENT so reflexes never fight a tool's
  // own walk — but short pickups (≤3 blocks, a toss's landing distance) are the
  // bot finishing its own toss, not fighting the model, so they run anyway.
  bot.on('entitySpawn', (entity: any) => {
    if (entity?.name !== 'item' || !entity.position) return;
    const botPos = bot.entity?.position;
    if (!botPos) return;
    const dist = entity.position.distanceTo(botPos);
    if (dist > 2) return; // only pick what's at our feet; no long chases

    if (dist <= 1.5) {
      // Arm's reach pickup: steer the bot onto the item so the hitboxes touch.
      // Need enough time to actually overlap — verified 600ms works in practice.
      bot.lookAt(entity.position.offset(0, 0, 0), true).catch(() => { /* ignore */ });
      setTimeout(() => {
        bot.setControlState('forward', true);
        setTimeout(() => bot.setControlState('forward', false), 600);
      }, 150);
      console.error(`[reflection] nudge-pickup item at ${Math.floor(dist)} blocks`);
      return;
    }

    if (inQuietWindow() && dist > 3) return; // no long pathfinding during quiet window

    // Walk to it via pathfinder. If a tool call starts mid-walk the quiet window
    // makes us yield, and the tool's own pathfinder goal replaces ours.
    const goal = new (require('mineflayer-pathfinder').goals).GoalNear(
      entity.position.x, entity.position.y, entity.position.z, 0.5
    );
    bot.pathfinder.setGoal(goal);
    console.error(`[reflection] picking up item within ${Math.floor(dist)} blocks`);
  });

  // --- 3. watch nearby players ------------------------------------------------
  // Throttled ~5/s AND deduped: only re-issue lookAt when the target moved
  // >0.5 blocks since the last look (a player standing still = one lookAt).
  bot.on('physicsTick', () => {
    if (inQuietWindow()) return;
    const now = Date.now();
    if (now - lastWatchAt < REFLECTION_TICK_MS) return;
    const botPos = bot.entity?.position;
    if (!botPos) return;
    let target: any = null;
    let bestDist = 16;
    for (const e of Object.values(bot.entities)) {
      if (!e || e.type !== 'player' || e === bot.entity || !e.position) continue;
      const d = e.position.distanceTo(botPos);
      if (d < bestDist) {
        bestDist = d;
        target = e;
      }
    }
    if (target) {
      const tp = target.position;
      const moved = !lastWatchTargetPos ||
        Math.abs(tp.x - lastWatchTargetPos.x) > 0.5 ||
        Math.abs(tp.z - lastWatchTargetPos.z) > 0.5 ||
        Math.abs(tp.y - lastWatchTargetPos.y) > 0.5;
      if (moved) {
        lastWatchAt = now;
        lastWatchTargetPos = { x: tp.x, y: tp.y, z: tp.z };
        // Look at the player's head. lookAt needs no pathfinder and is quick.
        bot.lookAt(tp.offset(0, 1.6, 0), false).catch(() => { /* ignore */ });
      }
    } else {
      lastWatchTargetPos = null;
    }
  });

  console.error('[reflection] layer armed: danger-stop / pickup / watch');
}

// ============================================================================
// NEARBY SUMMARY (P0-4)
// ============================================================================

/** Hostile-ish mobile entities worth reporting in the around summary. */
const HOSTILE_NAMES = new Set([
  'zombie', 'skeleton', 'creeper', 'spider', 'witch', 'enderman', 'drowned',
  'husk', 'stray', 'phantom', 'slime', 'magma_cube', 'blaze', 'ghast',
  'hoglin', 'zoglin', 'piglin', 'piglin_brute', 'pillager', 'vindicator',
  'evoker', 'ravager', 'vex', 'warden', 'wither', 'ender_dragon', 'silverfish',
  'cave_spider', 'zombie_villager', 'guardian', 'elder_guardian', 'shulker',
]);

interface NearbyEntitySummary { name: string; distance: number; health?: number; kind: 'hostile' | 'player' | 'drop' }
interface DangerBlockSummary { name: string; position: { x: number; y: number; z: number } }

export interface NearbySummary {
  hostiles: NearbyEntitySummary[];
  players: NearbyEntitySummary[];
  drops: { name: string; distance: number }[];
  dangers: DangerBlockSummary[];
}

/**
 * One-shot "what's around me" summary used by get_status's `around` field.
 * Pure function over the bot state — no side effects, no LLM involved.
 */
export function nearbySummary(bot: Bot, radius = 16): NearbySummary {
  const out: NearbySummary = { hostiles: [], players: [], drops: [], dangers: [] };
  const origin = bot.entity?.position;
  if (!origin) return out;

  for (const e of Object.values(bot.entities)) {
    if (!e || e === bot.entity || !e.position) continue;
    const dist = e.position.distanceTo(origin);
    if (dist > radius) continue;
    if (e.type === 'player') {
      out.players.push({ kind: 'player', name: e.username || 'player', distance: Math.floor(dist) });
    } else if (e.name && HOSTILE_NAMES.has(e.name)) {
      out.hostiles.push({
        kind: 'hostile',
        name: e.name,
        distance: Math.floor(dist),
        health: (e as any).health,
      });
    } else if (e.entityType !== undefined && (e as any).displayName === undefined && e.name === 'item') {
      // dropped item entity: mineflayer reports name 'item' with metadata stack in .displayName absent,
      // so read the stack via metadata when available.
      const meta = (e as any).metadata?.[8];
      const itemName = meta?.itemName || (e as any).itemName || 'item';
      out.drops.push({ name: String(itemName), distance: Math.floor(dist) });
    }
  }

  const byDist = (a: { distance: number }, b: { distance: number }) => a.distance - b.distance;
  out.hostiles.sort(byDist);
  out.players.sort(byDist);
  out.drops.sort(byDist);
  out.hostiles = out.hostiles.slice(0, 3);
  out.players = out.players.slice(0, 3);
  out.drops = out.drops.slice(0, 3);

  // Danger blocks within 3 blocks below/around feet: lava, fire, cactus.
  const base = origin.floored();
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -2; dy <= 0; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        const block = bot.blockAt(base.offset(dx, dy, dz));
        if (block && (block.name === 'lava' || block.name === 'fire' || block.name === 'cactus')) {
          out.dangers.push({
            name: block.name,
            position: { x: base.x + dx, y: base.y + dy, z: base.z + dz },
          });
        }
      }
    }
  }
  return out;
}

// ============================================================================
// ACTION BUDGET (P0-1)
// ============================================================================

/** Default budget for a single tool action slice (10s, same as mcp-mc-agent's CALL_BUDGET_MS). */
export const ACTION_BUDGET_MS = 10_000;

/**
 * Shared cancel path — used BOTH by tool timeout (withBudget onTimeout)
 * and by the reflection layer when it needs to stop walking. Keep it single-sourced.
 */
export function stopPathfinding(bot: Bot): void {
  try {
    bot.pathfinder.setGoal(null);
  } catch (e) {
    console.error('stopPathfinding:', e);
  }
}

export type BudgetResult<T> = { done: true; value: T } | { done: false };

/**
 * Race a promise against a time budget. On timeout, invoke onTimeout (cancel path)
 * and resolve {done:false}; late rejection of the underlying promise is swallowed.
 * Real errors (before the deadline) still reject so callers keep their error paths.
 */
export function withBudget<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<BudgetResult<T>> {
  return new Promise<BudgetResult<T>>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { onTimeout(); } catch (e) { console.error('withBudget onTimeout:', e); }
      resolve({ done: false });
    }, ms);
    p.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ done: true, value });
      },
      (err) => {
        if (settled) return; // late rejection after timeout cancel — ignore
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// Singleton instance
export const botManager = new BotManager();
export { goals };
