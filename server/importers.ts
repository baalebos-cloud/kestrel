import { config } from './config.ts';
import {
  extractReadableHtmlText,
  isSafePublicUrl,
  type ImportedSourceStatus,
} from '../src/utils/linkImporter.ts';
import { readTextCapped, safeFetch, UnsafeUrlError } from './safeFetch.ts';

// GITHUB_TOKEN (optional, read-only public scope is enough) lifts the 60 req/h
// unauthenticated limit, which shared Cloud Run egress IPs exhaust quickly.
const githubToken = process.env.GITHUB_TOKEN?.trim();
const githubAuthHeader: Record<string, string> = githubToken
  ? { Authorization: `Bearer ${githubToken}` }
  : {};

export const GITHUB_FETCH_HEADERS = {
  'User-Agent': config.userAgent,
  ...githubAuthHeader,
  Accept: 'application/vnd.github+json',
};

// r.jina.ai renders JS-heavy pages server-side. It receives the user's URL, so
// it can be switched off with READER_PROXY_ENABLED=false for stricter privacy.
export const readerProxyEnabled = config.readerProxyEnabled;

export async function fetchReadableViaJina(url: string): Promise<string> {
  if (!readerProxyEnabled || !isSafePublicUrl(url)) return '';
  try {
    const res = await fetch(`https://r.jina.ai/${url}`, {
      headers: {
        'User-Agent': config.userAgent,
        Accept: 'text/plain, text/markdown;q=0.9',
        'X-Return-Format': 'markdown',
      },
      signal: AbortSignal.timeout(config.timeouts.readerFetchMs),
    });
    if (!res.ok) return '';
    const text = (await readTextCapped(res, 1024 * 1024))
      .replace(/\s+\n/g, '\n')
      .trim();
    return text.slice(0, 12000);
  } catch {
    return '';
  }
}

export async function fetchPublicHtmlText(
  url: string
): Promise<{ text: string; isSparse: boolean; viaReader?: boolean }> {
  let directError: Error | null = null;
  try {
    // safeFetch validates every redirect hop and every resolved IP (SSRF guard).
    const res = await safeFetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(config.timeouts.pageFetchMs),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = await readTextCapped(res, 2 * 1024 * 1024);
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const text = contentType.includes('text/plain')
      ? body.trim().slice(0, 10000)
      : extractReadableHtmlText(body, 10000);
    if (text.length >= 320) {
      return { text, isSparse: false };
    }
    // Sparse JS/SPA page — try headless markdown reader before returning partial text
    const readerText = await fetchReadableViaJina(url);
    if (readerText.length >= 160) {
      return { text: readerText, isSparse: false, viaReader: true };
    }
    return { text, isSparse: true };
  } catch (err) {
    directError = err instanceof Error ? err : new Error(String(err));
    // undici wraps connect-time errors; surface SSRF refusals without retrying via the reader.
    const cause = (err as { cause?: unknown })?.cause;
    if (err instanceof UnsafeUrlError || cause instanceof UnsafeUrlError) {
      throw new Error('URL points to a restricted or non-public host.');
    }
    const readerText = await fetchReadableViaJina(url);
    if (readerText.length >= 160) {
      return { text: readerText, isSparse: false, viaReader: true };
    }
    throw directError;
  }
}

