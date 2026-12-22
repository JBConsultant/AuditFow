import api, { route, type RequestInit, type Route } from '@forge/api';
import { kvs as storage } from '@forge/kvs';
import Resolver from '@forge/resolver';
import {
  buildAdaptiveChecklist,
  clusterResolutionPatterns,
  computeGovernanceRevisionSignature,
  createDemoWorkspaceData,
  DEFAULT_POLICY_RULES,
  evaluateIssueCompliance,
  executeSelfHealingSopPublish,
  formatDomainLabel,
  inferOperationalDomain,
  parseConfluencePolicy,
  redactSensitiveData,
  scoreResolutionEvidence,
  synthesizeFishboneAnalysis,
} from './services/auditEngine';
import type {
  AdaptiveChecklistItem,
  AuditReport,
  ClusteredTicketRecord,
  GovernanceState,
  JiraIssueInput,
  PolicyRule,
  PublishedSopRecord,
} from './types/audit';

/**
 * Recursively extracts plain text from Jira Cloud Atlassian Document Format (ADF)
 * or returns the input directly if it is already a string.
 */
function extractTextFromAdf(adf: unknown): string {
  if (!adf) {
    return '';
  }
  if (typeof adf === 'string') {
    return adf;
  }
  if (Array.isArray(adf)) {
    return adf.map(extractTextFromAdf).filter(Boolean).join(' ');
  }
  if (typeof adf === 'object') {
    const node = adf as { text?: string; content?: unknown[] };
    const parts: string[] = [];
    if (typeof node.text === 'string') {
      parts.push(node.text);
    }
    if (Array.isArray(node.content)) {
      parts.push(node.content.map(extractTextFromAdf).filter(Boolean).join(' '));
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }
  return '';
}

/**
 * Builds an Atlassian Document Format (ADF) comment payload for Jira v3 REST API.
 */
function buildAdfComment(heading: string, lines: string[]) {
  return {
    body: {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: heading,
              marks: [{ type: 'strong' }],
            },
          ],
        },
        ...lines.map((line) => ({
          type: 'paragraph',
          content: [{ type: 'text', text: line }],
        })),
      ],
    },
  };
}

/**
 * Detects Forge OAuth user-consent / authentication errors so background or
 * fallback operations can recover cleanly via `api.asApp()`.
 */
function isNeedsAuthError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const candidate = err as { name?: string; message?: string; code?: string };
  const combined = `${candidate.name ?? ''} ${candidate.code ?? ''} ${candidate.message ?? ''}`;
  return /NeedsAuthenticationError|NEEDS_AUTHENTICATION_ERR|User consent was required|consent/i.test(
    combined
  );
}

/**
 * Executes a Jira REST request as the current user for user-attributed actions,
 * falling back cleanly to `api.asApp()` if Forge raises a consent/auth error.
 */
async function requestJiraWithUserFallback(endpoint: Route, init?: RequestInit) {
  try {
    const res = await api.asUser().requestJira(endpoint, init);
    if (res.status === 401) {
      return api.asApp().requestJira(endpoint, init);
    }
    return res;
  } catch (err) {
    if (isNeedsAuthError(err)) {
      console.warn('User consent required for Jira request; falling back to api.asApp().');
      return api.asApp().requestJira(endpoint, init);
    }
    throw err;
  }
}

/**
 * Executes a Confluence REST request as the current user for user-attributed
 * authoring, falling back cleanly to `api.asApp()` on `NEEDS_AUTHENTICATION_ERR`.
 */
async function requestConfluenceWithUserFallback(endpoint: Route, init?: RequestInit) {
  try {
    const res = await api.asUser().requestConfluence(endpoint, init);
    if (res.status === 401 || res.status === 403) {
      return api.asApp().requestConfluence(endpoint, init);
    }
    return res;
  } catch (err) {
    if (isNeedsAuthError(err)) {
      console.warn('User consent required for Confluence request; falling back to api.asApp().');
      return api.asApp().requestConfluence(endpoint, init);
    }
    throw err;
  }
}

/**
 * Posts a structured compliance audit comment onto a Jira issue (user-attributed
 * when consented, falling back to `api.asApp()` on consent errors).
 */
async function postJiraAuditComment(
  issueKey: string,
  heading: string,
  lines: string[]
): Promise<void> {
  try {
    await requestJiraWithUserFallback(route`/rest/api/3/issue/${issueKey}/comment`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildAdfComment(heading, lines)),
    });
  } catch (err) {
    console.warn(`Failed to post Jira comment on ${issueKey}:`, err);
  }
}

/**
 * Updates the per-project blocker index (`blockers:${projectKey}`) in Forge storage.
 */
