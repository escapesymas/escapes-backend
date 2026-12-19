import { describe, it, expect } from 'vitest';

import { visitorFamily } from './visitor-source.js';

describe('visitorFamily', () => {
  it('reconoce los asistentes de IA', () => {
    expect(visitorFamily('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; ChatGPT-User/1.0')).toBe('ChatGPT');
    expect(visitorFamily('Mozilla/5.0 (compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)')).toBe('Perplexity');
    expect(visitorFamily('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36 Claude-Web/1.0')).toBe('Claude');
    expect(visitorFamily('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Copilot/1.0')).toBe('Copilot');
    expect(visitorFamily('Mozilla/5.0 (Linux; Android 14) Gemini-User/1.0')).toBe('Gemini');
  });

  it('un navegador normal no es un asistente', () => {
    expect(visitorFamily('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')).toBe('navegador');
    expect(visitorFamily('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1')).toBe('navegador');
    expect(visitorFamily('')).toBe('navegador');
    expect(visitorFamily(null)).toBe('navegador');
  });

  it('no confunde un crawler con un visitante', () => {
    // Los rastreadores no los cuenta ni el seguimiento de visitas (son bots).
    expect(visitorFamily('OAI-SearchBot/1.0; +https://openai.com/searchbot')).toBe('navegador');
    expect(visitorFamily('PerplexityBot/1.0; +https://perplexity.ai/perplexitybot')).toBe('navegador');
  });
});
