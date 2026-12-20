/** Slices without splitting a UTF-16 surrogate pair at the preview boundary. */
export function safePreviewSlice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const lastCode = text.charCodeAt(maxChars - 1);
  return lastCode >= 0xd800 && lastCode <= 0xdbff
    ? text.slice(0, maxChars - 1)
    : text.slice(0, maxChars);
}
