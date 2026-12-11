(() => {
const root = document.getElementById('tab-panel-skills');
if (!root) return;
const $ = (s) => root.querySelector(s);
const qAll = (s) => root.querySelectorAll(s);

function getContextSkillMap() {
  const list = window.agyContextBridge?.getContextSkills?.() || [];
  const byKey = new Map();
  for (const sk of list) {
    if (sk.name) byKey.set(String(sk.name).toLowerCase(), sk);
  }
  return byKey;
}

function getContextMetrics(s, ctxMap) {
  if (!ctxMap) return null;
  return ctxMap.get(String(s.id || '').toLowerCase()) || ctxMap.get(String(s.name || '').toLowerCase()) || null;
}

let localState = { skills: [], workspaces: [] };
let discoverState = { skills: [], query: '' };
let workspaceUris = [];
let discoverLoaded = false;

let mode = 'local'; // 'local' | 'discover'
let localFilter = 'all';
let localSort = 'uses';
let currentDetail = null; // { kind: 'local' | 'discover', skill, data }

// ---------- Icons & Helpers ----------
const ICONS = {
  global: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M4.5 3.5h7a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z"/><path d="M5.5 6.5h5M5.5 9.5h3.5" stroke-linecap="round"/></svg>',
  project: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.2 1.5h4.8a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-7z"/></svg>',
  plugin: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M5.5 3.5L3 6l2.5 2.5M10.5 3.5L13 6l-2.5 2.5M7 12.5l2-9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  builtin: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="3" y="3" width="10" height="10" rx="2"/><path d="M6 6h4v4H6z"/></svg>',
  discover: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="5"/><path d="M6.2 9.8l1.1-2.5 2.5-1.1-1.1 2.5-2.5 1.1z" stroke-linejoin="round"/></svg>',
};

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function fmtTok(n) {
  const v = Number(n) || 0;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function scopeLabel(s) {
  if (s.scope === 'project') return `Project: ${s.projectLabel}`;
  if (s.scope === 'plugin') return `Plugin: ${s.pluginName}`;
  if (s.scope === 'builtin') return 'Builtin';
  return 'Global';
}

function scopeAuthor(s) {
  if (s.scope === 'plugin') return s.pluginName || 'Plugin';
  if (s.scope === 'builtin') return 'Antigravity';
  if (s.scope === 'project') return s.projectLabel || 'Project';
  return 'User';
}

async function api(path, opts) {
  const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const res = await f(path, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function openFile(uri) {
  if (!uri) return;
  window.sidecar?.ui?.toggleAuxPane?.({ tabType: 'fileView', uri });
}

// ---------- Mode Switching (Installed / Discover) ----------
function setMode(nextMode) {
  mode = nextMode;
  document.querySelectorAll('.mode-btn[data-mode]').forEach((b) => {
    const on = b.dataset.mode === mode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });

  const heading = $('#list-heading');
  if (heading) heading.textContent = mode === 'local' ? 'Installed skills' : 'Discover skills';
  $('#search-input').placeholder = mode === 'local'
    ? 'Search installed skills...'
    : 'Search skillsdirectory.com (e.g. react, git, testing)...';
  $('#local-controls').hidden = mode !== 'local';

  showListScreen();

  if (mode === 'local') {
    $('#list-status').textContent = '';
    renderLocal();
  } else {
    if (!discoverLoaded) {
      runOnlineSearch($('#search-input').value.trim());
    } else {
      renderDiscover();
    }
  }
}

document.querySelectorAll('.mode-btn[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => setMode(btn.dataset.mode));
});

$('#add-btn')?.addEventListener('click', () => {
  if (mode === 'local') {
    $('#search-input').value = '';
    setMode('discover');
  }
  $('#search-input').focus();
});

const SORT_LABELS = {
  uses: 'Most used first',
  name: 'Sorted A–Z',
  updated: 'Recently updated',
  tokens: 'Largest tokens first',
};

const QUICK_ICONS = {
  add: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/></svg>',
  disable: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3.5 8h9" stroke-linecap="round"/></svg>',
  enable: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/></svg>',
};

// ---------- Popover Menus (Filter, Sort & Add) ----------
for (const [triggerId, popoverId] of [
  ['#filter-trigger', '#filter-popover'],
  ['#sort-trigger', '#sort-popover'],
  ['#add-trigger', '#add-popover'],
]) {
  const trigger = $(triggerId);
  const pop = $(popoverId);
  if (!trigger || !pop) continue;
  pop.addEventListener('toggle', (e) => {
    trigger.setAttribute('aria-expanded', e.newState === 'open' ? 'true' : 'false');
  });
}

const DEFAULT_CREATE_PROMPT = 'Help me create a new Antigravity skill using skill-creator: ';

let pendingUploadFile = null;

async function renderSavedMarketplaces() {
  const wrap = $('#mp-saved-list');
  if (!wrap) return;
  try {
    const { marketplaces } = await api('/api/skills/marketplaces');
    if (!marketplaces?.length) {
      wrap.innerHTML = '';
      return;
    }
    wrap.innerHTML = marketplaces
      .map((m) => `
        <div class="mp-saved-row">
          <span class="mp-saved-name">${esc(m.source)} · ${m.skills?.length || 0} skills</span>
          <button type="button" class="mp-remove-btn" data-remove-mp="${esc(m.source)}">Remove</button>
        </div>
      `)
      .join('');
    wrap.querySelectorAll('[data-remove-mp]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api('/api/skills/marketplaces/remove', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source: btn.dataset.removeMp }),
          });
          await renderSavedMarketplaces();
          discoverLoaded = false;
          if (mode === 'discover') runOnlineSearch($('#search-input').value.trim());
        } catch (err) {
          alert(err.message);
        }
      });
    });
  } catch {
    wrap.innerHTML = '';
  }
}

