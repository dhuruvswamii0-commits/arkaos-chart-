import { initializeApp, getApps, getApp, type FirebaseApp } from 'firebase/app';
import { getAuth, type Auth } from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  doc,
  setDoc,
  getDocs,
  getDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  limit,
  startAfter,
  writeBatch,
  type Firestore,
  type Unsubscribe,
  type Query,
  type QueryDocumentSnapshot,
  type DocumentData,
} from 'firebase/firestore';
import { perfMonitor } from './perfMonitor';

const env = (import.meta as any).env || {};

// Allow stored custom Firebase config if founder configured one in UI
function getActiveFirebaseConfig() {
  try {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem('arka_custom_firebase_config');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed.apiKey && parsed.projectId) return parsed;
      }
    }
  } catch {}

  return {
    apiKey: env.VITE_FIREBASE_API_KEY || "AIzaSyAMBdtIzjaI-XaAtXyUXpsWVkz-nmbvMJU",
    authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || "arkaos-ee640.firebaseapp.com",
    projectId: env.VITE_FIREBASE_PROJECT_ID || "arkaos-ee640",
    storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || "arkaos-ee640.firebasestorage.app",
    messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || "944443449625",
    appId: env.VITE_FIREBASE_APP_ID || "1:944443449625:web:0bb9ab52b247056ecde588",
    measurementId: env.VITE_FIREBASE_MEASUREMENT_ID || "G-9F1PEVQWDQ",
  };
}

export const firebaseConfig = getActiveFirebaseConfig();

let app: FirebaseApp;
try {
  app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
} catch (e) {
  console.warn('Firebase init warning:', e);
  app = initializeApp(firebaseConfig);
}

export const firebaseApp = app;
export const auth: Auth = getAuth(app);

// Multi-tab persistent IndexedDB cache: shares Firestore cache across tabs,
// cuts repeat reads by serving unchanged docs locally, and queues writes during brief network drops.
let firestoreInstance: Firestore;
try {
  if (typeof window !== 'undefined' && 'indexedDB' in window) {
    firestoreInstance = initializeFirestore(app, {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    });
  } else {
    firestoreInstance = getFirestore(app);
  }
} catch {
  firestoreInstance = getFirestore(app);
}
export const db: Firestore = firestoreInstance;

// Optional Firebase App Check initialization (activated only when site key env var is set)
// Keeps existing requests working seamlessly until reCAPTCHA v3 is configured in Firebase Console.
if (typeof window !== 'undefined' && env.VITE_FIREBASE_APP_CHECK_SITE_KEY) {
  import('firebase/app-check')
    .then(({ initializeAppCheck, ReCaptchaV3Provider }) => {
      initializeAppCheck(app, {
        provider: new ReCaptchaV3Provider(env.VITE_FIREBASE_APP_CHECK_SITE_KEY),
        isTokenAutoRefreshEnabled: true,
      });
    })
    .catch((err) => {
      console.warn('Firebase App Check setup notice:', err);
    });
}

// Data Types
export interface FirebasePerson {
  id: string;
  name: string;
  email: string;
  password?: string;
  role: 'Founder' | 'Manager' | 'Team member' | 'HR Manager';
  title: string;
  department?: string;
  managerId: string | null;
  presence: 'Online' | 'Break' | 'Lunch' | 'Idle' | 'Offline';
  lastActiveAt: string;
  loginAt?: string | null;
  logoutAt?: string | null;
  sessionMinutes: number;
  taskMinutes: number;
}

// Initial Clean Data - ONLY Monika S & Eshwar SP as Founders
export const INITIAL_FOUNDER_PEOPLE: FirebasePerson[] = [
  {
    id: 'usr_founder',
    name: 'Monika S',
    email: 'monika@arkadigitalmedia.com',
    password: 'admin1234',
    role: 'Founder',
    title: 'Founder / CEO',
    department: 'Executive',
    managerId: null,
    presence: 'Offline',
    lastActiveAt: new Date().toISOString(),
    sessionMinutes: 0,
    taskMinutes: 0,
  },
  {
    id: 'usr_founder_eshwar',
    name: 'Eshwar SP',
    email: 'eshwar@arkadigitalmedia.com',
    password: 'admin1234',
    role: 'Founder',
    title: 'Co-Founder & COO',
    department: 'Executive',
    managerId: null,
    presence: 'Offline',
    lastActiveAt: new Date().toISOString(),
    sessionMinutes: 0,
    taskMinutes: 0,
  },
];

