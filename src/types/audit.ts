/**
 * Strict data contracts for AuditFlow: Self-Learning Living SOP,
 * Adaptive Checklist & Root-Cause Governance Engine.
 */

/** Severity levels aligned with enterprise risk scoring. */
export type SeverityLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

/** Possible compliance states for an audited Jira or JSM issue. */
export type ComplianceStatus =
  | 'COMPLIANT'
  | 'BLOCKED_HUMAN_GATE'
  | 'APPROVED_BY_HUMAN'
  | 'REJECTED_BY_HUMAN';

/** Outcome of evaluating a single policy rule against an issue. */
export type FindingStatus = 'PASS' | 'FAIL' | 'WARNING';

/** Automatically inferred operational domain of a Jira project/issue. */
export type OperationalDomain =
  | 'SOFTWARE_ENGINEERING'
  | 'FIELD_OPERATIONS'
  | 'REGULATED_BUSINESS_OPS';

/** Evidence Quality Gatekeeper classification for closed/resolved tickets. */
export type EvidenceQualityStatus = 'VERIFIED' | 'LOW_EVIDENCE_EXCLUDED';

/** Operator selection for each Live Adaptive Checklist step. */
export type ChecklistStepStatus = 'PENDING' | 'APPLIED' | 'NOT_APPLICABLE' | 'VARIATION';

/** Fishbone (Ishikawa) root-cause categories. */
export type FishboneCategory =
  | 'PROCESS_METHOD'
  | 'SYSTEM_TOOLING'
  | 'DATA_ENVIRONMENT'
  | 'HUMAN_HANDOFF';

/**
 * Result of scoring resolution evidence quality (0-100) to filter out
 * low-effort closures such as "done" or "se resolvió".
 */
export interface EvidenceScoreResult {
  score: number;
  status: EvidenceQualityStatus;
  reason: string;
}

/**
 * Interactive step in the Live Adaptive Checklist rendered in the Operator Panel.
 */
export interface AdaptiveChecklistItem {
  id: string;
  step: string;
  routeType: 'STANDARD_ROUTE' | 'KNOWN_EXCEPTION';
  frequencyLabel: string;
  status: ChecklistStepStatus;
  operatorNote?: string;
}

/**
 * Historical or seeded ticket record used for pattern clustering and Fishbone synthesis.
 */
export interface ClusteredTicketRecord {
  issueKey: string;
  summary: string;
  domain: OperationalDomain;
  route: 'STANDARD_ROUTE' | 'DOCUMENTED_EXCEPTION';
  evidenceScore: number;
  evidenceStatus: EvidenceQualityStatus;
  resolutionNote: string;
  subtaskCount: number;
  closedAt: string;
  flaggedMisclassified?: boolean;
}

/**
 * Aggregated pattern distribution (e.g., 9 of 10 Standard Route vs. 1 of 10 Exception).
 */
export interface PatternClusterSummary {
  clusterName: string;
  domain: OperationalDomain;
  standardCount: number;
  exceptionCount: number;
  excludedCount: number;
  distributionLabel: string;
  exceptions: Array<{
    issueKey: string;
    summary: string;
    justification: string;
  }>;
}

/**
 * Single root-cause branch in the AI-synthesized Fishbone (Ishikawa) breakdown.
 */
export interface FishboneCause {
  category: FishboneCategory;
  categoryLabel: string;
  rootCause: string;
  frequency: number;
  affectedIssues: string[];
}

/**
 * Complete Fishbone (Ishikawa) root-cause analysis for a project cluster.
 */
export interface FishboneAnalysis {
  clusterName: string;
  generatedAt: string;
  causes: FishboneCause[];
  summary: string;
}

/**
 * Immutable record of a Living SOP published to Confluence,
 * persisted in Forge Storage under `published_sops:${projectKey}`.
 */
export interface PublishedSopRecord {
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
  storageMode?: 'CONFLUENCE_PAGE' | 'AUDITFLOW_VERIFIED_REGISTRY';
  confluencePendingSync?: boolean;
  sopContent?: string;
}

/**
 * Project-level Governance Board state persisted under `governance:${projectKey}`.
 */
export interface GovernanceState {
  projectKey: string;
  inferredDomain: OperationalDomain;
  clusterSummary: PatternClusterSummary;
  fishbone: FishboneAnalysis;
  verifiedRecords: ClusteredTicketRecord[];
  excludedRecords: ClusteredTicketRecord[];
  sopStatus: 'DRAFT' | 'APPROVED_STANDARD_SOP';
  exceptionJustificationNote?: string;
  approvedBy?: string;
  livingSopUrl?: string;
  publishedRevisionSignature?: string;
  latestSopVersion?: number;
  lastUpdated: string;
}

/**
 * Structured compliance rule extracted from a Confluence SOP page
 * or provided by the default enterprise governance baseline.
 */
export interface PolicyRule {
  id: string;
  code: string;
  title: string;
  maxAmount?: number;
  requiredApprovalRole?: string;
  requiredEvidenceKeywords: string[];
  severity: SeverityLevel;
}

/**
 * Individual finding produced when cross-referencing an issue
 * against a specific PolicyRule.
 */
export interface AuditFinding {
  ruleCode: string;
  status: FindingStatus;
  citation: string;
  detail: string;
  severity: SeverityLevel;
}

/**
 * Complete compliance evaluation report persisted in Forge Key-Value Storage
 * under `audit:${issueKey}` and rendered in the Jira Issue Panel.
 */
export interface AuditReport {
  issueKey: string;
  projectKey: string;
  riskScore: number;
  complianceStatus: ComplianceStatus;
  findings: AuditFinding[];
  policySourceTitle: string;
  policyPageId?: string;
  evaluatedAt: string;
  approvedBy?: string;
  reviewerNote?: string;
  certificateUrl?: string;
  /** Automatically inferred domain for Surface A display. */
  inferredDomain?: OperationalDomain;
  /** Optional triage / missing-info / misclassification alert. */
  triageAlert?: string;
  /** Evidence Quality Gatekeeper score for the operator's checklist/notes. */
  evidenceScore?: number;
  evidenceStatus?: EvidenceQualityStatus;
  /** Live Adaptive Checklist items derived from verified cluster + SOP. */
  checklist?: AdaptiveChecklistItem[];
  /** Cumulative technical spec summary synthesized from parent + subtasks. */
  subtaskSpecSummary?: string;
}

/**
 * Normalized Jira issue payload passed into the pure audit engine.
 */
export interface JiraIssueInput {
  key: string;
  summary: string;
  description: string;
  status: string;
  labels: string[];
  issueType?: string;
  subtasks?: Array<{ key: string; summary: string; status: string }>;
  amount?: number;
  approverMentioned?: boolean;
}

/**
 * Result of scanning and redacting PII, secrets, and financial identifiers.
 */
export interface RedactionResult {
  redactedText: string;
  redactionCount: number;
  detectedTypes: string[];
}
