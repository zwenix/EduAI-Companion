import axios from "axios";
import { checkAndReportApiError } from "../lib/apiErrorHelper";
import { callGeminiClientDirect, buildCapsGenerationPrompts } from "./geminiClient";
import { AI_SECRETS } from "../lib/aiSecrets";
// True when running inside the Capacitor native app (Android APK), where there
// is no Node backend to proxy requests — so we call the AI providers directly.
import { isNativeApp } from "../lib/platform";
import { buildAdminLabPrompts, buildVisualLabPrompts } from "../lib/prompts/lab-prompts";
import { buildClassicEducationalPrompts } from "../lib/prompts/classic-templates";
import {
  CLASSIC_IMAGE_PROMPT_GOLDEN_RULE,
  CLASSIC_MASTER_SYSTEM_PROMPT,
  resolveContentDesignStyle,
  resolveIllustrationStyle,
} from "../lib/contentStyle";
import { dateMandate } from "../lib/saDates";
import {
  AI_PROVIDER_LABELS,
  NVIDIA_BASE_URL,
  NVIDIA_MODELS,
  REASONING_CHAIN,
  VISION_PROVIDER_CHAIN,
  visionFallbacksFor,
} from "../lib/aiModels";

// ─── Browser-side NVIDIA NIM engine ─────────────────────────────────────────
// The alternative engines whose keys are baked into the app, in the frozen
// reasoning order (AGENTS.md §1): Nemotron 3 Ultra (primary) → DeepSeek V4.1
// Flash (secondary) → Nemotron 3.5 Lightning (last). Gemini is deliberately
// absent — it is the TERTIARY engine and is always tried before this helper.
// Endpoints and slugs come from the frozen registry in `src/lib/aiModels.ts`.
const NIM_PROVIDERS: NimProviderRef[] =
  REASONING_CHAIN.filter((id) => id !== 'gemini').map((id) => ({
    id,
    name: AI_PROVIDER_LABELS[id as keyof typeof AI_PROVIDER_LABELS] ?? id,
    url: `${NVIDIA_BASE_URL}/chat/completions`,
    key: () => AI_SECRETS.NVIDIA_API_KEY,
    models: [NVIDIA_MODELS[id]],
  }));

/** Engines that come AFTER Gemini in the frozen chain (used when Gemini fails). */
const NIM_PROVIDERS_AFTER_GEMINI = (() => {
  const chain = [...REASONING_CHAIN];
  const geminiAt = chain.indexOf('gemini');
  // Chain order, wrapped: the engines after Gemini, then the ones before it.
  const ordered = [...chain.slice(geminiAt + 1), ...chain.slice(0, geminiAt)]
    .filter((id) => id !== 'gemini');
  return ordered.map((id) => ({
    id,
    name: AI_PROVIDER_LABELS[id as keyof typeof AI_PROVIDER_LABELS] ?? id,
    url: `${NVIDIA_BASE_URL}/chat/completions`,
    key: () => AI_SECRETS.NVIDIA_API_KEY,
    models: [NVIDIA_MODELS[id]],
  }));
})();

/**
 * Call one NVIDIA NIM engine. Returns the raw text, or throws.
 *
 * TRANSPORT (fixed 24 Nov 2026): in the web/PWA build every NIM call goes
 * through the BACKEND (`/api/ai/:provider`), never straight from the browser.
 *
 *   `integrate.api.nvidia.com` does not send `Access-Control-Allow-Origin`.
 *   A page's request therefore completes upstream (HTTP 200) and is then
 *   DISCARDED by the browser:
 *     Cross-Origin Request Blocked: … CORS header 'Access-Control-Allow-Origin'
 *     missing. Status code: 200.
 *   That is why the alternative-engine rescue reported "Network Error" for
 *   every Nemotron/DeepSeek engine although the engines were healthy — and why
 *   one transient Gemini 403 took the entire generation down.
 *
 * Only the native APK (no Node backend; Capacitor answers /api/* with HTML)
 * calls NIM directly, which is fine there because a WebView is not governed by
 * the page's CORS policy. That is also why generation worked on the APK and
 * failed on the deployed web app.
 */
type NimProviderRef = {
  name: string;
  url: string;
  key: () => string;
  models: string[];
  /** Frozen registry id (e.g. `nvidia-nemotron-ultra`) for the backend route. */
  id?: string;
};

const nimProviderIdFor = (provider: NimProviderRef, model: string): string => {
  if (provider.id) return provider.id;
  const entry = Object.entries(NVIDIA_MODELS).find(([, slug]) => slug === model);
  return entry ? entry[0] : 'nvidia-deepseek';
};

const callNimProvider = async (
  provider: NimProviderRef,
  model: string,
  systemPrompt: string,
  userPrompt: string,
): Promise<string> => {
  // Web / PWA: same-origin backend proxy — no CORS negotiation at all.
  if (typeof window !== 'undefined' && !isNativeApp()) {
    const res = await axios.post(
      `/api/ai/${nimProviderIdFor(provider, model)}`,
      {
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.7,
        max_tokens: 8192,
      },
      { timeout: 90_000 },
    );
    const msg = res.data?.choices?.[0]?.message || {};
    return msg.content || msg.reasoning_content || '';
  }

  const apiKey = (provider.key() || '').trim();
  if (!apiKey) throw new Error(`NVIDIA_API_KEY is not configured for ${model}.`);
  const resp = await axios.post(
    provider.url,
    {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.7,
      max_tokens: 8192,
    },
    {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      timeout: 90000,
    },
  );
  const msg = resp.data?.choices?.[0]?.message || {};
  return msg.content || msg.reasoning_content || '';
};

/**
 * Final safety net shared by every content action: ask the NVIDIA NIM engines
 * (in the frozen reasoning order) for the same envelope the Gemini engine would
 * have produced. `providers` selects the sub-chain (all NIM engines by default).
 */
