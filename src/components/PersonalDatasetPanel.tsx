import React, { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FlaskConical,
  Loader2,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  DatasetEntryType,
  PersonalDatasetEntry,
  QuestionCategory,
  ResumeProfile,
} from '../types';
import {
  buildPersonalDatasetEntriesFromResume,
  computeEntryReadiness,
  exportDatasetToCsv,
  exportDatasetToJson,
  isSampleDatasetEntry,
  makeSafeEntryId,
  parseDatasetImport,
  SAMPLE_DATASET_ENTRIES,
  sanitizeDatasetEntry,
} from '../utils/personalDataset';
import { retrieveTopDatasetEntries } from '../utils/hybridRetrieval';
import { getAuthHeaders } from '../firebase';

interface PersonalDatasetPanelProps {
  entries: PersonalDatasetEntry[];
  resume?: ResumeProfile | null;
  onSaveEntry: (entry: PersonalDatasetEntry) => Promise<void> | void;
  onSaveBatch: (entries: PersonalDatasetEntry[]) => Promise<void> | void;
  onDeleteEntry: (id: string) => Promise<void> | void;
  isOnline: boolean;
}

type StudioSubView = 'library' | 'import' | 'simulator';

export const PersonalDatasetPanel: React.FC<PersonalDatasetPanelProps> = ({
  entries,
  resume,
  onSaveEntry,
  onSaveBatch,
  onDeleteEntry,
  isOnline,
}) => {
  const [subView, setSubView] = useState<StudioSubView>('library');
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | DatasetEntryType>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | QuestionCategory>('all');

  // Editor state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showEditor, setShowEditor] = useState(false);
  const [entryType, setEntryType] = useState<DatasetEntryType>('qa');
  const [category, setCategory] = useState<QuestionCategory>('technical');
  const [title, setTitle] = useState('');
  const [companyOrProject, setCompanyOrProject] = useState('');
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [situation, setSituation] = useState('');
  const [task, setTask] = useState('');
  const [action, setAction] = useState('');
  const [result, setResult] = useState('');
  const [pinnedFactsInput, setPinnedFactsInput] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [triggerPromptsInput, setTriggerPromptsInput] = useState('');
  const [priorityWeight, setPriorityWeight] = useState(1.2);

  // Import state
  const [importText, setImportText] = useState('');
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [previewEntries, setPreviewEntries] = useState<PersonalDatasetEntry[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Simulator state
  const [simQuery, setSimQuery] = useState('');
  const [simResults, setSimResults] = useState<ReturnType<typeof retrieveTopDatasetEntries>>([]);
  const [hasRunSim, setHasRunSim] = useState(false);

  // Indexing / action status
  const [isSaving, setIsSaving] = useState(false);
  const [isIndexing, setIsIndexing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const stats = useMemo(() => {
    const qaCount = entries.filter((e) => e.entryType === 'qa').length;
    const starCount = entries.filter((e) => e.entryType === 'star').length;
    const indexedCount = entries.filter((e) => e.embedding && e.embedding.length >= 16).length;
    const readyCount = entries.filter((e) => computeEntryReadiness(e).ready).length;
    return { total: entries.length, qaCount, starCount, indexedCount, readyCount };
  }, [entries]);

  const sampleEntries = useMemo(
    () => entries.filter((e) => isSampleDatasetEntry(e)),
    [entries]
  );

  const hasRealResume = Boolean(
    resume &&
      (resume.summary?.trim() ||
        resume.projects.length > 0 ||
        (resume.fullName && resume.fullName.trim().toLowerCase() !== 'candidate'))
  );

  const filteredEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((e) => {
      if (typeFilter !== 'all' && e.entryType !== typeFilter) return false;
      if (categoryFilter !== 'all' && e.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        e.title.toLowerCase().includes(q) ||
        e.question.toLowerCase().includes(q) ||
        e.answer.toLowerCase().includes(q) ||
        e.companyOrProject.toLowerCase().includes(q) ||
        e.tags.some((t) => t.toLowerCase().includes(q)) ||
        e.pinnedFacts.some((f) => f.toLowerCase().includes(q))
      );
    });
  }, [categoryFilter, entries, searchQuery, typeFilter]);

  const resetEditor = (nextType: DatasetEntryType = 'qa') => {
    setEditingId(null);
    setEntryType(nextType);
    setCategory(nextType === 'star' ? 'behavioral' : 'technical');
    setTitle('');
    setCompanyOrProject('');
    setQuestion('');
    setAnswer('');
    setSituation('');
    setTask('');
    setAction('');
    setResult('');
    setPinnedFactsInput('');
    setTagsInput('');
    setTriggerPromptsInput('');
    setPriorityWeight(1.2);
  };

  const openEditorForNew = (kind: DatasetEntryType) => {
    resetEditor(kind);
    setShowEditor(true);
    setSubView('library');
    setError(null);
  };

  const openEditorForExisting = (entry: PersonalDatasetEntry) => {
    setEditingId(entry.id);
    setEntryType(entry.entryType);
    setCategory(entry.category);
    setTitle(entry.title);
    setCompanyOrProject(entry.companyOrProject);
    setQuestion(entry.question);
    setAnswer(entry.answer);
    setSituation(entry.situation);
    setTask(entry.task);
    setAction(entry.action);
    setResult(entry.result);
    setPinnedFactsInput(entry.pinnedFacts.join('; '));
    setTagsInput(entry.tags.join(', '));
    setTriggerPromptsInput(entry.triggerPrompts.join('\n'));
    setPriorityWeight(entry.priorityWeight);
    setShowEditor(true);
    setSubView('library');
    setError(null);
  };

  const embedBatchIfOnline = async (
    targetEntries: PersonalDatasetEntry[]
  ): Promise<PersonalDatasetEntry[]> => {
    if (!isOnline || targetEntries.length === 0) return targetEntries;
    try {
      const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
      const chunkSize = 30;
      const vectorMap = new Map<string, { embedding: number[]; modelUsed: string }>();

      for (let i = 0; i < targetEntries.length; i += chunkSize) {
        const chunk = targetEntries.slice(i, i + chunkSize);
        const res = await fetch('/api/dataset/embed', {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(12000),
          body: JSON.stringify({ entries: chunk }),
        });
        if (!res.ok) break;
        const data = (await res.json()) as {
          vectors?: Array<{ id: string; embedding: number[]; modelUsed: string }>;
        };
        for (const v of data.vectors || []) {
          if (v.id && Array.isArray(v.embedding) && v.embedding.length > 0) {
            vectorMap.set(v.id, { embedding: v.embedding, modelUsed: v.modelUsed });
          }
        }
      }

      return targetEntries.map((e) => {
        const hit = vectorMap.get(e.id);
        return hit ? { ...e, embedding: hit.embedding, embeddingModel: hit.modelUsed } : e;
      });
    } catch {
      return targetEntries;
    }
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);

    if (!title.trim()) {
      setError('Enter a concise title for this entry.');
      return;
    }
    if (entryType === 'qa' && !answer.trim()) {
      setError('Enter your canonical personal answer for this Q&A entry.');
      return;
    }
    if (entryType === 'star' && !action.trim() && !result.trim() && !answer.trim()) {
      setError('Add STAR Actions and measurable Result before saving.');
      return;
    }

    setIsSaving(true);
    try {
      const draft = sanitizeDatasetEntry({
        id: editingId || makeSafeEntryId(entryType),
        entryType,
        category,
        title: title.trim(),
        companyOrProject: companyOrProject.trim(),
        question: question.trim(),
        answer: answer.trim(),
        situation: situation.trim(),
        task: task.trim(),
        action: action.trim(),
        result: result.trim(),
        pinnedFacts: pinnedFactsInput
          .split(/[;\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
        tags: tagsInput
          .split(/[,;\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
        triggerPrompts: triggerPromptsInput
          .split(/\n/)
          .map((s) => s.trim())
          .filter(Boolean),
        priorityWeight,
        updatedAt: Date.now(),
      });

      const [embedded] = await embedBatchIfOnline([draft]);
      await onSaveEntry(embedded);
      setShowEditor(false);
      resetEditor(entryType);
      setNotice(
        embedded.embedding?.length
          ? `Saved "${embedded.title}" and indexed with Gemini Embedding-2.`
          : `Saved "${embedded.title}" to your private vault.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save entry.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleIndexPending = async () => {
    if (!isOnline) {
      setError('Vector indexing requires an active internet connection.');
      return;
    }
    const unindexed = entries.filter((e) => !e.embedding || e.embedding.length < 16);
    if (unindexed.length === 0) {
      setNotice('All entries in your private dataset already have semantic vectors indexed.');
      return;
    }
    setIsIndexing(true);
    setError(null);
    setNotice(null);
    try {
      const enriched = await embedBatchIfOnline(unindexed);
      const newlyIndexed = enriched.filter((e) => e.embedding && e.embedding.length >= 16);
      if (newlyIndexed.length === 0) {
        throw new Error('Embedding service unavailable right now. Lexical BM25 search remains active.');
      }
      await onSaveBatch(newlyIndexed);
      setNotice(`Indexed ${newlyIndexed.length} personal entries with Gemini Embedding-2.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Indexing failed.');
    } finally {
      setIsIndexing(false);
    }
  };

  const handleLoadSamplePack = async () => {
    setError(null);
    setNotice(null);
    setIsIndexing(true);
    try {
      const existingIds = new Set(entries.map((e) => e.id));
      const freshSamples = SAMPLE_DATASET_ENTRIES.map((s) =>
        existingIds.has(s.id) ? { ...s, id: makeSafeEntryId(s.entryType) } : s
      );
      const enriched = await embedBatchIfOnline(freshSamples);
      await onSaveBatch(enriched);
      setNotice(`Added ${enriched.length} sample Q&A and STAR stories to your vault.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to add sample pack.');
    } finally {
      setIsIndexing(false);
    }
  };

  const handleRemoveSampleEntries = async () => {
    if (sampleEntries.length === 0) return;
    setError(null);
    setNotice(null);
    setIsIndexing(true);
    try {
      for (const sample of sampleEntries) {
        await onDeleteEntry(sample.id);
      }
      setNotice(
        `Removed ${sampleEntries.length} demo sample ${
          sampleEntries.length === 1 ? 'entry' : 'entries'
        } so answers stay strictly grounded in your profile.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to remove demo sample entries.');
    } finally {
      setIsIndexing(false);
    }
  };

  const handleGenerateFromResume = async () => {
    if (!resume || !hasRealResume) {
      setError('Upload or import your Resume & Projects first so entries reflect your real background.');
      return;
    }
    setError(null);
    setNotice(null);
    setIsIndexing(true);
    try {
      const generated = buildPersonalDatasetEntriesFromResume(resume);
      if (generated.length === 0) {
        throw new Error('Add a summary, skills, or projects in Resume & Profile first.');
      }
      const enriched = await embedBatchIfOnline(generated);
      await onSaveBatch(enriched);
      setNotice(
        `Generated ${enriched.length} verified Q&A and STAR entries from your ${
          resume.targetRole || 'Resume'
        } profile.`
      );
      setSubView('library');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to generate entries from resume.');
    } finally {
      setIsIndexing(false);
    }
  };

  const handleParsePreview = () => {
    setError(null);
    const parsed = parseDatasetImport(importText);
    setPreviewEntries(parsed.entries);
    setImportWarnings(parsed.warnings);
    if (parsed.entries.length === 0 && parsed.warnings.length === 0) {
      setImportWarnings(['No Q&A or STAR rows detected. Check formatting and try again.']);
    }
  };

  const handleFileImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setImportText(text);
    const hint = file.name.endsWith('.json')
      ? 'json'
      : file.name.endsWith('.csv')
      ? 'csv'
      : 'markdown';
    const parsed = parseDatasetImport(text, hint);
    setPreviewEntries(parsed.entries);
    setImportWarnings(parsed.warnings);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleCommitImport = async () => {
    if (previewEntries.length === 0) return;
    setIsIndexing(true);
    setError(null);
    setNotice(null);
    try {
      const enriched = await embedBatchIfOnline(previewEntries);
      await onSaveBatch(enriched);
      setNotice(
        `Imported ${enriched.length} entries into your private vault${
          enriched.some((e) => e.embedding?.length) ? ' and indexed embeddings' : ''
        }.`
      );
      setPreviewEntries([]);
      setImportText('');
      setImportWarnings([]);
      setSubView('library');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bulk import failed.');
    } finally {
      setIsIndexing(false);
    }
  };

  const handleRunSimulator = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!simQuery.trim()) return;
    let queryVec: number[] | null = null;
    if (isOnline && entries.some((item) => item.embedding?.length)) {
      try {
        const res = await fetch('/api/dataset/embed', {
          method: 'POST',
          headers: await getAuthHeaders({ 'Content-Type': 'application/json' }),
          signal: AbortSignal.timeout(4000),
          body: JSON.stringify({ entries: [{ id: 'sim-query', text: simQuery.trim() }] }),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            vectors?: Array<{ embedding?: number[] }>;
          };
          queryVec = data.vectors?.[0]?.embedding || null;
        }
      } catch {
        queryVec = null;
      }
    }
    const matches = retrieveTopDatasetEntries({
      query: simQuery.trim(),
      queryEmbedding: queryVec,
      entries,
      topK: 3,
      minScore: 0.05,
    });
    setSimResults(matches);
    setHasRunSim(true);
  };

  const downloadFile = (filename: string, content: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5">
      {/* Header & Summary Strip */}
      <div className="rounded-xl border border-slate-800 bg-[#11161E] p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-4">
          <div className="space-y-1">
            <h1 className="font-display text-lg font-semibold text-white">
              Personal Q&amp;A &amp; STAR Dataset Studio
            </h1>
            <p className="text-xs text-slate-400 max-w-2xl">
              Train Kestrel on your verified stories, metrics, and technical viewpoints. Top
              matching entries retrieve in milliseconds during live calls to keep answers accurate
              and consistent.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleGenerateFromResume()}
              disabled={isIndexing || !hasRealResume}
              title={
                hasRealResume
                  ? 'Create verified intro Q&A and project STAR stories from your Resume & Portfolio'
                  : 'Upload or import your Resume / GitHub / Portfolio first'
              }
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-40"
            >
              {isIndexing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              Generate from My Resume
            </button>
            <button
              type="button"
              onClick={() => openEditorForNew('qa')}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Q&amp;A Pair
            </button>
            <button
              type="button"
              onClick={() => openEditorForNew('star')}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#090C10] px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600"
            >
              <Plus className="h-3.5 w-3.5 text-sky-400" />
              Add STAR Story
            </button>
          </div>
        </div>

        {/* Tabular Stats Row (no nested cards or pills) */}
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-5 text-xs">
          <div>
            <p className="text-slate-400">Total Entries</p>
            <p className="mt-0.5 font-mono text-base font-semibold text-white tabular-nums">
              {stats.total}
            </p>
          </div>
          <div>
            <p className="text-slate-400">Q&amp;A Pairs</p>
            <p className="mt-0.5 font-mono text-base font-semibold text-slate-200 tabular-nums">
              {stats.qaCount}
            </p>
          </div>
          <div>
            <p className="text-slate-400">STAR Stories</p>
            <p className="mt-0.5 font-mono text-base font-semibold text-slate-200 tabular-nums">
              {stats.starCount}
            </p>
          </div>
          <div>
            <p className="text-slate-400">Vector Indexed</p>
            <p className="mt-0.5 font-mono text-base font-semibold text-sky-400 tabular-nums">
              {stats.indexedCount}/{stats.total}
            </p>
          </div>
          <div>
            <p className="text-slate-400">Metric Ready</p>
            <p className="mt-0.5 font-mono text-base font-semibold text-emerald-400 tabular-nums">
              {stats.readyCount}/{stats.total}
            </p>
          </div>
        </div>

        {/* Sub-view Switcher + Secondary Utilities */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800/80 pt-3">
          <div className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-[#090C10] p-1">
            {(
              [
                { id: 'library', label: 'Dataset Vault' },
                { id: 'import', label: 'Bulk Import (CSV / JSON / MD)' },
                { id: 'simulator', label: 'Retrieval Dry Run' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubView(tab.id)}
                className={`min-h-[34px] rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                  subView === tab.id
                    ? 'bg-[#1A212D] text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {stats.total > 0 && stats.indexedCount < stats.total && (
              <button
                type="button"
                onClick={() => void handleIndexPending()}
                disabled={isIndexing || !isOnline}
                className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1 text-xs font-medium text-sky-300 hover:bg-sky-500/20 disabled:opacity-50"
              >
                {isIndexing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" />
                )}
                Index {stats.total - stats.indexedCount} Vectors
              </button>
            )}
            {stats.total > 0 && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    downloadFile(
                      'kestrel-personal-dataset.json',
                      exportDatasetToJson(entries),
                      'application/json'
                    )
                  }
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-800 bg-[#090C10] px-2.5 py-1 text-xs text-slate-300 hover:border-slate-700 hover:text-white"
                >
                  <Download className="h-3.5 w-3.5" />
                  JSON
                </button>
                <button
                  type="button"
                  onClick={() =>
                    downloadFile(
                      'kestrel-personal-dataset.csv',
                      exportDatasetToCsv(entries),
                      'text/csv'
                    )
                  }
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-800 bg-[#090C10] px-2.5 py-1 text-xs text-slate-300 hover:border-slate-700 hover:text-white"
                >
                  <Download className="h-3.5 w-3.5" />
                  CSV
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {notice && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-lg border border-sky-500/30 bg-sky-950/20 px-4 py-2.5 text-xs text-sky-200"
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-sky-300 hover:text-white"
          >
            Dismiss
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-rose-500/40 bg-rose-950/30 px-4 py-2.5 text-xs text-rose-200"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-rose-300 hover:text-white"
          >
            Dismiss
          </button>
        </div>
      )}

      {sampleEntries.length > 0 && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-950/25 px-4 py-3 text-xs text-amber-200"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div className="space-y-0.5">
              <p className="font-medium text-amber-100">
                {sampleEntries.length} built-in demo sample{' '}
                {sampleEntries.length === 1 ? 'entry' : 'entries'} detected (Horizon Cloud /
                Meridian Pay)
              </p>
              <p className="text-[11px] text-amber-200/80">
                {hasRealResume
                  ? 'Kestrel automatically skips demo samples during live answers while your resume is loaded. Remove them permanently for a clean vault.'
                  : 'Remove demo samples or generate real entries from your resume so answers never reference fictional employers.'}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {hasRealResume && (
              <button
                type="button"
                onClick={() => void handleGenerateFromResume()}
                disabled={isIndexing}
                className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-xs font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Generate from My Resume
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleRemoveSampleEntries()}
              disabled={isIndexing}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-amber-400/50 bg-amber-500/20 px-3 py-1 text-xs font-semibold text-amber-100 hover:bg-amber-500/30 disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Remove Demo Samples
            </button>
          </div>
        </div>
      )}

      {/* Create / Edit Entry Form */}
      {subView === 'library' && showEditor && (
        <form
          onSubmit={handleSaveForm}
          className="rounded-xl border border-slate-800 bg-[#11161E] p-4 sm:p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <h2 className="font-display text-sm font-semibold text-white">
              {editingId ? 'Edit Personal Entry' : 'New Personal Dataset Entry'}
            </h2>
            <div className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-[#090C10] p-1">
              {(
                [
                  { id: 'qa', label: 'Q&A Pair' },
                  { id: 'star', label: 'STAR Story' },
                ] as const
              ).map((kind) => (
                <button
                  key={kind.id}
                  type="button"
                  onClick={() => setEntryType(kind.id)}
                  className={`min-h-[30px] rounded px-3 text-xs font-medium ${
                    entryType === kind.id
                      ? 'bg-[#1A212D] text-sky-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {kind.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="space-y-1 text-xs text-slate-300">
              <span>Entry Title *</span>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={
                  entryType === 'star'
                    ? 'e.g. Payments Checkout Latency Cut'
                    : 'e.g. Designing Idempotent Billing APIs'
                }
                className="w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </label>

            <label className="space-y-1 text-xs text-slate-300">
              <span>Company / Project</span>
              <input
                type="text"
                value={companyOrProject}
                onChange={(e) => setCompanyOrProject(e.target.value)}
                placeholder="e.g. Horizon Cloud"
                className="w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </label>

            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1 text-xs text-slate-300">
                <span>Category</span>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value as QuestionCategory)}
                  className="w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-2.5 text-xs text-white focus:border-sky-500/60 focus:outline-none"
                >
                  <option value="technical">Technical</option>
                  <option value="behavioral">Behavioral</option>
                  <option value="system_design">System Design</option>
                  <option value="advisory">Advisory</option>
                </select>
              </label>

              <label className="space-y-1 text-xs text-slate-300">
                <span>Weight ({priorityWeight.toFixed(1)}x)</span>
                <input
                  type="range"
                  min={0.5}
                  max={2.0}
                  step={0.1}
                  value={priorityWeight}
                  onChange={(e) => setPriorityWeight(Number(e.target.value))}
                  className="mt-2.5 w-full accent-sky-400"
                />
              </label>
            </div>
          </div>

          <label className="block space-y-1 text-xs text-slate-300">
            <span>Primary Interview Question</span>
            <input
              type="text"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder={
                entryType === 'star'
                  ? 'e.g. Tell me about a time you resolved a difficult production bottleneck.'
                  : 'e.g. How do you guarantee idempotent writes during flaky retries?'
              }
              className="w-full min-h-[40px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </label>

          {entryType === 'star' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs text-slate-300">
                <span>Situation</span>
                <textarea
                  rows={2}
                  value={situation}
                  onChange={(e) => setSituation(e.target.value)}
                  placeholder="Context, scale, and problem urgency..."
                  className="w-full rounded-lg border border-slate-800 bg-[#090C10] p-2.5 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                />
              </label>
              <label className="space-y-1 text-xs text-slate-300">
                <span>Task</span>
                <textarea
                  rows={2}
                  value={task}
                  onChange={(e) => setTask(e.target.value)}
                  placeholder="Your personal responsibility and target goal..."
                  className="w-full rounded-lg border border-slate-800 bg-[#090C10] p-2.5 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                />
              </label>
              <label className="space-y-1 text-xs text-slate-300">
                <span>Action</span>
                <textarea
                  rows={3}
                  value={action}
                  onChange={(e) => setAction(e.target.value)}
                  placeholder="Concrete technical or leadership actions YOU executed..."
                  className="w-full rounded-lg border border-slate-800 bg-[#090C10] p-2.5 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                />
              </label>
              <label className="space-y-1 text-xs text-slate-300">
                <span>Result (Quantified)</span>
                <textarea
                  rows={3}
                  value={result}
                  onChange={(e) => setResult(e.target.value)}
                  placeholder="Measurable latency, revenue, reliability, or delivery numbers..."
                  className="w-full rounded-lg border border-slate-800 bg-[#090C10] p-2.5 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                />
              </label>
            </div>
          )}

          <label className="block space-y-1 text-xs text-slate-300">
            <span>
              {entryType === 'star'
                ? 'Preferred Spoken Opener (Optional — synthesized from STAR if blank)'
                : 'Canonical Spoken Answer *'}
            </span>
            <textarea
              rows={3}
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              placeholder="Write in natural first-person phrasing (~80–120 words) referencing your exact project and numbers..."
              className="w-full rounded-lg border border-slate-800 bg-[#090C10] p-3 text-xs leading-relaxed text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="space-y-1 text-xs text-slate-300">
              <span>Pinned Facts / Metrics (semicolon separated)</span>
              <input
                type="text"
                value={pinnedFactsInput}
                onChange={(e) => setPinnedFactsInput(e.target.value)}
                placeholder="45k events/sec; p99 420ms -> 95ms"
                className="w-full min-h-[38px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </label>
            <label className="space-y-1 text-xs text-slate-300">
              <span>Skill Tags (comma separated)</span>
              <input
                type="text"
                value={tagsInput}
                onChange={(e) => setTagsInput(e.target.value)}
                placeholder="Go, Kafka, Redis, Latency"
                className="w-full min-h-[38px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </label>
            <label className="space-y-1 text-xs text-slate-300">
              <span>Alternate Trigger Prompts (1 per line)</span>
              <textarea
                rows={2}
                value={triggerPromptsInput}
                onChange={(e) => setTriggerPromptsInput(e.target.value)}
                placeholder={'Tell me about a tough scaling bug\nDescribe a latency win'}
                className="w-full rounded-lg border border-slate-800 bg-[#090C10] p-2 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </label>
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-slate-800 pt-3">
            <button
              type="button"
              onClick={() => setShowEditor(false)}
              className="min-h-[38px] rounded-lg border border-slate-700 px-3.5 py-1.5 text-xs text-slate-300 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-sky-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
            >
              {isSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {editingId ? 'Save Changes' : 'Save & Index Entry'}
            </button>
          </div>
        </form>
      )}

      {/* Sub-view 1: Dataset Library Table */}
      {subView === 'library' && (
        <div className="rounded-xl border border-slate-800 bg-[#11161E]">
          {/* Filter / Search Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 p-3.5">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search stories, metrics, technologies, or questions..."
                aria-label="Search personal dataset"
                className="w-full min-h-[38px] rounded-lg border border-slate-800 bg-[#090C10] pl-9 pr-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-slate-800 bg-[#090C10] p-0.5 text-xs">
                {(['all', 'qa', 'star'] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setTypeFilter(t)}
                    className={`min-h-[30px] rounded px-2.5 font-medium ${
                      typeFilter === t ? 'bg-[#1A212D] text-white' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {t === 'all' ? 'All Types' : t.toUpperCase()}
                  </button>
                ))}
              </div>

              <select
                value={categoryFilter}
                onChange={(e) =>
                  setCategoryFilter(e.target.value as 'all' | QuestionCategory)
                }
                aria-label="Filter by category"
                className="min-h-[34px] rounded-lg border border-slate-800 bg-[#090C10] px-2.5 text-xs text-slate-200 focus:outline-none"
              >
                <option value="all">All Categories</option>
                <option value="technical">Technical</option>
                <option value="behavioral">Behavioral</option>
                <option value="system_design">System Design</option>
                <option value="advisory">Advisory</option>
              </select>
            </div>
          </div>

          {/* Empty State vs Populated Table */}
          {entries.length === 0 ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-sm font-medium text-slate-200">
                Your personal Q&amp;A and STAR story bank is empty
              </p>
              <p className="text-xs text-slate-400 max-w-md mx-auto leading-relaxed">
                Add your real project stories with quantified metrics or import a CSV/JSON/Markdown
                sheet. Kestrel indexes each entry privately for your account.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                {hasRealResume && (
                  <button
                    type="button"
                    onClick={() => void handleGenerateFromResume()}
                    disabled={isIndexing}
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    Generate from My Resume
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => openEditorForNew('star')}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-sky-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Log First STAR Story
                </button>
                <button
                  type="button"
                  onClick={() => void handleLoadSamplePack()}
                  disabled={isIndexing}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#090C10] px-4 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600"
                >
                  Load Sample Pack (2 Entries)
                </button>
              </div>
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-400">
              No dataset entries match "{searchQuery}".
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-400">
                    <th className="py-2.5 pl-4 pr-3 font-medium">Type</th>
                    <th className="py-2.5 px-3 font-medium">Title &amp; Pinned Context</th>
                    <th className="py-2.5 px-3 font-medium">Category</th>
                    <th className="py-2.5 px-3 font-medium text-right">Readiness</th>
                    <th className="py-2.5 px-3 font-medium text-right">Index</th>
                    <th className="py-2.5 pl-3 pr-4 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {filteredEntries.map((entry) => {
                    const readiness = computeEntryReadiness(entry);
                    const isSample = isSampleDatasetEntry(entry);
                    return (
                      <tr
                        key={entry.id}
                        className="hover:bg-[#161C26]/70 transition-colors"
                      >
                        <td className="py-2.5 pl-4 pr-3 font-mono text-[11px] text-sky-400 whitespace-nowrap align-top">
                          {entry.entryType.toUpperCase()}
                        </td>
                        <td className="py-2.5 px-3 align-top max-w-md">
                          <p className="font-medium text-white truncate">
                            {entry.title}
                            {isSample && (
                              <span className="ml-2 font-mono text-[10px] uppercase tracking-wider text-amber-400">
                                [Demo Sample]
                              </span>
                            )}
                          </p>
                          <p className="mt-0.5 text-[11px] text-slate-400 truncate">
                            {[
                              entry.companyOrProject,
                              entry.pinnedFacts
                                .filter(
                                  (f) =>
                                    f.trim().toLowerCase() !==
                                    entry.companyOrProject.trim().toLowerCase()
                                )
                                .slice(0, 2)
                                .join(' · '),
                            ]
                              .filter(Boolean)
                              .join(' · ') || entry.question}
                          </p>
                          {readiness.warnings.length > 0 && (
                            <p className="mt-0.5 text-[11px] text-amber-400">
                              {readiness.warnings[0]}
                            </p>
                          )}
                        </td>
                        <td className="py-2.5 px-3 capitalize text-slate-300 whitespace-nowrap align-top">
                          {entry.category.replace('_', ' ')}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap align-top">
                          <span
                            className={
                              readiness.ready ? 'text-emerald-400' : 'text-amber-400'
                            }
                          >
                            {readiness.score}%
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right whitespace-nowrap align-top">
                          {readiness.indexed ? (
                            <span className="inline-flex items-center gap-1 text-emerald-400">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              Vector
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-slate-400">
                              <AlertCircle className="h-3.5 w-3.5 text-amber-400" />
                              Lexical
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 pl-3 pr-4 text-right whitespace-nowrap align-top">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => openEditorForExisting(entry)}
                              aria-label={`Edit ${entry.title}`}
                              className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void onDeleteEntry(entry.id)}
                              aria-label={`Delete ${entry.title}`}
                              className="rounded p-1.5 text-slate-400 hover:bg-rose-950/50 hover:text-rose-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Sub-view 2: Bulk Importer */}
      {subView === 'import' && (
        <div className="rounded-xl border border-slate-800 bg-[#11161E] p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-sm font-semibold text-white">
                Bulk Import Q&amp;A Pairs &amp; STAR Story Banks
              </h2>
              <p className="text-xs text-slate-400">
                Upload or paste CSV, JSON, or Markdown (`## Title` + `Question:`/`Answer:` or
                `Situation:`/`Task:`/`Action:`/`Result:`).
              </p>
            </div>

            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.json,.md,.markdown,.txt"
                onChange={handleFileImport}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#090C10] px-3.5 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600"
              >
                <Upload className="h-3.5 w-3.5 text-sky-400" />
                Upload File (.csv / .json / .md)
              </button>
            </div>
          </div>

          <textarea
            rows={7}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder={`Paste CSV, JSON, or Markdown here...\n\nExample Markdown:\n## Cut API Latency 77%\nCategory: behavioral\nCompany: Horizon Cloud\nSituation: Ingestion API p99 spiked to 420ms at 45k events/sec.\nTask: Stabilize below 120ms in 3 weeks.\nAction: Added Redis write-through batching and Kafka backpressure.\nResult: Reduced p99 to 95ms and DB CPU by 38%.\nMetrics: 45k events/sec; p99 95ms; 38% DB CPU reduction`}
            className="w-full rounded-lg border border-slate-800 bg-[#090C10] p-3 font-mono text-xs leading-relaxed text-slate-200 placeholder:text-slate-600 focus:border-sky-500/60 focus:outline-none"
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              onClick={handleParsePreview}
              disabled={!importText.trim()}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-700 bg-[#090C10] px-4 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600 disabled:opacity-50"
            >
              Preview Parsed Entries
            </button>

            {previewEntries.length > 0 && (
              <button
                type="button"
                onClick={() => void handleCommitImport()}
                disabled={isIndexing}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-sky-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
              >
                {isIndexing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Import &amp; Index {previewEntries.length}{' '}
                {previewEntries.length === 1 ? 'Entry' : 'Entries'}
              </button>
            )}
          </div>

          {importWarnings.length > 0 && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-950/20 p-3 text-xs text-amber-200 space-y-1">
              {importWarnings.map((w, i) => (
                <p key={i}>{w}</p>
              ))}
            </div>
          )}

          {previewEntries.length > 0 && (
            <div className="border-t border-slate-800 pt-3 space-y-2">
              <p className="text-xs font-medium text-slate-300">
                Preview ({previewEntries.length} valid entries ready)
              </p>
              <div className="max-h-60 overflow-y-auto divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-[#090C10]">
                {previewEntries.map((item) => (
                  <div key={item.id} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                    <div className="min-w-0">
                      <p className="font-medium text-white truncate">
                        [{item.entryType.toUpperCase()}] {item.title}
                      </p>
                      <p className="text-[11px] text-slate-400 truncate">
                        {item.companyOrProject || item.question || item.result}
                      </p>
                    </div>
                    <span className="font-mono text-[11px] text-sky-400 shrink-0 tabular-nums">
                      {computeEntryReadiness(item).score}%
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Sub-view 3: Retrieval Dry-Run Simulator */}
      {subView === 'simulator' && (
        <div className="rounded-xl border border-slate-800 bg-[#11161E] p-4 sm:p-5 space-y-4">
          <div>
            <h2 className="font-display text-sm font-semibold text-white">
              Hybrid Retrieval Dry-Run Simulator
            </h2>
            <p className="text-xs text-slate-400">
              Test any sample interview question to verify which Q&amp;A pairs or STAR stories
              rank in the top 3 before going live.
            </p>
          </div>

          <form onSubmit={handleRunSimulator} className="flex flex-col gap-2 sm:flex-row">
            <input
              type="text"
              value={simQuery}
              onChange={(e) => setSimQuery(e.target.value)}
              placeholder="e.g. Tell me about a production latency bottleneck you solved..."
              className="flex-1 min-h-[42px] rounded-lg border border-slate-800 bg-[#090C10] px-3 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!simQuery.trim() || entries.length === 0}
              className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
            >
              <FlaskConical className="h-3.5 w-3.5" />
              Test Retrieval
            </button>
          </form>

          {hasRunSim && (
            <div className="space-y-2.5 border-t border-slate-800 pt-3">
              {simResults.length === 0 ? (
                <p className="text-xs text-amber-300">
                  No strong dataset match found above threshold. Kestrel will answer from your
                  resume and technical baseline cleanly without fabricating stories.
                </p>
              ) : (
                simResults.map((match, idx) => (
                  <div
                    key={match.entry.id}
                    className="rounded-lg border border-slate-800 bg-[#090C10] p-3 space-y-1.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-white">
                        #{idx + 1} · {match.entry.title}
                      </span>
                      <span className="font-mono text-[11px] text-sky-400 tabular-nums">
                        Hybrid {(match.score * 100).toFixed(0)}% · Vec{' '}
                        {(match.semanticScore * 100).toFixed(0)}% · BM25{' '}
                        {(match.lexicalScore * 100).toFixed(0)}%
                      </span>
                    </div>
                    {match.citation.matchedTerms.length > 0 && (
                      <p className="text-[11px] text-slate-400">
                        Matched terms: {match.citation.matchedTerms.join(', ')}
                      </p>
                    )}
                    {match.entry.pinnedFacts.length > 0 && (
                      <p className="text-[11px] text-emerald-400">
                        Pinned facts: {match.entry.pinnedFacts.join(' · ')}
                      </p>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
