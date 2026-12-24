// GitHub GraphQL + REST API client for Tarmac (Zero-Backend)

const GRAPHQL_ENDPOINT = 'https://api.github.com/graphql';
const REST_BASE = 'https://api.github.com';

const REPOS_QUERY = `
query TarmacDashboard($cursor: String) {
  viewer {
    login
    avatarUrl
    repositories(
      first: 40
      after: $cursor
      ownerAffiliations: [OWNER]
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        name
        nameWithOwner
        description
        url
        isPrivate
        isArchived
        pushedAt
        updatedAt
        defaultBranchRef {
          name
        }
        pullRequests(
          states: [OPEN]
          first: 25
          orderBy: { field: UPDATED_AT, direction: DESC }
        ) {
          nodes {
            number
            title
            body
            url
            isDraft
            mergeable
            mergeStateStatus
            reviewDecision
            createdAt
            updatedAt
            headRefName
            baseRefName
            additions
            deletions
            changedFiles
            author {
              login
            }
            comments {
              totalCount
            }
            reviews(last: 10) {
              nodes {
                state
                submittedAt
                author {
                  login
                }
              }
            }
            reviewThreads(first: 20) {
              nodes {
                isResolved
              }
            }
            commits(last: 1) {
              nodes {
                commit {
                  oid
                  committedDate
                  statusCheckRollup {
                    state
                  }
                }
              }
            }
            closingIssuesReferences(first: 5) {
              nodes {
                number
                repository {
                  nameWithOwner
                }
              }
            }
          }
        }
        issues(
          states: [OPEN]
          first: 25
          orderBy: { field: UPDATED_AT, direction: DESC }
        ) {
          nodes {
            number
            title
            body
            url
            createdAt
            updatedAt
            author {
              login
            }
            comments {
              totalCount
            }
            labels(first: 8) {
              nodes {
                name
                color
              }
            }
          }
        }
        rootTree: object(expression: "HEAD:") {
          ... on Tree {
            entries {
              name
              type
            }
          }
        }
        docsTree: object(expression: "HEAD:docs") {
          ... on Tree {
            entries {
              name
              type
            }
          }
        }
        specsTree: object(expression: "HEAD:specs") {
          ... on Tree {
            entries {
              name
              type
            }
          }
        }
        plansTree: object(expression: "HEAD:plans") {
          ... on Tree {
            entries {
              name
              type
            }
          }
        }
        docsSpecsTree: object(expression: "HEAD:docs/specs") {
          ... on Tree {
            entries {
              name
              type
            }
          }
        }
      }
    }
  }
  rateLimit {
    remaining
    limit
    resetAt
    cost
  }
}
`;

function authHeaders(token, extra = {}) {
  return {
    Authorization: `Bearer ${token.trim()}`,
    Accept: 'application/vnd.github+json',
    ...extra
  };
}

export async function fetchDashboardData(token) {
  let cursor = null;
  let viewer = null;
  let rateLimit = null;
  const repos = [];
  let pages = 0;

  while (pages < 5) {
    pages += 1;
    const res = await fetch(GRAPHQL_ENDPOINT, {
      method: 'POST',
      headers: authHeaders(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        query: REPOS_QUERY,
        variables: { cursor }
      })
    });

    if (res.status === 401) {
      throw new Error('Token ไม่ถูกต้องหรือหมดอายุ กรุณาตรวจสอบในหน้าตั้งค่า');
    }
    if (!res.ok) {
      throw new Error(`GitHub API ตอบกลับสถานะ ${res.status}`);
    }

    const payload = await res.json();
    if (payload.errors && payload.errors.length > 0 && !payload.data?.viewer) {
      throw new Error(payload.errors[0].message || 'GraphQL error');
    }

    const v = payload.data?.viewer;
    if (!v) throw new Error('ไม่สามารถอ่านข้อมูลบัญชี GitHub ได้');

    viewer = { login: v.login, avatarUrl: v.avatarUrl };
    rateLimit = payload.data?.rateLimit || rateLimit;

    const nodes = v.repositories?.nodes || [];
    for (const repo of nodes) {
      if (repo) repos.push(repo);
    }

    const pageInfo = v.repositories?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo?.endCursor) break;
    cursor = pageInfo.endCursor;
  }

  return {
    viewer,
    repos,
    rateLimit,
    fetchedAt: new Date().toISOString()
  };
}

export async function fetchFileContent(token, repoFull, path) {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  const res = await fetch(`${REST_BASE}/repos/${repoFull}/contents/${encodedPath}`, {
    headers: authHeaders(token, { Accept: 'application/vnd.github.raw+json' })
  });

  if (!res.ok) {
    throw new Error(`โหลดไฟล์ไม่ได้ (HTTP ${res.status})`);
  }
  return await res.text();
}

export async function mergePullRequest(token, repoFull, prNumber, mergeMethod = 'squash') {
  const res = await fetch(`${REST_BASE}/repos/${repoFull}/pulls/${prNumber}/merge`, {
    method: 'PUT',
    headers: authHeaders(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ merge_method: mergeMethod })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || `Merge ไม่สำเร็จ (HTTP ${res.status})`);
  }
  return data;
}
