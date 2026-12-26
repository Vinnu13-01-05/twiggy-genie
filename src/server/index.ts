import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { CONFIG } from './config.js';
import { getDb } from './db.js';
import { startOrderSimulator } from './commerce.js';
import { handleMcpHttpRequest } from './mcp.js';
import { apiRouter } from './routes/api.js';

export function createApp() {
  getDb();

  const app = express();
  app.use(
    cors({
      origin: true,
      exposedHeaders: ['mcp-session-id', 'Mcp-Session-Id']
    })
  );
  app.use(express.json({ limit: '2mb' }));

  app.use('/api', apiRouter);

  app.all('/mcp', (req: Request, res: Response, next: NextFunction) => {
    handleMcpHttpRequest(req, res).catch(next);
  });

  // Serve built React SPA when present (production & built mode)
  const publicDir = path.resolve(process.cwd(), 'dist/public');
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
    app.get(/^(?!\/api|\/mcp).*/, (_req: Request, res: Response) => {
      res.sendFile(path.join(publicDir, 'index.html'));
    });
  } else {
    app.get('/', (_req: Request, res: Response) => {
      res.json({
        name: 'Twiggy Genie API & MCP Server',
        health: '/api/health',
        mcp: '/mcp',
        eval_token: 'POST /api/eval/token',
        note: 'Run "npm run build:web" to serve the web UI from dist/public, or run Vite dev server on :5173.'
      });
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const msg = err instanceof Error ? err.message : 'Internal server error';
    res.status(500).json({ error: 'SERVER_ERROR', message: msg });
  });

  return app;
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const app = createApp();
  startOrderSimulator();
  app.listen(CONFIG.port, () => {
    console.log(`Twiggy Genie server listening on http://localhost:${CONFIG.port}`);
    console.log(`MCP Streamable HTTP endpoint: http://localhost:${CONFIG.port}/mcp`);
  });
}
