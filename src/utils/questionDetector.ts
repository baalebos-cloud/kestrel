import type {
  ArchitectureDiagram,
  CoachingAnswer,
  DatasetCitation,
  QuestionCategory,
  RubricAuditResult,
} from '../types.ts';

const BACKCHANNEL_PHRASES = new Set([
  'ok',
  'okay',
  'yeah',
  'yes',
  'uh huh',
  'mhm',
  'right',
  'got it',
  'makes sense',
  'cool',
  'sure',
  'alright',
  'thank you',
  'thanks',
  'hello',
  'hi',
]);

const LEADING_FILLER_RE =
  /^(?:(?:so|okay|ok|alright|all right|well|great|awesome|got it|makes sense|thanks|thank you|cool|sure|yeah|yes|now|and|next)[,.\s]+)+/i;

const INTERVIEW_PROMPT_STARTERS = [
  /^(tell me|tell us|walk me through|walk us through|talk me through|talk about|share a time|explain|describe|how would you|how do you|how did you|what is|what are|what happens|why did you|why do you|can you|could you|would you|have you ever|design|implement|write|build|optimize|debug|compare|when did you|give me an example)/i,
  /\b(system design|architecture|time complexity|space complexity|trade-?offs?|bottleneck|scale|database|cache|algorithm|leetcode|conflict|challenge|mistake|leadership)\b/i,
];

