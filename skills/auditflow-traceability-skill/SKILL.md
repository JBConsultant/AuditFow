---
name: auditflow-traceability-skill
description: Self-learning Living SOP, Adaptive Checklist, Evidence Quality Gatekeeper, and Fishbone Root-Cause Governance skill for Jira and Confluence.
---

# AuditFlow Living SOP & Root-Cause Governance Skill

1. Call `get-adaptive-checklist` with `projectKey` (and optional `issueKey`) to retrieve the inferred operational domain, Live Adaptive Checklist, `9 vs 1` verified resolution distribution, and documented exceptions.
2. Call `audit-jira-compliance` with the target `issueKey` (and optional `policyPageId`) to audit the parent issue and its subtasks into a cumulative technical spec against active Confluence SOPs, scoring resolution evidence via the Evidence Quality Gatekeeper.
3. Call `check-policy-blockers` with `projectKey` (or `issueKey`) before external IDE or CI/CD agents proceed with a release to verify no `BLOCKED_HUMAN_GATE` items remain.
4. Sanitize all sensitive payloads with `redact-sensitive-payload` before returning operational context to external MCP clients.
5. Once an issue or Living SOP is approved by a human reviewer, call `publish-audit-certificate` with `spaceKey` and either `issueKey` or `projectKey` to publish the Compliance Verification Certificate or Living SOP + Fishbone Root-Cause Analysis to Confluence.
