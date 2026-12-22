import { describe, expect, it } from 'vitest';
import {
  buildAdaptiveChecklist,
  buildLivingSopDocument,
  clusterResolutionPatterns,
  computeGovernanceRevisionSignature,
  createDemoWorkspaceData,
  DEFAULT_POLICY_RULES,
  evaluateIssueCompliance,
  executeSelfHealingSopPublish,
  extractMonetaryAmount,
  inferOperationalDomain,
  parseConfluencePolicy,
  redactSensitiveData,
  scoreResolutionEvidence,
  synthesizeFishboneAnalysis,
} from './auditEngine';
import type {
  AdaptiveChecklistItem,
  ClusteredTicketRecord,
  JiraIssueInput,
  PolicyRule,
} from '../types/audit';

describe('inferOperationalDomain', () => {
  it('infers Field Operations, Regulated Business Ops, and Software Engineering automatically', () => {
    expect(
      inferOperationalDomain({
        projectKey: 'OPS',
        summary: 'Replace HVAC turbine sensor at substation 4',
      })
    ).toBe('FIELD_OPERATIONS');

    expect(
      inferOperationalDomain({
        projectKey: 'FIN',
        summary: 'Vendor contract renewal and SOX procurement audit',
      })
    ).toBe('REGULATED_BUSINESS_OPS');

    expect(
      inferOperationalDomain({
        projectKey: 'ENG',
        summary: 'Deploy webhook consumer canary release',
      })
    ).toBe('SOFTWARE_ENGINEERING');
  });
});

describe('scoreResolutionEvidence (Evidence Quality Gatekeeper)', () => {
  it('rejects low-effort closures like "done", "resolved", "ya quedó", and "se resolvió"', () => {
    for (const phrase of ['done', 'resolved', 'ya quedó', 'se resolvió', '']) {
      const res = scoreResolutionEvidence(phrase);
      expect(res.status).toBe('LOW_EVIDENCE_EXCLUDED');
      expect(res.score).toBeLessThan(50);
    }
  });

  it('verifies closures with concrete root-cause detail and checklist confirmation', () => {
    const checklist: AdaptiveChecklistItem[] = [
      {
        id: '1',
        step: 'Verify staging smoke tests',
        routeType: 'STANDARD_ROUTE',
        frequencyLabel: 'Standard Route (9/10)',
        status: 'APPLIED',
        operatorNote: 'Staging smoke test passed on build #412',
      },
    ];
    const res = scoreResolutionEvidence(
      'Root cause: expired TLS cert on webhook gateway. Rotated key in vault and verified rollback toggle.',
      checklist
    );
    expect(res.status).toBe('VERIFIED');
    expect(res.score).toBeGreaterThanOrEqual(50);
  });
});

describe('clusterResolutionPatterns (9 vs 1) & Fishbone Synthesis', () => {
  it('excludes LOW_EVIDENCE_EXCLUDED records from 9-vs-1 pattern statistics', () => {
    const { governance } = createDemoWorkspaceData('ENG');

    expect(governance.clusterSummary.standardCount).toBe(9);
    expect(governance.clusterSummary.exceptionCount).toBe(1);
    expect(governance.clusterSummary.excludedCount).toBe(2);
    expect(governance.clusterSummary.distributionLabel).toBe(
      '9 of 10 Standard Route vs. 1 of 10 Documented Exception'
    );
    expect(governance.excludedRecords.map((r) => r.resolutionNote)).toEqual([
      'done',
      'se resolvió',
    ]);
  });

  it('builds a Live Adaptive Checklist reflecting Standard Route and Known Exception counts', () => {
    const { governance } = createDemoWorkspaceData('ENG');
    const checklist = buildAdaptiveChecklist('SOFTWARE_ENGINEERING', governance.clusterSummary);

    expect(checklist.some((c) => c.frequencyLabel.includes('9/10'))).toBe(true);
    expect(checklist.some((c) => c.frequencyLabel.includes('1/10'))).toBe(true);
  });

  it('synthesizes Fishbone (Ishikawa) root-cause branches strictly from verified records', () => {
    const records: ClusteredTicketRecord[] = [
      {
        issueKey: 'ENG-1',
        summary: 'API gateway timeout',
        domain: 'SOFTWARE_ENGINEERING',
        route: 'STANDARD_ROUTE',
        evidenceScore: 85,
        evidenceStatus: 'VERIFIED',
        resolutionNote: 'Root cause: API gateway timeout; verified rollback and staging config.',
        subtaskCount: 2,
        closedAt: new Date().toISOString(),
      },
      {
        issueKey: 'ENG-2',
        summary: 'Ignored garbage closure',
        domain: 'SOFTWARE_ENGINEERING',
        route: 'STANDARD_ROUTE',
        evidenceScore: 10,
        evidenceStatus: 'LOW_EVIDENCE_EXCLUDED',
        resolutionNote: 'se resolvió',
        subtaskCount: 0,
        closedAt: new Date().toISOString(),
      },
    ];

    const cluster = clusterResolutionPatterns(records, 'SOFTWARE_ENGINEERING');
    expect(cluster.standardCount).toBe(1);
    expect(cluster.excludedCount).toBe(1);

    const fishbone = synthesizeFishboneAnalysis(records, 'ENG Release Cluster');
    expect(fishbone.causes.length).toBe(4);
    const systemBranch = fishbone.causes.find((c) => c.category === 'SYSTEM_TOOLING');
    expect(systemBranch?.frequency).toBe(1);
    expect(systemBranch?.affectedIssues).toEqual(['ENG-1']);
  });
  it('computes deterministic revision signatures that change when notes, approval, or flags change', () => {
    const { governance } = createDemoWorkspaceData('ENG');
    const sig1 = computeGovernanceRevisionSignature(governance);
    const sig2 = computeGovernanceRevisionSignature({ ...governance });
    expect(sig1).toBe(sig2);

    const sigEditedNote = computeGovernanceRevisionSignature({
      ...governance,
      exceptionJustificationNote: 'Updated CISO exception note',
    });
    expect(sigEditedNote).not.toBe(sig1);

    const sigApproved = computeGovernanceRevisionSignature({
      ...governance,
      sopStatus: 'APPROVED_STANDARD_SOP',
    });
    expect(sigApproved).not.toBe(sig1);
  });
});

