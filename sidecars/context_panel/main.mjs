/**
 * Context Panel sidecar backend.
 *
 * Read-only HTTP server using Antigravity's SidecarApp SDK.
 * Exposes `GET /api/context` powered by on-disk transcript token accounting
 * and customization discovery at zero token / zero request cost.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ID_RE,
  analyzeConversation,
  listRecentConversations,
  resolveConversationAppData,
} from './analyzer.mjs';
import {
  addMarketplace,
  getLocalSkillDetail,
  installSkill,
  listLocalSkills,
  listMarketplaces,
  previewCustomMarketplaceSkill,
  previewSkill,
  removeMarketplace,
  searchOnline,
  toggleSkill,
  uploadSkill,
} from './skills_service.mjs';
import {
  getMcpServerDetail,
  listMcpServers,
  toggleMcpServer,
} from './mcp_service.mjs';

const { SidecarApp, Response } = await import('sidecar_sdk').catch(() =>
  import('/Users/ahmetsahin/.gemini/antigravity/lib/node_modules/sidecar_sdk/index.mjs')
);

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/skills.css': ['skills.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/skills.js': ['skills.js', 'application/javascript; charset=utf-8'],
  '/mcp.js': ['mcp.js', 'application/javascript; charset=utf-8'],
};
const NO_STORE = { 'Cache-Control': 'no-store' };

function uriToPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return decodeURIComponent(trimmed.replace(/^file:\/\/\/?/i, ''));
    }
  }
  return trimmed;
}

function parseWorkspacePaths(raw) {
  const uris = parseWorkspaceUris(raw);
  if (uris.length) return uris.map(uriToPath).filter(Boolean);
  const envRaw = process.env.ANTIGRAVITY_WORKSPACE_PATHS || '';
  if (!envRaw.trim()) return [];
  return envRaw.split(/[|;,]/).map(uriToPath).filter(Boolean);
}

const errRes = (message, status = 400) =>
  new Response(JSON.stringify({ error: message }), {
    contentType: 'application/json; charset=utf-8',
    status,
    headers: NO_STORE,
  });

function parseWorkspaceUris(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      return Array.isArray(arr) ? arr.filter((u) => typeof u === 'string' && u) : [];
    } catch {
      return [];
    }
  }
  return trimmed
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------

const app = new SidecarApp();

app.page('/', () => new Response(readFileSync(join(__dirname, 'index.html'), 'utf-8'), {
  contentType: 'text/html; charset=utf-8',
  headers: NO_STORE,
}));

for (const [route, [file, contentType]] of Object.entries(STATIC)) {
  app.api(
    route,
    () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType, headers: NO_STORE }),
    'GET'
  );
}

app.api(
  '/api/context',
  async (data) => {
    const requestedConv = typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
    const hostConv = app.config.conversationId || '';
    const conv = requestedConv || hostConv || listRecentConversations(1)[0]?.id || '';

    const workspaceUris = parseWorkspaceUris(data.workspaces);

    if (!conv || !ID_RE.test(conv)) {
      return { conversationId: conv || null, found: false };
    }

    const appData = resolveConversationAppData(conv);
    if (!appData) {
      return { conversationId: conv, found: false };
    }

    const snap = await analyzeConversation(appData, conv, { workspaceUris });
    if (!snap.found) {
      return { conversationId: conv, found: false };
    }

    const subSig = snap.details.spawnedSubagents
      .map((s) => `${s.conversationId || ''}:${s.stats?.steps || 0}`)
      .join(',');
    const etag = [
      conv,
      snap.contextLimit,
      snap.model?.id || '',
      workspaceUris.join(','),
      snap.transcriptStats.mtime,
      snap.transcriptStats.size,
      snap.stepCount,
      snap.compaction.count,
      snap.usedTokens,
      snap.categories.mcpDeferred,
      snap.categories.skillsDeferred,
      snap.details.artifacts.length,
      subSig,
    ].join('|');

    if (data.etag && data.etag === etag) {
      return { conversationId: conv, found: true, unchanged: true, etag };
    }

    return { ...snap, etag };
  },
  'GET'
);

app.api('/api/skills/local', (data) => {
  try {
    const workspaces = parseWorkspacePaths(data?.workspaces);
    const result = listLocalSkills(workspaces);
    return { ...result, workspaces };
  } catch (e) {
    return errRes(e.message, 500);
  }
}, 'GET');

app.api('/api/skills/local/detail', (data) => {
  try {
    const workspaces = parseWorkspacePaths(data?.workspaces);
    return getLocalSkillDetail({
      id: data?.id || '',
      scope: data?.scope || '',
      pluginName: data?.pluginName || '',
      workspacePaths: workspaces,
    });
  } catch (e) {
    return errRes(e.message, 404);
  }
}, 'GET');

app.api('/api/skills/search', async (data) => {
  try {
    return await searchOnline(data?.q || '');
  } catch (e) {
    return errRes(e.message, 500);
  }
}, 'GET');

app.api('/api/skills/preview', async (data) => {
  try {
    if (data?.custom === 'true' && data?.source && data?.skillId) {
      return previewCustomMarketplaceSkill(data.source, data.skillId);
    }
    return await previewSkill(data?.source, data?.skillId, data?.slug);
  } catch (e) {
    return errRes(e.message, 404);
  }
}, 'GET');

app.api('/api/skills/upload', (data) => {
  try {
    return uploadSkill(data || {});
  } catch (e) {
    return errRes(e.message, 400);
  }
}, 'POST');

app.api('/api/skills/marketplaces', () => {
  try {
    return listMarketplaces();
  } catch (e) {
    return errRes(e.message, 500);
  }
}, 'GET');

app.api('/api/skills/marketplaces/add', (data) => {
  try {
    return addMarketplace(data || {});
  } catch (e) {
    return errRes(e.message, 400);
  }
}, 'POST');

app.api('/api/skills/marketplaces/remove', (data) => {
  try {
    return removeMarketplace(data || {});
  } catch (e) {
    return errRes(e.message, 400);
  }
}, 'POST');

app.api('/api/skills/toggle', (data) => {
  try {
    return toggleSkill(data || {});
  } catch (e) {
    return errRes(e.message, 400);
  }
}, 'POST');

app.api('/api/skills/install', (data) => {
  try {
    return installSkill(data || {});
  } catch (e) {
    return errRes(e.message, 400);
  }
}, 'POST');

app.api('/api/mcp/list', () => {
  try {
    return listMcpServers();
  } catch (e) {
    return errRes(e.message, 500);
  }
}, 'GET');

app.api('/api/mcp/detail', (data) => {
  try {
    return getMcpServerDetail(data?.id || '');
  } catch (e) {
    return errRes(e.message, 404);
  }
}, 'GET');

app.api('/api/mcp/toggle', (data) => {
  try {
    return toggleMcpServer(data || {});
  } catch (e) {
    return errRes(e.message, 400);
  }
}, 'POST');

app.run();
