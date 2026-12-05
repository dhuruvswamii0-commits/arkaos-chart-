// Hostinger Multi-Device Synchronization Service
// Disabled by default in 100% Firebase Hosting + Firestore mode so ZERO requests hit Hostinger PHP.
// Set VITE_ENABLE_HOSTINGER_SYNC=true only if intentionally deploying to a PHP Hostinger server.
import type { Presence, SessionRecord } from '../App';
import { managedFetch, invalidateRequestCache } from './requestManager';

let runtimeHostingerOverride: boolean | null = null;

export function setHostingerSyncEnabledForTests(enabled: boolean | null): void {
  runtimeHostingerOverride = enabled;
}

export function isHostingerSyncEnabled(): boolean {
  if (runtimeHostingerOverride !== null) return runtimeHostingerOverride;
  try {
    const env = (import.meta as any).env;
    if (env && env.VITE_ENABLE_HOSTINGER_SYNC === 'true') return true;
  } catch {}
  return false;
}

function getSyncApiUrl(action: string): string {
  if (typeof window !== 'undefined') {
    if (window.location.protocol === 'file:') {
      return `https://hub.arkadigitalmedia.com/api/sync.php?action=${action}`;
    }
    return `${window.location.origin}/api/sync.php?action=${action}`;
  }
  return `https://hub.arkadigitalmedia.com/api/sync.php?action=${action}`;
}

function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  try {
    if (typeof window !== 'undefined') {
      const token = localStorage.getItem('arka_token') || sessionStorage.getItem('arka_token');
      if (token) headers['Authorization'] = `Bearer ${token}`;
    }
  } catch {}
  return headers;
}

// Throttle repeated identical heartbeats to Hostinger (min 90s between writes per user+status)
let lastHostingerHeartbeat: { key: string; ts: number } | null = null;

async function postSync(action: string, payload: Record<string, any>, caller: string): Promise<void> {
  if (!isHostingerSyncEnabled()) return;
  const url = getSyncApiUrl(action);
  invalidateRequestCache('sync.php');
  await managedFetch(url, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: payload,
    caller,
    timeoutMs: 8000,
    maxRetries: 0
  });
}

export async function syncPresenceToHostinger(
  userId: string,
  presence: Presence,
  loginAt?: string | null,
  logoutAt?: string | null,
  name?: string | null,
  role?: string | null
): Promise<void> {
  lastHostingerHeartbeat = { key: `${userId}:${presence}`, ts: Date.now() };
  await postSync('presence', { userId, presence, loginAt, logoutAt, name, role }, 'hostinger:presence');
}

export async function sendHeartbeatToHostinger(
  userId: string,
  presence: Presence,
  name?: string,
  role?: string
): Promise<void> {
  if (!isHostingerSyncEnabled()) return;
  const key = `${userId}:${presence}`;
  const now = Date.now();
  if (lastHostingerHeartbeat && lastHostingerHeartbeat.key === key && now - lastHostingerHeartbeat.ts < 90_000) {
    return;
  }
  lastHostingerHeartbeat = { key, ts: now };
  await postSync('heartbeat', { userId, presence, name, role }, 'hostinger:heartbeat');
}

export async function syncSessionToHostinger(session: SessionRecord): Promise<void> {
  await postSync('session', { session }, 'hostinger:session');
}

// User Sync
export async function syncUserToHostinger(user: any): Promise<void> {
  await postSync('addUser', { user }, 'hostinger:addUser');
}

export async function syncDeleteUserFromHostinger(userId: string): Promise<void> {
  await postSync('deleteUser', { userId }, 'hostinger:deleteUser');
}

// Task Sync
export async function syncTaskToHostinger(task: any): Promise<void> {
  await postSync('addTask', { task }, 'hostinger:addTask');
}

export async function syncUpdateTaskToHostinger(taskId: string, patch: any): Promise<void> {
  await postSync('updateTask', { taskId, patch }, 'hostinger:updateTask');
}

export async function syncDeleteTaskFromHostinger(taskId: string): Promise<void> {
  await postSync('deleteTask', { taskId }, 'hostinger:deleteTask');
}

// Work Sync
export async function syncWorkToHostinger(work: any): Promise<void> {
  await postSync('addWork', { work }, 'hostinger:addWork');
}

export async function syncUpdateWorkToHostinger(workId: string, patch: any): Promise<void> {
  await postSync('updateWork', { workId, patch }, 'hostinger:updateWork');
}

export async function syncDeleteWorkFromHostinger(workId: string): Promise<void> {
  await postSync('deleteWork', { workId }, 'hostinger:deleteWork');
}

// Calendar Sync
export async function syncCalendarToHostinger(item: any): Promise<void> {
  await postSync('addCalendar', { item }, 'hostinger:addCalendar');
}

export async function syncUpdateCalendarToHostinger(id: string, patch: any): Promise<void> {
  await postSync('updateCalendar', { id, patch }, 'hostinger:updateCalendar');
}

export async function syncDeleteCalendarFromHostinger(id: string): Promise<void> {
  await postSync('deleteCalendar', { id }, 'hostinger:deleteCalendar');
}

// Leave Sync
export async function syncLeaveToHostinger(leave: any): Promise<void> {
  await postSync('addLeave', { leave }, 'hostinger:addLeave');
}

export async function syncUpdateLeaveToHostinger(leaveId: string, patch: any): Promise<void> {
  await postSync('updateLeave', { leaveId, patch }, 'hostinger:updateLeave');
}

export async function syncDeleteLeaveFromHostinger(leaveId: string): Promise<void> {
  await postSync('deleteLeave', { leaveId }, 'hostinger:deleteLeave');
}

// Leave Balances & Quotas Sync
export async function syncLeaveBalanceToHostinger(balance: any): Promise<void> {
  await postSync('updateLeaveBalance', { balance }, 'hostinger:leaveBalance');
}

export interface HostingerSyncPayload {
  users: Record<string, any>;
  sessions: SessionRecord[];
  tasks?: any[];
  work?: any[];
  calendar?: any[];
  leaves?: any[];
  leave_balances?: Record<string, any>;
  leads?: any[];
}

export async function fetchLiveSyncFromHostinger(options?: {
  force?: boolean;
  caller?: string;
  signal?: AbortSignal;
}): Promise<HostingerSyncPayload | null> {
  if (!isHostingerSyncEnabled()) return null;
  const url = getSyncApiUrl('get');
  if (options?.force) {
    invalidateRequestCache('sync.php');
  }
  const res = await managedFetch<any>(url, {
    method: 'GET',
    headers: getAuthHeaders(),
    ttlMs: options?.force ? 0 : 45_000, // 45s shared cache prevents duplicate module fetches
    timeoutMs: 8000,
    maxRetries: 1,
    caller: options?.caller || 'hostinger:syncGet',
    signal: options?.signal
  });
  if (res.ok && res.data?.ok) {
    return res.data as HostingerSyncPayload;
  }
  return null;
}

export async function syncLeadToHostinger(lead: any): Promise<void> {
  await postSync('addLead', { lead }, 'hostinger:addLead');
}

export async function syncDeleteLeadFromHostinger(leadId: string): Promise<void> {
  await postSync('deleteLead', { id: leadId }, 'hostinger:deleteLead');
}
