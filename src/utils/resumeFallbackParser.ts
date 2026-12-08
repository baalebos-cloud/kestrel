import type { ResumeProfile, ResumeProject } from '../types.ts';
import {
  normalizeResumeProjects,
  normalizeStringList,
  safeTrimmedString,
} from './profileSanitizer.ts';

const TECH_DICTIONARY: Array<[RegExp, string]> = [
  [/\btypescript\b/i, 'TypeScript'],
  [/\bjavascript\b/i, 'JavaScript'],
  [/\breact(?:\.js)?\b/i, 'React'],
  [/\bnext\.?js\b/i, 'Next.js'],
  [/\bnode\.?js\b/i, 'Node.js'],
  [/\bexpress(?:\.js)?\b/i, 'Express'],
  [/\bpython\b/i, 'Python'],
  [/\bfastapi\b/i, 'FastAPI'],
  [/\bdjango\b/i, 'Django'],
  [/\bflask\b/i, 'Flask'],
  [/\bgolang\b|\bgo\b(?=\s*[,/|•\n]|\s+programming)/i, 'Go'],
  [/\brust\b/i, 'Rust'],
  [/\bjava\b(?!script)/i, 'Java'],
  [/\bspring\s*boot\b/i, 'Spring Boot'],
  [/\bc\+\+/i, 'C++'],
  [/\bc#/i, 'C#'],
  [/\b\.net\b/i, '.NET'],
  [/\bsql\b/i, 'SQL'],
  [/\bpostgres(?:ql)?\b/i, 'PostgreSQL'],
  [/\bmysql\b/i, 'MySQL'],
  [/\bmongodb\b/i, 'MongoDB'],
  [/\bredis\b/i, 'Redis'],
  [/\bkafka\b/i, 'Kafka'],
  [/\bgraphql\b/i, 'GraphQL'],
  [/\brest\s*apis?\b/i, 'REST APIs'],
  [/\bdocker\b/i, 'Docker'],
  [/\bkubernetes\b|\bk8s\b/i, 'Kubernetes'],
  [/\bterraform\b/i, 'Terraform'],
  [/\baws\b|amazon web services/i, 'AWS'],
  [/\bgcp\b|google cloud/i, 'GCP'],
  [/\bazure\b/i, 'Azure'],
  [/\bfirebase\b/i, 'Firebase'],
  [/\bfirestore\b/i, 'Firestore'],
  [/\btailwind(?:\s*css)?\b/i, 'Tailwind CSS'],
  [/\bgit\b(?!hub|lab)/i, 'Git'],
  [/\bci\/cd\b/i, 'CI/CD'],
  [/\bgithub actions\b/i, 'GitHub Actions'],
  [/\blinux\b/i, 'Linux'],
  [/\bpytorch\b/i, 'PyTorch'],
  [/\btensorflow\b/i, 'TensorFlow'],
  [/\bscikit-learn\b/i, 'scikit-learn'],
  [/\bllm(?:s)?\b/i, 'LLMs'],
  [/\brag\b/i, 'RAG'],
  [/\bmicroservices\b/i, 'Microservices'],
  [/\bdistributed systems\b/i, 'Distributed Systems'],
  [/\bhtml5?\b/i, 'HTML'],
  [/\bcss3?\b/i, 'CSS'],
  [/\bvite\b/i, 'Vite'],
  [/\bprisma\b/i, 'Prisma'],
  [/\bdrizzle\b/i, 'Drizzle'],
  [/\bsupabase\b/i, 'Supabase'],
  [/\bcloudflare\b/i, 'Cloudflare'],
  [/\bvercel\b/i, 'Vercel'],
  [/\bnginx\b/i, 'Nginx'],
];

const SECTION_HEADER_RE =
  /^(resume|curriculum vitae|cv|summary|profile|about|objective|experience|work experience|professional experience|employment|projects|key projects|education|skills|technical skills|core competencies|certifications|awards|contact|publications)\b[:\s]*$/i;

const ROLE_KEYWORD_RE =
  /\b(engineer|developer|architect|scientist|analyst|manager|lead|consultant|programmer|designer|sre|devops|full[- ]?stack|front[- ]?end|back[- ]?end|software|ai|ml|machine learning|data|cloud|platform|mobile|ios|android|security)\b/i;

function isLikelyNameLine(line: string): boolean {
  const clean = line.replace(/[|•·]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length < 3 || clean.length > 52) return false;
  if (SECTION_HEADER_RE.test(clean)) return false;
  if (
    clean.includes('@') ||
    clean.includes('http') ||
    clean.includes('www.') ||
    clean.includes('github.com') ||
    clean.includes('linkedin.com') ||
    /\d{3,}/.test(clean)
  ) {
    return false;
  }
  const words = clean.split(/\s+/);
  if (words.length < 2 || words.length > 4) return false;
  if (ROLE_KEYWORD_RE.test(clean)) return false;
  return words.every((w) => /^[A-Za-z][A-Za-z.'-]*$/.test(w));
}

function extractTopRoleLine(lines: string[]): string {
  for (const rawLine of lines.slice(0, 10)) {
    const clean = rawLine
      .replace(/\S+@\S+/g, '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/\+?\d[\d\s().-]{6,}\d/g, '')
      .replace(/[|•·]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || clean.length < 4 || clean.length > 70) continue;
    if (SECTION_HEADER_RE.test(clean)) continue;
    if (ROLE_KEYWORD_RE.test(clean)) {
      return clean;
    }
  }
  return '';
}

function extractSkillsFromText(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (skill: string) => {
    const s = skill.trim();
    if (!s || s.length > 36) return;
    const key = s.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(s);
    }
  };

  // 1. Parse explicit Skills / Tech Stack lines
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const labelMatch = line.match(
      /^(?:technical\s+skills|core\s+skills|core\s+technologies|technologies|tech\s+stack|skills|tools\s*&\s*technologies|languages(?:\s*&\s*frameworks)?)\s*[:\-]\s*(.+)$/i
    );
    if (labelMatch?.[1]) {
      for (const item of normalizeStringList(labelMatch[1].replace(/[•|]/g, ','), 24)) {
        if (!item.includes(':') && item.split(/\s+/).length <= 4) push(item);
      }
      continue;
    }
    if (/^(?:technical\s+skills|core\s+skills|skills|technologies|tech\s+stack)\s*:?\s*$/i.test(line)) {
      for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
        const nextLine = lines[j].trim();
        if (!nextLine || SECTION_HEADER_RE.test(nextLine)) break;
        const stripped = nextLine.replace(/^[^:]{2,28}:\s*/, '');
        for (const item of normalizeStringList(stripped.replace(/[•|]/g, ','), 24)) {
          if (item.split(/\s+/).length <= 4) push(item);
        }
      }
    }
  }

  // 2. Scan for canonical tech keywords anywhere in the resume
  for (const [pattern, label] of TECH_DICTIONARY) {
    if (pattern.test(text)) {
      push(label);
    }
  }

  return found.slice(0, 20);
}

function extractSummaryFromText(
  text: string,
  resolvedRole: string,
  skills: string[],
  yearsExp: string
): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  for (let i = 0; i < lines.length; i++) {
    if (
      /^(?:professional\s+summary|executive\s+summary|summary|profile|about(?:\s+me)?|objective)\s*:?\s*$/i.test(
        lines[i]
      )
    ) {
      const collected: string[] = [];
      for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
        const l = lines[j];
        if (!l) {
          if (collected.length > 0) break;
          continue;
        }
        if (SECTION_HEADER_RE.test(l)) break;
        collected.push(l);
      }
      const joined = collected.join(' ').replace(/\s+/g, ' ').trim();
      if (joined.length >= 30) {
        return joined.slice(0, 420);
      }
    }
    const inlineSummary = lines[i].match(
      /^(?:professional\s+summary|summary|profile|about)\s*[:\-]\s*(.{25,})$/i
    );
    if (inlineSummary?.[1]) {
      return inlineSummary[1].trim().slice(0, 420);
    }
  }

  // Fallback synthesized 2-sentence factual summary from extracted signals
  const rolePhrase = resolvedRole || 'Software Engineer';
  const expPhrase = yearsExp ? ` with ${yearsExp} of experience` : '';
  const topSkills = skills.slice(0, 5).join(', ');
  if (topSkills) {
    return `${rolePhrase}${expPhrase} specializing in ${topSkills}. Proven background building, shipping, and scaling production systems highlighted in the uploaded resume.`;
  }
  const compactExcerpt = lines
    .filter((l) => l.length > 25 && !l.includes('@') && !l.includes('http'))
    .slice(0, 2)
    .join(' ')
    .slice(0, 280);
  return compactExcerpt;
}

