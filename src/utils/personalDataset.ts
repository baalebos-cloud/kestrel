import type {
  DatasetEntryType,
  PersonalDatasetEntry,
  QuestionCategory,
} from '../types.ts';
import { normalizeStringList, safeTrimmedString } from './profileSanitizer.ts';

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have',
  'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'me', 'my', 'of', 'on',
  'or', 'our', 'out', 'should', 'so', 'such', 'tell', 'that', 'the', 'their',
  'them', 'then', 'there', 'these', 'they', 'this', 'to', 'us', 'was', 'we',
  'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with',
  'would', 'you', 'your', 'about', 'time', 'describe', 'explain', 'walk',
  'through', 'example', 'share',
]);

export function tokenizeLexical(text: string, maxTokens = 48): string[] {
  const clean = safeTrimmedString(text)
    .toLowerCase()
    .replace(/[^a-z0-9+.#/_-]+/g, ' ');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of clean.split(/\s+/)) {
    const token = raw.replace(/^[._-]+|[._-]+$/g, '');
    if (!token || token.length < 2 || STOP_WORDS.has(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= maxTokens) break;
  }
  return out;
}

export function normalizeCategoryValue(
  raw: unknown,
  entryType: DatasetEntryType = 'qa',
  textHint = ''
): QuestionCategory {
  const s = safeTrimmedString(raw).toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'technical' || s === 'coding' || s === 'tech') return 'technical';
  if (s === 'behavioral' || s === 'star' || s === 'leadership') return 'behavioral';
  if (s === 'system_design' || s === 'architecture' || s === 'design') return 'system_design';
  if (s === 'advisory' || s === 'consulting') return 'advisory';

  if (entryType === 'star') return 'behavioral';
  const lower = textHint.toLowerCase();
  if (/\b(design|architect|scale|throughput|latency|sharding|queue|cache)\b/.test(lower)) {
    return 'system_design';
  }
  if (/\b(conflict|stakeholder|team|mentor|deadline|mistake|leadership|disagree)\b/.test(lower)) {
    return 'behavioral';
  }
  return 'technical';
}

export function buildEntrySearchableText(entry: Partial<PersonalDatasetEntry>): string {
  return [
    safeTrimmedString(entry.title),
    safeTrimmedString(entry.companyOrProject),
    safeTrimmedString(entry.question),
    safeTrimmedString(entry.answer),
    safeTrimmedString(entry.situation),
    safeTrimmedString(entry.task),
    safeTrimmedString(entry.action),
    safeTrimmedString(entry.result),
    normalizeStringList(entry.pinnedFacts, 12).join(' '),
    normalizeStringList(entry.tags, 12).join(' '),
    normalizeStringList(entry.triggerPrompts, 10).join(' '),
  ]
    .filter(Boolean)
    .join('\n');
}

export function makeSafeEntryId(prefix = 'ds'): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now()}-${rand}`.replace(/[^a-zA-Z0-9_-]/g, '');
}

export function sanitizeDatasetEntry(
  raw: Record<string, unknown>,
  defaults: Partial<PersonalDatasetEntry> = {}
): PersonalDatasetEntry {
  const now = Date.now();
  const rawType = safeTrimmedString(raw.entryType ?? raw.type ?? defaults.entryType).toLowerCase();
  const hasStarFields = Boolean(
    safeTrimmedString(raw.situation) ||
      safeTrimmedString(raw.task) ||
      safeTrimmedString(raw.action) ||
      safeTrimmedString(raw.result)
  );
  const entryType: DatasetEntryType =
    rawType === 'star' || (rawType !== 'qa' && hasStarFields) ? 'star' : 'qa';

  const title =
    safeTrimmedString(raw.title ?? defaults.title).slice(0, 200) ||
    safeTrimmedString(raw.question ?? raw.companyOrProject ?? 'Untitled Entry').slice(0, 200);
  const question = safeTrimmedString(raw.question ?? raw.prompt ?? defaults.question).slice(0, 1200);
  const answer = safeTrimmedString(raw.answer ?? raw.response ?? defaults.answer).slice(0, 6000);
  const situation = safeTrimmedString(raw.situation ?? defaults.situation).slice(0, 2000);
  const task = safeTrimmedString(raw.task ?? defaults.task).slice(0, 2000);
  const action = safeTrimmedString(raw.action ?? defaults.action).slice(0, 3500);
  const result = safeTrimmedString(raw.result ?? defaults.result).slice(0, 2500);
  const companyOrProject = safeTrimmedString(
    raw.companyOrProject ?? raw.company ?? raw.project ?? defaults.companyOrProject
  ).slice(0, 200);

  const category = normalizeCategoryValue(
    raw.category ?? defaults.category,
    entryType,
    `${title} ${question} ${situation} ${action}`
  );

  const pinnedFacts = normalizeStringList(raw.pinnedFacts ?? raw.metrics ?? raw.facts, 12).map(
    (s) => s.slice(0, 220)
  );
  const tags = normalizeStringList(raw.tags ?? raw.skills, 12).map((s) => s.slice(0, 60));
  const triggerPrompts = normalizeStringList(raw.triggerPrompts ?? raw.prompts, 10).map((s) =>
    s.slice(0, 220)
  );

  const rawWeight = Number(raw.priorityWeight ?? defaults.priorityWeight ?? 1.0);
  const priorityWeight = Number.isFinite(rawWeight)
    ? Math.min(2.0, Math.max(0.5, Number(rawWeight.toFixed(2))))
    : 1.0;

  const rawId = safeTrimmedString(raw.id ?? defaults.id).replace(/[^a-zA-Z0-9_-]/g, '');
  const id = rawId && rawId.length <= 120 ? rawId : makeSafeEntryId(entryType);

  const embedding = Array.isArray(raw.embedding)
    ? raw.embedding
        .map((n) => Number(n))
        .filter((n) => Number.isFinite(n))
        .slice(0, 512)
    : undefined;

  const partial: PersonalDatasetEntry = {
    id,
    entryType,
    category,
    title,
    question,
    answer,
    situation,
    task,
    action,
    result,
    companyOrProject,
    pinnedFacts,
    tags,
    triggerPrompts,
    priorityWeight,
    ...(embedding && embedding.length > 0 ? { embedding } : {}),
    ...(safeTrimmedString(raw.embeddingModel)
      ? { embeddingModel: safeTrimmedString(raw.embeddingModel).slice(0, 80) }
      : {}),
    lexicalTokens: [],
    createdAt:
      typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
        ? raw.createdAt
        : now,
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : now,
  };

  partial.lexicalTokens = tokenizeLexical(buildEntrySearchableText(partial), 48);
  return partial;
}

export interface EntryReadinessReport {
  ready: boolean;
  score: number; // 0 to 100
  warnings: string[];
  indexed: boolean;
}

export function computeEntryReadiness(entry: PersonalDatasetEntry): EntryReadinessReport {
  const warnings: string[] = [];
  let points = 0;

  if (entry.title.trim().length >= 4) points += 15;
  else warnings.push('Add a descriptive title.');

  const hasMetric = /\d+(%|\+|x|k|m|b|ms|s|hrs?|hours?|days?|req\/s|rps)?/i.test(
    `${entry.result} ${entry.answer} ${entry.pinnedFacts.join(' ')}`
  );

  if (entry.entryType === 'star') {
    if (entry.situation.trim().length >= 15) points += 15;
    else warnings.push('Expand Situation context.');

    if (entry.task.trim().length >= 10) points += 10;
    else warnings.push('Specify your Task / ownership.');

    if (entry.action.trim().length >= 25) points += 25;
    else warnings.push('Detail concrete Actions you drove.');

    if (entry.result.trim().length >= 15) points += 20;
    else warnings.push('Add measurable Result outcome.');

    if (hasMetric) points += 10;
    else warnings.push('Pin at least 1 concrete number or latency/impact metric.');

    if (entry.triggerPrompts.length > 0 || entry.question.trim().length >= 8) points += 5;
  } else {
    if (entry.question.trim().length >= 10) points += 25;
    else warnings.push('Enter a clear interviewer question prompt.');

    if (entry.answer.trim().length >= 30) points += 40;
    else warnings.push('Expand the canonical target answer.');

    if (entry.pinnedFacts.length > 0 || hasMetric) points += 10;
    else warnings.push('Pin 1–2 concrete facts or metrics for strict grounding.');

    if (entry.tags.length > 0) points += 10;
  }

  const score = Math.min(100, points);
  const indexed = Boolean(entry.embedding && entry.embedding.length >= 16);
  return {
    ready: score >= 70,
    score,
    warnings,
    indexed,
  };
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field.trim());
        field = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.length > 0));
}

function splitDelimitedList(val: string): string[] {
  return val
    .split(/[;|]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface ParsedDatasetImportResult {
  entries: PersonalDatasetEntry[];
  warnings: string[];
}

export function parseDatasetCsv(csvText: string): ParsedDatasetImportResult {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) {
    return {
      entries: [],
      warnings: ['CSV requires a header row plus at least one data row.'],
    };
  }
  const headers = rows[0].map((h) =>
    h
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
  );

  const entries: PersonalDatasetEntry[] = [];
  const warnings: string[] = [];

  for (let rIdx = 1; rIdx < rows.length; rIdx++) {
    const row = rows[rIdx];
    const record: Record<string, unknown> = {};
    headers.forEach((h, cIdx) => {
      const val = row[cIdx] ?? '';
      if (!val) return;
      if (h === 'type' || h === 'entry_type' || h === 'kind') record.entryType = val;
      else if (h === 'category' || h === 'domain') record.category = val;
      else if (h === 'title' || h === 'name' || h === 'story_title') record.title = val;
      else if (h === 'question' || h === 'prompt' || h === 'q') record.question = val;
      else if (h === 'answer' || h === 'response' || h === 'a') record.answer = val;
      else if (h === 'situation' || h === 's') record.situation = val;
      else if (h === 'task' || h === 't') record.task = val;
      else if (h === 'action') record.action = val;
      else if (h === 'result' || h === 'r' || h === 'impact') record.result = val;
      else if (h === 'company' || h === 'project' || h === 'company_or_project') {
        record.companyOrProject = val;
      } else if (h === 'pinned_facts' || h === 'facts' || h === 'metrics') {
        record.pinnedFacts = splitDelimitedList(val);
      } else if (h === 'tags' || h === 'skills') {
        record.tags = splitDelimitedList(val);
      } else if (h === 'trigger_prompts' || h === 'triggers' || h === 'prompts') {
        record.triggerPrompts = splitDelimitedList(val);
      } else if (h === 'priority' || h === 'priority_weight' || h === 'weight') {
        record.priorityWeight = Number(val);
      }
    });

    const sanitized = sanitizeDatasetEntry(record);
    if (!sanitized.answer && !sanitized.action && !sanitized.result) {
      warnings.push(`Row ${rIdx + 1} skipped: missing answer or STAR action/result content.`);
      continue;
    }
    entries.push(sanitized);
  }

  return { entries, warnings };
}

export function parseDatasetJson(jsonText: string): ParsedDatasetImportResult {
  const warnings: string[] = [];
  try {
    const parsed = JSON.parse(jsonText) as unknown;
    let items: unknown[] = [];
    if (Array.isArray(parsed)) {
      items = parsed;
    } else if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.entries)) items = obj.entries;
      else if (Array.isArray(obj.qa) || Array.isArray(obj.stories)) {
        items = [
          ...(Array.isArray(obj.qa) ? obj.qa : []),
          ...(Array.isArray(obj.stories) ? obj.stories : []),
        ];
      } else {
        items = [obj];
      }
    }

    const entries: PersonalDatasetEntry[] = [];
    items.forEach((item, idx) => {
      if (!item || typeof item !== 'object') {
        warnings.push(`Item #${idx + 1} is not a valid object.`);
        return;
      }
      const entry = sanitizeDatasetEntry(item as Record<string, unknown>);
      if (!entry.answer && !entry.action && !entry.result) {
        warnings.push(`Item "${entry.title}" skipped: missing answer or STAR details.`);
        return;
      }
      entries.push(entry);
    });
    return { entries, warnings };
  } catch (err) {
    return {
      entries: [],
      warnings: [err instanceof Error ? err.message : 'Invalid JSON syntax.'],
    };
  }
}

