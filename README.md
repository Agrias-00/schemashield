# SchemaShield

**Zero-row-egress HR Pay-Equity & Voluntary Attrition SQL Workbench**, built for Google `#BuildHybridAI 2026` using **Firebase AI Logic Hybrid Inference SDK (`firebase@13.4.0`)**, **Firebase App Check**, and in-browser **`sql.js`** WebAssembly SQLite.

## How Hybrid Inference Works

| Stage | Firebase AI Logic Mode | What Runs Locally vs Cloud |
|---|---|---|
| 1. Schema & cryptic-header profiling | `InferenceMode.ONLY_ON_DEVICE` | Inspects 5 sample rows strictly inside Chrome Desktop (`v139+`). Fails closed to deterministic regex/type rules when Nano is unavailable — raw rows never touch the cloud. |
| 2. Pay-equity SQL synthesis | `InferenceMode.PREFER_IN_CLOUD` (`gemini-3.8-flash` with 10s failover to `gemini-3.5-flash-lite`) | Sends only the subtraction-safe **Schema Card** + canary-checked question (`~2.1 KB`, ~0.23% of the `916 KB` local vault; omits exact `row_count`, complementary bucket suppression `k >= 15`). Falls back automatically to on-device Gemini Nano 4 (`response.inferenceSource === "on_device"`) selecting a vetted parameterized SQL recipe via enum `responseConstraint`. |
| 3. Execution & Audited Analysis Brief | Local `sql.js` (`./sql-wasm.wasm`) | Executes validated read-only `SELECT`/`WITH` SQL over all 10,000 rows in browser memory and exports an Audited Analysis Brief. |

## Wire Egress & Security Guarantees

- **Strict CSP `connect-src` allowlist** (`index.html` and `firebase.json`) + **in-app `fetch` wire-audit logger** (`src/lib/wireAudit.ts`) verifying outbound byte lengths, **Payload SHA-256** (`SchemaCard + Question`), and **SDK Body SHA-256** (wrapped Firebase AI Logic JSON envelope with zero raw rows).
- **Full-table SHA-256 local cell canary index** (`src/lib/privacy.ts`) hashing employee PII and individual salary values (`30,054` hashes on the 10,000-row fixture) to block accidental literal leaks in analyst questions.
- **Read-only SQL sandbox** (`src/lib/sqlEngine.ts`) permitting only single-statement `SELECT`/`WITH` queries on imported tables.

## Try It Without Any Account (Zero-Key Local Preview)

```bash
npm install
npm run dev
```

Without any Firebase credentials, SchemaShield loads the built-in 10,000-row synthetic HR compensation roster strictly in browser memory, runs the 30,054-hash PII canary guard locally, and executes vetted read-only SQL recipes in `sql.js` WebAssembly.

## Live Firebase AI Logic & App Check Setup

```bash
cp .env.example .env.local # fill in your Firebase web config + App Check key or debug token
npm run dev
```

You can also click **Connect Firebase** directly in the top bar to paste your Firebase Web Config and App Check key/token at runtime (stored in `sessionStorage` only; never persisted to disk).

> **Production Hosting Note**: Never deploy `VITE_APPCHECK_DEBUG_TOKEN` to public Firebase Hosting. Clear `VITE_APPCHECK_DEBUG_TOKEN` and configure `VITE_APPCHECK_RECAPTCHA_KEY` (reCAPTCHA v3 site key) in `.env.local` before running `npm run build && firebase deploy --only hosting`.

For Chrome Desktop on-device inference (`v139+`):
1. Open `chrome://flags/#prompt-api-for-gemini-nano-multimodal-input`, set it to **Enabled**, and relaunch Chrome.
2. Click **Prepare On-Device Model** in the top bar (or run `await LanguageModel.create()` in DevTools).

## Tests & Verification

```bash
npm test          # 6/6 deterministic unit tests (tests/core.test.mjs)
npm run build     # TypeScript check + Vite production bundle
npm run licenses  # Runtime dependency license audit
```

## Repository & License

- **Public repository**: https://github.com/Agrias-00/schemashield
- **License**: Apache License 2.0 — see [LICENSE](LICENSE).

## AI Coding Assistants Disclosure

Built during the `#BuildHybridAI 2026` submission period with all dataset generation, privacy math, SQL sandbox, wire audit, Firebase AI Logic integration, and UI authored for this contest using AI coding assistants.
