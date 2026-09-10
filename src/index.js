// Vercel uses the compiled server entrypoint so it does not run its
// TypeScript compiler over the client workspace.
import 'express';
import app from '../server/dist/index.js';

export default app;
