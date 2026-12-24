import {
  fetchDashboardData,
  fetchFileContent,
  mergePullRequest
} from './github.js';
import {
  loadToken,
  saveToken,
  clearToken,
  loadTheme,
  saveTheme,
  loadCachedData,
  saveCachedData,
  clearCachedData,
  loadLocalState,
  saveLocalState,
  loadGistId,
  saveGistId,
  syncFromGist,
  pushToGist,
  normalizeState
} from './sync.js';
import {
  NOTE_TAGS,
  TAG_MAP,
  escapeHtml,
  getNoteEntries,
  hasNoteContent,
  hasPromptEntry,
  getNoteSearchBlob,
  copyTextReliable,
  relativeTime,
  classifyPR,
  buildLinkedPrMap,
  detectSpecs,
  renderMarkdown,
  buildQueueMarkdown
} from './logic.js';

// Application runtime state
const runtime = {
  token: loadToken(),
  theme: loadTheme(),
  ghData: loadCachedData(),
  userState: loadLocalState(),
  gistId: loadGistId(),
  syncMode: 'idle', // idle | syncing | gist | local | error
  syncDetail: '',
  isLoading: false,
  activeTab: 'tarmac',
  filters: {
    prs: 'all',      // all | ready | review | problem | noted
    issues: 'all',   // all | unlinked | linked | noted
    specs: 'pending',// pending | building | all | done
    notes: 'all',    // all | prompts | <tagId>
    repo: 'all',
    search: ''
  },
  specContentCache: new Map(),
  saveTimer: null,
  sheetContext: null
};

// DOM References
const elMain = document.getElementById('main-content');
const elSyncPill = document.getElementById('sync-pill');
const elBtnRefresh = document.getElementById('btn-refresh');
const elBtnSettings = document.getElementById('btn-settings');
const elNavItems = [...document.querySelectorAll('.nav-item')];
const elBackdrop = document.getElementById('sheet-backdrop');
const elSheetEyebrow = document.getElementById('sheet-eyebrow');
const elSheetTitle = document.getElementById('sheet-title');
const elSheetBody = document.getElementById('sheet-body');
const elSheetClose = document.getElementById('sheet-close');
const elToast = document.getElementById('toast');

let toastTimer = null;
function showToast(msg) {
  elToast.textContent = msg;
  elToast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    elToast.hidden = true;
  }, 2600);
}

function flashCopiedButton(btn, defaultHtml) {
  if (!btn) return;
  const orig = defaultHtml || btn.innerHTML;
  btn.classList.add('is-copied');
  btn.textContent = '✓ คัดลอกแล้ว';
  clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(() => {
    btn.classList.remove('is-copied');
    btn.innerHTML = orig;
  }, 1400);
}

function makeFieldId() {
  return `f_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function applyTheme(theme) {
  runtime.theme = theme;
  saveTheme(theme);
  if (theme === 'system') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', theme);
  }
}

function updateSyncPill() {
  elSyncPill.classList.remove('is-ok', 'is-warn', 'is-err');
  if (!runtime.token) {
    elSyncPill.textContent = 'ยังไม่เชื่อมต่อ GitHub';
    return;
  }
  if (runtime.isLoading) {
    elSyncPill.textContent = 'กำลังดึงข้อมูล GitHub...';
    elSyncPill.classList.add('is-warn');
    return;
  }
  if (runtime.syncMode === 'syncing') {
    elSyncPill.textContent = 'กำลังซิงก์โน้ต...';
    elSyncPill.classList.add('is-warn');
    return;
  }
  const timeText = runtime.ghData?.fetchedAt ? `อัปเดต ${relativeTime(runtime.ghData.fetchedAt)}` : 'เชื่อมต่อแล้ว';
  if (runtime.syncMode === 'gist') {
    elSyncPill.textContent = `Gist ซิงก์แล้ว · ${timeText}`;
    elSyncPill.classList.add('is-ok');
  } else if (runtime.syncMode === 'local') {
    elSyncPill.textContent = `เฉพาะเครื่องนี้ · ${timeText}`;
    elSyncPill.classList.add('is-warn');
  } else if (runtime.syncMode === 'error') {
    elSyncPill.textContent = runtime.syncDetail || 'ซิงก์มีปัญหา';
    elSyncPill.classList.add('is-err');
  } else {
    elSyncPill.textContent = timeText;
  }
}

function commitUserState(mutator) {
  mutator(runtime.userState);
  runtime.userState.updatedAt = new Date().toISOString();
  runtime.userState = saveLocalState(runtime.userState);

  if (runtime.token) {
    runtime.syncMode = 'syncing';
    updateSyncPill();
    clearTimeout(runtime.saveTimer);
    runtime.saveTimer = setTimeout(async () => {
      const res = await pushToGist(runtime.token, runtime.userState, runtime.gistId);
      runtime.gistId = res.gistId || runtime.gistId;
      runtime.syncMode = res.mode;
      runtime.syncDetail = res.error || '';
      updateSyncPill();
    }, 900);
  }
}

// Compute derived view model from cached GitHub data + user state
function getViewModel() {
  const hiddenSet = new Set(runtime.userState.settings.hiddenRepos || []);
  const includeArchived = Boolean(runtime.userState.settings.includeArchived);
  const allRepos = runtime.ghData?.repos || [];
  const visibleRepos = allRepos.filter((r) => {
    if (!includeArchived && r.isArchived) return false;
    if (hiddenSet.has(r.nameWithOwner)) return false;
    return true;
  });

  const prs = [];
  const issues = [];

  for (const repo of visibleRepos) {
    for (const pr of repo.pullRequests?.nodes || []) {
      const key = `pr:${repo.nameWithOwner}#${pr.number}`;
      const override = runtime.userState.prOverrides[key] || 'auto';
      const status = classifyPR(pr, override);
      prs.push({
        ...pr,
        kind: 'pr',
        kindLabel: 'PR',
        key,
        repoFull: repo.nameWithOwner,
        repoName: repo.name,
        isPrivate: repo.isPrivate,
        override,
        status
      });
    }

    for (const issue of repo.issues?.nodes || []) {
      const key = `issue:${repo.nameWithOwner}#${issue.number}`;
      issues.push({
        ...issue,
        kind: 'issue',
        kindLabel: 'Issue',
        key,
        repoFull: repo.nameWithOwner,
        repoName: repo.name,
        isPrivate: repo.isPrivate
      });
    }
  }

  prs.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
  issues.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));

  const linkedPrMap = buildLinkedPrMap(prs);
  for (const issue of issues) {
    issue.linkedPrs = linkedPrMap.get(issue.key.toLowerCase()) || [];
  }

  const specs = detectSpecs(visibleRepos, runtime.userState.settings, runtime.userState.specStatus);
  specs.sort((a, b) => {
    if (a.unbuiltRepo !== b.unbuiltRepo) return a.unbuiltRepo ? -1 : 1;
    return Date.parse(b.pushedAt || 0) - Date.parse(a.pushedAt || 0);
  });

  const itemByKey = new Map();
  for (const p of prs) itemByKey.set(p.key, p);
  for (const i of issues) itemByKey.set(i.key, i);
  for (const s of specs) {
    itemByKey.set(s.key, {
      ...s,
      kind: 'spec',
      kindLabel: 'Spec',
      title: s.path
    });
  }

  const pinnedItems = (runtime.userState.pinned || [])
    .map((k) => itemByKey.get(k))
    .filter(Boolean);

  const attachedNotesCount = Object.values(runtime.userState.notes || {}).filter(hasNoteContent).length;
  const totalNotesCount = attachedNotesCount + (runtime.userState.standaloneNotes?.length || 0);

  return {
    allRepos,
    visibleRepos,
    prs,
    issues,
    specs,
    itemByKey,
    pinnedItems,
    totalNotesCount
  };
}

function updateNavBadges(vm) {
  const readyCount = vm.prs.filter((p) => p.status.isReadyToMerge).length;
  const pendingSpecs = vm.specs.filter((s) => s.status !== 'done').length;

  const counts = {
    tarmac: vm.pinnedItems.length || readyCount,
    prs: vm.prs.length,
    issues: vm.issues.length,
    specs: pendingSpecs,
    notes: vm.totalNotesCount
  };

  for (const [tab, count] of Object.entries(counts)) {
    const badge = document.querySelector(`[data-badge="${tab}"]`);
    if (!badge) continue;
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.hidden = count === 0;
  }
}

// Reusable UI snippets
const COPY_ICON_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;

function renderNoteEntriesPreview(note, sourceType, sourceId, maxShown = 3) {
  if (!hasNoteContent(note)) return '';
  const tag = note.tag ? TAG_MAP[note.tag] : null;
  const entries = getNoteEntries(note);

  const tagHtml = tag && tag.id
    ? `<div class="note-preview-tags"><span class="badge badge-${tag.tone}">${escapeHtml(tag.label)}</span></div>`
    : '';

  const shown = entries.slice(0, maxShown);
  const moreCount = Math.max(0, entries.length - shown.length);

  const rowsHtml = shown.map((entry) => {
    const isPrompt = entry.kind === 'prompt';
    const labelText = entry.label || (isPrompt ? 'พรอมท์เปิดงาน' : 'โน้ต');
    const canCopy = Boolean(entry.text && entry.text.trim());
    return `
      <div class="note-preview-row ${isPrompt ? 'is-prompt' : ''}">
        <div class="note-preview-main">
          <div class="note-preview-head">
            <span class="note-kind-pill ${isPrompt ? 'is-prompt' : ''}">${escapeHtml(labelText)}</span>
          </div>
          ${canCopy ? `<span class="note-preview-text">${escapeHtml(entry.text.trim())}</span>` : ''}
        </div>
        ${canCopy ? `
          <button
            class="copy-chip-btn"
            type="button"
            data-stop-open="1"
            data-action="copy-saved-entry"
            data-source="${escapeHtml(sourceType)}"
            data-source-id="${escapeHtml(sourceId)}"
            data-entry-id="${escapeHtml(entry.id)}"
            aria-label="คัดลอก ${escapeHtml(labelText)}"
          >${COPY_ICON_SVG}<span>คัดลอก</span></button>
        ` : ''}
      </div>
    `;
  }).join('');

  const moreHtml = moreCount > 0
    ? `<div class="note-more-hint">+ อีก ${moreCount} ช่องโน้ต (แตะเพื่อดูทั้งหมด)</div>`
    : '';

  return `<div class="note-preview-list">${tagHtml}${rowsHtml}${moreHtml}</div>`;
}