async function updateProjectBlockerIndex(
  projectKey: string,
  issueKey: string,
  isBlocked: boolean
): Promise<void> {
  const storageKey = `blockers:${projectKey}`;
  const existing = ((await storage.get(storageKey)) as string[] | undefined) ?? [];
  const nextSet = new Set(existing);

  if (isBlocked) {
    nextSet.add(issueKey);
  } else {
    nextSet.delete(issueKey);
  }

  await storage.set(storageKey, Array.from(nextSet));
}

/**
 * Fetches active compliance SOP rules from Confluence v2 API, falling back to
 * DEFAULT_POLICY_RULES if no custom policy page is found.
 */
async function loadConfluencePolicy(policyPageId?: string): Promise<{
  rules: PolicyRule[];
  title: string;
  pageId?: string;
}> {
  try {
    if (policyPageId) {
      const res = await api
        .asApp()
        .requestConfluence(route`/wiki/api/v2/pages/${policyPageId}?body-format=storage`, {
          headers: { Accept: 'application/json' },
        });
      if (res.ok) {
        const page = (await res.json()) as {
          id: string;
          title: string;
          body?: { storage?: { value?: string } };
        };
        const bodyHtml = page.body?.storage?.value ?? '';
        const rules = parseConfluencePolicy(bodyHtml, page.title, page.id);
        return { rules, title: page.title, pageId: page.id };
      }
    }

    const listRes = await api
      .asApp()
      .requestConfluence(route`/wiki/api/v2/pages?limit=5&body-format=storage`, {
        headers: { Accept: 'application/json' },
      });

    if (listRes.ok) {
      const data = (await listRes.json()) as {
        results?: Array<{
          id: string;
          title: string;
          body?: { storage?: { value?: string } };
        }>;
      };
      const pages = data.results ?? [];
      const sopPage =
        pages.find((p) => /policy|compliance|sop|governance|audit/i.test(p.title)) ?? pages[0];

      if (sopPage) {
        const bodyHtml = sopPage.body?.storage?.value ?? '';
        const rules = parseConfluencePolicy(bodyHtml, sopPage.title, sopPage.id);
        return { rules, title: sopPage.title, pageId: sopPage.id };
      }
    }
  } catch (err) {
    console.warn('Confluence policy lookup failed, using default enterprise rules:', err);
  }

  return {
    rules: DEFAULT_POLICY_RULES,
    title: 'Living Enterprise Governance SOP (Default)',
  };
}

/**
 * Fetches a Jira issue (including issueType and subtasks) via `api.asApp()`
 * for background/workspace audits and normalizes it for the audit engine.
 */
