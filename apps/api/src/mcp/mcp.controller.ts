import { All, Controller, Logger, Post, Req, Res } from '@nestjs/common';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { ClipCaptionsService } from '../clips/clip-captions.service';
import { ClipsService } from '../clips/clips.service';
import { AppConfig } from '../config/app-config.service';
import { DemoService } from '../demo/demo.service';
import { JobsService } from '../jobs/jobs.service';
import { PublicationMetricsService } from '../publish/publication-metrics.service';
import { PublishService } from '../publish/publish.service';
import { SocialService } from '../social/social.service';
import { TemplatesService } from '../templates/templates.service';
import { buildMcpServer, type McpDeps } from './mcp-tools';

/**
 * Server MCP Streamable HTTP mode stateless di POST /api/mcp.
 * Auth lewat AuthGuard global (Bearer token API `dc_…` atau sesi); satu McpServer per request.
 */
@Controller('mcp')
export class McpController {
  private readonly logger = new Logger(McpController.name);
  private readonly deps: McpDeps;

  constructor(
    jobs: JobsService,
    clips: ClipsService,
    captions: ClipCaptionsService,
    publish: PublishService,
    metrics: PublicationMetricsService,
    social: SocialService,
    demo: DemoService,
    templates: TemplatesService,
    config: AppConfig,
  ) {
    this.deps = { jobs, clips, captions, publish, metrics, social, demo, templates, publicWebUrl: config.publicWebUrl };
  }

  @Post()
  async handle(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    const server = buildMcpServer(this.deps, user);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      this.logger.error(`MCP request gagal: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  }

  /** Mode stateless: tidak ada stream SSE GET maupun sesi untuk DELETE. */
  @All()
  methodNotAllowed(@Res() res: Response): void {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    });
  }
}
