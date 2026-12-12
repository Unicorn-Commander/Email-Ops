/**
 * Compose attachment wire normalization and policy.
 *
 * The MCP/REST surfaces accept both the current camel-case contract and the
 * older snake-case/blob reference form.  Keeping the policy here makes the
 * limits identical for direct compose, staged approval, and uploaded
 * document references.
 */

export const DEFAULT_ATTACHMENT_MAX_FILES = 5;
export const DEFAULT_ATTACHMENT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_ATTACHMENT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
// EO-PATH R4.1: the DOWNLOAD cap is its own policy, NOT the compose cap:
// received attachments must stay downloadable (an 11 MiB received file is
// legal) while an unbounded download lets one reader buffer a giant blob.
export const DEFAULT_ATTACHMENT_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_ATTACHMENT_TYPES = [
  'pdf',
  'png',
  'jpg',
  'txt',
  'csv',
  'md',
  'docx',
  'xlsx',
] as const;

const MIME_TYPES_BY_EXTENSION: Record<string, string[]> = {
  pdf: ['application/pdf'],
  png: ['image/png'],
  jpg: ['image/jpeg', 'image/jpg'],
  txt: ['text/plain'],
  csv: ['text/csv', 'application/csv', 'text/plain'],
  md: ['text/markdown', 'text/x-markdown', 'text/plain'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
};

export interface ComposeAttachmentPolicy {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  allowedTypes: Set<string>;
}

/** The accepted attachment spelling at the MCP/REST boundary. */
export interface ComposeAttachmentWireInput {
  documentId?: string;
  document_id?: string;
  blobId?: string;
  blob_id?: string;
  filename?: string;
  name?: string;
  contentType?: string;
  content_type?: string;
  type?: string;
  contentBase64?: string;
  content_base64?: string;
  size?: number;
}

/** One attachment after aliases are normalized, before document lookup. */
export interface NormalizedComposeAttachment {
  documentId?: string;
  blobId?: string;
  filename?: string;
  contentType?: string;
  contentBase64?: string;
  size?: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = raw == null ? NaN : Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Read attachment policy from environment without making a ConfigService a
 * constructor dependency of EmailService. This keeps positional test seams and
 * supports a deployment-specific allow-list without a code change.
 */
export function composeAttachmentPolicy(
  env: NodeJS.ProcessEnv = process.env,
): ComposeAttachmentPolicy {
  const rawTypes = env.EMAIL_OPS_ATTACHMENT_ALLOWED_TYPES;
  const allowedTypes = new Set(
    (rawTypes && rawTypes.trim() ? rawTypes : DEFAULT_ATTACHMENT_TYPES.join(','))
      .split(',')
      .map((value) => value.trim().toLowerCase().split(';', 1)[0])
      .filter(Boolean),
  );
  return {
    maxFiles: positiveInt(env.EMAIL_OPS_ATTACHMENT_MAX_FILES, DEFAULT_ATTACHMENT_MAX_FILES),
    maxFileBytes: positiveInt(
      env.EMAIL_OPS_ATTACHMENT_MAX_FILE_BYTES,
      DEFAULT_ATTACHMENT_MAX_FILE_BYTES,
    ),
    maxTotalBytes: positiveInt(
      env.EMAIL_OPS_ATTACHMENT_MAX_TOTAL_BYTES ?? env.EMAIL_OPS_ATTACHMENT_MAX_BYTES,
      DEFAULT_ATTACHMENT_MAX_TOTAL_BYTES,
    ),
    allowedTypes,
  };
}

/**
 * EO-PATH R4.1: per-blob cap for ATTACHMENT DOWNLOADS (mail BFF
 * GET .../blobs/:blobId). Separate from the compose policy; env
 * EMAIL_OPS_ATTACHMENT_DOWNLOAD_MAX_BYTES, default 50 MiB. The cap flows to
 * every provider download path as `maxBytes` so an over-cap blob is refused
 * (413) instead of being served whole.
 */
export function attachmentDownloadMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(
    env.EMAIL_OPS_ATTACHMENT_DOWNLOAD_MAX_BYTES,
    DEFAULT_ATTACHMENT_DOWNLOAD_MAX_BYTES,
  );
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function mimeType(value: string): string {
  return value.trim().toLowerCase().split(';', 1)[0];
}

function extension(filename: string): string {
  const match = /\.([^.]+)$/.exec(filename.trim().toLowerCase());
  return match?.[1] ?? '';
}

function decodedBytes(contentBase64: string): number {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64) || contentBase64.length % 4 !== 0) {
    throw new Error('has invalid base64 content.');
  }
  return Buffer.from(contentBase64, 'base64').length;
}