// Helper to sanitize Firestore documents (Firestore does not accept undefined values)
function sanitizeForFirestore<T>(data: T): Record<string, any> {
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(data as any)) {
    if (v !== undefined) {
      clean[k] = v;
    } else {
      clean[k] = null;
    }
  }
  return clean;
}

// ======================== READ CACHE & IN-FLIGHT DEDUP ========================
const readCache = new Map<string, { data: any[]; expiresAt: number }>();
const readInFlight = new Map<string, Promise<any[]>>();

function invalidateFirestoreReadCache(collectionName?: string) {
  if (!collectionName) {
    readCache.clear();
    return;
  }
  for (const k of readCache.keys()) {
    if (k.startsWith(`${collectionName}:`)) {
      readCache.delete(k);
    }
  }
}

async function cachedGetDocs(
  cacheKey: string,
  collectionName: string,
  q: Query<DocumentData>,
  ttlMs = 30_000,
  caller = 'firebase'
): Promise<any[]> {
  const cached = readCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    perfMonitor.recordHttp({ url: `firestore:${collectionName}`, method: 'GET', caller, outcome: 'cache_hit' });
    return cached.data;
  }
  const existing = readInFlight.get(cacheKey);
  if (existing) {
    perfMonitor.recordHttp({ url: `firestore:${collectionName}`, method: 'GET', caller, outcome: 'deduplicated' });
    return existing;
  }

  const p = (async () => {
    try {
      const snapshot = await getDocs(q);
      const items: any[] = [];
      snapshot.forEach((d) => items.push({ id: d.id, ...d.data() }));
      perfMonitor.recordFirestoreRead(collectionName, snapshot.size, caller);
      if (ttlMs > 0) {
        readCache.set(cacheKey, { data: items, expiresAt: Date.now() + ttlMs });
      }
      return items;
    } catch (err) {
      console.warn(`Firestore fetch (${collectionName}) warning:`, err);
      return [];
    } finally {
      readInFlight.delete(cacheKey);
    }
  })();

  readInFlight.set(cacheKey, p);
  return p;
}

// ======================== SINGLETON LISTENER REGISTRY ========================
// Guarantees at most ONE active onSnapshot listener per collection key across the entire app.
interface SharedListener {
  unsubscribe: Unsubscribe;
  callbacks: Set<(items: any[]) => void>;
  lastItems: any[] | null;
}

const activeSharedListeners = new Map<string, SharedListener>();

function subscribeSingleton(
  key: string,
  collectionName: string,
  q: Query<DocumentData>,
  onUpdate: (items: any[]) => void,
  component = 'AppRouter'
): Unsubscribe {
  let shared = activeSharedListeners.get(key);

  if (shared) {
    shared.callbacks.add(onUpdate);
    // Immediately hydrate new subscriber from cached snapshot without extra Firestore read
    if (shared.lastItems && shared.lastItems.length > 0) {
      onUpdate(shared.lastItems);
    }
  } else {
    const callbacks = new Set<(items: any[]) => void>([onUpdate]);
    perfMonitor.registerListener(key, collectionName, component);

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const items: any[] = [];
        snapshot.forEach((d) => items.push({ id: d.id, ...d.data() }));
        const entry = activeSharedListeners.get(key);
        if (entry) {
          entry.lastItems = items;
        }
        // Count changed docs on subsequent updates, full size on initial snapshot
        const docChangesCount = snapshot.docChanges().length || snapshot.size;
        perfMonitor.recordListenerSnapshot(key, docChangesCount);
        if (items.length > 0) {
          callbacks.forEach((cb) => {
            try { cb(items); } catch {}
          });
        }
      },
      (err) => {
        console.warn(`Firestore listener (${collectionName}) notice:`, err);
      }
    );

    shared = { unsubscribe, callbacks, lastItems: null };
    activeSharedListeners.set(key, shared);
  }

  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    const entry = activeSharedListeners.get(key);
    if (!entry) return;
    entry.callbacks.delete(onUpdate);
    if (entry.callbacks.size === 0) {
      entry.unsubscribe();
      activeSharedListeners.delete(key);
      perfMonitor.unregisterListener(key);
    }
  };
}

// ======================== PAGINATED ONE-TIME QUERY HELPER ========================
export interface PaginatedResult<T> {
  items: T[];
  lastDoc: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}

