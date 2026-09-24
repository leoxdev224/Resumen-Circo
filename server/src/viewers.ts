export const viewers = [
  { key: 'martin', email: 'martin.cuentaa1@gmail.com', defaultName: 'MARTIN', tokenEnv: 'HG_MARTIN_TOKEN' },
  { key: 'recash', email: 'recashgestion@gmail.com', defaultName: 'THOMY', tokenEnv: 'HG_RECASH_TOKEN' },
  { key: 'gestionusdt', email: 'gestionusdt@atomicmail.io', defaultName: 'VICTOR', tokenEnv: 'HG_GESTIONUSDT_TOKEN' },
] as const;

export type ViewerKey = typeof viewers[number]['key'];

export function getViewer(key: unknown) {
  return viewers.find((viewer) => viewer.key === key);
}

export function viewerToken(key: ViewerKey): string {
  const viewer = getViewer(key)!;
  return (process.env[viewer.tokenEnv] || (key === 'martin' ? process.env.HG_TOKEN || process.env.HG_API_TOKEN : '') || '').trim();
}

export function publicViewers() {
  return viewers.map(({ key, email, defaultName }) => ({ key, email, name: defaultName, apiConfigured: Boolean(viewerToken(key)) }));
}