function renderLockIcon(isPrivate) {
  if (!isPrivate) return '';
  return `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" aria-label="Private"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;
}

function renderPrCard(pr) {
  const s = pr.status;
  const isPinned = runtime.userState.pinned.includes(pr.key);
  const reviewTone = s.reviewState === 'reviewed' ? 'ok' : s.reviewState === 'changes' ? 'danger' : 'accent';
  const mergeTone =
    s.mergeState === 'clean' ? 'ok'
      : s.mergeState === 'conflict' || s.mergeState === 'ci-fail' ? 'danger'
        : s.mergeState === 'draft' ? 'muted'
          : 'info';

  const cardClass = s.isReadyToMerge
    ? 'is-ready'
    : s.hasProblem
      ? 'is-problem'
      : '';

  return `
    <article class="item-card ${cardClass} ${isPinned ? 'is-pinned' : ''}" data-open-key="${escapeHtml(pr.key)}">
      <div class="card-meta">
        <span class="repo-tag">
          ${renderLockIcon(pr.isPrivate)}
          <span>${escapeHtml(pr.repoName)}</span>
          <span class="repo-num">#${pr.number}</span>
        </span>
        <span class="time-text">${escapeHtml(relativeTime(pr.updatedAt))}</span>
      </div>
      <h3 class="card-title">${escapeHtml(pr.title)}</h3>
      <div class="card-sub">${escapeHtml(pr.headRefName)} → ${escapeHtml(pr.baseRefName)} · +${pr.additions} -${pr.deletions} (${pr.changedFiles} ไฟล์)</div>
      <div class="badge-row">
        <span class="badge badge-${reviewTone}">${escapeHtml(s.reviewLabel)}</span>
        <span class="badge badge-${mergeTone}">${escapeHtml(s.mergeLabel)}</span>
        ${s.unresolvedThreads > 0 ? `<span class="badge badge-danger">${s.unresolvedThreads} เธรดยังไม่ปิด</span>` : ''}
        ${pr.comments?.totalCount > 0 ? `<span class="badge badge-muted">${pr.comments.totalCount} คอมเมนต์</span>` : ''}
      </div>
      ${renderNoteEntriesPreview(runtime.userState.notes[pr.key], 'item', pr.key, 2)}
      <div class="card-actions" data-stop-open="1">
        <button class="mini-btn ${s.reviewState === 'reviewed' ? 'is-ok' : ''}" type="button" data-action="toggle-review" data-key="${escapeHtml(pr.key)}">
          ${s.reviewState === 'reviewed' ? '✓ รีวิวแล้ว' : 'ติ๊กรีวิวแล้ว'}
        </button>
        <button class="mini-btn ${isPinned ? 'is-active' : ''}" type="button" data-action="toggle-pin" data-key="${escapeHtml(pr.key)}">
          ${isPinned ? 'ปักหมุดแล้ว' : 'ปักหมุด'}
        </button>
        <a class="mini-btn mini-btn-link" href="${escapeHtml(pr.url)}" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
      </div>
    </article>
  `;
}

function renderIssueCard(issue) {
  const isPinned = runtime.userState.pinned.includes(issue.key);
  const linkedCount = issue.linkedPrs.length;
  const labelsHtml = (issue.labels?.nodes || [])
    .slice(0, 4)
    .map((lb) => `<span class="gh-label"><span class="gh-label-dot" style="background:#${escapeHtml(lb.color || '888')}"></span>${escapeHtml(lb.name)}</span>`)
    .join('');

  return `
    <article class="item-card ${isPinned ? 'is-pinned' : ''}" data-open-key="${escapeHtml(issue.key)}">
      <div class="card-meta">
        <span class="repo-tag">
          ${renderLockIcon(issue.isPrivate)}
          <span>${escapeHtml(issue.repoName)}</span>
          <span class="repo-num">#${issue.number}</span>
        </span>
        <span class="time-text">${escapeHtml(relativeTime(issue.updatedAt))}</span>
      </div>
      <h3 class="card-title">${escapeHtml(issue.title)}</h3>
      <div class="badge-row">
        ${linkedCount > 0
          ? `<span class="badge badge-info">มี PR ผูกอยู่ (${linkedCount})</span>`
          : `<span class="badge badge-accent">ยังไม่มี PR · รอคิว</span>`}
        ${issue.comments?.totalCount > 0 ? `<span class="badge badge-muted">${issue.comments.totalCount} คอมเมนต์</span>` : ''}
        ${labelsHtml}
      </div>
      ${renderNoteEntriesPreview(runtime.userState.notes[issue.key], 'item', issue.key, 2)}
      <div class="card-actions" data-stop-open="1">
        <button class="mini-btn ${isPinned ? 'is-active' : ''}" type="button" data-action="toggle-pin" data-key="${escapeHtml(issue.key)}">
          ${isPinned ? 'ปักหมุดแล้ว' : 'ปักหมุด'}
        </button>
        <button class="mini-btn" type="button" data-action="open-note" data-key="${escapeHtml(issue.key)}">โน้ต / พรอมท์</button>
        <a class="mini-btn mini-btn-link" href="${escapeHtml(issue.url)}" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
      </div>
    </article>
  `;
}

function renderSpecCard(spec) {
  const isPinned = runtime.userState.pinned.includes(spec.key);
  const statusMap = {
    pending: { label: 'ยังไม่เริ่มสร้าง', tone: 'accent' },
    building: { label: 'กำลังทำ', tone: 'info' },
    done: { label: 'ทำเสร็จแล้ว', tone: 'ok' }
  };
  const st = statusMap[spec.status] || statusMap.pending;

  return `
    <article class="item-card ${isPinned ? 'is-pinned' : ''}" data-open-key="${escapeHtml(spec.key)}">
      <div class="card-meta">
        <span class="repo-tag">
          ${renderLockIcon(spec.isPrivate)}
          <span>${escapeHtml(spec.repoName)}</span>
        </span>
        <span class="time-text">${escapeHtml(relativeTime(spec.pushedAt))}</span>
      </div>
      <h3 class="card-title">${escapeHtml(spec.path)}</h3>
      <div class="badge-row">
        <span class="badge badge-${st.tone}">${escapeHtml(st.label)}</span>
        ${spec.unbuiltRepo ? `<span class="badge badge-danger">รีโปนี้ยังไม่มีโค้ดหลัก</span>` : ''}
      </div>
      ${renderNoteEntriesPreview(runtime.userState.notes[spec.key], 'item', spec.key, 2)}
      <div class="card-actions" data-stop-open="1">
        <button class="mini-btn" type="button" data-action="cycle-spec" data-key="${escapeHtml(spec.key)}">เปลี่ยนสถานะ</button>
        <button class="mini-btn ${isPinned ? 'is-active' : ''}" type="button" data-action="toggle-pin" data-key="${escapeHtml(spec.key)}">
          ${isPinned ? 'ปักหมุดแล้ว' : 'ปักหมุด'}
        </button>
        <a class="mini-btn mini-btn-link" href="${escapeHtml(spec.url)}" target="_blank" rel="noopener noreferrer">เปิดไฟล์ ↗</a>
      </div>
    </article>
  `;
}

function renderRepoToolbar(vm, chipsHtml, searchPlaceholder, extraHtml = '') {
  const repoOptions = [
    `<option value="all">ทุกรีโป (${vm.visibleRepos.length})</option>`,
    ...vm.visibleRepos.map(
      (r) => `<option value="${escapeHtml(r.nameWithOwner)}" ${runtime.filters.repo === r.nameWithOwner ? 'selected' : ''}>${escapeHtml(r.name)}</option>`
    )
  ].join('');

  return `
    <div class="toolbar">
      <div class="toolbar-row">
        <input class="search-input" type="search" data-filter-search placeholder="${escapeHtml(searchPlaceholder)}" value="${escapeHtml(runtime.filters.search)}" />
        <select class="select-input" data-filter-repo aria-label="กรองตามรีโป">${repoOptions}</select>
      </div>
      <div class="chip-row">${chipsHtml}${extraHtml}</div>
    </div>
  `;
}

// Views
function renderOnboarding() {
  return `
    <section class="setup-card">
      <h1>ยินดีต้อนรับสู่ Tarmac</h1>
      <p>บอร์ดติดตามคิวงาน GitHub แบบ Zero-Backend สำหรับมือถือและไอแพด — เห็นครบทั้ง PR ค้าง, สถานะรีวิว/พร้อม Merge, Issues, ไฟล์สเปคค้าง และโน้ตส่วนตัวที่ซิงก์ข้ามเครื่องด้วย Private Gist</p>
      <ol class="setup-steps">
        <li>เปิดหน้า <a href="https://github.com/settings/tokens/new?description=Tarmac%20Dashboard&scopes=repo,gist" target="_blank" rel="noopener noreferrer">สร้าง Classic Token บน GitHub ↗</a></li>
        <li>ติ๊กสิทธิ์ <code>repo</code> (อ่านรีโป public + private) และ <code>gist</code> (ซิงก์โน้ตส่วนตัวข้ามมือถือ/ไอแพด)</li>
        <li>คัดลอก Token มาวางด้านล่าง — Token จะถูกเก็บไว้เฉพาะในเบราว์เซอร์เครื่องนี้เท่านั้น</li>
      </ol>
      <div class="field">
        <label class="field-label" for="onboard-token">GitHub Personal Access Token</label>
        <input id="onboard-token" class="text-input" type="password" placeholder="ghp_xxxxxxxxxxxxxxxxxxxx" autocomplete="off" />
      </div>
      <div class="btn-row">
        <button id="btn-onboard-connect" class="btn btn-primary" type="button">เชื่อมต่อและโหลดบอร์ด</button>
      </div>
    </section>
  `;
}

function renderTarmacTab(vm) {
  const readyPrs = vm.prs.filter((p) => p.status.isReadyToMerge);
  const reviewPrs = vm.prs.filter((p) => p.status.bucket === 'review');
  const problemPrs = vm.prs.filter((p) => p.status.hasProblem);
  const unlinkedIssues = vm.issues.filter((i) => i.linkedPrs.length === 0);
  const pendingSpecs = vm.specs.filter((s) => s.status !== 'done');
  const rateLimit = runtime.ghData?.rateLimit;

  const pinnedHtml = vm.pinnedItems.length
    ? `<div class="card-list is-grid">${vm.pinnedItems.map((item) => {
        if (item.kind === 'pr') return renderPrCard(item);
        if (item.kind === 'issue') return renderIssueCard(item);
        return renderSpecCard(item);
      }).join('')}</div>`
    : `<div class="empty-box">
         <h3>ยังไม่มีงานในคิวปักหมุด</h3>
         <p>กดปุ่ม <strong>ปักหมุด</strong> ที่ PR, Issue หรือ Spec ที่อยากระบายออกเป็นคิวแรกตอนเรทลิมิตปลดล็อก งานจะมารวมอยู่ตรงนี้</p>
       </div>`;

  const attentionPrs = [...problemPrs, ...readyPrs, ...reviewPrs].slice(0, 6);

  return `
    <div class="kpi-grid">
      <button class="kpi-card" type="button" data-jump-tab="prs" data-jump-filter="ready">
        <span class="kpi-num is-ok">${readyPrs.length}</span>
        <span class="kpi-label">PR พร้อม Merge</span>
        <span class="kpi-sub">รีวิวแล้ว · ไม่ชน</span>
      </button>
      <button class="kpi-card" type="button" data-jump-tab="prs" data-jump-filter="review">
        <span class="kpi-num is-accent">${reviewPrs.length}</span>
        <span class="kpi-label">PR รอรีวิว</span>
        <span class="kpi-sub">ทั้งหมด ${vm.prs.length} PR เปิดอยู่</span>
      </button>
      <button class="kpi-card" type="button" data-jump-tab="issues" data-jump-filter="unlinked">
        <span class="kpi-num is-info">${unlinkedIssues.length}</span>
        <span class="kpi-label">Issue รอคิว</span>
        <span class="kpi-sub">เปิดทั้งหมด ${vm.issues.length} รายการ</span>
      </button>
      <button class="kpi-card" type="button" data-jump-tab="specs" data-jump-filter="pending">
        <span class="kpi-num">${pendingSpecs.length}</span>
        <span class="kpi-label">สเปคค้างในรีโป</span>
        <span class="kpi-sub">${vm.specs.filter((s) => s.unbuiltRepo && s.status !== 'done').length} รีโปยังไม่สร้างโค้ด</span>
      </button>
    </div>

    <div class="section-head">
      <h2 class="section-title">Next Up · ปักหมุดรอระบายคิว <span class="count-pill">${vm.pinnedItems.length}</span></h2>
      ${vm.pinnedItems.length > 0 ? `<button class="btn btn-sm" type="button" data-action="copy-queue">คัดลอกคิว</button>` : ''}
    </div>
    ${pinnedHtml}

    <div class="section-head">
      <h2 class="section-title">PR ค้างล่าสุด <span class="count-pill">${vm.prs.length}</span></h2>
      ${vm.prs.length > 0 ? `<button class="btn btn-sm" type="button" data-jump-tab="prs" data-jump-filter="all">ดูทั้งหมด</button>` : ''}
    </div>
    ${attentionPrs.length
      ? `<div class="card-list is-grid">${attentionPrs.map(renderPrCard).join('')}</div>`
      : `<div class="empty-box"><h3>ไม่มี PR ค้างเลย</h3><p>รันเวย์โล่งสนิท ไม่มี Pull Request ที่เปิดค้างอยู่ในรีโปที่ติดตาม</p></div>`}

    ${pendingSpecs.length > 0 ? `
      <div class="section-head">
        <h2 class="section-title">สเปคที่ยังไม่เริ่มสร้าง <span class="count-pill">${pendingSpecs.length}</span></h2>
        <button class="btn btn-sm" type="button" data-jump-tab="specs" data-jump-filter="pending">ดูทั้งหมด</button>
      </div>
      <div class="card-list is-grid">${pendingSpecs.slice(0, 4).map(renderSpecCard).join('')}</div>
    ` : ''}

    ${rateLimit ? `
      <div class="section-head" style="margin-top: 24px">
        <span class="field-hint">GitHub GraphQL โควต้าเหลือ ${rateLimit.remaining.toLocaleString()} / ${rateLimit.limit.toLocaleString()} · ติดตาม ${vm.visibleRepos.length} รีโป</span>
      </div>
    ` : ''}
  `;
}

function renderPrsTab(vm) {
  const search = runtime.filters.search.trim().toLowerCase();
  const repoFilter = runtime.filters.repo;

  const baseList = vm.prs.filter((pr) => {
    if (repoFilter !== 'all' && pr.repoFull !== repoFilter) return false;
    const noteBlob = getNoteSearchBlob(runtime.userState.notes[pr.key]);
    if (search && !`${pr.title} ${pr.repoName} ${pr.headRefName} #${pr.number} ${noteBlob}`.toLowerCase().includes(search)) return false;
    return true;
  });

  const counts = {
    all: baseList.length,
    ready: baseList.filter((p) => p.status.isReadyToMerge).length,
    review: baseList.filter((p) => p.status.bucket === 'review').length,
    problem: baseList.filter((p) => p.status.bucket === 'problem').length,
    noted: baseList.filter((p) => hasNoteContent(runtime.userState.notes[p.key])).length
  };

  const filtered = baseList.filter((p) => {
    const f = runtime.filters.prs;
    if (f === 'ready') return p.status.isReadyToMerge;
    if (f === 'review') return p.status.bucket === 'review';
    if (f === 'problem') return p.status.bucket === 'problem';
    if (f === 'noted') return hasNoteContent(runtime.userState.notes[p.key]);
    return true;
  });

  const chips = [
    ['all', 'ทั้งหมด'],
    ['ready', 'พร้อม Merge'],
    ['review', 'รอรีวิว'],
    ['problem', 'ติดปัญหา/Draft'],
    ['noted', 'มีโน้ต']
  ].map(([id, label]) => `
    <button class="chip ${runtime.filters.prs === id ? 'is-active' : ''}" type="button" data-filter-chip="prs" data-val="${id}">
      ${label} <span class="chip-count">${counts[id]}</span>
    </button>
  `).join('');

  return `
    ${renderRepoToolbar(vm, chips, 'ค้นหาชื่อ PR, branch, รีโป หรือโน้ต...')}
    ${filtered.length
      ? `<div class="card-list is-grid">${filtered.map(renderPrCard).join('')}</div>`
      : `<div class="empty-box"><h3>ไม่พบ PR ในหมวดนี้</h3><p>ลองเปลี่ยนตัวกรองหรือกดรีเฟรชเพื่อดึงข้อมูลล่าสุดจาก GitHub</p></div>`}
  `;
}

