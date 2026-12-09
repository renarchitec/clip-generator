import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import {
  EDITOR_CAPTION_EDIT_MAX,
  EDITOR_CAPTION_SOURCE_MAX_BYTES,
  EDITOR_CAPTION_SOURCE_MAX_CUES,
  EDITOR_CAPTION_SOURCE_MAX_RANGES,
  EDITOR_CAPTION_SOURCE_MAX_WORDS,
  EDITOR_CAPTION_TEXT_MAX_SCALARS,
  EDITOR_CAPTION_WORD_MAX_SCALARS,
  EDITOR_ID_REGEX,
  EDITOR_MAX_MOTION_SEGMENTS,
  EDITOR_MIN_SEGMENT_FRAMES,
  EDITOR_MOTION_MAX_INTENSITY,
  EDITOR_MOTION_MIN_INTENSITY,
  EDITOR_TIMELINE_FPS,
  MOTION_EASINGS,
  MOTION_PRESETS,
  editorSegmentFrames,
  normalizeEditorCaptionText,
  type CaptionCueEdit,
  type EditorCaptionSource,
  type EditorCaptionWord,
  type EditorSourceCaptionCue,
  type MediaCutSegment,
  type MotionEasing,
  type MotionPreset,
  type MotionSegment,
} from '@clipper/shared';

const COVERAGE_EPS = 1e-4;

export function scalarCount(text: string): number {
  return Array.from(text).length;
}