function allowedType(
  filename: string,
  contentType: string,
  policy: ComposeAttachmentPolicy,
): boolean {
  const ext = extension(filename);
  const mime = mimeType(contentType);
  if (!ext || !mime) return false;

  // A configured extension must still carry the MIME type that belongs to it;
  // this prevents a renamed executable from passing only by filename. A custom
  // MIME token remains useful for deployments that add a private file type.
  const extensionConfigured = policy.allowedTypes.has(ext);
  const mimeConfigured = policy.allowedTypes.has(mime);
  if (!extensionConfigured && !mimeConfigured) return false;
  if (!extensionConfigured) return true;
  const expected = MIME_TYPES_BY_EXTENSION[ext];
  return !expected || expected.includes(mime);
}

/**
 * EO-UP-1: how much of a file the content check reads. Every signature below
 * sits at offset 0 and the text rule only needs a sample, so the check never
 * buffers or decodes more than this, whatever the file size.
 */
export const ATTACHMENT_CONTENT_SNIFF_BYTES = 4096;

type ContentKind = 'pdf' | 'png' | 'jpeg' | 'gif' | 'webp' | 'zip' | 'text';

const CONTENT_KIND_BY_EXTENSION: Record<string, ContentKind> = {
  pdf: 'pdf',
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  gif: 'gif',
  webp: 'webp',
  // OOXML documents are ZIP containers.
  docx: 'zip',
  xlsx: 'zip',
  pptx: 'zip',
  zip: 'zip',
  txt: 'text',
  csv: 'text',
  tsv: 'text',
  md: 'text',
  ics: 'text',
  vcf: 'text',
  json: 'text',
  log: 'text',
};

const CONTENT_KIND_BY_MIME: Record<string, ContentKind> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/zip': 'zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'zip',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'zip',
  'application/csv': 'text',
  'application/json': 'text',
};

function startsWith(head: Uint8Array, signature: number[], offset = 0): boolean {
  if (head.length < offset + signature.length) return false;
  return signature.every((byte, i) => head[offset + i] === byte);
}

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));

/** Executable images: refused under a deployment-added type that has no known signature. */
function looksExecutable(head: Uint8Array): boolean {
  return (
    startsWith(head, ascii('MZ')) || // PE / DOS
    startsWith(head, [0x7f, 0x45, 0x4c, 0x46]) || // ELF
    startsWith(head, [0xfe, 0xed, 0xfa, 0xce]) || // Mach-O 32
    startsWith(head, [0xfe, 0xed, 0xfa, 0xcf]) || // Mach-O 64
    startsWith(head, [0xce, 0xfa, 0xed, 0xfe]) || // Mach-O 32, little endian
    startsWith(head, [0xcf, 0xfa, 0xed, 0xfe]) || // Mach-O 64, little endian
    startsWith(head, [0xca, 0xfe, 0xba, 0xbe]) // Mach-O universal
  );
}

/** A control code that plain text does not carry (tab, LF, VT, FF, CR and ESC are allowed). */
function isBinaryCode(code: number): boolean {
  return (
    code < 0x20 &&
    code !== 0x09 &&
    code !== 0x0a &&
    code !== 0x0b &&
    code !== 0x0c &&
    code !== 0x0d &&
    code !== 0x1b
  );
}

