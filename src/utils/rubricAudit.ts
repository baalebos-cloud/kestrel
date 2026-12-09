import type {
  DatasetCitation,
  PersonalDatasetEntry,
  QuestionCategory,
  RubricAuditResult,
} from '../types.ts';
import { tokenizeLexical } from './personalDataset.ts';

export function computeDeterministicUtilization(
  spokenAnswer: string,
  matchedEntries: PersonalDatasetEntry[]
): number {
  if (!matchedEntries || matchedEntries.length === 0) return 100;
  const answerLower = spokenAnswer.toLowerCase();
  const answerTokens = new Set(tokenizeLexical(spokenAnswer, 120));

  let totalChecks = 0;
  let hits = 0;

  for (const entry of matchedEntries.slice(0, 3)) {
    // Check pinned facts / key numbers
    for (const fact of entry.pinnedFacts.slice(0, 4)) {
      totalChecks++;
      const factTokens = tokenizeLexical(fact, 8);
      if (factTokens.length > 0) {
        const matched = factTokens.filter((t) => answerTokens.has(t) || answerLower.includes(t));
        if (matched.length / factTokens.length >= 0.5) {
          hits++;
        }
      }
    }
    // Check company/project name
    if (entry.companyOrProject.trim()) {
      totalChecks++;
      const projTokens = tokenizeLexical(entry.companyOrProject, 4);
      if (projTokens.some((t) => answerLower.includes(t))) {
        hits++;
      }
    }
    // Fallback check against title/tags if no pinned facts exist
    if (entry.pinnedFacts.length === 0 && entry.tags.length > 0) {
      totalChecks++;
      const tagHit = entry.tags.some((tag) => answerLower.includes(tag.toLowerCase()));
      if (tagHit) hits++;
    }
  }

  if (totalChecks === 0) return 100;
  return Math.round((hits / totalChecks) * 100);
}

export const RUBRIC_QUESTIONS = {
  grounding_passed: {
    type: 'noul' as const,
    instructions:
      'Does `spokenAnswer` stay faithful to `candidateGroundTruth` (candidate profile + retrieved dataset entries) without inventing unstated job titles, unstated employers, fake project titles, or contradictory metrics?',
    criteria: {
      true_description:
        'All claimed job titles, employers, personal projects, and metrics match `candidateGroundTruth`, or the answer stays purely conceptual without fabricating personal history.',
      false_description:
        'Invents employers, contradicts the candidate Target Role, fabricates project names/numbers, or blends unrelated sample companies not in `candidateGroundTruth`.',
    },
  },
  grounding_score: {
    type: 'score' as const,
    instructions:
      'Rate how accurately and concretely `spokenAnswer` leverages `candidateGroundTruth` (personal Q&A, STAR stories, and resume context).',
    criteria: [
      '0: Fabricates unverified details or ignores directly relevant personal facts.',
      '1: Generic textbook response that misses available personal examples.',
      '2: Grounded and accurate, cites general skills/context without full metric specificity.',
      '3: Tightly grounded in specific personal stories, projects, and verified metrics.',
    ],
  },
  question_directness: {
    type: 'score' as const,
    instructions:
      'Rate how directly the opening sentences of `spokenAnswer` address `question` without filler or dodging.',
    criteria: [
      '0: Off-topic or evades the core question.',
      '1: Partially addresses the prompt after lengthy generic preamble.',
      '2: Clear answer to the prompt, minor framing fluff.',
      '3: Crisp, direct answer in the very first sentence that resolves the exact prompt.',
    ],
  },
  rigor_depth: {
    type: 'score' as const,
    instructions:
      'Rate technical or behavioral rigor in `spokenAnswer` given `category` (STAR Result+Action for behavioral; complexity/edge cases/trade-offs for technical or system design).',
    criteria: [
      '0: Superficial buzzwords with no mechanism, STAR action, or trade-off.',
      '1: Basic overview lacking concrete engineering or STAR specifics.',
      '2: Solid engineering or STAR detail with clear reasoning.',
      '3: Senior-caliber depth citing exact mechanisms, constraints, edge cases, or measurable outcomes.',
    ],
  },
  teleprompter_fit: {
    type: 'score' as const,
    instructions:
      'Rate how ready `spokenAnswer` is to read aloud verbatim on a live interview teleprompter (~75-135 words, first-person natural speech, no bullet formatting or robotic boilerplate).',
    criteria: [
      '0: Robotic list/markdown format or unnatural essay tone unsuitable for speech.',
      '1: Overly dense or stiff wording that sounds scripted when spoken.',
      '2: Natural spoken prose, slightly long or dense in places.',
      '3: Conversational, confident first-person cadence ready to speak verbatim immediately.',
    ],
  },
};