export function mergeDisjointRanges(
  ranges: ReadonlyArray<MediaCutSegment>,
  maxEnd?: number,
): MediaCutSegment[] {
  const clipped: MediaCutSegment[] = [];
  for (const r of ranges) {
    if (!Number.isFinite(r.startSec) || !Number.isFinite(r.endSec)) continue;
    const startSec = Math.max(0, r.startSec);
    const endSec = maxEnd != null && Number.isFinite(maxEnd) ? Math.min(r.endSec, maxEnd) : r.endSec;
    if (endSec > startSec + 1e-6) {
      clipped.push({ startSec, endSec });
    }
  }
  clipped.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  const merged: MediaCutSegment[] = [];
  for (const seg of clipped) {
    const prev = merged.at(-1);
    if (prev && seg.startSec <= prev.endSec + 1e-6) {
      prev.endSec = Math.max(prev.endSec, seg.endSec);
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

export function rangeCoveredBy(
  coveredRanges: ReadonlyArray<MediaCutSegment>,
  startSec: number,
  endSec: number,
): boolean {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return false;
  return coveredRanges.some(
    (r) => r.startSec <= startSec + COVERAGE_EPS && r.endSec >= endSec - COVERAGE_EPS,
  );
}

export function edlCoveredByCaptionSource(
  source: EditorCaptionSource | null | undefined,
  cuts: ReadonlyArray<MediaCutSegment>,
): boolean {
  if (!source || cuts.length === 0) return false;
  return cuts.every((cut) => rangeCoveredBy(source.coveredRanges, cut.startSec, cut.endSec));
}

export function uncoveredEdlRanges(
  source: EditorCaptionSource | null | undefined,
  cuts: ReadonlyArray<MediaCutSegment>,
): MediaCutSegment[] {
  const requested = mergeDisjointRanges(cuts);
  if (!source || source.coveredRanges.length === 0) return requested;
  const covered = mergeDisjointRanges(source.coveredRanges);
  const out: MediaCutSegment[] = [];
  for (const req of requested) {
    let cursor = req.startSec;
    for (const cov of covered) {
      if (cov.endSec <= cursor + COVERAGE_EPS) continue;
      if (cov.startSec >= req.endSec - COVERAGE_EPS) break;
      if (cov.startSec > cursor + COVERAGE_EPS) {
        out.push({ startSec: cursor, endSec: Math.min(req.endSec, cov.startSec) });
      }
      cursor = Math.max(cursor, cov.endSec);
      if (cursor >= req.endSec - COVERAGE_EPS) break;
    }
    if (cursor < req.endSec - COVERAGE_EPS) {
      out.push({ startSec: cursor, endSec: req.endSec });
    }
  }
  return mergeDisjointRanges(out);
}

export function sanitizeEditorCaptionSource(
  raw: unknown,
  knownDurationSec?: number,
): EditorCaptionSource | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Partial<EditorCaptionSource>;
  if (candidate.version !== 1 || !Array.isArray(candidate.coveredRanges) || !Array.isArray(candidate.cues)) {
    return null;
  }
  if (
    candidate.coveredRanges.length > EDITOR_CAPTION_SOURCE_MAX_RANGES ||
    candidate.cues.length > EDITOR_CAPTION_SOURCE_MAX_CUES
  ) {
    return null;
  }
  const maxDur =
    knownDurationSec != null && Number.isFinite(knownDurationSec) && knownDurationSec > 0
      ? knownDurationSec + 0.5
      : undefined;

  const coveredRanges: MediaCutSegment[] = [];
  let prevRangeEnd = 0;
  for (let i = 0; i < candidate.coveredRanges.length; i++) {
    const r = candidate.coveredRanges[i];
    if (!r || typeof r !== 'object') return null;
    const { startSec, endSec } = r as MediaCutSegment;
    if (
      typeof startSec !== 'number' ||
      typeof endSec !== 'number' ||
      !Number.isFinite(startSec) ||
      !Number.isFinite(endSec) ||
      startSec < 0 ||
      endSec <= startSec ||
      (maxDur !== undefined && endSec > maxDur) ||
      (i > 0 && startSec < prevRangeEnd - 1e-6)
    ) {
      return null;
    }
    coveredRanges.push({ startSec: i > 0 ? Math.max(startSec, prevRangeEnd) : startSec, endSec });
    prevRangeEnd = endSec;
  }

  const seenIds = new Set<string>();
  const cues: EditorSourceCaptionCue[] = [];
  let prevCueEnd = 0;
  let totalWords = 0;

  for (let i = 0; i < candidate.cues.length; i++) {
    const c = candidate.cues[i];
    if (!c || typeof c !== 'object') return null;
    const { id, startSec, endSec, text, words } = c as EditorSourceCaptionCue;
    if (
      typeof id !== 'string' ||
      !EDITOR_ID_REGEX.test(id) ||
      seenIds.has(id) ||
      typeof startSec !== 'number' ||
      typeof endSec !== 'number' ||
      !Number.isFinite(startSec) ||
      !Number.isFinite(endSec) ||
      startSec < 0 ||
      endSec <= startSec ||
      (maxDur !== undefined && endSec > maxDur) ||
      (i > 0 && startSec < prevCueEnd - 1e-6) ||
      typeof text !== 'string'
    ) {
      return null;
    }
    const normalizedText = normalizeEditorCaptionText(text);
    if (!normalizedText || scalarCount(normalizedText) > EDITOR_CAPTION_TEXT_MAX_SCALARS) {
      return null;
    }
    const cleanStart = i > 0 ? Math.max(startSec, prevCueEnd) : startSec;
    if (endSec <= cleanStart || !rangeCoveredBy(coveredRanges, cleanStart, endSec)) {
      return null;
    }

    let cleanWords: EditorCaptionWord[] | undefined;
    if (words !== undefined) {
      if (!Array.isArray(words)) return null;
      totalWords += words.length;
      if (totalWords > EDITOR_CAPTION_SOURCE_MAX_WORDS) return null;
      cleanWords = [];
      let prevWordEnd = cleanStart;
      for (let wi = 0; wi < words.length; wi++) {
        const w = words[wi];
        if (!w || typeof w !== 'object') return null;
        const { startSec: ws, endSec: we, text: wt } = w as EditorCaptionWord;
        if (
          typeof ws !== 'number' ||
          typeof we !== 'number' ||
          typeof wt !== 'string' ||
          !Number.isFinite(ws) ||
          !Number.isFinite(we) ||
          ws < cleanStart - 1e-4 ||
          we > endSec + 1e-4 ||
          we <= ws ||
          (wi > 0 && ws < prevWordEnd - 1e-4)
        ) {
          return null;
        }
        const normWord = normalizeEditorCaptionText(wt);
        if (!normWord || scalarCount(normWord) > EDITOR_CAPTION_WORD_MAX_SCALARS) {
          return null;
        }
        const clampedWs = Math.max(cleanStart, wi > 0 ? Math.max(ws, prevWordEnd) : ws);
        const clampedWe = Math.min(endSec, we);
        if (clampedWe > clampedWs) {
          cleanWords.push({ startSec: clampedWs, endSec: clampedWe, text: normWord });
          prevWordEnd = clampedWe;
        }
      }
    }

    seenIds.add(id);
    cues.push({
      id,
      startSec: cleanStart,
      endSec,
      text: normalizedText,
      ...(cleanWords && cleanWords.length > 0 ? { words: cleanWords } : {}),
    });
    prevCueEnd = endSec;
  }

  const out: EditorCaptionSource = { version: 1, coveredRanges, cues };
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > EDITOR_CAPTION_SOURCE_MAX_BYTES) {
    return null;
  }
  return out;
}

export function mergeEditorCaptionSources(
  existing: EditorCaptionSource | null | undefined,
  incoming: EditorCaptionSource | null | undefined,
  knownDurationSec?: number,
): EditorCaptionSource | null {
  if (!existing) return incoming ?? null;
  if (!incoming) return existing;
  const maxDur =
    knownDurationSec != null && Number.isFinite(knownDurationSec) && knownDurationSec > 0
      ? knownDurationSec
      : undefined;
  const coveredRanges = mergeDisjointRanges(
    [...existing.coveredRanges, ...incoming.coveredRanges],
    maxDur,
  ).slice(0, EDITOR_CAPTION_SOURCE_MAX_RANGES);

  const retained = existing.cues.map((c) => ({ ...c, ...(c.words ? { words: [...c.words] } : {}) }));
  const seenIds = new Set(retained.map((c) => c.id));
  let totalWords = retained.reduce((sum, c) => sum + (c.words?.length ?? 0), 0);

  for (const cue of incoming.cues) {
    if (retained.length >= EDITOR_CAPTION_SOURCE_MAX_CUES) break;
    if (seenIds.has(cue.id)) continue;
    if (rangeCoveredBy(existing.coveredRanges, cue.startSec, cue.endSec)) continue;
    if (retained.some((r) => cue.startSec < r.endSec - 1e-6 && cue.endSec > r.startSec + 1e-6)) {
      continue;
    }
    if (!rangeCoveredBy(coveredRanges, cue.startSec, cue.endSec)) continue;
    const wordCount = cue.words?.length ?? 0;
    const includeWords = totalWords + wordCount <= EDITOR_CAPTION_SOURCE_MAX_WORDS;
    if (includeWords) totalWords += wordCount;
    seenIds.add(cue.id);
    retained.push({
      id: cue.id,
      startSec: cue.startSec,
      endSec: cue.endSec,
      text: cue.text,
      ...(includeWords && cue.words?.length ? { words: cue.words } : {}),
    });
  }
  retained.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  const candidate: EditorCaptionSource = { version: 1, coveredRanges, cues: retained };
  return sanitizeEditorCaptionSource(candidate, knownDurationSec) ?? existing;
}

export function canonicalizePrimaryCuts(
  cuts: ReadonlyArray<MediaCutSegment>,
): MediaCutSegment[] | null {
  if (cuts.length < 1 || cuts.length > 30) return null;
  const out: MediaCutSegment[] = [];
  for (let i = 0; i < cuts.length; i++) {
    const rawStart = cuts[i].startSec;
    const endSec = cuts[i].endSec;
    if (!Number.isFinite(rawStart) || !Number.isFinite(endSec) || rawStart < 0) return null;
    let startSec = rawStart;
    if (i > 0) {
      const prevEnd = out[i - 1].endSec;
      if (startSec < prevEnd - 0.001) return null;
      if (startSec < prevEnd) startSec = prevEnd;
    }
    if (
      endSec - startSec < 0.2 - 1e-9 ||
      editorSegmentFrames(startSec, endSec) < EDITOR_MIN_SEGMENT_FRAMES
    ) {
      return null;
    }
    out.push({ startSec, endSec });
  }
  return out;
}

export function normalizeCaptionCueEditsSyntax(
  edits: ReadonlyArray<CaptionCueEdit>,
): CaptionCueEdit[] {
  if (edits.length > EDITOR_CAPTION_EDIT_MAX) {
    throw new BadRequestException(`captionCueEdits: Maximum ${EDITOR_CAPTION_EDIT_MAX} edits allowed.`);
  }
  const seen = new Set<string>();
  const out: CaptionCueEdit[] = [];
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (!EDITOR_ID_REGEX.test(edit.cueId) || seen.has(edit.cueId)) {
      throw new BadRequestException(`captionCueEdits.${i}.cueId: Cue ID must be valid and unique.`);
    }
    seen.add(edit.cueId);
    const hasField =
      edit.startSec !== undefined ||
      edit.endSec !== undefined ||
      edit.text !== undefined ||
      edit.hidden !== undefined;
    if (!hasField) {
      throw new BadRequestException(`captionCueEdits.${i}: At least one edit field is required.`);
    }
    if (edit.startSec !== undefined && (!Number.isFinite(edit.startSec) || edit.startSec < 0)) {
      throw new BadRequestException(`captionCueEdits.${i}.startSec: Invalid startSec.`);
    }
    if (edit.endSec !== undefined && (!Number.isFinite(edit.endSec) || edit.endSec <= 0)) {
      throw new BadRequestException(`captionCueEdits.${i}.endSec: Invalid endSec.`);
    }
    if (
      edit.startSec !== undefined &&
      edit.endSec !== undefined &&
      edit.endSec - edit.startSec < 1 / EDITOR_TIMELINE_FPS - 1e-6
    ) {
      throw new BadRequestException(
        `captionCueEdits.${i}: Edited cue duration must be at least one frame.`,
      );
    }
    let normalizedText: string | undefined;
    if (edit.text !== undefined) {
      const norm = normalizeEditorCaptionText(edit.text);
      if (!norm) {
        throw new BadRequestException(
          `captionCueEdits.${i}.text: Caption text must be non-empty, <= ${EDITOR_CAPTION_TEXT_MAX_SCALARS} characters, and contain no control characters.`,
        );
      }
      normalizedText = norm;
    }
    out.push({
      cueId: edit.cueId,
      ...(edit.startSec !== undefined ? { startSec: edit.startSec } : {}),
      ...(edit.endSec !== undefined ? { endSec: edit.endSec } : {}),
      ...(normalizedText !== undefined ? { text: normalizedText } : {}),
      ...(edit.hidden !== undefined ? { hidden: edit.hidden } : {}),
    });
  }
  return out;
}