async function fetchNormalizedJiraIssue(issueKey: string): Promise<JiraIssueInput> {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, {
    headers: { Accept: 'application/json' },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Jira API returned ${res.status} for ${issueKey}: ${errText}`);
  }

  const issue = (await res.json()) as {
    key: string;
    fields?: {
      summary?: string;
      description?: unknown;
      status?: { name?: string };
      issuetype?: { name?: string };
      labels?: string[];
      subtasks?: Array<{
        key: string;
        fields?: { summary?: string; status?: { name?: string } };
      }>;
    };
  };

  return {
    key: issue.key ?? issueKey,
    summary: issue.fields?.summary ?? '',
    description: extractTextFromAdf(issue.fields?.description),
    status: issue.fields?.status?.name ?? 'Unknown',
    issueType: issue.fields?.issuetype?.name,
    labels: issue.fields?.labels ?? [],
    subtasks: (issue.fields?.subtasks ?? []).map((st) => ({
      key: st.key,
      summary: st.fields?.summary ?? '',
      status: st.fields?.status?.name ?? 'Unknown',
    })),
  };
}

/**
 * Rovo & MCP Action: `get-adaptive-checklist`
 * Returns the inferred operational domain, 9-vs-1 verified resolution distribution,
 * documented exceptions, and Live Adaptive Checklist for a project or issue.
 */
export const getAdaptiveChecklist = async (payload: {
  projectKey?: string;
  issueKey?: string;
  inputs?: { projectKey?: string; issueKey?: string };
}) => {
  const issueKey = payload?.issueKey ?? payload?.inputs?.issueKey;
  const rawProjectKey = payload?.projectKey ?? payload?.inputs?.projectKey;
  const projectKey = (
    rawProjectKey ||
    (issueKey && issueKey.includes('-') ? issueKey.split('-')[0] : 'UNKNOWN')
  ).toUpperCase();

  const governance = (await storage.get(`governance:${projectKey}`)) as GovernanceState | undefined;
  const existingReport = issueKey
    ? ((await storage.get(`audit:${issueKey}`)) as AuditReport | undefined)
    : undefined;

  const domain =
    existingReport?.inferredDomain ??
    governance?.inferredDomain ??
    inferOperationalDomain({ projectKey });

  const checklist =
    existingReport?.checklist ??
    buildAdaptiveChecklist(domain, governance?.clusterSummary, DEFAULT_POLICY_RULES);

  return {
    projectKey,
    issueKey: issueKey ?? null,
    inferredDomain: domain,
    domainLabel: formatDomainLabel(domain),
    clusterSummary: governance?.clusterSummary ?? null,
    checklist,
  };
};

/**
 * Rovo & MCP Action: `audit-jira-compliance`
 * Audits a Jira/JSM parent issue and its subtasks into a cumulative technical
 * spec against active Confluence SOPs, persists the report, updates the project
 * blocker index, and posts a comment if deviations are detected.
 */
export const auditJiraCompliance = async (payload: {
  issueKey?: string;
  policyPageId?: string;
  inputs?: { issueKey?: string; policyPageId?: string };
}): Promise<AuditReport> => {
  const issueKey = payload?.issueKey ?? payload?.inputs?.issueKey;
  const policyPageId = payload?.policyPageId ?? payload?.inputs?.policyPageId;

  if (!issueKey) {
    throw new Error('Missing required input: issueKey');
  }

  const [issueData, policy] = await Promise.all([
    fetchNormalizedJiraIssue(issueKey),
    loadConfluencePolicy(policyPageId),
  ]);

  const baseReport = evaluateIssueCompliance(
    issueData,
    policy.rules,
    policy.title,
    policy.pageId
  );

  // Enrich checklist with project-level 9-vs-1 cluster frequencies if available
  const governance = (await storage.get(`governance:${baseReport.projectKey}`)) as
    | GovernanceState
    | undefined;
  const previousReport = (await storage.get(`audit:${baseReport.issueKey}`)) as
    | AuditReport
    | undefined;

  const checklist =
    previousReport?.checklist ??
    buildAdaptiveChecklist(
      baseReport.inferredDomain ?? 'SOFTWARE_ENGINEERING',
      governance?.clusterSummary,
      policy.rules
    );

  const report: AuditReport = {
    ...baseReport,
    checklist,
  };

  await storage.set(`audit:${report.issueKey}`, report);
  await updateProjectBlockerIndex(
    report.projectKey,
    report.issueKey,
    report.complianceStatus === 'BLOCKED_HUMAN_GATE'
  );

  if (report.complianceStatus === 'BLOCKED_HUMAN_GATE') {
    const failedLines = report.findings
      .filter((f) => f.status !== 'PASS')
      .map((f) => `[${f.status}] ${f.ruleCode} (${f.severity}): ${f.detail} — ${f.citation}`);

    await postJiraAuditComment(
      report.issueKey,
      `AuditFlow Compliance Gate: BLOCKED (Risk Score: ${report.riskScore}/100)`,
      [
        `Inferred Domain: ${formatDomainLabel(report.inferredDomain ?? 'SOFTWARE_ENGINEERING')}`,
        `Policy Source: ${report.policySourceTitle}`,
        'Human-in-the-Loop sign-off is required in the AuditFlow Operator Checklist & Gate panel.',
        ...failedLines,
      ]
    );
  }

  return report;
};

/**
 * Rovo & MCP Action: `check-policy-blockers`
 * Checks whether a project or specific issue has unresolved `BLOCKED_HUMAN_GATE`
 * items so external IDE agents can halt risky deployments before release.
 */
export const checkPolicyBlockers = async (payload: {
  projectKey?: string;
  issueKey?: string;
  inputs?: { projectKey?: string; issueKey?: string };
}) => {
  const projectKey = (payload?.projectKey ?? payload?.inputs?.projectKey ?? '').toUpperCase();
  const specificIssueKey = payload?.issueKey ?? payload?.inputs?.issueKey;

  if (!projectKey && !specificIssueKey) {
    throw new Error('Missing required input: projectKey or issueKey');
  }

  const keysToCheck: string[] = specificIssueKey
    ? [specificIssueKey]
    : (((await storage.get(`blockers:${projectKey}`)) as string[] | undefined) ?? []);

  const blockers: AuditReport[] = [];

  for (const key of keysToCheck) {
    const report = (await storage.get(`audit:${key}`)) as AuditReport | undefined;
    if (report && report.complianceStatus === 'BLOCKED_HUMAN_GATE') {
      blockers.push({
        ...report,
        reviewerNote: report.reviewerNote
          ? redactSensitiveData(report.reviewerNote).redactedText
          : undefined,
        findings: report.findings.map((f) => ({
          ...f,
          detail: redactSensitiveData(f.detail).redactedText,
        })),
      });
    }
  }

  return {
    projectKey: projectKey || (specificIssueKey?.split('-')[0] ?? 'UNKNOWN'),
    hasBlockers: blockers.length > 0,
    blockerCount: blockers.length,
    blockers,
  };
};

/**
 * Rovo & MCP Action: `redact-sensitive-payload`
 * Sanitizes PII, financial identifiers, and secrets before returning data
 * to external MCP clients or audit logs.
 */
export const redactSensitivePayload = async (payload: {
  rawText?: string;
  inputs?: { rawText?: string };
}) => {
  const rawText = payload?.rawText ?? payload?.inputs?.rawText ?? '';
  const result = redactSensitiveData(rawText);

  return {
    ...result,
    auditedAt: new Date().toISOString(),
  };
};

const DEFAULT_CONFLUENCE_BASE_URL = 'https://one-atlas-osio.atlassian.net/wiki';

/**
 * Extracts `createdPage._links.base + createdPage._links.webui`, or falls back
 * to `https://one-atlas-osio.atlassian.net/wiki/spaces/${selectedSpaceKey}/pages/${created.id}`.
 */
function buildConfluencePageUrl(
  created: { id: string; _links?: { base?: string; webui?: string } },
  spaceKey?: string
): string {
  const base = created._links?.base;
  const webui = created._links?.webui;

  if (base && webui) {
    return `${base.replace(/\/$/, '')}${webui.startsWith('/') ? webui : `/${webui}`}`;
  }

  if (webui) {
    const normalizedWebui = webui.startsWith('/wiki/')
      ? webui.slice('/wiki'.length)
      : webui.startsWith('/')
        ? webui
        : `/${webui}`;
    return `${DEFAULT_CONFLUENCE_BASE_URL}${normalizedWebui}`;
  }

  if (spaceKey) {
    return `${DEFAULT_CONFLUENCE_BASE_URL}/spaces/${encodeURIComponent(spaceKey)}/pages/${created.id}`;
  }

  return `${DEFAULT_CONFLUENCE_BASE_URL}/pages/viewpage.action?pageId=${created.id}`;
}

/**
 * Creates a Confluence page via `POST /wiki/rest/api/content` (`type: 'page'`)
 * using `api.asUser().requestConfluence` first (falling back to `api.asApp()`),
 * and falls back to `POST /wiki/api/v2/pages` if needed.
 */
async function createConfluencePageWithFallback(params: {
  spaceId: string;
  spaceKey: string;
  title: string;
  storageHtml: string;
}): Promise<{ ok: boolean; status: number; pageId?: string; url?: string }> {
  if (params.spaceKey) {
    const v1Res = await requestConfluenceWithUserFallback(route`/wiki/rest/api/content`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'page',
        title: params.title,
        space: { key: params.spaceKey },
        body: {
          storage: {
            value: params.storageHtml,
            representation: 'storage',
          },
        },
      }),
    });

    if (v1Res.ok) {
      const created = (await v1Res.json()) as {
        id: string;
        _links?: { base?: string; webui?: string };
      };
      return {
        ok: true,
        status: v1Res.status,
        pageId: created.id,
        url: buildConfluencePageUrl(created, params.spaceKey),
      };
    }
  }

  const v2Res = await requestConfluenceWithUserFallback(route`/wiki/api/v2/pages`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      spaceId: params.spaceId,
      status: 'current',
      title: params.title,
      body: {
        representation: 'storage',
        value: params.storageHtml,
      },
    }),
  });

  if (v2Res.ok) {
    const created = (await v2Res.json()) as {
      id: string;
      _links?: { base?: string; webui?: string };
    };
    return {
      ok: true,
      status: v2Res.status,
      pageId: created.id,
      url: buildConfluencePageUrl(created, params.spaceKey),
    };
  }

  return { ok: false, status: v2Res.status };
}