function renderIssuesTab(vm) {
  const search = runtime.filters.search.trim().toLowerCase();
  const repoFilter = runtime.filters.repo;

  const baseList = vm.issues.filter((i) => {
    if (repoFilter !== 'all' && i.repoFull !== repoFilter) return false;
    const noteBlob = getNoteSearchBlob(runtime.userState.notes[i.key]);
    if (search && !`${i.title} ${i.repoName} #${i.number} ${noteBlob}`.toLowerCase().includes(search)) return false;
    return true;
  });

  const counts = {
    all: baseList.length,
    unlinked: baseList.filter((i) => i.linkedPrs.length === 0).length,
    linked: baseList.filter((i) => i.linkedPrs.length > 0).length,
    noted: baseList.filter((i) => hasNoteContent(runtime.userState.notes[i.key])).length
  };

  const filtered = baseList.filter((i) => {
    const f = runtime.filters.issues;
    if (f === 'unlinked') return i.linkedPrs.length === 0;
    if (f === 'linked') return i.linkedPrs.length > 0;
    if (f === 'noted') return hasNoteContent(runtime.userState.notes[i.key]);
    return true;
  });

  const chips = [
    ['all', 'ทั้งหมด'],
    ['unlinked', 'ยังไม่มี PR'],
    ['linked', 'มี PR ทำอยู่'],
    ['noted', 'มีโน้ต']
  ].map(([id, label]) => `
    <button class="chip ${runtime.filters.issues === id ? 'is-active' : ''}" type="button" data-filter-chip="issues" data-val="${id}">
      ${label} <span class="chip-count">${counts[id]}</span>
    </button>
  `).join('');

  return `
    ${renderRepoToolbar(vm, chips, 'ค้นหาชื่อ Issue, รีโป หรือโน้ต...')}
    ${filtered.length
      ? `<div class="card-list is-grid">${filtered.map(renderIssueCard).join('')}</div>`
      : `<div class="empty-box"><h3>ไม่พบ Issue ในหมวดนี้</h3><p>Issue ที่เปิดอยู่ทั้งหมดจะแสดงตรงนี้พร้อมเช็กว่ามี PR ผูกอยู่หรือยัง</p></div>`}
  `;
}

