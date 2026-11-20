import type {
  ConsultingBrief,
  EngagementType,
  InterviewMode,
  QuestionCategory,
} from '../types';

export function buildConsultingContextBlock(
  brief?: Partial<ConsultingBrief> | null,
  options: { compact?: boolean } = {}
): string {
  if (!brief) return '';
  const parts: string[] = [];
  const compact = Boolean(options.compact);

  if (brief.clientTopic?.trim()) parts.push(`Engagement Topic: ${brief.clientTopic.trim()}`);
  if (brief.targetCompanies?.trim()) {
    parts.push(`Target Companies / Landscape: ${brief.targetCompanies.trim()}`);
  }
  if (brief.hourlyRate?.trim()) parts.push(`Consultant Rate Target: ${brief.hourlyRate.trim()}`);
  if (brief.advisorSummary?.trim()) {
    parts.push(`Advisory Focus: ${brief.advisorSummary.trim()}`);
  }
  const hasStructured =
    Boolean(brief.clientTopic?.trim() && brief.targetCompanies?.trim()) ||
    (Array.isArray(brief.prepTalkingPoints) && brief.prepTalkingPoints.length > 0);

  if (Array.isArray(brief.prepTalkingPoints) && brief.prepTalkingPoints.length > 0) {
    parts.push(
      `Prepared Talking Points:\n${brief.prepTalkingPoints
        .slice(0, compact ? 4 : 6)
        .map((pt) => `- ${pt}`)
        .join('\n')}`
    );
  }
  if (brief.rawBrief?.trim() && (!compact || !hasStructured)) {
    parts.push(`Client Email / Brief Excerpt:\n${brief.rawBrief.trim().slice(0, compact ? 900 : 2200)}`);
  }
  if (parts.length === 0) return '';
  parts.push(
    'Compliance Rule: Speak strictly from public market knowledge, general engineering best practices, and your own independent consulting work—never disclose confidential or proprietary employer/client information.'
  );
  return parts.join('\n');
}

export function resolveCoachingCategory(
  mode: InterviewMode | string,
  question: string,
  engagementType: EngagementType = 'interview'
): QuestionCategory {
  if (
    mode === 'technical' ||
    mode === 'behavioral' ||
    mode === 'system_design' ||
    mode === 'advisory'
  ) {
    return mode;
  }

  const q = question.toLowerCase();

  if (engagementType === 'consulting') {
    if (
      /\b(architect|design|cluster|gpu|latency|throughput|scale|pipeline|orchestrat|distributed|inference stack|vllm|kubernetes|serverless)\b/.test(
        q
      )
    ) {
      return 'system_design';
    }
    if (/\b(implement|write a function|script|terraform|yaml|dockerfile|snippet|code)\b/.test(q)) {
      return 'technical';
    }
    return 'advisory';
  }

  if (/\b(tell me about|conflict|mistake|challenge|leadership|stakeholder|disagree)\b/.test(q)) {
    return 'behavioral';
  }
  if (
    /\b(implement|write a function|leetcode|o\(1\)|o\(n|lru cache|binary tree|algorithm)\b/.test(q)
  ) {
    return 'technical';
  }
  if (/\b(design|architect|scale|rate limiter|distributed|throughput|latency|system)\b/.test(q)) {
    return 'system_design';
  }
  return 'technical';
}

export function getQuickPromptsForEngagement(
  engagementType: EngagementType,
  brief?: ConsultingBrief | null
): Array<{ label: string; mode: InterviewMode; question: string }> {
  if (engagementType === 'consulting') {
    const companies = brief?.targetCompanies?.trim() || 'Prime Intellect, Applied Compute, and Tinker';
    const topic = brief?.clientTopic?.trim() || 'AI inference infrastructure providers';
    return [
      {
        label: 'Vendor Landscape',
        mode: 'advisory',
        question: `How do ${companies} differ in inference economics, reliability, and developer adoption for ${topic}?`,
      },
      {
        label: 'Build vs. Buy',
        mode: 'system_design',
        question:
          'When should an engineering team use a managed/decentralized GPU inference provider versus self-hosting on AWS with vLLM and Kubernetes?',
      },
      {
        label: 'Rate & Scope Prep',
        mode: 'advisory',
        question:
          'How should I frame my independent consulting background, hourly rate, and non-confidentiality boundaries on this expert call?',
      },
    ];
  }

  return [
    {
      label: 'LRU Cache (Technical)',
      mode: 'technical',
      question: 'Implement an LRU cache in TypeScript with O(1) get and put operations.',
    },
    {
      label: 'Rate Limiter (System Design)',
      mode: 'system_design',
      question:
        'How would you design a distributed rate limiter handling 100k requests per second?',
    },
    {
      label: 'Production Incident (Behavioral)',
      mode: 'behavioral',
      question:
        'Tell me about a time you diagnosed a high-severity production latency issue under pressure.',
    },
  ];
}