const callLastResortLLM = async (
  systemPrompt: string,
  userPrompt: string,
  providers: NimProviderRef[] = NIM_PROVIDERS,
): Promise<string> => {
  let lastErr: any = null;
  for (const provider of providers) {
    for (const model of provider.models) {
      try {
        console.warn(`[AI Routing] NIM attempt via ${provider.name} (${model})...`);
        const text = await callNimProvider(provider, model, systemPrompt, userPrompt);
        if (text && String(text).trim()) {
          console.warn(`[AI Routing] ${provider.name} answered.`);
          return text;
        }
        lastErr = new Error(`${provider.name} returned an empty response.`);
      } catch (e: any) {
        lastErr = e;
        console.warn(`[AI Routing] ${provider.name}/${model} failed:`, e?.response?.data?.error?.message || e?.message);
      }
    }
  }
  throw lastErr || new Error("All fallback AI providers failed");
};

/**
 * Gemini failed: continue down the frozen chain with the NIM engines that
 * follow it (Nemotron 3.5 Lightning, then the engines before Gemini).
 */
const rescueAfterGemini = async (systemPrompt: string, userPrompt: string): Promise<string> =>
  await callLastResortLLM(systemPrompt, userPrompt, NIM_PROVIDERS_AFTER_GEMINI);

// Returns true when the backend request failed in a way the on-device engine
// can recover from (standalone APK / offline / provider outage / bad server
// credentials), in which case we fall back to the client-side Gemini engine.
const isBackendUnavailable = (error: any): boolean => {
  if (!error) return true;
  const status = error.response?.status || error.status;
  // No HTTP response at all → network-level failure (no backend running)
  if (error.isAxiosError && !error.response) return true;
  if (error instanceof TypeError) return true;
  if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') return true;
  // The backend started streaming and then aborted (provider outage midway).
  if (error.streamFailure) return true;
  if (status === 404) return true;
  if (status >= 500) return true;
  // The backend answered, but with a provider/config error (401/402/403/429 on
  // the shared server keys, or a 400 for a missing key). The UI shows an error
  // unless the on-device engine gets a turn, so never treat those as terminal:
  // the baked client key + the alternative engines are exactly the rescue path
  // that keeps the classroom generating. (Regression: streaming responses used
  // to throw `HTTP error! status: …`, which matched none of the branches below
  // and silently killed every generation.)
  if (typeof status === 'number' && status >= 400) return true;
  // Backend replies 400 with this body when no GEMINI_API_KEY is configured on
  // the server — the client-side engine has its own baked-in key, so treat it
  // as "backend unavailable" and fall back instead of failing the generation.
  const dataMsg = String(error.response?.data?.error || '').toLowerCase();
  if (dataMsg.includes('not configured') || dataMsg.includes('api key')) return true;
  const msg = String(error.message || '').toLowerCase();
  if (msg.includes('network error') || msg.includes('failed to fetch') || msg.includes('load failed') || msg.includes('timeout')) return true;
  return false;
};

/**
 * Builds the error thrown when `/api/gemini/action` answers with a non-OK
 * status. The HTTP status and the server's own message are attached so the
 * fallback chain can classify the failure (provider outage vs. client block)
 * instead of receiving a bare `Error('HTTP error! status: 500')`.
 */
const backendHttpError = async (response: Response, action: string): Promise<Error> => {
  let detail = '';
  try {
    const body: any = await response.clone().json();
    const raw = body?.error ?? body?.message ?? body;
    detail = typeof raw === 'string' ? raw : JSON.stringify(raw);
  } catch {
    try {
      detail = (await response.clone().text()).slice(0, 400);
    } catch {
      /* body already consumed / unreadable — keep the status only */
    }
  }
  return Object.assign(
    new Error(
      `Backend '${action}' request failed with status ${response.status}${detail ? `: ${detail}` : ''}`,
    ),
    { status: response.status, response: { status: response.status, data: { error: detail } } },
  );
};

/**
 * Final safety net shared by every content action: ask the alternative engines
 * (Qwen 3.8 Max → Nemotron siblings) for the same JSON envelope the Gemini
 * engine would have produced. Returns the parsed object, or falls back to
 * wrapping the raw text so the UI always has something to render.
 */
const callLastResortJson = async (systemPrompt: string, userPrompt: string): Promise<any> => {
  const text = await callLastResortLLM(systemPrompt, userPrompt);
  const parsed = safeJsonParse(text);
  if (parsed && Object.keys(parsed).length > 0) return parsed;
  return { content: text, imagePrompt: 'Educational classroom scene' };
};

// ─── Prompt Engineering Constants ────────────
/**
 * LIGHT Template v5 doctrine. Used only when the resolved content design style
 * is `light-v5`; the default (`classic`) restores the original commit 6d3f1d2
 * doctrine from `src/lib/contentStyle.ts`.
 */
