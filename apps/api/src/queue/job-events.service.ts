import { Injectable } from '@nestjs/common';
import type { StoredWatermarkValue } from '../watermarks/watermark-helpers';
import type { StoredOutro } from '../outros/outro-helpers';
import { Observable, Subject } from 'rxjs';
import type {
  CaptionStyle,
  ClipActiveRenderSummary,
  ClipCandidateEngagement,
  ClipGoal,
  ClipPublicationSummary,
  HookMotionPair,
  HookPresentationSettings,
  PlatformCaptions,
  SourceWatermarkConfig,
  TranscriptSource,
  WorkspaceCaptionContext,
  WorkspaceEngagementSettings,
} from '@clipper/shared';

export interface JobSnapshot extends WorkspaceEngagementSettings {
  id: string;
  workspaceId: string | null;
  url: string;
  liveStreamId?: string | null;
  primarySource?: unknown;
  splitScreen?: unknown;
  description: string | null;
  mode: string;
  reframe: string;
  freeCrop?: import("@clipper/shared").FreeCrop | null;
  captions: boolean;
  hookBanner: boolean;
  hookTemplate?: import('@clipper/shared').HookTemplate;
  hookMotion: import('@clipper/shared').HookMotionPair;
  normalizeAudio: boolean;
  twoSpeakers: boolean;
  facecam: boolean;
  aspectRatio: string;
  /** Bahasa caption sosial: auto | id | en. */
  captionLanguage: string;
  transcriptSource: TranscriptSource;
  clipGoal?: ClipGoal;
  workspaceContext?: WorkspaceCaptionContext;
  /** Hashtag kustom job; bila diisi, caption klip memakainya tanpa hashtag otomatis. */
  customHashtags?: string[];
  captionStyle?: CaptionStyle | null;
  clipCount?: number;
  targetDurationSec?: number;
  /** Batas pemindaian sumber (detik); null = durasi penuh. */
  maxSourceSec?: number | null;
  ranges?: unknown;
  /** Snapshot watermark job: satu objek, array layer, atau null. */
  watermark?: StoredWatermarkValue | null;
  /** Konfigurasi source watermark (channel/URL sumber) job. */
  sourceWatermark?: SourceWatermarkConfig | null;
  /** Snapshot outro job: { outroId, filePath, durationSec } | null */
  outro?: StoredOutro | null;
  status: string;
  stage: string | null;
  progress: number;
  message: string | null;
  error: string | null;
  pendingClipsCount?: number;
  clips: ClipSnapshot[];
}

export interface ClipSnapshot extends ClipCandidateEngagement, HookPresentationSettings {
  id: string;
  workspaceId: string | null;
  title: string;
  startSec: number;
  endSec: number;
  caption: string | null;
  hashtags: string[];
  platformCaptions: PlatformCaptions | null;
  viralScore?: number | null;
  hookText?: string | null;
  hookBanner?: boolean;
  hookMotion?: HookMotionPair;
  editorRevision?: number;
  activeRender?: ClipActiveRenderSummary | null;
  downloadedAt: Date | null;
  deletedAt: Date | null;
  /** Ringkasan publikasi terbaru per akun untuk badge kartu. */
  publications?: ClipPublicationSummary[];
}

/**
 * Jembatan antara listener QueueEvents dan endpoint SSE.
 * Subject per job id; ditutup begitu job mencapai status akhir karena klien
 * baru selalu menerima state terbaru dari database lebih dulu.
 */
@Injectable()
export class JobEventsService {
  private readonly streams = new Map<string, Subject<JobSnapshot>>();

  private editorRenderLookup?: (userId: string) => Map<string, ClipActiveRenderSummary>;

  setEditorRenderLookup(lookup: (userId: string) => Map<string, ClipActiveRenderSummary>): void {
    this.editorRenderLookup = lookup;
  }

  publish(snapshot: JobSnapshot, userId?: string): void {
    const active = userId ? this.editorRenderLookup?.(userId) : undefined;
    this.streamFor(snapshot.id).next(active ? {
      ...snapshot,
      clips: snapshot.clips.map((clip) => ({ ...clip, activeRender: active.get(clip.id) ?? null })),
    } : snapshot);
  }

  watch(jobId: string): Observable<JobSnapshot> {
    return this.streamFor(jobId).asObservable();
  }

  close(jobId: string): void {
    const stream = this.streams.get(jobId);
    if (!stream) return;

    stream.complete();
    this.streams.delete(jobId);
  }

  private streamFor(jobId: string): Subject<JobSnapshot> {
    let stream = this.streams.get(jobId);
    if (!stream) {
      stream = new Subject<JobSnapshot>();
      this.streams.set(jobId, stream);
    }
    return stream;
  }
}
