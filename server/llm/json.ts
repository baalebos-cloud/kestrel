
export function safeParseJsonServer<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  const trimmed = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fence ? fence[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      const slice = candidate.slice(start, end + 1);
      try {
        return JSON.parse(slice) as T;
      } catch {
        try {
          return JSON.parse(slice.replace(/[\r\n]+/g, ' ')) as T;
        } catch {
          return fallback;
        }
      }
    }
  }
  return fallback;
}