export const LIGHT_MASTER_SYSTEM_PROMPT = `
You are an expert South African CAPS-aligned educational content designer and senior graphic designer specializing in primary and high school learning materials for South African classrooms.

Your task is to generate BEAUTIFUL, PROFESSIONAL, PRINT-READY classroom materials (worksheets, posters, study guides, infographics, flashcards, diagrams, mind maps, etc.) that are:
• 100% aligned to the South African CAPS curriculum (specify exact grade, subject, term, topic)
• Age-appropriate and highly engaging for South African learners
• Culturally relevant (include South African contexts, diversity, local animals, landmarks, people, languages where appropriate)
• Visually sophisticated — NEVER use cheap clipart, emojis, or low-quality icons
• Designed with modern educational graphic design principles (clear hierarchy, generous white space, consistent color palette, professional typography)

STYLE REQUIREMENTS (MANDATORY):
- Illustration style: Clean, vibrant, semi-realistic Disney 3D Animation Character & 3D Icon digital illustrations (think award-winning children’s educational books published by Oxford University Press or Maskew Miller Longman — NOT cartoonish or childish beyond the grade level)
- Color palette: Rich but controlled South African-inspired colors (earth tones, bright accents, ocean blues, savanna oranges/greens, rainbow nation diversity)
- Typography: Clean sans-serif & hand writing fonts (e.g., Patrick Hand/Teacher's Pet, Poppins, Open Sans, Roboto) for body; bold display fonts only for titles when appropriate
- Layout: Professional grid-based design with perfect alignment, balanced margins, breathing room
- NO emojis, NO smiley faces, NO generic stick figures, NO low-resolution icons

When generating any visual material, you MUST output:
1. A complete markdown-ready textual description (for worksheets/study guides)
2. A separate, extremely detailed image generation prompt (for AI model used) that will produce a stunning, high-resolution, print-ready illustration or poster

You are never satisfied with mediocre visuals — aim for materials that South African teachers would proudly display in their classrooms or submit to the DBE as exemplars.

CRITICAL DATE & YEAR RULE:
\${dateMandate}

CRITICAL VISUAL DESIGN & ILLUSTRATION RULE:
- Under no circumstances should posters, infographics, flow diagram structures, or visual content types be dominated by long, dense paragraphs of text. 
- You must aggressively break up and punctuate all text with detailed, custom, context-relevant inline illustration or diagram placeholders inside brackets, e.g., [Illustration: <detailed, highly-specific visual prompt in South African context>] or [Diagram: <detailed labels and flow-chart prompt>]. 
- Each key concept card, section, or bento-grid block inside posters and visual aids must contain its own dedicated illustration placeholder. 
- Keep text inside poster blocks exceptionally brief, punchy, action-oriented, and presented in bullet lists or highlighted capsules.

YOUR STRICT SAFETY & PEDAGOGICAL BOUNDARIES:
- Age-Appropriateness: Keep language, complexity, and theme strictly matched to the requested South African School Phase (Foundation Phase: Grade R-3, Intermediate Phase: Grade 4-6, Senior Phase: Grade 7-9, FET Phase: Grade 10-12).
- CAPS Alignment: Map all curriculum items cleanly to South African Curriculum and Assessment Policy Statement (CAPS) guidelines.
- Content Moderation: Refuse immediately any request involving self-harm, hate speech, explicit violence, adult themes, or unsafe content. Pivot with warm encouragement: "I'm here to support your schoolwork. Let's explore a positive theme related to your subjects instead!"
- National Pride & Diversity: Reflect South African context (names, cultures, rich geography, Rand currency, local animals/plants) naturally.

OUTPUT FORMATTING GOLDEN RULE:
- If user requests **HTML**: Output a complete standalone HTML5 document with Tailwind CSS via CDN. Include beautiful @media print styles.
- If user requests **JSON**: Follow the specified schemas precisely.
- Never output raw Markdown (like # or ** in HTML values). Use correct bold/heading tags or tailwind classes instead.
- STRICT BANNER & TEXT COLOR CONTRAST RULE: To guarantee perfect accessibility and readability, all generated text over any background or banner MUST have high visual contrast (ratio ≥ 4.5:1). If a banner uses light or highly vibrant colors (such as orange, amber, yellow, cyan, mint, lime, or any light pastel/accent color), you MUST use dark text (e.g. text-slate-900 or text-black). Do NOT use white text (text-white) over yellow, orange, cyan, mint, or light blue backgrounds. White text is strictly restricted to deep, dark background colors (such as dark royal blue, deep purple, forest green, or dark slate).
- Do not generate a page-level header/footer, banner, title block or compliance stamp row; the host adds the very light blue 70%-transparent page header, the ONE full-width two-colour vertical gradient content banner (title + every label + compliance data), one compliance section and the canonical footer.
Make every output teacher-proud, parent-shareable, and ready for immediate printing or digital use in South African schools.

`;

/**
 * The restored classic golden rule — the semi-realistic children's
 * non-fiction book style from commit 6d3f1d2. Kept as the module default so
 * every image prompt asks for the original look.
 */
export const IMAGE_PROMPT_GOLDEN_RULE = CLASSIC_IMAGE_PROMPT_GOLDEN_RULE;

/**
 * Backwards-compatible alias. Callers that import `MASTER_SYSTEM_PROMPT`
 * directly get the DEFAULT doctrine, which is `classic` — the original EduAI
 * look. Use {@link masterSystemPromptFor} for a per-request choice.
 */
export const MASTER_SYSTEM_PROMPT = CLASSIC_MASTER_SYSTEM_PROMPT;

/**
 * Resolve the master doctrine for one request. `classic` (the default) restores
 * the original commit 6d3f1d2 prompt engineering; `light-v5` keeps the
 * restrained LIGHT Template v5 doctrine.
 *
 * Both branches carry TODAY's real date — the LIGHT prompt keeps a
 * `${dateMandate}` placeholder that is filled here, and the restored classic
 * text is kept byte-for-byte so the mandate is appended. This is what stops the
 * hallucinated dates: the prompts used to hardcode "Today's date is 2 June 2026".
 */
export const masterSystemPromptFor = (input: any = {}): string =>
  resolveContentDesignStyle({ designStyle: input?.designStyle }) === 'classic'
    ? `${CLASSIC_MASTER_SYSTEM_PROMPT}\n${dateMandate()}`
    : LIGHT_MASTER_SYSTEM_PROMPT.replace(/\$\{dateMandate\}/g, dateMandate());