$('#add-popover')?.addEventListener('click', async (e) => {
  const item = e.target.closest('.menu-item[data-add-action]');
  if (!item) return;
  const action = item.dataset.addAction;
  $('#add-popover')?.hidePopover?.();
  if (action === 'upload') {
    pendingUploadFile = null;
    const dlg = $('#upload-skill-dialog');
    const inp = $('#upload-file-input');
    const lbl = $('#upload-dropzone-label');
    const btn = $('#upload-submit');
    const st = $('#upload-status');
    const sel = $('#upload-scope-select');
    if (inp) inp.value = '';
    if (lbl) lbl.textContent = 'Drag and drop skill file here, or click to browse';
    if (btn) btn.disabled = true;
    if (st) st.textContent = '';
    if (sel) {
      sel.innerHTML = '<option value="global">Global (~/.gemini/config/skills)</option>';
      if (localState.workspaces?.length) {
        sel.innerHTML += `<option value="project">Project (${esc(localState.workspaces[0])})</option>`;
      }
    }
    dlg?.showModal();
  } else if (action === 'marketplace') {
    const dlg = $('#add-marketplace-dialog');
    const inp = $('#add-mp-input');
    const st = $('#add-mp-status');
    if (inp) inp.value = '';
    if (st) st.textContent = '';
    await renderSavedMarketplaces();
    dlg?.showModal();
    inp?.focus();
  } else if (action === 'create') {
    const dlg = $('#create-skill-dialog');
    const ta = $('#create-skill-prompt');
    if (dlg && ta) {
      ta.value = DEFAULT_CREATE_PROMPT;
      dlg.showModal();
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
  }
});

function setUploadFile(file) {
  if (!file) return;
  pendingUploadFile = file;
  const lbl = $('#upload-dropzone-label');
  const btn = $('#upload-submit');
  if (lbl) lbl.textContent = `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`;
  if (btn) btn.disabled = false;
}

$('#upload-file-input')?.addEventListener('change', (e) => {
  setUploadFile(e.target.files?.[0] || null);
});

const dropzone = $('#upload-dropzone');
dropzone?.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('dragover');
});
dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone?.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  setUploadFile(e.dataTransfer?.files?.[0] || null);
});

$('#upload-cancel')?.addEventListener('click', () => $('#upload-skill-dialog')?.close());
$('#upload-skill-dialog')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pendingUploadFile) return;
  const btn = $('#upload-submit');
  const st = $('#upload-status');
  btn.disabled = true;
  btn.textContent = 'Uploading...';
  if (st) st.textContent = '';
  try {
    const buf = await pendingUploadFile.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    const res = await api('/api/skills/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: pendingUploadFile.name,
        dataBase64: btoa(bin),
        scope: $('#upload-scope-select')?.value || 'global',
        workspacePath: localState.workspaces[0] || '',
      }),
    });
    $('#upload-skill-dialog')?.close();
    await loadLocal();
    window.agyContextBridge?.refreshContext?.();
    setMode('local');
    if (res.warnings?.length) {
      alert(`Uploaded "${res.id}" with security warnings:\n- ${res.warnings.join('\n- ')}`);
    }
  } catch (err) {
    if (st) st.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Upload';
  }
});