function extractProjectsFromText(text: string, skillsPool: string[]): ResumeProject[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const projects: ResumeProject[] = [];
  let inProjectsOrExp = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (/^(?:projects|key projects|selected projects|featured projects)\s*:?\s*$/i.test(line)) {
      inProjectsOrExp = true;
      continue;
    }
    if (
      /^(?:experience|work experience|professional experience|employment)\s*:?\s*$/i.test(line)
    ) {
      inProjectsOrExp = true;
      continue;
    }
    if (inProjectsOrExp && /^(?:education|skills|technical skills|certifications)\s*:?\s*$/i.test(line)) {
      inProjectsOrExp = false;
      continue;
    }
    if (!inProjectsOrExp) continue;

    const cleanBullet = line.replace(/^[-•*]\s*/, '').trim();
    const colonSplit = cleanBullet.match(/^([A-Za-z0-9][A-Za-z0-9 ._+/\-&]{2,48})\s*[:\-–—]\s+(.{15,})$/);
    if (colonSplit) {
      const name = colonSplit[1].trim();
      const impact = colonSplit[2].trim().slice(0, 220);
      const matchedStack = skillsPool.filter((sk) =>
        new RegExp(`\\b${sk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(
          `${name} ${impact}`
        )
      );
      projects.push({
        name,
        impact,
        techStack: matchedStack.slice(0, 6),
      });
      if (projects.length >= 6) break;
    }
  }

  return normalizeResumeProjects(projects, 6);
}

/**
 * Deterministic fallback extractor used when LLM JSON output is partial or empty,
 * ensuring uploaded text/PDF resumes still populate name, role, skills, summary, and projects.
 */
export function extractResumeFieldsHeuristically(
  rawText: string,
  targetRoleHint?: string
): Partial<ResumeProfile> {
  const text = safeTrimmedString(rawText);
  if (!text) return {};

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let fullName = '';
  for (const line of lines.slice(0, 6)) {
    const candidate = line.split(/[|•·]/)[0]?.trim() || line;
    if (isLikelyNameLine(candidate)) {
      fullName = candidate;
      break;
    }
  }

  const detectedRole = extractTopRoleLine(lines);
  const hint = safeTrimmedString(targetRoleHint);
  const targetRole =
    (hint && hint.toLowerCase() !== 'software engineer' ? hint : '') ||
    detectedRole ||
    hint ||
    '';

  const yearsMatch = text.match(/(\d+\+?\s*(?:years?|yrs?)\s*(?:of\s+experience)?)/i);
  const yearsExperience = yearsMatch ? yearsMatch[1].trim() : '';

  const coreSkills = extractSkillsFromText(text);
  const summary = extractSummaryFromText(text, targetRole, coreSkills, yearsExperience);
  const projects = extractProjectsFromText(text, coreSkills);

  return {
    ...(fullName ? { fullName } : {}),
    ...(targetRole ? { targetRole } : {}),
    ...(yearsExperience ? { yearsExperience } : {}),
    ...(summary ? { summary } : {}),
    ...(coreSkills.length ? { coreSkills } : {}),
    ...(projects.length ? { projects } : {}),
    rawText: text,
  };
}

export function mergeWithHeuristicFallback(
  parsedProfile: ResumeProfile,
  sourceText: string,
  targetRoleHint?: string
): ResumeProfile {
  const heuristic = extractResumeFieldsHeuristically(sourceText, targetRoleHint);

  const isPlaceholderName =
    !parsedProfile.fullName || parsedProfile.fullName.toLowerCase() === 'candidate';
  const isPlaceholderRole =
    !parsedProfile.targetRole ||
    parsedProfile.targetRole.toLowerCase() === 'software engineer';

  return {
    ...parsedProfile,
    fullName:
      isPlaceholderName && heuristic.fullName
        ? heuristic.fullName
        : parsedProfile.fullName,
    targetRole:
      isPlaceholderRole && heuristic.targetRole
        ? heuristic.targetRole
        : parsedProfile.targetRole,
    yearsExperience: parsedProfile.yearsExperience || heuristic.yearsExperience || '',
    summary: parsedProfile.summary || heuristic.summary || '',
    coreSkills:
      parsedProfile.coreSkills.length > 0
        ? parsedProfile.coreSkills
        : heuristic.coreSkills || [],
    projects:
      parsedProfile.projects.length > 0
        ? parsedProfile.projects
        : heuristic.projects || [],
    rawText: parsedProfile.rawText || heuristic.rawText || sourceText,
  };
}