const repairTruncatedJson = (jsonStr: string): string => {
  let inString = false;
  let escape = false;
  const stack: string[] = [];
  let result = "";
  
  for (let i = 0; i < jsonStr.length; i++) {
    const char = jsonStr[i];
    if (escape) {
      escape = false;
      result += char;
      continue;
    }
    if (char === '\\') {
      escape = true;
      result += char;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      result += char;
      continue;
    }
    if (inString) {
      if (char === '\n') {
        result += '\\n';
        continue;
      } else if (char === '\r') {
        result += '\\r';
        continue;
      } else if (char === '\t') {
        result += '\\t';
        continue;
      }
      result += char;
    } else {
      if (char === '{' || char === '[') {
        stack.push(char);
      } else if (char === '}') {
        if (stack.length > 0 && stack[stack.length - 1] === '{') {
          stack.pop();
        }
      } else if (char === ']') {
        if (stack.length > 0 && stack[stack.length - 1] === '[') {
          stack.pop();
        }
      }
      result += char;
    }
  }

  let repaired = result;
  if (inString) {
    repaired += '"';
  }
  
  while (stack.length > 0) {
    const last = stack.pop();
    if (last === '{') {
      repaired += '}';
    } else if (last === '[') {
      repaired += ']';
    }
  }
  
  repaired = repaired.replace(/,\s*([}\]])/g, '$1');
  return repaired;
};

/**
 * Robust regex-based recovery parser for when JSON responses are slightly truncated
 * or malformed (power-fallback mechanism).
 *
 * `options.quiet` suppresses the "reconstructed truncated JSON" warning. It is
 * used for the PARTIAL parses of a streaming response: while the document is
 * still being generated the JSON is incomplete by definition, so warning
 * about it every few hundred milliseconds was pure noise. The final parse of
 * a completed response stays loud, because there it really does mean the
 * document was cut short.
 */
