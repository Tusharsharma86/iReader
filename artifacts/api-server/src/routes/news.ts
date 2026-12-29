import { Router, type IRouter } from "express";
import { XMLParser } from "fast-xml-parser";
//import { ai } from "@workspace/integrations-gemini-ai";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { cleanArticleParagraphs, deduplicateCrossArticle } from "../lib/articleCleaner";
import { getNotifHistoryForToken, getMutedThemesForToken, setMutedThemesForToken } from "../lib/push-sender";

const router: IRouter = Router();

// ── AI inference providers ──────────────────────────────────────────────────
// Groq (LPU) fallback. SambaNova (RDU) primary when key present.
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// ── Mistral: the bulk tier ──────────────────────────────────────────────────
// Groq's free tier is 200k tokens a DAY shared across summaries, clustering,
// enrichment and Deep Dive, and one Briefing build alone costs ~44k of it.
// Mistral's free Experiment tier is ~1B tokens a MONTH (~33M/day) at 1 request
// per second — three orders of magnitude more budget, but a hard concurrency
// of one. So: Mistral pays for everything high-volume, and Groq's small, fast
// budget is kept for whatever a reader is actually waiting on.
// NOTE: the Experiment tier trains on your data and is documented for
// evaluation rather than production. Set MISTRAL_API_KEY only if that is fine.
const MISTRAL_URL = "https://api.mistral.ai/v1/chat/completions";
// Free mode allocates limits per organization AND per model, and the headline
// models get nothing. Measured from x-ratelimit-limit-req-minute (2026-10-06):
//   mistral-small-latest    0/min     mistral-medium-latest  0/min
//   ministral-8b-latest   188/min     ministral-3b-latest  750/min
// So the usable free model is ministral-8b: smaller than gpt-oss-120b, but it
// is the one with throughput, which is the whole point of the bulk tier.
const MISTRAL_MODEL = process.env["MISTRAL_MODEL"] || "ministral-8b-latest";
// 188 req/min measured => 400ms spacing is ~150/min, a safe margin under it.
const MISTRAL_GATE_MS = 400;
let mistralNextSlot = 0;
let mistralPausedUntil = 0;
let mistralLastErrorBody = "";
let mistralLastRawSample = "";
let mistralLastEmpty = "";
let bulkRejections = 0;
let bulkAccepted = 0;
let ungroundedServed = 0;
let groundedServed = 0;
function hasBulkProvider(): boolean { return Boolean(process.env["MISTRAL_API_KEY"]); }
function mistralGate(background?: boolean, signal?: AbortSignal): Promise<void> {
  const now = Date.now();
  if (now < mistralPausedUntil) return Promise.reject(new Error("mistral-paused"));
  const at = Math.max(now, mistralNextSlot);
  const wait = at - now;
  // Same bounded-wait contract as the Groq gates: past the cap the caller is
  // rejected WITHOUT taking a slot, so it falls through to Groq rather than
  // queueing behind a long bulk run.
  if (wait > gateCap(background)) return Promise.reject(new Error("mistral-busy"));
  mistralNextSlot = at + MISTRAL_GATE_MS;
  return gateWait(wait, signal);
}

const SAMBANOVA_URL = "https://api.sambanova.ai/v1/chat/completions";
// Llama-4 Scout was RETIRED by Groq (404 model_not_found, confirmed
// 2026-08-20). gpt-oss-120b is Groq's only remaining large model — same
// family as the SambaNova primary, with its own separate daily budget.
const GROQ_MODEL = "openai/gpt-oss-120b"; // Deep Dive / summaries Groq fallback
const GROQ_MODEL_FAST = "openai/gpt-oss-20b"; // background bulk + article summaries
const GROQ_MODEL_QUALITY = "openai/gpt-oss-20b"; // Q&A
const GROQ_MODEL_ENRICH = "openai/gpt-oss-20b"; // cluster headlines + themes
const SAMBANOVA_MODEL = "gpt-oss-120b"; // user-facing (12k req/day dev tier)
const SAMBANOVA_MODEL_BULK = "Meta-Llama-3.3-70B-Instruct"; // background bulk (48k req/day)
// Global rate gate for BACKGROUND enrichment calls (clustering, cluster-enrich,
// card summaries, theme discovery). A feed build fires ~25 of these at once,
// which blows Groq's free-tier RPM/TPM and 429s most of them. Serialising them
// ~every 4.5s (~13/min) keeps the burst under the cap; they're fire-and-forget
// + cached, so spreading them over a minute is invisible. User-facing calls
// (Deep Dive, Q&A) pass `background:false` and skip the gate for low latency.
let groqNextSlot = 0;
const GROQ_BG_INTERVAL_MS = 4500;
function groqBgGate(): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, groqNextSlot);
  groqNextSlot = at + GROQ_BG_INTERVAL_MS;
  const wait = at - now;
  return wait > 0 ? new Promise((r) => setTimeout(r, wait)) : Promise.resolve();
}

// Same idea as groqBgGate but for the user-facing Deep Dive call specifically.
// Deep Dive used to skip any gate entirely ("low volume, user-initiated"), but
// with client-side prewarming (top-N cards on AI Feed mount) plus real opens
// from multiple users, concurrent deepdive calls burst well past Groq's
// free-tier RPM and 429 almost everything (observed: 46/47 failed in one
// day, scout model, despite only 4% of its daily token budget used — this is
// real-time rate limiting, not quota exhaustion). 3s spacing keeps it under
// ~20/min, still far more responsive than the 4.5s background gate since this
// is what the user is actively waiting on.
let deepDiveNextSlot = 0;
// Scout pause is split by lane: a 429 from a background pre-warm burst must
// not block a user actively waiting on an on-demand open (and vice versa),
// or the two lanes end up intermittently starving each other for 65s at a
// time — surfaces to users as random 502s on AI summary / Deep Dive.
let scoutPausedUntil = 0;
let scoutBgPausedUntil = 0;
const DEEPDIVE_GATE_INTERVAL_MS = 3000;
// Slot gates reserve a future send slot, so a burst pushes the next slot
// minutes out — and the wait used to be unbounded AND signal-blind, which
// swallowed every per-provider timeout (the request sat in the queue until
// the client gave up). Cap the wait instead: past the cap the caller is
// rejected WITHOUT consuming a slot, so it falls through to the next tier.
const GATE_MAX_WAIT_FG_MS = 7000;
const GATE_MAX_WAIT_BG_MS = 30_000;
function gateWait(wait: number, signal?: AbortSignal): Promise<void> {
  if (wait <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new Error("rate-gate-aborted"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, wait);
    function onAbort() { clearTimeout(timer); reject(new Error("rate-gate-aborted")); }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
// A patient caller would rather queue than fail. The briefing is the case
// that needs it: it is a prebuild, nobody is blocked on an individual call,
// and being refused costs a whole card's summary. Readers keep the short cap,
// because for them a slow answer IS the failure.
const GATE_MAX_WAIT_PATIENT_MS = 60_000;
function gateCap(background?: boolean, patient?: boolean): number {
  if (patient) return GATE_MAX_WAIT_PATIENT_MS;
  return background ? GATE_MAX_WAIT_BG_MS : GATE_MAX_WAIT_FG_MS;
}
function deepDiveGate(background?: boolean, signal?: AbortSignal): Promise<void> {
  const now = Date.now();
  if (now < (background ? scoutBgPausedUntil : scoutPausedUntil)) return Promise.reject(new Error("rate-gate-paused"));
  const at = Math.max(now, deepDiveNextSlot);
  const wait = at - now;
  if (wait > gateCap(background)) return Promise.reject(new Error("rate-gate-busy"));
  deepDiveNextSlot = at + DEEPDIVE_GATE_INTERVAL_MS;
  return gateWait(wait, signal);
}
function pauseScoutModel(background?: boolean) {
  if (background) scoutBgPausedUntil = Date.now() + 65_000;
  else scoutPausedUntil = Date.now() + 65_000;
}

// Unified gate for ALL 8b calls (background + foreground). 8b has 30 RPM on
// Groq free tier. 2.2s spacing = ~27 RPM, under the limit. On 429, pause ALL
// 8b calls for 65s so Groq's sliding window fully resets before we resume.
// Pause is split by lane like the Scout gate above — background enrichment
// (cluster-enrich, theme-assign, feed card summaries: ~25-60 calls per feed
// build, historically 92% 429'd) must not pause /ai-summary's foreground
// last-resort fallback or /qa, or vice versa.
let model8bNextSlot = 0;
let model8bPausedUntil = 0;
let model8bBgPausedUntil = 0;
const MODEL_8B_GATE_MS = 2200;
function model8bGate(background?: boolean, signal?: AbortSignal, patient?: boolean): Promise<void> {
  const now = Date.now();
  if (now < (background ? model8bBgPausedUntil : model8bPausedUntil)) {
    return Promise.reject(new Error("rate-gate-paused"));
  }
  const at = Math.max(now, model8bNextSlot);
  const wait = at - now;
  if (wait > gateCap(background, patient)) return Promise.reject(new Error("rate-gate-busy"));
  model8bNextSlot = at + MODEL_8B_GATE_MS;
  return gateWait(wait, signal);
}
// A per-minute 429 and a per-DAY 429 need opposite responses: the first wants
// a 65s pause, the second means the model is finished until UTC midnight and
// every further call is wasted. They were handled identically, so the briefing
// kept retrying a model Groq had already told us was out of tokens:
//   "Rate limit reached ... on tokens per day (TPD): Limit 200000, Used 199773"
// Tracked separately from aiUsageByModel because that counter resets on
// restart, while the provider's daily budget does not.
const modelTpdExhaustedUntil: Record<string, number> = {};
function nextUtcMidnight(): number {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}
function noteTpdExhausted(model: string): void {
  modelTpdExhaustedUntil[model] = nextUtcMidnight();
}
function modelHasDailyBudget(model: string): boolean {
  const until = modelTpdExhaustedUntil[model];
  return !until || Date.now() >= until;
}

function pause8bModel(background?: boolean) {
  if (background) model8bBgPausedUntil = Date.now() + 65_000;
  else model8bPausedUntil = Date.now() + 65_000;
}

// ── SambaNova inference (fast primary: summaries, Deep Dive, Q&A) ───────────
// Free tier is ~30 RPM. Background calls (feed card summaries) are serialized
// at 2.5s spacing so a feed build's ~25-call burst can't starve user-facing
// summaries/Deep Dives. A 429 pauses ALL SambaNova calls 30s so the window
// resets; callers fail fast to their Groq fallback instead of queueing.
// PRIORITY TOKEN BUCKET for the fast provider's per-minute cap.
//
// A fixed inter-request delay made every tap pay the spacing even when the
// provider was idle. A bucket lets an idle reader through instantly and only
// throttles sustained bursts — which is exactly the shape of real traffic
// (occasional taps + a pre-warm sweep).
//
// Gemini free tier: flash-lite is 15 RPM (flash is 10). Refill one token per
// 4.2s => ~14.3/min, a safe margin under the cap. SambaNova is ~30 RPM.
// 6.2s/token => ~9.7 RPM. flash-lite allowed 15 RPM, but we are on a full
// flash model now and its free-tier ceiling is lower, so stay under 10.
const FAST_RPM_REFILL_MS = process.env["GEMINI_API_KEY"] ? 6200 : 2000;
const FAST_BUCKET_MAX = 5;          // burst allowance for readers
const BG_MIN_TOKENS = 3;            // pre-warm only spends surplus
let fastTokens = FAST_BUCKET_MAX;
let fastLastRefill = Date.now();
let fgWaiting = 0;
function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }
// Daily request budget. Gemini free tier is a REQUEST-per-day cap (flash-lite
// 1000/day), so pre-warm must stop well before readers would be locked out.
// Background gets the first 60%; the rest is reserved for live taps.
// MEASURED, not assumed. Gemini's 429 names its own quota:
//   quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier, value: 20
// Twenty requests PER DAY for gemini-3.6-flash. That cannot be a primary
// provider, so Groq leads and Gemini is a rescue tier for when Groq is
// rate-limited. Pre-warm gets none of it — 20/day belongs to live readers.
const FAST_RPD = process.env["GEMINI_API_KEY"] ? 20 : 12000;
const FAST_BG_SHARE = process.env["GEMINI_API_KEY"] ? 0 : 0.6;
function fastDailyBudgetSpent(): boolean {
  const model = process.env["GEMINI_API_KEY"] ? GEMINI_MODEL : SAMBANOVA_MODEL;
  const used = aiUsageByModel[model]?.calls ?? 0;
  return used >= FAST_RPD * FAST_BG_SHARE;
}
function refillFastTokens(): void {
  const now = Date.now();
  const gained = Math.floor((now - fastLastRefill) / FAST_RPM_REFILL_MS);
  if (gained > 0) {
    fastTokens = Math.min(FAST_BUCKET_MAX, fastTokens + gained);
    fastLastRefill += gained * FAST_RPM_REFILL_MS;
  }
}
// A reader waits at most this long for a token. Groq answers a summary in
// 2-4s, so queueing behind the fast provider's refill (4.2s/token) is worse
// than just falling through to the fallback. The old loop waited forever AND
// ignored the abort signal, so every per-provider timeout was swallowed here
// instead of releasing the chain.
const FAST_FG_MAX_WAIT_MS = 5000;
async function sambaBgGate(background = true, signal?: AbortSignal): Promise<void> {
  if (!background) {
    // Reader: take a token as soon as one exists. Idle provider => no wait.
    const deadline = Date.now() + FAST_FG_MAX_WAIT_MS;
    fgWaiting++;
    try {
      for (;;) {
        refillFastTokens();
        if (fastTokens > 0) { fastTokens--; return; }
        if (signal?.aborted) throw new Error("fast-provider-aborted");
        const left = deadline - Date.now();
        if (left <= 0) throw new Error("fast-provider-busy");
        await sleep(Math.min(left, FAST_RPM_REFILL_MS, Math.max(200, fastLastRefill + FAST_RPM_REFILL_MS - Date.now())));
      }
    } finally { fgWaiting--; }
  }
  // Pre-warm: spend only surplus tokens, and never while a reader is waiting.
  // Bail out (caller skips) rather than queueing — it is speculative work.
  if (fgWaiting > 0) throw new Error("fast-provider-busy");
  if (fastDailyBudgetSpent()) throw new Error("fast-provider-bg-budget");
  refillFastTokens();
  if (fastTokens <= BG_MIN_TOKENS) throw new Error("fast-provider-busy");
  fastTokens--;
}
let sambaPausedUntil = 0;
function pauseSambaNova() { sambaPausedUntil = Date.now() + 30_000; }
// Circuit breaker. Gemini's OpenAI-compat POST can stop responding entirely
// while GET /v1beta/models still answers in 150ms — observed 2026-09-23: a
// 64-token "say ok" hung past 30s, so /ai-usage showed 0 calls AND 0 errors
// (nothing is recorded when the fetch never returns). Every reader then paid
// the full fast-provider budget before falling through to Groq, which
// answers the same prompt in ~2.8s. After FAST_FAIL_LIMIT consecutive
// failures, stop asking for FAST_DEAD_PAUSE_MS so summaries land in seconds
// instead. One success re-opens the circuit.
const FAST_FAIL_LIMIT = 3;
const FAST_DEAD_PAUSE_MS = 10 * 60 * 1000;
let fastConsecutiveFails = 0;
let fastLastFailReason = "";
let fastLastErrorBody = "";
function noteFastFailure(reason: string): void {
  fastLastFailReason = reason;
  if (++fastConsecutiveFails >= FAST_FAIL_LIMIT) {
    sambaPausedUntil = Date.now() + FAST_DEAD_PAUSE_MS;
    fastConsecutiveFails = 0;
  }
}

// Fast primary provider: Gemini when GEMINI_API_KEY is set (free tier:
// 1500 req/day, no card), else SambaNova (requires purchased credits).
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
// gemini-3.5-flash-lite NEVER returns for this key: a 32-token "say ok" hangs
// past 30s on both the OpenAI-compat and native generateContent endpoints,
// while rejected requests come back in 13-309ms. Swept the account's models
// (2026-09-23): 3.1-flash-lite / 3.5-flash / flash-latest all 503, 2.5-flash
// 404s, flash-lite-latest hangs too — only gemini-3.6-flash (200 in 1.5s) and
// gemini-3-flash-preview (200 in 1.3s) answer. Take the non-preview one.
const GEMINI_MODEL = "gemini-3.6-flash";
function hasFastProvider(): boolean {
  return Boolean(process.env["GEMINI_API_KEY"] || process.env["SAMBANOVA_API_KEY"]);
}
// Is the rescue tier worth a call right now? With only 20 requests a day
// there is no point spending one while the circuit is open, and none at all
// on speculative pre-warm.
function fastRescueAvailable(): boolean {
  if (!hasFastProvider()) return false;
  if (Date.now() < sambaPausedUntil) return false;
  const model = process.env["GEMINI_API_KEY"] ? GEMINI_MODEL : SAMBANOVA_MODEL;
  return (aiUsageByModel[model]?.calls ?? 0) < FAST_RPD;
}

async function callSambaNova(
  prompt: string,
  maxTokens: number,
  opts: { temperature?: number; task?: string; jsonMode?: boolean; model?: string; signal?: AbortSignal; background?: boolean } = {},
): Promise<string> {
  const gemKey = process.env["GEMINI_API_KEY"];
  const key = gemKey || process.env["SAMBANOVA_API_KEY"];
  if (!key) throw new Error("fast-provider key missing");
  if (Date.now() < sambaPausedUntil) throw new Error("fast-provider-paused");
  await sambaBgGate(!!opts.background, opts.signal);
  const url = gemKey ? GEMINI_URL : SAMBANOVA_URL;
  const model = gemKey ? GEMINI_MODEL : (opts.model ?? SAMBANOVA_MODEL);

  const task = opts.task ?? "other";
  // gpt-oss-120b is a reasoning model: its chain-of-thought consumes
  // max_tokens BEFORE the visible answer. Keep effort low and give the
  // budget generous headroom or small calls return empty content.
  const body: Record<string, unknown> = {
    model,
    // Thinking models burn budget on reasoning before the answer; Gemini
    // needs more headroom or JSON gets truncated mid-output (0-word bug).
    max_tokens: maxTokens + (gemKey ? 4000 : 2000),
    temperature: opts.temperature ?? 0.3,
    messages: [{ role: "user", content: prompt }],
  };
  if (gemKey) body["reasoning_effort"] = "low";
  if (opts.jsonMode) body["response_format"] = { type: "json_object" };
  for (let attempt = 0; ; attempt++) {
    const startedAt = Date.now();
    let r: Response;
    try {
      r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (netErr) {
      // Abort or socket error: the old code recorded NOTHING here, so a
      // provider that simply stopped answering looked idle on the dashboard.
      const msg = netErr instanceof Error ? netErr.message : String(netErr);
      recordAiUsage(model, task, 0, false);
      noteFastFailure(msg);
      throw new Error(`${gemKey ? "Gemini" : "SambaNova"} transport: ${msg}`);
    }
    if (r.ok) {
      const data = (await r.json()) as {
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
        usage?: { total_tokens?: number };
      };
      const content = data.choices?.[0]?.message?.content ?? "";
      if (!content.trim()) {
        recordAiUsage(model, task, data.usage?.total_tokens ?? 0, false);
        throw new Error(`fast-provider empty content: ${JSON.stringify(data.choices?.[0]).slice(0, 300)}`);
      }
      recordAiUsage(model, task, data.usage?.total_tokens ?? 0, true, Date.now() - startedAt);
      fastConsecutiveFails = 0;
      return content;
    }
    const retryable = r.status === 502 || r.status === 503;
    if (retryable && attempt < 1 && !opts.signal?.aborted) {
      await new Promise((res) => setTimeout(res, 2000));
      if (opts.signal?.aborted) throw new Error("fast-provider-aborted");
      continue;
    }
    recordAiUsage(model, task, 0, false);
    // The body was thrown away here, so a 429 never told us WHICH quota was
    // hit (per-minute vs per-day) — the one thing needed to size the gate.
    const errBody = await r.text().catch(() => "");
    fastLastErrorBody = `HTTP ${r.status}: ${errBody.slice(0, 2500)}`;
    noteFastFailure(`HTTP ${r.status}`);
    if (r.status === 429) pauseSambaNova();
    // 402 (billing wall) / 401 (bad key) won't clear in seconds — pause 10
    // min so we don't burn 1000+ doomed calls against a dead account.
    else if (r.status === 402 || r.status === 401) { sambaPausedUntil = Date.now() + 10 * 60 * 1000; }
    throw new Error(`${gemKey ? "Gemini" : "SambaNova"} ${r.status}: ${errBody.slice(0, 200)}`);
  }
}

async function callMistral(
  prompt: string,
  maxTokens: number,
  opts: { temperature?: number; signal?: AbortSignal; model?: string; task?: string; background?: boolean; jsonMode?: boolean } = {},
): Promise<string> {
  const key = process.env["MISTRAL_API_KEY"];
  if (!key) throw new Error("MISTRAL_API_KEY missing");
  const model = opts.model ?? MISTRAL_MODEL;
  const task = opts.task ?? "other";
  await mistralGate(opts.background, opts.signal);
  let useJsonMode = opts.jsonMode ?? false;
  for (let attempt = 0; ; attempt++) {
    const body: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      temperature: opts.temperature ?? 0.3,
      messages: [{ role: "user", content: prompt }],
    };
    if (useJsonMode) body["response_format"] = { type: "json_object" };
    const startedAt = Date.now();
    let r: Response;
    try {
      r = await fetch(MISTRAL_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (netErr) {
      const msg = netErr instanceof Error ? netErr.message : String(netErr);
      recordAiUsage(model, task, 0, false);
      throw new Error(`Mistral transport: ${msg}`);
    }
    if (r.ok) {
      const data = (await r.json()) as {
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
        usage?: { total_tokens?: number; completion_tokens?: number };
      };
      const content = data.choices?.[0]?.message?.content ?? "";
      if (!content.trim()) {
        recordAiUsage(model, task, data.usage?.total_tokens ?? 0, false);
        // Keep the whole choice, not just "it was empty": finish_reason tells
        // us whether max_tokens ran out mid-thought or the model simply
        // returned nothing, and those need opposite fixes.
        mistralLastEmpty = JSON.stringify({
          task, maxTokens,
          finish_reason: data.choices?.[0]?.finish_reason ?? null,
          completion_tokens: data.usage?.completion_tokens ?? null,
          total_tokens: data.usage?.total_tokens ?? null,
          choice: data.choices?.[0],
        }).slice(0, 700);
        throw new Error(`Mistral empty content (finish_reason=${data.choices?.[0]?.finish_reason ?? "?"})`);
      }
      recordAiUsage(model, task, data.usage?.total_tokens ?? 0, true, Date.now() - startedAt);
      mistralLastRawSample = `[${task}] ${content.slice(0, 400)}`;
      return content;
    }
    // Not every model accepts response_format — same forgiving retry as Groq.
    if (r.status === 400 && useJsonMode) { useJsonMode = false; continue; }
    const retryable = r.status === 502 || r.status === 503;
    if (retryable && attempt < 1 && !opts.signal?.aborted) {
      await new Promise((res) => setTimeout(res, 2000));
      continue;
    }
    recordAiUsage(model, task, 0, false);
    const errBody = await r.text().catch(() => "");
    mistralLastErrorBody = `HTTP ${r.status}: ${errBody.replace(/\s+/g, " ").slice(0, 800)}`;
    // 429 = per-second ceiling; short pause. 401/402 = key or billing, which
    // will not clear in seconds, so back off long rather than burn the chain.
    if (r.status === 429) mistralPausedUntil = Date.now() + 20_000;
    else if (r.status === 401 || r.status === 402) mistralPausedUntil = Date.now() + 10 * 60 * 1000;
    throw new Error(`Mistral ${r.status}: ${errBody.replace(/\s+/g, " ").slice(0, 200)}`);
  }
}

// Bulk work: spend Mistral's large monthly budget first, fall back to Groq.
// Used by every background/high-volume job so Groq's 200k/day stays available
// for whatever a reader is waiting on.
async function callBulk(
  prompt: string,
  maxTokens: number,
  opts: { temperature?: number; signal?: AbortSignal; model?: string; task?: string; background?: boolean; jsonMode?: boolean } = {},
): Promise<string> {
  if (hasBulkProvider()) {
    try {
      // `model` names a Groq model at these call sites — let Mistral pick its own.
      const { model: _groqModel, ...rest } = opts;
      return await callMistral(prompt, maxTokens, rest);
    } catch { /* fall through to Groq */ }
  }
  return callGroq(prompt, maxTokens, opts);
}

async function callGroq(
  prompt: string,
  maxTokens: number,
  opts: { temperature?: number; signal?: AbortSignal; model?: string; task?: string; background?: boolean; jsonMode?: boolean; patient?: boolean } = {},
): Promise<string> {
  const key = process.env["GROQ_API_KEY"];
  if (!key) throw new Error("GROQ_API_KEY missing");
  const model = opts.model ?? GROQ_MODEL;
  const task = opts.task ?? "other";
  if (opts.background && bgBudgetExhausted(model)) throw new Error("bg-budget-reserved");
  if (model === GROQ_MODEL_FAST || model === GROQ_MODEL_ENRICH || model === GROQ_MODEL_QUALITY) await model8bGate(opts.background, opts.signal, opts.patient);
  else if (model === GROQ_MODEL && Date.now() < (opts.background ? scoutBgPausedUntil : scoutPausedUntil)) throw new Error("rate-gate-paused");
  else if (opts.background) await groqBgGate();
  let useJsonMode = opts.jsonMode ?? false;
  // gpt-oss-120b is a reasoning model — its chain-of-thought consumes
  // max_tokens before the visible answer (same fix as callSambaNova). Keep
  // effort low + headroom. NOT applied to 20b: its small TPM window counts
  // requested max_tokens, and inflating it re-breaks those calls.
  const isReasoningLarge = model === "openai/gpt-oss-120b";
  for (let attempt = 0; ; attempt++) {
    const body: Record<string, unknown> = {
      model,
      max_tokens: isReasoningLarge ? maxTokens + 2000 : maxTokens,
      temperature: opts.temperature ?? 0.3,
      messages: [{ role: "user", content: prompt }],
    };
    if (isReasoningLarge) body["reasoning_effort"] = "low";
    // JSON mode guarantees syntactically valid output — but not every Groq
    // model accepts response_format (gpt-oss-20b 400s; Scout has too). A 400
    // retries once WITHOUT it: prompts already demand JSON and the callers'
    // forgiving parsers handle stray prose, so plain mode beats hard failure.
    if (useJsonMode) body["response_format"] = { type: "json_object" };
    const startedAt = Date.now();
    const r = await fetch(GROQ_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (r.ok) {
      const data = (await r.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { total_tokens?: number };
      };
      const content = data.choices?.[0]?.message?.content ?? "";
      if (isReasoningLarge && !content.trim()) {
        recordAiUsage(model, task, data.usage?.total_tokens ?? 0, false);
        throw new Error("Groq 120b empty content");
      }
      recordAiUsage(model, task, data.usage?.total_tokens ?? 0, true, Date.now() - startedAt);
      return content;
    }
    // Model rejected response_format → immediately retry without it.
    if (r.status === 400 && useJsonMode) {
      useJsonMode = false;
      continue;
    }
    // Only retry on transient server errors (502/503), NOT on 429 — retrying
    // rate-limits multiplies the RPM pressure and makes the window worse.
    // The per-model gate prevents 429s; if one still happens, fail fast.
    const retryable = r.status === 502 || r.status === 503;
    if (retryable && attempt < 1) {
      await new Promise((res) => setTimeout(res, 3000));
      continue;
    }
    recordAiUsage(model, task, 0, false);
    if (r.status === 429) {
      if (model === GROQ_MODEL_FAST || model === GROQ_MODEL_ENRICH || model === GROQ_MODEL_QUALITY) pause8bModel(!!opts.background);
      else if (model === GROQ_MODEL) pauseScoutModel(!!opts.background);
    }
    // Groq's error body names the exact limit hit (TPM/RPM/TPD) — surface it,
    // and act on the distinction: a daily exhaustion is not worth retrying.
    const errDetail = await r.text().then(t => t.replace(/\s+/g, ' ').slice(0, 220)).catch(() => "");
    if (r.status === 429 && /tokens per day|TPD/i.test(errDetail)) noteTpdExhausted(model);
    throw new Error(`Groq ${r.status}: ${errDetail}`);
  }
}

// ── Per-model / per-task AI usage tracker (for the in-app dashboard) ─────────
// Sums real tokens (prompt+completion) Groq reports, grouped by model and task,
// per UTC day. In-memory (resets on container cold start) — best-effort gauge.
// Real limits confirmed from Groq's own 429 body (2026-08-20):
// gpt-oss-20b TPD is 200k, not the 500k previously assumed.
const GROQ_TPD_LIMITS: Record<string, number> = {
  "openai/gpt-oss-20b": 200000,
  "openai/gpt-oss-120b": 200000,
  // SambaNova (per-model TPD; free tier 200k — dev tier is far higher, so
  // this gauge is conservative)
  "gpt-oss-120b": 200000,
  "Meta-Llama-3.3-70B-Instruct": 200000,
};
// Background jobs (clustering, enrich, card summaries) stop once a model has
// burned this fraction of its daily budget — the remainder is reserved for
// user-facing calls (article summaries, Deep Dive, Q&A). Without this, feed
// enrichment exhausted the full 200k TPD by midday and users got 502s.
const BG_BUDGET_FRACTION = 0.75;
function bgBudgetExhausted(model: string): boolean {
  const limit = GROQ_TPD_LIMITS[model];
  if (!limit) return false;
  const used = aiUsageByModel[model]?.tokens ?? 0;
  return used > limit * BG_BUDGET_FRACTION;
}
interface TaskUsage { tokens: number; calls: number; errors: number; ms: number; msCalls: number; }
interface ModelUsage {
  tokens: number; calls: number; errors: number;
  ms: number; msCalls: number;           // latency accumulator (successful calls)
  hourly: number[];                      // 24 buckets of call counts, UTC hour
  tasks: Record<string, TaskUsage>;
}
let aiUsageDay = new Date().toISOString().slice(0, 10);
const aiUsageByModel: Record<string, ModelUsage> = {};
function recordAiUsage(model: string, task: string, tokens: number, ok: boolean, ms?: number): void {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  if (today !== aiUsageDay) { aiUsageDay = today; for (const k of Object.keys(aiUsageByModel)) delete aiUsageByModel[k]; }
  const m = (aiUsageByModel[model] ??= { tokens: 0, calls: 0, errors: 0, ms: 0, msCalls: 0, hourly: Array(24).fill(0), tasks: {} });
  const t = (m.tasks[task] ??= { tokens: 0, calls: 0, errors: 0, ms: 0, msCalls: 0 });
  m.calls++; t.calls++;
  m.tokens += tokens; t.tokens += tokens;
  m.hourly[now.getUTCHours()] = (m.hourly[now.getUTCHours()] ?? 0) + 1;
  if (!ok) { m.errors++; t.errors++; }
  // Latency only from successful calls — a fast failure is not "fast".
  if (ok && typeof ms === "number" && ms > 0) { m.ms += ms; m.msCalls++; t.ms += ms; t.msCalls++; }
}

// Disk cache lives in /tmp so it survives in-process restarts within the same
// container (dev workflow restarts, autoscale instance reuse). Replit Autoscale
// instances get a fresh /tmp on cold-start, so this is best-effort persistence
// — the next user request will trigger a fresh refresh if cache is empty.
// Per-attempt timeout. A single AbortController shared across a provider
// chain is a trap: when the primary is slow the timer fires, and every
// fallback is aborted before it can start — the chain can never rescue the
// request, which is exactly what it exists for. Each attempt gets its own.
async function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await run(ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

// ── Keep-alive self-ping ─────────────────────────────────────────────────────
// Render free tier spins the container down after ~15 min without inbound
// traffic; the next visitor then eats a 30-60s cold start. Pinging our own
// public URL every 10 min counts as inbound and keeps the instance warm.
// 750 free instance-hours/month covers one service running 24/7.
const SELF_PING_URL = process.env["RENDER_EXTERNAL_URL"]
  ? `${process.env["RENDER_EXTERNAL_URL"]}/api/news/ai-usage`
  : "https://ireader.onrender.com/api/news/ai-usage";
if (process.env["NODE_ENV"] === "production") {
  setInterval(() => { fetch(SELF_PING_URL).catch(() => {}); }, 10 * 60 * 1000).unref();
  // The briefing is a slowly-changing artifact, not a per-request computation,
  // so keep it topped up out of band. Every tick fills a couple of batches of
  // whatever is still blank: because carry-over is monotonic, a tick can only
  // improve the briefing, and the gaps close on their own long before anyone
  // opens the tab. This is also the retry mechanism — a batch lost to a 429
  // simply gets picked up ten minutes later, with no reader waiting on it.
  const tickLog = { warn: () => {} };
  setInterval(() => {
    void (async () => {
      try {
        const snap = await ensureBriefing(24, tickLog, false);
        if (snap.items.some((i) => !i.aiSummary)) {
          await fillBriefingSummaries(snap, tickLog, 2);
        }
      } catch { /* next tick */ }
    })();
  }, 10 * 60 * 1000).unref();
}

const FEED_DISK_CACHE_PATH = "/tmp/particle-news-feed-cache.json";

type Source = {
  name: string;
  url: string;
  type: "mainstream" | "tech" | "niche";
  imageUrl?: string | null;
  publishedAt?: string;
};

type StoryCard = {
  id: string;
  headline: string;
  category: string;
  imageUrl: string | null;
  publishedAt: string;
  summary: string;
  aiSummary?: string;
  sources: Source[];
  sourceCount: number;
  isTrending?: boolean;
  isBreaking?: boolean;
  isDeveloping?: boolean;
  aiPoints?: string[];
};

// ── Mixed-feed types ─────────────────────────────────────────────────────────
type FeedCluster = {
  type: "cluster";
  topicTitle: string;
  topicSummary: string;
  articles: StoryCard[];
  collection?: boolean; // true = theme collection (different stories, same subject), not a same-event cluster
  aiPoints?: string[]; // AI Feed only (/feed?points=1)
};
type FeedArticle = StoryCard & { type: "article" };
type FeedItem = FeedCluster | FeedArticle;

// Raw article + cluster-group cache (RSS fetch + clustering, 10-min TTL)
type RawFeedEntry = { articles: NewsDataArticle[]; groups: number[][]; at: number };
const rawFeedCache = new Map<string, RawFeedEntry>();
const RAW_FEED_TTL_MS = 10 * 60 * 1000;

// Scored, ordered feed cache (5-min TTL — scores decay as freshness changes)
type CacheEntry = { at: number; data: FeedItem[] };
export const cache = new Map<string, CacheEntry>();
export const feedCache = cache; // alias used by other routes
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const TECH_CACHE_TTL_MS = 5 * 60 * 1000;

// Title Case for notif titles. Keep common acronyms uppercased.
const ACRONYMS = new Set(["AI", "ML", "EV", "EVS", "US", "UK", "EU", "UN", "RBI", "GST", "GDP", "IPO", "API", "ISRO", "NASA", "OTT", "TV", "VR", "AR", "SAAS", "NFT", "DEFI", "BJP", "AAP", "NCR", "IIT", "JEE", "NEET", "AIIMS", "OPEC", "NATO", "G7", "G20", "PLA", "IDF", "CBI", "ED", "SC", "HC"]);
function toTitleCase(s: string): string {
  return s
    .split(/(\s+|[-&·•|])/)
    .map((part) => {
      if (/^\s+$/.test(part) || /^[-&·•|]$/.test(part)) return part;
      const up = part.toUpperCase();
      if (ACRONYMS.has(up)) return up;
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    })
    .join("");
}

function ttlFor(_topic: string): number {
  return DEFAULT_CACHE_TTL_MS;
}

// ----- Memory hygiene for long-lived caches -----
// V8 stores a substring as a pointer into its parent string. A 60-character
// og:title or <img src> cut out of a 1-2 MB article page therefore keeps the
// WHOLE page alive for as long as the substring is referenced. Anything that
// goes into a long-lived cache must be copied out first; a JSON round-trip
// produces fresh, standalone strings. Cheap for the small values we cache.
function detachStrings<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// Drop expired entries, then the oldest (Map keeps insertion order) until the
// map is back under `max`. Used by the periodic sweep at the bottom of the file
// for caches whose keys (article URLs, cluster signatures) never repeat.
function pruneCache<V>(map: Map<string, V>, max: number, isExpired: (v: V) => boolean): void {
  for (const [k, v] of map) if (isExpired(v)) map.delete(k);
  let excess = map.size - max;
  if (excess <= 0) return;
  for (const k of map.keys()) {
    if (excess-- <= 0) break;
    map.delete(k);
  }
}

// ----- Persistent disk cache -----
function safeWriteJson(path: string, payload: unknown): void {
  try {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify(payload), "utf8");
  } catch {
    // best-effort; ignore disk errors
  }
}

function safeReadJson<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function persistFeedCache(): void {
  const snapshot: Record<string, CacheEntry> = {};
  for (const [topic, entry] of cache.entries()) {
    snapshot[topic] = entry;
  }
  safeWriteJson(FEED_DISK_CACHE_PATH, snapshot);
}

function loadFeedCacheFromDisk(): void {
  const snapshot = safeReadJson<Record<string, CacheEntry>>(FEED_DISK_CACHE_PATH);
  if (!snapshot) return;
  for (const [topic, entry] of Object.entries(snapshot)) {
    if (entry?.data && Array.isArray(entry.data)) {
      cache.set(topic, entry);
    }
  }
}


const TOPIC_CATEGORY: Record<string, string> = {
  top: "top",
  technology: "technology",
  business: "business",
  science: "science",
  world: "world",
  sports: "sports",
  entertainment: "entertainment",
  health: "health",
  politics: "politics",
};

type NewsDataArticle = {
  article_id?: string;
  title?: string;
  description?: string | null;
  content?: string | null;
  link?: string;
  source_id?: string;
  source_name?: string;
  source_url?: string;
  pubDate?: string;
  image_url?: string | null;
  category?: string[] | null;
  // Publisher's own RSS <category>/<atom:category> tags ("Deals", "Shopping").
  tags?: string[];
};

type RssSource = {
  id: string;
  name: string;
  url: string;
};

const TECH_RSS_SOURCES: RssSource[] = [
  { id: "techcrunch",   name: "TechCrunch",       url: "https://techcrunch.com/feed/" },
  { id: "theverge",     name: "The Verge",         url: "https://www.theverge.com/rss/index.xml" },
  { id: "wired",        name: "Wired",             url: "https://www.wired.com/feed/rss" },
  { id: "9to5google",   name: "9to5Google",        url: "https://9to5google.com/feed/" },
  { id: "9to5mac",      name: "9to5Mac",           url: "https://9to5mac.com/feed/" },
  { id: "engadget",     name: "Engadget",          url: "https://www.engadget.com/rss.xml" },
  { id: "venturebeat",  name: "VentureBeat",       url: "https://venturebeat.com/feed/" },
  { id: "thenextweb",   name: "The Next Web",      url: "https://thenextweb.com/feed/" },
  { id: "hackernews",   name: "Hacker News",       url: "https://hnrss.org/frontpage" },
  // IE direct URLs → 403 from Render IPs; FeedBurner proxy works (IE Tech section, 200 items)
  { id: "ie-tech",      name: "Indian Express",    url: "https://feeds.feedburner.com/indianexpress" },
  // Financial Express RSS feeds are dead (410 / returns HTML) — removed
];

// Topic-specific Indian source lists
// IE / News18 / Firstpost / MoneyControl all return HTTP 403 from Render's
// datacenter IP range. IE only works via FeedBurner proxy (Tech section only).
const INDIA_POLITICS_RSS_SOURCES: RssSource[] = [
  { id: "indiatoday",   name: "India Today", url: "https://www.indiatoday.in/rss/home" },
  { id: "theprint-ind", name: "The Print",   url: "https://theprint.in/category/india/feed/" },
  { id: "theprint-pol", name: "The Print",   url: "https://theprint.in/category/politics/feed/" },
  { id: "thequint-ind", name: "The Quint",   url: "https://feeds.feedburner.com/thequint" },
  { id: "cnbctv18-ind", name: "CNBC TV18",   url: "https://www.cnbctv18.com/commonfeeds/v1/cne/rss/india.xml" },
  { id: "scrollin",     name: "Scroll.in",   url: "https://feeds.feedburner.com/ScrollinArticles.rss" },
  { id: "ht-india",     name: "Hindustan Times",  url: "https://www.hindustantimes.com/feeds/rss/india-news/rssfeed.xml" },
  { id: "toi-india",   name: "Times of India",   url: "https://timesofindia.indiatimes.com/rssfeeds/-2128936835.cms" },
];

const MARKETS_RSS_SOURCES: RssSource[] = [
  { id: "et-markets",   name: "Economic Times", url: "https://economictimes.indiatimes.com/rssfeedsdefault/4719148.cms" },
  { id: "livemint",     name: "Livemint",       url: "https://www.livemint.com/rss/markets" },
  { id: "cnbctv18",     name: "CNBC TV18",      url: "https://www.cnbctv18.com/commonfeeds/v1/cne/rss/market.xml" },
  // Financial Express RSS dead (410). IE direct 403. Livemint tech covers some market content.
  { id: "livemint-tech", name: "Livemint",      url: "https://www.livemint.com/rss/technology" },
];

// Reuters ended public RSS June 2020. AP News retired /rss/apf-* paths — use hub format.
// The Guardian and NPR World are reliable open RSS alternatives.
const GEOPOLITICS_RSS_SOURCES: RssSource[] = [
  { id: "bbc-world",    name: "BBC World",   url: "https://feeds.bbci.co.uk/news/world/rss.xml" },
  { id: "guardian-wld", name: "The Guardian", url: "https://www.theguardian.com/world/rss" },
  { id: "aljazeera",    name: "Al Jazeera",  url: "https://www.aljazeera.com/xml/rss/all.xml" },
  { id: "npr-world",    name: "NPR World",   url: "https://feeds.npr.org/1004/rss.xml" },
  { id: "theprint-wld", name: "The Print",       url: "https://theprint.in/category/world/feed/" },
  { id: "ht-world",     name: "Hindustan Times", url: "https://www.hindustantimes.com/feeds/rss/world-news/rssfeed.xml" },
  { id: "toi-world",    name: "Times of India",  url: "https://timesofindia.indiatimes.com/rssfeeds/296589292.cms" },
  // Financial Express 403/dead, IE direct 403
];

const BUSINESS_RSS_SOURCES: RssSource[] = [
  { id: "livemint-co",  name: "Mint",        url: "https://www.livemint.com/rss/companies" },
  { id: "et-co",        name: "Economic Times", url: "https://economictimes.indiatimes.com/rssfeedsdefault/4719148.cms" },
  { id: "inc42",        name: "Inc42",       url: "https://inc42.com/feed/" },
  { id: "cnbctv18-biz", name: "CNBC TV18",   url: "https://www.cnbctv18.com/commonfeeds/v1/cne/rss/business.xml" },
  { id: "theprint-biz", name: "The Print",   url: "https://theprint.in/category/economy/feed/" },
  // Financial Express RSS dead, IE direct 403
];

// Unified pool of all non-tech RSS sources (deduplicated by id).
// Fetched together in fetchIndianFeeds, then narrowed by TOPIC_KEYWORDS per topic.
// This lets Economic Times appear in india-politics, News18 in markets, etc.
const ALL_GENERAL_RSS_SOURCES: RssSource[] = (() => {
  const seen = new Set<string>();
  const out: RssSource[] = [];
  for (const s of [
    ...INDIA_POLITICS_RSS_SOURCES,
    ...MARKETS_RSS_SOURCES,
    ...GEOPOLITICS_RSS_SOURCES,
    ...BUSINESS_RSS_SOURCES,
  ]) {
    if (!seen.has(s.id)) { seen.add(s.id); out.push(s); }
  }
  return out;
})();

const TOPIC_KEYWORDS: Record<string, string[]> = {
  // Specific political terms only — "india"/"government"/"state"/"party" are
  // too broad and let market/world articles bleed into this tab.
  "india-politics": ["parliament", "modi", "bjp", "congress", "election", "minister", "lok sabha", "rajya sabha", "political", "opposition", "cabinet", "chief minister", "mla", "governor", "supreme court", "delhi", "kejriwal", "rahul", "amit shah", "yogi", "mamata", "coalition", "bypolls", "constituency", "legislative", "rajnath", "cm ", "mps ", "mlc"],
  // World-news sources (BBC/Guardian/NYT/AJ/NPR/ThePrint) are already curated;
  // add enough terms to catch diplomacy, security and trade stories.
  "geopolitics":    ["war", "conflict", "treaty", "nato", "sanction", "diplomacy", "foreign", "international", "global", "china", "russia", "pakistan", "ukraine", "israel", "gaza", "border", "military", "nuclear", "ceasefire", "united nations", "taiwan", "iran", "pentagon", "kremlin", "white house", "g7", "g20", "imf", "world bank", "trade deal", "tariff"],
  "markets":        ["sensex", "nifty", "stock", "shares", "bse", "nse", "rupee", "rbi", "equity", "ipo", "mutual fund", "trading", "rate cut", "repo", "inflation", "sebi", "market cap", "rally", "selloff", "futures", "bonds", "yield", "fed ", "interest rate"],
  "business":       ["startup", "revenue", "profit", "acquisition", "ceo", "merger", "funding", "crore", "billion", "corporate", "deal", "valuation", "unicorn", "quarter", "investor", "venture", "series", "founder", "layoff", "earnings", "quarterly"],
};

const SPORTS_ENTERTAINMENT_RE = /\b(cricket|ipl|bcci|test match|odi|t20i?|football|soccer|premier league|la liga|bundesliga|serie a|ligue 1|nfl|nba|mlb|nhl|fifa|tennis|wimbledon|formula[- ]1|f1 race|chess|olympics|hockey|badminton|icc|world cup final|match report|match preview|scorecard|squad announced|batting|bowling|wicket|wickets|run chase|innings|half.?time|full.?time|penalty kick|goal scored|transfer window|player transfer|fantasy cricket|dream11|my11circle|rohit sharma|virat kohli|ms dhoni|bollywood|hindi film|tollywood|kollywood|mollywood|south film|telugu film|tamil film|movie release|film release|first look|box office|box office collection|trailer launch|song launch|music video|item song|oscar|grammy|award show|web series|ott platform|album launch|concert tour|celebrity gossip|dating|gossip|entertainment news|celebrity|actor|actress|sports score|match score|celebrity wedding|star spotted|promo codes?|discount codes?|coupon codes?|cashback|voucher|referral codes?|offer codes?|redeem codes?|flash sale|best deals?|top deals?|exclusive deals?|\d+%\s*off|save \d+%|get \d+% off|limited.{0,10}offer|today.{0,10}deals?|affiliate|phone price|smartphone price|price drops?|price cut|price hike|price reveal|lowest price|best price|now available|available for rs|available under rs|available at rs|launched at|starts at rs|starts at \$|goes on sale|gets a price|exchange offer|upcoming phone|specifications|specs leak|hands.?on review|camera test|benchmark|unboxing|vs comparison|best phone|budget phone|flagship phone|iphone \d+ price|iphone (air|pro|plus|max|mini).{0,30}(price|available|discount|deal|rs\b|flipkart|amazon)|watch price|earbuds price|laptop deal|tablet deal|gadget deal|record low price|all.?time low|price history|discount on flipkart|discount on amazon|flipkart sale|amazon sale|9to5mac daily|9to5google daily|newsletter)\b/i;

// Low-priority breaking content: phone prices, gadget deals, specs leaks, routine sports/entertainment
const BREAKING_LOWPRIORITY_RE = /\b(phone price|smartphone price|budget phone|feature phone|price drops?|price cut|price hike|price reveal|price history|lowest price|lowest ever price|best price|now available|available for rs|available under rs|available at rs|available at ₹|launched at|starts at rs|starts at \$|goes on sale|now on sale|gets a price|cashback|exchange offer|upcoming phone|specifications|specs leak|hands.?on review|camera test|benchmark|unboxing|vs comparison|best phone|top phone|redmi|realme note|poco [a-z]|samsung [a-z]+\d+|iphone \d+ price|iphone (air|pro|plus|max|mini).{0,30}(price|available|discount|deal|rs\b|flipkart|amazon)|watch price|earbuds price|laptop deal|tablet deal|gadget deal|at the lowest|record low price|all.?time low|discount on flipkart|discount on amazon|flipkart sale|amazon sale|flipkart deal|amazon deal|match preview|scorecard|squad|batting|bowling|wicket|fantasy cricket|dream11|box office|trailer|song launch|celebrity gossip|tollywood|bollywood film|film release|9to5mac daily|9to5google daily|morning brew|evening brew|newsletter)\b/i;

// High-priority breaking content: geopolitics, economy, India, major tech
const BREAKING_HIGHPRIORITY_RE = /\b(war|conflict|attack|blast|explosion|earthquake|tsunami|flood|pandemic|outbreak|crisis|emergency|election result|sanctions|nuclear|missile|treaty|summit|terror|coup|protest|strike|budget|gdp|inflation|rate hike|rate cut|fed |rbi |rupee|dollar crash|china|russia|pakistan|ukraine|israel|hamas|nato|un security council|supreme court|parliament|lok sabha|rajya sabha|prime minister|president|minister|assassination|death toll|casualties|ceasefire|ipo|acquisition|merger|layoff|bankruptcy|market crash|market rally|sensex|nifty|tariff|trade war|ai regulation|openai|chatgpt|gemini|nvidia|data breach|cyberattack|antitrust|ban on|crackdown|plane crash|aircraft crash|helicopter crash|building collapse|bridge collapse|stampede|mass casualty|mass shooting|hostage|evacuation|corruption|bribery|resignation|humanitarian|cyclone|typhoon|hurricane|tornado|volcano|wildfire)\b/i;

function breakingScore(a: NewsDataArticle): number {
  const text = `${a.title ?? ""} ${a.description ?? ""}`;
  const ts = a.pubDate ? Date.parse(a.pubDate) : 0;
  const hoursOld = (Date.now() - ts) / (1000 * 60 * 60);
  let score = 0;
  if (BREAKING_HIGHPRIORITY_RE.test(text)) score += 20;
  if (BREAKING_LOWPRIORITY_RE.test(text)) score -= 20;
  if (SPORTS_ENTERTAINMENT_RE.test(text)) score -= 25;
  // Freshness: up to 8 points for articles < 8 hours old
  score += Math.max(0, 8 - hoursOld);
  return score;
}

// Catches sports/entertainment the main list misses: general "world cup", bare
// movie/film, casting language, and common Bollywood/Hollywood names.
const EXTRA_SE_RE = /\b(world cup|t20 world cup|asia cup|champions trophy|movies?|films?|film festival|to star in|stars in (the|a|an|upcoming)|box.?office|streaming series|reality show|salman khan|shah rukh|\bsrk\b|aamir khan|ajay devgn|akshay kumar|ranbir kapoor|ranveer singh|deepika padukone|alia bhatt|kareena|katrina kaif|priyanka chopra|kangana|hrithik|kravitz|kardashian|taylor swift|pop group|k.?pop|kpop|j.?pop|boy band|girl group|fan(?:dom|s)|stan(?:s|ned)?|sykkuno|twitch streamer|twitch star|youtuber|content creator|influencer|tiktoker|streamer cheats|cheating scandal|sneak peek|first look|teaser drop|debut album|outback steakhouse|le sserafim|bts |blackpink|nct |stray kids|new jeans|cookies|tough cookies|varun dhawan|sidharth malhotra|tiger shroff|kartik aaryan|vicky kaushal|rajkummar rao|nawazuddin|pankaj tripathi|allu arjun|vijay sethupathi|\bdhanush\b|mahesh babu|prabhas|jr ntr|\byash\b|rana daggubati|david dhawan|karan johar|rohit shetty|sanjay leela bhansali|imtiaz ali|zoya akhtar|anurag kashyap|farhan akhtar|aditya chopra|director's formula|formula (?:finally )?(?:expires|works|fails|delivers|returns)|film review|movie review|series review|show review|episode \d+ review|trailer (?:review|reaction|out|drops?)|teaser (?:out|drops?)|hindi (?:film|movie|cinema)|telugu (?:film|movie)|tamil (?:film|movie)|malayalam (?:film|movie)|kannada (?:film|movie)|punjabi (?:film|movie)|marathi (?:film|movie)|gujarati (?:film|movie)|bengali (?:film|movie)|south indian (?:film|movie|cinema)|theatrical release|theatres? on|cinemas? on|directorial debut|cinematic universe|netflix series|amazon prime original|disney\+ hotstar|hotstar special|sonyliv original|zee5 original|jiocinema)\b/i;
// Sports/entertainment patterns missed by SPORTS_ENTERTAINMENT_RE — major
// tournaments, named players, and generic markers like "lifts trophy".
const EXTRA_SPORTS_RE = /\b(french open|roland garros|us open(?:\s+tennis)?|australian open|monte carlo masters|atp|wta|grand slam|davis cup|laver cup|indian wells|miami open|madrid open|italian open|cincinnati open|paris masters|champion(?:ship)?s? trophy|lifts? (?:the )?trophy|wins? (?:the )?title|wins? (?:gold|silver|bronze)|gold medal|silver medal|bronze medal|podium finish|coach (?:fired|sacked|hired|appointed)|head coach|defending champion|reigning champion|knocked out|advances? to (?:final|semi|quarter)|reaches? (?:final|semi|quarter)|seeded|wildcard|qualifier|nadal|federer|djokovic|alcaraz|sinner|medvedev|swiatek|sabalenka|andreeva|gauff|rybakina|paolini|pegula|jabeur|kyrgios|tsitsipas|zverev|ruud|fritz|tiafoe|raducanu|tennis player|tennis star|grand prix|qualifying round|qualifying race|race winner|race results|pole position|fastest lap|pit stop|pit lane|hamilton (?:wins|leads|crashes)|verstappen|leclerc|norris|piastri|russell|alonso|sainz|formula one|f1 grand prix|moto ?gp|nascar|indycar|grand final|grand slam title|gold cup|copa america|euros? \d{4}|nations league|hat.?trick|brace|own goal|own.?goal|sent off|red card|yellow card|stoppage time|extra time|aggregate score|league standings|fixture (?:announced|released)|table topper|table toppers|league title|championship win|finals? mvp|series mvp|playoff (?:berth|spot|win|loss|game)|coaching change|trade rumor|rumour|trade deadline|free agent|salary cap|\d+-run (?:win|victory|loss|defeat|margin|lead|deficit|target)|run (?:chase|target|rate|machine)|perfect start.{0,40}(?:win|beat|defeat|match)|maintain.{0,20}(?:perfect|winning) start|sloppy (?:batting|bowling|fielding|scotland|england|india|pakistan|australia)|overs? (?:left|remaining)|super over|powerplay|death overs?|duckworth.?lewis|net run rate|nrr|qualify(?:ing)? (?:for|to) super|group stage (?:win|loss|match)|match winner|man of the match|player of the match|innings victory|by \d+ (?:runs|wickets)|tour (?:match|game)|warm.?up (?:match|game)|squad (?:named|announced|selected|revealed) for|playing (?:xi|eleven)|first.?class cricket|county cricket|domestic cricket)\b/i;

// ----- Shopping / deals / marketing filter -----
// Gadget deals, Black Friday roundups, gift guides and sponsored posts are
// affiliate marketing, not news. Scored rather than keyword-banned so real
// business stories survive: "Microsoft's $10B deal with OpenAI", "US-China
// trade deal", "Black Friday online sales hit a record $11B" all stay.
//
// STRONG = one hit is enough. WEAK = needs two, or one plus a price.

// Publisher tags / URL paths that are commerce sections.
const COMMERCE_TAG_RE = /^(?:deals?|shopping|commerce|sponsored|partner(?:\s+content)?|gift\s*guides?|gifts?|black\s+friday|cyber\s+monday|prime\s+day|coupons?|buying\s+guides?|best\s+of|reviews?\s*&\s*deals|offers?)$/i;
const COMMERCE_URL_RE = /\/(?:deals?|shopping|commerce|coupons?|sponsored|partner-content|gift-guides?|gifts?|best-buys|buying-guides?)(?:\/|-|$)|[/-](?:black-friday|cyber-monday|prime-day|deal-alert)[/-]|\/best-[a-z0-9-]*(?:deals|gifts|to-buy)\b/i;

const COMMERCE_STRONG_RE = new RegExp([
  // Shopping-event + buying intent ("Black Friday sales" alone = market news)
  String.raw`\b(?:black friday|cyber monday|cyber week|prime (?:big )?(?:deal )?days?|big billion days|great indian festival|boxing day|singles'? day|11\.11|labor day|memorial day|presidents'? day|back.to.school|holiday)\b.{0,40}\b(?:deals?|discounts?|offers?|savings?|bargains?|steals?|doorbusters?|coupons?|on sale|sale on|sale price|price drops?|lowest prices?|best buys?)\b`,
  String.raw`\b(?:deals?|discounts?|offers?|savings?|bargains?)\b.{0,30}\b(?:black friday|cyber monday|cyber week|prime day|big billion days|great indian festival|boxing day)\b`,
  // Deal-post grammar
  String.raw`\b(?:best|top|early|biggest|last.chance|lightning|daily|weekend|today'?s|exclusive|hot|epic)\s+(?:[\w-]+\s+){0,3}deals?\b`,
  String.raw`\bdeals?\s+(?:on|of the (?:day|week)|alert|roundup|we(?:'ve| have) found|you can (?:still )?(?:get|buy|shop))\b`,
  String.raw`\b(?:the\s+)?deal:\s`,
  String.raw`\bdeal\s+(?:price|hunters?|drops?)\b`,
  // Price-off phrasing
  String.raw`(?:[$£€₹]|rs\.?\s?)\d[\d,.]*\s*(?:off|discount|cheaper|savings?)\b`,
  String.raw`\b(?:save|saving|get|take|grab)\s+(?:up to\s+)?(?:[$£€₹]|rs\.?\s?)?\d[\d,.]*%?\s*(?:off|on|with)\b`,
  String.raw`\b\d{1,2}\s*(?:%|percent)\s+off\b`,
  String.raw`\b(?:is|are|drops? to|falls? to|down to|now|just|only)\s+(?:[$£€₹]|rs\.?\s?)\d[\d,.]*\s+(?:right now|today|at (?:amazon|best buy|walmart|target|flipkart|croma)|on (?:amazon|flipkart))\b`,
  String.raw`\b(?:record|all.time|lowest|new)\s+low(?:est)?\s+prices?\b|\ball.time low\b|\blowest (?:ever )?price\b`,
  String.raw`\b(?:promo|coupon|discount|voucher|referral|offer)\s+codes?\b|\bcashback\b|\bbank offers?\b|\bexchange offers?\b|\bno.cost emi\b`,
  // Gift guides / buyer's guides / sponsored
  String.raw`\bgift(?:s| guide| ideas)\s+(?:for|under|to)\b|\b(?:holiday|christmas|diwali|father'?s day|mother'?s day|valentine'?s)\s+gift(?:s| guide| ideas)\b|\bstocking stuffers?\b`,
  String.raw`\bbest\s+[\w\s-]{2,40}\s+(?:to buy|you can buy|for \d{4}|in \d{4}|right now|under (?:[$£€₹]|rs\.?\s?)\d)\b|\bbuying guide\b|\bbuyer'?s guide\b`,
  String.raw`\(sponsored\)|\bsponsored (?:post|content|by)\b|\bpartner content\b|\bpaid (?:post|partnership)\b|\bin partnership with\b|\bbrought to you by\b`,
  String.raw`\b(?:shop|buy) (?:now|it now|here|the deal)\b|\bwhere to buy\b|\bpre.?order (?:deals?|offers?|now)\b`,
].join("|"), "i");

const COMMERCE_WEAK_RE = /\b(?:deals?|discounts?|discounted|on sale|sale price|bargains?|savings|cheapest|cheaper than ever|price cut|price drop|bundles?|steal)\b/gi;
// Retail-sized price, not "$40 billion valuation" / "₹500 crore".
const PRICE_RE = /(?:[$£€₹]|rs\.?\s?)\d[\d,.]*(?!\s*(?:k\b|m\b|b\b|bn|mn|million|billion|trillion|crore|lakh|cr\b))/i;
// Business-deal context: these "deals" are news.
const BUSINESS_DEAL_RE = /\b(?:trade|licensing|acquisition|merger|takeover|buyout|funding|investment|nuclear|peace|ceasefire|cloud|chip|supply|content|partnership|multi.?billion|\$\d+(?:\.\d+)?\s*(?:b|bn|billion|m|mn|million))\s+deal\b|\bdeal\s+(?:with|to (?:acquire|buy|merge|supply|build)|talks|worth|valued)\b|\bsigns?\s+(?:a\s+)?deal\b/i;

// ----- Tech-tab only: business-deal / pricing / review noise -----
// Tech tab is for product + technology news. Non-tech corporate deals,
// sale-event coverage, price changes and reviews are dropped there (they stay in
// Business / Markets / World). IPO news is kept on request.
const TECH_KEEP_RE = /\bipos?\b|\binitial public offering\b|\bgo(?:es|ing)? public\b|\bfiles? (?:for|to go) public\b|\bpublic listing\b|\b(?:market|stock market|dalal street|nasdaq|nyse|nse|bse) debut\b|\blists? on (?:the )?(?:nasdaq|nyse|nse|bse)\b/i;
// Deals / M&A: dropped unless a tech or AI company is involved.
const TECH_DEAL_RE = new RegExp([
  String.raw`\bdeals?\b`,
  String.raw`\b(?:acquir(?:e|es|ed|ing)|acquisitions?|mergers?|merg(?:e|es|ed|ing)|takeovers?|buyouts?)\b`,
  String.raw`\b(?:buys?|bought|buying|sells?|sold|selling)\s+(?:a\s+)?(?:\d+%\s+)?(?:stake|startup|company|firm|rival|unit|division|business)\b`,
  String.raw`\bstake in\b`,
].join("|"), "i");
// Tech / AI company or sector named in the headline.
const TECH_COMPANY_RE = /\b(?:ai|a\.i\.|artificial intelligence|agi|llm|openai|anthropic|claude|chatgpt|gemini|deepmind|xai|grok|mistral|cohere|perplexity|hugging ?face|scale ai|databricks|snowflake|nvidia|amd|intel|arm|qualcomm|broadcom|tsmc|asml|micron|sk hynix|samsung|apple|google|alphabet|microsoft|meta|amazon|aws|azure|oracle|ibm|salesforce|adobe|cisco|dell|hp|lenovo|sony|tesla|spacex|starlink|x corp|twitter|tiktok|bytedance|alibaba|tencent|baidu|huawei|xiaomi|softbank|ampere|netflix|spotify|uber|airbnb|shopify|stripe|palantir|coreweave|cerebras|groq|figma|canva|zoom|slack|atlassian|github|reddit|snap|pinterest|discord|infosys|tcs|wipro|hcl|tech mahindra|reliance jio|jio|airtel|paytm|zomato|swiggy|zepto|flipkart|ola|startups?|chipmakers?|semiconductors?|software|cloud|data cent(?:er|re)s?|robotics?|cybersecurity|saas|tech(?:nology)? (?:giant|firm|company|companies))\b/i;
const TECH_NOISE_RE = new RegExp([
  // Shopping events (any angle)
  String.raw`\b(?:black friday|cyber monday|cyber week|prime (?:big )?(?:deal )?days?|big billion days|great indian festival|boxing day|singles'? day|holiday (?:sales?|shopping)|festive sale)\b`,
  // Price changes / pricing
  String.raw`\bprices?\s+(?:cuts?|hikes?|increases?|drops?|changes?|war|slash(?:ed)?)\b`,
  String.raw`\b(?:raises?|raised|cuts?|hikes?|hiked|slash(?:es|ed)?|lowers?|lowered|drops?|dropped|increases?|increased|reduces?|reduced)\s+(?:the\s+)?(?:[\w'’$-]+\s+){0,3}(?:prices?|pricing|subscription (?:fees?|costs?))\b`,
  String.raw`\b(?:pricing|priced at|price tag|costs? (?:[$£€₹]|rs))\b`,
  String.raw`\b(?:gets|is|are|now|becomes?)\s+(?:more\s+)?(?:cheaper|pricier|more expensive)\b`,
  // Reviews
  String.raw`\breviews?\b|\breviewed\b|\bhands[- ]on\b|\bfirst impressions\b|\bwe tested\b|\btested:\s|\blong[- ]term test\b`,
].join("|"), "i");

function isTechNoise(article: NewsDataArticle): boolean {
  const title = article.title ?? "";
  if (TECH_KEEP_RE.test(title)) return false;
  if (TECH_NOISE_RE.test(title)) return true;
  return TECH_DEAL_RE.test(title) && !TECH_COMPANY_RE.test(title);
}

function isCommerceArticle(article: NewsDataArticle): boolean {
  if ((article.tags ?? []).some((t) => COMMERCE_TAG_RE.test(t.trim()))) return true;
  if (article.link && COMMERCE_URL_RE.test(article.link)) return true;
  const title = article.title ?? "";
  const text = `${title} ${(article.description ?? "").slice(0, 300)}`;
  // Product reviews are journalism unless they push a price or a deal.
  if (/\breview\b/i.test(title) && !PRICE_RE.test(title) && !/\bdeals?\b/i.test(title)) return false;
  // Headline decides; description can only confirm. A news story that
  // mentions a sale in paragraph two isn't marketing.
  if (COMMERCE_STRONG_RE.test(title)) return !BUSINESS_DEAL_RE.test(title) || PRICE_RE.test(title);
  if (BUSINESS_DEAL_RE.test(text)) return false;
  const weakTitle = (title.match(COMMERCE_WEAK_RE) ?? []).length;
  const weakAll = (text.match(COMMERCE_WEAK_RE) ?? []).length;
  if (weakTitle >= 1 && PRICE_RE.test(title)) return true;
  if (weakTitle >= 2) return true;
  return weakTitle >= 1 && weakAll >= 3 && COMMERCE_STRONG_RE.test(text);
}

function isSportsOrEntertainment(article: NewsDataArticle): boolean {
  if (isCommerceArticle(article)) return true;
  const text = `${article.title ?? ""} ${article.description ?? ""}`.slice(0, 300);
  return SPORTS_ENTERTAINMENT_RE.test(text)
    || EXTRA_SE_RE.test(text)
    || EXTRA_SPORTS_RE.test(text);
}


function matchesTopic(article: NewsDataArticle, topic: string): boolean {
  const kws = TOPIC_KEYWORDS[topic];
  if (!kws) return true;
  const text = `${article.title ?? ""} ${article.description ?? ""}`.toLowerCase();
  return kws.some(kw => text.includes(kw));
}

function sourcesForTopic(topic: string): RssSource[] {
  switch (topic) {
    case "india-politics": return INDIA_POLITICS_RSS_SOURCES;
    case "markets":        return MARKETS_RSS_SOURCES;
    case "geopolitics":    return GEOPOLITICS_RSS_SOURCES;
    case "business":       return BUSINESS_RSS_SOURCES;
    default:               return INDIA_POLITICS_RSS_SOURCES;
  }
}

// Cap articles per source publication (by domain of the article link, not
// source_id) so the same outlet fetched under multiple IDs (e.g. India Today
// appearing in two source arrays) cannot double its slot allocation.
// Also deduplicates by canonical URL before applying the cap.
function capBySource(articles: NewsDataArticle[], max: number): NewsDataArticle[] {
  const seenUrls = new Set<string>();
  const count: Record<string, number> = {};
  return articles.filter(a => {
    // URL-level deduplicate — same story fetched under two source IDs
    const url = a.link ? canonicalizeUrl(a.link) : null;
    if (url) {
      if (seenUrls.has(url)) return false;
      seenUrls.add(url);
    }
    // Cap by article domain (publication), not source_id
    const domain = a.link ? articleDomain(a.link) : (a.source_id ?? "unknown");
    count[domain] = (count[domain] ?? 0) + 1;
    return count[domain] <= max;
  });
}

// Default/placeholder OG images that should be treated as "no image"
const DEFAULT_OG_IMAGE_PATTERNS = [
  "theprint_default_image",
  "default_image_new",
  "/default-og",
  "/placeholder",
  "/no-image",
  "/logo-og",
];

function isDefaultOgImage(url: string): boolean {
  return DEFAULT_OG_IMAGE_PATTERNS.some(p => url.includes(p));
}

// Try fetching the featured image for a WordPress article via WP-JSON.
// Avoids hitting the full article HTML page (which gets rate-limited).
async function fetchWpFeaturedImage(articleUrl: string): Promise<string | null> {
  let parsed: URL;
  try { parsed = new URL(articleUrl); } catch { return null; }
  const host = parsed.hostname.replace(/^www\./, "");
  if (!WP_JSON_HOSTS.has(host)) return null;
  const segments = parsed.pathname.split("/").filter(Boolean);
  const slug = segments[segments.length - 1];
  if (!slug) return null;
  const apiUrl = `${parsed.origin}/wp-json/wp/v2/posts?slug=${encodeURIComponent(slug)}&_embed&_fields=_embedded`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3_000);
  try {
    const res = await fetch(apiUrl, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        Accept: "application/json",
      },
    });
    if (!res.ok) return null;
    const data = await res.json() as Array<{ _embedded?: { "wp:featuredmedia"?: Array<{ source_url?: string }> } }>;
    if (!Array.isArray(data) || data.length === 0) return null;
    const img = data[0]?._embedded?.["wp:featuredmedia"]?.[0]?.source_url;
    return img ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Detect WordPress thumbnail-sized image URLs (e.g. -150x150.jpg, -300x169.jpg).
// These are auto-generated resized variants — we want the full featured image instead.
function isWpThumbnailUrl(url: string): boolean {
  return /\-\d{2,4}x\d{2,4}\.(jpg|jpeg|png|webp)(\?.*)?$/i.test(url);
}

function needsImageEnrichment(a: NewsDataArticle): boolean {
  if (!a.link) return false;
  if (!a.image_url) return true;
  // For TechCrunch (WP-JSON hosts), replace thumbnail-sized RSS images with the
  // full-resolution featured image from the WordPress API.
  try {
    const host = new URL(a.link).hostname.replace(/^www\./, "");
    if (WP_JSON_HOSTS.has(host) && isWpThumbnailUrl(a.image_url)) return true;
  } catch { /* ignore */ }
  return false;
}

async function enrichMissingImages(articles: NewsDataArticle[]): Promise<void> {
  const needs = articles.filter(needsImageEnrichment);
  if (needs.length === 0) return;
  const results = await Promise.allSettled(needs.map(async a => {
    // For WordPress sites, use WP-JSON to fetch the featured image — avoids
    // rate-limiting from bulk page scraping and gives full-resolution images.
    const wpImg = await fetchWpFeaturedImage(a.link!);
    if (wpImg) return wpImg;
    if (a.image_url) return a.image_url; // keep existing if WP-JSON fails
    const og = await getOgImageCached(a.link!);
    // Treat known placeholder/default OG images as null
    if (og && isDefaultOgImage(og)) return null;
    return og;
  }));
  results.forEach((res, idx) => {
    if (res.status === "fulfilled" && res.value) needs[idx]!.image_url = res.value;
  });
}

async function fetchIndianFeeds(topic: string): Promise<NewsDataArticle[]> {
  // Use per-category source lists so each tab only pulls from relevant outlets.
  // Cross-category pooling caused market/world articles to bleed into India tab
  // via broad keywords like "india" or "government".
  const sources = sourcesForTopic(topic);
  const results = await Promise.allSettled(
    sources.map(s => fetchOneRssFeed(s, topic)),
  );
  const articles: NewsDataArticle[] = [];
  for (const r of results) {
    if (r.status === "fulfilled") articles.push(...r.value);
  }
  const filtered = articles
    .filter(a => !isSportsOrEntertainment(a))
    .filter(a => matchesTopic(a, topic));

  filtered.sort((a, b) => {
    const ta = a.pubDate ? Date.parse(a.pubDate) : 0;
    const tb = b.pubDate ? Date.parse(b.pubDate) : 0;
    return tb - ta;
  });
  await enrichMissingImages(filtered);
  return filtered;
}


const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  cdataPropName: "__cdata",
  trimValues: true,
});

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function pickText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj["__cdata"] === "string") return obj["__cdata"] as string;
    if (typeof obj["#text"] === "string") return obj["#text"] as string;
  }
  return "";
}

function decodeEntities(s: string): string {
  if (!s) return "";
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/gi, "'")
    .replace(/&#8216;/g, "\u2018")
    .replace(/&#8217;/g, "\u2019")
    .replace(/&#8220;/g, "\u201C")
    .replace(/&#8221;/g, "\u201D")
    .replace(/&#8211;/g, "\u2013")
    .replace(/&#8212;/g, "\u2014")
    .replace(/&#8230;/g, "\u2026")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) =>
      String.fromCodePoint(parseInt(h, 16)),
    )
    .replace(/&#(\d+);/g, (_, n: string) =>
      String.fromCodePoint(parseInt(n, 10)),
    );
}

function stripHtml(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function extractFirstImage(html: string): string | null {
  // Try src first (skip data: URIs)
  const srcMatch = /<img[^>]+src=["']([^"']+)["']/i.exec(html);
  if (srcMatch?.[1] && !srcMatch[1].startsWith('data:')) return srcMatch[1];
  // Lazy-load attributes (WordPress, TechCrunch, others)
  for (const attr of ['data-lazy-src', 'data-src', 'data-original', 'data-hi-res-src']) {
    const m = new RegExp(`<img[^>]+${attr}=["']([^"']+)["']`, 'i').exec(html);
    if (m?.[1] && !m[1].startsWith('data:')) return m[1];
  }
  // First URL in srcset
  const srcsetMatch = /<img[^>]+srcset=["']([^\s,"']+)/i.exec(html);
  if (srcsetMatch?.[1]) return srcsetMatch[1];
  return null;
}

function extractOgImage(html: string): string | null {
  const patterns = [
    /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
    /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) return m[1];
  }
  return null;
}

// First ~96 KB of a page, up to </head>: enough for its meta tags.
async function fetchPageHead(url: string): Promise<string | null> {
  if (!url) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Cache-Control": "no-cache",
      },
    });
    if (!res.ok) return null;
    const reader = res.body?.getReader();
    if (!reader) return null;
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    let bytes = 0;
    while (bytes < 96_000) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      buf += decoder.decode(value, { stream: true });
      if (/<\/head>/i.test(buf)) break;
    }
    try {
      await reader.cancel();
    } catch {}
    return buf;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOgImage(url: string): Promise<string | null> {
  const head = await fetchPageHead(url);
  return head ? extractOgImage(head) : null;
}

// The publisher's own one-line description of the story.
function extractOgDescription(html: string): string | null {
  const patterns = [
    /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i,
    /<meta[^>]+name=["']twitter:description["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:description["']/i,
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) return m[1];
  }
  return null;
}

function parseRssFeed(
  xml: string,
  source: RssSource,
  category = "technology",
): NewsDataArticle[] {
  const parsed = xmlParser.parse(xml) as Record<string, unknown>;

  // RSS 2.0
  const rss = parsed["rss"] as { channel?: Record<string, unknown> } | undefined;
  if (rss?.channel) {
    const channelBuildDate = pickText(rss.channel["lastBuildDate"]);
    const items = asArray(rss.channel["item"] as unknown);
    return items.map((raw) => {
      const item = raw as Record<string, unknown>;
      const title = decodeEntities(pickText(item["title"]));
      const rawLink = pickText(item["link"]);
      const link = canonicalizeUrl(rawLink);
      const pubDate = pickText(item["pubDate"]);
      const guid = pickText(item["guid"]);
      const descRaw = pickText(item["description"]);
      const contentRaw = pickText(item["content:encoded"]) || descRaw;

      let imageUrl: string | null = null;
      const enclosure = item["enclosure"] as
        | { "@_url"?: string; "@_type"?: string }
        | undefined;
      if (enclosure?.["@_url"]) {
        const encType = enclosure["@_type"] ?? "";
        if (!encType || encType.startsWith("image")) {
          imageUrl = enclosure["@_url"];
        }
      }
      const mediaContent = item["media:content"] as
        | { "@_url"?: string; "@_medium"?: string }
        | { "@_url"?: string; "@_medium"?: string }[]
        | undefined;
      if (!imageUrl) {
        const mc = Array.isArray(mediaContent) ? mediaContent[0] : mediaContent;
        if (mc?.["@_url"]) imageUrl = mc["@_url"];
      }
      // media:group → media:content (used by YouTube, NDTV, others)
      const mediaGroup = item["media:group"] as Record<string, unknown> | undefined;
      if (!imageUrl && mediaGroup) {
        const gc = mediaGroup["media:content"] as { "@_url"?: string } | { "@_url"?: string }[] | undefined;
        const gItem = Array.isArray(gc) ? gc[0] : gc;
        if (gItem?.["@_url"]) imageUrl = gItem["@_url"];
        if (!imageUrl) {
          const gt = mediaGroup["media:thumbnail"] as { "@_url"?: string } | undefined;
          if (gt?.["@_url"]) imageUrl = gt["@_url"];
        }
      }
      const mediaThumbnail = item["media:thumbnail"] as
        | { "@_url"?: string }
        | { "@_url"?: string }[]
        | undefined;
      if (!imageUrl) {
        const t = Array.isArray(mediaThumbnail) ? mediaThumbnail[0] : mediaThumbnail;
        if (t?.["@_url"]) imageUrl = t["@_url"];
      }
      if (!imageUrl) imageUrl = extractFirstImage(contentRaw);

      // Wire-syndicated items (PTI via India Today, etc.) commonly ship an
      // empty <description> with the real text only in <content:encoded>.
      // contentRaw already falls back to descRaw when content:encoded is
      // missing — description needs the same fallback in reverse, otherwise
      // an empty descRaw locks the summary to "" (not undefined, so the
      // `rep.description ?? rep.content` fallback chain downstream never
      // kicks in) and it ultimately surfaces as the headline repeated as
      // its own "summary".
      const description = stripHtml(descRaw || contentRaw).slice(0, 600);
      const content = stripHtml(contentRaw).slice(0, 2000);

      // Use GUID as stable article ID when it looks like a real identifier.
      // Many publishers (TOI, The Hindu) use numeric or URL GUIDs that are
      // more stable than the link, which can carry tracking params.
      const stableId = (guid && guid.length > 0 && guid !== rawLink)
        ? guid
        : (link || title);

      // Normalise date — some Indian sources emit IST without offset; treat as-is
      // Fall back to date embedded in URL slug (YYYYMMDDHHMMSS) then channel lastBuildDate.
      let pubDateIso: string | undefined;
      if (pubDate) {
        try { pubDateIso = new Date(pubDate).toISOString(); } catch { /* skip */ }
      }
      if (!pubDateIso && link) {
        const m = link.match(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/);
        if (m) {
          try {
            pubDateIso = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+05:30`).toISOString();
          } catch { /* skip */ }
        }
      }
      if (!pubDateIso && channelBuildDate) {
        try { pubDateIso = new Date(channelBuildDate).toISOString(); } catch { /* skip */ }
      }

      return {
        article_id: `${source.id}-${stableId}`,
        title,
        description,
        content,
        link,
        source_id: source.id,
        source_name: source.name,
        source_url: source.url,
        pubDate: pubDateIso,
        image_url: imageUrl,
        category: [category],
        tags: asArray(item["category"] as unknown).map((c) => pickText(c) || String((c as Record<string, unknown>)?.["@_term"] ?? "")).filter(Boolean),
      };
    });
  }

  // Atom (The Verge)
  const feed = parsed["feed"] as Record<string, unknown> | undefined;
  if (feed) {
    const entries = asArray(feed["entry"] as unknown);
    return entries.map((raw) => {
      const entry = raw as Record<string, unknown>;
      const title = decodeEntities(pickText(entry["title"]));
      const linkAttr = entry["link"] as
        | { "@_href"?: string }
        | { "@_href"?: string }[]
        | undefined;
      let link = "";
      if (Array.isArray(linkAttr)) {
        link = canonicalizeUrl(linkAttr.find((l) => l["@_href"])?.["@_href"] ?? "");
      } else if (linkAttr?.["@_href"]) {
        link = canonicalizeUrl(linkAttr["@_href"]);
      }
      const published =
        pickText(entry["published"]) || pickText(entry["updated"]);
      const summaryRaw = pickText(entry["summary"]);
      const contentRaw = pickText(entry["content"]) || summaryRaw;
      const imageUrl = extractFirstImage(contentRaw) ?? extractFirstImage(summaryRaw);
      // Same fallback as the RSS 2.0 branch above — an empty <summary> with
      // real text only in <content> must not lock description to "".
      const description = stripHtml(summaryRaw || contentRaw).slice(0, 600);
      const content = stripHtml(contentRaw).slice(0, 2000);

      return {
        article_id: `${source.id}-${link || title}`,
        title,
        description,
        content,
        link,
        source_id: source.id,
        source_name: source.name,
        source_url: source.url,
        pubDate: published ? new Date(published).toISOString() : undefined,
        image_url: imageUrl,
        category: ["technology"],
        tags: asArray(entry["category"] as unknown).map((c) => String((c as Record<string, unknown>)?.["@_term"] ?? (c as Record<string, unknown>)?.["@_label"] ?? pickText(c))).filter(Boolean),
      };
    });
  }

  return [];
}

// RSS UAs to try, in order. The custom UA is a courteous self-identification
// for well-behaved feed readers; a couple of publishers (TechCrunch's WAF has
// been observed intermittently, e.g. during morning-IST/overnight-US hours)
// block it without blocking a standard browser or search-crawler UA. Article
// HTML fetches already retry with Googlebot for the same reason — RSS fetches
// previously had no retry at all, so one transient block silently dropped
// that publisher from the whole feed build with no recovery until the next
// poll happened to succeed.
// 2 attempts, same shape as the article-HTML retry (FETCH_USER_AGENTS) — a
// shorter per-attempt timeout keeps the worst case (both attempts fail)
// bounded at ~16s instead of stacking the full 12s timeout twice.
const RSS_FETCH_USER_AGENTS = [
  "Mozilla/5.0 (compatible; ParticleNews/1.0; +https://example.com)",
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
];

async function fetchOneRssFeedAttempt(source: RssSource, ua: string): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8_000);
  try {
    const res = await fetch(source.url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": ua,
        Accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8",
      },
    });
    if (!res.ok) {
      throw new Error(`${source.name} ${res.status}`);
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOneRssFeed(source: RssSource, category = "technology"): Promise<NewsDataArticle[]> {
  let lastErr: unknown;
  for (let i = 0; i < RSS_FETCH_USER_AGENTS.length; i++) {
    try {
      const xml = await fetchOneRssFeedAttempt(source, RSS_FETCH_USER_AGENTS[i]!);
      return parseRssFeed(xml, source, category);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`${source.name} feed fetch failed`);
}

async function fetchCategoryRss(
  sources: RssSource[],
  category: string,
): Promise<NewsDataArticle[]> {
  const results = await Promise.allSettled(
    sources.map((s) => fetchOneRssFeed(s, category)),
  );
  const articles: NewsDataArticle[] = [];
  for (const r of results) {
    if (r.status === "fulfilled") articles.push(...r.value);
  }
  articles.sort((a, b) => {
    const ta = a.pubDate ? Date.parse(a.pubDate) : 0;
    const tb = b.pubDate ? Date.parse(b.pubDate) : 0;
    return tb - ta;
  });
  return articles;
}

const ogImageCache = new Map<string, { url: string | null; ts: number }>();
const OG_CACHE_TTL_MS = 90 * 60 * 1000;
const OG_NULL_CACHE_TTL_MS = 5 * 60 * 1000; // retry failed lookups after 5 min
const OG_CACHE_MAX_ENTRIES = 2000;

async function getOgImageCached(articleUrl: string): Promise<string | null> {
  const cached = ogImageCache.get(articleUrl);
  if (cached) {
    const ttl = cached.url ? OG_CACHE_TTL_MS : OG_NULL_CACHE_TTL_MS;
    if (Date.now() - cached.ts < ttl) return cached.url;
  }
  // fetchOgImage's result is a slice of the ~96 KB page head it read; copy it
  // so the cache entry doesn't pin that buffer.
  const url = detachStrings(await fetchOgImage(articleUrl));
  ogImageCache.set(articleUrl, { url, ts: Date.now() });
  return url;
}

const PREFERRED_SOURCES = new Set(["techcrunch", "theverge"]);
const SIXTY_HOURS_MS = 60 * 60 * 60 * 1000;
const FORTY_HOURS_MS = SIXTY_HOURS_MS; // alias kept for tech feed usage

async function fetchTechRss(): Promise<NewsDataArticle[]> {
  const results = await Promise.allSettled(
    TECH_RSS_SOURCES.map((s) => fetchOneRssFeed(s)),
  );
  const articles: NewsDataArticle[] = [];
  for (const r of results) {
    if (r.status === "fulfilled") articles.push(...r.value);
  }

  // Sort: preferred sources first, then newest first within each tier
  articles.sort((a, b) => {
    const ta = a.pubDate ? Date.parse(a.pubDate) : 0;
    const tb = b.pubDate ? Date.parse(b.pubDate) : 0;
    const prefA = PREFERRED_SOURCES.has(a.source_id ?? "") ? 1 : 0;
    const prefB = PREFERRED_SOURCES.has(b.source_id ?? "") ? 1 : 0;
    if (prefB !== prefA) return prefB - prefA;
    return tb - ta;
  });

  // Hard-filter: remove sports/entertainment/gadget-deal noise (matches breaking
  // and indian-feeds paths). Without this Tech leaked phone-discount, Steam
  // Frame promos, celebrity items into the feed.
  const filtered = articles
    .filter(a => !isSportsOrEntertainment(a))
    .filter(a => !isTechNoise(a));
  const top = filtered.slice(0, 500); // tech pool ceiling

  await enrichMissingImages(top);
  return top;
}

async function fetchNewsData(topic: string): Promise<NewsDataArticle[]> {
  const apiKey = process.env["NEWSDATA_API_KEY"];
  if (!apiKey) throw new Error("NEWSDATA_API_KEY missing");

  const category = TOPIC_CATEGORY[topic] ?? "top";
  const url = new URL("https://newsdata.io/api/1/latest");
  url.searchParams.set("apikey", apiKey);
  url.searchParams.set("language", "en");
  url.searchParams.set("category", category);
  url.searchParams.set("size", "10");
  url.searchParams.set("removeduplicate", "1");

  const res = await fetch(url.toString());
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`NewsData ${res.status}: ${body.slice(0, 200)}`);
  }
  const json = (await res.json()) as { results?: NewsDataArticle[] };
  return json.results ?? [];
}

type ClusterResult = {
  clusters: {
    headline: string;
    category: string;
    article_indexes: number[];
    fiveWs: string[];
    eli5: string;
    keyHighlights: string;
    source_types: ("mainstream" | "tech" | "niche")[];
  }[];
};

// ----- Deterministic clustering (zero AI cost) -----
// Groups articles by title similarity (Jaccard on word tokens) and same-domain
// proximity. No external API calls, runs in <1ms per article.
const STOPWORDS = new Set([
  "a","an","the","is","are","was","were","be","been","being","have","has",
  "had","do","does","did","will","would","could","should","may","might",
  "shall","to","of","in","for","on","with","as","at","by","from","that",
  "this","it","its","and","or","but","not","no","if","so","up","out","about",
  "into","over","after","new","says","said","us","can","now","more","how",
  "than","its","their","they","we","he","she","his","her","our","your",
  // News-specific false-connector words that cause unrelated articles to merge
  "live","update","updates","latest","breaking","report","reports","watch",
  "today","top","key","big","full","first","last","amid","here",
  "what","why","when","where","who","video","read","know","just","get",
  "make","take","come","give","back","time","year","week","day","month","major",
]);

function titleTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  );
}

// Return the article from `group` whose headline has the highest average
// token overlap with all other members — the "centroid" representative.
// Falls back to index 0 if group has only one member.
function clusterRepresentative<T extends { title?: string | null }>(group: T[]): T {
  if (group.length <= 1) return group[0]!;
  const sets = group.map((a) => titleTokens(a.title ?? ""));
  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < group.length; i++) {
    let total = 0;
    for (let j = 0; j < group.length; j++) {
      if (i === j) continue;
      total += overlapCoefficient(sets[i]!, sets[j]!);
    }
    const avg = total / (group.length - 1);
    if (avg > bestScore) { bestScore = avg; bestIdx = i; }
  }
  return group[bestIdx]!;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const t of a) {
    if (b.has(t)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// What fraction of the smaller headline's tokens appear in the larger one.
// Better than Jaccard for same-story detection across headlines of different lengths.
function overlapCoefficient(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const t of a) {
    if (b.has(t)) intersection++;
  }
  return intersection / Math.min(a.size, b.size);
}

function articleDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const TRACKING_PARAMS = new Set([
  "utm_source","utm_medium","utm_campaign","utm_term","utm_content","utm_id",
  "fbclid","gclid","gbraid","wbraid","ref","source","_r","cid",
  "mc_cid","mc_eid","ncid","s","sr","via","icid","cms","outputType",
]);

function canonicalizeUrl(url: string): string {
  if (!url) return url;
  try {
    const u = new URL(url);
    for (const p of TRACKING_PARAMS) u.searchParams.delete(p);
    u.hash = "";
    return u.href;
  } catch {
    return url;
  }
}

function titleNamedEntities(title: string): Set<string> {
  const entities = new Set<string>();
  const words = title.split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!.replace(/[^a-zA-Z]/g, "");
    // ALL-CAPS acronym (e.g. BJP, NASA, IPL)
    if (/^[A-Z]{2,}$/.test(w) && w.length > 2) {
      entities.add(w.toLowerCase());
    }
    // Two consecutive Title-Case words = named entity
    if (i < words.length - 1) {
      const w2 = words[i + 1]!.replace(/[^a-zA-Z]/g, "");
      if (
        w.length > 1 && w2.length > 1 &&
        /^[A-Z]/.test(w) && /^[A-Z]/.test(w2)
      ) {
        entities.add((w + " " + w2).toLowerCase());
      }
    }
  }
  return entities;
}

// Country names that, if different between two headlines, signal different stories.
const COUNTRY_TOKENS = new Set([
  "australia","australian","canada","canadian","india","indian","china","chinese",
  "russia","russian","ukraine","ukrainian","usa","us","american","america","uk","britain","british",
  "france","french","germany","german","japan","japanese","brazil","brazilians","pakistan","iran",
  "israel","israeli","iran","iranian","turkey","turkish","mexico","south korea","north korea",
  "italy","italian","spain","spanish","sweden","swedish","indonesia","saudi","nigeria",
  "south africa","netherlands","dutch","new zealand","singapore","thailand","argentina",
]);

function headlineCountry(tokens: Set<string>): string | null {
  for (const t of tokens) {
    if (COUNTRY_TOKENS.has(t)) return t;
  }
  return null;
}

// Cluster articles by title similarity and same-domain proximity.
// Returns a ClusterResult matching the same shape buildStoryCards expects.
function deterministicCluster(articles: NewsDataArticle[]): ClusterResult {
  const tokenSets = articles.map((a) => titleTokens(a.title ?? ""));
  const entitySets = articles.map((a) => titleNamedEntities(a.title ?? ""));
  const assigned = new Array<number>(articles.length).fill(-1);
  const clusters: ClusterResult["clusters"] = [];

  for (let i = 0; i < articles.length; i++) {
    if (assigned[i] !== -1) continue;
    const clusterIdx = clusters.length;
    assigned[i] = clusterIdx;
    const members: number[] = [i];

    for (let j = i + 1; j < articles.length; j++) {
      if (assigned[j] !== -1) continue;
      if (members.length >= 8) break;
      // Never cluster same domain/publisher.
      const domA = articleDomain(articles[i]!.link ?? "");
      const domB = articleDomain(articles[j]!.link ?? "");
      if (domA && domA === domB) continue;
      const overlap = overlapCoefficient(tokenSets[i]!, tokenSets[j]!);
      // Force-cluster if 2+ shared named entities (e.g. "Narendra Modi", "Supreme Court")
      let sharedEntities = 0;
      for (const e of entitySets[i]!) {
        if (entitySets[j]!.has(e)) sharedEntities++;
      }
      // Block clustering if articles mention different countries — same topic in
      // different countries (e.g. "Australia bans social media" vs "Canada bans
      // social media") are different stories even if token overlap is high.
      const countryI = headlineCountry(tokenSets[i]!);
      const countryJ = headlineCountry(tokenSets[j]!);
      if (countryI && countryJ && countryI !== countryJ) continue;
      if (overlap >= 0.35 || sharedEntities >= 2) {
        assigned[j] = clusterIdx;
        members.push(j);
      }
    }

    const repArticle = clusterRepresentative(members.map((idx) => articles[idx]!));
    const desc = stripHtml(
      (repArticle.description || repArticle.content || repArticle.title || "").trim(),
    );
    const summary = naiveParagraph(desc);

    clusters.push({
      headline: repArticle.title ?? "Untitled",
      category: pickCategory(rep),
      article_indexes: members,
      fiveWs: naiveFiveWs(desc),
      eli5: summary,
      keyHighlights: summary,
      source_types: members.map((idx) =>
        classifySource(articles[idx]!.link ?? "", articles[idx]!.source_name ?? ""),
      ),
    });
  }

  // eslint-disable-next-line no-console
  console.log(
    `[clustering] deterministic: ${articles.length} articles → ${clusters.length} clusters`,
  );
  return { clusters };
}

// ── Mixed-feed pipeline ───────────────────────────────────────────────────────

// Topic title for a cluster: words appearing in 2+ headlines → shared theme.
function feedClusterLabel(articles: NewsDataArticle[]): string {
  const freq: Record<string, number> = {};
  for (const a of articles) {
    const seen = new Set<string>();
    for (const t of titleTokens(a.title ?? "")) {
      if (!seen.has(t)) { seen.add(t); freq[t] = (freq[t] ?? 0) + 1; }
    }
  }
  // Prefer words shared across 2+ articles, take up to 4 to ensure label is
  // always at least 2 words (single-word labels fall back to rep title tokens).
  const shared = Object.entries(freq)
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([w]) => w.charAt(0).toUpperCase() + w.slice(1));
  if (shared.length >= 2) return shared.join(" ");
  // Fallback: take first 4 meaningful tokens from representative article title
  const rep = Array.from(titleTokens(articles[0]?.title ?? "")).slice(0, 4);
  const repLabel = rep.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  return repLabel || "News Update";
}

// Turn a headline into a SHORT cluster title (~6-10 words). Strips the
// " - Source" suffix, drops the ": subtitle" / "; aside" / "— aside" tail, then
// trims to ~10 words (preferring a comma break) so a cluster card shows a tight
// label, never a 4-line hero headline. Used for both the AI label and the
// fallback article headline.
function cleanClusterHeadline(raw: string): string {
  let t = stripUrlJunk((raw ?? "").trim()).replace(/\s+[|–—-]\s+[^|–—-]+$/, "").trim();
  // Strip article-specific date stamps ("June 2026", "May 29", "2026", "Q1 FY26",
  // "Day 0/Day 3" subscription counters) so cluster topics don't look like a
  // single article's headline.
  t = t
    .replace(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?\b/gi, "")
    .replace(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+\d{4}\b/gi, "")
    .replace(/\b(?:Day|Q[1-4])\s*\d{1,2}\b/gi, "")
    .replace(/\b(?:FY|fy)\s?\d{2,4}\b/g, "")
    .replace(/\b(?:19|20)\d{2}\b/g, "")
    // Tidy orphaned punctuation left by date removal ("RBI policy : How..." → "RBI policy: How...")
    .replace(/\s+([:;,–—-])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  // Drop a trailing subtitle/elaboration clause; keep the lead clause if substantial.
  const lead = t.split(/\s*[:;–—]\s+/)[0]!.trim();
  if (lead.split(/\s+/).length >= 3) t = lead;
  // Cluster titles want a tight 5-6 word topic label, not a full headline.
  // Cut at the first natural break (preposition/connective), else hard-cap at 6 words.
  const words = t.split(/\s+/);
  if (words.length > 6) {
    const BREAK = new Set([
      "to","of","for","as","after","amid","while","with","but","over","despite","following","since","because","that","by","in","on","at","from","into","says","said","approves","approved","plans","plan","launches","launched","announces","announced","unveils","reveals","reports","reported","files","filed","raises","raised","secures","secured","aims","seeks","wants",
    ]);
    let cut = 6;
    for (let i = 4; i <= Math.min(words.length - 1, 6); i++) {
      const w = words[i]!.toLowerCase().replace(/[^a-z]/g, "");
      if (BREAK.has(w)) { cut = i; break; }
    }
    t = words.slice(0, cut).join(" ");
  }
  // Tidy trailing punctuation and dangling prepositions/conjunctions.
  t = t.replace(/[\s,:;–—-]+$/, "").replace(/\s+(for|and|to|of|the|a|an|in|on|with|as|its|that|by)$/i, "").trim();
  return t.split(/\s+/).length >= 3 ? t : "";
}

// Union-Find clustering: articles sharing 2+ non-stopword title tokens are
// grouped. Returns array of groups (each is an array of article indices).
// Same-domain articles never merge. Groups are capped at 8 members.
function clusterForMixedFeed(articles: NewsDataArticle[]): number[][] {
  const tokenSets = articles.map(a => titleTokens(a.title ?? ""));
  const n = articles.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const rank = new Array<number>(n).fill(0);
  function find(x: number): number {
    if (parent[x] !== x) parent[x] = find(parent[x]!);
    return parent[x]!;
  }
  function unite(x: number, y: number) {
    const [px, py] = [find(x), find(y)];
    if (px === py) return;
    if (rank[px]! < rank[py]!) parent[px] = py;
    else if (rank[px]! > rank[py]!) parent[py] = px;
    else { parent[py] = px; rank[px]!++; }
  }
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const domA = articleDomain(articles[i]!.link ?? "");
      const domB = articleDomain(articles[j]!.link ?? "");
      if (domA && domB && domA === domB) continue;
      let shared = 0;
      for (const t of tokenSets[i]!) if (tokenSets[j]!.has(t)) shared++;
      if (shared >= 3) unite(i, j);
    }
  }
  const compMap = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!compMap.has(root)) compMap.set(root, []);
    compMap.get(root)!.push(i);
  }
  return Array.from(compMap.values()).map(g => g.slice(0, 6));
}

// ── AI (semantic) clustering — groups same-event stories across outlets ──────
// Lexical clustering above misses cross-outlet coverage (different wording), so
// most clusters end up single-source. This groups by MEANING via Groq. To avoid
// the token-drain that got it rolled back before, it is THROTTLED per topic:
// Groq is called at most once per topic per TTL; between calls the last grouping
// is reused, remapped onto the current articles by article-id (new articles =
// their own singleton). Runs on the cheap 8B model's own budget; on any error
// it reuses the last grouping or falls back to lexical clustering.
const AI_CLUSTER_TTL_MS = 90 * 60 * 1000;
const aiTopicClusterCache = new Map<string, { at: number; idToCluster: Map<string, number> }>();
function clusterArticleKey(a: NewsDataArticle): string {
  return ((a.link ? canonicalizeUrl(a.link) : "") || a.title || "").slice(0, 160);
}
function groupsFromAssignment(articles: NewsDataArticle[], idToCluster: Map<string, number>): number[][] {
  const clusterToIdx = new Map<number, number[]>();
  const unknownIdx: number[] = [];
  articles.forEach((a, idx) => {
    const c = idToCluster.get(clusterArticleKey(a));
    if (c === undefined) { unknownIdx.push(idx); return; }
    const arr = clusterToIdx.get(c) ?? [];
    arr.push(idx);
    clusterToIdx.set(c, arr);
  });
  // Re-validate coherence on the CURRENT articles. A cached cluster id may have
  // grouped stories via a bridging article that has since aged out, leaving
  // unrelated members (e.g. a Delhi fire story stuck in a Trump/Iran cluster).
  // Re-split each cached cluster so only members still connected by >=2 shared
  // title tokens stay together. This is the precision guard that catches the
  // stale-chain over-merges the cache can't see.
  const groups: number[][] = [];
  for (const g of clusterToIdx.values()) {
    if (g.length <= 1) { groups.push(g); continue; }
    for (const sg of splitIncoherent(g, articles)) groups.push(sg.slice(0, 6));
  }
  // Fresh/unknown articles (arrived between AI runs): cluster them by TITLE only
  // (>=3 shared title tokens, different domains) — conservative, never chains
  // unrelated stories. Body-token clustering was tried and over-merged badly, so
  // we accept that a rare different-worded pair stays split.
  if (unknownIdx.length > 1) {
    const pool = unknownIdx.map((i) => articles[i]!);
    for (const lg of clusterForMixedFeed(pool)) {
      groups.push(lg.map((li) => unknownIdx[li]!).slice(0, 6));
    }
  } else if (unknownIdx.length === 1) {
    groups.push([unknownIdx[0]!]);
  }
  return groups;
}
// Coherence guard: the 8B model sometimes lumps unrelated stories into one
// group via a BRIDGE article (e.g. an "Iran war + Israel-Hezbollah" piece
// linking a US-politics story to a separate Israel-Lebanon ceasefire cluster).
// Old version used union-find: a single bridge collapsed everything into one
// component. New version: each member must have >=2 STRONG connections (≥2
// shared title tokens with ≥2 OTHER members of the group). Lone-bridge members
// and isolated outliers get split off as their own singletons — so distinct
// stories the AI accidentally chained stay separate.
function splitIncoherent(indices: number[], subset: NewsDataArticle[]): number[][] {
  const m = indices.length;
  if (m <= 1) return [indices];
  const toks = indices.map(i => titleTokens(subset[i]?.title ?? ""));
  // Build adjacency graph: edge i↔j iff they share >=3 title tokens.
  // Raised from 2 to prevent loosely-related articles (sharing only "iPhone"
  // or "Apple") from staying in the same cluster.
  const adj: number[][] = Array.from({ length: m }, () => []);
  for (let i = 0; i < m; i++) {
    for (let j = i + 1; j < m; j++) {
      let shared = 0;
      for (const t of toks[i]!) if (toks[j]!.has(t)) shared++;
      if (shared >= 3) { adj[i]!.push(j); adj[j]!.push(i); }
    }
  }
  // Require each member to have >=2 strong neighbours in groups of 4+,
  // >=1 in smaller groups.
  const minDeg = m >= 4 ? 2 : 1;
  const keep = (i: number) => adj[i]!.length >= minDeg;
  // Build groups: BFS connected components among kept members only. Members
  // that fail the degree threshold become singletons.
  const groups: number[][] = [];
  const visited = new Set<number>();
  for (let i = 0; i < m; i++) {
    if (visited.has(i)) continue;
    if (!keep(i)) { groups.push([indices[i]!]); visited.add(i); continue; }
    const comp: number[] = [];
    const stack = [i];
    while (stack.length) {
      const x = stack.pop()!;
      if (visited.has(x)) continue;
      visited.add(x); comp.push(x);
      for (const y of adj[x]!) if (!visited.has(y) && keep(y)) stack.push(y);
    }
    groups.push(comp.map((c) => indices[c]!));
  }
  return groups;
}
async function aiClusterGroups(articles: NewsDataArticle[], topic: string): Promise<number[][]> {
  const n = articles.length;
  if (n === 0) return [];
  const cached = aiTopicClusterCache.get(topic);
  if (cached && Date.now() - cached.at < AI_CLUSTER_TTL_MS) {
    return groupsFromAssignment(articles, cached.idToCluster);
  }
  const MAX = 40; // cap prompt size; extras become singletons
  const subset = articles.slice(0, MAX);
  try {
    const lines = subset
      .map((a, i) => {
        const sum = (a.description ?? "").replace(/\s+/g, " ").slice(0, 140);
        return `${i}: ${a.title ?? ""}${sum ? ` | ${sum}` : ""}`;
      })
      .join("\n");
    const prompt = `You are a senior news editor. Group these stories by SAME UNDERLYING EVENT / same ongoing situation involving the same primary entity. A shared broad theme (e.g. "tech", "politics") is NOT enough — it must be the same specific event, even if the outlets word the headline differently.

${lines}

Rules:
- Each index appears in exactly ONE group.
- Group together coverage of the SAME event from different outlets; unrelated stories are their own single-item group.
- CRITICAL: The same type of event happening in DIFFERENT countries = DIFFERENT stories. E.g. "Australia bans social media for kids" and "Canada proposes social media ban for kids" are TWO separate stories — do NOT group them together just because the topic is similar.
- Return JSON ONLY, no prose:
{"groups":[{"indices":[0,3]},{"indices":[1]},{"indices":[2,5,7]}]}`;
    const text = await callBulk(prompt, 700, { model: GROQ_MODEL_FAST, task: "cluster-indices" });
    const parsed = JSON.parse(text.replace(/```json|```/g, "").trim()) as { groups?: { indices?: number[] }[] };
    if (!Array.isArray(parsed?.groups) || parsed.groups.length === 0) throw new Error("empty AI groups");
    const idToCluster = new Map<string, number>();
    const seen = new Set<number>();
    let cid = 0;
    for (const g of parsed.groups) {
      const idxs = (g.indices ?? []).filter((i) => Number.isInteger(i) && i >= 0 && i < subset.length && !seen.has(i));
      for (const i of idxs) seen.add(i);
      if (!idxs.length) continue;
      // Split any over-grouped AI clusters into lexically-coherent subgroups.
      for (const sg of splitIncoherent(idxs, subset)) {
        for (const i of sg.slice(0, 6)) idToCluster.set(clusterArticleKey(subset[i]!), cid);
        cid++;
      }
    }
    for (let i = 0; i < subset.length; i++) if (!seen.has(i)) idToCluster.set(clusterArticleKey(subset[i]!), cid++);
    aiTopicClusterCache.set(topic, { at: Date.now(), idToCluster });
    return groupsFromAssignment(articles, idToCluster);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error(`AI clustering failed for ${topic}:`, e instanceof Error ? e.message : e);
    if (cached) return groupsFromAssignment(articles, cached.idToCluster);
    return clusterForMixedFeed(articles);
  }
}

// ── Cached AI feed enrichment (on the GROQ_MODEL_ENRICH model) ───────────────
// Makes the feed feel AI-curated WITHOUT AI clustering (which is algorithmic /
// free). For each CLUSTER: a meaningful Title-Case headline + a 25-word summary
// (one combined call). For each ARTICLE: a 25-word summary. All generated lazily
// and cached per signature so each runs ~once, NOT every cron poll. A shared
// 15-min back-off on any rate-limit/error stops it hammering or draining Groq;
// when it backs off the feed just falls back to the non-AI text.
const ENRICH_TTL_MS = 24 * 60 * 60 * 1000;
let enrichPausedUntil = 0;          // cluster-enrich backoff (70B)
let articleSummaryPausedUntil = 0;  // per-card summary backoff (8B) — kept SEPARATE so
                                    // article-summary rate-limits never pause cluster enrichment
function clampWords25(text: string): string {
  const w = (text || "").trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
  return w.length <= 25 ? w.join(" ") : w.slice(0, 25).join(" ") + "…";
}

// — Cluster: label + 25-word summary —
const clusterEnrichCache = new Map<string, { label: string; summary: string; at: number }>();
const clusterEnrichInflight = new Set<string>();
// Secondary index: article URL → signature that has a cached label. A cluster's
// signature churns whenever a new article joins (md5 of top-4 URLs), which used
// to throw away the AI label and fall back to the raw headline. Overlapping
// URLs = same story, so reuse the old label under the new signature.
const clusterEnrichUrlIndex = new Map<string, string>();
function clusterSignature(ga: NewsDataArticle[]): string {
  const key = ga.slice(0, 4).map((a) => (a.link ? canonicalizeUrl(a.link) : "") || a.title || "").sort().join("|");
  return createHash("md5").update(key).digest("hex");
}
function clusterUrls(ga: NewsDataArticle[]): string[] {
  return ga.slice(0, 4).map((a) => (a.link ? canonicalizeUrl(a.link) : "")).filter(Boolean);
}
// Cache lookup that survives signature churn: direct hit first, then via any
// member URL. A URL hit re-aliases the entry under the current signature.
function getClusterEnrichCached(ga: NewsDataArticle[]): { label: string; summary: string } | null {
  const sig = clusterSignature(ga);
  const c = clusterEnrichCache.get(sig);
  if (c && Date.now() - c.at < ENRICH_TTL_MS) return { label: c.label, summary: c.summary };
  for (const url of clusterUrls(ga)) {
    const oldSig = clusterEnrichUrlIndex.get(url);
    if (!oldSig) continue;
    const oc = clusterEnrichCache.get(oldSig);
    if (oc && Date.now() - oc.at < ENRICH_TTL_MS) {
      clusterEnrichCache.set(sig, oc);
      for (const u of clusterUrls(ga)) clusterEnrichUrlIndex.set(u, sig);
      return { label: oc.label, summary: oc.summary };
    }
  }
  return null;
}
async function generateClusterEnrichment(sig: string, ga: NewsDataArticle[], foreground = false): Promise<void> {
  try {
    const lines = ga.slice(0, 6).map((a) => `- ${a.title ?? ""}: ${stripHtml((a.description ?? "").slice(0, 140))}`).join("\n");
    const prompt = `These news articles all cover the SAME story. Return JSON ONLY (no markdown):
{"label":"EXACTLY 5-6 words, Title Case, naming the event — lead with the key entity then the action (e.g. \"Trump Iran War Powers Vote\", \"Apple Vision Pro Sales Drop\", \"Israel Lebanon Ceasefire Deal Signed\"). HARD RULE: count the words, must be 5 or 6. NOT a full sentence, NOT an article headline.","summary":"ONE neutral sentence, AT MOST 25 words, of what they collectively report — no source names"}

${lines}`;
    // Background path stays gated (4.5s serial) so stray fire-and-forget calls
    // never burst. Feed builds use foreground=true: clusterEnrichmentAwait's
    // 3-slot concurrency is the burst control there, and waiting 4.5s × N
    // clusters inside a build defeats the point of awaiting.
    const raw = (await callGroq(prompt, 160, { model: GROQ_MODEL_ENRICH, task: "cluster-enrich", background: !foreground })).replace(/```json|```/g, "").trim();
    const m = raw.match(/\{[\s\S]*\}/);
    const parsed = m ? (JSON.parse(m[0]) as { label?: string; summary?: string }) : {};
    const label = typeof parsed.label === "string" ? parsed.label.trim().slice(0, 110) : "";
    const summary = clampWords25(stripHtml(typeof parsed.summary === "string" ? parsed.summary : ""));
    if (label || summary) {
      clusterEnrichCache.set(sig, { label, summary, at: Date.now() });
      for (const u of clusterUrls(ga)) clusterEnrichUrlIndex.set(u, sig);
    }
  } catch {
    enrichPausedUntil = Date.now() + 60_000;
  } finally {
    clusterEnrichInflight.delete(sig);
  }
}
function clusterEnrichment(ga: NewsDataArticle[]): { label: string; summary: string } | null {
  const cached = getClusterEnrichCached(ga);
  if (cached) return cached;
  const sig = clusterSignature(ga);
  if (Date.now() > enrichPausedUntil && !clusterEnrichInflight.has(sig)) {
    clusterEnrichInflight.add(sig);
    void generateClusterEnrichment(sig, ga);
  }
  return null;
}

// Synchronous AWAIT variant — used during feed builds (cron poll path) so every
// cluster gets a real AI label before the feed is cached. 15s per-cluster cap;
// at most 3 in-flight at once to avoid a 429 burst. Falls back to the cleaned
// hero headline only if Groq paused/errored.
let enrichInflightCount = 0;
// Acquire pattern: the count check and increment happen in the same synchronous
// tick, so N concurrent awaiters can't all pass the check before anyone counts
// (the old check-then-increment-after-await let a Promise.all of 60 callers all
// see count=0 and go concurrent — a 429 storm on cold cache).
async function acquireEnrichSlot(): Promise<void> {
  for (;;) {
    if (enrichInflightCount < 3) { enrichInflightCount++; return; }
    await new Promise((r) => setTimeout(r, 120));
  }
}
async function clusterEnrichmentAwait(ga: NewsDataArticle[]): Promise<{ label: string; summary: string } | null> {
  const cached = getClusterEnrichCached(ga);
  if (cached) return cached;
  if (Date.now() <= enrichPausedUntil) return null;
  const sig = clusterSignature(ga);
  if (!clusterEnrichInflight.has(sig)) {
    clusterEnrichInflight.add(sig);
    await acquireEnrichSlot();
    // Release the slot when the Groq call actually settles — NOT when the 15s
    // race times out — so real in-flight concurrency stays ≤3 even when slow.
    const call = generateClusterEnrichment(sig, ga, true).finally(() => { enrichInflightCount--; });
    try {
      await Promise.race([call, new Promise<void>((res) => setTimeout(res, 15000))]);
    } catch { /* swallow — fall through to cache read */ }
  }
  const fresh = clusterEnrichCache.get(sig);
  return fresh ? { label: fresh.label, summary: fresh.summary } : null;
}

// — Article: 25-word summary (card-based; applied only to TOP feed cards) —
// Keyed by the card's source URL so it survives re-clustering. Only the top N
// ranked cards are ever asked (see buildMixedFeed) so 70b's budget isn't blown
// trying to summarise the full ~300-article feed.
const articleSummaryCache = new Map<string, { summary: string; at: number }>();
const articleSummaryInflight = new Set<string>();
function cardSignature(card: StoryCard): string {
  const url = card.sources?.[0]?.url ?? "";
  return createHash("md5").update((url ? canonicalizeUrl(url) : "") || card.headline || "").digest("hex");
}
async function generateCardSummary(sig: string, card: StoryCard): Promise<void> {
  try {
    const body = stripUrlJunk(stripHtml((card.summary ?? "").slice(0, 600)));
    // When there's no usable body (e.g. a Hacker News item that was only links),
    // ask the model to characterise the article from its headline instead.
    const prompt = body.length > 12
      ? `Summarise this news article in ONE neutral, informative sentence of AT MOST 25 words. No preamble, no markdown.\n\nHeadline: ${card.headline ?? ""}\n${body}\n\nSummary:`
      : `Write ONE neutral, informative sentence of AT MOST 25 words describing what this article is most likely about, based on its headline. No preamble, no markdown, no speculation beyond the headline.\n\nHeadline: ${card.headline ?? ""}\n\nSummary:`;
    let rawText: string;
    if (hasFastProvider()) {
      try {
        rawText = await callGroq(prompt, 80, { model: GROQ_MODEL_FAST, task: "article-summary-feed", background: true });
      } catch {
        rawText = await callGroq(prompt, 80, { model: GROQ_MODEL_FAST, task: "article-summary-feed", background: true });
      }
    } else {
      rawText = await callGroq(prompt, 80, { model: GROQ_MODEL_FAST, task: "article-summary-feed", background: true });
    }
    const text = rawText.trim().replace(/^summary:\s*/i, "");
    const summary = clampWords25(stripHtml(text));
    if (summary) articleSummaryCache.set(sig, { summary, at: Date.now() });
  } catch {
    articleSummaryPausedUntil = Date.now() + 60_000;
  } finally {
    articleSummaryInflight.delete(sig);
  }
}
function cardAiSummary(card: StoryCard): string | null {
  const sig = cardSignature(card);
  const c = articleSummaryCache.get(sig);
  if (c && Date.now() - c.at < ENRICH_TTL_MS) return c.summary;
  if (Date.now() > articleSummaryPausedUntil && !articleSummaryInflight.has(sig)) {
    articleSummaryInflight.add(sig);
    void generateCardSummary(sig, card);
  }
  return null;
}

// Score and order all groups into a mixed FeedItem[].
// Groups ≥ 3 become clusters; smaller groups produce standalone FeedArticle items.
// score = velocity * 0.4 + freshness * 0.35 + relevance * 0.25
// ── Theme collections — group DIFFERENT stories by company / hot theme ───────
// A second clustering TYPE (distinct from same-event clusters). For tech /
// business / markets, the many one-off singletons are grouped by the company or
// theme they're about (Apple, "AI Agents", "Earnings"…) so the feed has useful
// "what's happening with X" rails. Hybrid: keyword map first, then 8B for the
// keyword-missed leftovers. Cross-company themes are checked BEFORE companies so
// a theme (e.g. "AI Agents") wins over a single company when both match.
type ThemeRule = { name: string; re: RegExp };
const COMPANY_RULES: ThemeRule[] = [
  { name: "Apple",     re: /\b(apple|iphone|ipad|macbook|macos|\bios\b|siri|app store|airpods|vision pro|tim cook|cupertino)\b/i },
  { name: "Google",    re: /\b(google|alphabet|android|pixel|chrome|deepmind|gemini|gemma|waymo|sundar pichai)\b/i },
  { name: "Meta",      re: /\b(\bmeta\b|facebook|instagram|whatsapp|zuckerberg|threads|reality labs|oculus)\b/i },
  { name: "Microsoft", re: /\b(microsoft|windows \d|azure|copilot|\bxbox\b|satya nadella)\b/i },
  { name: "Nvidia",    re: /\b(nvidia|jensen huang|\bcuda\b|geforce|blackwell)\b/i },
  { name: "OpenAI",    re: /\b(openai|chatgpt|sam altman)\b/i },
  { name: "Amazon",    re: /\b(amazon|\baws\b|alexa|jeff bezos|prime video)\b/i },
  { name: "Tesla",     re: /\b(tesla|elon musk|cybertruck|full self-driving)\b/i },
  { name: "Samsung",   re: /\b(samsung|galaxy s\d|galaxy z|galaxy fold)\b/i },
  { name: "Anthropic", re: /\b(anthropic|\bclaude\b)\b/i },
  { name: "xAI",       re: /\b(\bxai\b|\bgrok\b)\b/i },
  { name: "Intel",     re: /\b(\bintel\b|core ultra|\bxeon\b)\b/i },
  { name: "AMD",       re: /\b(\bamd\b|ryzen|radeon|lisa su)\b/i },
  { name: "TSMC",      re: /\b(\btsmc\b|taiwan semiconductor)\b/i },
  { name: "Qualcomm",  re: /\b(qualcomm|snapdragon)\b/i },
  { name: "Netflix",   re: /\b(netflix)\b/i },
  { name: "Spotify",   re: /\b(spotify)\b/i },
  { name: "TikTok",    re: /\b(tiktok|bytedance)\b/i },
  { name: "Reddit",    re: /\b(reddit)\b/i },
  { name: "Oracle",    re: /\b(\boracle\b)\b/i },
  { name: "Salesforce",re: /\b(salesforce)\b/i },
  { name: "Adobe",     re: /\b(\badobe\b)\b/i },
  { name: "IBM",       re: /\b(\bibm\b)\b/i },
  { name: "Sony",      re: /\b(\bsony\b|playstation)\b/i },
  { name: "Nintendo",  re: /\b(nintendo|switch 2)\b/i },
];
const TECH_THEME_RULES: ThemeRule[] = [
  { name: "AI Agents",  re: /\b(ai agents?|agentic|autonomous agents?)\b/i },
  { name: "New AI Models", re: /\b(gpt-?\d|large language model|\bllm\b|foundation model|open-?weight|new ai model|model release|llama \d|claude \d|mistral|deepseek|\bqwen\b|reasoning model)\b/i },
  { name: "Chips & Semiconductors", re: /\b(semiconductor|chipmaker|\bchips?\b|wafer|foundry|\beuv\b|nanometer|\bfabs?\b)\b/i },
  { name: "Quantum Computing", re: /\b(quantum comput|\bqubits?\b|quantum processor|quantum supremacy)\b/i },
  { name: "Robotics", re: /\b(\brobots?\b|robotics|humanoid|boston dynamics)\b/i },
  { name: "AR / VR", re: /\b(augmented reality|virtual reality|mixed reality|vr headset|ar glasses|metaverse|quest \d|smart glasses)\b/i },
  { name: "Cybersecurity", re: /\b(ransomware|data breach|malware|zero-day|vulnerabilit|hacked|cyberattack|phishing|spyware)\b/i },
  { name: "Crypto & Web3", re: /\b(crypto|bitcoin|ethereum|blockchain|stablecoin|web3|\bnft\b)\b/i },
  { name: "EVs & Autonomy", re: /\b(electric vehicle|\bevs?\b|self-driving|robotaxi|autonomous vehicle|ev charging)\b/i },
  { name: "Space", re: /\b(spacex|\bnasa\b|rocket launch|satellite|starship|blue origin)\b/i },
  { name: "Layoffs & Hiring", re: /\b(layoffs?|job cuts?|\bfired\b|hiring freeze|restructuring|workforce reduction)\b/i },
  { name: "Antitrust & Regulation", re: /\b(antitrust|monopoly|\bftc\b|\bdoj\b|regulat|\beu fine|lawsuit|\bsued\b|probe)\b/i },
  { name: "Privacy & Data", re: /\b(privacy|data protection|surveillance|tracking|\bgdpr\b|age verification)\b/i },
  { name: "Social Media", re: /\b(social media|content moderation|misinformation|deepfakes?|going viral)\b/i },
  { name: "Gaming", re: /\b(video game|game pass|\bconsole\b|esports)\b/i },
  { name: "Streaming & Media", re: /\b(streaming|subscribers?|box office|original series)\b/i },
  { name: "Fintech & Payments", re: /\b(fintech|\bpayments?\b|digital wallet|\bupi\b|neobank)\b/i },
  { name: "Health & Biotech", re: /\b(biotech|health tech|\bdrug\b|\bfda\b|clinical trial|genom)\b/i },
  { name: "Climate & Energy", re: /\b(climate tech|renewable|solar power|\bbattery\b|nuclear|carbon)\b/i },
];
const BIZ_THEME_RULES: ThemeRule[] = [
  { name: "Earnings",   re: /\b(earnings|quarterly results|q[1-4] (results|profit)|net profit|profit (jump|rise|fall|down|up)|guidance)\b/i },
  { name: "IPOs & Listings", re: /\b(\bipo\b|listing|market debut|goes public|drhp|grey market premium|\bgmp\b)\b/i },
  { name: "Banking & Rates", re: /\b(\bbank\b|\brbi\b|\bfed\b|interest rate|\bloans?\b|deposit|\bnpa\b|repo rate)\b/i },
  { name: "Mergers & Deals", re: /\b(acquir|acquisition|merger|takeover|buyout|\bstake\b|block deal)\b/i },
  { name: "Startups & Funding", re: /\b(startup|\bfunding\b|raises? \$|series [a-e]\b|valuation|venture capital|\bvc\b)\b/i },
  { name: "Oil & Energy", re: /\b(crude|oil price|\bopec\b|natural gas|\bpetrol\b|diesel)\b/i },
  { name: "Gold & Commodities", re: /\b(\bgold\b|\bsilver\b|commodit|bullion)\b/i },
  { name: "Real Estate", re: /\b(real estate|\bproperty\b|housing|realty|homebuilder)\b/i },
  { name: "Auto & EVs", re: /\b(auto sales|carmaker|vehicle sales|automaker)\b/i },
  { name: "Pharma & Healthcare", re: /\b(pharma|drugmaker|\busfda\b|healthcare|\bvaccine\b)\b/i },
  { name: "Aviation", re: /\b(airline|aviation|\bairport\b|aircraft|boeing|airbus|indigo)\b/i },
  { name: "Inflation & Economy", re: /\b(inflation|\bgdp\b|recession|unemployment|jobs report)\b/i },
  { name: "Tariffs & Trade", re: /\b(tariffs?|trade war|import duty|\bwto\b)\b/i },
  { name: "Currency & Rupee", re: /\b(\brupee\b|dollar index|\bforex\b|exchange rate)\b/i },
  { name: "Tax & Policy", re: /\b(\btax\b|\bgst\b|\bbudget\b|fiscal|\bsebi\b)\b/i },
  { name: "Dividends & Buybacks", re: /\b(dividend|buyback|bonus (issue|share)|stock split)\b/i },
  { name: "Markets & Indices", re: /\b(sensex|nifty|nasdaq|\bdow\b|s&p|stock market|\bindex\b|yields?)\b/i },
];
// Politics / world themes — for breaking (the cross-domain firehose) + the
// india-politics / geopolitics feeds, which the tech/biz maps don't cover.
const WORLD_THEME_RULES: ThemeRule[] = [
  { name: "Trump & US Politics", re: /\b(trump|white house|\bgop\b|republican|democrat|\bcongress\b|\bsenate\b|capitol|\bmaga\b)\b/i },
  { name: "India Politics", re: /\b(\bmodi\b|\bbjp\b|congress party|parliament|lok sabha|rajya sabha|rahul gandhi|kejriwal|mamata|amit shah)\b/i },
  { name: "Israel & Gaza", re: /\b(israel|\bgaza\b|hamas|netanyahu|\bidf\b|palestinian|west bank|hezbollah)\b/i },
  { name: "Iran", re: /\b(\biran\b|tehran|\birgc\b|ayatollah)\b/i },
  { name: "Russia–Ukraine", re: /\b(russia|ukraine|\bputin\b|zelensky|\bkyiv\b|moscow|kremlin)\b/i },
  { name: "China", re: /\b(\bchina\b|beijing|xi jinping|\bccp\b|taiwan)\b/i },
  { name: "Elections", re: /\b(election|\bballot\b|polling booth|campaign trail|by-election|exit poll)\b/i },
  { name: "Courts & Law", re: /\b(supreme court|high court|\bverdict\b|\bruling\b|sentenced|indicted|\bplea\b)\b/i },
  { name: "Immigration", re: /\b(immigration|deportation|migrants?|asylum)\b/i },
  { name: "Protests & Unrest", re: /\b(protests?|\briot|clashes?|\bunrest\b|demonstration)\b/i },
  { name: "Defence & Military", re: /\b(\bmilitary\b|defence ministry|airstrike|\btroops?\b|warship|drone strike)\b/i },
  { name: "Disasters & Weather", re: /\b(earthquake|\bflood|wildfire|hurricane|cyclone|monsoon|landslide)\b/i },
  { name: "Crime & Police", re: /\b(\bmurder\b|shooting|\barrested\b|\bkidnap|\bassault\b)\b/i },
];
const THEME_TOPICS = new Set(["technology", "business", "markets", "breaking", "india-politics", "geopolitics"]);
function themeRulesFor(topic: string): ThemeRule[] {
  if (topic === "technology") return [...TECH_THEME_RULES, ...COMPANY_RULES];
  if (topic === "business") return [...BIZ_THEME_RULES, ...COMPANY_RULES];
  // Markets: drop the catch-all "Markets & Indices" — in a markets feed it would
  // swallow nearly everything and stop being a useful rail.
  if (topic === "markets") return [...BIZ_THEME_RULES.filter(r => r.name !== "Markets & Indices"), ...COMPANY_RULES];
  if (topic === "india-politics" || topic === "geopolitics") return [...WORLD_THEME_RULES];
  // breaking = firehose across every domain → all maps, politics/world first.
  if (topic === "breaking") return [...WORLD_THEME_RULES, ...TECH_THEME_RULES, ...BIZ_THEME_RULES.filter(r => r.name !== "Markets & Indices"), ...COMPANY_RULES];
  return [];
}
function themeNamesFor(topic: string): string[] { return themeRulesFor(topic).map(r => r.name); }
function detectTheme(a: NewsDataArticle, rules: ThemeRule[]): string | null {
  const text = `${a.title ?? ""} ${stripHtml(a.description ?? "").slice(0, 160)}`;
  for (const r of rules) if (r.re.test(text)) return r.name;
  return null;
}

// Hybrid leftover pass: 8B assigns a theme to keyword-unmatched articles.
// Throttled per topic + cached by article key (mirrors aiClusterGroups). Lazy:
// the first build triggers it, later builds use the cached assignment.
const THEME_ASSIGN_TTL_MS = 24 * 60 * 60 * 1000;
const themeAssignCache = new Map<string, { at: number; idToTheme: Map<string, string> }>();
const themeAssignInflight = new Set<string>();
async function generateThemeAssignments(topic: string, untagged: NewsDataArticle[]): Promise<void> {
  try {
    const preferred = themeNamesFor(topic);
    const subset = untagged.slice(0, 36);
    const lines = subset.map((a, i) => `${i}: ${a.title ?? ""}`).join("\n");
    // OPEN-ENDED discovery — the model names the themes itself (not limited to a
    // fixed list), so anything recurring (quantum computing, layoffs, tariffs,
    // a company we never hard-coded…) can form a rail. Keyword names are only a
    // preference for consistent spelling.
    const prompt = `You are a ${topic} news editor building "what's happening with X" rails. Below are today's one-off headlines. DISCOVER the recurring themes — each is a specific company (e.g. Apple, Nvidia, TSMC, Anthropic), a technology (e.g. quantum computing, AI agents, robotics), or a topic (e.g. layoffs, antitrust, tariffs, oil prices). Assign each headline to ONE concise theme it clearly belongs to, or "none" if it stands alone. Use a 1-3 word Title Case name and REUSE the exact same name for related stories. Prefer these names when they fit: ${preferred.join(", ")}.

${lines}

Return JSON ONLY: {"a":[{"i":0,"t":"Apple"},{"i":1,"t":"Quantum Computing"},{"i":2,"t":"none"}]}`;
    const text = await callBulk(prompt, 800, { model: GROQ_MODEL_FAST, task: "theme-assign", background: true });
    const parsed = JSON.parse(text.replace(/```json|```/g, "").trim()) as { a?: { i?: number; t?: string }[] };
    const idToTheme = new Map<string, string>();
    for (const e of parsed.a ?? []) {
      if (typeof e.i !== "number" || e.i < 0 || e.i >= subset.length) continue;
      const t = (e.t ?? "").trim().replace(/\s+/g, " ").slice(0, 28);
      if (t && t.toLowerCase() !== "none" && t.length >= 2) idToTheme.set(clusterArticleKey(subset[e.i]!), t);
    }
    // Cap to top 8 themes by article count — prevents 15+ micro-rails that clutter the feed
    const themeCounts = new Map<string, number>();
    for (const t of idToTheme.values()) themeCounts.set(t, (themeCounts.get(t) ?? 0) + 1);
    const top8 = new Set([...themeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t]) => t));
    for (const [k, t] of idToTheme.entries()) { if (!top8.has(t)) idToTheme.delete(k); }
    themeAssignCache.set(topic, { at: Date.now(), idToTheme });
  } catch {
    // Keep the last assignment but retry soon (~10 min) rather than waiting the
    // full TTL — a transient rate-limit shouldn't block discovery for 90 min.
    const prev = themeAssignCache.get(topic);
    themeAssignCache.set(topic, { at: Date.now() - THEME_ASSIGN_TTL_MS + 10 * 60 * 1000, idToTheme: prev?.idToTheme ?? new Map() });
  } finally {
    themeAssignInflight.delete(topic);
  }
}
function cachedThemeAssign(topic: string, untagged: NewsDataArticle[]): Map<string, string> {
  const c = themeAssignCache.get(topic);
  const fresh = c && Date.now() - c.at < THEME_ASSIGN_TTL_MS;
  if (!fresh && untagged.length >= 3 && Date.now() > enrichPausedUntil && !themeAssignInflight.has(topic)) {
    themeAssignInflight.add(topic);
    void generateThemeAssignments(topic, untagged);
  }
  return c?.idToTheme ?? new Map();
}

// Group leftover singletons into theme groups (keyword + AI), freshest first.
function buildThemeGroups(singletons: NewsDataArticle[], topic: string): { theme: string; arts: NewsDataArticle[] }[] {
  const rules = themeRulesFor(topic);
  if (rules.length === 0) return [];
  // Canonicalise so keyword + AI-discovered names merge (case-insensitive),
  // preferring the keyword map's spelling when one matches.
  const known = new Map(rules.map(r => [r.name.toLowerCase(), r.name] as const));
  const byKey = new Map<string, { name: string; arts: NewsDataArticle[] }>();
  const add = (rawTheme: string, a: NewsDataArticle) => {
    const key = rawTheme.trim().toLowerCase();
    if (!key) return;
    const g = byKey.get(key) ?? { name: known.get(key) ?? rawTheme.trim(), arts: [] };
    g.arts.push(a); byKey.set(key, g);
  };
  const untagged: NewsDataArticle[] = [];
  for (const a of singletons) {
    const th = detectTheme(a, rules);
    if (th) add(th, a); else untagged.push(a);
  }
  const aiThemes = cachedThemeAssign(topic, untagged);
  if (aiThemes.size > 0) for (const a of untagged) { const th = aiThemes.get(clusterArticleKey(a)); if (th) add(th, a); }
  const ts = (a: NewsDataArticle) => (a.pubDate ? Date.parse(a.pubDate) : 0);
  return Array.from(byKey.values())
    .filter(g => g.arts.length >= 3)
    .map(g => ({ theme: g.name, arts: g.arts.sort((x, y) => ts(y) - ts(x)) }));
}

// Deterministic ~25-word digest for a theme collection: the freshest few
// headlines, cleaned of a trailing " - Source" / " | Section" attribution only
// (whitespace-delimited, so hyphenated words like "Ex-banker" survive).
function themeDigest(arts: NewsDataArticle[]): string {
  const clean = (t: string) => (t || "").replace(/\s+[|–—-]\s+[^|–—-]+$/, "").trim();
  const parts = arts.slice(0, 3).map(a => clean(a.title ?? "")).filter(Boolean);
  return clampWords25(parts.join(" · "));
}

// AI 20-word meta-summary for a theme collection (~Apple, AI Agents, Banking).
// Theme collections hold DIFFERENT stories on a topic, so the summary describes
// the CURRENT state of coverage, not a single event. Fire-and-forget + cached
// 24h; next feed build picks up the cached summary. Falls back to themeDigest.
function themeKey(theme: string, arts: NewsDataArticle[]): string {
  const ids = arts.slice(0, 6).map(a => (a.link ? canonicalizeUrl(a.link) : "") || a.title || "").sort().join("|");
  return createHash("md5").update(theme + "::" + ids).digest("hex");
}
async function generateThemeSummary(key: string, theme: string, arts: NewsDataArticle[]): Promise<void> {
  try {
    const lines = arts.slice(0, 6).map((a) => `- ${a.title ?? ""}: ${stripHtml((a.description ?? "").slice(0, 100))}`).join("\n");
    const prompt = `These articles all relate to the topic "${theme}" but are DIFFERENT stories. Summarise the current state of "${theme}" coverage in ONE neutral sentence of AT MOST 20 words. Capture WHAT'S HAPPENING ACROSS the stories (multiple angles, recurring entities, key developments) — NOT one story. Use ONLY facts stated below — do not add outside knowledge, and for anyone's title/role use only what's stated here, not your own assumption of who currently holds it. Return JSON ONLY: {"summary":"..."}\n\n${lines}`;
    const raw = (await callGroq(prompt, 120, { model: GROQ_MODEL_ENRICH, task: "theme-summary", background: true })).replace(/```json|```/g, "").trim();
    const m = raw.match(/\{[\s\S]*\}/);
    const parsed = m ? (JSON.parse(m[0]) as { summary?: string }) : {};
    const summary = clampWords25(stripHtml(typeof parsed.summary === "string" ? parsed.summary : "")).split(/\s+/).slice(0, 20).join(" ");
    if (summary) clusterEnrichCache.set(key, { label: "", summary, at: Date.now() });
  } catch {
    themeSummaryPausedUntil = Date.now() + 60_000;
  }
}
let themeSummaryPausedUntil = 0; // OWN pause — don't inherit cluster-enrich's
function themeSummary(theme: string, arts: NewsDataArticle[]): string | null {
  const key = themeKey(theme, arts);
  const c = clusterEnrichCache.get(key);
  if (c && c.summary && Date.now() - c.at < ENRICH_TTL_MS) return c.summary;
  if (Date.now() > themeSummaryPausedUntil && !clusterEnrichInflight.has(key)) {
    clusterEnrichInflight.add(key);
    void generateThemeSummary(key, theme, arts).finally(() => clusterEnrichInflight.delete(key));
  }
  return null;
}

// ── Importance-weighted decay (shared with the app's rankers) ────────────────
// A story's weight grows with how many distinct outlets carry it and with the
// best outlet's standing; its half-life grows with breadth too. So a story
// eight outlets ran two days ago still sits above a fresh one-outlet item,
// while ordinary news fades within hours. Keep in step with
// iReader-app utils/importance.ts.
const RANK_TIER_1 = new Set(["Reuters", "AP", "Associated Press", "BBC", "BBC World", "AFP", "Bloomberg",
  "The New York Times", "NYT World", "The Washington Post", "Financial Times", "The Wall Street Journal", "The Guardian"]);
const RANK_TIER_2 = new Set(["TechCrunch", "The Verge", "Ars Technica", "Wired", "CNBC", "CNBC TV18", "CNN",
  "Al Jazeera", "NPR", "NPR World", "Forbes", "Time", "NDTV", "Hindustan Times", "The Hindu", "Indian Express",
  "Economic Times", "Livemint", "Mint", "The Print", "Scroll.in", "India Today", "Times of India"]);
function rankSourceWeight(name?: string | null): number {
  if (!name) return 0.3;
  if (RANK_TIER_1.has(name)) return 1.0;
  if (RANK_TIER_2.has(name)) return 0.7;
  return 0.3;
}
function importanceDecayScore(publishers: string[], articleCount: number, hoursOld: number, isRail = false): number {
  const names = [...new Set(publishers.filter(Boolean))];
  const pubs = Math.max(1, names.length);
  // Extra articles from the same outlets add a little (follow-ups, live pages).
  const breadth = isRail ? 1 : pubs + 0.3 * Math.max(0, articleCount - pubs);
  const quality = names.reduce((m, n) => Math.max(m, rankSourceWeight(n)), names.length ? 0 : 0.3);
  const base = isRail ? 2.6 : 2 + 3 * Math.log2(breadth);
  const weight = base * (0.7 + 0.3 * quality);
  const halfLife = 6 * (1 + Math.log2(breadth));
  return weight * Math.pow(0.5, Math.max(0, hoursOld) / halfLife);
}

async function buildMixedFeed(articles: NewsDataArticle[], groups: number[][], topic = ""): Promise<FeedItem[]> {
  const now = Date.now();
  const scored: Array<{ item: FeedItem; score: number }> = [];
  const singletonArts: NewsDataArticle[] = []; // one-off articles, grouped into theme collections below

  // First pass: score every cluster so we know which are the TOP N to enrich.
  // Firing clusterEnrichment for every cluster bursts ~60 calls and 92% 429.
  type ClusterInfo = { ga: NewsDataArticle[]; score: number; hoursOld: number };
  const clusterInfos: ClusterInfo[] = [];
  for (const group of groups) {
    const gaAll = group.map(i => articles[i]!).filter(Boolean);
    if (gaAll.length === 0) continue;
    // Clustering matches by subject, so an event cluster could carry reports
    // weeks older than its lead (Dec 18: Breaking "Nvidia" held Nov 12/19
    // items). Keep members within 72h of the cluster's newest report.
    const MEMBER_SPREAD_MS = 72 * 3_600_000;
    const newestAll = Math.max(...gaAll.map(a => a.pubDate ? Date.parse(a.pubDate) : 0));
    const ga = gaAll.filter(a => {
      const ms = a.pubDate ? Date.parse(a.pubDate) : 0;
      return ms > 0 && newestAll - ms <= MEMBER_SPREAD_MS;
    });
    if (ga.length === 0) continue;
    const newest = Math.max(...ga.map(a => a.pubDate ? Date.parse(a.pubDate) : 0));
    const hoursOld = Math.max(0, (now - newest) / 3_600_000);
    // Event clusters: ranking (importance x decay) decides, not a flat 24h
    // cut — a big story stays findable if the reader skipped a day. 72h is
    // only the outer limit for anything still listed as one live story.
    if (hoursOld > 72 && ga.length >= 3) continue;
    if (ga.length >= 3) {
      const score = importanceDecayScore(ga.map(a => a.source_name ?? a.source_id ?? ""), ga.length, hoursOld);
      clusterInfos.push({ ga, score, hoursOld });
    } else {
      for (const a of ga) singletonArts.push(a);
    }
  }
  // AWAIT AI labels so the feed is never cached with raw-headline cluster
  // titles. Cache hits (incl. URL-index hits after signature churn) are free;
  // misses call Groq foreground, 3 at a time, under a total build budget.
  // Whatever misses the budget keeps generating and lands in cache for the
  // next build — only those clusters fall back to the cleaned headline.
  const ENRICH_BUILD_BUDGET_MS = 20_000;
  const enrichDeadline = Date.now() + ENRICH_BUILD_BUDGET_MS;
  const enrichMap = new Map<number, { label: string; summary: string } | null>();
  await Promise.all(clusterInfos.map(async ({ ga }, idx) => {
    const cached = getClusterEnrichCached(ga);
    if (cached) { enrichMap.set(idx, cached); return; }
    const remaining = enrichDeadline - Date.now();
    if (remaining <= 0) { enrichMap.set(idx, clusterEnrichment(ga)); return; }
    const r = await Promise.race([
      clusterEnrichmentAwait(ga),
      new Promise<null>((res) => setTimeout(() => res(null), remaining)),
    ]);
    enrichMap.set(idx, r ?? getClusterEnrichCached(ga));
  }));
  clusterInfos.forEach(({ ga, score }, idx) => {
    const cards = buildFallbackStories(ga);
    const rep = clusterRepresentative(ga);
    const enrich = enrichMap.get(idx) ?? null;
    const topicTitle = cleanClusterHeadline(enrich?.label || rep.title || "") || feedClusterLabel(ga);
    // AI summary already clampWords25'd at generation. When AI fails / hasn't
    // landed, clamp the article-description fallback to 25 words too so the
    // cluster summary is consistently ~25 words instead of spilling the full
    // lead description.
    const topicSummary =
      (enrich?.summary) ||
      // `||` not `??` — an empty-string description (common on wire-syndicated
      // items with a blank <description>) must fall through to content/title
      // same as a genuinely missing field, otherwise it locks to "" and the
      // card ends up showing its own headline as the "summary".
      clampWords25(naiveParagraph(stripUrlJunk(stripHtml((rep.description || rep.content || rep.title || "").trim()))));
    scored.push({ item: { type: "cluster", topicTitle, topicSummary, articles: cards }, score });
  });

  // ── Theme collections (tech / business / markets) ──────────────────────────
  // Group the one-off singletons by company / hot theme into "what's happening
  // with X" rails. Claim only the displayed slice so no story is lost — any
  // overflow flows on as a normal single card.
  const claimed = new Set<NewsDataArticle>();
  if (THEME_TOPICS.has(topic)) {
    const COLLECTION_CAP = 8;
    // Cross-domain firehoses make tons of rails — cap how many for those so the
    // feed isn't all carousels. Tech/Business/Markets stay uncapped (by request).
    const MAX_RAILS: Record<string, number> = { breaking: 12, "india-politics": 8, geopolitics: 8 };
    const maxRails = MAX_RAILS[topic] ?? Infinity;
    const themeGroups = buildThemeGroups(singletonArts, topic)
      .sort((a, b) => b.arts.length - a.arts.length) // biggest themes first when capping
      .slice(0, maxRails);
    // Theme AI summaries DISABLED — free-tier Groq RPM gets saturated by the
    // already-shipped cluster-enrich + article-summary-feed bursts, so the
    // theme-summary calls fire last in each build and 100% 429'd. The
    // deterministic themeDigest (joined first-3 headlines) gives the reader the
    // same surface info reliably; re-enable with batching or paid Groq tier later.
    // Old-but-important stories dropped from TREND rails get their own honest
    // rail ("Catch Up") at the bottom instead of masquerading as trending or
    // vanishing into buried singles.
    const catchUpPool: NewsDataArticle[] = [];
    themeGroups.forEach(({ theme, arts }) => {
      // Rails read newest-first and hard-cap members at 7 days (the original
      // bug was a 10-day zombie sitting FIRST because only the rail's newest
      // member was age-checked, in raw feed order). Prefer ≤72h members, but
      // if fewer than 3 exist, BACKFILL with 3-7 day ones so themes/companies
      // rails don't vanish wholesale — newest-first ordering guarantees the
      // older fill never leads the rail.
      const MEMBER_FRESH_MS = 72 * 3_600_000;
      const MEMBER_HARD_MAX_MS = 7 * 24 * 3_600_000;
      const within7d = arts
        .filter(a => { const ms = a.pubDate ? Date.parse(a.pubDate) : 0; return ms > 0 && now - ms <= MEMBER_HARD_MAX_MS; })
        .sort((a, b) => (Date.parse(b.pubDate ?? "") || 0) - (Date.parse(a.pubDate ?? "") || 0));
      const fresh = within7d.filter(a => now - (Date.parse(a.pubDate ?? "") || 0) <= MEMBER_FRESH_MS);
      const display = (fresh.length >= 3 ? fresh : within7d).slice(0, COLLECTION_CAP);
      // Anything 3-7 days old that didn't make the rail feeds the Catch Up rail.
      const displaySet = new Set(display);
      for (const a of within7d) {
        if (!displaySet.has(a) && now - (Date.parse(a.pubDate ?? "") || 0) > MEMBER_FRESH_MS) catchUpPool.push(a);
      }
      if (display.length < 3) return;
      const newest = Math.max(...display.map(a => (a.pubDate ? Date.parse(a.pubDate) : 0)));
      const hoursOld = Math.max(0, (now - newest) / 3_600_000);
      // Rail-level freshness gate: drop the rail if even its freshest story is
      // >24h old (12h proved too strict — most theme rails died off-peak; the
      // members are newest-first so a 20h lead still reads as current).
      if (hoursOld > 24) { for (const a of display) { if (now - (Date.parse(a.pubDate ?? "") || 0) > MEMBER_FRESH_MS) catchUpPool.push(a); } return; }
      for (const a of display) claimed.add(a);
      const cards = buildFallbackStories(display);
      // Rail = different stories on one subject: ranked as a slightly
      // weighted single by its newest member, never as multi-outlet coverage.
      const lead = display.reduce((b, a) => (Date.parse(a.pubDate ?? "") || 0) > (Date.parse(b.pubDate ?? "") || 0) ? a : b, display[0]!);
      const score = importanceDecayScore([lead.source_name ?? lead.source_id ?? ""], 1, hoursOld, true);
      scored.push({ item: { type: "cluster", topicTitle: theme, topicSummary: themeDigest(display), articles: cards, collection: true }, score });
    });

    // "Catch Up" rail — 3-7 day-old stories that were part of hot themes but
    // aged out of TREND rails. One honest rail near the feed bottom instead of
    // zombies posing as trending. Newest-first, capped at 8, needs ≥3.
    if (catchUpPool.length >= 3) {
      const seen = new Set<NewsDataArticle>();
      const catchUp = catchUpPool
        .filter(a => !claimed.has(a) && !seen.has(a) && (seen.add(a), true))
        .sort((a, b) => (Date.parse(b.pubDate ?? "") || 0) - (Date.parse(a.pubDate ?? "") || 0))
        .slice(0, COLLECTION_CAP);
      if (catchUp.length >= 3) {
        for (const a of catchUp) claimed.add(a);
        const cards = buildFallbackStories(catchUp);
        scored.push({
          item: { type: "cluster", topicTitle: "Catch Up · Big Stories This Week", topicSummary: themeDigest(catchUp), articles: cards, collection: true },
          // About where a ~10h-old single lands: findable, below fresh news.
          score: 0.6,
        });
      }
    }
  }

  // Remaining one-off singletons → article items.
  for (const a of singletonArts) {
    if (claimed.has(a)) continue;
    const pubMs = a.pubDate ? Date.parse(a.pubDate) : 0;
    const ah = Math.max(0, (now - pubMs) / 3_600_000);
    // Lone items older than a week are dead weight at the bottom of the feed.
    if (ah > 7 * 24) continue;
    const score = importanceDecayScore([a.source_name ?? a.source_id ?? ""], 1, ah);
    const [card] = buildFallbackStories([a]);
    if (card) scored.push({ item: { ...card, type: "article" }, score });
  }

  scored.sort((a, b) => b.score - a.score);
  const items = scored.map(s => s.item);
  // 25-word AI summary for solo cards — bounded so 70b's daily budget isn't
  // blown on the full ~300-item feed. PRIORITISE cards whose summary is empty
  // (junk-only sources like Hacker News) since they have nothing else to show,
  // then fill remaining slots with the top-ranked cards. Lazy + cached.
  const AI_SUMMARY_BUDGET = 8; // lowest-priority enrichment — kept small so headlines (queued first) drain quickly through the rate gate
  const articleItems = items.filter((i): i is StoryCard => i.type === "article");
  const isEmpty = (s?: string) => !s || s.length < 12;
  const ordered = [
    ...articleItems.filter(i => isEmpty(i.summary)),
    ...articleItems.filter(i => !isEmpty(i.summary)),
  ];
  let done = 0;
  for (const item of ordered) {
    if (done >= AI_SUMMARY_BUDGET) break;
    const ai = cardAiSummary(item);
    if (ai) {
      item.aiSummary = ai;
      if (isEmpty(item.summary)) item.summary = ai; // clients without aiSummary still show it
    }
    done++;
  }
  return items;
}

// Extract all StoryCards from a FeedItem array (used for publisher counting,
// push notification fingerprinting, etc.).
function extractCards(items: FeedItem[]): StoryCard[] {
  const out: StoryCard[] = [];
  for (const item of items) {
    if (item.type === "cluster") out.push(...item.articles);
    else out.push(item);
  }
  return out;
}

// Representative StoryCards for push-notification dedup fingerprinting.
// For clusters, returns the first article with sourceCount set to cluster size.
function feedToRepCards(items: FeedItem[]): StoryCard[] {
  return items.flatMap(item => {
    if (item.type === "cluster") {
      const rep = item.articles[0];
      return rep ? [{ ...rep, sourceCount: item.articles.length }] : [];
    }
    return [item as StoryCard];
  });
}

const MAINSTREAM_HOSTS = [
  "reuters",
  "bbc",
  "apnews",
  "ap.org",
  "cnn",
  "guardian",
  "washingtonpost",
  "financialexpress.com",
  "aljazeera",
  "npr",
];
const TECH_HOSTS = [
  "techcrunch",
  "theverge",
  "wired",
  "engadget",
  "9to5mac",
  "9to5google",
  "thenextweb",
  "venturebeat",
  "gizmodo",
  "mashable",
];

function classifySource(url: string, name: string): Source["type"] {
  const blob = `${url} ${name}`.toLowerCase();
  if (MAINSTREAM_HOSTS.some((h) => blob.includes(h))) return "mainstream";
  if (TECH_HOSTS.some((h) => blob.includes(h))) return "tech";
  return "niche";
}

function pickCategory(article: NewsDataArticle): string {
  const raw = article.category?.[0]?.toLowerCase();
  if (!raw) return "Top";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function naiveBullets(text: string, count: number): string[] {
  if (!text) return [];
  // Skip descriptions that are just a URL (common in HN/aggregator feeds)
  if (/^https?:\/\/\S+$/.test(text.trim())) return [];
  const sentences = text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12 && !/^https?:\/\//i.test(s));
  return sentences.slice(0, count);
}

const FIVE_W_LABELS = ["WHO", "WHAT", "WHEN", "WHERE", "WHY"];

function naiveFiveWs(text: string): string[] {
  const bullets = naiveBullets(text, 5);
  return bullets.map((s, i) => `${FIVE_W_LABELS[i]}: ${s}`);
}

// Squash a description into a single ~100 word paragraph, used as a
// last-resort fallback when AI summarization fails.
function naiveParagraph(text: string): string {
  if (!text) return "";
  // Skip URL-only descriptions
  if (/^https?:\/\/\S+$/.test(text.trim())) return "";
  const compact = text
    .replace(/\s+/g, " ")
    .trim();
  const words = compact.split(" ");
  if (words.length <= 110) return compact;
  return words.slice(0, 110).join(" ") + "…";
}

function first50Words(text: string): string {
  if (!text) return "";
  const compact = text.replace(/\s+/g, " ").trim();
  const words = compact.split(" ").filter(Boolean);
  if (words.length <= 50) return compact;
  return words.slice(0, 50).join(" ") + "…";
}

// Strip aggregator boilerplate (Hacker News etc.) and bare URLs from a
// description so we never display "Article URL: … Comments URL: … Points: …".
function stripUrlJunk(text: string): string {
  return (text || "")
    .replace(/Article URL:\s*\S+/gi, "")
    .replace(/Comments URL:\s*\S+/gi, "")
    .replace(/#\s*Comments?:\s*\d+/gi, "")
    .replace(/\bPoints?:\s*\d+/gi, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function buildFallbackStories(articles: NewsDataArticle[]): StoryCard[] {
  return articles.map((a, idx) => {
    const rawText = (a.description || a.content || a.title || "").trim();
    // Drop "Article URL: … Comments URL: … Points: …" aggregator boilerplate so
    // raw links never show as the summary; falls back to the title if nothing
    // meaningful remains (e.g. a Hacker News item with only links).
    const cleaned = stripUrlJunk(rawText);
    const text = cleaned.length > 12 ? cleaned : (a.title ?? "").trim();
    const sourceName = a.source_name ?? a.source_id ?? "Unknown";
    const sourceUrl = a.link ?? "";
    const sourceType = classifySource(sourceUrl, sourceName);

    const headline = (a.title ?? text.slice(0, 90) ?? "Untitled").trim();

    return {
      id: createHash("md5").update(sourceUrl || a.article_id || `${Date.now()}-${idx}`).digest("hex").slice(0, 16),
      headline,
      category: pickCategory(a),
      imageUrl: a.image_url ?? null,
      publishedAt: a.pubDate ?? new Date().toISOString(),
      // Display summary = cleaned description only (empty if it was just links/
      // points — top cards then get an AI summary post-sort).
      summary: first50Words(cleaned),
      sources: [
        {
          name: sourceName,
          url: sourceUrl,
          type: sourceType,
          imageUrl: a.image_url ?? null,
          publishedAt: a.pubDate ?? undefined,
        },
      ],
      sourceCount: 1,
    };
  });
}

function buildStoryCards(
  articles: NewsDataArticle[],
  clusters: ClusterResult,
): StoryCard[] {
  return clusters.clusters.map((cluster, idx) => {
    const clusterArticles = cluster.article_indexes
      .map((i) => articles[i])
      .filter((a): a is NewsDataArticle => Boolean(a));

    // Deduplicate by domain — one entry per publisher
    const seenDomains = new Set<string>();
    const sources: Source[] = clusterArticles.reduce<Source[]>((acc, a, i) => {
      const domain = articleDomain(a.link ?? "");
      if (domain && seenDomains.has(domain)) return acc;
      if (domain) seenDomains.add(domain);
      acc.push({
        name: a.source_name ?? a.source_id ?? "Unknown",
        url: a.link ?? "",
        type: cluster.source_types?.[i] ?? "niche",
        imageUrl: a.image_url ?? null,
        publishedAt: a.pubDate ?? undefined,
      });
      return acc;
    }, []);

    const firstWithImage = clusterArticles.find((a) => a.image_url);
    const firstArticle = clusterArticles[0];

    return {
      id: `${Date.now()}-${idx}-${firstArticle?.article_id ?? idx}`,
      headline: cluster.headline,
      category: cluster.category,
      imageUrl: firstWithImage?.image_url ?? null,
      publishedAt: firstArticle?.pubDate ?? new Date().toISOString(),
      summary: first50Words(
        firstArticle?.description || firstArticle?.content || firstArticle?.title || "",
      ),
      sources,
      sourceCount: sources.length,
    };
  });
}

function detectTrending(stories: StoryCard[]): StoryCard[] {
  const now = Date.now();
  return stories.map(s => {
    const age = now - new Date(s.publishedAt).getTime();
    return {
      ...s,
      isTrending: s.sourceCount >= 3,
      isBreaking: s.sourceCount >= 2 && age < 2 * 60 * 60 * 1000,
      isDeveloping: s.sourceCount >= 4 && age < 6 * 60 * 60 * 1000,
    };
  });
}


async function buildBreakingFeed(): Promise<FeedItem[]> {
  // All sources: tech + all topic-specific feeds, deduped by id
  const seen = new Set<string>();
  const uniqueSources: RssSource[] = [];
  // Exclude Hacker News — HN frontpage is curated tech links/tutorials, not breaking news.
  const breakingTechSources = TECH_RSS_SOURCES.filter(s => s.id !== "hackernews");
  for (const s of [
    ...breakingTechSources,
    ...INDIA_POLITICS_RSS_SOURCES,
    ...MARKETS_RSS_SOURCES,
    ...GEOPOLITICS_RSS_SOURCES,
    ...BUSINESS_RSS_SOURCES,
  ]) {
    if (!seen.has(s.id)) { seen.add(s.id); uniqueSources.push(s); }
  }

  const results = await Promise.allSettled(
    uniqueSources.map(s => fetchOneRssFeed(s, "breaking")),
  );
  const raw: NewsDataArticle[] = [];
  for (const r of results) {
    if (r.status === "fulfilled") raw.push(...r.value);
  }

  // Hard-filter: remove sports/entertainment and gadget-deal noise
  const filtered = raw
    .filter(a => !isSportsOrEntertainment(a))
    .filter(a => {
      const text = `${a.title ?? ""} ${a.description ?? ""}`;
      return !BREAKING_LOWPRIORITY_RE.test(text);
    });

  // Score and sort by relevance + freshness
  const scored = filtered.map(a => ({ a, score: breakingScore(a) }));
  scored.sort((x, y) => y.score - x.score);

  // Require real breaking signal — freshness alone (max 8pts) cannot clear this bar.
  // Articles need a BREAKING_HIGHPRIORITY_RE match (+20) to pass.
  // Outer limit only: keeps weeks-old keyword matches out (Nov 12 Nvidia items
  // sat in Breaking on Dec 18). Within 72h, importance x decay ranks, so a big
  // story from two days ago stays above minor fresh items.
  const BREAKING_MAX_AGE_MS = 72 * 60 * 60 * 1000;
  const recent = scored
    .filter(({ a, score }) => {
      const ms = a.pubDate ? Date.parse(a.pubDate) : 0;
      return score >= 15 && ms > 0 && Date.now() - ms <= BREAKING_MAX_AGE_MS;
    })
    .map(({ a }) => a);

  const recentDeduped = capBySource(recent, 999);
  await enrichMissingImages(recentDeduped);
  const groups = await aiClusterGroups(recentDeduped, "breaking");
  return buildMixedFeed(recentDeduped, groups, "breaking");
}

// ----- AI clustering (stale-while-revalidate, 30-min TTL) -----

function articleFingerprint(articles: any[]): string {
  return articles
    .slice(0, 20)
    .map(a => a.id || a.headline?.slice(0, 20))
    .join('|');
}

const globalClusterCache = new Map<string, {
  clusters: any[];
  fingerprint: string;
  ts: number;
}>();

const CLUSTER_TTL = 30 * 60 * 1000;
let clusteringInProgress = false;
let aiCallsToday = 0;
let lastReset = Date.now();

function clusterByKeywords(articles: any[]): any[] {
  return articles.slice(0, 8);
}

async function getAIClusters(topic: string, articles: any[]): Promise<any[]> {
  const fingerprint = articleFingerprint(articles);
  const cached = globalClusterCache.get(topic);

  if (
    cached &&
    cached.fingerprint === fingerprint &&
    Date.now() - cached.ts < CLUSTER_TTL
  ) {
    return cached.clusters;
  }

  if (cached && !clusteringInProgress) {
    clusteringInProgress = true;
    runAIClustering(topic, articles, fingerprint)
      .finally(() => { clusteringInProgress = false; });
    return cached.clusters;
  }

  if (!cached) {
    return await runAIClustering(topic, articles, fingerprint);
  }

  return cached.clusters;
}

async function runAIClustering(
  topic: string,
  articles: any[],
  fingerprint: string,
): Promise<any[]> {
  try {
    if (Date.now() - lastReset > 86400000) {
      aiCallsToday = 0;
      lastReset = Date.now();
    }

    // Daily AI-call budget cap removed by request — AI clustering always runs.
    // (Counter kept only for logging/visibility.)

    const headlines = articles
      .slice(0, 30)
      .map((a, i) => {
        // Use a:Headline | Summary excerpt so the AI sees more semantic signal.
        const summary = (a as { summary?: string }).summary?.replace(/\s+/g, ' ').slice(0, 160) ?? '';
        return `${i}: ${a.headline}${summary ? ` | ${summary}` : ''}`;
      })
      .join('\n');

    const prompt = `You are a senior news editor. Read each headline + summary excerpt and group the stories into clusters.

${headlines}

GROUPING RULES (strict — read carefully):
- Cluster only stories that are about the SAME UNDERLYING EVENT or the SAME ONGOING SITUATION involving the same primary entity. Examples:
  * Two stories about today's Fed rate decision → SAME cluster.
  * Fed decision + a general "interest rates explained" piece → DIFFERENT clusters.
  * iPhone 17 launch coverage from 3 outlets → SAME cluster.
  * iPhone 17 launch + Apple Vision Pro update → DIFFERENT clusters.
- Same broad theme is NOT enough ("tech", "politics", "cricket"). It must be the same event/entity.
- Each headline index appears in exactly one group.
- 4-8 groups maximum.
- Stories that don't fit any cluster go into "Other".

HEADLINE STYLE — write each label as a COMPLETE news headline, not a section title:
- 6-7 words. Sentence case (capitalise first word + proper nouns only).
- Must be a COMPLETE grammatical sentence — never cut off mid-thought.
- DECLARATIVE only. Never start with How/What/Will/Can/Should/Is/Are/Did/Why/Who/When/Could — use statements, not questions.
- Tell the reader WHAT HAPPENED or WHAT IS HAPPENING. Use an active verb.
- Include the key entity AND the action/outcome: "Delhi hotel fire kills three, CM honours rescue workers" not "Delhi: 3 members".
- Be specific: named parties, exact stakes, key outcome. No filler words.
- For ongoing stories use present tense: "Iran and US signal nuclear deal is within reach".
- No vague labels like "Politics", "Tech", "Updates", "Latest". No clickbait. No emoji.
- "Other" is the only allowed exception (for unrelated singletons only).

Return JSON only:
{"groups":[{"label":"<sharp label>","indices":[0,1,4]},{"label":"Other","indices":[2,3]}]}`;

    aiCallsToday++;
    console.log(`AI call #${aiCallsToday} today for ${topic}`);

    // Groq, not the bulk tier: this call does not just group stories, it WRITES
    // each cluster's headline ("Delhi hotel fire kills three, CM honours rescue
    // workers") and that headline is shown to readers as fact. ministral-8b
    // fabricates specifics, so it only gets the sibling call above, which
    // returns bare indices, and theme-assign, which returns 1-3 word category
    // names. Generating a factual headline is not classification.
    const text = await callGroq(prompt, 900, { model: GROQ_MODEL_FAST, task: "clustering" });
    const clean = text.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(clean);

    if (!parsed?.groups?.length) throw new Error('Bad response');

    const clustered = parsed.groups
      .map((g: any) => {
        const groupArticles = (g.indices || [])
          .filter((i: number) => i >= 0 && i < articles.length)
          .map((i: number) => articles[i])
          .filter(Boolean);

        if (!groupArticles.length) return null;
        const primary = groupArticles[0];

        return {
          id: primary.id || `ai_${g.label}`,
          headline: primary.headline,
          summary: primary.summary,
          imageUrl: primary.imageUrl,
          publishedAt: primary.publishedAt,
          category: primary.category,
          clusterLabel: g.label,
          sourceCount: groupArticles.length,
          isTrending: groupArticles.length >= 3,
          isBreaking:
            groupArticles.length >= 2 &&
            Date.now() - new Date(primary.publishedAt).getTime() < 7200000,
          sources: groupArticles.map((a: any) => ({
            name: a.source || a.sources?.[0]?.name || '',
            url: a.url || a.sources?.[0]?.url || '',
            imageUrl: a.imageUrl,
            publishedAt: a.publishedAt,
          })),
        };
      })
      .filter(Boolean)
      .sort(
        (a: any, b: any) =>
          new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime(),
      )
      .slice(0, 8);

    globalClusterCache.set(topic, { clusters: clustered, fingerprint, ts: Date.now() });
    return clustered;

  } catch (e) {
    console.error(`AI clustering failed for ${topic}:`, e);
    const fallback = clusterByKeywords(articles);
    if (fallback.length > 0) {
      globalClusterCache.set(topic, { clusters: fallback, fingerprint, ts: Date.now() });
      return fallback;
    }
    return articles;
  }
}

async function buildFreshFeed(topic: string, skipRawCache = false): Promise<FeedItem[]> {
  if (topic === "breaking") return buildBreakingFeed();

  // Reuse cluster assignments when only scores need updating (saves RSS round-trip).
  // skipRawCache is for Regenerate: this 10-minute layer sits UNDER the feed
  // cache, so clearing only the outer one made a rebuild finish in 2s and
  // return byte-identical articles. A reader pressing Regenerate is asking to
  // go back to the sources, which means bypassing both.
  const rawEntry = rawFeedCache.get(topic);
  if (!skipRawCache && rawEntry && Date.now() - rawEntry.at < RAW_FEED_TTL_MS) {
    return buildMixedFeed(rawEntry.articles, rawEntry.groups, topic);
  }

  let articles: NewsDataArticle[];
  switch (topic) {
    case "technology":
      articles = await fetchTechRss();
      break;
    case "india-politics":
    case "geopolitics":
    case "markets":
    case "business":
      articles = await fetchIndianFeeds(topic);
      break;
    default:
      articles = await fetchNewsData(topic);
  }
  if (articles.length === 0) return [];

  // Deduplicate by canonical URL before clustering — prevents same-URL articles
  // from landing in the same cluster and generating identical MD5 IDs.
  const deduped = capBySource(articles, 999);
  const groups = await aiClusterGroups(deduped, topic);
  rawFeedCache.set(topic, { articles: deduped, groups, at: Date.now() });
  return buildMixedFeed(deduped, groups, topic);
}

const inflightFeed = new Map<string, Promise<FeedItem[]>>();

// Minimum number of distinct publisher hostnames a refresh must produce before
// we'll let it overwrite an existing healthy cache entry. Prevents a cold-start
// scenario where only one RSS source returned in time from poisoning the cache
// for the next TTL window.
const MIN_HEALTHY_PUBLISHERS = 3;

function distinctPublisherCount(items: FeedItem[]): number {
  const hosts = new Set<string>();
  for (const card of extractCards(items)) {
    for (const src of card.sources ?? []) {
      try {
        if (src.url) hosts.add(new URL(src.url).hostname.replace(/^www\./, ""));
      } catch {
        // ignore unparseable URLs
      }
    }
  }
  return hosts.size;
}

function refreshInBackground(
  topic: string,
  log: { warn: (...args: unknown[]) => void },
): void {
  if (inflightFeed.has(topic)) return;
  const started = Date.now();
  const p = buildFreshFeed(topic)
    .then((feed) => {
      const freshPubs = distinctPublisherCount(feed);
      const existing = cache.get(topic);
      const existingPubs = existing ? distinctPublisherCount(existing.data) : 0;

      const isDegraded = freshPubs < MIN_HEALTHY_PUBLISHERS;
      const shouldKeepExisting = isDegraded && existing && existingPubs > freshPubs;

      if (shouldKeepExisting) {
        // eslint-disable-next-line no-console
        console.log(
          `[prewarm] ${topic} SKIPPED cache write (degraded: ${freshPubs} publishers, ${feed.length} items) — keeping existing (${existingPubs} publishers, ${existing.data.length} items)`,
        );
      } else {
        const repCards = feedToRepCards(existing?.data ?? []);
        const previousFps = new Set(repCards.map(clusterFingerprint));
        cache.set(topic, { at: Date.now(), data: feed });
        persistFeedCache();
        aiPointsQueueFeed(topic, feed);
        // eslint-disable-next-line no-console
        console.log(
          `[prewarm] ${topic} refreshed in ${Date.now() - started}ms (${feed.length} items, ${freshPubs} publishers${isDegraded ? " — DEGRADED but accepted (no prior cache)" : ""})`,
        );
        if (existing) {
          notifyOnNewClusters(feedToRepCards(feed), previousFps).catch(() => {});
        }
      }
      return feed;
    })
    .catch((err) => {
      log.warn({ err, topic }, "background refresh failed");
      return [] as FeedItem[];
    })
    .finally(() => {
      inflightFeed.delete(topic);
    });
  inflightFeed.set(topic, p);
}

// ----- Push notification fan-out -----
// Tracks which cluster fingerprints we've already pushed in the past 24h so we
// never double-notify even if a story stays in the cache across multiple
// refreshes. The fingerprint hashes the cluster's source URLs + headline so it
// is stable across refreshes (unlike StoryCard.id, which uses Date.now()).
// Persist sent-fingerprints to disk so Render restarts don't replay yesterday's
// breaking pushes. Map<fp, sentAtMs> with 24h TTL.
const SENT_FP_PATH = "/tmp/push-sent-fingerprints.json";
const SENT_TTL_MS = 24 * 60 * 60 * 1000;
const sentFingerprints = new Map<string, number>(
  ((): [string, number][] => {
    try {
      const raw = readFileSync(SENT_FP_PATH, "utf8");
      const arr = JSON.parse(raw) as [string, number][];
      const cutoff = Date.now() - SENT_TTL_MS;
      return arr.filter(([, t]) => t > cutoff);
    } catch { return []; }
  })(),
);
function persistSentFingerprints(): void {
  try {
    writeFileSync(SENT_FP_PATH, JSON.stringify([...sentFingerprints.entries()]));
  } catch { /* best effort */ }
}

// Per-token rate limit: max 5 pushes/hour. In-memory rolling window.
const PUSH_RATE_PATH = "/tmp/push-rate-window.json";
const PUSH_RATE_MAX = 5;
const PUSH_RATE_WINDOW_MS = 60 * 60 * 1000;
const pushRateWindow = new Map<string, number[]>(
  ((): [string, number[]][] => {
    try { return JSON.parse(readFileSync(PUSH_RATE_PATH, "utf8")) as [string, number[]][]; }
    catch { return []; }
  })(),
);
function persistPushRate(): void {
  try {
    writeFileSync(PUSH_RATE_PATH, JSON.stringify([...pushRateWindow.entries()]));
  } catch {}
}
// Per-token hourly rate limit removed by request — no volume caps anywhere.
// Dedup (rememberSent fingerprint) + freshness window still prevent duplicate
// and stale sends; this only governs raw volume, which the user wants uncapped.
function tokensUnderLimit(tokens: string[]): string[] {
  return tokens;
}
function recordPushes(tokens: string[]): void {
  const now = Date.now();
  for (const t of tokens) {
    const arr = pushRateWindow.get(t) ?? [];
    arr.push(now);
    pushRateWindow.set(t, arr);
  }
  persistPushRate();
}

// Stable per-STORY signature: the significant headline tokens (stopwords
// stripped), sorted. Deliberately ignores source URLs and word order so that
// the SAME breaking story keeps ONE fingerprint even as more publishers join
// the cluster or the lead headline is reworded between polls — which was
// causing the same breaking push to fire repeatedly.
function storySignature(headline: string): string[] {
  return Array.from(titleTokens(headline ?? "")).sort();
}
function clusterFingerprint(s: StoryCard): string {
  const sig = storySignature(s.headline ?? "").join("|");
  const key = sig || (s.headline ?? "").trim().toLowerCase().slice(0, 200);
  // Include publication day so same-topic stories on different days fire independently
  const day = s.publishedAt ? new Date(s.publishedAt).toISOString().slice(0, 10) : "";
  return createHash("sha256").update(`${key}|${day}`).digest("hex");
}

// NOTE: the signature-based clusterFingerprint above already de-dups the
// "same story, more sources joined" case that caused repeating breaking
// pushes. An additional fuzzy (Jaccard) guard was tried but over-suppressed
// genuinely-new stories, so it was removed — exact signature dedup only.

function rememberSent(fp: string): void {
  // Cheap GC: prune expired entries when the map grows.
  if (sentFingerprints.size > 1000) {
    const cutoff = Date.now() - SENT_TTL_MS;
    for (const [k, v] of sentFingerprints.entries()) {
      if (v < cutoff) sentFingerprints.delete(k);
    }
  }
  sentFingerprints.set(fp, Date.now());
  persistSentFingerprints();
}

function alreadySent(fp: string): boolean {
  const at = sentFingerprints.get(fp);
  if (!at) return false;
  if (Date.now() - at > SENT_TTL_MS) {
    sentFingerprints.delete(fp);
    return false;
  }
  return true;
}

// Breaking News Sensitivity levels. "super-critical" is velocity-based, not
// just a higher source-count bar — a story that slowly accumulates 8 sources
// over 2 hours is NOT super-critical, but one where 6+ independent outlets
// all published within the same 30-minute window is (the whole industry
// scrambling on it at once is a much stronger "this actually matters" signal
// than raw source count alone).
const SUPER_CRITICAL_MIN_SOURCES = 6;
const SUPER_CRITICAL_WINDOW_MS = 30 * 60 * 1000;

// Hard daily cap, separate from the rest of the pipeline's deliberate
// "no volume caps anywhere" policy. That policy makes sense for
// All/Important/Critical (a user picked a bar, every story clearing it is
// wanted), but Super Critical's whole premise is rarity — and the velocity
// heuristic alone doesn't guarantee that: with dozens of outlets now
// wire-republishing within minutes of each other, "6+ sources in 30 min"
// can clear more often in practice than "should not be all articles"
// implies. This caps how many distinct clusters can wear the Super
// Critical badge per rolling 24h, independent of subscriber count.
const SUPER_CRITICAL_DAILY_CAP = 3;
const SUPER_CRITICAL_DAY_MS = 24 * 60 * 60 * 1000;
const SUPER_CRITICAL_RATE_PATH = "/tmp/super-critical-rate.json";
let superCriticalSentAt: number[] = ((): number[] => {
  try { return JSON.parse(readFileSync(SUPER_CRITICAL_RATE_PATH, "utf8")) as number[]; }
  catch { return []; }
})();
function superCriticalCapAvailable(): boolean {
  const cutoff = Date.now() - SUPER_CRITICAL_DAY_MS;
  superCriticalSentAt = superCriticalSentAt.filter((t) => t > cutoff);
  return superCriticalSentAt.length < SUPER_CRITICAL_DAILY_CAP;
}
function recordSuperCriticalSent(): void {
  superCriticalSentAt.push(Date.now());
  try { writeFileSync(SUPER_CRITICAL_RATE_PATH, JSON.stringify(superCriticalSentAt)); } catch {}
}

/** When the story actually broke: the EARLIEST timestamp across its sources.
 *  The freshness gate used to read the cluster representative's publishedAt,
 *  and feedToRepCards picks articles[0] — so a story that broke three days ago
 *  and gained one new article today looked ten minutes old and notified. Age
 *  belongs to the story, not to whichever article happens to lead the cluster. */
function clusterBrokeAt(cluster: StoryCard): number {
  const ts = [
    (cluster as { publishedAt?: string }).publishedAt,
    ...(cluster.sources ?? []).map((x) => x.publishedAt),
  ]
    .map((t) => (t ? Date.parse(t) : NaN))
    .filter((t) => Number.isFinite(t));
  return ts.length > 0 ? Math.min(...ts) : NaN;
}

function isSuperCriticalCluster(cluster: StoryCard): boolean {
  const timestamps = (cluster.sources ?? [])
    .map((s) => (s.publishedAt ? Date.parse(s.publishedAt) : NaN))
    .filter((t) => Number.isFinite(t));
  if (timestamps.length < SUPER_CRITICAL_MIN_SOURCES) return false;
  const span = Math.max(...timestamps) - Math.min(...timestamps);
  if (span > SUPER_CRITICAL_WINDOW_MS) return false;
  // The burst must be happening NOW. Without this, six outlets that piled onto
  // a story last week still counted as super-critical the moment anything
  // nudged the cluster back into the feed — which is exactly the "old alerts"
  // complaint. Super-critical means "this is breaking", not "this once broke".
  return Date.now() - Math.max(...timestamps) <= SUPER_CRITICAL_WINDOW_MS * 2;
}

function sensitivitySatisfied(
  level: string,
  sourceCount: number,
  superCritical: boolean,
  superCriticalCapOk: boolean,
): boolean {
  switch (level) {
    case "all": return sourceCount >= 1;
    case "important": return sourceCount >= 2;
    case "super-critical": return superCritical && superCriticalCapOk;
    case "critical":
    default: return sourceCount >= 3; // also the fallback for unknown/legacy values
  }
}

async function notifyOnNewClusters(
  stories: StoryCard[],
  previousFps: Set<string>,
): Promise<void> {
  // Tag each cluster with its fingerprint so we filter and send-side dedupe
  // using the same key.
  const tagged = stories.map((s) => ({ s, fp: clusterFingerprint(s) }));
  const newClusters = tagged.filter(
    ({ fp }) => !previousFps.has(fp) && !alreadySent(fp),
  );
  if (newClusters.length === 0) return;

  // Lazy-load DB + push sender so this module can boot without a DB at all if
  // it's broken — the news API still works.
  let db: typeof import("@workspace/db").db;
  let notificationPrefsTable: typeof import("@workspace/db").notificationPrefsTable;
  let sendPushToTokens: typeof import("../lib/push-sender").sendPushToTokens;
  try {
    const dbMod = await import("@workspace/db");
    db = dbMod.db;
    notificationPrefsTable = dbMod.notificationPrefsTable;
    const senderMod = await import("../lib/push-sender");
    sendPushToTokens = senderMod.sendPushToTokens;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[push] skipped fan-out (db/sender import failed):", err);
    return;
  }

  // Fetch all opted-in users once. Select only the columns this function needs
  // so a schema migration adding new columns never breaks the notification flow.
  const allPrefs = await db.select({
    token: notificationPrefsTable.token,
    breakingEnabled: notificationPrefsTable.breakingEnabled,
    breakingSensitivity: notificationPrefsTable.breakingSensitivity,
    aiFeedEnabled: notificationPrefsTable.aiFeedEnabled,
    topicsEnabled: notificationPrefsTable.topicsEnabled,
    topicsKeywords: notificationPrefsTable.topicsKeywords,
    favSourcesEnabled: notificationPrefsTable.favSourcesEnabled,
    favSources: notificationPrefsTable.favSources,
  }).from(notificationPrefsTable);
  if (allPrefs.length === 0) return;

  // Breaking News prefs keep their per-user sensitivity level — filtered
  // per-cluster below, not flattened to a single token list like the other
  // categories (which have no sensitivity dimension).
  const breakingPrefs = allPrefs.filter((p) => p.breakingEnabled);
  const aiFeedTokens = allPrefs
    .filter((p) => p.aiFeedEnabled)
    .map((p) => p.token);
  // Topic subs carry favSources too — when non-empty they AND-gate the
  // topic match (Option A: "only push topic-matched stories from my fav
  // publications"). Empty favSources = topic alone fires.
  const topicSubs = allPrefs
    .filter((p) => p.topicsEnabled && p.topicsKeywords.length > 0)
    .map((p) => ({
      token: p.token,
      kws: p.topicsKeywords,
      favSrcs: (p.favSourcesEnabled && Array.isArray(p.favSources))
        ? p.favSources.map((s: string) => s.toLowerCase())
        : [],
    }));
  // (favSourceSubs removed — fav sources are now only an AND-filter inside
  // topicSubs, no standalone fav-source notification stream.)

  const FRESH_MS = 90 * 60 * 1000;
  // No volume caps (per user request): every fresh, non-duplicate cluster that
  // matches a user's prefs is sent. Dedup fingerprint + 90-min freshness are
  // the only gates remaining.
  const DEVANAGARI = /[ऀ-ॿ]/; // Hindi headlines — out of scope, feed already filters.

  // Freshness filter + drop Hindi headlines.
  const fresh = newClusters.filter(({ s }) => {
    const headline = s.headline ?? "";
    const summary = (s as { summary?: string }).summary ?? "";
    if (DEVANAGARI.test(headline) || DEVANAGARI.test(summary)) return false;
    // Age from when the story BROKE, not from its newest article.
    const brokeAt = clusterBrokeAt(s);
    return Number.isFinite(brokeAt) && Date.now() - brokeAt < FRESH_MS;
  });

  // No volume caps anywhere (per user request). Dedup + freshness still apply.
  for (const { s: cluster, fp } of fresh) {
    const sourceCount = cluster.sourceCount ?? cluster.sources?.length ?? 0;
    const superCritical = isSuperCriticalCluster(cluster);
    // Only check/consume the daily cap for clusters that actually clear the
    // velocity bar — avoids pruning the timestamp array on every single
    // cluster when it's irrelevant.
    const superCriticalCapOk = !superCritical || superCriticalCapAvailable();
    // AI Feed alerts (B2 below) have no sensitivity picker of their own —
    // they keep the flat 3+-source bar. Only main Breaking News (B) is
    // gated per-user by Sensitivity now.
    const isBreaking = sourceCount >= 3;
    const primary = cluster.sources?.[0];
    const articlePayload = {
      id: cluster.id,
      headline: cluster.headline,
      summary: (cluster as { summary?: string }).summary ?? "",
      imageUrl: (cluster as { imageUrl?: string }).imageUrl ?? "",
      url: primary?.url ?? "",
      source: primary?.name ?? "",
      publishedAt: (cluster as { publishedAt?: string }).publishedAt ?? "",
    };

    // B) Breaking news: gated per-user by Breaking News Sensitivity
    // (All 1+ / Important 2+ / Critical 3+ / Super Critical — 6+ sources
    // within 30 min), rate-limited per-token.
    const qualifyingBreakingTokens = breakingPrefs
      .filter((p) => sensitivitySatisfied(p.breakingSensitivity, sourceCount, superCritical, superCriticalCapOk))
      .map((p) => p.token);
    if (qualifyingBreakingTokens.length > 0) {
      const allowed = tokensUnderLimit(qualifyingBreakingTokens);
      if (allowed.length > 0) {
        // Consume the daily Super Critical slot here — this cluster cleared
        // the velocity bar AND the cap AND is actually about to send to at
        // least one recipient, so it counts as one of today's uses.
        if (superCritical && superCriticalCapOk) recordSuperCriticalSent();
        // Detect which of the 73 themes the cluster matches so the notif
        // title reads "Breaking · <theme>" instead of just "Breaking".
        const breakingRules = themeRulesFor("breaking");
        const text = `${cluster.headline} ${articlePayload.summary}`;
        let matchedTheme: string | null = null;
        for (const r of breakingRules) {
          if (r.re.test(text)) { matchedTheme = r.name; break; }
        }
        // Backend-side theme mute: drop tokens whose user has muted this theme.
        // The pseudo-theme "Other Breaking" matches anything WITHOUT a theme,
        // letting users silence all unclassified breaking pushes in one toggle.
        const muteKey = matchedTheme ?? "Other Breaking";
        const recipients = allowed.filter(tk => !getMutedThemesForToken(tk).has(muteKey));
        if (recipients.length === 0) continue;
        // Must match the cap, not just the velocity bar — otherwise a
        // cluster over today's cap (so no super-critical-tier subscriber is
        // even in `recipients`) could still badge as "Super Critical" for
        // whichever other-tier recipients matched it via source count.
        const title = superCritical && superCriticalCapOk
          ? (matchedTheme ? `🚨 Super Critical · ${matchedTheme}` : "🚨 Super Critical")
          : (matchedTheme ? `Breaking · ${matchedTheme}` : "Breaking");
        await sendPushToTokens(recipients, {
          title,
          body: cluster.headline,
          data: { kind: "breaking", clusterId: cluster.id, fp, article: articlePayload },
          ...(articlePayload.imageUrl ? { richContent: { image: articlePayload.imageUrl } } : {}),
        });
        recordPushes(recipients);
      }
    }

    // B2) AI Feed alerts — same breaking trigger, deeplinks to AI Feed Deep
    // Dive. This is a BREAKING-tier notification (only fires on isBreaking),
    // so it must NOT be gated by the non-breaking cap — otherwise after 5
    // topic/fav pushes in a tick, AI Feed breaking would be silently dropped
    // (which is exactly the "AI feed notifs dead" symptom). Uncapped like
    // regular breaking; per-token hourly rate-limit still applies.
    if (isBreaking && aiFeedTokens.length > 0) {
      const allowed = tokensUnderLimit(aiFeedTokens);
      if (allowed.length > 0) {
        // Same per-theme title treatment as Main Breaking.
        const breakingRules = themeRulesFor("breaking");
        const text = `${cluster.headline} ${articlePayload.summary}`;
        let matchedTheme: string | null = null;
        for (const r of breakingRules) {
          if (r.re.test(text)) { matchedTheme = r.name; break; }
        }
        const muteKey = matchedTheme ?? "Other Breaking";
        const recipients = allowed.filter(tk => !getMutedThemesForToken(tk).has(muteKey));
        if (recipients.length === 0) continue;
        const title = matchedTheme ? `AI Feed · ${matchedTheme}` : "AI Feed · Breaking";
        await sendPushToTokens(recipients, {
          title,
          body: cluster.headline,
          data: { kind: "ai-feed", clusterId: cluster.id, fp, article: articlePayload },
          ...(articlePayload.imageUrl ? { richContent: { image: articlePayload.imageUrl } } : {}),
        });
        recordPushes(recipients);
      }
    }

    // C) Topic alerts: stars gate by MATCH STRENGTH (relevance signal), not
    // by source coverage — so a niche topic (e.g. ISRO) with one publisher
    // still fires at 5★. Per topic-entry "keyword|Label|stars":
    //   5★ = any single keyword match (headline OR summary)
    //   4★ = headline match OR 2+ summary matches
    //   3★ = headline match required (>=1 in headline)
    //   2★ = 2+ total matches across headline+summary
    //   1★ = 3+ total matches AND cluster is breaking-flagged
    //   0★ = skip
    // Back-compat: 2-field "keyword|label" treated as 3★.
    if (topicSubs.length > 0) {
      const headline = (cluster.headline ?? "").toLowerCase();
      const summary = ((cluster as { summary?: string }).summary ?? "").toLowerCase();
      const category = (cluster.category ?? "").toLowerCase();
      const clusterSrcs = (cluster.sources ?? [])
        .map((s: { name?: string }) => (s.name ?? "").toLowerCase())
        .filter(Boolean);
      const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const labelToTokens = new Map<string, string[]>();

      // Group entries by label so we count matches per topic, not per keyword.
      // Stars come from the label's strongest entry.
      type EntryMatch = { hHits: number; sHits: number; stars: number };
      for (const sub of topicSubs) {
        // Option A AND-gate: when user has fav sources, topic match must
        // ALSO come from one of those sources. Empty favSrcs = no filter.
        if (sub.favSrcs.length > 0) {
          const hit = clusterSrcs.some((s) => sub.favSrcs.includes(s));
          if (!hit) continue;
        }
        const perLabel = new Map<string, EntryMatch>();
        for (const entry of sub.kws as string[]) {
          const parts = entry.split("|");
          const kw = (parts[0] ?? "").toLowerCase().trim();
          const label = (parts[1] ?? "").trim() || "Topic alert";
          const starsRaw = parts[2];
          const stars = starsRaw == null ? 3 : Math.max(0, Math.min(5, parseInt(starsRaw, 10) || 0));
          if (!kw || stars === 0) continue;
          const re = new RegExp(`(?:^|[^a-z0-9])${escapeRe(kw)}(?:[^a-z0-9]|$)`, "gi");
          const hHits = (headline.match(re)?.length ?? 0) + (category.match(re)?.length ?? 0);
          const sHits = summary.match(re)?.length ?? 0;
          if (hHits === 0 && sHits === 0) continue;
          const prev = perLabel.get(label) ?? { hHits: 0, sHits: 0, stars };
          perLabel.set(label, {
            hHits: prev.hHits + hHits,
            sHits: prev.sHits + sHits,
            stars: Math.max(prev.stars, stars),
          });
        }

        // Pick the strongest matched label that also passes its tier.
        let chosen: string | undefined;
        let chosenScore = -1;
        for (const [label, m] of perLabel.entries()) {
          const total = m.hHits + m.sHits;
          let pass = false;
          if (m.stars >= 5) pass = total >= 1;
          else if (m.stars === 4) pass = m.hHits >= 1 || m.sHits >= 2;
          else if (m.stars === 3) pass = m.hHits >= 1;
          else if (m.stars === 2) pass = total >= 2;
          else if (m.stars === 1) pass = total >= 3 && isBreaking;
          if (!pass) continue;
          // Score: prefer higher star, then heavier headline weight.
          const score = m.stars * 100 + m.hHits * 3 + m.sHits;
          if (score > chosenScore) { chosenScore = score; chosen = label; }
        }
        if (chosen) {
          const arr = labelToTokens.get(chosen) ?? [];
          arr.push(sub.token);
          labelToTokens.set(chosen, arr);
        }
      }
      for (const [label, tokens] of labelToTokens.entries()) {
        const allowed = tokensUnderLimit(tokens);
        if (allowed.length === 0) continue;
        await sendPushToTokens(allowed, {
          // Header shows "Topic · Source" so the user sees which starred
          // topic matched AND which publisher it came from.
          title: primary?.name ? `${toTitleCase(label)} · ${primary.name}` : toTitleCase(label),
          body: cluster.headline,
          data: { kind: "topic", topicLabel: label, clusterId: cluster.id, fp, article: articlePayload },
        });
        recordPushes(allowed);
      }
    }

    // (Standalone fav-source notification stream removed.) Favorite sources
    // now serve ONLY as an AND-filter on topic alerts (section C) — picking
    // fav sources no longer blasts every story those publishers post.

    rememberSent(fp);
  }
}

// ----- Cache hydration on boot -----
// We intentionally DO NOT run a background prewarm worker. Refreshes happen
// only on demand: when a user pulls-to-refresh in the app (which sends
// `?refresh=1`) or when the disk cache is empty/stale at request time. This
// keeps Gemini and NewsData spend bounded by actual user activity.
loadFeedCacheFromDisk();
// eslint-disable-next-line no-console
console.log(
  `[boot] feedCache=${cache.size} topics (no background prewarm)`,
);

// Filter clusters down to those that include at least one source matching the
// given source id (e.g. "techcrunch"). Source ids align with the RSS source
// list in TECH_RSS_SOURCES — we match by hostname containment so it works for
// both raw articles and AI-clustered output.
function filterStoriesBySource(
  stories: StoryCard[],
  sourceId: string,
): StoryCard[] {
  const id = sourceId.toLowerCase();
  const rssSource = TECH_RSS_SOURCES.find((s) => s.id === id);
  let matchHost: string | null = null;
  try {
    matchHost = rssSource ? new URL(rssSource.url).hostname.replace(/^www\./, "") : null;
  } catch {
    matchHost = null;
  }
  // Hacker News special case: the feed lives on hnrss.org but story links go
  // to news.ycombinator.com or the original article — so source-filtering by
  // hostname doesn't work. We tag clusters that came from hackernews via the
  // friendly source name instead.
  return stories.filter((story) =>
    (story.sources ?? []).some((src) => {
      const nameMatch =
        rssSource && src.name && src.name.toLowerCase() === rssSource.name.toLowerCase();
      if (nameMatch) return true;
      if (!matchHost) return false;
      try {
        const host = new URL(src.url).hostname.replace(/^www\./, "");
        return host.includes(matchHost) || matchHost.includes(host);
      } catch {
        return false;
      }
    }),
  );
}

router.get("/sources", (_req, res) => {
  res.json({
    sources: TECH_RSS_SOURCES.map((s) => ({ id: s.id, name: s.name })),
  });
});

// Live per-source article count diagnostic — fetches all feeds and returns
// item counts, latency, and status per source. Used for debugging feed health.
router.get("/debug/sources", async (_req, res) => {
  const allSources: RssSource[] = (() => {
    const seen = new Set<string>();
    const out: RssSource[] = [];
    for (const s of [...TECH_RSS_SOURCES, ...ALL_GENERAL_RSS_SOURCES]) {
      if (!seen.has(s.id)) { seen.add(s.id); out.push(s); }
    }
    return out;
  })();

  const started = Date.now();
  const results = await Promise.allSettled(
    allSources.map(async (s) => {
      const t0 = Date.now();
      try {
        const articles = await fetchOneRssFeed(s, "debug");
        return { id: s.id, name: s.name, url: s.url, items: articles.length, latencyMs: Date.now() - t0, status: "ok" };
      } catch (err) {
        return { id: s.id, name: s.name, url: s.url, items: 0, latencyMs: Date.now() - t0, status: err instanceof Error ? err.message : "error" };
      }
    }),
  );

  const rows = results.map(r => r.status === "fulfilled" ? r.value : { items: 0, status: "promise-rejected" });
  rows.sort((a, b) => (b as { items: number }).items - (a as { items: number }).items);
  res.json({ fetchedIn: Date.now() - started, sources: rows });
});

// Cheap cron endpoint — fires breaking-feed refresh in background, returns
// immediately. Designed for cron-job.org (avoids their 30s timeout + body
// size cap from streaming a full feed response).
// Poll every topic feed so a newly-published article in ANY category the user
// cares about (incl. markets + india-politics) gets refreshed → matched →
// pushed. refreshInBackground fires notifyOnNewClusters on genuinely-new ones.
const CRON_POLL_TOPICS = ["breaking", "technology", "geopolitics", "business", "markets", "india-politics"];
let lastCronPollAt = 0;
let cronPollCount = 0;
router.get("/cron/poll", (req, res) => {
  lastCronPollAt = Date.now(); cronPollCount++;
  for (const topic of CRON_POLL_TOPICS) refreshInBackground(topic, req.log);
  res.json({ ok: true });
});
router.post("/cron/poll", (req, res) => {
  lastCronPollAt = Date.now(); cronPollCount++;
  for (const topic of CRON_POLL_TOPICS) refreshInBackground(topic, req.log);
  res.json({ ok: true });
});
// Heartbeat — confirms whether an external cron is actually hitting /cron/poll.
router.get("/cron/status", (_req, res) => {
  res.json({
    lastPollAt: lastCronPollAt ? new Date(lastCronPollAt).toISOString() : null,
    secondsSinceLastPoll: lastCronPollAt ? Math.round((Date.now() - lastCronPollAt) / 1000) : null,
    pollsSinceBoot: cronPollCount,
    bootedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  });
});

// AI usage dashboard — per-model + per-task token totals for today (UTC).
// Why is the fast provider not answering? /ai-usage showed Gemini at 0 calls
// AND 0 errors — i.e. the fetch never completed at all, so nothing was ever
// recorded. This probe separates the possible causes: can we reach the API,
// does the key work, does the configured model exist, and how long does a
// minimal completion actually take.
router.get("/ai-diag", async (req, res) => {
  const full = req.query["full"] === "1";
  const key = process.env["GEMINI_API_KEY"];
  if (!key) {
    res.json({
      ok: false, reason: "GEMINI_API_KEY not set",
      bulk: { configured: hasBulkProvider(), model: MISTRAL_MODEL, lastError: mistralLastErrorBody || null },
    });
    return;
  }
  const out: Record<string, unknown> = { model: GEMINI_MODEL, keyLen: key.length };

  // 1. Can we list models, and is GEMINI_MODEL among them?
  const t0 = Date.now();
  try {
    const r = await withTimeout(15_000, (signal) =>
      fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${key}&pageSize=200`, { signal }));
    const body = (await r.json()) as { models?: Array<{ name?: string }>; error?: { message?: string } };
    const names = (body.models ?? []).map((m) => (m.name ?? "").replace(/^models\//, ""));
    out["listModels"] = {
      status: r.status, ms: Date.now() - t0,
      error: body.error?.message ?? null,
      configuredModelExists: names.includes(GEMINI_MODEL),
      flashLite: names.filter((n) => n.includes("flash") || n.includes("lite")).slice(0, 40),
    };
  } catch (e) {
    out["listModels"] = { ms: Date.now() - t0, error: e instanceof Error ? e.message : String(e) };
  }

  // 2. The OpenAI-compat POST hangs (30s, aborted) even for a 64-token
  // "say ok", while the GET above answers in 150ms. Try the variants that
  // could each explain that: the reasoning_effort field, the auth style,
  // the compat layer itself vs. the native generateContent endpoint, and a
  // different model generation.
  const variants: Array<{ name: string; run: (signal: AbortSignal) => Promise<Response> }> = [
    {
      name: "compat+reasoning_effort",
      run: (signal) => fetch(GEMINI_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: GEMINI_MODEL, max_tokens: 64, temperature: 0.3, reasoning_effort: "low", messages: [{ role: "user", content: "Reply with the single word: ok" }] }),
        signal,
      }),
    },
    {
      name: "compat-no-reasoning",
      run: (signal) => fetch(GEMINI_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: GEMINI_MODEL, max_tokens: 64, temperature: 0.3, messages: [{ role: "user", content: "Reply with the single word: ok" }] }),
        signal,
      }),
    },
    {
      name: "compat-apikey-header",
      run: (signal) => fetch(GEMINI_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ model: GEMINI_MODEL, max_tokens: 64, temperature: 0.3, messages: [{ role: "user", content: "Reply with the single word: ok" }] }),
        signal,
      }),
    },
    {
      name: "compat-2.5-flash-lite",
      run: (signal) => fetch(GEMINI_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: "gemini-2.5-flash-lite", max_tokens: 64, temperature: 0.3, messages: [{ role: "user", content: "Reply with the single word: ok" }] }),
        signal,
      }),
    },
    {
      name: "native-generateContent",
      run: (signal) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents: [{ parts: [{ text: "Reply with the single word: ok" }] }], generationConfig: { maxOutputTokens: 64, temperature: 0.3 } }),
        signal,
      }),
    },
  ];
  const results: Record<string, unknown> = {};
  // Default: NO generate calls. Polling this route while waiting for a deploy
  // was itself burning the free-tier request quota and causing the 429s.
  for (const v of full ? variants : []) {
    const tv = Date.now();
    try {
      const r = await withTimeout(20_000, v.run);
      const txt = await r.text();
      results[v.name] = { status: r.status, ms: Date.now() - tv, body: txt.slice(0, 2500) };
    } catch (e) {
      results[v.name] = { ms: Date.now() - tv, error: e instanceof Error ? e.message : String(e) };
    }
  }
  out["completion"] = results;

  // 3. Which Gemini model actually returns? Rejections come back in
  // 13-309ms, so the hang is specific to generating with
  // gemini-3.5-flash-lite (it hangs on the native endpoint too). Sweep the
  // account's other flash/lite models with a tiny prompt and short budget.
  const candidates = [
    "gemini-flash-lite-latest", "gemini-3.1-flash-lite", "gemini-3.5-flash",
    "gemini-flash-latest", "gemini-3-flash-preview", "gemini-2.5-flash", "gemini-3.6-flash",
  ];
  const sweep: Record<string, unknown> = {};
  for (const m of full ? candidates : []) {
    const tm = Date.now();
    try {
      const r = await withTimeout(9000, (signal) => fetch(GEMINI_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: m, max_tokens: 32, temperature: 0.3, messages: [{ role: "user", content: "Reply with the single word: ok" }] }),
        signal,
      }));
      const j = (await r.json()) as { choices?: Array<{ message?: { content?: string } }>; error?: { message?: string } };
      sweep[m] = { status: r.status, ms: Date.now() - tm, content: j.choices?.[0]?.message?.content ?? null, error: j.error?.message?.slice(0, 160) ?? null };
    } catch (e) {
      sweep[m] = { ms: Date.now() - tm, error: e instanceof Error ? e.message : String(e) };
    }
  }
  out["modelSweep"] = sweep;

  out["pausedForMs"] = Math.max(0, sambaPausedUntil - Date.now());
  out["fastTokens"] = fastTokens;
  out["consecutiveFails"] = fastConsecutiveFails;
  out["lastFailReason"] = fastLastFailReason;
  out["bulk"] = {
    configured: hasBulkProvider(),
    model: MISTRAL_MODEL,
    pausedForMs: Math.max(0, mistralPausedUntil - Date.now()),
    lastError: mistralLastErrorBody || null,
    lastRawSample: mistralLastRawSample || null,
    lastEmpty: mistralLastEmpty || null,
    accepted: bulkAccepted,
    rejected: bulkRejections,
    role: "classification only (clustering, theme-assign) — not reader-facing prose",
  };
  out["grounding"] = { served: groundedServed, ungrounded: ungroundedServed };
  out["briefingLastBatch"] = briefingLastBatch || null;
  out["dailyBudget"] = {
    [GROQ_MODEL]: modelHasDailyBudget(GROQ_MODEL) ? "ok" : "exhausted until UTC midnight",
    [GROQ_MODEL_FAST]: modelHasDailyBudget(GROQ_MODEL_FAST) ? "ok" : "exhausted until UTC midnight",
  };
  if (full && hasBulkProvider()) {
    const bulkOut = out["bulk"] as Record<string, unknown>;
    const mKey = process.env["MISTRAL_API_KEY"] ?? "";
    bulkOut["keyLen"] = mKey.length;

    // Does the KEY work, independently of inference quota? GET /v1/models does
    // not consume quota, so a 200 here next to a 429 on chat/completions means
    // auth is fine and the plan simply has no allowance — the same split that
    // showed Gemini's model was dead rather than our transport.
    const tm = Date.now();
    try {
      const r = await withTimeout(15_000, (signal) =>
        fetch("https://api.mistral.ai/v1/models", {
          headers: { Authorization: `Bearer ${mKey}` }, signal,
        }));
      const body = (await r.json()) as { data?: Array<{ id?: string }>; message?: string };
      const ids = (body.data ?? []).map((m) => m.id ?? "");
      bulkOut["listModels"] = {
        status: r.status, ms: Date.now() - tm,
        count: ids.length,
        configuredModelExists: ids.includes(MISTRAL_MODEL),
        sample: ids.filter((i) => i.includes("small") || i.includes("medium") || i.includes("large") || i.includes("ministral")).slice(0, 12),
        error: r.ok ? null : String(body.message ?? "").slice(0, 200),
      };
    } catch (e) {
      bulkOut["listModels"] = { ms: Date.now() - tm, error: e instanceof Error ? e.message : String(e) };
    }

    // Free mode reported x-ratelimit-limit-req-minute: 0 for mistral-small.
    // Limits are per organization AND per model, so sweep a few cheaper ones:
    // if any returns non-zero we have a usable free bulk tier after all.
    const mCandidates = ["ministral-3b-latest", "ministral-8b-latest", "open-mistral-nemo", "mistral-medium-latest"];
    const mSweep: Record<string, unknown> = {};
    for (const m of mCandidates) {
      const tc = Date.now();
      try {
        const r = await withTimeout(12_000, (signal) => fetch(MISTRAL_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${mKey}` },
          body: JSON.stringify({ model: m, max_tokens: 16, temperature: 0.3, messages: [{ role: "user", content: "Reply with the single word: ok" }] }),
          signal,
        }));
        const txt = await r.text();
        const lim = r.headers.get("x-ratelimit-limit-req-minute");
        mSweep[m] = { status: r.status, ms: Date.now() - tc, limitReqMinute: lim, body: txt.slice(0, 160) };
      } catch (e) {
        mSweep[m] = { ms: Date.now() - tc, error: e instanceof Error ? e.message : String(e) };
      }
    }
    bulkOut["modelSweep"] = mSweep;

    // Raw completion attempt, keeping the rate-limit headers — they carry the
    // account's actual ceilings, which the public docs disagree about.
    const tb = Date.now();
    try {
      const r = await withTimeout(20_000, (signal) =>
        fetch(MISTRAL_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${mKey}` },
          body: JSON.stringify({
            model: MISTRAL_MODEL, max_tokens: 16, temperature: 0.3,
            messages: [{ role: "user", content: "Reply with the single word: ok" }],
          }),
          signal,
        }));
      const txt = await r.text();
      const headers: Record<string, string> = {};
      r.headers.forEach((v, k) => { if (/ratelimit|retry-after/i.test(k)) headers[k] = v; });
      bulkOut["probe"] = { status: r.status, ms: Date.now() - tb, body: txt.slice(0, 400), rateHeaders: headers };
    } catch (e) {
      bulkOut["probe"] = { ms: Date.now() - tb, error: e instanceof Error ? e.message : String(e) };
    }
  }
  out["lastErrorBody"] = fastLastErrorBody;
  res.json(out);
});

router.get("/ai-usage", (_req, res) => {
  const TASK_LABELS: Record<string, string> = {
    deepdive: "Deep Dive",
    "cluster-enrich": "Cluster headlines + summaries",
    "article-summary-feed": "Article 25-word summaries",
    "theme-assign": "Theme tagging (collections)",
    "theme-summary": "Theme 20-word AI summary",
    "cluster-summary": "Cluster summaries (old)", "cluster-labels": "Cluster labels (For You)",
    "article-summary": "Article summary (5Ws/ELI5)", qna: "Follow-up Q&A",
    questions: "Suggested questions", qa: "Article Q&A",
    clustering: "Cluster headlines", "cluster-indices": "Cluster grouping", other: "Other",
  };
  const MODEL_ROLE: Record<string, string> = {
    "openai/gpt-oss-120b": "Summaries + Deep Dive + Q&A (Groq)",
    "openai/gpt-oss-20b": "Clustering · last-resort",
    "gemini-3.6-flash": "Rescue only — 20 requests/day (Gemini)",
    [MISTRAL_MODEL]: "Clustering + theme labels only (Mistral)",
    "gpt-oss-120b": "Summaries + Deep Dive (SambaNova)",
    "Meta-Llama-3.3-70B-Instruct": "Feed card summaries (SambaNova bulk)",
    "meta-llama/llama-4-scout-17b-16e-instruct": "RETIRED by Groq",
  };
  const KNOWN_MODELS = hasBulkProvider()
    ? [MISTRAL_MODEL, GROQ_MODEL, GROQ_MODEL_FAST, GEMINI_MODEL]
    : [GEMINI_MODEL, GROQ_MODEL, GROQ_MODEL_FAST];
  // Provider + $/1M tokens, so the dashboard can show spend and group by vendor.
  const PROVIDER: Record<string, { name: string; inRate: number; outRate: number }> = {
    "gemini-3.6-flash": { name: "Gemini", inRate: 0, outRate: 0 },
    [MISTRAL_MODEL]: { name: "Mistral", inRate: 0, outRate: 0 },
    "openai/gpt-oss-120b": { name: "Groq", inRate: 0, outRate: 0 },
    "openai/gpt-oss-20b": { name: "Groq", inRate: 0, outRate: 0 },
    "gpt-oss-120b": { name: "SambaNova", inRate: 0.35, outRate: 0.75 },
    "Meta-Llama-3.3-70B-Instruct": { name: "SambaNova", inRate: 0.60, outRate: 1.20 },
  };
  const TIER: Record<string, string> = {
    [MISTRAL_MODEL]: "labels",
    "openai/gpt-oss-120b": "primary",
    "openai/gpt-oss-20b": "background",
    "gemini-3.6-flash": "rescue",
  };
  const allModels = Array.from(new Set([...KNOWN_MODELS, ...Object.keys(aiUsageByModel)]));
  const models = allModels.map((model) => {
    const m = aiUsageByModel[model] ?? { tokens: 0, calls: 0, errors: 0, ms: 0, msCalls: 0, hourly: Array(24).fill(0) as number[], tasks: {} };
    const limit = GROQ_TPD_LIMITS[model] ?? null;
    // Gemini's 20/day is not a guess — its own 429 reports
    // GenerateRequestsPerDayPerProjectPerModel-FreeTier = 20.
    const REQ_LIMITS: Record<string, number> = { "openai/gpt-oss-20b": 14400, "openai/gpt-oss-120b": 1000, "gemini-3.6-flash": 20, "gpt-oss-120b": 12000, "Meta-Llama-3.3-70B-Instruct": 48000, [MISTRAL_MODEL]: 188 * 60 * 24 };
    const REQ_LIMIT = REQ_LIMITS[model] ?? 1000;
    const prov = PROVIDER[model] ?? { name: "—", inRate: 0, outRate: 0 };
    // Assume a 65/35 input/output split — matches observed summary traffic.
    const cost = (m.tokens * 0.65 * prov.inRate + m.tokens * 0.35 * prov.outRate) / 1e6;
    const ok = m.calls - m.errors;
    return {
      model,
      provider: prov.name,
      tier: TIER[model] ?? "—",
      role: MODEL_ROLE[model] ?? "—",
      tokensUsed: m.tokens,
      tokensLimit: limit,
      pct: limit ? Math.min(100, Math.round((m.tokens / limit) * 100)) : null,
      calls: m.calls,
      requestsLimit: REQ_LIMIT,
      requestsPct: REQ_LIMIT ? Math.min(100, Math.round((m.calls / REQ_LIMIT) * 100)) : null,
      errors: m.errors,
      successPct: m.calls ? Math.round((ok / m.calls) * 100) : null,
      avgMs: m.msCalls ? Math.round(m.ms / m.msCalls) : null,
      avgTokens: ok ? Math.round(m.tokens / ok) : null,
      costUsd: Number(cost.toFixed(4)),
      free: prov.inRate === 0 && prov.outRate === 0,
      hourly: m.hourly,
      tasks: Object.entries(m.tasks)
        .map(([task, t]) => ({
          task, label: TASK_LABELS[task] ?? task,
          tokens: t.tokens, calls: t.calls, errors: t.errors,
          avgMs: t.msCalls ? Math.round(t.ms / t.msCalls) : null,
        }))
        .sort((a, b) => b.tokens - a.tokens),
    };
  }).sort((a, b) => b.tokensUsed - a.tokensUsed);
  const totalTokens = models.reduce((s, m) => s + m.tokensUsed, 0);
  const totalCalls = models.reduce((s, m) => s + m.calls, 0);
  const totalErrors = models.reduce((s, m) => s + m.errors, 0);
  const totalCost = Number(models.reduce((s, m) => s + m.costUsd, 0).toFixed(4));
  const timed = models.filter((m) => m.avgMs != null);
  const weighted = timed.reduce((s, m) => s + (m.avgMs as number) * m.calls, 0);
  const timedCalls = timed.reduce((s, m) => s + m.calls, 0);
  // Roll per-task rows up across models so the UI can show "where AI time goes"
  // independently of which provider happened to serve each call.
  const byTask: Record<string, { task: string; label: string; tokens: number; calls: number; errors: number }> = {};
  for (const m of models) {
    for (const t of m.tasks) {
      const b = (byTask[t.task] ??= { task: t.task, label: t.label, tokens: 0, calls: 0, errors: 0 });
      b.tokens += t.tokens; b.calls += t.calls; b.errors += t.errors;
    }
  }
  res.json({
    day: aiUsageDay,
    totalTokens, totalCalls, totalErrors, totalCost,
    successPct: totalCalls ? Math.round(((totalCalls - totalErrors) / totalCalls) * 100) : null,
    avgMs: timedCalls ? Math.round(weighted / timedCalls) : null,
    activeModels: models.filter((m) => m.calls > 0).length,
    tasks: Object.values(byTask).sort((a, b) => b.calls - a.calls),
    models,
    note: "In-memory; resets on server restart. Limits are free-tier approximations.",
  });
});

const questionsCache = new Map<string, { questions: { text: string; accent: string }[]; ts: number }>();
const QUESTIONS_TTL_MS = 30 * 60 * 1000;

const Q_ACCENTS = ['#9b7cff', '#5b9fef', '#34c468', '#ff9a00', '#ff6b6b'];

router.get("/questions", async (req, res) => {
  const now = Date.now();
  const hit = questionsCache.get('v1');
  if (hit && now - hit.ts < QUESTIONS_TTL_MS) {
    res.json({ questions: hit.questions, cached: true }); return;
  }
  try {
    const breakingEntry = cache.get('breaking');
    if (!breakingEntry?.data?.length) { res.json({ questions: [], cached: false }); return; }
    const headlines = breakingEntry.data.slice(0, 12).map((item: any) =>
      item.clusterLabel || item.headline || item.articles?.[0]?.headline || ''
    ).filter(Boolean).slice(0, 10).join('\n');

    const prompt = `You are a curious, intelligent reader. Based on these current news headlines, generate exactly 5 probing questions that a smart person would genuinely want answered. Be specific — not "What is happening?" but "Why is Iran rushing to sign now?". Return JSON only:
{"questions":["<specific question>","<specific question>","<specific question>","<specific question>","<specific question>"]}

Headlines:
${headlines}`;

    const raw = await callGroq(prompt, 400, { model: GROQ_MODEL, task: 'questions', jsonMode: true });
    const parsed = JSON.parse(raw.replace(/```json|```/g, '').trim()) as { questions?: string[] };
    const qs = (parsed.questions ?? []).filter((q): q is string => typeof q === 'string' && q.length > 0).slice(0, 5);
    const result = qs.map((text, i) => ({ text, accent: Q_ACCENTS[i % Q_ACCENTS.length] }));
    if (result.length > 0) questionsCache.set('v1', { questions: result, ts: now });
    res.json({ questions: result, cached: false });
  } catch (err) {
    req.log?.error?.({ err }, 'questions failed');
    res.json({ questions: [], error: true });
  }
});

router.get("/qa", async (req, res) => {
  const q = String(req.query['q'] ?? '').trim();
  if (!q) { res.status(400).json({ error: 'q required' }); return; }
  try {
    const breakingEntry = cache.get('breaking');
    const context = (breakingEntry?.data ?? []).slice(0, 8).map((item: any) => {
      const h = item.clusterLabel || item.headline || item.articles?.[0]?.headline || '';
      const s = item.summary || item.articles?.[0]?.summary || '';
      return `${h}. ${s}`;
    }).join('\n\n').slice(0, 1800);

    // No grounding rule at all previously — general "answer based on recent
    // news" with zero instruction against inventing facts, and zero date
    // anchor (same hallucination class fixed elsewhere: a model with no
    // date defaults to stale training-data assumptions, e.g. current vs.
    // former officeholders).
    const prompt = `You are a concise news analyst. Answer the question using ONLY the recent news context below — do not invent facts, figures, or names that aren't in it. If the context doesn't cover the question, say so briefly rather than filling in from assumption. For anyone's title or role (President, CEO, etc.), use only what the context states — your own knowledge of who currently holds a role may predate today. Today's date: ${new Date().toDateString()}. Be direct and specific. 80-120 words max.

Question: ${q}

Recent news context:
${context}

Answer:`;

    const answer = await callGroq(prompt, 220, { model: GROQ_MODEL_QUALITY, task: 'qa' });
    res.json({ answer: answer.trim() });
  } catch (err) {
    req.log?.error?.({ err }, 'qa failed');
    res.status(502).json({ error: 'AI unavailable' });
  }
});

// ── Briefing for the day ────────────────────────────────────────────────────
// Was built entirely on the client: 6 feed fetches + 30 separate /ai-summary
// calls, per device. Opening it on a phone and a laptop spent the whole AI
// budget twice for byte-identical output, and a cold build took 60-120s.
//
// Server-side it costs one shared build per window:
//   - ranking reads the in-memory feed cache, so the 6 HTTP hops disappear
//   - summaries go out in batches of 10, which cuts requests 10x AND tokens
//     ~2.4x (the ~500-token prompt preamble is sent once per batch instead of
//     once per article — and gpt-oss-20b's ceiling is tokens-PER-MINUTE, so
//     only a token reduction actually buys headroom)
//   - batches round-robin across models, because each model has its own TPM
//     bucket and therefore they genuinely run in parallel
//   - the finished briefing is cached for every device, not per browser
const BRIEFING_AREAS: Array<{ key: string; topic: string }> = [
  { key: "breaking", topic: "breaking" },
  { key: "india", topic: "india-politics" },
  { key: "world", topic: "geopolitics" },
  { key: "markets", topic: "markets" },
  { key: "tech", topic: "technology" },
  { key: "business", topic: "business" },
];
// "Breaking" is an urgency flag, not a subject: its feed repeats what the
// others carry, and claiming in display order tagged 23 of 30 cards Breaking.
// Specific subjects claim first; Breaking keeps only what nothing else ran.
const BRIEFING_CLAIM_ORDER = ["india", "world", "markets", "tech", "business", "breaking"];
const BRIEFING_TARGET = 30;
// Reader-selectable sizes. The ranking always runs over the full thirty —
// that part costs no AI — but the SUMMARIES only get written for the slice
// asked for, so picking 5 really does spend a sixth of the tokens rather
// than quietly generating thirty and showing five.
const BRIEFING_COUNTS = [5, 10, 15, 20, 25, 30];
const BRIEFING_PER_AREA_CAP = 7;
// Six, not ten. A ten-article call is a ~5k-token spike and two of three such
// batches threw outright; six keeps each call near 3k so a wave of two stays
// inside gpt-oss-20b's 8k tokens-per-minute ceiling.
const BRIEFING_BATCH_SIZE = 6;
const BRIEFING_TTL_MS = 6 * 60 * 60 * 1000;
const BRIEFING_WINDOWS = [6, 12, 24, 48, 72];
// A cold feed build can take 30s+. The ranked list is worth more on time with
// five areas than late with six, and the build that is still running populates
// the cache for next time regardless.
const BRIEFING_FEED_TIMEOUT_MS = 12_000;
// Only used when the fast pass produced nothing at all, i.e. the very first
// build on a fresh container. Better a slow briefing than an empty one.
const BRIEFING_FEED_COLD_TIMEOUT_MS = 45_000;
// Weights sum to 100. Corroboration leads: how many distinct outlets
// independently ran a story is the best available proxy for "this mattered",
// and it is the one signal a reader cannot see from a single card.
const BW_CORROBORATION = 45, BW_SOURCE = 22, BW_FRESHNESS = 18, BW_SIGNAL = 15;

// The client-side build filtered these out before ranking and the server copy
// did not, so rank 1 came back as a Devanagari live-blog. Ported from the web
// app's contentFilters so both paths agree on what is not a story.
const BRIEF_DEVANAGARI_RE = /[\u0900-\u097F]/;
const BRIEF_BLOCKED_RE = /\b(promo.?codes?|coupons?|discounts?|cashback|voucher|sale.?offer|deal.?alert|exclusive.?deal|special.?offer|affiliate|flat \d+%|flash sale|best deals?|top deals?|limited.{0,8}offer|get \d+% off|save \d+%|\d+%\s*off|price drops?|price cut|lowest price|best price|launched at|starts at rs|starts at \$|goes on sale|specs leak|hands.?on review|camera test|unboxing|vs comparison|budget phone|gadget deal|record low price|all.?time low|exchange offer|now cheaper|buying guide|we tested|best gadgets|best gifts)\b/i;
const BRIEF_LIVE_BLOG_RE = /\blive (updates?|blog)\b|\bupdates? live\b/i;
// The deals blocklist above catches commerce, but the tech briefing was still
// topped by things that are not news at all. Observed on a real build:
//   #1  "The Best AirPods Cases We've Used In Our Day-to-Day Lives (2026)"
//   #10 "Ember's new mug makes my nightly tea ritual even better"
//   #12 "Matthew Prince on why Cloudflare offers a free version (2016)"
// Three distinct kinds of non-news, so three tests rather than one big regex:
// shopping roundups, first-person product reviews, and reposted archive
// pieces. A thin area like tech has few real stories, so anything that slips
// through does not land at #20 — it lands at #1.
// "Best Buy reports a drop in revenue" is a real story, so a bare leading
// "Best" cannot be the test. A roundup announces itself: the definite article
// ("The Best AirPods Cases"), a count ("Best 10 Phones", "The 5 Best Laptops")
// or a year ("Best Headphones of 2026").
const BRIEF_ROUNDUP_RE = /^the\s+(best|top|worst)\b|^(best|top|worst)\s+\d|^the\s+\d+\s+(best|top|worst)\b|\b(best|top)\b.{0,30}\bof\s+20\d{2}\b/i;
const BRIEF_ROUNDUP_ANY_RE = /\b(best .{0,24}(we|you|i)['’]?(ve|d)? (used|tried|tested|found)|our favou?rites?|we tried|roundup|gift guide|buyer['’]?s guide|everything you need to know|here['’]?s everything)\b/i;
// First person about a product is a review column, not reporting.
// "review:" needs its own branch WITHOUT a trailing \b — a word boundary after
// a colon can only match before a word character, and a headline colon is
// always followed by a space, so "G2 review: Privacy-first smart glasses" and
// "Projector Review: Looks Great" both slipped straight through.
const BRIEF_REVIEW_RE = /\breview\s*:|\b(my (nightly|morning|daily|favou?rite)|makes my \w+|i (tried|tested|switched|spent)|hands.?on)\b/i;
// "(2016)" — Hacker News and similar resurface old essays; publishedAt is the
// repost date, so the window filter cannot see how old the piece really is.
const BRIEF_ARCHIVE_RE = /\((19|20)\d{2}\)\s*$/;
// Wired-style product pieces put the year mid-headline: "Best Microsoft
// Surface Laptop (2026): Which Models to Buy and Avoid", "Greenlight Family
// Hub (2026): Finally, a Digital Wall Calendar". A "(year):" followed by a
// subtitle is a review or buying guide, never a news report.
const BRIEF_PRODUCT_GUIDE_RE = /\((19|20)\d{2}\)\s*:|\b(which|what)\b.{0,24}\b(to buy|should you buy)\b|\bbuy and avoid\b|\bmodels? to buy\b/i;
// Spec-sheet launch posts announce themselves in numbers: "launched with
// 185Hz display, RGB water cooling and 8,400mAh battery: check prices and top
// features". Keyed on the spec tokens rather than the word "launch", so
// "Meta launches an ad product" and "Tesla plans to sell Cybercabs" — real
// business stories — are untouched.
const BRIEF_SPEC_SHEET_RE = /\b\d[\d,.]*[\s-]?(mah|nits|hz\b|mp camera|megapixel)|\b\d+[\s-]?(gb|tb)[\s-]?(ram|storage)\b|\bcheck (the )?prices?\b|\btop features\b|\bspecs?\b.{0,16}\b(leak\w*|reveal\w*|confirm\w*)\b|\b(price|pricing)\b.{0,20}\b(india|launch)\b/i;
function briefIsJunk(headline: string): boolean {
  if (!headline) return true;
  if (BRIEF_DEVANAGARI_RE.test(headline)) return true;
  if (BRIEF_BLOCKED_RE.test(headline)) return true;
  if (isCommerceArticle({ title: headline } as NewsDataArticle)) return true;
  // Live blogs are a rolling feed, not a story: they have no stable summary and
  // read as nonsense a few hours later, which is the whole life of a briefing.
  if (BRIEF_LIVE_BLOG_RE.test(headline)) return true;
  if (BRIEF_ROUNDUP_RE.test(headline) || BRIEF_ROUNDUP_ANY_RE.test(headline)) return true;
  if (BRIEF_REVIEW_RE.test(headline)) return true;
  if (BRIEF_PRODUCT_GUIDE_RE.test(headline)) return true;
  if (BRIEF_SPEC_SHEET_RE.test(headline)) return true;
  if (BRIEF_ARCHIVE_RE.test(headline)) {
    const year = Number(headline.match(/\((19|20)(\d{2})\)\s*$/)?.slice(1).join("") ?? 0);
    if (year && year < new Date().getFullYear()) return true;
  }
  return false;
}

const BRIEF_TIER_1 = new Set(["Reuters", "AP", "Associated Press", "BBC", "BBC World", "AFP", "Bloomberg",
  "The New York Times", "NYT World", "The Washington Post", "Financial Times", "The Wall Street Journal", "The Guardian"]);
const BRIEF_TIER_2 = new Set(["TechCrunch", "The Verge", "Ars Technica", "Wired", "CNBC", "CNBC TV18", "CNN",
  "Al Jazeera", "NPR", "NPR World", "Forbes", "Time", "NDTV", "Hindustan Times", "The Hindu", "Indian Express",
  "Economic Times", "Livemint", "Mint", "The Print", "Scroll.in", "India Today"]);
function briefSourceWeight(name?: string): number {
  if (!name) return 0.3;
  if (BRIEF_TIER_1.has(name)) return 1.0;
  if (BRIEF_TIER_2.has(name)) return 0.7;
  return 0.3;
}
function briefTierLabel(w: number): string {
  return w >= 1 ? "wire/major outlet" : w >= 0.7 ? "established outlet" : "smaller outlet";
}
function briefAgeHours(iso?: string): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (Date.now() - t) / 3_600_000);
}
function briefAgoLabel(h: number): string {
  if (!Number.isFinite(h)) return "undated";
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m ago`;
  if (h < 24) return `${Math.round(h)}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

type BriefFactor = { key: string; label: string; detail: string; points: number; max: number };
type BriefItem = {
  id: string; rank: number; area: string; score: number;
  factors: BriefFactor[]; why: string;
  outlets: number; hoursOld: number;
  headline: string; summary: string; imageUrl: string | null;
  publishedAt: string; sourceName: string; url: string;
  // Full list, not just the first: the Article screen renders referenced
  // sources, and sending only sourceName/url would quietly degrade it.
  sources: Source[];
  aiSummary: string; summaryFailed: boolean;
};
type BriefingSnapshot = { builtAt: number; windowHours: number; items: BriefItem[]; poolSize: number; area?: string };
const briefingCache = new Map<string, BriefingSnapshot>();
const briefingFilling = new Set<string>();
let briefingLastBatch = "";

// In-memory only meant every restart discarded thirty finished summaries and
// forced a cold rebuild — which, because a cold build also triggers the feed
// enrichment storm, is precisely when summaries fail. The feed cache already
// persists this way; the briefing is far more expensive to rebuild than the
// feed, so it had the weaker guarantee exactly backwards.
const BRIEFING_DISK_PATH = "/tmp/particle-briefing-cache.json";
function persistBriefings(): void {
  const out: Record<string, BriefingSnapshot> = {};
  for (const [k, v] of briefingCache.entries()) out[k] = v;
  safeWriteJson(BRIEFING_DISK_PATH, out);
}
function loadBriefingsFromDisk(): void {
  const snapshot = safeReadJson<Record<string, BriefingSnapshot>>(BRIEFING_DISK_PATH);
  if (!snapshot) return;
  const today = new Date().toISOString().slice(0, 10);
  for (const [k, v] of Object.entries(snapshot)) {
    // Yesterday's briefing is not worth restoring; the key is day-scoped.
    if (k.startsWith(today) && Array.isArray(v?.items) && v.items.length > 0) briefingCache.set(k, v);
  }
}
// Must run AFTER briefingCache is initialised — calling it up with
// loadFeedCacheFromDisk() would hit the const's temporal dead zone and crash
// the process on boot.
loadBriefingsFromDisk();
const briefingInflight = new Map<string, Promise<BriefingSnapshot>>();

function briefScore(card: StoryCard, outlets: number, windowHours: number) {
  const hours = briefAgeHours(card.publishedAt);
  const corrob = Math.min(1, Math.log(outlets + 1) / Math.log(11));
  const quality = briefSourceWeight(card.sources?.[0]?.name);
  const fresh = Number.isFinite(hours) ? Math.exp(-hours * Math.LN2 / Math.max(1, windowHours / 2)) : 0;
  const signal = card.isBreaking ? 1 : card.isDeveloping ? 0.6 : card.isTrending ? 0.4 : 0;
  const factors: BriefFactor[] = [
    { key: "corroboration", label: "Corroboration", detail: outlets === 1 ? "single outlet so far" : `${outlets} outlets running it`, points: corrob * BW_CORROBORATION, max: BW_CORROBORATION },
    { key: "source", label: "Source weight", detail: `${card.sources?.[0]?.name ?? "unknown source"} — ${briefTierLabel(quality)}`, points: quality * BW_SOURCE, max: BW_SOURCE },
    { key: "freshness", label: "Freshness", detail: `${briefAgoLabel(hours)}, in a ${windowHours}h window`, points: fresh * BW_FRESHNESS, max: BW_FRESHNESS },
    { key: "signal", label: "Editorial signal", detail: card.isBreaking ? "flagged breaking" : card.isDeveloping ? "flagged developing" : card.isTrending ? "trending" : "no special flag", points: signal * BW_SIGNAL, max: BW_SIGNAL },
  ];
  return { score: factors.reduce((a, f) => a + f.points, 0), factors, outlets, hoursOld: hours };
}

function briefWhy(factors: BriefFactor[], card: StoryCard, outlets: number, hours: number): string {
  const ordered = factors.slice().sort((a, b) => b.points - a.points);
  const strong = (f: BriefFactor): string => {
    if (f.key === "corroboration") return outlets === 1 ? "just one outlet has it so far" : `${outlets} outlets are running it independently`;
    if (f.key === "source") return `${card.sources?.[0]?.name ?? "the source"} is a ${briefTierLabel(briefSourceWeight(card.sources?.[0]?.name))}`;
    if (f.key === "freshness") return `it broke ${briefAgoLabel(hours)}`;
    return card.isBreaking ? "it is flagged breaking" : card.isDeveloping ? "it is still developing" : card.isTrending ? "it is trending" : "it carries no urgency flag";
  };
  const weak = (f: BriefFactor): string => {
    if (f.key === "corroboration") return "no second outlet has picked it up yet";
    if (f.key === "source") return `${card.sources?.[0]?.name ?? "the source"} is a ${briefTierLabel(briefSourceWeight(card.sources?.[0]?.name))}`;
    if (f.key === "freshness") return `it is already ${briefAgoLabel(hours)}`;
    return "it carries no urgency flag";
  };
  const lead = ordered[0]!, second = ordered[1]!, weakest = ordered[ordered.length - 1]!;
  const limiter = weakest.points < weakest.max * 0.2 && weakest.key !== lead.key && weakest.key !== second.key
    ? ` Not higher because ${weak(weakest)}.` : "";
  return `${strong(lead)}, and ${strong(second)}.${limiter}`;
}

/** Cached feed for one topic, built on demand — no HTTP hop. */
async function briefingFeedFor(topic: string, fresh = false): Promise<FeedItem[]> {
  const cached = cache.get(topic);
  // Regenerate used to re-rank the SAME cached articles, so it returned an
  // identical list and looked like it had done nothing. With fresh=true the
  // topic feed is rebuilt first, which is the only way a rebuild can pick up
  // stories published since the last one.
  if (!fresh) {
    if (cached && Date.now() - cached.at < ttlFor(topic)) return cached.data;
    if (cached) return cached.data; // stale is fine for a 6h briefing
  }
  let p = inflightFeed.get(topic);
  if (!p) {
    p = buildFreshFeed(topic, fresh)
      .then((feed) => { cache.set(topic, { at: Date.now(), data: feed }); return feed; })
      .finally(() => { inflightFeed.delete(topic); });
    inflightFeed.set(topic, p);
  }
  // On a forced rebuild, an empty or failed fetch must fall back to whatever
  // was cached — a refresh should never leave the reader with less.
  try { const f = await p; return f.length > 0 ? f : (cached?.data ?? []); }
  catch { return cached?.data ?? []; }
}

/** One AI call writes summaries for up to BRIEFING_BATCH_SIZE articles. */
async function briefingBatchSummaries(
  batch: BriefItem[], model: string, log: { warn: (o: unknown, m: string) => void },
): Promise<void> {
  const articles = batch
    .map((it, i) => `[${i}] HEADLINE: ${it.headline}\nTEXT: ${(it.summary || "").slice(0, 700)}`)
    .join("\n\n");
  const prompt = `You are a news editor. Write a summary for EACH of the ${batch.length} articles below.

Return ONLY valid JSON, no markdown fences, no prose:
{"summaries":{"0":"<summary for article 0>","1":"<summary for article 1>"}}

Rules:
- One entry per article index, EXACTLY ${batch.length} entries, keys "0" to "${batch.length - 1}".
- Each summary is 60-100 words of plain journalistic prose. No bullets, no headers, no markdown.
- Lead with the most important fact, then why it matters or what happens next.
- Summarise ONLY the article at that index. Never mix facts between articles.
- NEVER introduce a number, date, percentage, price or statistic that does not appear in that article's text. If it gives no figure, write the claim without one.
- Use only the titles and statuses the article itself gives each person.

${articles}`;
  // Generous ceiling: ~100 words x N plus JSON overhead, and 120b spends part
  // of max_tokens on reasoning before any visible output.
  const maxTokens = Math.min(6000, 220 * batch.length + 600);
  // patient only matters for the 20b family (the gated one); 120b ignores it.
  const raw = await withTimeout(90_000, (signal) =>
    callGroq(prompt, maxTokens, { model, task: "briefing-batch", jsonMode: true, signal, temperature: 0.4, patient: true }));
  const parsedAny = parseSummaryJson(raw) as unknown as Record<string, unknown>;
  // Accept either {"summaries":{"0":...}} or a bare {"0":...} map — models
  // drop the wrapper often enough that insisting on it throws away good work.
  const map = (parsedAny?.["summaries"] && typeof parsedAny["summaries"] === "object"
    ? parsedAny["summaries"]
    : parsedAny) as Record<string, string>;
  let filled = 0, rejectedUngrounded = 0;
  for (let i = 0; i < batch.length; i++) {
    const text = typeof map?.[String(i)] === "string" ? map[String(i)]!.trim() : "";
    // Reject anything that smuggled in a figure the article never contained —
    // batching makes cross-contamination between articles more likely, not less.
    if (text.length <= 40) continue;
    if (!numbersGrounded(text, `${batch[i]!.headline} ${batch[i]!.summary} ${batch[i]!.publishedAt}`)) {
      rejectedUngrounded++;
      continue;
    }
    batch[i]!.aiSummary = text;
    filled++;
  }
  if (filled < batch.length) {
    briefingLastBatch = JSON.stringify({
      model, asked: batch.length, filled, rejectedUngrounded,
      keys: Object.keys(map ?? {}).slice(0, 12),
      raw: raw.slice(0, 500),
    }).slice(0, 1200);
    log.warn({ model, asked: batch.length, filled, rejectedUngrounded }, "briefing: batch returned fewer usable summaries than requested");
  }
}

/** Pick a Groq model that is not currently 429-paused. Alternating blindly
 *  sent retries straight back at a model paused for 65s, so both rounds burned
 *  on it and the same batch of six stayed blank — the last gap in a 24/30. */
function briefingPickModel(preferFast: boolean): string | null {
  const now = Date.now();
  const fastOk = now >= model8bPausedUntil && modelHasDailyBudget(GROQ_MODEL_FAST);
  const bigOk = now >= scoutPausedUntil && modelHasDailyBudget(GROQ_MODEL);
  if (preferFast) {
    if (fastOk) return GROQ_MODEL_FAST;
    if (bigOk) return GROQ_MODEL;
  } else {
    if (bigOk) return GROQ_MODEL;
    if (fastOk) return GROQ_MODEL_FAST;
  }
  return null; // both paused
}

/** Wait, bounded, for either model to come off its 429 pause. Skipping instead
 *  of waiting was strictly worse: a Groq pause is 65s and both retry rounds
 *  finish well inside it, so "skip" meant those cards stayed blank for the
 *  whole build. The briefing is a prebuild — nobody is watching an individual
 *  call — so spending a minute to fill six cards is the right trade. */
async function briefingWaitForModel(preferFast: boolean, maxWaitMs: number): Promise<string | null> {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const m = briefingPickModel(preferFast);
    if (m) return m;
    if (Date.now() >= deadline) return null;
    await sleep(3000);
  }
}

// PHASE 1 of the build: ranking. Costs no AI at all — it reads cached feeds
// and sorts. This is why it is separated: the old code made a reader wait ~80s
// for AI summaries before showing them a list that was ready in two seconds.
async function buildBriefingRanking(
  windowHours: number, log: { warn: (o: unknown, m: string) => void },
  previous?: BriefingSnapshot,
  fresh = false,
  // "all" ranks thirty stories across the six areas, capped at seven each so
  // none dominates. A specific area instead ranks thirty stories FROM THAT
  // AREA — a Tech briefing, not the tech slice of a mixed one. The cap is
  // meaningless then and would truncate the list to seven.
  area = "all",
): Promise<BriefingSnapshot> {
  // Cap each feed so one slow topic cannot hold the ranked list — which needs
  // no AI and should be near-instant — for 36s. But the cap must not be able
  // to produce an EMPTY briefing: on a brand-new container every topic is cold,
  // all six missed a 12s cap at once, and the result was 0 items cached as a
  // complete briefing. So race the same promises twice: take what is ready
  // quickly, and if that leaves nothing at all, wait properly rather than
  // publishing an empty day.
  const sourceAreas = area === "all" ? BRIEFING_AREAS : BRIEFING_AREAS.filter((a) => a.key === area);
  const feedPromises = sourceAreas.map((a) => ({ area: a.key, p: briefingFeedFor(a.topic, fresh) }));
  const settleWithin = (ms: number) => Promise.all(
    feedPromises.map(async ({ area, p }) => {
      try {
        const items = await Promise.race([
          p,
          new Promise<FeedItem[]>((resolve) => setTimeout(() => resolve([]), ms)),
        ]);
        return { area, items };
      } catch { return { area, items: [] as FeedItem[] }; }
    }),
  );
  let perArea = await settleWithin(BRIEFING_FEED_TIMEOUT_MS);
  // The old guard only caught the all-empty case, so a mixed briefing could be
  // built from whichever single feed happened to be warm: observed area=all
  // returning thirty TECH stories because tech was cached and the other five
  // were cold and missed the 12s cap. A lopsided "across six areas" briefing
  // is barely better than an empty one, so wait properly unless at least half
  // the areas answered.
  const ready = perArea.filter((x) => x.items.length > 0).length;
  const needed = area === "all" ? Math.ceil(sourceAreas.length / 2) : 1;
  if (ready < needed) {
    log.warn({ ready, needed, area }, "briefing: too few feeds were warm, waiting for the cold ones");
    perArea = await settleWithin(BRIEFING_FEED_COLD_TIMEOUT_MS);
  }
  const byClaim = perArea.slice().sort(
    (a, b) => BRIEFING_CLAIM_ORDER.indexOf(a.area) - BRIEFING_CLAIM_ORDER.indexOf(b.area));

  const seen = new Set<string>();
  const pool: Array<{ card: StoryCard; area: string; outlets: number }> = [];
  for (const { area, items } of byClaim) {
    for (const it of items) {
      // A cluster IS the corroboration: one event, several outlets. Collapse to
      // the best-sourced member but count distinct outlets across the cluster —
      // reading sources.length off the representative returns 1 for almost
      // everything, which flattens the top-weighted factor to a constant.
      const members: StoryCard[] = it.type === "cluster" ? it.articles : [it as StoryCard];
      if (members.length === 0) continue;
      const rep = members.slice().sort((a, b) => (b.sources?.length ?? 0) - (a.sources?.length ?? 0))[0];
      if (!rep) continue;
      const names = new Set<string>();
      for (const m of members) for (const src of m.sources ?? []) if (src.name) names.add(src.name);
      if (briefIsJunk(rep.headline)) continue;
      const hours = briefAgeHours(rep.publishedAt);
      if (!Number.isFinite(hours) || hours > windowHours) continue;
      const id = rep.id || rep.sources?.[0]?.url || rep.headline;
      if (seen.has(id)) continue;
      seen.add(id);
      pool.push({ card: rep, area, outlets: Math.max(1, names.size) });
    }
  }

  const scored = pool
    .map((c) => ({ ...c, ...briefScore(c.card, c.outlets, windowHours) }))
    .sort((a, b) => b.score - a.score);

  const chosen: typeof scored = [];
  const areaCount: Record<string, number> = {};
  for (const c of scored) {
    if (chosen.length >= BRIEFING_TARGET) break;
    const n = areaCount[c.area] ?? 0;
    if (area === "all" && n >= BRIEFING_PER_AREA_CAP) continue;
    areaCount[c.area] = n + 1;
    chosen.push(c);
  }
  if (chosen.length < BRIEFING_TARGET) {
    for (const c of scored) {
      if (chosen.length >= BRIEFING_TARGET) break;
      if (!chosen.includes(c)) chosen.push(c);
    }
  }

  const items: BriefItem[] = chosen.map((c, i) => ({
    id: c.card.id || c.card.sources?.[0]?.url || c.card.headline,
    rank: i + 1, area: c.area, score: c.score, factors: c.factors,
    why: briefWhy(c.factors, c.card, c.outlets, c.hoursOld),
    outlets: c.outlets, hoursOld: c.hoursOld,
    headline: c.card.headline, summary: c.card.summary ?? "",
    imageUrl: c.card.imageUrl ?? null, publishedAt: c.card.publishedAt,
    sourceName: c.card.sources?.[0]?.name ?? "", url: c.card.sources?.[0]?.url ?? "",
    sources: c.card.sources ?? [],
    aiSummary: "", summaryFailed: false,
  }));

  // Carry over summaries we already wrote for the same article. A rebuild was
  // regenerating all thirty from scratch, so a run that rate-limited could
  // REPLACE a 30/30 briefing with a 12/30 one — a refresh made things worse.
  // Reusing by article id makes rebuilds monotonic and much cheaper: only the
  // genuinely new or still-blank stories cost an AI call.
  // On a forced rebuild, carry-over is skipped: the point of Regenerate is a
  // fresh read, and reusing yesterday's sentence for a story whose facts have
  // moved on is worse than spending the tokens again.
  if (previous && !fresh) {
    const prevById = new Map(previous.items.filter((i) => i.aiSummary).map((i) => [i.id, i.aiSummary]));
    let carried = 0;
    for (const it of items) {
      const prior = prevById.get(it.id);
      if (prior) { it.aiSummary = prior; carried++; }
    }
    if (carried > 0) log.warn({ carried, total: items.length }, "briefing: reused summaries from the previous build");
  }

  return { builtAt: Date.now(), windowHours, items, poolSize: pool.length, area };
}

/** PHASE 2 of the build: the AI summaries. Runs in the BACKGROUND, after the
 *  ranked list has already gone out, so nothing is waiting on it. That changes
 *  what good behaviour looks like: a slow, patient, gate-respecting call is
 *  now correct, where in a request path it was the failure.
 *
 *  `budget` bounds how many batches one invocation will attempt, so the
 *  scheduled tick can nibble at the gaps instead of monopolising the provider.
 *  Returns how many summaries it filled. */
async function fillBriefingSummaries(
  snap: BriefingSnapshot, log: { warn: (o: unknown, m: string) => void },
  budget = Number.POSITIVE_INFINITY,
  limit = Number.POSITIVE_INFINITY,
): Promise<number> {
  const scope = Number.isFinite(limit) ? snap.items.slice(0, limit) : snap.items;
  const before = scope.filter((i) => i.aiSummary).length;
  const needSummary = scope.filter((it) => !it.aiSummary);
  if (needSummary.length === 0) return 0;

  const batches: BriefItem[][] = [];
  for (let i = 0; i < needSummary.length; i += BRIEFING_BATCH_SIZE) {
    batches.push(needSummary.slice(i, i + BRIEFING_BATCH_SIZE));
  }
  const todo = batches.slice(0, Math.max(1, Math.min(batches.length, budget)));

  // Two in flight, alternating buckets. The briefing's own cost is tiny (~5
  // calls, ~15k tokens, under 4% of the daily budget) — what used to break it
  // was sharing a queue with the ~150 enrichment calls a cold feed build
  // fires. Running after the response means we can simply be patient instead
  // of competing.
  for (let i = 0; i < todo.length; i += 2) {
    await Promise.all(todo.slice(i, i + 2).map(async (b, j) => {
      const model = await briefingWaitForModel((i + j) % 2 === 0, 70_000);
      if (!model) return;
      try { await briefingBatchSummaries(b, model, log); }
      catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        briefingLastBatch = JSON.stringify({ model, size: b.length, err: msg.slice(0, 300) });
      }
    }));
    if (i + 2 < todo.length) await sleep(1200);
  }

  for (const it of scope) it.summaryFailed = !it.aiSummary;
  const filled = scope.filter((i) => i.aiSummary).length - before;
  if (filled > 0) persistBriefings();
  return filled;
}

/** Fill in the background, at most one worker per window, re-running itself
 *  until the gaps close. A single pass left the briefing sitting at 12/30
 *  until the ten-minute tick, and at two batches a tick that is half an hour
 *  to finish. Nothing is waiting on this, so it can simply keep going — and
 *  the backoff distinguishes the two failure modes: progress means try again
 *  shortly, no progress means a model is 429-paused and the pause is 65s. */
const BRIEFING_FILL_ROUNDS = 8;
function kickBriefingFill(
  key: string, snap: BriefingSnapshot, log: { warn: (o: unknown, m: string) => void },
  limit = Number.POSITIVE_INFINITY,
): void {
  if (briefingFilling.has(key)) return;
  briefingFilling.add(key);
  void (async () => {
    try {
      const scope = () => (Number.isFinite(limit) ? snap.items.slice(0, limit) : snap.items);
      for (let round = 0; round < BRIEFING_FILL_ROUNDS; round++) {
        const filled = await fillBriefingSummaries(snap, log, 2, limit);
        if (!scope().some((i) => !i.aiSummary)) break;
        await sleep(filled > 0 ? 20_000 : 70_000);
      }
    } catch { /* a gap is not an error; the next tick retries it */ }
    finally { briefingFilling.delete(key); }
  })();
}

/** Ranked list now, summaries behind it. Returns the snapshot plus how
 *  complete it is, so the client knows whether to look again. */
async function ensureBriefing(
  windowHours: number, log: { warn: (o: unknown, m: string) => void }, refresh: boolean,
  // false = return the ranking and do NOT start writing summaries. A reader
  // who does not want them should not spend the tokens: this is the only way
  // the client toggle can actually save anything rather than just hiding text.
  withSummaries = true,
  area = "all",
  count = BRIEFING_TARGET,
): Promise<BriefingSnapshot> {
  const day = new Date().toISOString().slice(0, 10);
  // Each area is its own briefing, cached separately and built only when
  // asked for — six pre-built categories would be 180 summaries a window.
  const key = `${day}:${windowHours}:${area}`;
  const hit = briefingCache.get(key);
  if (!refresh && hit && Date.now() - hit.builtAt < BRIEFING_TTL_MS) return hit;

  let p = briefingInflight.get(key);
  if (!p) {
    p = buildBriefingRanking(windowHours, log, hit, refresh, area)
      .then((snap) => {
        // An empty build is a failure, not a result. Caching one meant 0/0
        // read as "complete" and the briefing never recovered.
        if (snap.items.length === 0) {
          if (hit) return hit;
          throw new Error("no stories available yet");
        }
        // Never let a thinner build replace a richer one.
        const prevFilled = hit ? hit.items.filter((i) => i.aiSummary).length : -1;
        const nextFilled = snap.items.filter((i) => i.aiSummary).length;
        const keep = hit && nextFilled < prevFilled ? hit : snap;
        briefingCache.set(key, keep);
        persistBriefings();
        return keep;
      })
      .finally(() => { briefingInflight.delete(key); });
    briefingInflight.set(key, p);
  }
  const snap = await p;
  if (withSummaries) kickBriefingFill(key, snap, log, count);
  return snap;
}

// ── Briefing trends ─────────────────────────────────────────────────────────
// The briefing answers "what are the thirty stories". This answers "what is
// actually going on" — the through-line across them. Two scopes, because a
// reader wants both: area=all reads across the whole briefing and names what
// connects the day; area=tech reads only that category.
//
// On demand, never automatic: a trend costs an AI call and most readers will
// not ask for one, so generating thirty-plus of them speculatively would spend
// the budget the summaries need. Cached per day+window+area and shared, so the
// second person to ask pays nothing.
type TrendEntry = { at: number; area: string; windowHours: number; text: string; storyCount: number };
const trendCache = new Map<string, TrendEntry>();
const trendInflight = new Map<string, Promise<TrendEntry>>();
const TREND_TTL_MS = 6 * 60 * 60 * 1000;
const TREND_DISK_PATH = "/tmp/particle-briefing-trends.json";

function persistTrends(): void {
  const out: Record<string, TrendEntry> = {};
  for (const [k, v] of trendCache.entries()) out[k] = v;
  safeWriteJson(TREND_DISK_PATH, out);
}
function loadTrendsFromDisk(): void {
  const snap = safeReadJson<Record<string, TrendEntry>>(TREND_DISK_PATH);
  if (!snap) return;
  const today = new Date().toISOString().slice(0, 10);
  for (const [k, v] of Object.entries(snap)) {
    if (k.startsWith(today) && typeof v?.text === "string" && v.text.length > 0) trendCache.set(k, v);
  }
}

async function buildTrend(
  windowHours: number, area: string, log: { warn: (o: unknown, m: string) => void },
): Promise<TrendEntry> {
  // Read the area's own briefing, not a slice of the mixed one — otherwise
  // the Tech trend would be drawn from the three tech stories that survived
  // the mixed ranking rather than the thirty in the Tech briefing.
  const snap = await ensureBriefing(windowHours, log, false, true, area);
  const scoped = snap.items;
  if (scoped.length < 2) throw new Error("not enough stories in this category to read a trend");

  const areaLabel = area === "all" ? "across every subject area" : `in ${area}`;
  const lines = scoped
    .slice(0, 20)
    .map((it, i) => `${i + 1}. [${it.area}] ${it.headline}${it.summary ? ` — ${it.summary.slice(0, 220)}` : ""}`)
    .join("\n");

  const prompt = `You are a news editor writing the standfirst for today's briefing ${areaLabel}.

Below are today's ranked stories. Identify what is ACTUALLY going on across them — the through-lines, not a list.

Return ONLY valid JSON, no markdown fences:
{"trend":"<2-4 sentences of plain prose>"}

Rules:
- Name the two or three threads that connect several stories. Say what links them and why it matters.
${area === "all" ? "- Call out where a thread crosses subject areas, e.g. a geopolitical story driving a markets one. That is the most useful thing you can tell a reader here." : "- Stay within this category; do not pad with stories that are not listed."}
- If the stories genuinely share no thread, say so plainly in one sentence rather than inventing one.
- NEVER introduce a number, date, percentage or statistic that does not appear below. If no figure is given, write the claim without one.
- No preamble, no "in today's news", no bullet points, no headings.

Stories:
${lines}`;

  const model = briefingPickModel(false) ?? GROQ_MODEL;
  const raw = await withTimeout(45_000, (signal) =>
    callGroq(prompt, 700, { model, task: "briefing-trend", jsonMode: true, signal, temperature: 0.4, patient: true }));
  const parsed = parseSummaryJson(raw) as unknown as { trend?: string };
  const text = (parsed?.trend ?? "").trim();
  if (text.length < 40) throw new Error("trend came back empty");

  // Same grounding rule as the summaries: a figure that appears in no story is
  // a fabrication, and a synthesis across twenty stories is exactly where one
  // would slip in unnoticed.
  const grounding = scoped.map((i) => `${i.headline} ${i.summary} ${i.aiSummary}`).join(" ");
  if (!numbersGrounded(text, grounding)) {
    log.warn({ area }, "briefing-trend: rejected, contains figures absent from the stories");
    throw new Error("trend contained figures not present in the stories");
  }
  return { at: Date.now(), area, windowHours, text, storyCount: scoped.length };
}

router.get("/briefing/trend", async (req, res) => {
  const rawW = Number(req.query["window"] ?? 24);
  const windowHours = BRIEFING_WINDOWS.includes(rawW) ? rawW : 24;
  const rawArea = String(req.query["area"] ?? "all").toLowerCase();
  const area = rawArea === "all" || BRIEFING_AREAS.some((a) => a.key === rawArea) ? rawArea : "all";
  const refresh = req.query["refresh"] === "1";
  const day = new Date().toISOString().slice(0, 10);
  const key = `${day}:${windowHours}:${area}`;

  const hit = trendCache.get(key);
  if (!refresh && hit && Date.now() - hit.at < TREND_TTL_MS) {
    res.json({ ...hit, cached: true });
    return;
  }
  let p = trendInflight.get(key);
  if (!p) {
    p = buildTrend(windowHours, area, req.log)
      .then((entry) => { trendCache.set(key, entry); persistTrends(); return entry; })
      .finally(() => { trendInflight.delete(key); });
    trendInflight.set(key, p);
  }
  try {
    res.json({ ...(await p), cached: false });
  } catch (err) {
    if (hit) { res.json({ ...hit, cached: true, stale: true }); return; }
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});
// After trendCache is initialised, not up with the other disk loads — that
// would be a temporal-dead-zone crash on boot.
loadTrendsFromDisk();

router.get("/briefing", async (req, res) => {
  const raw = Number(req.query["window"] ?? 24);
  const windowHours = BRIEFING_WINDOWS.includes(raw) ? raw : 24;
  const refresh = req.query["refresh"] === "1";
  const rawArea = String(req.query["area"] ?? "all").toLowerCase();
  const area = rawArea === "all" || BRIEFING_AREAS.some((a) => a.key === rawArea) ? rawArea : "all";
  const rawCount = Number(req.query["count"] ?? BRIEFING_TARGET);
  const count = BRIEFING_COUNTS.includes(rawCount) ? rawCount : BRIEFING_TARGET;
  const day = new Date().toISOString().slice(0, 10);
  // count is NOT part of the key: one ranked snapshot of thirty serves every
  // size, so switching 30 -> 5 is instant and switching back costs nothing.
  // Only the slice returned, and how far down summaries are written, change.
  const key = `${day}:${windowHours}:${area}`;

  // summaries=0 → ranking only. Any summaries already written are still
  // returned, because withholding work already paid for would help nobody.
  const withSummaries = req.query["summaries"] !== "0";
  try {
    const snap = await ensureBriefing(windowHours, req.log, refresh, withSummaries, area, count);
    const items = snap.items.slice(0, count);
    const filled = items.filter((i) => i.aiSummary).length;
    res.json({
      ...snap,
      items,
      area,
      count,
      cached: !refresh && Date.now() - snap.builtAt > 2000,
      // Completeness is about what was ASKED for: with count=5, five written
      // summaries is done, even though twenty-five ranked stories behind them
      // have none and never will unless someone asks for a longer list.
      complete: !withSummaries || (items.length > 0 && filled === items.length),
      filled,
      total: items.length,
      filling: withSummaries && briefingFilling.has(key),
      summariesRequested: withSummaries,
    });
  } catch (err) {
    const hit = briefingCache.get(key);
    if (hit) {
      const filled = hit.items.filter((i) => i.aiSummary).length;
      res.json({ ...hit, cached: true, stale: true, complete: filled === hit.items.length, filled, total: hit.items.length, filling: false });
      return;
    }
    res.status(502).json({ error: `Briefing unavailable (${err instanceof Error ? err.message : String(err)})` });
  }
});

// ── AI Feed: five AI points per story, made ahead of time ──────────────────
// The native AI Feed shows big cards with five AI points under each. Points
// are generated here in the background for the top stories of every tab and
// kept (memory + the ireader_ai_points table), so the app gets them inside
// the normal feed response (/feed?points=1) and never waits on a model.
// Cost control: Mistral only (its free bulk tier), one call per story, one
// call at a time; a story is generated once and only regenerated when its
// cluster grows by several reports. Groq stays reserved for readers.
const AI_POINTS_TOPICS = ["breaking", "technology", "india-politics", "geopolitics", "markets", "business"];
const AI_POINTS_PER_TOPIC = 60;          // top stories per tab that get points (by rank, as the app shows them)
const AI_POINTS_MAX_ENTRIES = 1200;      // in-memory cap (~1 KB each)
const AI_POINTS_TTL_MS = 4 * 24 * 3_600_000;
const AI_POINTS_REGEN_GROWTH = 3;        // new reports before a cluster is redone
const AI_POINTS_REGEN_MIN_AGE_MS = 2 * 3_600_000;
// A story that gave under 2 points (short blurb, full text blocked) gives the
// same next time; retrying it every 30 min was most of the Mistral calls.
// The card shows its summary instead.
const AI_POINTS_FAIL_BACKOFF_MS = 6 * 3_600_000;
const AI_POINTS_QUEUE_MAX = 250;
// Mistral's free tier also caps requests per second across the whole key,
// and feed clustering uses the same key, so leave clear gaps.
const AI_POINTS_SPACING_MS = 2500;

type AiPointsEntry = { points: string[]; n: number; at: number };
type AiPointsJob = {
  key: string;
  headline: string;
  urls: string[];                         // lead first; fallbacks after
  reports: { source: string; headline: string; summary: string }[];
  n: number;
};
type AiPointsUnit = { key: string; cards: StoryCard[]; headline: string };

const aiPointsStore = new Map<string, AiPointsEntry>();
const aiPointsQueue: AiPointsJob[] = [];
const aiPointsQueued = new Set<string>();
const aiPointsFailedAt = new Map<string, number>();
let aiPointsRunning = false;
let aiPoints429Streak = 0;
let aiPointsPausedUntil = 0;
const aiPointsStats = { generated: 0, failed: 0, rateLimited: 0, lastFailure: "", lastError: "", lastOkAt: 0, dbLoaded: 0, dbErrors: 0 };

function aiPointsCardUrl(c: StoryCard): string {
  return canonicalizeUrl(c.sources?.[0]?.url ?? "");
}
function aiPointsClusterKey(cards: StoryCard[]): string {
  // Anchor on the cluster's oldest report: stays the same while newer
  // reports join, so the points are not redone on every refresh.
  const oldest = cards.slice().sort((a, b) => (Date.parse(a.publishedAt) || 0) - (Date.parse(b.publishedAt) || 0))[0];
  const anchor = (oldest && aiPointsCardUrl(oldest)) || oldest?.headline || "";
  return "c:" + createHash("md5").update(anchor).digest("hex");
}
function aiPointsArticleKey(c: StoryCard): string {
  return "a:" + cardSignature(c);
}

// The app splits theme rails into single cards and orders every card by
// importance x decay, so the stories it shows first are not the feed's first
// units. Rank the same way before taking the top of each tab.
function aiPointsRankUnits(units: AiPointsUnit[]): AiPointsUnit[] {
  const now = Date.now();
  return units
    .map((u) => {
      let newest = 0;
      for (const c of u.cards) { const t = Date.parse(c.publishedAt ?? ""); if (Number.isFinite(t) && t > newest) newest = t; }
      const hoursOld = newest ? Math.max(0, (now - newest) / 3_600_000) : 48;
      const pubs = u.cards.flatMap((c) => (c.sources ?? []).map((x) => x.name ?? ""));
      return { u, score: importanceDecayScore(pubs, u.cards.length, hoursOld) };
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.u);
}

// Same units the app shows: event clusters as one story, theme collections
// split back into their single stories, singles as themselves. Feed order.
function aiPointsUnits(feed: FeedItem[]): AiPointsUnit[] {
  const out: AiPointsUnit[] = [];
  for (const it of feed) {
    if (it.type === "cluster") {
      if (!it.articles?.length) continue;
      if (it.collection) {
        for (const c of it.articles) out.push({ key: aiPointsArticleKey(c), cards: [c], headline: c.headline });
      } else {
        out.push({ key: aiPointsClusterKey(it.articles), cards: it.articles, headline: it.topicTitle || it.articles[0]!.headline });
      }
    } else {
      out.push({ key: aiPointsArticleKey(it), cards: [it], headline: it.headline });
    }
  }
  return out;
}

function aiPointsFor(key: string): string[] | null {
  const e = aiPointsStore.get(key);
  if (!e || Date.now() - e.at > AI_POINTS_TTL_MS) return null;
  return e.points;
}

// ── Card summaries (AI Feed) ────────────────────────────────────────────────
// Every AI Feed card shows a summary. Many feed blurbs are too short, only
// repeat the headline, or are newsletter promos, so the app had nothing to
// show on those cards. For those stories the server reads the publisher's own
// description (og:description, page head only, no AI, no rate limit) in the
// background for every story of every tab, and sends it as `cardSummary` in
// /feed?points=1. Small: ~300 bytes a story, capped.
const CARD_SUM_MAX_ENTRIES = 3000;
const CARD_SUM_TTL_MS = 24 * 3_600_000;
const CARD_SUM_EMPTY_TTL_MS = 3 * 3_600_000;   // page had no usable description: retry later
const CARD_SUM_CONCURRENCY = 3;
const CARD_SUM_QUEUE_MAX = 600;
const CARD_PROMO_RE = /\b(become a .{0,20}member|subscribe|sign up|newsletter|click here|download the app|read more at)\b/i;

const cardSumStore = new Map<string, { text: string; at: number }>();   // by canonical article url
const cardSumQueue: string[] = [];
const cardSumQueued = new Set<string>();
let cardSumActive = 0;
const cardSumStats = { fetched: 0, found: 0, empty: 0 };

function cardTitleMatch(text: string, title: string): number {
  const words = new Set(title.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
  if (words.size === 0) return 0;
  return (text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter((w) => words.has(w)).length / words.size;
}
function cardCleanText(raw: string | undefined | null): string {
  return stripUrlJunk(stripHtml(decodeEntities(raw ?? ""))).replace(/\s+/g, " ").trim();
}
// Same test the app uses: long enough, not a promo, not just the headline.
function cardSummaryGood(headline: string, text: string): boolean {
  if (text.length < 40 || CARD_PROMO_RE.test(text)) return false;
  if (cardTitleMatch(text, headline) >= 0.7 && text.length < headline.length * 1.6) return false;
  return true;
}
function cardSumLookup(url: string): string {
  const e = cardSumStore.get(url);
  if (!e) return "";
  return Date.now() - e.at > (e.text ? CARD_SUM_TTL_MS : CARD_SUM_EMPTY_TTL_MS) ? "" : e.text;
}
// Best text for a card: the feed's own summaries first, then the publishers'
// descriptions. "" when nothing usable is known yet.
function cardSummaryFor(headline: string, cards: StoryCard[], topicSummary?: string): string {
  const cands = [topicSummary, ...cards.map((c) => c.summary)];
  for (const raw of cands) {
    const t = cardCleanText(raw);
    if (cardSummaryGood(headline, t)) return t.length > 400 ? t.slice(0, 397).replace(/\s+\S*$/, "") + "…" : t;
  }
  for (const c of cards.slice(0, 4)) {
    const t = cardSumLookup(aiPointsCardUrl(c));
    if (t && cardSummaryGood(headline, t)) return t;
  }
  return "";
}

// An event cluster's own summary (theme collections are split into singles).
function unitTopicSummary(feed: FeedItem[], unit: AiPointsUnit): string | undefined {
  if (unit.cards.length < 2) return undefined;
  const it = feed.find((x) => x.type === "cluster" && x.articles === unit.cards);
  return it?.type === "cluster" ? it.topicSummary : undefined;
}

async function cardSumFetch(url: string): Promise<void> {
  cardSumStats.fetched++;
  let text = "";
  try {
    const head = await fetchPageHead(url);
    const raw = head ? extractOgDescription(head) : null;
    text = cardCleanText(raw).slice(0, 400);
  } catch { /* leave empty */ }
  if (text.length >= 40 && !CARD_PROMO_RE.test(text)) cardSumStats.found++;
  else { text = ""; cardSumStats.empty++; }
  // Copy out of the ~96 KB page head so the cache does not pin it.
  cardSumStore.delete(url);
  cardSumStore.set(url, { text: detachStrings(text), at: Date.now() });
  pruneCache(cardSumStore, CARD_SUM_MAX_ENTRIES, (v) => Date.now() - v.at > CARD_SUM_TTL_MS);
}

function cardSumPump(): void {
  while (cardSumActive < CARD_SUM_CONCURRENCY && cardSumQueue.length > 0) {
    const url = cardSumQueue.shift()!;
    cardSumActive++;
    void cardSumFetch(url).finally(() => {
      cardSumActive--;
      cardSumQueued.delete(url);
      cardSumPump();
    });
  }
}

// Queue a page read for every story of a tab that has no usable summary.
// Reads up to 2 outlets per story, lead first.
function cardSumQueueFeed(feed: FeedItem[], front = false): number {
  if (!Array.isArray(feed)) return 0;
  const urls: string[] = [];
  for (const unit of aiPointsUnits(feed)) {
    if (cardSummaryFor(unit.headline, unit.cards, unitTopicSummary(feed, unit))) continue;
    for (const c of unit.cards.slice(0, 2)) {
      const u = aiPointsCardUrl(c);
      if (!u || cardSumQueued.has(u)) continue;
      const e = cardSumStore.get(u);
      if (e && Date.now() - e.at < (e.text ? CARD_SUM_TTL_MS : CARD_SUM_EMPTY_TTL_MS)) continue;  // already read
      urls.push(detachStrings(u));
    }
  }
  if (urls.length === 0) return 0;
  for (const u of urls) cardSumQueued.add(u);
  if (front) cardSumQueue.unshift(...urls); else cardSumQueue.push(...urls);
  while (cardSumQueue.length > CARD_SUM_QUEUE_MAX) {
    const dropped = cardSumQueue.pop();
    if (dropped) cardSumQueued.delete(dropped);
  }
  cardSumPump();
  return urls.length;
}

// Copy of the feed with `aiPoints` on every story that has them. The cached
// feed itself is never mutated (the main feed does not carry points).
function attachAiPoints(feed: FeedItem[]): FeedItem[] {
  return feed.map((it) => {
    if (it.type === "cluster") {
      if (it.collection) {
        const articles = it.articles.map((c) => {
          const p = aiPointsFor(aiPointsArticleKey(c));
          const cs = cardSummaryFor(c.headline ?? "", [c]);
          return { ...c, ...(p ? { aiPoints: p } : {}), ...(cs ? { cardSummary: cs } : {}) };
        });
        return { ...it, articles };
      }
      const p = aiPointsFor(aiPointsClusterKey(it.articles));
      const cs = cardSummaryFor(it.topicTitle || it.articles[0]?.headline || "", it.articles, it.topicSummary);
      return { ...it, ...(p ? { aiPoints: p } : {}), ...(cs ? { cardSummary: cs } : {}) };
    }
    const p = aiPointsFor(aiPointsArticleKey(it));
    const cs = cardSummaryFor(it.headline ?? "", [it]);
    return { ...it, ...(p ? { aiPoints: p } : {}), ...(cs ? { cardSummary: cs } : {}) };
  }) as FeedItem[];
}

function aiPointsNeeds(unit: AiPointsUnit): boolean {
  if (aiPointsQueued.has(unit.key)) return false;
  const failed = aiPointsFailedAt.get(unit.key);
  if (failed && Date.now() - failed < AI_POINTS_FAIL_BACKOFF_MS) return false;
  const e = aiPointsStore.get(unit.key);
  if (!e || Date.now() - e.at > AI_POINTS_TTL_MS) return true;
  return unit.cards.length >= e.n + AI_POINTS_REGEN_GROWTH && Date.now() - e.at > AI_POINTS_REGEN_MIN_AGE_MS;
}

// Queue the top stories of one tab. `front` puts them ahead of other tabs'
// work (a reader just opened this tab).
function aiPointsQueueFeed(topic: string, feed: FeedItem[], front = false): number {
  if (!AI_POINTS_TOPICS.includes(topic) || !Array.isArray(feed)) return 0;
  cardSumQueueFeed(feed, front);
  if (!hasBulkProvider()) return 0;
  const jobs: AiPointsJob[] = [];
  for (const unit of aiPointsRankUnits(aiPointsUnits(feed)).slice(0, AI_POINTS_PER_TOPIC)) {
    if (!aiPointsNeeds(unit)) continue;
    // Copy strings out of the cached feed (detach) so a job never pins it.
    jobs.push(detachStrings({
      key: unit.key,
      headline: unit.headline,
      urls: unit.cards.map((c) => c.sources?.[0]?.url ?? "").filter(Boolean).slice(0, 3),
      reports: unit.cards.slice(0, 8).map((c) => ({
        source: c.sources?.[0]?.name ?? "",
        headline: c.headline ?? "",
        summary: stripUrlJunk(stripHtml(c.summary ?? "")).slice(0, 400),
      })),
      n: unit.cards.length,
    }));
  }
  if (jobs.length === 0) return 0;
  for (const j of jobs) aiPointsQueued.add(j.key);
  if (front) aiPointsQueue.unshift(...jobs);
  else aiPointsQueue.push(...jobs);
  // Oldest work is dropped first when a backlog builds up.
  while (aiPointsQueue.length > AI_POINTS_QUEUE_MAX) {
    const dropped = aiPointsQueue.pop();
    if (dropped) aiPointsQueued.delete(dropped.key);
  }
  void aiPointsRun();
  return jobs.length;
}

function aiPointsParse(raw: string): string[] {
  let list: unknown[] = [];
  const m = raw.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const j = JSON.parse(m[0]) as { points?: unknown };
      if (Array.isArray(j.points)) list = j.points;
    } catch { /* fall back to lines */ }
  }
  if (list.length === 0) {
    list = raw.split(/\n+/).filter((l) => /^\s*(?:[-•*]|\d+[.)])\s+/.test(l));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of list) {
    let s = String(v ?? "")
      .replace(/^\s*(?:[-•*]|\d+[.)])\s+/, "")
      .replace(/\*\*/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (s.length < 15) continue;
    if (s.length > 240) s = s.slice(0, 237).replace(/\s+\S*$/, "") + "…";
    const k = s.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 60);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= 5) break;
  }
  return out;
}

async function aiPointsGenerate(job: AiPointsJob): Promise<string[]> {
  // Full text of one report grounds the points; the other reports add facts.
  let text = "";
  for (const u of job.urls) {
    const t = await withTimeout(12_000, async () => fetchArticleText(u)).catch(() => "");
    if (t.length >= 400) { text = t.slice(0, 3500); break; }
  }
  const reports = job.reports
    .map((r) => `- [${r.source}] ${r.headline}${r.summary ? `: ${r.summary}` : ""}`)
    .join("\n");
  const prompt = `You write the bullet points under a news story card in a mobile news app.
Using ONLY the reporting below, write 5 short bullet points about this story.
Rules:
- Each point is one complete sentence of at most 22 words.
- Point 1 says what happened. The others add the most important facts: numbers, names, dates, causes, reactions and what happens next.
- Every fact must come from the reporting below. No outside knowledge, no guessing.
- No repeated facts, no opinions, no phrases like "according to reports".
- If the reporting holds fewer than 5 distinct facts, write fewer points rather than inventing one.
Return JSON only: {"points": ["...", "..."]}

STORY: ${job.headline}

REPORTS:
${reports}
${text ? `\nFULL TEXT OF ONE REPORT:\n${text}\n` : ""}`;
  const raw = await withTimeout(30_000, (signal) =>
    callMistral(prompt, 500, { task: "ai-feed-points", background: true, jsonMode: true, temperature: 0.2, signal }),
  );
  return aiPointsParse(raw);
}

async function aiPointsSave(key: string, entry: AiPointsEntry, headline: string): Promise<void> {
  try {
    const { pool } = await import("@workspace/db");
    await pool.query(
      `insert into ireader_ai_points (key, points, article_count, headline, updated_at)
       values ($1, $2, $3, $4, now())
       on conflict (key) do update set points = excluded.points,
         article_count = excluded.article_count, headline = excluded.headline, updated_at = now()`,
      [key, entry.points, entry.n, headline.slice(0, 300)],
    );
  } catch (err) {
    aiPointsStats.dbErrors++;
    aiPointsStats.lastError = `db save: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200);
  }
}

async function aiPointsLoadFromDb(): Promise<void> {
  try {
    const { pool } = await import("@workspace/db");
    const r = await pool.query<{ key: string; points: string[]; article_count: number; updated_at: Date }>(
      `select key, points, article_count, updated_at from ireader_ai_points
       where updated_at > now() - interval '4 days'
       order by updated_at desc limit ${AI_POINTS_MAX_ENTRIES}`,
    );
    // Oldest first so Map insertion order matches age for pruning.
    for (const row of r.rows.reverse()) {
      if (!Array.isArray(row.points) || row.points.length === 0) continue;
      if (aiPointsStore.has(row.key)) continue;
      aiPointsStore.set(row.key, { points: row.points, n: row.article_count, at: new Date(row.updated_at).getTime() });
    }
    aiPointsStats.dbLoaded = r.rows.length;
    // Rows nobody can use any more.
    await pool.query(`delete from ireader_ai_points where updated_at < now() - interval '7 days'`);
  } catch (err) {
    aiPointsStats.dbErrors++;
    aiPointsStats.lastError = `db load: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200);
  }
}

async function aiPointsRun(): Promise<void> {
  if (aiPointsRunning) return;
  aiPointsRunning = true;
  try {
    while (aiPointsQueue.length > 0) {
      // Mistral paused (429 / key problem): wait it out instead of burning jobs.
      const pausedUntil = Math.max(mistralPausedUntil, aiPointsPausedUntil);
      if (Date.now() < pausedUntil) {
        await sleep(Math.min(60_000, pausedUntil - Date.now() + 500));
        continue;
      }
      const job = aiPointsQueue.shift()!;
      try {
        const points = await aiPointsGenerate(job);
        // A single report with a short blurb (full text blocked) honestly
        // holds 2 facts; better 2 points than none.
        if (points.length < 2) throw new Error(`only ${points.length} points`);
        const entry: AiPointsEntry = { points, n: job.n, at: Date.now() };
        aiPointsStore.delete(job.key);
        aiPointsStore.set(job.key, entry);
        aiPointsFailedAt.delete(job.key);
        aiPointsStats.generated++;
        aiPoints429Streak = 0;
        aiPointsStats.lastOkAt = Date.now();
        void aiPointsSave(job.key, entry, job.headline);
      } catch (err) {
        const msg = (err instanceof Error ? err.message : String(err)).slice(0, 200);
        aiPointsStats.lastError = msg;
        // Rate limit or busy provider is not the story's fault: put it back
        // at the front and wait for the pause (callMistral sets it on 429).
        if (/Mistral 429|mistral-paused|mistral-busy|rate.?limit/i.test(msg)) {
          aiPointsStats.rateLimited++;
          // Back off harder while 429s keep coming (20s, 40s ... 5 min), so
          // the free tier's window can reset instead of each retry using it.
          aiPoints429Streak = Math.min(aiPoints429Streak + 1, 5);
          const wait = Math.min(300_000, 20_000 * 2 ** (aiPoints429Streak - 1));
          // Only the points worker waits; clustering keeps its own 20s pause.
          aiPointsPausedUntil = Date.now() + wait;
          aiPointsQueue.unshift(job);
          continue;
        }
        aiPointsStats.failed++;
        aiPointsStats.lastFailure = msg;
        aiPointsFailedAt.set(job.key, Date.now());
      } finally {
        if (!aiPointsQueue.includes(job)) aiPointsQueued.delete(job.key);
      }
      pruneCache(aiPointsStore, AI_POINTS_MAX_ENTRIES, (v) => Date.now() - v.at > AI_POINTS_TTL_MS);
      pruneCache(aiPointsFailedAt, 1500, (t) => Date.now() - t > AI_POINTS_FAIL_BACKOFF_MS);
      await sleep(AI_POINTS_SPACING_MS);
    }
  } finally {
    aiPointsRunning = false;
  }
}

function aiPointsSweep(): void {
  for (const topic of AI_POINTS_TOPICS) {
    const entry = cache.get(topic);
    if (entry?.data?.length) aiPointsQueueFeed(topic, entry.data);
  }
}

// Boot: load saved points (the table is created by ensureSchema at boot, so
// give it a moment), then queue whatever the restored feeds still need. After
// that, sweep every 10 minutes so new top stories get points without anyone
// opening the app.
setTimeout(() => {
  void aiPointsLoadFromDb().finally(aiPointsSweep);
}, 20_000).unref();
setInterval(aiPointsSweep, 10 * 60_000).unref();

router.get("/ai-points/status", (_req, res) => {
  const perTopic: Record<string, { top: number; ready: number; cards?: number; withSummary?: number }> = {};
  for (const topic of AI_POINTS_TOPICS) {
    const units = aiPointsRankUnits(aiPointsUnits(cache.get(topic)?.data ?? [])).slice(0, AI_POINTS_PER_TOPIC);
    const feed = cache.get(topic)?.data ?? [];
    const all = aiPointsUnits(feed);
    const withSummary = all.filter((u) => cardSummaryFor(u.headline, u.cards, unitTopicSummary(feed, u)) !== "").length;
    perTopic[topic] = { top: units.length, ready: units.filter((u) => aiPointsFor(u.key)).length, cards: all.length, withSummary };
  }
  res.json({
    enabled: hasBulkProvider(),
    stored: aiPointsStore.size,
    queued: aiPointsQueue.length,
    running: aiPointsRunning,
    generated: aiPointsStats.generated,
    failed: aiPointsStats.failed,
    rateLimited: aiPointsStats.rateLimited,
    lastFailure: aiPointsStats.lastFailure || null,
    lastOkAt: aiPointsStats.lastOkAt ? new Date(aiPointsStats.lastOkAt).toISOString() : null,
    lastError: aiPointsStats.lastError || null,
    dbLoaded: aiPointsStats.dbLoaded,
    dbErrors: aiPointsStats.dbErrors,
    cardSummaries: { stored: cardSumStore.size, queued: cardSumQueue.length, ...cardSumStats },
    perTopic,
  });
});

router.get("/feed", async (req, res) => {
  const topic = String(req.query["topic"] ?? "top").toLowerCase();
  const refresh = req.query["refresh"] === "1";
  const force = req.query["force"] === "1";

  const cached = cache.get(topic);
  const isFresh = cached && Date.now() - cached.at < ttlFor(topic);

  // AI Feed asks with points=1: same feed, plus the preloaded AI points on
  // each story that has them. Anything missing is queued at the front.
  const withPoints = req.query["points"] === "1";
  const respond = (feed: FeedItem[], extra: Record<string, unknown> = {}) => {
    if (withPoints) {
      aiPointsQueueFeed(topic, feed, true);
      res.json({ feed: attachAiPoints(feed), ...extra });
      return;
    }
    res.json({ feed, ...extra });
  };

  if (force) {
    try {
      const buildTimeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("build timeout")), 12_000),
      );
      const feed = await Promise.race([buildFreshFeed(topic), buildTimeout]);
      if (feed.length > 0) {
        cache.set(topic, { at: Date.now(), data: feed });
        persistFeedCache();
        aiPointsQueueFeed(topic, feed);
      }
      respond(feed.length > 0 ? feed : (cached?.data ?? []), { cached: false, forced: true });
    } catch {
      if (cached) {
        refreshInBackground(topic, req.log);
        respond(cached.data, { cached: true, stale: true });
      } else {
        res.status(504).json({ error: "Feed refresh timed out, try again" });
      }
    }
    return;
  }

  if (!refresh && isFresh) {
    respond(cached.data, { cached: true });
    return;
  }

  if (cached) {
    refreshInBackground(topic, req.log);
    respond(cached.data, { cached: true, stale: true });
    return;
  }

  let p = inflightFeed.get(topic);
  if (!p) {
    p = buildFreshFeed(topic)
      .then((feed) => {
        cache.set(topic, { at: Date.now(), data: feed });
        aiPointsQueueFeed(topic, feed);
        return feed;
      })
      .finally(() => {
        inflightFeed.delete(topic);
      });
    inflightFeed.set(topic, p);
  }
  try {
    const feed = await p;
    respond(feed, { cached: false });
  } catch (err) {
    req.log.error({ err }, "feed cold fetch failed");
    res.status(502).json({
      error: err instanceof Error ? err.message : "News provider unavailable",
    });
  }
});

type ContentBlock =
  | { type: "p"; text: string }
  | { type: "img"; src: string; alt?: string };

type ArticleResult = {
  title?: string;
  summaryBullets: string[];
  paragraphs: string[];
  // Raw paragraphs as they came from the publisher's HTML, before any AI
  // dedup pass. Surfaced so the reader's "Original" tab can show the full
  // unedited article.
  originalParagraphs?: string[];
  // Mixed paragraph + image blocks in document order. Web reader renders
  // images inline between paragraphs when present. Falls back to `paragraphs`
  // if absent.
  contentBlocks?: ContentBlock[];
  byline?: string;
  deduped?: boolean;
};

const articleCache = new Map<string, { at: number; data: ArticleResult }>();
const ARTICLE_TTL_MS = 6 * 60 * 60 * 1000;
const ARTICLE_CACHE_MAX_ENTRIES = 300;
const ARTICLE_DISK_CACHE_PATH = "/tmp/particle-news-article-cache.json";
const inflightArticle = new Map<string, Promise<ArticleResult>>();


// Serialising up to 300 full articles is a multi-MB JSON.stringify. Doing it on
// every fetch meant a reader prefetching 80 articles ran it 80 times in a few
// minutes, and each spike grew the heap. Coalesce to one write per 30 s.
let articlePersistTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePersistArticleCache(): void {
  if (articlePersistTimer) return;
  articlePersistTimer = setTimeout(() => {
    articlePersistTimer = null;
    persistArticleCache();
  }, 30_000);
  articlePersistTimer.unref();
}

function persistArticleCache(): void {
  const snapshot: Record<string, { at: number; data: ArticleResult }> = {};
  for (const [url, entry] of articleCache.entries()) {
    snapshot[url] = entry;
  }
  safeWriteJson(ARTICLE_DISK_CACHE_PATH, snapshot);
}

function loadArticleCacheFromDisk(): void {
  const snapshot = safeReadJson<Record<string, { at: number; data: ArticleResult }>>(
    ARTICLE_DISK_CACHE_PATH,
  );
  if (!snapshot) return;
  const now = Date.now();
  for (const [url, entry] of Object.entries(snapshot)) {
    if (entry?.data && now - entry.at < ARTICLE_TTL_MS) {
      articleCache.set(url, entry);
    }
  }
}

function decodeArticleEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16)),
    );
}

// Strip out chrome (scripts, styles, nav, etc.) from an HTML fragment but keep
// paragraph-level structure so we can split sensibly later.
function cleanHtmlFragment(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<header[\s\S]*?<\/header>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<aside[\s\S]*?<\/aside>/gi, " ")
    .replace(/<form[\s\S]*?<\/form>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<figure[\s\S]*?<\/figure>/gi, " ")
    .replace(/<figcaption[\s\S]*?<\/figcaption>/gi, " ")
    .replace(/<!--([\s\S]*?)-->/g, " ")
    .replace(/<\/(p|div|li|h[1-6]|br|section|article)>/gi, "\n\n")
    .replace(/<br\s*\/?>(?!\n)/gi, "\n")
    .replace(/<[^>]+>/g, " ");
}

// Walk article HTML in document order and emit a mixed list of paragraph +
// image blocks. Skips tiny tracker pixels, social icons, and ads heuristically.
// Result is capped at IMG_CAP images and BLOCK_CAP total blocks.
function htmlToContentBlocks(rawHtmlChunk: string): ContentBlock[] {
  const IMG_CAP = 5;
  const BLOCK_CAP = 220;
  const BAD_SRC_RE = /pixel|tracking|analytics|sprite|icon|logo|avatar|emoji|share|social|placeholder|spacer|1x1\.|\.gif\?|adsystem|doubleclick/i;
  const PARA_RE = /<(p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  const IMG_RE = /<img\b[^>]*>/gi;
  // Find every <p>, <li>, <img> with its position in the source.
  type Tok = { pos: number; kind: "p" | "img"; raw: string };
  const toks: Tok[] = [];
  let pm: RegExpExecArray | null;
  while ((pm = PARA_RE.exec(rawHtmlChunk)) !== null) toks.push({ pos: pm.index, kind: "p", raw: pm[2] ?? "" });
  let im: RegExpExecArray | null;
  while ((im = IMG_RE.exec(rawHtmlChunk)) !== null) toks.push({ pos: im.index, kind: "img", raw: im[0] });
  toks.sort((a, b) => a.pos - b.pos);

  const BOILERPLATE_RE =
    /^(advertisement|share this|read more|sign up|subscribe|follow us|related stories?|copyright|all rights reserved|terms of (use|service)|privacy policy|cookies?|by .{1,40}$|published .{1,40}$|updated .{1,40}$)/i;

  const blocks: ContentBlock[] = [];
  const seenImgs = new Set<string>();
  let imgCount = 0;
  for (const t of toks) {
    if (blocks.length >= BLOCK_CAP) break;
    if (t.kind === "p") {
      const text = decodeArticleEntities(cleanHtmlFragment(t.raw))
        .replace(/\s+/g, " ")
        .trim();
      if (text.length > 80 && text.split(" ").length > 14 && !BOILERPLATE_RE.test(text)) {
        blocks.push({ type: "p", text });
      }
    } else if (t.kind === "img" && imgCount < IMG_CAP) {
      // Prefer srcset's first candidate (highest-quality often last; just take first)
      // then data-src (lazy-load), then src.
      let src =
        /\s(?:data-srcset|srcset)=["']([^,"' ]+)/i.exec(t.raw)?.[1] ??
        /\s(?:data-src|data-original|data-lazy-src)=["']([^"']+)["']/i.exec(t.raw)?.[1] ??
        /\ssrc=["']([^"']+)["']/i.exec(t.raw)?.[1];
      if (!src) continue;
      // Strip query-string after first space for srcset descriptors.
      src = src.trim();
      if (src.startsWith("//")) src = "https:" + src;
      if (!/^https?:/i.test(src)) continue;
      if (BAD_SRC_RE.test(src)) continue;
      // Try to read width/height attributes — skip if obviously tiny.
      const w = parseInt(/\swidth=["']?(\d+)/i.exec(t.raw)?.[1] ?? "0", 10) || 0;
      const h = parseInt(/\sheight=["']?(\d+)/i.exec(t.raw)?.[1] ?? "0", 10) || 0;
      if (w > 0 && w < 200) continue;
      if (h > 0 && h < 150) continue;
      if (seenImgs.has(src)) continue;
      seenImgs.add(src);
      const alt = /\salt=["']([^"']*)["']/i.exec(t.raw)?.[1]?.trim();
      blocks.push({ type: "img", src, alt: alt || undefined });
      imgCount++;
    }
  }
  return blocks;
}

function htmlToParagraphs(rawHtmlChunk: string): string[] {
  const text = decodeArticleEntities(cleanHtmlFragment(rawHtmlChunk))
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n\n")
    .trim();
  // Drop boilerplate lines that commonly survive the strip pass.
  const BOILERPLATE_RE =
    /^(advertisement|share this|read more|sign up|subscribe|follow us|related stories?|copyright|all rights reserved|terms of (use|service)|privacy policy|cookies?|by .{1,40}$|published .{1,40}$|updated .{1,40}$)/i;
  return text
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => {
      if (p.length <= 80) return false;
      const words = p.split(" ").length;
      if (words <= 14) return false;
      if (BOILERPLATE_RE.test(p)) return false;
      // Drop tag-cloud / nav dumps — real prose has punctuation; keyword lists don't.
      // Fewer than 1 punctuation mark per 30 words → nav/trending ticker → skip.
      const puncts = (p.match(/[.,;:!?()"]/g) ?? []).length;
      if (words > 20 && puncts < words * 0.033) return false;
      // Drop headline mashups — long blocks where many capitalised sentences are
      // jammed together (TOI trending sidebars). Real paragraphs have < 1 new
      // sentence per 15 words; mashups have a new headline every 5-8 words.
      const sentenceStarts = (p.match(/\. [A-Z]/g) ?? []).length;
      if (words > 30 && sentenceStarts / words > 0.06) return false;
      return true;
    })
    .slice(0, 200);
}

// Inner HTML of the element whose opening tag starts at `start`, matching
// nested same-name tags. A lazy `<div>([\s\S]*?)</div>` regex stops at the
// FIRST inner </div>, which silently cut most articles after a paragraph or
// two — this walks open/close tags instead.
function balancedInner(html: string, start: number, tag: string): string {
  const openEnd = html.indexOf(">", start);
  if (openEnd < 0) return "";
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
  re.lastIndex = openEnd + 1;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m[0].endsWith("/>")) continue;
    depth += m[1] ? -1 : 1;
    if (depth === 0) return html.slice(openEnd + 1, m.index);
  }
  return html.slice(openEnd + 1);
}

// Pull the most likely article body using simple structural heuristics.
// Tries <article>, then common article containers, and falls back to <body>.
// Full story text publishers embed for search engines (schema.org
// NewsArticle.articleBody in <script type="application/ld+json">). Clean,
// no chrome, and present on most Indian news sites.
function jsonLdArticleParagraphs(html: string): string[] {
  let body = "";
  const walk = (v: unknown): void => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const o = v as Record<string, unknown>;
    if (typeof o["articleBody"] === "string" && (o["articleBody"] as string).length > body.length) body = o["articleBody"] as string;
    for (const k of ["@graph", "mainEntity", "mainEntityOfPage", "hasPart"]) walk(o[k]);
  };
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { walk(JSON.parse((m[1] ?? "").trim())); } catch { /* malformed JSON-LD — skip */ }
  }
  if (body.length < 200) return [];
  const text = decodeArticleEntities(body.replace(/<[^>]+>/g, " ")).replace(/\r/g, "");
  let paras = text.split(/\n\s*\n|\n/).map((t) => t.replace(/\s+/g, " ").trim()).filter((t) => t.length > 30);
  // One wall of text → regroup into ~3-sentence paragraphs.
  if (paras.length <= 1) {
    const sentences = text.replace(/\s+/g, " ").match(/[^.!?]+[.!?]+["'”’)]*\s*|[^.!?]+$/g) ?? [];
    paras = [];
    for (let i = 0; i < sentences.length; i += 3) {
      const chunk = sentences.slice(i, i + 3).join("").trim();
      if (chunk.length > 30) paras.push(chunk);
    }
  }
  return paras.slice(0, 200);
}

function extractArticleBody(html: string): {
  bodyHtml: string;
  title?: string;
} {
  const titleMatch =
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(
      html,
    ) ??
    /<meta[^>]+name=["']twitter:title["'][^>]+content=["']([^"']+)["']/i.exec(
      html,
    ) ??
    /<title>([^<]+)<\/title>/i.exec(html);
  const title = titleMatch?.[1] ? decodeArticleEntities(titleMatch[1]).trim() : undefined;

  // Score candidates by real paragraph text, not raw HTML size — an author
  // card or related-links <article> can outweigh the story in markup.
  const pText = (h: string) =>
    [...h.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((m) => (m[1] ?? "").replace(/<[^>]+>/g, "").trim())
      .filter((t) => t.length > 40)
      .join(" ").length;
  const NOT_BODY_RE = /(?:class|id)=["'][^"']*(?:author|byline|bio\b|profile|related|recommend|newsletter|comment|sidebar|footer|promo|trending)[^"']*["']/i;

  // 1. Explicit story-body containers (incl. Indian publishers: HT, NDTV,
  //    Indian Express, The Hindu, Mint, ET, News18).
  const containerPatterns: RegExp[] = [
    /<(div|section)[^>]+itemprop=["']articleBody["'][^>]*>/gi,
    /<(div|section)[^>]+(?:class|id)=["'][^"']*(?:article-body|articleBody|article_body|post-body|entry-content|c-entry-content|story-body|storyBody|storyDetails?|story-details|story_details|story-element|detail-body|full-details|articlebodycontent|ins_storybody|sp-cn|paywall|content-body|article__body|article-content|artText|Normal)[^"']*["'][^>]*>/gi,
  ];
  let best = "";
  let bestLen = 0;
  for (const re of containerPatterns) {
    for (const m of html.matchAll(re)) {
      if (NOT_BODY_RE.test(m[0])) continue;
      const inner = balancedInner(html, m.index ?? 0, (m[1] ?? "div").toLowerCase());
      const len = pText(inner);
      if (len > bestLen) { best = inner; bestLen = len; }
    }
  }
  if (bestLen > 250) return { bodyHtml: best, title };

  // 2. <article> blocks — skip author/related cards, take most paragraph text.
  for (const m of html.matchAll(/<article\b[^>]*>/gi)) {
    if (NOT_BODY_RE.test(m[0])) continue;
    const inner = balancedInner(html, m.index ?? 0, "article");
    const len = pText(inner);
    if (len > bestLen) { best = inner; bestLen = len; }
  }
  if (bestLen > 250) return { bodyHtml: best, title };

  // 2b. Text not in <p> tags (div-based CMSes): biggest non-author
  //     <article> by raw size, as before.
  let rawBest = "";
  for (const m of html.matchAll(/<article\b[^>]*>/gi)) {
    if (NOT_BODY_RE.test(m[0])) continue;
    const inner = balancedInner(html, m.index ?? 0, "article");
    if (inner.length > rawBest.length) rawBest = inner;
  }
  if (rawBest.length > 500) return { bodyHtml: rawBest, title };

  // 3. <main>
  const mainM = /<main\b[^>]*>/i.exec(html);
  if (mainM) {
    const inner = balancedInner(html, mainM.index, "main");
    if (inner.length > 500) return { bodyHtml: inner, title };
  }
  if (best.length > 500) return { bodyHtml: best, title };

  // Fallback: <body>
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  if (bodyMatch?.[1]) return { bodyHtml: bodyMatch[1], title };

  return { bodyHtml: html, title };
}

// Tried in order. Some publishers (Ars Technica, etc.) block generic browser
// User-Agents from datacenter IPs (Replit deploys live on GCP) but happily
// serve Googlebot/Bingbot, since blocking search crawlers would be suicidal
// for SEO. We retry once with Googlebot if the first fetch fails or returns
// a Cloudflare challenge page.
const FETCH_USER_AGENTS = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
];

async function fetchHtmlWithUA(url: string, ua: string): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9_000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": ua,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) {
      throw new Error(`Source ${res.status}`);
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchArticleHtml(url: string): Promise<string> {
  return fetchHtmlWithUA(url, FETCH_USER_AGENTS[0]!);
}

// Publishers known to expose the full article body via the WordPress REST API
// (`/wp-json/wp/v2/posts?slug=…`). For these, we hit the JSON API first because
// their public HTML pages are JS-hydrated and only ship a stub of the body in
// the initial response. The JSON path is faster (smaller payload) and gives
// us the complete article. If anything fails or the response looks empty we
// fall back to the standard HTML extractor — so non-WP behaviour is unchanged.
const WP_JSON_HOSTS = new Set(["techcrunch.com", "9to5mac.com", "9to5google.com"]);

// Strip a few decorative wrappers WordPress wraps around captions/figures so
// the "first paragraph" the dedup model sees is real article prose, not a
// figcaption. The general htmlToParagraphs already drops figures via its tag
// stripping, but this helps the title field render cleanly.
function decodeHtmlEntitiesOnce(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&hellip;/g, "…")
    .replace(/&ldquo;/g, "“")
    .replace(/&rdquo;/g, "”")
    .replace(/&lsquo;/g, "‘")
    .replace(/&rsquo;/g, "’");
}

// Two passes to handle double-encoded entities like `&amp;#8217;` that
// WordPress sometimes emits.
function decodeHtmlEntities(s: string): string {
  const once = decodeHtmlEntitiesOnce(s);
  return /&[a-z#0-9]+;/i.test(once) ? decodeHtmlEntitiesOnce(once) : once;
}

async function tryWordPressJson(
  url: string,
): Promise<{ paragraphs: string[]; title?: string } | null> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^www\./, "");
  if (!WP_JSON_HOSTS.has(host)) return null;
  const segments = parsed.pathname.split("/").filter(Boolean);
  const slug = segments[segments.length - 1];
  if (!slug) return null;
  const apiUrl = `${parsed.origin}/wp-json/wp/v2/posts?slug=${encodeURIComponent(slug)}&_fields=title,content`;
  const ctrl = new AbortController();
  // 2.5s timeout: WP-JSON is a small JSON read; if it can't respond fast we
  // bail and let the HTML fallback run, keeping worst-case latency at
  // ~11.5s (2.5s WP + 9s HTML) instead of 13s.
  const timer = setTimeout(() => ctrl.abort(), 2_500);
  try {
    const res = await fetch(apiUrl, {
      signal: ctrl.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        Accept: "application/json",
      },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Array<{
      title?: { rendered?: string };
      content?: { rendered?: string };
    }>;
    if (!Array.isArray(data) || data.length === 0) return null;
    const post = data[0];
    const html = post?.content?.rendered;
    if (typeof html !== "string" || !html) return null;
    const paragraphs = htmlToParagraphs(html);
    // Sanity floor: WP-JSON should give us a real article body. We accept
    // anything ≥2 paragraphs (covers legit short news posts) — the HTML
    // fallback only runs if we got 0–1 paragraphs back, which usually means
    // the post is deleted, paywalled, or returned an unexpected shape.
    if (paragraphs.length < 2) return null;
    const titleRaw = post?.title?.rendered;
    const title =
      typeof titleRaw === "string" && titleRaw
        ? decodeHtmlEntities(titleRaw.replace(/<[^>]+>/g, "")).trim()
        : undefined;
    return { paragraphs, title };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Build an AMP URL for publishers known to block datacenter IPs on their main
// site but serve AMP pages via the AMP CDN without IP restrictions.
function toAmpUrl(_url: string): string | null {
  return null;
}

async function extractArticle(url: string): Promise<ArticleResult> {
  // Fast path for known WordPress publishers (currently TechCrunch). Returns
  // the full article body via their public JSON API — bypasses the JS-hydrated
  // stub HTML their page ships with. Falls through to HTML extraction on any
  // failure, so non-WP sites and WP failures both behave exactly as before.
  const wp = await tryWordPressJson(url);
  if (wp) {
    return {
      title: wp.title,
      summaryBullets: [],
      paragraphs: wp.paragraphs,
    };
  }
  // First attempt with a desktop browser UA. If extraction yields nothing
  // (often a Cloudflare interstitial on datacenter IPs), retry with a Googlebot
  // UA which most publishers whitelist for SEO.
  for (let i = 0; i < FETCH_USER_AGENTS.length; i++) {
    let html: string;
    try {
      html = await fetchHtmlWithUA(url, FETCH_USER_AGENTS[i]!);
    } catch (err) {
      // Network/HTTP error on this UA — try the next one if we have any.
      if (i === FETCH_USER_AGENTS.length - 1) throw err;
      continue;
    }
    const { bodyHtml, title } = extractArticleBody(html);
    let paragraphs = htmlToParagraphs(bodyHtml);
    let contentBlocks = htmlToContentBlocks(bodyHtml);
    // Pick the source with the most real story text: scraped body vs the
    // publisher's embedded JSON-LD articleBody. JSON-LD wins near-ties — it
    // carries no bios, captions or related links.
    const textLen = (ps: string[]) => ps.reduce((n, t) => n + t.length, 0);
    const ld = jsonLdArticleParagraphs(html);
    if (ld.length > 0 && textLen(ld) >= textLen(paragraphs) * 0.8) {
      paragraphs = ld;
      contentBlocks = ld.map((text) => ({ type: "p" as const, text }));
    }
    if (textLen(paragraphs) < 300) {
      const whole = htmlToParagraphs(html);
      if (textLen(whole) > textLen(paragraphs)) {
        paragraphs = whole;
        if (contentBlocks.length === 0) contentBlocks = htmlToContentBlocks(html);
      }
    }
    if (paragraphs.length > 0 || i === FETCH_USER_AGENTS.length - 1) {
      if (paragraphs.length === 0) {
        const ampUrl = toAmpUrl(url);
        if (ampUrl) {
          try {
            const ampHtml = await fetchHtmlWithUA(ampUrl, FETCH_USER_AGENTS[0]!);
            const { bodyHtml: ampBody, title: ampTitle } = extractArticleBody(ampHtml);
            const ampParas = htmlToParagraphs(ampBody);
            const ampBlocks = htmlToContentBlocks(ampBody);
            if (ampParas.length > 0) return { title: ampTitle ?? title, summaryBullets: [], paragraphs: ampParas, contentBlocks: ampBlocks };
          } catch { /* fall through */ }
        }
      }
      return { title, summaryBullets: [], paragraphs, contentBlocks };
    }
  }
  return { summaryBullets: [], paragraphs: [] };
}

function trimArticleCacheIfNeeded(): void {
  if (articleCache.size <= ARTICLE_CACHE_MAX_ENTRIES) return;
  const oldestKey = articleCache.keys().next().value;
  if (oldestKey) articleCache.delete(oldestKey);
}

async function getOrFetchArticle(url: string): Promise<ArticleResult> {
  const cached = articleCache.get(url);
  // Treat zero-paragraph cache entries as misses. They are almost always the
  // result of a transient publisher block (e.g. Cloudflare 403 from a
  // datacenter IP) and we'd rather retry — possibly with a different UA — than
  // serve a blank article for the next 6 hours.
  const cachedHasContent =
    cached && (cached.data.paragraphs?.length ?? 0) > 0;
  if (cached && cachedHasContent && Date.now() - cached.at < ARTICLE_TTL_MS) {
    // True LRU: refresh recency on hit by re-inserting the key.
    articleCache.delete(url);
    articleCache.set(url, cached);
    return cached.data;
  }
  const inflight = inflightArticle.get(url);
  if (inflight) return inflight;
  const p = extractArticle(url)
    .then((data) => {
      // Only cache successful extractions so a transient block doesn't pin a
      // bad result for the full TTL window.
      if ((data.paragraphs?.length ?? 0) > 0) {
        // Apply non-AI cleaning pipeline; fall back to raw on any error.
        try {
          const { paragraphs: cleaned, originalParagraphs } = cleanArticleParagraphs(
            data.paragraphs,
            undefined,
            { headline: data.title },
          );
          data = { ...data, paragraphs: cleaned, originalParagraphs, deduped: true };
        } catch (_) {
          // cleaning failed — serve raw
        }
        // title and image src/alt are slices of the fetched page HTML; without
        // this copy each cached article kept its whole source page in memory.
        data = detachStrings(data);
        articleCache.set(url, { at: Date.now(), data });
        trimArticleCacheIfNeeded();
        schedulePersistArticleCache();
      } else {
        // Drop any prior empty entry so the next request retries cleanly.
        articleCache.delete(url);
      }
      return data;
    })
    .finally(() => {
      inflightArticle.delete(url);
    });
  inflightArticle.set(url, p);
  return p;
}

// Hydrate the article cache from disk on boot.
loadArticleCacheFromDisk();
// eslint-disable-next-line no-console
console.log(`[boot] articleCache=${articleCache.size} entries (from disk)`);

router.get("/article", async (req, res) => {
  const url = String(req.query["url"] ?? "");
  if (!url || !/^https?:\/\//i.test(url)) {
    res.status(400).json({ error: "Invalid url" });
    return;
  }
  try {
    const data = await getOrFetchArticle(url);
    if (!data.paragraphs.length) {
      res.status(502).json({ error: "Couldn't extract article body" });
      return;
    }
    res.json({
      ...data,
      // originalParagraphs is set by the cleaning pipeline; fall back to
      // paragraphs for backwards compat with older cache entries.
      originalParagraphs: data.originalParagraphs ?? data.paragraphs,
      deduped: data.deduped ?? false,
      cached: true,
    });
  } catch (err) {
    req.log.error({ err }, "article extract failed");
    res.status(502).json({
      error: err instanceof Error ? err.message : "Couldn't fetch article",
    });
  }
});

// Lightweight prefetch: warms the article cache without blocking the caller.
router.get("/article/prefetch", (req, res) => {
  const url = String(req.query["url"] ?? "");
  if (!url || !/^https?:\/\//i.test(url)) {
    res.status(400).end();
    return;
  }
  getOrFetchArticle(url).catch(() => {});
  res.status(204).end();
});

// ----- On-demand AI summary -----
// Accepts paragraphs + optional type ("summary" | "fiveWs" | "eli5").
// Cached 24 h per url+type so repeat taps are instant.
type AiSummaryEntry = { at: number; bullets: string[]; summary: string; fiveWs: string[]; eli5: string; keyPeople?: string[]; keyCompanies?: string[] };

// Article-reader entity pills drive entity follows, so junk here pollutes the
// user's feed tuning. Drop roles, metrics, chrome and dupes from AI lists.
const ENTITY_JUNK_RE = /^(?:ceos?|cfo|coo|cto|md|vp|pm|cm|mp|mla|chairman|chairwoman|minister|president|spokesperson|official|officials|gdp|gst|ipo|eps|ebit(?:da)?|usd|inr|eur|ai|quick read|read more|full story|news|report|reports|the company|the government|police)$/i;
function cleanAiEntities(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of v) {
    const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (s.length < 2 || s.length > 60 || ENTITY_JUNK_RE.test(s)) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}
// Forgiving parse shared by the usability guard and the response builder, so
// "is this answer good enough to serve?" is decided by exactly the same code
// that builds what gets served. Strips code fences, pulls out the first {...}
// block, and escapes raw newlines that slipped inside string values.
// ministral-8b confabulates statistics. Measured on a source containing no
// figures beyond "two percent" (2026-10-06), four of four runs invented
// specifics: interest rates 5.1/5.3/6.1/4.2, percentages 11 and 15, and dates
// 2023-2025. That is disqualifying for a news summary — but it is detectable,
// because a fabricated number is one that does not appear in the article.
// Any digit in the output must be traceable to the source (or to the publish
// date we hand the model). Applied to the BULK tier only: Groq is the trusted
// tier, and rejecting its output would turn embellishment into a 502.
function numbersGrounded(generated: string, source: string): boolean {
  const srcNums = new Set((source.match(/\d+(?:\.\d+)?/g) ?? []));
  const WORD_NUM: Record<string, string> = {
    one: "1", two: "2", three: "3", four: "4", five: "5",
    six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  };
  for (const [w, d] of Object.entries(WORD_NUM)) {
    if (new RegExp(`\\b${w}\\b`, "i").test(source)) srcNums.add(d);
  }
  const generatedNums = generated.match(/\d+(?:\.\d+)?/g) ?? [];
  return generatedNums.every((n) => srcNums.has(n));
}

function parseSummaryJson(raw: string): { bullets?: string[]; summary?: string; fiveWs?: string[]; eli5?: string; keyPeople?: unknown; keyOrganizations?: unknown; keyCompanies?: unknown } {
  const cleaned = (raw ?? "").replace(/```json|```/g, "").trim();
  try { return JSON.parse(cleaned); } catch { /* try harder below */ }
  try {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) {
      const safe = m[0].replace(/("(?:[^"\\]|\\.)*")|(\r?\n)/g, (_full, str) => (str ? str : "\\n"));
      return JSON.parse(safe);
    }
  } catch { /* give up */ }
  return {};
}

const aiSummaryCache = new Map<string, AiSummaryEntry>();
const AI_SUMMARY_TTL_MS = 24 * 60 * 60 * 1000;
// Guards for the client pre-warm herd: coalesce identical in-flight requests,
// cap concurrent Groq generations, and trip a 60s breaker on a 429 so the
// whole queue backs off instead of retrying into the same rate-limit wall.
const aiSummaryInflightMap = new Map<string, Promise<AiSummaryEntry>>();
let aiSummaryActiveCount = 0;
const AI_SUMMARY_MAX_CONCURRENT = 4;
// Article summaries now use SambaNova (separate free budget, no gate needed).

type AiSummaryType = "summary" | "fiveWs" | "eli5";

function aiPrompt(
  type: AiSummaryType,
  text: string,
  opts: { maxWords?: number; keyPoints?: number; eli5Tone?: 'kid' | 'casual' | 'plain'; publishedAt?: string } = {},
): { prompt: string; maxTokens: number } {
  const maxWords = Math.max(80, Math.min(750, opts.maxWords ?? 250));
  const keyPoints = Math.max(3, Math.min(10, opts.keyPoints ?? 3));
  const eli5Tone = opts.eli5Tone ?? 'casual';
  // Map words → paragraph count for the summary prompt.
  const paraCount = maxWords < 180 ? 2 : maxWords < 320 ? 3 : 4;
  // Same fix as Deep Dive (v19): with no date, the model has nothing to
  // check "who currently holds this office/role" against and falls back to
  // its own training-data priors, which can flip current/former status on
  // stories set well after those priors were formed. This prompt previously
  // had ZERO date context at all — worse than Deep Dive, which at least had
  // a headline.
  const dateLine = opts.publishedAt && Number.isFinite(Date.parse(opts.publishedAt))
    ? `Published: ${new Date(opts.publishedAt).toDateString()}\n`
    : `Published: unknown — do not assume a date\n`;
  const titlesRule = ' Use ONLY the exact title/status (e.g. "President", "former President", "CEO") the article itself gives each person — never your own assumed knowledge of who currently holds a role, which may predate this article.';
  // The "be specific, give exact figures" rule below was actively CAUSING
  // fabrication: handed an article with no numbers in it, models invented them
  // to comply. Measured 2026-10-06 on an ECB story whose only figure was "two
  // percent" — ministral-8b produced rates of 5.1/5.3/6.1, and gpt-oss-120b
  // invented a EUR/USD rate of 1.07 in five of six runs. Specificity must never
  // outrank grounding, so this rule is stated last and marked as overriding.
  const groundingRule = ' NEVER introduce a number, date, percentage, price, or statistic that does not appear in the article. If the article gives no figure, write the claim without one — "energy prices fell" is correct; "energy prices fell 12%" when the article states no percentage is a fabrication. This rule OVERRIDES the instruction to be specific.';
  // Token budget = ~1.6x word target, plus 200 for bullets + JSON overhead.
  const summaryTokens = Math.round(maxWords * 1.6) + 330;
  switch (type) {
    case "fiveWs":
      return {
        maxTokens: 1100,
        prompt: `Analyze this news article. Return ONLY valid JSON (no markdown, no prose, no code fences) with exactly 5 entries:
{"fiveWs":["WHO: ...","WHAT: ...","WHEN: ...","WHERE: ...","WHY: ..."]}

Rules:
- Exactly 5 entries in this order: WHO, WHAT, WHEN, WHERE, WHY.
- Each entry MUST start with its label followed by ": ".
- Each entry is one continuous block of text — NO line breaks inside any entry.
- TOTAL across all 5 entries ~300 words (range 280-340). Distribute as the story demands; WHAT and WHY usually carry the most.
- Be specific: named parties, exact figures, dates, places. No filler.
- Neutral tone. No bullets, no markdown inside the strings.
-${titlesRule}
-${groundingRule}

${dateLine}Article: ${text}`,
      };
    case "eli5": {
      const toneInstruction = eli5Tone === 'kid'
        ? 'Explain like to a curious 8-year-old. Use very short words, fun analogies (toys, animals, school).'
        : eli5Tone === 'plain'
          ? 'Explain in plain English. Clear, direct, neutral. No childish analogies; just simple jargon-free sentences.'
          : 'Explain simply, like to a smart 13-year-old. Friendly conversational tone, light analogies OK.';
      return {
        maxTokens: 300,
        prompt: `${toneInstruction} Return ONLY valid JSON:
{"eli5":"<explanation in 80-100 words, simple language, no jargon>"}
(${titlesRule.trim()} ${groundingRule.trim()})
${dateLine}Article: ${text}`,
      };
    }
    default: {
      const bulletExamples = Array.from({ length: keyPoints },
        () => '"<complete 1-2 sentence takeaway, ~30-40 words>"').join(',');
      const wordRange = `${Math.round(maxWords * 0.85)}-${Math.round(maxWords * 1.1)}`;
      return {
        maxTokens: summaryTokens,
        prompt: `You are an experienced news editor writing for an intelligent, time-pressed reader. Write a story-style summary of this article that reads like sharp journalism, not a mechanical shortening. Return ONLY a valid JSON object, no prose before or after, no markdown fences.

Schema:
{"summary":"<news-style narrative, ${wordRange} words, ${paraCount} paragraphs separated by \\n\\n. Plain journalistic prose. NO bullets, NO headers.>","bullets":[${bulletExamples}],"keyPeople":["<full name of a real human named in the article>"],"keyOrganizations":["<company, brand, government body, agency, party, institution named in the article>"]}

Editorial rules:
- Lead with the single most important fact, not a scene-setting preamble.
- Be specific: name the people, organizations, exact figures, dates and places from the source — never vague placeholders like "officials said" or "a significant number" when the article gives you the real name or number.
- Explain WHY it matters or what happens next, not just what happened — one sentence of context or consequence beats a restated fact.
- Every sentence must add new information; never restate the same fact two different ways to fill space.
- Avoid generic AI phrasing ("in a significant development", "this comes as", "it remains to be seen") — write like a human editor, not a template.
- "bullets" are NOT a compressed rehash of the summary — each one should surface a distinct concrete detail (a figure, a quote, a name, a next step) that a skimming reader would want even if they only read the bullets.
-${titlesRule}
-${groundingRule}

Hard rules:
- "summary" MUST be ${wordRange} words across ${paraCount} paragraphs separated by \\n\\n.
- "bullets" array MUST have EXACTLY ${keyPoints} entries.
- Each bullet is 1-2 COMPLETE sentences, ~30-40 words — never a sentence fragment, never cut off mid-thought.
- "keyPeople": up to 6 real individual humans, full names as written in the article, most central first. Brands named after people (Louis Vuitton, Ralph Lauren) are ORGANIZATIONS, not people. Never job titles ("CEO", "minister"), never page/UI text.
- "keyOrganizations": up to 6 companies, brands, publications, governments, agencies, parties, courts, institutions named in the article, most central first. Never job titles, metrics or currencies (CEO, GDP, IPO, USD). Use [] when none.

${dateLine}Article:
${text}`,
      };
    }
  }
}

// ----- AI cluster labels (stale-while-revalidate, 30-min TTL) -----
// Accepts a flat list of story headlines from the client, returns AI-generated
// topic group labels. The server caches by topic + content fingerprint so
// repeated requests within the TTL window are instant.

async function runLabelClustering(
  cacheKey: string,
  fingerprint: string,
  topic: string,
  texts: string[],
): Promise<{ label: string; indices: number[] }[]> {
  const limited = texts.slice(0, 30);
  const headlineList = limited.map((t, i) => `${i}: ${t}`).join('\n');

  const prompt = `You are a senior news editor. Group these ${topic} headlines into clusters and write SHARP, JOURNALISTIC labels.

${headlineList}

GROUPING RULES (strict):
- Cluster only stories about the SAME UNDERLYING EVENT or the SAME ONGOING SITUATION involving the same primary entity.
- Same broad theme is NOT enough (e.g. "tech", "politics"). It must be the same event/entity.
- Examples of SAME cluster: 3 outlets covering today's Fed rate decision; multiple stories on the iPhone 17 launch event.
- Examples of DIFFERENT clusters: Fed rate decision vs general inflation explainer; iPhone 17 launch vs Apple Vision Pro update.
- Each headline number appears in exactly one group.
- 3-7 groups maximum.
- Singletons → "Other".

HEADLINE STYLE — write each label as a COMPLETE news headline, not a section title:
- 6-7 words. Sentence case (capitalise first word + proper nouns only).
- Must be a COMPLETE grammatical sentence — never cut off mid-thought.
- DECLARATIVE only. Never start with How/What/Will/Can/Should/Is/Are/Did/Why/Who/When/Could — use statements, not questions.
- Tell the reader WHAT HAPPENED or WHAT IS HAPPENING. Use an active verb.
- Include the key entity AND the action/outcome: "Delhi hotel fire kills three, CM honours rescue workers" not "Delhi: 3 members".
- Be specific: named parties, exact stakes, key outcome. No filler words.
- For ongoing stories use present tense: "Iran and US signal nuclear deal is within reach".
- No vague labels like "Politics", "Tech", "Updates", "Latest". No clickbait. No emoji.
- "Other" is the only allowed exception (for unrelated singletons only).

Return JSON only:
{"groups":[{"label":"<sharp label>","indices":[0,1,4]},{"label":"Other","indices":[2,3]}]}`;
  const text = await callGroq(prompt, 900, { model: GROQ_MODEL_FAST, task: "cluster-labels" });
  const raw = text.replace(/```json|```/g, '').trim();
  const parsed = JSON.parse(raw) as { groups?: { label: string; indices: number[] }[] };
  if (!Array.isArray(parsed?.groups)) throw new Error('bad AI response');

  const result = parsed.groups;
  globalClusterCache.set(cacheKey, { clusters: result, fingerprint, ts: Date.now() });
  return result;
}

let labelClusteringInProgress = false;

router.post("/cluster-labels", async (req, res) => {
  const { topic = 'breaking', headlines } = req.body as {
    topic?: string;
    headlines?: { id: string; text: string }[];
  };

  if (!Array.isArray(headlines) || headlines.length < 3) {
    res.json({ groups: [], cached: false });
    return;
  }

  const fingerprint = headlines.slice(0, 20).map(h => h.text.slice(0, 20)).join('|');
  const cacheKey = `labels_${topic}`;
  const cached = globalClusterCache.get(cacheKey);

  const mapResult = (clusters: { label: string; indices: number[] }[]) =>
    clusters
      .filter(g => g.label.toLowerCase() !== 'other')
      .map(g => ({
        label: g.label,
        ids: g.indices.filter(i => i < headlines.length).map(i => headlines[i]!.id),
      }));

  if (cached && cached.fingerprint === fingerprint) {
    if (Date.now() - cached.ts < CLUSTER_TTL) {
      res.json({ groups: mapResult(cached.clusters), cached: true });
      return;
    }
    // Stale but same content: return immediately, refresh in background
    if (!labelClusteringInProgress) {
      labelClusteringInProgress = true;
      runLabelClustering(cacheKey, fingerprint, topic, headlines.map(h => h.text))
        .finally(() => { labelClusteringInProgress = false; });
    }
    res.json({ groups: mapResult(cached.clusters), cached: true, stale: true });
    return;
  }

  // Content changed or no cache: wait for fresh AI grouping
  try {
    const groups = await runLabelClustering(cacheKey, fingerprint, topic, headlines.map(h => h.text));
    res.json({ groups: mapResult(groups), cached: false });
  } catch (err) {
    req.log.warn({ err }, 'cluster-labels failed');
    res.json({ groups: [], cached: false, error: true });
  }
});

router.post("/ai-summary", async (req, res) => {
  const { url, paragraphs, type = "summary", maxWords, keyPoints, eli5Tone, publishedAt, background } = req.body as {
    url?: string;
    paragraphs?: string[];
    type?: AiSummaryType;
    maxWords?: number;
    keyPoints?: number;
    eli5Tone?: 'kid' | 'casual' | 'plain';
    publishedAt?: string;
    background?: boolean;
  };
  if (!url || !Array.isArray(paragraphs) || paragraphs.length === 0) {
    res.status(400).json({ error: "url and paragraphs required" });
    return;
  }

  // v4 — cache key now includes maxWords + keyPoints so changing Customize
  // → summary length / key points count yields a fresh response instead of
  // serving the prior result. (Server-side previously ignored those params.)
  // v5 — include eli5Tone so kid/casual/plain yield distinct caches.
  // v6 — added publish-date anchor + titles/office grounding rule (same fix
  // as Deep Dive v19) — this prompt had ZERO date context, worse than Deep
  // Dive which at least got a headline. Bump invalidates stale caches.
  const cacheKey = `${url}:${type}:${type === "summary" ? "v8" : "v7"}:${maxWords ?? 'd'}:${keyPoints ?? 'd'}:${eli5Tone ?? 'd'}`;
  const hashKey = createHash("md5").update(cacheKey).digest("hex");
  const diskPath = `/tmp/ai-summary-${hashKey}.json`;

  // Check in-memory cache
  const cached = aiSummaryCache.get(cacheKey);
  if (cached && Date.now() - cached.at < AI_SUMMARY_TTL_MS) {
    res.json({ ...cached, cached: true });
    return;
  }

  // Check disk cache
  const diskCached = safeReadJson<AiSummaryEntry>(diskPath);
  if (diskCached && Date.now() - diskCached.at < AI_SUMMARY_TTL_MS) {
    aiSummaryCache.set(cacheKey, diskCached);
    res.json({ ...diskCached, cached: true });
    return;
  }

  // Expired-but-present copy → stale-while-revalidate below: serve it
  // instantly, refresh in the background. Same pattern clusters use.
  const staleEntry = cached ?? diskCached ?? null;

  if (!process.env["GROQ_API_KEY"]) {
    res.status(502).json({ error: "AI not configured" });
    return;
  }

  // Load shedding — client pre-warm fires 40 of these per session, so without
  // guards a few concurrent sessions turn into a Groq 429 retry storm that
  // also starves Deep Dive / Q&A (shared RPM).
  // Article summaries use SambaNova (separate provider, no Groq RPM contention).
  // Coalesce: identical request already generating → share its result instead
  // of a duplicate Groq call (two users pre-warming the same story).
  const inflight = aiSummaryInflightMap.get(cacheKey);
  if (inflight) {
    if (staleEntry) { res.json({ ...staleEntry, cached: true, stale: true }); return; }
    try { res.json({ ...(await inflight), cached: true }); }
    catch { res.status(502).json({ error: "AI summary unavailable" }); }
    return;
  }
  if (aiSummaryActiveCount >= AI_SUMMARY_MAX_CONCURRENT) {
    if (staleEntry) { res.json({ ...staleEntry, cached: true, stale: true }); return; }
    res.status(503).set("Retry-After", "5").json({ error: "AI summary busy" });
    return;
  }

  const generate = (async (): Promise<AiSummaryEntry> => {
    const text = paragraphs.slice(0, 20).join(" ").slice(0, 2500);
    // Ratio guard — a summary must be meaningfully shorter than its source or
    // the model pads/hallucinates to hit the word target. Cap at ~45% of the
    // article, floor 60 words so tiny articles still get a usable summary.
    // Long articles (800+ words) honor the user's Customize setting untouched.
    const sourceWords = text.split(/\s+/).filter(Boolean).length;
    const ratioCap = Math.max(60, Math.round(sourceWords * 0.45));
    const effectiveMaxWords = Math.min(maxWords ?? 250, ratioCap);
    const effectiveKeyPoints = sourceWords < 150 ? Math.min(keyPoints ?? 3, 2) : keyPoints;
    const { prompt, maxTokens } = aiPrompt(type as AiSummaryType, text, { maxWords: effectiveMaxWords, keyPoints: effectiveKeyPoints, eli5Tone, publishedAt });
    let raw = "{}";
    let sambaNote = "";
    // 30s abort — without it a hung provider held the request until the
    // client gave up (Deep Dive always had one; summaries didn't).
    // Budgets are per provider (see withTimeout). Gemini has been answering
    // in ~40s under load; rather than wait that out, cut it short and let
    // Groq — historically 2-4s for a summary — actually get a turn.
    const T_FAST = 12_000, T_GROQ = 18_000, T_GROQ_LAST = 12_000;
    // Groq Scout → 8b last resort. Scout shares a single rate/pause budget
    // with Deep Dive and pre-warm bursts, so it can be paused/429 even when
    // the 8b model (separate gate) is free — without this fallback, that
    // meant a flat 502 to the reader whenever Scout was unavailable and
    // SambaNova also failed. Mirrors the /deepdive last-resort tier.
    const groqScoutThenFast = async (): Promise<string> => {
      try {
        return (await withTimeout(T_GROQ, (signal) =>
          callGroq(prompt, maxTokens, { model: GROQ_MODEL, task: "article-summary", jsonMode: true, signal, background: !!background }))) || "{}";
      } catch (scoutErr) {
        const s = scoutErr instanceof Error ? scoutErr.message : String(scoutErr);
        req.log.warn({ err: s }, "ai-summary: Groq Scout failed, falling back to 8b");
        try {
          return (await withTimeout(T_GROQ_LAST, (signal) =>
            callGroq(prompt, maxTokens, { model: GROQ_MODEL_FAST, task: "article-summary", jsonMode: true, signal, background: !!background }))) || "{}";
        } catch (fastErr) {
          const f = fastErr instanceof Error ? fastErr.message : String(fastErr);
          throw new Error(`scout: ${s} || 20b: ${f}`);
        }
      }
    };
    // Deliberately NOT the bulk tier. ministral-8b is the only model Mistral
    // free mode funds, and it fabricates figures — measured 1 accepted vs 13
    // rejected by the grounding check, so it fell through to Groq anyway while
    // costing a wasted call and ~1-2s. Mistral now only does the label and
    // classification jobs, where it emits categories rather than prose.
    //
    // The grounding check stays on as a MONITOR over whatever is served: it
    // found gpt-oss-120b inventing a EUR/USD rate of 1.07 in five of six runs,
    // so this is not a small-model-only problem. Warn and count, never reject —
    // failing the trusted tier here would turn embellishment into a 502.
    const groundingSource = `${text} ${publishedAt ?? ""}`;
    try {
      raw = await groqScoutThenFast();
    } catch (groqErr) {
      const g = groqErr instanceof Error ? groqErr.message : String(groqErr);
      // Pre-warm is speculative: never spend the rescue budget on it. A
      // skipped pre-warm just means the article generates on first tap.
      if (background) throw new Error(`prewarm-skipped: ${g}`);
      if (!fastRescueAvailable()) throw new Error(`groq: ${g}`);
      req.log.warn({ err: g }, "ai-summary: Groq failed, trying the rescue tier");
      try {
        raw = (await withTimeout(T_FAST, (signal) =>
          callSambaNova(prompt, maxTokens, { task: "article-summary", signal }))) || "{}";
      } catch (rescueErr) {
        // Both providers down — report BOTH reasons, not just Groq's.
        sambaNote = rescueErr instanceof Error ? rescueErr.message : String(rescueErr);
        throw new Error(`groq: ${g} | rescue: ${sambaNote}`);
      }
    }

    const parsed = parseSummaryJson(raw);

    const result: AiSummaryEntry = {
      at: Date.now(),
      bullets: Array.isArray(parsed.bullets) ? parsed.bullets.slice(0, 12) : [],
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      fiveWs: Array.isArray(parsed.fiveWs) ? parsed.fiveWs.slice(0, 5) : [],
      eli5: typeof parsed.eli5 === "string" ? parsed.eli5 : "",
      keyPeople: cleanAiEntities(parsed.keyPeople, 6),
      keyCompanies: cleanAiEntities(parsed.keyOrganizations ?? parsed.keyCompanies, 6),
    };

    // Fabrication monitor (see groundingSource above): never blocks a response,
    // but makes ungrounded figures countable instead of invisible.
    const servedBody = [result.summary, ...result.bullets, ...result.fiveWs, result.eli5].join(" ");
    if (servedBody.trim() && !numbersGrounded(servedBody, groundingSource)) {
      ungroundedServed++;
      req.log.warn({ url, type }, "ai-summary: served output contains figures absent from the article");
    } else if (servedBody.trim()) {
      groundedServed++;
    }

    // Only cache if the result is genuinely useful. For "summary" we now
    // REQUIRE the narrative `summary` field to be meaningful — bullets-only
    // responses are treated as failures so the next request retries against
    // Groq instead of serving a poisoned cache for 24h.
    const hasContent = (type === "summary" && result.summary.length > 100)
      || (type === "fiveWs" && result.fiveWs.length >= 3)
      || (type === "eli5" && result.eli5.length > 30);
    if (hasContent) {
      aiSummaryCache.set(cacheKey, result);
      safeWriteJson(diskPath, result);
    }
    return result;
  })();

  aiSummaryActiveCount++;
  aiSummaryInflightMap.set(cacheKey, generate);
  // Stale-while-revalidate: expired copy goes out instantly; the refresh
  // continues in the background and lands in cache for the next request.
  if (staleEntry) {
    generate.catch(() => {}).finally(() => {
      aiSummaryActiveCount--;
      aiSummaryInflightMap.delete(cacheKey);
    });
    res.json({ ...staleEntry, cached: true, stale: true });
    return;
  }
  try {
    const result = await generate;
    res.json({ ...result, cached: false });
  } catch (err) {
    req.log.error({ err }, "ai-summary failed");
    // Include the actual failure reason (e.g. "rate-gate-paused", "Groq 429",
    // "AI returned no parseable content") — these are internal diagnostic
    // strings, not secrets, and the client now surfaces them instead of a
    // bare "HTTP 502" so failures are distinguishable without server logs.
    const reason = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: `AI summary unavailable (${reason})` });
  } finally {
    aiSummaryActiveCount--;
    aiSummaryInflightMap.delete(cacheKey);
  }
});

router.get("/image", async (req, res) => {
  const url = String(req.query["url"] ?? "");
  if (!url || !/^https?:\/\//i.test(url)) {
    res.status(400).send("Invalid url");
    return;
  }
  try {
    const upstream = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      },
    });
    if (!upstream.ok || !upstream.body) {
      res.status(upstream.status || 502).send("Upstream image failed");
      return;
    }
    const contentType = upstream.headers.get("content-type") ?? "image/jpeg";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=86400, immutable");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.end(buf);
  } catch (err) {
    req.log.warn({ err }, "image proxy failed");
    res.status(502).send("Image proxy failed");
  }
});

// ── AI Deep Dive — one-shot structured story understanding ─────────────────
// POST /api/news/deepdive
// Body: { url, headline, paragraphs }
// Returns: { tldr[], narrative, insight, questions[], tags[] } — all in ONE
// Claude call. Cached aggressively (memory + disk) to keep cost down.
interface TldrSection { heading: string; bullets: string[]; }
interface StorySection { heading: string; body: string; }
interface Quote { text: string; by: string; }
interface DeepDiveResult {
  at: number;
  tldr: string[];
  tldrSections: TldrSection[];
  narrative: string;
  storySections: StorySection[];
  quote: Quote | null;
  keyQuotes: Quote[];
  insight: string;
  questions: string[];
  tags: string[];
  keyPeople: string[];
  keyCompanies: string[];
  topics: string[];
  articlesRead: number;
  articlesAttempted: number;
  confidence: number;
}
const deepDiveCache = new Map<string, DeepDiveResult>();
const DEEPDIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
// Coalesce concurrent generations of the same dive: the client pre-warm and a
// user's card view often request the same url+depth seconds apart — without
// this, both paid a full 20-40s Groq generation.
const deepDiveInflight = new Map<string, Promise<DeepDiveResult>>();

// Fetch + extract the full readable text of one article. Returns "" on failure
// (paywall, JS-only page, timeout) so callers can fall back to summaries.
// TOI (and some other Indian publishers) append trending-topic tickers +
// site-nav dumps after the article body. Truncate at the first occurrence.
const PUBLISHER_JUNK_STOP_RE =
  /\bHeadlines\s+Sports\s+News\b|\bBusiness\s+News\s+India\s+News\b|\bTOI\s+Home\s+Decor\b|\bIs\s+Bank\s+Open\s+Today\b|\bGold\s+Rate\s+Today\b|\bPetrol\s+Price\s+Today\b|\bCricbuzz\b|\bNewspaper\s+Subscription\b|\bFood\s+News\s+TV\b|\bTimes\s+Life\s+Times\b|\bLifestyle\s+Newspaper\b|\bGet\s+the\s+latest\s+.{0,80}?\bLive\s+Updates?\b|\bFollow\s+the\s+latest\s+breaking\s+news\b.{0,150}?\bHindustan\s+Times\b/i;

async function fetchArticleText(u: string): Promise<string> {
  try {
    const html = await fetchArticleHtml(u);
    const { bodyHtml } = extractArticleBody(html);
    let paras = htmlToParagraphs(bodyHtml);
    if (paras.length < 2) paras = htmlToParagraphs(html);
    // Truncate at publisher navigation/tag-cloud footer
    const cutIdx = paras.findIndex(p => PUBLISHER_JUNK_STOP_RE.test(p));
    if (cutIdx > 0) paras = paras.slice(0, cutIdx);
    return paras.join("\n\n").trim();
  } catch {
    return "";
  }
}

// ── Confidence scoring helpers ───────────────────────────────────────────────
// Tier-1: gold-standard wire services / major nationals.
// Tier-2: reputable regional / sector outlets.
const TRUSTED_T1 = new Set([
  'reuters.com','bloomberg.com','apnews.com','bbc.co.uk','bbc.com',
  'nytimes.com','theguardian.com','ft.com','wsj.com','economist.com',
  'washingtonpost.com','ap.org',
]);
const TRUSTED_T2 = new Set([
  'thehindu.com','indianexpress.com','hindustantimes.com','ndtv.com',
  'economictimes.indiatimes.com','livemint.com','theprint.in','scroll.in',
  'cnbc.com','cnn.com','aljazeera.com','npr.org','techcrunch.com',
  'theverge.com','arstechnica.com','wired.com','forbes.com','time.com',
]);

function credibilityScore(urls: string[]): number {
  for (const u of urls) {
    try {
      const host = new URL(u).hostname.replace(/^www\./, '');
      if (TRUSTED_T1.has(host)) return 1.0;
    } catch {}
  }
  let t2 = 0;
  for (const u of urls) {
    try {
      const host = new URL(u).hostname.replace(/^www\./, '');
      if (TRUSTED_T2.has(host)) t2++;
    } catch {}
  }
  if (t2 >= 2) return 0.8;
  if (t2 === 1) return 0.55;
  return 0.25; // unknown sources
}

function ageScore(publishedAt?: string): number {
  if (!publishedAt) return 0.5;
  const ageHrs = (Date.now() - new Date(publishedAt).getTime()) / 3_600_000;
  if (ageHrs < 0.5) return 0.1;   // < 30 min: still breaking, few cross-checks
  if (ageHrs < 1)   return 0.3;
  if (ageHrs < 3)   return 0.6;
  if (ageHrs < 6)   return 0.8;
  if (ageHrs < 12)  return 0.95;
  return 1.0;                       // 12 h+: well-corroborated
}

router.post("/deepdive", async (req, res) => {
  const { url, headline, paragraphs, sourceUrls, depth: rawDepth, publishedAt, background } = req.body as {
    url?: string;
    headline?: string;
    paragraphs?: string[];
    sourceUrls?: string[];
    depth?: 'quick' | 'standard' | 'deep';
    publishedAt?: string;
    background?: boolean;
  };
  if (!url || !Array.isArray(paragraphs) || paragraphs.length === 0) {
    res.status(400).json({ error: "url and paragraphs required" });
    return;
  }
  const depth: 'quick' | 'standard' | 'deep' =
    rawDepth === 'quick' || rawDepth === 'deep' ? rawDepth : 'standard';

  // v12 — 4-signal confidence: grounding + credibility + diversity + age
  // v18 — ratio guard + tighter quick mode; invalidates pre-guard caches.
  // v19 — added publish-date anchor + titles/office grounding rule, but only
  // scoped to storySections' local comment block — tldrSections (which the
  // model writes FIRST, before ever reaching that comment) wasn't covered
  // at all, so "CORE EVENT"/"CONTEXT & WHY IT MATTERS" bullets kept calling
  // Trump "former President" on a story about "the Trump administration's"
  // own current-term nuclear deal — a direct contradiction within the same
  // response. v20 — moved the rule to a GLOBAL instruction before the JSON
  // schema starts, covering every field, plus an explicit self-consistency
  // check ("does this contradict the headline or another bullet?").
  const cacheKey = `deepdive:v20:${depth}:${url}`;
  const hashKey = createHash("md5").update(cacheKey).digest("hex");
  const diskPath = `/tmp/deepdive-${hashKey}.json`;

  const cached = deepDiveCache.get(cacheKey);
  if (cached && Date.now() - cached.at < DEEPDIVE_TTL_MS) {
    res.json({ ...cached, cached: true });
    return;
  }
  const diskCached = safeReadJson<DeepDiveResult>(diskPath);
  if (diskCached && Date.now() - diskCached.at < DEEPDIVE_TTL_MS) {
    deepDiveCache.set(cacheKey, diskCached);
    res.json({ ...diskCached, cached: true });
    return;
  }

  if (!process.env["GROQ_API_KEY"]) { res.status(502).json({ error: "AI not configured" }); return; }

  // Join an in-flight generation of the same dive instead of starting another.
  const inflight = deepDiveInflight.get(cacheKey);
  if (inflight) {
    try { res.json({ ...(await inflight), cached: true }); }
    catch { res.status(502).json({ error: "Deep Dive unavailable" }); }
    return;
  }

  const gen = (async (): Promise<DeepDiveResult> => {
    // RICHER INPUT: for a multi-source story, READ THE FULL TEXT OF EVERY SOURCE
    // (capped for latency/tokens), not just the short summaries the app already
    // has. Each source is fetched in parallel; any that block (paywall/JS-only)
    // fall back to their summary. This is what makes the synthesis genuinely
    // "read all the articles".
    const MAX_FETCH = 5;
    const urlsToRead = Array.from(new Set([url, ...(Array.isArray(sourceUrls) ? sourceUrls : [])].filter(Boolean))).slice(0, MAX_FETCH) as string[];
    const fetched = await Promise.all(
      urlsToRead.map(async (u) => {
        let host = u;
        try { host = new URL(u).hostname.replace(/^www\./, ""); } catch { /* keep url */ }
        const body = await fetchArticleText(u);
        return { host, body };
      }),
    );
    // Cross-article dedup: remove wire-copy sentences reprinted across sources
    const substantiveFetched = fetched.filter((f) => f.body.length > 200);
    try {
      if (substantiveFetched.length > 1) {
        const dedupedBodies = deduplicateCrossArticle(substantiveFetched.map((f) => f.body));
        dedupedBodies.forEach((body, i) => { substantiveFetched[i].body = body; });
      }
    } catch {
      // dedup failed — proceed with original bodies
    }

    const fullArticles = substantiveFetched
      .map((f) => `=== FULL ARTICLE (${f.host}) ===\n${f.body.slice(0, 8000)}`)
      .join("\n\n");
    const summaries = paragraphs.slice(0, 40).join("\n");
    const sourceCount = fetched.filter(f => f.body.length > 200).length;
    const text = (
      fullArticles.length > 200
        ? `You have the FULL text of ${sourceCount} source article(s) covering the SAME story, plus short summaries from any sources that couldn't be fetched. Read them ALL.\n\n${fullArticles}\n\n=== OTHER SOURCE SUMMARIES ===\n${summaries}`
        : summaries
    ).slice(0, 20000);
    // With only one source, there ARE no different angles to contrast — the
    // old fallback ("analyse the framing and tone") just produced generic
    // meta-commentary about the article itself ("the report frames...",
    // "it leaves unanswered whether...") instead of substance. Swap the
    // whole section for something a single source CAN support: stakes and
    // consequences, grounded only in what that source actually says.
    const singleSource = sourceCount <= 1;
    const section3Heading = singleSource ? "WHY IT MATTERS" : "DIFFERENT ANGLES";
    const diffAnglesInstruction = singleSource
      ? `"WHY IT MATTERS"    — ONLY the stakes and consequences: who is affected and how, what changes as a result, why a reader should care. Ground this ENTIRELY in what the source states or directly implies. Do NOT describe the article or report itself ("the report frames...", "this piece focuses on...", "it leaves unanswered whether...") — that's meta-commentary, not substance. If the source gives no clear stakes, say plainly what remains unclear instead of padding with commentary about the coverage.`
      : `"DIFFERENT ANGLES"  — ONLY a META-COMMENTARY on the COVERAGE itself — do NOT restate story facts here. Contrast what each named outlet EMPHASISES, frames, or omits (e.g. "Reuters leads on the financial penalty; the BBC frames it as legal precedent; Indian outlets centre the Indian victims"). If all excerpts are one outlet/very similar, instead analyse the framing/tone used and the key questions left UNANSWERED.`;
    // Depth targets are baked directly INTO the JSON schema below. They used to
    // live in a "DEPTH OVERRIDE" note at the very END of the (16k-char) prompt,
    // AFTER "Respond with JSON only." — the model followed the inline word
    // counts in the schema and ignored the trailing note, so quick/standard/deep
    // produced identical lengths.
    //
    // Ratio guard — same principle as ai-summary: output must stay under the
    // source material or the model pads sections 4-5 (context/what's-next)
    // with invented history and predictions. Deep Dive synthesises across 5
    // sections so it may run closer to source length than a summary (0.9x),
    // but never past it. Rich sources (>= depth max / 0.9) are unaffected.
    const sourceWords = text.split(/\s+/).filter(Boolean).length;
    // Quick = genuinely short: 300-word ceiling (was 480 — users picking
    // "short" were still getting ~400-word stories on rich sources).
    const depthMax = depth === 'quick' ? 300 : depth === 'deep' ? 1100 : 900;
    const depthMin = depth === 'quick' ? 150 : depth === 'deep' ? 700 : 450;
    // 90% of source is the true ceiling; the 100-word floor only keeps the
    // 3-section format coherent for ultra-thin sources (< ~110 words).
    const storyMax = Math.min(depthMax, Math.max(100, Math.round(sourceWords * 0.9)));
    const thinSource = sourceWords < 600;
    // Thin source: no minimum — "shorter than target" must beat "padded".
    const storyMin = thinSource ? 0 : Math.min(depthMin, Math.round(storyMax * 0.6));
    // Very thin source (< 300 words): 3 sections — DIFFERENT ANGLES and
    // CONTEXT & BACKGROUND need material to analyse; with none they invent.
    // Quick mode: ALWAYS 3 sections — "short" means a tight read, and five
    // 60-word paragraphs read worse than three proper ones.
    const sectionCount = depth === 'quick' || sourceWords < 300 ? 3 : 5;
    const perHi = Math.round(storyMax / sectionCount);
    const perLo = Math.max(35, Math.round(perHi * 0.55));
    const storyWords = `~${perLo}-${perHi} words`;
    const storyTotal = storyMin > 0
      ? `TOTAL ${storyMin}-${storyMax} words (hard cap ${storyMax})`
      : `TOTAL at most ${storyMax} words (hard cap) — the source is short, so shorter and accurate beats longer and padded; NEVER pad to fill`;
    const tldrBullets = depth === 'quick' ? 'EXACTLY 3' : 'EXACTLY 3-4';
    // Bullet length scales with the depth the reader chose, and is trimmed
    // further when the source itself is thin so bullets are never padded.
    const bulletWordSpec = sourceWords < 250
      ? '~30-38 words'
      : depth === 'quick' ? '~35-42 words'
      : depth === 'deep' ? '~44-50 words'
      : '~38-46 words';
    const tldrCap = Math.min(depth === 'quick' ? 260 : 450, Math.max(120, Math.round(sourceWords * 0.6)));
    const tldrTotal = `~${Math.round(tldrCap * 0.85)}-${tldrCap} words (hard cap ${tldrCap})`;
    const qCount = depth === 'quick' ? 'EXACTLY 3' : '3-4';
    const prompt = `You are transforming news coverage into a structured, AI-native "story understanding" experience. Length mode for this request: "${depth.toUpperCase()}" — every word target below is calibrated for this mode; obey them strictly. The input may include the FULL lead article followed by short summaries from other sources (each tagged like "[Source Name]:"). READ ALL of it and respond with ONLY valid JSON (no markdown, no prose) matching this exact shape:

GLOBAL RULE — TITLES/OFFICE, applies to EVERY field below (tldrSections, tldr, storySections, everything, not just one section): never use your own assumed knowledge of who currently holds an office, title, or role — that knowledge may predate this article. The source's OWN framing is authoritative: if the headline or article calls it "the Trump administration's policy" or "President Biden announced," that framing tells you their status as of this story — do not relabel them "former President" (or vice versa) elsewhere in your response based on your own assumption. If the source doesn't specify, use the article's stated publish date (given below) as the reference point, not "today." Before finalizing, check your own output for this specific contradiction: does any bullet's title/status conflict with another bullet, or with how the headline itself frames the same person?

{
  "tldrSections": [                                    // 2-3 grouped sections. Each section: SHORT all-caps thematic heading (4-8 words) + ${tldrBullets} bullets. Each bullet is 1-2 COMPLETE sentences (${bulletWordSpec}) — a self-contained, well-summarised thought that ALWAYS ends with proper punctuation; NEVER a sentence fragment and NEVER cut off mid-sentence. TOTAL words across ALL sections+bullets should be ${tldrTotal} — be thorough but don't pad. First section = the core event. Second = context / reactions / why it matters. Optional third = stakes / what's next. Bold key entities + figures inline with ** (e.g. "**Pakistan** signed a **$1.2M** deal"). ZERO REPETITION — every bullet, in every section, must state a fact that appears in NO other bullet. Never restate the same number/comparison/fact in different words to fill the bullet count — go back to the source for another genuinely distinct fact, angle, or implication instead.
    { "heading": "CORE EVENT", "bullets": ["complete 1-2 sentence summary.", "complete 1-2 sentence summary.", "complete 1-2 sentence summary."] },
    { "heading": "CONTEXT & WHY IT MATTERS", "bullets": ["complete 1-2 sentence summary.", "complete 1-2 sentence summary.", "complete 1-2 sentence summary."] }
  ],
  "tldr": ["flat fallback — 6-10 complete-sentence bullets, same ${tldrTotal} cap"],
  "storySections": [                                   // THE FULL STORY. EXACTLY these ${sectionCount} sections, IN THIS ORDER. Each "body" = ONE well-developed paragraph (${storyWords}) of engaging plain prose (no markdown). ${storyTotal}. Attribute specific facts to their source inline in parentheses using the [Source] tags, e.g. "...228 died (Reuters)."
    // ── ABSOLUTE RULE: ZERO REPETITION. Each section must contain information that appears in NO other section. NEVER restate a fact, figure, name, quote or sentence you already used. If a section would repeat something, REPLACE it with new detail, analysis, or implication. A reader must learn something NEW in every section. Vary sentence openings; do not start multiple sections the same way.
    // ── GROUNDING RULE: every fact, figure, name and event must come from the source text. For background/history/what's-next, use ONLY what the sources state or directly imply; if the sources give no history or next steps, SAY what is unknown or pending rather than inventing it. Never import outside knowledge that the sources don't mention.
    // ── TITLES/OFFICE RULE: see the GLOBAL RULE above — applies here too, and this is the section most likely to discuss background/history where the temptation to use your own "current officeholder" assumption is strongest.
    // Each section has a STRICT, NON-OVERLAPPING scope:
    //   1. "WHAT HAPPENED"     — ONLY the single core event in 2-3 sentences: who did what, the headline outcome. No numbers-dump, no background, no consequences. The spine, nothing else.
    //   2. "THE DETAILS"       — ONLY concrete specifics NOT in section 1: exact figures, dates, the sequence of events, names/titles, locations, the mechanism/how. Pure factual texture. No consequences, no framing. FACT-DENSITY RULE: this section must include EVERY distinct concrete fact from the sources — every number, amount, percentage, date, deadline, name, title, place and direct quote that fits. Prefer packing more facts over smoother prose; it may run up to ${depth === 'quick' ? '120' : '220'} words if the sources are fact-rich. NEVER drop a specific figure in favour of a vague phrase ("millions" when a source says "$4.2M").
${sectionCount === 5 ? `    //   3. ${diffAnglesInstruction}
    //   4. "CONTEXT & BACKGROUND" — ONLY history and the bigger picture AS GIVEN IN THE SOURCES: prior events, how we got here, precedent, the pattern this fits, stakes for the wider field. NO restating today's event.
    //   5. "WHAT'S NEXT"       — ONLY the forward look: concrete expected next steps, pending decisions, appeals, timelines, awaited reactions, what to watch. Future tense only; no recap.
    { "heading": "WHAT HAPPENED", "body": "one paragraph" },
    { "heading": "THE DETAILS", "body": "one paragraph" },
    { "heading": "${section3Heading}", "body": "one paragraph" },
    { "heading": "CONTEXT & BACKGROUND", "body": "one paragraph" },
    { "heading": "WHAT'S NEXT", "body": "one paragraph" }` : `    //   3. "WHAT'S NEXT"       — ONLY the forward look stated or implied by the sources: expected next steps, pending decisions, timelines, what to watch. If the sources name none, say what remains unknown. Future tense only; no recap.
    { "heading": "WHAT HAPPENED", "body": "one paragraph" },
    { "heading": "THE DETAILS", "body": "one paragraph" },
    { "heading": "WHAT'S NEXT", "body": "one paragraph" }`}
  ],
  "keyQuotes": [{"text": "...", "by": "..."}],         // 2-4 notable DIRECT quotes from the sources, VERBATIM (no paraphrase), each with the speaker's full name and title in "by" (e.g. "Sundar Pichai, CEO of Google"). Search the full text thoroughly for quoted speech (words inside quotation marks with attribution) — different speakers/moments where possible, never the same line twice. Order by newsworthiness, most striking first. Empty array only if the sources genuinely contain ZERO direct quotes — this is rare, so try hard to find at least one.
  "insight": "...",                                    // ONE sharp takeaway sentence: why this matters or what to watch. Max 32 words.
  "questions": ["...", "...", "...", "..."],           // ${qCount} conversational follow-up questions a curious reader would ask. Mix article-specific and broader context questions. Each ends with "?"
  "tags": ["...", "...", "..."],                       // 4-7 short noun-phrase entity/topic tags (e.g. "Federal Reserve", "Interest Rates", "Inflation"). Use exact names that appear in the text.
  "keyPeople": ["..."],                                // named individuals mentioned (full names). May be empty if none.
  "keyCompanies": ["..."],                             // organisations, companies, agencies, political parties. May be empty.
  "topics": ["..."]                                    // broader topics / themes (e.g. "Monetary Policy", "AI Safety"). 3-6 items.
}

Headline: ${headline ?? "(no headline)"}
Published: ${publishedAt && Number.isFinite(Date.parse(publishedAt)) ? new Date(publishedAt).toDateString() : "unknown — do not assume a date"}

Article:
${text}

Respond with JSON only. REMINDER: length mode is "${depth.toUpperCase()}" — each storySection body must be ${storyWords}; count your words.`;

    // Retry once on transient network failure.
    let raw = "";
    // SambaNova gpt-oss-120b primary → Groq 120b → Groq gpt-oss-20b
    // SambaNova free tier is rate-limited SHARED across every caller — pre-warm
    // fires many of these back-to-back, so background=true routes through
    // sambaBgGate() (2.5s spacing, ~24 RPM, under the cap). On-demand
    // opens (background=false, the default) skip the gate — a user
    // actively waiting on one open shouldn't queue behind a warm burst.
    // Deep Dive generates far more text, so its budgets are larger — but
    // still per provider, so a slow primary leaves the fallbacks intact.
    const D_FAST = 55_000, D_GROQ = 30_000;
    try {
      raw = await withTimeout(D_GROQ, async (signal) => {
        await deepDiveGate(!!background, signal);
        return callGroq(prompt, 6000, { signal, temperature: 0.45, task: "deepdive", background: !!background });
      });
    } catch (firstErr) {
      req.log.warn({ err: firstErr instanceof Error ? firstErr.message : String(firstErr) }, "deepdive: Groq failed, trying bulk then rescue then 20b");
      try {
        // Deliberately NOT the bulk tier: Deep Dive is long-form factual prose
        // and ministral-8b invents figures (see numbersGrounded). The grounding
        // guard protects summaries, but Deep Dive's output is far longer and
        // more claim-dense than a check like that can police.
        if (!fastRescueAvailable()) throw firstErr;
        raw = await withTimeout(D_FAST, (signal) =>
          callSambaNova(prompt, 6000, { signal, temperature: 0.45, task: "deepdive" }));
      } catch {
        // Last resort: gpt-oss-20b has an 8k tokens-per-MINUTE free-tier
        // window — the full 20k-char prompt + 6000-token budget exceeded it
        // on every attempt ever made (16/16 errors). Trim the input to the
        // lead article and cap output so the request actually fits.
        const trimmed = prompt.length > 9000
          ? prompt.slice(0, 7000) + "\n\n[additional sources truncated]\n\nRespond with JSON only as specified above."
          : prompt;
        raw = await withTimeout(20_000, (signal) =>
          callGroq(trimmed, 2000, { signal, temperature: 0.45, model: GROQ_MODEL_FAST, task: "deepdive", background: !!background }));
      }
    }
    if (!raw) raw = "{}";

    // Forgiving JSON parse — strip code fences, extract first {...} block,
    // and escape any raw newlines that slipped inside string values.
    let parsed: Partial<DeepDiveResult> = {};
    const cleaned = raw.replace(/```json|```/g, "").trim();
    try { parsed = JSON.parse(cleaned); }
    catch {
      try {
        const m = cleaned.match(/\{[\s\S]*\}/);
        if (m) {
          const safe = m[0].replace(/("(?:[^"\\]|\\.)*")|(\r?\n)/g, (full, str) => str ? str : "\\n");
          parsed = JSON.parse(safe);
        }
      } catch { /* give up */ }
    }

    // Parse tldrSections — sanitize each entry, then fall back to flat tldr if AI skipped sections.
    const rawSections = Array.isArray((parsed as { tldrSections?: unknown }).tldrSections)
      ? ((parsed as { tldrSections: unknown[] }).tldrSections)
      : [];
    const tldrSections: TldrSection[] = rawSections
      .map((s) => {
        const obj = s as { heading?: unknown; bullets?: unknown };
        return {
          heading: typeof obj?.heading === "string" ? obj.heading.slice(0, 120) : "",
          bullets: Array.isArray(obj?.bullets) ? obj.bullets.slice(0, 12).map(String) : [],
        };
      })
      .filter((s) => s.heading && s.bullets.length > 0)
      .slice(0, 4);

    const flatTldr = Array.isArray(parsed.tldr) && parsed.tldr.length > 0
      ? parsed.tldr.slice(0, 18).map(String)
      : tldrSections.flatMap((s) => s.bullets).slice(0, 18);

    // Parse the labelled full-story sections.
    const rawStory = Array.isArray((parsed as { storySections?: unknown }).storySections)
      ? ((parsed as { storySections: unknown[] }).storySections)
      : [];
    const storySections: StorySection[] = rawStory
      .map((s) => {
        const obj = s as { heading?: unknown; body?: unknown };
        return {
          heading: typeof obj?.heading === "string" ? obj.heading.slice(0, 80) : "",
          body: typeof obj?.body === "string" ? obj.body : "",
        };
      })
      .filter((s) => s.heading && s.body.trim())
      .slice(0, 6);

    // Back-compat narrative: prefer the model's narrative if it sent one,
    // otherwise stitch the section bodies into one string so older clients
    // (and the existing APK) still render a full story.
    const narrative = typeof parsed.narrative === "string" && parsed.narrative.trim()
      ? parsed.narrative
      : storySections.map((s) => s.body).join("\n\n");

    const articlesRead = fetched.filter((f) => f.body.length > 200).length;
    // 4-signal confidence score (0-100):
    //   40% grounding    — fraction of source URLs where full text was fetched
    //   20% credibility  — tier-1/tier-2 source presence (Reuters, BBC, etc.)
    //   20% diversity    — distinct source count (capped at 5)
    //   20% age          — older stories have had time to be cross-verified
    const grounding   = urlsToRead.length > 0 ? (articlesRead / urlsToRead.length) : 0;
    const diversity   = Math.min(urlsToRead.length, 5) / 5;
    const credibility = credibilityScore(urlsToRead);
    const age         = ageScore(publishedAt);
    const confidence  = Math.round(grounding * 40 + credibility * 20 + diversity * 20 + age * 20);
    // Parse keyQuotes — sanitize, drop dupes/near-dupes by text, cap at 4.
    // "quote" (the single pull-quote AI Feed cards use) derives from
    // keyQuotes[0] instead of asking the model for both separately, so the
    // pull-quote and the Key Quotations section can never disagree.
    const rawQuotes = Array.isArray((parsed as { keyQuotes?: unknown }).keyQuotes)
      ? ((parsed as { keyQuotes: unknown[] }).keyQuotes)
      : [];
    const seenQuoteText = new Set<string>();
    const keyQuotes: Quote[] = rawQuotes
      .map((q) => {
        const obj = q as { text?: unknown; by?: unknown };
        return {
          text: typeof obj?.text === "string" ? obj.text.trim().slice(0, 400) : "",
          by: typeof obj?.by === "string" ? obj.by.trim().slice(0, 120) : "",
        };
      })
      .filter((q) => {
        if (q.text.length <= 10) return false;
        const key = q.text.toLowerCase();
        if (seenQuoteText.has(key)) return false;
        seenQuoteText.add(key);
        return true;
      })
      .slice(0, 4);
    const result: DeepDiveResult = {
      at: Date.now(),
      tldr: flatTldr,
      tldrSections,
      narrative,
      storySections,
      quote: keyQuotes[0] ?? null,
      keyQuotes,
      insight: typeof parsed.insight === "string" ? parsed.insight : "",
      questions: Array.isArray(parsed.questions) ? parsed.questions.slice(0, 5).map(String) : [],
      tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 8).map(String) : [],
      keyPeople: Array.isArray(parsed.keyPeople) ? parsed.keyPeople.slice(0, 12).map(String) : [],
      keyCompanies: Array.isArray(parsed.keyCompanies) ? parsed.keyCompanies.slice(0, 10).map(String) : [],
      topics: Array.isArray(parsed.topics) ? parsed.topics.slice(0, 8).map(String) : [],
      articlesRead,
      articlesAttempted: urlsToRead.length,
      confidence,
    };

    // Return whatever we got — even partial data is useful. Only fail on total emptiness.
    if (!result.tldr.length && !result.narrative && !result.insight && !result.questions.length) {
      req.log.error({ raw: raw.slice(0, 500) }, "deepdive: empty parse");
      throw new Error("AI returned no parseable content");
    }

    deepDiveCache.set(cacheKey, result);
    safeWriteJson(diskPath, result);
    return result;
  })();

  deepDiveInflight.set(cacheKey, gen);
  try {
    res.json({ ...(await gen), cached: false });
  } catch (err) {
    req.log.error({ err: err instanceof Error ? err.message : String(err) }, "deepdive failed");
    res.status(502).json({ error: "Deep Dive unavailable" });
  } finally {
    deepDiveInflight.delete(cacheKey);
  }
});

// ── Follow-up Q&A — answer a question about a story ────────────────────────
// POST /api/news/ask
// Body: { question, headline, summary?, narrative? }
// Returns: { answer }
interface AskCacheEntry { at: number; answer: string; }
const askCache = new Map<string, AskCacheEntry>();
const ASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

router.post("/ask", async (req, res) => {
  const { question, headline, summary, narrative, publishedAt } = req.body as {
    question?: string;
    headline?: string;
    summary?: string;
    narrative?: string;
    publishedAt?: string;
  };
  if (!question || !headline) {
    res.status(400).json({ error: "question and headline required" });
    return;
  }

  // v2 — added publish-date anchor + titles/office rule (same fix as Deep
  // Dive v19 / ai-summary v6). This prompt explicitly invites "your own
  // general knowledge" for broader questions, making it the highest-risk of
  // the three for exactly the "current vs. former officeholder" confusion —
  // and it had no date context at all to check that knowledge against.
  const cacheKey = createHash("md5").update(`v2:${headline}::${question}`).digest("hex");
  const diskPath = `/tmp/ask-${cacheKey}.json`;

  const cached = askCache.get(cacheKey);
  if (cached && Date.now() - cached.at < ASK_TTL_MS) {
    res.json({ answer: cached.answer, cached: true });
    return;
  }
  const diskCached = safeReadJson<AskCacheEntry>(diskPath);
  if (diskCached && Date.now() - diskCached.at < ASK_TTL_MS) {
    askCache.set(cacheKey, diskCached);
    res.json({ answer: diskCached.answer, cached: true });
    return;
  }

  if (!process.env["GROQ_API_KEY"]) { res.status(502).json({ error: "AI not configured" }); return; }

  const context = [headline, summary, narrative].filter(Boolean).join("\n\n").slice(0, 2500);
  const dateLine = publishedAt && Number.isFinite(Date.parse(publishedAt))
    ? `STORY PUBLISHED: ${new Date(publishedAt).toDateString()}\n\n`
    : "";
  const prompt = `You are a knowledgeable, friendly assistant answering a curious reader's follow-up question. Use the story context below as your primary source, and combine it with your own general knowledge to give a complete, useful answer.

Rules:
- Lead with what's known from the story.
- If you draw on general knowledge for background, context, or historical comparisons, add it naturally — don't refuse or hedge needlessly.
- If the question is broader than the story (e.g. "what happens next?", "how does this compare historically?"), use general knowledge to answer thoughtfully.
- If you genuinely don't know something specific, say so briefly, then offer the closest useful context.
- Never invent specific facts (names, dates, numbers) that aren't in the story or well-established public knowledge.
- For anyone's title, office, or role (e.g. "President", "CEO"), your own knowledge may be stale relative to when this story was published — defer to the story context's framing, or the STORY PUBLISHED date below, over your own assumption of "current."

${dateLine}STORY CONTEXT:
${context}

QUESTION: ${question}

Answer in 3-5 sentences, ~120 words max. Plain text, no markdown. Conversational but precise.`;

  try {
    let answer = "";
    // One budget per provider — a slow primary must not consume the
    // fallbacks' time as well.
    const Q_FAST = 20_000, Q_GROQ = 18_000;
    // Groq first (see ai-summary): the rescue tier has 20 requests a day.
    try {
      answer = (await withTimeout(Q_GROQ, (signal) =>
        callGroq(prompt, 600, { signal, temperature: 0.5, task: "qna" }))).trim();
    } catch {
      try {
        answer = (await withTimeout(Q_GROQ, (signal) =>
          callGroq(prompt, 600, { signal, temperature: 0.5, model: GROQ_MODEL_QUALITY, task: "qna" }))).trim();
      } catch (groqErr) {
        // No bulk tier here either: a Q&A answer is prose a reader takes as fact.
        const g = groqErr instanceof Error ? groqErr.message : String(groqErr);
        if (!fastRescueAvailable()) throw new Error(`groq: ${g}`);
        answer = (await withTimeout(Q_FAST, (signal) =>
          callSambaNova(prompt, 600, { signal, temperature: 0.5, task: "qna" }))).trim();
      }
    }
    if (!answer) throw new Error("Empty answer");

    const entry: AskCacheEntry = { at: Date.now(), answer };
    askCache.set(cacheKey, entry);
    safeWriteJson(diskPath, entry);
    res.json({ answer, cached: false });
  } catch (err) {
    req.log.error({ err: err instanceof Error ? err.message : String(err) }, "ask failed");
    res.status(502).json({ error: "Q&A unavailable" });
  }
});

// ── Usage / cost proxy ──────────────────────────────────────────────────────
// GET /api/news/usage?range=mtd|7d|30d
// Hits the api-usage-dashboard internal /api/usage (with shared LOG_SECRET) and
// returns a sanitized summary safe to expose to clients. Never leaks the token.
router.get("/usage", async (req, res) => {
  const url = process.env["USAGE_DASHBOARD_URL"];
  const token = process.env["USAGE_DASHBOARD_TOKEN"];
  if (!url || !token) {
    return res.status(503).json({ error: "Usage dashboard not configured" });
  }

  const range = String(req.query.range ?? "mtd").toLowerCase();
  const today = new Date();
  let start = new Date(today);
  let end = new Date(today);
  if (range === "7d") {
    start.setUTCDate(today.getUTCDate() - 6);
  } else if (range === "30d") {
    start.setUTCDate(today.getUTCDate() - 29);
  } else {
    // "mtd" — first of this month
    start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  }
  const iso = (d: Date) => d.toISOString().slice(0, 10);

  try {
    const u = `${url.replace(/\/$/, "")}/api/usage?start=${iso(start)}&end=${iso(end)}`;
    const upstream = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
    if (!upstream.ok) return res.status(502).json({ error: `Dashboard ${upstream.status}` });
    const data = (await upstream.json()) as {
      range: { start: string; end: string };
      days: Array<{ day: string; total: { cost: number; calls: number; inputTokens: number; outputTokens: number } }>;
      totals: { cost: number; calls: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number };
      byModel: Record<string, { cost: number; calls: number }>;
      byFeature: Record<string, { cost: number; calls: number }>;
      byApp: Record<string, { cost: number; calls: number }>;
    };

    res.setHeader("Cache-Control", "public, max-age=300"); // 5 min CDN cache
    res.json({
      range: { ...data.range, key: range },
      totals: data.totals,
      days: data.days.map(d => ({ day: d.day, cost: d.total?.cost ?? 0, calls: d.total?.calls ?? 0 })),
      byModel: data.byModel,
      byFeature: data.byFeature,
      byApp: data.byApp,
    });
  } catch (err) {
    req.log?.warn({ err }, "usage proxy failed");
    res.status(502).json({ error: "Usage proxy failed" });
  }
});

// ── /muted-themes ───────────────────────────────────────────────────────────
// Per-token muted breaking themes. Client POSTs whenever the user toggles a
// theme; backend uses this to drop push recipients before sending.
router.post("/muted-themes", (req, res) => {
  const { token, themes } = (req.body ?? {}) as { token?: string; themes?: string[] };
  if (!token || typeof token !== "string") {
    res.status(400).json({ error: "token required" });
    return;
  }
  const list = Array.isArray(themes)
    ? themes.filter((t): t is string => typeof t === "string").slice(0, 200)
    : [];
  setMutedThemesForToken(token, list);
  res.json({ ok: true, count: list.length });
});

// ── /notif-history ──────────────────────────────────────────────────────────
// Per-token notification log. Used by Android to backfill local history with
// pushes that landed while the app was killed, and by Web to mirror Android
// via a pair code (the user's Expo push token).
router.get("/notif-history", (req, res) => {
  const token = String(req.query.token ?? "").trim();
  const sinceRaw = String(req.query.since ?? "0");
  const since = Number.isFinite(Number(sinceRaw)) ? Number(sinceRaw) : 0;
  const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 200)));
  if (!token) {
    res.status(400).json({ error: "token required" });
    return;
  }
  // Accept either the full Expo token or its short pair-code form (last 12).
  // For now we require the full token; pair-code lookup would need an index.
  const entries = getNotifHistoryForToken(token, limit)
    .filter((e) => e.firedAt > since);
  res.json({ entries });
});

// ── Periodic sweep of caches keyed by ever-new ids ───────────────────────────
// These entries had TTLs checked on read but were never deleted, so every
// article URL / cluster signature / question ever seen stayed in memory.
const CACHE_SWEEP_MS = 10 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  pruneCache(ogImageCache, OG_CACHE_MAX_ENTRIES, (v) => now - v.ts >= (v.url ? OG_CACHE_TTL_MS : OG_NULL_CACHE_TTL_MS));
  pruneCache(clusterEnrichCache, 3000, (v) => now - v.at >= ENRICH_TTL_MS);
  pruneCache(clusterEnrichUrlIndex, 12000, (sig) => !clusterEnrichCache.has(sig));
  pruneCache(articleSummaryCache, 3000, (v) => now - v.at >= ENRICH_TTL_MS);
  pruneCache(aiSummaryCache, 1500, (v) => now - v.at >= AI_SUMMARY_TTL_MS);
  pruneCache(deepDiveCache, 300, (v) => now - v.at >= DEEPDIVE_TTL_MS);
  pruneCache(askCache, 1000, (v) => now - v.at >= ASK_TTL_MS);
}, CACHE_SWEEP_MS).unref();

export default router;
