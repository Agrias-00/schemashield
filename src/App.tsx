import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Cloud,
  Database,
  Download,
  FileSpreadsheet,
  Lock,
  Play,
  Settings,
  ShieldAlert,
  ShieldCheck,
  WifiOff,
  X,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { generateSyntheticHrDataset, parseCsvText, type ParsedDataset } from './lib/dataset.ts';
import {
  buildLocalCellIndex,
  buildSchemaCard,
  checkOutboundPayload,
  inferDeterministicColumnMeta,
  sha256HexSync,
  type LocalCellIndex,
  type SchemaCard,
} from './lib/privacy.ts';
import { LocalSqlRunner, SQL_RECIPES, checkQuestionCoverage, type SqlExecutionResult } from './lib/sqlEngine.ts';
import { installWireAudit, subscribeWireAudit, type WireAuditEntry } from './lib/wireAudit.ts';
import {
  checkChromeNanoAvailability,
  generateSqlHybrid,
  loadFirebaseConfig,
  prepareOnDeviceModel,
  profileColumnsOnDevice,
  saveFirebaseConfig,
  type FirebaseRuntimeConfig,
  type NanoStatus,
} from './lib/hybridAi.ts';
import { formatBriefJson, formatBriefMarkdown } from './lib/briefExport.ts';
import { deriveChartSpec } from './lib/chartData.ts';