/**
 * Multi-strategy Confluence space discovery:
 * 1) `api.asUser().requestConfluence('/wiki/api/v2/spaces?limit=50')`
 * 2) `api.asApp().requestConfluence('/wiki/api/v2/spaces?limit=50')`
 * 3) `api.asUser().requestConfluence('/wiki/rest/api/space?limit=50')`
 * Matches `targetSpaceKey` case-insensitively, or picks the first non-archived
 * `global` / `team` space (ignoring personal `~` spaces unless none else exist).
 */
async function resolveConfluenceSpaceId(spaceKey?: string): Promise<{
  spaceId: string;
  spaceKey: string;
  spaceName: string;
} | null> {
  type SpaceSummary = {
    id: string | number;
    key?: string;
    name: string;
    type?: string;
    status?: string;
  };

  const fetchSpacesList = async (
    endpoint: Route,
    mode: 'app' | 'user'
  ): Promise<SpaceSummary[]> => {
    try {
      const client = mode === 'app' ? api.asApp() : api.asUser();
      const res = await client.requestConfluence(endpoint, {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        return [];
      }
      const data = (await res.json()) as { results?: SpaceSummary[] };
      return data.results ?? [];
    } catch {
      return [];
    }
  };

  const pickPreferred = (spaces: SpaceSummary[]) => {
    if (spaces.length === 0) {
      return null;
    }

    const activeSpaces = spaces.filter((s) => s.status !== 'archived');
    const pool = activeSpaces.length > 0 ? activeSpaces : spaces;

    if (spaceKey) {
      const targetUpper = spaceKey.trim().toUpperCase();
      const exactMatch = pool.find((s) => (s.key ?? '').trim().toUpperCase() === targetUpper);
      if (exactMatch) {
        return {
          spaceId: String(exactMatch.id),
          spaceKey: (exactMatch.key ?? spaceKey).trim(),
          spaceName: exactMatch.name,
        };
      }
    }

    const chosen = pool.find((s) => Boolean(s.key)) ?? pool[0];

    return {
      spaceId: String(chosen.id),
      spaceKey: (chosen.key ?? '').trim(),
      spaceName: chosen.name,
    };
  };

  const strategies: Array<{ endpoint: Route; mode: 'user' | 'app' }> = [
    { endpoint: route`/wiki/rest/api/space?limit=50`, mode: 'user' },
    { endpoint: route`/wiki/api/v2/spaces?limit=50`, mode: 'user' },
    { endpoint: route`/wiki/rest/api/space?limit=50`, mode: 'app' },
    { endpoint: route`/wiki/api/v2/spaces?limit=50`, mode: 'app' },
  ];

  for (const strategy of strategies) {
    const spaces = await fetchSpacesList(strategy.endpoint, strategy.mode);
    const picked = pickPreferred(spaces);
    if (picked) {
      return picked;
    }
  }

  return null;
}

/**
 * Rovo & MCP Action: `publish-audit-certificate`
 * Publishes either:
 *  - an approved Living SOP & Fishbone Root-Cause Analysis (when `projectKey` is provided), OR
 *  - an Issue Compliance Verification Certificate (when `issueKey` is provided).
 * Zero-config & self-healing: automatically discovers a Confluence space, or
 * falls back cleanly to `AUDITFLOW_VERIFIED_REGISTRY` when Confluence is
 * uninitialized (401/403/no spaces).
 */
export const publishAuditCertificate = async (payload: {
  issueKey?: string;
  projectKey?: string;
  spaceKey?: string;
  exceptionJustificationNote?: string;
  inputs?: { issueKey?: string; projectKey?: string; spaceKey?: string };
}) => {
  const issueKey = payload?.issueKey ?? payload?.inputs?.issueKey;
  const projectKey = (payload?.projectKey ?? payload?.inputs?.projectKey)?.toUpperCase();
  const spaceKey = payload?.spaceKey ?? payload?.inputs?.spaceKey;

  if (!issueKey && !projectKey) {
    throw new Error('Missing required input: issueKey or projectKey');
  }

  const resolvedSpace = await resolveConfluenceSpaceId(spaceKey);

  // Branch 1: Publish Living SOP & Fishbone Root-Cause Report for a project
  if (projectKey && !issueKey) {
    const governance = (await storage.get(`governance:${projectKey}`)) as
      | GovernanceState
      | undefined;
    if (!governance) {
      throw new Error(
        `No Governance Board data found for project ${projectKey}. Seed or audit issues first.`
      );
    }

    const effectiveGov: GovernanceState =
      payload.exceptionJustificationNote !== undefined
        ? {
            ...governance,
            exceptionJustificationNote: payload.exceptionJustificationNote.trim() || undefined,
          }
        : governance;

    const existingSops =
      ((await storage.get(`published_sops:${projectKey}`)) as PublishedSopRecord[] | undefined) ??
      [];
    const nextVersion = existingSops.length + 1;
    const revisionSignature = computeGovernanceRevisionSignature(effectiveGov);

    const newRecord = await executeSelfHealingSopPublish(
      effectiveGov,
      nextVersion,
      revisionSignature,
      async ({ title, storageHtml }) => {
        if (!resolvedSpace) {
          return { ok: false, status: 404 };
        }
        return createConfluencePageWithFallback({
          spaceId: resolvedSpace.spaceId,
          spaceKey: resolvedSpace.spaceKey,
          title,
          storageHtml,
        });
      }
    );

    const nextSops = [newRecord, ...existingSops];
    await storage.set(`published_sops:${projectKey}`, nextSops);

    const updatedGov: GovernanceState = {
      ...effectiveGov,
      livingSopUrl: newRecord.url || undefined,
      publishedRevisionSignature: revisionSignature,
      latestSopVersion: nextVersion,
      lastUpdated: newRecord.publishedAt,
    };
    await storage.set(`governance:${projectKey}`, updatedGov);

    return {
      projectKey,
      livingSopUrl: newRecord.url,
      pageId: newRecord.pageId,
      storageMode: newRecord.storageMode,
      confluencePendingSync: newRecord.confluencePendingSync,
      governance: updatedGov,
      latestSop: newRecord,
      publishedSops: nextSops,
    };
  }

  // Branch 2: Publish Issue Compliance Verification Certificate
  const targetIssueKey = issueKey!;
  const report = (await storage.get(`audit:${targetIssueKey}`)) as AuditReport | undefined;
  if (!report) {
    throw new Error(`No audit report found for ${targetIssueKey}. Run an audit first.`);
  }

  if (
    report.complianceStatus !== 'COMPLIANT' &&
    report.complianceStatus !== 'APPROVED_BY_HUMAN'
  ) {
    throw new Error(
      `Cannot publish certificate for ${targetIssueKey}: current status is ${report.complianceStatus}.`
    );
  }

  const findingsRows = report.findings
    .map(
      (f) =>
        `<tr><td>${f.ruleCode}</td><td>${f.status}</td><td>${f.severity}</td><td>${redactSensitiveData(f.detail).redactedText}</td></tr>`
    )
    .join('');

  const storageBody = `
    <h2>AuditFlow Compliance Verification Certificate</h2>
    <p><strong>Jira Issue:</strong> ${report.issueKey}</p>
    <p><strong>Inferred Domain:</strong> ${formatDomainLabel(report.inferredDomain ?? 'SOFTWARE_ENGINEERING')}</p>
    <p><strong>Compliance Status:</strong> ${report.complianceStatus}</p>
    <p><strong>Risk Score:</strong> ${report.riskScore} / 100</p>
    <p><strong>Policy Source:</strong> ${report.policySourceTitle}</p>
    <p><strong>Evaluated At:</strong> ${report.evaluatedAt}</p>
    ${report.subtaskSpecSummary ? `<p><strong>Cumulative Spec:</strong> ${redactSensitiveData(report.subtaskSpecSummary).redactedText}</p>` : ''}
    ${report.approvedBy ? `<p><strong>Approved By:</strong> ${report.approvedBy}</p>` : ''}
    ${report.reviewerNote ? `<p><strong>Reviewer Note:</strong> ${redactSensitiveData(report.reviewerNote).redactedText}</p>` : ''}
    <h3>Rule-by-Rule Findings</h3>
    <table>
      <thead><tr><th>Rule</th><th>Status</th><th>Severity</th><th>Detail</th></tr></thead>
      <tbody>${findingsRows}</tbody>
    </table>
  `.trim();

  let certificateUrl = '';
  let pageId = `registry-cert-${targetIssueKey.toLowerCase()}`;
  let confluencePendingSync = true;

  if (resolvedSpace) {
    try {
      const created = await createConfluencePageWithFallback({
        spaceId: resolvedSpace.spaceId,
        spaceKey: resolvedSpace.spaceKey,
        title: `AuditFlow Certificate — ${report.issueKey} (${new Date().toISOString().slice(0, 10)})`,
        storageHtml: storageBody,
      });

      if (created.ok && created.pageId && created.url) {
        pageId = created.pageId;
        certificateUrl = created.url;
        confluencePendingSync = false;
      }
    } catch {
      // Fall back cleanly to Verified Registry when Confluence is uninitialized
    }
  }

  if (confluencePendingSync) {
    certificateUrl = `auditflow://verified-certificate/${targetIssueKey}`;
  }

  const updatedReport: AuditReport = {
    ...report,
    certificateUrl,
  };

  await storage.set(`audit:${targetIssueKey}`, updatedReport);
  await postJiraAuditComment(
    targetIssueKey,
    'AuditFlow Compliance Certificate Published',
    [
      confluencePendingSync
        ? `Stored in AuditFlow Verified Registry (${certificateUrl}) — Confluence sync pending.`
        : `Confluence Certificate: ${certificateUrl}`,
      `Status: ${updatedReport.complianceStatus} (Risk Score: ${updatedReport.riskScore}/100)`,
    ]
  );

  return {
    issueKey: targetIssueKey,
    certificateUrl,
    pageId,
    confluencePendingSync,
    report: updatedReport,
  };
};

/**
 * Forge UI Kit Resolver for `jira:issuePanel` & `jira:projectPage` (`panel-fn`).
 */
const resolver = new Resolver();

resolver.define('getAuditState', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key ?? 'UNKNOWN';
  const projectKey = issueKey.includes('-') ? issueKey.split('-')[0].toUpperCase() : 'UNKNOWN';
  const [report, governance] = await Promise.all([
    storage.get(`audit:${issueKey}`) as Promise<AuditReport | undefined>,
    storage.get(`governance:${projectKey}`) as Promise<GovernanceState | undefined>,
  ]);

  return {
    issueKey,
    projectKey,
    report: report ?? null,
    distributionLabel: governance?.clusterSummary.distributionLabel ?? null,
  };
});

