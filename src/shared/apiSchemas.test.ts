import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AnswerStreamRequestSchema,
  AuditRequestSchema,
  ChatRequestSchema,
  DatasetContextRequestSchema,
  DetectQuestionRequestSchema,
  ResumeParseRequestSchema,
  TranscribeRequestSchema,
} from './apiSchemas.ts';

describe('API request schemas', () => {
  it('accept the payloads the client sends today', () => {
    assert.ok(
      AnswerStreamRequestSchema.safeParse({
        question: 'Walk me through a migration you led',
        mode: 'auto',
        resume: { fullName: 'A', coreSkills: ['k8s'], projects: [] },
        deepThinking: false,
        conversationContext: ['hello', 'next question'],
        engagementType: 'interview',
        consultingBrief: null,
        jobDescription: null,
        datasetFingerprint: 'ds1-3-abc123',
        strictReground: true,
      }).success
    );
    assert.ok(
      AuditRequestSchema.safeParse({
        question: 'q',
        category: 'behavioral',
        spokenAnswer: 'a',
        resumeSummary: '',
        candidateProfile: { fullName: 'A', targetRole: null, coreSkills: [], projectNames: [] },
        matchedEntries: [{ id: 'e1', title: 't' }],
        citations: [],
      }).success
    );
    assert.ok(
      ChatRequestSchema.safeParse({
        history: [
          { role: 'user', text: 'hi' },
          { role: 'assistant', text: 'hello' },
        ],
        message: 'help',
        resume: null,
      }).success
    );
    assert.ok(TranscribeRequestSchema.safeParse({ audioBase64: 'AAAA', mimeType: 'audio/webm;codecs=opus' }).success);
    assert.ok(ResumeParseRequestSchema.safeParse({ fileBase64: 'JVBERi0x', mimeType: 'application/pdf' }).success);
    assert.ok(DetectQuestionRequestSchema.safeParse({}).success, 'all fields optional at the schema level');
  });

  it('keep unknown keys so handlers see the full body', () => {
    const parsed = ChatRequestSchema.parse({ message: 'x', futureFlag: 1 });
    assert.equal((parsed as Record<string, unknown>).futureFlag, 1);
  });

  it('reject wrong types that used to crash handlers with a 500', () => {
    assert.equal(DetectQuestionRequestSchema.safeParse({ transcriptWindow: 123 }).success, false);
    assert.equal(ChatRequestSchema.safeParse({ history: 'not-an-array' }).success, false);
    assert.equal(ChatRequestSchema.safeParse({ history: [{ role: 'system', text: 'x' }] }).success, false);
    assert.equal(AnswerStreamRequestSchema.safeParse({ deepThinking: 'yes' }).success, false);
    assert.equal(AnswerStreamRequestSchema.safeParse({ engagementType: 'other' }).success, false);
    assert.equal(AnswerStreamRequestSchema.safeParse({ resume: 'string' }).success, false);
  });

  it('reject malformed binary and MIME fields', () => {
    assert.equal(TranscribeRequestSchema.safeParse({ audioBase64: '<script>' }).success, false);
    assert.equal(TranscribeRequestSchema.safeParse({ mimeType: 'audio/webm\r\nX-Injected: 1' }).success, false);
  });

  it('bound array sizes', () => {
    const many = Array.from({ length: 101 }, () => 'x');
    assert.equal(AnswerStreamRequestSchema.safeParse({ conversationContext: many }).success, false);
    assert.equal(DatasetContextRequestSchema.safeParse({ fingerprint: 'ds0-empty' }).success, false);
  });
});
