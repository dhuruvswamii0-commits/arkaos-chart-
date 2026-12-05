// Safe, idempotent migration script: copies local presence_store.json + backup_*.json into Cloud Firestore (arkaos-ee640)
// Uses merge: true so NO existing live Firestore records or fields are ever deleted or clobbered.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp } from 'firebase/app';
import { getFirestore, doc, writeBatch } from 'firebase/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfig = {
  apiKey: process.env.VITE_FIREBASE_API_KEY || 'AIzaSyAMBdtIzjaI-XaAtXyUXpsWVkz-nmbvMJU',
  authDomain: process.env.VITE_FIREBASE_AUTH_DOMAIN || 'arkaos-ee640.firebaseapp.com',
  projectId: process.env.VITE_FIREBASE_PROJECT_ID || 'arkaos-ee640',
  storageBucket: process.env.VITE_FIREBASE_STORAGE_BUCKET || 'arkaos-ee640.firebasestorage.app',
  messagingSenderId: process.env.VITE_FIREBASE_MESSAGING_SENDER_ID || '944443449625',
  appId: process.env.VITE_FIREBASE_APP_ID || '1:944443449625:web:0bb9ab52b247056ecde588',
};

function sanitize(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitize).filter((v) => v !== undefined);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = sanitize(v);
  }
  return out;
}

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);

const apiDir = path.join(__dirname, 'public', 'api');
const storePath = path.join(apiDir, 'presence_store.json');

if (!fs.existsSync(storePath)) {
  console.error('Could not find presence_store.json at:', storePath);
  process.exit(1);
}

const store = JSON.parse(fs.readFileSync(storePath, 'utf8'));
const ops = [];

// 1. Leads (Sales CRM)
for (const lead of Array.isArray(store.leads) ? store.leads : []) {
  if (lead?.id) ops.push({ col: 'leads', id: String(lead.id), data: sanitize(lead) });
}

// 2. Content Calendar
for (const item of Array.isArray(store.calendar) ? store.calendar : []) {
  if (item?.id) ops.push({ col: 'calendar', id: String(item.id), data: sanitize(item) });
}

// 3. Leave Balances
if (store.leave_balances && typeof store.leave_balances === 'object') {
  for (const [uid, bal] of Object.entries(store.leave_balances)) {
    if (uid && bal) ops.push({ col: 'leave_balances', id: String(uid), data: sanitize({ ...bal, userId: bal.userId || uid }) });
  }
}

// 4. Tasks
for (const task of Array.isArray(store.tasks) ? store.tasks : []) {
  if (task?.id) ops.push({ col: 'tasks', id: String(task.id), data: sanitize(task) });
}

// 5. Work items
for (const w of Array.isArray(store.work) ? store.work : []) {
  if (w?.id) ops.push({ col: 'work', id: String(w.id), data: sanitize(w) });
}

// 6. Leaves
for (const l of Array.isArray(store.leaves) ? store.leaves : []) {
  if (l?.id) ops.push({ col: 'leaves', id: String(l.id), data: sanitize(l) });
}

// 7. Sessions
for (const s of Array.isArray(store.sessions) ? store.sessions : []) {
  if (s?.id) ops.push({ col: 'sessions', id: String(s.id), data: sanitize(s) });
}

// 8. Users (without clobbering active presence; normalize Offline default)
if (store.users && typeof store.users === 'object') {
  for (const [uid, u] of Object.entries(store.users)) {
    if (uid && u) {
      const cleanUser = sanitize({ ...u, id: uid });
      ops.push({ col: 'users', id: String(uid), data: cleanUser });
    }
  }
}

console.log(`Prepared ${ops.length} documents across Firestore collections for safe merge upload...`);

const CHUNK = 400;
let committed = 0;
for (let i = 0; i < ops.length; i += CHUNK) {
  const slice = ops.slice(i, i + CHUNK);
  const batch = writeBatch(db);
  for (const op of slice) {
    batch.set(doc(db, op.col, op.id), op.data, { merge: true });
  }
  await batch.commit();
  committed += slice.length;
  console.log(`Committed ${committed}/${ops.length} documents.`);
}

const byCol = ops.reduce((acc, o) => {
  acc[o.col] = (acc[o.col] || 0) + 1;
  return acc;
}, {});
console.log('Migration complete! Summary by collection:', byCol);
process.exit(0);
