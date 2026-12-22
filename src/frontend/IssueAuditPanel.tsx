import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Badge,
  Box,
  Button,
  ButtonGroup,
  CodeBlock,
  DynamicTable,
  Em,
  Heading,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Tag,
  Text,
  TextArea,
  Textfield,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import type {
  AdaptiveChecklistItem,
  AuditFinding,
  AuditReport,
  ChecklistStepStatus,
  ComplianceStatus,
  EvidenceScoreResult,
  FindingStatus,
  OperationalDomain,
} from '../types/audit';

interface AuditStateResponse {
  issueKey: string;
  projectKey: string;
  report: AuditReport | null;
  distributionLabel: string | null;
}

const CHECKLIST_OPTIONS = [
  { label: 'Pending', value: 'PENDING' },
  { label: 'Applied (✓)', value: 'APPLIED' },
  { label: 'Not Applicable (✗)', value: 'NOT_APPLICABLE' },
  { label: 'Variation / New Finding (!)', value: 'VARIATION' },
];

function getDomainDisplay(domain?: OperationalDomain): string {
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

function getStatusAppearance(
  status: ComplianceStatus
): 'success' | 'removed' | 'inprogress' | 'default' {
  switch (status) {
    case 'COMPLIANT':
      return 'success';
    case 'APPROVED_BY_HUMAN':
      return 'inprogress';
    case 'BLOCKED_HUMAN_GATE':
    case 'REJECTED_BY_HUMAN':
      return 'removed';
    default:
      return 'default';
  }
}

function getFindingAppearance(status: FindingStatus): 'success' | 'moved' | 'removed' {
  switch (status) {
    case 'PASS':
      return 'success';
    case 'WARNING':
      return 'moved';
    case 'FAIL':
    default:
      return 'removed';
  }
}

/**
 * Surface A — Operator Ticket Panel (`jira:issuePanel`).
 * Displays inferred operational domain, triage alerts, Live Adaptive Checklist
 * with Evidence Quality Gatekeeper enforcement, and Human-in-the-Loop gates.
 */
const IssueAuditPanel = () => {
  const [issueKey, setIssueKey] = useState<string>('...');
  const [report, setReport] = useState<AuditReport | null>(null);
  const [distributionLabel, setDistributionLabel] = useState<string | null>(null);
  const [checklist, setChecklist] = useState<AdaptiveChecklistItem[]>([]);
  const [resolutionNote, setResolutionNote] = useState<string>('');
  const [evidenceResult, setEvidenceResult] = useState<EvidenceScoreResult | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [reviewerNote, setReviewerNote] = useState<string>('');
  const [spaceKeyInput, setSpaceKeyInput] = useState<string>('');

  const loadState = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = (await invoke<AuditStateResponse>('getAuditState')) as AuditStateResponse;
      setIssueKey(data.issueKey);
      setReport(data.report);
      setDistributionLabel(data.distributionLabel);
      setChecklist(data.report?.checklist ?? []);
      if (data.report?.reviewerNote) {
        setReviewerNote(data.report.reviewerNote);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load audit state.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const handleRunAudit = async () => {
    setBusyAction('audit');
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const nextReport = (await invoke<AuditReport>('runManualAudit')) as AuditReport;
      setReport(nextReport);
      setChecklist(nextReport.checklist ?? []);
      setInfoMsg(`Cumulative compliance audit completed for ${nextReport.issueKey}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to run compliance audit.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSeedDemo = async () => {
    setBusyAction('seed');
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const nextReport = (await invoke<AuditReport>('seedDemoScenario')) as AuditReport;
      setReport(nextReport);
      setChecklist(nextReport.checklist ?? []);
      setDistributionLabel('9 of 10 Standard Route vs. 1 of 10 Documented Exception');
      setInfoMsg(
        'Seeded 9-vs-1 operational cluster, excluded low-evidence closures ("done", "se resolvió"), and audited this issue.'
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to seed demo workspace.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleChecklistStatusChange = (id: string, status: ChecklistStepStatus) => {
    setChecklist((prev) => prev.map((item) => (item.id === id ? { ...item, status } : item)));
  };

  const handleChecklistNoteChange = (id: string, operatorNote: string) => {
    setChecklist((prev) =>
      prev.map((item) => (item.id === id ? { ...item, operatorNote } : item))
    );
  };

  const handleSaveChecklist = async () => {
    setBusyAction('checklist');
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = (await invoke<{ report: AuditReport; evidence: EvidenceScoreResult }>(
        'saveChecklistProgress',
        { checklist, resolutionNote }
      )) as { report: AuditReport; evidence: EvidenceScoreResult };
      setReport(res.report);
      setEvidenceResult(res.evidence);
      setInfoMsg(
        `Evidence Gatekeeper: ${res.evidence.status} (${res.evidence.score}/100) — ${res.evidence.reason}`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save checklist progress.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleHumanDecision = async (decision: 'APPROVED_BY_HUMAN' | 'REJECTED_BY_HUMAN') => {
    setBusyAction(decision);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const updated = (await invoke<AuditReport>('submitHumanDecision', {
        decision,
        reviewerNote,
      })) as AuditReport;
      setReport(updated);
      setInfoMsg(
        decision === 'APPROVED_BY_HUMAN'
          ? 'Gate approved by human reviewer. You may now publish the Confluence Certificate.'
          : 'Gate rejected. Issue remains blocked for deployment.'
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to submit human decision.');
    } finally {
      setBusyAction(null);
    }
  };

  const handlePublishCertificate = async () => {
    setBusyAction('certificate');
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const result = (await invoke<{ certificateUrl: string; report: AuditReport }>(
        'publishCertificateFromPanel',
        { spaceKey: spaceKeyInput.trim() || undefined }
      )) as { certificateUrl: string; report: AuditReport };
      setReport(result.report);
      setInfoMsg('Compliance Verification Certificate published to Confluence.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to publish certificate.');
    } finally {
      setBusyAction(null);
    }
  };

  if (loading) {
    return (
      <Box padding="space.200">
        <Inline space="space.100" alignBlock="center">
          <Spinner size="medium" />
          <Text>Loading AuditFlow Operator Checklist &amp; Gate...</Text>
        </Inline>
      </Box>
    );
  }

  const canPublishCertificate =
    report !== null &&
    (report.complianceStatus === 'COMPLIANT' || report.complianceStatus === 'APPROVED_BY_HUMAN');

  const checklistHead = {
    cells: [
      { key: 'route', content: 'Route & Frequency' },
      { key: 'step', content: 'Adaptive Checklist Step' },
      { key: 'status', content: 'Operator Status' },
      { key: 'note', content: 'Finding / Verification Note' },
    ],
  };

  const checklistRows = checklist.map((item) => ({
    key: item.id,
    cells: [
      {
        key: 'route',
        content: (
          <Lozenge appearance={item.routeType === 'STANDARD_ROUTE' ? 'inprogress' : 'moved'}>
            {item.frequencyLabel}
          </Lozenge>
        ),
      },
      {
        key: 'step',
        content: <Text>{item.step}</Text>,
      },
      {
        key: 'status',
        content: (
          <Select
            options={CHECKLIST_OPTIONS}
            value={CHECKLIST_OPTIONS.find((o) => o.value === item.status)}
            onChange={(opt) => {
              const selected = (opt as { value?: ChecklistStepStatus } | null)?.value;
              if (selected) {
                handleChecklistStatusChange(item.id, selected);
              }
            }}
          />
        ),
      },
      {
        key: 'note',
        content: (
          <Textfield
            name={`note-${item.id}`}
            placeholder="Root cause / finding note..."
            value={item.operatorNote ?? ''}
            onChange={(e) => handleChecklistNoteChange(item.id, e.target.value)}
          />
        ),
      },
    ],
  }));

  const findingsHead = {
    cells: [
      { key: 'rule', content: 'Rule' },
      { key: 'status', content: 'Status' },
      { key: 'severity', content: 'Severity' },
      { key: 'detail', content: 'Policy Citation & Detail' },
    ],
  };

  const findingsRows = (report?.findings ?? []).map((finding: AuditFinding, index: number) => ({
    key: `${finding.ruleCode}-${index}`,
    cells: [
      { key: 'rule', content: <Strong>{finding.ruleCode}</Strong> },
      {
        key: 'status',
        content: (
          <Lozenge appearance={getFindingAppearance(finding.status)}>{finding.status}</Lozenge>
        ),
      },
      { key: 'severity', content: <Text>{finding.severity}</Text> },
      {
        key: 'detail',
        content: (
          <Stack space="space.050">
            <Text>{finding.detail}</Text>
            <Text>
              <Em>Citation: {finding.citation}</Em>
            </Text>
          </Stack>
        ),
      },
    ],
  }));

  return (
    <Box padding="space.150">
      <Stack space="space.200">
        {/* Header with Inferred Domain & Risk Score */}
        <Inline spread="space-between" alignBlock="center">
          <Stack space="space.050">
            <Inline space="space.100" alignBlock="center">
              <Heading as="h3">AuditFlow Operator Panel ({issueKey})</Heading>
              <Tag text={getDomainDisplay(report?.inferredDomain)} color="blue" />
            </Inline>
            {distributionLabel && (
              <Text>
                Verified Cluster Pattern: <Strong>{distributionLabel}</Strong>
              </Text>
            )}
            {report ? (
              <Text>
                Policy Source: <Strong>{report.policySourceTitle}</Strong>
              </Text>
            ) : (
              <Text>Run an audit or seed the demo workspace to load the Live Adaptive Checklist.</Text>
            )}
          </Stack>

          {report && (
            <Inline space="space.100" alignBlock="center">
              <Lozenge appearance={getStatusAppearance(report.complianceStatus)} isBold>
                {report.complianceStatus}
              </Lozenge>
              <Badge appearance={report.riskScore >= 40 ? 'removed' : 'added'}>
                {report.riskScore}
              </Badge>
              <Text>
                <Strong>Risk Score: {report.riskScore} / 100</Strong>
              </Text>
            </Inline>
          )}
        </Inline>

        {/* Action Bar */}
        <Inline space="space.100" alignBlock="center">
          <ButtonGroup label="AuditFlow operator actions">
            <Button appearance="primary" isDisabled={busyAction !== null} onClick={handleRunAudit}>
              {busyAction === 'audit' ? 'Auditing...' : 'Run Compliance Audit'}
            </Button>
            <Button appearance="default" isDisabled={busyAction !== null} onClick={handleSeedDemo}>
              {busyAction === 'seed' ? 'Seeding...' : 'Seed Demo Workspace (1-Click)'}
            </Button>
            <Button
              appearance="subtle"
              isDisabled={busyAction !== null || !canPublishCertificate}
              onClick={handlePublishCertificate}
            >
              {busyAction === 'certificate' ? 'Publishing...' : 'Publish Confluence Certificate'}
            </Button>
          </ButtonGroup>
        </Inline>

        {canPublishCertificate && (
          <Inline space="space.100" alignBlock="center">
            <Text>Target Confluence Space Key (optional):</Text>
            <Textfield
              name="spaceKey"
              placeholder="e.g. ENG or FIN (defaults to first space)"
              value={spaceKeyInput}
              onChange={(e) => setSpaceKeyInput(e.target.value)}
            />
          </Inline>
        )}

        {/* Triage / Misclassification Alert */}
        {report?.triageAlert && (
          <SectionMessage title="Triage & Classification Alert" appearance="warning">
            <Text>{report.triageAlert}</Text>
          </SectionMessage>
        )}

        {/* Cumulative Subtask Spec Summary */}
        {report?.subtaskSpecSummary && (
          <SectionMessage title="Cumulative Subtask Technical Spec" appearance="discovery">
            <Text>{report.subtaskSpecSummary}</Text>
          </SectionMessage>
        )}

        {/* Feedback Banners */}
        {errorMsg && (
          <SectionMessage title="AuditFlow Error" appearance="error">
            <Text>{errorMsg}</Text>
          </SectionMessage>
        )}

        {infoMsg && (
          <SectionMessage title="AuditFlow Update" appearance="information">
            <Text>{infoMsg}</Text>
          </SectionMessage>
        )}

        {/* Evidence Quality Gatekeeper Status */}
        {evidenceResult && (
          <SectionMessage
            title={`Evidence Quality Gatekeeper: ${evidenceResult.status} (${evidenceResult.score}/100)`}
            appearance={evidenceResult.status === 'VERIFIED' ? 'success' : 'warning'}
          >
            <Text>{evidenceResult.reason}</Text>
          </SectionMessage>
        )}

        {/* Published Certificate Banner */}
        {report?.certificateUrl && (
          <SectionMessage title="Compliance Verification Certificate Published" appearance="success">
            <Stack space="space.100">
              <Text>
                Immutable compliance record archived in Confluence for{' '}
                <Strong>{report.issueKey}</Strong>.
              </Text>
              <Link href={report.certificateUrl} openNewTab>
                Open Confluence Certificate
              </Link>
              <CodeBlock language="text" text={report.certificateUrl} />
            </Stack>
          </SectionMessage>
        )}

        {/* Live Adaptive Checklist */}
        {checklist.length > 0 && (
          <Stack space="space.100">
            <Heading as="h4">Live Adaptive Checklist (Standard Route vs. Known Exceptions)</Heading>
            <DynamicTable head={checklistHead} rows={checklistRows} />
            <TextArea
              name="resolutionNote"
              placeholder="Summarize concrete root cause & verification evidence (low-effort closures like 'done' or 'ya quedó' are blocked by the Evidence Gatekeeper)..."
              value={resolutionNote}
              onChange={(e) => setResolutionNote(e.target.value)}
            />
            <Button
              appearance="primary"
              isDisabled={busyAction !== null}
              onClick={handleSaveChecklist}
            >
              {busyAction === 'checklist'
                ? 'Validating Evidence...'
                : 'Save Checklist & Verify Evidence Gatekeeper'}
            </Button>
          </Stack>
        )}

        {/* Rule-by-Rule Findings Table */}
        {report && report.findings.length > 0 && (
          <Stack space="space.100">
            <Heading as="h4">Policy Cross-Reference Findings</Heading>
            <DynamicTable head={findingsHead} rows={findingsRows} />
          </Stack>
        )}

        {/* Human-in-the-Loop Gate */}
        {report && report.complianceStatus === 'BLOCKED_HUMAN_GATE' && (
          <SectionMessage title="Human-in-the-Loop Sign-Off Required" appearance="warning">
            <Stack space="space.150">
              <Text>
                Risk Score is <Strong>{report.riskScore} / 100</Strong> (threshold: 40). External
                MCP deployment checks (`check-policy-blockers`) will block release until a human
                reviewer approves or rejects this gate.
              </Text>
              <TextArea
                name="reviewerNote"
                placeholder="Enter justification, PO reference, or CISO/VP Finance sign-off note..."
                value={reviewerNote}
                onChange={(e) => setReviewerNote(e.target.value)}
              />
              <ButtonGroup label="Human-in-the-Loop decision">
                <Button
                  appearance="primary"
                  isDisabled={busyAction !== null}
                  onClick={() => handleHumanDecision('APPROVED_BY_HUMAN')}
                >
                  {busyAction === 'APPROVED_BY_HUMAN'
                    ? 'Approving...'
                    : 'Approve & Unblock Gate'}
                </Button>
                <Button
                  appearance="danger"
                  isDisabled={busyAction !== null}
                  onClick={() => handleHumanDecision('REJECTED_BY_HUMAN')}
                >
                  {busyAction === 'REJECTED_BY_HUMAN'
                    ? 'Rejecting...'
                    : 'Reject & Keep Blocked'}
                </Button>
              </ButtonGroup>
            </Stack>
          </SectionMessage>
        )}

        {report && (
          <Text>
            <Em>
              Last evaluated: {report.evaluatedAt}
              {report.approvedBy ? ` | Reviewed by: ${report.approvedBy}` : ''}
            </Em>
          </Text>
        )}
      </Stack>
    </Box>
  );
};

ForgeReconciler.render(<IssueAuditPanel />);