$('#add-mp-cancel')?.addEventListener('click', () => $('#add-marketplace-dialog')?.close());
$('#add-marketplace-dialog')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const inp = $('#add-mp-input');
  const btn = $('#add-mp-sync');
  const st = $('#add-mp-status');
  const url = inp?.value.trim();
  if (!url) return;
  btn.disabled = true;
  btn.textContent = 'Syncing...';
  if (st) st.textContent = 'Cloning repository and scanning SKILL.md files...';
  try {
    const res = await api('/api/skills/marketplaces/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (inp) inp.value = '';
    if (st) st.textContent = `Synced ${res.marketplace.source} (${res.marketplace.skills.length} skills).`;
    await renderSavedMarketplaces();
    discoverLoaded = false;
    setMode('discover');
  } catch (err) {
    if (st) st.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sync';
  }
});

$('#create-skill-cancel')?.addEventListener('click', () => {
  $('#create-skill-dialog')?.close();
});

$('#create-skill-copy')?.addEventListener('click', async () => {
  const ta = $('#create-skill-prompt');
  const btn = $('#create-skill-copy');
  if (!ta) return;
  try {
    await navigator.clipboard.writeText(ta.value.trim());
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
  } catch {}
});

$('#create-skill-dialog')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const ta = $('#create-skill-prompt');
  const sendBtn = $('#create-skill-send');
  const msg = ta?.value.trim();
  if (!msg) return;
  sendBtn.disabled = true;
  sendBtn.textContent = 'Starting...';
  try {
    const data = window.sidecar?.agent?.startConversation
      ? await window.sidecar.agent.startConversation(msg)
      : await api('/_sidecar/new-conversation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: msg }),
        });
    $('#create-skill-dialog')?.close();
    if (data?.conversationId) {
      window.sidecar?.ui?.toggleConversation?.(data.conversationId);
    }
  } catch (err) {
    alert(`Could not start conversation: ${err.message}`);
  } finally {
    sendBtn.disabled = false;
    sendBtn.textContent = 'Start chat';
  }
});

const FILTER_LABELS = {
  all: '',
  enabled: 'Active only',
  disabled: 'Disabled only',
  editable: 'Global & Project',
  system: 'Builtin & Plugins',
};

$('#filter-popover').addEventListener('click', (e) => {
  const item = e.target.closest('.menu-item[data-filter]');
  if (!item) return;
  localFilter = item.dataset.filter;
  $('#filter-popover').querySelectorAll('.menu-item').forEach((b) => {
    b.classList.toggle('active', b === item);
  });
  $('#filter-trigger')?.classList.toggle('has-filter', localFilter !== 'all');
  $('#filter-popover').hidePopover?.();
  renderLocal();
});

$('#sort-popover').addEventListener('click', (e) => {
  const item = e.target.closest('.menu-item[data-sort]');
  if (!item) return;
  localSort = item.dataset.sort;
  $('#sort-popover').querySelectorAll('.menu-item').forEach((b) => {
    b.classList.toggle('active', b === item);
  });
  $('#sort-popover').hidePopover?.();
  renderLocal();
});

// ---------- Search Input ----------
$('#toolbar-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (mode === 'discover') {
    runOnlineSearch($('#search-input').value.trim());
  } else {
    renderLocal();
  }
});

let discoverSearchTimer = null;
$('#search-input').addEventListener('input', () => {
  if (mode === 'local') {
    renderLocal();
  } else {
    clearTimeout(discoverSearchTimer);
    discoverSearchTimer = setTimeout(() => {
      runOnlineSearch($('#search-input').value.trim());
    }, 320);
  }
});

// ---------- Local List ----------
function sortLocalSkills(items) {
  const arr = [...items];
  if (localSort === 'name') {
    return arr.sort((a, b) => a.id.localeCompare(b.id));
  }
  if (localSort === 'updated') {
    return arr.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
  }
  if (localSort === 'tokens') {
    const ctxMap = getContextSkillMap();
    const tokOf = (s) => {
      const m = getContextMetrics(s, ctxMap);
      return m ? (m.bodyTokens || 0) + (m.indexTokens || 0) : (s.tokens || 0);
    };
    return arr.sort((a, b) => tokOf(b) - tokOf(a));
  }
  return arr.sort((a, b) => Number(b.enabled) - Number(a.enabled) || b.uses60d - a.uses60d || a.id.localeCompare(b.id));
}

