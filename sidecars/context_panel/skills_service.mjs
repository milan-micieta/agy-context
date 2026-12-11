import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SOURCE_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
export const SKILL_RE = /^[a-zA-Z0-9._-]+$/;

const HOME = homedir();
const AGY_DIR = join(HOME, '.gemini', 'antigravity');
const CFG_DIR = join(HOME, '.gemini', 'config');
const GLOBAL_SKILLS = join(CFG_DIR, 'skills');
const GLOBAL_DISABLED = join(CFG_DIR, 'skills-disabled');
const MARKETPLACES_FILE = join(CFG_DIR, 'agy-marketplaces.json');
const MARKETPLACES_CACHE = join(CFG_DIR, 'agy-marketplaces-cache');
const BUILTIN_SKILLS = join(AGY_DIR, 'builtin', 'skills');
const USAGE_LOG = join(CFG_DIR, 'logs', 'skill-usage.jsonl');

const SECURITY_CHECKS = [
  { re: /\b(curl|wget|iwr|Invoke-WebRequest)\b[^|\n]*\|\s*(ba|z|fi)?sh\b/i, msg: 'Downloads and executes a remote script directly (curl | sh)' },
  { re: /\b(iwr|Invoke-WebRequest|irm)\b[^\n]*\|\s*(iex|Invoke-Expression)\b/i, msg: 'PowerShell download + Invoke-Expression' },
  { re: /\brm\s+-rf\s+[\/~]/i, msg: 'Dangerous recursive deletion (rm -rf)' },
  { re: /--no-verify\b/i, msg: 'Bypasses git hooks (--no-verify)' },
  { re: /\b(\.env|id_rsa|id_ed25519|secrets\.json|printenv)\b/i, msg: 'References sensitive files or environment variables' },
  { re: /\bbase64\s+-d\b.*\|\s*(sh|bash|node|python)/i, msg: 'Obfuscated base64 command execution' },
];

function parseFrontmatter(txt) {
  const m = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { name: '', description: '' };
  const lines = m[1].split(/\r?\n/);
  let name = '';
  let description = '';

  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();

    if (/^[|>][+-]?\d*$/.test(val)) {
      const parts = [];
      let blockIndent = -1;
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (!next.trim()) {
          i++;
          continue;
        }
        const indentMatch = next.match(/^([ \t]+)/);
        if (!indentMatch) break;
        if (blockIndent < 0) blockIndent = indentMatch[1].length;
        if (indentMatch[1].length < blockIndent) break;
        i++;
        parts.push(next.trim());
      }
      val = parts.join(' ');
    } else {
      val = val.replace(/^["']|["']$/g, '');
    }

    if (key === 'name') name = val;
    else if (key === 'description') description = val;
  }

  return { name, description };
}

function readUsageCounts(days = 60) {
  const counts = {};
  if (!existsSync(USAGE_LOG)) return counts;
  const since = Date.now() - days * 864e5;
  try {
    const lines = readFileSync(USAGE_LOG, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.skill && Date.parse(entry.ts) >= since) {
          counts[entry.skill] = (counts[entry.skill] || 0) + 1;
        }
      } catch {}
    }
  } catch {}
  return counts;
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function readJsonSafe(p) {
  try {
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  } catch {
    return null;
  }
}

function scanSkillFolder(skillDir, { id, enabled, scope, projectLabel, pluginName, readonly, usageCounts, seenNames, seenPaths }) {
  const skillMd = join(skillDir, 'SKILL.md');
  if (!existsSync(skillMd)) return null;
  const real = safeRealpath(skillMd);
  if (seenPaths.has(real)) return null;

  const raw = readFileSync(skillMd, 'utf8');
  const fm = parseFrontmatter(raw);
  const name = fm.name || id;
  if (enabled && seenNames.has(name)) return null;

  seenPaths.add(real);
  if (enabled) seenNames.add(name);

  let updatedAt = null;
  try {
    updatedAt = statSync(real).mtime.toISOString();
  } catch {}
  const learningsPath = join(skillDir, 'learnings.md');
  const hasLearnings = existsSync(learningsPath);

  return {
    id,
    name,
    description: fm.description || '',
    enabled,
    readonly: Boolean(readonly),
    scope,
    projectLabel: projectLabel || null,
    pluginName: pluginName || null,
    fileUri: pathToFileURL(real).href,
    learningsUri: hasLearnings ? pathToFileURL(safeRealpath(learningsPath)).href : null,
    tokens: Math.round(raw.length / 4),
    descTokens: Math.round(fm.description.length / 4),
    uses60d: usageCounts[id] || usageCounts[name] || 0,
    hasLearnings,
    updatedAt,
  };
}

