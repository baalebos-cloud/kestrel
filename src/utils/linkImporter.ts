import type { ResumeProfile, ResumeProject } from '../types';

export interface ImportedLinkData {
  fullName?: string;
  targetRole?: string;
  yearsExperience?: string;
  summary?: string;
  coreSkills: string[];
  projects: ResumeProject[];
  highlightsText: string;
}

export interface ImportedSourceStatus {
  url: string;
  kind: 'github_profile' | 'github_repo' | 'portfolio' | 'webpage';
  status: 'ok' | 'partial' | 'failed';
  detail: string;
}

const CONTEXT_START = '--- GitHub & Portfolio Context ---';
const CONTEXT_END = '--- End GitHub & Portfolio Context ---';

const GITHUB_RESERVED_ROOTS = new Set([
  'about',
  'blog',
  'collections',
  'contact',
  'customer-stories',
  'enterprise',
  'events',
  'explore',
  'features',
  'issues',
  'join',
  'login',
  'marketplace',
  'new',
  'notifications',
  'orgs',
  'pricing',
  'pulls',
  'search',
  'security',
  'settings',
  'signup',
  'sponsors',
  'team',
  'topics',
  'trending',
]);

export function normalizeUrlInput(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^[<(]+/, '')
    .replace(/[>),.;]+$/, '')
    .trim();
  if (!cleaned || /\s/.test(cleaned)) return null;

  const candidate = /^https?:\/\//i.test(cleaned)
    ? cleaned
    : /^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(cleaned)
    ? `https://${cleaned}`
    : null;

  if (!candidate) return null;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href.replace(/\/$/, '');
  } catch {
    return null;
  }
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) {
    return false;
  }
  const octets = parts.map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return true;

  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isSafePublicUrl(rawUrl: string): boolean {
  const normalized = normalizeUrlInput(rawUrl);
  if (!normalized) return false;

  try {
    const url = new URL(normalized);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;

    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || !host.includes('.')) {
      // Reject bare single-word hostnames such as localhost or internal hosts
      return false;
    }
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.arpa')
    ) {
      return false;
    }
    if (isPrivateIpv4(host)) return false;
    if (
      host === '::1' ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function parseUrlList(input: string): string[] {
  if (!input.trim()) return [];
  const tokens = input
    .split(/[\n,\s]+/)
    .map((t) => normalizeUrlInput(t))
    .filter((u): u is string => Boolean(u && isSafePublicUrl(u)));
  return Array.from(new Set(tokens));
}

export function parseGitHubUrl(
  rawUrl: string
): { kind: 'user'; owner: string } | { kind: 'repo'; owner: string; repo: string } | null {
  const normalized = normalizeUrlInput(rawUrl);
  if (!normalized) return null;

  try {
    const url = new URL(normalized);
    const host = url.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') {
      return null;
    }
    const segments = url.pathname
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length === 0) return null;

    const owner = segments[0];
    if (!owner || GITHUB_RESERVED_ROOTS.has(owner.toLowerCase())) {
      return null;
    }

    if (segments.length === 1) {
      return { kind: 'user', owner };
    }

    const repo = segments[1].replace(/\.git$/i, '');
    if (!repo) return { kind: 'user', owner };
    return { kind: 'repo', owner, repo };
  } catch {
    return null;
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x27;/gi, "'");
}

export function extractReadableHtmlText(html: string, maxChars = 12000): string {
  if (!html) return '';

  const metaParts: string[] = [];
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]) {
    metaParts.push(`Page Title: ${decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim()}`);
  }

  const descMatch =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i);
  if (descMatch?.[1]) {
    metaParts.push(`Meta Description: ${decodeHtmlEntities(descMatch[1]).trim()}`);
  }

  const bodyOnly = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|br)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const cleanedBody = decodeHtmlEntities(bodyOnly)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();

  const combined = [...metaParts, cleanedBody].filter(Boolean).join('\n');
  return combined.slice(0, maxChars).trim();
}

export function stripImportedContextBlock(rawText: string): string {
  const regex = new RegExp(`\\n*${CONTEXT_START}[\\s\\S]*?${CONTEXT_END}\\n*`, 'g');
  return rawText.replace(regex, '\n\n').trim();
}

export function mergeProfileWithImportedLinks(
  existing: ResumeProfile | null,
  imported: ImportedLinkData,
  meta: {
    githubUrl?: string;
    portfolioUrl?: string;
    sourceLinks?: string[];
  }
): ResumeProfile {
  const baseRaw = stripImportedContextBlock(existing?.rawText || '');
  const highlights = imported.highlightsText.trim();
  const contextBlock = highlights
    ? `${CONTEXT_START}\n${highlights}\n${CONTEXT_END}`
    : '';

  const mergedRawText = [baseRaw, contextBlock].filter(Boolean).join('\n\n').slice(0, 15000);

  // Deduplicate skills case-insensitively while preserving order
  const skillMap = new Map<string, string>();
  for (const s of [...(existing?.coreSkills || []), ...(imported.coreSkills || [])]) {
    const clean = s.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!skillMap.has(key)) {
      skillMap.set(key, clean);
    }
  }

  // Deduplicate projects by normalized lowercase name, preferring richer entries
  const projectMap = new Map<string, ResumeProject>();
  for (const p of existing?.projects || []) {
    const name = p.name?.trim();
    if (!name) continue;
    projectMap.set(name.toLowerCase(), {
      name,
      impact: p.impact?.trim() || '',
      techStack: Array.isArray(p.techStack) ? p.techStack : [],
    });
  }
  for (const p of imported.projects || []) {
    const name = p.name?.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const prev = projectMap.get(key);
    if (!prev) {
      projectMap.set(key, {
        name,
        impact: p.impact?.trim() || '',
        techStack: Array.isArray(p.techStack) ? p.techStack : [],
      });
    } else {
      projectMap.set(key, {
        name: prev.name,
        impact: prev.impact || p.impact?.trim() || '',
        techStack: Array.from(
          new Set([...(prev.techStack || []), ...(Array.isArray(p.techStack) ? p.techStack : [])])
        ),
      });
    }
  }

  const existingName = existing?.fullName?.trim();
  const resolvedName =
    existingName && existingName.toLowerCase() !== 'candidate'
      ? existingName
      : imported.fullName?.trim() || existingName || 'Candidate';

  const existingRole = existing?.targetRole?.trim();
  const resolvedRole =
    existingRole && existingRole.toLowerCase() !== 'software engineer'
      ? existingRole
      : imported.targetRole?.trim() || existingRole || 'Software Engineer';

  const resolvedSummary = existing?.summary?.trim()
    ? existing.summary.trim()
    : imported.summary?.trim() || '';

  return {
    id: existing?.id || `resume-${Date.now()}`,
    fullName: resolvedName,
    targetRole: resolvedRole,
    yearsExperience: existing?.yearsExperience?.trim() || imported.yearsExperience?.trim() || '',
    rawText: mergedRawText,
    summary: resolvedSummary,
    coreSkills: Array.from(skillMap.values()).slice(0, 24),
    projects: Array.from(projectMap.values()).slice(0, 12),
    githubUrl: meta.githubUrl ?? existing?.githubUrl,
    portfolioUrl: meta.portfolioUrl ?? existing?.portfolioUrl,
    sourceLinks: meta.sourceLinks ?? existing?.sourceLinks,
    updatedAt: Date.now(),
  };
}
