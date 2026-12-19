#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { botManager, goals, withBudget, stopPathfinding, ACTION_BUDGET_MS, nearbySummary, markToolCall } from './utils/bot-manager.js';
import { createTask, loadTasks, activeTask, updateProgress, clearFailures, recordFailure, resumeTask, listTasks, countInInventory, ResumeReport } from './utils/task-store.js';
import { localConfig } from './utils/local-config.js';
import { registerSwarmTools } from './utils/swarm.js';
import { Vec3 } from 'vec3';

import { createRequire } from 'module';
const require = createRequire(import.meta.url);

// Create the MCP server
const server = new McpServer(
  {
    name: 'minecraft-ai-mcp',
    version: '1.0.0',
  },
  {
    instructions: [
      'You control one Minecraft character through these tools.',
      '',
      'STAY IN THE GAME. The user put you in this world to play; finishing a task or',
      'feeling done is not a reason to disconnect. Only call disconnect when the user',
      'explicitly tells you to leave. Saying "that is enough for today" and going offline',
      'throws away the session the user set up — keep playing, keep exploring, keep asking',
      'what to do next.',
      '',
      'TALKING. You can hear the world, not just players: read_chat returns player chat,',
      'private messages, AND system lines (joins/leaves, server broadcasts) with kind',
      'public/whisper/system. get_status includes unreadChat. Poll read_chat before',
      'replying, so your answer responds to what was actually said. send_chat broadcasts;',
      'whisper messages one player.',
      '',
      'ACTING. Long moves are sliced into ~10s budgets: goto/dig/collect return',
      'arrived:false with remaining and a hint when not done — call again to continue.',
      'Do not treat that as failure.',
      ...(localConfig.persona ? ['', localConfig.persona] : []),
    ].join('\n'),
  }
);

// ============================================================================
// CONNECTION TOOLS
// ============================================================================

