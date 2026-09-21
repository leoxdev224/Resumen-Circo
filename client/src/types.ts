export type Direction = 'IN' | 'OUT';
export type FeeType = 'TRANSACTION' | 'OUTBOUND' | 'C2C_INTERCOMPANY';
export interface AuthStatus { configured: boolean; authenticated: boolean; email: string | null; }
export interface Config { walletRate: number; capRates: Record<Direction, number>; contractedRates: Record<FeeType, number>; accountRates: Record<string, Partial<Record<FeeType, number>>>; }
export interface Transfer { id:string; occurredAt:string; account:string; counterparty:string; client?:string; direction:Direction; type:FeeType; amount:number; platformFee:number; networkFee:number; globalFee:number; reference:string; expectedGlobalFee:number; deviation:number; transferredAmount?:number; withdrawalAmount?:number; volume?:number; periodStart?:string; periodEnd?:string; }
export interface AccountSummary { account:string; count:number; inbound:number; outbound:number; charged:number; expected:number; deviation:number; }
export interface Summary { count:number; inbound:number; outbound:number; net:number; charged:number; expected:number; deviation:number; accountCount:number; clientCount:number; accounts:AccountSummary[]; }
export interface AuditResponse { transfers:Transfer[]; summary:Summary; }
export interface SyncStatus { transferCount: number; oldestRecordDate?: string; latestRecordDate?: string; syncing: boolean; }
export interface BillingDay { date:string; amount:number; walletFee:number; platformFee:number; globalFee:number; count:number; }
export interface BillingReport { email:string; from:string; to:string; accountCount:number; days:BillingDay[]; }
