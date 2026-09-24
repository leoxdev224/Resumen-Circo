import type { AuditResponse, AuthStatus, BillingDay, Config, SyncStatus, Viewer } from './types';
async function request<T>(path:string, init?:RequestInit):Promise<T> { const response=await fetch(path,{...init,headers:{'Content-Type':'application/json',...init?.headers}}); const data=await response.json() as T & {error?:string}; if(!response.ok) throw new Error(data.error ?? 'No se pudo completar la operación.'); return data; }
export const getAuthStatus=()=>request<AuthStatus>('/api/auth/status');
export const login=(email:string,password:string)=>request<AuthStatus>('/api/auth/login',{method:'POST',body:JSON.stringify({email,password})});
export const logout=()=>request<AuthStatus>('/api/auth/logout',{method:'POST'});
export const getConfig=()=>request<Config>('/api/config');
export const getViewers=()=>request<Viewer[]>('/api/viewers');
export const getHealth=(sourceKey:string)=>request<{apiConfigured:boolean}>(`/api/health?sourceKey=${encodeURIComponent(sourceKey)}`);
export const getAudit=(params:URLSearchParams)=>request<AuditResponse>(`/api/audit?${params}`);
export const getBilling=(sourceKey:string,from:string,to:string)=>request<BillingDay[]>(`/api/billing/viewer?${new URLSearchParams({sourceKey,from,to})}`);
export const getSyncStatus=(sourceKey:string)=>request<SyncStatus>(`/api/sync/status?sourceKey=${encodeURIComponent(sourceKey)}`);
export const saveConfig=(config:Partial<Config>)=>request<Config>('/api/config',{method:'PUT',body:JSON.stringify(config)});
export const importTransfers=(sourceKey:string,transfers:unknown[])=>request<{imported:number}>('/api/transfers/import',{method:'POST',body:JSON.stringify({sourceKey,transfers})});
export const syncTransfers=(sourceKey:string,from?:string,to?:string)=>request<{received:number;inserted:number}>('/api/sync',{method:'POST',body:JSON.stringify({sourceKey,from,to})});
