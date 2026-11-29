// Firebase AI Logic Hybrid Inference client (Web SDK v13.4.0 + Chrome Desktop v139+ Prompt API + App Check).

import { deleteApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { CustomProvider, initializeAppCheck, ReCaptchaV3Provider, type AppCheck } from 'firebase/app-check';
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
        provider: new ReCaptchaV3Provider(cfg.reCaptchaSiteKey),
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
        note: 'Profiled strictly on-device via Firebase AI Logic (InferenceMode.ONLY_ON_DEVICE). Zero raw rows left Chrome.',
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

function matchBestRecipe(question: string): SqlRecipeId {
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

export async function generateSqlHybrid(
  schemaCard: SchemaCard,
  question: string,
  cfg: FirebaseRuntimeConfig | null,
  options: { simulateCloudFailure?: boolean; forceOffline?: boolean } = {},
): Promise<Stage2SqlOutcome> {
  const recipeIds: SqlRecipeId[] = SQL_RECIPES.map((r) => r.id);

  if (cfg && !options.forceOffline) {
    try {
      const { ai } = await ensureFirebaseAi(cfg);
      const cloudSchema = Schema.object({
        properties: {
          sql: Schema.string({ description: 'Single read-only SQLite SELECT or WITH query using table name from schemaCard.' }),
          chartTitle: Schema.string({ description: 'Short descriptive chart title.' }),
          recipeId: Schema.enumString({ enum: recipeIds }),
        },
      });
      const onDeviceConstraint = {
        type: 'object',
        properties: {
          recipeId: { type: 'string', enum: recipeIds },
          chartTitle: { type: 'string' },
        },
        required: ['recipeId', 'chartTitle'],
      };

      const cloudModels = options.simulateCloudFailure
        ? ['gemini-3.8-flash']
        : ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];
      let lastErr: unknown = null;

      const prompt = [
        'Write a read-only SQLite SELECT or WITH query answering the analyst question strictly from this zero-row Schema Card.',
        'Include every grouping dimension requested (such as dept_cd, job_band, gender) and enforce HAVING COUNT(*) >= 15 on grouped buckets.',
        `SchemaCard: ${JSON.stringify(schemaCard)}`,
        `Question: ${question}`,
        `If running in constrained on-device mode, choose the closest recipeId from: ${recipeIds.join(', ')}.`,
      ].join('\n');

      for (const modelName of cloudModels) {
        try {
          const model = getGenerativeModel(
            ai,
            {
              mode: InferenceMode.PREFER_IN_CLOUD,
              inCloudParams: {
                model: modelName,
                generationConfig: {
                  responseMimeType: 'application/json',
                  responseSchema: cloudSchema,
                },
              },
              onDeviceParams: {
                promptOptions: { responseConstraint: onDeviceConstraint },
              },
            },
            options.simulateCloudFailure
              ? { baseUrl: 'http://127.0.0.1:9', timeout: 5000 }
              : { timeout: 10000 },
          );

          const result = await model.generateContent(prompt);
          const source = result.response.inferenceSource === InferenceSource.ON_DEVICE ? 'on_device' : 'in_cloud';
          const parsed = JSON.parse(result.response.text()) as {
            sql?: string;
            chartTitle?: string;
            recipeId?: SqlRecipeId;
          };

          if (source === 'on_device') {
            const picked = SQL_RECIPES.find((r) => r.id === parsed.recipeId) ?? SQL_RECIPES.find((r) => r.id === matchBestRecipe(question))!;
            return {
              sql: picked.sql,
              chartTitle: parsed.chartTitle || picked.title,
              inferenceSource: 'on_device',
              recipeUsed: picked.id,
              degradedNote:
                'Cloud unreachable: Firebase AI Logic fell back to on-device Gemini Nano 4, selecting a vetted parameterized aggregate recipe via enum responseConstraint.',
            };
          }

          if (parsed.sql && parsed.sql.trim()) {
            return {
              sql: parsed.sql.trim(),
              chartTitle: parsed.chartTitle || 'SchemaShield Pay-Equity Result',
              inferenceSource: 'in_cloud',
              degradedNote: null,
              recipeUsed: parsed.recipeId,
            };
          }
        } catch (err) {
          lastErr = err;
        }
      }
      if (lastErr) throw lastErr;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const picked = SQL_RECIPES.find((r) => r.id === matchBestRecipe(question))!;
      return {
        sql: picked.sql,
        chartTitle: picked.title,
        inferenceSource: 'local_recipe_fallback',
        recipeUsed: picked.id,
        degradedNote: `Cloud/on-device SDK unavailable (${msg}); fell back cleanly to vetted local SQL recipe (${picked.id}).`,
      };
    }
  }

  const picked = SQL_RECIPES.find((r) => r.id === matchBestRecipe(question))!;
  return {
    sql: picked.sql,
    chartTitle: picked.title,
    inferenceSource: 'local_recipe_fallback',
    recipeUsed: picked.id,
    degradedNote: options.forceOffline
      ? `Offline mode active: selected vetted local aggregate recipe (${picked.id}) without outbound cloud calls.`
      : `Local preview mode (Firebase config not connected yet): selected vetted SQL recipe (${picked.id}) for local sql.js execution.`,
  };
}