function renderLocal() {
  const q = $('#search-input').value.trim().toLowerCase();
  const list = $('#skill-list');

  const filtered = sortLocalSkills(
    localState.skills.filter((s) => {
      if (localFilter === 'enabled' && !s.enabled) return false;
      if (localFilter === 'disabled' && s.enabled) return false;
      if (localFilter === 'editable' && s.readonly) return false;
      if (localFilter === 'system' && !s.readonly) return false;
      if (!q) return true;
      return (
        s.id.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        (s.scope || '').toLowerCase().includes(q) ||
        (s.pluginName || '').toLowerCase().includes(q)
      );
    })
  );

  const secLabel = $('#skills-section-label');
  if (secLabel) {
    const sortText = SORT_LABELS[localSort] || 'Most used first';
    const filterText = FILTER_LABELS[localFilter] || '';
    secLabel.textContent = filterText
      ? `${sortText} · ${filterText} (${filtered.length})`
      : `${sortText} · ${filtered.length}`;
  }

  if (!filtered.length) {
    list.innerHTML = '<div class="status-line">No skills match your filter.</div>';
    return;
  }

  const ctxMap = getContextSkillMap();
  list.innerHTML = filtered
    .map((s, idx) => {
      const ctx = getContextMetrics(s, ctxMap);
      const fullTok = ctx ? (ctx.bodyTokens || 0) + (ctx.indexTokens || 0) : (s.tokens || 0);
      const stat = localSort === 'tokens'
        ? `${fmtTok(fullTok)} tok`
        : s.uses60d > 0
          ? `${s.uses60d} runs`
          : `${fmtTok(fullTok || s.descTokens)} tok`;

      const tipParts = [];
      if (s.uses60d > 0) tipParts.push(`${s.uses60d} runs (60d)`);
      if (ctx) tipParts.push(`${fmtTok(ctx.indexTokens)} idx · ${fmtTok(ctx.bodyTokens)} ${ctx.loaded ? 'read' : 'def'}`);
      else tipParts.push(`~${fmtTok(s.descTokens)} def · ~${fmtTok(s.tokens)} full`);
      const statTitle = tipParts.join(' · ');

      const metaParts = [scopeLabel(s)];
      if (s.uses60d > 0) metaParts.push(`${s.uses60d} runs`);
      if (ctx) metaParts.push(`${fmtTok(ctx.bodyTokens)} ${ctx.loaded ? 'read' : 'def'}`);
      else if (s.tokens) metaParts.push(`~${fmtTok(s.tokens)} tok`);
      if (!s.enabled) metaParts.push('disabled');

      const desc = s.description || `by ${scopeAuthor(s)}`;
      return `
        <div class="skill-row ${s.enabled ? '' : 'disabled'}" data-idx="${idx}" role="button" tabindex="0" title="${esc(statTitle)}">
          <div class="skill-square" aria-hidden="true">${ICONS[s.scope] || ICONS.global}</div>
          <div class="skill-row-main">
            <div class="skill-row-head">
              <span class="skill-row-name">${esc(s.id)}</span>
              ${ctx?.loaded ? '<span class="loaded-dot" title="Loaded in current conversation"></span>' : ''}
            </div>
            <div class="skill-row-sub">${esc(desc)}</div>
            <div class="skill-row-meta num">${esc(metaParts.join(' · '))}</div>
          </div>
          ${!s.readonly
            ? `<button type="button" class="row-hover-act row-toggle-btn" data-tip="${s.enabled ? 'Disable' : 'Enable'} ${esc(s.id)}" aria-label="${s.enabled ? 'Disable' : 'Enable'} ${esc(s.id)}" data-id="${esc(s.id)}" data-enable="${!s.enabled}" data-scope="${esc(s.scope)}">${s.enabled ? QUICK_ICONS.disable : QUICK_ICONS.enable}</button>`
            : ''}
        </div>
      `;
    })
    .join('');

  list.querySelectorAll('.skill-row').forEach((row) => {
    const s = filtered[Number(row.dataset.idx)];
    row.addEventListener('click', (e) => {
      if (e.target.closest('.row-toggle-btn')) return;
      openLocalDetail(s);
    });
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        if (e.target.closest('.row-toggle-btn')) return;
        e.preventDefault();
        openLocalDetail(s);
      }
    });
  });

  list.querySelectorAll('.row-toggle-btn').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      try {
        await api('/api/skills/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: btn.dataset.id,
            enable: btn.dataset.enable === 'true',
            scope: btn.dataset.scope,
            workspacePath: localState.workspaces[0] || '',
          }),
        });
        await loadLocal();
        window.agyContextBridge?.refreshContext?.();
      } catch (err) {
        alert(err.message);
        btn.disabled = false;
      }
    });
  });
}