export function parseDatasetMarkdown(mdText: string): ParsedDatasetImportResult {
  const sections = mdText
    .split(/\n(?=##\s+)/)
    .map((s) => s.trim())
    .filter(Boolean);
  const entries: PersonalDatasetEntry[] = [];
  const warnings: string[] = [];

  for (const section of sections) {
    const lines = section.split(/\r?\n/);
    const titleLine = lines[0].replace(/^#+\s*/, '').trim();
    const body = lines.slice(1).join('\n');

    const getField = (label: string): string => {
      const re = new RegExp(
        `^(?:\\*\\*)?${label}(?:\\*\\*)?\\s*:\\s*([\\s\\S]*?)(?=\\n(?:\\*\\*)?(?:Question|Q|Answer|A|Situation|Task|Action|Result|Company|Project|Category|Tags|Metrics|Facts|Triggers)(?:\\*\\*)?\\s*:|$)`,
        'im'
      );
      const m = body.match(re);
      return m ? m[1].trim() : '';
    };

    const question = getField('Question') || getField('Q') || titleLine;
    const answer = getField('Answer') || getField('A');
    const situation = getField('Situation');
    const task = getField('Task');
    const action = getField('Action');
    const result = getField('Result');
    const companyOrProject = getField('Company') || getField('Project');
    const category = getField('Category');
    const tags = splitDelimitedList(getField('Tags').replace(/,/g, ';'));
    const pinnedFacts = splitDelimitedList((getField('Metrics') || getField('Facts')).replace(/\n/g, ';'));
    const triggerPrompts = splitDelimitedList(getField('Triggers'));

    const fallbackAnswer =
      !answer && !situation && !action
        ? body
            .replace(/^(Question|Q|Category|Tags|Company|Project)\s*:.*$/gim, '')
            .trim()
        : answer;

    const entry = sanitizeDatasetEntry({
      title: titleLine,
      entryType: situation || action || result ? 'star' : 'qa',
      category,
      question,
      answer: fallbackAnswer,
      situation,
      task,
      action,
      result,
      companyOrProject,
      tags,
      pinnedFacts,
      triggerPrompts,
    });

    if (!entry.answer && !entry.action && !entry.result) {
      warnings.push(`Section "${titleLine}" skipped: no answer or STAR fields detected.`);
      continue;
    }
    entries.push(entry);
  }

  return { entries, warnings };
}

export function parseDatasetImport(
  rawText: string,
  formatHint?: 'csv' | 'json' | 'markdown' | 'auto'
): ParsedDatasetImportResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { entries: [], warnings: ['Paste or upload CSV, JSON, or Markdown dataset content.'] };
  }
  if (formatHint === 'json' || (!formatHint && (trimmed.startsWith('[') || trimmed.startsWith('{')))) {
    return parseDatasetJson(trimmed);
  }
  if (formatHint === 'markdown' || (!formatHint && /^##\s+/m.test(trimmed))) {
    return parseDatasetMarkdown(trimmed);
  }
  if (formatHint === 'csv' || trimmed.includes(',')) {
    return parseDatasetCsv(trimmed);
  }
  return parseDatasetMarkdown(trimmed);
}

export function exportDatasetToJson(entries: PersonalDatasetEntry[]): string {
  const clean = entries.map((e) => ({
    id: e.id,
    entryType: e.entryType,
    category: e.category,
    title: e.title,
    question: e.question,
    answer: e.answer,
    situation: e.situation,
    task: e.task,
    action: e.action,
    result: e.result,
    companyOrProject: e.companyOrProject,
    pinnedFacts: e.pinnedFacts,
    tags: e.tags,
    triggerPrompts: e.triggerPrompts,
    priorityWeight: e.priorityWeight,
  }));
  return JSON.stringify({ entries: clean }, null, 2);
}

function escapeCsvField(val: string): string {
  if (/[",\n\r]/.test(val)) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

export function exportDatasetToCsv(entries: PersonalDatasetEntry[]): string {
  const headers = [
    'entry_type',
    'category',
    'title',
    'question',
    'answer',
    'situation',
    'task',
    'action',
    'result',
    'company_or_project',
    'pinned_facts',
    'tags',
    'trigger_prompts',
    'priority_weight',
  ];
  const lines = [headers.join(',')];
  for (const e of entries) {
    const row = [
      e.entryType,
      e.category,
      e.title,
      e.question,
      e.answer,
      e.situation,
      e.task,
      e.action,
      e.result,
      e.companyOrProject,
      e.pinnedFacts.join('; '),
      e.tags.join('; '),
      e.triggerPrompts.join('; '),
      String(e.priorityWeight),
    ].map(escapeCsvField);
    lines.push(row.join(','));
  }
  return lines.join('\n');
}

export const SAMPLE_DATASET_ENTRIES: PersonalDatasetEntry[] = [
  sanitizeDatasetEntry({
    id: 'sample-star-latency',
    entryType: 'star',
    category: 'behavioral',
    title: 'Telemetry Pipeline Latency Reduction (p99 420ms -> 95ms)',
    companyOrProject: 'Horizon Cloud',
    question: 'Tell me about a time you solved a difficult performance or scaling bottleneck.',
    situation:
      'At Horizon Cloud, our ingestion service processed 45k telemetry events/sec, and customer dashboards were timing out during burst traffic with p99 API latency spiking above 420ms.',
    task: 'As lead engineer, I needed to stabilize p99 latency below 120ms within three weeks without dropping events or doubling infrastructure cost.',
    action:
      'I profiled lock contention on PostgreSQL writes, introduced Redis write-through batching with bounded Kafka consumer backpressure queues, and added canary latency budgets in CI.',
    result:
      'Cut p99 latency by 77% from 420ms down to 95ms at 45k events/sec, eliminated dashboard timeouts, and reduced database CPU utilization by 38%.',
    answer:
      'At Horizon Cloud, our ingestion pipeline handled 45k events per second and p99 latency was spiking above 420ms during bursts. I profiled PostgreSQL write lock contention, introduced a Redis write-through cache paired with bounded Kafka backpressure queues, and rolled out latency budgets behind feature flags. That cut p99 latency by 77% down to 95ms and lowered database CPU usage by 38% without losing a single event.',
    pinnedFacts: ['45k events/sec', 'p99 latency 420ms -> 95ms (77% drop)', '38% DB CPU reduction'],
    tags: ['Go', 'Kafka', 'Redis', 'PostgreSQL', 'Performance'],
    triggerPrompts: [
      'Tell me about a tough production bottleneck you fixed',
      'Describe a high-impact optimization you led',
      'Walk me through a time you balanced latency and reliability',
    ],
    priorityWeight: 1.4,
  }),
  sanitizeDatasetEntry({
    id: 'sample-qa-idempotency',
    entryType: 'qa',
    category: 'system_design',
    title: 'Idempotent Payment Orchestration Pattern',
    companyOrProject: 'Meridian Pay',
    question: 'How do you prevent duplicate charges or double writes in distributed payment systems?',
    answer:
      'At Meridian Pay, I architected idempotent checkout orchestration across four payment processors using client-generated UUID idempotency keys stored in PostgreSQL with unique constraints and an atomic state machine. Before calling an upstream processor, we acquire a short-lived row lock on the idempotency record; retries within the 24-hour window replay the stored outcome deterministically, which eliminated double-charge incidents and lifted checkout conversion by 3.4%.',
    pinnedFacts: [
      '4 payment processors',
      'PostgreSQL unique idempotency keys + row locking',
      '0 double-charge incidents, +3.4% checkout conversion',
    ],
    tags: ['TypeScript', 'Node.js', 'PostgreSQL', 'Idempotency', 'Payments'],
    triggerPrompts: [
      'How do you design idempotent APIs?',
      'How do you handle retries without duplicate side effects?',
    ],
    priorityWeight: 1.3,
  }),
];

/**
 * Identifies built-in demo sample entries (Horizon Cloud / Meridian Pay) so live
 * retrieval never blends fictional demo employers into a real candidate's resume.
 */
export function isSampleDatasetEntry(entry: Partial<PersonalDatasetEntry>): boolean {
  const id = safeTrimmedString(entry.id).toLowerCase();
  if (id.startsWith('sample-')) return true;
  const company = safeTrimmedString(entry.companyOrProject).toLowerCase();
  const title = safeTrimmedString(entry.title).toLowerCase();
  if (
    company === 'horizon cloud' &&
    (title.includes('telemetry pipeline') || title.includes('420ms'))
  ) {
    return true;
  }
  if (
    company === 'meridian pay' &&
    (title.includes('idempotent payment orchestration') || title.includes('double-charge'))
  ) {
    return true;
  }
  return false;
}

function truncateAtWord(text: string, maxLen = 110): string {
  const clean = safeTrimmedString(text);
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  return `${(lastSpace > 24 ? slice.slice(0, lastSpace) : slice).trim()}...`;
}

/**
 * Generates real, grounded Q&A and STAR entries directly from the candidate's
 * uploaded Resume / GitHub / Portfolio profile without inventing employers or metrics.
 */
export function buildPersonalDatasetEntriesFromResume(
  resume: {
    fullName?: string;
    targetRole?: string;
    yearsExperience?: string;
    summary?: string;
    coreSkills?: string[];
    projects?: Array<{ name: string; impact?: string; techStack?: string[] }>;
  } | null | undefined
): PersonalDatasetEntry[] {
  if (!resume) return [];
  const entries: PersonalDatasetEntry[] = [];
  const fullName = safeTrimmedString(resume.fullName);
  const role = safeTrimmedString(resume.targetRole) || 'Software Engineer';
  const summary = safeTrimmedString(resume.summary);
  const skills = normalizeStringList(resume.coreSkills, 12);
  const projects = Array.isArray(resume.projects) ? resume.projects : [];

  if (summary || skills.length > 0) {
    const projectNames = projects
      .map((p) => safeTrimmedString(p.name))
      .filter(Boolean)
      .slice(0, 3);
    const introParts = [
      fullName && fullName.toLowerCase() !== 'candidate'
        ? `I'm ${fullName}, a ${role}`
        : `I'm a ${role}`,
      resume.yearsExperience ? `with ${safeTrimmedString(resume.yearsExperience)} of experience` : '',
      skills.length ? `specializing in ${skills.slice(0, 6).join(', ')}.` : '.',
    ]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+\./g, '.');

    const body = [
      introParts,
      summary,
      projectNames.length
        ? `Key projects in my background include ${projectNames.join(', ')}.`
        : '',
    ]
      .filter(Boolean)
      .join(' ');

    const companyLabel = fullName && fullName.toLowerCase() !== 'candidate' ? fullName : role;
    entries.push(
      sanitizeDatasetEntry({
        id: 'resume-qa-intro',
        entryType: 'qa',
        category: 'behavioral',
        title: `Background Pitch — ${role}`,
        companyOrProject: companyLabel,
        question: 'Tell me about yourself and walk me through your background.',
        answer: body,
        pinnedFacts: [role, ...skills.slice(0, 3), ...projectNames.slice(0, 2)].filter(
          (f) => Boolean(f) && f.toLowerCase() !== companyLabel.toLowerCase()
        ),
        tags: normalizeStringList([role, ...skills.slice(0, 6)], 8),
        triggerPrompts: [
          'Tell me about yourself',
          'Walk me through your background',
          'Introduce yourself',
          'What is your experience?',
        ],
        priorityWeight: 1.5,
      })
    );
  }

  const seenProjects = new Set<string>();
  let projIdx = 0;
  for (const proj of projects) {
    if (seenProjects.size >= 5) break;
    const name = safeTrimmedString(proj.name);
    const impact = safeTrimmedString(proj.impact);
    if (!name || !impact) continue;
    const normName = name.toLowerCase();
    if (seenProjects.has(normName)) continue;
    seenProjects.add(normName);

    const slug = normName.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
    const entryId = `resume-star-${slug || ++projIdx}`;
    const stack = normalizeStringList(proj.techStack, 8);
    const mergedTags = normalizeStringList([...stack, ...skills.slice(0, 3)], 8);

    entries.push(
      sanitizeDatasetEntry({
        id: entryId,
        entryType: 'star',
        category: 'behavioral',
        title: `Project Walkthrough — ${name}`,
        companyOrProject: name,
        question: `Tell me about ${name} and your engineering impact on it.`,
        situation: `While working on ${name}${stack.length ? ` using ${stack.join(', ')}` : ''}, we needed reliable production architecture and execution.`,
        task: `My role as ${role} was to design, build, and deliver ${name}.`,
        action: `Using ${stack.length ? stack.join(', ') : skills.slice(0, 4).join(', ') || 'my core engineering stack'}, I implemented the core workflow: ${impact}`,
        result: impact,
        answer: `On ${name}, ${impact}${stack.length ? ` It was built with ${stack.join(', ')}.` : ''}`,
        pinnedFacts: [truncateAtWord(impact, 110), ...stack.slice(0, 3)].filter(
          (f) => Boolean(f) && f.toLowerCase() !== normName
        ),
        tags: mergedTags,
        triggerPrompts: [
          `Tell me about ${name}`,
          'Describe a project you built and are proud of',
          'Walk me through your recent technical work',
        ],
        priorityWeight: 1.35,
      })
    );
  }

  return entries;
}