resolver.define('runManualAudit', async ({ payload, context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) {
    throw new Error('Unable to determine Jira issue key from panel context.');
  }
  const policyPageId = (payload as { policyPageId?: string } | undefined)?.policyPageId;
  return auditJiraCompliance({ issueKey, policyPageId });
});

resolver.define('saveChecklistProgress', async ({ payload, context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) {
    throw new Error('Unable to determine Jira issue key from panel context.');
  }

  const { checklist, resolutionNote } = (payload ?? {}) as {
    checklist?: AdaptiveChecklistItem[];
    resolutionNote?: string;
  };

  const existing = (await storage.get(`audit:${issueKey}`)) as AuditReport | undefined;
  if (!existing) {
    throw new Error(`No audit report found for ${issueKey}. Run an audit first.`);
  }

  const combinedNotes = [
    resolutionNote ?? '',
    ...(checklist ?? []).map((c) => c.operatorNote ?? ''),
  ]
    .join(' ')
    .trim();

  const evidence = scoreResolutionEvidence(combinedNotes, checklist);

  const updated: AuditReport = {
    ...existing,
    checklist: checklist ?? existing.checklist,
    evidenceScore: evidence.score,
    evidenceStatus: evidence.status,
    evaluatedAt: new Date().toISOString(),
  };

  await storage.set(`audit:${issueKey}`, updated);

  // Feed verified or excluded resolution back into the project's Governance Board
  const gov = (await storage.get(`governance:${existing.projectKey}`)) as
    | GovernanceState
    | undefined;
  if (gov) {
    const hasVariation = (checklist ?? []).some((c) => c.status === 'VARIATION');
    const newRecord: ClusteredTicketRecord = {
      issueKey,
      summary: `Operator Checklist Submission (${issueKey})`,
      domain: existing.inferredDomain ?? gov.inferredDomain,
      route: hasVariation ? 'DOCUMENTED_EXCEPTION' : 'STANDARD_ROUTE',
      evidenceScore: evidence.score,
      evidenceStatus: evidence.status,
      resolutionNote: combinedNotes || 'No detail provided',
      subtaskCount: 0,
      closedAt: new Date().toISOString(),
    };

    const allRecords = [
      ...gov.verifiedRecords.filter((r) => r.issueKey !== issueKey),
      ...gov.excludedRecords.filter((r) => r.issueKey !== issueKey),
      newRecord,
    ];
    const clusterSummary = clusterResolutionPatterns(
      allRecords,
      gov.inferredDomain,
      gov.clusterSummary.clusterName
    );
    const fishbone = synthesizeFishboneAnalysis(allRecords, gov.clusterSummary.clusterName);

    const nextGov: GovernanceState = {
      ...gov,
      clusterSummary,
      fishbone,
      verifiedRecords: allRecords.filter((r) => r.evidenceStatus === 'VERIFIED'),
      excludedRecords: allRecords.filter((r) => r.evidenceStatus === 'LOW_EVIDENCE_EXCLUDED'),
      lastUpdated: new Date().toISOString(),
    };
    await storage.set(`governance:${existing.projectKey}`, nextGov);
  }

  return {
    report: updated,
    evidence,
  };
});

