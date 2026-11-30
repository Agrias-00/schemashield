# SchemaShield

**Zero-row-egress HR Pay-Equity & Voluntary Attrition SQL Workbench**, built for Google `#BuildHybridAI 2026` using **Firebase AI Logic Hybrid Inference SDK (`firebase@13.4.0`)**, **Firebase App Check**, and in-browser **`sql.js`** WebAssembly SQLite.

## How Hybrid Inference Works

| Stage | Firebase AI Logic Mode | What Runs Locally vs Cloud |
|---|---|---|
| 1. Schema & cryptic-header profiling | `InferenceMode.ONLY_ON_DEVICE` | Inspects 5 sample rows strictly inside Chrome Desktop (`v139+`). Fails closed to deterministic regex/type rules when Nano is unavailable — raw rows never touch the cloud. |
| 2. Pay-equity SQL synthesis | `InferenceMode.PREFER_ON_DEVICE` (Gemini Nano drafts first), then `ONLY_IN_CLOUD` escalation (`gemini-3.5-flash-lite`, then `gemini-3.8-flash`, 15 s timeout) when the local gate rejects the draft; the route trail lists every attempt | Sends only the subtraction-safe **Schema Card** + canary-checked question (`~2.1 KB`, ~0.23% of the `916 KB` local vault; omits exact `row_count`, complementary bucket suppression `k >= 15`), and to the cloud only after a rejected on-device draft or when the browser has no on-device model (SDK routing). Every draft passes the same local gate (read-only, small-cell floor, question coverage). Three reported states: `on_device` (Nano's SQL passed, or the cloud was unreachable and Nano picked a vetted SQL recipe via enum `responseConstraint`), `in_cloud` (cloud Gemini wrote the SQL after escalation), `local_recipe_fallback` (offline or SDK unavailable: a keyword match picks the vetted recipe, no model runs). |
| 3. Execution & Audited Analysis Brief | Local `sql.js` (`./sql-wasm.wasm`) | Executes validated read-only `SELECT`/`WITH` SQL over all 10,000 rows in browser memory and exports an Audited Analysis Brief. |

## Wire Egress & Security Checks

- **Strict CSP `connect-src` allowlist** (`index.html` and `firebase.json`) + **in-app `fetch` wire-audit logger** (`src/lib/wireAudit.ts`) recording each outbound request's byte length and status. Two separate digests are shown: **Payload SHA-256** of the inspected `SchemaCard + Question`, and **SDK Body SHA-256** of the Firebase AI Logic request body the SDK actually sent (a wrapped envelope, so the two digests differ by design).
- **Full-table SHA-256 local cell canary index** (`src/lib/privacy.ts`) hashing employee PII and individual salary values (`30,054` hashes on the 10,000-row fixture) to block exact cell values (names, emails, IDs, salaries) in analyst questions before dispatch. It catches exact literals, not paraphrases.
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

> **Production Hosting Note**: Never deploy `VITE_APPCHECK_DEBUG_TOKEN` to public Firebase Hosting. Clear `VITE_APPCHECK_DEBUG_TOKEN` and configure `VITE_APPCHECK_RECAPTCHA_KEY` (reCAPTCHA Enterprise site key registered in App Check) in `.env.local` before running `npm run build && firebase deploy --only hosting`.

For Chrome Desktop on-device inference (`v139+`):
1. Open `chrome://flags/#prompt-api-for-gemini-nano-multimodal-input`, set it to **Enabled**, and relaunch Chrome.
2. Click **Prepare On-Device Model** in the top bar (or run `await LanguageModel.create()` in DevTools).

## Known Limitations

The small-cell floor (`k >= 15` rows per result row) is a guard on model-written SQL, not a formal privacy proof. A post-submission review reproduced two queries it lets through on the synthetic roster:

- **Differencing**: the same `SUM` run twice, once with one `emp_id` excluded, returns two passing aggregates whose difference is that employee's salary.
- **Intersections inside conditional counts**: `COUNT(CASE WHEN ... AND ... AND ... THEN 1 END)` can report a cell smaller than 15 when each condition alone is common.

Closing these needs query auditing across calls or noise (differential privacy), which this demo does not implement. Use it on real payroll data only with that in mind.

## Tests & Verification

```bash
npm test          # 12/12 deterministic unit tests (tests/core.test.mjs)
npm run build     # TypeScript check + Vite production bundle
npm run licenses  # Runtime dependency license audit
```

## Repository & License

- **Public repository**: https://github.com/Agrias-00/schemashield
- **License**: Apache License 2.0 — see [LICENSE](LICENSE).

## AI Coding Assistants Disclosure

Built during the `#BuildHybridAI 2026` submission period with all dataset generation, privacy math, SQL sandbox, wire audit, Firebase AI Logic integration, and UI authored for this contest using AI coding assistants.
