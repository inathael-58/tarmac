// Pure domain logic for Tarmac — classification, spec detection, cross-links, and safe Markdown rendering.

export const NOTE_TAGS = [
  { id: '', label: 'ไม่มีป้าย', tone: 'muted' },
  { id: 'rate-limit', label: 'รอเรทลิมิต', tone: 'accent' },
  { id: 'wait-test', label: 'รอเทสต์', tone: 'info' },
  { id: 'needs-fix', label: 'ต้องแก้', tone: 'danger' },
  { id: 'urgent', label: 'ด่วน', tone: 'danger' },
  { id: 'paused', label: 'พักไว้ก่อน', tone: 'muted' }
];

export const TAG_MAP = Object.fromEntries(NOTE_TAGS.map((t) => [t.id, t]));

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function relativeTime(isoString) {
  if (!isoString) return '';
  const ts = Date.parse(isoString);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'เมื่อกี้';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} นาทีที่แล้ว`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} ชม. ที่แล้ว`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days} วันที่แล้ว`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} เดือนที่แล้ว`;
  return `${Math.floor(months / 12)} ปีที่แล้ว`;
}

export function matchWildcard(filename, pattern) {
  const clean = String(pattern || '').trim();
  if (!clean) return false;
  const escaped = clean.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(filename);
}

/**
 * Classifies a PR across two explicit axes:
 * 1) Review state (reviewed / pending / changes-requested) — supports manual override for solo repos.
 * 2) Mergeability state (ready / conflict / ci-fail / ci-pending / draft / checking).
 */
export function classifyPR(pr, manualOverride = 'auto') {
  const reviews = pr.reviews?.nodes || [];
  const unresolvedThreads = (pr.reviewThreads?.nodes || []).filter((t) => !t.isResolved).length;
  const latestCommit = pr.commits?.nodes?.[0]?.commit;
  const ciRaw = latestCommit?.statusCheckRollup?.state || 'NONE';

  // Review signal from GitHub
  let ghReviewState = 'pending';
  if (pr.reviewDecision === 'CHANGES_REQUESTED' || unresolvedThreads > 0) {
    ghReviewState = 'changes';
  } else if (pr.reviewDecision === 'APPROVED') {
    ghReviewState = 'reviewed';
  } else if (reviews.length > 0) {
    const latestReview = reviews[reviews.length - 1];
    if (latestReview.state === 'CHANGES_REQUESTED') ghReviewState = 'changes';
    else if (latestReview.state === 'APPROVED') ghReviewState = 'reviewed';
    else if (latestReview.state === 'COMMENTED') ghReviewState = 'commented';
  }

  let reviewState = ghReviewState;
  if (manualOverride === 'reviewed') reviewState = 'reviewed';
  else if (manualOverride === 'needs-fix') reviewState = 'changes';
  else if (manualOverride === 'pending') reviewState = 'pending';

  const reviewLabels = {
    reviewed: manualOverride === 'reviewed' ? 'รีวิวแล้ว (ติ๊กเอง)' : 'รีวิวแล้ว',
    changes: 'ต้องแก้ / ขอปรับ',
    commented: 'มีคอมเมนต์รีวิว',
    pending: 'ยังไม่รีวิว'
  };

  // Mergeability signal
  const isConflict = pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY';
  const isCiFail = ciRaw === 'FAILURE' || ciRaw === 'ERROR';
  const isCiPending = ciRaw === 'PENDING' || ciRaw === 'EXPECTED';
  const isUnknownMerge = pr.mergeable === 'UNKNOWN' && pr.mergeStateStatus === 'UNKNOWN';

  let mergeState = 'clean';
  let mergeLabel = 'พร้อม Merge';
  if (pr.isDraft) {
    mergeState = 'draft';
    mergeLabel = 'Draft';
  } else if (isConflict) {
    mergeState = 'conflict';
    mergeLabel = 'ชน Conflict';
  } else if (isCiFail) {
    mergeState = 'ci-fail';
    mergeLabel = 'CI พัง';
  } else if (isCiPending) {
    mergeState = 'ci-pending';
    mergeLabel = 'CI กำลังรัน';
  } else if (isUnknownMerge) {
    mergeState = 'checking';
    mergeLabel = 'กำลังเช็ก Merge';
  } else if (pr.mergeStateStatus === 'BEHIND') {
    mergeState = 'behind';
    mergeLabel = 'Branch ล้าหลัง';
  } else if (pr.mergeStateStatus === 'BLOCKED' && reviewState !== 'reviewed') {
    mergeState = 'blocked';
    mergeLabel = 'ติดเงื่อนไขรีวิว';
  }

  const hasProblem =
    mergeState === 'conflict' ||
    mergeState === 'ci-fail' ||
    reviewState === 'changes';

  const canMerge =
    !pr.isDraft &&
    !isConflict &&
    !isCiFail &&
    mergeState !== 'checking';

  const isReadyToMerge = canMerge && reviewState === 'reviewed' && !hasProblem;

  // Bucket for primary filtering:
  // 'ready'   -> reviewed + mergeable cleanly
  // 'review'  -> mergeable cleanly (or CI pending), waiting for review
  // 'problem' -> conflict, CI fail, needs-fix, or Draft
  let bucket = 'review';
  if (isReadyToMerge) bucket = 'ready';
  else if (hasProblem || pr.isDraft) bucket = 'problem';

  return {
    reviewState,
    reviewLabel: reviewLabels[reviewState] || 'ยังไม่รีวิว',
    mergeState,
    mergeLabel,
    ciState: ciRaw,
    unresolvedThreads,
    hasProblem,
    canMerge,
    isReadyToMerge,
    bucket
  };
}

