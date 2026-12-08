import React, { useEffect, useRef, useState } from 'react';
import {
  Briefcase,
  Check,
  CheckCircle2,
  Copy,
  FileText,
  Globe,
  Link2,
  Loader2,
  Plus,
  Sparkles,
  Target,
  Trash2,
  Upload,
  Wand2,
} from 'lucide-react';
import type {
  ConsultingBrief,
  EngagementType,
  JobDescriptionProfile,
  ResumeProfile,
  ResumeProject,
} from '../types';
import { SAMPLE_RESUME_PROFILE } from '../utils/localDb';
import { getAuthHeaders } from '../firebase';
import {
  mergeProfileWithImportedLinks,
  type ImportedLinkData,
  type ImportedSourceStatus,
} from '../utils/linkImporter';
import { computeResumeJobOverlap } from '../utils/jobDescription';
import {
  normalizeResumeProjects,
  normalizeStringList,
  safeTrimmedString,
  sanitizeJobDescriptionProfile,
  sanitizeResumeProfile,
} from '../utils/profileSanitizer';

interface ResumePanelProps {
  profile: ResumeProfile | null;
  onSaveProfile: (profile: ResumeProfile | null) => void;
  jobDescription: JobDescriptionProfile | null;
  onSaveJobDescription: (jd: JobDescriptionProfile | null) => void;
  consultingBrief: ConsultingBrief | null;
  onSaveConsultingBrief: (brief: ConsultingBrief | null) => void;
  engagementType: EngagementType;
  onChangeEngagementType: (next: EngagementType) => void;
  isOnline: boolean;
}