resolver.define('submitHumanDecision', async ({ payload, context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) {
    throw new Error('Unable to determine Jira issue key from panel context.');
  }

  const { decision, reviewerNote } = (payload ?? {}) as {
    decision?: 'APPROVED_BY_HUMAN' | 'REJECTED_BY_HUMAN';
    reviewerNote?: string;
  };

  if (decision !== 'APPROVED_BY_HUMAN' && decision !== 'REJECTED_BY_HUMAN') {
    throw new Error('Invalid decision. Must be APPROVED_BY_HUMAN or REJECTED_BY_HUMAN.');
  }

  const existing = (await storage.get(`audit:${issueKey}`)) as AuditReport | undefined;
  if (!existing) {
    throw new Error(`No audit report found for ${issueKey}. Run an audit first.`);
  }

  const reviewerId = context?.accountId ? `Account ${context.accountId}` : 'Human Reviewer';
  const updated: AuditReport = {
    ...existing,
    complianceStatus: decision,
    approvedBy: reviewerId,
    reviewerNote: reviewerNote?.trim() || undefined,
    evaluatedAt: new Date().toISOString(),
  };

  await storage.set(`audit:${issueKey}`, updated);
  await updateProjectBlockerIndex(
    updated.projectKey,
    updated.issueKey,
    decision === 'REJECTED_BY_HUMAN'
  );

  await postJiraAuditComment(
    issueKey,
    `AuditFlow Human-in-the-Loop Decision: ${decision}`,
    [
      `Reviewer: ${reviewerId}`,
      `Note: ${updated.reviewerNote ?? 'No additional note provided.'}`,
      `Risk Score at Review: ${updated.riskScore}/100`,
    ]
  );

  return updated;
});