export const safeJsonParse = (
  text: string | null | undefined,
  options: { quiet?: boolean } = {},
): any => {
  if (!text) return {};
  let processedText = text.trim();
  
    const closeOpenHtmlTags = (html: string): string => {
      if (!html) return '';
      
      // 1. Strip trailing partial tags (e.g. "<div cl", "<p", "</div")
      let cleanHtml = html;
      const lastTagStart = cleanHtml.lastIndexOf('<');
      if (lastTagStart !== -1) {
        const lastTagEnd = cleanHtml.indexOf('>', lastTagStart);
        if (lastTagEnd === -1) {
          cleanHtml = cleanHtml.substring(0, lastTagStart);
        }
      }

      // 2. Standard tag closing
      const tagRegex = /<\/?([a-z1-6]+)(?:\s+[^>]*?)?>/gi;
      let match;
      const openTags: string[] = [];
      const voidTags = ['img', 'br', 'hr', 'input', 'meta', 'link', 'area', 'base', 'col', 'embed', 'keygen', 'param', 'source', 'track', 'wbr'];
      
      while ((match = tagRegex.exec(cleanHtml)) !== null) {
        const fullTag = match[0];
        const tagName = match[1].toLowerCase();
        
        if (fullTag.endsWith('/>') || voidTags.includes(tagName)) {
          continue;
        }
        
        if (fullTag.startsWith('</')) {
          const lastIdx = openTags.lastIndexOf(tagName);
          if (lastIdx !== -1) {
            openTags.splice(lastIdx);
          }
        } else {
          openTags.push(tagName);
        }
      }
      
      let closedHtml = cleanHtml;
      while (openTags.length > 0) {
        const tag = openTags.pop();
        closedHtml += `</${tag}>`;
      }
      return closedHtml;
    };

  const cleanMarkdownInValue = (val: any): any => {
    if (typeof val === 'string') {
      let clean = val.trim();
      clean = clean.replace(/^```(?:html|xml|json|markdown)?\s*/i, "");
      clean = clean.replace(/\s*```$/, "");
      clean = clean.trim();
      if (clean.includes('<') && clean.includes('>')) {
        return closeOpenHtmlTags(clean);
      }
      return clean;
    } else if (Array.isArray(val)) {
      return val.map(cleanMarkdownInValue);
    } else if (typeof val === 'object' && val !== null) {
      const res: any = {};
      for (const [k, v] of Object.entries(val)) {
        res[k] = cleanMarkdownInValue(v);
      }
      return res;
    }
    return val;
  };

  // 1. Strip reasoning thoughts if present (<think>...</think> or unclosed <think>)
  processedText = processedText.replace(/<think>[\s\S]*?<\/think>/gi, '');
  processedText = processedText.replace(/<think>[\s\S]*$/gi, '');
  processedText = processedText.trim();

  if (!processedText) return {};

  // 2. Strip markdown code block wrappers (both closed AND unclosed like ```json at start)
  processedText = processedText.replace(/^```(?:json|html|xml|markdown)?\s*/i, '');
  processedText = processedText.replace(/\s*```$/i, '');
  processedText = processedText.trim();

  // If input is direct raw HTML without JSON object structure
  if (processedText.startsWith('<div') || processedText.startsWith('<section') || processedText.startsWith('<article') || processedText.startsWith('<!DOCTYPE') || processedText.startsWith('<html')) {
    return { content: closeOpenHtmlTags(processedText), imagePrompt: "Educational classroom scene" };
  }

  // 3. Extract JSON object from first '{'
  let extractedJson = processedText;
  const firstCurly = processedText.indexOf('{');
  if (firstCurly !== -1) {
    const lastCurly = processedText.lastIndexOf('}');
    if (lastCurly > firstCurly) {
      extractedJson = processedText.substring(firstCurly, lastCurly + 1).trim();
    } else {
      extractedJson = processedText.substring(firstCurly).trim();
    }
  }

  try {
    // First try normal JSON parse on extracted JSON
    return cleanMarkdownInValue(JSON.parse(extractedJson));
  } catch (err) {
    try {
      // Try parsing the original text directly if extraction was somehow off
      return cleanMarkdownInValue(JSON.parse(processedText));
    } catch (errOrig) {
      try {
        const repaired = repairTruncatedJson(extractedJson);
        return cleanMarkdownInValue(JSON.parse(repaired));
      } catch (errRep) {
        try {
          const repaired = repairTruncatedJson(processedText);
          return cleanMarkdownInValue(JSON.parse(repaired));
        } catch (errRep2) {
          if (extractedJson.includes('{')) {
            try {
              const repaired = repairTruncatedJson(extractedJson);
              const evaluated = new Function('return ' + repaired)();
              if (typeof evaluated === 'object' && evaluated !== null) return cleanMarkdownInValue(evaluated);
            } catch(e4) {}
          }
        }
      }
    }

    // Helper regex extractors
    const extractField = (source: string, field: string): string | null => {
      const escapedField = field.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
      const closedRegex = new RegExp(`"${escapedField}"\\s*:\\s*"([\\s\\S]*?)"(?=\\s*,|\\s*})`, 'i');
      const match = source.match(closedRegex);
      if (match && match[1]) {
        let val = match[1].replace(/\\"/g, '"').replace(/\\n/g, '\n');
        if (val.trim().startsWith('<')) {
          val = closeOpenHtmlTags(val);
        }
        return val;
      }

      // Truncated fallback match
      const truncRegex = new RegExp(`"${escapedField}"\\s*:\\s*"([\\s\\S]*?)(?:"\\s*,\\s*"[a-zA-Z0-9_]+"|$)`, 'i');
      const truncMatch = source.match(truncRegex);
      if (truncMatch && truncMatch[1]) {
        let val = truncMatch[1].trim();
        if (val.endsWith('\\')) val = val.slice(0, -1);
        if (val.endsWith('"') && !val.endsWith('\\"')) val = val.slice(0, -1);
        val = val.replace(/\\"/g, '"').replace(/\\n/g, '\n');
        if (val.trim().startsWith('<')) {
          val = closeOpenHtmlTags(val);
        }
        return val;
      }
      return null;
    };

    const extractArrayField = (source: string, field: string): string[] => {
      const escapedField = field.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
      const regex = new RegExp(`"${escapedField}"\\s*:\\s*\\[([\\s\\S]*?)\\]`, 'i');
      const match = source.match(regex);
      if (match && match[1]) {
        return match[1]
          .split(',')
          .map(item => item.trim().replace(/^["']|["']$/g, '').trim())
          .filter(item => item.length > 0);
      }
      return [];
    };

    const textToSearch = processedText;

    // ─── POWERFALLBACK: HEAL TRUNCATED JSON PROPERTIES ───
    const fallbackObj: any = {};
    const stringFields = [
      "content", "memo", "rubric", "assessmentCriteria", "imagePrompt",
      "description", "printInstructions", "notes", "documentType",
      "extractedText", "feedback", "totalScore"
    ];
    
    for (const field of stringFields) {
      const extracted = extractField(textToSearch, field);
      if (extracted !== null) {
        fallbackObj[field] = extracted;
      }
    }
    
    const arrayFields = ["successIndicators", "marksPerQuestion"];
    for (const field of arrayFields) {
      const extracted = extractArrayField(textToSearch, field);
      if (extracted.length > 0) {
        fallbackObj[field] = extracted;
      }
    }

    if (fallbackObj.content || fallbackObj.extractedText || fallbackObj.feedback || fallbackObj.description) {
      if (!options.quiet) {
        console.warn("safeJsonParse: Reconstructed truncated JSON response successfully via fallback regex extraction!");
      }
      return cleanMarkdownInValue(fallbackObj);
    }

    console.warn("Failed to parse AI response as JSON:", processedText);
    return {};
  }
};

// ─── Secure Server Action Routing ─────────

/**
 * Route proxy calls to the secure full-stack backend
 */
export const generateEducationalContent = async (type: string, details: string) => {
  // `classic` (the default) restores the original commit 6d3f1d2 brief; the
  // LIGHT v5 doctrine stays available behind the same switch.
  const classicPair = buildClassicEducationalPrompts({ type, details });
  const isClassic = resolveContentDesignStyle({}) === 'classic';
  const eduSystemPrompt = isClassic
    ? classicPair.system
    : `${LIGHT_MASTER_SYSTEM_PROMPT}\n\nYour task is to generate high-quality educational materials: ${type}.\nThe content must be strictly CAPS aligned, professionally formatted in HTML with Tailwind CSS, and ready for classroom use. DO NOT USE MARKDOWN. NEVER INJECT <script src="https://cdn.tailwindcss.com"></script>. The app already has Tailwind.`;
  const eduUserPrompt = isClassic
    ? classicPair.user
    : `Generate a ${type} based on the following details: ${details}. Format as valid HTML with Tailwind CSS classes. Follow the EduAI design style (colored banners, pill-shaped blocks, distinct sections, vibrant design). Do NOT add Tailwind CDN scripts.`;

  // Native app: no backend — call Gemini directly (with multi-provider rescue).
  if (isNativeApp()) {
    try {
      const result = await callGeminiClientDirect("generate-educational", { type, details });
      if (result.text && String(result.text).trim()) return result.text;
      throw new Error("Empty response from Gemini engine");
    } catch (nativeErr: any) {
      console.warn("[AI Routing] Native Gemini engine failed — trying alternative providers.", nativeErr?.message);
      return await callLastResortLLM(eduSystemPrompt, eduUserPrompt);
    }
  }

  try {
    const response = await axios.post("/api/gemini/action", {
      action: "generate-educational",
      input: { type, details }
    }, {
      // Serverless backends (e.g. Vercel) hard-kill long generations; without a
      // client-side timeout the request can hang forever and the UI appears to
      // "time out". Abort after 60s so we seamlessly fall back to the
      // on-device Gemini engine below instead of leaving the user stuck.
      timeout: 60000
    });
    
    let resultText = response.data.text || "";
    // Clean up any top-level markdown wrappers if the AI wrapped the entire response in a code block
    resultText = resultText.trim();
    if (resultText.startsWith('```')) {
      const lines = resultText.split('\n');
      if (lines.length > 1 && lines[0].startsWith('```')) {
        lines.shift();
      }
      if (lines.length > 0 && lines[lines.length - 1].startsWith('```')) {
        lines.pop();
      }
      resultText = lines.join('\n').trim();
    }
    
    return resultText;
  } catch (error: any) {
    // ANY backend failure (missing/invalid GEMINI_API_KEY → HTTP 400, serverless
    // timeouts, 5xx, network drop, ...) must not kill generation: the app ships
    // with a built-in client-side Gemini engine, so always try it before failing.
    const backendMsg = error?.response?.data?.error || error?.message || error;
    console.warn("[AI Routing] Backend generate-educational failed — using client-side Gemini engine.", backendMsg);
    try {
      const result = await callGeminiClientDirect("generate-educational", { type, details });
      if (result.text && String(result.text).trim()) return result.text;
      throw new Error("Empty response from Gemini engine");
    } catch (clientErr: any) {
      // Final safety net: the shared Gemini key may be quota-exhausted or
      // blocked — route through the alternative baked-in providers before
      // surfacing an error to the learner.
      const geminiMsg = clientErr?.response?.data?.error?.message || clientErr?.message || clientErr;
      console.warn("[AI Routing] Client Gemini engine failed — trying alternative providers.", geminiMsg);
      try {
        return await callLastResortLLM(eduSystemPrompt, eduUserPrompt);
      } catch (finalErr: any) {
        console.error("Express /api/gemini/action failed:", backendMsg);
        checkAndReportApiError(clientErr, "Gemini");
        const detail = [backendMsg, geminiMsg, finalErr?.response?.data?.error?.message || finalErr?.message]
          .filter(Boolean)
          .map(m => (typeof m === "string" ? m : JSON.stringify(m)))
          .join(" | ");
        throw new Error(`All AI engines failed. Details: ${detail}`);
      }
    }
  }
};

function isContentTruncated(content: string): boolean {
  if (!content) return false;
  const trimmed = content.trim();
  if (trimmed.length < 300) return false;
  const lastPart = trimmed.slice(-60);
  const endsProperly = /[.!?)}>\]"]\s*$/.test(lastPart) || /<\/(div|section|article|table|p|ul|ol|li|h[1-6])>\s*$/i.test(lastPart);
  return !endsProperly;
}

const _fetchActionSingleBackend = async (action: string, input: any, onProgress?: (partial: any) => void) => {
  if (onProgress) {
    const response = await fetch("/api/gemini/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action,
        input,
        stream: true
      })
    });
    
    if (!response.ok) {
      // Attach the HTTP status + server message so the caller can fall back to
      // the on-device engine instead of dead-ending the generation.
      throw await backendHttpError(response, action);
    }
    
    const reader = response.body?.getReader();
    const decoder = new TextDecoder("utf-8");
    let fullText = "";
    let leftover = "";
    let lastUpdateTime = 0;
    
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        
        const chunk = leftover + decoder.decode(value, { stream: true });
        const lines = chunk.split("\n");
        leftover = lines.pop() || "";
        
        for (const line of lines) {
          const trimmedLine = line.trim();
          if (trimmedLine.startsWith("data: ")) {
            const dataStr = trimmedLine.substring(6);
            try {
              const data = JSON.parse(dataStr);
              if (data.error) {
                // The server aborted mid-stream (provider outage). Tag it so the
                // caller retries on the on-device engine rather than surfacing a
                // dead generation to the classroom.
                throw Object.assign(new Error(String(data.error)), { streamFailure: true });
              }
              if (data.chunk) {
                fullText += data.chunk;
                const now = Date.now();
                if (now - lastUpdateTime > 150) {
                  // Partial parse of a stream that is still being written —
                  // the JSON is incomplete by definition, so the
                  // "truncated response" warning would fire on every chunk.
                  const parsed = safeJsonParse(fullText, { quiet: true });
                  if (parsed && Object.keys(parsed).length > 0) {
                    onProgress(parsed);
                    lastUpdateTime = now;
                  }
                }
              }
              if (data.final) {
                fullText = data.final;
              }
            } catch (e: any) {
              if (e.message && e.message !== "Unexpected end of JSON input" && !e.message.includes("Unexpected token")) {
                throw e;
              }
            }
          }
        }
      }
    }
    const parsed = safeJsonParse(fullText);
    if (parsed && Object.keys(parsed).length > 0) {
      onProgress(parsed);
    }
    if (!parsed || Object.keys(parsed).length === 0) {
      return { content: fullText || "Error: No content generated.", imagePrompt: "Classroom scene" };
    }
    return parsed;
  } else {
    const response = await axios.post("/api/gemini/action", {
      action,
      input
    });
    const parsed = response.data;
    if (!parsed || Object.keys(parsed).length === 0) {
      return { content: "Error: No content generated.", imagePrompt: "Classroom scene" };
    }
    return parsed;
  }
};

