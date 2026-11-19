import type { CoachingAnswer, ResumeProfile, SavedSession } from '../types';
import { inferQuestionCategory, similarityRatio } from './questionDetector';

export function filterSessions(sessions: SavedSession[], query: string): SavedSession[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return sessions
    .filter((s) => {
      const inMeta =
        s.title.toLowerCase().includes(q) ||
        s.company.toLowerCase().includes(q) ||
        s.role.toLowerCase().includes(q) ||
        s.notes.toLowerCase().includes(q);
      const inTranscript = s.transcript.some((t) => t.text.toLowerCase().includes(q));
      const inAnswers = s.answers.some(
        (a) =>
          a.question.toLowerCase().includes(q) ||
          a.spokenAnswer.toLowerCase().includes(q)
      );
      return inMeta || inTranscript || inAnswers;
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function exportSessionToMarkdown(session: SavedSession): string {
  const lines: string[] = [
    `# ${session.title || 'Interview Session'}`,
    '',
    `- **Company:** ${session.company || 'Unspecified'}`,
    `- **Role:** ${session.role || 'Unspecified'}`,
    `- **Date:** ${new Date(session.createdAt).toISOString()}`,
    '',
    '## Generated Answers & Coaching Notes',
    '',
  ];

  for (const ans of session.answers) {
    lines.push(`### ${ans.question}`);
    lines.push(`*Category:* ${ans.category} | *Mode:* ${ans.source}`);
    lines.push('');
    lines.push(ans.spokenAnswer);
    lines.push('');
    if (ans.keyBullets.length > 0) {
      lines.push('**Key Points:**');
      for (const bullet of ans.keyBullets) {
        lines.push(`- ${bullet}`);
      }
      lines.push('');
    }
    if (ans.codeSnippet) {
      lines.push(`\`\`\`${ans.codeSnippet.language}`);
      lines.push(ans.codeSnippet.code);
      lines.push('```');
      if (ans.codeSnippet.complexity) {
        lines.push(`Complexity: ${ans.codeSnippet.complexity}`);
      }
      lines.push('');
    }
  }

  lines.push('## Live Transcript');
  lines.push('');
  for (const entry of session.transcript) {
    const ts = new Date(entry.timestamp).toLocaleTimeString();
    const speaker = entry.speaker === 'interviewer' ? 'Interviewer' : 'Candidate';
    lines.push(`- **[${ts}] ${speaker}:** ${entry.text}`);
  }

  if (session.notes.trim()) {
    lines.push('');
    lines.push('## Personal Notes');
    lines.push('');
    lines.push(session.notes);
  }

  return lines.join('\n');
}

/**
 * Generates an instant offline coaching answer from saved vault Q&A history
 * and the candidate's local resume profile when offline or practicing locally.
 */
export function buildOfflineCoachingAnswer(
  question: string,
  savedSessions: SavedSession[],
  resume: ResumeProfile | null
): CoachingAnswer {
  // 1. Search saved local vault answers for a strong prior match
  let bestAnswer: CoachingAnswer | null = null;
  let bestScore = 0;

  for (const session of savedSessions) {
    for (const ans of session.answers) {
      const score = similarityRatio(question, ans.question);
      if (score > bestScore) {
        bestScore = score;
        bestAnswer = ans;
      }
    }
  }

  if (bestAnswer && bestScore >= 0.45) {
    return {
      ...bestAnswer,
      id: `offline-${Date.now()}`,
      timestamp: Date.now(),
      question,
      modelUsed: 'Local Offline Vault',
      source: 'offline',
    };
  }

  // 2. Ground answer in local resume + category framework
  const category = inferQuestionCategory(question);
  const roleLabel = resume?.targetRole || 'Senior Engineer';
  const topProject = resume?.projects?.[0];
  const topSkills = resume?.coreSkills?.slice(0, 4).join(', ') || 'distributed systems and TypeScript';

  if (category === 'behavioral') {
    const projectRef = topProject
      ? `In my work on ${topProject.name}, where ${topProject.impact.toLowerCase()}`
      : 'In a recent cross-functional production rollout';
    return {
      id: `offline-${Date.now()}`,
      timestamp: Date.now(),
      question,
      category: 'behavioral',
      spokenAnswer: `${projectRef}, I focused on aligning technical constraints with clear business milestones. First, I clarified the core bottleneck with stakeholders, proposed an incremental mitigation plan using ${topSkills}, and tracked measurable impact through post-launch telemetry so the team avoided regressions.`,
      keyBullets: [
        'Anchor with 1 concrete metric within the first 20 seconds',
        'Highlight personal ownership ("I decided", "I coordinated")',
        'Close with the lasting process improvement',
      ],
      starBreakdown: {
        situation: topProject
          ? `Working as ${roleLabel} on ${topProject.name} under tight delivery constraints.`
          : `Operating as ${roleLabel} facing an urgent production bottleneck.`,
        task: 'Deliver a reliable resolution while keeping stakeholder alignment intact.',
        action: `Applied ${topSkills}, established clear success metrics, and ran incremental rollouts.`,
        result: topProject?.impact || 'Reduced incident frequency and improved delivery predictability.',
      },
      coachingTips: [
        'Offline Vault Mode: Answer synthesized locally from your saved resume profile.',
        'Keep the Situation under 2 sentences and spend 60% of time on Action & Result.',
      ],
      modelUsed: 'Local Offline Engine',
      deepThinking: false,
      source: 'offline',
    };
  }

  if (category === 'system_design') {
    return {
      id: `offline-${Date.now()}`,
      timestamp: Date.now(),
      question,
      category: 'system_design',
      spokenAnswer: `Let's start by clarifying scale, latency SLOs, and read-to-write ratio. At the edge, an API Gateway handles TLS termination and token-bucket rate limiting before routing to stateless application services. Hot reads sit behind a Redis cache-aside layer, writes append to a durable primary store, and heavy fan-out jobs move asynchronously through an event queue so p99 latency stays predictable.`,
      keyBullets: [
        'Clarify QPS, payload size, and consistency vs availability upfront',
        'Separate synchronous read/write path from async worker fan-out',
        'Call out single points of failure, backpressure, and partitioning keys',
      ],
      architectureDiagram: {
        title: 'Resilient Distributed Blueprint (Offline)',
        nodes: [
          { id: 'c1', label: 'Client Apps', tier: 'client', detail: 'Web & Mobile' },
          { id: 'e1', label: 'API Gateway', tier: 'edge', detail: 'Rate limit + Auth' },
          { id: 's1', label: 'Core Service', tier: 'service', detail: 'Stateless API' },
          { id: 'a1', label: 'Event Queue', tier: 'async', detail: 'Async fan-out' },
          { id: 'd1', label: 'Redis Cache', tier: 'data', detail: 'Hot read path' },
          { id: 'd2', label: 'Primary DB', tier: 'data', detail: 'Sharded store' },
        ],
        edges: [
          { from: 'c1', to: 'e1', label: 'HTTPS' },
          { from: 'e1', to: 's1', label: 'gRPC / REST' },
          { from: 's1', to: 'd1', label: 'Cache-aside' },
          { from: 's1', to: 'd2', label: 'Write' },
          { from: 's1', to: 'a1', label: 'Publish' },
        ],
      },
      coachingTips: [
        'Offline Vault Mode: Standard distributed architecture pattern loaded locally.',
        'Mention exact bottleneck numbers once you establish QPS assumptions.',
      ],
      modelUsed: 'Local Offline Engine',
      deepThinking: false,
      source: 'offline',
    };
  }

  return {
    id: `offline-${Date.now()}`,
    timestamp: Date.now(),
    question,
    category: 'technical',
    spokenAnswer: `I would start by establishing the brute-force baseline to verify edge cases, then optimize time and space complexity using a single-pass hash map or sliding window approach. Leveraging ${topSkills}, I always validate null/empty inputs, boundary conditions, and invariant guarantees before writing the final implementation.`,
    keyBullets: [
      'State time and space complexity before coding',
      'Walk through a small concrete trace on 1 edge case',
      'Keep variable names explicit and modularize helper checks',
    ],
    codeSnippet: {
      language: 'typescript',
      code: `function solveOptimal(nums: number[], target: number): [number, number] | null {\n  const seen = new Map<number, number>();\n  for (let i = 0; i < nums.length; i++) {\n    const complement = target - nums[i];\n    if (seen.has(complement)) {\n      return [seen.get(complement)!, i];\n    }\n    seen.set(nums[i], i);\n  }\n  return null;\n}`,
      complexity: 'Time: O(n) · Space: O(n)',
    },
    coachingTips: [
      'Offline Vault Mode: Reconnect to stream live tailored answers from Gemini.',
    ],
    modelUsed: 'Local Offline Engine',
    deepThinking: false,
    source: 'offline',
  };
}