function renderSpecsTab(vm) {
  const search = runtime.filters.search.trim().toLowerCase();
  const repoFilter = runtime.filters.repo;

  const baseList = vm.specs.filter((s) => {
    if (repoFilter !== 'all' && s.repoFull !== repoFilter) return false;
    const noteBlob = getNoteSearchBlob(runtime.userState.notes[s.key]);
    if (search && !`${s.path} ${s.repoName} ${noteBlob}`.toLowerCase().includes(search)) return false;
    return true;
  });

  const counts = {
    pending: baseList.filter((s) => s.status === 'pending').length,
    building: baseList.filter((s) => s.status === 'building').length,
    all: baseList.length,
    done: baseList.filter((s) => s.status === 'done').length
  };

  const filtered = baseList.filter((s) => {
    const f = runtime.filters.specs;
    if (f === 'pending') return s.status === 'pending';
    if (f === 'building') return s.status === 'building';
    if (f === 'done') return s.status === 'done';
    return true;
  });

  const chips = [
    ['pending', 'ยังไม่เริ่ม'],
    ['building', 'กำลังทำ'],
    ['all', 'ทั้งหมด'],
    ['done', 'เสร็จแล้ว']
  ].map(([id, label]) => `
    <button class="chip ${runtime.filters.specs === id ? 'is-active' : ''}" type="button" data-filter-chip="specs" data-val="${id}">
      ${label} <span class="chip-count">${counts[id]}</span>
    </button>
  `).join('');

  const docsToggleChip = `
    <button class="chip ${runtime.userState.settings.includeDocsFolder ? 'is-active' : ''}" type="button" data-action="toggle-docs-scan">
      ${runtime.userState.settings.includeDocsFolder ? '✓ รวม docs/' : '+ รวม docs/'}
    </button>
  `;

  return `
    ${renderRepoToolbar(vm, chips, 'ค้นหาไฟล์สเปค เช่น SPEC.md, ROADMAP...', docsToggleChip)}
    ${filtered.length
      ? `<div class="card-list is-grid">${filtered.map(renderSpecCard).join('')}</div>`
      : `<div class="empty-box"><h3>ไม่พบไฟล์สเปคในหมวดนี้</h3><p>ระบบสแกนไฟล์ <code>SPEC*.md</code>, <code>PLAN*.md</code>, <code>ROADMAP*.md</code>, <code>HANDOFF*.md</code> และโฟลเดอร์ <code>specs/</code> อัตโนมัติ (ปรับแพตเทิร์นเพิ่มได้ในตั้งค่า)</p></div>`}
  `;
}

function renderNotesTab(vm) {
  const tagFilter = runtime.filters.notes;
  const search = runtime.filters.search.trim().toLowerCase();

  const records = [];
  for (const [key, note] of Object.entries(runtime.userState.notes || {})) {
    if (!hasNoteContent(note)) continue;
    const item = vm.itemByKey.get(key);
    records.push({
      isStandalone: false,
      sourceType: 'item',
      sourceId: key,
      key,
      title: item ? item.title : key,
      subtitle: item ? `${item.kindLabel} · ${item.repoName}${item.number ? ` #${item.number}` : ''}` : 'รายการที่ปิดแล้วหรือซ่อนอยู่',
      note,
      tag: note.tag || '',
      hasPrompt: hasPromptEntry(note),
      searchBlob: getNoteSearchBlob(note),
      updatedAt: note.updatedAt || ''
    });
  }

  for (const sn of runtime.userState.standaloneNotes || []) {
    records.push({
      isStandalone: true,
      sourceType: 'standalone',
      sourceId: sn.id,
      id: sn.id,
      title: sn.title || 'โน้ตทั่วไป',
      subtitle: sn.repo ? `โน้ตอิสระ · ${sn.repo.split('/').pop()}` : 'โน้ตอิสระ',
      note: sn,
      tag: sn.tag || '',
      hasPrompt: hasPromptEntry(sn),
      searchBlob: getNoteSearchBlob(sn),
      updatedAt: sn.updatedAt || ''
    });
  }

  records.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));

  const filtered = records.filter((e) => {
    if (tagFilter === 'prompts' && !e.hasPrompt) return false;
    else if (tagFilter !== 'all' && tagFilter !== 'prompts' && e.tag !== tagFilter) return false;
    if (search && !`${e.title} ${e.subtitle} ${e.searchBlob}`.toLowerCase().includes(search)) return false;
    return true;
  });

  const promptCount = records.filter((e) => e.hasPrompt).length;

  const chips = [
    `<button class="chip ${tagFilter === 'all' ? 'is-active' : ''}" type="button" data-filter-chip="notes" data-val="all">ทั้งหมด <span class="chip-count">${records.length}</span></button>`,
    `<button class="chip ${tagFilter === 'prompts' ? 'is-active' : ''}" type="button" data-filter-chip="notes" data-val="prompts">พรอมท์เปิดงาน <span class="chip-count">${promptCount}</span></button>`,
    ...NOTE_TAGS.filter((t) => t.id).map((t) => {
      const cnt = records.filter((e) => e.tag === t.id).length;
      return `<button class="chip ${tagFilter === t.id ? 'is-active' : ''}" type="button" data-filter-chip="notes" data-val="${t.id}">${escapeHtml(t.label)} <span class="chip-count">${cnt}</span></button>`;
    })
  ].join('');

  return `
    <div class="toolbar">
      <div class="toolbar-row">
        <input class="search-input" type="search" data-filter-search placeholder="ค้นหาในโน้ตหรือพรอมท์..." value="${escapeHtml(runtime.filters.search)}" />
        <button class="btn btn-primary" type="button" data-action="new-standalone-note">+ โน้ตใหม่</button>
      </div>
      <div class="chip-row">${chips}</div>
    </div>
    ${filtered.length
      ? `<div class="card-list is-grid">${filtered.map((e) => `
            <article class="item-card" ${e.isStandalone ? `data-edit-standalone="${escapeHtml(e.id)}"` : `data-open-key="${escapeHtml(e.key)}"`}>
              <div class="card-meta">
                <span class="repo-tag">${escapeHtml(e.subtitle)}</span>
                <span class="time-text">${escapeHtml(relativeTime(e.updatedAt))}</span>
              </div>
              <h3 class="card-title">${escapeHtml(e.title)}</h3>
              ${renderNoteEntriesPreview(e.note, e.sourceType, e.sourceId, 5)}
            </article>
          `).join('')}</div>`
      : `<div class="empty-box"><h3>ยังไม่มีโน้ตในหมวดนี้</h3><p>แตะการ์ด PR, Issue หรือ Spec ใดก็ได้เพื่อแปะโน้ตหลายช่องหรือเก็บ <strong>พรอมท์เปิดงาน</strong> หรือกด <strong>+ โน้ตใหม่</strong> ด้านบน</p></div>`}
  `;
}

function renderMain() {
  updateSyncPill();
  if (!runtime.token) {
    elMain.innerHTML = renderOnboarding();
    return;
  }

  const vm = getViewModel();
  updateNavBadges(vm);

  if (!runtime.ghData && runtime.isLoading) {
    elMain.innerHTML = `<div class="empty-box"><h3>กำลังดึงข้อมูลจาก GitHub...</h3><p>กำลังสแกน PR, Issues และไฟล์สเปคจากรีโปทั้งหมดของคุณ</p></div>`;
    return;
  }

  let html = '';
  if (runtime.activeTab === 'tarmac') html = renderTarmacTab(vm);
  else if (runtime.activeTab === 'prs') html = renderPrsTab(vm);
  else if (runtime.activeTab === 'issues') html = renderIssuesTab(vm);
  else if (runtime.activeTab === 'specs') html = renderSpecsTab(vm);
  else if (runtime.activeTab === 'notes') html = renderNotesTab(vm);

  elMain.innerHTML = html;
}

// Bottom Sheet helpers
function openSheet(eyebrow, title, bodyHtml, context = null) {
  runtime.sheetContext = context;
  elSheetEyebrow.textContent = eyebrow;
  elSheetTitle.textContent = title;
  elSheetBody.innerHTML = bodyHtml;
  elBackdrop.hidden = false;
  document.body.classList.add('sheet-open');
}

function closeSheet() {
  elBackdrop.hidden = true;
  document.body.classList.remove('sheet-open');
  runtime.sheetContext = null;
}