/**
 * Extracts issue references like `#29`, `TavernKit#29`, `inathael-58/TavernKit#29`
 * so cross-repo PRs (like TavernKit sync PRs) automatically link to their target Issue.
 */
export function extractIssueRefs(text, defaultRepoFull) {
  const refs = new Set();
  if (!text) return refs;
  const owner = defaultRepoFull.split('/')[0];

  // Full owner/repo#num
  for (const m of text.matchAll(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/g)) {
    refs.add(`issue:${m[1].toLowerCase()}#${m[2]}`);
  }
  // Local #num (avoid matching part of owner/repo#num)
  for (const m of text.matchAll(/(?:^|[\s(])#(\d+)\b/g)) {
    refs.add(`issue:${defaultRepoFull.toLowerCase()}#${m[1]}`);
  }
  // Repo#num within same owner
  for (const m of text.matchAll(/(?:^|[\s(])([A-Za-z0-9_.-]+)#(\d+)\b/g)) {
    if (!m[1].includes('/')) {
      refs.add(`issue:${owner.toLowerCase()}/${m[1].toLowerCase()}#${m[2]}`);
    }
  }
  return refs;
}

export function buildLinkedPrMap(allPrs) {
  const map = new Map();
  const addLink = (issueKeyLower, pr) => {
    if (!map.has(issueKeyLower)) map.set(issueKeyLower, []);
    const list = map.get(issueKeyLower);
    if (!list.some((item) => item.key === pr.key)) list.push(pr);
  };

  for (const pr of allPrs) {
    const closing = pr.closingIssuesReferences?.nodes || [];
    for (const ref of closing) {
      if (ref?.number && ref?.repository?.nameWithOwner) {
        addLink(`issue:${ref.repository.nameWithOwner.toLowerCase()}#${ref.number}`, pr);
      }
    }
    const textRefs = extractIssueRefs(`${pr.title || ''}\n${pr.body || ''}`, pr.repoFull);
    for (const keyLower of textRefs) {
      addLink(keyLower, pr);
    }
  }
  return map;
}

const EXCLUDED_DOC_FILES = new Set([
  'readme.md',
  'license',
  'license.md',
  'agents.md',
  'gemini.md',
  'claude.md',
  'decisions.md',
  'changelog.md',
  'contributing.md',
  'code_of_conduct.md',
  'security.md'
]);

const CODE_SIGNALS = new Set([
  'index.js',
  'index.ts',
  'index.html',
  'main.js',
  'main.ts',
  'main.py',
  'app.js',
  'app.py',
  'src',
  'lib',
  'modules',
  'manifest.json',
  'package.json',
  'pyproject.toml',
  'cargo.toml',
  'go.mod'
]);

export function detectSpecs(repos, settings, specStatusMap) {
  const patterns = (settings?.specPatterns && settings.specPatterns.length > 0)
    ? settings.specPatterns
    : ['SPEC*.md', 'PLAN*.md', 'ROADMAP*.md', 'HANDOFF*.md', 'TODO*.md', 'DESIGN*.md'];
  const includeDocs = Boolean(settings?.includeDocsFolder);
  const specs = [];

  for (const repo of repos) {
    const rootEntries = repo.rootTree?.entries || [];
    const hasCodeSignal = rootEntries.some((e) => CODE_SIGNALS.has(e.name.toLowerCase()));
    const branch = repo.defaultBranchRef?.name || 'main';

    const pushSpec = (path, name, folder, isRootSpec) => {
      const key = `spec:${repo.nameWithOwner}:${path}`;
      const status = specStatusMap[key] || 'pending';
      specs.push({
        key,
        repoFull: repo.nameWithOwner,
        repoName: repo.name,
        isPrivate: repo.isPrivate,
        branch,
        path,
        name,
        folder,
        url: `${repo.url}/blob/${encodeURIComponent(branch)}/${path.split('/').map(encodeURIComponent).join('/')}`,
        unbuiltRepo: isRootSpec && !hasCodeSignal,
        status,
        pushedAt: repo.pushedAt || repo.updatedAt
      });
    };

    // 1. Root files matching spec patterns
    for (const entry of rootEntries) {
      if (entry.type !== 'blob') continue;
      if (EXCLUDED_DOC_FILES.has(entry.name.toLowerCase())) continue;
      if (patterns.some((pat) => matchWildcard(entry.name, pat))) {
        const isRootSpec = /^spec/i.test(entry.name);
        pushSpec(entry.name, entry.name, 'root', isRootSpec);
      }
    }

    // 2. Dedicated spec/plan folders always scanned
    const dedicatedDirs = [
      { tree: repo.specsTree, prefix: 'specs' },
      { tree: repo.plansTree, prefix: 'plans' },
      { tree: repo.docsSpecsTree, prefix: 'docs/specs' }
    ];
    for (const dir of dedicatedDirs) {
      for (const entry of dir.tree?.entries || []) {
        if (entry.type !== 'blob' || !/\.md$/i.test(entry.name)) continue;
        pushSpec(`${dir.prefix}/${entry.name}`, entry.name, dir.prefix, false);
      }
    }

    // 3. Optional docs/*.md
    if (includeDocs) {
      for (const entry of repo.docsTree?.entries || []) {
        if (entry.type !== 'blob' || !/\.md$/i.test(entry.name)) continue;
        if (EXCLUDED_DOC_FILES.has(entry.name.toLowerCase())) continue;
        pushSpec(`docs/${entry.name}`, entry.name, 'docs', false);
      }
    }
  }

  return specs;
}

/**
 * Lightweight, XSS-safe Markdown preview renderer for PR bodies, Issue bodies, and Spec files.
 */
export function renderMarkdown(md) {
  if (!md || !md.trim()) {
    return '<p style="color: var(--text-3)">ไม่มีรายละเอียดข้อความ</p>';
  }
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inCode = false;
  let inList = false;

  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  const inlineFormat = (raw) => {
    let s = escapeHtml(raw);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return s;
  };

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      closeList();
      if (!inCode) {
        inCode = true;
        out.push('<pre><code>');
      } else {
        inCode = false;
        out.push('</code></pre>');
      }
      continue;
    }

    if (inCode) {
      out.push(`${escapeHtml(line)}\n`);
      continue;
    }

    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      closeList();
      const lvl = heading[1].length;
      out.push(`<h${lvl}>${inlineFormat(heading[2])}</h${lvl}>`);
      continue;
    }

    const bullet = line.match(/^\s*[-*+]\s+(.+)$/);
    if (bullet) {
      if (!inList) {
        inList = true;
        out.push('<ul>');
      }
      let content = bullet[1];
      content = content.replace(/^\[x\]\s+/i, '☑ ').replace(/^\[ \]\s+/, '☐ ');
      out.push(`<li>${inlineFormat(content)}</li>`);
      continue;
    }

    if (!line.trim()) {
      closeList();
      continue;
    }

    closeList();
    out.push(`<p>${inlineFormat(line)}</p>`);
  }

  closeList();
  if (inCode) out.push('</code></pre>');
  return out.join('');
}

export function buildQueueMarkdown(pinnedItems, notesMap) {
  const lines = [`# Tarmac Queue (${new Date().toLocaleString('th-TH')})`, ''];
  if (!pinnedItems.length) {
    lines.push('_ยังไม่มีรายการที่ปักหมุดไว้_');
    return lines.join('\n');
  }
  for (const item of pinnedItems) {
    const note = notesMap[item.key];
    const tagLabel = note?.tag && TAG_MAP[note.tag] ? ` [${TAG_MAP[note.tag].label}]` : '';
    lines.push(`- **${item.kindLabel}** \`${item.repoName}\` ${item.title}${tagLabel}`);
    lines.push(`  - Link: ${item.url}`);
    if (note?.text?.trim()) {
      lines.push(`  - Note: ${note.text.trim().replace(/\n+/g, ' ')}`);
    }
  }
  return lines.join('\n');
}