export function validateCaptionCueEditsAgainstSource(
  edits: ReadonlyArray<CaptionCueEdit> | null | undefined,
  source: EditorCaptionSource | null | undefined,
  edlCuts: ReadonlyArray<MediaCutSegment>,
  captionsEnabled: boolean,
  knownDurationSec?: number,
): void {
  if (!edits || edits.length === 0) return;
  if (!source) {
    if (captionsEnabled) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'caption_source_incomplete',
        message: 'Timed caption source is not prepared for the active timeline.',
      });
    }
    throw new BadRequestException('captionCueEdits: Unknown cue IDs for this clip.');
  }
  const cueById = new Map(source.cues.map((c) => [c.id, c]));
  const editById = new Map<string, CaptionCueEdit>();
  for (const edit of edits) {
    if (!cueById.has(edit.cueId)) {
      throw new BadRequestException(`captionCueEdits: Unknown cueId "${edit.cueId}".`);
    }
    editById.set(edit.cueId, edit);
  }
  const minDur = 1 / EDITOR_TIMELINE_FPS - 1e-6;
  const maxDur =
    knownDurationSec != null && Number.isFinite(knownDurationSec) && knownDurationSec > 0
      ? knownDurationSec + 1e-4
      : undefined;

  let prevEnd = -1;
  for (const cue of source.cues) {
    const edit = editById.get(cue.id);
    const startSec = edit?.startSec ?? cue.startSec;
    const endSec = edit?.endSec ?? cue.endSec;
    if (
      startSec < 0 ||
      endSec - startSec < minDur ||
      (maxDur !== undefined && endSec > maxDur) ||
      !rangeCoveredBy(source.coveredRanges, startSec, endSec)
    ) {
      throw new BadRequestException(
        `captionCueEdits: Cue "${cue.id}" timing is outside covered source bounds.`,
      );
    }
    if (prevEnd >= 0 && startSec < prevEnd - 1e-6) {
      throw new BadRequestException(
        `captionCueEdits: Cue "${cue.id}" overlaps an adjacent caption cue.`,
      );
    }
    prevEnd = endSec;
  }

  if (captionsEnabled && !edlCoveredByCaptionSource(source, edlCuts)) {
    throw new UnprocessableEntityException({
      statusCode: 422,
      code: 'caption_source_incomplete',
      message: 'Timed caption coverage is incomplete for the retained timeline segments.',
    });
  }
}

