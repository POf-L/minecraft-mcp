# 🎮 Minecraft MCP Server

[![npm version](https://img.shields.io/npm/v/minecraft-ai-mcp.svg)](https://www.npmjs.com/package/minecraft-ai-mcp)
[![npm downloads](https://img.shields.io/npm/dm/minecraft-ai-mcp.svg)](https://www.npmjs.com/package/minecraft-ai-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/node/v/minecraft-ai-mcp.svg)](https://nodejs.org)

An MCP (Model Context Protocol) server that allows AI agents to play Minecraft! Built with [Mineflayer](https://github.com/PrismarineJS/mineflayer) and the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).

> **This is a maintained fork** of [harjjotsinghh/minecraft-mcp](https://github.com/harjjotsinghh/minecraft-mcp) with bug fixes for modern Minecraft. Fixes are listed in [Fixes in this fork](#-fixes-in-this-fork).

## 🚀 Features

### Connection Management
- Connect/disconnect to any Minecraft server
- Support for offline and Microsoft authentication
- Automatic version detection

### Movement & Navigation
- **Pathfinding**: Navigate to any coordinates using A* pathfinding
- **Follow players**: Dynamically follow other players
- **Look at**: Point the bot's view at specific coordinates
- **Jump**: Make the bot jump

### Block Interaction
- **Dig blocks**: Break blocks at specific coordinates
- **Place blocks**: Place blocks from inventory
- **Find blocks**: Search for specific block types nearby
- **Activate blocks**: Interact with chests, buttons, doors, etc.
- **Collect blocks**: Navigate to and mine specific blocks

### Inventory Management
- **View inventory**: See all items in inventory
- **Equip items**: Equip items to hand, off-hand, or armor slots
- **Drop items**: Discard items from inventory

### Crafting
- **Craft items**: Automatically craft items with available recipes
- **Get recipes**: Query available recipes for any item

### Combat
- **Attack entities**: Attack mobs or players
- **Stop attacking**: Cease combat
- **Get nearby entities**: List all entities within range

### Chat & Communication
- **Send chat**: Send public chat messages
- **Whisper**: Send private messages to players
- **Read chat**: Hear players — public chat, private messages, and system lines (players joining/leaving, server broadcasts). Without this the bot can only broadcast, never reply.
- **Get players**: List all players on the server

### Survival Features
- **Auto-eat**: Automatic food consumption when hungry
- **Reflection layer**: Picks up nearby drops, steps away from lava/fire/cactus, and looks at players — all without spending a model call
- **Eat**: Manually eat specific food items
- **Sleep**: Find and sleep in nearby beds
- **Get status**: Full status report (health, hunger, position, surroundings, unread chat, etc.)

### Long tasks
- **Task ledger**: `task_plan` / `task_run` / `task_resume` / `task_list` keep a job in `tasks.json`, so an interrupted session can pick up where it left off. `task_resume` re-checks the ledger against the real inventory and reports `verified:false` when they disagree.
- **Sliced actions**: `goto`, `dig_block`, `collect_block` and `follow_player` run on a ~10 second budget and return `arrived:false` with `remaining` and a hint when they are not done — call again to continue instead of hitting a client timeout.

## 🔧 Fixes in this fork

Derived from [harjjotsinghh/minecraft-mcp](https://github.com/harjjotsinghh/minecraft-mcp) (MIT). These fixes let the server actually run against modern Minecraft — tested end-to-end on **Java Edition 1.21.6**:

| Fix | Symptom before | What changed |
|-----|----------------|--------------|
| **`createRequire` shim** | Server crashed the moment the bot spawned (`require is not defined in ES module scope`) | Added a `createRequire` shim in `src/index.ts` and `src/utils/bot-manager.ts` |
| **mineflayer upgrade** | `place_block` timed out and no block ever appeared | Bumped `mineflayer` `4.33.0` → `4.39.0` (old build mishandled the 1.21 placement packet) |
| **Crafting needs a table** | `craft_item` / `get_recipes` returned "No recipe found" for every tool | Locate a nearby crafting table and pass it to `recipesFor` before querying |
| **New `smelt` tool** | No way to smelt iron/gold/food at all | Added a `smelt` tool: places a furnace if needed, adds fuel + input, waits, and takes the output |

## 📦 Installation

### Quick Start (Recommended)

Run directly with npx - no installation required:

```bash
npx -y minecraft-ai-mcp
```

### Global Installation

```bash
npm install -g minecraft-ai-mcp
minecraft-ai-mcp
```

### From Source

```bash
# Clone the repository
git clone https://github.com/Kagurazaka135/minecraft-mcp.git
cd minecraft-mcp

# Install dependencies
npm install

# Build the project
npm run build

# Run the server
npm start
```

## 🔧 Configuration

### Optional defaults: `local.config.json`

`connect` normally takes `host` and `username` as arguments. If you play on the same
server every time, drop a `local.config.json` next to `package.json` (or point
`MCP_MC_LOCAL_CONFIG` at one) and those arguments become optional:

```json
{
  "host": "localhost",
  "port": 25565,
  "username": "YourBotName",
  "version": "1.21.6",
  "auth": "offline",
  "persona": "Optional extra line appended to the server instructions."
}
```

Copy `local.config.example.json` to get started. Every field is optional; without the
file nothing changes. Note that Minecraft usernames must match `[A-Za-z0-9_]{3,16}` —
non-ASCII names are rejected by the server.

**Keep it out of version control.** Add `local.config.json` to `.gitignore`; it is
meant to hold your own server address and name, not to be shared.

### Claude Desktop Configuration

Add to your Claude Desktop config file:

**macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`  
**Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "minecraft": {
      "command": "npx",
      "args": ["-y", "minecraft-ai-mcp"]
    }
  }
}
```

### Cursor Configuration

Add to your `.cursor/mcp.json` file:

```json
{
  "mcpServers": {
    "minecraft": {
      "command": "npx",
      "args": ["-y", "minecraft-ai-mcp"]
    }
  }
}
```

### Alternative: Using Global Installation

If you installed globally, you can use the command directly:

```json
{
  "mcpServers": {
    "minecraft": {
      "command": "minecraft-ai-mcp"
    }
  }
}
```

## 🎯 Available Tools

| Tool | Description |
|------|-------------|
| `connect` | Connect to a Minecraft server |
| `disconnect` | Disconnect from the server |
| `get_status` | Get bot's current status |
| `goto` | Navigate to coordinates |
| `follow_player` | Follow a specific player |
| `stop_movement` | Stop all movement |
| `jump` | Make the bot jump |
| `look_at` | Look at coordinates |
| `dig_block` | Break a block |
| `place_block` | Place a block |
| `get_block_info` | Get info about a block |
| `find_blocks` | Find nearby blocks |
| `get_inventory` | View inventory contents |
| `equip_item` | Equip an item |
| `drop_item` | Drop items |
| `craft_item` | Craft an item |
| `get_recipes` | Get crafting recipes |
| `smelt` | Smelt an item in a nearby furnace (places one from inventory if needed) |
| `attack_entity` | Attack an entity |
| `stop_attack` | Stop attacking |
| `get_nearby_entities` | List nearby entities |
| `send_chat` | Send chat message |
| `whisper` | Private message a player |
| `get_players` | List online players |
| `use_item` | Use held item |
| `eat` | Eat food |
| `sleep` | Sleep in a bed |
| `wake` | Wake up |
| `collect_block` | Collect specific blocks |
| `activate_block` | Interact with a block |

## 💡 Example Usage

### Connecting to a Server
```
Connect to my local Minecraft server at localhost:25565 with username "AIBot"
```

### Mining Diamonds
```
Find diamond ore near me and navigate to collect it
```

### Building
```
Build a 3x3 cobblestone platform at my current position
```

### Combat
```
Find and attack any zombies within 20 blocks
```

### Crafting
```
Craft a wooden pickaxe using the wood in my inventory
```

## 🏗️ Development

```bash
# Run in development mode with auto-reload
npm run dev

# Build for production
npm run build

# Start the built server
npm start
```

## 🔐 Authentication

### Offline Mode (Default)
For servers with `online-mode=false`:
```
Connect with auth: "offline"
```

### Microsoft Account
For online servers (requires Microsoft account):
```
Connect with auth: "microsoft"
```

Note: Microsoft authentication will open a browser window for login.

## ⚠️ Known Limitations

1. **No GUI**: The bot operates headlessly - no game window is displayed
2. **Server Compatibility**: Works best with vanilla Minecraft servers
3. **Version Support**: Supports Minecraft 1.8 through 1.21+
4. **Single Bot**: Currently supports one bot connection at a time

## 🤝 Contributing

Contributions are welcome! Please feel free to submit issues and pull requests.

## 📄 License

MIT License - feel free to use this in your own projects!

## 🙏 Credits

- [Mineflayer](https://github.com/PrismarineJS/mineflayer) - The amazing Minecraft bot framework
- [PrismarineJS](https://github.com/PrismarineJS) - For all the Minecraft tooling
- [Anthropic](https://github.com/anthropics) - For the MCP specification
- Built with ❤️ by [Harjot Singh Rana](https://harjotrana.com) for the AI gaming revolution

**Fork maintainer:** [Kagurazaka135](https://github.com/Kagurazaka135). The 1.21.6 fixes above were made with [Claude Code](https://claude.com/claude-code).
