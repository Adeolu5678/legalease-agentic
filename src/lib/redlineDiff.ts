import type { RiskClause } from '../types/analysis';

export type DiffSegmentKind = 'equal' | 'delete' | 'insert';

export interface DiffSegment {
  kind: DiffSegmentKind;
  text: string;
}

export type ClauseDecisionStatus = 'pending' | 'accepted' | 'rejected';

export interface ClauseRedlineDecision {
  status: ClauseDecisionStatus;
  customRedline?: string;
}

export interface CompiledRedlineResult {
  compiledText: string;
  appliedClauseIds: string[];
  unmatchedClauseIds: string[];
  appliedCount: number;
  rejectedCount: number;
  pendingCount: number;
}

const MAX_LCS_CELLS = 2_000_000;

function tokenizeWords(text: string): string[] {
  if (!text) return [];
  return text.match(/\S+\s*|\s+/g) ?? [];
}

function mergeSegments(segments: DiffSegment[]): DiffSegment[] {
  const merged: DiffSegment[] = [];
  for (const seg of segments) {
    if (!seg.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === seg.kind) {
      prev.text += seg.text;
    } else {
      merged.push({ kind: seg.kind, text: seg.text });
    }
  }
  return merged;
}

/**
 * Word-level LCS diff on a single block (no line-splitting recursion).
 */