export function validateMotionSegmentsSyntax(
  segments: ReadonlyArray<MotionSegment>,
  totalFrames?: number,
): MotionSegment[] {
  if (segments.length > EDITOR_MAX_MOTION_SEGMENTS) {
    throw new BadRequestException(
      `motionSegments: Maximum ${EDITOR_MAX_MOTION_SEGMENTS} motion segments allowed.`,
    );
  }
  const seen = new Set<string>();
  let prevB = 0;
  const out: MotionSegment[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!EDITOR_ID_REGEX.test(seg.id) || seen.has(seg.id)) {
      throw new BadRequestException(`motionSegments.${i}.id: Motion ID must be valid and unique.`);
    }
    seen.add(seg.id);
    if (
      !Number.isFinite(seg.startSec) ||
      !Number.isFinite(seg.endSec) ||
      seg.startSec < 0 ||
      seg.endSec <= seg.startSec
    ) {
      throw new BadRequestException(`motionSegments.${i}: Invalid motion time bounds.`);
    }
    const rawA = seg.startSec * EDITOR_TIMELINE_FPS;
    const rawB = seg.endSec * EDITOR_TIMELINE_FPS;
    const a = Math.round(rawA);
    const b = Math.round(rawB);
    if (Math.abs(rawA - a) > 1e-6 || Math.abs(rawB - b) > 1e-6) {
      throw new BadRequestException(
        `motionSegments.${i}: Motion bounds must align to the 30 fps frame grid.`,
      );
    }
    if (b - a < EDITOR_MIN_SEGMENT_FRAMES) {
      throw new BadRequestException(
        `motionSegments.${i}: Motion segment must be at least ${EDITOR_MIN_SEGMENT_FRAMES} frames.`,
      );
    }
    if (i > 0 && a < prevB) {
      throw new BadRequestException(
        `motionSegments.${i}: Motion segments must be sorted and non-overlapping.`,
      );
    }
    if (totalFrames !== undefined && b > totalFrames) {
      throw new BadRequestException(
        `motionSegments.${i}: Motion segment exceeds total output frame count (${totalFrames}).`,
      );
    }
    if (!(MOTION_PRESETS as readonly string[]).includes(seg.preset)) {
      throw new BadRequestException(`motionSegments.${i}.preset: Invalid motion preset.`);
    }
    if (!(MOTION_EASINGS as readonly string[]).includes(seg.easing)) {
      throw new BadRequestException(`motionSegments.${i}.easing: Invalid motion easing.`);
    }
    if (
      !Number.isFinite(seg.intensity) ||
      seg.intensity < EDITOR_MOTION_MIN_INTENSITY ||
      seg.intensity > EDITOR_MOTION_MAX_INTENSITY
    ) {
      throw new BadRequestException(
        `motionSegments.${i}.intensity: Intensity must be within [${EDITOR_MOTION_MIN_INTENSITY}, ${EDITOR_MOTION_MAX_INTENSITY}].`,
      );
    }
    prevB = b;
    out.push({
      id: seg.id,
      startSec: seg.startSec,
      endSec: seg.endSec,
      preset: seg.preset as MotionPreset,
      intensity: seg.intensity,
      easing: seg.easing as MotionEasing,
    });
  }
  return out;
}