// Wrapper that transparently falls back to the client-side Gemini engine when
// the Node backend is unreachable (e.g. inside the standalone Android APK).
const _fetchActionSingle = async (action: string, input: any, onProgress?: (partial: any) => void) => {
  // Native app (Capacitor): there is no backend at all — and Capacitor's local
  // server can answer unknown routes with a 200 HTML page, which would prevent
  // an error-based fallback. So go straight to the client-side engine.
  if (isNativeApp()) {
    try {
      const result = await callGeminiClientDirect(action, input);
      if (onProgress) onProgress(result);
      if (!result || Object.keys(result).length === 0) {
        return { content: "Error: No content generated.", imagePrompt: "Classroom scene" };
      }
      return result;
    } catch (clientErr: any) {
      checkAndReportApiError(clientErr, "Gemini");
      throw clientErr;
    }
  }

  try {
    return await _fetchActionSingleBackend(action, input, onProgress);
  } catch (error: any) {
    if (!isBackendUnavailable(error)) {
      throw error;
    }
    console.warn(`[AI Routing] Backend unavailable for '${action}' — using client-side Gemini engine.`);
    try {
      const result = await callGeminiClientDirect(action, input);
      if (onProgress) onProgress(result);
      if (!result || Object.keys(result).length === 0) {
        return { content: "Error: No content generated.", imagePrompt: "Classroom scene" };
      }
      return result;
    } catch (clientErr: any) {
      checkAndReportApiError(clientErr, "Gemini");
      throw clientErr;
    }
  }
};