export const ResumePanel: React.FC<ResumePanelProps> = ({
  profile,
  onSaveProfile,
  jobDescription,
  onSaveJobDescription,
  consultingBrief,
  onSaveConsultingBrief,
  engagementType,
  onChangeEngagementType,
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
  const [clientTopic, setClientTopic] = useState(consultingBrief?.clientTopic || '');
  const [targetCompanies, setTargetCompanies] = useState(consultingBrief?.targetCompanies || '');
  const [hourlyRate, setHourlyRate] = useState(consultingBrief?.hourlyRate || '');
  const [rawBrief, setRawBrief] = useState(consultingBrief?.rawBrief || '');
  const [advisorSummary, setAdvisorSummary] = useState(consultingBrief?.advisorSummary || '');
  const [prepTalkingPoints, setPrepTalkingPoints] = useState<string[]>(
    consultingBrief?.prepTalkingPoints || []
  );
  const [recommendedRateRange, setRecommendedRateRange] = useState(
    consultingBrief?.recommendedRateRange || ''
  );
  const [replyDraft, setReplyDraft] = useState(consultingBrief?.replyDraft || '');
  const [isGeneratingPrep, setIsGeneratingPrep] = useState(false);
  const [copiedReply, setCopiedReply] = useState(false);

  const [jdTitle, setJdTitle] = useState(jobDescription?.jobTitle || '');
  const [jdCompany, setJdCompany] = useState(jobDescription?.companyName || '');
  const [jdUrl, setJdUrl] = useState(jobDescription?.sourceUrl || '');
  const [jdRawText, setJdRawText] = useState(jobDescription?.rawText || '');
  const [jdMustHaveSkills, setJdMustHaveSkills] = useState<string[]>(
    jobDescription?.mustHaveSkills || []
  );
  const [jdResponsibilities, setJdResponsibilities] = useState<string[]>(
    jobDescription?.keyResponsibilities || []
  );
  const [jdFocusSummary, setJdFocusSummary] = useState(jobDescription?.focusSummary || '');
  const [isParsingJd, setIsParsingJd] = useState(false);

  const [isParsing, setIsParsing] = useState(false);
  const [isImportingLinks, setIsImportingLinks] = useState(false);
  const [importedSources, setImportedSources] = useState<ImportedSourceStatus[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const jdFileInputRef = useRef<HTMLInputElement | null>(null);
  const lastSyncedProfileKeyRef = useRef<string>(
    profile ? `${profile.id}:${profile.updatedAt}` : ''
  );

  const applyProfileToForm = (p: ResumeProfile) => {
    const clean = sanitizeResumeProfile(p);
    setFullName(clean.fullName);
    setTargetRole(clean.targetRole);
    setYearsExperience(clean.yearsExperience);
    setRawText(clean.rawText);
    setSummary(clean.summary);
    setSkillsInput(clean.coreSkills.join(', '));
    setProjects(clean.projects);
    if (p.githubUrl !== undefined) setGithubUrl(safeTrimmedString(p.githubUrl));
    if (p.portfolioUrl !== undefined) setPortfolioUrl(safeTrimmedString(p.portfolioUrl));
  };

  useEffect(() => {
    if (!profile) return;
    const key = `${profile.id}:${profile.updatedAt}`;
    if (key !== lastSyncedProfileKeyRef.current) {
      lastSyncedProfileKeyRef.current = key;
      applyProfileToForm(profile);
    }
  }, [profile]);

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
      const cleanRoleInput = safeTrimmedString(targetRole);
      const roleHint =
        cleanRoleInput && cleanRoleInput.toLowerCase() !== 'software engineer'
          ? cleanRoleInput
          : '';
      const res = await fetch('/api/resume/parse', {
        method: 'POST',
        headers: await getAuthHeaders({ 'Content-Type': 'application/json' }),
        signal: AbortSignal.timeout(22000),
        body: JSON.stringify({ ...payload, ...(roleHint ? { targetRole: roleHint } : {}) }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Resume extraction failed.');
      }
      const next = sanitizeResumeProfile(data.profile, {
        id: profile?.id || `resume-${Date.now()}`,
        fullName:
          safeTrimmedString(fullName) && safeTrimmedString(fullName) !== 'Candidate'
            ? safeTrimmedString(fullName)
            : 'Candidate',
        targetRole: roleHint || 'Software Engineer',
        yearsExperience: safeTrimmedString(yearsExperience),
        rawText: safeTrimmedString(payload.rawText) || safeTrimmedString(rawText),
        summary: safeTrimmedString(summary),
        githubUrl: safeTrimmedString(githubUrl) || profile?.githubUrl,
        portfolioUrl: safeTrimmedString(portfolioUrl) || profile?.portfolioUrl,
        sourceLinks: profile?.sourceLinks,
      });
      lastSyncedProfileKeyRef.current = `${next.id}:${next.updatedAt}`;
      applyProfileToForm(next);
      onSaveProfile(next);
      setStatusMessage(
        `Extracted ${next.fullName} (${next.coreSkills.length} skills, ${next.projects.length} projects) and saved locally.`
      );
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      setErrorMessage(
        isTimeout
          ? 'Resume extraction timed out across cloud providers. Please retry or paste your resume text below.'
          : err instanceof Error
          ? err.message
          : 'Unable to parse resume.'
      );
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
        headers: await getAuthHeaders({ 'Content-Type': 'application/json' }),
        signal: AbortSignal.timeout(22000),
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
              fullName: safeTrimmedString(fullName) || safeTrimmedString(profile?.fullName) || 'Candidate',
              targetRole: safeTrimmedString(targetRole) || safeTrimmedString(profile?.targetRole) || 'Software Engineer',
              yearsExperience: safeTrimmedString(yearsExperience) || safeTrimmedString(profile?.yearsExperience),
              rawText: safeTrimmedString(rawText),
              summary: safeTrimmedString(summary),
              coreSkills: normalizeStringList(skillsInput, 24),
              projects: normalizeResumeProjects(projects, 36),
              githubUrl: safeTrimmedString(githubUrl) || profile?.githubUrl,
              portfolioUrl: safeTrimmedString(portfolioUrl) || profile?.portfolioUrl,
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

  const handleGenerateConsultingPrep = async () => {
    setErrorMessage(null);
    setStatusMessage(null);

    if (!rawBrief.trim() && !clientTopic.trim() && !targetCompanies.trim()) {
      setErrorMessage('Paste the client email/brief or enter target companies/topics first.');
      return;
    }

    if (!isOnline) {
      const offlineBrief: ConsultingBrief = {
        id: consultingBrief?.id || `brief-${Date.now()}`,
        clientTopic: clientTopic.trim() || 'Technical Consulting Call',
        targetCompanies: targetCompanies.trim(),
        hourlyRate: hourlyRate.trim(),
        rawBrief: rawBrief.trim(),
        advisorSummary: advisorSummary.trim(),
        prepTalkingPoints,
        recommendedRateRange: recommendedRateRange.trim() || hourlyRate.trim(),
        replyDraft: replyDraft.trim(),
        updatedAt: Date.now(),
      };
      onSaveConsultingBrief(offlineBrief);
      onChangeEngagementType('consulting');
      setStatusMessage('Saved consulting brief locally and switched to Consulting Call mode.');
      return;
    }

    setIsGeneratingPrep(true);
    try {
      const res = await fetch('/api/consulting/prep', {
        method: 'POST',
        headers: await getAuthHeaders({ 'Content-Type': 'application/json' }),
        signal: AbortSignal.timeout(22000),
        body: JSON.stringify({
          rawBrief: rawBrief.trim(),
          clientTopic: clientTopic.trim(),
          targetCompanies: targetCompanies.trim(),
          hourlyRate: hourlyRate.trim(),
          resume: profile,
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        prep?: {
          clientTopic: string;
          targetCompanies: string;
          recommendedRateRange: string;
          advisorSummary: string;
          prepTalkingPoints: string[];
          replyDraft: string;
        };
      };
      if (!res.ok || !data.prep) {
        throw new Error(data.error || 'Could not generate consulting call brief.');
      }

      const nextBrief: ConsultingBrief = {
        id: consultingBrief?.id || `brief-${Date.now()}`,
        clientTopic: data.prep.clientTopic,
        targetCompanies: data.prep.targetCompanies,
        hourlyRate: hourlyRate.trim(),
        rawBrief: rawBrief.trim(),
        advisorSummary: data.prep.advisorSummary,
        prepTalkingPoints: data.prep.prepTalkingPoints,
        recommendedRateRange: data.prep.recommendedRateRange,
        replyDraft: data.prep.replyDraft,
        updatedAt: Date.now(),
      };

      setClientTopic(nextBrief.clientTopic);
      setTargetCompanies(nextBrief.targetCompanies);
      setRecommendedRateRange(nextBrief.recommendedRateRange);
      setAdvisorSummary(nextBrief.advisorSummary);
      setPrepTalkingPoints(nextBrief.prepTalkingPoints);
      setReplyDraft(nextBrief.replyDraft);

      onSaveConsultingBrief(nextBrief);
      onChangeEngagementType('consulting');
      setStatusMessage(
        'Prepared consulting brief, rate guidance, and reply draft — Consulting Call mode active.'
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to generate consulting call brief.'
      );
    } finally {
      setIsGeneratingPrep(false);
    }
  };

  const handleSaveBriefManual = () => {
    setErrorMessage(null);
    setStatusMessage(null);
    if (!rawBrief.trim() && !clientTopic.trim() && !targetCompanies.trim()) {
      setErrorMessage('Enter an engagement topic, target companies, or brief before saving.');
      return;
    }
    const nextBrief: ConsultingBrief = {
      id: consultingBrief?.id || `brief-${Date.now()}`,
      clientTopic: clientTopic.trim() || 'Technical Advisory Call',
      targetCompanies: targetCompanies.trim(),
      hourlyRate: hourlyRate.trim(),
      rawBrief: rawBrief.trim(),
      advisorSummary: advisorSummary.trim(),
      prepTalkingPoints,
      recommendedRateRange: recommendedRateRange.trim() || hourlyRate.trim(),
      replyDraft: replyDraft.trim(),
      updatedAt: Date.now(),
    };
    onSaveConsultingBrief(nextBrief);
    onChangeEngagementType('consulting');
    setStatusMessage('Consulting brief saved locally and Consulting Call mode activated.');
  };

  const handleCopyReply = async () => {
    if (!replyDraft.trim()) return;
    try {
      await navigator.clipboard.writeText(replyDraft);
      setCopiedReply(true);
      setTimeout(() => setCopiedReply(false), 1800);
    } catch {
      // Clipboard blocked in some embedded contexts
    }
  };

  const extractJobDescriptionFromPayload = async (payload: {
    rawText?: string;
    fileBase64?: string;
    mimeType?: string;
    jobUrl?: string;
  }) => {
    setIsParsingJd(true);
    try {
      const res = await fetch('/api/job/parse', {
        method: 'POST',
        headers: await getAuthHeaders({ 'Content-Type': 'application/json' }),
        signal: AbortSignal.timeout(22000),
        body: JSON.stringify({
          ...payload,
          jobTitle: jdTitle.trim(),
          companyName: jdCompany.trim(),
          resume: profile,
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        jobDescription?: {
          jobTitle: string;
          companyName: string;
          sourceUrl?: string;
          rawText: string;
          mustHaveSkills: string[];
          keyResponsibilities: string[];
          focusSummary: string;
        };
      };
      if (!res.ok || !data.jobDescription) {
        throw new Error(data.error || 'Job description extraction failed.');
      }
      const nextJd = sanitizeJobDescriptionProfile(data.jobDescription, {
        id: jobDescription?.id || `jd-${Date.now()}`,
        sourceUrl: safeTrimmedString(jdUrl) || undefined,
      });
      setJdTitle(nextJd.jobTitle);
      setJdCompany(nextJd.companyName);
      if (nextJd.sourceUrl) setJdUrl(nextJd.sourceUrl);
      setJdRawText(nextJd.rawText);
      setJdMustHaveSkills(nextJd.mustHaveSkills);
      setJdResponsibilities(nextJd.keyResponsibilities);
      setJdFocusSummary(nextJd.focusSummary);

      onSaveJobDescription(nextJd);
      if (engagementType !== 'interview') {
        onChangeEngagementType('interview');
      }
      setStatusMessage(
        `Analyzed job description for ${nextJd.jobTitle}${
          nextJd.companyName ? ` @ ${nextJd.companyName}` : ''
        } — live interview answers are now tailored to this role.`
      );
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      setErrorMessage(
        isTimeout
          ? 'Job description extraction timed out across cloud providers. Please retry or paste the JD text.'
          : err instanceof Error
          ? err.message
          : 'Unable to parse job description.'
      );
    } finally {
      setIsParsingJd(false);
    }
  };

  const handleAnalyzeJobDescription = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    if (!jdRawText.trim() && !jdUrl.trim()) {
      setErrorMessage('Paste a job description, upload a JD file, or enter a job posting URL.');
      return;
    }
    if (!isOnline) {
      const offlineJd: JobDescriptionProfile = {
        id: jobDescription?.id || `jd-${Date.now()}`,
        jobTitle: jdTitle.trim() || 'Target Engineering Role',
        companyName: jdCompany.trim(),
        sourceUrl: jdUrl.trim() || undefined,
        rawText: jdRawText.trim(),
        mustHaveSkills: jdMustHaveSkills,
        keyResponsibilities: jdResponsibilities,
        focusSummary: jdFocusSummary.trim(),
        updatedAt: Date.now(),
      };
      onSaveJobDescription(offlineJd);
      setStatusMessage('Saved job description locally.');
      return;
    }
    await extractJobDescriptionFromPayload({
      rawText: jdRawText.trim() || undefined,
      jobUrl: jdUrl.trim() || undefined,
    });
  };

  const handleJdFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMessage(null);
    setStatusMessage(null);

    try {
      const lowerName = file.name.toLowerCase();
      if (lowerName.endsWith('.pdf') || file.type === 'application/pdf') {
        if (!isOnline) {
          setErrorMessage(
            'PDF job description extraction requires an internet connection. Paste text when offline.'
          );
          return;
        }
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        await extractJobDescriptionFromPayload({
          fileBase64: btoa(binary),
          mimeType: 'application/pdf',
        });
        return;
      }

      const text = (await file.text()).trim().slice(0, 12000);
      if (!text || text.length < 20) {
        setErrorMessage('Could not read text from this JD file. Paste the requirements below.');
        return;
      }
      setJdRawText(text);
      if (isOnline) {
        await extractJobDescriptionFromPayload({ rawText: text });
      } else {
        setStatusMessage(`Loaded JD file "${file.name}" locally. Review fields and save.`);
      }
    } catch {
      setErrorMessage('Failed to read job description file. Paste text below instead.');
    } finally {
      if (jdFileInputRef.current) jdFileInputRef.current.value = '';
    }
  };

  const handleSaveJdManual = () => {
    setErrorMessage(null);
    setStatusMessage(null);
    if (!jdRawText.trim() && !jdTitle.trim()) {
      setErrorMessage('Enter a target role title or paste a job description before saving.');
      return;
    }
    const nextJd: JobDescriptionProfile = {
      id: jobDescription?.id || `jd-${Date.now()}`,
      jobTitle: jdTitle.trim() || 'Target Engineering Role',
      companyName: jdCompany.trim(),
      sourceUrl: jdUrl.trim() || undefined,
      rawText: jdRawText.trim(),
      mustHaveSkills: jdMustHaveSkills,
      keyResponsibilities: jdResponsibilities,
      focusSummary: jdFocusSummary.trim(),
      updatedAt: Date.now(),
    };
    onSaveJobDescription(nextJd);
    if (engagementType !== 'interview') {
      onChangeEngagementType('interview');
    }
    setStatusMessage('Job description saved locally — live answers will tailor to this role.');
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

    if (!safeTrimmedString(rawText) && !safeTrimmedString(summary)) {
      setErrorMessage('Please enter your resume text or professional summary before saving.');
      return;
    }

    const cleanRaw = safeTrimmedString(rawText);
    const next: ResumeProfile = {
      id: profile?.id || `resume-${Date.now()}`,
      fullName: safeTrimmedString(fullName) || 'Candidate',
      targetRole: safeTrimmedString(targetRole) || 'Software Engineer',
      yearsExperience: safeTrimmedString(yearsExperience),
      rawText: cleanRaw,
      summary: safeTrimmedString(summary) || cleanRaw.slice(0, 260),
      coreSkills: normalizeStringList(skillsInput, 24),
      projects: normalizeResumeProjects(projects, 36),
      githubUrl: safeTrimmedString(githubUrl) || undefined,
      portfolioUrl: safeTrimmedString(portfolioUrl) || undefined,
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

  const currentProfileSnapshot: Partial<ResumeProfile> | null =
    fullName || targetRole || summary || skillsInput || rawText || projects.length
      ? {
          coreSkills: skillsInput
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          summary,
          rawText,
          projects,
        }
      : profile;

  const jdOverlap = computeResumeJobOverlap(currentProfileSnapshot, {
    mustHaveSkills: jdMustHaveSkills,
  });

  const jobDescriptionSection = (
    <section
      aria-label="Target Job Description Upload and Role Tailoring"
      className="rounded-xl border border-slate-800 bg-[#11161E] p-4 space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 font-display text-sm font-semibold text-white">
            <Target className="h-4 w-4 text-sky-400" />
            Target Job Description
          </h3>
          <p className="mt-1 text-xs text-slate-400">
            Upload a JD file (.pdf, .txt, .md), paste requirements, or import a public job link so
            live interview answers, STAR stories, and Coaching Chat tailor directly to this role.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={jdFileInputRef}
            id="jd-file-input"
            type="file"
            accept=".txt,.md,.json,.pdf"
            onChange={handleJdFileUpload}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => jdFileInputRef.current?.click()}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#090C10] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600"
          >
            <Upload className="h-3.5 w-3.5 text-sky-400" />
            Upload JD File
          </button>
          <button
            type="button"
            disabled={isParsingJd}
            onClick={handleAnalyzeJobDescription}
            className="inline-flex min-h-[38px] items-center gap-2 whitespace-nowrap rounded-lg bg-sky-500 px-4 py-1.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-sky-400 disabled:opacity-50"
          >
            {isParsingJd ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Analyzing JD...
              </>
            ) : (
              <>
                <Sparkles className="h-3.5 w-3.5" />
                Analyze Job Description
              </>
            )}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div>
          <label htmlFor="jd-title" className="block text-xs font-medium text-slate-300">
            Target Role Title
          </label>
          <input
            id="jd-title"
            type="text"
            value={jdTitle}
            onChange={(e) => setJdTitle(e.target.value)}
            placeholder="e.g. Senior Cloud / MLOps Engineer"
            className="mt-1.5 w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>

        <div>
          <label htmlFor="jd-company" className="block text-xs font-medium text-slate-300">
            Company Name
          </label>
          <input
            id="jd-company"
            type="text"
            value={jdCompany}
            onChange={(e) => setJdCompany(e.target.value)}
            placeholder="e.g. Vercel, Anthropic, Stripe"
            className="mt-1.5 w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>

        <div>
          <label htmlFor="jd-url" className="block text-xs font-medium text-slate-300">
            Job Posting URL (optional)
          </label>
          <input
            id="jd-url"
            type="url"
            value={jdUrl}
            onChange={(e) => setJdUrl(e.target.value)}
            placeholder="https://company.com/careers/role"
            className="mt-1.5 w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>
      </div>

      <div>
        <label htmlFor="jd-raw-text" className="block text-xs font-medium text-slate-300">
          Job Description & Role Requirements
        </label>
        <textarea
          id="jd-raw-text"
          rows={4}
          value={jdRawText}
          onChange={(e) => setJdRawText(e.target.value)}
          placeholder="Paste the job description text here (responsibilities, required stack, qualifications)..."
          className="mt-1.5 w-full rounded-lg border border-slate-800 bg-[#090C10] p-3 text-xs leading-relaxed text-slate-200 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleSaveJdManual}
            className="min-h-[36px] rounded-lg border border-slate-700 bg-[#090C10] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600 hover:bg-[#1A212D]"
          >
            Save JD Locally
          </button>
          {(jobDescription || jdTitle || jdCompany || jdRawText || jdUrl) && (
            <button
              type="button"
              onClick={() => {
                onSaveJobDescription(null);
                setJdTitle('');
                setJdCompany('');
                setJdUrl('');
                setJdRawText('');
                setJdMustHaveSkills([]);
                setJdResponsibilities([]);
                setJdFocusSummary('');
                setStatusMessage('Cleared saved job description.');
              }}
              className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-800 px-3 py-1.5 text-xs text-slate-400 hover:border-rose-500/40 hover:text-rose-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clear JD
            </button>
          )}
        </div>
        <span className="text-[11px] text-slate-400">
          Stored locally in IndexedDB; automatically tailors Job Interview live answers.
        </span>
      </div>

      {(jdMustHaveSkills.length > 0 || jdResponsibilities.length > 0 || jdFocusSummary) && (
        <div className="grid grid-cols-1 gap-4 border-t border-slate-800/80 pt-4 lg:grid-cols-12">
          <div className="space-y-3 lg:col-span-6">
            {jdMustHaveSkills.length > 0 && (
              <div className="rounded-lg border border-slate-800 bg-[#090C10] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[11px] font-medium uppercase tracking-wider text-sky-400">
                    Required Stack & Resume Overlap
                  </p>
                  {currentProfileSnapshot && (
                    <span className="font-mono text-[11px] text-slate-300 tabular-nums">
                      {jdOverlap.overlapPercent}% match ({jdOverlap.matchedSkills.length}/
                      {jdMustHaveSkills.length})
                    </span>
                  )}
                </div>
                {jdOverlap.matchedSkills.length > 0 && (
                  <p className="text-xs leading-relaxed text-emerald-300">
                    Matched: {jdOverlap.matchedSkills.join(', ')}
                  </p>
                )}
                {jdOverlap.gapSkills.length > 0 && (
                  <p className="text-xs leading-relaxed text-amber-300/90">
                    Highlight / Brush Up: {jdOverlap.gapSkills.join(', ')}
                  </p>
                )}
                {!currentProfileSnapshot && (
                  <p className="text-xs leading-relaxed text-slate-300">
                    {jdMustHaveSkills.join(', ')}
                  </p>
                )}
              </div>
            )}

            {jdFocusSummary && (
              <div className="rounded-lg border border-slate-800 bg-[#090C10] p-3">
                <p className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                  Role Tailoring Strategy
                </p>
                <p className="mt-1 text-xs leading-relaxed text-slate-200">{jdFocusSummary}</p>
              </div>
            )}
          </div>

          {jdResponsibilities.length > 0 && (
            <div className="lg:col-span-6">
              <div className="h-full rounded-lg border border-slate-800 bg-[#090C10] p-3">
                <p className="mb-2 text-[11px] font-medium uppercase tracking-wider text-slate-400">
                  Key Role Expectations
                </p>
                <ul className="space-y-1.5">
                  {jdResponsibilities.map((item, idx) => (
                    <li key={idx} className="flex items-start gap-2 text-xs text-slate-300">
                      <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-sky-400" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-white">
            Personal Resume, Job Description & Call Context
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Stored strictly on your device in IndexedDB so live answers cite your real projects and
            match your target job or consulting brief.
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

      {engagementType === 'interview' && jobDescriptionSection}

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

      {/* Consulting Call Brief & Rate Prep */}
      <section
        aria-label="Consulting Call Brief and Rate Prep"
        className="rounded-xl border border-slate-800 bg-[#11161E] p-4 space-y-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 font-display text-sm font-semibold text-white">
              <Briefcase className="h-4 w-4 text-sky-400" />
              Consulting Call Brief & Rate Prep
            </h3>
            <p className="mt-1 text-xs text-slate-400">
              Paste an expert-network email or client scope to calibrate your hourly rate, draft a
              reply, and ground live consulting answers (NDA-safe).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                onChangeEngagementType(engagementType === 'consulting' ? 'interview' : 'consulting')
              }
              className={`min-h-[38px] rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                engagementType === 'consulting'
                  ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                  : 'border-slate-700 bg-[#090C10] text-slate-300 hover:border-slate-600'
              }`}
            >
              {engagementType === 'consulting' ? 'Consulting Mode Active' : 'Switch to Consulting Mode'}
            </button>
            <button
              type="button"
              disabled={isGeneratingPrep}
              onClick={handleGenerateConsultingPrep}
              className="inline-flex min-h-[38px] items-center gap-2 whitespace-nowrap rounded-lg bg-sky-500 px-4 py-1.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-sky-400 disabled:opacity-50"
            >
              {isGeneratingPrep ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Preparing Brief...
                </>
              ) : (
                <>
                  <Sparkles className="h-3.5 w-3.5" />
                  Analyze Brief & Draft Reply
                </>
              )}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div>
            <label htmlFor="consulting-topic" className="block text-xs font-medium text-slate-300">
              Engagement Topic
            </label>
            <input
              id="consulting-topic"
              type="text"
              value={clientTopic}
              onChange={(e) => setClientTopic(e.target.value)}
              placeholder="e.g. AI Inference Infrastructure Research"
              className="mt-1.5 w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="consulting-companies" className="block text-xs font-medium text-slate-300">
              Target Companies / Vendors
            </label>
            <input
              id="consulting-companies"
              type="text"
              value={targetCompanies}
              onChange={(e) => setTargetCompanies(e.target.value)}
              placeholder="e.g. Prime Intellect, Applied Compute, Tinker"
              className="mt-1.5 w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="consulting-rate" className="block text-xs font-medium text-slate-300">
              Your Typical Hourly Rate ($/hr)
            </label>
            <input
              id="consulting-rate"
              type="text"
              value={hourlyRate}
              onChange={(e) => setHourlyRate(e.target.value)}
              placeholder="e.g. $300/hr (or leave blank for suggestion)"
              className="mt-1.5 w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </div>
        </div>

        <div>
          <label htmlFor="consulting-raw-brief" className="block text-xs font-medium text-slate-300">
            Client Email or Project Brief
          </label>
          <textarea
            id="consulting-raw-brief"
            rows={3}
            value={rawBrief}
            onChange={(e) => setRawBrief(e.target.value)}
            placeholder="Paste an expert-network email or consulting call scope here..."
            className="mt-1.5 w-full rounded-lg border border-slate-800 bg-[#090C10] p-3 text-xs leading-relaxed text-slate-200 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleSaveBriefManual}
              className="min-h-[36px] rounded-lg border border-slate-700 bg-[#090C10] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600 hover:bg-[#1A212D]"
            >
              Save Brief Locally
            </button>
            {(consultingBrief || clientTopic || targetCompanies || rawBrief) && (
              <button
                type="button"
                onClick={() => {
                  onSaveConsultingBrief(null);
                  setClientTopic('');
                  setTargetCompanies('');
                  setHourlyRate('');
                  setRawBrief('');
                  setAdvisorSummary('');
                  setPrepTalkingPoints([]);
                  setRecommendedRateRange('');
                  setReplyDraft('');
                  setStatusMessage('Cleared saved consulting brief.');
                }}
                className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-800 px-3 py-1.5 text-xs text-slate-400 hover:border-rose-500/40 hover:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear Brief
              </button>
            )}
          </div>
          <span className="text-[11px] text-slate-400">
            Confidentiality reminder: cite public benchmarks and independent OSS/cloud work only.
          </span>
        </div>

        {(recommendedRateRange || advisorSummary || prepTalkingPoints.length > 0 || replyDraft) && (
          <div className="grid grid-cols-1 gap-4 border-t border-slate-800/80 pt-4 lg:grid-cols-12">
            <div className="space-y-3 lg:col-span-6">
              {recommendedRateRange && (
                <div className="rounded-lg border border-slate-800 bg-[#090C10] p-3">
                  <p className="text-[11px] font-medium uppercase tracking-wider text-sky-400">
                    Hourly Rate Guidance
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-slate-200">
                    {recommendedRateRange}
                  </p>
                </div>
              )}

              {advisorSummary && (
                <div className="rounded-lg border border-slate-800 bg-[#090C10] p-3">
                  <p className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                    Advisory Angle
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-slate-200">{advisorSummary}</p>
                </div>
              )}

              {prepTalkingPoints.length > 0 && (
                <div className="rounded-lg border border-slate-800 bg-[#090C10] p-3">
                  <p className="mb-2 text-[11px] font-medium uppercase tracking-wider text-slate-400">
                    Key Call Talking Points
                  </p>
                  <ul className="space-y-1.5">
                    {prepTalkingPoints.map((pt, idx) => (
                      <li key={idx} className="flex items-start gap-2 text-xs text-slate-300">
                        <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-sky-400" />
                        <span>{pt}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <div className="lg:col-span-6">
              <div className="flex h-full flex-col rounded-lg border border-slate-800 bg-[#090C10] p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                    Suggested Reply Draft
                  </p>
                  <button
                    type="button"
                    onClick={handleCopyReply}
                    disabled={!replyDraft.trim()}
                    className="inline-flex min-h-[30px] items-center gap-1.5 rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-40"
                  >
                    {copiedReply ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        Copy Reply
                      </>
                    )}
                  </button>
                </div>
                <textarea
                  aria-label="Suggested client reply draft"
                  rows={7}
                  value={replyDraft}
                  onChange={(e) => setReplyDraft(e.target.value)}
                  className="flex-1 w-full rounded border border-slate-800/80 bg-[#11161E] p-2.5 text-xs leading-relaxed text-slate-200 focus:border-sky-500/60 focus:outline-none"
                />
              </div>
            </div>
          </div>
        )}
      </section>

      {engagementType === 'consulting' && jobDescriptionSection}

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

