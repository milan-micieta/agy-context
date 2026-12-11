import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const HOME = homedir();
const AGY_DIR = join(HOME, '.gemini', 'antigravity');
const CFG_DIR = join(HOME, '.gemini', 'config');
const AGENTS_MCP = join(HOME, '.agents', 'mcp.json');
const GEMINI_MCP = join(CFG_DIR, 'mcp_config.json');
const MCP_SCHEMA_ROOT = join(AGY_DIR, 'mcp');

const SERVER_RE = /^[a-zA-Z0-9._-]+$/;

function readJsonSafe(p) {
  try {
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  } catch {
    return null;
  }
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function estTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 3.6));
}

function collectPluginMcpConfigs() {
  const map = new Map(); // fullServerName -> { pluginName, disabled, transport }
  const roots = [join(CFG_DIR, 'plugins'), join(AGY_DIR, 'builtin', 'plugins')];
  const cfg = readJsonSafe(join(CFG_DIR, 'config.json'));
  const enabledOverride = cfg?.plugins || {};

  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory() && !d.isSymbolicLink()) continue;
      if (enabledOverride[d.name]?.enabled === false) continue;
      const pDir = join(root, d.name);
      const manifest = readJsonSafe(join(pDir, 'plugin.json'));
      const pluginName = manifest?.name || d.name;
      const mcpCfg = readJsonSafe(join(pDir, 'mcp_config.json'));
      const servers = mcpCfg?.mcpServers;
      if (!servers || typeof servers !== 'object') continue;
      for (const [name, entry] of Object.entries(servers)) {
        const fullName = `${pluginName}_${name}`;
        map.set(fullName, {
          pluginName,
          disabled: Boolean(entry?.disabled),
          transport: entry?.serverUrl || entry?.url ? 'http' : 'stdio',
        });
      }
    }
  }
  return map;
}

function readSchemaDir(serverName) {
  const dir = join(MCP_SCHEMA_ROOT, serverName);
  if (!existsSync(dir)) return { tools: [], instructionsPath: null, instructionsTokens: 0, totalTokens: 0 };

  let instructionsPath = null;
  let instructionsTokens = 0;
  const instFile = join(dir, 'instructions.md');
  if (existsSync(instFile)) {
    instructionsPath = safeRealpath(instFile);
    try {
      instructionsTokens = estTokens(readFileSync(instructionsPath, 'utf8'));
    } catch {}
  }

  const tools = [];
  let totalTokens = instructionsTokens;
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    if (!f.isFile() || !f.name.endsWith('.json')) continue;
    const full = safeRealpath(join(dir, f.name));
    let raw = '';
    try {
      raw = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const tokens = estTokens(raw);
    totalTokens += tokens;
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {}
    const name = parsed?.name || basename(f.name, '.json');
    const description = typeof parsed?.description === 'string' ? parsed.description.trim() : '';
    tools.push({
      name,
      description,
      tokens,
      fileUri: pathToFileURL(full).href,
    });
  }
  tools.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  return { tools, instructionsPath, instructionsTokens, totalTokens };
}

export function listMcpServers() {
  const globalCfg = readJsonSafe(GEMINI_MCP) || readJsonSafe(AGENTS_MCP);
  const globalServers = globalCfg?.mcpServers && typeof globalCfg.mcpServers === 'object'
    ? globalCfg.mcpServers
    : {};
  const pluginServers = collectPluginMcpConfigs();

  const seen = new Set();
  const servers = [];

  const addServer = (id, { scope, pluginName, disabled, transport }) => {
    if (seen.has(id)) return;
    seen.add(id);
    const schema = readSchemaDir(id);
    servers.push({
      id,
      scope, // 'global' | 'plugin'
      pluginName: pluginName || null,
      enabled: !disabled,
      readonly: scope !== 'global',
      transport: transport || 'stdio',
      toolCount: schema.tools.length,
      totalTokens: schema.totalTokens,
      instructionsTokens: schema.instructionsTokens,
      hasInstructions: Boolean(schema.instructionsPath),
      toolNames: schema.tools.map((t) => t.name),
    });
  };

  for (const [id, entry] of Object.entries(globalServers)) {
    addServer(id, {
      scope: 'global',
      pluginName: null,
      disabled: Boolean(entry?.disabled),
      transport: entry?.serverUrl || entry?.url ? 'http' : 'stdio',
    });
  }

  for (const [id, info] of pluginServers.entries()) {
    addServer(id, {
      scope: 'plugin',
      pluginName: info.pluginName,
      disabled: info.disabled,
      transport: info.transport,
    });
  }

  if (existsSync(MCP_SCHEMA_ROOT)) {
    for (const d of readdirSync(MCP_SCHEMA_ROOT, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (seen.has(d.name)) continue;
      const underIdx = d.name.indexOf('_');
      const guessPlugin = underIdx > 0 ? d.name.slice(0, underIdx) : null;
      addServer(d.name, {
        scope: 'plugin',
        pluginName: guessPlugin || 'Plugin',
        disabled: false,
        transport: 'plugin',
      });
    }
  }

  const activeCount = servers.filter((s) => s.enabled).length;
  const totalTools = servers.reduce((acc, s) => acc + s.toolCount, 0);
  const totalTokens = servers.reduce((acc, s) => acc + s.totalTokens, 0);

  return {
    servers,
    totals: {
      total: servers.length,
      active: activeCount,
      tools: totalTools,
      tokens: totalTokens,
    },
  };
}

export function getMcpServerDetail(id) {
  if (!id || !SERVER_RE.test(id)) throw new Error('Invalid MCP server id');
  const { servers } = listMcpServers();
  const server = servers.find((s) => s.id === id);
  if (!server) throw new Error(`MCP server "${id}" not found`);

  const schema = readSchemaDir(id);
  let instructions = '';
  if (schema.instructionsPath) {
    try {
      instructions = readFileSync(schema.instructionsPath, 'utf8');
    } catch {}
  }

  return {
    server,
    tools: schema.tools,
    instructions,
    instructionsUri: schema.instructionsPath ? pathToFileURL(schema.instructionsPath).href : null,
    configUri: server.scope === 'global' && existsSync(GEMINI_MCP) ? pathToFileURL(safeRealpath(GEMINI_MCP)).href : null,
  };
}

function patchMcpConfigFile(filePath, id, enable) {
  if (!existsSync(filePath)) return false;
  const cfg = readJsonSafe(filePath);
  if (!cfg?.mcpServers || typeof cfg.mcpServers !== 'object' || !Object.hasOwn(cfg.mcpServers, id)) {
    return false;
  }
  const entry = cfg.mcpServers[id];
  if (!entry || typeof entry !== 'object') return false;
  if (enable) {
    delete entry.disabled;
  } else {
    entry.disabled = true;
  }
  writeFileSync(filePath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return true;
}

export function toggleMcpServer({ id, enable }) {
  if (!id || !SERVER_RE.test(id)) throw new Error('Invalid MCP server id');
  const wantEnable = Boolean(enable);
  const updatedGemini = patchMcpConfigFile(GEMINI_MCP, id, wantEnable);
  const updatedAgents = patchMcpConfigFile(AGENTS_MCP, id, wantEnable);
  if (!updatedGemini && !updatedAgents) {
    throw new Error(`Global MCP server "${id}" not found in mcp_config.json`);
  }
  return { id, enabled: wantEnable, updatedGemini, updatedAgents };
}
