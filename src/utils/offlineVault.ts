import type {
  CoachingAnswer,
  JobDescriptionProfile,
  PersonalDatasetEntry,
  ResumeProfile,
  SavedSession,
} from '../types.ts';
import { retrieveTopDatasetEntries } from './hybridRetrieval.ts';
import { isSampleDatasetEntry } from './personalDataset.ts';
import { inferQuestionCategory, similarityRatio } from './questionDetector.ts';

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
  resume: ResumeProfile | null,
  jobDescription?: JobDescriptionProfile | null,
  datasetEntries?: PersonalDatasetEntry[]
): CoachingAnswer {
  const category = inferQuestionCategory(question);

  const hasRealResume = Boolean(
    resume &&
      ((resume.projects && resume.projects.length > 0) ||
        Boolean(resume.summary?.trim()) ||
        Boolean(resume.rawText?.trim()))
  );
  const usableDatasetEntries = (datasetEntries || []).filter(
    (entry) => !hasRealResume || !isSampleDatasetEntry(entry)
  );

  // 0. Check user's Personal Dataset (Q&A pairs & STAR Story Bank) first
  if (usableDatasetEntries.length > 0) {
    const matches = retrieveTopDatasetEntries({
      query: question,
      categoryHint: category,
      entries: usableDatasetEntries,
      topK: 3,
      minScore: 0.35,
    });
    if (matches.length > 0) {
      const top = matches[0].entry;
      const citations = matches.map((m) => m.citation);
      const spoken =
        top.answer.trim() ||
        [top.situation, top.task, top.action, top.result].filter(Boolean).join(' ');
      const bullets = [
        ...top.pinnedFacts.slice(0, 3),
        ...(top.tags.length > 0 ? [`Key stack: ${top.tags.slice(0, 4).join(', ')}`] : []),
      ].slice(0, 4);
      return {
        id: `offline-${Date.now()}`,
        timestamp: Date.now(),
        question,
        category: top.category || category,
        spokenAnswer: spoken,
        keyBullets:
          bullets.length > 0
            ? bullets
            : ['Grounded directly in your saved personal story vault'],
        ...(top.entryType === 'star'
          ? {
              starBreakdown: {
                situation: top.situation || top.title,
                task: top.task || 'Deliver reliable impact under constraints.',
                action: top.action || spoken,
                result: top.result || top.pinnedFacts[0] || 'Measurable outcome delivered.',
              },
            }
          : {}),
        citations,
        coachingTips: [
          `Grounded offline from your personal dataset: "${top.title}".`,
        ],
        modelUsed: 'Personal Dataset (Offline)',
        deepThinking: false,
        source: 'offline',
      };
    }
  }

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

  // 2. Ground answer in local resume + target JD + category framework
  const roleLabel = jobDescription?.jobTitle || resume?.targetRole || 'Senior Engineer';
  const targetCompany = jobDescription?.companyName ? ` for ${jobDescription.companyName}` : '';
  const topProject = resume?.projects?.[0];
  const topSkills =
    resume?.coreSkills?.slice(0, 4).join(', ') ||
    jobDescription?.mustHaveSkills?.slice(0, 4).join(', ') ||
    'distributed systems and TypeScript';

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
        `Offline Vault Mode: Answer synthesized locally${targetCompany ? ` tailored${targetCompany} (${roleLabel})` : ' from your saved resume profile'}.`,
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

  // Distinguish conceptual / comparison questions (e.g., "difference between tuple and list") from coding-algorithm problems
  const qLower = question.toLowerCase();
  const isCodingAlgorithm =
    /\b(implement|write a function|write a method|write code|leetcode|time complexity|space complexity|brute force|sliding window|dynamic programming|binary tree|linked list|bfs|dfs|dijkstra|topological|lru cache|invert|reverse a|sort an array|two sum|subarray|substring)\b/.test(
      qLower
    );

  if (!isCodingAlgorithm) {
    // High-signal built-in offline entries for foundational Python, Backend, & AI concepts
    if (/\btuple\b/.test(qLower) && /\blist\b/.test(qLower)) {
      return {
        id: `offline-${Date.now()}`,
        timestamp: Date.now(),
        question,
        category: 'technical',
        spokenAnswer:
          'The core difference is mutability and intended semantics. A Python list is mutable—you can append, remove, or reorder elements in place, which makes it ideal for homogeneous, dynamic collections. A tuple is immutable once created, uses slightly less memory, iterates faster, and is hashable when all elements are immutable—so it works as dictionary keys or set elements and models fixed heterogeneous records cleanly.',
        keyBullets: [
          'Lists are mutable ([...]); tuples are immutable ((...))',
          'Tuples have lower memory overhead and slightly faster iteration',
          'Tuples of immutable items are hashable (valid dict keys / set items)',
          'Use lists for dynamic sequences; tuples for fixed records & safe returns',
        ],
        codeSnippet: {
          language: 'python',
          code: `coords = (37.7749, -122.4194)   # Immutable, hashable fixed record\ncache = {coords: "San Francisco"}\n\ntasks = ["ingest", "embed"]      # Mutable dynamic collection\ntasks.append("rerank")`,
          complexity: 'List append: O(1) amortized · Tuple fixed size & lower overhead',
        },
        coachingTips: [
          'Offline Vault Mode: Reconnect or click Retry Live for live personalized Gemini answers.',
          'Call out hashability (tuples as dict keys) — interviewers love that detail.',
        ],
        modelUsed: 'Local Offline Engine',
        deepThinking: false,
        source: 'offline',
      };
    }

    if (/\bprocess\b/.test(qLower) && /\bthread\b/.test(qLower)) {
      return {
        id: `offline-${Date.now()}`,
        timestamp: Date.now(),
        question,
        category: 'technical',
        spokenAnswer:
          'A process is an independent execution unit with its own isolated virtual memory space and OS resources, whereas threads are lighter-weight execution units running inside a single process and sharing its heap memory. Because memory is isolated, processes are safer against faults and bypass the Python GIL for CPU-bound parallelism, while threads communicate faster with lower creation overhead but require synchronization locks.',
        keyBullets: [
          'Processes have isolated memory; threads share process heap & file descriptors',
          'Threads are cheaper to spawn/switch, but risk race conditions without locks',
          'Processes scale CPU-bound Python past the GIL; threads excel at I/O waits',
        ],
        coachingTips: [
          'Offline Vault Mode: Reconnect or click Retry Live for tailored Gemini framing.',
        ],
        modelUsed: 'Local Offline Engine',
        deepThinking: false,
        source: 'offline',
      };
    }

    if (/\brag\b/.test(qLower) && /\bfine[- ]?tun/i.test(qLower)) {
      return {
        id: `offline-${Date.now()}`,
        timestamp: Date.now(),
        question,
        category: 'technical',
        spokenAnswer:
          'RAG retrieves up-to-date, external facts at query time and injects them into the prompt context, making it ideal for dynamic knowledge bases, citations, and tenant isolation without retraining weights. Fine-tuning updates model weights to adapt tone, domain vocabulary, structured output reliability, or specialized reasoning patterns. In production, I pair RAG for grounded factual recall with fine-tuning only when format adherence or latency warrants it.',
        keyBullets: [
          'RAG: fresh facts, source citations, zero retraining cost',
          'Fine-tuning: teaches style, schema reliability, and domain behavior',
          'Start with RAG + evals; fine-tune only after hitting prompt/context limits',
        ],
        coachingTips: [
          'Offline Vault Mode: Connect live to weave your exact portfolio projects into this trade-off.',
        ],
        modelUsed: 'Local Offline Engine',
        deepThinking: false,
        source: 'offline',
      };
    }

    if (/\bsql\b/.test(qLower) && /\bnosql\b/.test(qLower)) {
      return {
        id: `offline-${Date.now()}`,
        timestamp: Date.now(),
        question,
        category: 'technical',
        spokenAnswer:
          'SQL databases enforce relational schemas with strong ACID transactions and rich joins, making them ideal for financial records, strict invariants, and complex relational queries. NoSQL stores trade flexible schemas and horizontal sharding—via key-value, document, or wide-column models—for high write throughput and predictable single-key latency. I default to PostgreSQL unless write partitioning or unstructured document scale clearly demands NoSQL.',
        keyBullets: [
          'SQL: normalized schema, complex joins, strict ACID consistency',
          'NoSQL: flexible schema, horizontal sharding, high write/partition scale',
          'Mention access patterns and consistency guarantees when choosing',
        ],
        coachingTips: [
          'Offline Vault Mode: Reconnect or click Retry Live for Gemini streaming answers.',
        ],
        modelUsed: 'Local Offline Engine',
        deepThinking: false,
        source: 'offline',
      };
    }

    if (/\brest\b/.test(qLower) && /\bgraphql\b/.test(qLower)) {
      return {
        id: `offline-${Date.now()}`,
        timestamp: Date.now(),
        question,
        category: 'technical',
        spokenAnswer:
          'REST organizes APIs around resource-based endpoints with standard HTTP verbs, making CDN caching, observability, and rate limiting straightforward. GraphQL exposes a single typed schema where clients query the exact fields they need in one round trip, eliminating over-fetching across complex UI graphs—at the cost of query depth governance and custom caching complexity.',
        keyBullets: [
          'REST: resource endpoints, native HTTP caching, simple security boundaries',
          'GraphQL: client-driven field selection, fewer round trips for nested graphs',
          'GraphQL requires query complexity limits & dataloader batching against N+1',
        ],
        coachingTips: [
          'Offline Vault Mode: Reconnect or click Retry Live for Gemini streaming answers.',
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
      spokenAnswer: `To answer cleanly, start with a one-sentence definition contrasting the core mechanics—such as mutability, memory lifecycle, consistency model, or runtime overhead. Then give one concrete production trade-off from your work with ${topSkills} showing when you pick each option and what failure mode or bottleneck it avoids.`,
      keyBullets: [
        'Lead with a 1-sentence crisp definition / core contrast',
        'Highlight performance, memory, or consistency implications',
        'Close with a real production example choosing Option A vs B',
      ],
      coachingTips: [
        'Offline Vault Mode: Live Gemini stream was unavailable, so this local framework loaded instead. Click Retry Live above to stream a full answer.',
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
    spokenAnswer: `I would start by establishing a clear brute-force baseline to verify edge cases, then optimize time and space complexity using the appropriate data structure—such as a hash map, two pointers, or heap. Leveraging ${topSkills}, I validate null/empty inputs, boundary conditions, and invariant guarantees before writing the clean implementation.`,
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
      'Offline Vault Mode: Reconnect or click Retry Live to stream tailored answers from Gemini.',
    ],
    modelUsed: 'Local Offline Engine',
    deepThinking: false,
    source: 'offline',
  };
}
