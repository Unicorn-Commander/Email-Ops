import {
  DEFAULT_ATTACHMENT_MAX_FILE_BYTES,
  DEFAULT_ATTACHMENT_MAX_TOTAL_BYTES,
  ATTACHMENT_CONTENT_SNIFF_BYTES,
  assertAttachmentContent,
  composeAttachmentPolicy,
  normalizeComposeAttachment,
  validateComposeAttachments,
} from './compose-attachments';

describe('compose attachment policy', () => {
  it('normalizes the camel-case inline contract and records decoded size', () => {
    expect(
      validateComposeAttachments([
        {
          filename: 'brief.PDF',
          contentType: 'application/pdf; charset=binary',
          contentBase64: 'JVBERi0xLjQ=',
        },
      ]),
    ).toEqual([
      {
        filename: 'brief.PDF',
        contentType: 'application/pdf',
        contentBase64: 'JVBERi0xLjQ=',
        size: 8,
      },
    ]);
  });

  it('accepts a document reference without trusting caller-supplied metadata', () => {
    expect(normalizeComposeAttachment({ documentId: 'doc-123' })).toEqual({
      documentId: 'doc-123',
    });
  });

  it.each(['filename', 'name'])('takes control characters out of a caller-chosen %s', (key) => {
    expect(
      normalizeComposeAttachment({
        blob_id: 'b1',
        [key]: 'q3\r\nX-Injected: 1.txt',
        type: 'text/plain',
      }),
    ).toEqual({ blobId: 'b1', filename: 'q3__X-Injected: 1.txt', contentType: 'text/plain' });
  });

  it('rejects a file over the default 10 MiB per-file cap', () => {
    expect(() =>
      validateComposeAttachments([
        {
          blob_id: 'doc-too-large',
          filename: 'large.pdf',
          content_type: 'application/pdf',
          size: DEFAULT_ATTACHMENT_MAX_FILE_BYTES + 1,
        },
      ]),
    ).toThrow(/per-file limit/);
  });

  it('rejects a set over the default 20 MiB total cap', () => {
    const each = Math.floor(DEFAULT_ATTACHMENT_MAX_TOTAL_BYTES / 3) + 1;
    expect(() =>
      validateComposeAttachments(
        [1, 2, 3].map((n) => ({
          blob_id: `doc-${n}`,
          filename: `part-${n}.pdf`,
          content_type: 'application/pdf',
          size: each,
        })),
      ),
    ).toThrow(/total limit/);
  });

  it('rejects a type outside the configured allow-list', () => {
    expect(() =>
      validateComposeAttachments([
        {
          filename: 'payload.zip',
          contentType: 'application/zip',
          contentBase64: 'UEs=',
        },
      ]),
    ).toThrow(/disallowed type/);
  });

  it('uses deployment policy overrides for file count, bytes, and custom types', () => {
    const policy = composeAttachmentPolicy({
      EMAIL_OPS_ATTACHMENT_MAX_FILES: '1',
      EMAIL_OPS_ATTACHMENT_MAX_FILE_BYTES: '4',
      EMAIL_OPS_ATTACHMENT_MAX_TOTAL_BYTES: '4',
      EMAIL_OPS_ATTACHMENT_ALLOWED_TYPES: 'application/x-report',
    });
    expect(
      validateComposeAttachments(
        [
          {
            filename: 'report.custom',
            contentType: 'application/x-report',
            contentBase64: 'YWJj',
          },
        ],
        policy,
      )[0].size,
    ).toBe(3);
    expect(() =>
      validateComposeAttachments(
        [
          {
            filename: 'report.custom',
            contentType: 'application/x-report',
            contentBase64: 'YWJjZGU=',
          },
        ],
        policy,
      ),
    ).toThrow(/per-file limit/);
  });

  it('rejects malformed base64 before a staged row can be written', () => {
    expect(() =>
      validateComposeAttachments([
        {
          filename: 'notes.txt',
          contentType: 'text/plain',
          contentBase64: 'not base64',
        },
      ]),
    ).toThrow(/invalid base64/);
  });

  // EO-UP-1: the extension and the MIME type are both the caller's, so the bytes decide.
  describe('content must match the declared type', () => {
    // A DOS/PE header: what a renamed Windows executable starts with.
    const MZ = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00]);
    const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
    const PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    );
    const PDF = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'latin1');
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
    const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
    const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

    const inline = (filename: string, contentType: string, bytes: Buffer) =>
      validateComposeAttachments([
        { filename, contentType, contentBase64: bytes.toString('base64') },
      ]);

    it.each([
      ['report.png', 'image/png', PNG],
      ['brief.pdf', 'application/pdf', PDF],
      ['photo.jpg', 'image/jpeg', JPEG],
      ['letter.docx', DOCX, ZIP],
      ['sheet.xlsx', XLSX, ZIP],
      ['notes.txt', 'text/plain', Buffer.from('Grüße, Q3 numbers\r\n\tdone\n', 'utf8')],
      ['legacy.csv', 'text/csv', Buffer.from('caf\xe9,1\r\n', 'latin1')],
      ['unicode.txt', 'text/plain', Buffer.from('﻿hello', 'utf16le')],
      ['readme.md', 'text/markdown', Buffer.from('# MZ Industries\n')],
    ])('accepts real content: %s as %s', (filename, contentType, bytes) => {
      expect(inline(filename, contentType, bytes)[0].size).toBe(bytes.length);
    });

    it.each([
      ['MZ bytes as report.png', 'report.png', 'image/png', MZ],
      ['MZ bytes as brief.pdf', 'brief.pdf', 'application/pdf', MZ],
      ['MZ bytes as photo.jpg', 'photo.jpg', 'image/jpeg', MZ],
      ['MZ bytes as letter.docx', 'letter.docx', DOCX, MZ],
      ['MZ bytes as notes.txt', 'notes.txt', 'text/plain', MZ],
      ['ELF bytes as data.csv', 'data.csv', 'text/csv', ELF],
      ['a PNG as brief.pdf', 'brief.pdf', 'application/pdf', PNG],
      ['a PDF as report.png', 'report.png', 'image/png', PDF],
      ['a ZIP as notes.md', 'notes.md', 'text/markdown', ZIP],
      ['text with a NUL', 'notes.txt', 'text/plain', Buffer.from('ok\u0000ok')],
      ['UTF-16 text with a NUL unit', 'u.txt', 'text/plain', Buffer.from('﻿a\u0000b', 'utf16le')],
    ])('refuses %s with the type-refusal shape', (_label, filename, contentType, bytes) => {
      expect(() => inline(filename, contentType, bytes)).toThrow(
        new Error(
          `Attachment ${filename} content does not match its declared type (${contentType}).`,
        ),
      );
    });

    it('checks a deployment-added type with no known signature for executables only', () => {
      const policy = composeAttachmentPolicy({
        EMAIL_OPS_ATTACHMENT_ALLOWED_TYPES: 'application/x-report',
      });
      const custom = (bytes: Buffer) =>
        validateComposeAttachments(
          [
            {
              filename: 'r.custom',
              contentType: 'application/x-report',
              contentBase64: bytes.toString('base64'),
            },
          ],
          policy,
        );
      expect(custom(Buffer.from([0x00, 0x01, 0x02]))[0].size).toBe(3);
      expect(() => custom(MZ)).toThrow(/does not match its declared type/);
      expect(() => custom(ELF)).toThrow(/does not match its declared type/);
    });

    it('refuses an empty upload declared as a PNG', () => {
      expect(() => assertAttachmentContent('report.png', 'image/png', Buffer.alloc(0))).toThrow(
        /does not match its declared type/,
      );
    });

    it('holds the MIME type to its format too when the extension is unknown', () => {
      const policy = composeAttachmentPolicy({ EMAIL_OPS_ATTACHMENT_ALLOWED_TYPES: 'image/png' });
      const asPng = (bytes: Buffer) =>
        validateComposeAttachments(
          [{ filename: 'scan.bin', contentType: 'image/png', contentBase64: bytes.toString('base64') }],
          policy,
        );
      expect(asPng(PNG)[0].size).toBe(PNG.length);
      // Not an executable, so only the MIME type's own format refuses it.
      expect(() => asPng(PDF)).toThrow(/does not match its declared type/);
      expect(() => asPng(MZ)).toThrow(/does not match its declared type/);
    });

    it('reads only the leading bytes', () => {
      const late = Buffer.concat([
        Buffer.alloc(ATTACHMENT_CONTENT_SNIFF_BYTES, 0x61),
        Buffer.from([0x00]),
      ]);
      const early = Buffer.concat([
        Buffer.alloc(ATTACHMENT_CONTENT_SNIFF_BYTES - 1, 0x61),
        Buffer.from([0x00]),
      ]);
      expect(() => assertAttachmentContent('big.txt', 'text/plain', late)).not.toThrow();
      expect(() => assertAttachmentContent('big.txt', 'text/plain', early)).toThrow(/does not match/);
      // The same bound holds for inline base64 content.
      expect(inline('big.txt', 'text/plain', late)[0].size).toBe(ATTACHMENT_CONTENT_SNIFF_BYTES + 1);
      expect(() => inline('big.txt', 'text/plain', early)).toThrow(/does not match/);
    });
  });
});
