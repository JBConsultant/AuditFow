import type {
  AdaptiveChecklistItem,
  AuditFinding,
  AuditReport,
  ClusteredTicketRecord,
  EvidenceScoreResult,
  FishboneAnalysis,
  FishboneCategory,
  FishboneCause,
  GovernanceState,
  JiraIssueInput,
  OperationalDomain,
  PatternClusterSummary,
  PolicyRule,
  RedactionResult,
  SeverityLevel,
} from '../types/audit';

/**
 * Default enterprise governance baseline rules used when no custom Confluence
 * policy page is linked or when a linked page contains no extractable rules.
 */
export const DEFAULT_POLICY_RULES: PolicyRule[] = [
  {
    id: 'default-fin-01',
    code: 'POL-FIN-01',
    title: 'Procurement Spend Threshold ($5,000)',
    maxAmount: 5000,
    requiredApprovalRole: 'VP Finance',
    requiredEvidenceKeywords: ['vendor quote', 'budget', 'invoice', 'procurement'],
    severity: 'CRITICAL',
  },
  {
    id: 'default-sec-02',
    code: 'POL-SEC-02',
    title: 'Security & Risk Review Sign-Off',
    requiredApprovalRole: 'CISO',
    requiredEvidenceKeywords: ['security review', 'soc2', 'risk assessment', 'penetration'],
    severity: 'HIGH',
  },
  {
    id: 'default-chg-03',
    code: 'POL-CHG-03',
    title: 'Production Change & Rollback Evidence',
    requiredApprovalRole: 'CAB',
    requiredEvidenceKeywords: ['rollback', 'test plan', 'monitoring'],
    severity: 'MEDIUM',
  },
];

/** Numeric risk weights added per FAIL finding by severity. */
const FAIL_WEIGHTS: Record<SeverityLevel, number> = {
  CRITICAL: 45,
  HIGH: 30,
  MEDIUM: 20,
  LOW: 10,
};

/** Numeric risk weights added per WARNING finding by severity. */
const WARNING_WEIGHTS: Record<SeverityLevel, number> = {
  CRITICAL: 20,
  HIGH: 15,
  MEDIUM: 10,
  LOW: 5,
};

/** Low-effort closure phrases rejected by the Evidence Quality Gatekeeper. */
const LOW_EFFORT_PHRASES = [
  'done',
  'resolved',
  'fixed',
  'closed',
  'completed',
  'ok',
  'lgtm',
  'ya quedo',
  'ya quedó',
  'se resolvio',
  'se resolvió',
  'listo',
  'arreglado',
];

/**
 * Strips Confluence Storage Format XML / HTML tags into readable plain text lines.
 */
function stripHtmlToLines(htmlOrStorageBody: string): string[] {
  if (!htmlOrStorageBody) {
    return [];
  }

  const normalized = htmlOrStorageBody
    .replace(/<\/(p|li|h[1-6]|tr|div|br)\s*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"');

  return normalized
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0);
}

/**
 * Extracts a dollar amount (e.g., "$5,000", "$12,500.50", or "USD 10000") from text.
 */