function scanDir(dir, opts) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory() && !d.isSymbolicLink()) continue;
    const rec = scanSkillFolder(join(dir, d.name), { ...opts, id: d.name });
    if (rec) out.push(rec);
  }
  return out;
}

function collectPluginSkills(workspacePaths, opts) {
  const out = [];
  const roots = [
    ...workspacePaths.map((ws) => join(ws, '.agents', 'plugins')),
    join(CFG_DIR, 'plugins'),
    join(AGY_DIR, 'builtin', 'plugins'),
  ];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const d of readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory() && !d.isSymbolicLink()) continue;
      const pDir = join(root, d.name);
      const manifest = readJsonSafe(join(pDir, 'plugin.json'));
      const pluginName = manifest?.name || d.name;
      out.push(...scanDir(join(pDir, 'skills'), {
        ...opts,
        enabled: true,
        scope: 'plugin',
        pluginName,
        readonly: true,
      }));
      if (existsSync(join(pDir, 'SKILL.md'))) {
        const rec = scanSkillFolder(pDir, {
          ...opts,
          id: d.name,
          enabled: true,
          scope: 'plugin',
          pluginName,
          readonly: true,
        });
        if (rec) out.push(rec);
      }
    }
  }
  return out;
}

export function listLocalSkills(workspacePaths = []) {
  const usageCounts = readUsageCounts(60);
  const seenNames = new Set();
  const seenPaths = new Set();
  const shared = { usageCounts, seenNames, seenPaths };
  const items = [];

  for (const ws of workspacePaths) {
    if (!ws || !existsSync(ws)) continue;
    const label = basename(ws);
    items.push(
      ...scanDir(join(ws, '.agents', 'skills'), { ...shared, enabled: true, scope: 'project', projectLabel: label, readonly: false }),
      ...scanDir(join(ws, '.agents', 'skills-disabled'), { ...shared, enabled: false, scope: 'project', projectLabel: label, readonly: false })
    );
  }

  items.push(
    ...scanDir(GLOBAL_SKILLS, { ...shared, enabled: true, scope: 'global', readonly: false }),
    ...scanDir(GLOBAL_DISABLED, { ...shared, enabled: false, scope: 'global', readonly: false }),
    ...collectPluginSkills(workspacePaths, shared),
    ...scanDir(BUILTIN_SKILLS, { ...shared, enabled: true, scope: 'builtin', readonly: true })
  );

  items.sort((a, b) => Number(b.enabled) - Number(a.enabled) || b.uses60d - a.uses60d || a.id.localeCompare(b.id));
  return {
    skills: items,
    totals: {
      active: items.filter((s) => s.enabled).length,
      disabled: items.filter((s) => !s.enabled).length,
      descTokens: items.filter((s) => s.enabled).reduce((acc, s) => acc + s.descTokens, 0),
    },
  };
}

export function toggleSkill({ id, enable, scope, workspacePath }) {
  if (!SKILL_RE.test(id || '')) throw new Error('Neplatný názov skillu.');
  const base = scope === 'project' && workspacePath ? join(workspacePath, '.agents') : CFG_DIR;
  const activeDir = join(base, 'skills', id);
  const disabledDir = join(base, 'skills-disabled', id);
  const from = enable ? disabledDir : activeDir;
  const to = enable ? activeDir : disabledDir;

  if (!existsSync(from)) throw new Error(`Skill "${id}" nebol nájdený.`);
  if (existsSync(to)) throw new Error(`Cieľ "${to}" už existuje.`);

  mkdirSync(join(base, enable ? 'skills' : 'skills-disabled'), { recursive: true });
  try {
    renameSync(from, to);
  } catch {
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true, force: true });
  }
  return { ok: true, id, enabled: Boolean(enable) };
}

