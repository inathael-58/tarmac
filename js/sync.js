// LocalStorage + Private GitHub Gist sync for Personal Notes, Pins, and Custom Statuses.

const TOKEN_KEY = 'tarmac_pat_v1';
const CACHE_KEY = 'tarmac_gh_cache_v1';
const STATE_KEY = 'tarmac_user_state_v1';
const GIST_ID_KEY = 'tarmac_gist_id_v1';
const THEME_KEY = 'tarmac_theme_v1';

const GIST_FILENAME = 'tarmac-state.json';
const GIST_DESCRIPTION = 'Tarmac — GitHub Progress Dashboard State';

export function createDefaultState() {
  return {
    version: 2,
    updatedAt: null,
    pinned: [],
    notes: {},
    prOverrides: {},
    specStatus: {},
    standaloneNotes: [],
    settings: {
      hiddenRepos: [],
      includeArchived: false,
      includeDocsFolder: false,
      specPatterns: ['SPEC*.md', 'PLAN*.md', 'ROADMAP*.md', 'HANDOFF*.md', 'TODO*.md', 'DESIGN*.md']
    }
  };
}

export function normalizeEntries(rawEntries, legacyText, updatedAt) {
  if (Array.isArray(rawEntries)) {
    return rawEntries
      .filter((e) => e && typeof e === 'object')
      .map((e, idx) => ({
        id: String(e.id || `e_${idx}_${Date.now()}`),
        label: String(e.label ?? '').trim(),
        kind: e.kind === 'prompt' ? 'prompt' : 'note',
        text: String(e.text ?? ''),
        updatedAt: e.updatedAt || updatedAt || ''
      }))
      .filter((e) => e.text.trim() || e.label.trim());
  }

  const trimmed = String(legacyText || '').trim();
  if (trimmed) {
    return [
      {
        id: 'legacy_1',
        label: 'โน้ต',
        kind: 'note',
        text: trimmed,
        updatedAt: updatedAt || ''
      }
    ];
  }
  return [];
}

function normalizeAttachedNotes(rawNotes) {
  const out = {};
  if (!rawNotes || typeof rawNotes !== 'object') return out;
  for (const [key, val] of Object.entries(rawNotes)) {
    if (!val || typeof val !== 'object') continue;
    const tag = String(val.tag || '');
    const updatedAt = val.updatedAt || '';
    const entries = normalizeEntries(val.entries, val.text, updatedAt);
    if (!tag && entries.length === 0) continue;
    out[key] = {
      tag,
      entries,
      updatedAt
    };
  }
  return out;
}

function normalizeStandaloneNotes(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((n) => n && typeof n === 'object')
    .map((n, idx) => {
      const updatedAt = n.updatedAt || '';
      const entries = normalizeEntries(n.entries, n.text, updatedAt);
      return {
        id: String(n.id || `n_${idx}_${Date.now()}`),
        title: String(n.title || 'โน้ตทั่วไป'),
        repo: String(n.repo || ''),
        tag: String(n.tag || ''),
        entries,
        updatedAt
      };
    });
}

export function normalizeState(raw) {
  const base = createDefaultState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: 2,
    updatedAt: raw.updatedAt || null,
    pinned: Array.isArray(raw.pinned) ? [...new Set(raw.pinned)] : [],
    notes: normalizeAttachedNotes(raw.notes),
    prOverrides: raw.prOverrides && typeof raw.prOverrides === 'object' ? { ...raw.prOverrides } : {},
    specStatus: raw.specStatus && typeof raw.specStatus === 'object' ? { ...raw.specStatus } : {},
    standaloneNotes: normalizeStandaloneNotes(raw.standaloneNotes),
    settings: {
      ...base.settings,
      ...(raw.settings && typeof raw.settings === 'object' ? raw.settings : {}),
      hiddenRepos: Array.isArray(raw.settings?.hiddenRepos) ? raw.settings.hiddenRepos : [],
      specPatterns:
        Array.isArray(raw.settings?.specPatterns) && raw.settings.specPatterns.length > 0
          ? raw.settings.specPatterns
          : base.settings.specPatterns
    }
  };
}

export function loadToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function saveToken(token) {
  localStorage.setItem(TOKEN_KEY, token.trim());
}

export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

export function loadTheme() {
  return localStorage.getItem(THEME_KEY) || 'system';
}

export function saveTheme(theme) {
  localStorage.setItem(THEME_KEY, theme);
}

export function loadCachedData() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveCachedData(data) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(data));
  } catch {
    // Ignore storage quota errors gracefully
  }
}

export function clearCachedData() {
  localStorage.removeItem(CACHE_KEY);
}

export function loadLocalState() {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    return raw ? normalizeState(JSON.parse(raw)) : createDefaultState();
  } catch {
    return createDefaultState();
  }
}

export function saveLocalState(state) {
  const normalized = normalizeState(state);
  localStorage.setItem(STATE_KEY, JSON.stringify(normalized));
  return normalized;
}

export function loadGistId() {
  return localStorage.getItem(GIST_ID_KEY) || '';
}

export function saveGistId(id) {
  if (id) localStorage.setItem(GIST_ID_KEY, id);
  else localStorage.removeItem(GIST_ID_KEY);
}