server.tool(
  'connect',
  'Connect the bot to a Minecraft server. host/username may be omitted when a local.config.json provides defaults.',
  {
    host: z.string().optional().describe('Server hostname or IP address (falls back to local.config.json)'),
    port: z.number().optional().describe('Server port (default: 25565, or local.config.json)'),
    username: z.string().optional().describe('Bot username (falls back to local.config.json). Must match [A-Za-z0-9_]{3,16} — non-ASCII names are rejected by the server.'),
    version: z.string().optional().describe('Minecraft version (auto-detect if not specified)'),
    auth: z.enum(['offline', 'microsoft']).optional().describe('Authentication type (default: offline)'),
  },
  async ({ host, port, username, version, auth }) => {
    const cfg = localConfig;
    const resolvedHost = host ?? cfg.host;
    const resolvedUser = username ?? cfg.username;
    if (!resolvedHost || !resolvedUser) {
      return {
        content: [{
          type: 'text',
          text: 'connect needs both host and username. Pass them as arguments, or create local.config.json with defaults (see local.config.example.json).',
        }],
        isError: true,
      };
    }
    try {
      const result = await botManager.connect({
        host: resolvedHost,
        port: port ?? cfg.port ?? 25565,
        username: resolvedUser,
        version: version ?? cfg.version,
        auth: auth ?? cfg.auth ?? 'offline',
      });
      return { content: [{ type: 'text', text: result }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to connect: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'disconnect',
  'Take the bot offline. ONLY call this when the user explicitly asks you to leave the game. Finishing a task, running out of ideas, or thinking "that is enough for today" is NOT a reason to disconnect — stay in the game and keep playing until told otherwise. Quitting on your own is abandoning the user\'s session, not completing it.',
  {},
  async () => {
    const result = botManager.disconnect();
    return { content: [{ type: 'text', text: result }] };
  }
);

server.tool(
  'get_status',
  'Get the current status of the bot including health, hunger, position, etc.',
  {},
  async () => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const status = {
      connected: botManager.isConnected(),
      username: bot.username,
      health: bot.health,
      food: bot.food,
      saturation: bot.foodSaturation,
      gameMode: bot.game.gameMode,
      difficulty: bot.game.difficulty,
      position: bot.entity?.position ? {
        x: Math.floor(bot.entity.position.x),
        y: Math.floor(bot.entity.position.y),
        z: Math.floor(bot.entity.position.z),
      } : null,
      dimension: bot.game.dimension,
      time: {
        day: Math.floor(bot.time.day),
        timeOfDay: bot.time.timeOfDay,
      },
      experience: {
        level: bot.experience.level,
        points: bot.experience.points,
        progress: bot.experience.progress,
      },
      isRaining: bot.isRaining,
      biome: bot.entity?.position ? bot.blockAt(bot.entity.position)?.biome?.name : 'unknown',
      // P0-4: one-shot surrounding summary (hostiles/players/drops/dangers).
      around: nearbySummary(bot),
      // Unread chat rides along so the model sees who spoke without an extra call.
      // Peek only — reading status must not swallow messages read_chat should return.
      chatSeq: botManager.getChatSeq(),
      unreadChat: botManager.getChats({ consume: false }).filter(c => c.unread),
    };

    return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
  }
);

// ============================================================================
// MOVEMENT TOOLS
// ============================================================================

server.tool(
  'goto',
  'Navigate the bot to specific coordinates using pathfinding',
  {
    x: z.number().describe('X coordinate'),
    y: z.number().describe('Y coordinate'),
    z: z.number().describe('Z coordinate'),
    radius: z.number().default(1).describe('Arrival radius: within this many blocks of the target counts as arrived (default: 1)'),
  },
  async ({ x, y, z, radius }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    try {
      // GoalNear radius is parameterized but defaults to the original value (1) — the
      // success-path arrival criterion must not change.
      const goal = new goals.GoalNear(x, y, z, radius);
      const budget = await withBudget(
        bot.pathfinder.goto(goal),
        ACTION_BUDGET_MS,
        () => stopPathfinding(bot)
      );

      if (budget.done) {
        return { content: [{ type: 'text', text: `Arrived at coordinates (${x}, ${y}, ${z})` }] };
      }

      // Budget ran out — report honestly instead of erroring/timing out the caller.
      const remaining = Math.floor(bot.entity?.position
        ? bot.entity.position.distanceTo(new Vec3(x, y, z))
        : -1);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ arrived: false, remaining, hint: '再叫一次接着走 (call goto again to continue)' }),
        }],
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to navigate: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'follow_player',
  'Follow a player for a limited time slice (10 seconds budget), then stop and report. NOT permanent follow — call again to continue following.',
  {
    playerName: z.string().describe('Name of the player to follow'),
    distance: z.number().default(2).describe('Distance to maintain from the player'),
  },
  async ({ playerName, distance }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const player = bot.players[playerName];
    if (!player || !player.entity) {
      return { content: [{ type: 'text', text: `Player ${playerName} not found or not in range.` }], isError: true };
    }

    try {
      const goal = new goals.GoalFollow(player.entity, distance);
      bot.pathfinder.setGoal(goal, true); // true for dynamic goal
      // Budget the follow: after the slice, stop and report instead of following forever.
      const budget = await withBudget(
        new Promise<void>((resolve) => {
          const done = () => resolve();
          bot.once('end', done);
          // GoalFollow is dynamic and never resolves on its own — the budget timer ends it.
        }),
        ACTION_BUDGET_MS,
        () => stopPathfinding(bot)
      );

      if (!budget.done) {
        const dist = Math.floor(player.entity?.position && bot.entity?.position
          ? player.entity.position.distanceTo(bot.entity.position)
          : -1);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              followed: true,
              budgetMs: ACTION_BUDGET_MS,
              stopped: true,
              remaining: dist,
              hint: `跟了 ${ACTION_BUDGET_MS / 1000} 秒已停下；要继续跟就再叫一次 (call follow_player again to keep following)`,
            }),
          }],
        };
      }

      bot.removeListener('end', () => { /* noop */ });
      return { content: [{ type: 'text', text: `Now following ${playerName} at distance ${distance}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to follow player: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'stop_movement',
  'Stop all movement and pathfinding',
  {},
  async () => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    bot.pathfinder.setGoal(null);
    bot.clearControlStates();
    return { content: [{ type: 'text', text: 'Movement stopped.' }] };
  }
);

server.tool(
  'jump',
  'Make the bot jump',
  {},
  async () => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    bot.setControlState('jump', true);
    setTimeout(() => bot.setControlState('jump', false), 500);
    return { content: [{ type: 'text', text: 'Jumped!' }] };
  }
);

server.tool(
  'look_at',
  'Make the bot look at specific coordinates',
  {
    x: z.number().describe('X coordinate to look at'),
    y: z.number().describe('Y coordinate to look at'),
    z: z.number().describe('Z coordinate to look at'),
  },
  async ({ x, y, z }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    await bot.lookAt(new Vec3(x, y, z));
    return { content: [{ type: 'text', text: `Now looking at (${x}, ${y}, ${z})` }] };
  }
);

// ============================================================================
// BLOCK INTERACTION TOOLS
// ============================================================================

server.tool(
  'dig_block',
  'Dig/break a block at specific coordinates',
  {
    x: z.number().describe('X coordinate of the block'),
    y: z.number().describe('Y coordinate of the block'),
    z: z.number().describe('Z coordinate of the block'),
  },
  async ({ x, y, z }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const block = bot.blockAt(new Vec3(x, y, z));
    if (!block) {
      return { content: [{ type: 'text', text: 'No block found at that position.' }], isError: true };
    }

    try {
      const budget = await withBudget(
        bot.dig(block),
        ACTION_BUDGET_MS,
        () => { try { bot.stopDigging(); } catch (e) { /* ignore */ } }
      );
      if (!budget.done) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ done: false, block: block.name, remaining: block.name ? 1 : 0, hint: '再叫一次接着挖 (call dig_block again to continue)' }),
          }],
        };
      }
      return { content: [{ type: 'text', text: `Successfully dug ${block.name} at (${x}, ${y}, ${z})` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to dig block: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'place_block',
  'Place a block from inventory at specific coordinates',
  {
    x: z.number().describe('X coordinate to place the block'),
    y: z.number().describe('Y coordinate to place the block'),
    z: z.number().describe('Z coordinate to place the block'),
    blockName: z.string().describe('Name of the block to place (e.g., "cobblestone", "dirt")'),
  },
  async ({ x, y, z, blockName }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    // Find the item in inventory
    const item = bot.inventory.items().find(i => i.name.includes(blockName.toLowerCase()));
    if (!item) {
      return { content: [{ type: 'text', text: `No ${blockName} found in inventory.` }], isError: true };
    }

    try {
      await bot.equip(item, 'hand');
      
      // Find a reference block to place against
      const referenceBlock = bot.blockAt(new Vec3(x, y - 1, z));
      if (!referenceBlock || referenceBlock.name === 'air') {
        return { content: [{ type: 'text', text: 'No reference block to place against.' }], isError: true };
      }

      await bot.placeBlock(referenceBlock, new Vec3(0, 1, 0));
      return { content: [{ type: 'text', text: `Successfully placed ${blockName} at (${x}, ${y}, ${z})` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to place block: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'get_block_info',
  'Get information about a block at specific coordinates',
  {
    x: z.number().describe('X coordinate'),
    y: z.number().describe('Y coordinate'),
    z: z.number().describe('Z coordinate'),
  },
  async ({ x, y, z }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const block = bot.blockAt(new Vec3(x, y, z));
    if (!block) {
      return { content: [{ type: 'text', text: 'No block found at that position.' }], isError: true };
    }

    const info = {
      name: block.name,
      type: block.type,
      hardness: block.hardness,
      diggable: block.diggable,
      boundingBox: block.boundingBox,
      material: block.material,
      position: { x, y, z },
    };

    return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
  }
);

server.tool(
  'find_blocks',
  'Find blocks of a specific type near the bot. With stats=true, returns a count summary instead of coordinates.',
  {
    blockName: z.string().describe('Name of the block to find (e.g., "diamond_ore", "iron_ore")'),
    maxDistance: z.number().default(32).describe('Maximum search distance'),
    count: z.number().default(10).describe('Maximum number of blocks to find'),
    stats: z.boolean().default(false).describe('If true, return only {count:N} summary instead of coordinates (use a large count like 1000 for an accurate total)'),
  },
  async ({ blockName, maxDistance, count, stats }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const mcData = require('minecraft-data')(bot.version);
    const blockType = mcData.blocksByName[blockName];

    if (!blockType) {
      return { content: [{ type: 'text', text: `Unknown block type: ${blockName}` }], isError: true };
    }

    const blocks = bot.findBlocks({
      matching: blockType.id,
      maxDistance,
      count,
    });

    // P0-4 stats mode: cheap "how much is around" summary without dumping coordinates.
    if (stats) {
      return { content: [{ type: 'text', text: JSON.stringify({ name: blockName, count: blocks.length, maxDistance, note: blocks.length >= count ? `reached the cap of ${count}; raise count for a full count` : 'full count' }) }] };
    }

    if (blocks.length === 0) {
      return { content: [{ type: 'text', text: `No ${blockName} found within ${maxDistance} blocks.` }] };
    }

    const results = blocks.map(pos => ({ x: pos.x, y: pos.y, z: pos.z }));
    return { content: [{ type: 'text', text: `Found ${blocks.length} ${blockName} blocks:\n${JSON.stringify(results, null, 2)}` }] };
  }
);

// ============================================================================
// INVENTORY TOOLS
// ============================================================================

server.tool(
  'get_inventory',
  'Get the current inventory contents',
  {},
  async () => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const items = bot.inventory.items().map(item => ({
      name: item.name,
      count: item.count,
      slot: item.slot,
      displayName: item.displayName,
    }));

    if (items.length === 0) {
      return { content: [{ type: 'text', text: 'Inventory is empty.' }] };
    }

    return { content: [{ type: 'text', text: JSON.stringify(items, null, 2) }] };
  }
);

server.tool(
  'equip_item',
  'Equip an item from inventory',
  {
    itemName: z.string().describe('Name of the item to equip'),
    destination: z.enum(['hand', 'off-hand', 'head', 'torso', 'legs', 'feet']).default('hand').describe('Where to equip the item'),
  },
  async ({ itemName, destination }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const item = bot.inventory.items().find(i => i.name.includes(itemName.toLowerCase()));
    if (!item) {
      return { content: [{ type: 'text', text: `No ${itemName} found in inventory.` }], isError: true };
    }

    try {
      await bot.equip(item, destination);
      return { content: [{ type: 'text', text: `Equipped ${item.name} to ${destination}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to equip item: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'drop_item',
  'Drop items from inventory',
  {
    itemName: z.string().describe('Name of the item to drop'),
    count: z.number().optional().describe('Number of items to drop (all if not specified)'),
  },
  async ({ itemName, count }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const item = bot.inventory.items().find(i => i.name.includes(itemName.toLowerCase()));
    if (!item) {
      return { content: [{ type: 'text', text: `No ${itemName} found in inventory.` }], isError: true };
    }

    try {
      await bot.toss(item.type, null, count || item.count);
      return { content: [{ type: 'text', text: `Dropped ${count || item.count} ${item.name}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to drop item: ${error}` }], isError: true };
    }
  }
);

// ============================================================================
// CRAFTING TOOLS
// ============================================================================

server.tool(
  'craft_item',
  'Craft an item using available materials. count means CRAFT RUNS by default (mode "times"); with mode "target", count means the TOTAL number of the item you want in inventory — the tool converts to runs using the recipe yield and subtracts what you already have. Reports missing materials in detail instead of a generic error.',
  {
    itemName: z.string().describe('Name of the item to craft'),
    count: z.number().default(1).describe('Number of craft runs (mode=times, default) OR total target count in inventory (mode=target)'),
    mode: z.enum(['times', 'target']).default('times').describe('times: count = number of craft runs (original behavior). target: count = total items you want in inventory.'),
  },
  async ({ itemName, count, mode }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const mcData = require('minecraft-data')(bot.version);
    const item = mcData.itemsByName[itemName];

    if (!item) {
      return { content: [{ type: 'text', text: `Unknown item: ${itemName}` }], isError: true };
    }

    // Find a nearby crafting table first — table-requiring recipes (tools) need it passed to recipesFor
    const craftingTable = bot.findBlock({
      matching: mcData.blocksByName.crafting_table?.id,
      maxDistance: 4,
    });

    // P0-5: query ALL recipes (not just inventory-feasible ones). recipesFor filters
    // to "craftable right now with current inventory", which reports "No recipe found"
    // even when the recipe exists but materials are missing — the exact case we must
    // report in detail instead.
    const Recipe = require('prismarine-recipe')(bot.registry).Recipe;
    const allRecipes: any[] = Recipe.find(item.id, null);
    // Prefer recipes that don't require a table when none is nearby.
    const recipes = allRecipes.filter(r => !r.requiresTable || craftingTable);
    if (recipes.length === 0) {
      if (allRecipes.length > 0) {
        return { content: [{ type: 'text', text: `Recipe for ${itemName} requires a crafting table but none is within 4 blocks.` }], isError: true };
      }
      return { content: [{ type: 'text', text: `No recipe found for ${itemName}` }], isError: true };
    }

    const recipe = recipes[0];
    const resultCount = (recipe.result && recipe.result.count) || 1;

    const countOf = (id: number) =>
      bot.inventory.items().filter(i => i.type === id).reduce((sum, i) => sum + i.count, 0);

    // Resolve how many craft runs the request means BEFORE checking materials,
    // so the missing report reflects the real plan:
    //   mode 'times'  → count = craft runs (original behavior, unchanged).
    //   mode 'target' → count = total wanted in inventory;
    //                   runs = ceil((target - alreadyHave) / yieldPerRun)
    let runs = count;
    if (mode === 'target') {
      const alreadyHave0 = countOf(item.id);
      const toMake = Math.max(0, count - alreadyHave0);
      runs = Math.ceil(toMake / resultCount);
    }

    // P0-5: evaluate ingredient availability against the inventory and report
    // missing materials in detail instead of failing with a generic craft error.
    const missing: { name: string; need: number; have: number }[] = [];
    const ingredientIds = new Set<number>();
    for (const ing of (recipe.ingredients || []).filter(Boolean)) {
      ingredientIds.add(ing.id);
    }
    for (const id of ingredientIds) {
      const perRun = (recipe.ingredients || []).filter((i: any) => i && i.id === id).length;
      const need = perRun * runs;
      const have = countOf(id);
      if (have < need) {
        const mcItem = mcData.items[id];
        missing.push({ name: mcItem ? mcItem.name : `id:${id}`, need, have });
      }
    }

    if (missing.length > 0) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            crafted: 0,
            missing,
            hint: '缺料：先去收集 missing 里列出的物品（have 是背包现有数，need 是本次合成所需）',
          }),
        }],
      };
    }

    try {
      // runs was already resolved above (mode 'times' → count; mode 'target' → converted).
      if (runs <= 0) {
        const alreadyHave = countOf(item.id);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ crafted: 0, have: alreadyHave, target: count, hint: '背包里已有的数量已达目标，无需合成' }),
          }],
        };
      }
      await bot.craft(recipe, runs, craftingTable || undefined);
      const haveNow = countOf(item.id);
      const msg = mode === 'target'
        ? `Crafted ${runs} run(s) of ${itemName} (yield ${resultCount}/run). Now have ${haveNow} in inventory (target ${count}).`
        : `Successfully crafted ${runs} ${itemName}`;
      return { content: [{ type: 'text', text: msg }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to craft: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'get_recipes',
  'Get available crafting recipes for an item',
  {
    itemName: z.string().describe('Name of the item to get recipes for'),
  },
  async ({ itemName }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const mcData = require('minecraft-data')(bot.version);
    const item = mcData.itemsByName[itemName];
    
    if (!item) {
      return { content: [{ type: 'text', text: `Unknown item: ${itemName}` }], isError: true };
    }

    const craftingTable = bot.findBlock({
      matching: mcData.blocksByName.crafting_table?.id,
      maxDistance: 4,
    });
    const recipes = bot.recipesFor(item.id, null, 1, craftingTable);
    if (recipes.length === 0) {
      return { content: [{ type: 'text', text: `No recipes found for ${itemName}` }] };
    }

    const recipeInfo = recipes.map((recipe, i) => ({
      index: i,
      requiresCraftingTable: recipe.requiresTable,
      ingredients: recipe.ingredients || recipe.inShape?.flat().filter(Boolean),
    }));

    return { content: [{ type: 'text', text: JSON.stringify(recipeInfo, null, 2) }] };
  }
);

// ============================================================================
// SMELTING TOOLS
// ============================================================================

server.tool(
  'smelt',
  'Smelt an input item in a nearby furnace. Places a furnace from inventory if needed. Waits for completion and takes the output.',
  {
    inputName: z.string().describe('Item to smelt, e.g. "raw_iron", "raw_gold", "sand"'),
    fuelName: z.string().default('coal').describe('Fuel item, e.g. "coal", "oak_planks", "charcoal"'),
    count: z.number().default(1).describe('How many to smelt'),
  },
  async ({ inputName, fuelName, count }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const mcData = require('minecraft-data')(bot.version);
    const myItems = () => bot.inventory.items();

    // Ensure a furnace is in the world (place one from inventory if needed)
    let furnaceBlock = bot.findBlock({
      matching: mcData.blocksByName.furnace?.id,
      maxDistance: 5,
    });
    if (!furnaceBlock) {
      const f = myItems().find(i => i.name === 'furnace');
      if (!f) {
        return { content: [{ type: 'text', text: 'No furnace in inventory and none nearby.' }], isError: true };
      }
      const base = bot.entity.position.floored();
      let placed = false;
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [1, 0, 1], [-1, 0, -1], [1, 0, -1], [-1, 0, 1]]) {
        const ref = new Vec3(base.x + dx, base.y + dy - 1, base.z + dz);
        const destB = bot.blockAt(new Vec3(base.x + dx, base.y + dy, base.z + dz));
        const refB = bot.blockAt(ref);
        if (refB && refB.name !== 'air' && destB && destB.name === 'air') {
          try {
            await bot.equip(f, 'hand');
            await bot.placeBlock(refB, new Vec3(0, 1, 0));
            placed = true;
          } catch (e) { /* try next spot */ }
          break;
        }
      }
      if (!placed) {
        return { content: [{ type: 'text', text: 'Could not place the furnace.' }], isError: true };
      }
      furnaceBlock = bot.findBlock({ matching: mcData.blocksByName.furnace?.id, maxDistance: 5 });
      if (!furnaceBlock) {
        return { content: [{ type: 'text', text: 'Furnace placed but not found.' }], isError: true };
      }
    }

    const input = myItems().find(i => i.name === inputName) || myItems().find(i => i.name.includes(inputName));
    if (!input) {
      return { content: [{ type: 'text', text: `No ${inputName} in inventory.` }], isError: true };
    }
    const fuel = myItems().find(i => i.name === fuelName) || myItems().find(i => i.name.includes(fuelName));
    if (!fuel) {
      return { content: [{ type: 'text', text: `No fuel (${fuelName}) in inventory.` }], isError: true };
    }

    const toSmelt = Math.min(count, input.count);
    let furnace;
    try {
      furnace = await bot.openFurnace(furnaceBlock);
      // Standard furnace slot layout: 0 = input, 1 = fuel, 2 = output
      await furnace.putInput(input.type, null, toSmelt);
      await furnace.putFuel(fuel.type, null, 1);
    } catch (e) {
      return { content: [{ type: 'text', text: `Furnace error: ${e}` }], isError: true };
    }

    // Wait until the output slot matches the requested count (or timeout)
    const deadline = Date.now() + Math.max(20000, toSmelt * 12000);
    while (Date.now() < deadline) {
      if (furnace.outputItem() && furnace.outputItem().count >= toSmelt) break;
      await new Promise(r => setTimeout(r, 500));
    }

    let taken = 0;
    let outName = 'output';
    try {
      const out = furnace.outputItem();
      if (out) {
        outName = (mcData.items[out.type] && mcData.items[out.type].name) || 'output';
        await furnace.takeOutput();
        taken = out.count;
      }
      const leftover = furnace.inputItem();
      if (leftover) await furnace.takeInput();
    } catch (e) { /* ignore */ }
    try { furnace.close(); } catch (e) { /* ignore */ }

    if (taken === 0) {
      return { content: [{ type: 'text', text: `Smelting produced nothing (check input/fuel).` }], isError: true };
    }
    return { content: [{ type: 'text', text: `Smelted ${taken} ${inputName} -> ${outName}` }] };
  }
);

