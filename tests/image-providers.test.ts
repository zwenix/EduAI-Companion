/**
 * Image-provider contract.
 *
 * Regression guard for "I cannot generate any images":
 *
 *  • Perchance speaks the documented **Image API v1**
 *    (`perchance.org/perchance-ai-api`) via a hidden iframe + postMessage —
 *    reinstated 28 Oct 2026. Only that endpoint may ever be framed: the
 *    generator pages (`ai-text-to-image-generator`, `ai-images-generator`)
 *    send `X-Frame-Options: SAMEORIGIN` and can never load. No layer may
 *    `fetch()` perchance.org either (Cloudflare 403s bare HTTP).
 *  • Qwen-Image on NVIDIA NIM is retired. `qwen/qwen-image` and
 *    `qwen/qwen-image-2512` both 404 at the gateway.
 *  • FLUX.1-schnell (Hugging Face Inference Providers) is the free
 *    server-side engine, with keyless Pollinations as the guaranteed fallback
 *    and Google Imagen as the secondary engine.
 *
 * The tests import the real module (no network) and re-read the files that
 * own the wiring so a reintroduced generator-page embed or a server-side
 * Perchance fetch fails CI.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_IMAGE_PROVIDER,
  FLUX_CONFIG,
  IMAGE_PROVIDER_ALIASES,
  IMAGE_PROVIDER_FALLBACKS,
  IMAGE_PROVIDER_PRIORITY,
  buildDirectImageUrl,
  PollinationsRateLimitError,
  buildPlaceholderImageUrl,
  buildPollinationsUrl,
  describeFluxBackend,
  enhancePromptForSA,
  generateImageWithFallback,
  getImageProviderOrder,
  normaliseImageProviderId,
  pollinationsCooldownActive,
  resetFluxAvailability,
  resetPollinationsCooldown,
} from '../src/lib/imageGeneration';
import { fluxModels, normaliseFluxSize } from '../src/lib/imageProviders';
import {
  PERCHANCE_BENCH_AFTER_FAILURES,
  perchanceFailureInfo,
  resetPerchanceBench,
} from '../src/services/perchanceClient';

const repoRoot = path.resolve(__dirname, '..');
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), 'utf8');

describe('image provider registry', () => {
  it('runs Perchance → FLUX → Gemini → Pollinations with Perchance as the default', () => {
    expect(IMAGE_PROVIDER_PRIORITY).toEqual(['perchance', 'flux', 'gemini', 'pollinations']);
    expect(DEFAULT_IMAGE_PROVIDER).toBe('perchance');
    expect(Object.keys(IMAGE_PROVIDER_FALLBACKS).sort()).toEqual(['flux', 'gemini', 'perchance', 'pollinations']);
  });

  it('keeps Perchance live and Qwen-Image retired', () => {
    const ids = Object.keys(IMAGE_PROVIDER_FALLBACKS);
    expect(ids).toContain('perchance');
    expect(ids).not.toContain('qwen');
    expect(ids).not.toContain('qwen-image');

    // Perchance is a real engine again (Image API v1, reinstated 28 Oct 2026).
    expect(normaliseImageProviderId('perchance')).toBe('perchance');

    // Old localStorage values from the retired engines migrate to FLUX.
    for (const retired of ['qwen', 'qwen-image', 'nvidia-qwen']) {
      expect(normaliseImageProviderId(retired)).toBe('flux');
    }
  });

  it('normalises current settings values', () => {
    expect(normaliseImageProviderId('perchance')).toBe('perchance');
    expect(normaliseImageProviderId('perchance-image-api')).toBe('perchance');
    expect(normaliseImageProviderId('flux')).toBe('flux');
    expect(normaliseImageProviderId('hf-flux')).toBe('flux');
    expect(normaliseImageProviderId('huggingface')).toBe('flux');
    expect(normaliseImageProviderId('pollinations')).toBe('pollinations');
    expect(normaliseImageProviderId('gemini-imagen')).toBe('gemini');
    expect(normaliseImageProviderId('gemini')).toBe('gemini');
    expect(normaliseImageProviderId(null)).toBe('perchance');
    expect(normaliseImageProviderId('')).toBe('perchance');
    expect(normaliseImageProviderId('totally-unknown')).toBe('perchance');
  });

  it('gives every engine a fallback chain that ends in a keyless provider', () => {
    for (const provider of IMAGE_PROVIDER_PRIORITY) {
      const chain = getImageProviderOrder(provider);
      expect(chain[0]).toBe(provider);
      // Every engine appears exactly once — no loops, no self-fallback.
      expect(new Set(chain).size).toBe(IMAGE_PROVIDER_PRIORITY.length);
      expect(chain.sort()).toEqual([...IMAGE_PROVIDER_PRIORITY].sort());
      // Pollinations needs no API key, so it must be reachable from anywhere.
      expect(chain).toContain('pollinations');
    }
  });

  it('maps every alias onto a live engine', () => {
    for (const [alias, engine] of Object.entries(IMAGE_PROVIDER_ALIASES)) {
      expect(IMAGE_PROVIDER_PRIORITY, `alias ${alias}`).toContain(engine);
    }
  });

  it('points FLUX at the free Hugging Face FLUX.1-schnell model', () => {
    expect(FLUX_CONFIG.model).toBe('black-forest-labs/FLUX.1-schnell');
    expect(FLUX_CONFIG.models).toContain('black-forest-labs/FLUX.1-schnell');
    expect(FLUX_CONFIG.routerBaseUrl).toBe('https://router.huggingface.co/hf-inference/models');
    // Sizes stay inside what FLUX.1-schnell accepts.
    for (const size of Object.values(FLUX_CONFIG.sizeMap)) {
      const [w, h] = size.split('x').map(Number);
      expect(w).toBeLessThanOrEqual(1024);
      expect(h).toBeLessThanOrEqual(1024);
      expect(w % 64).toBe(0);
      expect(h % 64).toBe(0);
    }
  });
});

describe('FLUX request sizing', () => {
  it('clamps onto the 64 px grid with a 1024 px ceiling', () => {
    expect(normaliseFluxSize('1024x1024')).toBe('1024x1024');
    expect(normaliseFluxSize('1792x1024')).toBe('1024x1024');
    expect(normaliseFluxSize('3000x2000')).toBe('1024x1024');
    expect(normaliseFluxSize('128x128')).toBe('256x256');
    expect(normaliseFluxSize('800x600')).toBe('832x576');
    expect(normaliseFluxSize('768x1024')).toBe('768x1024');
  });

  it('falls back to the square default for junk input', () => {
    expect(normaliseFluxSize(undefined)).toBe('1024x1024');
    expect(normaliseFluxSize('')).toBe('1024x1024');
    expect(normaliseFluxSize('large')).toBe('1024x1024');
    expect(normaliseFluxSize('1024')).toBe('1024x1024');
  });

  it('lets HUGGINGFACE_IMAGE_MODEL override the slug without losing the default', () => {
    expect(fluxModels()).toEqual(['black-forest-labs/FLUX.1-schnell']);
    expect(fluxModels('   ')).toEqual(['black-forest-labs/FLUX.1-schnell']);
    expect(fluxModels('black-forest-labs/FLUX.1-dev')).toEqual([
      'black-forest-labs/FLUX.1-dev',
      'black-forest-labs/FLUX.1-schnell'
    ]);
    expect(fluxModels('black-forest-labs/FLUX.1-schnell')).toEqual(['black-forest-labs/FLUX.1-schnell']);
  });
});

describe('image URLs', () => {
  it('builds a Pollinations FLUX URL with every render parameter', () => {
    const url = buildPollinationsUrl('Grade 2 SA water cycle', 800, 600, 1234);
    expect(url.startsWith('https://image.pollinations.ai/prompt/')).toBe(true);
    expect(url).toContain('width=800');
    expect(url).toContain('height=600');
    expect(url).toContain('seed=1234');
    expect(url).toContain('model=flux');
    expect(url).toContain('nologo=true');
  });

  it('keeps prompts inside the Pollinations length ceiling', () => {
    const url = buildPollinationsUrl('x'.repeat(2000));
    const encoded = url.slice('https://image.pollinations.ai/prompt/'.length).split('?')[0];
    expect(decodeURIComponent(encoded).length).toBeLessThanOrEqual(1000);
  });

  it('uses the same-origin image proxy on the web build', () => {
    // The web build (no Capacitor) must never call localhost or the APK base.
    expect(buildDirectImageUrl('Grade 3 maths poster', 800, 600, 7).startsWith('/api/image-proxy?')).toBe(true);
  });

  it('keeps South African context in the enhanced prompt', () => {
    const prompt = enhancePromptForSA('A frog life cycle', 'Grade 4', 'Natural Sciences');
    expect(prompt).toContain('South African');
    expect(prompt).toContain('rainbow nation');
    expect(prompt).toContain('Grade 4');
  });
});

describe('placeholder contract', () => {
  it('is a self-contained SVG data URL that needs no network', () => {
    const url = buildPlaceholderImageUrl('Grade 4 water cycle poster', 1024, 768, 'Image services are busy');
    expect(url.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);

    const svg = decodeURIComponent(url.split(',')[1]);
    expect(svg).toContain('<svg');
    expect(svg).toContain('Grade 4 water cycle');
    expect(svg).toContain('Image services are busy');
    // No external RESOURCE references — it must render offline and inside
    // printed packs. (`xmlns` is a namespace identifier, not a fetch.)
    const withoutNamespace = svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, '');
    expect(withoutNamespace).not.toMatch(/https?:\/\//);
    // `url(#bg)` is an internal gradient reference — only external loads are
    // forbidden here.
    expect(svg).not.toMatch(/<image|xlink:href/);
    expect(svg).not.toMatch(/url\((?!['"]?#)/);
  });

  it('escapes prompt text so a quoted prompt cannot break the SVG', () => {
    const svg = decodeURIComponent(
      buildPlaceholderImageUrl('A <frog> & "pond" poster', 512, 512).split(',')[1]
    );
    expect(svg).toContain('&lt;frog&gt;');
    expect(svg).toContain('&amp;');
    expect(svg).not.toContain('<frog>');
  });

  it('stays deterministic for the same prompt', () => {
    expect(buildPlaceholderImageUrl('same prompt', 640, 480)).toBe(
      buildPlaceholderImageUrl('same prompt', 640, 480)
    );
  });
});

describe('pollinations free-tier contract', () => {
  const server = read('server.ts');

  it('understands the 402 FREE_LIMIT answer instead of retrying blindly', () => {
    expect(server).toContain('PollinationsRateLimitError');
    expect(server).toContain('code: "FREE_LIMIT"');
    expect(server).toContain('retryAfter');
  });

  it('supports a Pollinations key so the 45-second throttle can be removed', () => {
    expect(server).toContain('POLLINATIONS_API_KEY');
    expect(server).toMatch(/POLLINATIONS_API_KEY[\s\S]{0,200}POLLINATIONS_TOKEN/);
  });

  it('exposes a same-origin render route that forwards the quota status', () => {
    expect(server).toContain('app.post("/api/images/pollinations-generate"');
    expect(server).toContain('app.get("/api/images/status"');
  });
});

describe('Perchance Image API v1 integration contract', () => {
  const client = read('src/services/perchanceClient.ts');
  const registry = read('src/lib/imageProviders.ts');

  it('ships the browser-only Image API v1 client (never the old generator-page bridge)', () => {
    expect(fs.existsSync(path.join(repoRoot, 'src/services/perchanceClient.ts'))).toBe(true);
    // The pre-22-Oct bridge framed the generator pages and must never return.
    expect(fs.existsSync(path.join(repoRoot, 'src/services/perchanceService.ts'))).toBe(false);
    // Comments may name the forbidden pages; code must not reference them.
    const code = client.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/ai-text-to-image-generator|ai-images-generator/);
  });

  it('frames ONLY the embeddable host — the apex forbids framing', () => {
    // Production evidence (24 Nov 2026), straight from the browser console:
    //   The loading of "https://perchance.org/perchance-ai-api?prompt=..." in a
    //   frame is denied by "X-Frame-Options" directive set to "sameorigin".
    // So the apex host can never answer a frame. `null.perchance.org` is
    // Perchance's designated embed host and is the ONLY frameable one. PR #63
    // found this, PR #68 deleted the engine over it, and PR #70 reintroduced
    // the apex and hit it again — hence this permanent guard.
    expect(client).toContain("export const PERCHANCE_EMBED_API_URL = 'https://null.perchance.org/perchance-ai-api'");
    // The warm-up must use the embed host too (it was warming the apex).
    expect(client).toContain('export const PERCHANCE_WARMUP_URL = PERCHANCE_EMBED_API_URL');
    // The generation frame must be hard-wired to the embed host.
    expect(client).toContain('const apiBase = PERCHANCE_EMBED_API_URL;');
    // Nothing may set a frame's src to the apex host.
    expect(client).not.toMatch(/\.src\s*=\s*PERCHANCE_API_URL/);
    expect(client).not.toMatch(/load\(PERCHANCE_API_URL\)/);
    // A refused frame must fail fast instead of stalling the whole budget.
    expect(client).toContain('FRAME_LOAD_DEADLINE_MS');
    expect(client).toMatch(/X-Frame-Options/);
  });

  it('frames only the documented perchance-ai-api endpoint', () => {
    expect(client).toContain("export const PERCHANCE_API_URL = 'https://perchance.org/perchance-ai-api'");
    // The embed-generator FAQ mirror is allowed as an automatic fallback host.
    expect(client).toContain("export const PERCHANCE_EMBED_API_URL = 'https://null.perchance.org/perchance-ai-api'");
    // Anything framed must be the API endpoint (or the warm-up homepage) — no other Perchance pages.
    const framed = client.match(/https:\/\/[^'"`\s]*perchance\.org[^'"`\s]*/g) || [];
    for (const url of framed) {
      const ok =
        url === 'https://perchance.org/perchance-ai-api' ||
        url === 'https://null.perchance.org/perchance-ai-api' ||
        url === 'https://perchance.org/' ||
        // bare origins, used for the postMessage origin allow-list
        url === 'https://perchance.org' ||
        url === 'https://null.perchance.org';
      expect(ok, `unexpected framed URL: ${url}`).toBe(true);
    }
  });

  it('accepts replies only from a Perchance origin and the matching request id', () => {
    // Official `event.data.api` marker, origin allow-list, and id matching —
    // all three are required before an image URL enters the content pipeline.
    expect(client).toContain("'perchance-image-api'");
    expect(client).toMatch(/isPerchanceOrigin\(event\.origin\)/);
    expect(client).toMatch(/data\.result\.id !== requestId/);
  });

  it('always sends the child-safety negative prompt', () => {
    expect(client).toContain('PERCHANCE_NEGATIVE_PROMPT');
    expect(client).toContain('NSFW, nudity');
    // Callers may only extend the negatives — never replace them.
    expect(client).toMatch(/extraNegatives \? `\$\{PERCHANCE_NEGATIVE_PROMPT\}/);
  });

  it('is the FIRST engine for generated documents, never bypassed by the image proxy', () => {
    // REGRESSION (24 Nov 2026): documents that Perchance never saw.
    //
    // `replaceImagePlaceholders()` used to emit `<img src="/api/image-proxy…">`
    // for every illustration, and that route renders with Pollinations — so the
    // primary engine could not win regardless of the Settings choice. The
    // document path must now go through the browser engine chain, PRIMARY FIRST.
    const replacer = read('src/lib/imageReplacer.ts');
    expect(replacer).toContain("from './documentImageEngine'");
    expect(replacer).toContain('resolveDocumentIllustrationTracked');
    expect(replacer).toContain('selectedImageEngine()');
    // The old bypass must be gone from the document path.
    expect(replacer).not.toContain('buildDirectImageUrl');

    // The engine that resolves the chain is Perchance-first by construction.
    const engine = read('src/lib/documentImageEngine.ts');
    expect(engine).toContain("from './imageGeneration'");
    expect(engine).toContain('getImageProviderOrder');
    expect(engine).toContain('generateImagePerchance');
    // Perchance is attempted before any other engine inside the loop.
    const perchanceAt = engine.indexOf("engine === 'perchance'");
    const fluxAt = engine.indexOf("engine === 'flux'");
    const pollinationsAt = engine.indexOf("engine === 'pollinations'");
    expect(perchanceAt).toBeGreaterThan(-1);
    expect(perchanceAt).toBeLessThan(fluxAt);
    expect(perchanceAt).toBeLessThan(pollinationsAt);

    // The recovery net and the print path use the same chain.
    expect(read('src/lib/imageRecovery.ts')).toContain('resolveDocumentIllustration');
    expect(read('src/lib/printUtils.ts')).toContain('settlePendingIllustrations');
  });

  it('warms the primary engine at boot so the first document illustration lands on it', () => {
    // The hidden-iframe engine needs Cloudflare clearance on its first request
    // of a session; without the boot warm-up that first illustration timed out
    // and the chain fell through to Pollinations.
    expect(read('src/main.tsx')).toContain('warmUpPerchance()');
  });

  it('never benches the primary engine after a single bad document', () => {
    expect(PERCHANCE_BENCH_AFTER_FAILURES).toBeGreaterThanOrEqual(4);
    // A bench must always be clearable — otherwise "Try Again" can never win.
    expect(typeof resetPerchanceBench).toBe('function');
    expect(typeof perchanceFailureInfo).toBe('function');
  });

  it('is wired into the provider chain as a live engine', () => {
    const generation = read('src/lib/imageGeneration.ts');
    expect(generation).toContain("from '../services/perchanceClient'");
    expect(IMAGE_PROVIDER_PRIORITY).toContain('perchance');
    expect(registry).toContain("PERCHANCE_API_URL = 'https://perchance.org/perchance-ai-api'");
  });

  it('keeps Qwen-Image retired as aliases onto FLUX', () => {
    expect(registry).toContain("'qwen-image': 'flux'");
    expect(registry).toContain("'nvidia-qwen': 'flux'");
  });

  it('the server exposes the FLUX route and no Qwen/Perchance image route', () => {
    const server = read('server.ts');
    expect(server).toContain('app.post("/api/images/flux-generate"');
    expect(server).not.toContain('/api/images/qwen-generate');
    expect(server).not.toContain('/api/images/perchance-generate');
    // The API and the client share ONE registry module.
    expect(server).toContain('from "./src/lib/imageProviders"');
    // No Perchance generator embed of any kind (the comment may name the host).
    expect(server).not.toContain('l62y86k8kq');
    expect(server).not.toContain('ai-text-to-image-generator');
  });

  it('ships a second free FLUX backend instead of a Perchance proxy', () => {
    const server = read('server.ts');

    // Cloudflare Workers AI serves the same open-weights model…
    expect(server).toContain('@cf/black-forest-labs/flux-1-schnell');
    expect(server).toContain('https://api.cloudflare.com/client/v4/accounts');
    // …inside the documented request limits (2 KB prompt, ≤8 steps).
    expect(server).toMatch(/CLOUDFLARE_MAX_PROMPT_CHARS = 2 \* 1024/);
    const steps = Number(server.match(/CLOUDFLARE_FLUX_STEPS = (\d+)/)![1]);
    expect(steps).toBeGreaterThan(0);
    expect(steps).toBeLessThanOrEqual(8);
    // The prompt is actually truncated to that ceiling before it is sent.
    expect(server).toContain('options.prompt.slice(0, CLOUDFLARE_MAX_PROMPT_CHARS)');

    // It is a BACKEND of the flux engine, never a separate provider id.
    expect(IMAGE_PROVIDER_PRIORITY).toEqual(['perchance', 'flux', 'gemini', 'pollinations']);
  });

  it('surfaces which backend rendered the image', () => {
    expect(describeFluxBackend('cloudflare')).toBe('FLUX.1-schnell · Cloudflare Workers AI');
    expect(describeFluxBackend('huggingface')).toBe('FLUX.1-schnell · Hugging Face');
    expect(describeFluxBackend(undefined)).toBe('FLUX.1-schnell · Hugging Face');
  });

  it('never fetch()es perchance.org from any layer — the hidden iframe is the transport', () => {
    // Bare HTTP to perchance.org is answered by a Cloudflare 403, so neither a
    // client fetch nor a "browser-like" Worker proxy can generate an image.
    for (const file of [
      'server.ts',
      'src/lib/imageGeneration.ts',
      'src/lib/imageProviders.ts',
      'src/services/perchanceClient.ts',
    ]) {
      const source = read(file);
      expect(source, file).not.toMatch(/fetch\(\s*['"`]?https?:\/\/[^'"`]*perchance\.org/);
    }
    // The DOM client must not smuggle one in through helpers either.
    expect(client).not.toMatch(/fetch\([^)]*perchance/);
  });
});