async function loadLocal() {
  try {
    const qs = new URLSearchParams();
    if (workspaceUris.length) {
      qs.set('workspaces', JSON.stringify(workspaceUris));
    }
    const qStr = qs.toString();
    const data = await api(`/api/skills/local${qStr ? `?${qStr}` : ''}`);
    localState = data;
    const tabCount = document.getElementById('main-tab-skills-count');
    if (tabCount) {
      tabCount.textContent = String(data.totals.active);
      tabCount.title = `${data.totals.active} active · ~${fmtTok(data.totals.descTokens)} def`;
    }

    const scopeSel = $('#detail-scope-select');
    scopeSel.innerHTML = '<option value="global">Global (~/.gemini/config/skills)</option>';
    if (data.workspaces?.length) {
      const ws = data.workspaces[0];
      scopeSel.innerHTML += `<option value="project">Project (${esc(ws)})</option>`;
    }

    if (mode === 'local') renderLocal();
  } catch (err) {
    if (mode === 'local') {
      $('#skill-list').innerHTML = `<div class="status-line">Failed to load skills: ${esc(err.message)}</div>`;
    }
  }
}

// ---------- Discover List ----------
async function runOnlineSearch(query) {
  const q = (query || '').trim();
  const status = $('#list-status');
  const list = $('#skill-list');
  status.textContent = q
    ? `Searching "${q}" on skillsdirectory.com...`
    : 'Loading top skills from skillsdirectory.com...';
  list.innerHTML = '';

  try {
    const data = await api(`/api/skills/search?q=${encodeURIComponent(q)}`);
    discoverLoaded = true;
    discoverState = { skills: data.skills || [], query: q };
    renderDiscover();
  } catch (err) {
    status.textContent = `Search failed: ${err.message}`;
  }
}

function renderDiscover() {
  const status = $('#list-status');
  const list = $('#skill-list');
  const items = discoverState.skills;

  if (!items.length) {
    status.textContent = 'No skills found.';
    list.innerHTML = '';
    return;
  }

  const secLabel = $('#skills-section-label');
  if (secLabel) secLabel.textContent = 'Most popular first';

  status.textContent = `Showing ${items.length} skills (Grade A · sorted by GitHub stars)`;
  list.innerHTML = items
    .map((s, idx) => {
      const meta = s.custom
        ? `Custom · ${s.source}${s.tokens ? ` · ~${fmtTok(s.tokens)} tok` : ''}`
        : `Grade ${s.grade || 'A'} · ${Number(s.stars || 0).toLocaleString()} ★ · skillsdirectory.com`;
      return `
      <div class="skill-row" data-idx="${idx}" role="button" tabindex="0">
        <div class="skill-square" aria-hidden="true">${ICONS.discover}</div>
        <div class="skill-row-main">
          <div class="skill-row-head">
            <span class="skill-row-name">${esc(s.name)}</span>
          </div>
          <div class="skill-row-sub">${esc(s.description || (s.custom ? s.source : 'Skill from skillsdirectory.com'))}</div>
          <div class="skill-row-meta num">${esc(meta)}</div>
        </div>
        <button type="button" class="row-hover-act" data-tip="Add ${esc(s.name)}" aria-label="Add ${esc(s.name)}">${QUICK_ICONS.add}</button>
      </div>
    `;
    })
    .join('');

  list.querySelectorAll('.skill-row').forEach((row) => {
    const s = items[Number(row.dataset.idx)];
    row.addEventListener('click', () => openDiscoverDetail(s));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openDiscoverDetail(s);
      }
    });
  });
}

// ---------- Detail Screen Navigation & Tabs ----------
function showListScreen() {
  $('#screen-detail').hidden = true;
  $('#screen-list').hidden = false;
  currentDetail = null;
}

function showDetailScreen() {
  $('#screen-list').hidden = true;
  $('#screen-detail').hidden = false;
  switchDetailTab('overview');
  window.scrollTo({ top: 0 });
}

function switchDetailTab(target) {
  const tabs = [
    { btn: $('#tab-overview'), panel: $('#panel-overview'), key: 'overview' },
    { btn: $('#tab-contents'), panel: $('#panel-contents'), key: 'contents' },
  ];
  for (const t of tabs) {
    const active = t.key === target;
    t.btn.setAttribute('aria-selected', active ? 'true' : 'false');
    t.btn.toggleAttribute('focusgroupstart', active);
    if (active) {
      t.panel.removeAttribute('hidden');
      t.panel.setAttribute('tabindex', '0');
    } else {
      t.panel.setAttribute('hidden', 'until-found');
      t.panel.removeAttribute('tabindex');
    }
  }
}

$('#tab-overview').addEventListener('click', () => switchDetailTab('overview'));
$('#tab-contents').addEventListener('click', () => switchDetailTab('contents'));
$('#panel-contents').addEventListener('beforematch', () => switchDetailTab('contents'));
$('#panel-overview').addEventListener('beforematch', () => switchDetailTab('overview'));