export async function fetchPaginatedCollection<T = any>(
  collectionName: string,
  pageSize = 50,
  cursor?: QueryDocumentSnapshot<DocumentData> | null,
  caller = 'pagination'
): Promise<PaginatedResult<T>> {
  try {
    const colRef = collection(db, collectionName);
    const q = cursor
      ? query(colRef, startAfter(cursor), limit(pageSize))
      : query(colRef, limit(pageSize));
    const snapshot = await getDocs(q);
    const items: T[] = [];
    snapshot.forEach((d) => items.push({ id: d.id, ...d.data() } as T));
    perfMonitor.recordFirestoreRead(collectionName, snapshot.size, caller);
    const lastDoc = snapshot.docs.length > 0 ? snapshot.docs[snapshot.docs.length - 1] : null;
    return {
      items,
      lastDoc,
      hasMore: snapshot.docs.length === pageSize,
    };
  } catch (err) {
    console.warn(`Firestore paginated fetch (${collectionName}) warning:`, err);
    return { items: [], lastDoc: null, hasMore: false };
  }
}

// ======================== BATCHED WRITES ========================
export async function batchWriteToFirestore(
  operations: Array<{ collectionName: string; id: string; data: any }>
): Promise<void> {
  if (!operations.length) return;
  try {
    // Firestore batch limit is 500 ops per commit
    for (let i = 0; i < operations.length; i += 450) {
      const chunk = operations.slice(i, i + 450);
      const batch = writeBatch(db);
      const nowIso = new Date().toISOString();
      chunk.forEach((op) => {
        const ref = doc(db, op.collectionName, op.id);
        batch.set(ref, { ...sanitizeForFirestore(op.data), updatedAt: nowIso }, { merge: true });
      });
      await batch.commit();
      perfMonitor.recordFirestoreWrite(chunk[0].collectionName, 'batchWrite', true, chunk.length);
    }
  } catch (err) {
    console.warn('Firestore batchWrite warning:', err);
  }
}

// ======================== FIRESTORE USER OPERATIONS ========================
export async function syncUserToFirestore(user: any): Promise<void> {
  try {
    const userDocRef = doc(db, 'users', user.id);
    await setDoc(userDocRef, { ...sanitizeForFirestore(user), updatedAt: new Date().toISOString() }, { merge: true });
    invalidateFirestoreReadCache('users');
    perfMonitor.recordFirestoreWrite('users', 'syncUser');
  } catch (err) {
    console.warn('Firestore syncUser warning:', err);
  }
}

export async function fetchSingleUserFromFirestore(userId: string): Promise<any | null> {
  try {
    const snap = await getDoc(doc(db, 'users', userId));
    perfMonitor.recordFirestoreRead('users', 1, 'fetchSingleUser');
    return snap.exists() ? { id: snap.id, ...snap.data() } : null;
  } catch (err) {
    console.warn('Firestore fetchSingleUser warning:', err);
    return null;
  }
}

// Real-time Firestore Users Listener (Bounded to 100 employees, Singleton)
export function subscribeToUsersFromFirestore(onUpdate: (users: any[]) => void): Unsubscribe {
  try {
    const q = query(collection(db, 'users'), limit(100));
    return subscribeSingleton('singleton:users', 'users', q, onUpdate, 'AppRouter');
  } catch (err) {
    console.warn('Realtime Firestore subscription setup error:', err);
    return () => {};
  }
}

export async function fetchUsersFromFirestore(force = false): Promise<any[]> {
  if (force) invalidateFirestoreReadCache('users');
  const q = query(collection(db, 'users'), limit(100));
  return cachedGetDocs('users:all', 'users', q, force ? 0 : 45_000, 'fetchUsers');
}

export async function deleteUserFromFirestore(userId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'users', userId));
    invalidateFirestoreReadCache('users');
    perfMonitor.recordFirestoreDelete('users', 'deleteUser');
  } catch (err) {
    console.warn('Firestore deleteUser warning:', err);
  }
}

// ======================== FIRESTORE WORK DELIVERABLES ========================
export async function syncWorkToFirestore(work: any): Promise<void> {
  try {
    const workDocRef = doc(db, 'work', work.id);
    await setDoc(workDocRef, { ...sanitizeForFirestore(work), updatedAt: new Date().toISOString() }, { merge: true });
    invalidateFirestoreReadCache('work');
    perfMonitor.recordFirestoreWrite('work', 'syncWork');
  } catch (err) {
    console.warn('Firestore syncWork warning:', err);
  }
}