function computeWordBlockDiff(
  original: string,
  revised: string
): DiffSegment[] {
  if (original === revised) {
    return original ? [{ kind: 'equal', text: original }] : [];
  }
  if (!original) {
    return revised ? [{ kind: 'insert', text: revised }] : [];
  }
  if (!revised) {
    return [{ kind: 'delete', text: original }];
  }

  const aTokens = tokenizeWords(original);
  const bTokens = tokenizeWords(revised);

  let prefixLen = 0;
  const minLen = Math.min(aTokens.length, bTokens.length);
  while (prefixLen < minLen && aTokens[prefixLen] === bTokens[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    aTokens[aTokens.length - 1 - suffixLen] ===
      bTokens[bTokens.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const aMid = aTokens.slice(prefixLen, aTokens.length - suffixLen);
  const bMid = bTokens.slice(prefixLen, bTokens.length - suffixLen);

  const raw: DiffSegment[] = [];
  if (prefixLen > 0) {
    raw.push({ kind: 'equal', text: aTokens.slice(0, prefixLen).join('') });
  }

  if (aMid.length === 0 && bMid.length > 0) {
    raw.push({ kind: 'insert', text: bMid.join('') });
  } else if (bMid.length === 0 && aMid.length > 0) {
    raw.push({ kind: 'delete', text: aMid.join('') });
  } else if (aMid.length * bMid.length > MAX_LCS_CELLS) {
    raw.push({ kind: 'delete', text: aMid.join('') });
    raw.push({ kind: 'insert', text: bMid.join('') });
  } else if (aMid.length > 0 && bMid.length > 0) {
    const m = aMid.length;
    const n = bMid.length;
    const width = n + 1;
    const dp = new Uint32Array((m + 1) * width);

    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aMid[i] === bMid[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        raw.push({ kind: 'equal', text: aMid[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        raw.push({ kind: 'delete', text: aMid[i] });
        i += 1;
      } else {
        raw.push({ kind: 'insert', text: bMid[j] });
        j += 1;
      }
    }
    while (i < m) {
      raw.push({ kind: 'delete', text: aMid[i] });
      i += 1;
    }
    while (j < n) {
      raw.push({ kind: 'insert', text: bMid[j] });
      j += 1;
    }
  }

  if (suffixLen > 0) {
    raw.push({
      kind: 'equal',
      text: aTokens.slice(aTokens.length - suffixLen).join('')
    });
  }

  return raw;
}

function toLineTokens(text: string): string[] {
  const lines = text.split('\n');
  return lines.map((line, idx) => (idx < lines.length - 1 ? `${line}\n` : line));
}

/**
 * Finds Longest Increasing Subsequence of unique matching line pairs
 * between aLines[aStart..aEnd) and bLines[bStart..bEnd) in O(N log N).
 */
function findUniqueLineAnchors(
  aLines: string[],
  aStart: number,
  aEnd: number,
  bLines: string[],
  bStart: number,
  bEnd: number
): Array<{ aIdx: number; bIdx: number }> {
  const aCounts = new Map<string, number>();
  const aPos = new Map<string, number>();
  for (let i = aStart; i < aEnd; i += 1) {
    const line = aLines[i];
    aCounts.set(line, (aCounts.get(line) ?? 0) + 1);
    aPos.set(line, i);
  }

  const bCounts = new Map<string, number>();
  const bPos = new Map<string, number>();
  for (let j = bStart; j < bEnd; j += 1) {
    const line = bLines[j];
    bCounts.set(line, (bCounts.get(line) ?? 0) + 1);
    bPos.set(line, j);
  }

  const candidates: Array<{ aIdx: number; bIdx: number }> = [];
  for (let i = aStart; i < aEnd; i += 1) {
    const line = aLines[i];
    if (aCounts.get(line) === 1 && bCounts.get(line) === 1) {
      candidates.push({ aIdx: i, bIdx: bPos.get(line)! });
    }
  }

  if (candidates.length === 0) return [];

  // Patience / LIS on bIdx
  const tails: number[] = [];
  const tailIndices: number[] = [];
  const prev = new Int32Array(candidates.length).fill(-1);

  for (let k = 0; k < candidates.length; k += 1) {
    const bIdx = candidates[k].bIdx;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < bIdx) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = bIdx;
    tailIndices[lo] = k;
    if (lo > 0) prev[k] = tailIndices[lo - 1];
  }

  const anchors: Array<{ aIdx: number; bIdx: number }> = [];
  let cur = tailIndices[tails.length - 1];
  while (cur !== -1) {
    anchors.push(candidates[cur]);
    cur = prev[cur];
  }
  anchors.reverse();
  return anchors;
}

function diffLineRange(
  aLines: string[],
  aStart: number,
  aEnd: number,
  bLines: string[],
  bStart: number,
  bEnd: number,
  out: DiffSegment[]
): void {
  let aS = aStart;
  let aE = aEnd;
  let bS = bStart;
  let bE = bEnd;

  while (aS < aE && bS < bE && aLines[aS] === bLines[bS]) {
    out.push({ kind: 'equal', text: aLines[aS] });
    aS += 1;
    bS += 1;
  }

  const suffix: string[] = [];
  while (aS < aE && bS < bE && aLines[aE - 1] === bLines[bE - 1]) {
    suffix.push(aLines[aE - 1]);
    aE -= 1;
    bE -= 1;
  }

  const aLen = aE - aS;
  const bLen = bE - bS;

  if (aLen === 0 && bLen > 0) {
    out.push({ kind: 'insert', text: bLines.slice(bS, bE).join('') });
  } else if (bLen === 0 && aLen > 0) {
    out.push({ kind: 'delete', text: aLines.slice(aS, aE).join('') });
  } else if (aLen > 0 && bLen > 0) {
    if (aLen * bLen <= MAX_LCS_CELLS) {
      const lWidth = bLen + 1;
      const lDp = new Uint32Array((aLen + 1) * lWidth);
      for (let i = aLen - 1; i >= 0; i -= 1) {
        const rowOffset = i * lWidth;
        const nextRowOffset = (i + 1) * lWidth;
        for (let j = bLen - 1; j >= 0; j -= 1) {
          if (aLines[aS + i] === bLines[bS + j]) {
            lDp[rowOffset + j] = lDp[nextRowOffset + j + 1] + 1;
          } else {
            const down = lDp[nextRowOffset + j];
            const right = lDp[rowOffset + j + 1];
            lDp[rowOffset + j] = down >= right ? down : right;
          }
        }
      }

      let li = 0;
      let lj = 0;
      let aChanged: string[] = [];
      let bChanged: string[] = [];
      const flushChanged = () => {
        if (aChanged.length === 0 && bChanged.length === 0) return;
        out.push(
          ...computeWordBlockDiff(aChanged.join(''), bChanged.join(''))
        );
        aChanged = [];
        bChanged = [];
      };

      while (li < aLen && lj < bLen) {
        if (aLines[aS + li] === bLines[bS + lj]) {
          flushChanged();
          out.push({ kind: 'equal', text: aLines[aS + li] });
          li += 1;
          lj += 1;
        } else if (
          lDp[(li + 1) * lWidth + lj] >= lDp[li * lWidth + (lj + 1)]
        ) {
          aChanged.push(aLines[aS + li]);
          li += 1;
        } else {
          bChanged.push(bLines[bS + lj]);
          lj += 1;
        }
      }
      while (li < aLen) {
        aChanged.push(aLines[aS + li]);
        li += 1;
      }
      while (lj < bLen) {
        bChanged.push(bLines[bS + lj]);
        lj += 1;
      }
      flushChanged();
    } else {
      const anchors = findUniqueLineAnchors(aLines, aS, aE, bLines, bS, bE);
      if (anchors.length > 0) {
        let curA = aS;
        let curB = bS;
        for (const anchor of anchors) {
          diffLineRange(aLines, curA, anchor.aIdx, bLines, curB, anchor.bIdx, out);
          out.push({ kind: 'equal', text: aLines[anchor.aIdx] });
          curA = anchor.aIdx + 1;
          curB = anchor.bIdx + 1;
        }
        diffLineRange(aLines, curA, aE, bLines, curB, bE, out);
      } else {
        out.push(
          ...computeWordBlockDiff(
            aLines.slice(aS, aE).join(''),
            bLines.slice(bS, bE).join('')
          )
        );
      }
    }
  }

  for (let k = suffix.length - 1; k >= 0; k -= 1) {
    out.push({ kind: 'equal', text: suffix[k] });
  }
}

export function lineAlignedWordDiff(
  original: string,
  revised: string
): DiffSegment[] {
  const aLines = toLineTokens(original);
  const bLines = toLineTokens(revised);
  const raw: DiffSegment[] = [];
  diffLineRange(aLines, 0, aLines.length, bLines, 0, bLines.length, raw);
  return mergeSegments(raw);
}

/**
 * Deterministic word-level diff using line-aligned anchoring for multi-line
 * documents and Longest Common Subsequence (LCS) word diff on changed blocks.
 */
export function computeWordDiff(
  original: string,
  revised: string
): DiffSegment[] {
  if (original === revised) {
    return original ? [{ kind: 'equal', text: original }] : [];
  }
  if (!original) {
    return revised ? [{ kind: 'insert', text: revised }] : [];
  }
  if (!revised) {
    return [{ kind: 'delete', text: original }];
  }

  if (original.includes('\n') || revised.includes('\n')) {
    return lineAlignedWordDiff(original, revised);
  }

  return mergeSegments(computeWordBlockDiff(original, revised));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replaces the first matching occurrence of `excerpt` in `source` with `replacement`
 * (single-occurrence replacement using exact, flexible-whitespace, or 5-word anchor matching).
 */
function replaceExcerptInText(
  source: string,
  excerpt: string,
  replacement: string
): { updated: string; matched: boolean } {
  const cleanExcerpt = excerpt.trim();
  if (!cleanExcerpt) {
    return { updated: source, matched: false };
  }

  const exactIdx = source.indexOf(cleanExcerpt);
  if (exactIdx !== -1) {
    return {
      updated:
        source.slice(0, exactIdx) +
        replacement +
        source.slice(exactIdx + cleanExcerpt.length),
      matched: true
    };
  }

  // Fallback: match with flexible whitespace and case-insensitivity (capped to avoid massive regexes)
  const flexWords = cleanExcerpt.split(/\s+/).filter(Boolean);
  if (flexWords.length > 0 && flexWords.length <= 80) {
    try {
      const flexPattern = flexWords.map((part) => escapeRegExp(part)).join('\\s+');
      const flexRe = new RegExp(flexPattern, 'i');
      const flexMatch = flexRe.exec(source);
      if (flexMatch && typeof flexMatch.index === 'number') {
        return {
          updated:
            source.slice(0, flexMatch.index) +
            replacement +
            source.slice(flexMatch.index + flexMatch[0].length),
          matched: true
        };
      }
    } catch {
      // Fall through to 3rd-tier anchor match
    }
  }

  // 3rd-tier fallback: anchor match using first 5 words and last 5 words within <= 1200 chars
  const words = cleanExcerpt.split(/\s+/).filter(Boolean);
  if (words.length >= 6) {
    const startPattern = words.slice(0, 5).map(escapeRegExp).join('\\s+');
    const endPattern = words.slice(-5).map(escapeRegExp).join('\\s+');
    const startRe = new RegExp(startPattern, 'i');
    const startMatch = startRe.exec(source);
    if (startMatch && typeof startMatch.index === 'number') {
      const searchFrom = startMatch.index + startMatch[0].length;
      const tail = source.slice(searchFrom);
      const endRe = new RegExp(endPattern, 'i');
      const endMatch = endRe.exec(tail);
      if (endMatch && typeof endMatch.index === 'number') {
        const spanEnd = searchFrom + endMatch.index + endMatch[0].length;
        if (spanEnd - startMatch.index <= 1200) {
          return {
            updated:
              source.slice(0, startMatch.index) +
              replacement +
              source.slice(spanEnd),
            matched: true
          };
        }
      }
    }
  }

  return { updated: source, matched: false };
}

/**
 * Compiles a redlined contract by applying all accepted (or custom-edited)
 * clause redlines onto the source document text.
 */
export function compileRedlinedDocument(
  sourceText: string,
  clauses: RiskClause[],
  decisions: Record<string, ClauseRedlineDecision>
): CompiledRedlineResult {
  let compiledText = sourceText;
  const appliedClauseIds: string[] = [];
  const unmatchedClauseIds: string[] = [];
  const addenda: string[] = [];

  let appliedCount = 0;
  let rejectedCount = 0;
  let pendingCount = 0;

  for (const clause of clauses) {
    const decision = decisions[clause.id];
    const status = decision?.status ?? 'pending';

    if (status === 'rejected') {
      rejectedCount += 1;
      continue;
    }
    if (status !== 'accepted') {
      pendingCount += 1;
      continue;
    }

    appliedCount += 1;
    const replacement =
      decision?.customRedline !== undefined && decision.customRedline.trim().length > 0
        ? decision.customRedline.trim()
        : clause.redlineProposal.trim();

    const { updated, matched } = replaceExcerptInText(
      compiledText,
      clause.excerpt,
      replacement
    );

    if (matched) {
      compiledText = updated;
      appliedClauseIds.push(clause.id);
    } else {
      unmatchedClauseIds.push(clause.id);
      addenda.push(`[Redline Addendum — ${clause.title}]: ${replacement}`);
    }
  }

  if (addenda.length > 0) {
    const separator = compiledText.endsWith('\n') ? '\n' : '\n\n';
    compiledText = `${compiledText}${separator}${addenda.join('\n\n')}`;
  }

  return {
    compiledText,
    appliedClauseIds,
    unmatchedClauseIds,
    appliedCount,
    rejectedCount,
    pendingCount
  };
}