export interface RubricCandidateProfileContext {
  fullName?: string;
  targetRole?: string;
  coreSkills?: string[];
  projectNames?: string[];
}

export function buildRubricAuditInput(params: {
  question: string;
  category: QuestionCategory;
  spokenAnswer: string;
  resumeSummary?: string;
  candidateProfile?: RubricCandidateProfileContext;
  matchedEntries?: PersonalDatasetEntry[];
  citations?: DatasetCitation[];
}): Array<{ type: 'text'; text: string }> {
  const groundTruthEntries = (params.matchedEntries || []).slice(0, 4).map((e) => ({
    id: e.id,
    type: e.entryType,
    title: e.title,
    companyOrProject: e.companyOrProject,
    pinnedFacts: e.pinnedFacts,
    summary:
      e.entryType === 'star'
        ? {
            situation: e.situation,
            task: e.task,
            action: e.action,
            result: e.result,
          }
        : { question: e.question, answer: e.answer },
  }));

  return [
    {
      type: 'text',
      text:
        JSON.stringify({
          question: params.question,
          category: params.category,
          spokenAnswer: params.spokenAnswer,
        }) + '\n',
    },
    {
      type: 'text',
      text: JSON.stringify({
        candidateGroundTruth: {
          ...(params.candidateProfile ? { candidateProfile: params.candidateProfile } : {}),
          resumeSummary: params.resumeSummary || '',
          retrievedDatasetEntries: groundTruthEntries,
          citationsUsed: params.citations || [],
        },
      }),
    },
  ];
}

export interface RawDecisionAnswersMap {
  grounding_passed?: { type?: string; noul?: number; confidence?: number };
  grounding_score?: { type?: string; score?: number; confidence?: number };
  question_directness?: { type?: string; score?: number; confidence?: number };
  rigor_depth?: { type?: string; score?: number; confidence?: number };
  teleprompter_fit?: { type?: string; score?: number; confidence?: number };
}

export function buildRubricAuditResultFromDecisions(params: {
  answers: RawDecisionAnswersMap;
  spokenAnswer: string;
  matchedEntries?: PersonalDatasetEntry[];
  modelUsed?: string;
}): RubricAuditResult {
  const { answers, spokenAnswer, matchedEntries = [], modelUsed = 'gemini-decision-1' } = params;

  const round2 = (n: number) => Math.round(n * 100) / 100;

  const noulVal = answers.grounding_passed?.noul ?? 0.5;
  const groundingAdherence = round2(answers.grounding_score?.score ?? 1.5);
  const questionDirectness = round2(answers.question_directness?.score ?? 1.5);
  const rigorDepth = round2(answers.rigor_depth?.score ?? 1.5);
  const teleprompterFit = round2(answers.teleprompter_fit?.score ?? 1.5);

  const groundingPassed = noulVal >= 0.65 && groundingAdherence >= 1.5;
  const datasetUtilizationRate = computeDeterministicUtilization(spokenAnswer, matchedEntries);

  const overallScore = round2(
    (groundingAdherence + questionDirectness + rigorDepth + teleprompterFit) / 4
  );

  const auditNotes: string[] = [];
  if (!groundingPassed) {
    auditNotes.push('Low background grounding match — verify claims against your STAR/Q&A vault.');
  }
  if (matchedEntries.length > 0 && datasetUtilizationRate < 40) {
    auditNotes.push(
      `Only ${datasetUtilizationRate}% of pinned dataset facts surfaced; consider Re-grounding.`
    );
  }
  if (questionDirectness < 1.8) {
    auditNotes.push('Opening sentence could answer the prompt more directly.');
  }
  if (rigorDepth < 1.8) {
    auditNotes.push('Add sharper technical constraints or STAR result metrics.');
  }
  if (teleprompterFit < 1.8) {
    auditNotes.push('Trim phrasing slightly for smoother live spoken cadence.');
  }
  if (auditNotes.length === 0) {
    auditNotes.push(
      matchedEntries.length > 0
        ? `Grounded cleanly in ${matchedEntries.length} personal dataset ${
            matchedEntries.length === 1 ? 'entry' : 'entries'
          }.`
        : 'Passed calibrated accuracy and spoken readiness checks.'
    );
  }

  const needsReground =
    !groundingPassed ||
    (matchedEntries.length > 0 && datasetUtilizationRate < 35 && groundingAdherence < 1.8);

  return {
    status: 'complete',
    modelUsed,
    auditedAt: Date.now(),
    groundingAdherence,
    groundingPassed,
    questionDirectness,
    rigorDepth,
    teleprompterFit,
    datasetUtilizationRate,
    overallScore,
    auditNotes,
    needsReground,
  };
}