export async function deleteWorkFromFirestore(workId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'work', workId));
    invalidateFirestoreReadCache('work');
    perfMonitor.recordFirestoreDelete('work', 'deleteWork');
  } catch (err) {
    console.warn('Firestore deleteWork warning:', err);
  }
}

export async function fetchWorkFromFirestore(force = false): Promise<any[]> {
  if (force) invalidateFirestoreReadCache('work');
  const q = query(collection(db, 'work'), limit(150));
  return cachedGetDocs('work:bounded', 'work', q, force ? 0 : 60_000, 'fetchWork');
}

export function subscribeToWorkFromFirestore(onUpdate: (work: any[]) => void): Unsubscribe {
  try {
    const q = query(collection(db, 'work'), limit(150));
    return subscribeSingleton('singleton:work', 'work', q, onUpdate, 'AppRouter');
  } catch (err) {
    console.warn('subscribeToWork error:', err);
    return () => {};
  }
}

// ======================== FIRESTORE TASKS ========================
export async function syncTaskToFirestore(task: any): Promise<void> {
  try {
    const taskDocRef = doc(db, 'tasks', task.id);
    await setDoc(taskDocRef, { ...sanitizeForFirestore(task), updatedAt: new Date().toISOString() }, { merge: true });
    invalidateFirestoreReadCache('tasks');
    perfMonitor.recordFirestoreWrite('tasks', 'syncTask');
  } catch (err) {
    console.warn('Firestore syncTask warning:', err);
  }
}

export function subscribeToTasksFromFirestore(onUpdate: (tasks: any[]) => void): Unsubscribe {
  try {
    const q = query(collection(db, 'tasks'), limit(300));
    return subscribeSingleton('singleton:tasks', 'tasks', q, onUpdate, 'AppRouter');
  } catch (err) {
    console.warn('subscribeToTasks error:', err);
    return () => {};
  }
}

export async function deleteTaskFromFirestore(taskId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'tasks', taskId));
    invalidateFirestoreReadCache('tasks');
    perfMonitor.recordFirestoreDelete('tasks', 'deleteTask');
  } catch (err) {
    console.warn('Firestore deleteTask warning:', err);
  }
}

export async function fetchTasksFromFirestore(force = false): Promise<any[]> {
  if (force) invalidateFirestoreReadCache('tasks');
  const q = query(collection(db, 'tasks'), limit(300));
  return cachedGetDocs('tasks:bounded', 'tasks', q, force ? 0 : 45_000, 'fetchTasks');
}

// ======================== FIRESTORE PRESENCE & SESSIONS ========================
// Deduplicates identical presence heartbeats within 60s to prevent excessive Firestore writes
const lastPresenceWrite = new Map<string, { sig: string; ts: number }>();

export async function syncPresenceToFirestore(
  userId: string,
  presence: string,
  loginAt?: string,
  force = false
): Promise<void> {
  const sig = `${presence}:${loginAt || ''}`;
  const prev = lastPresenceWrite.get(userId);
  const now = Date.now();
  // Always allow immediate state transitions (e.g. Online -> Break or -> Offline);
  // throttle only repeated identical heartbeats within 75 seconds.
  if (!force && prev && prev.sig === sig && now - prev.ts < 75_000) {
    perfMonitor.recordFirestoreNoopWriteSkipped();
    return;
  }

  try {
    const userDocRef = doc(db, 'users', userId);
    const updateData: Record<string, any> = {
      id: userId,
      presence,
      lastActiveAt: new Date().toISOString()
    };
    if (presence !== 'Offline') {
      updateData.logoutAt = null;
    } else {
      updateData.logoutAt = new Date().toISOString();
    }
    if (loginAt) {
      updateData.loginAt = loginAt;
    }
    await setDoc(userDocRef, updateData, { merge: true });
    lastPresenceWrite.set(userId, { sig, ts: now });
    perfMonitor.recordFirestoreWrite('users', 'syncPresence');
  } catch (err) {
    console.warn('Firestore syncPresence warning:', err);
  }
}

export async function syncSessionToFirestore(session: any): Promise<void> {
  try {
    const sessionDocRef = doc(db, 'sessions', session.id);
    await setDoc(sessionDocRef, sanitizeForFirestore(session), { merge: true });
    invalidateFirestoreReadCache('sessions');
    perfMonitor.recordFirestoreWrite('sessions', 'syncSession');
  } catch (err) {
    console.warn('Firestore syncSession warning:', err);
  }
}

