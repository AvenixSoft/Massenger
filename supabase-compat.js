/*
 * Supabase bridge for MassengerV2.html.
 * Replaces the Firebase SDK with Supabase Auth + Postgres + Realtime while
 * keeping the app's existing Firestore-shaped calls working during migration.
 * No Firebase SDK or Firebase network requests are made by this file.
 */
(function (global) {
  'use strict';

  const OP_KEY = '__supabase_firestore_compat_op__';
  const DELETE_VALUE = Object.freeze({ __delete: true });
  const TX_CONFLICT = 'SUPABASE_COMPAT_TX_CONFLICT';
  const TIMESTAMP_KEYS = new Set([
    'createdAt', 'updatedAt', 'lastSeen', 'lastActive', 'firstSeen',
    'lastMessageAt', 'savedAt', 'scheduledAt', 'sentAt', 'processingAt',
    'publishedAt', 'claimedAt', 'migratedAt', 'expiresAt', 'pollClosesAt',
    'editedAt', 'timestamp'
  ]);

  class SupabaseCompatTimestamp {
    constructor(value) {
      const ms = value instanceof Date ? value.getTime() : Number(value);
      this._ms = Number.isFinite(ms) ? ms : Date.now();
    }
    toDate() { return new Date(this._ms); }
    toMillis() { return this._ms; }
    valueOf() { return this._ms; }
    toJSON() { return this.toDate().toISOString(); }
    static now() { return new SupabaseCompatTimestamp(Date.now()); }
    static fromMillis(ms) { return new SupabaseCompatTimestamp(ms); }
    static fromDate(date) { return new SupabaseCompatTimestamp(date); }
  }

  function fieldOp(name, value) {
    return Object.freeze({ [OP_KEY]: name, value });
  }

  const FieldValue = Object.freeze({
    serverTimestamp: () => fieldOp('serverTimestamp'),
    increment: amount => fieldOp('increment', Number(amount) || 0),
    arrayUnion: (...items) => fieldOp('arrayUnion', items),
    arrayRemove: (...items) => fieldOp('arrayRemove', items),
    delete: () => fieldOp('delete')
  });

  function isFieldOp(value) {
    return !!(value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, OP_KEY));
  }

  function isTimestamp(value) {
    return value instanceof SupabaseCompatTimestamp || value instanceof Date;
  }

  function toPlain(value) {
    if (value instanceof SupabaseCompatTimestamp) return value.toDate().toISOString();
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(toPlain);
    if (value && typeof value === 'object') {
      if (isFieldOp(value)) throw new Error('A FieldValue transform was not resolved before saving.');
      const out = {};
      Object.keys(value).forEach(key => { out[key] = toPlain(value[key]); });
      return out;
    }
    return value;
  }

  function isIsoDateString(value) {
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
  }

  function revive(value, key, parentKey) {
    if (Array.isArray(value)) return value.map(item => revive(item, '', key));
    if (typeof value === 'string') {
      const contextualTimestamp = TIMESTAMP_KEYS.has(key) || key === 'lastReadAt' || key === 'typing' || parentKey === 'lastReadAt' || parentKey === 'typing';
      if (contextualTimestamp && isIsoDateString(value)) return new SupabaseCompatTimestamp(Date.parse(value));
      return value;
    }
    if (value && typeof value === 'object') {
      const out = {};
      Object.keys(value).forEach(childKey => { out[childKey] = revive(value[childKey], childKey, key); });
      return out;
    }
    return value;
  }

  function cloneValue(value) {
    if (value instanceof SupabaseCompatTimestamp) return new SupabaseCompatTimestamp(value.toMillis());
    if (value instanceof Date) return new Date(value.getTime());
    if (Array.isArray(value)) return value.map(cloneValue);
    if (value && typeof value === 'object') {
      const out = {};
      Object.keys(value).forEach(key => { out[key] = cloneValue(value[key]); });
      return out;
    }
    return value;
  }

  function stable(value) {
    return JSON.stringify(toPlain(value));
  }

  function deepEqual(a, b) {
    try { return stable(a) === stable(b); }
    catch (_) { return a === b; }
  }

  function resolveValue(oldValue, nextValue) {
    if (isFieldOp(nextValue)) {
      switch (nextValue[OP_KEY]) {
        case 'serverTimestamp': return SupabaseCompatTimestamp.now();
        case 'increment': return (Number(oldValue) || 0) + nextValue.value;
        case 'arrayUnion': {
          const out = Array.isArray(oldValue) ? cloneValue(oldValue) : [];
          nextValue.value.forEach(item => { if (!out.some(existing => deepEqual(existing, item))) out.push(cloneValue(item)); });
          return out;
        }
        case 'arrayRemove': {
          const remove = nextValue.value;
          return (Array.isArray(oldValue) ? oldValue : []).filter(existing => !remove.some(item => deepEqual(existing, item))).map(cloneValue);
        }
        case 'delete': return DELETE_VALUE;
        default: throw new Error('Unknown FieldValue operation: ' + nextValue[OP_KEY]);
      }
    }
    if (nextValue instanceof SupabaseCompatTimestamp) return new SupabaseCompatTimestamp(nextValue.toMillis());
    if (nextValue instanceof Date) return new Date(nextValue.getTime());
    if (Array.isArray(nextValue)) return nextValue.map(item => resolveValue(undefined, item));
    if (nextValue && typeof nextValue === 'object') {
      const out = {};
      Object.keys(nextValue).forEach(key => {
        const value = resolveValue(undefined, nextValue[key]);
        if (value !== DELETE_VALUE) out[key] = value;
      });
      return out;
    }
    return nextValue;
  }

  function setNested(target, dottedKey, rawValue) {
    const parts = String(dottedKey).split('.').filter(Boolean);
    if (!parts.length) return;
    let node = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!node[parts[i]] || typeof node[parts[i]] !== 'object' || Array.isArray(node[parts[i]])) node[parts[i]] = {};
      node = node[parts[i]];
    }
    const key = parts[parts.length - 1];
    const resolved = resolveValue(node[key], rawValue);
    if (resolved === DELETE_VALUE) delete node[key];
    else node[key] = resolved;
  }

  function applyUpdate(oldData, patch) {
    const result = cloneValue(oldData || {});
    Object.keys(patch || {}).forEach(key => setNested(result, key, patch[key]));
    return result;
  }

  function applySet(oldData, input, merge) {
    const previous = merge && oldData && typeof oldData === 'object' ? cloneValue(oldData) : {};
    const output = previous;
    function assign(target, source, basePath) {
      Object.keys(source || {}).forEach(key => {
        const value = source[key];
        const existing = target[key];
        if (isFieldOp(value)) {
          const resolved = resolveValue(existing, value);
          if (resolved === DELETE_VALUE) delete target[key];
          else target[key] = resolved;
        } else if (merge && value && typeof value === 'object' && !Array.isArray(value) && !isTimestamp(value)) {
          const child = existing && typeof existing === 'object' && !Array.isArray(existing) ? cloneValue(existing) : {};
          assign(child, value, basePath ? basePath + '.' + key : key);
          target[key] = child;
        } else {
          const resolved = resolveValue(existing, value);
          if (resolved === DELETE_VALUE) delete target[key];
          else target[key] = resolved;
        }
      });
    }
    assign(output, input || {}, '');
    return output;
  }

  function getField(data, field) {
    return String(field).split('.').reduce((value, key) => value == null ? undefined : value[key], data);
  }

  function compareValues(a, b) {
    if (a instanceof SupabaseCompatTimestamp) a = a.toMillis();
    if (b instanceof SupabaseCompatTimestamp) b = b.toMillis();
    if (a instanceof Date) a = a.getTime();
    if (b instanceof Date) b = b.getTime();
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    if (a == null && b == null) return 0;
    if (a == null) return -1;
    if (b == null) return 1;
    return String(a).localeCompare(String(b));
  }

  function mapAuthError(error, action) {
    const message = String((error && error.message) || error || 'Authentication failed');
    const lower = message.toLowerCase();
    const mapped = new Error(message);
    mapped.status = error && error.status;
    mapped.originalError = error;
    if (action === 'signup' && /already\s*(registered|exists|in use)|email.*(taken|registered)/i.test(message)) mapped.code = 'auth/email-already-in-use';
    else if (/password.*(weak|short)|weak_password/i.test(message)) mapped.code = 'auth/weak-password';
    else if (/invalid.*email|email.*invalid/i.test(message)) mapped.code = 'auth/invalid-email';
    else if (/user.*disabled/i.test(message)) mapped.code = 'auth/user-disabled';
    else if (/invalid.*credential|invalid login credentials|wrong password|user not found/i.test(message)) mapped.code = 'auth/invalid-credential';
    else mapped.code = (error && error.code) || 'auth/unknown';
    if (!mapped.message && lower) mapped.message = lower;
    return mapped;
  }

  function cryptoId() {
    try {
      if (global.crypto && typeof global.crypto.randomUUID === 'function') return global.crypto.randomUUID().replace(/-/g, '');
      if (global.crypto && typeof global.crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(20);
        global.crypto.getRandomValues(bytes);
        return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      }
    } catch (_) {}
    return 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 18);
  }

  function safeField(field) {
    const parts = String(field).split('.');
    if (!parts.length || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error('Unsupported query field: ' + field);
    return parts;
  }

  function jsonTextColumn(field) {
    const parts = safeField(field);
    return 'data' + parts.slice(0, -1).map(part => '->' + part).join('') + '->>' + parts[parts.length - 1];
  }

  function jsonColumn(field) {
    const parts = safeField(field);
    return 'data' + parts.map(part => '->' + part).join('');
  }

  const OP_MAP = { '==': 'eq', '=': 'eq', '!=': 'neq', '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' };
  const SORT_COLUMNS = {
    createdAt: 'created_at_sort',
    savedAt: 'saved_at_sort',
    scheduledAt: 'scheduled_at_sort',
    lastMessageAt: 'last_message_at_sort'
  };

  function createSupabaseCompat(client, options) {
    if (!client || !client.auth || !client.from) throw new Error('A Supabase JS v2 client is required.');
    const configured = !(options && options.configured === false);
    function ensureConfigured() {
      if (!configured) throw new Error('Add your Supabase Project URL and publishable/anon key near the top of this HTML first.');
    }
    let cachedUser = null;

    function mapUser(user) {
      if (!user) return null;
      return {
        uid: user.id,
        id: user.id,
        email: user.email || null,
        user_metadata: user.user_metadata || {},
        app_metadata: user.app_metadata || {},
        created_at: user.created_at || null,
        last_sign_in_at: user.last_sign_in_at || null
      };
    }

    async function currentUid() {
      if (cachedUser && cachedUser.uid) return cachedUser.uid;
      try {
        const { data } = await client.auth.getSession();
        return data && data.session && data.session.user ? data.session.user.id : null;
      } catch (_) { return null; }
    }

    const auth = {
      async createUserWithEmailAndPassword(email, password) {
        ensureConfigured();
        const pending = global.__avenixPendingRegistration || {};
        const { data, error } = await client.auth.signUp({
          email: String(email || '').trim(),
          password,
          options: { data: { username: pending.username || '', username_lower: pending.username_lower || '' } }
        });
        if (error) throw mapAuthError(error, 'signup');
        const user = mapUser(data && data.user);
        return { user, session: data && data.session, data };
      },
      async signInWithEmailAndPassword(email, password) {
        ensureConfigured();
        const { data, error } = await client.auth.signInWithPassword({ email: String(email || '').trim(), password });
        if (error) throw mapAuthError(error, 'signin');
        return { user: mapUser(data && data.user), session: data && data.session, data };
      },
      async signOut() {
        const { error } = await client.auth.signOut();
        if (error) throw mapAuthError(error, 'signout');
        cachedUser = null;
        return { user: null };
      },
      // Deliberately do not enumerate Auth users by email. The UI now asks the
      // person to choose Sign in or Create account instead of exposing accounts.
      async fetchSignInMethodsForEmail() { return []; },
      onAuthStateChanged(callback) {
        let active = true;
        const { data } = client.auth.onAuthStateChange((_event, session) => {
          cachedUser = mapUser(session && session.user);
          global.setTimeout(() => { if (active) callback(cachedUser); }, 0);
        });
        return () => {
          active = false;
          try { data.subscription.unsubscribe(); } catch (_) {}
        };
      }
    };
    Object.defineProperty(auth, 'currentUser', { enumerable: true, get: () => cachedUser });

    class DocumentSnapshot {
      constructor(ref, row, table) {
        this.ref = ref;
        this.id = ref.id;
        this.exists = !!row;
        this._table = table || 'documents';
        this._version = row && row.updated_at ? row.updated_at : null;
        this._rawData = row && row.data ? row.data : null;
      }
      data() { return this.exists ? revive(cloneValue(this._rawData || {}), '', '') : undefined; }
    }

    class QuerySnapshot {
      constructor(docs, changes) {
        this.docs = docs || [];
        this.size = this.docs.length;
        this.empty = this.size === 0;
        this._changes = changes || [];
      }
      forEach(callback) { this.docs.forEach(callback); }
      docChanges() { return this._changes.slice(); }
    }

    class Query {
      constructor(collectionPath, filters, orderSpec, maxCount, lastCount) {
        this.collectionPath = collectionPath;
        this.filters = filters || [];
        this.orderSpec = orderSpec || null;
        this.maxCount = maxCount == null ? null : maxCount;
        this.lastCount = lastCount == null ? null : lastCount;
      }
      where(field, operator, value) {
        return new Query(this.collectionPath, this.filters.concat([{ field, operator, value }]), this.orderSpec, this.maxCount, this.lastCount);
      }
      orderBy(field, direction) {
        return new Query(this.collectionPath, this.filters, { field, direction: direction === 'desc' ? 'desc' : 'asc' }, this.maxCount, this.lastCount);
      }
      limit(count) {
        return new Query(this.collectionPath, this.filters, this.orderSpec, Math.max(0, Number(count) || 0), null);
      }
      limitToLast(count) {
        return new Query(this.collectionPath, this.filters, this.orderSpec, null, Math.max(0, Number(count) || 0));
      }
      async get() { return executeQuery(this); }
      onSnapshot(next, error) { return subscribeQuery(this, next, error); }
    }

    class CollectionReference extends Query {
      constructor(collectionPath) { super(collectionPath, [], null, null, null); }
      doc(id) { return new DocumentReference(this.collectionPath, id == null ? cryptoId() : String(id)); }
      async add(data) {
        const ref = this.doc();
        await ref.set(data);
        return ref;
      }
    }

    class DocumentReference {
      constructor(collectionPath, id) {
        this.collectionPath = String(collectionPath || '').replace(/^\/+|\/+$/g, '');
        this.id = String(id || '');
        if (!this.collectionPath || !this.id || this.id.includes('/')) throw new Error('Invalid document path.');
        this.path = this.collectionPath + '/' + this.id;
      }
      collection(name) { return new CollectionReference(this.path + '/' + String(name)); }
      async get() {
        const found = await readDocumentRow(this);
        return new DocumentSnapshot(this, found.row, found.table);
      }
      async set(data, options) { return writeSet(this, data, !!(options && options.merge)); }
      async update(data) { return applyUpdateWithRetry(this, data); }
      async delete() {
        const { error } = await client.from('documents').delete().eq('path', this.path);
        if (error) throw mapAuthError(error, 'database');
      }
      onSnapshot(next, error) { return subscribeDocument(this, next, error); }
    }

    function tableForQuery(query) {
      if (query.collectionPath === 'users') return 'public_profiles';
      if (query.collectionPath === 'groups') {
        if (query.filters.some(filter => filter.field === 'inviteCode' && filter.operator === '==')) return 'invite_lookup';
        if (query.filters.some(filter => filter.field === 'members' && filter.operator === 'array-contains')) return 'documents';
        return 'public_groups';
      }
      return 'documents';
    }

    async function tableForDocument(ref) {
      if (ref.collectionPath === 'users') {
        const uid = await currentUid();
        if (uid && uid === ref.id) return 'documents';
        return 'public_profiles';
      }
      return 'documents';
    }

    function rowToSnapshot(collectionPath, row, table) {
      const id = table === 'public_profiles' ? String(row.uid) :
        table === 'public_groups' ? String(row.id) : String(row.doc_id);
      const ref = new DocumentReference(collectionPath, id);
      return new DocumentSnapshot(ref, row, table);
    }

    async function readDocumentRow(ref) {
      const table = await tableForDocument(ref);
      if (table === 'public_profiles') {
        const { data, error } = await client.from('public_profiles').select('uid,data,updated_at').eq('uid', ref.id).maybeSingle();
        if (error) throw mapAuthError(error, 'database');
        return { row: data, table };
      }
      const { data, error } = await client.from('documents').select('path,collection_path,doc_id,data,updated_at').eq('path', ref.path).maybeSingle();
      if (error) throw mapAuthError(error, 'database');
      if (data || ref.collectionPath !== 'groups') return { row: data, table: 'documents' };
      const publicResult = await client.from('public_groups').select('id,data,updated_at').eq('id', ref.id).maybeSingle();
      if (publicResult.error) throw mapAuthError(publicResult.error, 'database');
      return { row: publicResult.data, table: 'public_groups' };
    }

    async function readStoredDocument(path) {
      const { data, error } = await client.from('documents').select('path,collection_path,doc_id,data,updated_at').eq('path', path).maybeSingle();
      if (error) throw mapAuthError(error, 'database');
      return data;
    }

    function filterValue(value) {
      const plain = toPlain(value);
      if (plain === null) return null;
      if (typeof plain === 'object') return JSON.stringify(plain);
      return String(plain);
    }

    async function executeInviteQuery(query) {
      const codeFilter = query.filters.find(filter => filter.field === 'inviteCode' && filter.operator === '==');
      if (!codeFilter) return new QuerySnapshot([]);
      const { data, error } = await client.rpc('find_group_by_invite_code', { p_invite_code: String(codeFilter.value || '') });
      if (error) throw mapAuthError(error, 'database');
      let docs = (data || []).map(row => rowToSnapshot('groups', { id: row.id, data: row.data, updated_at: null }, 'public_groups'));
      if (query.maxCount != null) docs = docs.slice(0, query.maxCount);
      if (query.lastCount != null) docs = docs.slice(-query.lastCount);
      return new QuerySnapshot(docs, docs.map(doc => ({ type: 'added', doc })));
    }

    async function executeQuery(query) {
      // Account creation checks whether the chosen username is available before
      // the user has an authenticated session. Do not expose the full
      // public_profiles table to anon just for that check; use a narrow RPC that
      // returns only an availability boolean.
      const exactUsernameFilter = query.collectionPath === 'users' && query.filters.length === 1
        ? query.filters[0]
        : null;
      if (exactUsernameFilter && exactUsernameFilter.field === 'username_lower' && exactUsernameFilter.operator === '==') {
        const usernameLower = String(toPlain(exactUsernameFilter.value) || '').trim().toLowerCase();
        const { data: available, error } = await client.rpc('is_username_available', {
          p_username_lower: usernameLower
        });
        if (error) throw mapAuthError(error, 'database');
        const docs = available === true
          ? []
          : [rowToSnapshot('users', {
              uid: '__username_taken__',
              data: { username_lower: usernameLower },
              updated_at: null
            }, 'public_profiles')];
        return new QuerySnapshot(docs, docs.map(doc => ({ type: 'added', doc })));
      }

      const table = tableForQuery(query);
      if (table === 'invite_lookup') return executeInviteQuery(query);
      const isProfiles = table === 'public_profiles';
      const isPublicGroups = table === 'public_groups';
      let builder = isProfiles
        ? client.from('public_profiles').select('uid,data,updated_at')
        : isPublicGroups
          ? client.from('public_groups').select('id,data,updated_at')
          : client.from('documents').select('path,collection_path,doc_id,data,updated_at').eq('collection_path', query.collectionPath);

      for (const condition of query.filters) {
        if (condition.operator === 'array-contains') {
          // These fields live inside a JSONB column, not a native Postgres
          // array column. postgrest-js serializes `.contains(array)` as a
          // Postgres array literal (`{...}`), which PostgreSQL rejects for a
          // JSONB path. Send valid JSON explicitly for the `cs` operator.
          const jsonArray = JSON.stringify([toPlain(condition.value)]);
          builder = builder.filter(jsonColumn(condition.field), 'cs', jsonArray);
          continue;
        }
        const op = OP_MAP[condition.operator];
        if (!op) throw new Error('Unsupported Firestore query operator: ' + condition.operator);
        const column = jsonTextColumn(condition.field);
        if (condition.value === null) builder = builder.filter(column, 'is', 'null');
        else builder = builder.filter(column, op, filterValue(condition.value));
      }

      const sortColumn = query.orderSpec && !isProfiles && !isPublicGroups ? SORT_COLUMNS[query.orderSpec.field] : null;
      const serverSortable = !!sortColumn;
      if (serverSortable) {
        let ascending = query.orderSpec.direction !== 'desc';
        if (query.lastCount != null) ascending = !ascending;
        builder = builder.order(sortColumn, { ascending, nullsFirst: false });
      }
      if (query.maxCount != null && (!query.orderSpec || serverSortable)) builder = builder.limit(query.maxCount);
      if (query.lastCount != null && serverSortable) builder = builder.limit(query.lastCount);

      const { data, error } = await builder;
      if (error) throw mapAuthError(error, 'database');
      let docs = (data || []).map(row => rowToSnapshot(query.collectionPath, row, table));

      if (query.orderSpec) {
        const dir = query.orderSpec.direction === 'desc' ? -1 : 1;
        docs.sort((a, b) => dir * compareValues(getField(a.data(), query.orderSpec.field), getField(b.data(), query.orderSpec.field)) || a.id.localeCompare(b.id));
      }
      if (query.lastCount != null) docs = docs.slice(-query.lastCount);
      else if (query.maxCount != null && (!query.orderSpec || !serverSortable)) docs = docs.slice(0, query.maxCount);
      return new QuerySnapshot(docs, docs.map(doc => ({ type: 'added', doc })));
    }

    async function writeInsert(ref, data) {
      const row = {
        path: ref.path,
        collection_path: ref.collectionPath,
        doc_id: ref.id,
        data: toPlain(data || {})
      };
      const { error } = await client.from('documents').insert(row);
      if (error) throw mapAuthError(error, 'database');
    }

    async function writeSet(ref, input, merge) {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const row = await readStoredDocument(ref.path);
        const newData = applySet(row && row.data ? row.data : {}, input || {}, merge && !!row);
        if (!row) {
          try {
            await writeInsert(ref, newData);
            return;
          } catch (error) {
            if (error && (error.code === '23505' || /duplicate key|already exists/i.test(error.message || ''))) continue;
            throw error;
          }
        }
        const ok = await writeVersionedData(ref.path, row.updated_at, newData);
        if (ok) return;
      }
      const conflict = new Error('Document changed repeatedly while saving. Please retry.');
      conflict.code = TX_CONFLICT;
      throw conflict;
    }

    async function writeVersionedData(path, expectedVersion, data) {
      const { data: updated, error } = await client.rpc('update_document_if_version', {
        p_path: path,
        p_expected_updated_at: expectedVersion,
        p_data: toPlain(data)
      });
      if (error) throw mapAuthError(error, 'database');
      return updated === true;
    }

    async function applyUpdateWithRetry(ref, patch) {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const row = await readStoredDocument(ref.path);
        if (!row) throw new Error('No document to update: ' + ref.path);
        const data = applyUpdate(row.data || {}, patch || {});
        if (await writeVersionedData(ref.path, row.updated_at, data)) return;
      }
      const conflict = new Error('Document changed repeatedly while updating. Please retry.');
      conflict.code = TX_CONFLICT;
      throw conflict;
    }

    function subscribeConfig(collectionPath, docId, table) {
      if (table === 'public_profiles') {
        if (collectionPath === 'users' && docId) return { event: '*', schema: 'public', table, filter: 'uid=eq.' + docId };
        return { event: '*', schema: 'public', table };
      }
      if (table === 'public_groups') {
        if (docId) return { event: '*', schema: 'public', table, filter: 'id=eq.' + docId };
        return { event: '*', schema: 'public', table };
      }
      if (docId) return { event: '*', schema: 'public', table, filter: 'path=eq.' + collectionPath + '/' + docId };
      return { event: '*', schema: 'public', table, filter: 'collection_path=eq.' + collectionPath };
    }

    function subscribeQuery(query, next, error) {
      let stopped = false;
      let refreshing = false;
      let queued = false;
      let initialized = false;
      let previous = new Map();
      const table = tableForQuery(query);
      const realtimeTable = table === 'invite_lookup' ? 'documents' : table;
      const config = subscribeConfig(query.collectionPath, null, realtimeTable);
      const channel = client.channel('massenger-compat-' + cryptoId());

      async function refresh() {
        if (stopped) return;
        if (refreshing) { queued = true; return; }
        refreshing = true;
        try {
          const snapshot = await executeQuery(query);
          if (stopped) return;
          const current = new Map(snapshot.docs.map(doc => [doc.id, doc]));
          const changes = [];
          if (!initialized) {
            snapshot.docs.forEach(doc => changes.push({ type: 'added', doc }));
            initialized = true;
          } else {
            current.forEach((doc, id) => {
              if (!previous.has(id)) changes.push({ type: 'added', doc });
              else if (stable(previous.get(id).data()) !== stable(doc.data())) changes.push({ type: 'modified', doc });
            });
            previous.forEach((doc, id) => {
              if (!current.has(id)) changes.push({ type: 'removed', doc });
            });
          }
          previous = current;
          next(new QuerySnapshot(snapshot.docs, changes));
        } catch (err) {
          if (typeof error === 'function') error(err);
          else console.error('Supabase compatibility listener failed:', err);
        } finally {
          refreshing = false;
          if (queued && !stopped) { queued = false; refresh(); }
        }
      }

      channel.on('postgres_changes', config, () => refresh()).subscribe((status, err) => {
        if ((status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') && typeof error === 'function') error(err || new Error('Supabase Realtime subscription failed: ' + status));
      });
      refresh();
      return () => {
        stopped = true;
        try { client.removeChannel(channel); } catch (_) {}
      };
    }

    function subscribeDocument(ref, next, error) {
      let stopped = false;
      let refreshing = false;
      let queued = false;
      let initialized = false;
      let previous = null;
      const channelName = 'massenger-compat-doc-' + cryptoId();
      const channel = client.channel(channelName);

      async function refresh() {
        if (stopped) return;
        if (refreshing) { queued = true; return; }
        refreshing = true;
        try {
          const found = await readDocumentRow(ref);
          const snapshot = new DocumentSnapshot(ref, found.row, found.table);
          const before = previous ? previous.exists + ':' + stable(previous.data()) : null;
          const after = snapshot.exists + ':' + stable(snapshot.data());
          if (!initialized || before !== after) next(snapshot);
          initialized = true;
          previous = snapshot;
        } catch (err) {
          if (typeof error === 'function') error(err);
          else console.error('Supabase compatibility document listener failed:', err);
        } finally {
          refreshing = false;
          if (queued && !stopped) { queued = false; refresh(); }
        }
      }

      // User/group profiles have sanitized public rows for non-members. Listen
      // to both the private row and the public projection; RLS decides visibility.
      currentUid().then(uid => {
        if (stopped) return;
        const configs = [];
        if (ref.collectionPath === 'users' && ref.id !== uid) {
          configs.push(subscribeConfig(ref.collectionPath, ref.id, 'public_profiles'));
        } else if (ref.collectionPath === 'groups') {
          configs.push(subscribeConfig(ref.collectionPath, ref.id, 'documents'));
          configs.push(subscribeConfig(ref.collectionPath, ref.id, 'public_groups'));
        } else {
          configs.push(subscribeConfig(ref.collectionPath, ref.id, 'documents'));
        }
        configs.forEach(config => channel.on('postgres_changes', config, () => refresh()));
        channel.subscribe((status, err) => {
          if ((status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') && typeof error === 'function') error(err || new Error('Supabase Realtime subscription failed: ' + status));
        });
        refresh();
      }).catch(err => { if (typeof error === 'function') error(err); });

      return () => {
        stopped = true;
        try { client.removeChannel(channel); } catch (_) {}
      };
    }

    const db = {
      collection(path) { return new CollectionReference(String(path)); },
      batch() {
        const operations = [];
        return {
          set(ref, data, options) { operations.push(() => ref.set(data, options)); return this; },
          update(ref, data) { operations.push(() => ref.update(data)); return this; },
          delete(ref) { operations.push(() => ref.delete()); return this; },
          async commit() {
            // Firestore batches are atomic; this compatibility bridge applies
            // writes in sequence. Keep batches small and do not use them for
            // authorization-sensitive logic without a server RPC.
            for (const operation of operations) await operation();
            return [];
          }
        };
      },
      async runTransaction(callback) {
        for (let attempt = 0; attempt < 6; attempt += 1) {
          const reads = new Map();
          const writes = new Map();
          const transaction = {
            async get(ref) {
              const snap = await ref.get();
              reads.set(ref.path, { ref, version: snap._version, data: snap.exists ? snap.data() : null });
              return snap;
            },
            update(ref, patch) {
              const read = reads.get(ref.path);
              if (!read || !read.version) throw new Error('Read a document before updating it in a transaction.');
              const previous = writes.get(ref.path);
              writes.set(ref.path, { type: 'update', ref, patch: Object.assign({}, previous && previous.patch, patch), read });
              return this;
            },
            set(ref, data, options) {
              const read = reads.get(ref.path);
              writes.set(ref.path, { type: 'set', ref, data, options, read });
              return this;
            },
            delete(ref) {
              const read = reads.get(ref.path);
              writes.set(ref.path, { type: 'delete', ref, read });
              return this;
            }
          };
          const result = await callback(transaction);
          try {
            for (const write of writes.values()) {
              if (write.type === 'update') {
                if (!write.read || !write.read.version) throw new Error('Transaction update requires an existing document.');
                const nextData = applyUpdate(write.read.data || {}, write.patch || {});
                const ok = await writeVersionedData(write.ref.path, write.read.version, nextData);
                if (!ok) { const conflict = new Error('Transaction conflict'); conflict.code = TX_CONFLICT; throw conflict; }
              } else if (write.type === 'set') {
                await write.ref.set(write.data, write.options);
              } else if (write.type === 'delete') {
                await write.ref.delete();
              }
            }
            return result;
          } catch (err) {
            if (err && err.code === TX_CONFLICT) continue;
            throw err;
          }
        }
        const conflict = new Error('Transaction could not be committed after several retries.');
        conflict.code = TX_CONFLICT;
        throw conflict;
      }
    };

    const firestoreFactory = () => db;
    firestoreFactory.FieldValue = FieldValue;
    firestoreFactory.Timestamp = SupabaseCompatTimestamp;
    return { auth, db, firestore: firestoreFactory, storage: {} };
  }

  global.createSupabaseCompat = createSupabaseCompat;
})(window);
