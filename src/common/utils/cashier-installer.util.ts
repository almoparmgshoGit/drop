import type { NextFunction, Request, Response } from 'express';
import { createReadStream } from 'fs';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { pipeline } from 'stream/promises';

type Manifest = { app?: { version: string; size: number; file?: string; parts?: { h: string }[] } };

/**
 * The first 1.0.10 cashier programs download the installer as one file named in the manifest (`app.file`). It is published
 * in parts (GitHub takes no file over 100 MB), so for them the manifest names a whole file, joined from the parts as it is
 * sent. Programs that know the parts ignore it. Everything else goes on to the static files.
 */
export function cashierInstaller(folder: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const wanted = req.path.replace(/^\//, '');
    if (!['GET', 'HEAD'].includes(req.method) || !(wanted === 'manifest.json' || wanted.startsWith('app/'))) return next();
    try {
      const manifest = JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8')) as Manifest;
      const parts = (manifest.app?.parts ?? []).filter((part) => /^[0-9a-f]{64}$/.test(part.h));
      if (!manifest.app || !parts.length) return next();
      const file = `app/durob-cashier-${manifest.app.version}.exe`;
      if (wanted === 'manifest.json') {
        manifest.app.file = file;
        res.setHeader('Cache-Control', 'no-store');
        res.json(manifest);
        return;
      }
      if (wanted !== file) return next();
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', manifest.app.size);
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      await pipeline(async function* () {
        for (const part of parts) yield* createReadStream(join(folder, 'files', part.h));
      }, res);
    } catch (error) {
      // A program that closed halfway needs no answer.
      if (res.headersSent) res.destroy();
      else next(error);
    }
  };
}