resolver.define('publishCertificateFromPanel', async ({ payload, context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) {
    throw new Error('Unable to determine Jira issue key from panel context.');
  }
  const spaceKey = (payload as { spaceKey?: string } | undefined)?.spaceKey;
  return publishAuditCertificate({ issueKey, spaceKey });
});

/**
 * 1-Click Multi-Industry Demo Seeder shared by both Surface A and Surface B.
 */
async function executeDemoSeed(projectKey: string, issueKey?: string) {
  let issueInput: JiraIssueInput | undefined;
  if (issueKey) {
    try {
      issueInput = await fetchNormalizedJiraIssue(issueKey);
    } catch {
      issueInput = {
        key: issueKey,
        summary: 'Demo Production Rollout & Procurement ($12,500)',
        description:
          'Requested $12,500 vendor observability upgrade pending VP Finance & CISO sign-off.',
        status: 'In Progress',
        issueType: 'Story',
        labels: ['demo-audit'],
        amount: 12500,
        approverMentioned: false,
      };
    }
    issueInput = {
      ...issueInput,
      amount: issueInput.amount ?? 12500,
      approverMentioned: false,
    };
  }

  const { governance, currentIssueReport } = createDemoWorkspaceData(projectKey, issueInput);

  await storage.set(`governance:${projectKey}`, governance);
  await storage.set(`audit:${currentIssueReport.issueKey}`, currentIssueReport);
  await updateProjectBlockerIndex(
    projectKey,
    currentIssueReport.issueKey,
    currentIssueReport.complianceStatus === 'BLOCKED_HUMAN_GATE'
  );

  return { governance, currentIssueReport };
}

