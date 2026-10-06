export type Direction = 'IN' | 'OUT';
export type FeeType = 'TRANSACTION' | 'OUTBOUND' | 'C2C_INTERCOMPANY';
export interface Team { id:string; sourceKey:string; name:string; accountNames:string[]; }
export interface AuthStatus { configured: boolean; authenticated: boolean; email: string | null; }
export interface Config { walletRate: number; capRates: Record<Direction, number>; contractedRates: Record<FeeType, number>; accountRates: Record<string, Partial<Record<FeeType, number>>>; teams:Team[]; }
export interface Transfer { id:string; occurredAt:string; account:string; counterparty:string; client?:string; direction:Direction; type:FeeType; amount:number; platformFee:number; networkFee:number; globalFee:number; reference:string; expectedGlobalFee:number; deviation:number; transferredAmount?:number; withdrawalAmount?:number; volume?:number; periodStart?:string; periodEnd?:string; }
export interface AccountSummary { account:string; count:number; inbound:number; outbound:number; charged:number; expected:number; deviation:number; }
export interface Summary { count:number; inbound:number; outbound:number; net:number; charged:number; expected:number; deviation:number; accountCount:number; clientCount:number; accounts:AccountSummary[]; }
export interface AuditResponse { transfers:Transfer[]; summary:Summary; }
export interface Viewer { key: string; email: string; name: string; apiConfigured: boolean; }
export interface BillingDay { date:string; amount:number; walletFee:number; platformFee:number; globalFee:number; count:number; }
export interface SyncStatus { latestRecordDate?: string; status: 'sin_sincronizar' | 'sincronizando' | 'pausado' | 'completo' | 'error'; page:number; checkpoint?: {from:string;to:string;page:number}; error?:string; }
export interface WeeklyClosureRow { account:string; transferAmount:number; totalUsd:number; }
export interface WeeklyClosure { client:string; from:string; to:string; biPrice:number; ratePercent:number; transferTotal:number; totalUsd:number; rows:WeeklyClosureRow[]; message:string; }
export interface WeeklyClosuresResponse { from:string; to:string; biPrice:number; ratePercent:number; generatedAt:string; telegramConfigured:boolean; closures:WeeklyClosure[]; }
