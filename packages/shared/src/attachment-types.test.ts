import { describe, expect, it } from 'vitest';
import { ATTACHMENT_MIME_TYPES, attachmentMimeType, baseMimeType } from './attachment-types.js';

describe('attachment MIME normalization', () => {
  it('strips MIME parameters and falls back to application/octet-stream', () => {
    expect(baseMimeType('audio/webm; codecs=opus')).toBe('audio/webm');
    expect(baseMimeType('Text/Plain; charset=utf-8')).toBe('text/plain');
    expect(baseMimeType('')).toBe('application/octet-stream');
    expect(baseMimeType(undefined)).toBe('application/octet-stream');
  });

  it('infers allowed MIME types from file extensions when browser type is generic or absent', () => {
    expect(attachmentMimeType('', 'notes.md')).toBe('text/markdown');
    expect(attachmentMimeType('application/octet-stream', 'REPORT.PDF')).toBe('application/pdf');
    expect(attachmentMimeType('', 'payload.exe')).toBe('application/octet-stream');
  });

  it('normalizes common browser MIME aliases onto the allowlist without admitting binary spreadsheets', () => {
    expect(attachmentMimeType('text/x-markdown', 'notes.md')).toBe('text/markdown');
    expect(attachmentMimeType('application/x-zip-compressed', 'archive.zip')).toBe(
      'application/zip',
    );
    expect(attachmentMimeType('audio/x-m4a', 'clip.m4a')).toBe('audio/mp4');
    expect(attachmentMimeType('audio/x-wav', 'clip.wav')).toBe('audio/wav');
    expect(attachmentMimeType('application/vnd.ms-excel', 'metrics.csv')).toBe('text/csv');
    expect(
      ATTACHMENT_MIME_TYPES.has(attachmentMimeType('application/vnd.ms-excel', 'old.xls')),
    ).toBe(false);
  });
});