export function extractMonetaryAmount(text: string): number | undefined {
  const match = text.match(/(?:\$|USD\s*)(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i);
  if (!match) {
    return undefined;
  }
  const numeric = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(numeric) ? numeric : undefined;
}

/**
 * Zero-Setup Business Domain Inference:
 * Automatically detects the operational context from project key, issue type,
 * summary, description, and subtasks without manual configuration.
 */
export function inferOperationalDomain(input: {
  projectKey?: string;
  issueType?: string;
  summary?: string;
  description?: string;
  subtasks?: string[];
}): OperationalDomain {
  const corpus = [
    input.projectKey ?? '',
    input.issueType ?? '',
    input.summary ?? '',
    input.description ?? '',
    ...(input.subtasks ?? []),
  ]
    .join(' ')
    .toLowerCase();

  if (
    /(field|maintenance|hvac|turbine|sensor|substation|dispatch|site visit|inspector|equipment|valve|fleet)/i.test(
      corpus
    )
  ) {
    return 'FIELD_OPERATIONS';
  }

  if (
    /(procurement|finance|invoice|vendor|sox|gdpr|hipaa|audit|compliance|legal|contract|treasury|fin-)/i.test(
      corpus
    )
  ) {
    return 'REGULATED_BUSINESS_OPS';
  }

  return 'SOFTWARE_ENGINEERING';
}

/**
 * Human-readable label for an OperationalDomain.
 */
export function formatDomainLabel(domain: OperationalDomain): string {
  switch (domain) {
    case 'FIELD_OPERATIONS':
      return 'Field Operations / Maintenance';
    case 'REGULATED_BUSINESS_OPS':
      return 'Regulated Business Ops';
    case 'SOFTWARE_ENGINEERING':
    default:
      return 'Software Engineering / Release';
  }
}

/**
 * Evidence Quality Gatekeeper (Anti-Garbage Filter):
 * Scores resolution evidence quality from 0 to 100. Flags low-effort closures
 * (e.g., "resolved", "done", "ya quedó", "se resolvió") with no checklist
 * confirmation or concrete root-cause detail as `LOW_EVIDENCE_EXCLUDED`.
 */
export function scoreResolutionEvidence(
  resolutionText: string,
  checklist?: AdaptiveChecklistItem[]
): EvidenceScoreResult {
  const cleaned = (resolutionText ?? '').trim();
  const normalized = cleaned.toLowerCase().replace(/[.!?,;:]+/g, '').trim();

  const confirmedSteps = (checklist ?? []).filter(
    (item) => item.status === 'APPLIED' || item.status === 'VARIATION'
  );
  const notedSteps = (checklist ?? []).filter(
    (item) => (item.operatorNote ?? '').trim().length >= 8
  );

  // Immediate rejection if the text is empty or matches a low-effort closure phrase
  if (
    (!normalized || LOW_EFFORT_PHRASES.includes(normalized)) &&
    confirmedSteps.length === 0
  ) {
    return {
      score: 10,
      status: 'LOW_EVIDENCE_EXCLUDED',
      reason: `Rejected low-effort closure ("${cleaned || 'empty'}") with no checklist confirmation or root-cause detail.`,
    };
  }

  let score = 0;

  // Length & technical detail contribution (up to 45 points)
  if (cleaned.length >= 80) {
    score += 35;
  } else if (cleaned.length >= 35) {
    score += 20;
  } else if (cleaned.length >= 15) {
    score += 10;
  }

  // Concrete root-cause / verification keywords (up to 30 points)
  const evidenceMatches = cleaned.match(
    /(root cause|verified|rollback|tested|replaced|calibrated|approved|ticket|pr #|commit|log|metric|checksum|audit|restarted|patched)/gi
  );
  if (evidenceMatches) {
    score += Math.min(30, evidenceMatches.length * 10);
  }

  // Checklist confirmation contribution (up to 35 points)
  if (confirmedSteps.length > 0) {
    score += Math.min(25, confirmedSteps.length * 10);
  }
  if (notedSteps.length > 0) {
    score += Math.min(10, notedSteps.length * 5);
  }

  const finalScore = Math.min(100, Math.max(0, score));
  if (finalScore < 50) {
    return {
      score: finalScore,
      status: 'LOW_EVIDENCE_EXCLUDED',
      reason:
        'Insufficient operational evidence (score < 50). Add concrete root-cause detail or confirm Live Adaptive Checklist steps.',
    };
  }

  return {
    score: finalScore,
    status: 'VERIFIED',
    reason: `Verified operational evidence (score ${finalScore}/100). Eligible for pattern clustering and Living SOP updates.`,
  };
}

/**
 * Pattern Clustering (Standard Route vs. Documented Exceptions):
 * Excludes `LOW_EVIDENCE_EXCLUDED` tickets so garbage closures never pollute
 * verified distribution statistics (e.g., 9 of 10 Standard Route vs. 1 Exception).
 */
export function clusterResolutionPatterns(
  records: ClusteredTicketRecord[],
  domain: OperationalDomain,
  clusterName = 'Primary Operational Workflow'
): PatternClusterSummary {
  const verified = records.filter((r) => r.evidenceStatus === 'VERIFIED');
  const excludedCount = records.length - verified.length;

  const standardCount = verified.filter((r) => r.route === 'STANDARD_ROUTE').length;
  const exceptionRecords = verified.filter((r) => r.route === 'DOCUMENTED_EXCEPTION');
  const exceptionCount = exceptionRecords.length;
  const totalVerified = standardCount + exceptionCount;

  const distributionLabel =
    totalVerified > 0
      ? `${standardCount} of ${totalVerified} Standard Route vs. ${exceptionCount} of ${totalVerified} Documented Exception${exceptionCount === 1 ? '' : 's'}`
      : 'No verified resolution patterns yet';

  return {
    clusterName,
    domain,
    standardCount,
    exceptionCount,
    excludedCount,
    distributionLabel,
    exceptions: exceptionRecords.map((r) => ({
      issueKey: r.issueKey,
      summary: r.summary,
      justification: r.resolutionNote,
    })),
  };
}

/**
 * Computes a deterministic revision signature for a GovernanceState so the UI
 * and backend can detect whether the current SOP/cluster/notes have already
 * been published to Confluence or if a new revision is pending.
 */
export function computeGovernanceRevisionSignature(
  governance: Pick<
    GovernanceState,
    | 'inferredDomain'
    | 'sopStatus'
    | 'exceptionJustificationNote'
    | 'clusterSummary'
    | 'verifiedRecords'
  >
): string {
  const flags = governance.verifiedRecords
    .map((r) => `${r.issueKey}:${r.flaggedMisclassified ? '1' : '0'}`)
    .sort()
    .join(',');

  return [
    governance.inferredDomain,
    governance.sopStatus,
    (governance.exceptionJustificationNote ?? '').trim(),
    String(governance.clusterSummary.standardCount),
    String(governance.clusterSummary.exceptionCount),
    String(governance.clusterSummary.excludedCount),
    flags,
  ].join('|');
}

/**
 * Builds both the Confluence Storage XML and a clean plain-text SOP spec
 * from a GovernanceState so Living SOPs can be published to Confluence or
 * stored in the AuditFlow Verified Registry when Confluence is uninitialized.
 */
export function buildLivingSopDocument(
  governance: GovernanceState,
  version: number
): { title: string; storageHtml: string; plainTextSpec: string } {
  const dateStamp = new Date().toISOString().slice(0, 10);
  const title = `AuditFlow Living SOP v${version} — ${governance.projectKey} (${dateStamp})`;
  const domainLabel = formatDomainLabel(governance.inferredDomain);

  const fishboneRows = governance.fishbone.causes
    .map(
      (c) =>
        `<tr><td>${c.categoryLabel}</td><td>${redactSensitiveData(c.rootCause).redactedText}</td><td>${c.frequency}</td><td>${c.affectedIssues.join(', ') || '—'}</td></tr>`
    )
    .join('');

  const exceptionRows = governance.clusterSummary.exceptions
    .map(
      (e) =>
        `<li><strong>${e.issueKey}:</strong> ${redactSensitiveData(e.justification).redactedText}</li>`
    )
    .join('');

  const storageHtml = `
    <h2>AuditFlow Living SOP v${version} &amp; Root-Cause Governance (${governance.projectKey})</h2>
    <p><strong>Inferred Domain:</strong> ${domainLabel}</p>
    <p><strong>SOP Status:</strong> ${governance.sopStatus}</p>
    <p><strong>Pattern Distribution:</strong> ${governance.clusterSummary.distributionLabel}</p>
    <p><strong>Excluded Low-Evidence Closures:</strong> ${governance.clusterSummary.excludedCount}</p>
    ${governance.approvedBy ? `<p><strong>Approved By:</strong> ${governance.approvedBy}</p>` : ''}
    ${governance.exceptionJustificationNote ? `<p><strong>Documented Exception Policy:</strong> ${redactSensitiveData(governance.exceptionJustificationNote).redactedText}</p>` : ''}
    <h3>Documented Exceptions</h3>
    <ul>${exceptionRows || '<li>None</li>'}</ul>
    <h3>AI-Synthesized Fishbone (Ishikawa) Root-Cause Analysis</h3>
    <p>${governance.fishbone.summary}</p>
    <table>
      <thead><tr><th>Ishikawa Category</th><th>Synthesized Root Cause</th><th>Frequency</th><th>Affected Issues</th></tr></thead>
      <tbody>${fishboneRows}</tbody>
    </table>
  `.trim();

  const plainTextSpec = [
    `# ${title}`,
    `Domain: ${domainLabel}`,
    `SOP Status: ${governance.sopStatus}`,
    `Pattern Distribution: ${governance.clusterSummary.distributionLabel}`,
    `Excluded Low-Evidence Closures: ${governance.clusterSummary.excludedCount}`,
    governance.approvedBy ? `Approved By: ${governance.approvedBy}` : '',
    governance.exceptionJustificationNote
      ? `Exception Policy: ${redactSensitiveData(governance.exceptionJustificationNote).redactedText}`
      : '',
    '',
    '## Documented Exceptions',
    ...(governance.clusterSummary.exceptions.length > 0
      ? governance.clusterSummary.exceptions.map(
          (e) => `- ${e.issueKey}: ${redactSensitiveData(e.justification).redactedText}`
        )
      : ['- None']),
    '',
    '## AI-Synthesized Fishbone (Ishikawa) Root-Cause Analysis',
    governance.fishbone.summary,
    ...governance.fishbone.causes.map(
      (c) =>
        `- [${c.categoryLabel}] (${c.frequency}x) ${redactSensitiveData(c.rootCause).redactedText}`
    ),
  ]
    .filter((line) => line !== undefined)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');

  return { title, storageHtml, plainTextSpec };
}

/**
 * Self-healing Confluence publish wrapper: attempts to publish via Confluence v2 API
 * and gracefully falls back to `AUDITFLOW_VERIFIED_REGISTRY` whenever Confluence
 * returns 401/403 or has no initialized spaces.
 */
export async function executeSelfHealingSopPublish(
  governance: GovernanceState,
  version: number,
  revisionSignature: string,
  tryCreateConfluencePage: (doc: {
    title: string;
    storageHtml: string;
  }) => Promise<{ ok: boolean; status: number; pageId?: string; url?: string }>
): Promise<{
  pageId: string;
  title: string;
  url: string;
  version: number;
  approvedBy: string;
  publishedAt: string;
  standardCount: number;
  exceptionCount: number;
  domain: OperationalDomain;
  revisionSignature: string;
  storageMode: 'CONFLUENCE_PAGE' | 'AUDITFLOW_VERIFIED_REGISTRY';
  confluencePendingSync: boolean;
  sopContent: string;
}> {
  const doc = buildLivingSopDocument(governance, version);
  const publishedAt = new Date().toISOString();

  try {
    const attempt = await tryCreateConfluencePage({
      title: doc.title,
      storageHtml: doc.storageHtml,
    });

    if (attempt.ok && attempt.pageId && attempt.url) {
      return {
        pageId: attempt.pageId,
        title: doc.title,
        url: attempt.url,
        version,
        approvedBy: governance.approvedBy ?? 'Supervisor Reviewer',
        publishedAt,
        standardCount: governance.clusterSummary.standardCount,
        exceptionCount: governance.clusterSummary.exceptionCount,
        domain: governance.inferredDomain,
        revisionSignature,
        storageMode: 'CONFLUENCE_PAGE',
        confluencePendingSync: false,
        sopContent: doc.plainTextSpec,
      };
    }
  } catch {
    // Fall through cleanly to AuditFlow Verified Registry when Confluence is uninitialized or 401/403
  }

  return {
    pageId: `registry-${governance.projectKey.toLowerCase()}-v${version}`,
    title: doc.title,
    url: '',
    version,
    approvedBy: governance.approvedBy ?? 'Supervisor Reviewer',
    publishedAt,
    standardCount: governance.clusterSummary.standardCount,
    exceptionCount: governance.clusterSummary.exceptionCount,
    domain: governance.inferredDomain,
    revisionSignature,
    storageMode: 'AUDITFLOW_VERIFIED_REGISTRY',
    confluencePendingSync: true,
    sopContent: doc.plainTextSpec,
  };
}

/**
 * Builds a Live Adaptive Checklist for the Operator Panel from the inferred
 * domain, verified pattern cluster distribution, and active Confluence SOP rules.
 */
export function buildAdaptiveChecklist(
  domain: OperationalDomain,
  clusterSummary?: PatternClusterSummary,
  policyRules?: PolicyRule[]
): AdaptiveChecklistItem[] {
  const total =
    (clusterSummary?.standardCount ?? 9) + (clusterSummary?.exceptionCount ?? 1);
  const std = clusterSummary?.standardCount ?? 9;
  const exc = clusterSummary?.exceptionCount ?? 1;

  const domainSteps: Record<OperationalDomain, AdaptiveChecklistItem[]> = {
    SOFTWARE_ENGINEERING: [
      {
        id: 'chk-eng-1',
        step: 'Verify staging smoke tests & error-budget metrics before production rollout',
        routeType: 'STANDARD_ROUTE',
        frequencyLabel: `Standard Route (${std}/${total})`,
        status: 'PENDING',
      },
      {
        id: 'chk-eng-2',
        step: 'Attach verified rollback command / feature-flag toggle & owner sign-off',
        routeType: 'STANDARD_ROUTE',
        frequencyLabel: `Standard Route (${std}/${total})`,
        status: 'PENDING',
      },
      {
        id: 'chk-eng-3',
        step: 'Emergency hotfix bypass: document incident commander & post-deploy backfill PR',
        routeType: 'KNOWN_EXCEPTION',
        frequencyLabel: `Known Exception (${exc}/${total})`,
        status: 'PENDING',
      },
    ],
    FIELD_OPERATIONS: [
      {
        id: 'chk-fld-1',
        step: 'Confirm lockout/tagout (LOTO) safety check & pre-work photo evidence',
        routeType: 'STANDARD_ROUTE',
        frequencyLabel: `Standard Route (${std}/${total})`,
        status: 'PENDING',
      },
      {
        id: 'chk-fld-2',
        step: 'Record calibrated sensor/pressure reading after component replacement',
        routeType: 'STANDARD_ROUTE',
        frequencyLabel: `Standard Route (${std}/${total})`,
        status: 'PENDING',
      },
      {
        id: 'chk-fld-3',
        step: 'Weather/grid emergency workaround: log supervisor dispatch override code',
        routeType: 'KNOWN_EXCEPTION',
        frequencyLabel: `Known Exception (${exc}/${total})`,
        status: 'PENDING',
      },
    ],
    REGULATED_BUSINESS_OPS: [
      {
        id: 'chk-reg-1',
        step: 'Verify vendor quote / PO threshold and attach VP Finance or CISO sign-off',
        routeType: 'STANDARD_ROUTE',
        frequencyLabel: `Standard Route (${std}/${total})`,
        status: 'PENDING',
      },
      {
        id: 'chk-reg-2',
        step: 'Confirm PII/secrets redaction and SOC 2 / DPA compliance evidence',
        routeType: 'STANDARD_ROUTE',
        frequencyLabel: `Standard Route (${std}/${total})`,
        status: 'PENDING',
      },
      {
        id: 'chk-reg-3',
        step: 'Sole-source / emergency renewal exception: attach executive risk waiver',
        routeType: 'KNOWN_EXCEPTION',
        frequencyLabel: `Known Exception (${exc}/${total})`,
        status: 'PENDING',
      },
    ],
  };

  const base = domainSteps[domain].map((item) => ({ ...item }));

  // Append custom Confluence SOP rule reminder if a non-default policy rule exists
  if (policyRules && policyRules.length > 0 && policyRules[0].id.startsWith('conf-')) {
    base.push({
      id: `chk-sop-${policyRules[0].code}`,
      step: `Confluence SOP Check [${policyRules[0].code}]: ${policyRules[0].title}`,
      routeType: 'STANDARD_ROUTE',
      frequencyLabel: 'Active Confluence SOP',
      status: 'PENDING',
    });
  }

  return base;
}

/**
 * Detects missing information or potential ticket misclassification for Operator triage.
 */
export function detectTriageAlert(
  issue: JiraIssueInput,
  inferredDomain: OperationalDomain
): string | undefined {
  const descLen = (issue.description ?? '').trim().length;
  const issueType = (issue.issueType ?? '').toLowerCase();

  if (descLen < 20) {
    return `Triage Warning: Description is under 20 characters. Provide operational context for ${formatDomainLabel(inferredDomain)} to avoid Evidence Gatekeeper rejection.`;
  }

  if (
    issueType === 'bug' &&
    /(feature|enhancement|new dashboard|procurement|onboard)/i.test(issue.summary)
  ) {
    return 'Possible Misclassification: Issue type is "Bug", but summary suggests a feature request or procurement task. Supervisors can flag this on the Governance Board.';
  }

  if (
    inferredDomain === 'REGULATED_BUSINESS_OPS' &&
    extractMonetaryAmount(`${issue.summary} ${issue.description}`) === undefined &&
    /(vendor|purchase|contract|license)/i.test(issue.summary)
  ) {
    return 'Missing Financial Metadata: Procurement-related summary without a dollar amount. Specify the spend amount for threshold verification.';
  }

  return undefined;
}

/**
 * AI-Synthesized Fishbone (Ishikawa) Root-Cause Generator:
 * Automatically synthesizes structured root-cause breakdowns across Process/Method,
 * System/Tooling, Data/Environment, and Human/Handoff from verified clusters.
 */
export function synthesizeFishboneAnalysis(
  records: ClusteredTicketRecord[],
  clusterName = 'Verified Resolution Cluster'
): FishboneAnalysis {
  const verified = records.filter((r) => r.evidenceStatus === 'VERIFIED');

  const categoryMatchers: Array<{
    category: FishboneCategory;
    categoryLabel: string;
    regex: RegExp;
    defaultCause: string;
  }> = [
    {
      category: 'PROCESS_METHOD',
      categoryLabel: 'Process / Method',
      regex: /(sop|checklist|approval|sign-off|waiver|bypass|procedure|cab|threshold)/i,
      defaultCause: 'Missing pre-execution checklist step or unverified approval gate',
    },
    {
      category: 'SYSTEM_TOOLING',
      categoryLabel: 'System / Tooling',
      regex: /(api|timeout|deploy|rollback|sensor|firmware|ci\/cd|pipeline|cache|gateway)/i,
      defaultCause: 'Automated pipeline / tooling configuration drift or missing rollback hook',
    },
    {
      category: 'DATA_ENVIRONMENT',
      categoryLabel: 'Data / Environment',
      regex: /(staging|env|config|schema|pii|redaction|network|weather|voltage|payload)/i,
      defaultCause: 'Environment parity mismatch or unvalidated payload/configuration data',
    },
    {
      category: 'HUMAN_HANDOFF',
      categoryLabel: 'Human / Handoff',
      regex: /(handoff|dispatch|escalation|owner|triage|misclassif|training|shift|on-call)/i,
      defaultCause: 'Unclear cross-team handoff ownership or ticket triage misclassification',
    },
  ];

  const causes: FishboneCause[] = [];

  for (const matcher of categoryMatchers) {
    const matched = verified.filter((r) =>
      matcher.regex.test(`${r.summary} ${r.resolutionNote}`)
    );
    if (matched.length > 0) {
      causes.push({
        category: matcher.category,
        categoryLabel: matcher.categoryLabel,
        rootCause: matched[0].resolutionNote.slice(0, 140),
        frequency: matched.length,
        affectedIssues: matched.map((m) => m.issueKey),
      });
    } else if (verified.length > 0) {
      causes.push({
        category: matcher.category,
        categoryLabel: matcher.categoryLabel,
        rootCause: matcher.defaultCause,
        frequency: 0,
        affectedIssues: [],
      });
    }
  }

  const activeBranches = causes.filter((c) => c.frequency > 0).length;
  return {
    clusterName,
    generatedAt: new Date().toISOString(),
    causes,
    summary: `Synthesized ${activeBranches} active Ishikawa root-cause branch(es) from ${verified.length} verified ticket(s) (excluded ${records.length - verified.length} low-evidence closure(s)).`,
  };
}

/**
 * Parses a Confluence policy page (Storage XML or HTML) into structured PolicyRule[]
 * objects. Falls back deterministically to DEFAULT_POLICY_RULES if no rules can be
 * extracted from the provided content.
 */
export function parseConfluencePolicy(
  htmlOrStorageBody: string,
  title: string,
  pageId?: string
): PolicyRule[] {
  const lines = stripHtmlToLines(htmlOrStorageBody);
  if (lines.length === 0) {
    return DEFAULT_POLICY_RULES;
  }

  const extracted: PolicyRule[] = [];
  const fullText = lines.join('\n');

  const thresholdLines = lines.filter(
    (line) =>
      /(?:\$|USD\s*)\d/i.test(line) &&
      /(threshold|spend|budget|procurement|purchase|limit|exceed|above|over)/i.test(line)
  );

  thresholdLines.forEach((line, idx) => {
    const amount = extractMonetaryAmount(line);
    if (amount !== undefined) {
      const roleMatch = line.match(
        /(VP Finance|CFO|CISO|Security Lead|Legal|Compliance Officer|CAB)/i
      );
      extracted.push({
        id: `conf-${pageId ?? 'sop'}-fin-${idx + 1}`,
        code: `POL-FIN-0${idx + 1}`,
        title: `Spend Threshold ($${amount.toLocaleString('en-US')}) — ${title}`,
        maxAmount: amount,
        requiredApprovalRole: roleMatch ? roleMatch[1] : 'VP Finance',
        requiredEvidenceKeywords: ['vendor quote', 'budget', 'invoice', 'procurement'],
        severity: 'CRITICAL',
      });
    }
  });

  if (/(CISO|security review|SOC\s*2|penetration|encryption|GDPR|PII)/i.test(fullText)) {
    const roleMatch = fullText.match(/(CISO|Security Team|Legal|Compliance Officer)/i);
    extracted.push({
      id: `conf-${pageId ?? 'sop'}-sec-1`,
      code: 'POL-SEC-01',
      title: `Security & Data Protection Compliance — ${title}`,
      requiredApprovalRole: roleMatch ? roleMatch[1] : 'CISO',
      requiredEvidenceKeywords: ['security review', 'soc2', 'risk assessment', 'dpa'],
      severity: 'HIGH',
    });
  }

  if (/(rollback|CAB|change advisory|production deploy|post-implementation)/i.test(fullText)) {
    extracted.push({
      id: `conf-${pageId ?? 'sop'}-chg-1`,
      code: 'POL-CHG-01',
      title: `Change Management & Rollback Verification — ${title}`,
      requiredApprovalRole: 'CAB',
      requiredEvidenceKeywords: ['rollback', 'test plan', 'monitoring'],
      severity: 'MEDIUM',
    });
  }

  return extracted.length > 0 ? extracted : DEFAULT_POLICY_RULES;
}

/**
 * Evaluates a normalized Jira or JSM issue against an array of PolicyRules.
 * Produces a deterministic 0-100 risk score, exact Confluence citations,
 * and sets complianceStatus to BLOCKED_HUMAN_GATE whenever riskScore >= 40.
 */
export function evaluateIssueCompliance(
  issueData: JiraIssueInput,
  rules: PolicyRule[],
  policyTitle: string,
  policyPageId?: string
): AuditReport {
  const projectKey = issueData.key.includes('-')
    ? issueData.key.split('-')[0].toUpperCase()
    : 'UNKNOWN';

  const subtaskText = (issueData.subtasks ?? [])
    .map((s) => `${s.key} ${s.summary} (${s.status})`)
    .join(' ');

  const combinedText = [
    issueData.summary,
    issueData.description,
    issueData.labels.join(' '),
    subtaskText,
  ]
    .join('\n')
    .toLowerCase();

  const detectedAmount =
    issueData.amount ?? extractMonetaryAmount(`${issueData.summary} ${issueData.description}`);

  const hasApprovalPhrase =
    issueData.approverMentioned ??
    /(approved by|sign-off|signed off|cab approved|ciso approved|vp finance approved)/i.test(
      combinedText
    );

  const citationPrefix = policyPageId
    ? `${policyTitle} (Confluence Page #${policyPageId})`
    : policyTitle;

  const findings: AuditFinding[] = [];
  let rawScore = 0;

  for (const rule of rules) {
    const citation = `${citationPrefix} — [${rule.code}] ${rule.title}`;
    const matchedEvidence = rule.requiredEvidenceKeywords.filter((kw) =>
      combinedText.includes(kw.toLowerCase())
    );
    const hasRoleMention = rule.requiredApprovalRole
      ? combinedText.includes(rule.requiredApprovalRole.toLowerCase())
      : true;

    if (rule.maxAmount !== undefined) {
      if (detectedAmount !== undefined && detectedAmount > rule.maxAmount) {
        if (hasApprovalPhrase && hasRoleMention) {
          findings.push({
            ruleCode: rule.code,
            status: 'PASS',
            citation,
            detail: `Amount $${detectedAmount.toLocaleString('en-US')} exceeds $${rule.maxAmount.toLocaleString('en-US')}, and required ${rule.requiredApprovalRole ?? 'executive'} sign-off was documented.`,
            severity: rule.severity,
          });
        } else {
          rawScore += FAIL_WEIGHTS[rule.severity];
          findings.push({
            ruleCode: rule.code,
            status: 'FAIL',
            citation,
            detail: `Amount $${detectedAmount.toLocaleString('en-US')} exceeds the $${rule.maxAmount.toLocaleString('en-US')} limit without documented ${rule.requiredApprovalRole ?? 'executive'} approval.`,
            severity: rule.severity,
          });
        }
      } else if (detectedAmount !== undefined) {
        findings.push({
          ruleCode: rule.code,
          status: 'PASS',
          citation,
          detail: `Amount $${detectedAmount.toLocaleString('en-US')} is within the $${rule.maxAmount.toLocaleString('en-US')} threshold.`,
          severity: rule.severity,
        });
      } else {
        rawScore += WARNING_WEIGHTS.LOW;
        findings.push({
          ruleCode: rule.code,
          status: 'WARNING',
          citation,
          detail: `No monetary amount detected in issue fields; verify whether the $${rule.maxAmount.toLocaleString('en-US')} threshold applies.`,
          severity: 'LOW',
        });
      }
      continue;
    }

    const missingRole = Boolean(rule.requiredApprovalRole) && !(hasApprovalPhrase && hasRoleMention);
    const missingEvidence = matchedEvidence.length === 0;

    if (missingRole && missingEvidence) {
      rawScore += FAIL_WEIGHTS[rule.severity];
      findings.push({
        ruleCode: rule.code,
        status: 'FAIL',
        citation,
        detail: `Missing ${rule.requiredApprovalRole} sign-off and required evidence (${rule.requiredEvidenceKeywords.join(', ')}).`,
        severity: rule.severity,
      });
    } else if (missingRole || missingEvidence) {
      rawScore += WARNING_WEIGHTS[rule.severity];
      const missingParts: string[] = [];
      if (missingRole) {
        missingParts.push(`${rule.requiredApprovalRole} sign-off`);
      }
      if (missingEvidence) {
        missingParts.push(`evidence (${rule.requiredEvidenceKeywords.join(', ')})`);
      }
      findings.push({
        ruleCode: rule.code,
        status: 'WARNING',
        citation,
        detail: `Partial compliance: missing ${missingParts.join(' and ')}.`,
        severity: rule.severity,
      });
    } else {
      findings.push({
        ruleCode: rule.code,
        status: 'PASS',
        citation,
        detail: `Verified ${rule.requiredApprovalRole ?? 'policy'} sign-off and evidence (${matchedEvidence.join(', ')}).`,
        severity: rule.severity,
      });
    }
  }

  const riskScore = Math.min(100, Math.max(0, rawScore));
  const complianceStatus = riskScore >= 40 ? 'BLOCKED_HUMAN_GATE' : 'COMPLIANT';

  const inferredDomain = inferOperationalDomain({
    projectKey,
    issueType: issueData.issueType,
    summary: issueData.summary,
    description: issueData.description,
    subtasks: (issueData.subtasks ?? []).map((s) => s.summary),
  });

  const evidence = scoreResolutionEvidence(issueData.description);
  const checklist = buildAdaptiveChecklist(inferredDomain, undefined, rules);
  const triageAlert = detectTriageAlert(issueData, inferredDomain);
  const subtaskSpecSummary =
    issueData.subtasks && issueData.subtasks.length > 0
      ? `Cumulative Spec (${issueData.subtasks.length} subtask(s)): ` +
        issueData.subtasks.map((s) => `${s.key} [${s.status}] ${s.summary}`).join(' | ')
      : undefined;

  return {
    issueKey: issueData.key,
    projectKey,
    riskScore,
    complianceStatus,
    findings,
    policySourceTitle: policyTitle,
    policyPageId,
    evaluatedAt: new Date().toISOString(),
    inferredDomain,
    triageAlert,
    evidenceScore: evidence.score,
    evidenceStatus: evidence.status,
    checklist,
    subtaskSpecSummary,
  };
}

/**
 * 1-Click Multi-Industry Demo Seeder:
 * Populates a realistic 9-vs-1 pattern cluster, 2 low-evidence closures filtered
 * out by the Evidence Quality Gatekeeper ("done", "se resolvió"), Fishbone
 * synthesis, and an evaluated AuditReport for the current Jira issue.
 */
export function createDemoWorkspaceData(
  projectKey: string,
  currentIssue?: JiraIssueInput
): { governance: GovernanceState; currentIssueReport: AuditReport } {
  const domain = currentIssue
    ? inferOperationalDomain({
        projectKey,
        issueType: currentIssue.issueType,
        summary: currentIssue.summary,
        description: currentIssue.description,
      })
    : 'SOFTWARE_ENGINEERING';

  const standardNotes = [
    'Root cause: API gateway timeout under burst load; verified staging smoke test and rollback toggle.',
    'Root cause: Cache invalidation race in worker; patched TTL and verified monitoring metrics.',
    'Root cause: Schema migration lock on replica; applied online DDL with rollback script verified.',
    'Root cause: Expired OAuth signing cert; rotated key in vault and verified staging smoke test.',
    'Root cause: Memory leak in webhook consumer; upgraded runtime and verified 24h heap metrics.',
    'Root cause: Misconfigured rate-limiter threshold; updated config and verified canary rollout.',
    'Root cause: Deadlock in batch settlement job; added retry backoff and verified test plan.',
    'Root cause: Missing CSP header on static asset CDN; updated edge rule and verified audit log.',
    'Root cause: Stale feature flag on tenant router; cleaned up flag and verified rollback plan.',
  ];

  const rawRecords: ClusteredTicketRecord[] = [
    ...standardNotes.map((note, idx) => ({
      issueKey: `${projectKey}-${101 + idx}`,
      summary: `Production incident & release verification #${idx + 1}`,
      domain,
      route: 'STANDARD_ROUTE' as const,
      evidenceScore: 88,
      evidenceStatus: 'VERIFIED' as const,
      resolutionNote: note,
      subtaskCount: 3,
      closedAt: new Date(Date.now() - (idx + 1) * 86400000).toISOString(),
    })),
    {
      issueKey: `${projectKey}-110`,
      summary: 'Zero-day TLS cipher hotfix bypass (Emergency Exception)',
      domain,
      route: 'DOCUMENTED_EXCEPTION',
      evidenceScore: 85,
      evidenceStatus: 'VERIFIED',
      resolutionNote:
        'Exception approved by CISO & incident commander: bypassed 24h staging soak due to active CVE; backfill PR and rollback verified.',
      subtaskCount: 2,
      closedAt: new Date(Date.now() - 43200000).toISOString(),
    },
    {
      issueKey: `${projectKey}-111`,
      summary: 'Unverified closure sample A',
      domain,
      route: 'STANDARD_ROUTE',
      evidenceScore: 10,
      evidenceStatus: 'LOW_EVIDENCE_EXCLUDED',
      resolutionNote: 'done',
      subtaskCount: 0,
      closedAt: new Date(Date.now() - 21600000).toISOString(),
    },
    {
      issueKey: `${projectKey}-112`,
      summary: 'Unverified closure sample B',
      domain,
      route: 'STANDARD_ROUTE',
      evidenceScore: 10,
      evidenceStatus: 'LOW_EVIDENCE_EXCLUDED',
      resolutionNote: 'se resolvió',
      subtaskCount: 0,
      closedAt: new Date(Date.now() - 10800000).toISOString(),
    },
  ];

  const clusterSummary = clusterResolutionPatterns(
    rawRecords,
    domain,
    `${formatDomainLabel(domain)} — Release & Operations Cluster`
  );
  const verifiedRecords = rawRecords.filter((r) => r.evidenceStatus === 'VERIFIED');
  const excludedRecords = rawRecords.filter((r) => r.evidenceStatus === 'LOW_EVIDENCE_EXCLUDED');
  const fishbone = synthesizeFishboneAnalysis(rawRecords, clusterSummary.clusterName);

  const governance: GovernanceState = {
    projectKey,
    inferredDomain: domain,
    clusterSummary,
    fishbone,
    verifiedRecords,
    excludedRecords,
    sopStatus: 'DRAFT',
    exceptionJustificationNote:
      'Emergency CVE hotfixes may bypass 24h staging soak only with CISO sign-off and a post-deploy backfill PR.',
    lastUpdated: new Date().toISOString(),
  };

  const targetIssue: JiraIssueInput = currentIssue ?? {
    key: `${projectKey}-120`,
    summary: 'Deploy Q4 Observability & Payment Webhook Upgrade ($12,500)',
    description:
      'Parent Epic covering webhook retry hardening and vendor observability license ($12,500) pending VP Finance & CISO sign-off.',
    status: 'In Progress',
    issueType: 'Story',
    labels: ['release-gate'],
    subtasks: [
      { key: `${projectKey}-121`, summary: 'Implement idempotent webhook consumer', status: 'Done' },
      { key: `${projectKey}-122`, summary: 'Attach rollback plan & staging smoke test', status: 'In Progress' },
    ],
    amount: 12500,
    approverMentioned: false,
  };

  const baseReport = evaluateIssueCompliance(
    targetIssue,
    DEFAULT_POLICY_RULES,
    'Living Enterprise Governance SOP-2026'
  );

  const currentIssueReport: AuditReport = {
    ...baseReport,
    inferredDomain: domain,
    checklist: buildAdaptiveChecklist(domain, clusterSummary, DEFAULT_POLICY_RULES),
  };

  return { governance, currentIssueReport };
}

/**
 * Scans raw text for PII, financial identifiers, API/Bearer tokens, and IPv4
 * addresses, replacing them with deterministic redaction placeholders before
 * returning data to external `rovo:mcp` clients or audit logs.
 */
export function redactSensitiveData(rawText: string): RedactionResult {
  if (!rawText) {
    return { redactedText: '', redactionCount: 0, detectedTypes: [] };
  }

  let redactedText = rawText;
  let redactionCount = 0;
  const detectedSet = new Set<string>();

  const patterns: Array<{ type: string; regex: RegExp; replacement: string }> = [
    {
      type: 'BEARER_OR_API_TOKEN',
      regex:
        /(?:Bearer\s+[A-Za-z0-9\-._~+/]+=*|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|ATATT[A-Za-z0-9\-_=]{10,}|AKIA[0-9A-Z]{16}|(?:api[_-]?key|secret|token)\s*[:=]\s*['"]?[A-Za-z0-9\-._~+/]{12,}['"]?)/gi,
      replacement: '[REDACTED_TOKEN]',
    },
    {
      type: 'SSN_OR_TAX_ID',
      regex: /\b\d{3}-\d{2}-\d{4}\b/g,
      replacement: '[REDACTED_SSN]',
    },
    {
      type: 'CREDIT_CARD_OR_ACCOUNT',
      regex: /\b(?:\d[ -]*?){13,19}\b/g,
      replacement: '[REDACTED_CARD]',
    },
    {
      type: 'EMAIL_ADDRESS',
      regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      replacement: '[REDACTED_EMAIL]',
    },
    {
      type: 'INTERNAL_IPV4',
      regex:
        /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})\b/g,
      replacement: '[REDACTED_INTERNAL_IP]',
    },
  ];

  for (const { type, regex, replacement } of patterns) {
    redactedText = redactedText.replace(regex, () => {
      redactionCount += 1;
      detectedSet.add(type);
      return replacement;
    });
  }

  return {
    redactedText,
    redactionCount,
    detectedTypes: Array.from(detectedSet).sort(),
  };
}
