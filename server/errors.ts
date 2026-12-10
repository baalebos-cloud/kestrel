
export function formatGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('PERMISSION_DENIED') || raw.includes('API_KEY_INVALID') || raw.includes('403')) {
    return {
      status: 403,
      message: 'API key permission issue. Please verify your key in Settings > Secrets.',
    };
  }
  if (
    raw.includes('503') ||
    raw.includes('UNAVAILABLE') ||
    raw.includes('high demand') ||
    raw.includes('ETIMEDOUT') ||
    raw.includes('TIMED_OUT')
  ) {
    return {
      status: 503,
      message:
        'Live model upstream stalled or hit high demand. Retrying or using Offline Vault keeps your answer moving.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      status: 429,
      message: 'Rate limit reached across active cloud providers. Offline Vault remains ready.',
    };
  }
  if (
    raw.includes('GEMINI_API_KEY is not configured') ||
    raw.includes('No Groq or OpenAI fallback API key configured')
  ) {
    return {
      status: 503,
      message:
        'No live cloud API key configured (Gemini, Groq, or OpenAI). Offline Vault mode remains ready.',
    };
  }
  // Extract clean message if error string is JSON-wrapped or contains embedded JSON
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as { error?: { message?: string } };
      if (parsed?.error?.message) {
        return { status: 500, message: parsed.error.message };
      }
    } catch {
      // Not valid JSON
    }
  }
  return { status: 500, message: raw || 'Unexpected server error.' };
}
