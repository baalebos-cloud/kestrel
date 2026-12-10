import {
  normalizeResumeProjects,
  normalizeStringList,
  safeTrimmedString,
} from '../../src/utils/profileSanitizer.ts';

export interface ResumePayload {
  fullName?: string;
  targetRole?: string;
  summary?: string;
  coreSkills?: string[];
  projects?: Array<{ name: string; impact: string; techStack?: string[] }>;
  rawText?: string;
  githubUrl?: string;
  portfolioUrl?: string;
}

export function buildResumeContextBlock(
  resume?: ResumePayload | null,
  options: { compact?: boolean } = {}
): string {
  if (!resume) {
    return 'No candidate resume uploaded yet. Provide crisp, senior-level conceptual engineering examples without inventing fake employers or project names.';
  }
  const compact = Boolean(options.compact);
  const safeProjects = normalizeResumeProjects(resume.projects, compact ? 8 : 12);
  const safeSkills = normalizeStringList(resume.coreSkills, compact ? 18 : 24);
  const safeSummary = safeTrimmedString(resume.summary);
  const safeRawText = safeTrimmedString(resume.rawText);
  const projectLines = safeProjects
    .map(
      (p) =>
        `- ${p.name}: ${p.impact}${p.techStack.length ? ` [${p.techStack.join(', ')}]` : ''}`
    )
    .join('\n');

  const hasStructured =
    Boolean(safeSummary) ||
    safeSkills.length >= 3 ||
    safeProjects.length > 0;

  return [
    `Candidate: ${safeTrimmedString(resume.fullName) || 'Candidate'}`,
    `Target Role: ${safeTrimmedString(resume.targetRole) || 'Software Engineer'}`,
    resume.githubUrl ? `GitHub: ${safeTrimmedString(resume.githubUrl)}` : '',
    resume.portfolioUrl ? `Portfolio: ${safeTrimmedString(resume.portfolioUrl)}` : '',
    safeSummary ? `Summary: ${safeSummary}` : '',
    safeSkills.length ? `Core Skills: ${safeSkills.join(', ')}` : '',
    projectLines ? `Key Projects & Repositories:\n${projectLines}` : '',
    safeRawText
      ? `Resume & Portfolio Excerpt:\n${safeRawText.slice(
          0,
          compact ? (hasStructured ? 900 : 1800) : 5000
        )}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}
