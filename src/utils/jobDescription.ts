import type { JobDescriptionProfile, ResumeProfile } from '../types.ts';

export function buildJobDescriptionContextBlock(
  jd?: Partial<JobDescriptionProfile> | null,
  options: { compact?: boolean } = {}
): string {
  if (!jd) return '';
  const parts: string[] = [];
  const compact = Boolean(options.compact);

  if (jd.jobTitle?.trim()) {
    parts.push(`Target Role: ${jd.jobTitle.trim()}`);
  }
  if (jd.companyName?.trim()) {
    parts.push(`Target Company: ${jd.companyName.trim()}`);
  }
  if (!compact && jd.sourceUrl?.trim()) {
    parts.push(`Posting URL: ${jd.sourceUrl.trim()}`);
  }
  const hasStructured =
    (Array.isArray(jd.mustHaveSkills) && jd.mustHaveSkills.length > 0) ||
    (Array.isArray(jd.keyResponsibilities) && jd.keyResponsibilities.length > 0);
  if (Array.isArray(jd.mustHaveSkills) && jd.mustHaveSkills.length > 0) {
    parts.push(
      `Must-Have Skills & Stack: ${jd.mustHaveSkills.slice(0, compact ? 10 : 14).join(', ')}`
    );
  }
  if (Array.isArray(jd.keyResponsibilities) && jd.keyResponsibilities.length > 0) {
    parts.push(
      `Key Role Responsibilities:\n${jd.keyResponsibilities
        .slice(0, compact ? 3 : 6)
        .map((r) => `- ${r}`)
        .join('\n')}`
    );
  }
  if (jd.focusSummary?.trim()) {
    parts.push(`Interview Tailoring Focus: ${jd.focusSummary.trim()}`);
  }
  if (jd.rawText?.trim() && (!compact || !hasStructured)) {
    parts.push(
      `Job Description Excerpt:\n${jd.rawText.trim().slice(0, compact ? 900 : 2600)}`
    );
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
  const requirements = Array.from(
    new Set((jd?.mustHaveSkills || []).map((s) => s.trim()).filter(Boolean))
  );
  if (requirements.length === 0 || !resume) {
    return {
      matchedSkills: [],
      gapSkills: requirements,
      overlapPercent: 0,
    };
  }

  const corpusParts = [
    ...(resume.coreSkills || []),
    resume.summary || '',
    resume.rawText || '',
    ...(resume.projects || []).flatMap((p) => [p.name, p.impact, ...(p.techStack || [])]),
  ];
  const normalizedCorpus = corpusParts.join(' \n ').toLowerCase();
  const exactSkillSet = new Set(
    (resume.coreSkills || []).map((s) => s.trim().toLowerCase()).filter(Boolean)
  );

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