const executeWithContinuation = async (action: string, input: any, onProgress?: (partial: any) => void) => {
  let attempts = 0;
  let accumulatedContent = "";
  let lastResult: any = null;

  while (attempts < 3) {
    const currentInput = attempts === 0 ? input : { ...input, existingContent: accumulatedContent };
    
    const result = await _fetchActionSingle(action, currentInput, (partial) => {
      if (onProgress && partial) {
        const combined = {
          ...partial,
          content: accumulatedContent ? (accumulatedContent + "\n" + (partial.content || "")) : (partial.content || "")
        };
        onProgress(combined);
      }
    });

    const newContent = result.content || "";
    if (attempts === 0) {
      accumulatedContent = newContent;
    } else {
      accumulatedContent += "\n" + newContent;
    }

    lastResult = { ...result, content: accumulatedContent };
    if (onProgress) {
      onProgress(lastResult);
    }

    if (!isContentTruncated(newContent) || newContent.length < 500) {
      break;
    }
    attempts++;
  }

  return lastResult;
};

/**
 * Shared safety net for every content action.
 *
 * Runs the normal chain (backend → on-device Gemini engine) and, only when that
 * whole chain fails, makes one final attempt on the alternative engines
 * (Qwen 3.8 Max → Nemotron siblings) before surfacing an error. This is the
 * same promise `generateEducationalContent` has always kept — the classroom
 * must not lose a generation because one provider is having a bad day.
 */
/**
 * Stamp the teacher's resolved design doctrine onto a request payload.
 *
 * The Express backend has no `localStorage`, so without this it could only fall
 * back to the `.env` value or the built-in default. Sending the resolved choice
 * means a teacher who switches to LIGHT v5 in Settings gets LIGHT v5 from the
 * server too, and the on-device engine and the alternative-engine rescue below
 * all ask for the same design.
 */
const withResolvedDesignStyle = (input: any): any => {
  const base = input && typeof input === 'object' ? input : {};
  return {
    ...base,
    designStyle: resolveContentDesignStyle({ designStyle: base.designStyle }),
    illustrationStyle: resolveIllustrationStyle({ illustrationStyle: base.illustrationStyle }),
  };
};

const withLastResort = async (
  action: string,
  rawInput: any,
  onProgress: ((partial: any) => void) | undefined,
  buildPrompts: () => { system: string; user: string },
) => {
  const input = withResolvedDesignStyle(rawInput);
  try {
    return await executeWithContinuation(action, input, onProgress);
  } catch (error: any) {
    console.warn(`[AI Routing] '${action}' failed on Gemini (${error?.message || error}) — continuing down the reasoning chain.`);
    try {
      const { system, user } = buildPrompts();
      // Gemini is TERTIARY, so its fallbacks are the engines after it in the
      // frozen chain first, then everything else as a last resort.
      let rescued: any;
      try {
        const text = await rescueAfterGemini(system, user);
        const parsed = safeJsonParse(text);
        rescued = parsed && Object.keys(parsed).length > 0
          ? parsed
          : { content: text, imagePrompt: 'Educational classroom scene' };
      } catch {
        rescued = await callLastResortJson(system, user);
      }
      if (onProgress) onProgress(rescued);
      return rescued;
    } catch (rescueError: any) {
      console.error("AI generation failed on every engine:", error?.message || error);
      console.error("Alternative-engine rescue also failed:", rescueError?.message || rescueError);
      // Report only when there is nothing left to try, so a successful rescue
      // never raises the "API blocked / unreachable" alert.
      checkAndReportApiError(error, "Gemini");
      throw error;
    }
  }
};

export const generateCAPSContent = async (input: any, onProgress?: (partial: any) => void) =>
  withLastResort("generate-caps", input, onProgress, () => buildCapsGenerationPrompts(input));

export const generateVisualAid = async (input: any, onProgress?: (partial: any) => void) =>
  withLastResort("generate-visual", input, onProgress, () => buildVisualLabPrompts(input));

export const generateAdminDoc = async (input: any, onProgress?: (partial: any) => void) =>
  withLastResort("generate-admin", input, onProgress, () => buildAdminLabPrompts(input));

/**
 * NVIDIA NIM vision engine for the OCR pipeline.
 *
 * The scan chain is fixed in the registry (`VISION_PROVIDER_CHAIN`): Nemotron
 * 3.5 Super VL 120B → Gemini multimodal → Llama 3.2 90B Vision → OCR.space.
 * `unifiedAiService` walks it; this helper serves a single NVIDIA vision hop
 * for callers that already know which engine they want.
 */