$('#detail-back').addEventListener('click', showListScreen);

// ---------- Safe Markdown Renderer ----------
let mdViewMode = 'preview';

function setMdView(next) {
  mdViewMode = next;
  qAll('.seg-btn[data-md-view]').forEach((b) => {
    const on = b.dataset.mdView === mdViewMode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  $('#detail-md').hidden = mdViewMode !== 'preview';
  $('#detail-code').hidden = mdViewMode !== 'raw';
}

qAll('.seg-btn[data-md-view]').forEach((btn) => {
  btn.addEventListener('click', () => setMdView(btn.dataset.mdView));
});

function inlineMd(text) {
  const codeSpans = [];
  let s = String(text).replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${esc(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  s = esc(s);
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
    `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
  );
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, path) =>
    `<span title="${path}">${label}</span>`
  );
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  return s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeSpans[Number(i)]);
}

function renderMarkdown(raw) {
  let src = String(raw || '').replace(/\r\n/g, '\n');
  let frontmatterHtml = '';

  const fmMatch = src.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fmMatch) {
    const fmLines = fmMatch[1].split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
    if (fmLines.length) {
      frontmatterHtml = `<div class="md-frontmatter">${fmLines
        .slice(0, 6)
        .map((l) => `<div>${esc(l)}</div>`)
        .join('')}</div>`;
    }
    src = src.slice(fmMatch[0].length);
  }

  const lines = src.split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fence = line.match(/^```(\w*)/);
    if (fence) {
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) {
        buf.push(lines[i]);
        i++;
      }
      i++;
      out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push('<hr />');
      i++;
      continue;
    }

    // Heading
    const hd = line.match(/^(#{1,4})\s+(.+)$/);
    if (hd) {
      const lvl = hd[1].length;
      out.push(`<h${lvl}>${inlineMd(hd[2])}</h${lvl}>`);
      i++;
      continue;
    }

    // Blockquote
    if (line.startsWith('>')) {
      const buf = [];
      while (i < lines.length && lines[i].startsWith('>')) {
        buf.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      out.push(`<blockquote>${buf.map(inlineMd).join('<br />')}</blockquote>`);
      continue;
    }

    // Pipe table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (r) => r.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const headers = parseRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      out.push(
        `<table><thead><tr>${headers.map((h) => `<th>${inlineMd(h)}</th>`).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${inlineMd(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`
      );
      continue;
    }

    // Unordered / Ordered list
    const ulMatch = line.match(/^\s*[-*+]\s+(.+)$/);
    const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
    if (ulMatch || olMatch) {
      const tag = ulMatch ? 'ul' : 'ol';
      const re = ulMatch ? /^\s*[-*+]\s+(.+)$/ : /^\s*\d+\.\s+(.+)$/;
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(re);
        if (!m) break;
        items.push(`<li>${inlineMd(m[1])}</li>`);
        i++;
      }
      out.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }

    // Paragraph
    const pBuf = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].startsWith('```') &&
      !lines[i].startsWith('#') &&
      !lines[i].startsWith('>') &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])
    ) {
      pBuf.push(lines[i]);
      i++;
    }
    out.push(`<p>${inlineMd(pBuf.join(' '))}</p>`);
  }

  return frontmatterHtml + out.join('\n');
}

function setSkillContent(raw, isLoading = false) {
  if (isLoading) {
    $('#detail-md').textContent = raw;
    $('#detail-code').textContent = raw;
    return;
  }
  $('#detail-code').textContent = raw || '';
  $('#detail-md').innerHTML = raw ? renderMarkdown(raw) : '<p>Empty SKILL.md</p>';
}

function renderSecurityBox(warnings) {
  const sec = $('#detail-security');
  sec.hidden = false;
  if (warnings?.length) {
    sec.className = 'security-box warn';
    sec.innerHTML = `<strong>Security review — check before using:</strong><ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`;
  } else {
    sec.className = 'security-box';
    sec.textContent = 'Security check passed (no suspicious shell commands or sensitive file references).';
  }
}

