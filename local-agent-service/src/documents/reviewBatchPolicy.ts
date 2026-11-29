/**
 * 文学审校专用的纯分批策略。初译批次不使用这组限制。
 * 段数或源文字符预算达到上限即切分；超长单段保持完整并单独成批。
 */
export function chunkLiteraryReviewSegments<T extends { source?: unknown; text?: unknown }>(
  segments: readonly T[],
  maxSegments = 4,
  maxSourceChars = 3_000,
): T[][] {
  const segmentLimit = Math.max(1, Math.floor(maxSegments) || 1);
  const charLimit = Math.max(1, Math.floor(maxSourceChars) || 1);
  const groups: T[][] = [];
  let current: T[] = [];
  let sourceChars = 0;
  for (const segment of segments) {
    const source = typeof segment.source === 'string'
      ? segment.source
      : typeof segment.text === 'string' ? segment.text : '';
    const size = source.length;
    if (current.length && (
      current.length >= segmentLimit ||
      sourceChars + size > charLimit
    )) {
      groups.push(current);
      current = [];
      sourceChars = 0;
    }
    current.push(segment);
    sourceChars += size;
    if (size > charLimit) {
      groups.push(current);
      current = [];
      sourceChars = 0;
    }
  }
  if (current.length) groups.push(current);
  return groups;
}