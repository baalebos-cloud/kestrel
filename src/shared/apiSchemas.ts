/**
 * Request body schemas for the HTTP API, shared by server and client.
 *
 * The server validates every JSON route against these at the edge (see
 * server/validate.ts) so handlers can rely on field *types*. Handlers keep
 * their own semantic checks (e.g. "question is required") and friendly
 * messages. Unknown keys pass through, and nested profile objects (resume,
 * job description, consulting brief) are validated as objects here and cleaned
 * by the existing sanitizers in the handlers.
 *
 * Limits are deliberately generous - well above what the client sends and above
 * the handlers' own truncation - so they only reject malformed or abusive input.
 *
 * The client should import only the inferred *types* (`import type`), which
 * keeps zod out of the browser bundle.
 */
import { z } from 'zod';

const text = (max: number) => z.string().max(max);
/** Optional text; `null` is accepted because handlers treat it like an absent field. */
const optionalText = (max: number) => text(max).nullish();
/** A nested object the handler sanitises field by field. */
const profileObject = z.looseObject({}).nullable().optional();

const MIME_TYPE = z
  .string()
  .max(160)
  .regex(/^[\w.+-]+\/[\w.+-]+(\s*;.*)?$/, 'must be a MIME type');
/** ~15 MB JSON body limit bounds this; the cap here is a second line of defence. */
const BASE64 = z.string().max(21_000_000).regex(/^[A-Za-z0-9+/=\s]*$/, 'must be base64');

export const EngagementTypeSchema = z.enum(['interview', 'consulting']);
export const InterviewModeSchema = z.enum(['auto', 'technical', 'behavioral', 'system_design', 'advisory']);
export const QuestionCategorySchema = z.enum(['technical', 'behavioral', 'system_design', 'advisory']);

/** Either the legacy inline dataset or the fingerprint of a synced one. */
const datasetReference = {
  datasetFingerprint: optionalText(64),
  datasetEntries: z.array(z.looseObject({})).max(1000).optional(),
};

const answerContext = {
  question: optionalText(8_000),
  mode: InterviewModeSchema.optional(),
  resume: profileObject,
  deepThinking: z.boolean().optional(),
  conversationContext: z.array(text(8_000)).max(100).optional(),
  engagementType: EngagementTypeSchema.optional(),
  consultingBrief: profileObject,
  jobDescription: profileObject,
  ...datasetReference,
};

export const AnswerRequestSchema = z.looseObject(answerContext);
export const AnswerStreamRequestSchema = z.looseObject({
  ...answerContext,
  strictReground: z.boolean().optional(),
});

export const DetectQuestionRequestSchema = z.looseObject({
  transcriptWindow: optionalText(50_000),
  recentlyAnswered: z.array(text(8_000)).max(200).optional(),
});

export const AuditRequestSchema = z.looseObject({
  question: optionalText(8_000),
  // Echoes the category an earlier answer returned (model output), so it is not an
  // enum here; the handler normalises unknown values.
  category: optionalText(64),
  spokenAnswer: optionalText(50_000),
  resumeSummary: optionalText(20_000),
  candidateProfile: z
    .looseObject({
      fullName: optionalText(500),
      targetRole: optionalText(500),
      coreSkills: z.array(text(500)).max(200).optional(),
      projectNames: z.array(text(500)).max(200).optional(),
    })
    .optional(),
  matchedEntries: z.array(z.unknown()).max(100).optional(),
  citations: z.array(z.looseObject({})).max(100).optional(),
});

export const TranscribeRequestSchema = z.looseObject({
  audioBase64: BASE64.nullish(),
  mimeType: MIME_TYPE.nullish(),
});

export const ChatRequestSchema = z.looseObject({
  history: z
    .array(z.looseObject({ role: z.enum(['user', 'assistant']), text: text(50_000) }))
    .max(500)
    .optional(),
  message: optionalText(20_000),
  resume: profileObject,
  deepThinking: z.boolean().optional(),
  engagementType: EngagementTypeSchema.optional(),
  consultingBrief: profileObject,
  jobDescription: profileObject,
  ...datasetReference,
});

export const ResumeParseRequestSchema = z.looseObject({
  rawText: optionalText(500_000),
  fileBase64: BASE64.nullish(),
  mimeType: MIME_TYPE.nullish(),
  targetRole: optionalText(500),
});

export const ImportLinksRequestSchema = z.looseObject({
  githubUrl: optionalText(2_000),
  portfolioUrl: optionalText(2_000),
  extraLinks: optionalText(20_000),
  targetRole: optionalText(500),
});

export const ConsultingPrepRequestSchema = z.looseObject({
  rawBrief: optionalText(200_000),
  clientTopic: optionalText(5_000),
  targetCompanies: optionalText(5_000),
  hourlyRate: optionalText(200),
  resume: profileObject,
});

export const JobParseRequestSchema = z.looseObject({
  rawText: optionalText(500_000),
  fileBase64: BASE64.nullish(),
  mimeType: MIME_TYPE.nullish(),
  jobUrl: optionalText(2_000),
  jobTitle: optionalText(500),
  companyName: optionalText(500),
  resume: profileObject,
});

export const DatasetContextRequestSchema = z.looseObject({
  fingerprint: text(64),
  // Count limit (413) and per-entry sanitising are enforced by the handler.
  entries: z.array(z.looseObject({})),
});

export const DatasetEmbedRequestSchema = z.looseObject({
  entries: z.array(z.looseObject({})).max(1000).optional(),
});

export type AnswerRequest = z.infer<typeof AnswerRequestSchema>;
export type AnswerStreamRequest = z.infer<typeof AnswerStreamRequestSchema>;
export type DetectQuestionRequest = z.infer<typeof DetectQuestionRequestSchema>;
export type AuditRequest = z.infer<typeof AuditRequestSchema>;
export type TranscribeRequest = z.infer<typeof TranscribeRequestSchema>;
export type ChatRequest = z.infer<typeof ChatRequestSchema>;
export type ResumeParseRequest = z.infer<typeof ResumeParseRequestSchema>;
export type ImportLinksRequest = z.infer<typeof ImportLinksRequestSchema>;
export type ConsultingPrepRequest = z.infer<typeof ConsultingPrepRequestSchema>;
export type JobParseRequest = z.infer<typeof JobParseRequestSchema>;
export type DatasetContextRequest = z.infer<typeof DatasetContextRequestSchema>;
