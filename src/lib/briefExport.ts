// Exportable Audited Analysis Brief (.md and .json) for compliance review.

import type { SchemaCard } from './privacy.ts';
import type { SqlExecutionResult } from './sqlEngine.ts';
import type { WireAuditEntry } from './wireAudit.ts';

export type BriefInput = {
  question: string;
  sql: string;
  schemaCard: SchemaCard;
  outboundPayloadSha256: string;
  canaryPassed: boolean;
  stage1Source: string;
  stage2Source: string;
  degradedNote?: string | null;
  routeTrail?: string[];
  result: SqlExecutionResult;
  wireLogs: WireAuditEntry[];
  generatedAt?: string;
};

export function formatBriefMarkdown(input: BriefInput): string {
  const ts = input.generatedAt ?? new Date().toISOString();
  const header = `| ${input.result.columns.join(' | ')} |`;
  const sep = `| ${input.result.columns.map(() => '---').join(' | ')} |`;
  const body = input.result.rows
    .slice(0, 50)
    .map((r) => `| ${r.map((v) => String(v ?? '')).join(' | ')} |`)
    .join('\n');

  const auditRows = input.wireLogs
    .slice(-10)
    .map(
      (l) =>
        `- \`${l.method}\` \`${l.host}\` · ${l.requestBytes} B · status=${l.status ?? 'network_error'} · sha256=${l.payloadSha256 ?? 'none'}`,
    )
    .join('\n');

  return [
    '# SchemaShield Audited Analysis Brief',
    '',
    `- **Generated**: ${ts}`,
    `- **Question**: ${input.question}`,
    `- **Stage 1 (Schema Profiling)**: \`${input.stage1Source}\``,
    `- **Stage 2 (SQL Synthesis)**: \`${input.stage2Source}\``,
    `- **Stage 3 (Local Execution)**: \`local_sql_js\` (${input.result.elapsedMs} ms, ${input.result.rows.length} aggregate rows)`,
    `- **Outbound Payload SHA-256**: \`${input.outboundPayloadSha256}\``,
    `- **Local Canary Guard**: ${input.canaryPassed ? 'PASS (0 raw cell/PII leaks)' : 'BLOCKED'}`,
    ...(input.degradedNote ? [`- **Fallback Notice**: ${input.degradedNote}`] : []),
    ...(input.routeTrail?.length ? ['- **Stage 2 Route**:', ...input.routeTrail.map((s, i) => `  ${i + 1}. ${s}`)] : []),
    '',
    '## Validated Read-Only SQL',
    '',
    '```sql',
    input.sql.trim(),
    '```',
    '',
    '## Local Aggregate Output',
    '',
    input.result.columns.length ? [header, sep, body].join('\n') : '_No rows returned._',
    '',
    '## Wire Audit Summary (In-App Fetch Log)',
    '',
    auditRows || '- 0 outbound HTTP requests recorded during this session.',
    '',
  ].join('\n');
}

export function formatBriefJson(input: BriefInput): string {
  return JSON.stringify(
    {
      brief_version: 1,
      generated_at: input.generatedAt ?? new Date().toISOString(),
      question: input.question,
      routing: {
        stage1_profile: input.stage1Source,
        stage2_sql: input.stage2Source,
        stage3_compute: 'local_sql_js',
      },
      privacy_audit: {
        canary_passed: input.canaryPassed,
        outbound_payload_sha256: input.outboundPayloadSha256,
        schema_card_bytes: JSON.stringify(input.schemaCard).length,
        suppressed_buckets_total: input.schemaCard.suppressed_buckets_total,
      },
      degraded_note: input.degradedNote ?? null,
      route_trail: input.routeTrail ?? [],
      sql: input.sql.trim(),
      result: {
        columns: input.result.columns,
        rows: input.result.rows,
        elapsed_ms: input.result.elapsedMs,
      },
      wire_audit_tail: input.wireLogs.slice(-10),
    },
    null,
    2,
  );
}
