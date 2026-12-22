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
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Tag,
  Text,
  TextArea,
  Textfield,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { computeGovernanceRevisionSignature } from '../services/auditEngine';
import type {
  ClusteredTicketRecord,
  FishboneCause,
  GovernanceState,
  OperationalDomain,
  PublishedSopRecord,
} from '../types/audit';

interface GovernanceResponse {
  projectKey: string;
  governance: GovernanceState | null;
  publishedSops: PublishedSopRecord[];
}

function formatDomain(domain?: OperationalDomain): string {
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
 * Detects Forge OAuth user-consent / authentication errors in resolver rejections
 * so the UI can display an actionable re-consent recovery banner.
 */
function isConsentError(message: string | null): boolean {
  if (!message) {
    return false;
  }
  return /consent|NEEDS_AUTHENTICATION_ERR|NeedsAuthenticationError|allow access|unauthorized|authentication/i.test(
    message
  );
}

/**
 * Surface B — Supervisor & Implementer Governance Board (`jira:projectPage`).
 * Displays clustered resolution patterns (9 vs 1), excluded low-evidence closures,
 * AI-synthesized Fishbone (Ishikawa) root-cause breakdowns, and Human-in-the-Loop
 * Living SOP approval & Confluence publishing controls.
 */
const GovernanceBoard = () => {
  const [projectKey, setProjectKey] = useState<string>('...');
  const [governance, setGovernance] = useState<GovernanceState | null>(null);
  const [publishedSops, setPublishedSops] = useState<PublishedSopRecord[]>([]);
  const [exceptionNote, setExceptionNote] = useState<string>('');
  const [spaceKeyInput, setSpaceKeyInput] = useState<string>('');
  const [showAdvancedSpace, setShowAdvancedSpace] = useState<boolean>(false);
  const [previewSopId, setPreviewSopId] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  const loadBoard = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = (await invoke<GovernanceResponse>('getGovernanceBoard')) as GovernanceResponse;
      setProjectKey(data.projectKey);
      setGovernance(data.governance);
      setPublishedSops(data.publishedSops ?? []);
      if (data.governance?.exceptionJustificationNote) {
        setExceptionNote(data.governance.exceptionJustificationNote);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load Governance Board.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBoard();
  }, [loadBoard]);

  const handleSeedDemo = async () => {
    setBusyAction('seed');
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = (await invoke<{ governance: GovernanceState }>(
        'seedDemoWorkspace'
      )) as { governance: GovernanceState };
      setGovernance(res.governance);
      setExceptionNote(res.governance.exceptionJustificationNote ?? '');
      setInfoMsg(
        'Demo workspace seeded with 9 Standard Route tickets, 1 Documented Exception, and 2 LOW_EVIDENCE_EXCLUDED closures.'
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to seed demo workspace.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleApproveSop = async () => {
    setBusyAction('approve');
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const updated = (await invoke<GovernanceState>('approveGovernanceSop', {
        exceptionJustificationNote: exceptionNote,
      })) as GovernanceState;
      setGovernance(updated);
      setInfoMsg('Standard SOP & Exception Justification approved by Supervisor.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to approve SOP.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleFlagMisclassified = async (targetIssueKey: string) => {
    setBusyAction(`flag-${targetIssueKey}`);
    setErrorMsg(null);
    try {
      const updated = (await invoke<GovernanceState>('flagMisclassifiedTicket', {
        targetIssueKey,
      })) as GovernanceState;
      setGovernance(updated);
      setInfoMsg(`Updated misclassification flag for ${targetIssueKey}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to flag ticket.');
    } finally {
      setBusyAction(null);
    }
  };

  const handlePublishLivingSop = async () => {
    setBusyAction('publish');
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = (await invoke<{
        livingSopUrl: string;
        governance: GovernanceState;
        latestSop?: PublishedSopRecord;
        publishedSops?: PublishedSopRecord[];
      }>('publishLivingSop', {
        spaceKey: spaceKeyInput.trim() || undefined,
        exceptionJustificationNote: exceptionNote,
      })) as {
        livingSopUrl: string;
        governance: GovernanceState;
        latestSop?: PublishedSopRecord;
        publishedSops?: PublishedSopRecord[];
      };
      setGovernance(res.governance);
      if (res.publishedSops) {
        setPublishedSops(res.publishedSops);
      }
      if (res.latestSop?.confluencePendingSync) {
        setPreviewSopId(res.latestSop.pageId);
        setInfoMsg(
          `Living SOP (v${res.latestSop.version}) published to AuditFlow Verified Registry (Confluence space not initialized yet).`
        );
      } else {
        setInfoMsg(
          `Living SOP (v${res.latestSop?.version ?? res.governance.latestSopVersion ?? 1}) & Fishbone Root-Cause Analysis published to Confluence.`
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to publish Living SOP.');
    } finally {
      setBusyAction(null);
    }
  };

  if (loading) {
    return (
      <Box padding="space.300">
        <Inline space="space.100" alignBlock="center">
          <Spinner size="medium" />
          <Text>Loading AuditFlow Governance Board...</Text>
        </Inline>
      </Box>
    );
  }

  const verifiedHead = {
    cells: [
      { key: 'issue', content: 'Issue' },
      { key: 'route', content: 'Route' },
      { key: 'score', content: 'Evidence' },
      { key: 'note', content: 'Verified Resolution Detail' },
      { key: 'triage', content: 'Triage Action' },
    ],
  };

  const verifiedRows = (governance?.verifiedRecords ?? []).map((rec: ClusteredTicketRecord) => ({
    key: rec.issueKey,
    cells: [
      {
        key: 'issue',
        content: (
          <Inline space="space.050" alignBlock="center">
            <Strong>{rec.issueKey}</Strong>
            {rec.flaggedMisclassified && <Lozenge appearance="removed">MISCLASSIFIED</Lozenge>}
          </Inline>
        ),
      },
      {
        key: 'route',
        content: (
          <Lozenge appearance={rec.route === 'STANDARD_ROUTE' ? 'inprogress' : 'moved'}>
            {rec.route === 'STANDARD_ROUTE' ? 'Standard Route' : 'Exception'}
          </Lozenge>
        ),
      },
      {
        key: 'score',
        content: <Badge appearance="added">{rec.evidenceScore}</Badge>,
      },
      {
        key: 'note',
        content: <Text>{rec.resolutionNote}</Text>,
      },
      {
        key: 'triage',
        content: (
          <Button
            appearance="subtle"
            isDisabled={busyAction !== null}
            onClick={() => handleFlagMisclassified(rec.issueKey)}
          >
            {rec.flaggedMisclassified ? 'Unflag' : 'Flag Misclassified'}
          </Button>
        ),
      },
    ],
  }));

  const excludedHead = {
    cells: [
      { key: 'issue', content: 'Issue' },
      { key: 'status', content: 'Gatekeeper Status' },
      { key: 'raw', content: 'Rejected Closure Text' },
    ],
  };

  const excludedRows = (governance?.excludedRecords ?? []).map((rec: ClusteredTicketRecord) => ({
    key: rec.issueKey,
    cells: [
      { key: 'issue', content: <Strong>{rec.issueKey}</Strong> },
      {
        key: 'status',
        content: <Lozenge appearance="removed">{rec.evidenceStatus}</Lozenge>,
      },
      { key: 'raw', content: <Text>{rec.resolutionNote}</Text> },
    ],
  }));

  const fishboneHead = {
    cells: [
      { key: 'cat', content: 'Ishikawa Category' },
      { key: 'cause', content: 'Synthesized Root Cause' },
      { key: 'freq', content: 'Frequency' },
      { key: 'issues', content: 'Affected Issues' },
    ],
  };

  const fishboneRows = (governance?.fishbone.causes ?? []).map((c: FishboneCause) => ({
    key: c.category,
    cells: [
      { key: 'cat', content: <Strong>{c.categoryLabel}</Strong> },
      { key: 'cause', content: <Text>{c.rootCause}</Text> },
      { key: 'freq', content: <Badge appearance="primary">{c.frequency}</Badge> },
      {
        key: 'issues',
        content: <Text>{c.affectedIssues.join(', ') || 'None'}</Text>,
      },
    ],
  }));

  const currentRevisionSignature = governance
    ? computeGovernanceRevisionSignature({
        inferredDomain: governance.inferredDomain,
        sopStatus: governance.sopStatus,
        exceptionJustificationNote: exceptionNote,
        clusterSummary: governance.clusterSummary,
        verifiedRecords: governance.verifiedRecords,
      })
    : '';

  const isPublishedForCurrentRevision = Boolean(
    governance?.publishedRevisionSignature &&
      currentRevisionSignature === governance.publishedRevisionSignature
  );

  const latestSop = publishedSops[0] ?? null;
  const latestSopUrl = latestSop?.url ?? governance?.livingSopUrl;
  const latestVersion = latestSop?.version ?? governance?.latestSopVersion ?? 1;

  const sopRegistryHead = {
    cells: [
      { key: 'title', content: 'Title & Version' },
      { key: 'coverage', content: 'Coverage' },
      { key: 'date', content: 'Published Date' },
      { key: 'link', content: 'Confluence' },
    ],
  };

  const sopRegistryRows = publishedSops.map((rec: PublishedSopRecord) => ({
    key: `${rec.pageId}-v${rec.version}`,
    cells: [
      {
        key: 'title',
        content: (
          <Inline space="space.050" alignBlock="center">
            <Lozenge appearance="success">{`v${rec.version}`}</Lozenge>
            <Strong>{rec.title}</Strong>
          </Inline>
        ),
      },
      {
        key: 'coverage',
        content: (
          <Text>{`${rec.standardCount} Standard / ${rec.exceptionCount} Exception`}</Text>
        ),
      },
      {
        key: 'date',
        content: <Text>{rec.publishedAt.slice(0, 19).replace('T', ' ')}</Text>,
      },
      {
        key: 'link',
        content:
          rec.storageMode === 'CONFLUENCE_PAGE' && rec.url ? (
            <Link href={rec.url} openNewTab>
              Open in Confluence ↗
            </Link>
          ) : (
            <Button
              appearance="subtle"
              onClick={() =>
                setPreviewSopId(previewSopId === rec.pageId ? null : rec.pageId)
              }
            >
              {previewSopId === rec.pageId ? 'Hide SOP Spec' : 'View Published SOP Spec'}
            </Button>
          ),
      },
    ],
  }));

  return (
    <Box padding="space.250">
      <Stack space="space.250">
        {/* Top Governance Header */}
        <Inline spread="space-between" alignBlock="center">
          <Stack space="space.050">
            <Inline space="space.100" alignBlock="center">
              <Heading as="h2">AuditFlow Governance Board — {projectKey}</Heading>
              {governance && (
                <Tag text={formatDomain(governance.inferredDomain)} color="purple" />
              )}
            </Inline>
            <Text>
              Self-Learning Living SOP, Evidence Quality Gatekeeper &amp; AI Fishbone Root-Cause
              Governance
            </Text>
          </Stack>

          <ButtonGroup label="Governance board actions">
            <Button appearance="primary" isDisabled={busyAction !== null} onClick={handleSeedDemo}>
              {busyAction === 'seed' ? 'Seeding...' : 'Seed Demo Workspace (1-Click)'}
            </Button>
            <Button appearance="default" isDisabled={busyAction !== null} onClick={loadBoard}>
              Refresh
            </Button>
          </ButtonGroup>
        </Inline>

        {errorMsg && isConsentError(errorMsg) && (
          <SectionMessage title="Authorization Required" appearance="warning">
            <Stack space="space.100">
              <Text>
                Atlassian requires app consent for this action. Click Jira&apos;s{' '}
                <Strong>&quot;Allow access&quot;</Strong> prompt above (if shown), then click{' '}
                <Strong>Refresh</Strong>.
              </Text>
              <Button appearance="default" onClick={loadBoard}>
                Refresh
              </Button>
            </Stack>
          </SectionMessage>
        )}

        {errorMsg && !isConsentError(errorMsg) && (
          <SectionMessage title="Governance Board Error" appearance="error">
            <Text>{errorMsg}</Text>
          </SectionMessage>
        )}

        {infoMsg && (
          <SectionMessage title="Governance Update" appearance="information">
            <Text>{infoMsg}</Text>
          </SectionMessage>
        )}

        {!governance ? (
          <SectionMessage title="No Governance Data Yet" appearance="discovery">
            <Text>
              Click <Strong>Seed Demo Workspace (1-Click)</Strong> above to populate a realistic 9
              vs 1 pattern cluster, excluded low-evidence closures, and Fishbone root-cause
              synthesis.
            </Text>
          </SectionMessage>
        ) : (
          <Stack space="space.200">
            {/* KPI Summary Bar */}
            <Inline space="space.200" alignBlock="center">
              <Lozenge
                appearance={
                  governance.sopStatus === 'APPROVED_STANDARD_SOP' ? 'success' : 'moved'
                }
                isBold
              >
                {governance.sopStatus}
              </Lozenge>
              <Text>
                Pattern Distribution:{' '}
                <Strong>{governance.clusterSummary.distributionLabel}</Strong>
              </Text>
              <Text>
                Excluded Low-Evidence:{' '}
                <Strong>{governance.clusterSummary.excludedCount}</Strong>
              </Text>
            </Inline>

            <Tabs id="governance-tabs">
              <TabList>
                <Tab>Pattern Clusters &amp; Gatekeeper</Tab>
                <Tab>AI Fishbone (Ishikawa) Root Cause</Tab>
                <Tab>Living SOP Approval &amp; Confluence</Tab>
              </TabList>

              <TabPanel>
                <Box padding="space.150">
                  <Stack space="space.200">
                    <Heading as="h4">
                      Verified Resolution Cluster ({governance.verifiedRecords.length} tickets)
                    </Heading>
                    <DynamicTable head={verifiedHead} rows={verifiedRows} />

                    <Heading as="h4">
                      Evidence Quality Gatekeeper — Excluded Low-Evidence Closures (
                      {governance.excludedRecords.length})
                    </Heading>
                    <SectionMessage
                      title="Anti-Garbage Filter Active"
                      appearance="warning"
                    >
                      <Text>
                        Low-effort closures (e.g., "done", "resolved", "se resolvió") are
                        automatically quarantined as `LOW_EVIDENCE_EXCLUDED` so they never pollute
                        Standard Route statistics or Confluence SOPs.
                      </Text>
                    </SectionMessage>
                    <DynamicTable head={excludedHead} rows={excludedRows} />
                  </Stack>
                </Box>
              </TabPanel>

              <TabPanel>
                <Box padding="space.150">
                  <Stack space="space.150">
                    <Heading as="h4">
                      AI-Synthesized Fishbone (Ishikawa) Root-Cause Analysis
                    </Heading>
                    <Text>{governance.fishbone.summary}</Text>
                    <DynamicTable head={fishboneHead} rows={fishboneRows} />
                  </Stack>
                </Box>
              </TabPanel>

              <TabPanel>
                <Box padding="space.150">
                  <Stack space="space.200">
                    <Heading as="h4">
                      Human-in-the-Loop SOP Approval &amp; Confluence Publishing
                    </Heading>
                    <TextArea
                      name="exceptionJustificationNote"
                      placeholder="Document or edit the approved Exception Justification policy..."
                      value={exceptionNote}
                      onChange={(e) => setExceptionNote(e.target.value)}
                    />
                    <Inline space="space.100" alignBlock="center">
                      <Button
                        appearance="subtle"
                        onClick={() => setShowAdvancedSpace((prev) => !prev)}
                      >
                        {showAdvancedSpace
                          ? 'Hide Advanced Space Override'
                          : 'Advanced: Target Confluence Space (optional)'}
                      </Button>
                    </Inline>
                    {showAdvancedSpace && (
                      <Inline space="space.100" alignBlock="center">
                        <Text>Target Confluence Space Key (optional):</Text>
                        <Textfield
                          name="sopSpaceKey"
                          placeholder="Auto-discovers first space if blank"
                          value={spaceKeyInput}
                          onChange={(e) => setSpaceKeyInput(e.target.value)}
                        />
                      </Inline>
                    )}
                    <ButtonGroup label="Living SOP controls">
                      <Button
                        appearance="default"
                        isDisabled={busyAction !== null}
                        onClick={handleApproveSop}
                      >
                        {busyAction === 'approve' ? 'Approving...' : 'Approve Standard SOP'}
                      </Button>
                      <Button
                        appearance="primary"
                        isDisabled={busyAction !== null || isPublishedForCurrentRevision}
                        onClick={handlePublishLivingSop}
                      >
                        {busyAction === 'publish'
                          ? 'Publishing to Confluence...'
                          : isPublishedForCurrentRevision
                            ? `✅ Published (v${latestVersion})`
                            : 'Publish Living SOP'}
                      </Button>
                      {publishedSops.length > 0 && !isPublishedForCurrentRevision && (
                        <Button
                          appearance="warning"
                          isDisabled={busyAction !== null}
                          onClick={handlePublishLivingSop}
                        >
                          {busyAction === 'publish'
                            ? 'Publishing...'
                            : '🔄 Publish Updated Revision'}
                        </Button>
                      )}
                    </ButtonGroup>

                    {latestSop && latestSop.storageMode === 'CONFLUENCE_PAGE' && latestSopUrl && (
                      <SectionMessage title="Living SOP Published to Confluence" appearance="success">
                        <Stack space="space.100">
                          <Link href={latestSopUrl} openNewTab>
                            📄 Open Published SOP in Confluence →
                          </Link>
                          <CodeBlock language="text" text={latestSopUrl} />
                        </Stack>
                      </SectionMessage>
                    )}

                    {latestSop && latestSop.confluencePendingSync && (
                      <SectionMessage
                        title={`✅ Published (v${latestVersion}) — AuditFlow Verified Registry`}
                        appearance="success"
                      >
                        <Stack space="space.100">
                          <Text>
                            Saved in Forge Storage (`AUDITFLOW_VERIFIED_REGISTRY`). Confluence is
                            not initialized on this site yet, so the full formatted Living SOP is
                            available right here in Jira.
                          </Text>
                        </Stack>
                      </SectionMessage>
                    )}

                    {publishedSops.length > 0 && (
                      <Stack space="space.100">
                        <Heading as="h4">Published Living SOPs Registry</Heading>
                        <DynamicTable head={sopRegistryHead} rows={sopRegistryRows} />
                        {previewSopId &&
                          (() => {
                            const selected = publishedSops.find((s) => s.pageId === previewSopId);
                            return selected?.sopContent ? (
                              <Stack space="space.100">
                                <Heading as="h5">{selected.title}</Heading>
                                <CodeBlock language="markdown" text={selected.sopContent} />
                              </Stack>
                            ) : null;
                          })()}
                      </Stack>
                    )}

                    <Text>
                      <Em>
                        Last updated: {governance.lastUpdated}
                        {governance.approvedBy ? ` | Approved by: ${governance.approvedBy}` : ''}
                      </Em>
                    </Text>
                  </Stack>
                </Box>
              </TabPanel>
            </Tabs>
          </Stack>
        )}
      </Stack>
    </Box>
  );
};

ForgeReconciler.render(<GovernanceBoard />);