function decodeHtml(s) {
  return String(s ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'");
}

function stripTags(s) {
  return decodeHtml(String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

export async function searchOnline(query) {
  const q = (query || '').trim();
  const url = `https://www.skillsdirectory.com/skills?sort=stars&grade=A${q ? `&q=${encodeURIComponent(q)}` : ''}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'agy-skills-panel' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`skillsdirectory.com HTTP ${res.status}`);
  const html = await res.text();

  const cardRe = /<li><a\b[^>]*href="\/skills\/([^"?#]+)"[^>]*>([\s\S]*?)<\/a><\/li>/g;
  const skills = [];
  let m;
  while ((m = cardRe.exec(html)) !== null) {
    const slug = m[1];
    const body = m[2];
    const titleM = body.match(/class="[^"]*text-title[^"]*"[^>]*>([\s\S]*?)<\/span>/);
    if (!titleM) continue;
    const gradeM = body.match(/title="Security grade ([A-F][+-]?)"/);
    const descM = body.match(/class="[^"]*line-clamp-2[^"]*"[^>]*>([\s\S]*?)<\/span>/);
    const starsM = body.match(/GitHub stars:\s*<\/span>([\d,]+)/);
    skills.push({
      slug,
      name: stripTags(titleM[1]),
      grade: gradeM ? gradeM[1] : 'A',
      description: descM ? stripTags(descM[1]) : '',
      stars: starsM ? Number(starsM[1].replace(/,/g, '')) : 0,
    });
  }

  skills.sort((a, b) => b.stars - a.stars);
  return {
    skills: [
      ...getCustomMarketplaceSkills(query),
      ...skills,
    ],
  };
}

export function auditSkillContent(content) {
  const warnings = [];
  for (const check of SECURITY_CHECKS) {
    if (check.re.test(content)) warnings.push(check.msg);
  }
  return warnings;
}

async function resolveFromDirectorySlug(slug) {
  if (!SKILL_RE.test(slug || '')) throw new Error('Neplatný identifikátor skillu.');
  const res = await fetch(`https://www.skillsdirectory.com/skills/${encodeURIComponent(slug)}`, {
    headers: { 'User-Agent': 'agy-skills-panel' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`skillsdirectory.com HTTP ${res.status}`);
  const html = await res.text();

  const blobM = html.match(/https:\/\/github\.com\/([a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+)\/blob\/([^/]+)\/([^\s"'<>]*SKILL\.md)/);
  if (blobM) {
    const [, source, branch, relFile] = blobM;
    const folderPath = relFile.includes('/') ? relFile.replace(/\/SKILL\.md$/, '') : '.';
    const rawId = folderPath !== '.' ? basename(folderPath) : slug;
    const skillId = SKILL_RE.test(rawId) ? rawId : slug;
    return { source, branch, relFile, folderPath, skillId };
  }

  const repoM = html.match(/https:\/\/github\.com\/([a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+)/);
  if (repoM) {
    return { source: repoM[1], branch: 'HEAD', relFile: null, folderPath: null, skillId: slug };
  }
  throw new Error(`Nepodarilo sa nájsť GitHub repozitár pre "${slug}".`);
}

export async function previewSkill(source, skillId, slug) {
  if (slug) {
    const resolved = await resolveFromDirectorySlug(slug);
    source = resolved.source;
    skillId = resolved.skillId;
    if (resolved.relFile) {
      const rawUrl = `https://raw.githubusercontent.com/${source}/${resolved.branch}/${resolved.relFile}`;
      const rawRes = await fetch(rawUrl, { signal: AbortSignal.timeout(8000) });
      if (rawRes.ok) {
        const content = await rawRes.text();
        return {
          source,
          skillId,
          folderPath: resolved.folderPath,
          content,
          warnings: auditSkillContent(content),
          tokens: Math.round(content.length / 4),
        };
      }
    }
  }

  if (!SOURCE_RE.test(source || '') || !SKILL_RE.test(skillId || '')) {
    throw new Error('Neplatný formát repozitára alebo názvu skillu.');
  }
  const stripped = skillId.includes('-') ? skillId.replace(/^[^-]+-/, '') : skillId;
  const names = [...new Set([skillId, stripped])];
  const candidates = [];
  for (const n of names) {
    candidates.push(`skills/${n}`, `.agents/skills/${n}`, `.claude/skills/${n}`, n);
  }
  candidates.push('.');

  for (const folder of candidates) {
    const relFile = folder === '.' ? 'SKILL.md' : `${folder}/SKILL.md`;
    const rawUrl = `https://raw.githubusercontent.com/${source}/HEAD/${relFile}`;
    try {
      const res = await fetch(rawUrl, { signal: AbortSignal.timeout(6000) });
      if (res.ok) {
        const content = await res.text();
        return {
          source,
          skillId,
          folderPath: folder,
          content,
          warnings: auditSkillContent(content),
          tokens: Math.round(content.length / 4),
        };
      }
    } catch {}
  }

  // Fallback: inspect GitHub tree
  const treeRes = await fetch(`https://api.github.com/repos/${source}/git/trees/HEAD?recursive=1`, {
    headers: { 'User-Agent': 'agy-skills-panel' },
    signal: AbortSignal.timeout(8000),
  });
  if (treeRes.ok) {
    const tree = await treeRes.json();
    const match = (tree.tree || []).find((t) =>
      names.some((n) => t.path.endsWith(`/${n}/SKILL.md`) || t.path === `${n}/SKILL.md`)
    );
    if (match) {
      const folder = match.path.replace(/\/SKILL\.md$/, '') || '.';
      const rawRes = await fetch(`https://raw.githubusercontent.com/${source}/HEAD/${match.path}`, {
        signal: AbortSignal.timeout(6000),
      });
      if (rawRes.ok) {
        const content = await rawRes.text();
        return {
          source,
          skillId,
          folderPath: folder,
          content,
          warnings: auditSkillContent(content),
          tokens: Math.round(content.length / 4),
        };
      }
    }
  }

  throw new Error(`SKILL.md pre "${skillId}" sa nepodarilo nájsť v ${source}.`);
}

export function installSkill({ source, repoUrl: customRepoUrl, skillId, folderPath, scope, workspacePath }) {
  if (!SKILL_RE.test(skillId || '')) {
    throw new Error('Neplatný formát názvu skillu.');
  }
  const repoUrl = customRepoUrl && /^https:\/\/[^\s]+$/i.test(customRepoUrl)
    ? customRepoUrl
    : (SOURCE_RE.test(source || '') ? `https://github.com/${source}.git` : '');
  if (!repoUrl) {
    throw new Error('Neplatný formát repozitára.');
  }
  const safeFolder = (folderPath || `skills/${skillId}`).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (safeFolder.includes('..')) throw new Error('Neplatná cesta v repozitári.');

  const targetRoot = scope === 'project' && workspacePath
    ? join(workspacePath, '.agents', 'skills')
    : GLOBAL_SKILLS;
  const targetDir = join(targetRoot, skillId);

  const tmpDir = join(tmpdir(), `agy-skill-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  try {
    execFileSync('git', ['clone', '--depth', '1', '--filter=blob:none', '--sparse', repoUrl, tmpDir], {
      stdio: 'ignore',
      timeout: 30000,
    });
    if (safeFolder !== '.') {
      execFileSync('git', ['sparse-checkout', 'set', safeFolder], {
        cwd: tmpDir,
        stdio: 'ignore',
        timeout: 15000,
      });
    }
    const srcDir = safeFolder === '.' ? tmpDir : join(tmpDir, safeFolder);
    if (!existsSync(join(srcDir, 'SKILL.md'))) {
      throw new Error('Stiahnutý priečinok neobsahuje SKILL.md.');
    }

    mkdirSync(targetRoot, { recursive: true });
    if (existsSync(targetDir)) {
      rmSync(targetDir, { recursive: true, force: true });
    }
    cpSync(srcDir, targetDir, { recursive: true });
    // Avoid copying .git if root skill repo
    rmSync(join(targetDir, '.git'), { recursive: true, force: true });

    return { ok: true, id: skillId, path: targetDir };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function listSkillFiles(rootDir, curDir = rootDir, depth = 0, out = []) {
  if (depth > 2 || out.length >= 50 || !existsSync(curDir)) return out;
  for (const entry of readdirSync(curDir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = join(curDir, entry.name);
    const rel = relative(rootDir, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      out.push({ name: entry.name, path: rel, type: 'dir', size: 0, uri: null });
      listSkillFiles(rootDir, full, depth + 1, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      let size = 0;
      try {
        size = statSync(full).size;
      } catch {}
      out.push({
        name: entry.name,
        path: rel,
        type: 'file',
        size,
        uri: pathToFileURL(safeRealpath(full)).href,
      });
    }
    if (out.length >= 50) break;
  }
  return out;
}

export function getLocalSkillDetail({ id, scope, pluginName, workspacePaths = [] }) {
  const { skills } = listLocalSkills(workspacePaths);
  const match = skills.find(
    (s) =>
      s.id === id &&
      (!scope || s.scope === scope) &&
      (!pluginName || s.pluginName === pluginName)
  );
  if (!match) throw new Error(`Skill "${id}" not found.`);
  const skillFile = fileURLToPath(match.fileUri);
  const skillDir = dirname(skillFile);
  const content = readFileSync(skillFile, 'utf8');
  return {
    skill: match,
    content,
    warnings: auditSkillContent(content),
    files: listSkillFiles(skillDir),
    folderPath: skillDir,
  };
}

// ---------- Upload Local Skill (.md / .zip / .skill) ----------

function sanitizeSkillId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\.(md|zip|skill)$/i, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function findSkillMdDir(rootDir, depth = 0) {
  if (depth > 3 || !existsSync(rootDir)) return null;
  if (existsSync(join(rootDir, 'SKILL.md'))) return rootDir;
  for (const e of readdirSync(rootDir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === '__MACOSX' || e.name === '.git') continue;
    const hit = findSkillMdDir(join(rootDir, e.name), depth + 1);
    if (hit) return hit;
  }
  return null;
}

export function uploadSkill({ filename, dataBase64, scope, workspacePath }) {
  if (!filename || typeof filename !== 'string') throw new Error('Missing filename.');
  if (!dataBase64 || typeof dataBase64 !== 'string') throw new Error('Missing file content.');
  const buf = Buffer.from(dataBase64, 'base64');
  if (!buf.length) throw new Error('Empty file.');
  if (buf.length > 15 * 1024 * 1024) throw new Error('File too large (max 15 MB).');

  const lower = filename.toLowerCase();
  const targetRoot = scope === 'project' && workspacePath
    ? join(workspacePath, '.agents', 'skills')
    : GLOBAL_SKILLS;
  mkdirSync(targetRoot, { recursive: true });

  if (lower.endsWith('.md')) {
    const text = buf.toString('utf8');
    const fm = parseFrontmatter(text);
    const id = sanitizeSkillId(fm.name || basename(filename, '.md'));
    if (!id || !SKILL_RE.test(id)) throw new Error('Could not determine a valid skill name.');
    const targetDir = join(targetRoot, id);
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, 'SKILL.md'), text, 'utf8');
    return { ok: true, id, path: targetDir, warnings: auditSkillContent(text) };
  }

  if (lower.endsWith('.zip') || lower.endsWith('.skill')) {
    const tmpDir = join(tmpdir(), `agy-upload-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
    const archivePath = join(tmpDir, 'upload.zip');
    const extractDir = join(tmpDir, 'extracted');
    mkdirSync(extractDir, { recursive: true });
    try {
      writeFileSync(archivePath, buf);
      execFileSync('tar', ['-xf', archivePath, '-C', extractDir], {
        stdio: 'ignore',
        timeout: 20000,
      });
      const skillDir = findSkillMdDir(extractDir);
      if (!skillDir) throw new Error('Archive does not contain a SKILL.md file.');
      const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
      const fm = parseFrontmatter(text);
      const id = sanitizeSkillId(fm.name || basename(skillDir) || basename(filename));
      if (!id || !SKILL_RE.test(id)) throw new Error('Could not determine a valid skill name.');
      const targetDir = join(targetRoot, id);
      if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
      cpSync(skillDir, targetDir, { recursive: true });
      rmSync(join(targetDir, '.git'), { recursive: true, force: true });
      return { ok: true, id, path: targetDir, warnings: auditSkillContent(text) };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  throw new Error('Unsupported file type. Upload a .md, .zip, or .skill file.');
}

// ---------- Custom Marketplaces ----------

function readMarketplacesStore() {
  const data = readJsonSafe(MARKETPLACES_FILE);
  return Array.isArray(data?.marketplaces) ? data.marketplaces : [];
}

function writeMarketplacesStore(marketplaces) {
  mkdirSync(dirname(MARKETPLACES_FILE), { recursive: true });
  writeFileSync(MARKETPLACES_FILE, `${JSON.stringify({ marketplaces }, null, 2)}\n`, 'utf8');
}

function normalizeMarketplaceInput(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) throw new Error('Enter a GitHub owner/repo or Git URL.');
  if (SOURCE_RE.test(s)) {
    return { source: s, repoUrl: `https://github.com/${s}.git` };
  }
  const gh = s.match(/^https?:\/\/github\.com\/([a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+?)(?:\.git)?$/i);
  if (gh) {
    return { source: gh[1], repoUrl: `https://github.com/${gh[1]}.git` };
  }
  if (/^https:\/\/[^\s]+$/i.test(s)) {
    const clean = s.replace(/\.git$/i, '');
    const parts = clean.split('/').filter(Boolean);
    const label = parts.slice(-2).join('/') || clean;
    return { source: label, repoUrl: s };
  }
  throw new Error('Use a GitHub owner/repo (e.g. anthropics/skills) or https:// Git URL.');
}

function scanRepoSkills(rootDir, curDir = rootDir, depth = 0, out = []) {
  if (depth > 4 || out.length >= 200 || !existsSync(curDir)) return out;
  const skillMd = join(curDir, 'SKILL.md');
  if (existsSync(skillMd)) {
    const raw = readFileSync(skillMd, 'utf8');
    const fm = parseFrontmatter(raw);
    const relFolder = relative(rootDir, curDir).replace(/\\/g, '/') || '.';
    const id = sanitizeSkillId(fm.name || (relFolder === '.' ? basename(rootDir) : basename(curDir)));
    if (id) {
      out.push({
        id,
        name: fm.name || id,
        description: fm.description || '',
        folderPath: relFolder,
        tokens: Math.round(raw.length / 4),
      });
    }
    return out;
  }
  for (const e of readdirSync(curDir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === '.git' || e.name === 'node_modules') continue;
    scanRepoSkills(rootDir, join(curDir, e.name), depth + 1, out);
  }
  return out;
}

export function listMarketplaces() {
  return { marketplaces: readMarketplacesStore() };
}

export function addMarketplace({ url }) {
  const { source, repoUrl } = normalizeMarketplaceInput(url);
  const slug = source.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const cacheDir = join(MARKETPLACES_CACHE, slug);
  mkdirSync(MARKETPLACES_CACHE, { recursive: true });
  if (existsSync(cacheDir)) {
    rmSync(cacheDir, { recursive: true, force: true });
  }
  execFileSync('git', ['clone', '--depth', '1', repoUrl, cacheDir], {
    stdio: 'ignore',
    timeout: 45000,
  });
  const skills = scanRepoSkills(cacheDir);
  if (!skills.length) {
    rmSync(cacheDir, { recursive: true, force: true });
    throw new Error(`No SKILL.md files found in ${source}.`);
  }

  const entry = {
    source,
    repoUrl,
    syncedAt: new Date().toISOString(),
    skills,
  };
  const existing = readMarketplacesStore().filter((m) => m.source !== source);
  existing.unshift(entry);
  writeMarketplacesStore(existing);
  return { ok: true, marketplace: entry };
}

export function removeMarketplace({ source }) {
  if (!source) throw new Error('Missing marketplace source.');
  const remaining = readMarketplacesStore().filter((m) => m.source !== source);
  writeMarketplacesStore(remaining);
  const slug = String(source).replace(/[^a-zA-Z0-9._-]+/g, '_');
  const cacheDir = join(MARKETPLACES_CACHE, slug);
  if (existsSync(cacheDir)) rmSync(cacheDir, { recursive: true, force: true });
  return { ok: true, marketplaces: remaining };
}

function getCustomMarketplaceSkills(query = '') {
  const q = String(query || '').trim().toLowerCase();
  const out = [];
  for (const m of readMarketplacesStore()) {
    for (const s of m.skills || []) {
      if (q && !s.name.toLowerCase().includes(q) && !s.id.toLowerCase().includes(q) && !(s.description || '').toLowerCase().includes(q) && !m.source.toLowerCase().includes(q)) {
        continue;
      }
      out.push({
        slug: `custom:${m.source}:${s.id}`,
        name: s.name || s.id,
        description: s.description || '',
        stars: 0,
        grade: 'Custom',
        custom: true,
        source: m.source,
        repoUrl: m.repoUrl,
        skillId: s.id,
        folderPath: s.folderPath,
        tokens: s.tokens || 0,
      });
    }
  }
  return out;
}

export function previewCustomMarketplaceSkill(source, skillId) {
  const slug = String(source || '').replace(/[^a-zA-Z0-9._-]+/g, '_');
  const m = readMarketplacesStore().find((x) => x.source === source);
  const sk = m?.skills?.find((x) => x.id === skillId);
  if (!m || !sk) throw new Error('Custom marketplace skill not found.');
  const skillFile = sk.folderPath === '.'
    ? join(MARKETPLACES_CACHE, slug, 'SKILL.md')
    : join(MARKETPLACES_CACHE, slug, sk.folderPath, 'SKILL.md');
  if (!existsSync(skillFile)) throw new Error('Cached SKILL.md not found. Re-sync the marketplace.');
  const content = readFileSync(skillFile, 'utf8');
  return {
    source: m.source,
    repoUrl: m.repoUrl,
    skillId: sk.id,
    folderPath: sk.folderPath,
    content,
    warnings: auditSkillContent(content),
    tokens: Math.round(content.length / 4),
  };
}