describe('provider chain execution', () => {
  const originalFetch = globalThis.fetch;
  const originalImage = (globalThis as any).Image;

  /**
   * Node has no `Image`, so the Pollinations probe used to "succeed" by
   * returning the URL unchecked. This stub makes it behave like a browser
   * whose image request failed, which is what the tests need to exercise.
   */
  const installFailingImageProbe = () => {
    class FailingImage {
      onload: null | (() => void) = null;
      onerror: null | (() => void) = null;
      set src(_value: string) {
        setTimeout(() => this.onerror?.(), 0);
      }
    }
    (globalThis as any).Image = FailingImage;
  };

  afterEach(() => {
    globalThis.fetch = originalFetch;
    (globalThis as any).Image = originalImage;
    // The "FLUX is not configured" / Pollinations cooldown memos are module
    // state — clear them per test.
    resetFluxAvailability();
    resetPollinationsCooldown();
    vi.restoreAllMocks();
  });

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' }
    });

  it('falls through to keyless Pollinations when FLUX is not configured', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: any) => {
      calls.push(String(input));
      return jsonResponse(
        { error: 'HUGGINGFACE_API_KEY is not configured', provider: 'flux', configured: false },
        501
      );
    }) as typeof fetch;

    const result = await generateImageWithFallback({ prompt: 'A frog life cycle' });

    // FLUX was tried first, on the documented route…
    expect(calls[0]).toBe('/api/images/flux-generate');
    // …and the keyless engine answered, so the teacher still gets an image.
    expect(result.provider).toBe('pollinations');
    expect(result.url.startsWith('https://image.pollinations.ai/prompt/')).toBe(true);
    expect(result.url).toContain('model=flux');
  });

  it('returns the FLUX image and names the backend that rendered it', async () => {
    const respond = (backend: 'huggingface' | 'cloudflare') =>
      vi.fn(async () =>
        jsonResponse({ url: 'data:image/png;base64,AAAA', provider: 'flux', model: 'FLUX.1-schnell', backend })
      ) as typeof fetch;

    globalThis.fetch = respond('huggingface');
    const viaHf = await generateImageWithFallback({ prompt: 'A frog life cycle' });
    expect(viaHf.provider).toBe('flux');
    expect(viaHf.url).toBe('data:image/png;base64,AAAA');
    expect(viaHf.model).toBe('FLUX.1-schnell · Hugging Face');

    globalThis.fetch = respond('cloudflare');
    const viaCloudflare = await generateImageWithFallback({ prompt: 'A frog life cycle' });
    expect(viaCloudflare.provider).toBe('flux');
    expect(viaCloudflare.model).toBe('FLUX.1-schnell · Cloudflare Workers AI');
  });

  it('stops retrying FLUX for the session once it reports "not configured"', async () => {
    let fluxHits = 0;
    globalThis.fetch = vi.fn(async (input: any) => {
      if (String(input).includes('/api/images/flux-generate')) {
        fluxHits += 1;
        return jsonResponse({ error: 'HUGGINGFACE_API_KEY is not configured', configured: false }, 501);
      }
      return jsonResponse({ url: 'data:image/png;base64,AAAA' });
    }) as typeof fetch;

    await generateImageWithFallback({ prompt: 'First illustration' });
    await generateImageWithFallback({ prompt: 'Second illustration' });

    // One "no key" round-trip for the whole session, not one per image.
    expect(fluxHits).toBe(1);
  });

  it('falls back to a printable placeholder when every engine fails', async () => {
    installFailingImageProbe();
    globalThis.fetch = vi.fn(async () => {
      throw new Error('network down');
    }) as typeof fetch;

    const result = await generateImageWithFallback({ prompt: 'A frog life cycle' });

    // A dead Pollinations URL used to be returned here, which rendered as a
    // broken-image icon. The placeholder is a real, self-contained image.
    expect(result.provider).toBe('placeholder');
    expect(result.url.startsWith('data:image/svg+xml')).toBe(true);
    expect(decodeURIComponent(result.url)).toContain('A frog life cycle');
  });

  it('stops retrying Pollinations the moment it reports the free limit', async () => {
    installFailingImageProbe();
    resetPollinationsCooldown();
    let pollinationsCalls = 0;
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.includes('/api/images/pollinations-generate')) {
        pollinationsCalls += 1;
        return jsonResponse(
          { error: 'Free limit reached: 1 image every 45 seconds per IP', code: 'FREE_LIMIT', retryAfter: 45 },
          402
        );
      }
      if (url.includes('image.pollinations.ai')) {
        pollinationsCalls += 1;
        return jsonResponse({ error: { code: 'FREE_LIMIT', message: 'Free limit reached' } }, 402);
      }
      // FLUX and Gemini are unavailable in this scenario.
      return jsonResponse({ error: 'nope', configured: false }, 501);
    }) as typeof fetch;

    const result = await generateImageWithFallback({ prompt: 'A frog life cycle' });

    expect(result.provider).toBe('placeholder');
    // Two paths (server proxy + direct) — then it gives up. The old code
    // retried four times and re-probed seeds for ~90 seconds.
    expect(pollinationsCalls).toBeLessThanOrEqual(2);
    expect(pollinationsCooldownActive()).toBe(true);
    resetPollinationsCooldown();
  });

  it('skips Pollinations entirely while its cooldown is active', async () => {
    installFailingImageProbe();
    resetPollinationsCooldown();
    // First call exhausts the quota…
    globalThis.fetch = vi.fn(async () => jsonResponse({ code: 'FREE_LIMIT' }, 402)) as typeof fetch;
    await generateImageWithFallback({ prompt: 'first' });
    expect(pollinationsCooldownActive()).toBe(true);

    // …so the second call must not touch it at all.
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: any) => {
      calls.push(String(input));
      return jsonResponse({ error: 'nope', configured: false }, 501);
    }) as typeof fetch;
    await generateImageWithFallback({ prompt: 'second' });
    expect(calls.some(function call(u) { return u.includes('pollinations'); })).toBe(false);
    resetPollinationsCooldown();
  });

  it('keeps the chain going when the server cannot reach Hugging Face', async () => {
    installFailingImageProbe();
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: any) => {
      calls.push(String(input));
      if (String(input).includes('/api/images/flux-generate')) {
        return jsonResponse(
          { error: 'All FLUX backends failed — huggingface: FLUX gateway unreachable: ENOTFOUND', configured: true },
          502
        );
      }
      return jsonResponse({ error: 'nope' }, 502);
    }) as typeof fetch;

    const result = await generateImageWithFallback({ prompt: 'A frog life cycle' });

    // FLUX was tried, Gemini was tried, Pollinations was tried — then the
    // placeholder. A dead engine must never end the chain early.
    expect(calls.some(u => u.includes('/api/images/flux-generate'))).toBe(true);
    expect(calls.some(u => u.includes('/api/gemini/action'))).toBe(true);
    expect(result.provider).toBe('placeholder');
  });

  it('reports a typed rate-limit error with the retry window', () => {
    const error = new PollinationsRateLimitError('Free limit reached', 45);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('PollinationsRateLimitError');
    expect(error.retryAfterSeconds).toBe(45);
  });
});

describe('image backend self-test', () => {
  it('exposes a route that RUNS each backend instead of only listing it', () => {
    // `/api/images/status` says whether credentials are PRESENT; a teacher whose
    // images are placeholders needs to know whether they WORK. `/selftest`
    // renders one tiny image per backend and returns the upstream verdict
    // verbatim, without ever echoing a key.
    const server = read('server.ts');
    expect(server).toContain('app.get("/api/images/selftest"');
    expect(server).toContain('generateCloudflareFlux({ prompt: probePrompt');
    expect(server).toContain('generateHuggingFaceFlux({ prompt: probePrompt');
    // Diagnoses the three ways a hand-made token fails, rather than "502".
    expect(server).toContain("the 'Workers AI' template");
    expect(server).toMatch(/32-character account id/);
    expect(server).toMatch(/REDEPLOY/);
    // Must never leak a credential.
    expect(server).not.toMatch(/res\.json\(\{[^}]*credentials\.token/);
  });
});