export function normalizeSentence(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function isBackchannelOrNoise(text: string): boolean {
  const cleaned = normalizeSentence(text)
    .toLowerCase()
    .replace(/[.,!?]+$/g, '');
  if (cleaned.length < 12) {
    return true;
  }
  if (BACKCHANNEL_PHRASES.has(cleaned)) {
    return true;
  }
  const words = cleaned.split(' ').filter(Boolean);
  return words.length < 4;
}

export function inferQuestionCategory(question: string): QuestionCategory {
  const q = question.toLowerCase();
  if (
    /\b(tell me about a time|conflict|disagree|challenge|mistake|failure|leadership|mentor|deadline|stakeholder|proud of|weakness|strength|why this company|behavioral)\b/.test(
      q
    )
  ) {
    return 'behavioral';
  }
  if (
    /\b(implement|write a function|write a method|leetcode|o\(1\)|o\(n|o\(log|time complexity|space complexity|binary tree|linked list|hash map|dynamic programming|recursion|dfs|bfs|lru cache)\b/.test(
      q
    )
  ) {
    return 'technical';
  }
  if (
    /\b(design|architect|scale|million|throughput|latency|sharding|replication|cache|queue|kafka|redis|load balancer|microservice|distributed|cdn|rate limit|url shortener|chat system|notification)\b/.test(
      q
    )
  ) {
    return 'system_design';
  }
  return 'technical';
}

export function isLikelyInterviewQuestion(text: string): boolean {
  const cleaned = normalizeSentence(text);
  if (isBackchannelOrNoise(cleaned)) {
    return false;
  }
  if (cleaned.endsWith('?')) {
    return true;
  }
  const stripped = cleaned.replace(LEADING_FILLER_RE, '').trim();
  if (!stripped || isBackchannelOrNoise(stripped)) {
    return false;
  }
  return INTERVIEW_PROMPT_STARTERS.some((pattern) => pattern.test(stripped));
}

export function similarityRatio(a: string, b: string): number {
  const tokensA = new Set(
    normalizeSentence(a)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .split(' ')
      .filter((w) => w.length > 2)
  );
  const tokensB = new Set(
    normalizeSentence(b)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .split(' ')
      .filter((w) => w.length > 2)
  );
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let overlap = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) overlap++;
  }
  return overlap / Math.max(tokensA.size, tokensB.size);
}

/**
 * Inspects a rolling transcript buffer and determines if a new, unanswered
 * interviewer question has completed.
 */
export function detectCompletedQuestion(
  transcriptChunks: string[],
  recentlyAnsweredQuestions: string[]
): string | null {
  const combined = normalizeSentence(transcriptChunks.join(' '));
  if (!combined) return null;

  // Split into sentence-like segments keeping punctuation
  const segments = combined
    .split(/(?<=[.?!])\s+/)
    .map(normalizeSentence)
    .filter(Boolean);

  const candidates: string[] = [];
  if (segments.length >= 1) {
    const last = segments[segments.length - 1];
    candidates.push(last);
    if (segments.length >= 2 && !isLikelyInterviewQuestion(last)) {
      candidates.push(`${segments[segments.length - 2]} ${last}`);
    }
  }
  if (candidates.length === 0) {
    candidates.push(combined);
  }

  for (const candidate of candidates) {
    if (!isLikelyInterviewQuestion(candidate)) continue;
    const isDuplicate = recentlyAnsweredQuestions.some(
      (prev) => similarityRatio(prev, candidate) >= 0.72
    );
    if (!isDuplicate) {
      return candidate;
    }
  }
  return null;
}

export function safeParseJson<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Strip optional markdown code fences
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;

  try {
    return JSON.parse(candidate) as T;
  } catch {
    // Try extracting the outermost JSON object
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function normalizeCoachingAnswer(
  rawPayload: Record<string, unknown>,
  fallbackQuestion: string,
  modelUsed: string,
  deepThinking: boolean,
  source: 'live' | 'offline' = 'live'
): CoachingAnswer {
  const validCategories: QuestionCategory[] = [
    'technical',
    'behavioral',
    'system_design',
    'advisory',
  ];
  const rawCat = String(rawPayload.category ?? '').toLowerCase() as QuestionCategory;
  const category = validCategories.includes(rawCat)
    ? rawCat
    : inferQuestionCategory(fallbackQuestion);

  const diagramRaw = rawPayload.architectureDiagram as ArchitectureDiagram | undefined;
  const hasValidDiagram =
    diagramRaw &&
    Array.isArray(diagramRaw.nodes) &&
    diagramRaw.nodes.length > 0 &&
    Array.isArray(diagramRaw.edges);

  const codeRaw = rawPayload.codeSnippet as
    | { language?: string; code?: string; complexity?: string }
    | undefined;
  const hasValidCode = codeRaw && typeof codeRaw.code === 'string' && codeRaw.code.trim().length > 0;

  const starRaw = rawPayload.starBreakdown as
    | { situation?: string; task?: string; action?: string; result?: string }
    | undefined;
  const hasValidStar =
    starRaw &&
    typeof starRaw.situation === 'string' &&
    starRaw.situation.trim().length > 0;

  return {
    id: `ans-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    question: String(rawPayload.question || fallbackQuestion),
    category,
    spokenAnswer: String(
      rawPayload.spokenAnswer ||
        'Structure your response by stating the core approach first, walking through key trade-offs, and tying it back to measurable outcomes.'
    ),
    keyBullets: Array.isArray(rawPayload.keyBullets)
      ? rawPayload.keyBullets.map(String).filter(Boolean).slice(0, 5)
      : [],
    codeSnippet: hasValidCode
      ? {
          language: String(codeRaw.language || 'typescript'),
          code: String(codeRaw.code),
          complexity: codeRaw.complexity ? String(codeRaw.complexity) : undefined,
        }
      : undefined,
    starBreakdown: hasValidStar
      ? {
          situation: String(starRaw.situation || ''),
          task: String(starRaw.task || ''),
          action: String(starRaw.action || ''),
          result: String(starRaw.result || ''),
        }
      : undefined,
    architectureDiagram: hasValidDiagram
      ? {
          title: String(diagramRaw.title || 'System Architecture'),
          nodes: diagramRaw.nodes.slice(0, 12),
          edges: diagramRaw.edges,
        }
      : undefined,
    coachingTips: Array.isArray(rawPayload.coachingTips)
      ? rawPayload.coachingTips.map(String).filter(Boolean).slice(0, 4)
      : [],
    citations: Array.isArray(rawPayload.citations)
      ? (rawPayload.citations as DatasetCitation[]).slice(0, 5)
      : undefined,
    rubricAudit:
      rawPayload.rubricAudit && typeof rawPayload.rubricAudit === 'object'
        ? (rawPayload.rubricAudit as RubricAuditResult)
        : undefined,
    modelUsed,
    deepThinking,
    source,
  };
}
