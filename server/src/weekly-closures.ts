export interface WeeklyClosureTransfer {
  id: string;
  occurredAt: string;
  periodStart?: string;
  account: string;
  client?: string;
  direction: 'IN' | 'OUT';
  amount: number;
  transferredAmount?: number;
}

export interface WeeklyClosureSourceRow {
  client?: string;
  account: string;
  transferAmount: number;
}

export interface WeeklyClosureRow {
  account: string;
  transferAmount: number;
  totalUsd: number;
}

export interface WeeklyClosure {
  client: string;
  from: string;
  to: string;
  biPrice: number;
  ratePercent: number;
  transferTotal: number;
  totalUsd: number;
  rows: WeeklyClosureRow[];
  message: string;
}

export interface WeeklyClosureOptions {
  from: string;
  to: string;
  biPrice: number;
  ratePercent: number;
}

const months = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

function dateParts(value: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error('La fecha debe tener formato AAAA-MM-DD.');
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function weeklyRange(weekEnding: string): { from: string; to: string } {
  const { year, month, day } = dateParts(weekEnding);
  const end = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(end.getTime()) || end.getUTCFullYear() !== year || end.getUTCMonth() !== month - 1 || end.getUTCDate() !== day) throw new Error('La fecha de cierre no es válida.');
  if (end.getUTCDay() !== 4) throw new Error('El cierre semanal debe finalizar un jueves.');
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 6);
  return { from: isoDate(start), to: isoDate(end) };
}

export function weekLabel(from: string, to: string): string {
  const start = dateParts(from);
  const end = dateParts(to);
  const startYear = start.year === end.year ? '' : ` de ${start.year}`;
  return `${start.day} de ${months[start.month - 1]}${startYear} al ${end.day} de ${months[end.month - 1]} de ${end.year}`;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function ars(value: number): string {
  return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
}

function usd(value: number): string {
  return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
}

export function formatClosureMessage(closure: Omit<WeeklyClosure, 'message'>): string {
  const lines = [
    `📊 <b>Equipo ${escapeHtml(closure.client)}</b>`,
    `💵 <b>Precio BI:</b> ${ars(closure.biPrice)}`,
    `🗓 <b>Semana:</b> ${weekLabel(closure.from, closure.to)}`,
    `📈 <b>Porcentaje:</b> ${closure.ratePercent.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}%`,
  ];
  for (const row of closure.rows) {
    lines.push('', `👤 <b>Titular:</b> ${escapeHtml(row.account)}`, `↗️ <b>Transferencia:</b> ${ars(row.transferAmount)}`, `💲 <b>Total a cobrar en USD:</b> ${usd(row.totalUsd)}`);
  }
  if (closure.rows.length > 1) lines.push('', `✅ <b>Total del equipo:</b> ${usd(closure.totalUsd)}`);
  return lines.join('\n');
}

export function buildWeeklyClosures(rows: WeeklyClosureSourceRow[], options: WeeklyClosureOptions): WeeklyClosure[] {
  if (!Number.isFinite(options.biPrice) || options.biPrice <= 0) throw new Error('El precio BI debe ser mayor a cero.');
  if (!Number.isFinite(options.ratePercent) || options.ratePercent < 0 || options.ratePercent > 100) throw new Error('El porcentaje debe estar entre 0 y 100.');
  const grouped = new Map<string, Map<string, number>>();
  for (const source of rows) {
    const transferAmount = Number(source.transferAmount);
    if (!Number.isFinite(transferAmount) || transferAmount <= 0) continue;
    const client = source.client?.trim() || 'Sin equipo asignado';
    const account = source.account.trim() || 'Sin titular';
    const accounts = grouped.get(client) ?? new Map<string, number>();
    accounts.set(account, (accounts.get(account) ?? 0) + transferAmount);
    grouped.set(client, accounts);
  }
  return [...grouped.entries()].map(([client, accounts]) => {
    const rows = [...accounts.entries()].map(([account, transferAmount]) => ({
      account,
      transferAmount: roundMoney(transferAmount),
      totalUsd: roundMoney(transferAmount * (options.ratePercent / 100) / options.biPrice),
    })).sort((left, right) => left.account.localeCompare(right.account, 'es-AR'));
    const base = {
      client, from: options.from, to: options.to, biPrice: options.biPrice, ratePercent: options.ratePercent,
      transferTotal: roundMoney(rows.reduce((sum, row) => sum + row.transferAmount, 0)),
      totalUsd: roundMoney(rows.reduce((sum, row) => sum + row.totalUsd, 0)), rows,
    };
    return { ...base, message: formatClosureMessage(base) };
  }).sort((left, right) => left.client.localeCompare(right.client, 'es-AR'));
}

export function sourceRowsFromTransfers(transfers: WeeklyClosureTransfer[], from: string, to: string): WeeklyClosureSourceRow[] {
  const detailedDays = new Set(transfers.filter((transfer) => !transfer.id.startsWith('invoice:')).map((transfer) => `${(transfer.periodStart || transfer.occurredAt).slice(0, 10)}::${transfer.account}`));
  return transfers.filter((transfer) => {
    const date = (transfer.periodStart || transfer.occurredAt).slice(0, 10);
    if (date < from || date > to) return false;
    return !transfer.id.startsWith('invoice:') || !detailedDays.has(`${date}::${transfer.account}`);
  }).map((transfer) => ({
    client: transfer.client,
    account: transfer.account,
    transferAmount: transfer.transferredAmount ?? (transfer.direction === 'IN' ? transfer.amount : 0),
  }));
}
