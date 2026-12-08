import type {
  ConsultingBrief,
  JobDescriptionProfile,
  ResumeProfile,
  ResumeProject,
} from '../types.ts';

/**
 * Safely converts an unknown JSON/LLM field into a trimmed string.
 * Prevents runtime `x.trim is not a function` crashes when an LLM returns
 * numbers, arrays, or wrapper objects instead of strings.
 */
export function safeTrimmedString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  if (Array.isArray(value)) {
    const joined = value
      .map((item) => safeTrimmedString(item))
      .filter(Boolean)
      .join(', ');
    return joined || fallback;
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const candidate =
      rec.name ?? rec.title ?? rec.text ?? rec.label ?? rec.value ?? rec.summary ?? '';
    if (typeof candidate === 'string' || typeof candidate === 'number') {
      return String(candidate).trim() || fallback;
    }
  }
  return fallback;
}

/**
 * Normalizes LLM-produced skill/keyword/bullet lists (which may arrive as
 * strings, comma-separated strings, `{ name }`, `{ skills: [...] }`, or mixed arrays)
 * into clean, deduplicated non-empty strings.
 */
export function normalizeStringList(value: unknown, limit = 30): string[] {
  const results: string[] = [];
  const seen = new Set<string>();

  const pushItem = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      results.push(clean);
    }
  };

  const visit = (node: unknown) => {
    if (node == null) return;
    if (typeof node === 'string') {
      pushItem(node);
      return;
    }
    if (typeof node === 'number' || typeof node === 'boolean') {
      pushItem(String(node));
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      if (Array.isArray(rec.skills)) visit(rec.skills);
      else if (Array.isArray(rec.items)) visit(rec.items);
      else if (Array.isArray(rec.technologies)) visit(rec.technologies);
      else {
        const label = safeTrimmedString(
          rec.name ?? rec.skill ?? rec.title ?? rec.label ?? rec.text ?? rec.value
        );
        if (label) pushItem(label);
      }
    }
  };

  if (typeof value === 'string') {
    for (const part of value.split(/[,;\n]+/)) {
      pushItem(part);
    }
  } else {
    visit(value);
  }

  return results.slice(0, limit);
}

export function normalizeResumeProjects(value: unknown, limit = 12): ResumeProject[] {
  if (!Array.isArray(value)) return [];
  const out: ResumeProject[] = [];

  for (const item of value) {
    if (typeof item === 'string') {
      const name = item.trim();
      if (name) out.push({ name, impact: '', techStack: [] });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = safeTrimmedString(rec.name ?? rec.title ?? rec.project ?? rec.company);
    if (!name) continue;
    const impact = safeTrimmedString(rec.impact ?? rec.description ?? rec.summary);
    const techStack = normalizeStringList(
      rec.techStack ?? rec.technologies ?? rec.skills ?? rec.stack,
      12
    );
    out.push({ name, impact, techStack });
    if (out.length >= limit) break;
  }

  return out;
}

export function sanitizeResumeProfile(
  raw: unknown,
  fallback?: Partial<ResumeProfile> | null
): ResumeProfile {
  let root = Array.isArray(raw) ? raw[0] : raw;
  let rec = (root && typeof root === 'object' ? root : {}) as Record<string, unknown>;

  for (const wrapperKey of ['profile', 'resume', 'candidate', 'data', 'result']) {
    const inner = rec[wrapperKey];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      rec = { ...rec, ...(inner as Record<string, unknown>) };
      break;
    }
  }
  const basics =
    rec.basics && typeof rec.basics === 'object' && !Array.isArray(rec.basics)
      ? (rec.basics as Record<string, unknown>)
      : undefined;

  const extractedText = safeTrimmedString(
    rec.extractedText ?? rec.extracted_text ?? rec.rawText ?? rec.raw_text
  );
  const fallbackRaw = safeTrimmedString(fallback?.rawText);
  const rawText =
    extractedText.length > 20 ? extractedText : fallbackRaw || extractedText;

  const rawSkills =
    rec.coreSkills ??
    rec.core_skills ??
    rec.skills ??
    rec.technologies ??
    rec.techStack ??
    rec.tech_stack;

  const rawProjects =
    rec.projects ?? rec.keyProjects ?? rec.key_projects ?? rec.work;

  return {
    id: safeTrimmedString(rec.id, safeTrimmedString(fallback?.id, `resume-${Date.now()}`)),
    fullName: safeTrimmedString(
      rec.fullName ??
        rec.full_name ??
        rec.candidateName ??
        rec.candidate_name ??
        rec.name ??
        basics?.name,
      safeTrimmedString(fallback?.fullName, 'Candidate')
    ),
    targetRole: safeTrimmedString(
      rec.targetRole ??
        rec.target_role ??
        rec.role ??
        rec.title ??
        rec.headline ??
        rec.jobTitle ??
        rec.job_title ??
        basics?.label,
      safeTrimmedString(fallback?.targetRole, 'Software Engineer')
    ),
    yearsExperience: safeTrimmedString(
      rec.yearsExperience ??
        rec.years_experience ??
        rec.yearsOfExperience ??
        rec.experience,
      safeTrimmedString(fallback?.yearsExperience)
    ),
    rawText,
    summary: safeTrimmedString(
      rec.summary ??
        rec.professionalSummary ??
        rec.professional_summary ??
        rec.pitch ??
        rec.bio ??
        rec.overview ??
        basics?.summary,
      safeTrimmedString(fallback?.summary)
    ),
    coreSkills:
      rawSkills !== undefined
        ? normalizeStringList(rawSkills, 24)
        : normalizeStringList(fallback?.coreSkills, 24),
    projects:
      rawProjects !== undefined
        ? normalizeResumeProjects(rawProjects, 36)
        : normalizeResumeProjects(fallback?.projects, 36),
    githubUrl:
      safeTrimmedString(
        rec.githubUrl ?? rec.github_url,
        safeTrimmedString(fallback?.githubUrl)
      ) || undefined,
    portfolioUrl:
      safeTrimmedString(
        rec.portfolioUrl ?? rec.portfolio_url,
        safeTrimmedString(fallback?.portfolioUrl)
      ) || undefined,
    sourceLinks: Array.isArray(rec.sourceLinks)
      ? normalizeStringList(rec.sourceLinks, 12)
      : Array.isArray(fallback?.sourceLinks)
      ? normalizeStringList(fallback.sourceLinks, 12)
      : undefined,
    updatedAt:
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
        ? rec.updatedAt
        : Date.now(),
  };
}