// Multi-field note editor helpers
function renderFieldCardHtml(entry, idx, total) {
  const isPrompt = entry.kind === 'prompt';
  const placeholder = isPrompt
    ? 'วางพรอมท์เปิดงานที่เตรียมไว้ เช่น สั่งทำต่อจากสเปคหรือแก้จุดค้าง...'
    : 'จดโน้ต สิ่งที่ต้องเช็ก ลิงก์อ้างอิง หรือเหตุผลที่พักไว้...';
  const labelPlaceholder = isPrompt
    ? 'ชื่อพรอมท์ เช่น พรอมท์เปิดงาน'
    : `หัวข้อช่องที่ ${idx + 1} เช่น เช็กลิสต์, บั๊กที่เจอ`;

  return `
    <div class="note-field-card ${isPrompt ? 'is-prompt' : ''}" data-field-card data-field-id="${escapeHtml(entry.id)}" data-field-kind="${isPrompt ? 'prompt' : 'note'}">
      <div class="note-field-head">
        <input
          class="field-label-input"
          type="text"
          data-field-label
          placeholder="${escapeHtml(labelPlaceholder)}"
          value="${escapeHtml(entry.label || '')}"
        />
        <button
          class="field-kind-btn ${isPrompt ? 'is-prompt' : ''}"
          type="button"
          data-action="toggle-field-kind"
          title="สลับประเภทระหว่างโน้ตกับพรอมท์"
        >${isPrompt ? 'พรอมท์' : 'โน้ต'}</button>
        <button
          class="copy-chip-btn"
          type="button"
          data-action="copy-draft-field"
          aria-label="คัดลอกข้อความในช่องนี้"
        >${COPY_ICON_SVG}<span>คัดลอก</span></button>
        ${total > 1 ? `
          <button
            class="field-del-btn"
            type="button"
            data-action="remove-draft-field"
            aria-label="ลบช่องนี้"
            title="ลบช่องนี้"
          >×</button>
        ` : ''}
      </div>
      <textarea
        class="textarea note-field-textarea ${isPrompt ? 'is-prompt' : ''}"
        data-field-text
        placeholder="${escapeHtml(placeholder)}"
      >${escapeHtml(entry.text || '')}</textarea>
    </div>
  `;
}

function collectDraftEntriesFromDom() {
  const cards = [...elSheetBody.querySelectorAll('[data-field-card]')];
  const now = new Date().toISOString();
  return cards.map((card) => ({
    id: card.dataset.fieldId || makeFieldId(),
    kind: card.dataset.fieldKind === 'prompt' ? 'prompt' : 'note',
    label: (card.querySelector('[data-field-label]')?.value || '').trim(),
    text: card.querySelector('[data-field-text]')?.value || '',
    updatedAt: now
  }));
}