// Real-time Firestore Sessions Listener (Bounded to recent 30 days + limit 250, Singleton)
export function subscribeToSessionsFromFirestore(onUpdate: (sessions: any[]) => void): Unsubscribe {
  try {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    const cutoff30Days = d.toISOString().slice(0, 10);
    const q = query(collection(db, 'sessions'), where('date', '>=', cutoff30Days), limit(250));
    return subscribeSingleton('singleton:sessions:30d', 'sessions', q, onUpdate, 'AppRouter');
  } catch (err) {
    console.warn('Realtime Firestore session setup error:', err);
    return () => {};
  }
}

export async function fetchSessionsFromFirestore(dateRangeStart?: string): Promise<any[]> {
  const cutoff = dateRangeStart || (() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return d.toISOString().slice(0, 10);
  })();
  const q = query(collection(db, 'sessions'), where('date', '>=', cutoff), limit(250));
  return cachedGetDocs(`sessions:${cutoff}`, 'sessions', q, 45_000, 'fetchSessions');
}

// ======================== FIRESTORE BREAK LOGS ========================
export async function syncBreakLogToFirestore(log: any): Promise<void> {
  try {
    const logDocRef = doc(db, 'break_logs', log.id);
    await setDoc(logDocRef, sanitizeForFirestore(log), { merge: true });
    invalidateFirestoreReadCache('break_logs');
    perfMonitor.recordFirestoreWrite('break_logs', 'syncBreakLog');
  } catch (err) {
    console.warn('Firestore syncBreakLog warning:', err);
  }
}

export async function fetchBreakLogsFromFirestore(): Promise<any[]> {
  const q = query(collection(db, 'break_logs'), limit(150));
  return cachedGetDocs('break_logs:recent', 'break_logs', q, 60_000, 'fetchBreakLogs');
}

// ======================== FIRESTORE LEAVES ========================
export async function syncLeaveToFirestore(leave: any): Promise<void> {
  try {
    const leaveDocRef = doc(db, 'leaves', leave.id);
    await setDoc(leaveDocRef, sanitizeForFirestore(leave), { merge: true });
    invalidateFirestoreReadCache('leaves');
    perfMonitor.recordFirestoreWrite('leaves', 'syncLeave');
  } catch (err) {
    console.warn('Firestore syncLeave warning:', err);
  }
}

export function subscribeToLeavesFromFirestore(onUpdate: (leaves: any[]) => void): Unsubscribe {
  try {
    const q = query(collection(db, 'leaves'), limit(150));
    return subscribeSingleton('singleton:leaves', 'leaves', q, onUpdate, 'AppRouter');
  } catch (err) {
    console.warn('subscribeToLeaves error:', err);
    return () => {};
  }
}

export async function deleteLeaveFromFirestore(leaveId: string): Promise<void> {
  try {
    const leaveDocRef = doc(db, 'leaves', leaveId);
    await deleteDoc(leaveDocRef);
    invalidateFirestoreReadCache('leaves');
    perfMonitor.recordFirestoreDelete('leaves', 'deleteLeave');
  } catch (err) {
    console.warn('Firestore deleteLeave warning:', err);
  }
}

export async function fetchLeavesFromFirestore(force = false): Promise<any[]> {
  if (force) invalidateFirestoreReadCache('leaves');
  const q = query(collection(db, 'leaves'), limit(150));
  return cachedGetDocs('leaves:bounded', 'leaves', q, force ? 0 : 60_000, 'fetchLeaves');
}

// ======================== FIRESTORE ACTIVITIES ========================
export async function syncActivityToFirestore(act: any): Promise<void> {
  try {
    const actDocRef = doc(db, 'activities', act.id);
    await setDoc(actDocRef, sanitizeForFirestore(act), { merge: true });
    invalidateFirestoreReadCache('activities');
    perfMonitor.recordFirestoreWrite('activities', 'syncActivity');
  } catch (err) {
    console.warn('Firestore syncActivity warning:', err);
  }
}

export async function fetchActivitiesFromFirestore(maxCount = 50): Promise<any[]> {
  const q = query(collection(db, 'activities'), limit(maxCount));
  return cachedGetDocs(`activities:${maxCount}`, 'activities', q, 60_000, 'fetchActivities');
}

