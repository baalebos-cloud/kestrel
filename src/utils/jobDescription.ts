import type { JobDescriptionProfile, ResumeProfile } from '../types.ts';
import {
  normalizeResumeProjects,
  normalizeStringList,
  safeTrimmedString,
} from './profileSanitizer.ts';

export function buildJobDescriptionContextBlock(
  jd?: Partial<JobDescriptionProfile> | null,
  options: { compact?: boolean } = {}
): string {
  if (!jd) return '';
  const parts: string[] = [];
  const compact = Boolean(options.compact);

  const jobTitle = safeTrimmedString(jd.jobTitle);
  const companyName = safeTrimmedString(jd.companyName);
  const sourceUrl = safeTrimmedString(jd.sourceUrl);
  const mustHaveSkills = normalizeStringList(jd.mustHaveSkills, compact ? 10 : 14);
  const keyResponsibilities = normalizeStringList(jd.keyResponsibilities, compact ? 3 : 6);
  const focusSummary = safeTrimmedString(jd.focusSummary);
  const rawText = safeTrimmedString(jd.rawText);

  if (jobTitle) {
    parts.push(`Target Role: ${jobTitle}`);
  }
  if (companyName) {
    parts.push(`Target Company: ${companyName}`);
  }
  if (!compact && sourceUrl) {
    parts.push(`Posting URL: ${sourceUrl}`);
  }
  const hasStructured = mustHaveSkills.length > 0 || keyResponsibilities.length > 0;
  if (mustHaveSkills.length > 0) {
    parts.push(`Must-Have Skills & Stack: ${mustHaveSkills.join(', ')}`);
  }
  if (keyResponsibilities.length > 0) {
    parts.push(
      `Key Role Responsibilities:\n${keyResponsibilities.map((r) => `- ${r}`).join('\n')}`
    );
  }
  if (focusSummary) {
    parts.push(`Interview Tailoring Focus: ${focusSummary}`);
  }
  if (rawText && (!compact || !hasStructured)) {
    parts.push(`Job Description Excerpt:\n${rawText.slice(0, compact ? 900 : 2600)}`);
  }

  if (parts.length === 0) return '';
  parts.push(
    'Tailoring Rule: Align technical examples, terminology, and STAR impact with this job description while staying 100% truthful to the candidate resume and imported links.'
  );
  return parts.join('\n');
}

export function computeResumeJobOverlap(
  resume?: Partial<ResumeProfile> | null,
  jd?: Partial<JobDescriptionProfile> | null
): {
  matchedSkills: string[];
  gapSkills: string[];
  overlapPercent: number;
} {
  const requirements = normalizeStringList(jd?.mustHaveSkills, 24);
  if (requirements.length === 0 || !resume) {
    return {
      matchedSkills: [],
      gapSkills: requirements,
      overlapPercent: 0,
    };
  }

  const safeSkills = normalizeStringList(resume.coreSkills, 32);
  const safeProjects = normalizeResumeProjects(resume.projects, 12);
  const corpusParts = [
    ...safeSkills,
    safeTrimmedString(resume.summary),
    safeTrimmedString(resume.rawText),
    ...safeProjects.flatMap((p) => [p.name, p.impact, ...p.techStack]),
  ];
  const normalizedCorpus = corpusParts.join(' \n ').toLowerCase();
  const exactSkillSet = new Set(safeSkills.map((s) => s.toLowerCase()));

  const matchedSkills: string[] = [];
  const gapSkills: string[] = [];

  for (const req of requirements) {
    const lowerReq = req.toLowerCase();
    const tokens = lowerReq
      .split(/[\s/,+]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);
    const isMatched =
      exactSkillSet.has(lowerReq) ||
      normalizedCorpus.includes(lowerReq) ||
      (tokens.length > 1 && tokens.every((tok) => normalizedCorpus.includes(tok)));

    if (isMatched) {
      matchedSkills.push(req);
    } else {
      gapSkills.push(req);
    }
  }

  const overlapPercent = Math.round((matchedSkills.length / requirements.length) * 100);
  return { matchedSkills, gapSkills, overlapPercent };
}
