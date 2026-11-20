import React, { useRef, useState } from 'react';
import { CheckCircle2, FileText, Globe, Link2, Loader2, Plus, Trash2, Upload, Wand2 } from 'lucide-react';
import type { ResumeProfile, ResumeProject } from '../types';
import { SAMPLE_RESUME_PROFILE } from '../utils/localDb';
import {
  mergeProfileWithImportedLinks,
  type ImportedLinkData,
  type ImportedSourceStatus,
} from '../utils/linkImporter';

interface ResumePanelProps {
  profile: ResumeProfile | null;
  onSaveProfile: (profile: ResumeProfile | null) => void;
  isOnline: boolean;
}

export const ResumePanel: React.FC<ResumePanelProps> = ({
  profile,
  onSaveProfile,
  isOnline,
}) => {
  const [fullName, setFullName] = useState(profile?.fullName || '');
  const [targetRole, setTargetRole] = useState(profile?.targetRole || '');
  const [yearsExperience, setYearsExperience] = useState(profile?.yearsExperience || '');
  const [rawText, setRawText] = useState(profile?.rawText || '');
  const [summary, setSummary] = useState(profile?.summary || '');
  const [skillsInput, setSkillsInput] = useState(profile?.coreSkills?.join(', ') || '');
  const [projects, setProjects] = useState<ResumeProject[]>(profile?.projects || []);
  const [githubUrl, setGithubUrl] = useState(profile?.githubUrl || '');
  const [portfolioUrl, setPortfolioUrl] = useState(profile?.portfolioUrl || '');
  const [extraLinks, setExtraLinks] = useState(
    (profile?.sourceLinks || [])
      .filter((u) => u !== profile?.githubUrl && u !== profile?.portfolioUrl)
      .join(', ')
  );
  const [isParsing, setIsParsing] = useState(false);
  const [isImportingLinks, setIsImportingLinks] = useState(false);
  const [importedSources, setImportedSources] = useState<ImportedSourceStatus[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const applyProfileToForm = (p: ResumeProfile) => {
    setFullName(p.fullName);
    setTargetRole(p.targetRole);
    setYearsExperience(p.yearsExperience);
    setRawText(p.rawText);
    setSummary(p.summary);
    setSkillsInput(p.coreSkills.join(', '));
    setProjects(p.projects);
    if (p.githubUrl !== undefined) setGithubUrl(p.githubUrl || '');
    if (p.portfolioUrl !== undefined) setPortfolioUrl(p.portfolioUrl || '');
  };

  const formatJsonResumeToText = (obj: Record<string, unknown>): string => {
    const lines: string[] = [];
    const basics = (obj.basics as Record<string, unknown>) || obj;
    if (basics.name || obj.fullName) lines.push(String(basics.name || obj.fullName));
    if (basics.label || obj.targetRole) lines.push(String(basics.label || obj.targetRole));
    if (basics.summary || obj.summary) {
      lines.push('', String(basics.summary || obj.summary));
    }
    const skills = obj.coreSkills || obj.skills;
    if (Array.isArray(skills)) {
      const skillNames = skills
        .map((s) => (typeof s === 'string' ? s : (s as Record<string, unknown>)?.name || ''))
        .filter(Boolean);
      if (skillNames.length) lines.push('', `Skills: ${skillNames.join(', ')}`);
    }
    const projectsList = obj.projects || obj.work;
    if (Array.isArray(projectsList)) {
      lines.push('', 'Experience & Projects:');
      for (const item of projectsList) {
        if (typeof item === 'object' && item !== null) {
          const rec = item as Record<string, unknown>;
          lines.push(
            `- ${rec.name || rec.company || 'Project'}: ${rec.impact || rec.summary || rec.description || ''}`
          );
        }
      }
    }
    return lines.join('\n').trim() || JSON.stringify(obj, null, 2);
  };

  const extractProfileFromPayload = async (payload: {
    rawText?: string;
    fileBase64?: string;
    mimeType?: string;
  }) => {
    setIsParsing(true);
    try {
      const res = await fetch('/api/resume/parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, targetRole }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Resume extraction failed.');
      }
      const p = data.profile || {};
      const cleanRawText =
        typeof p.extractedText === 'string' && p.extractedText.trim().length > 20
          ? p.extractedText.trim()
          : payload.rawText || rawText;

      const next: ResumeProfile = {
        id: profile?.id || `resume-${Date.now()}`,
        fullName: p.fullName || fullName || 'Candidate',
        targetRole: p.targetRole || targetRole || 'Software Engineer',
        yearsExperience: p.yearsExperience || yearsExperience || '',
        rawText: cleanRawText,
        summary: p.summary || summary,
        coreSkills: Array.isArray(p.coreSkills) ? p.coreSkills : [],
        projects: Array.isArray(p.projects) ? p.projects : [],
        githubUrl: githubUrl.trim() || profile?.githubUrl,
        portfolioUrl: portfolioUrl.trim() || profile?.portfolioUrl,
        sourceLinks: profile?.sourceLinks,
        updatedAt: Date.now(),
      };
      applyProfileToForm(next);
      onSaveProfile(next);
      setStatusMessage('Resume parsed into clean text and highlights, saved locally.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to parse resume.');
    } finally {
      setIsParsing(false);
    }
  };

  const handleImportFromLinks = async () => {
    setErrorMessage(null);
    setStatusMessage(null);

    if (!githubUrl.trim() && !portfolioUrl.trim() && !extraLinks.trim()) {
      setErrorMessage('Enter your GitHub URL or portfolio URL first.');
      return;
    }
    if (!isOnline) {
      setErrorMessage('Importing from external links requires an internet connection.');
      return;
    }

    setIsImportingLinks(true);
    setImportedSources([]);
    try {
      const res = await fetch('/api/resume/import-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          githubUrl: githubUrl.trim(),
          portfolioUrl: portfolioUrl.trim(),
          extraLinks: extraLinks.trim(),
          targetRole: targetRole.trim(),
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        imported?: ImportedLinkData;
        resolvedUrls?: {
          githubUrl?: string;
          portfolioUrl?: string;
          sourceLinks?: string[];
        };
        sources?: ImportedSourceStatus[];
      };

      if (!res.ok || !data.imported) {
        if (Array.isArray(data.sources)) {
          setImportedSources(data.sources);
        }
        throw new Error(data.error || 'Could not import context from those links.');
      }

      const currentSnapshot: ResumeProfile | null =
        rawText.trim() || summary.trim() || fullName.trim() || projects.length > 0
          ? {
              id: profile?.id || `resume-${Date.now()}`,
              fullName: fullName.trim() || profile?.fullName || 'Candidate',
              targetRole: targetRole.trim() || profile?.targetRole || 'Software Engineer',
              yearsExperience: yearsExperience.trim() || profile?.yearsExperience || '',
              rawText,
              summary,
              coreSkills: skillsInput
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
              projects: projects.filter((p) => p.name.trim()),
              githubUrl: githubUrl.trim() || profile?.githubUrl,
              portfolioUrl: portfolioUrl.trim() || profile?.portfolioUrl,
              sourceLinks: profile?.sourceLinks,
              updatedAt: Date.now(),
            }
          : profile;

      const merged = mergeProfileWithImportedLinks(currentSnapshot, data.imported, {
        githubUrl: data.resolvedUrls?.githubUrl || githubUrl.trim() || undefined,
        portfolioUrl: data.resolvedUrls?.portfolioUrl || portfolioUrl.trim() || undefined,
        sourceLinks: data.resolvedUrls?.sourceLinks,
      });

      applyProfileToForm(merged);
      onSaveProfile(merged);
      if (Array.isArray(data.sources)) {
        setImportedSources(data.sources);
      }
      setStatusMessage(
        `Imported ${merged.projects.length} projects & ${merged.coreSkills.length} skills from your links, saved locally.`
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to import from links.');
    } finally {
      setIsImportingLinks(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMessage(null);
    setStatusMessage(null);

    try {
      const lowerName = file.name.toLowerCase();

      // 1. PDF upload: send binary PDF to Gemini for clean text + highlight extraction
      if (lowerName.endsWith('.pdf') || file.type === 'application/pdf') {
        if (!isOnline) {
          setErrorMessage(
            'PDF text extraction requires an internet connection. Paste plain text when offline.'
          );
          return;
        }
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        const fileBase64 = btoa(binary);
        await extractProfileFromPayload({ fileBase64, mimeType: 'application/pdf' });
        return;
      }

      // 2. JSON upload: convert JSON structure into human-readable resume text + fields
      const text = (await file.text()).trim();
      if (lowerName.endsWith('.json') || (text.startsWith('{') && text.endsWith('}'))) {
        try {
          const parsedJson = JSON.parse(text) as Record<string, unknown>;
          const readable = formatJsonResumeToText(parsedJson);
          setRawText(readable.slice(0, 15000));
          if (isOnline) {
            await extractProfileFromPayload({ rawText: readable.slice(0, 15000) });
          } else {
            setStatusMessage(`Formatted "${file.name}" into readable text locally.`);
          }
          return;
        } catch {
          // Fall through to plain text if invalid JSON
        }
      }

      // 3. Plain text / Markdown upload
      if (!text || text.length < 20) {
        setErrorMessage(
          'Could not read plain text from this file. Paste your resume text directly below.'
        );
        return;
      }
      const sliced = text.slice(0, 15000);
      setRawText(sliced);
      if (isOnline) {
        await extractProfileFromPayload({ rawText: sliced });
      } else {
        setStatusMessage(`Loaded "${file.name}" locally. Review fields and save.`);
      }
    } catch {
      setErrorMessage('Failed to read file. Try pasting your resume text below.');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleExtractWithAI = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    if (!rawText.trim()) {
      setErrorMessage('Paste or upload your resume text first.');
      return;
    }
    if (!isOnline) {
      setErrorMessage('Offline right now — edit fields manually and save locally.');
      return;
    }
    await extractProfileFromPayload({ rawText });
  };

  const handleSaveManual = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);

    if (!rawText.trim() && !summary.trim()) {
      setErrorMessage('Please enter your resume text or professional summary before saving.');
      return;
    }

    const next: ResumeProfile = {
      id: profile?.id || `resume-${Date.now()}`,
      fullName: fullName.trim() || 'Candidate',
      targetRole: targetRole.trim() || 'Software Engineer',
      yearsExperience: yearsExperience.trim(),
      rawText: rawText.trim(),
      summary: summary.trim() || rawText.trim().slice(0, 260),
      coreSkills: skillsInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      projects: projects.filter((p) => p.name.trim()),
      githubUrl: githubUrl.trim() || undefined,
      portfolioUrl: portfolioUrl.trim() || undefined,
      sourceLinks: profile?.sourceLinks,
      updatedAt: Date.now(),
    };
    onSaveProfile(next);
    setStatusMessage('Resume context saved locally. All live answers will reference your profile.');
  };

  const handleLoadSample = () => {
    const sample = { ...SAMPLE_RESUME_PROFILE, updatedAt: Date.now() };
    applyProfileToForm(sample);
    onSaveProfile(sample);
    setImportedSources([]);
    setErrorMessage(null);
    setStatusMessage('Loaded sample Senior Full-Stack profile locally.');
  };

  const addEmptyProject = () => {
    setProjects((prev) => [...prev, { name: '', impact: '', techStack: [] }]);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-white">
            Personal Resume & Role Context
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Stored strictly on your device in IndexedDB so live answers cite your real projects and
            metrics.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleLoadSample}
            className="min-h-[40px] rounded-lg border border-slate-700 bg-[#11161E] px-3.5 py-2 text-xs font-medium text-slate-200 hover:border-slate-600 hover:bg-[#1A212D]"
          >
            Load Sample Resume
          </button>
          {profile && (
            <button
              type="button"
              onClick={() => {
                onSaveProfile(null);
                setFullName('');
                setTargetRole('');
                setYearsExperience('');
                setRawText('');
                setSummary('');
                setSkillsInput('');
                setProjects([]);
                setGithubUrl('');
                setPortfolioUrl('');
                setExtraLinks('');
                setImportedSources([]);
                setStatusMessage('Cleared local resume profile.');
              }}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-800 px-3 py-2 text-xs font-medium text-slate-400 hover:border-rose-500/40 hover:text-rose-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clear
            </button>
          )}
        </div>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-4 py-2.5 text-xs text-rose-200"
        >
          {errorMessage}
        </div>
      )}

      {statusMessage && (
        <div
          role="status"
          className="rounded-lg border border-sky-500/30 bg-sky-950/20 px-4 py-2.5 text-xs text-sky-200"
        >
          {statusMessage}
        </div>
      )}

      {/* GitHub & Portfolio Link Importer */}
      <section
        aria-label="Import context from GitHub and portfolio links"
        className="rounded-xl border border-slate-800 bg-[#11161E] p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 font-display text-sm font-semibold text-white">
              <Globe className="h-4 w-4 text-sky-400" />
              Import from GitHub & Portfolio Links
            </h3>
            <p className="mt-1 text-xs text-slate-400">
              Pre-load your repositories, READMEs, and portfolio projects into local context so
              live interview answers cite them with zero fetch delay.
            </p>
          </div>
          <button
            type="button"
            disabled={isImportingLinks}
            onClick={handleImportFromLinks}
            className="inline-flex min-h-[40px] items-center gap-2 whitespace-nowrap rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-sky-400 disabled:opacity-50"
          >
            {isImportingLinks ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Importing Links...
              </>
            ) : (
              <>
                <Link2 className="h-3.5 w-3.5" />
                Import from Links
              </>
            )}
          </button>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
          <div>
            <label htmlFor="github-url" className="block text-xs font-medium text-slate-300">
              GitHub Profile or Repo URL
            </label>
            <input
              id="github-url"
              type="url"
              value={githubUrl}
              onChange={(e) => setGithubUrl(e.target.value)}
              placeholder="https://github.com/username"
              className="mt-1.5 w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="portfolio-url" className="block text-xs font-medium text-slate-300">
              Portfolio / Personal Site URL
            </label>
            <input
              id="portfolio-url"
              type="url"
              value={portfolioUrl}
              onChange={(e) => setPortfolioUrl(e.target.value)}
              placeholder="https://portfolio.yourdomain.com"
              className="mt-1.5 w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="extra-links" className="block text-xs font-medium text-slate-300">
              Additional Project Links (optional)
            </label>
            <input
              id="extra-links"
              type="text"
              value={extraLinks}
              onChange={(e) => setExtraLinks(e.target.value)}
              placeholder="https://project-a.dev, https://github.com/user/repo"
              className="mt-1.5 w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </div>
        </div>

        {importedSources.length > 0 && (
          <div className="mt-3 space-y-1.5 border-t border-slate-800/80 pt-3">
            {importedSources.map((src) => (
              <div
                key={src.url}
                className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300"
              >
                <span className="inline-flex items-center gap-1.5 truncate font-mono text-[11px] text-slate-200">
                  <CheckCircle2
                    className={`h-3.5 w-3.5 shrink-0 ${
                      src.status === 'failed'
                        ? 'text-rose-400'
                        : src.status === 'partial'
                        ? 'text-amber-400'
                        : 'text-emerald-400'
                    }`}
                  />
                  {src.url}
                </span>
                <span className="text-[11px] text-slate-400">{src.detail}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      <form onSubmit={handleSaveManual} className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left Column: Upload & Raw Resume */}
        <div className="space-y-4 lg:col-span-6">
          <div className="flex items-center justify-between">
            <label htmlFor="resume-raw-text" className="text-xs font-medium text-slate-300">
              Resume Document or Raw Text
            </label>
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.md,.json,.pdf"
                onChange={handleFileUpload}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#11161E] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600"
              >
                <Upload className="h-3.5 w-3.5 text-sky-400" />
                Upload File
              </button>
              <button
                type="button"
                disabled={isParsing}
                onClick={handleExtractWithAI}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-[#1A212D] px-3 py-1.5 text-xs font-medium text-sky-300 hover:bg-slate-800 disabled:opacity-50"
              >
                <Wand2 className="h-3.5 w-3.5" />
                {isParsing ? 'Extracting...' : 'Auto-Extract Highlights'}
              </button>
            </div>
          </div>

          <textarea
            id="resume-raw-text"
            rows={12}
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            placeholder="Paste your resume text here or upload a .txt, .md, or text .pdf file..."
            className="w-full rounded-xl border border-slate-800 bg-[#090C10] p-3.5 text-sm leading-relaxed text-slate-200 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>

        {/* Right Column: Structured Grounding */}
        <div className="space-y-4 lg:col-span-6">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="candidate-name" className="block text-xs font-medium text-slate-300">
                Full Name
              </label>
              <input
                id="candidate-name"
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="e.g. Jordan Vance"
                className="mt-1.5 w-full min-h-[42px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-sm text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="target-role" className="block text-xs font-medium text-slate-300">
                Target Role
              </label>
              <input
                id="target-role"
                type="text"
                value={targetRole}
                onChange={(e) => setTargetRole(e.target.value)}
                placeholder="e.g. Staff Backend Engineer"
                className="mt-1.5 w-full min-h-[42px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-sm text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label htmlFor="core-skills" className="block text-xs font-medium text-slate-300">
              Core Technologies & Skills (comma-separated)
            </label>
            <input
              id="core-skills"
              type="text"
              value={skillsInput}
              onChange={(e) => setSkillsInput(e.target.value)}
              placeholder="TypeScript, React, Go, Kafka, PostgreSQL, AWS"
              className="mt-1.5 w-full min-h-[42px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-sm text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="resume-summary" className="block text-xs font-medium text-slate-300">
              Concise Pitch Summary
            </label>
            <textarea
              id="resume-summary"
              rows={2}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder="2-sentence summary used for 'Tell me about yourself' and STAR anchoring..."
              className="mt-1.5 w-full rounded-lg border border-slate-800 bg-[#090C10] p-3 text-sm text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-slate-300">Key Projects & Metrics</span>
              <button
                type="button"
                onClick={addEmptyProject}
                className="inline-flex min-h-[32px] items-center gap-1 rounded px-2 py-1 text-xs font-medium text-sky-400 hover:bg-slate-800"
              >
                <Plus className="h-3.5 w-3.5" />
                Add Project
              </button>
            </div>

            <div className="space-y-2.5 max-h-48 overflow-y-auto pr-1">
              {projects.length === 0 && (
                <div className="flex items-center gap-2 rounded-lg border border-dashed border-slate-800 p-3 text-xs text-slate-500">
                  <FileText className="h-4 w-4" />
                  <span>Add flagship projects so behavioral & design answers cite real impact.</span>
                </div>
              )}
              {projects.map((proj, idx) => (
                <div
                  key={idx}
                  className="grid grid-cols-1 gap-2 rounded-lg border border-slate-800 bg-[#090C10] p-2.5 sm:grid-cols-12"
                >
                  <input
                    type="text"
                    value={proj.name}
                    onChange={(e) => {
                      const next = [...projects];
                      next[idx] = { ...proj, name: e.target.value };
                      setProjects(next);
                    }}
                    placeholder="Project name"
                    className="sm:col-span-4 rounded border border-slate-800 bg-[#11161E] px-2.5 py-1.5 text-xs text-white focus:border-sky-500/60 focus:outline-none"
                  />
                  <input
                    type="text"
                    value={proj.impact}
                    onChange={(e) => {
                      const next = [...projects];
                      next[idx] = { ...proj, impact: e.target.value };
                      setProjects(next);
                    }}
                    placeholder="Quantified impact (e.g. -40% p99 latency)"
                    className="sm:col-span-7 rounded border border-slate-800 bg-[#11161E] px-2.5 py-1.5 text-xs text-white focus:border-sky-500/60 focus:outline-none"
                  />
                  <button
                    type="button"
                    aria-label={`Remove project ${proj.name || idx + 1}`}
                    onClick={() => setProjects((prev) => prev.filter((_, i) => i !== idx))}
                    className="sm:col-span-1 flex items-center justify-center rounded text-slate-500 hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          <button
            type="submit"
            className="w-full min-h-[44px] rounded-lg bg-sky-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition-colors hover:bg-sky-400"
          >
            Save Resume Profile Locally
          </button>
        </div>
      </form>
    </div>
  );
};