/**
 * Text: no NUL or other binary control code in the sample. Bytes 0x80 and up are
 * allowed so UTF-8 and the legacy single-byte code pages spreadsheets still
 * export both pass. A UTF-16 byte order mark switches to 16-bit code units under
 * the same rule (the "Unicode text" export).
 */
function looksLikeText(head: Uint8Array): boolean {
  const le = startsWith(head, [0xff, 0xfe]);
  const be = startsWith(head, [0xfe, 0xff]);
  if (le || be) {
    for (let i = 2; i + 1 < head.length; i += 2) {
      const unit = le ? head[i] | (head[i + 1] << 8) : (head[i] << 8) | head[i + 1];
      if (isBinaryCode(unit)) return false;
    }
    return true;
  }
  for (const byte of head) {
    if (isBinaryCode(byte)) return false;
  }
  return true;
}

function contentIs(kind: ContentKind, head: Uint8Array): boolean {
  switch (kind) {
    case 'pdf':
      return startsWith(head, ascii('%PDF-'));
    case 'png':
      return startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'jpeg':
      return startsWith(head, [0xff, 0xd8, 0xff]);
    case 'gif':
      return startsWith(head, ascii('GIF87a')) || startsWith(head, ascii('GIF89a'));
    case 'webp':
      return startsWith(head, ascii('RIFF')) && startsWith(head, ascii('WEBP'), 8);
    case 'zip':
      return startsWith(head, [0x50, 0x4b, 0x03, 0x04]);
    case 'text':
      return looksLikeText(head);
  }
}

function contentKindOfMime(mime: string): ContentKind | undefined {
  return CONTENT_KIND_BY_MIME[mime] ?? (mime.startsWith('text/') ? 'text' : undefined);
}

/**
 * EO-UP-1: the bytes must be what the name and the MIME type say they are. The
 * extension and the MIME type are both caller-chosen, so each one that names a
 * known format must match the leading bytes; a type with no known signature
 * (a deployment-added private type) still never carries an executable image.
 * Reads at most ATTACHMENT_CONTENT_SNIFF_BYTES. Throws the same Error shape as
 * the type refusal, so every caller answers it with the same 400.
 */
export function assertAttachmentContent(
  filename: string,
  contentType: string,
  content: Uint8Array,
): void {
  const head = content.subarray(0, ATTACHMENT_CONTENT_SNIFF_BYTES);
  const kinds = new Set<ContentKind>();
  const byExtension = CONTENT_KIND_BY_EXTENSION[extension(filename)];
  const byMime = contentKindOfMime(mimeType(contentType));
  if (byExtension) kinds.add(byExtension);
  if (byMime) kinds.add(byMime);
  // Every known signature (and the text rule) already refuses an executable, so the
  // executable check is only needed where no format is known; it would otherwise
  // refuse a text file that merely begins with the letters "MZ".
  const matches =
    kinds.size > 0 ? [...kinds].every((kind) => contentIs(kind, head)) : !looksExecutable(head);
  if (!matches) {
    throw new Error(
      `Attachment ${filename} content does not match its declared type (${mimeType(contentType)}).`,
    );
  }
}

/** The first ATTACHMENT_CONTENT_SNIFF_BYTES of base64 content, decoding no more than that. */
function base64Head(contentBase64: string): Buffer {
  const chars = Math.ceil(ATTACHMENT_CONTENT_SNIFF_BYTES / 3) * 4;
  return Buffer.from(contentBase64.slice(0, chars), 'base64');
}

