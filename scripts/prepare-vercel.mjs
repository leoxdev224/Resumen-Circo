import { rmSync } from 'node:fs';
import { resolve } from 'node:path';

const isVercelBuild = process.env.VERCEL === '1' || Boolean(process.env.VERCEL_ENV);

if (isVercelBuild) {
  // The build artifacts are already in public/ and server/dist/. Removing the
  // TypeScript sources prevents Vercel's second transpilation pass from
  // scanning the client workspace with its default compiler options.
  for (const path of [
    'client/src',
    'server/src',
    'client/tsconfig.json',
    'client/tsconfig.app.json',
    'client/vite.config.ts',
    'server/tsconfig.json',
    'tsconfig.json',
    'global.d.ts'
  ]) {
    rmSync(resolve(path), { recursive: true, force: true });
  }
}