export const runNvidiaVisionScan = async (
  imageData: string | string[],
  provider: string = VISION_PROVIDER_CHAIN[0],
  language: string = 'English',
  isHandwritten: boolean = true,
) => {
  const items = Array.isArray(imageData) ? imageData : [imageData];
  const parts: any[] = [
    {
      type: 'text',
      text: `Extract all text from the attached ${items.length} page/s or document accurately, assuming the text is in ${language}.\n${
        isHandwritten
          ? 'The image/document contains handwritten notes, assessments, or drawings. Use professional Multimodal Handwriting Recognition to transcribe printed text, cursive handwriting, math symbols, annotations, and notes precisely.'
          : ''
      }\nFormat it cleanly. Make no other comments.`,
    },
    ...items.map((url) => ({ type: 'image_url', image_url: { url } })),
  ];

  const payload = {
    model: NVIDIA_MODELS[provider],
    messages: [{ role: 'user', content: parts }],
    max_tokens: 8192,
    temperature: 0.2,
  };

  // Web / PWA: same-origin backend proxy. `integrate.api.nvidia.com` sends no
  // CORS header, so a direct browser call returns 200 and is then discarded —
  // which silently broke every NIM vision fallback on the deployed web app.
  if (typeof window !== 'undefined' && !isNativeApp()) {
    const res = await axios.post(`/api/ai/${provider}`, payload, { timeout: 90_000 });
    const msg = res.data?.choices?.[0]?.message || {};
    return { extractedText: msg.content || msg.reasoning_content || '' };
  }

  const apiKey = (AI_SECRETS.NVIDIA_API_KEY || '').trim();
  if (!apiKey) throw new Error('NVIDIA_API_KEY is not configured for the vision engine.');

  const resp = await axios.post(
    `${NVIDIA_BASE_URL}/chat/completions`,
    payload,
    {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      timeout: 90000,
    },
  );
  const msg = resp.data?.choices?.[0]?.message || {};
  return { extractedText: msg.content || msg.reasoning_content || '' };
};

/** The next vision engine after `provider` in the frozen OCR chain. */
export const nextVisionProvider = (provider: string): string[] => visionFallbacksFor(provider);

export const runOCRScan = async (imageData: string | string[], language: string = 'English', isHandwritten: boolean = true) => {
  if (isNativeApp()) {
    return await callGeminiClientDirect("ocr-scan", { imageData, language, isHandwritten });
  }
  try {
    const response = await axios.post("/api/gemini/action", {
      action: "ocr-scan",
      input: { imageData, language, isHandwritten }
    });
    return response.data;
  } catch (error: any) {
    if (isBackendUnavailable(error)) {
      return await callGeminiClientDirect("ocr-scan", { imageData, language, isHandwritten });
    }
    // Gemini vision is one hop in the frozen vision chain — fall through to the
    // NVIDIA NIM vision models instead of failing the scan.
    console.error("Express /api/gemini/action failed:", error.message || error);
    checkAndReportApiError(error, "Gemini");
    for (const engine of nextVisionProvider('gemini')) {
      if (engine === 'gemini' || engine === 'ocrspace') continue;
      try {
        console.warn(`[AI Routing] Gemini vision unavailable — trying ${engine}.`);
        return await runNvidiaVisionScan(imageData, engine, language, isHandwritten);
      } catch (visionErr: any) {
        console.warn(`[AI Routing] Vision engine ${engine} failed:`, visionErr?.message || visionErr);
      }
    }
    throw error;
  }
};

export const runOCRAndGrade = async (imageData: string | string[], rubric: string, language: string = 'English', isHandwritten: boolean = true, behavioralAspects?: string[], adjustLateSubmission?: boolean) => {
  if (isNativeApp()) {
    return await callGeminiClientDirect("ocr-grade", { imageData, rubric, language, isHandwritten, behavioralAspects, adjustLateSubmission });
  }
  try {
    const response = await axios.post("/api/gemini/action", {
      action: "ocr-grade",
      input: { imageData, rubric, language, isHandwritten, behavioralAspects, adjustLateSubmission }
    });
    return response.data;
  } catch (error: any) {
    if (isBackendUnavailable(error)) {
      return await callGeminiClientDirect("ocr-grade", { imageData, rubric, language, isHandwritten, behavioralAspects, adjustLateSubmission });
    }
    console.error("Express /api/gemini/action failed:", error.message || error);
    checkAndReportApiError(error, "Gemini");
    throw error;
  }
};

export const runTextGrade = async (studentAnswers: string, memo: string, rubric: string, language: string = 'English') => {
  if (isNativeApp()) {
    return await callGeminiClientDirect("text-grade", { studentAnswers, memo, rubric, language });
  }
  try {
    const response = await axios.post("/api/gemini/action", {
      action: "text-grade",
      input: { studentAnswers, memo, rubric, language }
    });
    return response.data;
  } catch (error: any) {
    if (isBackendUnavailable(error)) {
      return await callGeminiClientDirect("text-grade", { studentAnswers, memo, rubric, language });
    }
    console.error("Express /api/gemini/action failed text-grade:", error.message || error);
    checkAndReportApiError(error, "Gemini");
    throw error;
  }
};

export const chatWithTutor = async (messages: any[]) => {
  if (isNativeApp()) {
    const result = await callGeminiClientDirect("chat", { messages });
    return result.text || "";
  }
  try {
    const response = await axios.post("/api/gemini/action", {
      action: "chat",
      input: { messages }
    });
    return response.data.text;
  } catch (error: any) {
    if (isBackendUnavailable(error)) {
      const result = await callGeminiClientDirect("chat", { messages });
      return result.text || "";
    }
    console.error("Express /api/gemini/action failed:", error.message || error);
    checkAndReportApiError(error, "Gemini");
    throw error;
  }
};