/** Normalize camel-case, snake-case, and the pre-existing blob reference form. */
export function normalizeComposeAttachment(raw: unknown): NormalizedComposeAttachment {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Each attachment must be an object.');
  }
  const value = raw as ComposeAttachmentWireInput;
  const documentId = asNonEmptyString(value.documentId ?? value.document_id);
  const blobId = asNonEmptyString(value.blobId ?? value.blob_id);
  // EO-UP-2: a caller can name an uploaded blob (or inline bytes) anything here, so the
  // control characters go at this shared door too, not only at the upload route.
  const filename = asNonEmptyString(value.filename ?? value.name)?.replace(/[\x00-\x1f\x7f]/g, '_');
  const contentType = asNonEmptyString(value.contentType ?? value.content_type ?? value.type);
  const contentBase64 = asNonEmptyString(value.contentBase64 ?? value.content_base64);

  if (documentId && (blobId || contentBase64)) {
    throw new Error('must use documentId or inline content, not both.');
  }
  if (blobId && contentBase64) {
    throw new Error('must use a blob/document reference or inline content, not both.');
  }
  if (!documentId && !blobId && (!filename || !contentType || !contentBase64)) {
    throw new Error('each attachment needs filename, contentType, and contentBase64.');
  }
  if (blobId && (!filename || !contentType)) {
    throw new Error('each blob attachment needs filename and contentType.');
  }
  if (contentBase64) {
    // Validate here so malformed bytes cannot be persisted in a staged message.
    decodedBytes(contentBase64);
  }
  if (value.size != null && (!Number.isInteger(value.size) || value.size < 0)) {
    throw new Error('attachment size must be a non-negative integer.');
  }

  return {
    ...(documentId ? { documentId } : {}),
    ...(blobId ? { blobId } : {}),
    ...(filename ? { filename } : {}),
    ...(contentType ? { contentType: mimeType(contentType) } : {}),
    ...(contentBase64 ? { contentBase64 } : {}),
    ...(value.size != null ? { size: value.size } : {}),
  };
}

/** Validate caps/types and return normalized records for service-layer use. */
export function validateComposeAttachments(
  rawAttachments: unknown[] | undefined,
  policy: ComposeAttachmentPolicy = composeAttachmentPolicy(),
): NormalizedComposeAttachment[] {
  if (!rawAttachments?.length) return [];
  if (rawAttachments.length > policy.maxFiles) {
    throw new Error(`At most ${policy.maxFiles} attachments are allowed.`);
  }

  let totalBytes = 0;
  const normalized = rawAttachments.map(normalizeComposeAttachment);
  for (const attachment of normalized) {
    // A documentId is resolved against the tenant/mailbox store by EmailService
    // before this function is called a second time. Its metadata is unknown on
    // the first pass, so only the reference shape is checked there.
    if (attachment.documentId && !attachment.filename && !attachment.contentType) continue;
    if (!attachment.filename || !attachment.contentType) {
      throw new Error('Each attachment needs a filename and contentType.');
    }
    if (!allowedType(attachment.filename, attachment.contentType, policy)) {
      throw new Error(
        `Attachment ${attachment.filename} has a disallowed type (${attachment.contentType}). ` +
          `Allowed types: ${[...policy.allowedTypes].join(', ')}.`,
      );
    }
    if (attachment.contentBase64) {
      assertAttachmentContent(
        attachment.filename,
        attachment.contentType,
        base64Head(attachment.contentBase64),
      );
    }

    const bytes = attachment.contentBase64
      ? decodedBytes(attachment.contentBase64)
      : attachment.size;
    if (bytes != null) {
      if (bytes > policy.maxFileBytes) {
        throw new Error(
          `Attachment ${attachment.filename} exceeds the ${Math.round(policy.maxFileBytes / (1024 * 1024))} MB per-file limit.`,
        );
      }
      totalBytes += bytes;
    }
  }
  if (totalBytes > policy.maxTotalBytes) {
    throw new Error(
      `Attachments exceed the ${Math.round(policy.maxTotalBytes / (1024 * 1024))} MB total limit.`,
    );
  }
  return normalized.map((attachment) =>
    attachment.contentBase64
      ? { ...attachment, size: decodedBytes(attachment.contentBase64) }
      : attachment,
  );
}
