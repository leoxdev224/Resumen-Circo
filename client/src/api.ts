import type { AuditResponse, AuthStatus, BillingReport, Config, SyncStatus } from './types';
async function request<T>(path:string, init?:RequestInit):Promise<T> { const response=await fetch(path,{...init,headers:{'Content-Type':'application/json',...init?.headers}}); const data=await response.json() as T & {error?:string}; if(!response.ok) throw new Error(data.error ?? 'No se pudo completar la operación.'); return data; }
export const getAuthStatus=()=>request<AuthStatus>('/api/auth/status');
export const login=(email:string,password:string)=>request<AuthStatus>('/api/auth/login',{method:'POST',body:JSON.stringify({email,password})});
export const logout=()=>request<AuthStatus>('/api/auth/logout',{method:'POST'});
export const getConfig=()=>request<Config>('/api/config');
export const getHealth=()=>request<{apiConfigured:boolean}>('/api/health');
export const getAudit=(params:URLSearchParams)=>request<AuditResponse>(`/api/audit?${params}`);
export const getSyncStatus=()=>request<SyncStatus>('/api/sync/status');
export const saveConfig=(config:Partial<Config>)=>request<Config>('/api/config',{method:'PUT',body:JSON.stringify(config)});
export const importTransfers=(transfers:unknown[])=>request<{imported:number}>('/api/transfers/import',{method:'POST',body:JSON.stringify({transfers})});
export const syncTransfers=(from?:string,to?:string)=>request<{received:number;inserted:number}>('/api/sync',{method:'POST',body:JSON.stringify({from,to})});
export const getViewerBilling=(email:string,from='2026-05-15',to='2026-09-30')=>request<BillingReport>(`/api/billing/viewer?${new URLSearchParams({email,from,to})}`);