async function openLocalDetail(s) {
  currentDetail = { kind: 'local', skill: s, data: null };
  showDetailScreen();

  $('#detail-back-label').textContent = 'Installed skills';
  $('#detail-icon').innerHTML = ICONS[s.scope] || ICONS.global;
  $('#detail-title').textContent = s.id;
  const upd = fmtDate(s.updatedAt);
  $('#detail-sub').textContent = `by ${scopeAuthor(s)} · ${scopeLabel(s)}${upd ? ` · updated ${upd}` : ''}`;

  const openBtn = $('#detail-open-btn');
  openBtn.hidden = !s.fileUri;
  openBtn.onclick = () => openFile(s.fileUri);

  const primaryBtn = $('#detail-primary-btn');
  primaryBtn.className = 'btn';
  if (s.readonly) {
    primaryBtn.textContent = 'Read-only';
    primaryBtn.disabled = true;
    primaryBtn.onclick = null;
  } else {
    primaryBtn.textContent = s.enabled ? 'Disable' : 'Enable';
    primaryBtn.disabled = false;
    primaryBtn.onclick = async () => {
      primaryBtn.disabled = true;
      try {
        await api('/api/skills/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: s.id,
            enable: !s.enabled,
            scope: s.scope,
            workspacePath: localState.workspaces[0] || '',
          }),
        });
        await loadLocal();
        window.agyContextBridge?.refreshContext?.();
        const updated = localState.skills.find((x) => x.id === s.id && x.scope === s.scope);
        if (updated) {
          openLocalDetail(updated);
        } else {
          showListScreen();
        }
      } catch (err) {
        alert(err.message);
        primaryBtn.disabled = false;
      }
    };
  }

  // Stats
  $('#stat-1-label').textContent = 'Usage';
  $('#stat-1-val').textContent = String(s.uses60d || 0);
  $('#stat-1-sub').textContent = 'runs · 60 days';
  const ctx = getContextMetrics(s, getContextSkillMap());
  $('#stat-2-label').textContent = 'Context';
  if (ctx) {
    $('#stat-2-val').textContent = `${fmtTok(ctx.indexTokens)} idx`;
    $('#stat-2-sub').textContent = `${fmtTok(ctx.bodyTokens)} ${ctx.loaded ? 'read in chat' : 'deferred'}`;
  } else {
    $('#stat-2-val').textContent = `~${fmtTok(s.descTokens)}`;
    $('#stat-2-sub').textContent = `def · ~${fmtTok(s.tokens)} full`;
  }

  $('#detail-desc').textContent = s.description || 'No description provided in SKILL.md frontmatter.';
  $('#detail-install-target').hidden = true;
  $('#detail-security').hidden = true;

  // Categories
  const cats = [scopeLabel(s), s.enabled ? 'Active' : 'Disabled'];
  if (s.hasLearnings) cats.push('Has learnings.md');
  $('#detail-cats').innerHTML = cats.map((c) => `<span class="cat-pill">${esc(c)}</span>`).join('');

  // Meta card
  $('#meta-source').textContent = s.scope === 'global'
    ? '~/.gemini/config/skills'
    : s.scope === 'project'
      ? `.agents/skills (${s.projectLabel})`
      : s.scope === 'plugin'
        ? 'Installed plugin'
        : 'Antigravity builtin';

  const pluginBlock = $('#meta-plugin-block');
  if (s.pluginName) {
    pluginBlock.hidden = false;
    $('#meta-plugin-label').textContent = 'Plugin';
    $('#meta-plugin').textContent = s.pluginName;
  } else if (s.learningsUri) {
    pluginBlock.hidden = false;
    $('#meta-plugin-label').textContent = 'Learnings';
    $('#meta-plugin').innerHTML = '<button type="button" class="meta-link" id="open-learnings-link">Open learnings.md</button>';
    $('#open-learnings-link').addEventListener('click', () => openFile(s.learningsUri));
  } else {
    pluginBlock.hidden = true;
  }

  $('#meta-tools').textContent = 'Only adds instructions (SKILL.md)';
  $('#detail-files-wrap').hidden = true;
  setSkillContent('Loading SKILL.md...', true);

  try {
    const qs = new URLSearchParams({
      id: s.id,
      scope: s.scope,
      pluginName: s.pluginName || '',
    });
    if (workspaceUris.length) qs.set('workspaces', JSON.stringify(workspaceUris));
    const detail = await api(`/api/skills/local/detail?${qs.toString()}`);
    if (currentDetail?.skill?.id !== s.id) return;
    currentDetail.data = detail;

    renderSecurityBox(detail.warnings);
    setSkillContent(detail.content || '');

    const files = (detail.files || []).filter((f) => f.type === 'file');
    if (files.length) {
      $('#meta-tools').textContent = files.length > 1
        ? `Instructions + ${files.length - 1} extra file(s)`
        : 'Only adds instructions (SKILL.md)';
      const wrapEl = $('#detail-files-wrap');
      const filesEl = $('#detail-files');
      $('#detail-files-summary').textContent = `Files (${files.length})`;
      wrapEl.hidden = false;
      wrapEl.open = files.length <= 4;
      filesEl.innerHTML = files
        .map((f) => `<button type="button" class="file-chip" data-uri="${esc(f.uri)}">${esc(f.path)}</button>`)
        .join('');
      filesEl.querySelectorAll('.file-chip').forEach((btn) => {
        btn.addEventListener('click', () => openFile(btn.dataset.uri));
      });
    }
  } catch (err) {
    setSkillContent(`Failed to load SKILL.md: ${err.message}`, true);
  }
}