export function sanitizeJobDescriptionProfile(
  raw: unknown,
  fallback?: Partial<JobDescriptionProfile> | null
): JobDescriptionProfile {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    id: safeTrimmedString(rec.id, safeTrimmedString(fallback?.id, `jd-${Date.now()}`)),
    jobTitle: safeTrimmedString(
      rec.jobTitle,
      safeTrimmedString(fallback?.jobTitle, 'Target Engineering Role')
    ),
    companyName: safeTrimmedString(rec.companyName, safeTrimmedString(fallback?.companyName)),
    sourceUrl: safeTrimmedString(rec.sourceUrl, safeTrimmedString(fallback?.sourceUrl)) || undefined,
    rawText: safeTrimmedString(
      rec.rawText ?? rec.extractedText,
      safeTrimmedString(fallback?.rawText)
    ),
    mustHaveSkills: normalizeStringList(rec.mustHaveSkills ?? fallback?.mustHaveSkills, 16),
    keyResponsibilities: normalizeStringList(
      rec.keyResponsibilities ?? fallback?.keyResponsibilities,
      6
    ),
    focusSummary: safeTrimmedString(rec.focusSummary, safeTrimmedString(fallback?.focusSummary)),
    updatedAt:
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
        ? rec.updatedAt
        : Date.now(),
  };
}

export function sanitizeConsultingBrief(
  raw: unknown,
  fallback?: Partial<ConsultingBrief> | null
): ConsultingBrief {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    id: safeTrimmedString(rec.id, safeTrimmedString(fallback?.id, `brief-${Date.now()}`)),
    clientTopic: safeTrimmedString(
      rec.clientTopic,
      safeTrimmedString(fallback?.clientTopic, 'Technical Consulting Call')
    ),
    targetCompanies: safeTrimmedString(
      rec.targetCompanies,
      safeTrimmedString(fallback?.targetCompanies)
    ),
    hourlyRate: safeTrimmedString(rec.hourlyRate, safeTrimmedString(fallback?.hourlyRate)),
    rawBrief: safeTrimmedString(rec.rawBrief, safeTrimmedString(fallback?.rawBrief)),
    advisorSummary: safeTrimmedString(
      rec.advisorSummary,
      safeTrimmedString(fallback?.advisorSummary)
    ),
    prepTalkingPoints: normalizeStringList(
      rec.prepTalkingPoints ?? fallback?.prepTalkingPoints,
      6
    ),
    recommendedRateRange: safeTrimmedString(
      rec.recommendedRateRange,
      safeTrimmedString(fallback?.recommendedRateRange)
    ),
    replyDraft: safeTrimmedString(rec.replyDraft, safeTrimmedString(fallback?.replyDraft)),
    updatedAt:
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
        ? rec.updatedAt
        : Date.now(),
  };
}