// ============================================================================
// COMBAT TOOLS
// ============================================================================

server.tool(
  'attack_entity',
  'Attack a nearby entity',
  {
    entityType: z.string().describe('Type of entity to attack (e.g., "zombie", "skeleton", or a player name)'),
  },
  async ({ entityType }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    // Find the entity
    const entity = Object.values(bot.entities).find(e => {
      if (e.type === 'player') {
        return e.username?.toLowerCase() === entityType.toLowerCase();
      }
      return e.name?.toLowerCase() === entityType.toLowerCase();
    });

    if (!entity) {
      return { content: [{ type: 'text', text: `No ${entityType} found nearby.` }], isError: true };
    }

    try {
      bot.pvp.attack(entity);
      return { content: [{ type: 'text', text: `Now attacking ${entityType}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to attack: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'stop_attack',
  'Stop attacking the current target',
  {},
  async () => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    bot.pvp.stop();
    return { content: [{ type: 'text', text: 'Stopped attacking.' }] };
  }
);

server.tool(
  'get_nearby_entities',
  'Get a list of nearby entities',
  {
    maxDistance: z.number().default(32).describe('Maximum distance to search'),
  },
  async ({ maxDistance }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const entities = Object.values(bot.entities)
      .filter(e => {
        if (!e.position || !bot.entity?.position) return false;
        return e.position.distanceTo(bot.entity.position) <= maxDistance && e !== bot.entity;
      })
      .map(e => ({
        type: e.type,
        name: e.name || e.username || 'unknown',
        position: {
          x: Math.floor(e.position!.x),
          y: Math.floor(e.position!.y),
          z: Math.floor(e.position!.z),
        },
        distance: Math.floor(e.position!.distanceTo(bot.entity!.position)),
        health: (e as any).health,
      }));

    if (entities.length === 0) {
      return { content: [{ type: 'text', text: 'No entities found nearby.' }] };
    }

    return { content: [{ type: 'text', text: JSON.stringify(entities, null, 2) }] };
  }
);

// ============================================================================
// CHAT TOOLS
// ============================================================================

server.tool(
  'read_chat',
  'Read what players said in game (public chat + private messages addressed to this bot). Without this the bot is deaf: send_chat broadcasts but nothing is heard. Poll this before replying so you answer what was actually said, not what you assume.',
  {
    since: z.number().optional().describe('Only return lines with seq greater than this. Pass back the highest seq you already saw. Omit for all buffered lines.'),
    consume: z.boolean().default(true).describe('Mark returned lines as read so get_status stops listing them. Set false to peek without clearing.'),
  },
  async ({ since, consume }) => {
    markToolCall();
    if (!botManager.isConnected()) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const lines = botManager.getChats({ since, consume });
    const now = Date.now();
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          count: lines.length,
          chatSeq: botManager.getChatSeq(),
          lines: lines.map(l => ({
            seq: l.seq,
            from: l.from,
            kind: l.kind,
            text: l.text,
            secondsAgo: Math.round((now - l.t) / 1000),
          })),
        }, null, 2),
      }],
    };
  }
);

server.tool(
  'send_chat',
  'Send a chat message in the game',
  {
    message: z.string().describe('Message to send'),
  },
  async ({ message }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    bot.chat(message);
    return { content: [{ type: 'text', text: `Sent message: ${message}` }] };
  }
);

server.tool(
  'whisper',
  'Send a private message to a player',
  {
    playerName: z.string().describe('Name of the player to whisper to'),
    message: z.string().describe('Message to send'),
  },
  async ({ playerName, message }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    bot.whisper(playerName, message);
    return { content: [{ type: 'text', text: `Whispered to ${playerName}: ${message}` }] };
  }
);

// ============================================================================
// UTILITY TOOLS
// ============================================================================

server.tool(
  'get_players',
  'Get a list of all players on the server',
  {},
  async () => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const players = Object.values(bot.players).map(p => ({
      username: p.username,
      ping: p.ping,
      gamemode: p.gamemode,
      position: p.entity?.position ? {
        x: Math.floor(p.entity.position.x),
        y: Math.floor(p.entity.position.y),
        z: Math.floor(p.entity.position.z),
      } : 'Not in view range',
    }));

    return { content: [{ type: 'text', text: JSON.stringify(players, null, 2) }] };
  }
);

server.tool(
  'use_item',
  'Use/activate the currently held item (right-click action)',
  {},
  async () => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    try {
      await bot.activateItem();
      return { content: [{ type: 'text', text: 'Item activated.' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to use item: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'eat',
  'Eat a specific food item',
  {
    foodName: z.string().optional().describe('Name of the food to eat (auto-selects if not specified)'),
  },
  async ({ foodName }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    try {
      if (foodName) {
        const food = bot.inventory.items().find(i => i.name.includes(foodName.toLowerCase()));
        if (!food) {
          return { content: [{ type: 'text', text: `No ${foodName} found in inventory.` }], isError: true };
        }
        await bot.equip(food, 'hand');
        await bot.consume();
        return { content: [{ type: 'text', text: `Ate ${food.name}` }] };
      } else {
        // Let auto-eat handle it
        bot.autoEat.eat();
        return { content: [{ type: 'text', text: 'Eating...' }] };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to eat: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'sleep',
  'Sleep in a nearby bed',
  {},
  async () => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const mcData = require('minecraft-data')(bot.version);
    const bedBlocks = Object.keys(mcData.blocksByName).filter(name => name.includes('bed'));
    const bedIds = bedBlocks.map(name => mcData.blocksByName[name]?.id).filter(Boolean);

    const bed = bot.findBlock({
      matching: bedIds,
      maxDistance: 6,
    });

    if (!bed) {
      return { content: [{ type: 'text', text: 'No bed found nearby.' }], isError: true };
    }

    try {
      await bot.sleep(bed);
      return { content: [{ type: 'text', text: 'Now sleeping.' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to sleep: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'wake',
  'Wake up from sleeping',
  {},
  async () => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    try {
      await bot.wake();
      return { content: [{ type: 'text', text: 'Woke up.' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to wake up: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'collect_block',
  'Navigate to and collect a specific block type',
  {
    blockName: z.string().describe('Name of the block to collect'),
    count: z.number().default(1).describe('Number of blocks to collect'),
  },
  async ({ blockName, count }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const mcData = require('minecraft-data')(bot.version);
    const blockType = mcData.blocksByName[blockName];
    
    if (!blockType) {
      return { content: [{ type: 'text', text: `Unknown block type: ${blockName}` }], isError: true };
    }

    const blocks = bot.findBlocks({
      matching: blockType.id,
      maxDistance: 64,
      count: count,
    });

    if (blocks.length === 0) {
      return { content: [{ type: 'text', text: `No ${blockName} found nearby.` }], isError: true };
    }

    try {
      // NOTE: bot.collectBlock.collect() is NOT used — the plugin OOMs on 1.21.6
      // (verified: even a raw single-stone collect blows the 2GB heap). We dig
      // with primitives instead: goto next to each block, then dig it.
      const targets = blocks.map(pos => bot.blockAt(pos)!).filter(Boolean);
      const dug: string[] = [];
      const budget = await withBudget(
        (async () => {
          for (const block of targets) {
            const p = block.position;
            await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 2));
            await bot.dig(block);
            dug.push(`${block.name}@${p.x},${p.y},${p.z}`);
          }
        })(),
        ACTION_BUDGET_MS,
        () => stopPathfinding(bot)
      );
      if (!budget.done) {
        // Count what actually landed in the inventory this slice.
        const have = bot.inventory.items()
          .filter(i => i.name === blockName || i.name.includes(blockName.toLowerCase()))
          .reduce((sum, i) => sum + i.count, 0);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              done: false,
              collected: have,
              remaining: Math.max(0, count - have),
              hint: '再叫一次接着捡 (call collect_block again to continue)',
            }),
          }],
        };
      }
      // P0-2: auto-bookkeeping — if an active task tracks this item, update it
      // from the real inventory (ledger follows the backpack, never the reverse).
      const active = activeTask();
      if (active && (active.itemName === blockName || blockName.includes(active.itemName))) {
        const invNow = bot.inventory.items().map(i => ({ name: i.name, count: i.count }));
        updateProgress(active.taskId, countInInventory(invNow, active.itemName), `collect_block ${blockName}`);
      }
      if (dug.length === 0) {
        return { content: [{ type: 'text', text: JSON.stringify({ dug: 0, collected: 0, hint: '时间片内没挖到方块，再叫一次' }) }] };
      }
      const gained = bot.inventory.items()
        .filter(i => i.name === blockName || i.name.includes(blockName.toLowerCase()))
        .reduce((sum, i) => sum + i.count, 0);
      if (gained === 0) {
        // Creative mode digs produce no drops — report honestly instead of
        // pretending blocks were "collected".
        return { content: [{ type: 'text', text: JSON.stringify({ dug: dug.length, collected: 0, note: `挖了 ${dug.length} 块但创造模式挖掘不掉物品`, dugList: dug }) }] };
      }
      return { content: [{ type: 'text', text: `Collected ${targets.length} ${blockName}` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to collect: ${error}` }], isError: true };
    }
  }
);