const sqlRunner = new LocalSqlRunner();

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function downloadTextFile(fileName: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

export default function App() {
  const [dataset, setDataset] = useState<ParsedDataset | null>(null);
  const [cellIndex, setCellIndex] = useState<LocalCellIndex | null>(null);
  const [columnMeta, setColumnMeta] = useState<Record<string, { semantic: string; pii_blocked: boolean }>>({});
  const [stage1Source, setStage1Source] = useState<'on_device' | 'local_rules'>('local_rules');
  const [stage1Note, setStage1Note] = useState<string>('Load the 10,000-row HR roster or drop a CSV file to begin.');

  const [question, setQuestion] = useState<string>(SQL_RECIPES[0].question);
  const [stage2Source, setStage2Source] = useState<'in_cloud' | 'on_device' | 'local_recipe_fallback' | 'idle'>('idle');
  const [degradedNote, setDegradedNote] = useState<string | null>(null);
  const [stage2Model, setStage2Model] = useState<string | null>(null);
  const [routeTrail, setRouteTrail] = useState<string[]>([]);
  const [generatedSql, setGeneratedSql] = useState<string>(SQL_RECIPES[0].sql);
  const [chartTitle, setChartTitle] = useState<string>(SQL_RECIPES[0].title);
  const [sqlResult, setSqlResult] = useState<SqlExecutionResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [nanoStatus, setNanoStatus] = useState<NanoStatus>('unsupported');
  const [downloadPct, setDownloadPct] = useState<number | null>(null);
  const [firebaseCfg, setFirebaseCfg] = useState<FirebaseRuntimeConfig | null>(() => loadFirebaseConfig());
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);

  const [forceOffline, setForceOffline] = useState<boolean>(false);
  const [simulateCloudFailure, setSimulateCloudFailure] = useState<boolean>(false);
  const [busyStage1, setBusyStage1] = useState<boolean>(false);
  const [busyStage2, setBusyStage2] = useState<boolean>(false);
  const [wireLogs, setWireLogs] = useState<WireAuditEntry[]>([]);

  // Settings form drafts
  const [cfgJsonInput, setCfgJsonInput] = useState<string>('');
  const [debugTokenInput, setDebugTokenInput] = useState<string>(firebaseCfg?.appCheckDebugToken ?? '');
  const [recaptchaInput, setRecaptchaInput] = useState<string>(firebaseCfg?.reCaptchaSiteKey ?? '');

  useEffect(() => {
    installWireAudit();
    const unsub = subscribeWireAudit((entry) => {
      setWireLogs((prev) => [...prev.slice(-19), entry]);
    });
    void checkChromeNanoAvailability().then(setNanoStatus);
    void handleLoadBuiltInRoster();
    return unsub;
  }, []);

  async function hydrateDataset(nextDataset: ParsedDataset) {
    setErrorMsg(null);
    setBusyStage1(true);
    try {
      await sqlRunner.loadDataset(nextDataset);
      const index = buildLocalCellIndex(nextDataset.rows, nextDataset.columns);
      const fallbackMeta = inferDeterministicColumnMeta(nextDataset);
      setDataset(nextDataset);
      setCellIndex(index);
      setColumnMeta(fallbackMeta);

      const profiled = await profileColumnsOnDevice(nextDataset, firebaseCfg);
      setColumnMeta(profiled.meta);
      setStage1Source(profiled.inferenceSource);
      setStage1Note(profiled.note);

      if (nextDataset.isBuiltInHrFixture) {
        const res = sqlRunner.executeReadOnly(SQL_RECIPES[0].sql);
        setGeneratedSql(SQL_RECIPES[0].sql);
        setChartTitle(SQL_RECIPES[0].title);
        setSqlResult(res);
      } else {
        setSqlResult(null);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyStage1(false);
    }
  }

  async function handleLoadBuiltInRoster() {
    const { dataset: builtIn } = generateSyntheticHrDataset(10000);
    await hydrateDataset(builtIn);
  }

  async function handleCsvFile(file: File) {
    try {
      const text = await file.text();
      const parsed = parseCsvText(text, file.name);
      await hydrateDataset(parsed);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleReprofileOnDevice() {
    if (!dataset) return;
    setBusyStage1(true);
    setErrorMsg(null);
    try {
      const profiled = await profileColumnsOnDevice(dataset, firebaseCfg);
      setColumnMeta(profiled.meta);
      setStage1Source(profiled.inferenceSource);
      setStage1Note(profiled.note);
    } finally {
      setBusyStage1(false);
    }
  }

  async function handlePrepareNano() {
    setDownloadPct(0);
    try {
      const status = await prepareOnDeviceModel(firebaseCfg, (pct) => setDownloadPct(pct));
      setNanoStatus(status);
    } finally {
      setDownloadPct(null);
    }
  }

  const schemaCard: SchemaCard | null = dataset ? buildSchemaCard(dataset, columnMeta) : null;
  const serializedPayload = schemaCard ? JSON.stringify({ schemaCard, question }, null, 2) : '';
  const outboundSha256 = serializedPayload ? sha256HexSync(serializedPayload) : '';
  const canaryCheck =
    cellIndex && schemaCard
      ? checkOutboundPayload(`${JSON.stringify(schemaCard)}\n${question}`, cellIndex)
      : { ok: true, leaks: [] };

  async function handleRunHybridQuery() {
    if (!dataset || !schemaCard || !canaryCheck.ok) return;
    setBusyStage2(true);
    setErrorMsg(null);
    setSqlResult(null);
    try {
      // Local gate for model-written SQL: it must answer the question and pass the read-only and small-cell checks on the real rows.
      const gate = (sql: string) => {
        const coverage = checkQuestionCoverage(sql, question, schemaCard.rounded_shares);
        if (!coverage.allowed) return coverage;
        try {
          sqlRunner.executeReadOnly(sql);
          return { allowed: true };
        } catch (err) {
          return { allowed: false, reason: err instanceof Error ? err.message : String(err) };
        }
      };
      const outcome = await generateSqlHybrid(schemaCard, question, firebaseCfg, gate, {
        forceOffline,
        simulateCloudFailure,
      });
      setGeneratedSql(outcome.sql);
      setChartTitle(outcome.chartTitle);
      setStage2Source(outcome.inferenceSource);
      setDegradedNote(outcome.degradedNote);
      setStage2Model(outcome.modelUsed);
      setRouteTrail(outcome.routeTrail);
      setSqlResult(sqlRunner.executeReadOnly(outcome.sql));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyStage2(false);
    }
  }

  function handleSaveFirebaseSettings() {
    setErrorMsg(null);
    try {
      const parsed = JSON.parse(cfgJsonInput) as Partial<FirebaseRuntimeConfig>;
      if (!parsed.apiKey || !parsed.projectId || !parsed.appId) {
        setErrorMsg('Firebase config JSON must include apiKey, projectId, and appId.');
        return;
      }
      const nextCfg: FirebaseRuntimeConfig = {
        apiKey: parsed.apiKey,
        authDomain: parsed.authDomain || `${parsed.projectId}.firebaseapp.com`,
        projectId: parsed.projectId,
        appId: parsed.appId,
        reCaptchaSiteKey: recaptchaInput.trim() || undefined,
        appCheckDebugToken: debugTokenInput.trim() || undefined,
      };
      saveFirebaseConfig(nextCfg);
      setFirebaseCfg(nextCfg);
      setSettingsOpen(false);
    } catch {
      setErrorMsg('Invalid JSON. Paste the firebaseConfig object from Firebase Console.');
    }
  }

  function handleClearFirebaseSettings() {
    saveFirebaseConfig(null);
    setFirebaseCfg(null);
    setSettingsOpen(false);
  }

  const chartSpec = deriveChartSpec(sqlResult);

  return (
    <div className="min-h-screen bg-[#F7F9FB] text-[#0F1B2D]">
      {/* Top archival header + 3-stage routing strip */}
      <header className="border-b border-[#DCE3EB] bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-5 py-3.5">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-md bg-[#0F766E] text-white">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-semibold tracking-tight text-[#0F1B2D]">SchemaShield</h1>
              <p className="text-xs text-[#475569]">
                Zero-row-egress HR pay-equity and attrition SQL workbench
              </p>
            </div>
          </div>

          {/* Persistent 3-stage routing strip */}
          <div
            className="flex flex-wrap items-center gap-2 rounded-md border border-[#DCE3EB] bg-[#F7F9FB] px-3 py-1.5 text-xs"
            aria-label="Live hybrid inference routing status"
          >
            <span className="inline-flex items-center gap-1.5 font-medium text-[#0F766E]">
              <Cpu className="h-3.5 w-3.5" />
              Stage 1 Profile: <strong>{stage1Source}</strong>
            </span>
            <span className="text-[#94A3B8]">/</span>
            <span className="inline-flex items-center gap-1.5 font-medium text-[#1D4ED8]">
              <Cloud className="h-3.5 w-3.5" />
              Stage 2 SQL: <strong>{stage2Source}</strong>
              {stage2Model && <span className="font-normal text-[#475569]">({stage2Model})</span>}
            </span>
            <span className="text-[#94A3B8]">/</span>
            <span className="inline-flex items-center gap-1.5 font-medium text-[#0F1B2D]">
              <Database className="h-3.5 w-3.5" />
              Stage 3 Compute: <strong>local sql.js</strong>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-medium ${
                nanoStatus === 'available'
                  ? 'border-[#0F766E]/30 bg-[#0F766E]/10 text-[#0F766E]'
                  : 'border-[#DCE3EB] bg-white text-[#475569]'
              }`}
            >
              Chrome Nano: {downloadPct !== null ? `${downloadPct}%` : nanoStatus}
            </span>

            {nanoStatus === 'downloadable' && (
              <button
                type="button"
                onClick={handlePrepareNano}
                className="rounded border border-[#0F766E] bg-white px-2.5 py-1 text-xs font-medium text-[#0F766E] hover:bg-[#0F766E]/5"
              >
                Prepare On-Device Model
              </button>
            )}

            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className={`inline-flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-medium transition ${
                firebaseCfg
                  ? 'border-[#1D4ED8]/30 bg-[#1D4ED8]/10 text-[#1D4ED8]'
                  : 'border-[#DCE3EB] bg-white text-[#0F1B2D] hover:bg-[#EEF2F6]'
              }`}
            >
              <Settings className="h-3.5 w-3.5" />
              {firebaseCfg ? `Firebase: ${firebaseCfg.projectId}` : 'Connect Firebase'}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-5 px-5 py-5">
        {errorMsg && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-md border border-[#B91C1C]/40 bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]"
          >
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
            <button type="button" onClick={() => setErrorMsg(null)} aria-label="Dismiss error">
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Dual-Pane Trust Boundary Workspace */}
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* LEFT: Local Browser Vault (Spruce Teal Boundary) */}
          <section className="rounded-lg border-2 border-[#0F766E]/35 bg-white p-4 lg:col-span-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#DCE3EB] pb-3">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-[#0F766E]" />
                <h2 className="text-base font-semibold text-[#0F1B2D]">
                  Local browser vault (raw rows stay in Chrome)
                </h2>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleLoadBuiltInRoster}
                  disabled={busyStage1}
                  className="rounded border border-[#DCE3EB] bg-[#F7F9FB] px-2.5 py-1 text-xs font-medium text-[#0F1B2D] hover:bg-[#EEF2F6]"
                >
                  Load 10,000-row HR roster
                </button>
                <label className="cursor-pointer rounded border border-[#0F766E] bg-[#0F766E] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#0D655E]">
                  <span className="inline-flex items-center gap-1">
                    <FileSpreadsheet className="h-3.5 w-3.5" />
                    Drop CSV
                  </span>
                  <input
                    type="file"
                    accept=".csv,.tsv,text/csv"
                    className="sr-only"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleCsvFile(f);
                    }}
                  />
                </label>
              </div>
            </div>

            {dataset && (
              <div className="mt-3 grid grid-cols-3 gap-2 rounded-md bg-[#F7F9FB] p-2.5 text-xs">
                <div>
                  <div className="text-[#475569]">Loaded rows</div>
                  <div className="tabular-nums text-sm font-semibold text-[#0F1B2D]">
                    {dataset.rows.length.toLocaleString()} ({formatBytes(dataset.rawBytes)})
                  </div>
                </div>
                <div>
                  <div className="text-[#475569]">Local canary hashes</div>
                  <div className="tabular-nums text-sm font-semibold text-[#0F766E]">
                    {cellIndex ? cellIndex.count.toLocaleString() : 0} SHA-256
                  </div>
                </div>
                <div>
                  <div className="text-[#475569]">Buckets suppressed</div>
                  <div className="tabular-nums text-sm font-semibold text-[#0F1B2D]">
                    {schemaCard?.suppressed_buckets_total ?? 0} (floor k≥15)
                  </div>
                </div>
              </div>
            )}

            <div className="mt-3 flex items-center justify-between gap-2 text-xs text-[#475569]">
              <span>{stage1Note}</span>
              <button
                type="button"
                onClick={handleReprofileOnDevice}
                disabled={busyStage1 || !dataset}
                className="shrink-0 rounded border border-[#DCE3EB] px-2 py-1 font-medium text-[#0F766E] hover:bg-[#0F766E]/5"
              >
                {busyStage1 ? 'Profiling…' : 'Profile On-Device'}
              </button>
            </div>

            {/* Editable column semantics table */}
            {dataset && (
              <div className="mt-3 max-h-72 overflow-y-auto rounded border border-[#DCE3EB]">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-[#F7F9FB] text-[#475569]">
                    <tr>
                      <th className="px-2.5 py-2 font-medium">Column</th>
                      <th className="px-2.5 py-2 font-medium">Editable semantic label</th>
                      <th className="px-2.5 py-2 font-medium">Boundary</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DCE3EB]">
                    {dataset.columns.map((col) => {
                      const meta = columnMeta[col] ?? { semantic: col, pii_blocked: false };
                      return (
                        <tr key={col} className={meta.pii_blocked ? 'bg-[#FEF2F2]/50' : 'bg-white'}>
                          <td className="px-2.5 py-1.5 font-mono text-[11px] font-medium text-[#0F1B2D]">{col}</td>
                          <td className="px-2.5 py-1.5">
                            <input
                              type="text"
                              value={meta.semantic}
                              aria-label={`Semantic label for ${col}`}
                              onChange={(e) =>
                                setColumnMeta((prev) => ({
                                  ...prev,
                                  [col]: { ...meta, semantic: e.target.value },
                                }))
                              }
                              className="w-full rounded border border-[#DCE3EB] bg-white px-2 py-1 text-xs text-[#0F1B2D] focus:border-[#1D4ED8] focus:outline-none"
                            />
                          </td>
                          <td className="px-2.5 py-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                setColumnMeta((prev) => ({
                                  ...prev,
                                  [col]: { ...meta, pii_blocked: !meta.pii_blocked },
                                }))
                              }
                              className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                                meta.pii_blocked
                                  ? 'bg-[#B91C1C]/10 text-[#B91C1C]'
                                  : 'bg-[#0F766E]/10 text-[#0F766E]'
                              }`}
                            >
                              {meta.pii_blocked ? 'PII blocked' : 'Schema safe'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* RIGHT: Pre-Send Cloud Boundary & Live Wire Audit (Cobalt Boundary) */}
          <section className="rounded-lg border-2 border-[#1D4ED8]/35 bg-white p-4 lg:col-span-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#DCE3EB] pb-3">
              <div className="flex items-center gap-2">
                <Cloud className="h-4 w-4 text-[#1D4ED8]" />
                <h2 className="text-base font-semibold text-[#0F1B2D]">
                  Pre-send cloud inspector & wire audit
                </h2>
              </div>
              <div className="flex items-center gap-3 text-xs">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[#475569]">
                  <input
                    type="checkbox"
                    checked={forceOffline}
                    onChange={(e) => setForceOffline(e.target.checked)}
                    className="rounded border-[#DCE3EB]"
                  />
                  <WifiOff className="h-3.5 w-3.5" />
                  Act offline
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[#475569]">
                  <input
                    type="checkbox"
                    checked={simulateCloudFailure}
                    onChange={(e) => setSimulateCloudFailure(e.target.checked)}
                    className="rounded border-[#DCE3EB]"
                  />
                  Simulate cloud failure
                </label>
              </div>
            </div>

            {/* Analyst Question + Presets */}
            <div className="mt-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="analyst-question" className="text-xs font-medium text-[#475569]">
                  Analytical question (checked against {cellIndex?.count.toLocaleString() ?? 0} local hashes before dispatch)
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setQuestion('What is the exact salary of Kim Seo-yeon (alice.kim@example.org)?')
                  }
                  className="text-xs font-medium text-[#B91C1C] hover:underline"
                >
                  Test PII leak block
                </button>
              </div>
              <textarea
                id="analyst-question"
                rows={2}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                className="w-full rounded-md border border-[#DCE3EB] bg-white px-3 py-2 text-sm text-[#0F1B2D] focus:border-[#1D4ED8] focus:outline-none"
              />
              <div className="flex flex-wrap gap-1.5">
                {SQL_RECIPES.slice(0, 3).map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => setQuestion(r.question)}
                    className="rounded border border-[#DCE3EB] bg-[#F7F9FB] px-2 py-1 text-xs text-[#475569] hover:bg-[#EEF2F6] hover:text-[#0F1B2D]"
                  >
                    {r.title}
                  </button>
                ))}
              </div>
            </div>

            {/* Canary Guard Banner */}
            <div
              className={`mt-3 flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs ${
                canaryCheck.ok
                  ? 'border-[#0F766E]/30 bg-[#0F766E]/10 text-[#0F766E]'
                  : 'border-[#B91C1C]/40 bg-[#FEF2F2] text-[#B91C1C]'
              }`}
            >
              <div className="flex items-center gap-2 font-medium">
                {canaryCheck.ok ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>Canary guard passed: no exact roster cell value (name, email, ID, salary) found in the outbound payload.</span>
                  </>
                ) : (
                  <>
                    <ShieldAlert className="h-4 w-4 shrink-0" />
                    <span>
                      Dispatch halted — blocked sensitive cell/PII literal(s): {canaryCheck.leaks.join(', ')}
                    </span>
                  </>
                )}
              </div>
            </div>

            {/* Exact Outbound JSON Preview + SHA-256 */}
            <div className="mt-3">
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs text-[#475569]">
                <span>
                  Pre-send Schema Card + Question:{' '}
                  <strong className="tabular-nums text-[#0F1B2D]">
                    {formatBytes(new TextEncoder().encode(serializedPayload).length)}
                  </strong>{' '}
                  {dataset
                    ? `(${((new TextEncoder().encode(serializedPayload).length / Math.max(1, dataset.rawBytes)) * 100).toFixed(2)}% of local vault; omits row count)`
                    : '(omits exact row count; rounds shares)'}
                </span>
                <span className="font-mono text-[11px] text-[#1D4ED8]">
                  Payload SHA-256: {outboundSha256.slice(0, 16)}…
                </span>
              </div>
              <pre className="max-h-36 overflow-auto rounded border border-[#DCE3EB] bg-[#F7F9FB] p-2.5 font-mono text-[11px] text-[#0F1B2D]">
                {serializedPayload}
              </pre>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
              <button
                type="button"
                disabled={!canaryCheck.ok || busyStage2 || !dataset}
                onClick={handleRunHybridQuery}
                className="inline-flex items-center gap-2 rounded-md bg-[#1D4ED8] px-4 py-2 text-sm font-medium text-white hover:bg-[#1E40AF] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Play className="h-4 w-4" />
                {busyStage2 ? 'Running hybrid SQL…' : 'Generate SQL & Run Locally'}
              </button>
              <span className="text-xs text-[#475569]">
                CSP <code className="font-mono">connect-src</code> allowlisted · fetch logger active ({wireLogs.length} calls)
              </span>
            </div>

            {/* Live Fetch Wire Audit Table */}
            <div className="mt-3 max-h-28 overflow-y-auto rounded border border-[#DCE3EB]">
              <table className="w-full text-left text-[11px]">
                <thead className="sticky top-0 bg-[#F7F9FB] text-[#475569]">
                  <tr>
                    <th className="px-2 py-1.5 font-medium">Method & Host</th>
                    <th className="px-2 py-1.5 font-medium">Bytes</th>
                    <th className="px-2 py-1.5 font-medium">Status</th>
                    <th className="px-2 py-1.5 font-medium" title="Digest of the full request body the Firebase SDK sent (its JSON envelope around the Schema Card + Question), recorded separately from the Payload SHA-256 above; the two differ by design.">SDK Body SHA-256 (separate digest)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#DCE3EB] font-mono">
                  {wireLogs.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="px-2 py-2 font-sans text-[#475569]">
                        0 outbound fetch requests recorded yet.
                      </td>
                    </tr>
                  ) : (
                    [...wireLogs].reverse().map((l) => (
                      <tr key={l.id}>
                        <td className="px-2 py-1 text-[#0F1B2D]">
                          {l.method} {l.host}
                        </td>
                        <td className="tabular-nums px-2 py-1 text-[#0F1B2D]">{l.requestBytes} B</td>
                        <td className={`px-2 py-1 ${l.ok ? 'text-[#0F766E]' : 'text-[#B91C1C]'}`}>
                          {l.status ?? l.error ?? 'err'}
                        </td>
                        <td className="px-2 py-1 text-[#475569]">
                          {l.payloadSha256 ? `${l.payloadSha256.slice(0, 12)}…` : '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>

        {/* BOTTOM FULL-WIDTH: Local sql.js Results, Chart, & Audited Analysis Brief */}
        <section className="rounded-lg border border-[#DCE3EB] bg-white p-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DCE3EB] pb-3">
            <div>
              <h2 className="text-base font-semibold text-[#0F1B2D]">{chartTitle}</h2>
              <p className="text-xs text-[#475569]">
                Executed locally inside browser WebAssembly SQLite ({sqlResult ? `${sqlResult.elapsedMs} ms` : 'ready'})
              </p>
            </div>

            {sqlResult && schemaCard && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    downloadTextFile(
                      'schemashield-audited-brief.md',
                      formatBriefMarkdown({
                        question,
                        sql: generatedSql,
                        schemaCard,
                        outboundPayloadSha256: outboundSha256,
                        canaryPassed: canaryCheck.ok,
                        stage1Source,
                        stage2Source,
                        degradedNote,
                        routeTrail,
                        result: sqlResult,
                        wireLogs,
                      }),
                      'text/markdown',
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded border border-[#0F1B2D] bg-[#0F1B2D] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1E293B]"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download Audited Brief (.md)
                </button>
                <button
                  type="button"
                  onClick={() =>
                    downloadTextFile(
                      'schemashield-audited-brief.json',
                      formatBriefJson({
                        question,
                        sql: generatedSql,
                        schemaCard,
                        outboundPayloadSha256: outboundSha256,
                        canaryPassed: canaryCheck.ok,
                        stage1Source,
                        stage2Source,
                        degradedNote,
                        routeTrail,
                        result: sqlResult,
                        wireLogs,
                      }),
                      'application/json',
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded border border-[#DCE3EB] bg-white px-3 py-1.5 text-xs font-medium text-[#0F1B2D] hover:bg-[#EEF2F6]"
                >
                  <Download className="h-3.5 w-3.5" />
                  JSON
                </button>
              </div>
            )}
          </div>

          {routeTrail.length > 0 && (
            <div
              className="mt-3 rounded-md border border-[#1D4ED8]/30 bg-[#EFF6FF] px-3 py-2 text-xs text-[#1E3A8A]"
              aria-label="Stage 2 route trail"
            >
              <p className="font-medium">Stage 2 route (on-device first, cloud on rejection):</p>
              <ol className="mt-1 list-decimal space-y-0.5 pl-5 font-mono">
                {routeTrail.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ol>
              {degradedNote && <p className="mt-1">{degradedNote}</p>}
            </div>
          )}

          <div className="mt-4 grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Results table + chart */}
            <div className="space-y-4 lg:col-span-8">
              {chartSpec && (
                <div className="h-64 w-full min-w-0 rounded border border-[#DCE3EB] bg-[#F7F9FB] p-3">
                  <ResponsiveContainer width="100%" height={232} minWidth={0}>
                    {chartSpec.mode === 'paygap' ? (
                      <BarChart data={chartSpec.data}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#DCE3EB" />
                        <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#475569' }} />
                        <YAxis tick={{ fontSize: 11, fill: '#475569' }} />
                        <Tooltip />
                        <Legend wrapperStyle={{ fontSize: 12 }} />
                        <Bar dataKey="femaleAvg" name="Female avg salary" fill="#B91C1C" radius={[3, 3, 0, 0]} />
                        <Bar dataKey="maleAvg" name="Male avg salary" fill="#1D4ED8" radius={[3, 3, 0, 0]} />
                      </BarChart>
                    ) : (
                      <BarChart data={chartSpec.data}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#DCE3EB" />
                        <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#475569' }} />
                        <YAxis tick={{ fontSize: 11, fill: '#475569' }} />
                        <Tooltip />
                        <Legend wrapperStyle={{ fontSize: 12 }} />
                        <Bar dataKey="value" name={chartSpec.metricLabel} fill="#0F766E" radius={[3, 3, 0, 0]} />
                      </BarChart>
                    )}
                  </ResponsiveContainer>
                </div>
              )}

              {sqlResult && (
                <div className="overflow-x-auto rounded border border-[#DCE3EB]">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-[#F7F9FB] text-[#475569]">
                      <tr>
                        {sqlResult.columns.map((c) => (
                          <th key={c} className="px-3 py-2 font-medium">
                            {c}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#DCE3EB] tabular-nums">
                      {sqlResult.rows.map((r, idx) => (
                        <tr key={idx} className="hover:bg-[#F7F9FB]">
                          {r.map((val, cIdx) => {
                            const colName = sqlResult.columns[cIdx];
                            const isAlertGap = colName === 'pay_gap_pct' && typeof val === 'number' && val < -5;
                            return (
                              <td
                                key={cIdx}
                                className={`px-3 py-2 ${isAlertGap ? 'font-semibold text-[#B91C1C]' : 'text-[#0F1B2D]'}`}
                              >
                                {typeof val === 'number' ? val.toLocaleString() : String(val ?? '')}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Validated read-only SQL */}
            <div className="lg:col-span-4">
              <div className="mb-1.5 flex items-center justify-between text-xs text-[#475569]">
                <span className="font-medium text-[#0F1B2D]">Validated read-only SQL</span>
                <span>Sandbox: SELECT/WITH only</span>
              </div>
              <pre className="max-h-80 overflow-auto rounded border border-[#DCE3EB] bg-[#F7F9FB] p-3 font-mono text-[11px] leading-relaxed text-[#0F1B2D]">
                {generatedSql}
              </pre>
            </div>
          </div>
        </section>
      </main>

      {/* Firebase Settings Dialog */}
      {settingsOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="firebase-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0F1B2D]/40 p-4"
        >
          <div className="w-full max-w-lg rounded-lg border border-[#DCE3EB] bg-white p-5 shadow-xl">
            <div className="flex items-center justify-between border-b border-[#DCE3EB] pb-3">
              <h2 id="firebase-modal-title" className="text-base font-semibold text-[#0F1B2D]">
                Connect Firebase AI Logic & App Check
              </h2>
              <button type="button" onClick={() => setSettingsOpen(false)} aria-label="Close settings">
                <X className="h-4 w-4 text-[#475569]" />
              </button>
            </div>

            <div className="mt-4 space-y-3 text-xs">
              <p className="text-[#475569]">
                Paste your Firebase Web App <code className="font-mono">firebaseConfig</code> JSON from Firebase
                Console. Values stay in <code className="font-mono">sessionStorage</code> only for live judging.
              </p>

              <div>
                <label htmlFor="cfg-json" className="mb-1 block font-medium text-[#0F1B2D]">
                  firebaseConfig JSON
                </label>
                <textarea
                  id="cfg-json"
                  rows={5}
                  placeholder='{"apiKey": "...", "authDomain": "...", "projectId": "...", "appId": "..."}'
                  value={cfgJsonInput}
                  onChange={(e) => setCfgJsonInput(e.target.value)}
                  className="w-full rounded border border-[#DCE3EB] p-2 font-mono text-[11px] text-[#0F1B2D]"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="dbg-token" className="mb-1 block font-medium text-[#0F1B2D]">
                    App Check debug token (optional)
                  </label>
                  <input
                    id="dbg-token"
                    type="text"
                    value={debugTokenInput}
                    onChange={(e) => setDebugTokenInput(e.target.value)}
                    placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                    className="w-full rounded border border-[#DCE3EB] px-2.5 py-1.5 font-mono text-[11px]"
                  />
                </div>
                <div>
                  <label htmlFor="recaptcha-key" className="mb-1 block font-medium text-[#0F1B2D]">
                    reCAPTCHA Enterprise site key (optional)
                  </label>
                  <input
                    id="recaptcha-key"
                    type="text"
                    value={recaptchaInput}
                    onChange={(e) => setRecaptchaInput(e.target.value)}
                    placeholder="6Lc..."
                    className="w-full rounded border border-[#DCE3EB] px-2.5 py-1.5 font-mono text-[11px]"
                  />
                </div>
              </div>
            </div>

            <div className="mt-5 flex items-center justify-between border-t border-[#DCE3EB] pt-3">
              <button
                type="button"
                onClick={handleClearFirebaseSettings}
                className="rounded border border-[#DCE3EB] px-3 py-1.5 text-xs font-medium text-[#475569] hover:bg-[#EEF2F6]"
              >
                Disconnect
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  className="rounded border border-[#DCE3EB] px-3 py-1.5 text-xs font-medium text-[#0F1B2D] hover:bg-[#EEF2F6]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSaveFirebaseSettings}
                  className="rounded bg-[#1D4ED8] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1E40AF]"
                >
                  Save & Activate
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