// ======================== FIRESTORE SALES CRM LEADS ========================
export async function syncLeadToFirestore(lead: any): Promise<void> {
  try {
    if (!lead?.id) return;
    const leadDocRef = doc(db, 'leads', String(lead.id));
    await setDoc(leadDocRef, { ...sanitizeForFirestore(lead), updatedAt: new Date().toISOString() }, { merge: true });
    invalidateFirestoreReadCache('leads');
    perfMonitor.recordFirestoreWrite('leads', 'syncLead');
  } catch (err) {
    console.warn('Firestore syncLead warning:', err);
  }
}

export async function batchSyncLeadsToFirestore(leads: any[]): Promise<void> {
  if (!Array.isArray(leads) || leads.length === 0) return;
  const nowIso = new Date().toISOString();
  const ops = leads
    .filter((l) => l && l.id)
    .map((l) => ({
      collectionName: 'leads',
      id: String(l.id),
      data: { ...l, updatedAt: nowIso },
    }));
  await batchWriteToFirestore(ops);
  invalidateFirestoreReadCache('leads');
}

export async function deleteLeadFromFirestore(leadId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'leads', String(leadId)));
    invalidateFirestoreReadCache('leads');
    perfMonitor.recordFirestoreDelete('leads', 'deleteLead');
  } catch (err) {
    console.warn('Firestore deleteLead warning:', err);
  }
}

export async function fetchLeadsFromFirestore(force = false): Promise<any[]> {
  if (force) invalidateFirestoreReadCache('leads');
  const q = query(collection(db, 'leads'), limit(500));
  return cachedGetDocs('leads:bounded', 'leads', q, force ? 0 : 45_000, 'fetchLeads');
}

export function subscribeToLeadsFromFirestore(onUpdate: (leads: any[]) => void): Unsubscribe {
  try {
    const q = query(collection(db, 'leads'), limit(500));
    return subscribeSingleton('singleton:leads', 'leads', q, onUpdate, 'SalesCRM');
  } catch (err) {
    console.warn('Realtime Firestore leads subscription error:', err);
    return () => {};
  }
}

// ======================== FIRESTORE CONTENT CALENDAR ========================
export async function syncCalendarToFirestore(item: any): Promise<void> {
  try {
    if (!item?.id) return;
    const calDocRef = doc(db, 'calendar', String(item.id));
    await setDoc(calDocRef, { ...sanitizeForFirestore(item), updatedAt: new Date().toISOString() }, { merge: true });
    invalidateFirestoreReadCache('calendar');
    perfMonitor.recordFirestoreWrite('calendar', 'syncCalendar');
  } catch (err) {
    console.warn('Firestore syncCalendar warning:', err);
  }
}

export async function deleteCalendarFromFirestore(itemId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'calendar', String(itemId)));
    invalidateFirestoreReadCache('calendar');
    perfMonitor.recordFirestoreDelete('calendar', 'deleteCalendar');
  } catch (err) {
    console.warn('Firestore deleteCalendar warning:', err);
  }
}

export async function fetchCalendarFromFirestore(force = false): Promise<any[]> {
  if (force) invalidateFirestoreReadCache('calendar');
  const q = query(collection(db, 'calendar'), limit(300));
  return cachedGetDocs('calendar:bounded', 'calendar', q, force ? 0 : 45_000, 'fetchCalendar');
}

export function subscribeToCalendarFromFirestore(onUpdate: (items: any[]) => void): Unsubscribe {
  try {
    const q = query(collection(db, 'calendar'), limit(300));
    return subscribeSingleton('singleton:calendar', 'calendar', q, onUpdate, 'ContentCalendar');
  } catch (err) {
    console.warn('Realtime Firestore calendar subscription error:', err);
    return () => {};
  }
}

// ======================== FIRESTORE LEAVE BALANCES ========================
export async function syncLeaveBalanceToFirestore(balance: any): Promise<void> {
  try {
    if (!balance?.userId) return;
    const balDocRef = doc(db, 'leave_balances', String(balance.userId));
    await setDoc(balDocRef, { ...sanitizeForFirestore(balance), updatedAt: new Date().toISOString() }, { merge: true });
    invalidateFirestoreReadCache('leave_balances');
    perfMonitor.recordFirestoreWrite('leave_balances', 'syncLeaveBalance');
  } catch (err) {
    console.warn('Firestore syncLeaveBalance warning:', err);
  }
}

