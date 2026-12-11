(() => {
  const root = document.getElementById('tab-panel-mcp');
  if (!root) return;
  const $ = (s) => root.querySelector(s);

  let mcpState = { servers: [], totals: { total: 0, active: 0, tools: 0, tokens: 0 } };
  let filterMode = 'all';
  let sortMode = 'tools';
  let currentDetail = null;

  const ICONS = {
    global: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2.5" y="3" width="11" height="4" rx="1"/><rect x="2.5" y="9" width="11" height="4" rx="1"/><circle cx="5" cy="5" r="0.6" fill="currentColor"/><circle cx="5" cy="11" r="0.6" fill="currentColor"/></svg>',
    plugin: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M5.5 3.5L3 6l2.5 2.5M10.5 3.5L13 6l-2.5 2.5M7 12.5l2-9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  function fmtTok(n) {
    const v = Number(n) || 0;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
    return String(v);
  }

  function scopeLabel(s) {
    return s.scope === 'plugin' ? `Plugin: ${s.pluginName}` : 'Global';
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

  function showList() {
    $('#mcp-screen-detail').hidden = true;
    $('#mcp-screen-list').hidden = false;
    currentDetail = null;
  }

  function showDetail() {
    $('#mcp-screen-list').hidden = true;
    $('#mcp-screen-detail').hidden = false;
    switchDetailTab('tools');
    window.scrollTo({ top: 0 });
  }

  function switchDetailTab(tab) {
    const isTools = tab !== 'inst';
    $('#mcp-tab-tools').setAttribute('aria-selected', String(isTools));
    $('#mcp-tab-inst').setAttribute('aria-selected', String(!isTools));
    $('#mcp-panel-tools').hidden = !isTools;
    $('#mcp-panel-inst').hidden = isTools;
  }

  $('#mcp-tab-tools').addEventListener('click', () => switchDetailTab('tools'));
  $('#mcp-tab-inst').addEventListener('click', () => switchDetailTab('inst'));
  $('#mcp-detail-back').addEventListener('click', showList);

  // Popovers
  for (const [triggerId, popoverId] of [
    ['#mcp-filter-trigger', '#mcp-filter-popover'],
    ['#mcp-sort-trigger', '#mcp-sort-popover'],
  ]) {
    const trigger = $(triggerId);
    const pop = $(popoverId);
    pop.addEventListener('toggle', (e) => {
      trigger.setAttribute('aria-expanded', e.newState === 'open' ? 'true' : 'false');
    });
  }

  const MCP_FILTER_LABELS = {
    all: '',
    enabled: 'Active only',
    disabled: 'Disabled only',
    global: 'Global only',
    plugin: 'Plugins only',
  };

  $('#mcp-filter-popover').addEventListener('click', (e) => {
    const item = e.target.closest('.menu-item[data-filter]');
    if (!item) return;
    filterMode = item.dataset.filter;
    $('#mcp-filter-popover').querySelectorAll('.menu-item').forEach((b) => b.classList.toggle('active', b === item));
    $('#mcp-filter-trigger')?.classList.toggle('has-filter', filterMode !== 'all');
    $('#mcp-filter-popover').hidePopover?.();
    renderList();
  });

  $('#mcp-sort-popover').addEventListener('click', (e) => {
    const item = e.target.closest('.menu-item[data-sort]');
    if (!item) return;
    sortMode = item.dataset.sort;
    $('#mcp-sort-popover').querySelectorAll('.menu-item').forEach((b) => b.classList.toggle('active', b === item));
    $('#mcp-sort-popover').hidePopover?.();
    renderList();
  });

  $('#mcp-toolbar-form').addEventListener('submit', (e) => {
    e.preventDefault();
    renderList();
  });
  $('#mcp-search-input').addEventListener('input', () => renderList());

  function sortServers(items) {
    const arr = [...items];
    if (sortMode === 'name') {
      return arr.sort((a, b) => a.id.localeCompare(b.id));
    }
    if (sortMode === 'tokens') {
      return arr.sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0) || a.id.localeCompare(b.id));
    }
    return arr.sort((a, b) => Number(b.enabled) - Number(a.enabled) || b.toolCount - a.toolCount || a.id.localeCompare(b.id));
  }

  const MCP_SORT_LABELS = {
    tools: 'Most tools first',
    tokens: 'Largest schemas first',
    name: 'Sorted A–Z',
  };
  const MCP_QUICK_ICONS = {
    disable: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3.5 8h9" stroke-linecap="round"/></svg>',
    enable: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/></svg>',
  };

  function renderList() {
    const q = $('#mcp-search-input').value.trim().toLowerCase();
    const list = $('#mcp-list');
    const filtered = sortServers(
      mcpState.servers.filter((s) => {
        if (filterMode === 'enabled' && !s.enabled) return false;
        if (filterMode === 'disabled' && s.enabled) return false;
        if (filterMode === 'global' && s.scope !== 'global') return false;
        if (filterMode === 'plugin' && s.scope !== 'plugin') return false;
        if (!q) return true;
        return (
          s.id.toLowerCase().includes(q) ||
          (s.pluginName || '').toLowerCase().includes(q) ||
          (s.toolNames || []).some((t) => t.toLowerCase().includes(q))
        );
      })
    );

    const secLabel = $('#mcp-section-label');
    if (secLabel) {
      const sortText = MCP_SORT_LABELS[sortMode] || 'Most tools first';
      const filterText = MCP_FILTER_LABELS[filterMode] || '';
      secLabel.textContent = filterText
        ? `${sortText} · ${filterText} (${filtered.length})`
        : `${sortText} · ${filtered.length}`;
    }

    if (!filtered.length) {
      list.innerHTML = '<div class="status-line">No MCP servers match your filter.</div>';
      return;
    }

    list.innerHTML = filtered
      .map((s, idx) => {
        const matchedTools = q
          ? (s.toolNames || []).filter((t) => t.toLowerCase().includes(q)).slice(0, 3)
          : [];
        const subText = matchedTools.length
          ? `Matches: ${matchedTools.join(', ')}`
          : `${s.toolCount} ${s.toolCount === 1 ? 'tool' : 'tools'} · ~${fmtTok(s.totalTokens)} tok${s.hasInstructions ? ' · instructions' : ''}`;
        const stat = sortMode === 'tokens'
          ? `${fmtTok(s.totalTokens)} tok`
          : `${s.toolCount} tools`;
        const tip = `${s.toolCount} tools · ~${fmtTok(s.totalTokens)} deferred tokens${s.instructionsTokens ? ` (${fmtTok(s.instructionsTokens)} instructions)` : ''}`;

        const metaParts = [scopeLabel(s), `${s.toolCount} ${s.toolCount === 1 ? 'tool' : 'tools'}`, `~${fmtTok(s.totalTokens)} tok`];
        if (!s.enabled) metaParts.push('disabled');
        const desc = matchedTools.length
          ? `Matches: ${matchedTools.join(', ')}`
          : s.hasInstructions
            ? `MCP server with instructions · ${s.transport}`
            : `MCP server · ${s.transport}`;

        return `
          <div class="skill-row ${s.enabled ? '' : 'disabled'}" data-idx="${idx}" role="button" tabindex="0" title="${esc(tip)}">
            <div class="skill-square" aria-hidden="true">${ICONS[s.scope] || ICONS.global}</div>
            <div class="skill-row-main">
              <div class="skill-row-head">
                <span class="skill-row-name">${esc(s.id)}</span>
              </div>
              <div class="skill-row-sub">${esc(desc)}</div>
              <div class="skill-row-meta num">${esc(metaParts.join(' · '))}</div>
            </div>
            ${!s.readonly
              ? `<button type="button" class="row-hover-act row-toggle-btn" data-tip="${s.enabled ? 'Disable' : 'Enable'} ${esc(s.id)}" aria-label="${s.enabled ? 'Disable' : 'Enable'} ${esc(s.id)}" data-id="${esc(s.id)}" data-enable="${!s.enabled}">${s.enabled ? MCP_QUICK_ICONS.disable : MCP_QUICK_ICONS.enable}</button>`
              : ''}
          </div>
        `;
      })
      .join('');

    list.querySelectorAll('.skill-row').forEach((row) => {
      const s = filtered[Number(row.dataset.idx)];
      row.addEventListener('click', (e) => {
        if (e.target.closest('.row-toggle-btn')) return;
        openDetail(s);
      });
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          if (e.target.closest('.row-toggle-btn')) return;
          e.preventDefault();
          openDetail(s);
        }
      });
    });

    list.querySelectorAll('.row-toggle-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        btn.disabled = true;
        try {
          await api('/api/mcp/toggle', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: btn.dataset.id,
              enable: btn.dataset.enable === 'true',
            }),
          });
          await loadMcp();
          window.agyContextBridge?.refreshContext?.();
        } catch (err) {
          alert(err.message);
          btn.disabled = false;
        }
      });
    });
  }

  function renderDetailTools() {
    const container = $('#mcp-tools-container');
    if (!currentDetail) return;
    const q = $('#mcp-tool-filter').value.trim().toLowerCase();
    const tools = (currentDetail.tools || []).filter((t) =>
      !q || t.name.toLowerCase().includes(q) || (t.description || '').toLowerCase().includes(q)
    );
    if (!tools.length) {
      container.innerHTML = '<div class="status-line">No tools match your filter.</div>';
      return;
    }
    container.innerHTML = tools
      .map((t) => `
        <div class="mcp-tool-row" data-uri="${esc(t.fileUri)}" role="button" tabindex="0" title="Open tool schema JSON">
          <div class="mcp-tool-main">
            <div class="mcp-tool-name">${esc(t.name)}</div>
            ${t.description ? `<div class="mcp-tool-desc">${esc(t.description)}</div>` : ''}
          </div>
          <span class="mcp-tool-tok num">${fmtTok(t.tokens)} tok</span>
        </div>
      `)
      .join('');

    container.querySelectorAll('.mcp-tool-row').forEach((row) => {
      row.addEventListener('click', () => openFile(row.dataset.uri));
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openFile(row.dataset.uri);
        }
      });
    });
  }

  $('#mcp-tool-filter').addEventListener('input', () => renderDetailTools());

  async function openDetail(s) {
    currentDetail = { server: s, tools: [], instructions: '' };
    showDetail();

    $('#mcp-detail-icon').innerHTML = ICONS[s.scope] || ICONS.global;
    $('#mcp-detail-title').textContent = s.id;
    $('#mcp-detail-sub').textContent = `${scopeLabel(s)} · ${s.transport} · ${s.enabled ? 'Active' : 'Disabled'}`;
    $('#mcp-stat-tools').textContent = String(s.toolCount);
    $('#mcp-stat-tokens').textContent = `~${fmtTok(s.totalTokens)}`;
    $('#mcp-stat-tokens-sub').textContent = s.instructionsTokens
      ? `incl. ${fmtTok(s.instructionsTokens)} instructions`
      : 'deferred schema tokens';

    const primaryBtn = $('#mcp-detail-primary-btn');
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
          await api('/api/mcp/toggle', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: s.id, enable: !s.enabled }),
          });
          await loadMcp();
          window.agyContextBridge?.refreshContext?.();
          const updated = mcpState.servers.find((x) => x.id === s.id);
          if (updated) openDetail(updated);
          else showList();
        } catch (err) {
          alert(err.message);
          primaryBtn.disabled = false;
        }
      };
    }

    $('#mcp-tool-filter').value = '';
    $('#mcp-tools-container').innerHTML = '<div class="status-line">Loading tools...</div>';
    $('#mcp-tab-inst').hidden = true;
    $('#mcp-detail-open-btn').hidden = true;

    try {
      const detail = await api(`/api/mcp/detail?id=${encodeURIComponent(s.id)}`);
      if (currentDetail?.server?.id !== s.id) return;
      currentDetail = detail;

      $('#mcp-tab-tools').textContent = `Tools (${detail.tools.length})`;
      renderDetailTools();

      if (detail.instructions) {
        $('#mcp-tab-inst').hidden = false;
        $('#mcp-inst-code').textContent = detail.instructions;
      }

      const openBtn = $('#mcp-detail-open-btn');
      if (detail.instructionsUri) {
        openBtn.hidden = false;
        $('#mcp-detail-open-label').textContent = 'Open instructions.md';
        openBtn.onclick = () => openFile(detail.instructionsUri);
      } else if (detail.configUri) {
        openBtn.hidden = false;
        $('#mcp-detail-open-label').textContent = 'Open mcp_config.json';
        openBtn.onclick = () => openFile(detail.configUri);
      }
    } catch (err) {
      $('#mcp-tools-container').innerHTML = `<div class="status-line">Failed to load tools: ${esc(err.message)}</div>`;
    }
  }

  async function loadMcp() {
    try {
      const data = await api('/api/mcp/list');
      mcpState = data;
      const tabCount = document.getElementById('main-tab-mcp-count');
      if (tabCount) {
        tabCount.textContent = String(data.totals.active);
        tabCount.title = `${data.totals.active}/${data.totals.total} active · ${data.totals.tools} tools · ~${fmtTok(data.totals.tokens)} tok`;
      }
      renderList();
    } catch (err) {
      $('#mcp-list').innerHTML = `<div class="status-line">Failed to load MCP servers: ${esc(err.message)}</div>`;
    }
  }

  loadMcp();
})();