async function openDiscoverDetail(s) {
  currentDetail = { kind: 'discover', skill: s, data: null };
  showDetailScreen();

  $('#detail-back-label').textContent = 'Discover skills';
  $('#detail-icon').innerHTML = ICONS.discover;
  $('#detail-title').textContent = s.name || s.slug;
  $('#detail-sub').textContent = 'from skillsdirectory.com · Loading repository info...';
  $('#detail-open-btn').hidden = true;

  const primaryBtn = $('#detail-primary-btn');
  primaryBtn.className = 'btn primary';
  primaryBtn.textContent = 'Add';
  primaryBtn.disabled = true;

  $('#stat-1-label').textContent = 'Popularity';
  $('#stat-1-val').textContent = `${Number(s.stars || 0).toLocaleString()} ★`;
  $('#stat-1-sub').textContent = 'GitHub stars';
  $('#stat-2-label').textContent = 'Quality';
  $('#stat-2-val').textContent = `Grade ${s.grade || 'A'}`;
  $('#stat-2-sub').textContent = 'skillsdirectory.com';

  $('#detail-desc').textContent = s.description || 'No description available.';
  $('#detail-install-target').hidden = false;
  $('#detail-security').hidden = false;
  $('#detail-security').className = 'security-box';
  $('#detail-security').textContent = 'Running security scan...';

  $('#detail-cats').innerHTML = [
    `Grade ${s.grade || 'A'}`,
    'skillsdirectory.com',
  ].map((c) => `<span class="cat-pill">${esc(c)}</span>`).join('');

  $('#meta-source').textContent = 'skillsdirectory.com';
  $('#meta-plugin-block').hidden = true;
  $('#meta-tools').textContent = 'Only adds instructions (SKILL.md)';
  $('#detail-files-wrap').hidden = true;
  setSkillContent('Loading SKILL.md...', true);

  try {
    const previewUrl = s.custom
      ? `/api/skills/preview?custom=true&source=${encodeURIComponent(s.source)}&skillId=${encodeURIComponent(s.skillId)}`
      : `/api/skills/preview?slug=${encodeURIComponent(s.slug)}`;
    const data = await api(previewUrl);
    if (currentDetail?.skill?.slug !== s.slug) return;
    currentDetail.data = data;

    $('#detail-title').textContent = data.skillId || s.name || s.slug;
    $('#detail-sub').textContent = `by ${data.source} · ${data.folderPath} · ~${data.tokens} tok`;
    $('#stat-2-sub').textContent = `~${fmtTok(data.tokens)} tokens`;
    $('#meta-source').textContent = data.source;
    setSkillContent(data.content || '');
    renderSecurityBox(data.warnings);

    primaryBtn.disabled = false;
    primaryBtn.onclick = async () => {
      primaryBtn.disabled = true;
      primaryBtn.textContent = 'Installing...';
      try {
        await api('/api/skills/install', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: data.source,
            repoUrl: data.repoUrl || '',
            skillId: data.skillId,
            folderPath: data.folderPath,
            scope: $('#detail-scope-select').value,
            workspacePath: localState.workspaces[0] || '',
          }),
        });
        await loadLocal();
        window.agyContextBridge?.refreshContext?.();
        setMode('local');
      } catch (err) {
        alert(`Installation failed: ${err.message}`);
        primaryBtn.disabled = false;
        primaryBtn.textContent = 'Add';
      }
    };
  } catch (err) {
    $('#detail-security').className = 'security-box warn';
    $('#detail-security').textContent = `Failed to load SKILL.md: ${err.message}`;
    setSkillContent('', true);
  }
}

// ---------- Init ----------
if (window.sidecar?.onWorkspaceChange) {
  window.sidecar.onWorkspaceChange((uris) => {
    workspaceUris = Array.isArray(uris) ? uris : [];
    loadLocal();
  });
}

(async () => {
  if (window.sidecar?.getWorkspaceUris) {
    try {
      const uris = await window.sidecar.getWorkspaceUris();
      if (Array.isArray(uris)) workspaceUris = uris;
    } catch {}
  }
  await loadLocal();
  window.agyContextBridge?.onContextUpdate?.(() => {
    if (mode === 'local' && !currentDetail && localState.skills.length) {
      renderLocal();
    }
  });
})();
})();