export async function fetchGitHubUserContext(
  owner: string,
  originalUrl: string
): Promise<{
  text: string;
  fallbackName: string;
  fallbackSkills: string[];
  fallbackProjects: Array<{ name: string; impact: string; techStack: string[] }>;
  status: ImportedSourceStatus;
}> {
  type GhRepoRow = {
    name: string;
    description?: string | null;
    language?: string | null;
    stargazers_count?: number;
    topics?: string[];
    homepage?: string | null;
    fork?: boolean;
  };

  try {
    const [userRes, page1Res] = await Promise.all([
      fetch(`https://api.github.com/users/${encodeURIComponent(owner)}`, {
        headers: GITHUB_FETCH_HEADERS,
        signal: AbortSignal.timeout(config.timeouts.githubApiMs),
      }),
      fetch(
        `https://api.github.com/users/${encodeURIComponent(
          owner
        )}/repos?sort=updated&per_page=100&page=1&type=owner`,
        {
          headers: GITHUB_FETCH_HEADERS,
          signal: AbortSignal.timeout(config.timeouts.githubApiMs),
        }
      ),
    ]);

    if (userRes.status === 403 || page1Res.status === 403) {
      const htmlFallback = await fetchPublicHtmlText(originalUrl);
      return {
        text: `GitHub Profile (${originalUrl}):\n${htmlFallback.text}`,
        fallbackName: '',
        fallbackSkills: [],
        fallbackProjects: [],
        status: {
          url: originalUrl,
          kind: 'github_profile',
          status: htmlFallback.text.length > 80 ? 'partial' : 'failed',
          detail: 'Fetched profile HTML fallback (GitHub API rate limit)',
        },
      };
    }

    if (!userRes.ok) {
      throw new Error(`GitHub user lookup returned ${userRes.status}`);
    }

    const user = (await userRes.json()) as {
      login?: string;
      name?: string;
      bio?: string;
      company?: string;
      location?: string;
      blog?: string;
      public_repos?: number;
    };

    const page1Repos = page1Res.ok ? ((await page1Res.json()) as GhRepoRow[]) : [];
    const reposRaw: GhRepoRow[] = [...page1Repos];

    // Paginate additional pages (up to 300 public repositories total) when page 1 is full
    if (page1Repos.length === 100) {
      for (const pageNum of [2, 3]) {
        const nextRes = await fetch(
          `https://api.github.com/users/${encodeURIComponent(
            owner
          )}/repos?sort=updated&per_page=100&page=${pageNum}&type=owner`,
          {
            headers: GITHUB_FETCH_HEADERS,
            signal: AbortSignal.timeout(config.timeouts.githubSecondaryMs),
          }
        ).catch(() => null);
        if (!nextRes || !nextRes.ok) break;
        const pageItems = (await nextRes.json()) as GhRepoRow[];
        if (!Array.isArray(pageItems) || pageItems.length === 0) break;
        reposRaw.push(...pageItems);
        if (pageItems.length < 100) break;
      }
    }

    const prioritizedRepos = [...reposRaw]
      .filter((r) => !r.fork || (r.stargazers_count || 0) > 0 || Boolean(r.description))
      .sort((a, b) => {
        const scoreA =
          (a.fork ? 0 : 10) +
          (a.description ? 5 : 0) +
          (a.homepage ? 3 : 0) +
          Math.min(a.stargazers_count || 0, 20);
        const scoreB =
          (b.fork ? 0 : 10) +
          (b.description ? 5 : 0) +
          (b.homepage ? 3 : 0) +
          Math.min(b.stargazers_count || 0, 20);
        return scoreB - scoreA;
      });

    const profileReadmeRepo = prioritizedRepos.find(
      (r) => r.name.toLowerCase() === owner.toLowerCase()
    );
    const readmeCandidates = Array.from(
      new Set([
        ...(profileReadmeRepo ? [profileReadmeRepo] : []),
        ...prioritizedRepos.filter((r) => r.name.toLowerCase() !== owner.toLowerCase()).slice(0, 5),
      ])
    );

    const readmes = await Promise.all(
      readmeCandidates.map(async (repo) => {
        try {
          const rRes = await fetch(
            `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
              repo.name
            )}/readme`,
            {
              headers: {
                ...GITHUB_FETCH_HEADERS,
                Accept: 'application/vnd.github.raw+json',
              },
              signal: AbortSignal.timeout(config.timeouts.githubReadmeFanoutMs),
            }
          );
          if (!rRes.ok) return null;
          const rawMd = await rRes.text();
          return {
            name: repo.name,
            excerpt: rawMd.replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 450),
          };
        } catch {
          return null;
        }
      })
    );

    const readmeMap = new Map(
      readmes.filter((r): r is { name: string; excerpt: string } => Boolean(r)).map((r) => [r.name, r.excerpt])
    );

    const fallbackSkills = Array.from(
      new Set(
        prioritizedRepos
          .flatMap((r) => [r.language || '', ...(r.topics || [])])
          .map((s) => s.trim())
          .filter(Boolean)
      )
    );

    const fallbackProjects = prioritizedRepos.slice(0, 36).map((r) => {
      const readmeExcerpt = readmeMap.get(r.name);
      const stack = Array.from(
        new Set([r.language || '', ...(r.topics || [])].filter(Boolean))
      );
      return {
        name: r.name,
        impact:
          r.description?.trim() ||
          (readmeExcerpt ? readmeExcerpt.slice(0, 180) : '') ||
          `Public GitHub repository${stack.length ? ` (${stack.join(', ')})` : ''}${
            r.homepage ? ` deployed at ${r.homepage}` : ''
          }`,
        techStack: stack,
      };
    });

    const lines: string[] = [
      `GitHub Profile: ${originalUrl}`,
      user.name ? `Name: ${user.name}` : `Username: ${user.login || owner}`,
      user.bio ? `Bio: ${user.bio}` : '',
      user.company ? `Company: ${user.company}` : '',
      user.location ? `Location: ${user.location}` : '',
      user.blog ? `Website: ${user.blog}` : '',
      `Public Repositories (${prioritizedRepos.length} of ${user.public_repos ?? prioritizedRepos.length} indexed):`,
      ...prioritizedRepos.slice(0, 60).map((r) => {
        const meta = [
          r.language ? `lang: ${r.language}` : '',
          r.stargazers_count ? `stars: ${r.stargazers_count}` : '',
          r.topics?.length ? `topics: ${r.topics.join(', ')}` : '',
          r.homepage ? `live: ${r.homepage}` : '',
        ]
          .filter(Boolean)
          .join(' | ');
        const readmeExcerpt = readmeMap.get(r.name);
        return `- ${r.name}${meta ? ` (${meta})` : ''}: ${r.description || 'Repository project'}${
          readmeExcerpt ? `\n  README: ${readmeExcerpt}` : ''
        }`;
      }),
    ].filter(Boolean);

    return {
      text: lines.join('\n'),
      fallbackName: user.name || '',
      fallbackSkills,
      fallbackProjects,
      status: {
        url: originalUrl,
        kind: 'github_profile' as const,
        status: 'ok' as const,
        detail: `Fetched ${prioritizedRepos.length} repositories from @${owner}`,
      },
    };
  } catch (err) {
    return {
      text: '',
      fallbackName: '',
      fallbackSkills: [] as string[],
      fallbackProjects: [] as Array<{ name: string; impact: string; techStack: string[] }>,
      status: {
        url: originalUrl,
        kind: 'github_profile' as const,
        status: 'failed' as const,
        detail: err instanceof Error ? err.message : 'Unable to fetch GitHub profile',
      },
    };
  }
}