describe('parseConfluencePolicy & evaluateIssueCompliance', () => {
  it('extracts spending thresholds and approval roles from Confluence HTML', () => {
    const html = `
      <p>Any vendor spend exceeding a $5,000 threshold requires VP Finance sign-off.</p>
      <p>All third-party integrations require CISO security review and SOC 2 evidence.</p>
    `;
    const rules: PolicyRule[] = parseConfluencePolicy(html, 'SOP-2026', '98765');
    expect(rules.find((r) => r.code === 'POL-FIN-01')?.maxAmount).toBe(5000);
    expect(rules.find((r) => r.code === 'POL-SEC-01')?.requiredApprovalRole).toBe('CISO');
  });

  it('falls back to DEFAULT_POLICY_RULES and parses monetary amounts', () => {
    expect(parseConfluencePolicy('', 'Empty')).toEqual(DEFAULT_POLICY_RULES);
    expect(extractMonetaryAmount('Contract $12,500.50')).toBe(12500.5);
  });

  it('audits parent issue + subtasks into cumulative spec and blocks unapproved breaches', () => {
    const issue: JiraIssueInput = {
      key: 'FIN-104',
      summary: 'Purchase annual observability license for $12,500',
      description: 'Urgent vendor renewal without prior sign-off.',
      status: 'In Progress',
      issueType: 'Story',
      labels: ['procurement'],
      subtasks: [
        { key: 'FIN-105', summary: 'Attach vendor quote', status: 'In Progress' },
      ],
    };

    const report = evaluateIssueCompliance(
      issue,
      DEFAULT_POLICY_RULES,
      'Enterprise Procurement SOP-2026',
      '4201'
    );

    expect(report.riskScore).toBeGreaterThanOrEqual(40);
    expect(report.complianceStatus).toBe('BLOCKED_HUMAN_GATE');
    expect(report.subtaskSpecSummary).toContain('FIN-105');
    expect(report.findings.find((f) => f.ruleCode === 'POL-FIN-01')?.citation).toContain('#4201');
  });
});

describe('redactSensitiveData', () => {
  it('masks emails, Bearer/API tokens, credit cards, SSNs, and internal IPv4 addresses', () => {
    const raw =
      'alice@corp.example.com SSN 123-45-6789 Card 4111-2222-3333-4444 Bearer eyJhbGciOiJIUzI1NiJ9.sig IP 10.24.18.9';
    const result = redactSensitiveData(raw);

    expect(result.redactionCount).toBe(5);
    expect(result.detectedTypes).toEqual([
      'BEARER_OR_API_TOKEN',
      'CREDIT_CARD_OR_ACCOUNT',
      'EMAIL_ADDRESS',
      'INTERNAL_IPV4',
      'SSN_OR_TAX_ID',
    ]);
  });
});

describe('executeSelfHealingSopPublish (Zero-Config Confluence Fallback)', () => {
  it('publishes to Confluence when a space and page creation succeed', async () => {
    const { governance } = createDemoWorkspaceData('ENG');
    const sig = computeGovernanceRevisionSignature(governance);

    const record = await executeSelfHealingSopPublish(governance, 1, sig, async () => ({
      ok: true,
      status: 200,
      pageId: '99123',
      url: 'https://site.atlassian.net/wiki/spaces/ENG/pages/99123',
    }));

    expect(record.storageMode).toBe('CONFLUENCE_PAGE');
    expect(record.confluencePendingSync).toBe(false);
    expect(record.url).toBe('https://site.atlassian.net/wiki/spaces/ENG/pages/99123');
    expect(record.sopContent).toContain('9 of 10 Standard Route');
  });

  it('falls back cleanly to AUDITFLOW_VERIFIED_REGISTRY on 401/403 or uninitialized spaces', async () => {
    const { governance } = createDemoWorkspaceData('ENG');
    const sig = computeGovernanceRevisionSignature(governance);

    const record401 = await executeSelfHealingSopPublish(governance, 1, sig, async () => ({
      ok: false,
      status: 401,
    }));

    expect(record401.storageMode).toBe('AUDITFLOW_VERIFIED_REGISTRY');
    expect(record401.confluencePendingSync).toBe(true);
    expect(record401.version).toBe(1);
    expect(record401.sopContent).toContain('AI-Synthesized Fishbone');

    const recordThrown = await executeSelfHealingSopPublish(governance, 2, sig, async () => {
      throw new Error('403 Forbidden');
    });
    expect(recordThrown.storageMode).toBe('AUDITFLOW_VERIFIED_REGISTRY');
    expect(recordThrown.confluencePendingSync).toBe(true);
    expect(recordThrown.version).toBe(2);

    const doc = buildLivingSopDocument(governance, 2);
    expect(doc.title).toContain('AuditFlow Living SOP v2 — ENG');
    expect(doc.storageHtml).toContain('AuditFlow Living SOP v2');
  });
});