function gistHeaders(token, extra = {}) {
  return {
    Authorization: `Bearer ${token.trim()}`,
    Accept: 'application/vnd.github+json',
    ...extra
  };
}

async function findExistingGistId(token) {
  const res = await fetch('https://api.github.com/gists?per_page=100', {
    headers: gistHeaders(token)
  });
  if (!res.ok) {
    const err = new Error(`Gist list HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const gists = await res.json();
  const match = gists.find((g) => g.files && Object.prototype.hasOwnProperty.call(g.files, GIST_FILENAME));
  return match ? match.id : '';
}

async function readGistState(token, gistId) {
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    headers: gistHeaders(token)
  });
  if (!res.ok) {
    const err = new Error(`Gist read HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const gist = await res.json();
  const file = gist.files?.[GIST_FILENAME];
  if (!file || !file.content) return null;
  try {
    return normalizeState(JSON.parse(file.content));
  } catch {
    return null;
  }
}

async function createGist(token, state) {
  const res = await fetch('https://api.github.com/gists', {
    method: 'POST',
    headers: gistHeaders(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      description: GIST_DESCRIPTION,
      public: false,
      files: {
        [GIST_FILENAME]: {
          content: JSON.stringify(state, null, 2)
        }
      }
    })
  });
  if (!res.ok) {
    const err = new Error(`Gist create HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const gist = await res.json();
  return gist.id;
}

async function updateGist(token, gistId, state) {
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    method: 'PATCH',
    headers: gistHeaders(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      files: {
        [GIST_FILENAME]: {
          content: JSON.stringify(state, null, 2)
        }
      }
    })
  });
  if (!res.ok) {
    const err = new Error(`Gist update HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return true;
}

export function mergeStates(local, remote) {
  const l = normalizeState(local);
  const r = normalizeState(remote);
  const lTime = l.updatedAt ? Date.parse(l.updatedAt) : 0;
  const rTime = r.updatedAt ? Date.parse(r.updatedAt) : 0;

  if (!rTime) return l;
  if (!lTime) return r;

  // Newer state wins on top-level settings/pins, while notes merge by per-note updatedAt
  const primary = rTime >= lTime ? r : l;
  const secondary = rTime >= lTime ? l : r;

  const mergedNotes = { ...secondary.notes };
  for (const [k, v] of Object.entries(primary.notes)) {
    const prev = mergedNotes[k];
    if (!prev || Date.parse(v.updatedAt || 0) >= Date.parse(prev.updatedAt || 0)) {
      mergedNotes[k] = v;
    }
  }

  const standaloneById = new Map();
  for (const n of secondary.standaloneNotes) standaloneById.set(n.id, n);
  for (const n of primary.standaloneNotes) {
    const prev = standaloneById.get(n.id);
    if (!prev || Date.parse(n.updatedAt || 0) >= Date.parse(prev.updatedAt || 0)) {
      standaloneById.set(n.id, n);
    }
  }

  return normalizeState({
    ...primary,
    notes: mergedNotes,
    standaloneNotes: [...standaloneById.values()].sort(
      (a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0)
    )
  });
}

export async function syncFromGist(token, localState) {
  if (!token) return { state: localState, gistId: '', mode: 'local' };

  try {
    let gistId = loadGistId();
    if (!gistId) {
      gistId = await findExistingGistId(token);
      if (gistId) saveGistId(gistId);
    }

    if (gistId) {
      try {
        const remote = await readGistState(token, gistId);
        if (remote) {
          const merged = mergeStates(localState, remote);
          saveLocalState(merged);
          return { state: merged, gistId, mode: 'gist' };
        }
      } catch (err) {
        if (err.status === 404) {
          saveGistId('');
          gistId = '';
        } else {
          throw err;
        }
      }
    }

    // No Gist found yet — create one silently if token has gist permission
    const toCreate = { ...localState, updatedAt: localState.updatedAt || new Date().toISOString() };
    const createdId = await createGist(token, toCreate);
    saveGistId(createdId);
    saveLocalState(toCreate);
    return { state: toCreate, gistId: createdId, mode: 'gist' };
  } catch (err) {
    // 403 / 404 usually means token lacks `gist` scope — gracefully degrade to local-only
    return {
      state: localState,
      gistId: loadGistId(),
      mode: 'local',
      error: err.status === 403 ? 'Token ไม่มีสิทธิ์ gist (บันทึกเฉพาะเครื่องนี้)' : err.message
    };
  }
}

export async function pushToGist(token, state, currentGistId) {
  if (!token) return { gistId: '', mode: 'local' };
  try {
    let gistId = currentGistId || loadGistId();
    if (!gistId) {
      gistId = await findExistingGistId(token);
    }
    if (!gistId) {
      gistId = await createGist(token, state);
    } else {
      await updateGist(token, gistId, state);
    }
    saveGistId(gistId);
    return { gistId, mode: 'gist' };
  } catch (err) {
    return {
      gistId: currentGistId || '',
      mode: 'local',
      error: err.status === 403 ? 'Token ไม่มีสิทธิ์ gist (บันทึกเฉพาะเครื่องนี้)' : err.message
    };
  }
}