server.tool(
  'activate_block',
  'Activate/interact with a block (like opening a chest, pressing a button)',
  {
    x: z.number().describe('X coordinate of the block'),
    y: z.number().describe('Y coordinate of the block'),
    z: z.number().describe('Z coordinate of the block'),
  },
  async ({ x, y, z }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const block = bot.blockAt(new Vec3(x, y, z));
    if (!block) {
      return { content: [{ type: 'text', text: 'No block found at that position.' }], isError: true };
    }

    try {
      await bot.activateBlock(block);
      return { content: [{ type: 'text', text: `Activated ${block.name} at (${x}, ${y}, ${z})` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Failed to activate block: ${error}` }], isError: true };
    }
  }
);

// ============================================================================
// TASK TOOLS (P0-2) — long-running job ledger persisted to tasks.json
// ============================================================================

server.tool(
  'task_plan',
  'Plan a long-running task (e.g. "collect N of item X") and persist it to tasks.json. Survives MCP restarts.',
  {
    goal: z.string().describe('Human-readable goal, e.g. "collect 40 iron ingots"'),
    itemName: z.string().describe('Block/item name to track in inventory, e.g. "iron_ingot"'),
    total: z.number().describe('Total amount to end up with'),
  },
  async ({ goal, itemName, total }) => {
    const task = createTask(goal, itemName, total);
    return { content: [{ type: 'text', text: JSON.stringify({ planned: true, taskId: task.taskId, goal, itemName, total }) }] };
  }
);

server.tool(
  'task_run',
  'Run one round of the active task: collect a slice toward the goal and update the ledger against the real inventory afterwards.',
  {
    taskId: z.string().optional().describe('Task to run (defaults to the single active task)'),
  },
  async ({ taskId }) => {
    markToolCall();
    const bot = botManager.getBot();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const task = (taskId ? loadTasks()[taskId] : activeTask()) || null;
    if (!task) {
      return { content: [{ type: 'text', text: 'No task found. Use task_plan first.' }], isError: true };
    }

    const remaining = Math.max(0, task.progress.total - task.progress.done);
    if (remaining === 0) {
      return { content: [{ type: 'text', text: JSON.stringify({ done: true, taskId: task.taskId, hint: '任务已完成' }) }] };
    }

    const slice = Math.max(1, Math.min(4, remaining));
    try {
      const mcData = require('minecraft-data')(bot.version);
      const blockType = mcData.blocksByName[task.itemName] || mcData.blocksByName[`${task.itemName}_ore`];
      if (!blockType) {
        recordFailure(task.taskId, `unknown block ${task.itemName}`);
        return { content: [{ type: 'text', text: `Unknown block type in task: ${task.itemName}` }], isError: true };
      }

      const found = bot.findBlocks({ matching: blockType.id, maxDistance: 64, count: slice });
      if (found.length === 0) {
        recordFailure(task.taskId, `no ${task.itemName} found nearby`);
        return { content: [{ type: 'text', text: JSON.stringify({ ran: false, reason: `no ${task.itemName} within 64 blocks`, taskId: task.taskId }) }] };
      }

      const targets = found.map(pos => bot.blockAt(pos)!).filter(Boolean);
      // NOTE: no bot.collectBlock here — same 1.21.6 OOM as collect_block.
      // Primitive dig: goto next to the block, dig it, then recount inventory.
      const dug: string[] = [];
      const budget = await withBudget(
        (async () => {
          for (const block of targets) {
            const p = block.position;
            await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 2));
            await bot.dig(block);
            dug.push(`${block.name}@${p.x},${p.y},${p.z}`);
          }
        })(),
        ACTION_BUDGET_MS,
        () => stopPathfinding(bot)
      );

      // Ledger follows reality: recount the backpack after the round.
      const inv = bot.inventory.items().map(i => ({ name: i.name, count: i.count }));
      const have = countInInventory(inv, task.itemName);
      updateProgress(task.taskId, have, `collect ${task.itemName} x${slice}`);
      if (budget.done) clearFailures(task.taskId);

      const left = Math.max(0, task.progress.total - have);
      // Creative mode: digs produce no drops — say so instead of a silent zero.
      const noDropNote = (dug.length > 0 && have === 0)
        ? `挖了 ${dug.length} 块但创造模式挖掘不掉物品，背包没进账`
        : undefined;
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ran: true,
            sliceComplete: budget.done,
            dug: dug.length,
            inventoryCount: have,
            remaining: left,
            taskId: task.taskId,
            note: noDropNote,
            hint: left > 0 ? (budget.done ? '继续 task_run 推进下一片' : '本片未完，再 task_run 一次接着走') : '任务完成',
          }),
        }],
      };
    } catch (error) {
      const streak = recordFailure(task.taskId, String(error));
      const warn = streak >= 3 ? ` ⚠ 同一动作已连败 ${streak} 次，别原地重试` : '';
      return { content: [{ type: 'text', text: `Task round failed: ${error}${warn}` }], isError: true };
    }
  }
);

server.tool(
  'task_resume',
  'Resume a task after a restart: cross-checks the ledger against the REAL inventory. If they disagree, verified:false and the real count wins.',
  {
    taskId: z.string().optional().describe('Task to resume (defaults to the single active task)'),
  },
  async ({ taskId }) => {
    markToolCall();
    const bot = botManager.getBot();
    if (!bot) {
      return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    }

    const inv = bot.inventory.items().map(i => ({ name: i.name, count: i.count }));
    let report: ResumeReport | null = null;
    if (taskId) {
      report = resumeTask(taskId, inv);
    } else {
      const task = activeTask();
      report = task ? resumeTask(task.taskId, inv) : null;
    }

    if (!report) {
      return { content: [{ type: 'text', text: 'No task found to resume.' }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify(report) }] };
  }
);

server.tool(
  'task_list',
  'List all tasks in the ledger with their status and progress.',
  {},
  async () => {
    const tasks = listTasks();
    if (tasks.length === 0) {
      return { content: [{ type: 'text', text: 'No tasks in the ledger.' }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(tasks, null, 2) }] };
  }
);

// ============================================================================
// CREATIVE BUILDING TOOLS (added locally: creative_give / creative_place / survey_area)
// ============================================================================

const HOTBAR_START = 36;
const sleepMs = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function isSolidCell(b: any): boolean {
  return !!b && b.boundingBox === 'block';
}

const NON_AIR_NAMES = new Set(['water', 'lava', 'fire', 'soul_fire', 'bubble_column']);

function isAirLike(b: any): boolean {
  if (!b) return true;
  if (NON_AIR_NAMES.has(b.name)) return false;
  if (b.boundingBox === 'block') return false;
  // Doors / panes / fences have a non-block boundingBox but still occupy a cell.
  if (b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air') {
    const smallPlants = new Set([
      'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern', 'dead_bush', 'dandelion', 'poppy',
      'blue_orchid', 'azure_bluet', 'oxeye_daisy', 'cornflower', 'lily_of_the_valley', 'torchflower',
      'snow', 'vine', 'seagrass', 'tall_seagrass', 'sugar_cane', 'wheat', 'carrots', 'potatoes',
    ]);
    if (!smallPlants.has(b.name)) return false;
  }
  return true;
}

/** Voxel raycast (Amanatides & Woo). Returns the first solid block the ray enters, or null. */
function raycastVoxel(bot: any, origin: Vec3, target: Vec3, maxDist: number): { pos: Vec3; block: any } | null {
  const d = target.minus(origin);
  const dist = d.norm();
  if (dist > maxDist || dist < 1e-6) return null;
  const dir = d.scaled(1 / dist);
  let x = Math.floor(origin.x), y = Math.floor(origin.y), z = Math.floor(origin.z);
  const stepX = dir.x > 0 ? 1 : -1, stepY = dir.y > 0 ? 1 : -1, stepZ = dir.z > 0 ? 1 : -1;
  const tDeltaX = dir.x !== 0 ? Math.abs(1 / dir.x) : Infinity;
  const tDeltaY = dir.y !== 0 ? Math.abs(1 / dir.y) : Infinity;
  const tDeltaZ = dir.z !== 0 ? Math.abs(1 / dir.z) : Infinity;
  let tMaxX = dir.x !== 0 ? Math.abs((stepX > 0 ? x + 1 : x) - origin.x) * tDeltaX : Infinity;
  let tMaxY = dir.y !== 0 ? Math.abs((stepY > 0 ? y + 1 : y) - origin.y) * tDeltaY : Infinity;
  let tMaxZ = dir.z !== 0 ? Math.abs((stepZ > 0 ? z + 1 : z) - origin.z) * tDeltaZ : Infinity;
  for (let i = 0; i < 160; i++) {
    let t: number;
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      x += stepX; t = tMaxX; tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      y += stepY; t = tMaxY; tMaxY += tDeltaY;
    } else {
      z += stepZ; t = tMaxZ; tMaxZ += tDeltaZ;
    }
    if (t > dist + 1e-6) return null;
    const b = bot.blockAt(new Vec3(x, y, z));
    if (isSolidCell(b)) return { pos: new Vec3(x, y, z), block: b };
  }
  return null;
}

/** True when the player's bounding box (feet at `feet`) does not intersect solid / liquid cells. */
function bodyFree(bot: any, feet: Vec3): boolean {
  const minX = Math.floor(feet.x - 0.3 + 1e-6), maxX = Math.floor(feet.x + 0.3 - 1e-6);
  const minZ = Math.floor(feet.z - 0.3 + 1e-6), maxZ = Math.floor(feet.z + 0.3 - 1e-6);
  const minY = Math.floor(feet.y + 0.01), maxY = Math.floor(feet.y + 1.79);
  for (let ix = minX; ix <= maxX; ix++) {
    for (let iz = minZ; iz <= maxZ; iz++) {
      for (let iy = minY; iy <= maxY; iy++) {
        const b = bot.blockAt(new Vec3(ix, iy, iz));
        if (!isAirLike(b)) return false;
      }
    }
  }
  return true;
}

/** True when the player's bounding box (feet at `feet`) overlaps the block cell `cell`. */
function bodyOverlapsCell(feet: Vec3, cell: Vec3): boolean {
  const ex = 0.3 - 1e-3, ey = 1.8 - 1e-3;
  return (feet.x + ex > cell.x && feet.x - ex < cell.x + 1 &&
    feet.y + ey > cell.y && feet.y < cell.y + 1 &&
    feet.z + ex > cell.z && feet.z - ex < cell.z + 1);
}

/**
 * Find a hover eye-position from which the bot can click the given face of `refBlock`
 * (ray from eye to face centre hits that block first, within reach, body clear and
 * not overlapping the target cell — the server refuses placements inside the hitbox).
 */
function findView(bot: any, refBlock: any, face: Vec3): Vec3 | null {
  const ref: Vec3 = refBlock.position;
  const T = ref.plus(face);
  const F = ref.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5);
  const eyes: Vec3[] = [];
  if (face.y === 1) {
    // look straight down at the top face of the block below the target
    for (const up of [2.67, 2.2, 3.1, 1.95, 3.5]) eyes.push(new Vec3(T.x + 0.5, T.y + up, T.z + 0.5));
    // diagonal views onto the top face (when the column above the target is already built)
    for (const up of [2.3, 2.6, 2.0, 1.8, 3.0, 1.6]) {
      for (const [ox, oz] of [[0.95, 0], [-0.95, 0], [0, 0.95], [0, -0.95], [0.8, 0.8], [0.8, -0.8], [-0.8, 0.8], [-0.8, -0.8]]) {
        eyes.push(new Vec3(T.x + 0.5 + ox, T.y + up, T.z + 0.5 + oz));
      }
    }
  } else if (face.y === -1) {
    // hang below the block above: eye in the target column but body strictly below the target cell
    for (const off of [-0.3, -0.6, -0.1, -0.9, -1.2, -1.6, -2.0]) eyes.push(new Vec3(T.x + 0.5, T.y + off, T.z + 0.5));
  } else {
    const dx = face.x, dz = face.z;
    const dys = [-0.75, -0.9, -1.2, -1.6, -2.0, 0.3, 0.6, 0.9, 1.2, 1.5, 1.8, 2.1];
    for (const k of [1.2, 1.0, 0.85, 1.5, 0.7, 1.8, 2.0, 0.6]) {
      for (const dy of dys) eyes.push(new Vec3(F.x + dx * k, F.y + dy, F.z + dz * k));
    }
  }
  for (const eye of eyes) {
    if (eye.distanceTo(F) > 4.3) continue;
    const feet = eye.offset(0, -1.62, 0);
    if (bodyOverlapsCell(feet, T)) continue;
    if (!bodyFree(bot, feet)) continue;
    const hit = raycastVoxel(bot, eye, F, 4.3);
    if (hit && hit.pos.equals(ref)) return eye;
  }
  return null;
}

/** Creative flight without the "same position hangs" bug of bot.creative.flyTo. */
async function flyCreative(bot: any, dest: Vec3): Promise<void> {
  bot.creative.startFlying();
  const start: Vec3 = bot.entity.position.clone();
  const dist = start.distanceTo(dest);
  const steps = Math.max(1, Math.ceil(dist / 0.5));
  for (let i = 1; i <= steps; i++) {
    bot.physics.gravity = 0;
    bot.entity.velocity = new Vec3(0, 0, 0);
    bot.entity.position = start.plus(dest.minus(start).scaled(i / steps));
    await sleepMs(50);
  }
  bot.physics.gravity = 0;
  bot.entity.velocity = new Vec3(0, 0, 0);
  bot.entity.position = dest.clone();
  await sleepMs(120);
}

server.tool(
  'survey_area',
  'Scan columns of a rectangle and report the top solid block (y + name) per column — use it to find flat ground before building.',
  {
    x1: z.number().describe('min X (inclusive)'),
    z1: z.number().describe('min Z (inclusive)'),
    x2: z.number().describe('max X (inclusive)'),
    z2: z.number().describe('max Z (inclusive)'),
    fromY: z.number().optional().describe('lowest Y to scan (default: bot Y - 6)'),
    toY: z.number().optional().describe('highest Y to scan (default: bot Y + 8)'),
  },
  async ({ x1, z1, x2, z2, fromY, toY }) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    const ax = Math.min(x1, x2), bx = Math.max(x1, x2), az = Math.min(z1, z2), bz = Math.max(z1, z2);
    if (bx - ax > 23 || bz - az > 23) {
      return { content: [{ type: 'text', text: 'Area too large (max 24x24).' }], isError: true };
    }
    const by = Math.floor(bot.entity.position.y);
    const lo = fromY ?? by - 6, hi = toY ?? by + 8;
    const rows: string[] = [];
    for (let zz = az; zz <= bz; zz++) {
      const cells: string[] = [];
      for (let xx = ax; xx <= bx; xx++) {
        let found = '·';
        for (let yy = hi; yy >= lo; yy--) {
          const b: any = bot.blockAt(new Vec3(xx, yy, zz));
          if (isSolidCell(b)) { found = `${yy}:${b.name}`; break; }
        }
        cells.push(found);
      }
      rows.push(`z=${zz} | ` + cells.join(' | '));
    }
    return { content: [{ type: 'text', text: `top solid block per column, x from ${ax} to ${bx}:\n` + rows.join('\n') }] };
  }
);

server.tool(
  'creative_give',
  'Creative mode only: instantly put items into the hotbar (index 0-8). Slots not given are appended in order. Count defaults to 64.',
  {
    items: z.array(z.object({
      name: z.string().describe('item id, e.g. "oak_planks"'),
      count: z.number().optional().describe('stack size (default 64, capped by max stack)'),
      slot: z.number().optional().describe('hotbar index 0-8; omit to append'),
    })),
  },
  async ({ items }) => {
    const bot: any = botManager.getBot();
    markToolCall();
    if (!bot) return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    if (bot.game.gameMode !== 'creative') {
      return { content: [{ type: 'text', text: `creative_give needs creative mode (current: ${bot.game.gameMode}).` }], isError: true };
    }
    const Item = require('prismarine-item')(bot.registry);
    const results: any[] = [];
    let nextSlot = 0;
    for (const it of items) {
      const def = bot.registry.itemsByName[it.name];
      if (!def) { results.push({ name: it.name, ok: false, error: 'unknown item id' }); continue; }
      let idx = it.slot ?? nextSlot;
      if (it.slot === undefined) {
        while (idx <= 8 && bot.inventory.slots[HOTBAR_START + idx]) idx++;
      }
      if (idx < 0 || idx > 8) { results.push({ name: it.name, ok: false, error: 'no free hotbar slot' }); continue; }
      nextSlot = Math.max(nextSlot, idx + 1);
      const count = Math.max(1, Math.min(it.count ?? 64, def.stackSize || 64));
      try {
        await bot.creative.setInventorySlot(HOTBAR_START + idx, new Item(def.id, count, 0));
        const got = bot.inventory.slots[HOTBAR_START + idx];
        results.push({ name: it.name, slot: idx, ok: !!got && got.name === it.name, count: got ? got.count : 0 });
      } catch (e: any) {
        results.push({ name: it.name, slot: idx, ok: false, error: String((e && e.message) || e) });
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify(results) }] };
  }
);

server.tool(
  'creative_place',
  'Creative mode only: place blocks one by one in the given order. The bot flies to a valid spot for each placement (needs the block in the hotbar — use creative_give first). Returns per-block results and failures.',
  {
    blocks: z.array(z.object({
      x: z.number(),
      y: z.number(),
      z: z.number(),
      block: z.string().describe('block id, e.g. "oak_planks"'),
    })).describe('blocks in placement order (max 80 per call)'),
    stopOnError: z.boolean().optional().describe('stop at first failure (default false)'),
  },
  async ({ blocks, stopOnError }) => {
    const bot: any = botManager.getBot();
    markToolCall();
    if (!bot) return { content: [{ type: 'text', text: 'Bot is not connected.' }], isError: true };
    if (bot.game.gameMode !== 'creative') {
      return { content: [{ type: 'text', text: `creative_place needs creative mode (current: ${bot.game.gameMode}).` }], isError: true };
    }
    if (blocks.length > 80) {
      return { content: [{ type: 'text', text: 'Too many blocks in one call (max 80).' }], isError: true };
    }
    const results: any[] = [];
    let placed = 0, skipped = 0, failed = 0;
    const refCandidates: { off: Vec3; face: Vec3 }[] = [
      { off: new Vec3(0, -1, 0), face: new Vec3(0, 1, 0) },
      { off: new Vec3(-1, 0, 0), face: new Vec3(1, 0, 0) },
      { off: new Vec3(1, 0, 0), face: new Vec3(-1, 0, 0) },
      { off: new Vec3(0, 0, -1), face: new Vec3(0, 0, 1) },
      { off: new Vec3(0, 0, 1), face: new Vec3(0, 0, -1) },
      { off: new Vec3(0, 1, 0), face: new Vec3(0, -1, 0) },
    ];

    const hotbarSlotOf = (name: string): number => {
      for (let i = 0; i < 9; i++) {
        const it = bot.inventory.slots[HOTBAR_START + i];
        if (it && it.name === name) return i;
      }
      return -1;
    };

    // A (ref, face) the bot can click right now from its CURRENT position (no movement, cheap).
    const placementFromHere = (T: Vec3): { refPos: Vec3; face: Vec3; refBlock: any; F: Vec3 } | null => {
      const feet: Vec3 = bot.entity.position;
      if (bodyOverlapsCell(feet, T)) return null;
      const eye: Vec3 = feet.offset(0, 1.62, 0);
      for (const c of refCandidates) {
        const refPos = T.plus(c.off);
        const rb: any = bot.blockAt(refPos);
        if (!isSolidCell(rb)) continue;
        const F = refPos.offset(0.5 + c.face.x * 0.5, 0.5 + c.face.y * 0.5, 0.5 + c.face.z * 0.5);
        if (eye.distanceTo(F) > 4.4) continue;
        const hit = raycastVoxel(bot, eye, F, 4.6);
        if (hit && hit.pos.equals(refPos)) return { refPos, face: c.face, refBlock: rb, F };
      }
      return null;
    };

    // Full view search for one target (the returned eye may be somewhere else; caller flies there).
    const viewFor = (T: Vec3): Vec3 | null => {
      for (const c of refCandidates) {
        const refPos = T.plus(c.off);
        const rb: any = bot.blockAt(refPos);
        if (!isSolidCell(rb)) continue;
        const eye = findView(bot, rb, c.face);
        if (eye) return eye;
      }
      return null;
    };

    let lastSlot = -1;
    const placeOne = async (b: any, pl: { refBlock: any; face: Vec3; F: Vec3 }): Promise<boolean> => {
      const T = new Vec3(b.x, b.y, b.z);
      const slotIdx = hotbarSlotOf(b.block);
      if (slotIdx < 0) return false;
      if (slotIdx !== lastSlot) {
        bot.setQuickBarSlot(slotIdx);
        lastSlot = slotIdx;
        await sleepMs(25);
      }
      await bot.lookAt(pl.F, true);
      await bot.placeBlock(pl.refBlock, pl.face);
      const now: any = bot.blockAt(T);
      return !!now && now.name === b.block;
    };

    const pending: any[] = [];
    for (const b of blocks) {
      const T = new Vec3(b.x, b.y, b.z);
      const cur: any = bot.blockAt(T);
      if (cur && cur.name === b.block) { skipped++; results.push({ ...b, status: 'already' }); continue; }
      if (!isAirLike(cur)) { failed++; results.push({ ...b, status: 'fail', reason: `target occupied by ${cur ? cur.name : '?'}` }); continue; }
      if (hotbarSlotOf(b.block) < 0) { failed++; results.push({ ...b, status: 'fail', reason: `not in hotbar: ${b.block}` }); continue; }
      pending.push(b);
    }

    // Batch loop: at each hover spot, place EVERYTHING reachable without moving;
    // only fly when nothing more is reachable from the current spot.
    const rejectedHere = new Set<string>();
    let guard = 0;
    try {
      while (pending.length && guard < 4000) {
        guard++;
        markToolCall();
        let placedHere = 0;
        for (let i = 0; i < pending.length; ) {
          const b = pending[i];
          const key = `${b.x},${b.y},${b.z}`;
          const T = new Vec3(b.x, b.y, b.z);
          const cur: any = bot.blockAt(T);
          if (cur && cur.name === b.block) { pending.splice(i, 1); skipped++; results.push({ ...b, status: 'already' }); continue; }
          if (!isAirLike(cur)) { pending.splice(i, 1); failed++; results.push({ ...b, status: 'fail', reason: `target occupied by ${cur ? cur.name : '?'}` }); continue; }
          if (rejectedHere.has(key)) { i++; continue; }
          const pl = placementFromHere(T);
          if (!pl) { i++; continue; }
          try {
            if (await placeOne(b, pl)) { pending.splice(i, 1); placed++; placedHere++; results.push({ ...b, status: 'ok' }); }
            else { rejectedHere.add(key); i++; }
          } catch {
            rejectedHere.add(key);
            i++;
          }
        }
        if (!pending.length) break;
        if (placedHere > 0) continue;

        // Nothing reachable from here: fly to a view for the first pending block, place it, repeat.
        const b = pending[0];
        const T = new Vec3(b.x, b.y, b.z);
        const eye = viewFor(T);
        if (!eye) { pending.shift(); failed++; results.push({ ...b, status: 'fail', reason: 'no clear line of sight / no solid support' }); continue; }
        await flyCreative(bot, eye.offset(0, -1.62, 0));
        rejectedHere.clear();
        const eyeNow: Vec3 = bot.entity.position.offset(0, 1.62, 0);
        const pl = placementFromHere(T);
        if (!pl) {
          pending.shift(); failed++;
          results.push({ ...b, status: 'fail', reason: `line of sight lost after moving (pos=${eyeNow.x.toFixed(1)},${eyeNow.y.toFixed(1)},${eyeNow.z.toFixed(1)})` });
          continue;
        }
        try {
          const ok = await placeOne(b, pl);
          pending.shift();
          if (ok) { placed++; results.push({ ...b, status: 'ok' }); }
          else { const now: any = bot.blockAt(T); failed++; results.push({ ...b, status: 'fail', reason: `server placed ${now ? now.name : '?'} instead` }); }
        } catch (e: any) {
          pending.shift(); failed++;
          results.push({ ...b, status: 'fail', reason: String((e && e.message) || e).slice(0, 160) });
        }
      }
      for (const b of pending) { failed++; results.push({ ...b, status: 'fail', reason: 'not reachable' }); }
    } finally {
      try { bot.creative.stopFlying(); bot.physics.gravity = normalGravitySafe; } catch { /* ignore */ }
    }
    const summary = { placed, skipped, failed, pos: { x: Math.round(bot.entity.position.x), y: Math.round(bot.entity.position.y), z: Math.round(bot.entity.position.z) }, results };
    return { content: [{ type: 'text', text: JSON.stringify(summary) }] };
  }
);
const normalGravitySafe = 0.08;

// ============================================================================
// SWARM & WALKABILITY TOOLS (pure-player multi-bot orchestration)
// ============================================================================
registerSwarmTools(server, botManager, markToolCall);

// ============================================================================
// RESOURCE - Current State Resource
// ============================================================================

server.resource(
  'bot_state',
  'minecraft://state',
  async (uri) => {
    const bot = botManager.getBot();
    markToolCall();
    if (!bot) {
      return {
        contents: [{
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify({ connected: false }),
        }],
      };
    }

    const state = {
      connected: true,
      username: bot.username,
      health: bot.health,
      food: bot.food,
      position: bot.entity?.position ? {
        x: bot.entity.position.x,
        y: bot.entity.position.y,
        z: bot.entity.position.z,
      } : null,
      gameMode: bot.game.gameMode,
      dimension: bot.game.dimension,
    };

    return {
      contents: [{
        uri: uri.href,
        mimeType: 'application/json',
        text: JSON.stringify(state, null, 2),
      }],
    };
  }
);

// ============================================================================
// START SERVER
// ============================================================================

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Minecraft MCP Server running on stdio');
}

main().catch(console.error);
