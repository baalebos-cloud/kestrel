export type EngagementType = 'interview' | 'consulting';

export type InterviewMode = 'auto' | 'technical' | 'behavioral' | 'system_design' | 'advisory';

export type QuestionCategory = 'technical' | 'behavioral' | 'system_design' | 'advisory';

export type DatasetEntryType = 'qa' | 'star';

export interface ResumeProject {
  name: string;
  impact: string;
  techStack: string[];
}

export interface ResumeProfile {
  id: string;
  fullName: string;
  targetRole: string;
  yearsExperience: string;
  rawText: string;
  summary: string;
  coreSkills: string[];
  projects: ResumeProject[];
  githubUrl?: string;
  portfolioUrl?: string;
  sourceLinks?: string[];
  updatedAt: number;
}

export interface ConsultingBrief {
  id: string;
  clientTopic: string;
  targetCompanies: string;
  hourlyRate: string;
  rawBrief: string;
  advisorSummary: string;
  prepTalkingPoints: string[];
  recommendedRateRange: string;
  replyDraft: string;
  updatedAt: number;
}

export interface JobDescriptionProfile {
  id: string;
  jobTitle: string;
  companyName: string;
  rawText: string;
  sourceUrl?: string;
  mustHaveSkills: string[];
  keyResponsibilities: string[];
  focusSummary: string;
  updatedAt: number;
}

export interface PersonalDatasetEntry {
  id: string;
  entryType: DatasetEntryType;
  category: QuestionCategory;
  title: string;
  question: string;
  answer: string;
  situation: string;
  task: string;
  action: string;
  result: string;
  companyOrProject: string;
  pinnedFacts: string[];
  tags: string[];
  triggerPrompts: string[];
  priorityWeight: number;
  embedding?: number[];
  embeddingModel?: string;
  lexicalTokens?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface DatasetCitation {
  entryId: string;
  title: string;
  entryType: DatasetEntryType;
  score: number;
  matchedTerms: string[];
}

export interface RubricAuditResult {
  status: 'pending' | 'complete' | 'unavailable';
  modelUsed: string;
  auditedAt: number;
  groundingAdherence: number; // 0 to 3
  groundingPassed: boolean;
  questionDirectness: number; // 0 to 3
  rigorDepth: number; // 0 to 3
  teleprompterFit: number; // 0 to 3
  datasetUtilizationRate: number; // 0 to 100
  overallScore: number; // 0 to 3
  auditNotes: string[];
  needsReground: boolean;
}

export interface DiagramNode {
  id: string;
  label: string;
  tier: 'client' | 'edge' | 'service' | 'data' | 'async';
  detail?: string;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
}

export interface ArchitectureDiagram {
  title: string;
  nodes: DiagramNode[];
  edges: DiagramEdge[];
}

export interface CodeSnippet {
  language: string;
  code: string;
  complexity?: string;
}

export interface StarBreakdown {
  situation: string;
  task: string;
  action: string;
  result: string;
}

export interface CoachingAnswer {
  id: string;
  timestamp: number;
  question: string;
  category: QuestionCategory;
  spokenAnswer: string;
  keyBullets: string[];
  codeSnippet?: CodeSnippet;
  starBreakdown?: StarBreakdown;
  architectureDiagram?: ArchitectureDiagram;
  coachingTips: string[];
  citations?: DatasetCitation[];
  rubricAudit?: RubricAuditResult;
  modelUsed: string;
  deepThinking: boolean;
  source: 'live' | 'offline';
  firstTokenMs?: number;
  totalMs?: number;
}

export interface TranscriptEntry {
  id: string;
  timestamp: number;
  speaker: 'interviewer' | 'candidate';
  text: string;
  isFinal: boolean;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: number;
  modelUsed?: string;
  deepThinking?: boolean;
}

export interface SavedSession {
  id: string;
  title: string;
  company: string;
  role: string;
  createdAt: number;
  updatedAt: number;
  transcript: TranscriptEntry[];
  answers: CoachingAnswer[];
  notes: string;
}

export interface OverlaySettings {
  stealthOverlayActive: boolean;
  panicHidden: boolean;
  opacity: number; // 0.35 to 0.96
  fontSize: number; // 14 to 22
  compactHeader: boolean;
  autoDetectQuestions: boolean;
  deepThinkingDefault: boolean;
  engagementType: EngagementType;
  toggleShortcut: string;
  cloakWorkspaceOnHide: boolean;
}

export interface AuthUserSummary {
  uid: string;
  email: string;
  displayName: string;
  photoUrl: string;
  emailVerified: boolean;
}
