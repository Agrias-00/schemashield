// Firebase AI Logic Hybrid Inference client (Web SDK v13.4.0 + Chrome Desktop v139+ Prompt API + App Check).

import { deleteApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { CustomProvider, initializeAppCheck, ReCaptchaEnterpriseProvider, type AppCheck } from 'firebase/app-check';
import {
  getAI,
  getGenerativeModel,
  GoogleAIBackend,
  InferenceMode,
  InferenceSource,
  Schema,
  type GenerativeModel,
} from 'firebase/ai';
import type { GenericRow, ParsedDataset } from './dataset.ts';
import { inferDeterministicColumnMeta, type SchemaCard } from './privacy.ts';
import { SQL_RECIPES, type SqlRecipeId } from './sqlEngine.ts';

export type FirebaseRuntimeConfig = {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  reCaptchaSiteKey?: string;
  appCheckDebugToken?: string;
};

export type NanoStatus = 'available' | 'downloadable' | 'downloading' | 'unavailable' | 'unsupported';

export type Stage1ProfileOutcome = {
  meta: Record<string, { semantic: string; pii_blocked: boolean }>;
  inferenceSource: 'on_device' | 'local_rules';
  note: string;
};

export type Stage2SqlOutcome = {
  sql: string;
  chartTitle: string;
  inferenceSource: 'in_cloud' | 'on_device' | 'local_recipe_fallback';
  degradedNote: string | null;
  recipeUsed?: SqlRecipeId;
  /** Which model produced the answer, shown in the routing strip. */
  modelUsed: string;
  /** Every routing attempt in order, including rejected and failed ones. */
  routeTrail: string[];
};

const CONFIG_STORAGE_KEY = 'schemasheild_firebase_cfg_v1';

export function loadFirebaseConfig(): FirebaseRuntimeConfig | null {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  if (env.VITE_FIREBASE_API_KEY && env.VITE_FIREBASE_PROJECT_ID && env.VITE_FIREBASE_APP_ID) {
    return {
      apiKey: env.VITE_FIREBASE_API_KEY,
      authDomain: env.VITE_FIREBASE_AUTH_DOMAIN ?? `${env.VITE_FIREBASE_PROJECT_ID}.firebaseapp.com`,
      projectId: env.VITE_FIREBASE_PROJECT_ID,
      appId: env.VITE_FIREBASE_APP_ID,
      reCaptchaSiteKey: env.VITE_APPCHECK_RECAPTCHA_KEY || undefined,
      appCheckDebugToken: env.VITE_APPCHECK_DEBUG_TOKEN || undefined,
    };
  }
  if (typeof sessionStorage !== 'undefined') {
    const raw = sessionStorage.getItem(CONFIG_STORAGE_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as FirebaseRuntimeConfig;
        if (parsed.apiKey && parsed.projectId && parsed.appId) return parsed;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function saveFirebaseConfig(cfg: FirebaseRuntimeConfig | null): void {
  if (typeof sessionStorage === 'undefined') return;
  if (!cfg) {
    sessionStorage.removeItem(CONFIG_STORAGE_KEY);
    return;
  }
  sessionStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(cfg));
}

let cachedSig = '';
let cachedApp: FirebaseApp | null = null;
let cachedAppCheck: AppCheck | null = null;

async function ensureFirebaseAi(cfg: FirebaseRuntimeConfig) {
  const sig = JSON.stringify(cfg);
  if (!cachedApp || cachedSig !== sig) {
    for (const existing of getApps()) {
      await deleteApp(existing);
    }
    if (cfg.appCheckDebugToken) {
      (globalThis as Record<string, unknown>).FIREBASE_APPCHECK_DEBUG_TOKEN = cfg.appCheckDebugToken;
    } else {
      delete (globalThis as Record<string, unknown>).FIREBASE_APPCHECK_DEBUG_TOKEN;
    }
    cachedApp = initializeApp({
      apiKey: cfg.apiKey,
      authDomain: cfg.authDomain || `${cfg.projectId}.firebaseapp.com`,
      projectId: cfg.projectId,
      appId: cfg.appId,
    });
    if (cfg.reCaptchaSiteKey) {
      cachedAppCheck = initializeAppCheck(cachedApp, {
        // App Check no longer onboards reCAPTCHA v3; the site key is a reCAPTCHA Enterprise (Fraud Defense) key.
        provider: new ReCaptchaEnterpriseProvider(cfg.reCaptchaSiteKey),
        isTokenAutoRefreshEnabled: true,
      });
    } else if (cfg.appCheckDebugToken) {
      const token = cfg.appCheckDebugToken;
      cachedAppCheck = initializeAppCheck(cachedApp, {
        provider: new CustomProvider({
          getToken: async () => ({
            token,
            expireTimeMillis: Date.now() + 3600 * 1000,
          }),
        }),
        isTokenAutoRefreshEnabled: false,
      });
    }
    cachedSig = sig;
  }
  return {
    app: cachedApp,
    appCheckActive: Boolean(cachedAppCheck),
    ai: getAI(cachedApp, { backend: new GoogleAIBackend() }),
  };
}

export async function checkChromeNanoAvailability(): Promise<NanoStatus> {
  const lm = (globalThis as Record<string, any>).LanguageModel;
  if (!lm || typeof lm.availability !== 'function') return 'unsupported';
  try {
    const status = await lm.availability();
    if (status === 'available' || status === 'downloadable' || status === 'downloading' || status === 'unavailable') {
      return status;
    }
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export async function prepareOnDeviceModel(
  cfg: FirebaseRuntimeConfig | null,
  onProgress?: (pct: number) => void,
): Promise<NanoStatus> {
  if (cfg) {
    try {
      const { ai } = await ensureFirebaseAi(cfg);
      const model = getGenerativeModel(ai, { mode: InferenceMode.ONLY_ON_DEVICE });
      await model.initializeDeviceModel((progress: number) => {
        if (onProgress && typeof progress === 'number') {
          onProgress(Math.round(progress * 100));
        }
      });
      return 'available';
    } catch {
      // Fall through to direct Prompt API check
    }
  }
  const lm = (globalThis as Record<string, any>).LanguageModel;
  if (!lm || typeof lm.create !== 'function') return 'unsupported';
  await lm.create({
    monitor(m: EventTarget) {
      m.addEventListener('downloadprogress', (e: Event) => {
        const ev = e as CustomEvent & { loaded?: number };
        if (onProgress && typeof ev.loaded === 'number') {
          onProgress(Math.round(ev.loaded * 100));
        }
      });
    },
  });
  return checkChromeNanoAvailability();
}

export async function profileColumnsOnDevice(
  dataset: ParsedDataset,
  cfg: FirebaseRuntimeConfig | null,
): Promise<Stage1ProfileOutcome> {
  const fallbackMeta = inferDeterministicColumnMeta(dataset);
  const sampleRows: GenericRow[] = dataset.rows.slice(0, 5);

  // Stage 1 uses ONLY_ON_DEVICE and fails closed to local rules — raw sample rows NEVER go to the cloud.
  if (cfg) {
    try {
      const { ai } = await ensureFirebaseAi(cfg);
      const constraint = {
        type: 'object',
        properties: {
          columns: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                semantic: { type: 'string' },
                pii_blocked: { type: 'boolean' },
              },
              required: ['name', 'semantic', 'pii_blocked'],
            },
          },
        },
        required: ['columns'],
      };
      const model: GenerativeModel = getGenerativeModel(ai, {
        mode: InferenceMode.ONLY_ON_DEVICE,
        onDeviceParams: {
          promptOptions: { responseConstraint: constraint },
        },
      });
      const prompt = [
        'Classify each CSV column into a concise snake_case semantic role and whether it holds employee PII.',
        `Columns: ${dataset.columns.join(', ')}`,
        `Sample rows (stay local): ${JSON.stringify(sampleRows)}`,
      ].join('\n');

      const result = await model.generateContent(prompt);
      const parsed = JSON.parse(result.response.text()) as {
        columns?: Array<{ name: string; semantic: string; pii_blocked: boolean }>;
      };
      const merged = { ...fallbackMeta };
      for (const item of parsed.columns ?? []) {
        if (item.name in merged) {
          merged[item.name] = {
            semantic: item.semantic || merged[item.name].semantic,
            pii_blocked: Boolean(item.pii_blocked || merged[item.name].pii_blocked),
          };
        }
      }
      return {
        meta: merged,
        inferenceSource: 'on_device',
        note: 'Profiled strictly on-device via Firebase AI Logic (InferenceMode.ONLY_ON_DEVICE). Raw rows stayed in Chrome.',
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        meta: fallbackMeta,
        inferenceSource: 'local_rules',
        note: `Failed closed locally (no cloud fallback on raw rows): ${reason}`,
      };
    }
  }

  return {
    meta: fallbackMeta,
    inferenceSource: 'local_rules',
    note: 'Failed closed to deterministic local rules (connect Firebase Console config + Chrome Nano flag to invoke ONLY_ON_DEVICE SDK).',
  };
}

export function matchBestRecipe(question: string): SqlRecipeId {
  const q = question.toLowerCase();
  if (q.includes('gap') || q.includes('gender') || q.includes('equity') || q.includes('female')) {
    return 'PAY_GAP_BY_BAND';
  }
  if (q.includes('rank') || q.includes('department') || q.includes('dept')) {
    return 'DEPT_COMP_RANK';
  }
  if (q.includes('quartile') || q.includes('ntile') || q.includes('tenure') && q.includes('attrition')) {
    return 'TENURE_QUARTILE_ATTRITION';
  }
  if (q.includes('36') || q.includes('long')) {
    return 'LONG_TENURE_COMP';
  }
  return 'BAND_SEPARATION_BREAKDOWN';
}

export type SqlGate = (sql: string) => { allowed: boolean; reason?: string };

/**
 * Stage 2 routing, on-device first:
 * 1. PREFER_ON_DEVICE: Gemini Nano writes SQL from the schema card (the SDK itself routes to cloud when no
 *    on-device model exists). The SQL must pass the local gate (read-only, small-cell floor, question coverage).
 * 2. Gate rejects the answer: escalate the same schema card to cloud Gemini (ONLY_IN_CLOUD), gated the same way.
 * 3. Cloud unreachable: Nano picks a vetted recipe through an enum constraint (ONLY_ON_DEVICE).
 * 4. No model at all: keyword-matched vetted recipe.
 * Every attempt is recorded in routeTrail so the UI and the brief show the whole route, not only the winner.
 */
export async function generateSqlHybrid(
  schemaCard: SchemaCard,
  question: string,
  cfg: FirebaseRuntimeConfig | null,
  gate: SqlGate,
  options: { simulateCloudFailure?: boolean; forceOffline?: boolean } = {},
): Promise<Stage2SqlOutcome> {
  const recipeIds: SqlRecipeId[] = SQL_RECIPES.map((r) => r.id);
  const trail: string[] = [];
  const keywordRecipe = (note: string): Stage2SqlOutcome => {
    const picked = SQL_RECIPES.find((r) => r.id === matchBestRecipe(question))!;
    trail.push(`local: keyword match picked vetted recipe ${picked.id}`);
    return {
      sql: picked.sql,
      chartTitle: picked.title,
      inferenceSource: 'local_recipe_fallback',
      recipeUsed: picked.id,
      modelUsed: 'none (keyword-matched vetted recipe)',
      degradedNote: note,
      routeTrail: trail,
    };
  };

  if (!cfg || options.forceOffline) {
    return keywordRecipe(
      options.forceOffline
        ? 'Offline mode: no model called; ran a vetted local aggregate recipe.'
        : 'Local preview mode (Firebase config not connected): ran a vetted local aggregate recipe.',
    );
  }

  let ai;
  try {
    ({ ai } = await ensureFirebaseAi(cfg));
  } catch (err) {
    return keywordRecipe(`Firebase AI Logic unavailable (${err instanceof Error ? err.message : String(err)}); ran a vetted local recipe.`);
  }

  const sqlSchema = Schema.object({
    properties: {
      sql: Schema.string({ description: 'Single read-only SQLite SELECT or WITH query using the table name from the schema card.' }),
      chartTitle: Schema.string({ description: 'Short descriptive chart title.' }),
    },
  });
  const sqlConstraint = {
    type: 'object',
    properties: { sql: { type: 'string' }, chartTitle: { type: 'string' } },
    required: ['sql', 'chartTitle'],
  };
  const prompt = [
    'Write one read-only SQLite SELECT or WITH query that answers the analyst question from this zero-row schema card.',
    `Table: ${schemaCard.table}. Use only the listed columns. Keep every department code, band or other category value the question names as a string literal filter.`,
    'SQLite dialect only (no GROUP_CONCAT ... SEPARATOR, no ILIKE). Keep every GROUP BY column in the SELECT list.',
    'Return aggregates only: GROUP BY the requested dimensions, emit COUNT(*) AS n in every result row and add HAVING COUNT(*) >= 15. For a gender pay gap, return female and male averages side by side and gap_pct = 100 * (female - male) / male per cell.',
    `SchemaCard: ${JSON.stringify(schemaCard)}`,
    `Question: ${question}`,
  ].join('\n');
  const cloudModels = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
  const requestOptions = options.simulateCloudFailure ? { baseUrl: 'http://127.0.0.1:9', timeout: 5000 } : { timeout: 15000 };
  const why = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 140);

  const accept = (raw: string, where: 'on_device' | 'in_cloud', modelName: string): Stage2SqlOutcome | null => {
    const parsed = JSON.parse(raw) as { sql?: string; chartTitle?: string };
    // A lone trailing semicolon is not a stacked statement; small models add one often.
    const sql = (parsed.sql ?? '').trim().replace(/;\s*$/, '');
    const verdict = sql ? gate(sql) : { allowed: false, reason: 'empty SQL' };
    if (!verdict.allowed) {
      console.info('[schemashield] rejected SQL', where, modelName, sql);
      trail.push(`${where} ${modelName}: SQL rejected by local gate (${verdict.reason})`);
      return null;
    }
    trail.push(`${where} ${modelName}: SQL accepted by local gate`);
    return {
      sql,
      chartTitle: parsed.chartTitle || 'SchemaShield result',
      inferenceSource: where,
      modelUsed: modelName,
      degradedNote: trail.length > 1 ? `Escalated: ${trail[0]}.` : null,
      routeTrail: trail,
    };
  };

  // 1. On-device first.
  let cloudTried = '';
  try {
    const model = getGenerativeModel(
      ai,
      {
        mode: InferenceMode.PREFER_ON_DEVICE,
        onDeviceParams: { promptOptions: { responseConstraint: sqlConstraint } },
        inCloudParams: { model: cloudModels[0], generationConfig: { responseMimeType: 'application/json', responseSchema: sqlSchema } },
      },
      requestOptions,
    );
    const result = await model.generateContent(prompt);
    const onDevice = result.response.inferenceSource === InferenceSource.ON_DEVICE;
    if (!onDevice) cloudTried = cloudModels[0];
    const out = accept(result.response.text(), onDevice ? 'on_device' : 'in_cloud', onDevice ? 'Gemini Nano' : cloudModels[0]);
    if (out) return out;
  } catch (err) {
    trail.push(`PREFER_ON_DEVICE attempt (Nano, or cloud when no on-device model): failed (${why(err)})`);
  }

  // 2. Escalate to cloud with the same schema card.
  for (const modelName of cloudModels) {
    if (modelName === cloudTried) continue;
    try {
      const model = getGenerativeModel(
        ai,
        {
          mode: InferenceMode.ONLY_IN_CLOUD,
          inCloudParams: { model: modelName, generationConfig: { responseMimeType: 'application/json', responseSchema: sqlSchema } },
        },
        requestOptions,
      );
      const result = await model.generateContent(prompt);
      const out = accept(result.response.text(), 'in_cloud', modelName);
      if (out) return out;
    } catch (err) {
      trail.push(`in_cloud ${modelName}: failed (${why(err)})`);
    }
  }

  // 3. Cloud unreachable or rejected: Nano picks a vetted recipe through an enum constraint.
  try {
    const model = getGenerativeModel(ai, {
      mode: InferenceMode.ONLY_ON_DEVICE,
      onDeviceParams: {
        promptOptions: {
          responseConstraint: {
            type: 'object',
            properties: { recipeId: { type: 'string', enum: recipeIds }, chartTitle: { type: 'string' } },
            required: ['recipeId', 'chartTitle'],
          },
        },
      },
    });
    const listing = SQL_RECIPES.map((r) => `${r.id}: ${r.question}`).join('\n');
    const result = await model.generateContent(`Pick the vetted query that best answers the question.\n${listing}\nQuestion: ${question}`);
    const parsed = JSON.parse(result.response.text()) as { recipeId?: SqlRecipeId; chartTitle?: string };
    const picked = SQL_RECIPES.find((r) => r.id === parsed.recipeId);
    if (picked) {
      trail.push(`on_device Gemini Nano: picked vetted recipe ${picked.id}`);
      return {
        sql: picked.sql,
        chartTitle: picked.title,
        inferenceSource: 'on_device',
        recipeUsed: picked.id,
        modelUsed: 'Gemini Nano (vetted recipe)',
        degradedNote: 'No generated SQL passed the local gate: on-device Gemini Nano picked a vetted aggregate recipe.',
        routeTrail: trail,
      };
    }
    trail.push('on_device Gemini Nano: recipe pick returned no known id');
  } catch (err) {
    trail.push(`on_device Gemini Nano recipe pick: failed (${why(err)})`);
  }

  return keywordRecipe('No model produced an accepted answer: ran a keyword-matched vetted recipe.');
}
