import { isUtf8 } from 'node:buffer';

export function markdownByteRefusal(path: string, bytes: Buffer) {
  if (bytes.includes(0)) return {
    code: 'content_null_bytes' as const, message: `${path} contains a NUL byte. Markdown must be UTF-8 text without NUL bytes.`,
  };
  if (!isUtf8(bytes)) return {
    code: 'file_unreadable' as const, reason: 'not_utf8' as const,
    message: `${path} is not valid UTF-8. Preserve the original and check its encoding before saving a UTF-8 copy.`,
  };
  return null;
}