export async function fetchGitHubRepoContext(
  owner: string,
  repo: string,
  originalUrl: string
): Promise<{ text: string; status: ImportedSourceStatus }> {
  try {
    const [repoRes, readmeRes] = await Promise.all([
      fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
        headers: GITHUB_FETCH_HEADERS,
        signal: AbortSignal.timeout(config.timeouts.githubApiMs),
      }),
      fetch(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/readme`,
        {
          headers: {
            ...GITHUB_FETCH_HEADERS,
            Accept: 'application/vnd.github.raw+json',
          },
          signal: AbortSignal.timeout(config.timeouts.githubSecondaryMs),
        }
      ),
    ]);

    if (repoRes.status === 403) {
      const htmlFallback = await fetchPublicHtmlText(originalUrl);
      return {
        text: `GitHub Repo (${originalUrl}):\n${htmlFallback.text}`,
        status: {
          url: originalUrl,
          kind: 'github_repo',
          status: htmlFallback.text.length > 80 ? 'partial' : 'failed',
          detail: 'Fetched repository HTML fallback',
        },
      };
    }

    if (!repoRes.ok) {
      throw new Error(`GitHub repo lookup returned ${repoRes.status}`);
    }

    const repoData = (await repoRes.json()) as {
      full_name?: string;
      description?: string;
      language?: string;
      topics?: string[];
      homepage?: string;
      stargazers_count?: number;
    };
    const readmeText = readmeRes.ok
      ? (await readmeRes.text()).replace(/\s+/g, ' ').trim().slice(0, 3000)
      : '';

    const text = [
      `GitHub Repository: ${repoData.full_name || `${owner}/${repo}`} (${originalUrl})`,
      repoData.description ? `Description: ${repoData.description}` : '',
      repoData.language ? `Primary Language: ${repoData.language}` : '',
      repoData.topics?.length ? `Topics: ${repoData.topics.join(', ')}` : '',
      repoData.homepage ? `Live URL: ${repoData.homepage}` : '',
      readmeText ? `README:\n${readmeText}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    return {
      text,
      status: {
        url: originalUrl,
        kind: 'github_repo',
        status: 'ok',
        detail: `Fetched ${owner}/${repo}${readmeText ? ' + README' : ''}`,
      },
    };
  } catch (err) {
    return {
      text: '',
      status: {
        url: originalUrl,
        kind: 'github_repo',
        status: 'failed',
        detail: err instanceof Error ? err.message : 'Unable to fetch repository',
      },
    };
  }
}