function rerenderDraftFields(entries, focusLast = false) {
  const container = elSheetBody.querySelector('#note-fields-container');
  if (!container) return;
  const list = entries.length > 0
    ? entries
    : [{ id: makeFieldId(), label: '', kind: 'note', text: '' }];
  container.innerHTML = list.map((e, i) => renderFieldCardHtml(e, i, list.length)).join('');
  if (focusLast) {
    const textareas = container.querySelectorAll('[data-field-text]');
    const last = textareas[textareas.length - 1];
    if (last) {
      last.focus();
      last.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

function renderMultiNoteFieldsBlock(entries, showSaveButtons, saveActionHtml) {
  const list = entries.length > 0
    ? entries
    : [{ id: makeFieldId(), label: '', kind: 'note', text: '' }];

  return `
    <div id="note-fields-container" class="note-fields-container">
      ${list.map((e, i) => renderFieldCardHtml(e, i, list.length)).join('')}
    </div>
    <div class="btn-row add-field-row">
      <button class="btn btn-sm" type="button" data-action="add-draft-field" data-kind="note">+ เพิ่มช่องโน้ต</button>
      <button class="btn btn-sm btn-prompt-add" type="button" data-action="add-draft-field" data-kind="prompt">+ เพิ่มพรอมท์เปิดงาน</button>
    </div>
    ${showSaveButtons ? `<div class="btn-row" style="margin-top:10px">${saveActionHtml}</div>` : ''}
  `;
}

function renderNoteEditorBlock(key) {
  const note = runtime.userState.notes[key] || { tag: '', entries: [] };
  const entries = getNoteEntries(note);
  const tagButtons = NOTE_TAGS.map((t) => `
    <button class="seg-btn ${note.tag === t.id ? 'is-active' : ''}" type="button" data-note-tag="${escapeHtml(t.id)}">
      ${escapeHtml(t.label)}
    </button>
  `).join('');

  const saveButtonsHtml = `
    <button class="btn btn-primary btn-sm" type="button" data-action="save-item-note" data-key="${escapeHtml(key)}">บันทึกโน้ต</button>
    ${hasNoteContent(note) ? `<button class="btn btn-danger btn-sm" type="button" data-action="clear-item-note" data-key="${escapeHtml(key)}">ล้างทั้งหมด</button>` : ''}
  `;

  return `
    <div class="sheet-section">
      <h3 class="sheet-section-title">Personal Notes & พรอมท์เปิดงาน</h3>
      <div class="field">
        <div class="seg-row" data-note-tag-group>${tagButtons}</div>
      </div>
      ${renderMultiNoteFieldsBlock(entries, true, saveButtonsHtml)}
    </div>
  `;
}

async function openItemSheet(key) {
  const vm = getViewModel();
  const item = vm.itemByKey.get(key);

  if (!item) {
    openSheet(
      'โน้ตจากรายการเดิม',
      key,
      `${renderNoteEditorBlock(key)}`,
      { type: 'orphan', key }
    );
    return;
  }

  const isPinned = runtime.userState.pinned.includes(key);

  if (item.kind === 'pr') {
    const s = item.status;
    const override = runtime.userState.prOverrides[key] || 'auto';
    const bodyHtml = `
      <div class="sheet-section">
        <div class="badge-row" style="margin-bottom:10px">
          <span class="badge badge-${s.reviewState === 'reviewed' ? 'ok' : s.reviewState === 'changes' ? 'danger' : 'accent'}">${escapeHtml(s.reviewLabel)}</span>
          <span class="badge badge-${s.mergeState === 'clean' ? 'ok' : s.mergeState === 'conflict' || s.mergeState === 'ci-fail' ? 'danger' : 'info'}">${escapeHtml(s.mergeLabel)}</span>
          <span class="badge badge-muted">+${item.additions} -${item.deletions} · ${item.changedFiles} ไฟล์</span>
        </div>
        <div class="card-sub" style="margin-bottom:12px">${escapeHtml(item.headRefName)} → ${escapeHtml(item.baseRefName)}</div>
        <div class="btn-row">
          <button class="btn btn-sm ${isPinned ? 'btn-primary' : ''}" type="button" data-action="toggle-pin" data-key="${escapeHtml(key)}">
            ${isPinned ? '✓ ปักหมุดในคิวแล้ว' : 'ปักหมุดเข้า Next Up'}
          </button>
          <a class="btn btn-sm" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">เปิดบน GitHub ↗</a>
          <button class="btn btn-sm" type="button" data-action="copy-item-context" data-key="${escapeHtml(key)}">คัดลอกบริบท</button>
        </div>
      </div>

      <div class="sheet-section">
        <h3 class="sheet-section-title">สถานะรีวิวของฉัน (สำหรับงานทำคนเดียว / AI PR)</h3>
        <div class="seg-row">
          ${[
            ['auto', 'ตาม GitHub'],
            ['reviewed', 'รีวิวแล้ว'],
            ['needs-fix', 'ต้องแก้'],
            ['pending', 'ยังไม่รีวิว']
          ].map(([val, label]) => `
            <button class="seg-btn ${override === val ? 'is-active' : ''}" type="button" data-action="set-pr-override" data-key="${escapeHtml(key)}" data-val="${val}">${label}</button>
          `).join('')}
        </div>
        ${s.canMerge ? `
          <div class="merge-box" id="merge-box">
            <p>PR นี้ไม่มี Conflict และ CI ไม่พัง — สามารถ Merge ตรงจาก Tarmac ได้เลย</p>
            <div class="btn-row">
              <select id="merge-method" class="select-input" style="height:36px;max-width:160px">
                <option value="squash">Squash & Merge</option>
                <option value="merge">Merge commit</option>
                <option value="rebase">Rebase & Merge</option>
              </select>
              <button class="btn btn-ok btn-sm" type="button" data-action="confirm-merge" data-key="${escapeHtml(key)}">ยืนยัน Merge PR</button>
            </div>
          </div>
        ` : ''}
      </div>

      ${renderNoteEditorBlock(key)}

      <div class="sheet-section">
        <h3 class="sheet-section-title">รายละเอียด PR</h3>
        <div class="md-box">${renderMarkdown(item.body)}</div>
      </div>
    `;
    openSheet(`PR · ${item.repoFull} #${item.number}`, item.title, bodyHtml, { type: 'pr', key });
    return;
  }

  if (item.kind === 'issue') {
    const linkedHtml = item.linkedPrs.length
      ? `<div class="sheet-section">
           <h3 class="sheet-section-title">PR ที่เชื่อมโยงอยู่ (${item.linkedPrs.length})</h3>
           <div class="btn-row">
             ${item.linkedPrs.map((p) => `<button class="btn btn-sm" type="button" data-open-key="${escapeHtml(p.key)}">${escapeHtml(p.repoName)} #${p.number} · ${escapeHtml(p.status.mergeLabel)}</button>`).join('')}
           </div>
         </div>`
      : '';

    const bodyHtml = `
      <div class="sheet-section">
        <div class="btn-row">
          <button class="btn btn-sm ${isPinned ? 'btn-primary' : ''}" type="button" data-action="toggle-pin" data-key="${escapeHtml(key)}">
            ${isPinned ? '✓ ปักหมุดในคิวแล้ว' : 'ปักหมุดเข้า Next Up'}
          </button>
          <a class="btn btn-sm" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">เปิดบน GitHub ↗</a>
          <button class="btn btn-sm" type="button" data-action="copy-item-context" data-key="${escapeHtml(key)}">คัดลอกบริบท</button>
        </div>
      </div>
      ${linkedHtml}
      ${renderNoteEditorBlock(key)}
      <div class="sheet-section">
        <h3 class="sheet-section-title">เนื้อหา Issue</h3>
        <div class="md-box">${renderMarkdown(item.body)}</div>
      </div>
    `;
    openSheet(`ISSUE · ${item.repoFull} #${item.number}`, item.title, bodyHtml, { type: 'issue', key });
    return;
  }

  if (item.kind === 'spec') {
    const status = runtime.userState.specStatus[key] || 'pending';
    const cachedMd = runtime.specContentCache.get(key);
    const bodyHtml = `
      <div class="sheet-section">
        <h3 class="sheet-section-title">สถานะการสร้าง</h3>
        <div class="seg-row" style="margin-bottom:12px">
          ${[
            ['pending', 'ยังไม่เริ่มสร้าง'],
            ['building', 'กำลังทำ'],
            ['done', 'ทำเสร็จแล้ว (ซ่อน)']
          ].map(([val, label]) => `
            <button class="seg-btn ${status === val ? 'is-active' : ''}" type="button" data-action="set-spec-status" data-key="${escapeHtml(key)}" data-val="${val}">${label}</button>
          `).join('')}
        </div>
        <div class="btn-row">
          <button class="btn btn-sm ${isPinned ? 'btn-primary' : ''}" type="button" data-action="toggle-pin" data-key="${escapeHtml(key)}">
            ${isPinned ? '✓ ปักหมุดในคิวแล้ว' : 'ปักหมุดเข้า Next Up'}
          </button>
          <a class="btn btn-sm" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">เปิดไฟล์บน GitHub ↗</a>
          <button class="btn btn-sm" type="button" data-action="copy-item-context" data-key="${escapeHtml(key)}">คัดลอกบริบท</button>
        </div>
      </div>
      ${renderNoteEditorBlock(key)}
      <div class="sheet-section">
        <h3 class="sheet-section-title">พรีวิวเนื้อหาสเปค</h3>
        <div id="spec-md-preview" class="md-box">${cachedMd !== undefined ? renderMarkdown(cachedMd) : '<p style="color:var(--text-3)">กำลังโหลดเนื้อหาไฟล์จาก GitHub...</p>'}</div>
      </div>
    `;
    openSheet(`SPEC · ${item.repoFull}`, item.path, bodyHtml, { type: 'spec', key });

    if (cachedMd === undefined && runtime.token) {
      try {
        const text = await fetchFileContent(runtime.token, item.repoFull, item.path);
        runtime.specContentCache.set(key, text);
        const box = document.getElementById('spec-md-preview');
        if (box && runtime.sheetContext?.key === key) {
          box.innerHTML = renderMarkdown(text);
        }
      } catch (err) {
        const box = document.getElementById('spec-md-preview');
        if (box && runtime.sheetContext?.key === key) {
          box.innerHTML = `<p style="color:var(--danger)">${escapeHtml(err.message)}</p>`;
        }
      }
    }
  }
}

function openStandaloneNoteSheet(noteId = null) {
  const vm = getViewModel();
  const existing = noteId ? runtime.userState.standaloneNotes.find((n) => n.id === noteId) : null;
  const note = existing || { id: '', title: '', repo: '', tag: 'rate-limit', entries: [] };
  const entries = getNoteEntries(note);

  const repoOpts = [
    `<option value="">ไม่ระบุรีโป (โน้ตทั่วไป)</option>`,
    ...vm.allRepos.map((r) => `<option value="${escapeHtml(r.nameWithOwner)}" ${note.repo === r.nameWithOwner ? 'selected' : ''}>${escapeHtml(r.name)}</option>`)
  ].join('');

  const tagButtons = NOTE_TAGS.map((t) => `
    <button class="seg-btn ${note.tag === t.id ? 'is-active' : ''}" type="button" data-note-tag="${escapeHtml(t.id)}">
      ${escapeHtml(t.label)}
    </button>
  `).join('');

  const saveActionHtml = `
    <button class="btn btn-primary" type="button" data-action="save-standalone-note" data-id="${escapeHtml(note.id)}">บันทึกโน้ต</button>
    ${existing ? `<button class="btn btn-danger" type="button" data-action="delete-standalone-note" data-id="${escapeHtml(note.id)}">ลบโน้ต</button>` : ''}
  `;

  const bodyHtml = `
    <div class="field">
      <label class="field-label" for="sn-title">หัวข้อโน้ต / ชื่อชุดงาน</label>
      <input id="sn-title" class="text-input" type="text" placeholder="เช่น คิวงานที่จะสั่งหลังโควต้ารีเซ็ต" value="${escapeHtml(note.title)}" />
    </div>
    <div class="field">
      <label class="field-label" for="sn-repo">ผูกกับรีโป (ไม่บังคับ)</label>
      <select id="sn-repo" class="select-input" style="max-width:100%">${repoOpts}</select>
    </div>
    <div class="field">
      <span class="field-label">ป้ายกำกับ</span>
      <div class="seg-row" data-note-tag-group>${tagButtons}</div>
    </div>
    <div class="field">
      <span class="field-label">ช่องโน้ต & พรอมท์เปิดงาน (เพิ่มได้หลายช่อง)</span>
      ${renderMultiNoteFieldsBlock(entries, true, saveActionHtml)}
    </div>
  `;

  openSheet('PERSONAL NOTE', existing ? 'แก้ไขโน้ตส่วนตัว' : 'เพิ่มโน้ตส่วนตัวใหม่', bodyHtml, {
    type: 'standalone',
    id: note.id
  });
}

function openSettingsSheet() {
  const vm = getViewModel();
  const s = runtime.userState.settings;
  const hiddenSet = new Set(s.hiddenRepos || []);
  const rateLimit = runtime.ghData?.rateLimit;

  const repoListHtml = vm.allRepos.length
    ? vm.allRepos.map((r) => `
        <label class="repo-check-item">
          <input type="checkbox" data-repo-visible="${escapeHtml(r.nameWithOwner)}" ${hiddenSet.has(r.nameWithOwner) ? '' : 'checked'} />
          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(r.name)}</span>
          ${r.isPrivate ? '<span class="badge badge-muted">Private</span>' : ''}
        </label>
      `).join('')
    : '<div style="padding:12px;color:var(--text-3);font-size:13px">เชื่อมต่อ GitHub แล้วจะเห็นรายชื่อรีโปทั้งหมดตรงนี้</div>';

  const bodyHtml = `
    <div class="sheet-section">
      <h3 class="sheet-section-title">การเชื่อมต่อ GitHub & Gist Sync</h3>
      <div class="field">
        <label class="field-label" for="set-token">GitHub Personal Access Token</label>
        <div class="input-group">
          <input id="set-token" class="text-input" type="password" placeholder="ghp_..." value="${escapeHtml(runtime.token)}" autocomplete="off" />
          <button class="btn" type="button" data-action="save-token-btn">บันทึก</button>
        </div>
        <span class="field-hint">แนะนำ Classic Token สิทธิ์ <code>repo</code> + <code>gist</code> เพื่อให้ดึงรีโป Private และซิงก์โน้ตข้าม iPhone/iPad อัตโนมัติ (<a href="https://github.com/settings/tokens/new?description=Tarmac%20Dashboard&scopes=repo,gist" target="_blank" rel="noopener noreferrer">สร้าง Token ↗</a>)</span>
      </div>
      <div class="field-hint">
        สถานะซิงก์: <strong>${runtime.syncMode === 'gist' ? 'ซิงก์ Private Gist แล้ว' : runtime.syncMode === 'local' ? 'บันทึกเฉพาะเครื่องนี้' : 'รอเชื่อมต่อ'}</strong>
        ${runtime.syncDetail ? ` (${escapeHtml(runtime.syncDetail)})` : ''}
        ${rateLimit ? ` · โควต้า API ${rateLimit.remaining}/${rateLimit.limit}` : ''}
      </div>
    </div>

    <div class="sheet-section">
      <h3 class="sheet-section-title">ธีมหน้าจอ</h3>
      <div class="seg-row">
        ${[
          ['system', 'ตามระบบ'],
          ['dark', 'มืด'],
          ['light', 'สว่าง']
        ].map(([val, label]) => `
          <button class="seg-btn ${runtime.theme === val ? 'is-active' : ''}" type="button" data-action="set-theme" data-val="${val}">${label}</button>
        `).join('')}
      </div>
    </div>

    <div class="sheet-section">
      <h3 class="sheet-section-title">การสแกนไฟล์สเปค</h3>
      <div class="field">
        <label class="field-label" for="set-patterns">แพตเทิร์นชื่อไฟล์ที่ถือว่าเป็นสเปค (คั่นด้วยลูกน้ำ)</label>
        <input id="set-patterns" class="text-input" type="text" value="${escapeHtml((s.specPatterns || []).join(', '))}" />
      </div>
      <div class="toggle-row">
        <div class="toggle-info">
          <div class="toggle-title">รวมไฟล์ .md ในโฟลเดอร์ docs/</div>
          <div class="toggle-desc">เปิดเมื่อต้องการให้ไฟล์ใน <code>docs/*.md</code> โผล่ในแท็บ Specs ด้วย</div>
        </div>
        <input class="switch" type="checkbox" id="set-include-docs" ${s.includeDocsFolder ? 'checked' : ''} />
      </div>
      <div class="toggle-row">
        <div class="toggle-info">
          <div class="toggle-title">แสดงรีโปที่ Archived</div>
          <div class="toggle-desc">ปกติจะซ่อนรีโปที่เก็บเข้ากรุแล้วไว้ให้อัตโนมัติ</div>
        </div>
        <input class="switch" type="checkbox" id="set-include-archived" ${s.includeArchived ? 'checked' : ''} />
      </div>
      <div class="btn-row" style="margin-top:10px">
        <button class="btn btn-sm btn-primary" type="button" data-action="save-scan-settings">บันทึกตั้งค่าการสแกน</button>
      </div>
    </div>

    <div class="sheet-section">
      <h3 class="sheet-section-title">เลือกรีโปที่ติดตาม (${vm.visibleRepos.length}/${vm.allRepos.length})</h3>
      <div class="repo-check-list">${repoListHtml}</div>
    </div>

    <div class="sheet-section">
      <h3 class="sheet-section-title">สำรองข้อมูล & ระบบ</h3>
      <div class="btn-row">
        <button class="btn btn-sm" type="button" data-action="export-state">Export โน้ต JSON</button>
        <label class="btn btn-sm" style="cursor:pointer">
          Import JSON
          <input type="file" accept="application/json" id="import-state-file" hidden />
        </label>
        <button class="btn btn-sm" type="button" data-action="clear-cache">ล้างแคช</button>
        ${runtime.token ? `<button class="btn btn-danger btn-sm" type="button" data-action="logout">ลบ Token</button>` : ''}
      </div>
    </div>
  `;

  openSheet('SETTINGS', 'ตั้งค่า Tarmac', bodyHtml, { type: 'settings' });
}

// Refresh orchestration
async function refreshAll(silent = false) {
  if (!runtime.token) {
    renderMain();
    return;
  }
  runtime.isLoading = true;
  elBtnRefresh.classList.add('is-spinning');
  updateSyncPill();
  if (!runtime.ghData) renderMain();

  try {
    const [ghRes, gistRes] = await Promise.all([
      fetchDashboardData(runtime.token),
      syncFromGist(runtime.token, runtime.userState)
    ]);

    runtime.ghData = ghRes;
    saveCachedData(ghRes);

    runtime.userState = gistRes.state;
    runtime.gistId = gistRes.gistId || runtime.gistId;
    runtime.syncMode = gistRes.mode;
    runtime.syncDetail = gistRes.error || '';

    if (!silent) showToast(`อัปเดตแล้ว · ${ghRes.repos.length} รีโป`);
  } catch (err) {
    runtime.syncMode = 'error';
    runtime.syncDetail = err.message;
    showToast(err.message);
  } finally {
    runtime.isLoading = false;
    elBtnRefresh.classList.remove('is-spinning');
    renderMain();
  }
}

// Event Wiring
elNavItems.forEach((btn) => {
  btn.addEventListener('click', () => {
    runtime.activeTab = btn.dataset.tab;
    runtime.filters.search = '';
    elNavItems.forEach((b) => b.classList.toggle('is-active', b === btn));
    renderMain();
    window.scrollTo({ top: 0, behavior: 'instant' });
  });
});

elBtnRefresh.addEventListener('click', () => {
  if (!runtime.token) {
    openSettingsSheet();
    return;
  }
  refreshAll(false);
});

elBtnSettings.addEventListener('click', openSettingsSheet);
elSheetClose.addEventListener('click', closeSheet);
elBackdrop.addEventListener('click', (e) => {
  if (e.target === elBackdrop) closeSheet();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !elBackdrop.hidden) closeSheet();
});

// Delegated interactions inside Main Content
elMain.addEventListener('input', (e) => {
  if (e.target.matches('[data-filter-search]')) {
    runtime.filters.search = e.target.value;
    const pos = e.target.selectionStart;
    renderMain();
    const nextInput = elMain.querySelector('[data-filter-search]');
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(pos, pos);
    }
  }
});

elMain.addEventListener('change', (e) => {
  if (e.target.matches('[data-filter-repo]')) {
    runtime.filters.repo = e.target.value;
    renderMain();
  }
});

elMain.addEventListener('click', async (e) => {
  const onboardBtn = e.target.closest('#btn-onboard-connect');
  if (onboardBtn) {
    const input = document.getElementById('onboard-token');
    const val = (input?.value || '').trim();
    if (!val) {
      showToast('กรุณาวาง GitHub Token ก่อน');
      return;
    }
    runtime.token = val;
    saveToken(val);
    renderMain();
    refreshAll(false);
    return;
  }

  const jumpBtn = e.target.closest('[data-jump-tab]');
  if (jumpBtn) {
    const tab = jumpBtn.dataset.jumpTab;
    const filter = jumpBtn.dataset.jumpFilter;
    runtime.activeTab = tab;
    if (filter && Object.prototype.hasOwnProperty.call(runtime.filters, tab)) {
      runtime.filters[tab] = filter;
    }
    elNavItems.forEach((b) => b.classList.toggle('is-active', b.dataset.tab === tab));
    renderMain();
    window.scrollTo({ top: 0, behavior: 'instant' });
    return;
  }

  const chip = e.target.closest('[data-filter-chip]');
  if (chip) {
    runtime.filters[chip.dataset.filterChip] = chip.dataset.val;
    renderMain();
    return;
  }

  const actionEl = e.target.closest('[data-action]');
  if (actionEl) {
    e.stopPropagation();
    await handleAction(actionEl);
    return;
  }

  if (e.target.closest('[data-stop-open]')) return;

  const standaloneCard = e.target.closest('[data-edit-standalone]');
  if (standaloneCard) {
    openStandaloneNoteSheet(standaloneCard.dataset.editStandalone);
    return;
  }

  const itemCard = e.target.closest('[data-open-key]');
  if (itemCard) {
    openItemSheet(itemCard.dataset.openKey);
  }
});

// Delegated interactions inside Bottom Sheet
elSheetBody.addEventListener('click', async (e) => {
  const tagBtn = e.target.closest('[data-note-tag]');
  if (tagBtn) {
    const group = tagBtn.closest('[data-note-tag-group]');
    group?.querySelectorAll('[data-note-tag]').forEach((b) => b.classList.remove('is-active'));
    tagBtn.classList.add('is-active');
    return;
  }

  const openKeyBtn = e.target.closest('[data-open-key]');
  if (openKeyBtn) {
    openItemSheet(openKeyBtn.dataset.openKey);
    return;
  }

  const actionEl = e.target.closest('[data-action]');
  if (actionEl) {
    await handleAction(actionEl);
  }
});

elSheetBody.addEventListener('change', (e) => {
  const repoCheckbox = e.target.closest('[data-repo-visible]');
  if (repoCheckbox) {
    const repoFull = repoCheckbox.dataset.repoVisible;
    commitUserState((st) => {
      const set = new Set(st.settings.hiddenRepos || []);
      if (repoCheckbox.checked) set.delete(repoFull);
      else set.add(repoFull);
      st.settings.hiddenRepos = [...set];
    });
    renderMain();
    return;
  }

  if (e.target.id === 'import-state-file') {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = normalizeState(JSON.parse(String(reader.result || '{}')));
        commitUserState((st) => {
          Object.assign(st, parsed);
        });
        showToast('นำเข้าข้อมูลโน้ตเรียบร้อย');
        closeSheet();
        renderMain();
      } catch {
        showToast('ไฟล์ JSON ไม่ถูกต้อง');
      }
    };
    reader.readAsText(file);
  }
});