resolver.define('seedDemoWorkspace', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key;
  const projectKey = (
    context?.extension?.project?.key ??
    (issueKey && issueKey.includes('-') ? issueKey.split('-')[0] : 'DEMO')
  ).toUpperCase();

  return executeDemoSeed(projectKey, issueKey);
});

resolver.define('seedDemoScenario', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key;
  const projectKey = (
    context?.extension?.project?.key ??
    (issueKey && issueKey.includes('-') ? issueKey.split('-')[0] : 'DEMO')
  ).toUpperCase();

  const { currentIssueReport } = await executeDemoSeed(projectKey, issueKey);
  return currentIssueReport;
});

resolver.define('getGovernanceBoard', async ({ context }) => {
  const projectKey = (context?.extension?.project?.key ?? 'DEMO').toUpperCase();
  const [governance, publishedSops] = await Promise.all([
    storage.get(`governance:${projectKey}`) as Promise<GovernanceState | undefined>,
    storage.get(`published_sops:${projectKey}`) as Promise<PublishedSopRecord[] | undefined>,
  ]);

  return {
    projectKey,
    governance: governance ?? null,
    publishedSops: publishedSops ?? [],
  };
});

resolver.define('approveGovernanceSop', async ({ payload, context }) => {
  const projectKey = (context?.extension?.project?.key ?? 'DEMO').toUpperCase();
  const { exceptionJustificationNote } = (payload ?? {}) as {
    exceptionJustificationNote?: string;
  };

  const governance = (await storage.get(`governance:${projectKey}`)) as GovernanceState | undefined;
  if (!governance) {
    throw new Error(`No Governance Board data found for ${projectKey}. Seed or audit first.`);
  }

  const reviewerId = context?.accountId ? `Account ${context.accountId}` : 'Supervisor Reviewer';
  const updated: GovernanceState = {
    ...governance,
    sopStatus: 'APPROVED_STANDARD_SOP',
    exceptionJustificationNote:
      exceptionJustificationNote?.trim() ?? governance.exceptionJustificationNote,
    approvedBy: reviewerId,
    lastUpdated: new Date().toISOString(),
  };

  await storage.set(`governance:${projectKey}`, updated);
  return updated;
});

resolver.define('flagMisclassifiedTicket', async ({ payload, context }) => {
  const projectKey = (context?.extension?.project?.key ?? 'DEMO').toUpperCase();
  const { targetIssueKey } = (payload ?? {}) as { targetIssueKey?: string };

  if (!targetIssueKey) {
    throw new Error('Missing targetIssueKey');
  }

  const governance = (await storage.get(`governance:${projectKey}`)) as GovernanceState | undefined;
  if (!governance) {
    throw new Error(`No Governance Board data found for ${projectKey}.`);
  }

  const toggleFlag = (records: ClusteredTicketRecord[]) =>
    records.map((r) =>
      r.issueKey === targetIssueKey
        ? { ...r, flaggedMisclassified: !r.flaggedMisclassified }
        : r
    );

  const updated: GovernanceState = {
    ...governance,
    verifiedRecords: toggleFlag(governance.verifiedRecords),
    excludedRecords: toggleFlag(governance.excludedRecords),
    lastUpdated: new Date().toISOString(),
  };

  await storage.set(`governance:${projectKey}`, updated);
  return updated;
});

resolver.define('publishLivingSop', async ({ payload, context }) => {
  const projectKey = (context?.extension?.project?.key ?? 'DEMO').toUpperCase();
  const { spaceKey, exceptionJustificationNote } = (payload ?? {}) as {
    spaceKey?: string;
    exceptionJustificationNote?: string;
  };
  return publishAuditCertificate({ projectKey, spaceKey, exceptionJustificationNote });
});

export const panelHandler = resolver.getDefinitions();
