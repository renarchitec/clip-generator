import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import type { LiveSourceInfo } from '@clipper/shared';
import { Job, Queue, QueueEvents } from 'bullmq';
import { AppConfig } from '../config/app-config.service';
import { redisConnection } from '../queue/redis';
import { parseSourceInfoFromUrl } from './source-info';

export const SOURCE_INFO_QUEUE = 'source-info';
const WAIT_MS = 75_000;

@Injectable()
export class LiveSourceService implements OnApplicationShutdown {
  private readonly events: QueueEvents;

  constructor(
    config: AppConfig,
    @InjectQueue(SOURCE_INFO_QUEUE) private readonly queue: Queue<{ url: string }, LiveSourceInfo>,
  ) {
    this.events = new QueueEvents(SOURCE_INFO_QUEUE, { connection: redisConnection(config.redisUrl) });
  }

  async onApplicationShutdown() {
    await this.events.close();
  }

  async probe(url: string): Promise<LiveSourceInfo | undefined> {
    if (url.length > 2048 || parseSourceInfoFromUrl(url).platform !== 'youtube') return;
    let job: Job<{ url: string }, LiveSourceInfo> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    try {
      const work = async () => {
        job = await this.queue.add('source-info', { url }, {
          attempts: 1, removeOnComplete: true, removeOnFail: true,
        });
        if (expired) {
          void job.remove().catch(() => undefined);
          return;
        }
        return job.waitUntilFinished(this.events, WAIT_MS);
      };
      return await Promise.race([work(), new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), WAIT_MS);
      })]);
    } catch {
      return undefined;
    } finally {
      expired = true;
      clearTimeout(timer);
      if (job) void job.remove().catch(() => undefined);
    }
  }
}