async function handleAction(el) {
  const action = el.dataset.action;
  const key = el.dataset.key;

  if (action === 'copy-saved-entry') {
    const source = el.dataset.source;
    const sourceId = el.dataset.sourceId;
    const entryId = el.dataset.entryId;
    const record = source === 'standalone'
      ? runtime.userState.standaloneNotes.find((n) => n.id === sourceId)
      : runtime.userState.notes[sourceId];
    const entry = getNoteEntries(record).find((e) => e.id === entryId);
    const text = entry?.text?.trim() || '';
    if (!text) {
      showToast('ไม่มีข้อความในช่องนี้');
      return;
    }
    const ok = await copyTextReliable(text);
    if (ok) {
      flashCopiedButton(el, `${COPY_ICON_SVG}<span>คัดลอก</span>`);
      showToast(`คัดลอก "${entry.label || (entry.kind === 'prompt' ? 'พรอมท์เปิดงาน' : 'โน้ต')}" แล้ว`);
    } else {
      showToast('คัดลอกไม่สำเร็จ กรุณาลองอีกครั้ง');
    }
    return;
  }

  if (action === 'copy-draft-field') {
    const card = el.closest('[data-field-card]');
    const text = card?.querySelector('[data-field-text]')?.value?.trim() || '';
    if (!text) {
      showToast('ช่องนี้ยังไม่มีข้อความให้คัดลอก');
      return;
    }
    const ok = await copyTextReliable(text);
    if (ok) {
      flashCopiedButton(el, `${COPY_ICON_SVG}<span>คัดลอก</span>`);
      showToast('คัดลอกข้อความแล้ว');
    } else {
      showToast('คัดลอกไม่สำเร็จ กรุณาลองอีกครั้ง');
    }
    return;
  }

  if (action === 'add-draft-field') {
    const kind = el.dataset.kind === 'prompt' ? 'prompt' : 'note';
    const current = collectDraftEntriesFromDom();
    current.push({
      id: makeFieldId(),
      kind,
      label: kind === 'prompt' ? 'พรอมท์เปิดงาน' : '',
      text: ''
    });
    rerenderDraftFields(current, true);
    return;
  }

  if (action === 'remove-draft-field') {
    const card = el.closest('[data-field-card]');
    const targetId = card?.dataset.fieldId;
    const current = collectDraftEntriesFromDom().filter((e) => e.id !== targetId);
    rerenderDraftFields(current, false);
    return;
  }

  if (action === 'toggle-field-kind') {
    const card = el.closest('[data-field-card]');
    const targetId = card?.dataset.fieldId;
    const current = collectDraftEntriesFromDom().map((e) => {
      if (e.id !== targetId) return e;
      const nextKind = e.kind === 'prompt' ? 'note' : 'prompt';
      let nextLabel = e.label;
      if (nextKind === 'prompt' && (!nextLabel || nextLabel === 'โน้ต')) nextLabel = 'พรอมท์เปิดงาน';
      else if (nextKind === 'note' && nextLabel === 'พรอมท์เปิดงาน') nextLabel = '';
      return { ...e, kind: nextKind, label: nextLabel };
    });
    rerenderDraftFields(current, false);
    return;
  }

  if (action === 'toggle-pin') {
    let added = false;
    commitUserState((st) => {
      const idx = st.pinned.indexOf(key);
      if (idx >= 0) st.pinned.splice(idx, 1);
      else {
        st.pinned.unshift(key);
        added = true;
      }
    });
    showToast(added ? 'ปักหมุดเข้าคิว Next Up แล้ว' : 'นำออกจากคิวปักหมุดแล้ว');
    renderMain();
    if (runtime.sheetContext?.key === key) openItemSheet(key);
    return;
  }

  if (action === 'toggle-review') {
    let marked = false;
    commitUserState((st) => {
      if (st.prOverrides[key] === 'reviewed') {
        delete st.prOverrides[key];
      } else {
        st.prOverrides[key] = 'reviewed';
        marked = true;
      }
    });
    showToast(marked ? 'ทำเครื่องหมายรีวิวแล้ว' : 'คืนค่าสถานะรีวิวตาม GitHub');
    renderMain();
    return;
  }

  if (action === 'set-pr-override') {
    const val = el.dataset.val;
    commitUserState((st) => {
      if (val === 'auto') delete st.prOverrides[key];
      else st.prOverrides[key] = val;
    });
    renderMain();
    openItemSheet(key);
    return;
  }

  if (action === 'open-note') {
    await openItemSheet(key);
    elSheetBody.querySelector('[data-field-text]')?.focus();
    return;
  }

  if (action === 'save-item-note') {
    const entries = collectDraftEntriesFromDom().filter((e) => e.text.trim() || e.label.trim());
    const activeTag = elSheetBody.querySelector('[data-note-tag].is-active')?.dataset.noteTag || '';
    commitUserState((st) => {
      if (entries.length === 0 && !activeTag) {
        delete st.notes[key];
      } else {
        st.notes[key] = {
          tag: activeTag,
          entries: entries.map((e) => ({
            ...e,
            text: e.text.trim(),
            label: e.label.trim()
          })),
          updatedAt: new Date().toISOString()
        };
      }
    });
    showToast(`บันทึกโน้ตแล้ว (${entries.length} ช่อง)`);
    renderMain();
    return;
  }

  if (action === 'clear-item-note') {
    commitUserState((st) => {
      delete st.notes[key];
    });
    showToast('ล้างโน้ตทั้งหมดแล้ว');
    renderMain();
    openItemSheet(key);
    return;
  }

  if (action === 'cycle-spec') {
    const order = ['pending', 'building', 'done'];
    const current = runtime.userState.specStatus[key] || 'pending';
    const next = order[(order.indexOf(current) + 1) % order.length];
    commitUserState((st) => {
      if (next === 'pending') delete st.specStatus[key];
      else st.specStatus[key] = next;
    });
    const labels = { pending: 'ยังไม่เริ่มสร้าง', building: 'กำลังทำ', done: 'ทำเสร็จแล้ว' };
    showToast(`เปลี่ยนสถานะสเปคเป็น: ${labels[next]}`);
    renderMain();
    return;
  }

  if (action === 'set-spec-status') {
    const val = el.dataset.val;
    commitUserState((st) => {
      if (val === 'pending') delete st.specStatus[key];
      else st.specStatus[key] = val;
    });
    renderMain();
    openItemSheet(key);
    return;
  }

  if (action === 'toggle-docs-scan') {
    commitUserState((st) => {
      st.settings.includeDocsFolder = !st.settings.includeDocsFolder;
    });
    renderMain();
    return;
  }

  if (action === 'new-standalone-note') {
    openStandaloneNoteSheet(null);
    return;
  }

  if (action === 'save-standalone-note') {
    const id = el.dataset.id || `n_${Date.now()}`;
    const title = (document.getElementById('sn-title')?.value || '').trim();
    const repo = document.getElementById('sn-repo')?.value || '';
    const tag = elSheetBody.querySelector('[data-note-tag].is-active')?.dataset.noteTag || '';
    const entries = collectDraftEntriesFromDom()
      .filter((e) => e.text.trim() || e.label.trim())
      .map((e) => ({
        ...e,
        label: e.label.trim(),
        text: e.text.trim()
      }));

    if (!title && entries.length === 0) {
      showToast('กรุณาพิมพ์หัวข้อหรือเนื้อหาอย่างน้อย 1 ช่อง');
      return;
    }

    commitUserState((st) => {
      const idx = st.standaloneNotes.findIndex((n) => n.id === id);
      const record = {
        id,
        title: title || 'โน้ตทั่วไป',
        repo,
        tag,
        entries,
        updatedAt: new Date().toISOString()
      };
      if (idx >= 0) st.standaloneNotes[idx] = record;
      else st.standaloneNotes.unshift(record);
    });
    showToast(`บันทึกโน้ตแล้ว (${entries.length} ช่อง)`);
    closeSheet();
    renderMain();
    return;
  }

  if (action === 'delete-standalone-note') {
    const id = el.dataset.id;
    commitUserState((st) => {
      st.standaloneNotes = st.standaloneNotes.filter((n) => n.id !== id);
    });
    showToast('ลบโน้ตแล้ว');
    closeSheet();
    renderMain();
    return;
  }

  if (action === 'copy-queue') {
    const vm = getViewModel();
    const md = buildQueueMarkdown(vm.pinnedItems, runtime.userState.notes);
    const ok = await copyTextReliable(md);
    showToast(ok ? 'คัดลอกคิวงานเป็น Markdown แล้ว' : 'คัดลอกไม่สำเร็จ กรุณาลองอีกครั้ง');
    return;
  }

  if (action === 'copy-item-context') {
    const vm = getViewModel();
    const item = vm.itemByKey.get(key);
    if (!item) return;
    const note = runtime.userState.notes[key];
    const lines = [
      `[${item.kindLabel}] ${item.repoFull}${item.number ? ` #${item.number}` : `:${item.path}`}`,
      `Title: ${item.title}`,
      `URL: ${item.url}`
    ];
    for (const entry of getNoteEntries(note)) {
      if (!entry.text.trim()) continue;
      const prefix = entry.label || (entry.kind === 'prompt' ? 'พรอมท์เปิดงาน' : 'โน้ต');
      lines.push(`\n### ${prefix}\n${entry.text.trim()}`);
    }
    const ok = await copyTextReliable(lines.join('\n'));
    showToast(ok ? 'คัดลอกบริบทงานแล้ว' : 'คัดลอกไม่สำเร็จ');
    return;
  }

  if (action === 'confirm-merge') {
    const vm = getViewModel();
    const pr = vm.itemByKey.get(key);
    if (!pr || pr.kind !== 'pr') return;

    const method = document.getElementById('merge-method')?.value || 'squash';
    if (!window.confirm(`ยืนยัน Merge PR #${pr.number} (${pr.repoName}) ด้วยวิธี ${method}?`)) {
      return;
    }

    el.disabled = true;
    el.textContent = 'กำลัง Merge...';
    try {
      await mergePullRequest(runtime.token, pr.repoFull, pr.number, method);
      showToast(`Merge PR #${pr.number} สำเร็จ!`);
      closeSheet();
      await refreshAll(true);
    } catch (err) {
      el.disabled = false;
      el.textContent = 'ยืนยัน Merge PR';
      showToast(err.message);
    }
    return;
  }

  if (action === 'save-token-btn') {
    const val = (document.getElementById('set-token')?.value || '').trim();
    if (!val) {
      showToast('กรุณาวาง GitHub Token');
      return;
    }
    runtime.token = val;
    saveToken(val);
    saveGistId('');
    runtime.gistId = '';
    closeSheet();
    refreshAll(false);
    return;
  }

  if (action === 'set-theme') {
    applyTheme(el.dataset.val);
    openSettingsSheet();
    return;
  }

  if (action === 'save-scan-settings') {
    const rawPatterns = (document.getElementById('set-patterns')?.value || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const includeDocs = Boolean(document.getElementById('set-include-docs')?.checked);
    const includeArchived = Boolean(document.getElementById('set-include-archived')?.checked);

    commitUserState((st) => {
      st.settings.specPatterns = rawPatterns.length ? rawPatterns : ['SPEC*.md', 'PLAN*.md', 'ROADMAP*.md', 'HANDOFF*.md'];
      st.settings.includeDocsFolder = includeDocs;
      st.settings.includeArchived = includeArchived;
    });
    showToast('บันทึกตั้งค่าการสแกนแล้ว');
    renderMain();
    return;
  }

  if (action === 'export-state') {
    const blob = new Blob([JSON.stringify(runtime.userState, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tarmac-notes-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('ดาวน์โหลดไฟล์สำรองแล้ว');
    return;
  }

  if (action === 'clear-cache') {
    clearCachedData();
    runtime.ghData = null;
    runtime.specContentCache.clear();
    showToast('ล้างแคชแล้ว');
    closeSheet();
    if (runtime.token) refreshAll(false);
    else renderMain();
    return;
  }

  if (action === 'logout') {
    if (!window.confirm('ลบ Token และออกจากระบบบนเครื่องนี้? (โน้ตที่ซิงก์ไว้ใน Gist จะยังอยู่ครบ)')) return;
    clearToken();
    clearCachedData();
    saveGistId('');
    runtime.token = '';
    runtime.ghData = null;
    runtime.gistId = '';
    runtime.syncMode = 'idle';
    closeSheet();
    renderMain();
    showToast('ลบ Token ออกจากเครื่องนี้แล้ว');
  }
}

// Register PWA Service Worker
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

// Initial Boot
applyTheme(runtime.theme);
renderMain();
if (runtime.token) {
  refreshAll(true);
}