export async function fetchLeaveBalancesFromFirestore(force = false): Promise<Record<string, any>> {
  if (force) invalidateFirestoreReadCache('leave_balances');
  const q = query(collection(db, 'leave_balances'), limit(100));
  const list = await cachedGetDocs('leave_balances:bounded', 'leave_balances', q, force ? 0 : 60_000, 'fetchLeaveBalances');
  const map: Record<string, any> = {};
  list.forEach((b: any) => {
    const key = b.userId || b.id;
    if (key) map[key] = b;
  });
  return map;
}

export function subscribeToLeaveBalancesFromFirestore(
  onUpdate: (balances: Record<string, any>) => void
): Unsubscribe {
  try {
    const q = query(collection(db, 'leave_balances'), limit(100));
    return subscribeSingleton(
      'singleton:leave_balances',
      'leave_balances',
      q,
      (list: any[]) => {
        const map: Record<string, any> = {};
        list.forEach((b: any) => {
          const key = b.userId || b.id;
          if (key) map[key] = b;
        });
        onUpdate(map);
      },
      'AppRouter'
    );
  } catch (err) {
    console.warn('Realtime Firestore leave_balances subscription error:', err);
    return () => {};
  }
}

// ======================== FIRESTORE DOCUMENTS ========================
export async function syncDocumentToFirestore(docItem: any): Promise<void> {
  try {
    if (!docItem?.id) return;
    const ref = doc(db, 'documents', String(docItem.id));
    await setDoc(ref, { ...sanitizeForFirestore(docItem), updatedAt: new Date().toISOString() }, { merge: true });
    invalidateFirestoreReadCache('documents');
    perfMonitor.recordFirestoreWrite('documents', 'syncDocument');
  } catch (err) {
    console.warn('Firestore syncDocument warning:', err);
  }
}

export async function deleteDocumentFromFirestore(docId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'documents', String(docId)));
    invalidateFirestoreReadCache('documents');
    perfMonitor.recordFirestoreDelete('documents', 'deleteDocument');
  } catch (err) {
    console.warn('Firestore deleteDocument warning:', err);
  }
}

export async function fetchDocumentsFromFirestore(force = false): Promise<any[]> {
  if (force) invalidateFirestoreReadCache('documents');
  const q = query(collection(db, 'documents'), limit(100));
  return cachedGetDocs('documents:bounded', 'documents', q, force ? 0 : 60_000, 'fetchDocuments');
}

// ======================== SEEDING ALL MIGRATED DATA (BATCHED) ========================
export async function seedAllMigratedDataToFirestore(
  people: any[],
  work: any[],
  tasks: any[],
  leaves: any[],
  breakLogs: any[]
): Promise<void> {
  try {
    const ops: Array<{ collectionName: string; id: string; data: any }> = [];
    people.forEach((p) => ops.push({ collectionName: 'users', id: p.id, data: { ...p, presence: 'Offline' } }));
    work.forEach((w) => ops.push({ collectionName: 'work', id: w.id, data: w }));
    tasks.forEach((t) => ops.push({ collectionName: 'tasks', id: t.id, data: t }));
    leaves.forEach((l) => ops.push({ collectionName: 'leaves', id: l.id, data: l }));
    breakLogs.forEach((b) => ops.push({ collectionName: 'break_logs', id: b.id, data: b }));
    await batchWriteToFirestore(ops);
  } catch (err) {
    console.warn('Firestore seeding notice:', err);
  }
}

// Generic record synchronizer
export async function syncRecordToFirestore(collectionName: string, id: string, data: any): Promise<void> {
  try {
    const docRef = doc(db, collectionName, id);
    await setDoc(docRef, { ...sanitizeForFirestore(data), updatedAt: new Date().toISOString() }, { merge: true });
    invalidateFirestoreReadCache(collectionName);
    perfMonitor.recordFirestoreWrite(collectionName, 'syncRecord');
  } catch (err) {
    console.warn(`Firestore syncRecord (${collectionName}) warning:`, err);
  }
}

export async function fetchRecordsFromFirestore<T>(collectionName: string, maxCount = 100): Promise<T[]> {
  const q = query(collection(db, collectionName), limit(maxCount));
  return cachedGetDocs(`${collectionName}:${maxCount}`, collectionName, q, 60_000, 'fetchRecords') as Promise<T[]>;
}
